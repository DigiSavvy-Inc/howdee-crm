// #811: tools for testing an automation end to end (docs/automation-testing.md).
//
//   ageAutomation / ageContact — "Move time forward": make everything that happened to the
//                  contacts N older (test-ageing.ts), so every window ages together.
//   simulateEvent — record an event as if the contact did it, through the same code a real one
//                  goes through, with a payload shaped like the real one.
//   contactSends  — the contact's sends (newest first) the simulate form picks from.
//
// "Skip this wait" works on every install and lives in skip-wait.ts (re-exported here).
//
// The test tools exist only while the install sets AUTOMATION_TEST_TOOLS=1 AND a recipient
// allowlist (`testToolsOn`); the routes check it and answer 404 otherwise. Every simulated event
// and every ageing is written to `test_tool_log` with who did it.
import { ingestMailEvent, type EventRecipient } from './mail-event-ingest';
import { displayLinkText } from '$lib/link-display';
import { getEngagementConfig } from './engagement';
import { storeSiteEvent } from './site-event-store';
import { replyReactions } from './reply-reactions';
import { getForm } from './forms';
import { handleSubmission, type SubmitEnv } from './form-submit';
import { unsubscribeAll } from './unsubscribe';
import { isAutoReply } from './auto-reply';
import { signUnsub } from './token';
import { emailField } from '$lib/forms';
import { sqliteUtc } from './businessdays';
import { ageContacts, type AgeResult } from './test-ageing';
import { isHeldMessageId } from '$lib/recipient-allowlist';
import {
	durationText,
	isSimulatedEventType,
	SHIFT_MAX_SECONDS,
	SHIFT_MIN_SECONDS,
	SHIFT_RANGE_ERROR,
	SIMULATED_EVENTS,
	simulatedEventLabel,
	testToolsOn,
	type SimulatedEventType
} from '$lib/test-tools';

export { testToolsOn };
export { skipWait, skipStatus, SKIP_MESSAGES, type SkipWaitResult } from './skip-wait';

/** Who did it: `@login` for a signed-in user, `key:<label>` for a Data API key. */
export function userActor(user: { github_login?: string | null; name?: string | null } | null | undefined): string {
	const login = (user?.github_login ?? '').trim();
	return login ? `@${login}` : (user?.name ?? '').trim() || 'an admin';
}
export function keyActor(key: { label?: string | null; id: number }): string {
	return `key:${(key.label ?? '').trim() || key.id}`;
}

// --- the log

export type TestToolAction = 'simulate_event' | 'age_automation' | 'age_contact' | 'run_engine';
export type TestToolLogRow = { id: number; created_at: string; actor: string; action: string; target_type: string; target_id: number; detail: string | null };

export function logStatement(
	db: D1Database,
	actor: string,
	action: TestToolAction,
	target: { type: 'contact' | 'automation' | 'install'; id: number },
	detail: Record<string, unknown>,
	now: Date
) {
	return db
		.prepare('INSERT INTO test_tool_log (created_at, actor, action, target_type, target_id, detail) VALUES (?, ?, ?, ?, ?, ?)')
		.bind(sqliteUtc(now), actor.slice(0, 200), action, target.type, target.id, JSON.stringify(detail).slice(0, 1000));
}

/** The latest entries for one target, newest first. Empty before migration 0150. */
export async function recentTestToolLog(db: D1Database, target: { type: 'contact' | 'automation'; id: number }, limit = 10): Promise<TestToolLogRow[]> {
	try {
		return (
			await db
				.prepare('SELECT id, created_at, actor, action, target_type, target_id, detail FROM test_tool_log WHERE target_type = ? AND target_id = ? ORDER BY id DESC LIMIT ?')
				.bind(target.type, target.id, limit)
				.all<TestToolLogRow>()
		).results;
	} catch {
		return []; // before migration 0150
	}
}

/** One plain line for a log row. */
export function logRowText(r: TestToolLogRow): string {
	let d: Record<string, unknown> = {};
	try {
		d = r.detail ? JSON.parse(r.detail) : {};
	} catch {
		/* shown without detail */
	}
	if (r.action === 'age_automation' || r.action === 'age_contact') {
		const secs = Number(d.seconds) || 0;
		const n = Number(d.contacts) || 0;
		const who = r.action === 'age_contact' ? 'this contact' : `${n} ${n === 1 ? 'contact' : 'contacts'}`;
		return `${r.actor} moved time forward ${durationText(secs)} for ${who}`;
	}
	if (r.action === 'run_engine') return `${r.actor} ran the engine`;
	return `${r.actor} simulated “${simulatedEventLabel(String(d.type ?? ''))}”`;
}

