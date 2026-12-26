// #864: a stored rule value that is not text no longer causes an error. The one rule: only an input
// that THREW on main may behave differently; everything else is exactly main's behaviour.
// tests/rule-values-864-probe.ts runs every reader over every value class (text, missing, '', null,
// number, boolean, array, object, and entries that aren't rule objects; in value and value2; per
// store). tests/fixtures/rule-values-864-main.json is that probe's REAL output from the code on
// main (run in a throwaway worktree). Where main did not throw, this branch must give the same;
// where it threw, the result described in #864 is asserted instead.
// Real D1 rows; nothing here sends, schedules, activates or enrolls.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { compileSegment, type SegmentRule, type SegmentRules } from '../src/lib/server/segment-query';
import { AUDIENCE_DEAD_MESSAGE, audienceProblem, brokenCause, loadRuleHealth } from '../src/lib/server/rule-health';
import { brokenCauseSummary, ownCauseText } from '../src/lib/broken-segment';
import { ENTRY_CASES, MERGE_CHECK_SETS, STORES, YEAR_RULES, probeAll, ruleCases, walkerOdd, type Outcome } from './rule-values-864-probe';
import MAIN_JSON from './fixtures/rule-values-864-main.json';
import { load as listPageLoad } from '../src/routes/lists/[id]/+page.server';

const db = (env as any).DB as D1Database;

// One pinned clock for every write below.
vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 1, 12, 0, 0));

type Walk = Record<string, { result: Outcome; after: string | null }>;
type YearOp = { result: Outcome; after: string | null; reads: Outcome };
type Probe = {
	rules: Record<string, Record<string, Outcome>>;
	entries: Record<string, Record<string, Outcome>>;
	walker: Record<string, Walk>;
	year: Record<string, Record<string, YearOp>>;
};
// #886, on purpose: a custom field "exists" rule reads the fields only when they are valid JSON (one
// contact's damaged fields used to fail the whole query). Same members; main's SQL text is read as this.
const MAIN = JSON.parse(JSON.stringify(MAIN_JSON).replaceAll('json_extract(c.meta, ?) IS NOT NULL', 'json_extract(CASE WHEN json_valid(c.meta) THEN c.meta END, ?) IS NOT NULL')) as Probe;

const threw = (o: Outcome | undefined) => !!o && 'threw' in o;
const okOf = (o: Outcome) => (o as { ok: unknown }).ok;

/** What a segment gives when one of its rules matches nobody: as a rule marked deleted does. */
const asMarked = (rules: unknown[]) => compileSegment({ match: (rules.length > 1 ? 'any' : 'all') as 'any' | 'all', rules } as SegmentRules);
const MARKED = { field: 'tag', op: 'has', invalid: 'deleted_tag' } as unknown as SegmentRule;
const VIP = { field: 'tag', op: 'has', value: 'VIP' } as SegmentRule;

/** #878 (closed by #886), on purpose: a Condition step's or contact conditions' rule with an unknown
 *  `invalid` mark keeps its mark when rules are read, so a rename leaves it as stored. On main the mark
 *  was dropped and the rule was renamed as if it were healthy. */
const KEEPS_MARK = ['review 4: tag not VIP, invalid stale @ gate', 'review 4: tag not VIP, invalid stale @ entry'];
const RENAME_KEEPS_MARK = {
	result: { ok: true },
	after: JSON.stringify({ match: 'all', rules: [{ field: 'tag', op: 'has', value: 'Platinum' }, { field: 'tag', op: 'not', value: 'VIP', invalid: 'stale' }] })
};

let BRANCH: Probe;

beforeAll(async () => {
	BRANCH = (await probeAll(db)) as unknown as Probe;
}, 600_000);

describe('#864: the fixture covers every case the probe runs', () => {
	it('same cases on main and here', () => {
		expect(Object.keys(BRANCH.rules)).toEqual(Object.keys(MAIN.rules));
		expect(Object.keys(BRANCH.entries)).toEqual(Object.keys(MAIN.entries));
		expect(Object.keys(BRANCH.walker)).toEqual(Object.keys(MAIN.walker));
		expect(Object.keys(BRANCH.year)).toEqual(Object.keys(MAIN.year));
		expect(ruleCases().length).toBe(Object.keys(MAIN.rules).length);
	});
});

