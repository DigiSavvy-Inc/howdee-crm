import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';

// #809: "Wait until they do anything" (the activity wait), the rules wait's "Only count what
// happens after the wait starts" switch, changing a wait's length while contacts are in it, and
// the go-to limit. One fixed clock: every tick and event time is built from NOW.
const spies = vi.hoisted(() => ({ sendBatch: vi.fn() }));
vi.mock('../src/lib/server/postmark', async (orig) => ({ ...(await orig<object>()), sendBatch: spies.sendBatch }));

import { enroll, tick } from '../src/lib/server/automations';
import { addStep, readSpec, updateStep, WAIT_SAVE_FAILED, waitingAtStep, type Actor } from '../src/lib/server/automation-write';
import { automationStepStats } from '../src/lib/server/automation-read';
import { timelineFor } from '../src/lib/server/automation-flow';
import { ACTIVITY_SCANNER_WINDOW_MINUTES, WAKE_SQL, wakeActivityWaits } from '../src/lib/server/activity-wait';
import { outlineLines } from '../src/lib/server/ai/tools/automation-input';
import { simulateContact } from '../src/lib/server/automation-simulate';
import { isAbsenceRule } from '../src/lib/server/segment-query';
import editor from '../src/routes/automations/[id]/+page.svelte?raw';
import { SCANNER_VISIT_WINDOW_MINUTES } from '../src/lib/server/site-trigger';
import {
	WAIT_RELEASE_PER_TICK,
	jumpLimitText,
	normalizeWait,
	stepHasLanes,
	waitLaneLabels,
	waitLengthSeconds,
	waitText,
	waitingApplyLabel,
	waitingChange,
	waitingChoiceHint,
	waitingKindQuestion,
	waitingQuestion,
	type WaitSpec
} from '../src/lib/automation-flow';
import { GOTO_MAX_JUMPS_PER_PASS, gotoLoopWarnings } from '../src/lib/automation-action-labels';
import { deleteMessage } from '../src/lib/automation-editor';

const db = (env as any).DB as D1Database;
const cfg = { token: 'x', secret: 's', baseUrl: 'https://app.test', stream: 'broadcast' };
const actor: Actor = { kind: 'system' };

// Later than the real clock, so the tick's due check (MAX(real now, NOW)) runs on NOW.
const NOW = Date.parse('2030-06-03T10:00:00Z');
const at = (minutes: number) => new Date(NOW + minutes * 60_000);
const sql = (minutes: number) => at(minutes).toISOString().slice(0, 19).replace('T', ' ');

beforeEach(async () => {
	vi.clearAllMocks();
	await db.batch([
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM replies'),
		db.prepare('DELETE FROM form_submissions'),
		db.prepare('DELETE FROM forms'),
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
		db.prepare(`DELETE FROM app_state WHERE key IN ('automation_frequency_cap', 'timezone', 'automation_click_settle_minutes')`)
	]);
});

const one = async <T>(q: string, ...binds: unknown[]) => (await db.prepare(q).bind(...binds).first<T>())!;
const automation = async (status = 'active') =>
	(await one<{ id: number }>("INSERT INTO automations (name, status, trigger_type) VALUES ('Flow', ?, 'manual') RETURNING id", status)).id;
async function step(aid: number, position: number, type: string, o: Record<string, string | number | null> = {}): Promise<number> {
	const cols: Record<string, string | number | null> = { automation_id: aid, position, type, delay_before_seconds: 0, subject: '', body_md: '', from_email: '', ...o };
	const keys = Object.keys(cols);
	return (await one<{ id: number }>(`INSERT INTO automation_steps (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')}) RETURNING id`, ...keys.map((k) => cols[k]))).id;
}
const contact = async (email: string) => (await one<{ id: number }>('INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id', email)).id;
const pass = (aid: number, cid: number) =>
	one<{ id: number; status: string; next_run_at: string | null; wait_started_at: string | null; wait_length_seconds: number | null }>(
		'SELECT id, status, next_run_at, wait_started_at, wait_length_seconds FROM automation_enrollments WHERE automation_id = ? AND contact_id = ? ORDER BY id DESC LIMIT 1',
		aid,
		cid
	);
const hasTag = async (cid: number, tag: string) =>
	!!(await db.prepare(`SELECT 1 FROM list_members lm JOIN lists l ON l.id = lm.list_id WHERE lm.contact_id = ? AND l.kind = 'tag' AND l.name = ?`).bind(cid, tag).first());
const timeline = async (id: number) => (await timelineFor(db, [id])).get(id)!.map((e) => `${e.kind}${e.detail ? `:${e.detail}` : ''}`);
const run = (minutes: number) => tick(db, cfg, { now: at(minutes) });
const DAY_MINUTES = 24 * 60;

const ACTIVITY = { mode: 'activity', activities: ['opened', 'clicked', 'visited', 'form', 'replied'], timeout_seconds: 86400 };

/** An activity wait with a tag in each lane; the contact is enrolled and has started waiting at NOW. */
async function activityFlow(wait: object = ACTIVITY, email = 'pat@example.test') {
	const aid = await automation();
	const w = await step(aid, 0, 'wait', { wait_config: JSON.stringify(wait) });
	await step(aid, 0, 'tag', { parent_step_id: w, branch_label: 'yes', tag_action: 'add', tag_name: 'did' });
	await step(aid, 0, 'tag', { parent_step_id: w, branch_label: 'no', tag_action: 'add', tag_name: 'nothing' });
	const cid = await contact(email);
	await enroll(db, aid, [cid]);
	await run(0); // starts waiting at NOW
	return { aid, w, cid };
}
const event = (cid: number, type: string, minutes: number, detail: object = {}) =>
	db.prepare('INSERT INTO events (contact_id, type, detail, recorded_at) VALUES (?, ?, ?, ?)').bind(cid, type, JSON.stringify(detail), sql(minutes)).run();

