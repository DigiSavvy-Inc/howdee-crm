import { fillRecipientTemplates } from './email';
import { HELD_SENDS_KEY, isHeldMessageId } from '$lib/recipient-allowlist';
import { neverCalledOut, outcomeUnknown } from './automation-send-claim';
import { signUnsub } from './token';
import { postmarkProvider, streamFields, toMailResult, type LinkTracking, type MailProvider, type MailResult, type MailStream, type OutboundMessage } from './mail';
import { buildCondCtx, hasConditionals } from '$lib/conditionals';
import { decorateLinks, loadLinkMatcher, type LinkMatcher } from './site-tracking';
import { signVisitorToken } from './track-token';
import { addCrmTracking, newTrackId } from './crm-tracking';
import { hasFormTags } from '$lib/form-embed';
import { hasCompanyTags } from '$lib/merge-tags';
import { companyMergeFields } from './company-metrics';
import { replyTagAddress } from './reply-tag';
import { listUnsubscribeHeaders, unsubscribeProblems, UNSUB_REFUSED_PREFIX } from '$lib/list-unsubscribe';

export type SendableRecipient = {
	/** contacts.id, or null for an address with no contact record (1:1 to a stranger). */
	id: number | null;
	email: string;
	name: string | null;
	first_name: string | null;
	last_name: string | null;
	company?: string | null;
	/** Comma-concatenated tag names + custom-field JSON — fuels per-recipient
	 *  conditional content (#62). Optional: senders without them get no conditionals. */
	tags?: string | null;
	meta?: string | null;
};

export type SendResult = {
	/** Newly accepted by Postmark in this call. */
	accepted: number;
	/** #536: recipients skipped because an earlier attempt already has an accepted row for
	 *  this campaign and pass (their result is ErrorCode 0, `ALREADY_SENT`). */
	skipped?: number;
	failed: number;
	/** #883: of `failed`, the messages whose outcome isn't known: the provider was asked and never
	 *  confirmed (a timeout, a broken answer), so they may have been sent. */
	unknown?: number;
	firstError: string | null;
	/** Per-recipient results, same order as `recipients` (Postmark's own result objects when
	 *  Postmark sent them). Lets callers (e.g. the automation engine) classify per-recipient
	 *  ErrorCodes as hard vs transient. */
	results: MailResult[];
};

export { listUnsubscribeHeaders, UNSUB_REFUSED_PREFIX };

/** #536: recipients per Postmark request = Postmark's batch limit, so each sendBatch call is
 *  exactly one request and its rows are written before the next one goes out. */
export const SEND_CHUNK = 500;

function chunk<T>(arr: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
	return out;
}

/**
 * Shared send path for broadcasts, 1:1 direct sends, and automation steps.
 *
 * Personalizes the (already-rendered) templates per recipient, sends them via Postmark
 * 500 at a time, and records one `recipients` row per recipient with its MessageID (the
 * webhook attribution key) right after its chunk returns (#536). Never throws on a Postmark
 * failure; with `skipAlreadySent`, a contact that already has an accepted row for this
 * campaign and pass is skipped, so calling it again after an interrupted send only sends to
 * the rest. Caller owns the `campaigns` row: create it first (so its
 * id can sign unsubscribe links), then update status/counts from the returned result.
 *
 * `unsubscribe: true` builds a per-recipient signed `/unsubscribe` URL and swaps the
 * `%%UNSUB_URL%%` placeholder, and adds the `List-Unsubscribe` / `List-Unsubscribe-Post`
 * one-click headers (#264); `false` uses an inert `#` (the no-footer template has no
 * placeholder anyway) and sends no unsubscribe headers.
 *
 * #373: with `unsubscribe: true` every message must carry its unsubscribe URL in the HTML
 * and the text and both headers — the broadcast stream uses custom unsubscribe handling, so
 * Postmark adds nothing. A message missing any of them is never handed to Postmark; it is
 * recorded as an error (`UNSUB_REFUSED_PREFIX`). 1:1 sends (`unsubscribe: false`) are exempt.
 */
