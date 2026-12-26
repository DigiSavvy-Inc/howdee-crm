// #702 (3/5 of #699): Resend as a `MailProvider`. Raw `fetch` against Resend's REST API, no SDK
// (it runs on Workers). Spec + user docs: docs/sending-providers.md → Resend.
//
// - Sending: `POST /emails/batch`, up to 100 messages per call. Validation is strict: one invalid
//   message fails the whole call, and `data[i]` matches message `i` only on a success. A call
//   refused as a whole because of a `to` address (#745, `refusedRecipientField`) is split in
//   halves, breadth first, down to single messages, so only the refused message fails; bounded by
//   `RESEND_SPLIT_MAX_CALLS`. A bad key or a problem with a shared field (`cc`, `bcc` and
//   `reply_to` included: the sender sets them alike for every message) fails the call once. Each
//   call has an `Idempotency-Key`, reused when a 429 / 5xx / dropped connection / 409
//   `concurrent_idempotent_requests` is retried, so a retry can't send twice; a part gets its own
//   key derived from the batch's key and its slice. Every request sends our `User-Agent` (Resend
//   answers 403 without one). #764: calls are paced (`RESEND_PART_GAP_MS`, carried from one batch
//   to the next through the same provider), and a 429 is labelled by what it is (`classify429`):
//   the request rate (retried) or a quota (not retried, and no further call is made through this
//   provider). One provider instance serves a whole run (the heartbeat tick makes one for every
//   automation step, scheduled campaign, best-time and resend send in that run), so the pacing
//   and the quota stop cover that run. After a timeout or a dropped connection the batch may have
//   been sent, so a later 429 never says "Not sent".
// - Streams: Resend has none. The message's stream kind goes out as a tag (`stream`), with the
//   campaign and contact ids, and comes back on every webhook event.
// - Events: `/api/webhook/resend` (Svix-signed). Each event is turned into the Postmark-shaped
//   payload the shared processing (`ingestMailEvent`) and every `events.detail` reader were built
//   on, with `Source: 'resend'`.
// - Suppressions: not synced (capability `none`). The app never calls Resend's suppressions API:
//   the CRM's own list is the source of truth and is checked before anything reaches Resend, and
//   `email.suppressed` webhooks (Resend refused a suppressed address) arrive as hard bounces.
//
// Never logs a request body, a recipient address or the API key; the key is scrubbed from every
// message that could carry it.

import { safeEqual } from '../auth';
import {
	WebhookAuthError,
	neverLeftWorker,
	type DomainStatus,
	type MailEvent,
	type MailEventType,
	type MailProvider,
	type OutboundMessage,
	type ProviderCheck,
	type ProviderCheckRow,
	type SendResult,
	type TrackingMode
} from './provider';
import { USER_AGENT } from '../user-agent';
import { withRecipientAllowlist } from './allowlist';

export const RESEND_API = 'https://api.resend.com';
/** Resend's batch limit (messages per `POST /emails/batch`). */
export const RESEND_MAX_BATCH = 100;
const TIMEOUT_MS = 20_000;
const CHECK_TIMEOUT_MS = 8_000;
/** Attempts per batch call: the first + retries on 429 / 5xx / a dropped connection. */
const MAX_ATTEMPTS = 3;
/** Longest wait honoured from a 429's `retry-after`, in ms (the request budget is shared). */
const MAX_RETRY_WAIT_MS = 2_000;
/** #745: calls allowed for one batch of up to 100 when a recipient refusal is split into parts
 *  (the first call included; retries of one call don't count). Halving 100 takes 7 levels
 *  (50, 25, 13, 7, 4, 2, 1). One refused message: 1 + 2 per level = 15 calls. Two refused
 *  messages in different halves: 1 + 2 (level 1) + 4 for each of the 6 levels after it = 27
 *  calls. 32 covers that with room to spare; a batch with more refused messages stops here instead
 *  of using up the Worker's outgoing requests. */
export const RESEND_SPLIT_MAX_CALLS = 32;
/** Svix's replay window: a timestamp further than this from now is refused. */
export const WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

export type ResendProviderOptions = {
	apiKey: string;
	/** Stream names callers still pass (the Postmark names): only used to tell the kind apart. */
	broadcast: string;
	transactional: string;
	/** RESEND_WEBHOOK_SECRET (`whsec_…`) — gates `/api/webhook/resend`. */
	webhookSecret?: string;
	/** Seam for tests (and the retry wait). */
	fetch?: typeof fetch;
	sleep?: (ms: number) => Promise<void>;
};

/** The JSON Resend takes per email. */
export type ResendEmail = {
	from: string;
	to: string[];
	subject: string;
	html: string;
	text: string;
	reply_to?: string[];
	bcc?: string[];
	headers?: Record<string, string>;
	tags?: { name: string; value: string }[];
};

// Resend: tag names and values are ASCII letters, numbers, underscores or dashes, ≤ 256 chars.
const TAG_SAFE = /[^A-Za-z0-9_-]/g;
const tagValue = (v: string | number) => String(v).replace(TAG_SAFE, '_').slice(0, 256);

function splitAddresses(v: string | undefined): string[] {
	return (v ?? '')
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
}

/** Neutral → Resend. Tracking flags are ignored: Resend tracks per domain, not per message. */
export function toResendEmail(m: OutboundMessage): ResendEmail {
	const headers: Record<string, string> = {};
	for (const h of m.headers ?? []) if (h.name && h.value != null) headers[h.name] = h.value;
	const tags: { name: string; value: string }[] = [{ name: 'stream', value: m.stream }];
	if (m.metadata?.campaignId != null) tags.push({ name: 'campaign_id', value: tagValue(m.metadata.campaignId) });
	if (m.metadata?.contactId != null) tags.push({ name: 'contact_id', value: tagValue(m.metadata.contactId) });
	if (m.metadata?.sendId != null) tags.push({ name: 'send_id', value: tagValue(m.metadata.sendId) });
	return {
		from: m.from,
		to: [m.to],
		subject: m.subject,
		html: m.html,
		text: m.text,
		...(m.replyTo ? { reply_to: splitAddresses(m.replyTo) } : {}),
		...(m.bcc ? { bcc: splitAddresses(m.bcc) } : {}),
		...(Object.keys(headers).length ? { headers } : {}),
		tags
	};
}