describe('activity wait: config and words', () => {
	it('normalizes the ticked activities and a 1 hour – 90 day limit', () => {
		expect(normalizeWait({ mode: 'activity', activities: ['replied', 'opened'], timeout_seconds: 7200, event: 'x' })).toEqual({
			ok: true,
			wait: { mode: 'activity', activities: ['opened', 'replied'], timeout_seconds: 7200 }
		});
		expect(normalizeWait({ mode: 'activity', activities: [], timeout_seconds: 7200 })).toMatchObject({ ok: false });
		expect(normalizeWait({ mode: 'activity', activities: ['dances'], timeout_seconds: 7200 })).toMatchObject({ ok: false });
		expect(normalizeWait({ mode: 'activity', activities: ['opened'], timeout_seconds: 60 })).toMatchObject({ ok: false });
		expect(stepHasLanes({ type: 'wait', wait_config: JSON.stringify(ACTIVITY) })).toBe(true);
		expect(waitLaneLabels('activity')).toEqual({ yes: 'Did something', no: 'Did nothing' });
		expect(waitText({ mode: 'activity', activities: ['opened', 'clicked', 'replied'], timeout_seconds: 3 * 86400 })).toBe(
			'Wait until they open an email, click a link or reply, up to 3 days'
		);
		expect(waitLengthSeconds({ mode: 'activity', activities: ['opened'], timeout_seconds: 7200 })).toBe(7200);
		expect(waitLengthSeconds({ mode: 'rules', rules: { match: 'all', rules: [] } })).toBe(0);
		expect(waitLengthSeconds({ mode: 'window', start: '09:00', end: '17:00' })).toBeNull();
		expect(waitingQuestion(3)).toBe('3 contacts are waiting here. Keep their original wait, or apply the new length from when each one started waiting?');
		expect(ACTIVITY_SCANNER_WINDOW_MINUTES).toBe(SCANNER_VISIT_WINDOW_MINUTES);
	});
});

describe('activity wait: engine', () => {
	it('the event that came before the wait never satisfies it; a real open after it does', async () => {
		const aid = await automation();
		const w = await step(aid, 0, 'wait', { wait_config: JSON.stringify(ACTIVITY) });
		await step(aid, 0, 'tag', { parent_step_id: w, branch_label: 'yes', tag_action: 'add', tag_name: 'did' });
		const cid = await contact('pat@example.test');
		await event(cid, 'open', -1); // the open that started it
		await enroll(db, aid, [cid]);
		await run(0);
		expect((await pass(aid, cid)).next_run_at).toBe(sql(5)); // parked: the entry open doesn't count
		await event(cid, 'open', 2);
		await run(6);
		await run(7);
		expect(await hasTag(cid, 'did')).toBe(true);
		expect(await timeline((await pass(aid, cid)).id)).toContain('wait:did something (opened)');
	});

	it('an auto-open and a scanner click do not count', async () => {
		const { aid, cid } = await activityFlow();
		await event(cid, 'open', 1, { UserAgent: 'Apple Mail (proxy)' });
		await event(cid, 'scanner_click', 1);
		await run(6);
		expect((await pass(aid, cid)).status).toBe('active');
		expect(await hasTag(cid, 'did')).toBe(false);
	});

	it('a click counts once it has settled (2 minutes by default)', async () => {
		const { aid, cid } = await activityFlow();
		await event(cid, 'click', 4);
		await run(5); // the click is 1 minute old: not yet; wakes when it settles
		expect((await pass(aid, cid)).next_run_at).toBe(sql(6));
		await run(6);
		await run(7);
		expect(await hasTag(cid, 'did')).toBe(true);
	});

	it('a page visit, a form and a reply each count', async () => {
		// Visit
		{
			const { aid, cid } = await activityFlow();
			const site = (await one<{ id: number }>("INSERT INTO tracking_sites (name, domain, site_key) VALUES ('S', 'example.test', 'dsv_k1') RETURNING id")).id;
			await db.prepare("INSERT INTO site_events (site_id, contact_id, kind, name, path, occurred_at, received_at) VALUES (?, ?, 'pageview', 'pageview', '/pricing', ?, ?)").bind(site, cid, sql(1), sql(1)).run();
			await run(6);
			await run(7);
			expect(await hasTag(cid, 'did')).toBe(true);
			await db.prepare('DELETE FROM automation_enrollments WHERE automation_id = ?').bind(aid).run();
		}
		// Form
		{
			const { cid } = await activityFlow(ACTIVITY, 'sam@example.test');
			const form = (await one<{ id: number }>("INSERT INTO forms (name, slug, spec) VALUES ('F', 'f', '{}') RETURNING id")).id;
			await db.prepare("INSERT INTO form_submissions (form_id, contact_id, status, created_at) VALUES (?, ?, 'added', ?)").bind(form, cid, sql(1)).run();
			await run(6);
			await run(7);
			expect(await hasTag(cid, 'did')).toBe(true);
		}
	});

	it('a reply counts only from their own address and when it is not automatic', async () => {
		const { aid, cid } = await activityFlow();
		await db.prepare('INSERT INTO replies (contact_id, from_email, received_at, auto_reply) VALUES (?, ?, ?, 1)').bind(cid, 'pat@example.test', sql(1)).run();
		await db.prepare('INSERT INTO replies (contact_id, from_email, received_at, auto_reply) VALUES (?, ?, ?, 0)').bind(cid, 'other@example.test', sql(1)).run();
		await run(6);
		expect((await pass(aid, cid)).status).toBe('active');
		await db.prepare('INSERT INTO replies (contact_id, from_email, received_at, auto_reply) VALUES (?, ?, ?, 0)').bind(cid, 'pat@example.test', sql(7)).run();
		await run(12);
		await run(13);
		expect(await hasTag(cid, 'did')).toBe(true);
	});

	it('wakes promptly: a counted event makes the parked pass due at once', async () => {
		const { aid, cid } = await activityFlow();
		expect((await pass(aid, cid)).next_run_at).toBe(sql(5));
		await event(cid, 'open', 1);
		expect(await wakeActivityWaits(db, cid, 'opened', at(1))).toBe(1);
		expect((await pass(aid, cid)).next_run_at).toBe(sql(1));
		// An activity the wait doesn't count wakes nothing.
		const other = await activityFlow({ mode: 'activity', activities: ['replied'], timeout_seconds: 86400 }, 'sam@example.test');
		expect(await wakeActivityWaits(db, other.cid, 'opened', at(1))).toBe(0);
		await run(1);
		await run(2);
		expect(await hasTag(cid, 'did')).toBe(true);
	});

	it('the time limit sends them down "Did nothing"', async () => {
		const { aid, cid } = await activityFlow();
		await run(24 * 60);
		await run(24 * 60 + 1);
		expect(await hasTag(cid, 'nothing')).toBe(true);
		expect(await timeline((await pass(aid, cid)).id)).toContain('wait:did nothing in time');
	});
});

