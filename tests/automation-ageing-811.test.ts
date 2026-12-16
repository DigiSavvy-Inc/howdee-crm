import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';

// #811: "Move time forward" ages the contacts: every stored time that belongs to them gets older
// together, so each window the engine reads behaves as if the time had really passed. The schema
// test keeps the registry honest when a later migration adds a table. One fixed clock.
const spies = vi.hoisted(() => ({ sendBatch: vi.fn() }));
vi.mock('../src/lib/server/postmark', async (orig) => ({ ...(await orig<object>()), sendBatch: spies.sendBatch }));

import { enroll, tick } from '../src/lib/server/automations';
import { ageAutomation, ageContact, simulateEvent } from '../src/lib/server/test-tools';
import { AGE_EXCLUDED, AGE_REGISTRY, LINK_COLUMNS, LINK_ROOT_TABLES, agedSql, isTimeLikeColumn } from '../src/lib/server/test-ageing';
import { processSettledClicks } from '../src/lib/server/mail-event-ingest';
import { fireSiteVisitTriggers } from '../src/lib/server/site-trigger';
import { compileRule } from '../src/lib/server/segment-query';
import { CHAIN_STOPPED_LABEL, DAILY_STARTS_PER_CONTACT, TAG_CHAIN_MAX_HOPS } from '../src/lib/automation-tags';
import { RESEND_GUARD_DEFAULT } from '../src/lib/automation-reentry';

const db = (env as any).DB as D1Database;
const cfg = { token: 'x', secret: 's', baseUrl: 'https://app.test', stream: 'broadcast' };
const NOW = Date.parse('2030-06-03T10:00:00Z');
const at = (minutes: number) => new Date(NOW + minutes * 60_000);
const sql = (minutes: number) => at(minutes).toISOString().slice(0, 19).replace('T', ' ');
const DAY = 86400;
const run = (minutes: number) => tick(db, cfg, { now: at(minutes) });

beforeEach(async () => {
	vi.clearAllMocks();
	spies.sendBatch.mockImplementation(async (_t: string, msgs: { To: string }[]) => msgs.map((m, i) => ({ ErrorCode: 0, Message: 'OK', MessageID: `pm-${Math.random()}-${i}`, To: m.To })));
	await db.batch([
		db.prepare('DELETE FROM pending_click_events'),
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM test_tool_log'),
		db.prepare('DELETE FROM trigger_site_fires'),
		db.prepare('DELETE FROM site_events'),
		db.prepare('DELETE FROM tracking_sites'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM automation_ignored_starts'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts'),
		db.prepare(`DELETE FROM app_state WHERE key IN ('automation_frequency_cap', 'timezone', 'automation_click_settle_minutes')`)
	]);
});

const one = async <T>(q: string, ...binds: unknown[]) => (await db.prepare(q).bind(...binds).first<T>())!;
async function automation(reentry = 'once', extra: Record<string, number> = {}): Promise<number> {
	const keys = ['name', 'status', 'trigger_type', 'reentry', ...Object.keys(extra)];
	const vals = ['Flow', 'active', 'manual', reentry, ...Object.values(extra)];
	return (await one<{ id: number }>(`INSERT INTO automations (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')}) RETURNING id`, ...vals)).id;
}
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
const contact = async (email = `c${++seq}@age.test`) => (await one<{ id: number }>('INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id', email)).id;
const trigger = async (aid: number, type = 'list_added') => (await one<{ id: number }>('INSERT INTO automation_triggers (automation_id, position, trigger_type) VALUES (?, 0, ?) RETURNING id', aid, type)).id;
const hasTag = async (cid: number, tag: string) =>
	!!(await db.prepare(`SELECT 1 FROM list_members lm JOIN lists l ON l.id = lm.list_id WHERE lm.contact_id = ? AND l.kind = 'tag' AND l.name = ?`).bind(cid, tag).first());
