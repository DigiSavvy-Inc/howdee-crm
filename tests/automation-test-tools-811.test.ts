import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';

// #811: test tools for automations — Skip this wait (any install), the gated simulate / ageing
// tools and their Data API endpoints, the timeline read. One fixed clock. The allowlist and the
// ageing have their own files (test-allowlist-811, automation-ageing-811).
const spies = vi.hoisted(() => ({ sendBatch: vi.fn() }));
vi.mock('../src/lib/server/postmark', async (orig) => ({ ...(await orig<object>()), sendBatch: spies.sendBatch }));

import { enroll, tick } from '../src/lib/server/automations';
import { setTrigger, type Actor } from '../src/lib/server/automation-write';
import { timelineFor } from '../src/lib/server/automation-flow';
import { skipStateSql } from '../src/lib/server/automation-read';
import { SKIP_SETTLING_TEXT } from '../src/lib/automation-flow';
import { proxyOpenSql } from '../src/lib/server/engagement';
import { generateApiKey, type ApiScope } from '../src/lib/server/api-keys';
import { simulateEvent, skipWait, SKIP_MESSAGES } from '../src/lib/server/test-tools';
import { shiftSeconds, testToolsNeedAllowlist, testToolsOn } from '../src/lib/test-tools';
import { POST as simulatePost } from '../src/routes/api/v1/test/contacts/[id]/events/+server';
import { POST as timePost } from '../src/routes/api/v1/test/automations/[id]/time/+server';
import { POST as contactTimePost } from '../src/routes/api/v1/test/contacts/[id]/time/+server';
import { POST as skipPost } from '../src/routes/api/v1/test/enrollments/[id]/skip/+server';
import { POST as runPost } from '../src/routes/api/v1/test/tick/+server';
import { GET as passesGet } from '../src/routes/api/v1/contacts/[id]/automations/+server';
import { actions as automationActions } from '../src/routes/automations/[id]/+page.server';
import { actions as contactActions } from '../src/routes/contacts/[id]/+page.server';
import { load as layoutLoad } from '../src/routes/+layout.server';

const db = (env as any).DB as D1Database;
const cfg = { token: 'x', secret: 's', baseUrl: 'https://app.test', stream: 'broadcast' };
const actor: Actor = { kind: 'system' };
const ON = { ...(env as object), AUTOMATION_TEST_TOOLS: '1', MAIL_RECIPIENT_ALLOWLIST: 'tester@example.test, @qa.example.test', SESSION_SECRET: 'test-session-secret' };
const SWITCH_ONLY = { ...(env as object), AUTOMATION_TEST_TOOLS: '1' };
const OFF = { ...(env as object) };
const admin = { id: 1, github_login: 'ourco-admin', role: 'admin' };
const member = { id: 2, github_login: 'jdoe', role: 'member' };

const NOW = Date.parse('2030-06-03T10:00:00Z');
const at = (minutes: number) => new Date(NOW + minutes * 60_000);
const sql = (minutes: number) => at(minutes).toISOString().slice(0, 19).replace('T', ' ');
const run = (minutes: number) => tick(db, cfg, { now: at(minutes) });
/** The engine moves a pass one step per tick: run a few ticks from `minutes`. */
async function settle(minutes: number) {
	for (let i = 0; i < 4; i++) await run(minutes + i);
}
const ctx = (minutes: number) => ({ actor: '@ourco-admin', env: { SESSION_SECRET: 'test-session-secret' }, baseUrl: 'https://app.test', now: at(minutes) });