export async function sendCampaignEmail(
	db: D1Database,
	opts: {
		/** #700: the sending provider. Omitted = a Postmark adapter for `token` + `stream`
		 *  (how every caller worked before providers existed). */
		provider?: MailProvider | null;
		/** Postmark server token — only read when `provider` is omitted. */
		token?: string;
		secret: string;
		baseUrl: string;
		campaignId: number;
		recipients: SendableRecipient[];
		subject: string;
		htmlTemplate: string;
		textTemplate: string;
		from: string;
		/** Stream name (Postmark). With a `provider`, prefer `streamKind`. */
		stream: string;
		/** #700: broadcast or transactional — the provider maps it to its own stream. */
		streamKind?: MailStream;
		trackOpens?: boolean;
		trackLinks?: 'None' | 'HtmlAndText' | 'HtmlOnly' | 'TextOnly';
		unsubscribe?: boolean;
		/** Postmark inbound address (e.g. abc@inbound.postmarkapp.com). When set, each
		 *  message gets a per-recipient Reply-To `<local>+c<cid>r<contact>s<sig>@<domain>` so a
		 *  reply's MailboxHash pins it to this campaign + contact (#38; signed since #743,
		 *  `reply-tag.ts`). */
		replyToInbound?: string;
		/** Explicit Reply-To. Wins over `replyToInbound` when both are set. */
		replyTo?: string;
		/** Bcc on every message (#159: the operator's copy of a conversation reply). */
		bcc?: string;
		/** Extra headers on every message (#159: In-Reply-To / References). */
		headers?: { Name: string; Value: string }[];
		/** #115: existing `recipients` row ids (same order as `recipients`) — the
		 *  best-time drain's claimed queue rows. Their message_id/status/error are filled
		 *  in place instead of inserting new rows. */
		recipientRowIds?: number[];
		/** #246: 'resend' stamps `recipients.send_pass` on the inserted rows (a resend to
		 *  non-openers). Omitted = NULL, which counts as the original send. */
		sendPass?: 'resend';
		/** #395: an automation step send — stamps `recipients.enrollment_id` (the pass) and
		 *  `enrollment_visit` (its jump_count) so the engine's already-sent guard is per visit. */
		enrollment?: { id: number; visit: number };
		/** #398: the A/B variant of an automation step send — stamps `recipients.ab_variant`. */
		abVariant?: 'a' | 'b';
		/** #536: skip recipients who already have an accepted row for this campaign's original
		 *  send (or this automation visit), so calling again after an interrupted send only
		 *  reaches the rest. Off by default: a caller that re-sends on purpose keeps doing so. */
		skipAlreadySent?: boolean;
		/** #806: `recipients.sent_at` on accepted rows (SQLite UTC text). Default: the clock now. */
		sentAt?: string;
		/** #883: called right before each provider request. Until the first call nothing can have been
		 *  sent, so a caller that catches an error knows which side of that line it is on. */
		onProviderCall?: () => void;
	}
): Promise<SendResult> {
	const {
		token,
		provider: givenProvider,
		streamKind,
		secret,
		baseUrl,
		campaignId,
		recipients,
		subject,
		htmlTemplate,
		textTemplate,
		from,
		stream,
		trackOpens = true,
		trackLinks = 'HtmlAndText',
		unsubscribe = true,
		replyToInbound,
		replyTo: explicitReplyTo,
		bcc,
		headers,
		recipientRowIds,
		sendPass,
		enrollment,
		abVariant,
		skipAlreadySent = false,
		sentAt = new Date().toISOString().replace('T', ' ').slice(0, 19),
		onProviderCall
	} = opts;

	// #700: every message goes through the provider. Without one, a Postmark adapter for the
	// token and the named stream — exactly the request this function always sent.
	const provider: MailProvider = givenProvider ?? postmarkProvider({ token: token ?? '', broadcast: stream, transactional: stream });
	const streamOf = streamKind ? { stream: streamKind } : streamFields(provider, stream);
	const linkTracking = LINK_TRACKING[trackLinks];
	// #701: open and click tracking by the CRM. The provider is asked not to track, and only
	// mail that carries our unsubscribe link (broadcasts, scheduled sends, resends, automation
	// emails) gets the pixel and signed links — a personal 1:1 email gets neither.
	const crmTracking = provider.trackingBy === 'crm';
	const crmOpens = crmTracking && unsubscribe && trackOpens && !!secret;
	const crmLinks = crmTracking && unsubscribe && linkTracking !== 'none' && !!secret;
	const messageTracking: { opens: boolean; links: LinkTracking } = crmTracking
		? { opens: false, links: 'none' }
		: { opens: trackOpens, links: linkTracking };
	const trackIds: (string | null)[] = new Array(recipients.length).fill(null);

	const inboundParts = replyToInbound ? replyToInbound.split('@') : null;
	const fixedReplyTo = explicitReplyTo?.trim() || '';
	// If the From carries a display name ("Jane Doe <jane@…>"), reuse it on the Reply-To so
	// mail clients show the person, not the raw tagged address.
	const fromName = /^\s*"?([^"<]+?)"?\s*<[^>]+>\s*$/.exec(from)?.[1]?.trim() ?? '';

	// Conditional content (#62): only pay the per-recipient evaluation when the
	// template actually contains {{#if}} / {{field:}} constructs.
	const conditional = hasConditionals(htmlTemplate) || hasConditionals(textTemplate) || hasConditionals(subject);

	// Site tracking (#151): links to an enabled tracking site carry a per-contact `dsv=`
	// token. Best-effort — a failed lookup sends undecorated links, never fails the send.
	let linkMatcher: LinkMatcher | null = null;
	try {
		linkMatcher = await loadLinkMatcher(db);
	} catch (e) {
		console.error('site tracking link lookup failed:', e);
	}
	let appHost: string | null = null;
	try {
		appHost = new URL(baseUrl).hostname;
	} catch {
		appHost = null;
	}

	// #170: {{company.*}} values, loaded only when a template uses them.
	let companyFields = new Map<number, Record<string, string>>();
	if (hasCompanyTags(subject) || hasCompanyTags(htmlTemplate) || hasCompanyTags(textTemplate)) {
		companyFields = await companyMergeFields(db, recipients.map((r) => r.id));
	}

	// #515: {{form:<slug>}} prefilled form links, signed per contact only when a template uses one.
	const formTags = hasFormTags(subject) || hasFormTags(htmlTemplate) || hasFormTags(textTemplate);

	// #536: retry safety. Rows already written for this campaign and pass: an `accepted` one
	// means that contact got the email on an earlier (interrupted) attempt → skip it; an `error`
	// one becomes the accepted row when this attempt succeeds. Best-time rows
	// (`recipientRowIds`) were claimed by the caller and are filled in place as before.
	const results: MailResult[] = new Array(recipients.length);
	const rowIds: (number | null)[] = recipients.map((_, i) => recipientRowIds?.[i] ?? null);
	const pending: number[] = [];
	let skipped = 0;
	// Opt-in (`skipAlreadySent`), and never for a resend: a campaign may be resent more than once
	// (#83), and resend rows carry no marker of which resend they belong to.
	const prior = skipAlreadySent && !recipientRowIds && sendPass !== 'resend' ? await priorRows(db, campaignId, enrollment) : null;
	recipients.forEach((r, i) => {
		const hit = prior ? ((r.id != null ? prior.get(`c:${r.id}`) : undefined) ?? prior.get(`e:${r.email.trim().toLowerCase()}`)) : undefined;
		if (hit?.status === 'accepted') {
			results[i] = { ErrorCode: 0, Message: ALREADY_SENT, ...(hit.message_id ? { MessageID: hit.message_id } : {}) };
			skipped++;
			return;
		}
		if (hit) rowIds[i] = hit.id;
		pending.push(i);
	});

	const messages: OutboundMessage[] = new Array(recipients.length);
	const refused: (string | null)[] = new Array(recipients.length).fill(null);
	for (const i of pending) {
		const r = recipients[i];
		const unsubToken = unsubscribe
			? encodeURIComponent(await signUnsub(secret, { c: campaignId, k: r.id, e: r.email }))
			: null;
		const unsubUrl = unsubToken ? `${baseUrl}/unsubscribe?t=${unsubToken}` : '#';
		// #264: RFC 8058 one-click headers on every send that carries our unsubscribe link,
		// so Postmark's own footer link + headers can be switched off on the stream.
		const msgHeaders = [
			...(headers ?? []),
			...(unsubToken ? listUnsubscribeHeaders(`${baseUrl}/unsubscribe/one-click?t=${unsubToken}`) : [])
		];
		// #743: the tag is signed, so a reply is filed under the contact it was sent to. No
		// secret (or an address too long to tag) → the plain inbound address, matched by sender.
		const replyAddr =
			inboundParts && inboundParts.length === 2
				? ((await replyTagAddress(replyToInbound!, (secret ?? '').trim(), campaignId, r.id ?? 0)) ?? replyToInbound)
				: undefined;
		// An explicit Reply-To (#108) wins; else the tagged inbound address, with the From's name.
		const replyTo = fixedReplyTo
			? fixedReplyTo
			: replyAddr
				? fromName ? `${fromName} <${replyAddr}>` : replyAddr
				: undefined;
		const ctx = conditional ? buildCondCtx(r.tags, r.meta) : null;
		// #515: {{form:<slug>}} = the form link signed for this contact (the `dsv=` link token).
		const formToken = formTags && r.id && secret ? await signVisitorToken(secret.trim(), { c: r.id }) : null;
		const filled = fillRecipientTemplates(
			{ subject, html: htmlTemplate, text: textTemplate },
			unsubUrl,
			{ ...r, companyFields: r.id ? companyFields.get(r.id) : null, ...(formTags ? { formBase: baseUrl, formToken } : {}) },
			ctx
		);
		if (linkMatcher && r.id && secret) {
			filled.html = decorateLinks(filled.html, linkMatcher, await signVisitorToken(secret.trim(), { c: r.id }), appHost);
		}
		// #701: after personalisation and link decoration, so the signed link carries the final URL.
		if (crmOpens || crmLinks) {
			const trackId = newTrackId();
			trackIds[i] = trackId;
			filled.html = await addCrmTracking(filled.html, { base: baseUrl, secret: secret.trim(), trackId, links: crmLinks, opens: crmOpens });
		}
		messages[i] = {
			from,
			to: r.email,
			...(replyTo ? { replyTo } : {}),
			...(bcc ? { bcc } : {}),
			...(msgHeaders.length ? { headers: msgHeaders.map((h) => ({ name: h.Name, value: h.Value })) } : {}),
			subject: filled.subject,
			html: filled.html,
			text: filled.text,
			...streamOf,
			tracking: messageTracking,
			metadata: { campaignId, contactId: r.id }
		};
		const problems = unsubscribe ? unsubscribeProblems({ html: filled.html, text: filled.text, headers: msgHeaders }, unsubUrl) : [];
		refused[i] = problems.length ? `${UNSUB_REFUSED_PREFIX}: ${problems.join('; ')}.` : null;
	}
	if (refused.some(Boolean)) console.error(`campaign ${campaignId}: ${refused.filter(Boolean).length} message(s) refused, unsubscribe path incomplete`);

	// #883: a contact deleted while this send runs must not fail the row write (and with it the
	// record of mail that went out): the reference is NULLed, as unsubscribe.ts does.
	const insert = db.prepare(
		`INSERT INTO recipients (campaign_id, contact_id, email, message_id, status, error, send_pass, enrollment_id, enrollment_visit, ab_variant, provider, track_id, sent_at)
		 VALUES (?, (SELECT id FROM contacts WHERE id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
	);
	// #700: `provider` = who holds the message id (the webhook join key). #701: `track_id` = the
	// id inside the CRM's pixel / links (only on accepted rows — a failed message reached nobody).
	const update = db.prepare(`UPDATE recipients SET message_id = ?, status = ?, error = ?, provider = ?, track_id = ?, sent_at = ? WHERE id = ?`);
	let accepted = 0;
	let unknown = 0;
	let firstError: string | null = null;

	// #536: one provider request per chunk, and that chunk's rows are written right after it
	// returns — so mail that went out always has its row (MessageID = the webhook join key),
	// even when a later chunk fails or the Worker dies. A failed request (sendBatch reports it
	// as error results; a throw is caught here too) marks only its own chunk as errors.
	// #373: refused messages never go to Postmark.
	for (const part of chunk(pending, Math.min(SEND_CHUNK, provider.maxBatch || SEND_CHUNK))) {
		const toSend = part.filter((i) => !refused[i]);
		let sent: (MailResult | undefined)[] = [];
		if (toSend.length) {
			onProviderCall?.();
			try {
				sent = ((await provider.sendBatch(toSend.map((i) => messages[i]))) ?? []).map(toMailResult);
			} catch (e) {
				const why = `${provider.label} request failed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300);
				sent = toSend.map(() => ({ ErrorCode: -1, Message: why, Transport: true }));
			}
		}
		// #883: answers that leave open whether the message was sent: outcomeUnknown (#887), the one
		// test the automation engine uses too. A request the runtime says never left the Worker is
		// counted here as well: the engine gives that step back and sends it later, but a campaign
		// has no such retry, so its owner is asked to check.
		const unconfirmed = new Set<number>();
		toSend.forEach((i, k) => {
			results[i] = sent[k] ?? { ErrorCode: -1, Message: 'No response' };
			if (outcomeUnknown(sent[k]) || neverCalledOut(sent[k])) unconfirmed.add(i);
		});
		unknown += unconfirmed.size;
		const rows = part.map((i) => {
			const r = recipients[i];
			const res = refused[i] ? { ErrorCode: -1, Message: refused[i]! } : results[i];
			results[i] = res;
			const ok = res.ErrorCode === 0;
			if (ok) accepted++;
			else if (!firstError) firstError = res.Message ?? 'Unknown error';
			// A claimed best-time row is always filled in; an earlier attempt's error row is turned
			// into the accepted row when this attempt succeeds (one row per recipient), else a new
			// error row records this attempt too.
			const rowId = recipientRowIds ? rowIds[i] : ok ? rowIds[i] : null;
			const trackId = ok ? trackIds[i] : null;
			const rowError = ok ? null : unconfirmed.has(i) ? unconfirmedRowError(res.Message) : res.Message;
			if (rowId != null) return update.bind(res.MessageID ?? null, ok ? 'accepted' : 'error', rowError, provider.id, trackId, ok ? sentAt : null, rowId);
			return insert.bind(
				campaignId,
				r.id,
				r.email,
				res.MessageID ?? null,
				ok ? 'accepted' : 'error',
				rowError,
				sendPass ?? null,
				enrollment?.id ?? null,
				enrollment ? enrollment.visit : null,
				abVariant ?? null,
				provider.id,
				trackId,
				ok ? sentAt : null
			);
		});
		// #883: the provider has answered for this chunk. If a row write still fails (the rows are
		// written 50 at a time, each batch all or nothing), the other batches of the chunk are still
		// written, then sending stops (no later chunk goes out) and the caller gets a SendRecordError:
		// some of this chunk may have been sent without a record, so nothing may send this campaign
		// again by itself. Not retried here: a write whose answer was lost may have landed.
		let unrecorded = 0;
		for (const rowPart of chunk(rows, 50)) {
			try {
				await db.batch(rowPart);
			} catch (e) {
				unrecorded += rowPart.length;
				console.error(`campaign ${campaignId}: recording ${rowPart.length} sent row(s) failed:`, e instanceof Error ? e.message : String(e));
			}
		}
		if (unrecorded) throw new SendRecordError(unrecorded, accepted, unknown);
		// #811: the test allowlist held some of these: remember that held rows exist (one key), so
		// the campaign page counts them only on an install that ever held mail. Best-effort: the
		// rows are written, so a failure here must not look like a failed send.
		if (toSend.some((i) => isHeldMessageId(results[i]?.MessageID))) {
			try {
				await db.prepare(`INSERT OR IGNORE INTO app_state (key, value) VALUES ('${HELD_SENDS_KEY}', '1')`).run();
			} catch (e) {
				console.error('held-sends marker write failed:', e instanceof Error ? e.message : String(e));
			}
		}
	}

	return { accepted, skipped, failed: recipients.length - accepted - skipped, unknown, firstError, results };
}

