import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { withEnv } from 'cloudflare:workers';

// #811: the test recipient allowlist. Outside it the provider is never called, but the send is
// recorded as accepted for testing (`test-held-…`), so the flow carries on. It never bounces or
// suppresses, a separator-only value allows nobody, To / Cc / Bcc headers are refused, unset =
// nothing changes. One fixed clock.
const spies = vi.hoisted(() => ({ sendBatch: vi.fn() }));
vi.mock('../src/lib/server/postmark', async (orig) => ({ ...(await orig<object>()), sendBatch: spies.sendBatch }));

import { enroll, tick } from '../src/lib/server/automations';
import { timelineFor } from '../src/lib/server/automation-flow';
import { sendCampaignEmail, type SendResult } from '../src/lib/server/send';
import { sendTestEmail } from '../src/lib/server/test-send';
import { sendAccountEmail } from '../src/lib/server/account-tokens';
import { runNotify } from '../src/lib/server/automation-actions';
import { asMailProvider, postmarkProvider, resendProvider, type SendResult as ProviderResult } from '../src/lib/server/mail';
import { HELD_RESULT_MESSAGE, messageAllowed, parseRecipientAllowlist } from '../src/lib/server/mail/allowlist';
import {
	ALLOWLIST_BANNER,
	ALLOWLIST_EMPTY_TEXT,
	ALLOWLIST_UNREADABLE_TEXT,
	HELD_MESSAGE_PREFIX,
	HELD_SENDS_KEY,
	HELD_TEST_SEND_TEXT,
	HELD_TIMELINE_TEXT,
	allowlistEntries,
	allowlistStatus
} from '../src/lib/recipient-allowlist';
import { sendWizardTest } from '../src/lib/server/setup-wizard';
import { mailAllowlistCheck } from '../src/lib/server/setup-checks';
import { actions as sendingActions } from '../src/routes/settings/sending/+page.server';
import { load as layoutLoad } from '../src/routes/+layout.server';
import { load as campaignLoad } from '../src/routes/campaign/[id]/+page.server';

const db = (env as any).DB as D1Database;
const NOW = Date.parse('2030-06-03T10:00:00Z');
const at = (minutes: number) => new Date(NOW + minutes * 60_000);
const ALLOW = { ...(env as object), MAIL_RECIPIENT_ALLOWLIST: 'tester@example.test, @qa.example.test' };
const NOBODY = { ...(env as object), MAIL_RECIPIENT_ALLOWLIST: ' ,, ; ' };
const person = (email: string, id: number | null = null) => ({ id, email, name: null, first_name: null, last_name: null });
const UNSUB_HTML = '<p>Hi</p><a href="%%UNSUB_URL%%">Unsubscribe</a>';
const UNSUB_TEXT = 'Hi\n\nUnsubscribe: %%UNSUB_URL%%';
const held = (id: unknown) => typeof id === 'string' && id.startsWith(HELD_MESSAGE_PREFIX);

beforeEach(async () => {
	vi.clearAllMocks();
	spies.sendBatch.mockImplementation(async (_t: string, msgs: { To: string }[]) => msgs.map((m, i) => ({ ErrorCode: 0, Message: 'OK', MessageID: `pm-${i}-${m.To}`, To: m.To })));
	await db.batch([
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM unsubscribes'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM contacts'),
		db.prepare(`DELETE FROM app_state WHERE key IN ('automation_frequency_cap', 'timezone', '${HELD_SENDS_KEY}')`)
	]);
});

const one = async <T>(q: string, ...binds: unknown[]) => (await db.prepare(q).bind(...binds).first<T>())!;
const newCampaign = async () => (await one<{ id: number }>("INSERT INTO campaigns (subject, body_md, body_html, from_email, status) VALUES ('Hi', 'x', '<p>x</p>', 'news@ourco.example', 'sending') RETURNING id")).id;
const send = (campaignId: number, recipients: ReturnType<typeof person>[], o: Record<string, unknown> = {}) =>
	sendCampaignEmail(db, {
		token: 'pm',
		secret: 's',
		baseUrl: 'https://app.test',
		campaignId,
		recipients,
		subject: 'Hi',
		htmlTemplate: UNSUB_HTML,
		textTemplate: UNSUB_TEXT,
		from: 'news@ourco.example',
		stream: 'broadcast',
		...o
	});