/** Remove the key (and anything that looks like a Resend key) from a message before it's shown. */
export function scrubKey(text: string, apiKey: string): string {
	let out = text;
	if (apiKey) out = out.split(apiKey).join('••••');
	return out.replace(/\bre_[A-Za-z0-9_]{8,}/g, 're_••••');
}

type ResendError = { statusCode?: number; name?: string; message?: string };

async function readJson(res: Response): Promise<unknown> {
	try {
		return await res.json();
	} catch {
		return null;
	}
}

function errorText(status: number, body: unknown): { name: string; message: string } {
	const e = (body && typeof body === 'object' ? body : {}) as ResendError;
	return { name: String(e.name ?? `http_${status}`), message: String(e.message ?? `HTTP ${status}`) };
}

/** The rows' error when a 409 `concurrent_idempotent_requests` was seen (an earlier attempt with
 *  the same key was still being processed) and no attempt succeeded: not permanent, and not a
 *  plain failure, because the batch may have gone out. */
export const RESEND_STILL_PROCESSING_ERROR = 'Resend is still processing this batch; it may have been sent.';
/** #764: the rows' error when an earlier attempt of the same call timed out or lost its connection
 *  (Resend may have accepted it) and the call then ended on a 429 (rate limit or quota). Not
 *  permanent and not `transport`: the batch may have been sent. */
export const RESEND_MAYBE_SENT_ERROR =
	'Resend may have sent this batch: an earlier try timed out or lost its connection, then Resend answered 429. Check the email log in Resend before sending to these contacts again.';
/** A success whose `data` doesn't line up with the messages sent: no id is guessed. */
export const RESEND_UNMATCHED_ERROR = 'Resend accepted the batch, but its answer could not be matched to the messages; they may have been sent.';

/** A success that has no id for one message: Resend took the call, so it may have been sent. */
export const RESEND_NO_ID_ERROR = 'Resend returned no id for this message.';

/** #745: a part of a refused batch that wasn't sent because the batch used up its call limit. Not
 *  permanent: nothing was sent and the message itself may be fine. */
export const RESEND_SPLIT_LIMIT_ERROR = 'Not sent: Resend refused this batch and the limit on resending its parts was reached.';

/**
 * #745: true when Resend's error message is about a recipient address field (`to`, `cc`, `bcc` or
 * `reply_to`). Since #764 only a `to` refusal splits the batch (`sendOne`); a refused `cc`, `bcc`
 * or `reply_to` fails the call once, since the sender sets those alike for every message. Written against
 * Resend's wording "Invalid `to` field. The email address needs to follow the `email@example.com`
 * format." and "The `to` field ..." (the same shape names `from`: "The `from` field is invalid.").
 * The field name may be wrapped in backticks or quotes, any case, and must be followed by the word
 * "field". A missing field ("Missing `to` field") is about the request, not one address: false. A
 * message that isn't a readable string: false (never split on a guess).
 */
export function isRecipientRefusal(message: unknown): boolean {
	return refusedRecipientField(message) !== null;
}

export type RecipientField = 'to' | 'cc' | 'bcc' | 'reply_to';

/** #764: which recipient field a refusal names (the first one, same rules as
 *  `isRecipientRefusal`), or null. `reply-to` / `replyto` read as `reply_to`. */
