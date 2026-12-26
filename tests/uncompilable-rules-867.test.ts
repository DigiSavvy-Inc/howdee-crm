// #867: a rule that does not compile never widens a segment (or any other rule set) to everyone.
// Before, compileSegment left such a rule out, so an `all` segment of only such rules was `1=1`:
// a campaign to it would have mailed everybody. Now it matches nobody, the segment is broken
// (#836: held sends, Needs attention, a plain reason), and the save check names the rule.
// Healthy rules compile exactly as on main (compared with main's real output, the #864 fixture).
// Real D1 rows. Nothing here sends: the provider is stubbed and every test asserts no batch.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { checkSegmentRules, compileRule, compileSegment, ruleUncompilable, type SegmentRule, type SegmentRules } from '../src/lib/server/segment-query';
import {
	AUDIENCE_DEAD_MESSAGE,
	AUDIENCE_HELD_MESSAGE,
	audienceProblem,
	brokenCause,
	CONDITION_UNREADABLE,
	ENTRY_UNREADABLE,
	loadRuleHealth,
	UNREADABLE_LABEL
} from '../src/lib/server/rule-health';
import { brokenCauseSummary, ownCauseText } from '../src/lib/broken-segment';
import { brokenAttention } from '../src/lib/server/delete-impact';
import { contactsMatchingRules, evaluateRules } from '../src/lib/server/condition-eval';
import { conditionFrozen, conditionSql, processConditions } from '../src/lib/server/scoring/engine';
import { createScore } from '../src/lib/server/scoring/store';
import { validateScore } from '../src/lib/scoring';
import { enroll, tick } from '../src/lib/server/automations';
import { enrollPreviewCount } from '../src/lib/server/automation-read';
import { activationProblems } from '../src/lib/server/automation-bulk';
import { readSpec, validateSpec } from '../src/lib/server/automation-write';
import { normalizeRuleSet, parseGateRules, UNREADABLE_RULE } from '../src/lib/condition-rules';
import { normalizeWait, parseWait } from '../src/lib/automation-flow';
import { writeAudience } from '../src/lib/server/campaign-audience';
import { processScheduledCampaigns } from '../src/lib/server/scheduled';
import { UNSUB_PLACEHOLDER } from '../src/lib/server/email';
import { ruleCases } from './rule-values-864-probe';
import MAIN_JSON from './fixtures/rule-values-864-main.json';

const db = (env as any).DB as D1Database;
// One fixed clock for the whole file.
const NOW = new Date(Date.UTC(2026, 11, 1, 12, 0, 0));
const BATCH_URL = 'https://api.postmarkapp.com/email/batch';
const cfg = { token: 't', secret: 's', baseUrl: 'https://app.test', stream: 'broadcast' };

type Outcome = { ok: unknown } | { threw: string };
// #886, on purpose: a custom field "exists" rule reads the fields only when they are valid JSON (same
// members; main's SQL text is read as this).
const MAIN = JSON.parse(JSON.stringify(MAIN_JSON).replaceAll('json_extract(c.meta, ?) IS NOT NULL', 'json_extract(CASE WHEN json_valid(c.meta) THEN c.meta END, ?) IS NOT NULL')) as { rules: Record<string, Record<string, Outcome>> };

let batches: unknown[] = [];

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	batches = [];
	vi.stubGlobal('fetch', async (u: string | URL | Request, init?: RequestInit) => {
		if (String(u) === BATCH_URL) {
			const msgs = JSON.parse(String(init?.body)) as { To: string }[];
			batches.push(msgs);
			return Response.json(msgs.map((m, i) => ({ ErrorCode: 0, Message: 'OK', MessageID: `mid-${i}`, To: m.To })));
		}
		return new Response('ok', { status: 200 });
	});
	// Children before parents.
	await db.batch([
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM campaign_audiences'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM automation_labels'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM score_change_events'),
		db.prepare('DELETE FROM contact_scores'),
		db.prepare('DELETE FROM score_points'),
		db.prepare('DELETE FROM score_rules'),
		db.prepare('DELETE FROM score_defs WHERE is_default = 0'),
		db.prepare("DELETE FROM app_state WHERE key IN ('scoring_conditions_at', 'scoring_condition_run')"),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts')
	]);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