describe('parsing', () => {
	it('addresses and domains; off only when unset or empty; separators only allow nobody', () => {
		const list = parseRecipientAllowlist('Tester@Example.test qa.example.test;@ops.example.test')!;
		expect([...list.emails]).toEqual(['tester@example.test']);
		expect([...list.domains].sort()).toEqual(['ops.example.test', 'qa.example.test']);
		expect(allowlistEntries(list)).toEqual(['tester@example.test', '@ops.example.test', '@qa.example.test']);
		expect(parseRecipientAllowlist(undefined)).toBeNull();
		expect(parseRecipientAllowlist('')).toBeNull();
		for (const v of [' ', ',,', ' ; , ']) expect(parseRecipientAllowlist(v)).toEqual({ emails: new Set(), domains: new Set() });
		expect(messageAllowed(list, { to: '"T" <tester@example.test>' })).toBe(true);
		expect(messageAllowed(list, { to: 'a@sub.qa.example.test' })).toBe(false); // a domain is exact
		expect(messageAllowed(list, { to: 'tester@example.test', bcc: 'boss@other.example.test' })).toBe(false);
		expect(messageAllowed(list, { to: 'tester@example.test', cc: 'x@other.example.test' })).toBe(false);
		// A To / Cc / Bcc carried in the headers is refused whatever it holds.
		expect(messageAllowed(list, { to: 'tester@example.test', headers: [{ name: 'Cc', value: 'tester@example.test' }] })).toBe(false);
		expect(messageAllowed(list, { to: 'tester@example.test', headers: [{ name: 'List-Unsubscribe', value: '<https://app.test/u>' }] })).toBe(true);
	});
});

