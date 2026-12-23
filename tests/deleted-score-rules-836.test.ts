// #836: a `score_value` / `score_band` rule naming a score that no longer exists matches nobody,
// marked or not; deleting a score marks the rules, pauses the automations that use it, unpins
// its reports, and never adds anyone to an audience, sends or enrolls.
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { compileSegment, parseRules, type SegmentRules } from '../src/lib/server/segment-query';
import { contactsWhere, parseContactsFilter } from '../src/lib/server/contacts-query';
import { conditionRulesProblem, evaluateRules } from '../src/lib/server/condition-eval';
import { healDanglingScoreRules, invalidateScoreRules } from '../src/lib/server/groups-bulk';
import { segmentRulesCount } from '../src/lib/server/segment-counts';
import { DELETED_SCORE, isDeletedScoreRule, normalizeRuleSet, ruleScoreId } from '../src/lib/condition-rules';
import { ruleText } from '../src/lib/automation-action-labels';
import { validateScore } from '../src/lib/scoring';
import { createScore, deleteScore, setScoreStatus } from '../src/lib/server/scoring/store';
import { addScorePoints } from '../src/lib/server/scoring/contact';
import { deleteScoreWithRules, scoreUsage, SCORE_DELETED_LABEL } from '../src/lib/server/score-delete';
import { scoreDeleteConfirm } from '../src/lib/score-delete';
import { listBuiltInPins, setBuiltInPin } from '../src/lib/server/reports/store';
import { parseReportSpec } from '../src/lib/report-spec';
import { actions as scoringActions } from '../src/routes/settings/scoring/+page.server';
import ruleBuilderSource from '../src/lib/components/RuleBuilder.svelte?raw';

const db = (env as any).DB as D1Database;
let seq = 0;

async function one<R>(sql: string, ...binds: unknown[]): Promise<R> {
	return (await db.prepare(sql).bind(...binds).first<R>())!;
}
async function contact(): Promise<number> {
	return (await one<{ id: number }>('INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id', `d${++seq}@score836.test`)).id;
}
async function makeScore(): Promise<{ id: number; slug: string }> {
	const v = validateScore({ name: `Deleted check ${++seq}`, decay_mode: 'none', bands: '[{"label":"Hot","min":50},{"label":"Warm","min":10}]' });
	if (!v.ok) throw new Error(v.error);
	const r = await createScore(db, v.value);
	if (!r.ok) throw new Error(r.error);
	const slug = (await one<{ slug: string }>('SELECT slug FROM score_defs WHERE id = ?', r.id)).slug;
	return { id: r.id, slug };
}
const give = (ids: number[], scoreId: number, points: number) => addScorePoints(db, ids, scoreId, { points, expires_days: null, source_type: 'manual' });

async function matching(rules: SegmentRules, among: number[]): Promise<number[]> {
	const c = compileSegment(rules);
	const ids = (await db.prepare(c.sql).bind(...c.binds).all<{ id: number }>()).results.map((r) => r.id);
	return ids.filter((id) => among.includes(id)).sort((a, b) => a - b);
}
async function segment(rules: SegmentRules): Promise<number> {
	return (await one<{ id: number }>("INSERT INTO lists (name, kind, rules) VALUES (?, 'segment', ?) RETURNING id", `Seg ${++seq}`, JSON.stringify(rules))).id;
}
async function segRules(id: number): Promise<SegmentRules> {
	return parseRules((await one<{ rules: string }>('SELECT rules FROM lists WHERE id = ?', id)).rules)!;
}
async function automation(status: string): Promise<number> {
	return (await one<{ id: number }>("INSERT INTO automations (name, status, trigger_type) VALUES (?, ?, 'manual') RETURNING id", `Auto ${++seq}`, status)).id;
}
async function conditionStep(automationId: number, rules: unknown): Promise<number> {
	return (await one<{ id: number }>(
		`INSERT INTO automation_steps (automation_id, position, type, gate_rules, subject, body_md, from_email)
		 VALUES (?, 0, 'branch', ?, '', '', '') RETURNING id`,
		automationId,
		JSON.stringify(rules)
	)).id;
}
const below = (scoreId: number, n = 20) => ({ field: 'score_value', op: 'lt', value: String(n), value2: String(scoreId) });

let cHigh = 0;
let cLow = 0;
let cNone = 0;
let ids: number[] = [];