const LINK_TRACKING: Record<'None' | 'HtmlAndText' | 'HtmlOnly' | 'TextOnly', LinkTracking> = {
	None: 'none',
	HtmlAndText: 'html_and_text',
	HtmlOnly: 'html_only',
	TextOnly: 'text_only'
};

/**
 * #883: thrown by sendCampaignEmail when the provider answered for a chunk but its recipients
 * rows could not all be written. Mail may have gone out without a record, so a caller must never
 * send the campaign (or resend) again by itself, and must not say "not sent".
 * `unrecorded` = rows that could not be written; `providerAccepted` = messages the provider
 * accepted in this call so far (recorded or not); `unknown` = messages it never confirmed.
 * `mayHaveSent` is false only when the provider refused every message, so nobody was mailed.
 */
export class SendRecordError extends Error {
	readonly unrecorded: number;
	readonly providerAccepted: number;
	readonly unknown: number;
	readonly mayHaveSent: boolean;
	constructor(unrecorded: number, providerAccepted: number, unknown = 0) {
		const mayHaveSent = providerAccepted > 0 || unknown > 0;
		super(
			!mayHaveSent
				? `The sending provider refused every email it was given, and ${unrecorded} refusal${unrecorded === 1 ? '' : 's'} could not be recorded. Sending stopped and will not be retried.`
				: withUnconfirmed(`The sending provider took ${providerAccepted} email${providerAccepted === 1 ? '' : 's'}, but ${unrecorded} could not be recorded, so some people may have been sent this email without a record. Sending stopped and will not be retried.`, unknown)
		);
		this.name = 'SendRecordError';
		this.unrecorded = unrecorded;
		this.providerAccepted = providerAccepted;
		this.unknown = unknown;
		this.mayHaveSent = mayHaveSent;
	}
}