// --- move time forward (ageing)

export type AgeToolResult = ({ ok: true } & AgeResult) | { ok: false; status: number; error: string };

function checkSeconds(seconds: number): string | null {
	return !Number.isInteger(seconds) || seconds < SHIFT_MIN_SECONDS || seconds > SHIFT_MAX_SECONDS ? SHIFT_RANGE_ERROR : null;
}

/**
 * "Move time forward by N" for one automation: everything that happened to the contacts currently
 * in it (an active pass) becomes N older. Passes whose wait has then ended are due at once (a test
 * install: no spread). One log row.
 */
export async function ageAutomation(db: D1Database, automationId: number, seconds: number, actor: string, now: Date = new Date()): Promise<AgeToolResult> {
	const bad = checkSeconds(seconds);
	if (bad) return { ok: false, status: 400, error: bad };
	const a = await db.prepare('SELECT id FROM automations WHERE id = ?').bind(automationId).first<{ id: number }>();
	if (!a) return { ok: false, status: 404, error: 'Automation not found.' };
	const ids = (
		await db.prepare("SELECT DISTINCT contact_id FROM automation_enrollments WHERE automation_id = ? AND status = 'active'").bind(automationId).all<{ contact_id: number }>()
	).results.map((r) => r.contact_id);
	const res = await ageContacts(db, ids, seconds, {
		now,
		automationId,
		note: `Time moved forward ${durationText(seconds)} by ${actor}: everything before now is ${durationText(seconds)} older`,
		extra: [logStatement(db, actor, 'age_automation', { type: 'automation', id: automationId }, { seconds, contacts: ids.length }, now)]
	});
	return { ok: true, ...res };
}

/** "Age this contact by N": the same for one contact. */
export async function ageContact(db: D1Database, contactId: number, seconds: number, actor: string, now: Date = new Date()): Promise<AgeToolResult> {
	const bad = checkSeconds(seconds);
	if (bad) return { ok: false, status: 400, error: bad };
	const c = await db.prepare('SELECT id FROM contacts WHERE id = ?').bind(contactId).first<{ id: number }>();
	if (!c) return { ok: false, status: 404, error: 'Contact not found.' };
	const busy = await db
		.prepare("SELECT 1 FROM automation_enrollments WHERE contact_id = ? AND status = 'active' AND claimed_until > ? LIMIT 1")
		.bind(contactId, sqliteUtc(now))
		.first();
	if (busy) return { ok: false, status: 409, error: 'The heartbeat is working on this contact right now. Try again in a moment.' };
	const res = await ageContacts(db, [contactId], seconds, {
		now,
		note: `Time moved forward ${durationText(seconds)} by ${actor} for this contact: everything before now is ${durationText(seconds)} older`,
		extra: [logStatement(db, actor, 'age_contact', { type: 'contact', id: contactId }, { seconds, contacts: 1 }, now)]
	});
	if (res.skipped) return { ok: false, status: 409, error: 'The heartbeat is working on this contact right now. Try again in a moment.' };
	return { ok: true, ...res };
}

// --- the contact's sends

export type ContactSend = { campaign_id: number; recipient_id: number; subject: string; sent_at: string | null; held: boolean; links: string[] };

/** Links of an email body, without our unsubscribe link, in order, once each. */
export function linksIn(html: string | null | undefined): string[] {
	const out: string[] = [];
	for (const m of (html ?? '').matchAll(/href\s*=\s*"(https?:\/\/[^"]+)"/gi)) {
		const u = m[1].replace(/&amp;/g, '&');
		if (/\/unsubscribe/i.test(u) || out.includes(u)) continue;
		out.push(u);
	}
	return out;
}