describe('rules wait: only count what happens after the wait starts', () => {
	const CLICKED = { match: 'all' as const, rules: [{ field: 'clicked', op: 'within', value: '30' }] };

	it('off (a wait made before the switch): an earlier click matches at once; on: it does not', async () => {
		const off = await automation();
		const w1 = await step(off, 0, 'wait', { wait_config: JSON.stringify({ mode: 'rules', rules: CLICKED }) });
		await step(off, 0, 'tag', { parent_step_id: w1, branch_label: 'yes', tag_action: 'add', tag_name: 'off-yes' });
		const on = await automation();
		const w2 = await step(on, 0, 'wait', { wait_config: JSON.stringify({ mode: 'rules', rules: CLICKED, since_start: true }) });
		await step(on, 0, 'tag', { parent_step_id: w2, branch_label: 'yes', tag_action: 'add', tag_name: 'on-yes' });
		const cid = await contact('pat@example.test');
		// A click just before the wait starts, inside the rule's 30-day window by the real clock.
		await db.prepare(`INSERT INTO events (contact_id, type, recorded_at) VALUES (?, 'click', datetime('now', '-1 day'))`).bind(cid).run();
		await enroll(db, off, [cid]);
		await enroll(db, on, [cid]);
		await run(0);
		await run(1);
		expect(await hasTag(cid, 'off-yes')).toBe(true);
		expect(await hasTag(cid, 'on-yes')).toBe(false);
	});

	it('a new rules wait gets the switch on; an older one reads (and exports) as off', async () => {
		const aid = await automation('draft');
		const add = await addStep(db, aid, { type: 'wait' }, actor);
		const wid = add.ok ? add.data.step_id : 0;
		expect((await updateStep(db, aid, { step_id: wid, fields: { wait: { mode: 'rules', rules: CLICKED } } }, actor)).ok).toBe(true);
		expect(JSON.parse((await one<{ wait_config: string }>('SELECT wait_config FROM automation_steps WHERE id = ?', wid)).wait_config).since_start).toBe(true);
		const old = await automation('draft');
		await step(old, 0, 'wait', { wait_config: JSON.stringify({ mode: 'rules', rules: CLICKED }) });
		const spec = await readSpec(db, old);
		expect(spec.ok && spec.data.steps[0].wait?.since_start).toBe(false);
	});
});