const endSentence = (text: string) => (/[.!?]$/.test(text.trimEnd()) ? text.trimEnd() : `${text.trimEnd()}.`);

/** #883: `text`, plus how many messages the provider never confirmed (unchanged for none). */
export function withUnconfirmed(text: string, unknown: number | undefined): string {
	return unknown ? `${endSentence(text)} ${unknown} may have been sent: the provider did not confirm.` : text;
}

/** #883: what a recipients row says when the provider never confirmed that message. The best-time
 *  drain finds these rows by this text when it closes a campaign. */
export const UNCONFIRMED_ROW_NOTE = 'It may have been sent: the provider did not confirm.';
export const unconfirmedRowError = (message: string | undefined) => `${endSentence(message ?? 'No response')} ${UNCONFIRMED_ROW_NOTE}`;

/** Result message for a recipient skipped because an earlier attempt already sent to them. */
export const ALREADY_SENT = 'Already sent';

type PriorRow = { id: number; contact_id: number | null; email: string; status: string; message_id: string | null };

/** #536: this campaign's existing accepted / error rows for the same pass, keyed by
 *  `c:<contact id>` and `e:<lowercased email>` (an accepted row wins over an error one).
 *  Pass = the automation visit (enrollment + jump count) for step sends, else the original
 *  send (`send_pass` NULL / 'original'). */
async function priorRows(
	db: D1Database,
	campaignId: number,
	enrollment: { id: number; visit: number } | undefined
): Promise<Map<string, PriorRow>> {
	const [passSql, passBinds]: [string, number[]] = enrollment
		? ['enrollment_id = ? AND COALESCE(enrollment_visit, 0) = ?', [enrollment.id, enrollment.visit]]
		: ["(send_pass IS NULL OR send_pass = 'original') AND enrollment_id IS NULL", []];
	const rows = await db
		.prepare(
			`SELECT id, contact_id, email, status, message_id FROM recipients
			 WHERE campaign_id = ? AND status IN ('accepted', 'error') AND ${passSql}
			 ORDER BY id`
		)
		.bind(campaignId, ...passBinds)
		.all<PriorRow>();
	const map = new Map<string, PriorRow>();
	const put = (key: string, row: PriorRow) => {
		const seen = map.get(key);
		if (!seen || (seen.status !== 'accepted' && row.status === 'accepted')) map.set(key, row);
	};
	for (const row of rows.results) {
		if (row.contact_id != null) put(`c:${row.contact_id}`, row);
		put(`e:${String(row.email).trim().toLowerCase()}`, row);
	}
	return map;
}