describe('#864: every rule reader, every value class', () => {
	for (const c of ruleCases()) {
		it(c.id, () => {
			const main = MAIN.rules[c.id];
			const here = BRANCH.rules[c.id];
			// Did compiling this rule throw on main? Then the stored segment could not be counted or sent.
			const compileThrew = threw(main.compileRule);
			// #867: did it compile to nothing on main (an unfinished rule, not a marked one)? Then main
			// left it out of its segment, widening it (`all` alone = everybody). Now it matches nobody
			// and the segment is broken, as for a value that threw; every other reader is as on main.
			const uncompilable = !compileThrew && okOf(main.compileRule) === null && !c.rule.invalid;
			for (const reader of Object.keys(main)) {
				const m = main[reader];
				const h = here[reader];
				expect(threw(h), `${reader} must not throw: ${JSON.stringify(h)}`).toBe(false);
				if (uncompilable && reader === 'segmentAll') {
					expect(okOf(h)).toEqual(asMarked([MARKED]));
					continue;
				}
				if (uncompilable && reader === 'segmentAny') {
					expect(okOf(h)).toEqual(asMarked([VIP, MARKED]));
					continue;
				}
				if (uncompilable && reader === 'health') {
					expect(okOf(h)).toEqual({ ...(okOf(m) as object), broken: true });
					continue;
				}
				if (uncompilable && reader === 'cause') {
					expect(okOf(h)).toEqual(okOf(m) ?? { own: [], via: [], ruleBased: [], matchAll: true });
					continue;
				}
				if (reader === 'health' && compileThrew) {
					// The segment is reported broken through the #836 machinery; everything else as on main.
					expect(okOf(h)).toEqual({ ...(okOf(m) as object), broken: true });
					continue;
				}
				if (reader === 'cause' && compileThrew) {
					// main: not broken (null), or broken for a deleted reference (kept as it was).
					expect(okOf(h)).toEqual(okOf(m) ?? { own: [], via: [], ruleBased: [], matchAll: true });
					continue;
				}
				if (!threw(m)) {
					expect(h, reader).toEqual(m);
					continue;
				}
				// main threw: the new result.
				switch (reader) {
					case 'compileRule':
					case 'compileRuleSince':
						expect(okOf(h), reader).toBeNull();
						break;
					case 'segmentAll':
						expect(okOf(h)).toEqual(asMarked([MARKED]));
						break;
					case 'segmentAny':
						expect(okOf(h)).toEqual(asMarked([VIP, MARKED]));
						break;
					case 'ruleTagName':
						expect(okOf(h)).toBeNull();
						break;
					case 'heal':
						expect(okOf(h)).toBe(false);
						break;
					default:
						throw new Error(`no expectation for ${reader}, which threw on main`);
				}
			}
		});
	}
});

describe('#864: rule lists holding an entry that is not a rule', () => {
	for (const e of ENTRY_CASES) {
		it(e.id, () => {
			const main = MAIN.entries[e.id];
			const here = BRANCH.entries[e.id];
			// Compiling this segment threw on main (only a null entry does): nothing could be counted or sent.
			const compileThrew = threw(main.segmentAll);
			for (const reader of Object.keys(main)) {
				const m = main[reader];
				const h = here[reader];
				expect(threw(h), `${reader} must not throw`).toBe(false);
				// #867: an entry that is not a rule is never left out. In a segment it matches nobody and
				// the segment is broken; a scoring condition holding one beside readable rules is FROZEN
				// (points neither added nor taken back) and has no SQL.
				if (reader === 'segmentAll') {
					expect(okOf(h)).toEqual(compileSegment({ match: 'all', rules: [MARKED, { field: 'subscribed', op: 'yes' }] }));
					continue;
				}
				if (reader === 'health') {
					expect(okOf(h)).toEqual({ ...(okOf(m) as object), broken: true, frozen: true });
					continue;
				}
				if (reader === 'scoringSql') {
					expect(okOf(h)).toBeNull();
					continue;
				}
				if (reader === 'health' && compileThrew) {
					// Never "matches everybody": the segment is broken, so its sends are held.
					expect(okOf(h)).toEqual({ ...(okOf(m) as object), broken: true });
					continue;
				}
				if (!threw(m)) {
					expect(h, reader).toEqual(m);
					continue;
				}
				// main threw on a null entry: it matches nobody, as a rule marked deleted does.
				if (reader === 'segmentAll') expect(okOf(h)).toEqual(compileSegment({ match: 'all', rules: [MARKED, { field: 'subscribed', op: 'yes' }] }));
				else if (reader === 'heal') expect(okOf(h)).toBe(false);
				else throw new Error(`no expectation for ${reader}, which threw on main`);
			}
		});
	}
});