describe('changing a wait while contacts are in it', () => {
	async function delayFlow(n: number, seconds: number) {
		const aid = await automation();
		const w = await step(aid, 0, 'wait', { wait_config: JSON.stringify({ mode: 'delay', seconds }) });
		await db
			.prepare(
				`WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?)
				 INSERT INTO contacts (email, subscribed) SELECT 'c' || i || '@example.test', 1 FROM k`
			)
			.bind(n)
			.run();
		// Each started waiting i seconds before NOW - 2 hours, with the old length stamped (as the engine does).
		await db
			.prepare(
				`INSERT INTO automation_enrollments (automation_id, contact_id, status, current_step_id, next_run_at, wait_started_at, wait_length_seconds)
				 SELECT ?, c.id, 'active', ?, datetime(?, '+' || ? || ' seconds'), datetime(?, '-' || c.id || ' seconds'), ?
				 FROM contacts c`
			)
			.bind(aid, w, sql(-120), seconds, sql(-120), seconds)
			.run();
		return { aid, w };
	}

	it('keep (the default) leaves everyone on their original length', async () => {
		const { aid, w } = await delayFlow(3, 86400);
		const before = await db.prepare('SELECT next_run_at FROM automation_enrollments ORDER BY id').all<{ next_run_at: string }>();
		expect((await updateStep(db, aid, { step_id: w, fields: { wait: { mode: 'delay', seconds: 3600 } }, now: at(0) }, actor)).ok).toBe(true);
		const after = await db.prepare('SELECT next_run_at, wait_length_seconds FROM automation_enrollments ORDER BY id').all<{ next_run_at: string; wait_length_seconds: number }>();
		expect(after.results.map((r) => r.next_run_at)).toEqual(before.results.map((r) => r.next_run_at));
		expect(after.results.every((r) => r.wait_length_seconds === 86400)).toBe(true);
	});

	it('keep stamps the old length on passes that started waiting before #809', async () => {
		const { aid, w } = await delayFlow(2, 86400);
		await db.prepare('UPDATE automation_enrollments SET wait_length_seconds = NULL').run();
		await updateStep(db, aid, { step_id: w, fields: { wait: { mode: 'delay', seconds: 3600 } }, now: at(0) }, actor);
		const rows = await db.prepare('SELECT wait_length_seconds FROM automation_enrollments').all<{ wait_length_seconds: number }>();
		expect(rows.results.every((r) => r.wait_length_seconds === 86400)).toBe(true);
	});

	it('apply: contacts whose new end has passed are released at most the per-tick limit per minute, oldest first', async () => {
		// The limit is injectable: 45 contacts at 10 per minute stand in for thousands at 200.
		const { aid, w } = await delayFlow(45, 86400);
		expect((await updateStep(db, aid, { step_id: w, fields: { wait: { mode: 'delay', seconds: 3600 } }, waiting: 'apply', now: at(0), releasePerTick: 10 }, actor)).ok).toBe(true);
		const due = async (minutes: number) => (await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_enrollments WHERE next_run_at <= ?', sql(minutes))).n;
		expect(WAIT_RELEASE_PER_TICK).toBe(200);
		// Whole minutes only (an integer group, never a fraction of one).
		const times = await db.prepare('SELECT DISTINCT next_run_at AS t FROM automation_enrollments ORDER BY t').all<{ t: string }>();
		expect(times.results.map((r) => r.t)).toEqual([sql(0), sql(1), sql(2), sql(3), sql(4)]);
		expect([await due(0), await due(1), await due(2), await due(3), await due(4)]).toEqual([10, 20, 30, 40, 45]);
		const stamped = await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_enrollments WHERE wait_length_seconds = 3600');
		expect(stamped.n).toBe(45);
		// The oldest waiters go first.
		const first = await one<{ next_run_at: string }>('SELECT next_run_at FROM automation_enrollments ORDER BY wait_started_at LIMIT 1');
		expect(first.next_run_at).toBe(sql(0));
		const last = await one<{ next_run_at: string }>('SELECT next_run_at FROM automation_enrollments ORDER BY wait_started_at DESC LIMIT 1');
		expect(last.next_run_at).toBe(sql(4));
	});

	it('apply failing leaves the new length unsaved and says so', async () => {
		const { aid, w } = await delayFlow(3, 86400);
		const before = await one<{ wait_config: string }>('SELECT wait_config FROM automation_steps WHERE id = ?', w);
		await db.prepare(`CREATE TRIGGER fail_release BEFORE UPDATE OF next_run_at ON automation_enrollments BEGIN SELECT RAISE(ABORT, 'release failed'); END`).run();
		try {
			const r = await updateStep(db, aid, { step_id: w, fields: { wait: { mode: 'delay', seconds: 3600 } }, waiting: 'apply', now: at(0) }, actor);
			expect(r).toMatchObject({ ok: false, error: WAIT_SAVE_FAILED, status: 500 });
		} finally {
			await db.prepare('DROP TRIGGER IF EXISTS fail_release').run();
		}
		expect((await one<{ wait_config: string }>('SELECT wait_config FROM automation_steps WHERE id = ?', w)).wait_config).toBe(before.wait_config);
		const rows = await db.prepare('SELECT wait_length_seconds FROM automation_enrollments').all<{ wait_length_seconds: number }>();
		expect(rows.results.every((r) => r.wait_length_seconds === 86400)).toBe(true);
	});

	it('apply a longer length: the engine waits the new length', async () => {
		const aid = await automation();
		const w = await step(aid, 0, 'wait', { wait_config: JSON.stringify({ mode: 'delay', seconds: 3600 }) });
		await step(aid, 1, 'tag', { tag_action: 'add', tag_name: 'after' });
		const cid = await contact('pat@example.test');
		await enroll(db, aid, [cid]);
		await run(0);
		expect((await pass(aid, cid)).wait_length_seconds).toBe(3600);
		await updateStep(db, aid, { step_id: w, fields: { wait: { mode: 'delay', seconds: 7200 } }, waiting: 'apply', now: at(1) }, actor);
		await run(61); // the old end: parks again until the new one
		expect(await hasTag(cid, 'after')).toBe(false);
		expect((await pass(aid, cid)).next_run_at).toBe(sql(120));
		await run(120);
		await run(121);
		expect(await hasTag(cid, 'after')).toBe(true);
	});

	it('the delete dialog says how many wait and where they go', () => {
		expect(deleteMessage('wait', 4)).toMatch(/^4 contacts are waiting here\. .*move to the step after it/);
		expect(deleteMessage('wait', 0)).not.toMatch(/waiting here/);
	});
});

describe('the go-to limit', () => {
	it('the timeline says the limit was reached', async () => {
		const aid = await automation();
		const first = await step(aid, 0, 'tag', { tag_action: 'add', tag_name: 'loop' });
		const go = await step(aid, 1, 'action', { action_kind: 'goto_step', target_step_id: first });
		const cid = await contact('pat@example.test');
		await enroll(db, aid, [cid]);
		await db
			.prepare('UPDATE automation_enrollments SET current_step_id = ?, jump_count = ?, next_run_at = ?')
			.bind(go, GOTO_MAX_JUMPS_PER_PASS, sql(-1))
			.run();
		await run(0);
		const p = await pass(aid, cid);
		expect(await timeline(p.id)).toContain(`action:${jumpLimitText(true, GOTO_MAX_JUMPS_PER_PASS)}`);
	});

	it('activation warns about a go-to pointing back with no wait in between', () => {
		const base = { parent_step_id: null, branch_label: null };
		const steps = [
			{ id: 1, position: 0, type: 'email', ...base },
			{ id: 2, position: 1, type: 'tag', ...base },
			{ id: 3, position: 2, type: 'action', action_kind: 'goto_step', target_step_id: 1, ...base }
		];
		expect(gotoLoopWarnings(steps, 25)).toEqual([expect.stringContaining('Step 3 goes back to step 1 with no wait in between')]);
		expect(gotoLoopWarnings([...steps.slice(0, 1), { ...steps[1], delay_before_seconds: 3600 }, steps[2]], 25)).toEqual([]);
		expect(gotoLoopWarnings([...steps.slice(0, 1), { ...steps[1], type: 'wait' }, steps[2]], 25)).toEqual([]);
		expect(gotoLoopWarnings([{ ...steps[2], position: 0, target_step_id: 2 }, { ...steps[1], position: 1 }], 25)).toEqual([]); // forward
	});
});

describe('activity wait: the deadline (#809 review)', () => {
	const HOUR = { ...ACTIVITY, timeout_seconds: 3600 }; // deadline = minute 60

	it('a real click just before the deadline is held until it settles, then counts', async () => {
		const { aid, cid } = await activityFlow(HOUR);
		await event(cid, 'click', 59);
		await run(60); // the click is 1 minute old (settle 2): held, not "Did nothing"
		expect((await pass(aid, cid)).next_run_at).toBe(sql(61));
		expect(await hasTag(cid, 'nothing')).toBe(false);
		await run(61);
		await run(62);
		expect(await hasTag(cid, 'did')).toBe(true);
		expect(await hasTag(cid, 'nothing')).toBe(false);
	});

	it('a click held at the deadline that turns out to be a scanner goes down "Did nothing"', async () => {
		const { aid, cid } = await activityFlow(HOUR);
		await event(cid, 'click', 59);
		await run(60);
		await db.prepare("UPDATE events SET type = 'scanner_click' WHERE contact_id = ?").bind(cid).run();
		await run(61);
		await run(62);
		expect(await hasTag(cid, 'nothing')).toBe(true);
		expect(await timeline((await pass(aid, cid)).id)).toContain('wait:did nothing in time');
	});

	it('activity after the deadline never counts, even when the tick runs late', async () => {
		const { cid } = await activityFlow(HOUR);
		await event(cid, 'open', 61);
		await db.prepare('INSERT INTO replies (contact_id, from_email, received_at, auto_reply) VALUES (?, ?, ?, 0)').bind(cid, 'pat@example.test', sql(62)).run();
		await run(65);
		await run(66);
		expect(await hasTag(cid, 'nothing')).toBe(true);
		expect(await hasTag(cid, 'did')).toBe(false);
	});
});

describe('activity wait: visits (#809 review)', () => {
	const site = async () => (await one<{ id: number }>("INSERT INTO tracking_sites (name, domain, site_key) VALUES ('S', 'example.test', 'dsv_k2') RETURNING id")).id;
	const view = (siteId: number, cid: number, occurred: number, received: number) =>
		db
			.prepare("INSERT INTO site_events (site_id, contact_id, kind, name, path, occurred_at, received_at) VALUES (?, ?, 'pageview', 'pageview', '/a', ?, ?)")
			.bind(siteId, cid, sql(occurred), sql(received))
			.run();

	it('counts once settled, by the server receive time, not the visitor clock', async () => {
		const { aid, cid } = await activityFlow();
		await view(await site(), cid, -500, 4); // the visitor's clock says long before the wait
		await run(5); // 1 minute old: held until it settles
		expect((await pass(aid, cid)).next_run_at).toBe(sql(6));
		await run(6);
		await run(7);
		expect(await hasTag(cid, 'did')).toBe(true);
	});

	it('received before the wait started does not count, whatever the visitor clock says', async () => {
		const { aid, cid } = await activityFlow();
		await view(await site(), cid, 1, -10);
		await run(6);
		expect((await pass(aid, cid)).status).toBe('active');
		expect(await hasTag(cid, 'did')).toBe(false);
	});

	it('a scanner click within 2 minutes after the visit means it does not count', async () => {
		const { aid, cid } = await activityFlow();
		await view(await site(), cid, 1, 1);
		await event(cid, 'scanner_click', 2.5);
		await run(6);
		expect((await pass(aid, cid)).status).toBe('active');
		expect(await hasTag(cid, 'did')).toBe(false);
	});
});

describe('the wake is cheap (#809 review)', () => {
	it('uses the contact index and looks up only the pass’s own step', async () => {
		const plan = await db.prepare(`EXPLAIN QUERY PLAN ${WAKE_SQL}`).bind(sql(0), 1, sql(0), 'opened').all<{ detail: string }>();
		const lines = plan.results.map((r) => r.detail);
		expect(lines.some((l) => /automation_enrollments USING INDEX idx_enrollments_contact \(contact_id=\?\)/.test(l))).toBe(true);
		expect(lines.some((l) => /SEARCH s USING INTEGER PRIMARY KEY/.test(l))).toBe(true);
		expect(lines.some((l) => /SCAN (s|automation_steps)\b/.test(l))).toBe(false);
	});

	it('an event kind no activity wait counts runs no query', async () => {
		let prepared = 0;
		const counted = new Proxy(db, {
			get(t, k) {
				if (k === 'prepare') return (q: string) => (prepared++, t.prepare(q));
				const v = (t as any)[k];
				return typeof v === 'function' ? v.bind(t) : v;
			}
		});
		expect(await wakeActivityWaits(counted, 1, 'bounced' as never, at(0))).toBe(0);
		expect(prepared).toBe(0);
	});
});

describe('rules wait: "did not" rules with the switch on (#809 review)', () => {
	it('a negated rule is evaluated as with the switch off, so the wait does not end at once', async () => {
		const NOT_OPENED = { match: 'all' as const, rules: [{ field: 'opened', op: 'not', value: '30' }] };
		const aid = await automation();
		const w = await step(aid, 0, 'wait', { wait_config: JSON.stringify({ mode: 'rules', rules: NOT_OPENED, since_start: true, timeout_seconds: 86400 }) });
		await step(aid, 0, 'tag', { parent_step_id: w, branch_label: 'yes', tag_action: 'add', tag_name: 'quiet' });
		const opener = await contact('pat@example.test');
		const silent = await contact('sam@example.test');
		// An open just before the wait, inside the rule's 30-day window by the real clock.
		await db.prepare(`INSERT INTO events (contact_id, type, recorded_at) VALUES (?, 'open', datetime('now', '-1 day'))`).bind(opener).run();
		await enroll(db, aid, [opener, silent]);
		await run(0);
		await run(1);
		expect(await hasTag(opener, 'quiet')).toBe(false); // bounded to the wait, it would be true at once
		expect(await hasTag(silent, 'quiet')).toBe(true);
	});

	it('which rules are "did not" rules', () => {
		expect(isAbsenceRule({ field: 'opened', op: 'not', value: '30' })).toBe(true);
		expect(isAbsenceRule({ field: 'opened', op: 'within', value: '30' })).toBe(false);
		expect(isAbsenceRule({ field: 'replied', op: 'no', value: '' })).toBe(true);
		expect(isAbsenceRule({ field: 'form_submitted', op: 'no', value: '' })).toBe(true);
		expect(isAbsenceRule({ field: 'visited', op: 'not', value: '/a' })).toBe(true);
		expect(isAbsenceRule({ field: 'event', op: 'not', value: 'x' })).toBe(true);
		expect(isAbsenceRule({ field: 'never_opened', op: 'yes', value: '' })).toBe(true);
		expect(isAbsenceRule({ field: 'never_opened', op: 'no', value: '' })).toBe(false);
		expect(isAbsenceRule({ field: 'opens_last_90d', op: 'lte', value: '2' })).toBe(true);
		expect(isAbsenceRule({ field: 'opens_last_90d', op: 'lt', value: '2' })).toBe(true);
		expect(isAbsenceRule({ field: 'opens_last_90d', op: 'eq', value: '0' })).toBe(true);
		expect(isAbsenceRule({ field: 'opens_last_90d', op: 'gte', value: '1' })).toBe(false);
		expect(isAbsenceRule({ field: 'last_open_within_days', op: 'not', value: '7' })).toBe(true);
		expect(isAbsenceRule({ field: 'tag', op: 'not', value: 'x' })).toBe(false);
	});
});

describe('a double opt-in form submission counts from its confirmation (#809 review)', () => {
	it('in a rules wait with the switch on, the same as in an activity wait', async () => {
		await db.prepare('DELETE FROM subscription_confirmations').run();
		const SUBMITTED = { match: 'all', rules: [{ field: 'form_submitted', op: 'yes', value: '' }] };
		const rules = await automation();
		const w1 = await step(rules, 0, 'wait', { wait_config: JSON.stringify({ mode: 'rules', rules: SUBMITTED, since_start: true, timeout_seconds: 86400 }) });
		await step(rules, 0, 'tag', { parent_step_id: w1, branch_label: 'yes', tag_action: 'add', tag_name: 'rules-yes' });
		const activity = await automation();
		const w2 = await step(activity, 0, 'wait', { wait_config: JSON.stringify({ mode: 'activity', activities: ['form'], timeout_seconds: 86400 }) });
		await step(activity, 0, 'tag', { parent_step_id: w2, branch_label: 'yes', tag_action: 'add', tag_name: 'activity-yes' });
		const cid = await contact('pat@example.test');
		// Submitted before the waits started; waiting on its confirmation.
		const form = (await one<{ id: number }>("INSERT INTO forms (name, slug, spec) VALUES ('F', 'f2', '{}') RETURNING id")).id;
		const sub = (await one<{ id: number }>("INSERT INTO form_submissions (form_id, contact_id, status, created_at) VALUES (?, ?, 'added', ?) RETURNING id", form, cid, sql(-30))).id;
		const conf = (
			await one<{ id: number }>(
				"INSERT INTO subscription_confirmations (contact_id, email, token_hash, intent, expires_at) VALUES (?, 'pat@example.test', 'h809', ?, ?) RETURNING id",
				cid,
				JSON.stringify({ form_submission_id: sub }),
				sql(DAY_MINUTES)
			)
		).id;
		await enroll(db, rules, [cid]);
		await enroll(db, activity, [cid]);
		await run(0);
		await db.prepare('UPDATE automation_enrollments SET next_run_at = ?').bind(sql(1)).run();
		await run(1); // unconfirmed: neither counts it
		await run(2);
		expect([await hasTag(cid, 'rules-yes'), await hasTag(cid, 'activity-yes')]).toEqual([false, false]);
		await db.prepare('UPDATE subscription_confirmations SET confirmed_at = ? WHERE id = ?').bind(sql(3), conf).run();
		await db.prepare('UPDATE automation_enrollments SET next_run_at = ?').bind(sql(4)).run();
		await run(4);
		await run(5);
		expect([await hasTag(cid, 'rules-yes'), await hasTag(cid, 'activity-yes')]).toEqual([true, true]);
	});
});

describe('passes that started waiting before migration 0148 (no stamped length)', () => {
	async function unstamped(wait: object, startedMinutesAgo: number) {
		const aid = await automation();
		const w = await step(aid, 0, 'wait', { wait_config: JSON.stringify(wait) });
		await step(aid, 0, 'tag', { parent_step_id: w, branch_label: 'no', tag_action: 'add', tag_name: 'timed-out' });
		const cid = await contact(`p${startedMinutesAgo}@example.test`);
		await db
			.prepare(
				`INSERT INTO automation_enrollments (automation_id, contact_id, status, current_step_id, next_run_at, wait_started_at, wait_length_seconds)
				 VALUES (?, ?, 'active', ?, ?, ?, NULL)`
			)
			.bind(aid, cid, w, sql(-1), sql(-startedMinutesAgo))
			.run();
		return { aid, cid };
	}
	const EVENT = { mode: 'event', event: 'replied', timeout_seconds: 3600 };
	const RULES = { mode: 'rules', rules: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'never-set' }] }, timeout_seconds: 3600 };

	for (const [name, wait] of [
		['event', EVENT],
		['rules', RULES]
	] as const) {
		it(`${name} wait: the step's own length (1 hour) decides`, async () => {
			const late = await unstamped(wait, 61);
			const early = await unstamped(wait, 30);
			await run(0);
			await run(1);
			expect(await hasTag(late.cid, 'timed-out')).toBe(true);
			expect(await hasTag(early.cid, 'timed-out')).toBe(false);
			expect((await pass(early.aid, early.cid)).status).toBe('active');
		});
	}
});