let seq = 0;
async function one<R>(sql: string, ...binds: unknown[]): Promise<R> {
	return (await db.prepare(sql).bind(...binds).first<R>())!;
}
const idOf = async (sql: string, ...binds: unknown[]) => (await one<{ id: number }>(sql, ...binds)).id;
const contact = (email: string) => idOf('INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id', email);
const list = (name: string, kind = 'list') => idOf('INSERT INTO lists (name, kind) VALUES (?, ?) RETURNING id', name, kind);
const segment = (rules: unknown, name = `Seg ${++seq}`) => idOf("INSERT INTO lists (name, kind, rules) VALUES (?, 'segment', ?) RETURNING id", name, JSON.stringify(rules));
const join = (listId: number, ...contacts: number[]) =>
	db.batch(contacts.map((c) => db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(listId, c)));
async function matching(rules: SegmentRules): Promise<number[]> {
	const c = compileSegment(rules);
	return (await db.prepare(c.sql).bind(...c.binds).all<{ id: number }>()).results.map((r) => r.id).sort((a, b) => a - b);
}
const sorted = (...ids: number[]) => [...ids].sort((a, b) => a - b);

/** Every rule shape that compiled to nothing (and was left out) before #867. */
const UNCOMPILABLE: { id: string; rule: unknown }[] = [
	{ id: 'does not have tag, no tag', rule: { field: 'tag', op: 'not', value: '' } },
	{ id: 'has tag, no tag', rule: { field: 'tag', op: 'has' } },
	{ id: 'is in list, no list', rule: { field: 'list', op: 'in', value: '' } },
	{ id: 'is in list, bad op', rule: { field: 'list', op: 'maybe' } },
	{ id: 'topic, no topic', rule: { field: 'topic', op: 'out', value: '' } },
	{ id: 'replied, bad days', rule: { field: 'replied', op: 'yes', value: 'soon' } },
	{ id: 'submitted form, bad op', rule: { field: 'form_submitted', op: 'maybe' } },
	{ id: 'source, no value', rule: { field: 'source', op: 'is', value: '' } },
	{ id: 'company, no value', rule: { field: 'company', op: 'is', value: '' } },
	{ id: 'linked company, no id', rule: { field: 'company_id', op: 'is', value: '' } },
	{ id: 'company metric, unknown', rule: { field: 'company_metric', op: 'gt', value: '1', value2: 'nope' } },
	{ id: 'engagement tier, unknown', rule: { field: 'engagement_tier', op: 'is', value: 'bogus' } },
	{ id: 'opened within 0 days', rule: { field: 'last_open_within_days', op: 'within', value: '0' } },
	{ id: 'opens in 90 days, no number', rule: { field: 'opens_last_90d', op: 'gte', value: '' } },
	{ id: 'score, no number', rule: { field: 'score_value', op: 'gt', value: '' } },
	{ id: 'pipeline stage, no stage', rule: { field: 'pipeline_stage', op: 'not', value: '' } },
	{ id: 'bounced, bad op', rule: { field: 'bounced', op: 'maybe' } },
	{ id: 'created, bad op', rule: { field: 'created', op: 'around', value: '2026-01-01' } },
	{ id: 'visited, no path', rule: { field: 'visited', op: 'yes', value: '' } },
	{ id: 'field contains, no field', rule: { field: 'field_contains', op: 'contains', value: 'x' } },
	{ id: 'custom field, no name', rule: { field: 'field', op: 'eq', value: 'x' } },
	{ id: 'custom field, bad op', rule: { field: 'field', op: 'like', value: 'x', value2: 'plan' } },
	{ id: 'unknown kind', rule: { field: 'bogus', op: 'x' } },
	{ id: 'automation-only kind (email)', rule: { field: 'email', op: 'contains', value: 'x' } },
	{ id: 'string entry', rule: 'tag' },
	{ id: 'number entry', rule: 5 },
	{ id: 'array entry', rule: ['tag'] }
];

const SUBSCRIBED = { field: 'subscribed', op: 'yes' };