export function refusedRecipientField(message: unknown): RecipientField | null {
	if (typeof message !== 'string' || !message.trim()) return null;
	if (/\bmissing\b/i.test(message)) return null;
	const m = /(?:^|[^a-z0-9_])[`'"]?(to|cc|bcc|reply[_-]?to)[`'"]?\s+field\b/i.exec(message);
	if (!m) return null;
	const f = m[1].toLowerCase();
	return f.startsWith('reply') ? 'reply_to' : (f as RecipientField);
}

/** The rows' error when Resend refused the API key on a send. */
export const RESEND_REJECTED_KEY_ERROR = 'Resend rejected the API key';

/** Retrying can't help: 422 (`missing_required_field` / `invalid_parameter`) and 400
 *  `validation_error` (a bad address or field fails the whole batch). 401 / 403 / 429 / 5xx are
 *  about the account or the moment, not the recipient. */
export function isPermanentSendError(status: number, name: string): boolean {
	return status === 422 || (status === 400 && name === 'validation_error');
}

/** A whole-batch refusal: every message fails the same way. */
function failAll(n: number, error: string, opts: { permanent: boolean; code?: number; transport?: boolean; raw?: unknown }): SendResult[] {
	return Array.from({ length: n }, () => ({ ok: false as const, error, permanent: opts.permanent, ...(opts.code ? { code: opts.code } : {}), ...(opts.transport ? { transport: true } : {}), raw: opts.raw }));
}

/**
 * A successful batch answer → one result per message, same order. `data[i]` is the id of message
 * `i`, so ids are handed out by position, and only when `data` has exactly one entry per message.
 * Any other length: nothing is matched (no id is guessed) and every row gets
 * `RESEND_UNMATCHED_ERROR`.
 */
export function fromResendBatch(n: number, body: unknown): SendResult[] {
	const b = (body && typeof body === 'object' ? body : {}) as { data?: { id?: string }[] };
	const data = Array.isArray(b.data) ? b.data : null;
	if (!data || data.length !== n) return failAll(n, RESEND_UNMATCHED_ERROR, { permanent: false });
	return data.map((d): SendResult => {
		const id = typeof d?.id === 'string' && d.id ? d.id : null;
		return id ? { ok: true, messageId: id, code: 0, message: 'OK' } : { ok: false, error: RESEND_NO_ID_ERROR, permanent: false };
	});
}

/**
 * #764: what a 429 from Resend is about. Resend names three: `rate_limit_exceeded` (too many
 * requests per second; waiting helps) and `daily_quota_exceeded` / `monthly_quota_exceeded` (the
 * account's sending quota; waiting a second won't help). The name decides when it is one of those;
 * another `*_quota_exceeded` name is a quota of some other kind. Only when the name is missing or
 * unknown is the message read (quota wording, not "per second"); anything else is taken as the
 * request rate limit, the safe reading: it is retried with the same idempotency key.
 *
 * Resend's docs: all three names answer 429, the rate limit is 10 requests per second per team, and
 * `retry-after` is in seconds.
 *   https://resend.com/docs/api-reference/errors
 *   https://resend.com/docs/api-reference/rate-limit
 */
export type Resend429Kind = 'rate_limit' | 'daily_quota' | 'monthly_quota' | 'quota';
export function classify429(name: string, message: string): Resend429Kind {
	const n = name.trim().toLowerCase();
	if (n === 'rate_limit_exceeded') return 'rate_limit';
	if (n === 'daily_quota_exceeded') return 'daily_quota';
	if (n === 'monthly_quota_exceeded') return 'monthly_quota';
	if (n.endsWith('quota_exceeded')) return 'quota';
	const m = message.toLowerCase();
	if (/\bquota\b/.test(m) && !/per second|too many requests/.test(m)) {
		if (/\bdaily\b/.test(m)) return 'daily_quota';
		if (/\bmonthly\b/.test(m)) return 'monthly_quota';
		return 'quota';
	}
	return 'rate_limit';
}

/** #764: the rows' error for each kind of 429 (Resend's own message follows, key scrubbed). */
export const RESEND_RATE_LIMIT_ERROR = "Not sent: Resend's request rate limit was reached (too many requests per second).";
export const RESEND_DAILY_QUOTA_ERROR = "Not sent: Resend's daily sending quota was reached.";
export const RESEND_MONTHLY_QUOTA_ERROR = "Not sent: Resend's monthly sending quota was reached.";
export const RESEND_QUOTA_ERROR = 'Not sent: a Resend sending quota was reached.';
/** #764: the start of the permanent error of one message Resend refused because of its `to`
 *  address (the contact's own address). */
export const RESEND_ADDRESS_REFUSED_ERROR = 'Resend refused this address:';
/** #764: the start of the error of every message of a call Resend refused for its `cc`, `bcc` or
 *  `reply_to` field: an address the sender set, not the contact's, so the call is not split.
 *  Still permanent: the same message would be refused again until that address is changed. */
export function resendFieldRefusedError(field: Exclude<RecipientField, 'to'>): string {
	return `Resend refused the ${field} field of this message:`;
}

function rateErrorText(kind: Resend429Kind, name: string, message: string, apiKey: string): string {
	const head =
		kind === 'rate_limit'
			? RESEND_RATE_LIMIT_ERROR
			: kind === 'daily_quota'
				? RESEND_DAILY_QUOTA_ERROR
				: kind === 'monthly_quota'
					? RESEND_MONTHLY_QUOTA_ERROR
					: `${RESEND_QUOTA_ERROR} (${name})`;
	return scrubKey(`${head} Resend: ${message}`, apiKey).slice(0, 300);
}

/** #764: pause before each call after the first made through one provider (the parts of a split,
 *  and the first call of the next batch), so its calls stay under Resend's request rate (10
 *  requests per second per team, shared with other sends). After a call that ran out of attempts
 *  on the rate limit, the next call waits for its `retry-after` (≤ `MAX_RETRY_WAIT_MS`) instead.
 *  A split makes at most `RESEND_SPLIT_MAX_CALLS` calls, so 31 gaps: about 4.65 s at 150 ms each,
 *  up to 62 s when every gap is a capped `retry-after`. */
export const RESEND_PART_GAP_MS = 150;

function retryAfterMs(res: Response): number {
	const v = Number(res.headers.get('retry-after'));
	return Number.isFinite(v) && v > 0 ? Math.min(v * 1000, MAX_RETRY_WAIT_MS) : 1_000;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------
// Webhooks (Svix)

function b64ToBytes(b64: string): Uint8Array<ArrayBuffer> | null {
	try {
		const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/'));
		const out = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
		return out;
	} catch {
		return null;
	}
}

function bytesToB64(bytes: ArrayBuffer): string {
	let s = '';
	const b = new Uint8Array(bytes);
	for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
	return btoa(s);
}

/** Svix signature (`v1,<base64>`) for one id / timestamp / body — what Resend sends, and what the
 *  tests sign fixtures with. Null when the secret isn't usable. */
export async function svixSignature(secret: string, id: string, timestamp: string, body: string): Promise<string | null> {
	const raw = secret.trim().startsWith('whsec_') ? secret.trim().slice(6) : secret.trim();
	const keyBytes = raw ? b64ToBytes(raw) : null;
	if (!keyBytes || !keyBytes.length) return null;
	const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${timestamp}.${body}`));
	return `v1,${bytesToB64(sig)}`;
}

/**
 * True when the Svix headers sign this exact body with the secret and the timestamp is within
 * 5 minutes of now. `svix-signature` may list several space-separated `v1,<sig>` values (secret
 * rotation); any one matching is enough.
 */
export async function verifySvix(
	secret: string,
	headers: { id: string | null; timestamp: string | null; signature: string | null },
	body: string,
	nowMs = Date.now()
): Promise<boolean> {
	const { id, timestamp, signature } = headers;
	if (!secret || !id || !timestamp || !signature) return false;
	if (!/^\d{1,12}$/.test(timestamp)) return false;
	if (Math.abs(nowMs / 1000 - Number(timestamp)) > WEBHOOK_TOLERANCE_SECONDS) return false;
	const expected = await svixSignature(secret, id, timestamp, body);
	if (!expected) return false;
	const want = expected.slice(3);
	let ok = false;
	for (const part of signature.split(' ')) {
		const [version, sig] = part.split(',', 2);
		if (version === 'v1' && sig && safeEqual(sig, want)) ok = true;
	}
	return ok;
}

/** One Resend event, ready for the shared processing. `failed` = `email.failed`: the send row is
 *  marked failed, nothing else. */
export type ResendMapped =
	| { kind: 'event'; type: MailEventType; hard?: boolean; messageId: string | null; email: string | null; payload: Record<string, unknown>; resendType: string }
	| { kind: 'failed'; messageId: string | null; email: string | null; reason: string; resendType: string };

const firstTo = (to: unknown): string | null => {
	const v = Array.isArray(to) ? to[0] : to;
	return typeof v === 'string' && v.trim() ? v.trim() : null;
};

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/**
 * A Resend webhook payload → the Postmark-shaped record the shared processing reads (RecordType,
 * MessageID, Recipient, the event time, Type for bounces, OriginalLink / UserAgent for clicks), or
 * null for an event type the app ignores (`email.sent`, `email.delivery_delayed`, …). `deliveryId`
 * = the `svix-id` header: a retry of the same delivery keeps it, so it's the dedupe `ID`. The IP
 * address Resend reports for opens and clicks is never kept.
 */
export function mapResendEvent(payload: Record<string, any>, deliveryId: string | null): ResendMapped | null {
	const resendType = String(payload?.type ?? '');
	const data = (payload?.data && typeof payload.data === 'object' ? payload.data : {}) as Record<string, any>;
	const messageId = str(data.email_id);
	const email = firstTo(data.to);
	const at = str(payload?.created_at) ?? str(data.created_at);
	const common = { MessageID: messageId, Recipient: email, ID: deliveryId, Source: 'resend', ResendType: resendType };

	switch (resendType) {
		case 'email.delivered':
			return { kind: 'event', type: 'delivery', messageId, email, resendType, payload: { RecordType: 'Delivery', ...common, DeliveredAt: at } };
		case 'email.opened': {
			const o = (data.open && typeof data.open === 'object' ? data.open : {}) as Record<string, any>;
			return {
				kind: 'event',
				type: 'open',
				messageId,
				email,
				resendType,
				payload: { RecordType: 'Open', ...common, ReceivedAt: str(o.timestamp) ?? at, UserAgent: str(o.userAgent) ?? '' }
			};
		}
		case 'email.clicked': {
			const c = (data.click && typeof data.click === 'object' ? data.click : {}) as Record<string, any>;
			return {
				kind: 'event',
				type: 'click',
				messageId,
				email,
				resendType,
				payload: {
					RecordType: 'Click',
					...common,
					ReceivedAt: str(c.timestamp) ?? at,
					OriginalLink: str(c.link) ?? '',
					UserAgent: str(c.userAgent) ?? '',
					ClickLocation: 'HTML'
				}
			};
		}
		case 'email.bounced': {
			const b = (data.bounce && typeof data.bounce === 'object' ? data.bounce : {}) as Record<string, any>;
			const hard = String(b.type ?? '').toLowerCase() === 'permanent';
			return {
				kind: 'event',
				type: 'bounce',
				hard,
				messageId,
				email,
				resendType,
				payload: {
					RecordType: 'Bounce',
					...common,
					Type: hard ? 'HardBounce' : 'SoftBounce',
					BouncedAt: at,
					Description: str(b.message) ?? '',
					Details: [str(b.type), str(b.subType)].filter(Boolean).join(' / ')
				}
			};
		}
		case 'email.suppressed': {
			// Resend refused to send to an address on its suppression list: a hard bounce here.
			const s = (data.suppressed && typeof data.suppressed === 'object' ? data.suppressed : {}) as Record<string, any>;
			return {
				kind: 'event',
				type: 'bounce',
				hard: true,
				messageId,
				email,
				resendType,
				payload: {
					RecordType: 'Bounce',
					...common,
					Type: 'HardBounce',
					BouncedAt: at,
					Description: str(s.message) ?? str(s.reason) ?? 'Suppressed by Resend',
					Details: 'Resend suppression list'
				}
			};
		}
		case 'email.complained':
			return { kind: 'event', type: 'spam', messageId, email, resendType, payload: { RecordType: 'SpamComplaint', ...common, BouncedAt: at } };
		case 'email.failed': {
			const f = (data.failed && typeof data.failed === 'object' ? data.failed : {}) as Record<string, any>;
			return { kind: 'failed', messageId, email, resendType, reason: (str(f.reason) ?? 'Resend could not send this email.').slice(0, 300) };
		}
		default:
			return null;
	}
}

/**
 * Check the signature over the raw body, then parse it. Throws `WebhookAuthError` on a missing
 * secret, a bad signature or a stale timestamp — before the body is read as JSON. An unparseable
 * (but correctly signed) body gives no events.
 */
export async function parseResendWebhook(request: Request, secret: string, nowMs = Date.now()): Promise<ResendMapped[]> {
	if (!secret) throw new WebhookAuthError('RESEND_WEBHOOK_SECRET is not set');
	const body = await request.text();
	const headers = {
		id: request.headers.get('svix-id') ?? request.headers.get('webhook-id'),
		timestamp: request.headers.get('svix-timestamp') ?? request.headers.get('webhook-timestamp'),
		signature: request.headers.get('svix-signature') ?? request.headers.get('webhook-signature')
	};
	if (!(await verifySvix(secret, headers, body, nowMs))) throw new WebhookAuthError();
	let payload: unknown;
	try {
		payload = JSON.parse(body);
	} catch {
		return [];
	}
	const list = Array.isArray(payload) ? payload : [payload];
	const out: ResendMapped[] = [];
	for (const p of list) {
		const m = p && typeof p === 'object' ? mapResendEvent(p as Record<string, any>, headers.id) : null;
		if (m) out.push(m);
	}
	return out;
}

// ---------------------------------------------------------------------------------------
// Domains + checks (Settings → Sending's Test connection, Settings → Setup)

type ResendRecord = { record?: string; type?: string; name?: string; status?: string };
type ResendDomain = { id?: string; name?: string; status?: string; records?: ResendRecord[]; open_tracking?: boolean; click_tracking?: boolean };

type Read = { status: number; body: unknown } | { status: 0; error: string };

async function resendGet(fetchFn: typeof fetch, apiKey: string, path: string): Promise<Read> {
	try {
		const res = await fetchFn(`${RESEND_API}${path}`, {
			headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}`, 'User-Agent': USER_AGENT },
			signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
		});
		return { status: res.status, body: await readJson(res) };
	} catch (e) {
		return { status: 0, error: scrubKey((e instanceof Error ? e.message : String(e)).slice(0, 120), apiKey) };
	}
}