describe('changing the kind of a wait with contacts in it (#809 review)', () => {
	const DAY = 24 * 60;
	const END = 10 * DAY; // the 30 day delay started 20 days before NOW
	const WINDOW: WaitSpec = { mode: 'window', start: '00:00', end: '23:59', days: 'every' };
	const PAST: WaitSpec = { mode: 'date', at: '2030-01-01T09:00' };
	const OPENED: WaitSpec = { mode: 'activity', activities: ['opened'], timeout_seconds: 3 * 86400 };
	const REPLIED: WaitSpec = { mode: 'event', event: 'replied', timeout_seconds: 3600 };

	/** A 30 day delay with an email after it; the contact started waiting 20 days before NOW. */
	async function longWait() {
		spies.sendBatch.mockImplementation(async (_t: string, msgs: unknown[]) => msgs.map((_, i) => ({ ErrorCode: 0, Message: 'OK', MessageID: `m-${Math.random()}-${i}` })));
		const aid = await automation();
		const w = await step(aid, 0, 'wait', { wait_config: JSON.stringify({ mode: 'delay', seconds: 30 * 86400 }) });
		await step(aid, 1, 'email', { subject: 'Next', body_md: 'Hello', from_email: 'me@ourco.example' });
		const cid = await contact('pat@example.test');
		await enroll(db, aid, [cid]);
		await run(-20 * DAY);
		const p = await pass(aid, cid);
		expect([p.wait_started_at, p.next_run_at]).toEqual([sql(-20 * DAY), sql(END)]);
		// What happened during the old wait: an open and a reply 10 days ago.
		await event(cid, 'open', -10 * DAY);
		await db.prepare('INSERT INTO replies (contact_id, from_email, received_at, auto_reply) VALUES (?, ?, ?, 0)').bind(cid, 'pat@example.test', sql(-10 * DAY)).run();
		return { aid, w, cid };
	}
	const hits = async (id: number) => (await db.prepare('SELECT label FROM automation_branch_hits WHERE enrollment_id = ?').bind(id).all<{ label: string }>()).results.map((r) => r.label);
	const sends = async () => (await one<{ n: number }>('SELECT COUNT(*) AS n FROM recipients')).n;

	for (const [name, wait] of [
		['a send window that is open now', WINDOW],
		['a date already past', PAST],
		['an activity wait (an open 10 days ago)', OPENED],
		['an event wait', REPLIED]
	] as const) {
		it(`keep, to ${name}: nobody moves until the old end, then the new wait starts fresh`, async () => {
			const { aid, w, cid } = await longWait();
			expect((await updateStep(db, aid, { step_id: w, fields: { wait }, waiting: 'keep', now: at(0) }, actor)).ok).toBe(true);
			let p = await pass(aid, cid);
			expect(p.next_run_at).toBe(sql(END)); // its wake time is untouched
			await run(1);
			await run(2);
			p = await pass(aid, cid);
			expect([p.status, p.next_run_at]).toEqual(['active', sql(END)]);
			expect(spies.sendBatch).not.toHaveBeenCalled();
			expect(await sends()).toBe(0);
			expect(await hits(p.id)).toEqual([]);

			await run(END); // the old end: the new kind starts for them now
			p = await pass(aid, cid);
			if (wait.mode === 'window' || wait.mode === 'date') {
				await run(END + 1);
				expect(await sends()).toBe(1);
			} else {
				expect([p.status, p.wait_started_at, await sends()]).toEqual(['active', sql(END), 0]);
				expect(await hits(p.id)).toEqual([]); // the open and the reply 10 days ago don't count
				if (wait.mode === 'event') {
					await run(END + 60); // its 1 hour counts from the old end
					expect(await hits(p.id)).toEqual(['no']);
				}
			}
		});

		it(`apply, to ${name}: everyone moves to the new wait now and it starts fresh`, async () => {
			const { aid, w, cid } = await longWait();
			expect((await updateStep(db, aid, { step_id: w, fields: { wait }, waiting: 'apply', now: at(0) }, actor)).ok).toBe(true);
			let p = await pass(aid, cid);
			expect([p.next_run_at, p.wait_started_at, p.wait_length_seconds]).toEqual([sql(0), null, null]);
			await run(1);
			p = await pass(aid, cid);
			if (wait.mode === 'window' || wait.mode === 'date') {
				await run(2);
				expect(await sends()).toBe(1);
			} else {
				expect([p.status, p.wait_started_at, await sends()]).toEqual(['active', sql(1), 0]);
				expect(await hits(p.id)).toEqual([]); // the open and the reply 10 days ago don't count
				if (wait.mode === 'event') {
					await run(61);
					expect(await hits(p.id)).toEqual(['no']);
				}
			}
		});
	}

	it('after a keep they are still counted as waiting here, and a later edit asks about them', async () => {
		const { aid, w, cid } = await longWait();
		expect((await updateStep(db, aid, { step_id: w, fields: { wait: OPENED }, waiting: 'keep', now: at(0) }, actor)).ok).toBe(true);
		expect((await pass(aid, cid)).wait_started_at).toBeNull();
		// The edit dialog, the canvas pill, Performance and the delete dialog all count them.
		expect(await waitingAtStep(db, aid, w)).toBe(1);
		const stats = await automationStepStats(db, aid);
		expect(stats.find((x) => x.step_id === w)?.waiting).toBe(1);
		expect(deleteMessage('wait', stats.find((x) => x.step_id === w)!.waiting)).toMatch(/^1 contact is waiting here\./);
		expect(editor).toContain('waitingByStep.get(selected.id)');
		// A second edit (a longer limit) asks about them; keep again leaves their wake time alone.
		const second: WaitSpec = { ...OPENED, timeout_seconds: 5 * 86400 };
		expect(waitingChange(OPENED, { mode: 'activity', length: 5 * 86400 })).toBe('longer');
		expect((await updateStep(db, aid, { step_id: w, fields: { wait: second }, waiting: 'keep', now: at(0) }, actor)).ok).toBe(true);
		expect((await pass(aid, cid)).next_run_at).toBe(sql(END));
		// Apply re-wakes them through the spread; the wait then starts fresh for them.
		const third: WaitSpec = { ...OPENED, timeout_seconds: 2 * 86400 };
		expect((await updateStep(db, aid, { step_id: w, fields: { wait: third }, waiting: 'apply', now: at(0) }, actor)).ok).toBe(true);
		expect((await pass(aid, cid)).next_run_at).toBe(sql(0));
		await run(1);
		const p = await pass(aid, cid);
		expect([p.status, p.wait_started_at, p.wait_length_seconds]).toEqual(['active', sql(1), 2 * 86400]);
		expect(await sends()).toBe(0);
	});

	it('an ordinary wait: the count is every active pass at the step, as before', async () => {
		const { aid, w, cid } = await longWait();
		const other = await contact('sam@example.test');
		await enroll(db, aid, [other]); // just arrived, not started yet
		await db.prepare("UPDATE automation_enrollments SET current_step_id = ?, next_run_at = ? WHERE contact_id = ?").bind(w, sql(0), other).run();
		expect(await waitingAtStep(db, aid, w)).toBe(2);
		expect((await automationStepStats(db, aid)).find((x) => x.step_id === w)?.waiting).toBe(2);
		expect((await pass(aid, cid)).wait_started_at).toBe(sql(-20 * DAY));
	});

	it('apply spreads many at the per-tick limit', async () => {
		const aid = await automation();
		const w = await step(aid, 0, 'wait', { wait_config: JSON.stringify({ mode: 'delay', seconds: 86400 }) });
		for (let i = 1; i <= 5; i++) {
			const cid = await contact(`k${i}@example.test`);
			await db
				.prepare(
					`INSERT INTO automation_enrollments (automation_id, contact_id, status, current_step_id, next_run_at, wait_started_at, wait_length_seconds)
					 VALUES (?, ?, 'active', ?, ?, ?, 86400)`
				)
				.bind(aid, cid, w, sql(600 + i), sql(-120 - i))
				.run();
		}
		expect((await updateStep(db, aid, { step_id: w, fields: { wait: OPENED }, waiting: 'apply', now: at(0), releasePerTick: 2 }, actor)).ok).toBe(true);
		const r = await db.prepare('SELECT next_run_at FROM automation_enrollments ORDER BY next_run_at, id').all<{ next_run_at: string }>();
		expect(r.results.map((x) => x.next_run_at)).toEqual([sql(0), sql(0), sql(1), sql(1), sql(2)]);
	});

	it('the dialog says exactly what each choice does', () => {
		const delay = (seconds: number): WaitSpec => ({ mode: 'delay', seconds });
		expect(waitingChange(delay(3600), { mode: 'delay', length: 7200 })).toBe('longer');
		expect(waitingChange(delay(7200), { mode: 'delay', length: 3600 })).toBe('shorter');
		expect(waitingChange(delay(3600), { mode: 'delay', length: 3600 })).toBeNull();
		expect(waitingChange(delay(3600), { mode: 'window', length: null })).toBe('kind');
		const noLimit: WaitSpec = { mode: 'rules', rules: { match: 'all', rules: [] } };
		expect(waitingChange(noLimit, { mode: 'rules', length: 3600 })).toBe('shorter');
		expect(waitingChange({ ...noLimit, timeout_seconds: 3600 }, { mode: 'rules', length: 0 })).toBe('longer');
		expect(waitingChoiceHint('longer')).toMatch(/^Keep: they move on when their original wait ends\. Apply: they wait the new, longer time/);
		expect(waitingChoiceHint('shorter')).toMatch(/^Keep: they move on when their original wait ends\. Apply: their wait ends sooner.*at most 200 per minute, oldest first\.$/);
		expect(waitingChoiceHint('kind')).toMatch(/^Keep: they stay where they are until their current wait ends, then this new wait starts for them\. Apply: they move to the new wait now/);
		expect(waitingKindQuestion(2)).toBe(
			'2 contacts are waiting here and the kind of wait is changing. Keep them where they are until their current wait ends, or move them to the new wait now?'
		);
		expect(waitingApplyLabel('kind')).toBe('Move them to the new wait now');
		expect(waitingApplyLabel('longer')).toBe('Apply the new length from when each one started waiting');
		expect(editor).toContain("waitChange === 'kind' ? waitingKindQuestion(waitingHere) : waitingQuestion(waitingHere)");
		expect(editor).toContain('{waitingChoiceHint(waitChange)}');
		expect(editor).toContain('{#if waitingHere > 0 && waitChange}');
	});
});

