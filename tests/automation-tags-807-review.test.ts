import { describe, it, expect, beforeEach, beforeAll, vi } from 'vitest';
import { env } from 'cloudflare:test';

// #807 review fixes: the hop count travels through every way one automation starts another, a daily
// limit holds the loops it can't follow, merges never leave one tag in both lists, a start survives
// a failed timeline write, the chain warning counts only real refusals, and the readable labels.
// One fixed clock: every tick and poll takes `now`.
const spies = vi.hoisted(() => ({ sendBatch: vi.fn(), failTagLine: false }));
vi.mock('../src/lib/server/postmark', async (orig) => ({ ...(await orig<object>()), sendBatch: spies.sendBatch }));
// The timeline write of a tag step can be made to fail (fix 4).
vi.mock('../src/lib/server/automation-flow', async (orig) => {
	const real = await orig<typeof import('../src/lib/server/automation-flow')>();
	return {
		...real,
		logEvent: async (...args: Parameters<typeof real.logEvent>) => {
			if (spies.failTagLine && args[3] === 'tag') throw new Error('timeline write failed');
			await real.logEvent(...args);
		}
	};
});

import { DAILY_COUNT_SQL, applyTagAction, enroll, tick } from '../src/lib/server/automations';
import { createFromSpec, readSpec, updateStep } from '../src/lib/server/automation-write';
import { rewriteTagRefs, mergeGroups, renameGroup } from '../src/lib/server/groups-bulk';
import { processSegmentTriggers } from '../src/lib/server/segment-trigger';
import { processScoreTriggers } from '../src/lib/server/score-trigger';
import { simulateContact } from '../src/lib/server/automation-simulate';
import { stepShortTitle } from '../src/lib/automation-action-labels';
import { actions as editorActions } from '../src/routes/automations/[id]/+page.server';
import { load as indexLoad } from '../src/routes/automations/+page.server';
import { POST as stepsPost } from '../src/routes/api/v1/automations/[id]/steps/+server';
import { TOOLS, runTool } from '../src/lib/server/ai/tools';
import { createThread } from '../src/lib/server/ai/threads';
import { modelInfo } from '../src/lib/ai-models';
import { generateApiKey } from '../src/lib/server/api-keys';
import {
	CHAIN_STOPPED_LABEL,
	DAILY_LIMIT_TEXT,
	DAILY_STARTS_PER_CONTACT,
	TAG_CHAIN_MAX_HOPS,
	chainStoppedText,
	nextChain,
	pendingTagText,
	tagChangesShort,
	tagChangesText,
	tagListProblem
} from '../src/lib/automation-tags';
import engineSrc from '../src/lib/server/automations.ts?raw';
import type { AutomationSpec } from '../src/lib/automation-spec';