describe('#864: rename, merge and delete over every store', () => {
	const cases = [
		...walkerOdd().map((o) => ({ id: o.id, rules: [{ field: 'tag', op: 'has', value: 'VIP' }, o.rule] })),
		...MERGE_CHECK_SETS,
		...ENTRY_CASES
	];
	for (const c of cases)
		for (const s of STORES) {
			const key = `${c.id} @ ${s}`;
			it(key, () => {
				const main = MAIN.walker[key];
				const here = BRANCH.walker[key];
				for (const op of Object.keys(main)) {
					const m = main[op];
					const h = here[op];
					expect(threw(h.result), `${op} must not throw`).toBe(false);
					if (op === 'rename tag' && KEEPS_MARK.includes(key)) {
						expect(h, op).toEqual(RENAME_KEEPS_MARK);
						continue;
					}
					if (!threw(m.result)) {
						expect(h, op).toEqual(m);
						continue;
					}
					// main threw on a value that is not text: the operation completes, that rule is left
					// exactly as stored (not rewritten, not marked), the other rule as the operation makes it.
					expect(okOf(h.result), op).toBe(op === 'delete list' ? 1 : true);
					const after = JSON.parse(h.after!) as { rules?: unknown[]; mode?: string };
					const set = (s === 'wait' ? (after.rules as unknown as { rules: unknown[] }) : after) as { rules: unknown[] };
					const odd = c.rules[1] as Record<string, unknown>;
					if ((s === 'scoring' || s === 'wait') && typeof odd.value === 'number') {
						// Read as its text there, as at run time: list 12 is the deleted list, so it is marked;
						// any other number names nothing deleted and is left as stored.
						const marked = op === 'delete list' && odd.field === 'list' && odd.value === 12;
						expect(set.rules[1]).toEqual(marked ? { ...odd, invalid: 'deleted_list' } : odd);
					} else expect(JSON.stringify(set.rules[1])).toBe(JSON.stringify(odd));
					expect(set.rules[0]).toEqual({ field: 'tag', op: 'has', value: op === 'rename tag' ? 'Platinum' : 'VIP' });
				}
			});
		}
});

/** A stored rule set's rules with every finite number read as its text (as `normalizeRuleSet` reads it). */
function asText(json: string | null, store: string): unknown {
	const v = JSON.parse(json ?? 'null') as { rules?: unknown };
	const set = (store === 'wait' ? v.rules : v) as { rules: Record<string, unknown>[] };
	return set.rules.map((r) => Object.fromEntries(Object.entries(r).map(([k, x]) => [k, typeof x === 'number' ? String(x) : x])));
}

describe('#864: a tag named "2024" and a rule naming it as a number', () => {
	for (const y of YEAR_RULES)
		for (const s of ['scoring', 'wait', 'gate', 'entry']) {
			const key = `${y.id} @ ${s}`;
			it(key, () => {
				const main = MAIN.year[key];
				const here = BRANCH.year[key];
				for (const op of Object.keys(main)) {
					const m = main[op];
					const h = here[op];
					expect(threw(h.result), `${op} must not throw`).toBe(false);
					if (!threw(m.result)) {
						expect(h, op).toEqual(m);
						continue;
					}
					expect(okOf(h.result), op).toBe(op === 'delete tag' ? 1 : true);
					if (typeof y.rule.value === 'number') {
						// Read as its text, as its run time reader does: exactly what main does for the text form.
						const text = MAIN.year[`${y.id.replace('as a number', 'as text')} @ ${s}`][op];
						expect(threw(text.result)).toBe(false);
						expect(h.reads, op).toEqual(text.reads);
						expect(asText(h.after, s), op).toEqual(asText(text.after, s));
					} else {
						// A yes / no, a list or an object reads as no value at run time: it names nothing, and
						// is left exactly as stored; it reads as main read it.
						expect(h.after, op).toBe(m.after);
						expect(h.reads, op).toEqual(m.reads);
					}
				}
			});
		}

	it('after a delete, the number form is frozen (scoring) or unknown (wait), as the text form', () => {
		expect(okOf(BRANCH.year['tag not 2024 as a number @ scoring']['delete tag'].reads)).toMatchObject({ frozen: true, sql: null });
		expect(okOf(BRANCH.year['tag not 2024 as a number @ wait']['delete tag'].reads)).toMatchObject({ unknown: true });
		expect(okOf(MAIN.year['tag not 2024 as text @ scoring']['delete tag'].reads)).toMatchObject({ frozen: true, sql: null });
		expect(okOf(MAIN.year['tag not 2024 as text @ wait']['delete tag'].reads)).toMatchObject({ unknown: true });
	});
});