beforeEach(async () => {
	cHigh = await contact();
	cLow = await contact();
	cNone = await contact();
	ids = [cHigh, cLow, cNone];
});

describe('compiler: a rule on a score that no longer exists matches nobody', () => {
	it('"score below N" alone: matches people while the score exists, nobody once it is gone (count 0)', async () => {
		const s = await makeScore();
		await give([cHigh], s.id, 60);
		await give([cLow], s.id, 5);
		const rules: SegmentRules = { match: 'all', rules: [below(s.id)] };
		expect(await matching(rules, ids)).toEqual([cLow, cNone].sort((a, b) => a - b));
		const before = await segmentRulesCount(db, rules);
		expect(before).toBeGreaterThanOrEqual(2);

		// Deleted without marking (a score deleted before #836): fails closed from the first read.
		expect(await deleteScore(db, s.id)).toBe(true);
		expect(await matching(rules, ids)).toEqual([]);
		expect(await segmentRulesCount(db, rules)).toBe(0);
	});

	it('between, band and not-band: nobody', async () => {
		const s = await makeScore();
		await give([cHigh], s.id, 60);
		await give([cLow], s.id, 15);
		const v2 = String(s.id);
		const sets: SegmentRules[] = [
			{ match: 'all', rules: [{ field: 'score_value', op: 'between', value: '0:100', value2: v2 }] },
			{ match: 'all', rules: [{ field: 'score_band', op: 'is', value: 'Hot', value2: v2 }] },
			{ match: 'all', rules: [{ field: 'score_band', op: 'not', value: 'Hot', value2: v2 }] },
			{ match: 'all', rules: [{ field: 'score_value', op: 'eq', value: '0', value2: v2 }] }
		];
		expect((await matching(sets[2], ids)).length).toBe(2); // not Hot: cLow, cNone
		await deleteScore(db, s.id);
		for (const set of sets) expect(await matching(set, ids)).toEqual([]);
	});

	it('mixed with another rule: "all" matches nobody, "any" leaves the other rule to decide', async () => {
		const s = await makeScore();
		await give([cHigh], s.id, 60);
		const tag = (await one<{ id: number }>("INSERT INTO lists (name, kind) VALUES (?, 'tag') RETURNING id", `t836-${++seq}`)).id;
		const tagName = (await one<{ name: string }>('SELECT name FROM lists WHERE id = ?', tag)).name;
		await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(tag, cHigh).run();
		const tagRule = { field: 'tag', op: 'has', value: tagName };
		const all: SegmentRules = { match: 'all', rules: [tagRule, below(s.id, 100)] };
		const any: SegmentRules = { match: 'any', rules: [tagRule, below(s.id)] };
		expect(await matching(all, ids)).toEqual([cHigh]);
		await deleteScore(db, s.id);
		expect(await matching(all, ids)).toEqual([]);
		expect(await matching(any, ids)).toEqual([cHigh]);
		// Marked rules behave the same.
		const marked = (set: SegmentRules): SegmentRules => ({ ...set, rules: set.rules.map((r) => (r.field === 'tag' ? r : { ...r, invalid: DELETED_SCORE })) });
		expect(await matching(marked(all), ids)).toEqual([]);
		expect(await matching(marked(any), ids)).toEqual([cHigh]);
		expect(compileSegment({ match: 'all', rules: [{ ...below(s.id), invalid: DELETED_SCORE }] }).sql).toContain('0=1');
	});

	it('the /contacts Score and Score band filters: nobody', async () => {
		const s = await makeScore();
		await give([cLow], s.id, 5);
		const run = async (qs: string) => {
			const { where, params } = contactsWhere(parseContactsFilter(new URLSearchParams(qs)));
			return (await db.prepare(`SELECT id FROM contacts ${where}`).bind(...params).all<{ id: number }>()).results.map((r) => r.id).filter((id) => ids.includes(id));
		};
		expect((await run(`score=${s.id}:lt:20`)).length).toBe(3);
		await deleteScore(db, s.id);
		expect(await run(`score=${s.id}:lt:20`)).toEqual([]);
		expect(await run(`band=${s.id}:Hot`)).toEqual([]);
	});

	it('an automation condition counts as false and cannot be saved', async () => {
		const s = await makeScore();
		const a = await automation('draft');
		const set = normalizeRuleSet({ match: 'all', rules: [below(s.id)] })!;
		expect((await evaluateRules(db, cNone, set)).pass).toBe(true);
		expect(await conditionRulesProblem(db, a, set)).toBeNull();
		await deleteScore(db, s.id);
		expect((await evaluateRules(db, cNone, set)).pass).toBe(false);
		expect(await conditionRulesProblem(db, a, set)).toMatch(/no longer exists/);
		const marked = normalizeRuleSet({ match: 'any', rules: [{ ...below(s.id), invalid: DELETED_SCORE }] })!;
		expect((await evaluateRules(db, cNone, marked)).pass).toBe(false);
		expect(await conditionRulesProblem(db, a, marked)).toMatch(/score was deleted/);
	});

	it('a report filter cannot name a score at all (the spec parser refuses it)', () => {
		expect(() =>
			parseReportSpec({ entity: 'contacts', filters: { match: 'all', rules: [below(1)] }, columns: ['email'] })
		).toThrow();
	});

	it('a paused score keeps matching on its values', async () => {
		const s = await makeScore();
		await give([cHigh], s.id, 60);
		expect(await setScoreStatus(db, s.id, 'paused')).toBe(true);
		const rules: SegmentRules = { match: 'all', rules: [{ field: 'score_band', op: 'is', value: 'Hot', value2: String(s.id) }] };
		expect(await matching(rules, ids)).toEqual([cHigh]);
	});
});