const db = (env as any).DB as D1Database;
const cfg = { token: 'x', secret: 's', baseUrl: 'https://app.test', stream: 'broadcast' };
const actor = { kind: 'system' } as const;
const T0 = new Date('2026-12-01T12:00:00Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);

beforeEach(async () => {
	vi.clearAllMocks();
	spies.failTagLine = false;
	await db.batch([
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM automation_ignored_starts'),
		db.prepare('DELETE FROM automation_own_changes'),
		db.prepare('DELETE FROM trigger_segment_members'),
		db.prepare('DELETE FROM trigger_segment_state'),
		db.prepare('DELETE FROM score_change_events'),
		db.prepare('DELETE FROM score_points'),
		db.prepare('DELETE FROM contact_scores'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automations'),
		db.prepare("DELETE FROM score_defs WHERE slug LIKE 'review-807%'"),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts')
	]);
});

const one = async <T>(sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).first<T>())!;
async function contact(email: string): Promise<number> {
	return (await one<{ id: number }>('INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id', email)).id;
}
async function tag(name: string): Promise<number> {
	return (await one<{ id: number }>(`INSERT INTO lists (name, kind) VALUES (?, 'tag') RETURNING id`, name)).id;
}
async function give(contactId: number, tagId: number): Promise<void> {
	await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(tagId, contactId).run();
}
async function tagsOf(contactId: number): Promise<string[]> {
	const r = await db
		.prepare("SELECT l.name FROM list_members m JOIN lists l ON l.id = m.list_id AND l.kind = 'tag' WHERE m.contact_id = ? ORDER BY l.name")
		.bind(contactId)
		.all<{ name: string }>();
	return r.results.map((x) => x.name);
}
async function automation(spec: AutomationSpec, status = 'active'): Promise<number> {
	const r = await createFromSpec(db, spec, actor);
	if (!r.ok) throw new Error(JSON.stringify(r));
	await db.prepare('UPDATE automations SET status = ? WHERE id = ?').bind(status, r.data.automation_id).run();
	return r.data.automation_id;
}
async function passes(automationId: number, contactId: number) {
	return (
		await db
			.prepare('SELECT id, status, chain_hops FROM automation_enrollments WHERE automation_id = ? AND contact_id = ? ORDER BY id')
			.bind(automationId, contactId)
			.all<{ id: number; status: string; chain_hops: number }>()
	).results;
}
async function lines(automationId: number, kind?: string): Promise<string[]> {
	const r = await db
		.prepare(
			`SELECT detail FROM automation_enrollment_events WHERE automation_id = ? AND (? IS NULL OR kind = ?) AND detail IS NOT NULL ORDER BY id`
		)
		.bind(automationId, kind ?? null, kind ?? null)
		.all<{ detail: string }>();
	return r.results.map((x) => x.detail);
}
const capped = async (id: number) => one<{ n: number; at: string | null }>('SELECT chain_capped_count AS n, chain_capped_at AS at FROM automations WHERE id = ?', id);
const ignoredDaily = async (id: number) =>
	(await one<{ n: number | null }>("SELECT SUM(n) AS n FROM automation_ignored_starts WHERE automation_id = ? AND reason = 'daily_limit'", id)).n ?? 0;
const triggerOf = async (automationId: number) => (await one<{ id: number }>('SELECT id FROM automation_triggers WHERE automation_id = ? ORDER BY id LIMIT 1', automationId)).id;

describe('fix 1: the hop count travels through every way one automation starts another', () => {
	it('a mixed loop (tag step → "Start an automation" step → back) stops at the cap and logs why', async () => {
		const y = await tag('Y');
		const c = await contact('mixed@ourco.example');
		// A adds Y (starts B). B removes Y, then starts A again with an action step.
		const a = await automation({ name: 'Tagger', reentry: 'multiple', triggers: [], steps: [{ type: 'tag', tag_add: ['Y'] }] });
		const b = await automation({
			name: 'Starter',
			reentry: 'multiple',
			triggers: [{ type: 'list_added', list_id: y }],
			steps: [{ type: 'tag', tag_remove: ['Y'], tag_fires_triggers: false }, { type: 'action', action: { kind: 'enroll_automation', automation_id: a } }]
		});
		await enroll(db, a, [c], { source: { kind: 'manual' } });
		for (let i = 1; i <= 14; i++) await tick(db, cfg, { now: at(i) });
		const hops = [...(await passes(a, c)), ...(await passes(b, c))].map((p) => p.chain_hops).sort();
		expect(hops).toEqual([0, 1, 2, 3, 4, 5]);
		// B's pass at hop 5 would have started A at hop 6: refused, said on its path, counted.
		expect(await lines(b, 'action')).toContain(CHAIN_STOPPED_LABEL);
		expect((await capped(b)).n).toBe(1);
		expect((await one<{ n: number }>("SELECT COUNT(*) AS n FROM automation_enrollments WHERE status = 'active'")).n).toBe(0);
	});

	it('through a rule-based segment: a restart automation\'s own change carries its chain (marker)', async () => {
		const t = await tag('Go');
		const c = await contact('segment-hop@ourco.example');
		const seg = (
			await one<{ id: number }>(
				"INSERT INTO lists (name, kind, rules) VALUES ('Has X', 'segment', ?) RETURNING id",
				JSON.stringify({ match: 'all', rules: [{ field: 'tag', op: 'has', value: 'X' }] })
			)
		).id;
		// R (restart) adds X with its switch off: the contact enters the segment B starts on.
		const r = await automation({ name: 'Restarter', reentry: 'restart', triggers: [{ type: 'list_added', list_id: t }], steps: [{ type: 'tag', tag_add: ['X'], tag_fires_triggers: false }] });
		const b = await automation({ name: 'On segment', reentry: 'multiple', triggers: [{ type: 'list_added', list_id: seg }], steps: [{ type: 'end' }] });
		await processSegmentTriggers(db, at(0)); // baseline
		await enroll(db, r, [c], { source: { kind: 'manual' } });
		await db.prepare('UPDATE automation_enrollments SET chain_hops = 2 WHERE automation_id = ?').bind(r).run();
		await tick(db, cfg, { now: at(1) });
		expect(await tagsOf(c)).toEqual(['X']);
		await processSegmentTriggers(db, at(2));
		expect((await passes(b, c)).map((p) => p.chain_hops)).toEqual([3]);

		// The same at the cap: R's pass already at 5 → B is not started, R says why and warns.
		const c2 = await contact('segment-cap@ourco.example');
		await enroll(db, r, [c2], { source: { kind: 'manual' } });
		await db.prepare('UPDATE automation_enrollments SET chain_hops = ? WHERE automation_id = ? AND contact_id = ?').bind(TAG_CHAIN_MAX_HOPS, r, c2).run();
		await tick(db, cfg, { now: at(3) });
		await processSegmentTriggers(db, at(4));
		expect(await passes(b, c2)).toEqual([]);
		expect(await lines(r, 'skipped')).toContain(chainStoppedText('hops'));
		expect((await capped(r)).n).toBe(1);
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_own_changes')).n).toBe(0); // used up
	});

	it('through a score change: the acting restart automation carries its chain', async () => {
		const score = (
			await one<{ id: number }>(
				"INSERT INTO score_defs (name, slug, status, decay_mode, bands, position) VALUES ('Review 807', 'review-807-a', 'active', 'none', '[]', 90) RETURNING id"
			)
		).id;
		const c = await contact('score-hop@ourco.example');
		const r = await automation({ name: 'Scorer', reentry: 'restart', triggers: [{ type: 'list_added', list_id: await tag('Go') }], steps: [{ type: 'action', action: { kind: 'adjust_score', score_id: score, points: 5 } }] });
		const b = await automation({ name: 'On score', reentry: 'multiple', triggers: [{ type: 'score_changed', score_id: score, mode: 'any_change' }], steps: [{ type: 'end' }] });
		await enroll(db, r, [c], { source: { kind: 'manual' } });
		await db.prepare('UPDATE automation_enrollments SET chain_hops = 1 WHERE automation_id = ?').bind(r).run();
		await tick(db, cfg, { now: at(1) });
		await processScoreTriggers(db, at(2));
		expect((await passes(b, c)).map((p) => p.chain_hops)).toEqual([2]);
	});

	it('where the hop cannot travel (a segment, a score), the daily limit stops the loop', async () => {
		const x = 'X';
		const c = await contact('segment-loop@ourco.example');
		const seg = (
			await one<{ id: number }>(
				"INSERT INTO lists (name, kind, rules) VALUES ('Has X', 'segment', ?) RETURNING id",
				JSON.stringify({ match: 'all', rules: [{ field: 'tag', op: 'has', value: x }] })
			)
		).id;
		// A starts on the segment, removes X and starts B; B adds X back (switch off): the contact
		// re-enters the segment. Neither restarts, so the cause can't be followed: hops reset each lap.
		const b = await automation({ name: 'Re-adder', reentry: 'multiple', triggers: [], steps: [{ type: 'tag', tag_add: [x], tag_fires_triggers: false }] });
		const a = await automation({
			name: 'Segment loop',
			reentry: 'multiple',
			triggers: [{ type: 'list_added', list_id: seg }],
			steps: [{ type: 'tag', tag_remove: [x], tag_fires_triggers: false }, { type: 'action', action: { kind: 'enroll_automation', automation_id: b } }]
		});
		await processSegmentTriggers(db, at(0)); // baseline: nobody in it
		await give(c, await tag(x));
		// One lap: the poll sees X (A starts), A removes X, the poll sees them leave, A starts B, B adds X.
		for (let i = 1; i <= 26; i++) {
			await processSegmentTriggers(db, at(i * 5));
			await tick(db, cfg, { now: at(i * 5 + 1) });
			await processSegmentTriggers(db, at(i * 5 + 2));
			await tick(db, cfg, { now: at(i * 5 + 3) });
			await tick(db, cfg, { now: at(i * 5 + 4) });
		}
		expect((await passes(a, c)).length).toBe(DAILY_STARTS_PER_CONTACT);
		expect(await ignoredDaily(a)).toBeGreaterThan(0);
		expect((await lines(a, 'skipped')).filter((l) => l === DAILY_LIMIT_TEXT)).toHaveLength(1);
	});

	it('a score loop (Adjust score → Score changes → same automation) stops at the daily limit', async () => {
		const score = (
			await one<{ id: number }>(
				"INSERT INTO score_defs (name, slug, status, decay_mode, bands, position) VALUES ('Review 807 b', 'review-807-b', 'active', 'none', '[]', 91) RETURNING id"
			)
		).id;
		const c = await contact('score-loop@ourco.example');
		const a = await automation({
			name: 'Score loop',
			reentry: 'multiple',
			triggers: [{ type: 'score_changed', score_id: score, mode: 'any_change' }],
			steps: [{ type: 'action', action: { kind: 'adjust_score', score_id: score, points: 1 } }]
		});
		await enroll(db, a, [c], { source: { kind: 'manual' } });
		for (let i = 1; i <= 25; i++) {
			await tick(db, cfg, { now: at(i * 2) });
			await processScoreTriggers(db, at(i * 2 + 1));
		}
		// The first pass was by hand (not counted); then 20 starts by the score trigger.
		expect((await passes(a, c)).length).toBe(DAILY_STARTS_PER_CONTACT + 1);
		expect(await ignoredDaily(a)).toBeGreaterThan(0);
	});

	it('chain_hops is written by the INSERT that creates the pass (fresh and restarted), never patched after', async () => {
		expect(engineSrc).not.toMatch(/SET[^`]*chain_hops\s*=/);
		const t = await tag('T');
		const c = await contact('insert@ourco.example');
		const m = await automation({ name: 'Multi', reentry: 'multiple', triggers: [{ type: 'list_added', list_id: t }], steps: [{ type: 'end' }] });
		const r1 = await enroll(db, m, [c], { now: T0, trigger: { id: await triggerOf(m), type: 'list_added' }, chainHops: 3 });
		expect((await one<{ h: number }>('SELECT chain_hops AS h FROM automation_enrollments WHERE id = ?', r1.created[0])).h).toBe(3);
		// A restart: the running pass began two hours earlier (outside the limit), the new pass has the hops.
		const r = await automation({ name: 'Restart', reentry: 'restart', triggers: [{ type: 'list_added', list_id: t }], steps: [{ type: 'end' }] });
		await db.prepare('UPDATE automations SET restart_window_seconds = 60 WHERE id = ?').bind(r).run();
		await enroll(db, r, [c], { now: at(-120), source: { kind: 'manual' } });
		const r2 = await enroll(db, r, [c], { now: T0, trigger: { id: await triggerOf(r), type: 'list_added' }, chainHops: 4 });
		expect(r2.restarted).toBe(1);
		expect((await passes(r, c)).map((p) => [p.status, p.chain_hops])).toEqual([
			['cancelled', 0],
			['active', 4]
		]);
	});
});

describe('fix 2: the daily limit', () => {
	it('25 trigger starts in a day give 20 passes and 5 ignored; enrolling by hand is not limited', async () => {
		const t = await tag('Daily');
		const c = await contact('daily@ourco.example');
		const a = await automation({ name: 'Daily', reentry: 'multiple', triggers: [{ type: 'list_added', list_id: t }], steps: [{ type: 'end' }] });
		const trig = { id: await triggerOf(a), type: 'list_added' };
		for (let i = 0; i < 25; i++) {
			await enroll(db, a, [c], { now: at(i * 10), trigger: trig });
			await db.prepare("UPDATE automation_enrollments SET status = 'completed' WHERE automation_id = ?").bind(a).run();
		}
		expect((await passes(a, c)).length).toBe(20);
		expect(await ignoredDaily(a)).toBe(5);
		expect((await lines(a, 'skipped')).filter((l) => l === DAILY_LIMIT_TEXT)).toHaveLength(1);
		// By hand: never limited.
		for (let i = 0; i < 3; i++) {
			const r = await enroll(db, a, [c], { now: at(300 + i), source: { kind: 'manual' } });
			expect(r.enrolled).toBe(1);
			await db.prepare("UPDATE automation_enrollments SET status = 'completed' WHERE automation_id = ?").bind(a).run();
		}
		expect((await passes(a, c)).length).toBe(23);
		// A day later the trigger starts again.
		expect((await enroll(db, a, [c], { now: at(300 + 24 * 60), trigger: trig })).enrolled).toBe(1);
	});

	it('"Enroll again" by hand does not use up the allowance', async () => {
		const t = await tag('Hand');
		const c = await contact('hand@ourco.example');
		const a = await automation({ name: 'Hand', reentry: 'multiple', triggers: [{ type: 'list_added', list_id: t }], steps: [{ type: 'end' }] });
		const trig = { id: await triggerOf(a), type: 'list_added' };
		const done = () => db.prepare("UPDATE automation_enrollments SET status = 'completed' WHERE automation_id = ?").bind(a).run();
		for (let i = 0; i < 10; i++) {
			await enroll(db, a, [c], { now: at(i), source: { kind: 'manual' }, ignoreReentry: true });
			await done();
		}
		for (let i = 0; i < DAILY_STARTS_PER_CONTACT; i++) {
			expect((await enroll(db, a, [c], { now: at(20 + i), trigger: trig })).enrolled).toBe(1);
			await done();
		}
		expect((await enroll(db, a, [c], { now: at(50), trigger: trig })).enrolled).toBe(0);
		expect(await ignoredDaily(a)).toBe(1);
	});

	it('is checked and counted only when a pass would really be created', async () => {
		const t = await tag('Busy');
		const c = await contact('busy@ourco.example');
		const multi = await automation({ name: 'Busy', reentry: 'multiple', triggers: [{ type: 'list_added', list_id: t }], steps: [{ type: 'end' }] });
		const trig = { id: await triggerOf(multi), type: 'list_added' };
		for (let i = 0; i < DAILY_STARTS_PER_CONTACT; i++) {
			await enroll(db, multi, [c], { now: at(i), trigger: trig });
			if (i < DAILY_STARTS_PER_CONTACT - 1) await db.prepare("UPDATE automation_enrollments SET status = 'completed' WHERE automation_id = ?").bind(multi).run();
		}
		// The 20th pass is still running: a 21st start meets the one-running-pass rule first.
		expect((await enroll(db, multi, [c], { now: at(30), trigger: trig })).enrolled).toBe(0);
		expect(await ignoredDaily(multi)).toBe(0);
		expect(await lines(multi, 'skipped')).toEqual([]);

		// Restart mode: a start inside the restart limit is "inside the restart limit", not the daily limit.
		const r = await automation({ name: 'Busy restart', reentry: 'restart', triggers: [{ type: 'list_added', list_id: t }], steps: [{ type: 'end' }] });
		const rt = { id: await triggerOf(r), type: 'list_added' };
		for (let i = 0; i < DAILY_STARTS_PER_CONTACT; i++) {
			await enroll(db, r, [c], { now: at(i * 61), trigger: rt });
			await db.prepare("UPDATE automation_enrollments SET status = 'completed' WHERE automation_id = ?").bind(r).run();
		}
		await enroll(db, r, [c], { now: at(19 * 61 + 5), trigger: rt }); // within the hour after the last start
		expect(await ignoredDaily(r)).toBe(0);
		await enroll(db, r, [c], { now: at(19 * 61 + 62), trigger: rt }); // outside it: now the daily limit
		expect(await ignoredDaily(r)).toBe(1);
	});

	it('the daily count uses the (automation, contact, enrolled_at) index', async () => {
		const plan = await db.prepare(`EXPLAIN QUERY PLAN ${DAILY_COUNT_SQL}`).bind(1, 1, '2026-12-01 00:00:00').all<{ detail: string }>();
		const detail = plan.results.map((r) => r.detail).join(' | ');
		expect(detail).toMatch(/idx_enrollments_auto_contact_enrolled/);
	});
});

describe('second review: a chain counts hops only within 24 hours', () => {
	async function pingPong(stepMinutes: number, ticks: number) {
		const x = await tag('X');
		const y = await tag('Y');
		const c = await contact(`ping-${stepMinutes}@ourco.example`);
		const a = await automation({ name: 'Ping', reentry: 'multiple', triggers: [{ type: 'list_added', list_id: x }], steps: [{ type: 'tag', tag_add: ['Y'], tag_remove: ['X'] }] });
		const b = await automation({ name: 'Pong', reentry: 'multiple', triggers: [{ type: 'list_added', list_id: y }], steps: [{ type: 'tag', tag_add: ['X'], tag_remove: ['Y'] }] });
		await enroll(db, a, [c], { now: T0, source: { kind: 'manual' } });
		for (let i = 1; i <= ticks; i++) await tick(db, cfg, { now: at(i * stepMinutes) });
		const all = (
			await db
				.prepare('SELECT chain_hops AS h FROM automation_enrollments WHERE contact_id = ? ORDER BY enrolled_at, id')
				.bind(c)
				.all<{ h: number }>()
		).results.map((r) => r.h);
		return { a, b, c, hops: all };
	}

	it('a fast A-B-A loop still stops at the cap', async () => {
		const { a, b, hops } = await pingPong(1, 10);
		expect(hops).toEqual([0, 1, 2, 3, 4, 5]);
		expect((await capped(a)).n + (await capped(b)).n).toBe(1);
	});

	it('the same cycle with 25 hours between hops runs ten rounds without a refusal', async () => {
		const { a, b, hops } = await pingPong(25 * 60, 20);
		expect(hops.length).toBe(21); // the first pass + one start per hop, ten rounds of A and B
		expect(Math.max(...hops)).toBeLessThanOrEqual(1);
		expect((await capped(a)).n + (await capped(b)).n).toBe(0);
	});

	it('a chain that crosses the 24 hour line mid-way begins again', async () => {
		const { a, b, hops } = await pingPong(5 * 60, 12);
		// Hops 1..4 land within 20 hours of the first pass; the start at 25 hours begins a new chain.
		expect(hops.slice(0, 6)).toEqual([0, 1, 2, 3, 4, 0]);
		expect(hops.length).toBe(13);
		expect((await capped(a)).n + (await capped(b)).n).toBe(0);
		const started = (
			await db.prepare('SELECT chain_hops AS h, chain_started_at AS s FROM automation_enrollments ORDER BY enrolled_at, id').all<{ h: number; s: string | null }>()
		).results;
		expect(started[1]).toEqual({ h: 1, s: '2026-12-01 12:00:00' }); // the first pass's start
		expect(started[5]).toEqual({ h: 0, s: null }); // a fresh chain
		expect(started[6]).toEqual({ h: 1, s: '2026-12-02 13:00:00' });
	});

	it('nextChain: within 24 hours of the chain start inherit + 1, later a fresh chain', () => {
		const now = new Date('2026-12-02T12:00:00Z');
		expect(nextChain({ chain_hops: 2, chain_started_at: '2026-12-01 13:00:00', enrolled_at: '2026-12-02 11:00:00' }, now)).toEqual({ hops: 3, startedAt: '2026-12-01 13:00:00' });
		expect(nextChain({ chain_hops: 2, chain_started_at: '2026-12-01 11:00:00', enrolled_at: '2026-12-02 11:00:00' }, now)).toEqual({ hops: 0, startedAt: null });
		expect(nextChain({ chain_hops: 0, chain_started_at: null, enrolled_at: '2026-12-02 11:00:00' }, now)).toEqual({ hops: 1, startedAt: '2026-12-02 11:00:00' });
	});
});

describe('fix 3: merge and rename never leave a tag in both lists', () => {
	async function stepRow(automationId: number) {
		return one<{ tag_changes: string; tag_action: string; tag_name: string }>('SELECT tag_changes, tag_action, tag_name FROM automation_steps WHERE automation_id = ?', automationId);
	}

	it('rename rewrites a multi-tag step; merge into a tag the step removes keeps it in Add only', async () => {
		const engaged = await tag('Engaged');
		const hot = await tag('Hot');
		const cold = await tag('Cold');
		const a = await automation({ name: 'Lifecycle', triggers: [], steps: [{ type: 'tag', tag_add: ['Engaged', 'VIP'], tag_remove: ['Hot', 'Cold'] }] });
		const renamed = await renameGroup(db, cold, 'Frozen', 'tag');
		expect(renamed.ok).toBe(true);
		expect(JSON.parse((await stepRow(a)).tag_changes)).toEqual({ add: ['Engaged', 'VIP'], remove: ['Hot', 'Frozen'] });
		const merged = await mergeGroups(db, { intoId: hot }, [engaged], 'tag');
		expect(merged.ok).toBe(true);
		const row = await stepRow(a);
		expect(JSON.parse(row.tag_changes)).toEqual({ add: ['Hot', 'VIP'], remove: ['Frozen'] });
		expect(row).toMatchObject({ tag_action: 'add', tag_name: 'Hot' });
		const spec = await readSpec(db, a);
		expect(spec.ok && spec.data.steps[0]).toMatchObject({ tag_add: ['Hot', 'VIP'], tag_remove: ['Frozen'] });
	});

	it('rewriteTagRefs drops the Remove copy when both lists end up with the tag', async () => {
		const a = await automation({ name: 'Both', triggers: [], steps: [{ type: 'tag', tag_add: ['Engaged'], tag_remove: ['Hot'] }] });
		await rewriteTagRefs(db, ['Engaged'], 'Hot');
		expect(JSON.parse((await stepRow(a)).tag_changes)).toEqual({ add: ['Hot'], remove: [] });
	});

	it('the engine ignores a stored add and remove of the same tag', async () => {
		const hot = await tag('Hot');
		const had = await contact('had-hot@ourco.example');
		const fresh = await contact('fresh-hot@ourco.example');
		await give(had, hot);
		const step = { tag_changes: JSON.stringify({ add: ['Hot'], remove: ['hot'] }), tag_action: 'add', tag_name: 'Hot' };
		expect(await applyTagAction(db, step, had)).toEqual({ added: [], removed: [] });
		expect(await tagsOf(had)).toEqual(['Hot']);
		const r = await applyTagAction(db, step, fresh);
		expect(r.added.map((t) => t.name)).toEqual(['Hot']);
		expect(r.removed).toEqual([]);

		// In the engine: no start fires for the contact who already had it.
		const c = await contact('engine-hot@ourco.example');
		await give(c, hot);
		const b = await automation({ name: 'On Hot', reentry: 'multiple', triggers: [{ type: 'list_added', list_id: hot }], steps: [{ type: 'end' }] });
		const a = await automation({ name: 'Stored both', triggers: [], steps: [{ type: 'tag', tag_add: ['Hot'], tag_remove: ['Cold'] }] });
		await db.prepare('UPDATE automation_steps SET tag_changes = ? WHERE automation_id = ?').bind(step.tag_changes, a).run();
		await enroll(db, a, [c], { source: { kind: 'manual' } });
		await tick(db, cfg, { now: at(1) });
		expect(await passes(b, c)).toEqual([]);
		expect(await lines(a, 'tag')).toEqual(['No tag changed (they already matched)']);
	});
});

describe('fix 4: a start is not lost when the timeline write fails', () => {
	it('starts the target once, and the retry does not start it again', async () => {
		const x = await tag('X');
		const c = await contact('timeline@ourco.example');
		const b = await automation({ name: 'Target', reentry: 'multiple', triggers: [{ type: 'list_added', list_id: x }], steps: [{ type: 'end' }] });
		const a = await automation({ name: 'Source', triggers: [], steps: [{ type: 'tag', tag_add: ['X'] }] });
		await enroll(db, a, [c], { source: { kind: 'manual' } });
		spies.failTagLine = true;
		const first = await tick(db, cfg, { now: at(1) });
		expect(first.retried + first.failed).toBe(1);
		expect(await tagsOf(c)).toEqual(['X']);
		expect((await passes(b, c)).length).toBe(1);
		// The retry (the target's pass has finished, so a second start would be possible).
		spies.failTagLine = false;
		await tick(db, cfg, { now: at(2) }); // B's pass ends
		await db.prepare("UPDATE automation_enrollments SET next_run_at = '2000-01-01 00:00:00' WHERE automation_id = ? AND status = 'active'").bind(a).run();
		await tick(db, cfg, { now: at(3) });
		expect((await passes(a, c)).map((p) => p.status)).toEqual(['completed']);
		expect((await passes(b, c)).length).toBe(1);
	});
});

describe('fix 5: the chain warning', () => {
	async function atCap(bReentry: 'once' | 'multiple', bHasPass: boolean) {
		const x = await tag(`X${bReentry}${bHasPass}`);
		const c = await contact(`cap-${bReentry}-${bHasPass}@ourco.example`);
		const b = await automation({ name: `B ${bReentry}`, reentry: bReentry, triggers: [{ type: 'list_added', list_id: x }], steps: [{ type: 'end' }] });
		if (bHasPass) {
			await enroll(db, b, [c], { source: { kind: 'manual' } });
			await db.prepare("UPDATE automation_enrollments SET status = 'completed' WHERE automation_id = ?").bind(b).run();
		}
		const a = await automation({ name: `A ${bReentry}`, triggers: [], steps: [{ type: 'tag', tag_add: [`X${bReentry}${bHasPass}`] }] });
		await enroll(db, a, [c], { source: { kind: 'manual' } });
		await db.prepare('UPDATE automation_enrollments SET chain_hops = ? WHERE automation_id = ?').bind(TAG_CHAIN_MAX_HOPS, a).run();
		await tick(db, cfg, { now: at(1) });
		return { a, b, c };
	}

	it('is counted only when a start was really refused', async () => {
		const done = await atCap('once', true); // takes each contact once, already done: nothing to refuse
		expect((await capped(done.a)).n).toBe(0);
		expect(await lines(done.a, 'tag')).not.toContain(chainStoppedText('hops'));
		const real = await atCap('multiple', false);
		expect((await capped(real.a)).n).toBe(1);
		expect(await lines(real.a, 'tag')).toContain(chainStoppedText('hops'));
		expect(await passes(real.b, real.c)).toEqual([]);
	});

	it('Dismiss clears it, the editor shows the time in the workspace timezone, the index marks the row', async () => {
		const { a } = await atCap('multiple', false);
		expect((await capped(a)).at).toBe('2026-12-01 12:01:00');

		const ev = (url: string) =>
			({
				platform: { env },
				params: { id: String(a) },
				url: new URL(url),
				cookies: { get: () => undefined, set: () => undefined },
				locals: { user: { id: 1, github_login: 'admin', role: 'admin', name: null } },
				depends: () => undefined
			}) as any;
		const list: any = await indexLoad(ev('https://app.test/automations?status=all'));
		expect(list.automations.find((r: any) => r.id === a).chainCapped).toBe(true);

		await editorActions.dismissChainWarning({
			...ev(`https://app.test/automations/${a}`),
			request: new Request(`https://app.test/automations/${a}?/dismissChainWarning`, { method: 'POST', body: new FormData() })
		});
		expect(await capped(a)).toEqual({ n: 0, at: null });
		const after: any = await indexLoad(ev('https://app.test/automations?status=all'));
		expect(after.automations.find((r: any) => r.id === a).chainCapped).toBe(false);
	});
});

describe('fix 6 and 7: labels, old steps, the picker, the API and older clients', () => {
	it('a compact title with every name in the tooltip text', () => {
		const many = { add: ['A', 'B', 'C'], remove: ['D', 'E'] };
		expect(tagChangesShort(many)).toBe('Add 3 tags, remove 2');
		expect(tagChangesText(many)).toBe('Add tags “A”, “B”, “C” · Remove tags “D”, “E”');
		expect(tagChangesShort({ add: ['A'], remove: ['B'] })).toBe('Add tag “A” · Remove tag “B”');
		expect(tagChangesShort({ add: [], remove: ['A', 'B'] })).toBe('Remove 2 tags');
		expect(tagChangesShort({ add: ['A', 'B'], remove: [] })).toBe('Add 2 tags');
		expect(tagChangesShort({ add: ['A'], remove: ['B', 'C'] })).toBe('Add 1 tag, remove 2');
		expect(stepShortTitle({ type: 'tag', tag_changes: JSON.stringify(many), tag_action: 'add', tag_name: 'A' })).toBe('Add 3 tags, remove 2');
	});

	it('a step from before #807 that was never saved opens with the switch off', async () => {
		const src = (await import('../src/routes/automations/[id]/+page.svelte?raw')).default as string;
		expect(src).toContain('editTagFires = s.tag_fires_triggers === 1;');
		expect(src).not.toMatch(/editTagFires = s\.ready/);
	});

	it('the picker keeps typed text for Save, or says why it will not', () => {
		expect(pendingTagText('  Newcomer ', ['VIP'], 10)).toEqual({ add: 'Newcomer', refused: null });
		expect(pendingTagText('vip', ['VIP'], 10)).toEqual({ add: null, refused: null }); // already chosen
		expect(pendingTagText('', [], 10)).toEqual({ add: null, refused: null });
		expect(pendingTagText('Eleventh', Array.from({ length: 10 }, (_, i) => `t${i}`), 10).refused).toMatch(/already has 10 tags/);
		expect(pendingTagText('x'.repeat(61), [], 10).refused).toMatch(/60 characters at most/);
	});

	it('the editor form posts both lists and the switch (typed text included)', async () => {
		const a = await automation({ name: 'Form', triggers: [], steps: [{ type: 'tag', tag_add: ['Old'] }] }, 'draft');
		const stepId = (await one<{ id: number }>('SELECT id FROM automation_steps WHERE automation_id = ?', a)).id;
		const fd = new FormData();
		fd.set('step_id', String(stepId));
		fd.set('tag_lists', '1');
		for (const n of ['Engaged', 'VIP', 'Typed later', '']) fd.append('tag_add', n);
		fd.append('tag_remove', 'Stale');
		const res: any = await editorActions.updateStep({
			platform: { env },
			params: { id: String(a) },
			locals: { user: { id: 1, github_login: 'admin', role: 'admin', name: null } },
			request: new Request(`https://app.test/automations/${a}?/updateStep`, { method: 'POST', body: fd })
		} as any);
		expect(res?.status ?? 200).toBe(200);
		const row = await one<{ tag_changes: string; tag_fires_triggers: number }>('SELECT tag_changes, tag_fires_triggers FROM automation_steps WHERE id = ?', stepId);
		expect(JSON.parse(row.tag_changes)).toEqual({ add: ['Engaged', 'VIP', 'Typed later'], remove: ['Stale'] });
		expect(row.tag_fires_triggers).toBe(0); // box not ticked
	});

	it('a string with commas is refused, never split (write layer, API)', async () => {
		expect(tagListProblem({ tag_add: 'Engaged, VIP' })).toMatch(/must be a list of tag names/);
		expect(tagListProblem({ tag_add: ['Engaged, VIP'] })).toBeNull(); // one name with a comma is fine
		const a = await automation({ name: 'Api', triggers: [], steps: [{ type: 'tag', tag_add: ['A'] }] }, 'draft');
		const stepId = (await one<{ id: number }>('SELECT id FROM automation_steps WHERE automation_id = ?', a)).id;
		const bad = await updateStep(db, a, { step_id: stepId, fields: { tag_add: 'Engaged, VIP' as unknown as string[] } }, actor);
		expect(bad.ok).toBe(false);
		expect(!bad.ok && bad.error).toMatch(/must be a list of tag names/);
		expect(JSON.parse((await one<{ t: string }>('SELECT tag_changes AS t FROM automation_steps WHERE id = ?', stepId)).t)).toEqual({ add: ['A'], remove: [] });

		const k = await generateApiKey();
		await db.prepare('INSERT INTO api_keys (label, token_hash, token_prefix, token_last4, scope) VALUES (?, ?, ?, ?, ?)').bind('t', k.tokenHash, k.prefix, k.last4, 'read_write').run();
		const token = k.token;
		const res = await stepsPost({
			request: new Request(`https://app.test/api/v1/automations/${a}/steps`, {
				method: 'POST',
				headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
				body: JSON.stringify({ type: 'tag', tag_add: 'Engaged, VIP' })
			}),
			platform: { env },
			url: new URL(`https://app.test/api/v1/automations/${a}/steps`),
			params: { id: String(a) }
		} as any);
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toMatch(/must be a list of tag names/);
	});

	it('a multi-tag step read through the spec also has tag_action / tag_name (its first change)', async () => {
		const a = await automation({ name: 'Old client', triggers: [], steps: [{ type: 'tag', tag_add: ['Engaged'], tag_remove: ['Stale', 'Cold'] }] });
		const spec = await readSpec(db, a);
		expect(spec.ok && spec.data.steps[0]).toMatchObject({ tag_action: 'add', tag_name: 'Engaged', tag_add: ['Engaged'], tag_remove: ['Stale', 'Cold'] });
		const removesOnly = await automation({ name: 'Old client 2', triggers: [], steps: [{ type: 'tag', tag_remove: ['Stale', 'Cold'] }] });
		const spec2 = await readSpec(db, removesOnly);
		expect(spec2.ok && spec2.data.steps[0]).toMatchObject({ tag_action: 'remove', tag_name: 'Stale' });
		// Written back as read, the lists win.
		const back = await createFromSpec(db, { name: 'Round trip', triggers: [], steps: spec.ok ? spec.data.steps : [] }, actor);
		expect(back.ok).toBe(true);
		const row = await one<{ t: string }>('SELECT tag_changes AS t FROM automation_steps WHERE automation_id = ?', back.ok ? back.data.automation_id : 0);
		expect(JSON.parse(row.t)).toEqual({ add: ['Engaged'], remove: ['Stale', 'Cold'] });
	});

	it('Simulate names paused targets as recorded for when they resume', async () => {
		const x = await tag('X');
		const c = await contact('sim-paused@ourco.example');
		await automation({ name: 'Live', triggers: [{ type: 'list_added', list_id: x }], steps: [{ type: 'end' }] });
		await automation({ name: 'Resting', triggers: [{ type: 'list_added', list_id: x }], steps: [{ type: 'end' }] }, 'paused');
		const a = await automation({ name: 'Sim', triggers: [], steps: [{ type: 'tag', tag_add: ['X'] }] });
		const r = (await simulateContact(db, a, c))!;
		expect(r.path[0].decision).toBe('Adds “X” · starts “Live” · would be recorded for when “Resting” resumes');
	});
});

describe('the assistant edits a multi-tag step and its switch', () => {
	let userId = 0;
	beforeAll(async () => {
		const login = `tags-807-${Date.now()}`;
		userId = (await one<{ id: number }>("INSERT INTO users (github_login, role) VALUES (?, 'admin') RETURNING id", login)).id;
	});

	it('edit_automation_step takes tag_add / tag_remove / tag_fires_triggers and refuses a comma string', async () => {
		const sonnet = modelInfo('claude-sonnet-5-5')!;
		const threadId = await createThread(db, userId, sonnet.id, 'medium', 'test');
		const ctx = {
			db,
			user: { id: userId, github_login: 'x', role: 'admin', name: null, avatar_url: null, tourSeen: true, navLayout: 'top', passwordSetAt: null, mustChangePassword: false } as any,
			baseUrl: 'https://app.test',
			now: T0,
			threadId
		};
		const a = await automation({ name: 'Assistant', triggers: [], steps: [{ type: 'tag', tag_add: ['One'] }] }, 'draft');
		const stepId = (await one<{ id: number }>('SELECT id FROM automation_steps WHERE automation_id = ?', a)).id;
		const edit = await runTool(ctx, 'edit_automation_step', { automation_id: a, step_id: stepId, tag_add: ['Engaged', 'VIP'], tag_remove: ['Stale'], tag_fires_triggers: false }, TOOLS, 'tu_807_1');
		expect(edit.ok).toBe(true);
		expect(edit.action!.changes.map((ch) => ch.field)).toEqual(['tags', 'starts other automations']);
		const row = await one<{ t: string; f: number }>('SELECT tag_changes AS t, tag_fires_triggers AS f FROM automation_steps WHERE id = ?', stepId);
		expect(JSON.parse(row.t)).toEqual({ add: ['Engaged', 'VIP'], remove: ['Stale'] });
		expect(row.f).toBe(0);
		const bad = await runTool(ctx, 'edit_automation_step', { automation_id: a, step_id: stepId, tag_add: 'A, B' }, TOOLS, 'tu_807_2');
		expect(bad.ok).toBe(false);
		expect(bad.content).toMatch(/must be a list of tag names/);
	});
});