const errField = (r: Read, k: 'name' | 'message') => String((('body' in r ? r.body : null) as ResendError | null)?.[k] ?? '');

/** A sending-only key: Resend answers 401 `restricted_api_key` on anything but sending. (A 403
 *  `restricted_api_key`, "API key is not active", is a rejected key: see `isRejectedKey`.) */
export function isRestrictedKey(r: Read): boolean {
	return r.status === 401 && errField(r, 'name') === 'restricted_api_key';
}

/** Resend refused the key: 401 / 403 (other than a sending-only key), or 400 `validation_error`
 *  "API key is invalid", which is how endpoints other than sending answer a bad key. */
export function isRejectedKey(r: Read): boolean {
	if (isRestrictedKey(r)) return false;
	if (r.status === 401 || r.status === 403) return true;
	return r.status === 400 && errField(r, 'name') === 'validation_error' && /api key is invalid/i.test(errField(r, 'message'));
}

function domainList(body: unknown): ResendDomain[] {
	const d = (body as { data?: unknown } | null)?.data;
	return Array.isArray(d) ? (d as ResendDomain[]) : [];
}

function recordsVerified(records: ResendRecord[], kind: (r: ResendRecord) => boolean): boolean | null {
	const list = records.filter(kind);
	if (!list.length) return null;
	return list.every((r) => String(r.status ?? '').toLowerCase() === 'verified');
}