describe('held for testing on every send path; the provider is never called for them', () => {
	it('a campaign: held rows are accepted with a marked id and sent_at, and the report counts them', async () => {
		const camp = await newCampaign();
		const res = (await withEnv(ALLOW, () => send(camp, [person('tester@example.test'), person('real.person@example.test'), person('anyone@qa.example.test')]))) as SendResult;
		expect(res).toMatchObject({ accepted: 3, failed: 0 });
		expect(spies.sendBatch).toHaveBeenCalledTimes(1);
		expect((spies.sendBatch.mock.calls[0][1] as { To: string }[]).map((m) => m.To)).toEqual(['tester@example.test', 'anyone@qa.example.test']);
		const row = await one<{ status: string; message_id: string; sent_at: string | null; error: string | null }>("SELECT status, message_id, sent_at, error FROM recipients WHERE email = 'real.person@example.test'");
		expect(row.status).toBe('accepted');
		expect(held(row.message_id)).toBe(true);
		expect(row.sent_at).not.toBeNull();
		expect(row.error).toBeNull();
		// Never a bounce, never a suppression.
		expect(await one<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE type IN ('bounce', 'spam')")).toEqual({ n: 0 });
		expect(await one<{ n: number }>('SELECT COUNT(*) AS n FROM unsubscribes')).toEqual({ n: 0 });
		expect(await db.prepare('SELECT 1 FROM app_state WHERE key = ?').bind(HELD_SENDS_KEY).first()).not.toBeNull();
		const page = (await campaignLoad({ params: { id: String(camp) }, url: new URL(`https://app.test/campaign/${camp}`), platform: { env: { ...ALLOW, SESSION_SECRET: 'test-secret-value' } }, locals: { user: { id: 1, role: 'admin' } }, depends: () => {}, setHeaders: () => {} } as any)) as any;
		expect(page.heldForTesting).toBe(1);
	});

	it('an automation email: the pass carries on, the timeline says so, a wait on "opened" has an email', async () => {
		const aid = (await one<{ id: number }>("INSERT INTO automations (name, status, trigger_type) VALUES ('Flow', 'active', 'manual') RETURNING id")).id;
		await db
			.prepare("INSERT INTO automation_steps (automation_id, position, type, delay_before_seconds, subject, body_md, from_email) VALUES (?, 0, 'email', 0, 'Hello', 'Body', 'news@ourco.example')")
			.bind(aid)
			.run();
		await db
			.prepare("INSERT INTO automation_steps (automation_id, position, type, delay_before_seconds, subject, body_md, from_email, wait_config) VALUES (?, 1, 'wait', 0, '', '', '', ?)")
			.bind(aid, JSON.stringify({ mode: 'event', event: 'opened', timeout_seconds: 86400 }))
			.run();
		const cid = (await one<{ id: number }>("INSERT INTO contacts (email, subscribed) VALUES ('outsider@example.test', 1) RETURNING id")).id;
		await enroll(db, aid, [cid], { now: at(0) });
		const cfg = { token: 'pm', secret: 's', baseUrl: 'https://app.test', stream: 'broadcast' };
		await withEnv(ALLOW, async () => {
			await tick(db, cfg, { now: at(0) });
			await tick(db, cfg, { now: at(1) });
		});
		expect(spies.sendBatch).not.toHaveBeenCalled();
		const pass = await one<{ id: number; status: string; last_error: string | null }>('SELECT id, status, last_error FROM automation_enrollments WHERE contact_id = ?', cid);
		expect(pass.status).toBe('active'); // waiting for the open, not failed
		const tl = (await timelineFor(db, [pass.id])).get(pass.id)!.map((e) => `${e.kind}:${e.detail ?? ''}`);
		expect(tl).toContain(`note:${HELD_TIMELINE_TEXT}`);
		expect(tl.some((t) => t.startsWith('sent:'))).toBe(true);
		expect(tl.some((t) => t.includes('no previous email'))).toBe(false);
	});

	it('a test send, system mail, a notify step and a direct provider call', async () => {
		const t = (await withEnv(ALLOW, () =>
			sendTestEmail(db, { token: 'pm', stream: 'broadcast', secret: 's', baseUrl: 'https://app.test' }, {
				from: 'news@ourco.example',
				to: 'someone@example.test',
				subject: 'Hi',
				body: { blocks: null, md: 'Hello' } as any,
				preheader: '',
				direct: true
			})
		)) as { ok: boolean };
		expect(t).toEqual({ ok: false, error: HELD_TEST_SEND_TEXT }); // reported as held, never as sent

		const sys = (await withEnv(ALLOW, () =>
			sendAccountEmail(db, { POSTMARK_TOKEN: 'pm', POSTMARK_FROM: 'news@ourco.example' }, { kind: 'invite', to: 'newhire@example.test', token: 'tok-example', inviter: 'admin', role: 'member' }, { baseUrl: 'https://app.test' })
		)) as { ok: boolean };
		expect(sys).toMatchObject({ ok: true });

		const cid = (await one<{ id: number }>("INSERT INTO contacts (email, subscribed) VALUES ('lead@example.test', 1) RETURNING id")).id;
		const notify = (await withEnv(ALLOW, () =>
			runNotify(
				db,
				JSON.stringify({ user_ids: [], emails: ['sales@ourco.example'], subject: 'New lead', body: 'Look', admin_saved: true }),
				{ id: cid, email: 'lead@example.test', name: null, first_name: null, last_name: null, company: null, meta: null, tags: null },
				{ provider: undefined, token: 'pm', secret: 's', baseUrl: 'https://app.test', stream: 'outbound', from: 'news@ourco.example' }
			)
		)) as { label: string; sent?: boolean };
		expect(notify, JSON.stringify(notify)).toMatchObject({ sent: true });
		expect(notify.label).toContain('held for testing');

		const direct = (await withEnv(ALLOW, () =>
			asMailProvider({ token: 'pm', stream: 'outbound' })!.sendBatch([{ from: 'a@ourco.example', to: 'x@example.test', subject: 's', html: '', text: '', stream: 'transactional' }])
		)) as ProviderResult[];
		expect(direct[0]).toMatchObject({ ok: true, message: HELD_RESULT_MESSAGE });
		expect(held((direct[0] as { messageId: string }).messageId)).toBe(true);
		expect(spies.sendBatch).not.toHaveBeenCalled();

		const fetchSpy = vi.fn();
		const rs = resendProvider({ apiKey: 'test-not-a-key', broadcast: 'broadcast', transactional: 'outbound', fetch: fetchSpy as any, sleep: async () => {} });
		const r = (await withEnv(ALLOW, () => rs.sendBatch([{ from: 'a@ourco.example', to: 'x@example.test', subject: 's', html: '', text: '', stream: 'broadcast' }]))) as ProviderResult[];
		expect(r[0]).toMatchObject({ ok: true });
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it('a separator-only setting allows nobody (fails closed)', async () => {
		const camp = await newCampaign();
		const res = (await withEnv(NOBODY, () => send(camp, [person('tester@example.test')]))) as SendResult;
		expect(res.accepted).toBe(1);
		expect(held(res.results[0].MessageID)).toBe(true);
		expect(spies.sendBatch).not.toHaveBeenCalled();
	});

	it('unset: nothing changes', async () => {
		const out = await postmarkProvider({ token: 'pm', broadcast: 'broadcast' }).sendBatch([{ from: 'a@ourco.example', to: 'anyone@example.test', subject: 's', html: '', text: '', stream: 'broadcast' }]);
		expect(out[0]).toMatchObject({ ok: true, messageId: 'pm-0-anyone@example.test' });
		expect(spies.sendBatch).toHaveBeenCalledTimes(1);
		const empty = (await withEnv({ ...(env as object), MAIL_RECIPIENT_ALLOWLIST: '' }, () =>
			postmarkProvider({ token: 'pm', broadcast: 'broadcast' }).sendBatch([{ from: 'a@ourco.example', to: 'anyone@example.test', subject: 's', html: '', text: '', stream: 'broadcast' }])
		)) as ProviderResult[];
		expect(empty[0]).toMatchObject({ ok: true, messageId: 'pm-0-anyone@example.test' });
	});
});

describe('an active allowlist is impossible to miss', () => {
	const throwing = Object.defineProperty({ ...(env as object) }, 'MAIL_RECIPIENT_ALLOWLIST', {
		get() {
			throw new Error('unreadable');
		}
	});

	it('status: a list, set but empty, unreadable (fails closed), off', () => {
		expect(allowlistStatus({ MAIL_RECIPIENT_ALLOWLIST: 'tester@example.test' })).toEqual({ state: 'list', entries: ['tester@example.test'] });
		expect(allowlistStatus({ MAIL_RECIPIENT_ALLOWLIST: ' , ' })).toEqual({ state: 'empty' });
		expect(allowlistStatus(throwing)).toEqual({ state: 'unreadable' });
		expect(allowlistStatus({ MAIL_RECIPIENT_ALLOWLIST: 5 })).toEqual({ state: 'unreadable' });
		expect(allowlistStatus({})).toEqual({ state: 'off' });
		expect(allowlistStatus({ MAIL_RECIPIENT_ALLOWLIST: '' })).toEqual({ state: 'off' });
	});

	it('every signed-in page shows admins the banner, whatever the test tools switch says; the Setup page has a warning row', async () => {
		const ev = (platformEnv: object, role: string) =>
			({ locals: { user: { id: 1, role }, authed: true }, depends: () => {}, platform: { env: platformEnv }, url: new URL('https://app.test/'), cookies: { get: () => undefined } }) as any;
		const banner = async (platformEnv: object, role = 'admin') => ((await layoutLoad(ev(platformEnv, role))) as any).mailAllowlist;
		expect(await banner(ALLOW)).toBe(`${ALLOWLIST_BANNER} Delivered only to: tester@example.test, @qa.example.test (MAIL_RECIPIENT_ALLOWLIST).`);
		expect(await banner(NOBODY)).toContain(ALLOWLIST_EMPTY_TEXT);
		expect(await banner(throwing)).toContain(ALLOWLIST_UNREADABLE_TEXT);
		expect(await banner({ ...(env as object) })).toBeNull();
		expect(await banner(ALLOW, 'member')).toBeNull();
		expect(mailAllowlistCheck(ALLOW as never)).toMatchObject({ id: 'mail_allowlist', state: 'attention', detail: expect.stringContaining(ALLOWLIST_BANNER) });
		expect(mailAllowlistCheck(NOBODY as never)).toMatchObject({ state: 'attention', detail: expect.stringContaining(ALLOWLIST_EMPTY_TEXT) });
		expect(mailAllowlistCheck({} as never)).toBeNull();
	});

	it('Settings → Sending "Send a test to me" and the setup wizard report a held test as held', async () => {
		await db.prepare('DELETE FROM users WHERE id = 811').run();
		await db.prepare("INSERT INTO users (id, github_login, role, email) VALUES (811, 'allowlist-admin', 'admin', 'me@other.example.test')").run();
		const pageEnv = { ...ALLOW, POSTMARK_TOKEN: 'pm', POSTMARK_FROM: 'news@ourco.example' };
		const url = new URL('https://app.test/settings/sending');
		const ev = { url, params: {}, platform: { env: pageEnv }, locals: { user: { id: 811, role: 'admin', github_login: 'allowlist-admin' } }, request: new Request(url, { method: 'POST', body: new FormData() }) } as any;
		const res = (await withEnv(pageEnv, () => sendingActions.sendTest(ev))) as any;
		expect(res.status).toBe(409);
		expect(res.data.sendError).toBe(HELD_TEST_SEND_TEXT);
		expect(res.data.sendError).toContain('MAIL_RECIPIENT_ALLOWLIST');
		const wiz = await withEnv(pageEnv, () => sendWizardTest(db, pageEnv, 811));
		expect(wiz).toEqual({ ok: false, error: HELD_TEST_SEND_TEXT });
		expect(spies.sendBatch).not.toHaveBeenCalled();
		await db.prepare('DELETE FROM users WHERE id = 811').run();
	});

	it('the campaign page counts held sends only while an allowlist is active or once the install has held one', async () => {
		const camp = await newCampaign();
		await db.prepare("INSERT INTO recipients (campaign_id, email, message_id, status) VALUES (?, 'x@example.test', 'test-held-abc', 'accepted')").bind(camp).run();
		const load = async (platformEnv: object) =>
			((await campaignLoad({ params: { id: String(camp) }, url: new URL(`https://app.test/campaign/${camp}`), platform: { env: { ...platformEnv, SESSION_SECRET: 'test-secret-value' } }, locals: { user: { id: 1, role: 'admin' } }, depends: () => {}, setHeaders: () => {} } as any)) as any).heldForTesting;
		expect(await load({ ...(env as object) })).toBe(0); // no allowlist, never held: no count query
		expect(await load(ALLOW)).toBe(1);
		await db.prepare("INSERT INTO app_state (key, value) VALUES (?, '1')").bind(HELD_SENDS_KEY).run();
		expect(await load({ ...(env as object) })).toBe(1);
	});
});