describe('#867: every shape that compiled to nothing', () => {
	for (const c of UNCOMPILABLE) {
		it(c.id, async () => {
			const [a, b] = [await contact(`a${seq}@ourco.example`), await contact(`b${seq}@ourco.example`)];
			const r = c.rule as SegmentRule;
			expect(ruleUncompilable(r)).toBe(true);

			// Alone in an `all` segment: nobody (it was everybody).
			const alone = { match: 'all', rules: [c.rule] } as unknown as SegmentRules;
			expect(compileSegment(alone).sql).not.toContain('1=1');
			expect(await matching(alone)).toEqual([]);
			// Alone in an `any` segment: nobody too.
			expect(await matching({ match: 'any', rules: [c.rule] } as unknown as SegmentRules)).toEqual([]);
			// Beside a good rule in an `all` segment: nobody, not the good rule's matches.
			expect(await matching({ match: 'all', rules: [c.rule, SUBSCRIBED] } as unknown as SegmentRules)).toEqual([]);
			// Beside a good rule in an `any` segment: the good rule still matches (the segment is broken).
			expect(await matching({ match: 'any', rules: [c.rule, SUBSCRIBED] } as unknown as SegmentRules)).toEqual(sorted(a, b));

			// Stored: broken, says why, listed under Needs attention, and a send to it or excluding it is held.
			const seg = await segment(alone, `Odd ${c.id}`);
			const health = await loadRuleHealth(db);
			expect(health.brokenSegments.has(seg)).toBe(true);
			const cause = brokenCause(health, seg)!;
			expect(cause).toMatchObject({ uncompilable: true, matchAll: true });
			expect(brokenCauseSummary(cause)).toBe('A condition here is not finished, so it matches nobody.');
			expect(ownCauseText(cause)).toContain('A condition here is not finished, so this segment matches nobody.');
			expect((await brokenAttention(db, 50, health)).segments.map((s) => s.id)).toContain(seg);
			expect(await audienceProblem(db, { include: [seg], exclude: [] }, health)).toBe(AUDIENCE_DEAD_MESSAGE);
			expect(await audienceProblem(db, { include: [], exclude: [seg] }, health)).toBe(AUDIENCE_DEAD_MESSAGE);
		});
	}

	it('an `any` segment with one: "so that rule matches nobody"', async () => {
		const seg = await segment({ match: 'any', rules: [{ field: 'tag', op: 'not', value: '' }, SUBSCRIBED] });
		const cause = brokenCause(await loadRuleHealth(db), seg)!;
		expect(cause).toMatchObject({ uncompilable: true, matchAll: false });
		expect(brokenCauseSummary(cause)).toBe('A condition here is not finished.');
		expect(ownCauseText(cause)).toContain('so that rule matches nobody');
	});
});

describe('#867: healthy segments are unchanged', () => {
	it('every healthy rule compiles exactly as on main (main\'s real output)', () => {
		let compared = 0;
		for (const c of ruleCases()) {
			const main = MAIN.rules[c.id];
			if (!main || 'threw' in main.compileRule || (main.compileRule as { ok: unknown }).ok === null) continue;
			const r = c.rule as unknown as SegmentRule;
			expect(ruleUncompilable(r), c.id).toBe(false);
			expect(compileSegment({ match: 'all', rules: [r] }), c.id).toEqual((main.segmentAll as { ok: unknown }).ok);
			expect(compileSegment({ match: 'any', rules: [{ field: 'tag', op: 'has', value: 'VIP' }, r] }), c.id).toEqual((main.segmentAny as { ok: unknown }).ok);
			compared++;
		}
		// Every healthy case in the #864 fixture (it holds 23).
		expect(compared).toBe(23);
	});

	it('a healthy segment matches the same contacts and is not broken', async () => {
		const [a, b] = [await contact('a@well.example'), await contact('b@well.example')];
		await contact('x@well.example');
		const vip = await list('VIP', 'tag');
		await join(vip, a);
		const newsletter = await list('Newsletter');
		await join(newsletter, a, b);
		const rules: SegmentRules = { match: 'all', rules: [{ field: 'list', op: 'in', value: String(newsletter) }, { field: 'tag', op: 'not', value: 'VIP' }] };
		expect(await matching(rules)).toEqual([b]);
		expect(await matching({ match: 'any', rules: [{ field: 'tag', op: 'has', value: 'VIP' }, { field: 'subscribed', op: 'no' }] })).toEqual([a]);
		const seg = await segment(rules);
		expect((await loadRuleHealth(db)).brokenSegments.has(seg)).toBe(false);
	});

	it('a segment with no conditions at all still matches every contact, and is not broken', async () => {
		const [a, b] = [await contact('a@empty.example'), await contact('b@empty.example')];
		expect(compileSegment({ match: 'all', rules: [] }).sql).toContain('1=1');
		expect(await matching({ match: 'all', rules: [] })).toEqual(sorted(a, b));
		const seg = await segment({ match: 'all', rules: [] });
		expect((await loadRuleHealth(db)).brokenSegments.has(seg)).toBe(false);
	});
});