describe('#864: a null entry in a segment never matches everybody', () => {
	const SETS: { id: string; rules: string }[] = [
		{ id: 'null alone, all', rules: '{"match":"all","rules":[null]}' },
		{ id: 'null alone, any', rules: '{"match":"any","rules":[null]}' },
		{ id: 'null beside a rule that compiles to nothing, all', rules: '{"match":"all","rules":[null,{"field":"tag","op":"has"}]}' },
		{ id: 'null beside a rule that compiles to nothing, any', rules: '{"match":"any","rules":[null,{"field":"tag","op":"has"}]}' },
		{ id: 'null beside a healthy rule, all', rules: '{"match":"all","rules":[null,{"field":"subscribed","op":"yes"}]}' }
	];
	beforeEach(async () => {
		await db.batch([db.prepare('DELETE FROM list_members'), db.prepare('DELETE FROM lists'), db.prepare('DELETE FROM automation_enrollments'), db.prepare('DELETE FROM contacts')]);
		await db.prepare("INSERT INTO contacts (email, subscribed) VALUES ('anna@ourco.example', 1), ('ben@ourco.example', 1)").run();
	});
	for (const c of SETS) {
		it(c.id, async () => {
			const seg = (await db.prepare("INSERT INTO lists (name, kind, rules) VALUES ('Odd', 'segment', ?) RETURNING id").bind(c.rules).first<{ id: number }>())!.id;
			const set = JSON.parse(c.rules) as SegmentRules;
			const compiled = compileSegment(set);
			expect(compiled.sql).toContain('(0=1)');
			expect(compiled.sql).not.toContain('1=1');
			expect((await db.prepare(compiled.sql).bind(...compiled.binds).all()).results).toEqual([]);
			const health = await loadRuleHealth(db);
			expect(health.brokenSegments.has(seg)).toBe(true);
			// The check the scheduler and Compose use to hold a send to it, or one that excludes it.
			expect(await audienceProblem(db, { include: [seg], exclude: [] }, health)).toBe(AUDIENCE_DEAD_MESSAGE);
			expect(await audienceProblem(db, { include: [], exclude: [seg] }, health)).toBe(AUDIENCE_DEAD_MESSAGE);
			expect(brokenCause(health, seg)).toMatchObject({ unreadable: true });
		});
	}
	it('a null beside a healthy rule in "any" still lets the healthy rule match', async () => {
		const c = compileSegment(JSON.parse('{"match":"any","rules":[null,{"field":"subscribed","op":"yes"}]}') as SegmentRules);
		expect(c.sql).toContain('(0=1)');
		expect((await db.prepare(c.sql).bind(...c.binds).all()).results).toHaveLength(2);
	});
});

describe('#864: the segment page opens with a null entry, so the owner can fix it', () => {
	beforeEach(async () => {
		await db.batch([db.prepare('DELETE FROM list_members'), db.prepare('DELETE FROM lists'), db.prepare('DELETE FROM automation_enrollments'), db.prepare('DELETE FROM contacts')]);
		await db.prepare("INSERT INTO contacts (email, subscribed) VALUES ('anna@ourco.example', 1), ('ben@ourco.example', 1)").run();
	});
	for (const c of [
		{ id: 'null alone', rules: '{"match":"all","rules":[null]}' },
		{ id: 'null beside a healthy rule', rules: '{"match":"all","rules":[null,{"field":"subscribed","op":"yes"}]}' }
	]) {
		it(c.id, async () => {
			const seg = (await db.prepare("INSERT INTO lists (name, kind, rules) VALUES ('Odd', 'segment', ?) RETURNING id").bind(c.rules).first<{ id: number }>())!.id;
			const page = (await listPageLoad({ platform: { env }, params: { id: String(seg) }, url: new URL(`https://app.test/lists/${seg}`), locals: {} } as any)) as any;
			expect(page.brokenSegment).toBe(true);
			expect(page.brokenWhy).toMatchObject({ unreadable: true });
			// The heal left the stored rules exactly as they were.
			expect((await db.prepare('SELECT rules FROM lists WHERE id = ?').bind(seg).first<{ rules: string }>())!.rules).toBe(c.rules);
		});
	}
});

