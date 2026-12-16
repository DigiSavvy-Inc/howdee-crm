import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';

// #809 review: the activity wait's prompt wake through each real path (the mail event ingest
// for an open and a click, /api/track for a visit, a form submission, its double opt-in
// confirmation, /api/inbound for a reply), so removing a hook fails a test. One fixed clock
// (NOW) where the path takes one; the routes that use the server clock are checked by the pass
// coming due before its parked time (which is in 2030).
const spies = vi.hoisted(() => ({ sendBatch: vi.fn(), suppressionsByEmail: vi.fn() }));
vi.mock('../src/lib/server/postmark', async (orig) => ({
	...(await orig<object>()),
	sendBatch: spies.sendBatch,
	suppressionsByEmail: spies.suppressionsByEmail
}));

import { tick } from '../src/lib/server/automations';
import { ingestMailEvent } from '../src/lib/server/mail-event-ingest';
import { signVisitorId } from '../src/lib/server/track-token';
import { resetRateLimits } from '../src/lib/server/site-tracking';
import { POST as trackPOST } from '../src/routes/api/track/+server';
import { POST as inboundPOST } from '../src/routes/api/inbound/+server';
import { blankField, emptyForm } from '../src/lib/forms';
import { createForm, getForm, type FormRow } from '../src/lib/server/forms';
import { handleSubmission, type SubmitContext } from '../src/lib/server/form-submit';
import { confirmSubscription } from '../src/lib/server/double-optin';

const db = (env as any).DB as D1Database;
const NOW = Date.parse('2030-06-03T10:00:00Z');
const at = (minutes: number) => new Date(NOW + minutes * 60_000);
const sql = (minutes: number) => at(minutes).toISOString().slice(0, 19).replace('T', ' ');
const ALL = ['opened', 'clicked', 'visited', 'form', 'replied'];
const SECRET = 'test-session-secret';
const ORIGIN = 'https://ourco.example';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Safari/605.1.15';
const pmEnv = { POSTMARK_TOKEN: 'pm-test', POSTMARK_FROM: 'sender@wake809.test', POSTMARK_STREAM: 'broadcast', SESSION_SECRET: 's' };