const sends = async (cid: number) => (await one<{ n: number }>("SELECT COUNT(*) AS n FROM recipients WHERE contact_id = ? AND status = 'accepted'", cid)).n;
async function sentEmail(cid: number, email: string) {
	const camp = (await one<{ id: number }>("INSERT INTO campaigns (subject, body_md, body_html, from_email, status) VALUES ('Hi', 'x', '<a href=\"https://example.test/a\">A</a>', 'news@ourco.example', 'sent') RETURNING id")).id;
	await db.prepare("INSERT INTO recipients (campaign_id, contact_id, email, message_id, status, provider, sent_at) VALUES (?, ?, ?, ?, 'accepted', 'postmark', ?)").bind(camp, cid, email, `msg-${camp}-${cid}`, sql(-60)).run();
	return camp;
}
const ctx = (minutes: number) => ({ actor: '@tester', env: {}, baseUrl: 'https://app.test', now: at(minutes) });

describe('the ageing registry covers the schema', () => {
	it('every table linked to a contact (directly or through foreign keys) with a time column is aged or excluded with a reason', async () => {
		const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%'").all<{ name: string }>()).results.map((r) => r.name);
		const cols = new Map<string, { name: string; dflt_value: string | null }[]>();
		const parents = new Map<string, string[]>();
		for (const t of tables) {
			cols.set(t, (await db.prepare(`SELECT name, dflt_value FROM pragma_table_info('${t}')`).all<{ name: string; dflt_value: string | null }>()).results);
			parents.set(t, (await db.prepare(`SELECT "table" AS parent FROM pragma_foreign_key_list('${t}')`).all<{ parent: string }>()).results.map((r) => r.parent));
		}
		// Linked: a link column, or a chain of foreign keys to one of the root tables.
		const linked = new Set(LINK_ROOT_TABLES.filter((t) => tables.includes(t)));
		for (let grew = true; grew; ) {
			grew = false;
			for (const t of tables) if (!linked.has(t) && parents.get(t)!.some((p) => linked.has(p))) linked.add(t), (grew = true);
		}
		expect(linked.has('automation_step_runs')).toBe(true); // through automation_enrollments
		const registered = new Map(AGE_REGISTRY.map((e) => [e.table, e]));
		const missing: string[] = [];
		const uncovered: string[] = [];
		for (const t of tables) {
			const c = cols.get(t)!;
			const isLinked = linked.has(t) || c.some((x) => LINK_COLUMNS.includes(x.name));
			const times = c.filter((x) => isTimeLikeColumn(x.name, x.dflt_value)).map((x) => x.name);
			const entry = registered.get(t);
			if (entry) {
				for (const n of times) if (!entry.columns.includes(n) && !(entry.keep && n in entry.keep)) uncovered.push(`${t}.${n}`);
				for (const n of entry.columns) expect(c.map((x) => x.name), `${t}.${n} exists`).toContain(n);
				continue;
			}
			if (isLinked && times.length && !(t in AGE_EXCLUDED)) missing.push(t);
		}
		expect(missing, 'add these tables to AGE_REGISTRY or AGE_EXCLUDED').toEqual([]);
		expect(uncovered, 'age these columns or keep them with a reason').toEqual([]);
		for (const reason of Object.values(AGE_EXCLUDED)) expect(reason.length).toBeGreaterThan(10);
		expect(isTimeLikeColumn('stamp', "datetime('now')")).toBe(true);
		expect(isTimeLikeColumn('stamp', 'CURRENT_TIMESTAMP')).toBe(true);
		expect(isTimeLikeColumn('created')).toBe(true);
		expect(isTimeLikeColumn('label')).toBe(false);
	});

	it('keeps each stored form exactly: nothing added or dropped', async () => {
		const cases: [string | null, number, string | null][] = [
			['2030-06-03 10:00:00', 90, '2030-06-03 09:58:30'],
			['2030-06-03 10:00:00.250', 90, '2030-06-03 09:58:30.250'],
			['2030-06-03T10:00:00', 90, '2030-06-03T09:58:30'],
			['2030-06-03T10:00:00Z', 90, '2030-06-03T09:58:30Z'],
			['2030-06-03T10:00:00.250Z', 90, '2030-06-03T09:58:30.250Z'],
			['2030-06-03T10:00:00.123456Z', 90, '2030-06-03T09:58:30.123456Z'],
			['2030-06-03T10:00:00+02:00', 90, '2030-06-03T09:58:30+02:00'],
			['2030-06-03T10:00:00.5-05:30', DAY, '2030-06-02T10:00:00.5-05:30'],
			['2030-06-03 10:00', 120, '2030-06-03 09:58'],
			['2030-06-03T10:00Z', 120, '2030-06-03T09:58Z'],
			['2030-06-03', DAY, '2030-06-02'],
			['soon', 90, 'soon'],
			[null, 90, null]
		];
		for (const [input, secs, want] of cases) {
			const row = await one<{ v: string | null }>(`SELECT ${agedSql('x', secs)} AS v FROM (SELECT ? AS x)`, input);
			expect(row.v, String(input)).toBe(want);
		}
	});
});