/** The contact's accepted sends, newest first (the simulate form's email picker). */
export async function contactSends(db: D1Database, contactId: number, limit = 20): Promise<ContactSend[]> {
	const rows = await db
		.prepare(
			`SELECT r.id AS recipient_id, r.campaign_id, r.message_id, COALESCE(r.sent_at, c.sent_at) AS sent_at, c.subject, c.body_html
			 FROM recipients r JOIN campaigns c ON c.id = r.campaign_id
			 WHERE r.contact_id = ? AND r.status = 'accepted' AND r.message_id IS NOT NULL
			 ORDER BY r.id DESC LIMIT ?`
		)
		.bind(contactId, limit)
		.all<{ recipient_id: number; campaign_id: number; message_id: string; sent_at: string | null; subject: string | null; body_html: string | null }>();
	return rows.results.map((r) => ({
		campaign_id: r.campaign_id,
		recipient_id: r.recipient_id,
		subject: r.subject ?? '(no subject)',
		sent_at: r.sent_at,
		held: isHeldMessageId(r.message_id),
		links: linksIn(r.body_html).slice(0, 20)
	}));
}

// --- simulate an event

export type SimulateInput = {
	type: SimulatedEventType;
	campaign_id?: number | null;
	url?: string | null;
	site_id?: number | null;
	path?: string | null;
	form_id?: number | null;
	answers?: Record<string, unknown> | null;
	subject?: string | null;
	text?: string | null;
	from_email?: string | null;
};

export type SimulateResult = { ok: true; type: SimulatedEventType; detail: string } | { ok: false; status: number; error: string };

export type SimulateCtx = {
	actor: string;
	env: SubmitEnv & { SESSION_SECRET?: string };
	/** The CRM's own origin: form submissions and the email's unsubscribe link. */
	baseUrl: string;
	waitUntil?: (p: Promise<unknown>) => void;
	now?: Date;
};

const isInt = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v > 0;

/** The request body → input, or an error message. */
export function parseSimulateInput(body: unknown): SimulateInput | string {
	if (!body || typeof body !== 'object' || Array.isArray(body)) return 'Send a JSON object.';
	const b = body as Record<string, unknown>;
	if (!isSimulatedEventType(b.type)) return `type must be one of ${SIMULATED_EVENTS.map((e) => e.value).join(', ')}.`;
	const optInt = (k: string) => (b[k] == null || b[k] === '' ? null : Number(b[k]));
	const out: SimulateInput = { type: b.type };
	for (const k of ['campaign_id', 'site_id', 'form_id'] as const) {
		const n = optInt(k);
		if (n !== null && !isInt(n)) return `${k} must be a positive whole number.`;
		out[k] = n;
	}
	for (const k of ['url', 'path', 'subject', 'text', 'from_email'] as const) {
		if (b[k] != null && typeof b[k] !== 'string') return `${k} must be text.`;
		out[k] = (b[k] as string | undefined)?.trim() || null;
	}
	if (b.answers != null) {
		if (typeof b.answers !== 'object' || Array.isArray(b.answers)) return 'answers must be an object.';
		out.answers = b.answers as Record<string, unknown>;
	}
	return out;
}

type Recip = EventRecipient & { message_id: string; body_html: string | null };

const OPEN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const PROXY_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Mail/3826';
const SCANNER_UA = 'Mozilla/5.0 (compatible; link scanner)';

const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');

/**
 * Record one event as if the contact did it. Mail events go through `ingestMailEvent` (the
 * webhook's own path) with Postmark-shaped payloads on one of the contact's sends (the newest, or
 * `campaign_id`); a visit through `storeSiteEvent` (the tracking beacon's); a form submission
 * through `handleSubmission` (the public form's); an unsubscribe through `unsubscribeAll` (the
 * email link's page); a reply is stored like an inbound one (not forwarded) and runs
 * `replyReactions` (the inbound webhook's). Nothing is sent. One log row per call.
 */
export async function simulateEvent(db: D1Database, contactId: number, input: SimulateInput, ctx: SimulateCtx): Promise<SimulateResult> {
	const now = ctx.now ?? new Date();
	const contact = await db
		.prepare('SELECT id, email, tracking_optout FROM contacts WHERE id = ?')
		.bind(contactId)
		.first<{ id: number; email: string; tracking_optout: number | null }>();
	if (!contact) return { ok: false, status: 404, error: 'Contact not found.' };

	const res = await runSimulation(db, contact, input, ctx, now);
	if (res.ok) {
		await logStatement(db, ctx.actor, 'simulate_event', { type: 'contact', id: contactId }, { type: input.type, detail: res.detail }, now).run();
	}
	return res;
}