describe('#867: a campaign to such a segment is held, nobody is sent to', () => {
	it('scheduled to the segment: held at its send time, zero recipients, zero messages', async () => {
		await contact('a@held.example');
		await contact('b@held.example');
		const seg = await segment({ match: 'all', rules: [{ field: 'tag', op: 'not', value: '' }] }, 'Not finished');
		const scheduled = await idOf(
			`INSERT INTO campaigns (subject, body_md, body_html, body_text, from_email, status, scheduled_at)
			 VALUES ('Spring', 'x', ?, ?, 'alan@ourco.example', 'scheduled', '2026-12-01 11:00:00') RETURNING id`,
			`<p>x <a href="${UNSUB_PLACEHOLDER}">Unsubscribe</a></p>`,
			`x\n\nUnsubscribe: ${UNSUB_PLACEHOLDER}`
		);
		await writeAudience(db, scheduled, { include: [seg], exclude: [] });
		expect(await processScheduledCampaigns(db, cfg)).toEqual({ fired: 0, failed: 0, held: 1 });
		expect(await one('SELECT status, held_reason, error, recipient_count FROM campaigns WHERE id = ?', scheduled)).toEqual({
			status: 'scheduled',
			held_reason: 'audience',
			error: AUDIENCE_HELD_MESSAGE,
			recipient_count: 0
		});
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM recipients')).n).toBe(0);
		expect(batches).toEqual([]);
	});

	it('a scheduled send that EXCLUDES such a segment is held too: zero recipients, zero messages', async () => {
		const [a, b] = [await contact('a@excl.example'), await contact('b@excl.example')];
		const newsletter = await list('Newsletter');
		await join(newsletter, a, b);
		const seg = await segment({ match: 'all', rules: ['tag'] }, 'Odd exclusion');
		const scheduled = await idOf(
			`INSERT INTO campaigns (subject, body_md, body_html, body_text, from_email, status, scheduled_at)
			 VALUES ('Spring', 'x', ?, ?, 'alan@ourco.example', 'scheduled', '2026-12-01 11:00:00') RETURNING id`,
			`<p>x <a href="${UNSUB_PLACEHOLDER}">Unsubscribe</a></p>`,
			`x\n\nUnsubscribe: ${UNSUB_PLACEHOLDER}`
		);
		await writeAudience(db, scheduled, { include: [newsletter], exclude: [seg] });
		expect(await processScheduledCampaigns(db, cfg)).toEqual({ fired: 0, failed: 0, held: 1 });
		expect(await one('SELECT status, held_reason, error, recipient_count FROM campaigns WHERE id = ?', scheduled)).toEqual({
			status: 'scheduled',
			held_reason: 'audience',
			error: AUDIENCE_HELD_MESSAGE,
			recipient_count: 0
		});
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM recipients')).n).toBe(0);
		expect(batches).toEqual([]);
	});
});

describe('#867: the save check names the rule', () => {
	it('refuses an unfinished condition with its number and kind', () => {
		const bad = checkSegmentRules(JSON.stringify({ match: 'all', rules: [SUBSCRIBED, { field: 'tag', op: 'not', value: '' }] }));
		expect(bad.ok ? '' : bad.error).toBe('Condition 2 is not finished (Tag). Fill in every box, or remove it.');
		const unknown = checkSegmentRules(JSON.stringify({ match: 'all', rules: [{ field: 'bogus', op: 'x' }] }));
		expect(unknown.ok ? '' : unknown.error).toBe('Condition 1 is not finished (unknown kind “bogus”). Fill in every box, or remove it.');
		const entry = checkSegmentRules(JSON.stringify({ match: 'all', rules: ['tag'] }));
		expect(entry.ok).toBe(false);
	});
});