describe('the Deleted score marker', () => {
	it('survives normalisation, reads in words, names its score id', () => {
		const set = normalizeRuleSet({ match: 'all', rules: [{ ...below(7), invalid: DELETED_SCORE, x: 1 }] })!;
		expect(set.rules[0]).toEqual({ ...below(7), invalid: DELETED_SCORE });
		expect(isDeletedScoreRule(set.rules[0])).toBe(true);
		expect(isDeletedScoreRule(below(7))).toBe(false);
		expect(ruleScoreId(set.rules[0])).toBe(7);
		expect(ruleText(set.rules[0])).toBe('uses a deleted score (matches nobody)');
	});

	it('the rule editor shows it', () => {
		const src = ruleBuilderSource;
		expect(src).toContain('isDeletedScoreRule(r)');
		expect(src).toContain('Deleted score');
	});

	it('a segment page heals rules on a score deleted earlier', async () => {
		const s = await makeScore();
		const seg = await segment({ match: 'all', rules: [below(s.id)] });
		await db.prepare('UPDATE lists SET member_count = 5, member_count_at = datetime(?) WHERE id = ?').bind('2026-01-01 00:00:00', seg).run();
		await deleteScore(db, s.id);
		expect(await healDanglingScoreRules(db, await segRules(seg))).toBe(true);
		const rules = await segRules(seg);
		expect(rules.rules[0].invalid).toBe(DELETED_SCORE);
		expect(await one<{ member_count_at: string | null }>('SELECT member_count_at FROM lists WHERE id = ?', seg)).toEqual({ member_count_at: null });
		expect(await healDanglingScoreRules(db, rules)).toBe(false); // idempotent
	});
});