const isDkim = (r: ResendRecord) => String(r.record ?? '').toUpperCase() === 'DKIM';
// Resend's return path is the `send.` subdomain: its SPF TXT and MX records. A `record: 'SPF'` of
// type CNAME (the Forge record) stays `not_started` while Forge is off, so it is left out.
const isReturnPath = (r: ResendRecord) => {
	const type = String(r.type ?? '').toUpperCase();
	return String(r.record ?? '').toUpperCase() === 'SPF' && (type === 'MX' || type === 'TXT');
};

export function resendDomainStatus(name: string, d: ResendDomain | null, error?: string): DomainStatus {
	if (!d) return { domain: name, found: false, verified: false, dkim: null, returnPath: null, ...(error ? { error } : {}) };
	const records = Array.isArray(d.records) ? d.records : [];
	return {
		domain: name,
		found: true,
		verified: String(d.status ?? '').toLowerCase() === 'verified',
		dkim: recordsVerified(records, isDkim),
		returnPath: recordsVerified(records, isReturnPath)
	};
}

/** The Resend rows: the key (required), domains, the webhook secret and — when a domain says so
 *  — a tracking mismatch. Never a secret value in a row. */
export async function resendCheckRows(
	cfg: { apiKey: string; webhookSecret: string; trackingBy?: TrackingMode },
	fetchFn: typeof fetch = fetch
): Promise<ProviderCheckRow[]> {
	const keyRow = { id: 'resend_api_key', group: 'required' as const, label: 'Resend API key', href: '/settings/sending' };
	const domainsRow = { id: 'resend_domains', group: 'postmark' as const, label: 'Resend sending domains', href: '/settings/sending' };
	const webhookRow = { id: 'resend_webhook', group: 'postmark' as const, label: 'Resend webhook', href: '/settings/sending' };
	const webhook: ProviderCheckRow = cfg.webhookSecret
		? { ...webhookRow, state: 'ready', detail: 'Signing secret set. Resend events are accepted at /api/webhook/resend.' }
		: {
				...webhookRow,
				state: 'attention',
				detail: 'RESEND_WEBHOOK_SECRET is not set, so /api/webhook/resend answers 401 (no bounces, complaints or opens).',
				fix: 'In Resend → Webhooks, add <this app>/api/webhook/resend, then paste its signing secret in Settings → Sending.'
			};

	if (!cfg.apiKey) {
		return [
			{ ...keyRow, state: 'attention', detail: 'RESEND_API_KEY is not set.', fix: 'Paste it in Settings → Sending. Or in Cloudflare: Workers & Pages, this Worker, Settings, Variables and Secrets, add RESEND_API_KEY (from a terminal: `npx wrangler secret put RESEND_API_KEY`).' },
			{ ...domainsRow, state: 'attention', detail: 'Not checked: no API key.' },
			webhook
		];
	}

	const list = await resendGet(fetchFn, cfg.apiKey, '/domains');
	if (isRestrictedKey(list)) {
		return [
			{ ...keyRow, state: 'ready', detail: 'Resend accepted the key (sending access only).' },
			{
				...domainsRow,
				state: 'ready',
				detail: 'Not checked: a sending-only key can’t read domains. Domain status is off.',
				fix: 'Use a full-access key to see domain status here.'
			},
			webhook
		];
	}
	if (isRejectedKey(list)) {
		return [
			{ ...keyRow, state: 'attention', detail: 'Resend rejected the key.', fix: 'Create a key in Resend → API Keys and paste it in Settings → Sending.' },
			{ ...domainsRow, state: 'attention', detail: 'Not checked: the key check failed.' },
			webhook
		];
	}
	if (list.status !== 200) {
		const why = list.status === 0 ? (list as { error: string }).error : `HTTP ${list.status}`;
		return [
			{ ...keyRow, state: 'attention', detail: `Couldn't reach Resend: ${why}.`, fix: 'Try again in a minute.' },
			{ ...domainsRow, state: 'attention', detail: 'Not checked: Resend didn’t answer.' },
			webhook
		];
	}

	const domains = domainList(list.body);
	const verified = domains.filter((d) => String(d.status ?? '').toLowerCase() === 'verified');
	const rows: ProviderCheckRow[] = [{ ...keyRow, state: 'ready', detail: 'Resend accepted the key.' }];
	rows.push(
		verified.length
			? { ...domainsRow, state: 'ready', detail: `Verified: ${verified.map((d) => d.name).filter(Boolean).slice(0, 5).join(', ')}.` }
			: {
					...domainsRow,
					state: 'attention',
					detail: domains.length ? `No verified domain yet (${domains.map((d) => `${d.name}: ${d.status}`).slice(0, 5).join(', ')}).` : 'No domain in this Resend account.',
					fix: 'Add and verify your sending domain in Resend → Domains. The default From address must be on it.'
				}
	);
	rows.push(webhook);

	// Tracking is a per-domain setting in Resend. Warn when a verified domain disagrees with the
	// app's choice (only when Resend reports the fields).
	if (cfg.trackingBy) {
		const mismatched: string[] = [];
		for (const d of verified.slice(0, 5)) {
			const detail = d.id ? await resendGet(fetchFn, cfg.apiKey, `/domains/${encodeURIComponent(d.id)}`) : null;
			const full = (detail && detail.status === 200 ? (detail.body as ResendDomain) : d) ?? d;
			const opens = full.open_tracking;
			const clicks = full.click_tracking;
			if (typeof opens !== 'boolean' && typeof clicks !== 'boolean') continue;
			const resendTracks = opens === true || clicks === true;
			if (cfg.trackingBy === 'crm' ? resendTracks : opens === false && clicks === false) mismatched.push(String(full.name ?? d.name ?? ''));
		}
		if (mismatched.length) {
			rows.push({
				id: 'resend_tracking',
				group: 'postmark',
				label: 'Resend open and click tracking',
				state: 'attention',
				detail:
					cfg.trackingBy === 'crm'
						? `The CRM tracks opens and clicks, but Resend tracking is on for ${mismatched.join(', ')}: they would be counted twice for mail Resend tracks.`
						: `Resend tracking is off for ${mismatched.join(', ')}, so no opens or clicks arrive.`,
				fix:
					cfg.trackingBy === 'crm'
						? 'Turn open and click tracking off in Resend → Domains → your domain → Configuration.'
						: 'Turn open and click tracking on in Resend → Domains → your domain → Configuration, or choose By the CRM.'
			});
		}
	}
	return rows;
}