beforeEach(async () => {
	vi.clearAllMocks();
	resetRateLimits();
	spies.sendBatch.mockImplementation(async (_t: string, msgs: unknown[]) => msgs.map((_, i) => ({ ErrorCode: 0, Message: 'OK', MessageID: `m-${i}-${Math.random()}` })));
	spies.suppressionsByEmail.mockResolvedValue({ map: new Map(), errors: [], read: 2 });
	await db.batch([
		db.prepare('DELETE FROM subscription_confirmations'),
		db.prepare('DELETE FROM form_submissions'),
		db.prepare('DELETE FROM forms'),
		db.prepare('DELETE FROM rate_limits'),
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM replies'),
		db.prepare('DELETE FROM site_events'),
		db.prepare('DELETE FROM tracking_sites'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts'),
		db.prepare(`DELETE FROM app_state WHERE key IN ('automation_click_settle_minutes')`)
	]);
});

const one = async <T>(q: string, ...binds: unknown[]) => (await db.prepare(q).bind(...binds).first<T>())!;
const contact = async (email: string, subscribed = 1) => (await one<{ id: number }>('INSERT INTO contacts (email, subscribed) VALUES (?, ?) RETURNING id', email, subscribed)).id;
/** A pass that started waiting 10 minutes before NOW at an activity wait, parked until NOW + 5 minutes. */
async function parked(cid: number, activities: string[] = ALL): Promise<number> {
	const aid = (await one<{ id: number }>("INSERT INTO automations (name, status, trigger_type) VALUES ('Flow', 'active', 'manual') RETURNING id")).id;
	const w = (
		await one<{ id: number }>(
			"INSERT INTO automation_steps (automation_id, position, type, subject, body_md, from_email, wait_config) VALUES (?, 0, 'wait', '', '', '', ?) RETURNING id",
			aid,
			JSON.stringify({ mode: 'activity', activities, timeout_seconds: 86400 })
		)
	).id;
	return (
		await one<{ id: number }>(
			`INSERT INTO automation_enrollments (automation_id, contact_id, status, current_step_id, next_run_at, wait_started_at, wait_length_seconds)
			 VALUES (?, ?, 'active', ?, ?, ?, 86400) RETURNING id`,
			aid,
			cid,
			w,
			sql(5),
			sql(-10)
		)
	).id;
}
const due = async (id: number) => (await one<{ next_run_at: string }>('SELECT next_run_at FROM automation_enrollments WHERE id = ?', id)).next_run_at;

async function mailEvent(cid: number, email: string, type: 'open' | 'click', when: Date) {
	const camp = (await one<{ id: number }>("INSERT INTO campaigns (subject, body_md, body_html, from_email, status) VALUES ('Hi', '', '', 'a@ourco.example', 'sent') RETURNING id")).id;
	const mid = `w-${type}-${cid}`;
	const rid = (await one<{ id: number }>("INSERT INTO recipients (campaign_id, contact_id, email, message_id, status) VALUES (?, ?, ?, ?, 'accepted') RETURNING id", camp, cid, email, mid)).id;
	const payload =
		type === 'open'
			? { RecordType: 'Open', MessageID: mid, FirstOpen: false, ReceivedAt: when.toISOString(), UserAgent: UA, Recipient: email }
			: { RecordType: 'Click', MessageID: mid, ReceivedAt: when.toISOString(), OriginalLink: 'https://ourco.example/a', Recipient: email };
	await ingestMailEvent(db, { payload, type, messageId: mid, email, recipient: { id: rid, campaign_id: camp, contact_id: cid, email }, label: 'test', now: when });
}

describe('the activity wait wakes through each real path', () => {
	it('the mail event ingest: an open wakes it at once', async () => {
		const cid = await contact('pat@example.test');
		const id = await parked(cid);
		const other = await parked(await contact('sam@example.test'), ['replied']);
		await mailEvent(cid, 'pat@example.test', 'open', at(1));
		expect(await due(id)).toBe(sql(1));
		expect(await due(other)).toBe(sql(5));
	});

	it('the mail event ingest: a click wakes it once the click has settled', async () => {
		const cid = await contact('pat@example.test');
		const id = await parked(cid);
		await mailEvent(cid, 'pat@example.test', 'click', at(1));
		expect(await due(id)).toBe(sql(3)); // settle time 2 minutes by default
	});

	it('/api/track: a page view wakes it (after the settle time)', async () => {
		const cid = await contact('pat@example.test');
		const id = await parked(cid);
		const site = (await one<{ id: number }>("INSERT INTO tracking_sites (name, domain, origins, site_key) VALUES ('S', 'ourco.example', ?, 'sk_wake') RETURNING id", JSON.stringify([ORIGIN]))).id;
		const vid = await signVisitorId(SECRET, { c: cid, s: site });
		const url = 'https://app.test/api/track';
		const res = await trackPOST({
			request: new Request(url, { method: 'POST', headers: { 'content-type': 'text/plain', origin: ORIGIN, 'user-agent': UA }, body: JSON.stringify({ site_key: 'sk_wake', id: vid, kind: 'pageview', path: '/pricing' }) }),
			platform: { env: { ...(env as object), SESSION_SECRET: SECRET } },
			url: new URL(url)
		} as any);
		expect(res.status).toBe(204);
		expect(await due(id) < sql(5)).toBe(true);
	});

	async function form(doubleOptin: boolean): Promise<FormRow> {
		const fid = await createForm(db, 'Sign-up', null);
		const spec = emptyForm('Sign-up');
		spec.settings.double_optin = doubleOptin;
		spec.fields.push({ ...blankField('consent', 'Yes, email me'), key: 'consent' });
		await db.prepare("UPDATE forms SET spec = ?, status = 'published' WHERE id = ?").bind(JSON.stringify(spec), fid).run();
		return (await getForm(db, fid))!;
	}
	const ctx = (n: number): SubmitContext => ({ origin: 'https://crm.test', crmOrigins: ['https://crm.test'], ip: `10.8.9.${n}`, baseUrl: 'https://crm.test', mxLookup: async () => 'ok', now: at(1) });

	it('a form submission wakes it', async () => {
		const cid = await contact('pat@example.test');
		const id = await parked(cid);
		const r = await handleSubmission(db, pmEnv, await form(false), { answers: { email: 'pat@example.test', consent: 'yes' } }, ctx(1));
		expect(r).toMatchObject({ ok: true });
		expect(await due(id)).toBe(sql(1));
	});

	it('a double opt-in submission wakes it when confirmed, and counts from then', async () => {
		const r = await handleSubmission(db, pmEnv, await form(true), { answers: { email: 'new@example.test', consent: 'yes' } }, ctx(2));
		expect(r).toMatchObject({ ok: true });
		const sub = await one<{ contact_id: number }>('SELECT contact_id FROM form_submissions WHERE id = ?', (r as { submissionId: number }).submissionId);
		const id = await parked(sub.contact_id);
		const calls = spies.sendBatch.mock.calls;
		const token = /\/confirm\/([A-Za-z0-9_-]+)/.exec((calls[calls.length - 1][1] as { TextBody: string }[])[0].TextBody)![1];
		expect(await due(id)).toBe(sql(5)); // not woken while unconfirmed
		// The link's expiry follows the server clock; move it past the fixed one.
		await db.prepare('UPDATE subscription_confirmations SET expires_at = ?').bind(sql(24 * 60)).run();
		expect((await confirmSubscription(db, pmEnv, token, { actor: 'self' }, { now: at(0) })).ok).toBe(true);
		expect(await due(id)).toBe(sql(0));
		// The submission was made before the wait started, but it counts from its confirmation.
		await tick(db, { token: 'x', secret: 's', baseUrl: 'https://app.test', stream: 'broadcast' }, { now: at(1) });
		expect((await one<{ label: string }>('SELECT label FROM automation_branch_hits WHERE enrollment_id = ?', id)).label).toBe('yes');
	});

	it('/api/inbound: a reply wakes it', async () => {
		const cid = await contact('pat@example.test');
		const id = await parked(cid);
		const url = new URL('https://app.test/api/inbound?key=k');
		const payload = { MessageID: 'in-wake', FromFull: { Email: 'pat@example.test' }, Subject: 'Re: hi', TextBody: 'Yes please', Headers: [] };
		const res = await inboundPOST({ url, request: new Request(url, { method: 'POST', body: JSON.stringify(payload) }), platform: { env: { DB: db, INBOUND_KEY: 'k', POSTMARK_FROM: 'me@ourco.example' } } } as any);
		expect(res.status).toBe(200);
		expect(await due(id) < sql(5)).toBe(true);
	});
});