beforeEach(async () => {
	vi.clearAllMocks();
	spies.sendBatch.mockImplementation(async (_t: string, msgs: { To: string }[]) => msgs.map((m, i) => ({ ErrorCode: 0, Message: 'OK', MessageID: `pm-${i}-${m.To}`, To: m.To })));
	await db.batch([
		db.prepare('DELETE FROM pending_click_events'),
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM replies'),
		db.prepare('DELETE FROM unsubscribes'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM test_tool_log'),
		db.prepare('DELETE FROM site_events'),
		db.prepare('DELETE FROM trigger_site_fires'),
		db.prepare('DELETE FROM tracking_sites'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts'),
		db.prepare('DELETE FROM api_keys'),
		db.prepare(`DELETE FROM app_state WHERE key IN ('automation_frequency_cap', 'timezone', 'automation_click_settle_minutes')`)
	]);
});

const one = async <T>(q: string, ...binds: unknown[]) => (await db.prepare(q).bind(...binds).first<T>())!;
const automation = async () => (await one<{ id: number }>("INSERT INTO automations (name, status, trigger_type) VALUES ('Flow', 'active', 'manual') RETURNING id")).id;
async function step(aid: number, position: number, type: string, o: Record<string, string | number | null> = {}): Promise<number> {
	const cols: Record<string, string | number | null> = {
		automation_id: aid,
		position,
		type,
		delay_before_seconds: 0,
		subject: type === 'email' ? 'Hello' : '',
		body_md: type === 'email' ? 'Body' : '',
		from_email: type === 'email' ? 'news@ourco.example' : '',
		...o
	};
	const keys = Object.keys(cols);
	return (await one<{ id: number }>(`INSERT INTO automation_steps (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')}) RETURNING id`, ...keys.map((k) => cols[k]))).id;
}
let seq = 0;
const contact = async (email = `c${++seq}@example.test`, meta: object | null = null) =>
	(await one<{ id: number }>('INSERT INTO contacts (email, subscribed, meta) VALUES (?, 1, ?) RETURNING id', email, meta ? JSON.stringify(meta) : null)).id;
const emailOf = async (cid: number) => (await one<{ email: string }>('SELECT email FROM contacts WHERE id = ?', cid)).email;
const passOf = (aid: number, cid: number) =>
	one<{ id: number; status: string; next_run_at: string | null; current_step_id: number; completed_reason: string | null }>(
		'SELECT id, status, next_run_at, current_step_id, completed_reason FROM automation_enrollments WHERE automation_id = ? AND contact_id = ? ORDER BY id DESC LIMIT 1',
		aid,
		cid
	);
const hasTag = async (cid: number, tag: string) =>
	!!(await db.prepare(`SELECT 1 FROM list_members lm JOIN lists l ON l.id = lm.list_id WHERE lm.contact_id = ? AND l.kind = 'tag' AND l.name = ?`).bind(cid, tag).first());
async function addTag(cid: number, tag: string) {
	const lid = (await db.prepare("SELECT id FROM lists WHERE name = ? AND kind = 'tag'").bind(tag).first<{ id: number }>())?.id ?? (await one<{ id: number }>("INSERT INTO lists (name, kind) VALUES (?, 'tag') RETURNING id", tag)).id;
	await db.prepare('INSERT OR IGNORE INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(lid, cid).run();
}
const timeline = async (id: number) => (await timelineFor(db, [id])).get(id)!.map((e) => `${e.kind}${e.detail ? `:${e.detail}` : ''}`);

/** A sent email to the contact (a campaign + an accepted recipient row with a MessageID). */
async function sentEmail(cid: number, html = '<a href="https://example.test/pricing">Pricing</a> <a href="https://example.test/docs">Docs</a>', subject = 'Hi') {
	const camp = (await one<{ id: number }>("INSERT INTO campaigns (subject, body_md, body_html, from_email, status) VALUES (?, 'x', ?, 'news@ourco.example', 'sent') RETURNING id", subject, html)).id;
	await db.prepare("INSERT INTO recipients (campaign_id, contact_id, email, message_id, status, provider, sent_at) VALUES (?, ?, ?, ?, 'accepted', 'postmark', ?)").bind(camp, cid, await emailOf(cid), `msg-${camp}-${cid}`, sql(-60)).run();
	return camp;
}

/** A wait with a tag in each lane and one after; the contact has started waiting at NOW. */
async function waitFlow(wait: object, meta: object | null = null) {
	const aid = await automation();
	const w = await step(aid, 0, 'wait', { wait_config: JSON.stringify(wait) });
	await step(aid, 0, 'tag', { parent_step_id: w, branch_label: 'yes', tag_action: 'add', tag_name: 'did' });
	await step(aid, 0, 'tag', { parent_step_id: w, branch_label: 'no', tag_action: 'add', tag_name: 'nothing' });
	await step(aid, 1, 'tag', { tag_action: 'add', tag_name: 'after' });
	const cid = await contact(undefined, meta);
	await enroll(db, aid, [cid], { now: at(0) });
	await run(0);
	const p = await passOf(aid, cid);
	return { aid, w, cid, pid: p.id };
}
const ACTIVITY = { mode: 'activity', activities: ['opened', 'clicked', 'visited', 'form', 'replied'], timeout_seconds: 7 * 86400 };

function pageEvent(path: string, form: Record<string, string>, opts: { env?: object; user?: object | null; params?: Record<string, string> } = {}) {
	const fd = new FormData();
	for (const [k, v] of Object.entries(form)) fd.set(k, v);
	const url = new URL(`https://app.test${path}`);
	return { request: new Request(url, { method: 'POST', body: fd }), url, params: opts.params ?? {}, platform: { env: opts.env ?? OFF }, locals: { user: opts.user === undefined ? admin : opts.user } } as any;
}
async function makeKey(scope: ApiScope): Promise<string> {
	const k = await generateApiKey();
	await db.prepare('INSERT INTO api_keys (label, token_hash, token_prefix, token_last4, scope) VALUES (?, ?, ?, ?, ?)').bind(`tester ${scope}`, k.tokenHash, k.prefix, k.last4, scope).run();
	return k.token;
}
function apiEvent(path: string, body: unknown, token: string | undefined, params: Record<string, string>, platformEnv: object, method = 'POST') {
	const headers: Record<string, string> = { 'content-type': 'application/json' };
	if (token) headers.authorization = `Bearer ${token}`;
	const url = new URL(`https://app.test${path}`);
	return { request: new Request(url, { method, headers, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) }), platform: { env: platformEnv }, url, params, locals: {} } as any;
}
const thrownStatus = async (p: unknown) => {
	try {
		await p;
		return 0;
	} catch (e) {
		return (e as { status?: number }).status ?? -1;
	}
};

describe('the test tools are off unless the switch AND an allowlist are set', () => {
	it('the switch reads exactly "1" and needs allowlist entries', () => {
		expect(testToolsOn(ON)).toBe(true);
		expect(testToolsOn({ ...ON, AUTOMATION_TEST_TOOLS: ' 1 ' })).toBe(true);
		for (const v of [undefined, '', '0', 'true', 'yes', 1]) expect(testToolsOn({ ...ON, AUTOMATION_TEST_TOOLS: v })).toBe(false);
		for (const list of [undefined, '', ' , ;']) expect(testToolsOn({ AUTOMATION_TEST_TOOLS: '1', MAIL_RECIPIENT_ALLOWLIST: list })).toBe(false);
		expect(testToolsOn(undefined)).toBe(false);
		expect(testToolsNeedAllowlist(SWITCH_ONLY)).toBe(true); // the admin notice
		expect(testToolsNeedAllowlist(ON)).toBe(false);
		expect(testToolsNeedAllowlist(OFF)).toBe(false);
	});

	it('every test tool route answers 404 when off, and with the switch but no allowlist (before any key is checked)', async () => {
		const token = await makeKey('read_write');
		const cid = await contact();
		const aid = await automation();
		for (const platformEnv of [OFF, SWITCH_ONLY]) {
			for (const t of [token, undefined]) {
				expect((await simulatePost(apiEvent(`/api/v1/test/contacts/${cid}/events`, { type: 'replied' }, t, { id: String(cid) }, platformEnv))).status).toBe(404);
				expect((await timePost(apiEvent(`/api/v1/test/automations/${aid}/time`, { seconds: 3600 }, t, { id: String(aid) }, platformEnv))).status).toBe(404);
				expect((await contactTimePost(apiEvent(`/api/v1/test/contacts/${cid}/time`, { seconds: 3600 }, t, { id: String(cid) }, platformEnv))).status).toBe(404);
				expect((await skipPost(apiEvent('/api/v1/test/enrollments/1/skip', {}, t, { id: '1' }, platformEnv))).status).toBe(404);
				expect((await runPost(apiEvent('/api/v1/test/tick', {}, t, {}, platformEnv))).status).toBe(404);
			}
			expect(await thrownStatus(automationActions.shiftTime(pageEvent(`/automations/${aid}`, { amount: '1', unit: 'days' }, { env: platformEnv, params: { id: String(aid) } })))).toBe(404);
			expect(await thrownStatus(contactActions.simulateEvent(pageEvent(`/contacts/${cid}`, { type: 'replied' }, { env: platformEnv, params: { id: String(cid) } })))).toBe(404);
			expect(await thrownStatus(contactActions.ageContact(pageEvent(`/contacts/${cid}`, { amount: '1', unit: 'days' }, { env: platformEnv, params: { id: String(cid) } })))).toBe(404);
		}
		expect(await one<{ n: number }>('SELECT COUNT(*) AS n FROM replies')).toEqual({ n: 0 });
		expect(await one<{ n: number }>('SELECT COUNT(*) AS n FROM test_tool_log')).toEqual({ n: 0 });
	});

	it('the banner shows with the tools on, next to the allowlist banner; signed-in pages only', async () => {
		const ev = (platformEnv: object, user: object | null) =>
			({ locals: { user, authed: !!user }, depends: () => {}, platform: { env: platformEnv }, url: new URL('https://app.test/'), cookies: { get: () => undefined } }) as any;
		const on = (await layoutLoad(ev(ON, admin))) as any;
		expect(on.testTools).toBe(true);
		expect(on.mailAllowlist).toContain('tester@example.test, @qa.example.test');
		expect(((await layoutLoad(ev(SWITCH_ONLY, admin))) as any).testTools).toBe(false);
		expect(((await layoutLoad(ev(OFF, admin))) as any).testTools).toBe(false);
		expect(((await layoutLoad(ev(ON, null))) as any).testTools).toBe(false);
	});

	it('on: the API needs a read_write key; the page actions are admin only', async () => {
		const read = await makeKey('read');
		const cid = await contact();
		const aid = await automation();
		expect((await simulatePost(apiEvent(`/api/v1/test/contacts/${cid}/events`, { type: 'replied' }, read, { id: String(cid) }, ON))).status).toBe(403);
		expect((await simulatePost(apiEvent(`/api/v1/test/contacts/${cid}/events`, { type: 'replied' }, undefined, { id: String(cid) }, ON))).status).toBe(401);
		expect((await runPost(apiEvent('/api/v1/test/tick', {}, read, {}, ON))).status).toBe(403);
		expect(((await contactActions.simulateEvent(pageEvent(`/contacts/${cid}`, { type: 'replied' }, { env: ON, user: member, params: { id: String(cid) } }))) as any).status).toBe(403);
		expect(((await contactActions.ageContact(pageEvent(`/contacts/${cid}`, { amount: '1', unit: 'days' }, { env: ON, user: member, params: { id: String(cid) } }))) as any).status).toBe(403);
		expect(((await automationActions.shiftTime(pageEvent(`/automations/${aid}`, { amount: '1', unit: 'days' }, { env: ON, user: member, params: { id: String(aid) } }))) as any).status).toBe(403);
		expect(shiftSeconds('30', 'days')).toBe(30 * 86400);
		expect(shiftSeconds('0', 'days')).toBeNull();
		expect(shiftSeconds('366', 'days')).toBeNull();
	});
});

describe('Skip this wait runs the wait’s own check first, like a real time-out', () => {
	const skip = (pid: number, minutes = 5) => skipWait(db, pid, '@ourco-admin', {}, at(minutes));

	it('event wait: it already happened → «Did it»; it did not → «Timed out»; who and which lane on the timeline', async () => {
		const happened = await waitFlow({ mode: 'event', event: 'replied', timeout_seconds: 3 * 86400 });
		// A reply that the 5-minute poll has not seen yet.
		await db.prepare("INSERT INTO replies (contact_id, from_email, subject, text, received_at, auto_reply) VALUES (?, ?, 'Re', 'Yes', ?, 0)").bind(happened.cid, await emailOf(happened.cid), sql(2)).run();
		expect(await skip(happened.pid)).toMatchObject({ ok: true });
		const not = await waitFlow({ mode: 'event', event: 'replied', timeout_seconds: 3 * 86400 });
		const res = await automationActions.skipWait(pageEvent(`/automations/${not.aid}`, { enrollment_id: String(not.pid) }, { params: { id: String(not.aid) } }));
		expect(res).toMatchObject({ ok: true });
		await settle(6);
		expect([await hasTag(happened.cid, 'did'), await hasTag(happened.cid, 'nothing')]).toEqual([true, false]);
		expect([await hasTag(not.cid, 'did'), await hasTag(not.cid, 'nothing')]).toEqual([false, true]);
		const tl = await timeline(not.pid);
		expect(tl).toContain('wait:Skip this wait pressed by @ourco-admin');
		expect(tl).toContain('wait:skipped by @ourco-admin, took «Timed out» (not replied)');
		expect((await timeline(happened.pid)).some((t) => t.startsWith('wait:skipped by @ourco-admin, took «Did it»'))).toBe(true);
		expect(await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_enrollments WHERE wait_skip_by IS NOT NULL OR wait_skip_at IS NOT NULL')).toEqual({ n: 0 });
	});

	it('event wait: what happened after the press does not count', async () => {
		const w = await waitFlow({ mode: 'event', event: 'replied', timeout_seconds: 3 * 86400 });
		await skip(w.pid, 5);
		await db.prepare("INSERT INTO replies (contact_id, from_email, subject, text, received_at, auto_reply) VALUES (?, ?, 'Re', 'Late', ?, 0)").bind(w.cid, await emailOf(w.cid), sql(8)).run();
		await settle(10);
		expect([await hasTag(w.cid, 'did'), await hasTag(w.cid, 'nothing')]).toEqual([false, true]);
	});

	/** The real DB, but `fn` runs right before the first write whose SQL matches `match`. */
	function around(match: RegExp, fn: (target: D1Database) => Promise<void>): D1Database {
		let fired = false;
		return new Proxy(db, {
			get(target, prop) {
				if (prop === 'prepare') {
					return (q: string) => {
						const stmt = target.prepare(q);
						if (fired || !match.test(q)) return stmt;
						return {
							bind: (...args: unknown[]) => {
								const bound = stmt.bind(...args);
								return {
									run: async () => {
										fired = true;
										await fn(target);
										return bound.run();
									}
								};
							}
						};
					};
				}
				const v = (target as any)[prop];
				return typeof v === 'function' ? v.bind(target) : v;
			}
		});
	}
	const CLAIM = /claimed_until = datetime\(MAX\(datetime\('now'\), \?\), \?\)\s+WHERE id = \? AND current_step_id = \? AND status = 'active'/;
	const PARK = /next_run_at = CASE WHEN wait_skip_by IS NOT NULL THEN \?2 ELSE \?1 END/;

	it('a skip pressed after the tick read the pass, before its claim, is not lost', async () => {
		const w = await waitFlow({ mode: 'event', event: 'replied', timeout_seconds: 3 * 86400 });
		// select (the pass is due at its 5-minute poll), skip, claim, run.
		const racing = around(CLAIM, async (target) => {
			expect(await skipWait(target, w.pid, '@ourco-admin', {}, at(6))).toMatchObject({ ok: true });
		});
		await tick(racing, cfg, { now: at(6) });
		await settle(7);
		expect([await hasTag(w.cid, 'nothing'), await hasTag(w.cid, 'did')]).toEqual([true, false]);
	});

	it('a skip that lands after the wait read its flag: the park makes the pass due now, the next tick skips', async () => {
		const w = await waitFlow({ mode: 'event', event: 'replied', timeout_seconds: 3 * 86400 });
		const racing = around(PARK, async (target) => {
			await target.prepare('UPDATE automation_enrollments SET wait_skip_by = ?, wait_skip_at = ? WHERE id = ?').bind('@ourco-admin', sql(6), w.pid).run();
		});
		await tick(racing, cfg, { now: at(6) });
		const p = await passOf(w.aid, w.cid);
		expect(p.status).toBe('active');
		expect(p.next_run_at).toBe(sql(6)); // due now, not in 5 minutes
		await run(7);
		await settle(8);
		expect([await hasTag(w.cid, 'nothing'), await hasTag(w.cid, 'did')]).toEqual([true, false]);
	});

	it('rules wait: matches → «Did it»; does not → «Timed out»', async () => {
		const RULES = { mode: 'rules', rules: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'customer' }] } };
		const yes = await waitFlow(RULES);
		const no = await waitFlow(RULES);
		await addTag(yes.cid, 'customer'); // after the last poll
		await skip(yes.pid);
		await skip(no.pid);
		await settle(6);
		expect([await hasTag(yes.cid, 'did'), await hasTag(no.cid, 'nothing'), await hasTag(no.cid, 'did')]).toEqual([true, true, false]);
	});

	it('activity wait: an open before the skip → «Did something»; nothing → «Did nothing»; an unsettled click holds until it settles', async () => {
		const opened = await waitFlow(ACTIVITY);
		await sentEmail(opened.cid);
		await simulateEvent(db, opened.cid, { type: 'opened' }, ctx(2));
		// Make the open invisible to the poll: the pass is parked again until later.
		await db.prepare('UPDATE automation_enrollments SET next_run_at = ? WHERE id = ?').bind(sql(600), opened.pid).run();
		const idle = await waitFlow(ACTIVITY);
		await db.prepare("INSERT INTO app_state (key, value) VALUES ('automation_click_settle_minutes', '15')").run();
		const clicked = await waitFlow(ACTIVITY);
		await sentEmail(clicked.cid);
		await simulateEvent(db, clicked.cid, { type: 'clicked' }, ctx(4)); // settles 15 minutes later
		for (const p of [opened.pid, idle.pid, clicked.pid]) expect(await skip(p)).toMatchObject({ ok: true });
		await settle(6);
		expect(await hasTag(opened.cid, 'did')).toBe(true);
		expect([await hasTag(idle.cid, 'nothing'), await hasTag(idle.cid, 'did')]).toEqual([true, false]);
		expect([await hasTag(clicked.cid, 'did'), await hasTag(clicked.cid, 'nothing')]).toEqual([false, false]); // held to settle
		expect((await passOf(clicked.aid, clicked.cid)).status).toBe('active');
		const state = async (pid: number) => (await one<{ s: string | null }>(`SELECT ${skipStateSql('e')} AS s FROM automation_enrollments e WHERE e.id = ?`, pid)).s;
		expect(await state(clicked.pid)).toBe('settling'); // the button says so
		expect((await timeline(clicked.pid)).filter((t) => t === `note:${SKIP_SETTLING_TEXT}`)).toHaveLength(1);
		await settle(25);
		expect([await hasTag(clicked.cid, 'did'), await hasTag(clicked.cid, 'nothing')]).toEqual([true, false]);
		expect(await state(clicked.pid)).toBeNull();
		expect((await timeline(clicked.pid)).some((t) => t.startsWith('wait:skipped by @ourco-admin, took «Did something» (did something (clicked))'))).toBe(true);
	});

	it('date field wait: continues; a date gone missing follows its "if passed: end" rule', async () => {
		const FIELD = { mode: 'field_date', field: 'renewal', relation: 'on', if_passed: 'exit' };
		const ok = await waitFlow(FIELD, { renewal: '2031-01-15' });
		const gone = await waitFlow(FIELD, { renewal: '2031-01-15' });
		await db.prepare('UPDATE contacts SET meta = NULL WHERE id = ?').bind(gone.cid).run();
		await skip(ok.pid);
		await skip(gone.pid);
		await settle(6);
		expect(await hasTag(ok.cid, 'after')).toBe(true);
		const g = await passOf(gone.aid, gone.cid);
		expect(g.status).toBe('completed');
		expect(await hasTag(gone.cid, 'after')).toBe(false);
	});

	it('set period, fixed date and send window waits continue', async () => {
		const flows = [
			await waitFlow({ mode: 'delay', seconds: 30 * 86400 }),
			await waitFlow({ mode: 'date', at: '2099-01-01T09:00' }),
			await waitFlow({ mode: 'window', start: '20:00', end: '20:01', days: 'every' })
		];
		for (const f of flows) expect(await skip(f.pid)).toMatchObject({ ok: true });
		await settle(6);
		for (const f of flows) expect(await hasTag(f.cid, 'after')).toBe(true);
		expect((await timeline(flows[0].pid)).some((t) => t.startsWith('wait:skipped by @ourco-admin, continued'))).toBe(true);
	});

	it('refused: not a wait (step delay, retry backoff, frequency cap hold), busy, already skipped, ended, a member, another page', async () => {
		// A delay before a tag step: no wait.
		const aid = await automation();
		await step(aid, 0, 'tag', { tag_action: 'add', tag_name: 'x', delay_before_seconds: 3600 });
		const c1 = await contact();
		await enroll(db, aid, [c1], { now: at(0) });
		const p1 = await passOf(aid, c1);
		expect(await skip(p1.id)).toMatchObject({ ok: false, reason: 'not_waiting', message: SKIP_MESSAGES.not_waiting });
		// A frequency-cap hold on an email step.
		await db.prepare("INSERT INTO app_state (key, value) VALUES ('automation_frequency_cap', ?)").bind(JSON.stringify({ per_day: 1 })).run();
		const mail = await automation();
		await step(mail, 0, 'email');
		const c2 = await contact();
		await enroll(db, mail, [c2], { now: at(0) });
		const p2 = await passOf(mail, c2);
		await db.prepare("INSERT INTO automation_enrollment_events (enrollment_id, automation_id, contact_id, kind, at) VALUES (?, ?, ?, 'sent', ?)").bind(p2.id, mail, c2, sql(-5)).run();
		await run(1);
		expect((await one<{ last_error: string }>('SELECT last_error FROM automation_enrollments WHERE id = ?', p2.id)).last_error).toMatch(/^Frequency cap/);
		expect(await skip(p2.id)).toMatchObject({ ok: false, reason: 'not_waiting' });
		// A retry backoff at a wait step.
		const w = await waitFlow({ mode: 'event', event: 'replied', timeout_seconds: 86400 });
		await db.prepare('UPDATE automation_enrollments SET attempts = 1 WHERE id = ?').bind(w.pid).run();
		expect(await skip(w.pid)).toMatchObject({ ok: false, reason: 'not_waiting' });
		await db.prepare('UPDATE automation_enrollments SET attempts = 0, claimed_until = ? WHERE id = ?').bind(sql(10), w.pid).run();
		expect(await skip(w.pid)).toMatchObject({ ok: false, reason: 'busy' });
		await db.prepare('UPDATE automation_enrollments SET claimed_until = NULL WHERE id = ?').bind(w.pid).run();
		expect(await skipWait(db, w.pid, '@x', { automationId: w.aid + 1 })).toMatchObject({ ok: false, reason: 'not_found' });
		expect(((await contactActions.skipWait(pageEvent(`/contacts/${w.cid}`, { enrollment_id: String(w.pid) }, { user: member, params: { id: String(w.cid) } }))) as any).status).toBe(403);
		expect(await skip(w.pid)).toMatchObject({ ok: true });
		expect(await skip(w.pid)).toMatchObject({ ok: false, reason: 'already' });
		const res = await contactActions.skipWait(pageEvent(`/contacts/${w.cid}`, { enrollment_id: String(w.pid) }, { params: { id: String(w.cid) } }));
		expect((res as any).status).toBe(409);
		await db.prepare("UPDATE automation_enrollments SET status = 'completed' WHERE id = ?").bind(w.pid).run();
		expect(await skip(w.pid)).toMatchObject({ ok: false, reason: 'not_active' });
	});
});