async function sendFor(db: D1Database, contactId: number, campaignId: number | null | undefined): Promise<Recip | { status: number; error: string }> {
	const r = await db
		.prepare(
			`SELECT r.id, r.campaign_id, r.contact_id, r.email, r.message_id, c.body_html FROM recipients r JOIN campaigns c ON c.id = r.campaign_id
			 WHERE r.contact_id = ? AND r.status = 'accepted' AND r.message_id IS NOT NULL ${campaignId ? 'AND r.campaign_id = ?' : ''}
			 ORDER BY r.id DESC LIMIT 1`
		)
		.bind(...(campaignId ? [contactId, campaignId] : [contactId]))
		.first<Recip>();
	if (r) return r;
	if (campaignId) return { status: 400, error: 'That email was not sent to this contact. Pick one of their sends.' };
	return { status: 409, error: 'No email was sent to this contact yet, so there is nothing to attach this to.' };
}

async function runSimulation(
	db: D1Database,
	contact: { id: number; email: string; tracking_optout: number | null },
	input: SimulateInput,
	ctx: SimulateCtx,
	now: Date
): Promise<SimulateResult> {
	const type = input.type;
	const needsEmail = SIMULATED_EVENTS.find((e) => e.value === type)?.needsEmail ?? false;

	if (needsEmail) {
		const r = await sendFor(db, contact.id, input.campaign_id);
		if ('error' in r) return { ok: false, ...r };
		const recipient: EventRecipient = { id: r.id, campaign_id: r.campaign_id, contact_id: r.contact_id, email: r.email };
		const common = { MessageID: r.message_id, Recipient: r.email, Tag: '', MessageStream: 'broadcast', Metadata: {} };
		const ingest = (payload: Record<string, unknown>, kind: string, at: Date) =>
			ingestMailEvent(db, { payload, type: kind, messageId: r.message_id, email: r.email, recipient, label: 'test tools', context: kind, now: at, recordedAt: sqliteUtc(at) });
		const subject = `email ${r.campaign_id}`;

		if (type === 'delivered') {
			await ingest({ RecordType: 'Delivery', ...common, DeliveredAt: iso(now), Details: 'Test: delivered' }, 'delivery', now);
			return { ok: true, type, detail: subject };
		}

		if (type === 'opened' || type === 'opened_proxy' || type === 'opened_fast') {
			let openAt = now;
			if (type === 'opened_fast') {
				// Delivered a few seconds before the open, so the "first open within a minute of the
				// delivery" rule (an automatic open) is what classes it, not the user agent.
				const d = await db.prepare(`SELECT MIN(recorded_at) AS at FROM events WHERE recipient_id = ? AND type = 'delivery'`).bind(r.id).first<{ at: string | null }>();
				if (d?.at) openAt = new Date(Date.parse(`${d.at.replace(' ', 'T')}Z`) + 20_000);
				else await ingest({ RecordType: 'Delivery', ...common, DeliveredAt: iso(new Date(now.getTime() - 20_000)), Details: 'Test: delivered' }, 'delivery', new Date(now.getTime() - 20_000));
			}
			const prior = await db.prepare(`SELECT 1 FROM events WHERE recipient_id = ? AND type = 'open' LIMIT 1`).bind(r.id).first();
			const proxy = type === 'opened_proxy';
			await ingest(
				{
					RecordType: 'Open',
					...common,
					ReceivedAt: iso(openAt),
					FirstOpen: type === 'opened_fast' ? true : !prior,
					Platform: proxy ? 'Desktop' : 'WebMail',
					ReadSeconds: 0,
					UserAgent: proxy ? PROXY_UA : OPEN_UA,
					Client: proxy ? { Name: 'Apple Mail', Family: 'Apple Mail', Company: 'Apple' } : { Name: 'Chrome', Family: 'Chrome', Company: 'Google' },
					OS: proxy ? { Name: 'macOS', Family: 'macOS' } : { Name: 'Windows 10', Family: 'Windows' },
					Geo: {}
				},
				'open',
				openAt
			);
			return { ok: true, type, detail: subject };
		}

		if (type === 'clicked') {
			const links = linksIn(r.body_html);
			const url = input.url || links[0] || 'https://example.test/';
			if (!/^https?:\/\//i.test(url)) return { ok: false, status: 400, error: 'The link must start with http:// or https://.' };
			await ingest({ RecordType: 'Click', ...common, ReceivedAt: iso(now), UserAgent: OPEN_UA, OriginalLink: url, ClickLocation: 'HTML', Platform: 'Desktop', Geo: {} }, 'click', now);
			// #833: the log and the response show the link like every other surface.
			return { ok: true, type, detail: displayLinkText(url).slice(0, 200) };
		}

		if (type === 'clicked_scanner') {
			// A security scanner fetches the links of the email right away, the unsubscribe link
			// among them: the same second, every link of the email (up to what the burst rule needs)
			// plus the email's own unsubscribe link (the pair the detector looks for).
			const need = Math.max(2, (await getEngagementConfig(db)).scannerMinLinks);
			const secret = (ctx.env.SESSION_SECRET ?? '').trim();
			const unsub = secret
				? `${ctx.baseUrl}/unsubscribe?t=${encodeURIComponent(await signUnsub(secret, { c: r.campaign_id, k: contact.id, e: r.email }, now.getTime()))}`
				: `${ctx.baseUrl}/unsubscribe/one-click`;
			const burst = [unsub, ...linksIn(r.body_html).slice(0, need)];
			for (const url of burst) {
				await ingest({ RecordType: 'Click', ...common, ReceivedAt: iso(now), UserAgent: SCANNER_UA, OriginalLink: url, ClickLocation: 'HTML', Platform: 'Unknown', Geo: {} }, 'click', now);
			}
			return { ok: true, type, detail: `${burst.length} links` };
		}

		if (type === 'bounced') {
			await ingest(
				{
					RecordType: 'Bounce',
					...common,
					ID: Math.floor(now.getTime() / 1000),
					Type: 'HardBounce',
					TypeCode: 1,
					Name: 'Hard bounce',
					Email: r.email,
					Description: 'Test: the server was unable to deliver your message.',
					Details: 'smtp;550 5.1.1 The email account that you tried to reach does not exist.',
					BouncedAt: iso(now),
					Inactive: true,
					CanActivate: true
				},
				'bounce',
				now
			);
			return { ok: true, type, detail: subject };
		}

		if (type === 'spam') {
			await ingest(
				{ RecordType: 'SpamComplaint', ...common, ID: Math.floor(now.getTime() / 1000), Type: 'SpamComplaint', TypeCode: 512, Name: 'Spam complaint', Email: r.email, BouncedAt: iso(now), Inactive: true },
				'spam',
				now
			);
			return { ok: true, type, detail: subject };
		}

		// unsubscribed: the contact opens the email's unsubscribe link (stored like the tracked click
		// on it) and confirms on the page, which runs the page's own unsubscribe. The provider's
		// suppression list is not touched (a test install), so the address can still be tested.
		const page = `${ctx.baseUrl}/unsubscribe/one-click`;
		await ingest({ RecordType: 'Click', ...common, ReceivedAt: iso(now), UserAgent: OPEN_UA, OriginalLink: page, ClickLocation: 'HTML', Platform: 'Desktop', Geo: {} }, 'click', now);
		await unsubscribeAll(db, null, { c: r.campaign_id, k: contact.id, e: r.email }, null, null, { source: 'link' });
		return { ok: true, type, detail: subject };
	}

	if (type === 'visited') {
		if (contact.tracking_optout) return { ok: false, status: 409, error: 'This contact turned off site tracking, so a visit would not be recorded.' };
		const site = input.site_id
			? await db.prepare('SELECT id, enabled FROM tracking_sites WHERE id = ?').bind(input.site_id).first<{ id: number; enabled: number }>()
			: await db.prepare('SELECT id, enabled FROM tracking_sites WHERE enabled = 1 ORDER BY id LIMIT 1').first<{ id: number; enabled: number }>();
		if (!site) return { ok: false, status: input.site_id ? 400 : 409, error: input.site_id ? 'That tracking site was not found.' : 'No tracking site is turned on. Add or turn one on in Settings → Tracking first.' };
		if (!site.enabled) return { ok: false, status: 409, error: 'That tracking site is turned off, so a real visit would not be recorded.' };
		let path = input.path || '/';
		if (!path.startsWith('/')) path = `/${path}`;
		path = path.split(/[?#]/)[0].slice(0, 500);
		await storeSiteEvent(db, {
			siteId: site.id,
			contactId: contact.id,
			input: { kind: 'pageview', name: 'pageview', path, title: null, referrer_host: null, utm: null, props: null },
			country: null,
			at: sqliteUtc(now),
			receivedAt: sqliteUtc(now)
		});
		return { ok: true, type, detail: path };
	}

	if (type === 'submitted_form') {
		const form = input.form_id
			? await getForm(db, input.form_id)
			: await db
					.prepare("SELECT id FROM forms WHERE status = 'published' ORDER BY id LIMIT 1")
					.first<{ id: number }>()
					.then((f) => (f ? getForm(db, f.id) : null));
		if (!form) return { ok: false, status: input.form_id ? 400 : 409, error: input.form_id ? 'That form was not found.' : 'No published form. Publish one under Creative → Forms first.' };
		if (form.status !== 'published') return { ok: false, status: 409, error: 'That form is not published.' };
		const answers: Record<string, string | string[] | undefined> = {};
		for (const [k, v] of Object.entries(input.answers ?? {})) {
			if (typeof v === 'string') answers[k] = v;
			else if (Array.isArray(v)) answers[k] = v.map(String);
			else if (v != null) answers[k] = String(v);
		}
		const em = emailField(form.spec);
		if (em) answers[em.key] = contact.email;
		const result = await handleSubmission(
			db,
			ctx.env,
			form,
			{ answers, userAgent: OPEN_UA },
			{ origin: null, crmOrigins: [ctx.baseUrl], ip: null, baseUrl: ctx.baseUrl, now, waitUntil: ctx.waitUntil }
		);
		if (!result.ok) {
			const why = result.errors ? Object.entries(result.errors).map(([k, v]) => `${k}: ${v}`).join('; ') : '';
			return { ok: false, status: result.status === 429 ? 429 : 400, error: [result.error ?? 'The submission was refused.', why].filter(Boolean).join(' ') };
		}
		return { ok: true, type, detail: `form ${form.id}: ${result.detail}` };
	}

	// Replies: stored like an inbound reply (not forwarded), with the inbound webhook's own
	// automatic-reply check, then the same reactions.
	if (input.campaign_id) {
		const sent = await db.prepare("SELECT 1 FROM recipients WHERE contact_id = ? AND campaign_id = ? AND status = 'accepted'").bind(contact.id, input.campaign_id).first();
		if (!sent) return { ok: false, status: 400, error: 'That email was not sent to this contact. Pick one of their sends.' };
	}
	const last = await db
		.prepare("SELECT campaign_id FROM recipients WHERE contact_id = ? AND status = 'accepted' ORDER BY id DESC LIMIT 1")
		.bind(contact.id)
		.first<{ campaign_id: number }>();
	const campaignId = input.campaign_id ?? last?.campaign_id ?? null;
	const own = contact.email.trim().toLowerCase();
	let fromEmail = own;
	if (type === 'reply_other') {
		const at = own.lastIndexOf('@');
		fromEmail = (input.from_email ?? `someone.else@${own.slice(at + 1)}`).trim().toLowerCase();
		if (fromEmail === own) return { ok: false, status: 400, error: 'from_email must be a different address than the contact’s.' };
	}
	const headers =
		type === 'auto_reply'
			? [
					{ Name: 'Auto-Submitted', Value: 'auto-replied' },
					{ Name: 'X-Auto-Response-Suppress', Value: 'All' }
				]
			: [];
	const subject = (input.subject ?? (type === 'auto_reply' ? 'Automatic reply: out of office' : 'Re: your email')).slice(0, 500);
	const text = (input.text ?? (type === 'auto_reply' ? 'I am out of the office and will reply when I am back.' : 'A test reply made with the test tools.')).slice(0, 20000);
	const autoReply = isAutoReply(headers, subject, fromEmail);
	const row = await db
		.prepare(
			`INSERT INTO replies (contact_id, campaign_id, from_email, subject, text, raw, inbound_message_id, auto_reply, triggers_done_at, forwarded_at, received_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
		)
		.bind(
			contact.id,
			campaignId,
			fromEmail,
			subject,
			text,
			JSON.stringify({ Source: 'test', From: fromEmail, Subject: subject, Headers: headers }),
			`test-${crypto.randomUUID()}`,
			autoReply ? 1 : 0,
			sqliteUtc(now),
			sqliteUtc(now),
			sqliteUtc(now)
		)
		.first<{ id: number }>();
	await replyReactions(db, { contactId: contact.id, campaignId, fromEmail, autoReply, now });
	return { ok: true, type, detail: `reply ${row?.id ?? ''}${autoReply ? ' (automatic)' : ''}${fromEmail !== own ? ' (another address)' : ''}`.trim() };
}
