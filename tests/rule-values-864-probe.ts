// #864: one probe over every reader of a stored rule, run the same way against the code on main
// (to capture its real output, kept in tests/fixtures/rule-values-864-main.json) and against this
// branch (tests/unreadable-rule-values-864.test.ts). Every result is `{ ok: value }` or
// `{ threw: message }`. Real D1 rows; nothing here sends, schedules, activates or enrolls.
import { compileRule, compileSegment, type SegmentRule, type SegmentRules } from '../src/lib/server/segment-query';
import { compileConditionRule } from '../src/lib/server/condition-eval';
import { brokenCause, loadRuleHealth, ruleTagName, type RuleRef } from '../src/lib/server/rule-health';
import { conditionFrozen, conditionSql } from '../src/lib/server/scoring/engine';
import { deleteGroups, healDanglingListRules, mergeGroups, renameGroup } from '../src/lib/server/groups-bulk';
import { parseGateRules } from '../src/lib/condition-rules';
import { parseWait } from '../src/lib/automation-flow';

export type Outcome = { ok: unknown } | { threw: string };

async function attempt(f: () => unknown): Promise<Outcome> {
	try {
		const v = await f();
		return { ok: v === undefined ? null : v };
	} catch (e) {
		return { threw: e instanceof Error ? `${e.name}: ${e.message}`.slice(0, 160) : String(e).slice(0, 160) };
	}
}

/** The value classes: text, missing, '', null, number, boolean, array, object. */
export const CLASSES: { key: string; value?: unknown; text: boolean }[] = [
	{ key: 'text', text: true },
	{ key: 'missing', text: true },
	{ key: 'empty', value: '', text: true },
	{ key: 'null', value: null, text: true },
	{ key: 'number', value: 5, text: false },
	{ key: 'boolean', value: true, text: false },
	{ key: 'array', value: [5], text: false },
	{ key: 'object', value: { a: 5 }, text: false }
];

/** Shapes taking the class in `value` (with the text each uses) or in `value2`. */
const VALUE_SHAPES: { name: string; rule: Record<string, unknown>; text: string }[] = [
	{ name: 'tag has', rule: { field: 'tag', op: 'has' }, text: 'VIP' },
	{ name: 'tag not', rule: { field: 'tag', op: 'not' }, text: 'VIP' },
	{ name: 'list in', rule: { field: 'list', op: 'in' }, text: '12' },
	{ name: 'subscribed yes', rule: { field: 'subscribed', op: 'yes' }, text: '1' },
	{ name: 'opens_last_90d eq', rule: { field: 'opens_last_90d', op: 'eq' }, text: '0' },
	{ name: 'pipeline_stage not', rule: { field: 'pipeline_stage', op: 'not' }, text: '7' }
];
const VALUE2_SHAPES: { name: string; rule: Record<string, unknown>; text: string }[] = [
	{ name: 'tag has VIP + value2', rule: { field: 'tag', op: 'has', value: 'VIP' }, text: '30' },
	{ name: 'score_value gte + value2', rule: { field: 'score_value', op: 'gte', value: '10' }, text: '3' },
	{ name: 'field exists + value2', rule: { field: 'field', op: 'exists' }, text: 'plan' },
	{ name: 'visited + value2', rule: { field: 'visited', op: 'yes', value: '/pricing' }, text: '30' }
];

export type RuleCase = { id: string; rule: Record<string, unknown>; nonText: 'value' | 'value2' | null };

export function ruleCases(): RuleCase[] {
	const out: RuleCase[] = [];
	for (const s of VALUE_SHAPES)
		for (const c of CLASSES) {
			const rule = { ...s.rule } as Record<string, unknown>;
			if (c.key === 'text') rule.value = s.text;
			else if (c.key !== 'missing') rule.value = c.value;
			out.push({ id: `${s.name} / value ${c.key}`, rule, nonText: c.text ? null : 'value' });
		}
	for (const s of VALUE2_SHAPES)
		for (const c of CLASSES) {
			const rule = { ...s.rule } as Record<string, unknown>;
			if (c.key === 'text') rule.value2 = s.text;
			else if (c.key !== 'missing') rule.value2 = c.value;
			out.push({ id: `${s.name} / value2 ${c.key}`, rule, nonText: c.text ? null : 'value2' });
		}
	// Review scenario 2 (automation stores read a yes / no as no value).
	out.push({ id: 'review 2: subscribed yes, value true', rule: { field: 'subscribed', op: 'yes', value: true }, nonText: 'value' });
	out.push({ id: 'review 2: tag not, value false', rule: { field: 'tag', op: 'not', value: false }, nonText: 'value' });
	return out;
}