// ---------------------------------------------------------------------------------------

export function resendProvider(opts: ResendProviderOptions): MailProvider {
	const apiKey = opts.apiKey;
	const fetchFn = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
	const sleep = opts.sleep ?? defaultSleep;
	const streams = { broadcast: opts.broadcast || 'broadcast', transactional: opts.transactional || 'outbound' };
	// #764: kept across batches sent through this provider instance. One instance serves a whole
	// run (a heartbeat tick: every automation step, scheduled campaign, best-time and resend send),
	// so the wait before the next call (0 before the first) and the quota answer that stops further
	// calls cover the rest of that run. A later, smaller send in the run is not attempted after a
	// quota answer; the next run tries again.
	let pendingWait = 0;
	let quotaStop: SendResult | null = null;

	const provider: MailProvider = {
		id: 'resend',
		label: 'Resend',
		maxBatch: RESEND_MAX_BATCH,
		streams,
		capabilities: { tracking: true, suppressions: 'none', webhooks: true, inbound: false, domainApi: true, streams: false },

		async sendBatch(messages) {
			if (!messages.length) return [];
			const out: SendResult[] = [];
			for (let start = 0; start < messages.length; start += RESEND_MAX_BATCH) {
				out.push(...(await sendSplitting(messages.slice(start, start + RESEND_MAX_BATCH))));
			}
			return out;
		},

		async parseWebhook(request) {
			const mapped = await parseResendWebhook(request, opts.webhookSecret ?? '');
			const events: MailEvent[] = [];
			for (const m of mapped) {
				if (m.kind !== 'event') continue;
				events.push({
					type: m.type,
					...(m.type === 'bounce' ? { hard: !!m.hard } : {}),
					messageId: m.messageId,
					email: m.email,
					at: (m.payload.ReceivedAt ?? m.payload.DeliveredAt ?? m.payload.BouncedAt ?? null) as string | null,
					...(m.type === 'click' ? { link: (m.payload.OriginalLink as string) ?? null } : {}),
					dedupeKey: (m.payload.ID as string | null) ?? null,
					raw: m.payload
				});
			}
			return events;
		},

		async domainStatus(domain): Promise<DomainStatus> {
			const name = domain.trim().toLowerCase();
			const list = await resendGet(fetchFn, apiKey, '/domains');
			if (list.status !== 200) {
				const error = isRestrictedKey(list)
					? 'The Resend key has sending access only.'
					: isRejectedKey(list)
						? 'Resend rejected the API key.'
						: list.status === 0
							? (list as { error: string }).error
							: `HTTP ${list.status}`;
				return resendDomainStatus(name, null, error);
			}
			const hit = domainList(list.body).find((d) => String(d.name ?? '').toLowerCase() === name) ?? null;
			if (!hit?.id) return resendDomainStatus(name, hit);
			const detail = await resendGet(fetchFn, apiKey, `/domains/${encodeURIComponent(hit.id)}`);
			return resendDomainStatus(name, detail.status === 200 ? ((detail.body as ResendDomain) ?? hit) : hit);
		},

		async check(checkFetch = fetchFn): Promise<ProviderCheck> {
			const rows = await resendCheckRows({ apiKey, webhookSecret: opts.webhookSecret ?? '', trackingBy: provider.trackingBy }, checkFetch);
			const required = rows.filter((r) => r.group === 'required');
			const ok = required.every((r) => r.state === 'ready');
			const restricted = rows.some((r) => r.id === 'resend_domains' && r.detail.startsWith('Not checked: a sending-only key'));
			return {
				ok,
				summary: ok
					? restricted
						? 'Resend accepted the key. It has sending access only, so domain status is off.'
						: 'Resend accepted the key.'
					: required.find((r) => r.state !== 'ready')!.detail,
				rows
			};
		}
	};

	/**
	 * #745: one batch of ≤ 100. When Resend refuses the call as a whole because of a recipient address
	 * (nothing in it was accepted, see `sendOne`'s `refused`), the batch is split in halves, breadth
	 * first: every part of a level is sent, one after another, before any part is split again, so
	 * parts without a bad address are accepted early and only the parts still refused go deeper. Only
	 * a refused single message ends as a permanent error with Resend's message. Each part has its own
	 * idempotency key, `<batch key>-<start>-<end>` (its slice of this batch, absolute indices), so a
	 * retry of that part reuses it and no two parts share one. A part that ends on a timeout, a 409, a
	 * 429 or a 5xx is never split: its rows keep that retryable error and the rest of the level is
	 * still sent. At most `RESEND_SPLIT_MAX_CALLS` calls per batch; the parts not sent by then (all
	 * halves of a refused part) get `RESEND_SPLIT_LIMIT_ERROR` (not permanent). #764: calls after the
	 * first wait `pendingWait` (`RESEND_PART_GAP_MS`, or a rate-limited call's `retry-after`; the
	 * wait carries into the next batch through this provider), and every part keeps its own answer:
	 * a part with a good and a bad address that ends on a 429 isn't split, so both rows say what
	 * that 429 was (rate limit or quota), not the refusal. Once a call ends on a quota answer, no
	 * further call is made: the parts not sent yet (and every later batch through this provider)
	 * get that quota error. Rows already answered keep their own answer.
	 */
	async function sendSplitting(batch: OutboundMessage[]): Promise<SendResult[]> {
		const stopped = quotaStop;
		if (stopped) return batch.map(() => ({ ...stopped }));
		const batchKey = `crm-batch-${crypto.randomUUID()}`;
		const out: SendResult[] = new Array(batch.length);
		let callsLeft = RESEND_SPLIT_MAX_CALLS;
		let level: [number, number][] = [[0, batch.length]];
		while (level.length) {
			const next: [number, number][] = [];
			for (const [start, end] of level) {
				// Never sent (no call made for these rows), so the quota error is true for them.
				if (quotaStop) {
					for (let i = start; i < end; i++) out[i] = { ...quotaStop };
					continue;
				}
				if (callsLeft <= 0) {
					for (let i = start; i < end; i++) out[i] = { ok: false, error: RESEND_SPLIT_LIMIT_ERROR, permanent: false };
					continue;
				}
				callsLeft--;
				if (pendingWait > 0) await sleep(pendingWait);
				const whole = start === 0 && end === batch.length;
				const key = whole ? batchKey : `${batchKey}-${start}-${end}`;
				const r = await sendOne(batch.slice(start, end), key);
				pendingWait = Math.max(RESEND_PART_GAP_MS, r.waitMs ?? 0);
				if (r.quota) quotaStop = r.quota;
				if (r.refused && end - start > 1) {
					const mid = start + Math.ceil((end - start) / 2);
					next.push([start, mid], [mid, end]);
					continue;
				}
				// Each part's rows get that part's own answer (a 429 or a refusal of this call only).
				r.rows.forEach((res, i) => (out[start + i] = res));
			}
			level = next;
		}
		return out;
	}

	/** One `POST /emails/batch` (≤ 100), retried on 429 / 5xx / a dropped connection / 409
	 *  `concurrent_idempotent_requests` with the same idempotency key, so Resend sends each email at
	 *  most once. Once a 409 was seen, running out of attempts gives `RESEND_STILL_PROCESSING_ERROR`
	 *  (the earlier attempt may have sent the batch). A rejected key (401 / 403, or 400
	 *  `validation_error` "API key is invalid", `isRejectedKey`) fails every row once, not
	 *  permanently. `refused` = Resend refused the whole call for validation (422, or 400
	 *  `validation_error`), its message is about the `to` field (`refusedRecipientField`) and no
	 *  409 was seen, so nothing was accepted and splitting can isolate the bad message. A refused
	 *  `cc` / `bcc` / `reply_to` is not split: every row gets `resendFieldRefusedError(field)`. #764: once an
	 *  attempt timed out or lost its connection (`maybeSent`: Resend may have accepted it), a call
	 *  that ends on a 429 gives `RESEND_MAYBE_SENT_ERROR`, never a "Not sent" text. `quota` = the
	 *  plain quota row when the call ended on a quota answer, for the parts never sent. */
	async function sendOne(
		batch: OutboundMessage[],
		idempotencyKey: string
	): Promise<{ rows: SendResult[]; refused: boolean; waitMs?: number; quota?: SendResult }> {
		// #887: an earlier try of this call ended with no clear answer (timed out, dropped, a 5xx, still being processed): a
		// later refusal doesn't prove the messages weren't sent, so its rows are marked.
		let unclear = false;
		const mark = (r: SendResult): SendResult => (!r.ok && unclear && (!r.transport || neverLeftWorker(r.error)) ? { ...r, maybeSent: true } : r);
		const done = (rows: SendResult[], refused = false, waitMs?: number) => ({ rows: rows.map(mark), refused, ...(waitMs ? { waitMs } : {}) });
		// #764: set when the last attempt's answer was the request rate limit (reset at the top of
		// every attempt): the next call waits this long.
		let rateWait = 0;
		const body = JSON.stringify(batch.map(toResendEmail));
		let last: SendResult[] | null = null;
		let inFlight = false;
		let maybeSent = false;
		const stillProcessing = () => failAll(batch.length, RESEND_STILL_PROCESSING_ERROR, { permanent: false, code: 409 });
		const mayHaveSent = () => failAll(batch.length, RESEND_MAYBE_SENT_ERROR, { permanent: false, code: 429 });
		for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
			rateWait = 0;
			let res: Response;
			try {
				res = await fetchFn(`${RESEND_API}/emails/batch`, {
					method: 'POST',
					headers: {
						Accept: 'application/json',
						'Content-Type': 'application/json',
						Authorization: `Bearer ${apiKey}`,
						'User-Agent': USER_AGENT,
						'Idempotency-Key': idempotencyKey
					},
					body,
					signal: AbortSignal.timeout(TIMEOUT_MS)
				});
			} catch (e) {
				// #764: Resend may have accepted this attempt before the connection ended.
				const why = scrubKey((e instanceof Error ? e.message : String(e)).slice(0, 200), apiKey);
				// #887: a request the runtime refused to start never reached Resend.
				if (!neverLeftWorker(why)) maybeSent = unclear = true;
				last = failAll(batch.length, `Resend request failed: ${why}`, { permanent: false, transport: true });
				if (attempt < MAX_ATTEMPTS) await sleep(500);
				continue;
			}
			const parsed = await readJson(res);
			if (res.ok) {
				if (!parsed || typeof parsed !== 'object') return done(failAll(batch.length, 'Resend sent an unreadable answer.', { permanent: false, transport: true }));
				return done(fromResendBatch(batch.length, parsed));
			}
			const { name, message } = errorText(res.status, parsed);
			const text = scrubKey(`Resend ${name}: ${message}`, apiKey).slice(0, 300);
			if (res.status === 409 && name === 'concurrent_idempotent_requests') {
				// An earlier attempt with this key is still being processed: wait, then ask again.
				inFlight = unclear = true;
				last = stillProcessing();
				if (attempt < MAX_ATTEMPTS) await sleep(retryAfterMs(res));
				continue;
			}
			if (res.status === 429) {
				const kind = classify429(name, message);
				const error = rateErrorText(kind, name, message, apiKey);
				const notSent = failAll(batch.length, error, { permanent: false, code: 429 });
				// A quota: waiting won't help, so no retry, and no further call (`quota`). After a 409
				// or a dropped attempt the batch may have gone out: that stays the rows' error.
				if (kind !== 'rate_limit') {
					const quota: SendResult = { ok: false, error, permanent: false, code: 429 };
					return { ...done(inFlight ? stillProcessing() : maybeSent ? mayHaveSent() : notSent), quota };
				}
				// The request rate: retried with the same key after `retry-after`; never split.
				last = notSent;
				rateWait = retryAfterMs(res);
				if (attempt < MAX_ATTEMPTS) await sleep(rateWait);
				continue;
			}
			if (res.status >= 500) {
				unclear = true;
				last = failAll(batch.length, text, { permanent: false, code: res.status, transport: true });
				if (attempt < MAX_ATTEMPTS) await sleep(500);
				continue;
			}
			if (isRejectedKey({ status: res.status, body: parsed })) {
				// After a 409 the earlier attempt may have gone out: that stays the rows' error.
				if (inFlight) return done(stillProcessing());
				const why = scrubKey(`${RESEND_REJECTED_KEY_ERROR} (${name}: ${message}).`, apiKey).slice(0, 300);
				return done(failAll(batch.length, why, { permanent: false, code: res.status }));
			}
			const permanent = isPermanentSendError(res.status, name);
			const rawMessage = (parsed && typeof parsed === 'object' ? (parsed as ResendError).message : undefined) as unknown;
			const field = permanent && !inFlight && name !== 'missing_required_field' ? refusedRecipientField(rawMessage) : null;
			// #764: only the contact's own address (`to`) differs per message, so only a `to` refusal
			// splits. `cc` / `bcc` / `reply_to` are set by the sender the same way for every message:
			// every part would fail alike, so the call fails once, every row naming the field.
			const refused = field === 'to';
			const rowError =
				field && field !== 'to'
					? scrubKey(`${resendFieldRefusedError(field)} ${message}`, apiKey).slice(0, 300)
					: refused && batch.length === 1
						? scrubKey(`${RESEND_ADDRESS_REFUSED_ERROR} ${message}`, apiKey).slice(0, 300)
						: text;
			return done(failAll(batch.length, rowError, { permanent, code: res.status }), refused);
		}
		if (inFlight) return done(stillProcessing());
		// #764: out of attempts on the rate limit after a dropped attempt: it may have been sent.
		if (maybeSent && rateWait > 0) return done(mayHaveSent(), false, rateWait);
		return done(last ?? failAll(batch.length, 'Resend request failed.', { permanent: false, transport: true }), false, rateWait);
	}

	return withRecipientAllowlist(provider);
}