describe('deleting a score', () => {
	it('lists what uses it, marks the rules, pauses and labels, unpins, and sends / enrolls nothing', async () => {
		const s = await makeScore();
		const other = await makeScore();
		await give([cLow], s.id, 5);
		const seg = await segment({ match: 'all', rules: [below(s.id), below(other.id, 1000)] });
		const keep = await segment({ match: 'all', rules: [below(other.id)] });

		const withCondition = await automation('active');
		const step = await conditionStep(withCondition, { match: 'all', rules: [below(s.id)] });
		const withTrigger = await automation('active');
		await db
			.prepare("INSERT INTO automation_triggers (automation_id, position, trigger_type, trigger_config) VALUES (?, 0, 'score_changed', ?)")
			.bind(withTrigger, JSON.stringify({ score_id: s.id, mode: 'any_change' }))
			.run();
		const adjustOnly = await automation('active');
		await db
			.prepare(
				`INSERT INTO automation_steps (automation_id, position, type, action_kind, action_config, subject, body_md, from_email)
				 VALUES (?, 0, 'action', 'adjust_score', ?, '', '', '')`
			)
			.bind(adjustOnly, JSON.stringify({ score_id: s.id, points: 5 }))
			.run();
		const draft = await automation('draft');
		await db.prepare('UPDATE automations SET entry_rules = ? WHERE id = ?').bind(JSON.stringify({ match: 'all', rules: [below(s.id)] }), draft).run();
		await setBuiltInPin(db, 'score-distribution', { score: s.slug });

		const usage = await scoreUsage(db, s.id);
		expect(usage.segments.map((x) => x.id)).toEqual([seg]);
		const byId = new Map(usage.automations.map((a) => [a.id, a]));
		expect(byId.get(withCondition)?.parts).toEqual(['condition_step']);
		expect(byId.get(withTrigger)?.parts).toEqual(['trigger']);
		expect(byId.get(adjustOnly)?.parts).toEqual(['adjust']);
		expect(byId.get(draft)?.parts).toEqual(['conditions']);
		expect(usage.reports.map((r) => r.key)).toEqual(['score-distribution']);
		const text = scoreDeleteConfirm('Lead', usage);
		expect(text).toContain('Segments that use it');
		expect(text).toContain('will be paused');
		expect(text).toContain('Pinned reports');

		const counts = async () => ({
			enrollments: (await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_enrollments')).n,
			campaigns: (await one<{ n: number }>('SELECT COUNT(*) AS n FROM campaigns')).n,
			recipients: (await one<{ n: number }>('SELECT COUNT(*) AS n FROM recipients')).n
		});
		const before = await counts();

		const res = await deleteScoreWithRules(db, s.id);
		expect(res.deleted).toBe(true);
		expect(res.paused.map((a) => a.id).sort((a, b) => a - b)).toEqual([withCondition, withTrigger].sort((a, b) => a - b));
		// The Condition step and (since the follow-up) the draft's contact conditions are marked.
		expect(res.rulesInvalidated).toEqual({ segmentRules: 1, conditions: 2 });
		expect(res.unpinned).toBe(1);
		expect(await counts()).toEqual(before);

		const status = async (id: number) => (await one<{ status: string }>('SELECT status FROM automations WHERE id = ?', id)).status;
		expect(await status(withCondition)).toBe('paused');
		expect(await status(withTrigger)).toBe('paused');
		expect(await status(adjustOnly)).toBe('active');
		expect(await status(draft)).toBe('draft');
		for (const id of [withCondition, withTrigger, adjustOnly, draft]) {
			expect(await db.prepare('SELECT 1 FROM automation_labels WHERE automation_id = ? AND label = ?').bind(id, SCORE_DELETED_LABEL).first()).not.toBeNull();
		}

		const rules = await segRules(seg);
		expect(rules.rules[0].invalid).toBe(DELETED_SCORE);
		expect(rules.rules[1].invalid).toBeUndefined();
		expect((await segRules(keep)).rules[0].invalid).toBeUndefined();
		expect(await one<{ member_count_at: string | null }>('SELECT member_count_at FROM lists WHERE id = ?', seg)).toEqual({ member_count_at: null });
		expect(await segmentRulesCount(db, rules)).toBe(0);
		const gate = normalizeRuleSet(JSON.parse((await one<{ gate_rules: string }>('SELECT gate_rules FROM automation_steps WHERE id = ?', step)).gate_rules))!;
		expect(isDeletedScoreRule(gate.rules[0])).toBe(true);
		expect((await listBuiltInPins(db)).some((p) => p.key === 'score-distribution')).toBe(false);
		expect(await db.prepare('SELECT 1 FROM score_defs WHERE id = ?').bind(s.id).first()).toBeNull();

		// Idempotent marking; a second delete finds nothing.
		expect(await invalidateScoreRules(db, [s.id])).toEqual({ segmentRules: 0, conditions: 0 });
		expect((await deleteScoreWithRules(db, s.id)).deleted).toBe(false);
	});

	it('Settings → Scoring delete is admin-only and goes through the same path', async () => {
		const s = await makeScore();
		const seg = await segment({ match: 'all', rules: [below(s.id)] });
		const ev = (role: string) => {
			const fd = new FormData();
			fd.append('id', String(s.id));
			const url = new URL('https://app.test/settings/scoring?/delete');
			return { platform: { env }, url, locals: { user: { id: 1, role } }, request: new Request(url, { method: 'POST', body: fd }) } as any;
		};
		expect(await scoringActions.delete(ev('member'))).toMatchObject({ status: 403 });
		const res = (await scoringActions.delete(ev('admin'))) as { done: string };
		expect(res.done).toContain('Deleted score');
		expect((await segRules(seg)).rules[0].invalid).toBe(DELETED_SCORE);
		expect(await scoringActions.delete(ev('admin'))).toMatchObject({ status: 404 });
	});
});