// The five review scenarios, by name, against main's captured output and real rows.
describe('#864: review scenarios', () => {
	beforeEach(async () => {
		await db.batch([
			db.prepare('DELETE FROM list_members'),
			db.prepare('DELETE FROM lists'),
			db.prepare('DELETE FROM automation_enrollments'),
			db.prepare('DELETE FROM contacts')
		]);
	});

	it('1: a non-text value2 on a field that never reads it keeps the segment working', async () => {
		const id = 'tag has VIP + value2 / value2 number';
		expect(BRANCH.rules[id]).toEqual(MAIN.rules[id]);
		const anna = (await db.prepare("INSERT INTO contacts (email, subscribed) VALUES ('anna@ourco.example', 1) RETURNING id").first<{ id: number }>())!.id;
		await db.prepare("INSERT INTO contacts (email, subscribed) VALUES ('ben@ourco.example', 1)").run();
		const vip = (await db.prepare("INSERT INTO lists (name, kind) VALUES ('VIP', 'tag') RETURNING id").first<{ id: number }>())!.id;
		await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(vip, anna).run();
		const seg = (
			await db
				.prepare("INSERT INTO lists (name, kind, rules) VALUES ('Odd', 'segment', ?) RETURNING id")
				.bind('{"match":"all","rules":[{"field":"tag","op":"has","value":"VIP","value2":30}]}')
				.first<{ id: number }>()
		)!.id;
		const c = compileSegment({ match: 'all', rules: [{ field: 'tag', op: 'has', value: 'VIP', value2: 30 } as unknown as SegmentRule] });
		expect((await db.prepare(c.sql).bind(...c.binds).all<{ id: number }>()).results.map((r) => r.id)).toEqual([anna]);
		expect((await loadRuleHealth(db)).brokenSegments.has(seg)).toBe(false);
	});

	it('2: booleans in Condition steps and scoring conditions read as main read them', () => {
		for (const id of ['review 2: subscribed yes, value true', 'review 2: tag not, value false']) {
			for (const reader of ['gate', 'gateCompiled', 'wait', 'scoringSql']) expect(BRANCH.rules[id][reader], `${id} ${reader}`).toEqual(MAIN.rules[id][reader]);
			const h = okOf(BRANCH.rules[id].health) as { gateUnknown: boolean; frozen: boolean };
			const m = okOf(MAIN.rules[id].health) as { gateUnknown: boolean; frozen: boolean };
			expect([h.gateUnknown, h.frozen]).toEqual([m.gateUnknown, m.frozen]);
		}
	});

	it('3: a string entry in a segment is no longer skipped (#867): it matches nobody, the rest as on main', () => {
		const here = BRANCH.entries['review 3: string entry'];
		const main = MAIN.entries['review 3: string entry'];
		expect(okOf(here.segmentAll)).toEqual(compileSegment({ match: 'all', rules: [MARKED, { field: 'subscribed', op: 'yes' }] }));
		expect(okOf(here.health)).toEqual({ ...(okOf(main.health) as object), broken: true, frozen: true });
		expect(okOf(here.scoringSql)).toBeNull();
		expect(here.gate).toEqual(main.gate);
		expect(here.heal).toEqual(main.heal);
	});

	it('4: a rule with an unknown invalid marker is renamed and marked as on main', () => {
		for (const s of STORES) {
			const key = `review 4: tag not VIP, invalid stale @ ${s}`;
			expect(BRANCH.walker[key]).toEqual(KEEPS_MARK.includes(key) ? { ...MAIN.walker[key], 'rename tag': RENAME_KEEPS_MARK } : MAIN.walker[key]);
		}
	});

	it('5: the merge check reads rule sets as main did', () => {
		for (const m of MERGE_CHECK_SETS)
			for (const s of STORES) {
				const key = `${m.id} @ ${s}`;
				expect(BRANCH.walker[key]).toEqual(MAIN.walker[key]);
			}
	});

	it('a segment whose rule value is not text is broken, and says why', async () => {
		const seg = (
			await db
				.prepare("INSERT INTO lists (name, kind, rules) VALUES ('Odd', 'segment', ?) RETURNING id")
				.bind('{"match":"all","rules":[{"field":"tag","op":"not","value":5}]}')
				.first<{ id: number }>()
		)!.id;
		const health = await loadRuleHealth(db);
		expect(health.brokenSegments.has(seg)).toBe(true);
		const cause = brokenCause(health, seg)!;
		expect(cause).toEqual({ own: [], via: [], ruleBased: [], unreadable: true, matchAll: true });
		expect(brokenCauseSummary(cause)).toBe('A rule here has a value that could not be read, so it matches nobody.');
		expect(ownCauseText(cause)).toContain('A rule here has a value that could not be read, so this segment matches nobody.');
	});
});