/** Rule lists holding an entry that is not a rule object (review scenario 3). */
export const ENTRY_CASES: { id: string; rules: unknown[] }[] = [
	{ id: 'review 3: string entry', rules: ['tag', { field: 'subscribed', op: 'yes' }] },
	{ id: 'null entry', rules: [null, { field: 'subscribed', op: 'yes' }] },
	{ id: 'number entry', rules: [5, { field: 'subscribed', op: 'yes' }] },
	{ id: 'array entry', rules: [['tag'], { field: 'subscribed', op: 'yes' }] }
];

async function reset(db: D1Database): Promise<void> {
	await db.batch([
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM score_rules'),
		db.prepare('DELETE FROM score_defs'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists')
	]);
	await db
		.prepare("INSERT INTO lists (id, name, kind) VALUES (12, 'Twelve', 'list'), (13, 'Thirteen', 'list'), (20, 'VIP', 'tag'), (21, 'Gold', 'tag'), (22, '2024', 'tag')")
		.run();
	await db.prepare("INSERT INTO score_defs (id, name, slug) VALUES (3, 'Fit', 'fit')").run();
}

const LISTS = new Map([[12, { kind: 'list', rules: null }]]);

/** Every rule reader, for one rule, as each store reads it. */
async function readRule(db: D1Database, rule: Record<string, unknown>): Promise<Record<string, Outcome>> {
	const r = rule as unknown as SegmentRule;
	const json = JSON.stringify({ match: 'all', rules: [rule] });
	const out: Record<string, Outcome> = {};
	out.compileRule = await attempt(() => compileRule(r));
	out.compileRuleSince = await attempt(() => compileRule(r, { since: '2026-01-01 00:00:00' }));
	out.segmentAll = await attempt(() => compileSegment({ match: 'all', rules: [r] }));
	out.segmentAny = await attempt(() => compileSegment({ match: 'any', rules: [{ field: 'tag', op: 'has', value: 'VIP' }, r] }));
	out.ruleTagName = await attempt(() => ruleTagName(r as unknown as RuleRef));
	out.gate = await attempt(() => parseGateRules(json));
	out.gateCompiled = await attempt(() => {
		const set = parseGateRules(json);
		return set ? compileConditionRule(set.rules[0], LISTS) : 'noset';
	});
	out.wait = await attempt(() => parseWait(JSON.stringify({ mode: 'rules', rules: { match: 'all', rules: [rule] } })));
	out.scoringSql = await attempt(() => conditionSql(json));
	await reset(db);
	const seg = (await db.prepare("INSERT INTO lists (name, kind, rules) VALUES ('Probe', 'segment', ?) RETURNING id").bind(json).first<{ id: number }>())!.id;
	out.health = await attempt(async () => {
		const h = await loadRuleHealth(db);
		const set = parseGateRules(json);
		return {
			deadSegment: h.deadRule(r as unknown as RuleRef),
			deadCondition: h.deadRule(r as unknown as RuleRef, 'condition'),
			gateUnknown: set ? h.ruleSetUnknown(set.rules) : 'noset',
			broken: h.brokenSegments.has(seg),
			frozen: conditionFrozen(json, h)
		};
	});
	out.cause = await attempt(async () => {
		const c = brokenCause(await loadRuleHealth(db), seg);
		// Only what main reports (a later field is compared on its own).
		return c ? { own: c.own, via: c.via, ruleBased: c.ruleBased, matchAll: c.matchAll } : null;
	});
	out.heal = await attempt(() => healDanglingListRules(db, { match: 'all', rules: [r] }));
	return out;
}

/** Rule lists with an entry that is not a rule object, through the same readers. */
async function readEntries(db: D1Database, rules: unknown[]): Promise<Record<string, Outcome>> {
	const set = { match: 'all', rules } as unknown as SegmentRules;
	const json = JSON.stringify({ match: 'all', rules });
	const out: Record<string, Outcome> = {};
	out.segmentAll = await attempt(() => compileSegment(set));
	out.gate = await attempt(() => parseGateRules(json));
	out.scoringSql = await attempt(() => conditionSql(json));
	await reset(db);
	const seg = (await db.prepare("INSERT INTO lists (name, kind, rules) VALUES ('Probe', 'segment', ?) RETURNING id").bind(json).first<{ id: number }>())!.id;
	out.health = await attempt(async () => {
		const h = await loadRuleHealth(db);
		return { broken: h.brokenSegments.has(seg), frozen: conditionFrozen(json, h) };
	});
	out.heal = await attempt(() => healDanglingListRules(db, set));
	return out;
}

export type Store = 'segment' | 'scoring' | 'wait' | 'gate' | 'entry';
export const STORES: Store[] = ['segment', 'scoring', 'wait', 'gate', 'entry'];

async function put(db: D1Database, store: Store, rules: unknown[]): Promise<void> {
	const json = JSON.stringify({ match: 'all', rules });
	if (store === 'segment') {
		await db.prepare("INSERT INTO lists (id, name, kind, rules) VALUES (30, 'Stored', 'segment', ?)").bind(json).run();
		return;
	}
	if (store === 'scoring') {
		await db.prepare("INSERT INTO score_rules (score_id, kind, rules, points) VALUES (3, 'condition', ?, 5)").bind(json).run();
		return;
	}
	await db.prepare("INSERT INTO automations (id, name, status, entry_rules) VALUES (40, 'Stored', 'draft', ?)").bind(store === 'entry' ? json : null).run();
	if (store === 'gate') await db.prepare("INSERT INTO automation_steps (automation_id, position, type, gate_rules, subject, body_md, from_email) VALUES (40, 0, 'branch', ?, '', '', '')").bind(json).run();
	if (store === 'wait')
		await db
			.prepare("INSERT INTO automation_steps (automation_id, position, type, wait_config, subject, body_md, from_email) VALUES (40, 0, 'wait', ?, '', '', '')")
			.bind(JSON.stringify({ mode: 'rules', rules: { match: 'all', rules } }))
			.run();
}

async function stored(db: D1Database, store: Store): Promise<string | null> {
	const sql = {
		segment: 'SELECT rules AS v FROM lists WHERE id = 30',
		scoring: 'SELECT rules AS v FROM score_rules',
		wait: 'SELECT wait_config AS v FROM automation_steps',
		gate: 'SELECT gate_rules AS v FROM automation_steps',
		entry: 'SELECT entry_rules AS v FROM automations'
	}[store];
	return (await db.prepare(sql).first<{ v: string | null }>())?.v ?? null;
}

/** The odd rules the rename / merge / delete walker meets beside `{tag has VIP}`. */
export function walkerOdd(): { id: string; rule: Record<string, unknown>; nonText: boolean }[] {
	const out: { id: string; rule: Record<string, unknown>; nonText: boolean }[] = [];
	for (const c of CLASSES.filter((x) => x.key !== 'text' && x.key !== 'missing')) {
		out.push({ id: `tag not / ${c.key}`, rule: { field: 'tag', op: 'not', value: c.value }, nonText: !c.text });
		out.push({ id: `list in / ${c.key}`, rule: { field: 'list', op: 'in', value: c.value }, nonText: !c.text });
		out.push({ id: `pipeline_stage is / ${c.key}`, rule: { field: 'pipeline_stage', op: 'is', value: c.value }, nonText: !c.text });
	}
	// Review scenario 4: an unknown `invalid` marker is a live rule for every reader.
	out.push({ id: 'review 4: tag not VIP, invalid stale', rule: { field: 'tag', op: 'not', value: 'VIP', invalid: 'stale' }, nonText: false });
	out.push({ id: 'list in 12 as a number', rule: { field: 'list', op: 'in', value: 12 }, nonText: true });
	return out;
}

/** Rename tag VIP to Platinum, delete list 12, merge list 12 into 13, merge tag Gold into VIP. */
async function walk(db: D1Database, store: Store, rules: unknown[]): Promise<Record<string, { result: Outcome; after: string | null }>> {
	const out: Record<string, { result: Outcome; after: string | null }> = {};
	const ops: [string, () => Promise<unknown>][] = [
		['rename tag', async () => (await renameGroup(db, 20, 'Platinum', 'tag')).ok],
		['delete list', async () => (await deleteGroups(db, [12], 'list')).deleted],
		['merge lists', async () => (await mergeGroups(db, { intoId: 13 }, [12], 'list')).ok],
		['merge tags', async () => {
			const r = await mergeGroups(db, { intoId: 20 }, [21], 'tag');
			return r.ok ? true : (r as { error?: string }).error ?? false;
		}]
	];
	for (const [name, run] of ops) {
		await reset(db);
		await put(db, store, rules);
		const result = await attempt(run);
		out[name] = { result, after: await stored(db, store) };
	}
	return out;
}

/** A tag named "2024" and a rule naming it, as text or as a number. */
export const YEAR_RULES: { id: string; rule: Record<string, unknown> }[] = [
	{ id: 'tag not 2024 as text', rule: { field: 'tag', op: 'not', value: '2024' } },
	{ id: 'tag not 2024 as a number', rule: { field: 'tag', op: 'not', value: 2024 } },
	{ id: 'tag has 2024 as text', rule: { field: 'tag', op: 'has', value: '2024' } },
	{ id: 'tag has 2024 as a number', rule: { field: 'tag', op: 'has', value: 2024 } },
	{ id: 'tag not true', rule: { field: 'tag', op: 'not', value: true } },
	{ id: 'tag not [2024]', rule: { field: 'tag', op: 'not', value: [2024] } },
	{ id: 'tag not {2024}', rule: { field: 'tag', op: 'not', value: { v: 2024 } } }
];

/** Delete, rename and merge of tag "2024", then how the stored rule set reads. */
async function walkYear(db: D1Database, store: Store, rules: unknown[]): Promise<Record<string, unknown>> {
	const out: Record<string, unknown> = {};
	const ops: [string, () => Promise<unknown>][] = [
		['delete tag', async () => (await deleteGroups(db, [22], 'tag')).deleted],
		['rename tag', async () => (await renameGroup(db, 22, 'Year', 'tag')).ok],
		['merge tag', async () => (await mergeGroups(db, { intoId: 21 }, [22], 'tag')).ok]
	];
	for (const [name, run] of ops) {
		await reset(db);
		await put(db, store, rules);
		const result = await attempt(run);
		const after = await stored(db, store);
		const reads = await attempt(async () => {
			const h = await loadRuleHealth(db);
			if (store === 'scoring') return { frozen: conditionFrozen(after, h), sql: conditionSql(after) };
			if (store === 'wait') {
				const w = parseWait(after);
				return { unknown: w?.rules ? h.ruleSetUnknown(w.rules.rules) : 'norules', rules: w?.rules ?? null };
			}
			const set = parseGateRules(after);
			return { unknown: set ? h.ruleSetUnknown(set.rules) : 'noset', rules: set };
		});
		out[name] = { result, after, reads };
	}
	return out;
}

/** Review scenario 5: rule sets the merge check must read as each reader does. */
export const MERGE_CHECK_SETS: { id: string; rules: unknown[] }[] = [
	{
		id: 'review 5: Gold only in an 11th rule',
		rules: [...Array.from({ length: 10 }, () => ({ field: 'tag', op: 'has', value: 'VIP' })), { field: 'tag', op: 'has', value: 'Gold' }]
	},
	{ id: 'review 5: Gold in a rule with no op', rules: [{ field: 'tag', op: 'has', value: 'VIP' }, { field: 'tag', value: 'Gold' }] }
];

/** Everything, keyed by case and reader. */
export async function probeAll(db: D1Database): Promise<Record<string, unknown>> {
	const rules: Record<string, unknown> = {};
	for (const c of ruleCases()) rules[c.id] = await readRule(db, c.rule);
	const entries: Record<string, unknown> = {};
	for (const c of ENTRY_CASES) entries[c.id] = await readEntries(db, c.rules);
	const walker: Record<string, unknown> = {};
	for (const o of walkerOdd()) for (const s of STORES) walker[`${o.id} @ ${s}`] = await walk(db, s, [{ field: 'tag', op: 'has', value: 'VIP' }, o.rule]);
	for (const m of MERGE_CHECK_SETS) for (const s of STORES) walker[`${m.id} @ ${s}`] = await walk(db, s, m.rules);
	for (const e of ENTRY_CASES) for (const s of STORES) walker[`${e.id} @ ${s}`] = await walk(db, s, e.rules);
	const year: Record<string, unknown> = {};
	for (const y of YEAR_RULES)
		for (const s of ['scoring', 'wait', 'gate', 'entry'] as Store[]) year[`${y.id} @ ${s}`] = await walkYear(db, s, [{ field: 'subscribed', op: 'yes' }, y.rule]);
	return { rules, entries, walker, year };
}