describe('ageing behaves as if the time had really passed', () => {
	const ACTIVITY = { mode: 'activity', activities: ['opened', 'clicked'], timeout_seconds: 3 * DAY };
	async function activityFlow() {
		const aid = await automation();
		const w = await step(aid, 0, 'wait', { wait_config: JSON.stringify(ACTIVITY) });
		await step(aid, 0, 'tag', { parent_step_id: w, branch_label: 'yes', tag_action: 'add', tag_name: 'did' });
		await step(aid, 0, 'tag', { parent_step_id: w, branch_label: 'no', tag_action: 'add', tag_name: 'nothing' });
		return aid;
	}

	it('a click 5 minutes into a 3 day activity wait, then 3 days: "Did something"', async () => {
		const aid = await activityFlow();
		const cid = await contact();
		await sentEmail(cid, `c${seq}@age.test`);
		await enroll(db, aid, [cid], { now: at(0) });
		await run(0); // the wait starts at NOW
		expect(await simulateEvent(db, cid, { type: 'clicked' }, ctx(5))).toMatchObject({ ok: true });
		const res = await ageAutomation(db, aid, 3 * DAY, '@tester', at(10));
		expect(res).toMatchObject({ ok: true, contacts: 1, skipped: 0, passes: 1 });
		const pass = await one<{ next_run_at: string; wait_started_at: string }>('SELECT next_run_at, wait_started_at FROM automation_enrollments WHERE contact_id = ?', cid);
		expect(pass.wait_started_at).toBe(sql(-3 * 24 * 60));
		expect(pass.next_run_at <= sql(10)).toBe(true); // due at once
		for (let i = 11; i < 14; i++) await run(i);
		expect(await hasTag(cid, 'did')).toBe(true);
		expect(await hasTag(cid, 'nothing')).toBe(false);
		const log = await one<{ action: string; actor: string }>('SELECT action, actor FROM test_tool_log WHERE action = ?', 'age_automation');
		expect(log).toEqual({ action: 'age_automation', actor: '@tester' });
	});

	it('the open that started the pass does not count after ageing', async () => {
		const aid = await activityFlow();
		const cid = await contact();
		await sentEmail(cid, `c${seq}@age.test`);
		await simulateEvent(db, cid, { type: 'opened' }, ctx(0)); // the entry event
		await enroll(db, aid, [cid], { now: at(0) });
		await run(1); // the wait starts a minute after the open
		await ageContact(db, cid, 3 * DAY, '@tester', at(2));
		for (let i = 3; i < 6; i++) await run(i);
		expect(await hasTag(cid, 'nothing')).toBe(true);
		expect(await hasTag(cid, 'did')).toBe(false);
	});

	it('the restart window', async () => {
		const aid = await automation('restart', { restart_window_seconds: 3600 });
		await step(aid, 0, 'wait', { wait_config: JSON.stringify({ mode: 'delay', seconds: 30 * DAY }) });
		const tid = await trigger(aid);
		const cid = await contact();
		const start = (m: number) => enroll(db, aid, [cid], { trigger: { id: tid, type: 'list_added' }, now: at(m) });
		await start(0);
		expect((await start(10)).restarted).toBe(0); // inside the hour
		await ageContact(db, cid, 2 * 3600, '@tester', at(10));
		expect((await start(11)).restarted).toBe(1);
	});

	it('the daily start count', async () => {
		const aid = await automation('multiple');
		const first = await step(aid, 0, 'tag', { tag_action: 'add', tag_name: 'x' });
		const tid = await trigger(aid);
		const cid = await contact();
		for (let i = 0; i < DAILY_STARTS_PER_CONTACT; i++) {
			await db
				.prepare("INSERT INTO automation_enrollments (automation_id, contact_id, current_step_id, status, enrolled_at, ended_at, start_source) VALUES (?, ?, ?, 'completed', ?, ?, 'trigger')")
				.bind(aid, cid, first, sql(i), sql(i))
				.run();
		}
		const start = (m: number) => enroll(db, aid, [cid], { trigger: { id: tid, type: 'list_added' }, now: at(m) });
		expect((await start(30)).enrolled).toBe(0);
		await ageContact(db, cid, DAY, '@tester', at(30));
		expect((await start(31)).enrolled).toBe(1);
	});

	it('the chain window', async () => {
		const target = await automation();
		await step(target, 0, 'tag', { tag_action: 'add', tag_name: 'chained' });
		const aid = await automation();
		await step(aid, 0, 'action', { action_kind: 'enroll_automation', target_automation_id: target });
		const fresh = await contact();
		const old = await contact();
		await enroll(db, aid, [fresh, old], { now: at(0) });
		await db.prepare('UPDATE automation_enrollments SET chain_hops = ?, chain_started_at = ? WHERE automation_id = ?').bind(TAG_CHAIN_MAX_HOPS, sql(0), aid).run();
		await ageContact(db, old, DAY + 60, '@tester', at(1));
		await run(2);
		const passIn = async (cid: number) => !!(await db.prepare('SELECT 1 FROM automation_enrollments WHERE automation_id = ? AND contact_id = ?').bind(target, cid).first());
		expect(await passIn(fresh)).toBe(false);
		expect(await passIn(old)).toBe(true);
		expect((await one<{ label: string }>('SELECT h.label FROM automation_branch_hits h JOIN automation_enrollments e ON e.id = h.enrollment_id WHERE e.contact_id = ?', fresh)).label).toBe(CHAIN_STOPPED_LABEL);
	});

	it('the resend limit', async () => {
		const aid = await automation('restart');
		await step(aid, 0, 'email');
		const cid = await contact();
		await enroll(db, aid, [cid], { now: at(0) });
		await run(0);
		expect(await sends(cid)).toBe(1);
		await enroll(db, aid, [cid], { now: at(5) });
		await run(5);
		expect(await sends(cid)).toBe(1); // the same email within the resend limit: skipped
		await ageContact(db, cid, (RESEND_GUARD_DEFAULT + 1) * DAY, '@tester', at(6));
		await enroll(db, aid, [cid], { now: at(7) });
		await run(7);
		expect(await sends(cid)).toBe(2);
	});

	it('the frequency cap', async () => {
		await db.prepare("INSERT INTO app_state (key, value) VALUES ('automation_frequency_cap', ?)").bind(JSON.stringify({ per_day: 1 })).run();
		const aid = await automation();
		await step(aid, 0, 'email');
		const cid = await contact();
		await enroll(db, aid, [cid], { now: at(0) });
		const p = await one<{ id: number }>('SELECT id FROM automation_enrollments WHERE contact_id = ?', cid);
		// Another automation mailed them an hour ago.
		await db.prepare("INSERT INTO automation_enrollment_events (enrollment_id, automation_id, contact_id, kind, detail, at) VALUES (?, ?, ?, 'sent', 'Earlier', ?)").bind(p.id, aid, cid, sql(-60)).run();
		await run(1);
		expect(await sends(cid)).toBe(0); // held by the cap
		await ageContact(db, cid, DAY, '@tester', at(2));
		await run(3);
		expect(await sends(cid)).toBe(1);
	});

	it('a site visit cooldown', async () => {
		const site = (await one<{ id: number }>("INSERT INTO tracking_sites (name, domain, origins, site_key, enabled) VALUES ('Site', 'ourco.example', '[]', 'dsv_age', 1) RETURNING id")).id;
		const aid = await automation('multiple');
		await step(aid, 0, 'tag', { tag_action: 'add', tag_name: 'visited' });
		await db.prepare("INSERT INTO automation_triggers (automation_id, position, trigger_type, trigger_path_op, trigger_cooldown_hours, trigger_config) VALUES (?, 0, 'site_visit', 'any', 24, ?)").bind(aid, JSON.stringify({ real_people: false })).run();
		const cid = await contact();
		const fire = (m: number) => fireSiteVisitTriggers(db, { siteId: site, contactId: cid, path: '/pricing' }, at(m));
		expect((await fire(0)).enrolled).toBe(1);
		await db.prepare("UPDATE automation_enrollments SET status = 'completed', next_run_at = NULL WHERE contact_id = ?").bind(cid).run();
		expect((await fire(60)).cooling).toBe(1);
		await ageContact(db, cid, DAY, '@tester', at(61));
		expect((await fire(62)).enrolled).toBe(1);
	});

	it('the click settle queue', async () => {
		const cid = await contact();
		const ev = (await one<{ id: number }>("INSERT INTO events (contact_id, type, recorded_at) VALUES (?, 'scanner_click', ?) RETURNING id", cid, sql(0))).id;
		await db.prepare('INSERT INTO pending_click_events (event_id, due_at, queued_at) VALUES (?, ?, ?)').bind(ev, sql(15), sql(0)).run();
		expect((await processSettledClicks(db, at(2))).taken).toBe(0);
		await ageContact(db, cid, 3 * DAY, '@tester', at(2));
		expect((await processSettledClicks(db, at(3))).taken).toBe(1); // acted on, not dropped as stale
		expect((await processSettledClicks(db, at(4))).expired).toBe(0);
	});

	it('"opened in the last 7 days" expires', async () => {
		const cid = await contact();
		// This rule reads the database's own clock, so the open is a day old by that clock.
		await db.prepare("INSERT INTO events (contact_id, type, recorded_at) VALUES (?, 'open', datetime('now', '-1 days'))").bind(cid).run();
		const rule = compileRule({ field: 'last_open_within_days', op: 'within', value: '7' })!;
		const matches = async () => !!(await db.prepare(`SELECT 1 FROM contacts c WHERE c.id = ? AND ${rule.clause}`).bind(cid, ...rule.binds).first());
		expect(await matches()).toBe(true);
		await ageContact(db, cid, 7 * DAY, '@tester', at(0));
		expect(await matches()).toBe(false);
	});

	it('a contact the heartbeat is working on is skipped whole; bounds are checked', async () => {
		const aid = await automation();
		await step(aid, 0, 'wait', { wait_config: JSON.stringify({ mode: 'delay', seconds: DAY }) });
		const busy = await contact();
		const free = await contact();
		await enroll(db, aid, [busy, free], { now: at(0) });
		await db.prepare('UPDATE automation_enrollments SET claimed_until = ? WHERE contact_id = ?').bind(sql(30), busy).run();
		const before = await one<{ enrolled_at: string }>('SELECT enrolled_at FROM automation_enrollments WHERE contact_id = ?', busy);
		expect(await ageAutomation(db, aid, 3600, '@tester', at(1))).toMatchObject({ ok: true, contacts: 1, skipped: 1 });
		expect((await one<{ enrolled_at: string }>('SELECT enrolled_at FROM automation_enrollments WHERE contact_id = ?', busy)).enrolled_at).toBe(before.enrolled_at);
		const logged = (await one<{ n: number }>('SELECT COUNT(*) AS n FROM test_tool_log')).n;
		expect(await ageContact(db, busy, 3600, '@tester', at(1))).toMatchObject({ ok: false, status: 409 });
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM test_tool_log')).n).toBe(logged); // nothing done, nothing logged
		expect(await ageContact(db, free, 30, '@tester', at(1))).toMatchObject({ ok: false, status: 400 });
		expect(await ageContact(db, free, 366 * DAY, '@tester', at(1))).toMatchObject({ ok: false, status: 400 });
		expect(await ageAutomation(db, aid + 999, 3600, '@tester', at(1))).toMatchObject({ ok: false, status: 404 });
	});
});