describe('#867: the other compilers never turn an `all` set into everyone', () => {
	it('contact conditions (entry rules): an unfinished rule or a non-rule entry lets nobody in', async () => {
		const [a, b] = [await contact('a@entry.example'), await contact('b@entry.example')];
		for (const raw of [
			{ match: 'all', rules: [{ field: 'tag', op: 'not', value: '' }] },
			{ match: 'all', rules: [{ field: 'tag', op: 'not', value: '' }, SUBSCRIBED] },
			{ match: 'all', rules: ['tag', SUBSCRIBED] },
			{ match: 'all', rules: ['tag'] }
		]) {
			// As enroll() reads them.
			const set = parseGateRules(JSON.stringify(raw), { keepUnreadable: true });
			expect(set, JSON.stringify(raw)).not.toBeNull();
			expect(await contactsMatchingRules(db, set!, [a, b]), JSON.stringify(raw)).toEqual([]);
			expect((await evaluateRules(db, a, set!)).pass, JSON.stringify(raw)).toBe(false);
		}
		// A healthy set is unchanged.
		const good = parseGateRules(JSON.stringify({ match: 'all', rules: [SUBSCRIBED] }), { keepUnreadable: true })!;
		expect(await contactsMatchingRules(db, good, [a, b])).toEqual([a, b]);
	});

	it('the run-time readers keep a non-rule entry as a rule that never compiles; the default read is unchanged', () => {
		const raw = { match: 'all', rules: ['tag', 7, { field: 'tag' }, SUBSCRIBED] };
		expect(normalizeRuleSet(raw)).toEqual({ match: 'all', rules: [SUBSCRIBED] });
		const kept = normalizeRuleSet(raw, { keepUnreadable: true })!;
		expect(kept.rules).toEqual([{ field: UNREADABLE_RULE, op: '' }, { field: UNREADABLE_RULE, op: '' }, { field: UNREADABLE_RULE, op: '' }, SUBSCRIBED]);
		expect(compileRule(kept.rules[0] as SegmentRule)).toBeNull();
	});

	it('a rules wait keeps the entry only at run time (the default read is as on main); a scoring condition has no SQL', () => {
		const raw = { mode: 'rules', rules: { match: 'all', rules: ['tag', SUBSCRIBED] } };
		const plain = normalizeWait(raw);
		expect(plain.ok && plain.wait.rules?.rules).toEqual([SUBSCRIBED]);
		const run = normalizeWait(raw, { keepUnreadable: true });
		expect(run.ok && run.wait.rules?.rules).toEqual([{ field: UNREADABLE_RULE, op: '' }, SUBSCRIBED]);
		expect(parseWait(JSON.stringify(raw))?.rules?.rules).toEqual([SUBSCRIBED]);
		expect(conditionSql(JSON.stringify({ match: 'all', rules: ['tag', SUBSCRIBED] }))).toBeNull();
		expect(conditionSql(JSON.stringify({ match: 'all', rules: [{ field: 'tag', op: 'not', value: '' }, SUBSCRIBED] }))).toBeNull();
		expect(conditionSql(JSON.stringify({ match: 'all', rules: [SUBSCRIBED] }))).not.toBeNull();
	});
});

// ---------------------------------------------------------------------------
// Run-time readers: a stored entry that is not a condition (main dropped it).
// ---------------------------------------------------------------------------

/** Every shape the default `normalizeRuleSet` drops. */
const JUNK: unknown[] = [null, 'tag', 5, { field: 'tag' }];