describe('Simulate an event goes through the real code', () => {
	it('an "Opens an email" trigger enrolls on a simulated open and ignores proxy and fast opens; the open attaches to the chosen email', async () => {
		const aid = await automation();
		await step(aid, 0, 'tag', { tag_action: 'add', tag_name: 'opened-flow' });
		expect(await setTrigger(db, aid, { type: 'email_opened' }, actor)).toMatchObject({ ok: true });
		const proxy = await contact();
		await sentEmail(proxy);
		await simulateEvent(db, proxy, { type: 'opened_proxy' }, ctx(1));
		const fast = await contact();
		await sentEmail(fast);
		expect(await simulateEvent(db, fast, { type: 'opened_fast' }, ctx(1))).toMatchObject({ ok: true });
		for (const c of [proxy, fast]) expect(await db.prepare('SELECT 1 FROM automation_enrollments WHERE automation_id = ? AND contact_id = ?').bind(aid, c).first()).toBeNull();
		// The fast open is classed by the "within a minute of delivery" rule, not its user agent.
		const fastOpen = await one<{ p: number; ua: string }>(`SELECT ${proxyOpenSql('ev')} AS p, json_extract(ev.detail, '$.UserAgent') AS ua FROM events ev WHERE ev.contact_id = ? AND ev.type = 'open'`, fast);
		expect(fastOpen.p).toBe(1);
		expect(fastOpen.ua).not.toMatch(/mail/i);
		const human = await contact();
		const older = await sentEmail(human, undefined, 'Older');
		await sentEmail(human, undefined, 'Newer');
		await simulateEvent(db, human, { type: 'opened', campaign_id: older }, ctx(1));
		expect((await passOf(aid, human)).status).toBe('active');
		const ev = await one<{ type: string; campaign_id: number; recorded_at: string }>('SELECT type, campaign_id, recorded_at FROM events WHERE contact_id = ? ORDER BY id DESC LIMIT 1', human);
		expect(ev).toEqual({ type: 'open', campaign_id: older, recorded_at: sql(1) });
	});

	it('delivered, hard bounce (suppresses), spam, unsubscribe through the link', async () => {
		const d = await contact();
		await sentEmail(d);
		await simulateEvent(db, d, { type: 'delivered' }, ctx(1));
		expect((await one<{ type: string }>('SELECT type FROM events WHERE contact_id = ?', d)).type).toBe('delivery');
		const subscribed = async (cid: number) => (await one<{ subscribed: number }>('SELECT subscribed FROM contacts WHERE id = ?', cid)).subscribed;
		const b = await contact();
		await sentEmail(b);
		await simulateEvent(db, b, { type: 'bounced' }, ctx(1));
		expect(await subscribed(b)).toBe(0);
		expect((await one<{ reason: string }>('SELECT reason FROM unsubscribes WHERE contact_id = ?', b)).reason).toBe('HardBounce');
		const s = await contact();
		await sentEmail(s);
		await simulateEvent(db, s, { type: 'spam' }, ctx(1));
		expect(await subscribed(s)).toBe(0);
		const u = await contact();
		await sentEmail(u);
		expect(await simulateEvent(db, u, { type: 'unsubscribed' }, ctx(1))).toMatchObject({ ok: true });
		expect(await subscribed(u)).toBe(0);
		expect((await one<{ type: string }>('SELECT type FROM events WHERE contact_id = ?', u)).type).toBe('unsubscribe_click');
		expect(spies.sendBatch).not.toHaveBeenCalled();
	});

	it('a scanner burst uses the email’s links and its unsubscribe link: every click is a scanner fetch', async () => {
		const cid = await contact();
		expect(await simulateEvent(db, cid, { type: 'clicked' }, ctx(1))).toMatchObject({ ok: false, status: 409 });
		await sentEmail(cid);
		await simulateEvent(db, cid, { type: 'clicked_scanner' }, ctx(1));
		const rows = (await db.prepare(`SELECT type, json_extract(detail, '$.OriginalLink') AS link FROM events WHERE contact_id = ? ORDER BY id`).bind(cid).all<{ type: string; link: string }>()).results;
		expect(rows.map((r) => r.type)).toEqual(['scanner_click', 'scanner_click', 'scanner_click']);
		expect(rows.map((r) => r.link)).toEqual([expect.stringMatching(/^https:\/\/app\.test\/unsubscribe\?t=/), 'https://example.test/pricing', 'https://example.test/docs']);
	});

	it('replies: a real one fires "Contact replies"; an automatic reply and one from another address do not', async () => {
		const aid = await automation();
		await step(aid, 0, 'tag', { tag_action: 'add', tag_name: 'replied-flow' });
		expect(await setTrigger(db, aid, { type: 'replied' } as never, actor)).toMatchObject({ ok: true });
		const auto = await contact();
		const other = await contact();
		const real = await contact();
		expect(await simulateEvent(db, auto, { type: 'auto_reply' }, ctx(1))).toMatchObject({ ok: true, detail: expect.stringContaining('automatic') });
		expect(await simulateEvent(db, other, { type: 'reply_other' }, ctx(1))).toMatchObject({ ok: true, detail: expect.stringContaining('another address') });
		await simulateEvent(db, real, { type: 'replied' }, ctx(1));
		const passes = async (cid: number) => (await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ? AND contact_id = ?', aid, cid)).n;
		expect([await passes(auto), await passes(other), await passes(real)]).toEqual([0, 0, 1]);
		expect((await one<{ auto_reply: number }>('SELECT auto_reply FROM replies WHERE contact_id = ?', auto)).auto_reply).toBe(1);
	});

	it('a visit needs a site that is turned on; a reply wait wakes; campaign_id must be one of their sends (400, never a 500)', async () => {
		const cid = await contact();
		const off = (await one<{ id: number }>("INSERT INTO tracking_sites (name, domain, origins, site_key, enabled) VALUES ('Off', 'off.example', '[]', 'dsv_off', 0) RETURNING id")).id;
		expect(await simulateEvent(db, cid, { type: 'visited', site_id: off }, ctx(1))).toMatchObject({ ok: false, status: 409 });
		expect(await simulateEvent(db, cid, { type: 'visited' }, ctx(1))).toMatchObject({ ok: false, status: 409 });
		const on = (await one<{ id: number }>("INSERT INTO tracking_sites (name, domain, origins, site_key, enabled) VALUES ('On', 'on.example', '[]', 'dsv_on', 1) RETURNING id")).id;
		expect(await simulateEvent(db, cid, { type: 'visited', path: 'pricing?x=1' }, ctx(1))).toMatchObject({ ok: true, detail: '/pricing' });
		expect((await one<{ site_id: number; received_at: string }>('SELECT site_id, received_at FROM site_events WHERE contact_id = ?', cid))).toEqual({ site_id: on, received_at: sql(1) });

		const w = await waitFlow({ mode: 'event', event: 'replied', timeout_seconds: 86400 });
		expect(await simulateEvent(db, w.cid, { type: 'replied' }, ctx(1))).toMatchObject({ ok: true });
		await settle(6);
		expect(await hasTag(w.cid, 'did')).toBe(true);

		const someone = await contact();
		const theirs = await sentEmail(someone);
		const token = await makeKey('read_write');
		const post = (body: object) => simulatePost(apiEvent(`/api/v1/test/contacts/${cid}/events`, body, token, { id: String(cid) }, ON));
		expect((await post({ type: 'opened', campaign_id: theirs })).status).toBe(400);
		expect((await post({ type: 'replied', campaign_id: theirs })).status).toBe(400);
		expect((await post({ type: 'dances' })).status).toBe(400);
		expect((await post({ type: 'opened' })).status).toBe(409); // nothing sent to them
		expect((await simulatePost(apiEvent('/api/v1/test/contacts/999999/events', { type: 'replied' }, token, { id: '999999' }, ON))).status).toBe(404);
		const ok = await post({ type: 'replied' });
		expect(ok.status).toBe(200);
		expect((await one<{ actor: string }>("SELECT actor FROM test_tool_log WHERE target_id = ? AND action = 'simulate_event' ORDER BY id DESC", cid)).actor).toBe('key:tester read_write');
	});
});

describe('the scripted tester’s API', () => {
	const getPasses = async (cid: number, token: string, query = '?timeline=1') => passesGet(apiEvent(`/api/v1/contacts/${cid}/automations${query}`, null, token, { id: String(cid) }, OFF, 'GET'));

	it('timeline=1 (read_write key): timeline lines, current step, lanes taken, hold reason, hop count, what started it', async () => {
		const w = await waitFlow({ mode: 'event', event: 'replied', timeout_seconds: 3600 });
		await settle(61); // timed out → «Timed out» lane → done
		const read = await makeKey('read');
		const plain = (await (await getPasses(w.cid, read, '')).json()) as { data: object[] };
		expect(plain.data[0]).not.toHaveProperty('timeline');
		expect((await getPasses(w.cid, read)).status).toBe(403); // the full path needs read_write
		const res = await getPasses(w.cid, await makeKey('read_write'));
		expect(res.status).toBe(200);
		const body = (await res.json()) as { data: any[]; passes_more: number; before: number | null };
		expect(body).toMatchObject({ passes_more: 0, before: null });
		const pass = body.data[0];
		expect(pass).toMatchObject({ enrollment_id: w.pid, status: 'completed', hop_count: 0, hold_reason: null, last_error: null, events_more: 0 });
		expect(pass.lanes).toEqual([expect.objectContaining({ step_id: w.w, lane: 'Timed out', label: 'no' })]);
		expect(pass.timeline.map((t: { text: string }) => t.text)).toContain('Wait: timed out');
		expect(pass.timeline[0]).toEqual(expect.objectContaining({ kind: 'enrolled', at: expect.any(String), text: expect.stringContaining('Enrolled') }));
		expect(pass).toHaveProperty('started_by');
		expect(pass).toHaveProperty('current_step');
	});

	it('timeline=1 never shows a webhook host, an outside address, provider text or an exception', async () => {
		await db.prepare('DELETE FROM users WHERE id = 8110').run();
		await db.prepare("INSERT INTO users (id, github_login, name, role, email) VALUES (8110, 'sales-lead', 'Sam Sales', 'member', 'sam@ourco.example')").run();
		const aid = await automation();
		const hook = await step(aid, 0, 'action', { action_kind: 'webhook', action_config: JSON.stringify({ url: 'https://hooks.private-host.test/x', fields: [] }) });
		const notify = await step(aid, 1, 'action', {
			action_kind: 'notify',
			action_config: JSON.stringify({ user_ids: [8110], emails: ['outsider@elsewhere.test'], subject: 'Lead', body: 'B', admin_saved: true })
		});
		const mail = await step(aid, 2, 'email');
		const tagStep = await step(aid, 3, 'tag', { tag_action: 'add', tag_name: 'x' });
		const cid = await contact();
		const pid = (await one<{ id: number }>("INSERT INTO automation_enrollments (automation_id, contact_id, current_step_id, status, enrolled_at, last_error) VALUES (?, ?, ?, 'failed', ?, 'Postmark said: 406 inactive recipient outsider@elsewhere.test') RETURNING id", aid, cid, mail, sql(0))).id;
		const ev = (stepId: number, kind: string, detail: string) =>
			db.prepare('INSERT INTO automation_enrollment_events (enrollment_id, automation_id, contact_id, step_id, kind, detail, at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(pid, aid, cid, stepId, kind, detail, sql(1)).run();
		await ev(hook, 'action', 'webhook sent (HTTP 200)');
		await ev(notify, 'action', 'notified sam@ourco.example, outsider@elsewhere.test');
		await ev(notify, 'failed', 'notify failed: Postmark said 422 for outsider@elsewhere.test');
		await ev(mail, 'failed', 'Postmark said: 406 inactive recipient outsider@elsewhere.test');
		await ev(tagStep, 'failed', 'TypeError: cannot read properties of undefined');
		await db.prepare("INSERT INTO automation_branch_hits (step_id, enrollment_id, label) VALUES (?, ?, 'notified sam@ourco.example, outsider@elsewhere.test')").bind(notify, pid).run();
		await db.prepare("INSERT INTO automation_branch_hits (step_id, enrollment_id, label) VALUES (?, ?, 'webhook sent (HTTP 200)')").bind(hook, pid).run();
		const res = await getPasses(cid, await makeKey('read_write'));
		const raw = await res.text();
		for (const secret of ['private-host', 'outsider@', 'sam@ourco.example', 'TypeError', 'Postmark said']) expect(raw, secret).not.toContain(secret);
		const pass = (JSON.parse(raw) as { data: any[] }).data[0];
		expect(pass.last_error).toBe('the provider refused it');
		const texts = pass.timeline.map((t: { text: string }) => t.text);
		expect(texts).toContain('Failed: the provider refused it');
		expect(texts).toContain('Failed: an internal error');
		expect(pass.lanes.map((l: { step: string }) => l.step).sort()).toEqual(['Notify Sam Sales', 'Send a webhook']);
		expect(pass.lanes.find((l: { step: string }) => l.step === 'Notify Sam Sales').lane).toBe('notified the team');
		await db.prepare('DELETE FROM users WHERE id = 8110').run();
	});

	it('timeline=1 is bounded: 20 passes with a cursor, 200 lines per pass', async () => {
		const aid = await automation();
		const first = await step(aid, 0, 'tag', { tag_action: 'add', tag_name: 'x' });
		const cid = await contact();
		for (let i = 0; i < 21; i++) {
			await db.prepare("INSERT INTO automation_enrollments (automation_id, contact_id, current_step_id, status, enrolled_at) VALUES (?, ?, ?, 'completed', ?)").bind(aid, cid, first, sql(i)).run();
		}
		const newest = (await one<{ id: number }>('SELECT MAX(id) AS id FROM automation_enrollments WHERE contact_id = ?', cid)).id;
		await db
			.prepare(
				`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 205)
				 INSERT INTO automation_enrollment_events (enrollment_id, automation_id, contact_id, step_id, kind, detail, at) SELECT ?, ?, ?, ?, 'tag', 'line ' || i, ? FROM n`
			)
			.bind(newest, aid, cid, first, sql(30))
			.run();
		const token = await makeKey('read_write');
		const page1 = (await (await getPasses(cid, token)).json()) as { data: any[]; passes_more: number; before: number };
		expect(page1.data).toHaveLength(20);
		expect(page1.passes_more).toBe(1);
		expect(page1.data[0].timeline).toHaveLength(200);
		expect(page1.data[0].events_more).toBe(5);
		expect(page1.data[0].timeline[199].text).toBe('line 205'); // the most recent, oldest first
		const page2 = (await (await getPasses(cid, token, `?timeline=1&before=${page1.before}`)).json()) as { data: any[]; passes_more: number; before: number | null };
		expect(page2).toMatchObject({ passes_more: 0, before: null });
		expect(page2.data).toHaveLength(1);
		expect((await getPasses(cid, token, '?timeline=1&before=x')).status).toBe(400);
	});

	it('skip a wait, age a contact and run the engine now (read_write key, tools on)', async () => {
		const token = await makeKey('read_write');
		const w = await waitFlow({ mode: 'event', event: 'replied', timeout_seconds: 3 * 86400 });
		const skip = await skipPost(apiEvent(`/api/v1/test/enrollments/${w.pid}/skip`, {}, token, { id: String(w.pid) }, ON));
		expect(skip.status).toBe(200);
		expect(((await skip.json()) as { data: object }).data).toMatchObject({ enrollment_id: w.pid, skipped: true });
		expect((await skipPost(apiEvent(`/api/v1/test/enrollments/${w.pid}/skip`, {}, token, { id: String(w.pid) }, ON))).status).toBe(409);
		expect((await skipPost(apiEvent('/api/v1/test/enrollments/999999/skip', {}, token, { id: '999999' }, ON))).status).toBe(404);
		expect(await one<{ actor: string }>('SELECT wait_skip_by AS actor FROM automation_enrollments WHERE id = ?', w.pid)).toEqual({ actor: 'key:tester read_write' });

		const other = await waitFlow({ mode: 'delay', seconds: 86400 });
		const age = await contactTimePost(apiEvent(`/api/v1/test/contacts/${other.cid}/time`, { seconds: 86400 }, token, { id: String(other.cid) }, ON));
		expect(age.status).toBe(200);
		expect(((await age.json()) as { data: object }).data).toMatchObject({ contact_id: other.cid, seconds: 86400, passes: 1 });
		expect((await contactTimePost(apiEvent(`/api/v1/test/contacts/${other.cid}/time`, { seconds: 5 }, token, { id: String(other.cid) }, ON))).status).toBe(400);
		expect((await one<{ action: string }>('SELECT action FROM test_tool_log WHERE target_id = ? ORDER BY id DESC', other.cid)).action).toBe('age_contact');

		const ran = await runPost(apiEvent('/api/v1/test/tick', {}, token, {}, ON));
		expect(ran.status).toBe(200);
		const body = (await ran.json()) as { data: { summary: Record<string, unknown> } };
		expect(body.data.summary).toBeTruthy();
		expect(await one<{ n: number }>("SELECT COUNT(*) AS n FROM test_tool_log WHERE action = 'run_engine'")).toEqual({ n: 1 });
		// Recorded as a test run, not as the built-in clock (Settings → Setup's clock row).
		expect(await one<{ value: string }>("SELECT value FROM app_state WHERE key = 'last_tick_clock'")).toEqual({ value: 'test' });
	});

	it('the automation page: Move time forward ages its contacts', async () => {
		const w = await waitFlow({ mode: 'delay', seconds: 2 * 86400 });
		const res = await automationActions.shiftTime(pageEvent(`/automations/${w.aid}`, { amount: '3', unit: 'days' }, { env: ON, params: { id: String(w.aid) } }));
		expect(res).toMatchObject({ ok: true, shiftNote: expect.stringContaining('1 contact') });
		const api = await timePost(apiEvent(`/api/v1/test/automations/${w.aid}/time`, { seconds: 3600 }, await makeKey('read_write'), { id: String(w.aid) }, ON));
		expect(api.status).toBe(200);
		expect(((await api.json()) as { data: object }).data).toMatchObject({ contacts: 1, skipped: 0 });
		expect((await timePost(apiEvent(`/api/v1/test/automations/${w.aid}/time`, { seconds: 10 }, await makeKey('read_write'), { id: String(w.aid) }, ON))).status).toBe(400);
		expect((await timeline(w.pid)).some((t) => t.startsWith('note:Time moved forward 3 days by @ourco-admin'))).toBe(true);
	});
});