describe('lane names of an activity wait (#809 review)', () => {
	it('the Performance tab reads the lane names from the wait', () => {
		expect(editor).toContain('{@const lanes = waitLaneLabels(parseWait(step?.wait_config ?? null))}'); // #812: the wait itself (a date field wait's Too late lane)
		expect(editor).not.toMatch(/did it \{st\.went_yes\}/);
	});

	it('the assistant’s approval card says "Did something" and "Did nothing"', async () => {
		const lines = await outlineLines(db, {
			name: 'Flow',
			trigger: { type: 'manual' },
			steps: [{ type: 'wait', wait: ACTIVITY, yes: [{ type: 'tag', tag_action: 'add', tag_name: 'did' }], no: [] }]
		} as never);
		expect(lines).toContain('  DID SOMETHING:');
		expect(lines).toContain('  DID NOTHING:');
		expect(lines.join('\n')).not.toMatch(/DID IT|TIMED OUT/);
	});
});

describe('the go-to limit: wording and lanes (#809 review)', () => {
	const base = { parent_step_id: null, branch_label: null };

	it('says what really happens, never "within seconds"', () => {
		const steps = [
			{ id: 1, position: 0, type: 'tag', ...base },
			{ id: 3, position: 1, type: 'action', action_kind: 'goto_step', target_step_id: 1, ...base }
		];
		const [w] = gotoLoopWarnings(steps, 25);
		expect(w).toMatch(/go round this loop 25 times, one step about every minute/);
		expect(w).not.toMatch(/within seconds/);
	});

	it('a wait in another branch lane does not space the loop; one on the way round does', () => {
		const steps = [
			{ id: 1, position: 0, type: 'tag', ...base },
			{ id: 2, position: 1, type: 'branch', ...base },
			{ id: 5, position: 0, type: 'wait', parent_step_id: 2, branch_label: 'yes' },
			{ id: 3, position: 2, type: 'action', action_kind: 'goto_step', target_step_id: 1, ...base }
		];
		expect(gotoLoopWarnings(steps, 25)).toHaveLength(1);
		// The go-to inside the YES lane, after that wait: the wait is on the way round.
		const inLane = [...steps.slice(0, 3), { id: 3, position: 1, type: 'action', action_kind: 'goto_step', target_step_id: 1, parent_step_id: 2, branch_label: 'yes' }];
		expect(gotoLoopWarnings(inLane, 25)).toEqual([]);
		// The go-to in the NO lane: the YES lane's wait is skipped.
		const otherLane = [...steps.slice(0, 3), { id: 3, position: 0, type: 'action', action_kind: 'goto_step', target_step_id: 1, parent_step_id: 2, branch_label: 'no' }];
		expect(gotoLoopWarnings(otherLane, 25)).toHaveLength(1);
	});

	it('Simulate says the limit was reached in the engine’s words', async () => {
		const aid = await automation('draft');
		const first = await step(aid, 0, 'tag', { tag_action: 'add', tag_name: 'loop' });
		await step(aid, 1, 'action', { action_kind: 'goto_step', target_step_id: first });
		const cid = await contact('pat@example.test');
		const sim = await simulateContact(db, aid, cid, at(0));
		expect(sim!.path.some((r) => r.decision === jumpLimitText(true, GOTO_MAX_JUMPS_PER_PASS))).toBe(true);
	});
});