async function makeScore(): Promise<number> {
	const v = validateScore({ name: `Junk ${++seq}`, decay_mode: 'none', bands: '[{"label":"Hot","min":50}]' });
	if (!v.ok) throw new Error(v.error);
	const r = await createScore(db, v.value);
	if (!r.ok) throw new Error(r.error);
	return r.id;
}
const resetConditionRun = () => db.prepare("DELETE FROM app_state WHERE key IN ('scoring_conditions_at', 'scoring_condition_run')").run();
const status = async (aid: number) => (await one<{ status: string }>('SELECT status FROM automations WHERE id = ?', aid)).status;
const labels = async (aid: number) =>
	(await db.prepare('SELECT label FROM automation_labels WHERE automation_id = ? ORDER BY label').bind(aid).all<{ label: string }>()).results.map((r) => r.label);
const count = async (table: string) => (await one<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)).n;
/** A tag step in a lane (nothing in these automations sends mail). */
const laneStep = (aid: number, parent: number, label: 'yes' | 'no') =>
	db
		.prepare(
			`INSERT INTO automation_steps (automation_id, position, type, tag_action, tag_name, subject, body_md, from_email, parent_step_id, branch_label)
			 VALUES (?, 0, 'tag', 'add', ?, '', '', '', ?, ?)`
		)
		.bind(aid, `went-${label}`, parent, label)
		.run();
/** Make every active pass due at the pinned clock. */
const due = () => db.prepare("UPDATE automation_enrollments SET next_run_at = '2026-12-01 11:00:00', claimed_until = NULL WHERE status = 'active'").run();

describe('#867 B1: a scoring condition holding an entry that is not a condition is frozen', () => {
	it('points held on main stay held: nothing added, nothing taken back, nothing marked dirty; fixed, it scores again', async () => {
		const [a, b] = [await contact('a@score.example'), await contact('b@score.example')];
		const s = await makeScore();
		const good = { match: 'all', rules: [SUBSCRIBED] };
		const rule = await idOf("INSERT INTO score_rules (score_id, kind, rules, points) VALUES (?, 'condition', ?, 10) RETURNING id", s, JSON.stringify(good));
		const held = async () => (await db.prepare('SELECT contact_id FROM score_points WHERE rule_id = ? ORDER BY contact_id').bind(rule).all<{ contact_id: number }>()).results.map((r) => r.contact_id);
		await resetConditionRun();
		await processConditions(db, NOW);
		expect(await held()).toEqual(sorted(a, b));
		// Someone who would match arrives, and b stops matching: main (junk dropped) would add c and take b's points.
		const c = await contact('c@score.example');
		await db.prepare('UPDATE contacts SET subscribed = 0 WHERE id = ?').bind(b).run();
		const health = await loadRuleHealth(db);
		for (const junk of JUNK) {
			for (const match of ['all', 'any']) {
				const rules = JSON.stringify({ match, rules: [junk, SUBSCRIBED] });
				expect(conditionFrozen(rules, health), rules).toBe(true);
				await db.prepare('UPDATE score_rules SET rules = ? WHERE id = ?').bind(rules, rule).run();
				await db.prepare('UPDATE contact_scores SET dirty = 0').run();
				await resetConditionRun();
				const step = await processConditions(db, NOW);
				expect(step, rules).toMatchObject({ added: 0, removed: 0 });
				expect(await held(), rules).toEqual(sorted(a, b));
				expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM contact_scores WHERE dirty = 1')).n, rules).toBe(0);
			}
		}
		// Saved again without the entry: it scores as usual.
		await db.prepare('UPDATE score_rules SET rules = ? WHERE id = ?').bind(JSON.stringify(good), rule).run();
		await resetConditionRun();
		await processConditions(db, NOW);
		expect(await held()).toEqual(sorted(a, c));
	});

	it('a set of only such entries is read exactly as on main (no SQL, not frozen)', async () => {
		const health = await loadRuleHealth(db);
		for (const junk of JUNK) {
			const rules = JSON.stringify({ match: 'all', rules: [junk] });
			expect(conditionSql(rules), rules).toBeNull();
			expect(conditionFrozen(rules, health), rules).toBe(false);
		}
		expect(conditionFrozen(JSON.stringify({ match: 'all', rules: [SUBSCRIBED] }), health)).toBe(false);
	});
});

describe('#867 B2: automations pause at a condition that could not be read', () => {
	it('a Condition step pauses the automation (no lane taken) and resumes once the step is saved again', async () => {
		const [a] = [await contact('a@cond.example')];
		for (const rules of [{ match: 'all', rules: ['tag'] }, { match: 'all', rules: [SUBSCRIBED, 'tag'] }, { match: 'any', rules: [{ field: 'tag' }, SUBSCRIBED] }]) {
			const aid = await idOf("INSERT INTO automations (name, status) VALUES (?, 'active') RETURNING id", `Cond ${++seq}`);
			const cond = await idOf(
				`INSERT INTO automation_steps (automation_id, position, type, gate_rules, subject, body_md, from_email) VALUES (?, 0, 'branch', ?, '', '', '') RETURNING id`,
				aid,
				JSON.stringify(rules)
			);
			await laneStep(aid, cond, 'yes');
			await laneStep(aid, cond, 'no');
			expect((await enroll(db, aid, [a])).enrolled).toBe(1);
			await due();
			await tick(db, cfg);
			const pass = () => one<{ status: string; current_step_id: number; last_error: string | null }>('SELECT status, current_step_id, last_error FROM automation_enrollments WHERE automation_id = ?', aid);
			expect(await pass(), JSON.stringify(rules)).toEqual({ status: 'active', current_step_id: cond, last_error: CONDITION_UNREADABLE });
			expect(await status(aid)).toBe('paused');
			expect(await labels(aid)).toEqual([UNREADABLE_LABEL]);
			expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_branch_hits WHERE step_id = ?', cond)).n).toBe(0);
			// Surfaced the way #836's pause is: under Needs attention, at the Condition step.
			expect((await brokenAttention(db, 50)).automations.find((x) => x.id === aid)?.parts).toEqual(['condition_step']);

			// The owner saves the step (the editor writes the rules it shows: the entry is gone) and resumes.
			await db.prepare('UPDATE automation_steps SET gate_rules = ? WHERE id = ?').bind(JSON.stringify({ match: rules.match, rules: [SUBSCRIBED] }), cond).run();
			await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();
			expect((await brokenAttention(db, 50)).automations.some((x) => x.id === aid)).toBe(false);
			await due();
			await tick(db, cfg);
			expect(await one('SELECT label FROM automation_branch_hits WHERE step_id = ?', cond)).toEqual({ label: 'yes' });
			expect(await status(aid)).toBe('active');
		}
		expect(await count('recipients')).toBe(0);
		expect(batches).toEqual([]);
	});

	it('a rules wait pauses the automation (never "met", never timed out) and resumes once saved again', async () => {
		const [a] = [await contact('a@wait.example')];
		const aid = await idOf("INSERT INTO automations (name, status) VALUES ('Wait', 'active') RETURNING id");
		const waitCfg = (rules: unknown) => JSON.stringify({ mode: 'rules', rules, timeout_seconds: 3600 });
		const wait = await idOf(
			`INSERT INTO automation_steps (automation_id, position, type, wait_config, subject, body_md, from_email) VALUES (?, 0, 'wait', ?, '', '', '') RETURNING id`,
			aid,
			waitCfg({ match: 'all', rules: ['tag', SUBSCRIBED] })
		);
		await laneStep(aid, wait, 'yes');
		await laneStep(aid, wait, 'no');
		await enroll(db, aid, [a]);
		// Long past its time limit: on a decidable wait this would take the time-out lane.
		await db.prepare("UPDATE automation_enrollments SET wait_started_at = '2026-11-01 00:00:00', wait_length_seconds = 3600").run();
		await due();
		await tick(db, cfg);
		expect(await one('SELECT status, current_step_id, last_error FROM automation_enrollments WHERE automation_id = ?', aid)).toEqual({
			status: 'active',
			current_step_id: wait,
			last_error: CONDITION_UNREADABLE
		});
		expect(await status(aid)).toBe('paused');
		expect(await labels(aid)).toEqual([UNREADABLE_LABEL]);
		expect(await count('automation_branch_hits')).toBe(0);
		expect((await brokenAttention(db, 50)).automations.find((x) => x.id === aid)?.parts).toEqual(['wait']);

		await db.prepare('UPDATE automation_steps SET wait_config = ? WHERE id = ?').bind(waitCfg({ match: 'all', rules: [SUBSCRIBED] }), wait).run();
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();
		await due();
		await tick(db, cfg);
		expect(await one('SELECT label FROM automation_branch_hits WHERE step_id = ?', wait)).toEqual({ label: 'yes' });
		expect(await count('recipients')).toBe(0);
		expect(batches).toEqual([]);
	});

	it('contact conditions: nobody gets in, the automation pauses, an automatic start is kept as pending; the count agrees', async () => {
		const [a, b] = [await contact('a@entry2.example'), await contact('b@entry2.example')];
		await db.prepare('UPDATE contacts SET subscribed = 0 WHERE id = ?').bind(b).run();
		for (const rules of [{ match: 'all', rules: ['tag'] }, { match: 'all', rules: [SUBSCRIBED, 5] }, { match: 'any', rules: [null, SUBSCRIBED] }]) {
			const aid = await idOf("INSERT INTO automations (name, status, trigger_type, entry_rules) VALUES (?, 'active', 'manual', ?) RETURNING id", `Entry ${++seq}`, JSON.stringify(rules));
			await db.prepare("INSERT INTO automation_steps (automation_id, position, type, tag_action, tag_name, subject, body_md, from_email) VALUES (?, 0, 'tag', 'add', 'in', '', '', '')").bind(aid).run();
			expect((await enrollPreviewCount(db, aid, [a, b])).eligible, JSON.stringify(rules)).toBe(0);
			expect(await enroll(db, aid, [a, b])).toMatchObject({ enrolled: 0 });
			expect(await status(aid)).toBe('paused');
			expect(await labels(aid)).toEqual([UNREADABLE_LABEL]);
			expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?', aid)).n).toBe(0);
			expect((await activationProblems(db, aid)).map((p) => p.message)).toContain('Its contact conditions hold a condition that could not be read. Open them, check them and save.');
			expect((await brokenAttention(db, 50)).automations.find((x) => x.id === aid)?.parts).toEqual(['conditions']);
			// An automatic start (here: another automation) is kept for the owner's choice on resume.
			await enroll(db, aid, [a], { source: { kind: 'automation', automationId: aid } });
			expect((await db.prepare('SELECT contact_id FROM automation_pending_triggers WHERE automation_id = ?').bind(aid).all<{ contact_id: number }>()).results.map((r) => r.contact_id)).toEqual([a]);

			// Saved again without the entry: only the good rule's matches get in.
			await db.prepare("UPDATE automations SET entry_rules = ?, status = 'active' WHERE id = ?").bind(JSON.stringify({ match: rules.match, rules: [SUBSCRIBED] }), aid).run();
			expect((await enrollPreviewCount(db, aid, [a, b])).eligible).toBe(1);
			expect((await enroll(db, aid, [a, b])).enrolled).toBe(1);
		}
		expect(ENTRY_UNREADABLE).toMatch(/could not be read/);
		expect(batches).toEqual([]);
	});
});

describe('#867 S1: the export reads a wait exactly as main did', () => {
	it('a rules wait holding an entry that is not a condition exports without it and validates for re-import', async () => {
		const aid = await idOf("INSERT INTO automations (name, status) VALUES ('Export', 'draft') RETURNING id");
		await db
			.prepare(`INSERT INTO automation_steps (automation_id, position, type, wait_config, subject, body_md, from_email) VALUES (?, 0, 'wait', ?, '', '', '')`)
			.bind(aid, JSON.stringify({ mode: 'rules', rules: { match: 'all', rules: ['tag', SUBSCRIBED] }, timeout_seconds: 3600 }))
			.run();
		const read = await readSpec(db, aid);
		expect(read.ok).toBe(true);
		const spec = read.ok ? read.data : null;
		const step = spec!.steps[0] as { wait?: { mode: string; rules?: unknown; timeout_seconds?: number; since_start?: boolean } };
		expect(step.wait).toEqual({ mode: 'rules', rules: { match: 'all', rules: [SUBSCRIBED] }, timeout_seconds: 3600, since_start: false });
		expect(JSON.stringify(spec)).not.toContain(UNREADABLE_RULE);
		expect(await validateSpec(db, spec!)).toEqual([]);
	});
});
