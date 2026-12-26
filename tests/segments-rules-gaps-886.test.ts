// #886: the widening gaps the 2026-12-24 audit found in segments, groups and rules, closed. One
// test per item; each fails on the code before #886. Healthy rules are compared against fixed
// expected members. Real D1 rows. Nothing here sends, schedules, activates or enrolls.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { checkSegmentRules, checkSegmentRulesIn, compileRule, compileSegment, type SegmentRules } from '../src/lib/server/segment-query';
import { FILTER_KEY_HANDLING, filterToRules } from '../src/lib/server/contacts-overview';
import { parseContactsFilter, type ContactsFilter } from '../src/lib/server/contacts-query';
import { loadRuleHealth } from '../src/lib/server/rule-health';
import { createScore } from '../src/lib/server/scoring/store';
import { conditionFrozen } from '../src/lib/server/scoring/engine';
import { parseBands, validateScore } from '../src/lib/scoring';
import { BANDS_OUT_OF_DATE, saveScoreWithBands } from '../src/lib/server/score-bands';
import { DELETED_BAND, DELETED_COMPANY, DELETED_TAG, INVALID_NOT_TEXT, MAX_CONDITION_RULES, normalizeRuleSet, parseGateRules, ruleDateText, ruleSetProblem } from '../src/lib/condition-rules';
import { deleteCompanyWithRules, companyUsageLines } from '../src/lib/server/company-delete';
import { memberIds, recipientsForList } from '../src/lib/server/segments';
import { deleteGroups, mergeGroups, renameGroup } from '../src/lib/server/groups-bulk';
import { deleteImpact } from '../src/lib/server/delete-impact';
import { normalizeFormSpec } from '../src/lib/forms';
import { evaluateRuleSet } from '../src/lib/form-logic';
import { conditionRulesProblem, contactsMatchingRules, contactsMatchingRulesDetail, evaluateRules } from '../src/lib/server/condition-eval';
import { ruleRetentionNote } from '../src/lib/rule-retention';
import { loadRuleRetention } from '../src/lib/server/rule-retention';
import ruleBuilderSource from '../src/lib/components/RuleBuilder.svelte?raw';
import formRuleEditorSource from '../src/lib/components/forms/FormRuleEditor.svelte?raw';
import scoreRuleFormSource from '../src/lib/components/ScoreRuleForm.svelte?raw';
import scorePageSource from '../src/routes/settings/scoring/[id]/+page.svelte?raw';
import { load as contactsLoad } from '../src/routes/contacts/+page.server';
import * as automationPage from '../src/routes/automations/[id]/+page.server';
import { recordPendingTriggers } from '../src/lib/server/automation-flow';
import * as scorePage from '../src/routes/settings/scoring/[id]/+page.server';
import { bandRows, bandsPayload, type BandRow } from '../src/lib/score-band-form';
import { computePairs } from '../src/lib/server/scoring/engine';
import { processScoreTriggers } from '../src/lib/server/score-trigger';
import { processSegmentTriggers } from '../src/lib/server/segment-trigger';
import { evaluateMetricCrossings } from '../src/lib/server/metric-trigger';
import { processEnrollQueue } from '../src/lib/server/automation-enroll';
import { enroll, tick } from '../src/lib/server/automations';
import { parseWait } from '../src/lib/automation-flow';

const db = (env as any).DB as D1Database;
// One fixed clock for the whole file.
const NOW = new Date(Date.UTC(2026, 11, 24, 12, 0, 0));

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	// Children before parents.
	await db.batch([
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM campaign_audiences'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('DELETE FROM subscription_confirmations'),
		db.prepare('DELETE FROM form_submissions'),
		db.prepare('DELETE FROM forms'),
		db.prepare('DELETE FROM contact_views'),
		db.prepare('DELETE FROM custom_fields'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM trigger_segment_members'),
		db.prepare('DELETE FROM trigger_segment_state'),
		db.prepare("DELETE FROM app_state WHERE key = 'automation_enroll_queue'"),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM score_change_events'),
		db.prepare('DELETE FROM contact_scores'),
		db.prepare('DELETE FROM score_points'),
		db.prepare('DELETE FROM score_rules'),
		db.prepare('DELETE FROM score_defs WHERE is_default = 0'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts'),
		db.prepare('DELETE FROM company_metrics_prev'),
		db.prepare('DELETE FROM company_metrics'),
		db.prepare('DELETE FROM company_repos'),
		db.prepare('DELETE FROM companies')
	]);
});

afterEach(() => {
	vi.useRealTimers();
});

let seq = 0;
async function one<R>(sql: string, ...binds: unknown[]): Promise<R> {
	return (await db.prepare(sql).bind(...binds).first<R>())!;
}
const idOf = async (sql: string, ...binds: unknown[]) => (await one<{ id: number }>(sql, ...binds)).id;
const contact = (email: string, meta: Record<string, unknown> | null = null) =>
	idOf('INSERT INTO contacts (email, subscribed, meta) VALUES (?, 1, ?) RETURNING id', email, meta ? JSON.stringify(meta) : null);
const list = (name: string, kind = 'list') => idOf('INSERT INTO lists (name, kind) VALUES (?, ?) RETURNING id', name, kind);
const segment = (rules: unknown, name = `Seg ${++seq}`) =>
	idOf("INSERT INTO lists (name, kind, rules) VALUES (?, 'segment', ?) RETURNING id", name, typeof rules === 'string' ? rules : JSON.stringify(rules));
const join = (listId: number, ...ids: number[]) => db.batch(ids.map((c) => db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(listId, c)));
const storedRules = async (id: number) => JSON.parse((await one<{ rules: string }>('SELECT rules FROM lists WHERE id = ?', id)).rules) as SegmentRules;

async function members(rules: SegmentRules): Promise<number[]> {
	const c = compileSegment(rules);
	const rows = await db.prepare(c.sql).bind(...c.binds).all<{ id: number }>();
	return rows.results.map((r) => r.id).sort((a, b) => a - b);
}

async function score(name: string, bands: { label: string; min: number }[]) {
	const v = validateScore({ name, status: 'active', decay_mode: 'expire', bands: JSON.stringify(bands) });
	if (!v.ok) throw new Error(v.error);
	const r = await createScore(db, v.value);
	if (!r.ok) throw new Error(r.error);
	return r.id;
}
const scoreOf = (contactId: number, scoreId: number, value: number, band: string | null) =>
	db.prepare('INSERT INTO contact_scores (contact_id, score_id, value, band, updated_at) VALUES (?, ?, ?, ?, ?)').bind(contactId, scoreId, value, band, NOW.toISOString()).run();

describe('#886 1: Save as segment keeps the score filters', () => {
	it('score and band become conditions; every filter key is mapped or reported', async () => {
		const sid = await score('Lead', [{ label: 'Hot', min: 50 }, { label: 'Warm', min: 20 }]);
		const a = await contact('a@score.example');
		const b = await contact('b@score.example');
		const c = await contact('c@score.example');
		await scoreOf(a, sid, 60, 'Hot');
		await scoreOf(b, sid, 55, 'Hot');
		await scoreOf(c, sid, 10, null);
		const f = parseContactsFilter(new URLSearchParams(`score=${sid}:gte:58&band=${sid}:Hot`));
		const { rules, unmapped } = filterToRules(f);
		expect(unmapped).toEqual([]);
		expect(rules).toContainEqual({ field: 'score_value', op: 'gte', value: '58', value2: String(sid) });
		expect(rules).toContainEqual({ field: 'score_band', op: 'is', value: 'Hot', value2: String(sid) });
		expect(checkSegmentRules(JSON.stringify({ match: 'all', rules })).ok).toBe(true);
		expect(await members({ match: 'all', rules })).toEqual([a]);
		const between = filterToRules(parseContactsFilter(new URLSearchParams(`score=${sid}:between:5:56`))).rules;
		expect(await members({ match: 'all', rules: between })).toEqual([b, c]);

		// Every key: a filter that sets only it gives a condition or an "unmapped" entry.
		const SAMPLE: Partial<Record<keyof ContactsFilter, string>> = {
			q: 'q=x', status: 'status=subscribed', source: 'source=web', company: 'company=Acme', companyId: 'company_id=3',
			addedFrom: 'added_from=2026-01-01', addedTo: 'added_to=2026-01-02', inGroup: 'in=4', notInGroup: 'notin=4',
			visited: 'visited=/pricing', site: 'site=any', hasCompany: 'has_company=yes', metrics: 'cm=hours_30d:gt:1',
			tier: 'tier=hot', tiers: 'tier=cool,cold', openedDays: 'opened_days=7', neverOpened: 'never_opened=1', openedN: 'opened_n=2&opened_of=3',
			pipeline: 'pipeline=any', archived: 'archived=1', bounced: 'bounced=hard', spam: 'spam=1', campaign: 'campaign=5',
			hygiene: 'hygiene=invalid', unsubFrom: 'unsub_from=2026-01-01', cooledDays: 'cooled_days=7', awaiting: 'awaiting=1',
			noList: 'no_list=1', topicOut: 'topic_out=3', createdDays: 'created_days=7', form: 'form=any', score: 'score=1:gte:50',
			band: 'band=1:Hot'
		};
		const base = parseContactsFilter(new URLSearchParams(''));
		expect(filterToRules(base)).toEqual({ rules: [], unmapped: [] });
		for (const key of Object.keys(base)) expect(FILTER_KEY_HANDLING, key).toHaveProperty(key);
		for (const [key, how] of Object.entries(FILTER_KEY_HANDLING) as [keyof ContactsFilter, string][]) {
			if (how !== 'rule' && how !== 'unmapped') continue;
			const f1 = parseContactsFilter(new URLSearchParams(SAMPLE[key] ?? ''));
			expect(JSON.stringify(f1[key]), `sample for ${key}`).not.toEqual(JSON.stringify(base[key]));
			const out = filterToRules(f1);
			expect(out.rules.length + out.unmapped.length, key).toBeGreaterThan(0);
		}
	});
});

describe('#886 2: renaming or removing a score band never widens a rule', () => {
	it('a rename rewrites rules, starts and views; a removal marks them; an unknown band is dead', async () => {
		const sid = await score('Lead', [{ label: 'Hot', min: 50 }, { label: 'Warm', min: 20 }]);
		const [a, b, c] = [await contact('a@band.example'), await contact('b@band.example'), await contact('c@band.example')];
		await scoreOf(a, sid, 60, 'Hot');
		await scoreOf(b, sid, 30, 'Warm');
		await scoreOf(c, sid, 0, null);
		const warm = await segment({ match: 'all', rules: [{ field: 'score_band', op: 'is', value: 'Warm', value2: String(sid) }] });
		const notHot = await segment({ match: 'all', rules: [{ field: 'score_band', op: 'not', value: 'Hot', value2: String(sid) }] });
		const neverThere = await segment({ match: 'all', rules: [{ field: 'score_band', op: 'not', value: 'Gone', value2: String(sid) }] });
		expect(await members(await storedRules(warm))).toEqual([b]);
		expect(await members(await storedRules(notHot))).toEqual([b, c]);
		// A band the score never had, named by a "not" rule: nobody (it was everyone).
		expect(await members(await storedRules(neverThere))).toEqual([]);
		const aid = await idOf("INSERT INTO automations (name, status, trigger_type) VALUES ('Warm start', 'draft', 'score_changed') RETURNING id");
		const trig = await idOf(
			"INSERT INTO automation_triggers (automation_id, position, trigger_type, trigger_config) VALUES (?, 0, 'score_changed', ?) RETURNING id",
			aid,
			JSON.stringify({ score_id: sid, mode: 'enters_band', band: 'Warm' })
		);
		const view = await idOf("INSERT INTO contact_views (name, filter) VALUES ('Warm view', ?) RETURNING id", JSON.stringify({ band: `${sid}:Warm` }));

		// Warm → Mild in place, Hot removed.
		const input = validateScore({ name: 'Lead', status: 'active', decay_mode: 'expire', bands: JSON.stringify([{ label: 'Mild', min: 20 }]) });
		if (!input.ok) throw new Error(input.error);
		expect(await saveScoreWithBands(db, sid, input.value, [{ label: 'Mild', min: 20, from: 'Warm' }], await bandsOf(sid))).toEqual({ ok: true });

		expect((await storedRules(warm)).rules[0]).toEqual({ field: 'score_band', op: 'is', value: 'Mild', value2: String(sid) });
		expect((await storedRules(notHot)).rules[0]).toMatchObject({ value: 'Hot', invalid: DELETED_BAND });
		expect(JSON.parse((await one<{ trigger_config: string }>('SELECT trigger_config FROM automation_triggers WHERE id = ?', trig)).trigger_config).band).toBe('Mild');
		expect(JSON.parse((await one<{ filter: string }>('SELECT filter FROM contact_views WHERE id = ?', view)).filter).band).toBe(`${sid}:Mild`);
		// Once recomputed, the renamed band holds the same contact; the removed one matches nobody.
		await db.prepare("UPDATE contact_scores SET band = 'Mild' WHERE contact_id = ?").bind(b).run();
		await db.prepare('UPDATE contact_scores SET band = NULL WHERE contact_id = ?').bind(a).run();
		expect(await members(await storedRules(warm))).toEqual([b]);
		expect(await members(await storedRules(notHot))).toEqual([]);
		const health = await loadRuleHealth(db);
		expect(health.brokenSegments.has(notHot)).toBe(true);
		expect(health.brokenSegments.has(neverThere)).toBe(true);
		expect(health.brokenSegments.has(warm)).toBe(false);
		expect(health.ruleUnknown({ field: 'score_band', op: 'not', value: 'Gone', value2: String(sid) })).toBe(true);
	});
});

describe('#886 3: a blank or malformed day count or date is unfinished', () => {
	it('matches nobody, breaks its segment and is refused on save; a whole number still works', async () => {
		const a = await contact('a@days.example');
		const b = await contact('b@days.example');
		await db.prepare("INSERT INTO events (contact_id, type, recorded_at) VALUES (?, 'click', datetime('now', '-2 days'))").bind(a).run();
		for (const value of ['', '0', '0.5', 'soon']) {
			for (const field of ['opened', 'clicked']) {
				expect(compileRule({ field, op: 'not', value }), `${field} ${value}`).toBeNull();
				expect(await members({ match: 'all', rules: [{ field, op: 'not', value }] })).toEqual([]);
			}
			expect(compileRule({ field: 'created', op: 'within', value })).toBeNull();
		}
		for (const value of ['soon', '2026-02-30', '2026-13-01', '']) {
			expect(compileRule({ field: 'created', op: 'before', value })).toBeNull();
			expect(compileRule({ field: 'created', op: 'after', value })).toBeNull();
		}
		expect(checkSegmentRules(JSON.stringify({ match: 'all', rules: [{ field: 'clicked', op: 'not', value: '' }] })).ok).toBe(false);
		const broken = await segment({ match: 'all', rules: [{ field: 'clicked', op: 'not', value: '0' }] });
		expect((await loadRuleHealth(db)).brokenSegments.has(broken)).toBe(true);
		// Healthy: unchanged.
		expect(await members({ match: 'all', rules: [{ field: 'clicked', op: 'in', value: '30' }] })).toEqual([a]);
		expect(await members({ match: 'all', rules: [{ field: 'clicked', op: 'not', value: '30' }] })).toEqual([b]);
		expect(await members({ match: 'all', rules: [{ field: 'created', op: 'after', value: '2000-01-01' }] })).toEqual([a, b]);
		expect(compileRule({ field: 'created', op: 'before', value: '2026-01-15' })).not.toBeNull();
	});
});

describe('#886 4: number comparisons on a custom field ignore text', () => {
	it('"n/a" is not 0 and "100 Main St" is not 100', async () => {
		const na = await contact('na@num.example', { age: 'n/a' });
		const street = await contact('st@num.example', { age: '100 Main St' });
		const forty = await contact('40@num.example', { age: '40' });
		const num = await contact('25@num.example', { age: 25 });
		await contact('none@num.example');
		const rule = (op: string, value: string): SegmentRules => ({ match: 'all', rules: [{ field: 'field', op, value, value2: 'age' }] });
		expect(await members(rule('gt', '30'))).toEqual([forty]);
		expect(await members(rule('lt', '30'))).toEqual([num]);
		expect(await members(rule('eq', '0'))).toEqual([]);
		expect(await members(rule('ne', '40'))).toEqual([num]);
		// A text value compares as text, as before.
		expect(await members(rule('eq', 'n/a'))).toEqual([na]);
		expect(await members({ match: 'all', rules: [{ field: 'field', op: 'exists', value2: 'age' }] })).toEqual([na, street, forty, num]);
	});
});

describe('#886 5: a Yes / No field compares the way it is shown', () => {
	it('yes, true, 1 and on (any case) are Yes; other fields compare as before', async () => {
		await db.prepare("INSERT INTO custom_fields (key, label, type) VALUES ('vip', 'VIP', 'yes_no')").run();
		const ids: Record<string, number> = {};
		for (const v of ['yes', 'True', '1', 'ON', 'no', '0']) ids[v] = await contact(`${v.toLowerCase()}-${++seq}@yn.example`, { vip: v, flag: v });
		await contact('none@yn.example');
		const rule = (key: string, op: string, value: string): SegmentRules => ({ match: 'all', rules: [{ field: 'field', op, value, value2: key }] });
		const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b);
		expect(await members(rule('vip', 'eq', 'yes'))).toEqual(sorted([ids.yes, ids.True, ids['1'], ids.ON]));
		expect(await members(rule('vip', 'eq', 'no'))).toEqual(sorted([ids.no, ids['0']]));
		expect(await members(rule('vip', 'ne', 'yes'))).toEqual(sorted([ids.no, ids['0']]));
		// `flag` is not a Yes / No field: exact text, as before.
		expect(await members(rule('flag', 'eq', 'yes'))).toEqual([ids.yes]);
	});
});

describe('#886 6: more than 10 conditions are refused, never cut', () => {
	it('on save, also when one could not be read; the run-time read is unchanged', () => {
		const rule = { field: 'subscribed', op: 'yes' };
		const eleven = { match: 'all', rules: Array.from({ length: MAX_CONDITION_RULES + 1 }, () => rule) };
		expect(normalizeRuleSet(eleven)!.rules).toHaveLength(11);
		expect(ruleSetProblem(normalizeRuleSet(eleven))).toBe(`At most ${MAX_CONDITION_RULES} rules per condition.`);
		const tenAndJunk = { match: 'all', rules: [...Array.from({ length: MAX_CONDITION_RULES }, () => rule), 'junk'] };
		expect(ruleSetProblem(normalizeRuleSet(tenAndJunk))).toBe(`At most ${MAX_CONDITION_RULES} rules per condition.`);
		// Ten or fewer: as before (a junk entry is dropped by the save read).
		expect(normalizeRuleSet({ match: 'all', rules: [rule, 'junk'] })).toEqual({ match: 'all', rules: [rule] });
		expect(normalizeRuleSet(eleven, { keepUnreadable: true })!.rules).toHaveLength(MAX_CONDITION_RULES);
	});
});

describe('#886 7: deleting a company marks the rules that name it', () => {
	it('the segment is broken and matches nobody; the delete lists it', async () => {
		const co = await idOf("INSERT INTO companies (name) VALUES ('Acme') RETURNING id");
		const a = await idOf('INSERT INTO contacts (email, subscribed, company_id) VALUES (?, 1, ?) RETURNING id', 'a@acme.example', co);
		await contact('b@other.example');
		const seg = await segment({ match: 'all', rules: [{ field: 'company_id', op: 'is', value: String(co) }] }, 'Acme people');
		expect(await members(await storedRules(seg))).toEqual([a]);
		expect((await companyUsageLines(db, co)).join(' ')).toContain('Acme people');
		const r = await deleteCompanyWithRules(db, co);
		expect(r).toMatchObject({ deleted: true });
		expect((await storedRules(seg)).rules[0]).toMatchObject({ field: 'company_id', invalid: DELETED_COMPANY });
		expect(await members(await storedRules(seg))).toEqual([]);
		expect((await loadRuleHealth(db)).brokenSegments.has(seg)).toBe(true);
		// A rule naming a company that is already gone (never marked) is read the same way.
		const gone = await segment({ match: 'all', rules: [{ field: 'company_id', op: 'is', value: '999999' }] });
		expect((await loadRuleHealth(db)).brokenSegments.has(gone)).toBe(true);
	});
});

describe('#886 8: a segment whose stored rules are not valid JSON is broken', () => {
	it('matches nobody (not its stored members) and holds its sends', async () => {
		const a = await contact('a@bad.example');
		const seg = await segment('not json {', 'Damaged');
		await join(seg, a);
		expect(await recipientsForList(db, seg)).toEqual([]);
		expect(await memberIds(db, { id: seg, kind: 'segment', rules: 'not json {' })).toEqual([]);
		const health = await loadRuleHealth(db);
		expect(health.brokenGroup(seg)).toBe(true);
	});
});

describe('#886 9: deleting a tag covers form outcome rules', () => {
	it('the form is listed and its rule marked, so "does not have tag" is false', async () => {
		const tag = await list('VIP', 'tag');
		const spec = { fields: [], outcomes: [{ id: 'o1', when: { match: 'all', rules: [{ field: 'contact.has_tag', op: 'neq', value: 'VIP' }] }, actions: [] }] };
		const form = await idOf("INSERT INTO forms (name, slug, spec) VALUES ('Sign-up', 'sign-up', ?) RETURNING id", JSON.stringify(spec));
		expect((await deleteImpact(db, { groupIds: [tag], tagNames: ['VIP'] })).forms).toEqual([{ id: form, name: 'Sign-up' }]);
		const res = await deleteGroups(db, [tag], 'tag');
		expect(res.deleted).toBe(1);
		const stored = JSON.parse((await one<{ spec: string }>('SELECT spec FROM forms WHERE id = ?', form)).spec);
		expect(stored.outcomes[0].when.rules[0]).toMatchObject({ field: 'contact.has_tag', invalid: DELETED_TAG });
		const read = normalizeFormSpec(JSON.stringify(stored));
		const when = read.outcomes.find((o) => o.id === 'o1')!.when;
		expect(evaluateRuleSet(when, {}, { tags: [] })).toBe(false);
	});
});

describe('#886 10: rename and merge cover form mappings, the list scoring rule and waiting sign-ups', () => {
	it('every one names the new tag or list afterwards', async () => {
		const tag = await list('VIP', 'tag');
		const l1 = await list('Old list');
		const l2 = await list('Kept list');
		const spec = {
			fields: [
				{ id: 'f1', type: 'checkbox', key: 'vip', label: 'VIP', map: { to: 'tag', name: 'VIP' } },
				{ id: 'f2', type: 'checkbox', key: 'news', label: 'News', map: { to: 'list', list_id: l1 } }
			],
			outcomes: []
		};
		const form = await idOf("INSERT INTO forms (name, slug, spec) VALUES ('Join', 'join', ?) RETURNING id", JSON.stringify(spec));
		const sid = await score('Lead', []);
		const rule = await idOf(
			"INSERT INTO score_rules (score_id, kind, label, event_type, filter, points) VALUES (?, 'event', 'Joined', 'list_added', ?, 5) RETURNING id",
			sid,
			JSON.stringify({ list_id: l1 })
		);
		const c = await contact('pending@signup.example');
		const intent = { tags: ['VIP'], lists: ['Old list'], list_ids: [l1], topics: [l1] };
		const conf = await idOf(
			"INSERT INTO subscription_confirmations (contact_id, email, token_hash, intent, expires_at) VALUES (?, 'pending@signup.example', 'h1', ?, '2027-01-01 00:00:00') RETURNING id",
			c,
			JSON.stringify(intent)
		);
		expect(await renameGroup(db, tag, 'Gold', 'tag')).toMatchObject({ ok: true });
		expect(await renameGroup(db, l1, 'Renamed list', 'list')).toMatchObject({ ok: true });
		let it1 = JSON.parse((await one<{ intent: string }>('SELECT intent FROM subscription_confirmations WHERE id = ?', conf)).intent);
		expect(it1).toMatchObject({ tags: ['Gold'], lists: ['Renamed list'] });
		const merged = await mergeGroups(db, { intoId: l2 }, [l1], 'list');
		expect(merged).toMatchObject({ ok: true });
		const fs = JSON.parse((await one<{ spec: string }>('SELECT spec FROM forms WHERE id = ?', form)).spec);
		expect(fs.fields[0].map).toEqual({ to: 'tag', name: 'Gold' });
		expect(fs.fields[1].map).toEqual({ to: 'list', list_id: l2 });
		expect(JSON.parse((await one<{ filter: string }>('SELECT filter FROM score_rules WHERE id = ?', rule)).filter)).toEqual({ list_id: l2 });
		it1 = JSON.parse((await one<{ intent: string }>('SELECT intent FROM subscription_confirmations WHERE id = ?', conf)).intent);
		expect(it1).toMatchObject({ tags: ['Gold'], list_ids: [l2], topics: [l2] });
	});
});

describe('#886 11: picking a new tag, stage or topic clears the deleted mark', () => {
	it('every picker of a referenced thing clears `invalid`', () => {
		for (const label of ['Topic', 'Tag', 'Company', 'Pipeline stage']) {
			const at = ruleBuilderSource.indexOf(`ariaLabel="${label}"`);
			expect(at, label).toBeGreaterThan(0);
			const pick = ruleBuilderSource.slice(at, ruleBuilderSource.indexOf('/>', at));
			expect(pick, label).toContain('invalid: undefined');
		}
	});
});

describe('#886 12: "did not" windows say how far back records go and refuse a longer one', () => {
	it('reads the real retention settings', async () => {
		const form = await idOf("INSERT INTO forms (name, slug, spec, retention_days) VALUES ('Quote', 'quote', '{}', 90) RETURNING id");
		const rules = (value2: string) => JSON.stringify({ match: 'all', rules: [{ field: 'form_submitted', op: 'no', value: String(form), value2 }] });
		const long = await checkSegmentRulesIn(db, rules('120'));
		expect(long.ok).toBe(false);
		if (!long.ok) expect(long.error).toBe('Condition 1: Form submissions only go back 90 days. Use 90 days or fewer.');
		expect((await checkSegmentRulesIn(db, rules('60'))).ok).toBe(true);
		expect((await checkSegmentRulesIn(db, rules(''))).ok).toBe(true);
		const site = await checkSegmentRulesIn(db, JSON.stringify({ match: 'all', rules: [{ field: 'event', op: 'not', value: 'booked', value2: '365' }] }));
		expect(site.ok).toBe(false);
		const retention = await loadRuleRetention(db, NOW);
		expect(retention.forms[String(form)]).toBe(90);
		expect(ruleRetentionNote({ field: 'form_submitted', op: 'no', value: String(form) }, retention)).toBe('Form submissions only go back 90 days. Blank means the last 90 days.');
		expect(ruleRetentionNote({ field: 'form_submitted', op: 'yes', value: String(form) }, retention)).toBeNull();
	});
});

describe('#886 13: a failed read is not "does not match"', () => {
	it('the error is thrown (the engine retries the pass) instead of reading as false', async () => {
		const a = await contact('a@fail.example');
		const failing = new Proxy(db, {
			get(target, prop) {
				if (prop === 'batch') return async () => {
					throw new Error('D1 read failed (test)');
				};
				const v = Reflect.get(target, prop);
				return typeof v === 'function' ? v.bind(target) : v;
			}
		}) as D1Database;
		const set = { match: 'all' as const, rules: [{ field: 'subscribed', op: 'no' }] };
		await expect(evaluateRules(failing, a, set)).rejects.toThrow('D1 read failed (test)');
		await expect(contactsMatchingRules(failing, set, [a])).rejects.toThrow('D1 read failed (test)');
		// Healthy: unchanged.
		expect((await evaluateRules(db, a, set)).pass).toBe(false);
		expect(await contactsMatchingRules(db, { match: 'all', rules: [{ field: 'subscribed', op: 'yes' }] }, [a])).toEqual([a]);
	});
});

describe('#886 14: contact conditions run one statement per rule', () => {
	it('two large segments never pass the 100 bound value limit together', async () => {
		const a = await contact('a@big.example', { k1: 'x', j1: 'y' });
		const b = await contact('b@big.example', { k1: 'x' });
		const big = (prefix: string, v: string) => ({ match: 'any', rules: Array.from({ length: 30 }, (_, i) => ({ field: 'field', op: 'eq', value: v, value2: `${prefix}${i + 1}` })) });
		const s1 = await segment(big('k', 'x'));
		const s2 = await segment(big('j', 'y'));
		// D1 refuses a statement with more than 100 bound values; the test database does not.
		const strict = new Proxy(db, {
			get(target, prop) {
				if (prop === 'prepare') {
					return (sql: string) => {
						const stmt = target.prepare(sql);
						const bind = stmt.bind.bind(stmt);
						(stmt as unknown as { bind: (...args: unknown[]) => D1PreparedStatement }).bind = (...args: unknown[]) => {
							if (args.length > 100) throw new Error('too many SQL variables');
							return bind(...args);
						};
						return stmt;
					};
				}
				const v = Reflect.get(target, prop);
				return typeof v === 'function' ? v.bind(target) : v;
			}
		}) as D1Database;
		const set = { match: 'all' as const, rules: [{ field: 'list', op: 'in', value: String(s1) }, { field: 'list', op: 'in', value: String(s2) }] };
		expect(await contactsMatchingRules(strict, set, [a, b])).toEqual([a]);
	});
});

describe('#886 15: a deleted mark that is not text pauses automations and freezes scoring (#878)', () => {
	it('kept when rules are read, dead and unknown for "not" rules, frozen in scoring', async () => {
		const a = await contact('a@mark.example');
		const stored = JSON.stringify({ match: 'all', rules: [{ field: 'tag', op: 'not', value: 'Gone', invalid: true }] });
		const set = parseGateRules(stored, { keepUnreadable: true })!;
		expect(set.rules[0].invalid).toBe(INVALID_NOT_TEXT);
		const health = await loadRuleHealth(db);
		expect(health.ruleUnknown(set.rules[0])).toBe(true);
		expect(await contactsMatchingRules(db, set, [a])).toEqual([]);
		expect(conditionFrozen(stored, health)).toBe(true);
		// A rule without a mark: unchanged.
		const fine = JSON.stringify({ match: 'all', rules: [{ field: 'tag', op: 'not', value: 'Gone' }] });
		expect(conditionFrozen(fine, health)).toBe(false);
		expect(await contactsMatchingRules(db, parseGateRules(fine, { keepUnreadable: true })!, [a])).toEqual([a]);
	});
});

// ── Review fixes ─────────────────────────────────────────────────────────────────────────────

const step = (aid: number) =>
	db
		.prepare("INSERT INTO automation_steps (automation_id, position, type, tag_action, tag_name, subject, body_md, from_email, delay_before_seconds) VALUES (?, 0, 'tag', 'add', 'x', '', '', '', 3600)")
		.bind(aid)
		.run();
async function flow(name: string, trigger: { type: string; config?: unknown; list?: number; metric?: [string, string, number] }, entry: unknown = null): Promise<number> {
	const aid = await idOf("INSERT INTO automations (name, status, trigger_type, reentry, entry_rules) VALUES (?, 'active', ?, 'multiple', ?) RETURNING id", name, trigger.type, entry ? JSON.stringify(entry) : null);
	await db
		.prepare('INSERT INTO automation_triggers (automation_id, position, trigger_type, trigger_config, trigger_list_id, trigger_metric, trigger_direction, trigger_threshold) VALUES (?, 0, ?, ?, ?, ?, ?, ?)')
		.bind(aid, trigger.type, trigger.config ? JSON.stringify(trigger.config) : null, trigger.list ?? null, trigger.metric?.[0] ?? null, trigger.metric?.[1] ?? null, trigger.metric?.[2] ?? null)
		.run();
	await step(aid);
	return aid;
}
const col = async (sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).raw<[unknown]>()).map((r) => r[0]);
const started = (aid: number) => col('SELECT contact_id FROM automation_enrollments WHERE automation_id = ? ORDER BY contact_id', aid);
const pending = (aid: number) => col('SELECT contact_id FROM automation_pending_triggers WHERE automation_id = ? ORDER BY contact_id', aid);
/** Inserting a pass of this automation fails while `run` runs. */
async function failingInserts<T>(aid: number, run: () => Promise<T>): Promise<T> {
	await db.prepare(`CREATE TRIGGER fail_886 BEFORE INSERT ON automation_enrollments WHEN NEW.automation_id = ${aid} BEGIN SELECT RAISE(ABORT, 'insert failed (test)'); END`).run();
	try {
		return await run();
	} finally {
		await db.prepare('DROP TRIGGER fail_886').run();
	}
}
/** The database, with every read of contact conditions that covers one of `bad` failing. `reads`
 *  counts those reads. */
function unreadable(bad: number[], reads = { n: 0 }): D1Database {
	const args = new WeakMap<object, unknown[]>();
	return new Proxy(db, {
		get(target, prop) {
			if (prop === 'prepare') {
				return (sql: string) => {
					const stmt = target.prepare(sql);
					if (!sql.startsWith('SELECT c.id FROM contacts c WHERE c.id IN (SELECT value FROM json_each(?)) AND')) return stmt;
					return { bind: (...a: unknown[]) => { const b = stmt.bind(...a); args.set(b, a); return b; } };
				};
			}
			if (prop === 'batch') {
				return async (stmts: D1PreparedStatement[]) => {
					const asked = stmts.map((x) => args.get(x)).filter((a): a is unknown[] => !!a);
					if (asked.length) reads.n++;
					if (asked.some((a) => (JSON.parse(String(a[0])) as number[]).some((id) => bad.includes(id)))) throw new Error('D1 read failed (test)');
					return target.batch(stmts);
				};
			}
			const v = Reflect.get(target, prop);
			return typeof v === 'function' ? v.bind(target) : v;
		}
	}) as D1Database;
}
const HAS_PLAN = { match: 'all', rules: [{ field: 'field', op: 'exists', value2: 'plan' }] };
const bandRule = (sid: number, op: string, value: string) => ({ match: 'all', rules: [{ field: 'score_band', op, value, value2: String(sid) }] });
const bandsOf = async (sid: number) => (await one<{ bands: string | null }>('SELECT bands FROM score_defs WHERE id = ?', sid)).bands;

/** The score page: open it, change the rows, save. */
async function openPage(sid: number) {
	const loaded = await bandsOf(sid);
	return { loaded, rows: bandRows(loaded) };
}
async function savePage(sid: number, page: { loaded: string | null; rows: BandRow[] }) {
	const fd = new FormData();
	for (const [k, v] of Object.entries({ name: 'Lead', status: 'active', decay_mode: 'expire', bands: bandsPayload(page.rows), bands_loaded: page.loaded ?? '' })) fd.append(k, v);
	return (await (scorePage.actions as any).save({
		platform: { env },
		params: { id: String(sid) },
		url: new URL(`https://app.test/settings/scoring/${sid}`),
		locals: { user: { id: 1, role: 'admin' } },
		request: new Request('https://app.test/x', { method: 'POST', body: fd })
	})) as { done?: string; status?: number; data?: { error: string } };
}

describe('#886 review: a band rename moves nobody and starts nothing', () => {
	it('a swap keeps every contact in their band, in rules, views, starts and recorded changes', async () => {
		const sid = await score('Lead', [{ label: 'Hot', min: 50 }, { label: 'Warm', min: 20 }]);
		const [a, b, c] = [await contact('a@swap.example'), await contact('b@swap.example'), await contact('c@swap.example')];
		for (const [id, points] of [[a, 60], [b, 30]] as const)
			await db.prepare("INSERT INTO score_points (contact_id, score_id, points, source_type, source_id, earned_at) VALUES (?, ?, ?, 'manual', ?, ?)").bind(id, sid, points, `m${id}`, NOW.toISOString()).run();
		await scoreOf(a, sid, 60, 'Hot');
		await scoreOf(b, sid, 30, 'Warm');
		await scoreOf(c, sid, 0, null);
		const isHot = await segment(bandRule(sid, 'is', 'Hot'));
		const notHot = await segment(bandRule(sid, 'not', 'Hot'));
		const entersHot = await flow('Enters hot', { type: 'score_changed', config: { score_id: sid, mode: 'enters_band', band: 'Hot' } });
		const entersWarm = await flow('Enters warm', { type: 'score_changed', config: { score_id: sid, mode: 'enters_band', band: 'Warm' } });
		// b's move into Warm was recorded and not read yet.
		await db.prepare("INSERT INTO score_change_events (contact_id, score_id, old_value, new_value, old_band, new_band, created_at) VALUES (?, ?, 0, 30, NULL, 'Warm', ?)").bind(b, sid, NOW.toISOString()).run();

		const page = await openPage(sid);
		page.rows[0].label = 'Warm';
		page.rows[1].label = 'Hot';
		expect(await savePage(sid, page)).toEqual({ done: 'Saved.' });

		// Before any recompute: the same people, under the new labels.
		expect((await storedRules(isHot)).rules[0].value).toBe('Warm');
		expect(await members(await storedRules(isHot))).toEqual([a]);
		expect(await members(await storedRules(notHot))).toEqual([b, c]);
		expect(await col('SELECT band FROM contact_scores WHERE score_id = ? ORDER BY contact_id', sid)).toEqual(['Warm', 'Hot', null]);
		expect(await one('SELECT old_band, new_band FROM score_change_events')).toEqual({ old_band: null, new_band: 'Hot' });

		// The recompute sees no change; only b's own earlier move starts its automation.
		await computePairs(db, [[a, sid], [b, sid], [c, sid]], NOW);
		expect(await col('SELECT contact_id FROM score_change_events')).toEqual([b]);
		await processScoreTriggers(db, NOW);
		expect(await started(entersHot)).toEqual([]);
		expect(await started(entersWarm)).toEqual([b]);
		expect(await col('SELECT band FROM contact_scores WHERE score_id = ? ORDER BY contact_id', sid)).toEqual(['Warm', 'Hot', null]);
	});

	it('a second save and a second rename from the reloaded page work; an outdated page is refused', async () => {
		const sid = await score('Lead', [{ label: 'Hot', min: 50 }]);
		const a = await contact('a@twice.example');
		await scoreOf(a, sid, 60, 'Hot');
		const seg = await segment(bandRule(sid, 'is', 'Hot'));
		const stale = await openPage(sid);
		for (const label of ['Warmest', 'Warmest', 'Top']) {
			const page = await openPage(sid);
			expect(page.rows[0].from).toBe(page.rows[0].label);
			page.rows[0].label = label;
			expect(await savePage(sid, page)).toEqual({ done: 'Saved.' });
			expect((await storedRules(seg)).rules[0]).toEqual({ field: 'score_band', op: 'is', value: label, value2: String(sid) });
			expect(await members(await storedRules(seg))).toEqual([a]);
		}
		stale.rows[0].label = 'Late';
		const refused = await savePage(sid, stale);
		expect(refused.status).toBe(409);
		expect(refused.data?.error).toBe(BANDS_OUT_OF_DATE);
		expect(parseBands(await bandsOf(sid))[0].label).toBe('Top');
		// The page reads the rows again after every save.
		expect(scorePageSource).toContain("if (result.type === 'success' || result.type === 'redirect') reloadBands();");
	});

	it('a removed band whose label a renamed band takes is removed, not renamed', async () => {
		const sid = await score('Lead', [{ label: 'Hot', min: 50 }, { label: 'Warm', min: 20 }]);
		const [a, b] = [await contact('a@reuse.example'), await contact('b@reuse.example')];
		await scoreOf(a, sid, 60, 'Hot');
		await scoreOf(b, sid, 30, 'Warm');
		const [isHot, isWarm] = [await segment(bandRule(sid, 'is', 'Hot')), await segment(bandRule(sid, 'is', 'Warm'))];
		const entersHot = await flow('Enters hot', { type: 'score_changed', config: { score_id: sid, mode: 'enters_band', band: 'Hot' } });
		const page = await openPage(sid);
		page.rows = [{ ...page.rows[1], label: 'Hot' }];
		expect(await savePage(sid, page)).toEqual({ done: 'Saved.' });
		expect((await storedRules(isHot)).rules[0]).toMatchObject({ value: 'Hot', invalid: DELETED_BAND });
		expect((await storedRules(isWarm)).rules[0]).toEqual({ field: 'score_band', op: 'is', value: 'Hot', value2: String(sid) });
		const cfg = JSON.parse((await one<{ trigger_config: string }>('SELECT trigger_config FROM automation_triggers WHERE automation_id = ?', entersHot)).trigger_config);
		expect(cfg.band).toBe('(deleted) Hot');
	});
});

describe('#886 review: stored values that worked keep working', () => {
	it('whole numbers however written; a huge count matches nobody; too long is refused on save', async () => {
		const a = await contact('a@forms.example');
		await db.prepare("INSERT INTO events (contact_id, type, recorded_at) VALUES (?, 'click', datetime('now', '-2 days'))").bind(a).run();
		for (const value of ['30.0', '+30', '3e1', ' 30 ']) expect(await members({ match: 'all', rules: [{ field: 'clicked', op: 'in', value }] }), value).toEqual([a]);
		await contact('b@forms.example');
		for (const r of [
			{ field: 'clicked', op: 'not', value: '99999999999' },
			{ field: 'created', op: 'within', value: '99999999999' },
			{ field: 'last_open_within_days', op: 'not', value: '99999999999' },
			{ field: 'visited', op: 'not', value: '/x', value2: '99999999999' }
		])
			expect(await members({ match: 'all', rules: [r] }), r.field).toEqual([]);
		const long = checkSegmentRules(JSON.stringify({ match: 'all', rules: [{ field: 'clicked', op: 'in', value: '40000' }] }));
		expect(long).toMatchObject({ ok: false });
		expect(await members({ match: 'all', rules: [{ field: 'clicked', op: 'in', value: '40000' }] })).toEqual([a]);
	});

	it('dates: the healthy forms compare as before, the others as the moment they name', async () => {
		const at = (email: string, created: string) => idOf('INSERT INTO contacts (email, subscribed, created_at) VALUES (?, 1, ?) RETURNING id', email, created);
		const early = await at('early@date.example', '2026-01-15 09:00:00');
		const late = await at('late@date.example', '2026-01-15 12:00:00');
		const after = (value: string) => members({ match: 'all', rules: [{ field: 'created', op: 'after', value }] });
		expect(ruleDateText('2026-01-15')).toBe('2026-01-15');
		expect(ruleDateText('2026-01-15 10:00')).toBe('2026-01-15 10:00');
		expect(await after('2026-01-15')).toEqual([early, late]);
		for (const v of ['2026-01-15 10:00', '2026-01-15T10:00:00Z', '2026-01-15T10:00:00.000Z', '2026-01-15T12:00:00+02:00', '2026-1-15 10:00', '2026-01-15T05:00-0500']) expect(await after(v), v).toEqual([late]);
		expect(await after('2026-1-5')).toEqual([early, late]);
		for (const v of ['2026-02-30T10:00:00Z', '2026-01-15T25:00', '2026-13', '15/01/2026']) expect(ruleDateText(v), v).toBeNull();
	});

	it('"2.5" days, "2026" and "2026-01" read as on main, and are refused on a new save', async () => {
		const at = (email: string, sql: string) => idOf(`INSERT INTO contacts (email, subscribed, created_at) VALUES (?, 1, ${sql}) RETURNING id`, email);
		const old = await at('old@main.example', "'2025-12-31 10:00:00'");
		const jan = await at('jan@main.example', "'2026-01-10 10:00:00'");
		await db.batch([
			db.prepare("INSERT INTO events (contact_id, type, recorded_at) VALUES (?, 'click', datetime('now', '-54 hours'))").bind(old),
			db.prepare("INSERT INTO events (contact_id, type, recorded_at) VALUES (?, 'click', datetime('now', '-40 hours'))").bind(jan)
		]);
		const created = (op: string, value: string) => members({ match: 'all', rules: [{ field: 'created', op, value }] });
		expect(await members({ match: 'all', rules: [{ field: 'clicked', op: 'in', value: '2.5' }] })).toEqual([jan]); // 2 days
		expect(await created('before', '2026')).toEqual([old]);
		expect(await created('after', '2026')).toEqual([jan]);
		expect(await created('after', '2026-01')).toEqual([jan]);
		const seg = await segment({ match: 'all', rules: [{ field: 'created', op: 'after', value: '2026' }, { field: 'clicked', op: 'in', value: '2.5' }] });
		expect((await loadRuleHealth(db)).brokenSegments.has(seg)).toBe(false);
		const refusal = (rule: { field: string; op: string; value: string }) => {
			const check = checkSegmentRules(JSON.stringify({ match: 'all', rules: [rule] }));
			return [check.ok ? null : check.error, ruleSetProblem({ match: 'all', rules: [rule] }), ruleSetProblem({ match: 'all', rules: [rule] }, { stored: true })];
		};
		const [segDays, setDays, storedDays] = refusal({ field: 'clicked', op: 'in', value: '2.5' });
		expect(segDays).toContain('a whole number of days, 1 or more');
		expect(setDays).toContain('a whole number of days, 1 or more');
		expect(storedDays).toBeNull();
		for (const value of ['2026', '2026-01']) {
			const [segDate, setDate, storedDate] = refusal({ field: 'created', op: 'after', value });
			expect(segDate).toContain('a full date (YYYY-MM-DD)');
			expect(setDate).toContain('a full date (YYYY-MM-DD)');
			expect(storedDate).toBeNull();
		}
	});

	it('custom fields that can not be read fail no query: neither "exists" nor "is empty"', async () => {
		const plan = await contact('plan@meta.example', { plan: 'pro' });
		const none = await contact('none@meta.example');
		await idOf("INSERT INTO contacts (email, subscribed, meta) VALUES ('bad@meta.example', 1, '{bad') RETURNING id");
		expect(await members({ match: 'all', rules: [{ field: 'field', op: 'exists', value2: 'plan' }] })).toEqual([plan]);
		expect(await members({ match: 'all', rules: [{ field: 'field', op: 'missing', value2: 'plan' }] })).toEqual([none]);
	});

	it('numbers: JSON numbers and exponents are numbers, text is not', async () => {
		const ids: number[] = [];
		for (const n of ['1e3', 1000, 1000.0, ' 1000 ', '+1000', '1000.00']) ids.push(await contact(`n${++seq}@num.example`, { n }));
		const big = await contact('big@num.example', { n: '12345678901234567890' });
		for (const n of ['n/a', '', '-', '1,000', '1000 USD', '0x3E8', '1e', [1000], { a: 1 }]) await contact(`t${++seq}@num.example`, { n });
		const rule = (op: string, value: string): SegmentRules => ({ match: 'all', rules: [{ field: 'field', op, value, value2: 'n' }] });
		expect(await members(rule('eq', '1000'))).toEqual(ids);
		expect(await members(rule('gt', '1000'))).toEqual([big]);
		expect(await members(rule('lt', '5000'))).toEqual(ids);
	});

	it('a field condition binds two values; 30 conditions stay under 100', () => {
		expect(compileRule({ field: 'field', op: 'eq', value: '1', value2: 'vip' })!.binds).toEqual(['vip', 1]);
		for (const r of [
			{ field: 'field', op: 'ne', value: 'yes', value2: 'vip' },
			{ field: 'score_band', op: 'not', value: 'Hot', value2: '1' }
		]) {
			expect(compileRule(r)!.binds.length).toBeLessThanOrEqual(3);
			expect(compileSegment({ match: 'all', rules: Array.from({ length: 30 }, () => r) }).binds.length).toBeLessThan(100);
		}
	});

	it('stored sets of more than 10 read as before', () => {
		const eleven = JSON.stringify({ match: 'all', rules: Array.from({ length: 11 }, () => ({ field: 'subscribed', op: 'yes' })) });
		expect(parseGateRules(eleven)!.rules).toHaveLength(10);
		expect(parseWait(JSON.stringify({ mode: 'rules', rules: JSON.parse(eleven) }))!.rules!.rules).toHaveLength(10);
	});

	it('scoring freezes on an unfinished day count or date', async () => {
		const health = await loadRuleHealth(db);
		const frozen = (rule: unknown) => conditionFrozen(JSON.stringify({ match: 'all', rules: [rule] }), health);
		expect(frozen({ field: 'clicked', op: 'in', value: '' })).toBe(true);
		expect(frozen({ field: 'created', op: 'after', value: 'soon' })).toBe(true);
		expect(frozen({ field: 'clicked', op: 'in', value: '30.0' })).toBe(false);
		expect(frozen({ field: 'created', op: 'after', value: '2026-01-15T10:00Z' })).toBe(false);
	});
});

describe('#886 review: one failing automation never stops or loses the others', () => {
	it('score changes: its starts are kept, the other automation starts, nobody twice', async () => {
		const sid = await score('Lead', []);
		const a = await contact('a@iso.example');
		const config = { score_id: sid, mode: 'any_change' };
		const bad = await flow('Bad', { type: 'score_changed', config });
		const good = await flow('Good', { type: 'score_changed', config });
		await db.prepare('INSERT INTO score_change_events (contact_id, score_id, old_value, new_value, created_at) VALUES (?, ?, 0, 5, ?)').bind(a, sid, NOW.toISOString()).run();
		const r = await failingInserts(bad, () => processScoreTriggers(db, NOW));
		expect(r).toMatchObject({ enrolled: 1, pending: 1 });
		expect([await started(bad), await pending(bad), await started(good), await pending(good)]).toEqual([[], [a], [a], []]);
		await processScoreTriggers(db, NOW);
		expect(await started(good)).toEqual([a]);
	});

	it('rule-based segments: the same', async () => {
		const seg = await segment({ match: 'all', rules: [{ field: 'source', op: 'is', value: 'vip' }] });
		const bad = await flow('Bad', { type: 'list_added', list: seg });
		const good = await flow('Good', { type: 'list_added', list: seg });
		await processSegmentTriggers(db, NOW);
		const a = await contact('a@seg.example');
		await db.prepare("UPDATE contacts SET source = 'vip' WHERE id = ?").bind(a).run();
		await failingInserts(bad, () => processSegmentTriggers(db, NOW));
		await processSegmentTriggers(db, NOW);
		expect([await started(bad), await pending(bad), await started(good), await pending(good)]).toEqual([[], [a], [a], []]);
	});

	it('company metrics: the same', async () => {
		const co = await idOf("INSERT INTO companies (name) VALUES ('Acme') RETURNING id");
		const a = await idOf("INSERT INTO contacts (email, subscribed, company_id) VALUES ('a@metric.example', 1, ?) RETURNING id", co);
		await db.prepare('INSERT INTO company_metrics (company_id, issues_open) VALUES (?, 1)').bind(co).run();
		const bad = await flow('Bad', { type: 'company_metric', metric: ['issues_open', 'above', 5] });
		const good = await flow('Good', { type: 'company_metric', metric: ['issues_open', 'above', 5] });
		await evaluateMetricCrossings(db);
		await db.prepare('UPDATE company_metrics SET issues_open = 9 WHERE company_id = ?').bind(co).run();
		await failingInserts(bad, () => evaluateMetricCrossings(db));
		await evaluateMetricCrossings(db);
		expect([await started(bad), await pending(bad), await started(good), await pending(good)]).toEqual([[], [a], [a], []]);
	});

	it('the enroll queue keeps a failing job and runs the next one', async () => {
		const l = await list('Everyone');
		const a = await contact('a@queue.example');
		await join(l, a);
		const [bad, good] = [await flow('Bad', { type: 'manual' }), await flow('Good', { type: 'manual' })];
		const jobs = [bad, good].map((automation_id) => ({ automation_id, list_id: l, after_id: 0 }));
		await db.prepare("INSERT OR REPLACE INTO app_state (key, value) VALUES ('automation_enroll_queue', ?)").bind(JSON.stringify(jobs)).run();
		const r = await failingInserts(bad, () => processEnrollQueue(db));
		expect(r).toMatchObject({ jobs: 2, enrolled: 1, remaining: 1 });
		expect(await started(good)).toEqual([a]);
		expect(await processEnrollQueue(db)).toMatchObject({ enrolled: 1, remaining: 0 });
		expect(await started(bad)).toEqual([a]);
	});
});

describe('#886 review: the enroll queue and the score recompute', () => {
	it('a failing first read keeps its job and runs the others', async () => {
		const l = await list('Everyone');
		const a = await contact('a@queue2.example');
		await join(l, a);
		const [bad, good] = [await flow('Bad', { type: 'manual' }), await flow('Good', { type: 'manual' })];
		const jobs = [bad, good].map((automation_id) => ({ automation_id, list_id: l, after_id: 0 }));
		await db.prepare("INSERT OR REPLACE INTO app_state (key, value) VALUES ('automation_enroll_queue', ?)").bind(JSON.stringify(jobs)).run();
		let failed = 0;
		const first = new Proxy(db, {
			get(target, prop) {
				if (prop === 'prepare')
					return (sql: string) => {
						if (sql.includes('MAX(id)') && sql.includes('automation_enrollments') && !failed++) throw new Error('D1 read failed (test)');
						return target.prepare(sql);
					};
				const v = Reflect.get(target, prop);
				return typeof v === 'function' ? v.bind(target) : v;
			}
		}) as D1Database;
		expect(await processEnrollQueue(first)).toMatchObject({ jobs: 2, enrolled: 1, remaining: 1 });
		expect([await started(bad), await started(good)]).toEqual([[], [a]]);
		expect(await processEnrollQueue(db)).toMatchObject({ enrolled: 1, remaining: 0 });
		expect(await started(bad)).toEqual([a]);
	});

	it('a recompute that read the old bands writes nothing; the next one sees no band change', async () => {
		const sid = await score('Lead', [{ label: 'Hot', min: 50 }]);
		const a = await contact('a@race.example');
		await db.prepare("INSERT INTO score_points (contact_id, score_id, points, source_type, source_id, earned_at) VALUES (?, ?, 60, 'manual', 'm1', ?)").bind(a, sid, NOW.toISOString()).run();
		await scoreOf(a, sid, 60, 'Hot');
		const aid = await flow('Enters', { type: 'score_changed', config: { score_id: sid, mode: 'enters_band', band: 'Hot' } });
		// The rename is saved after the recompute read the bands and before it writes.
		let renamed = false;
		const racing = new Proxy(db, {
			get(target, prop) {
				if (prop === 'batch')
					return async (stmts: D1PreparedStatement[]) => {
						if (!renamed) {
							renamed = true;
							const page = await openPage(sid);
							page.rows[0].label = 'Top';
							expect(await savePage(sid, page)).toEqual({ done: 'Saved.' });
						}
						return target.batch(stmts);
					};
				const v = Reflect.get(target, prop);
				return typeof v === 'function' ? v.bind(target) : v;
			}
		}) as D1Database;
		await computePairs(racing, [[a, sid]], NOW);
		expect(renamed).toBe(true);
		expect(await one('SELECT band, dirty FROM contact_scores WHERE contact_id = ?', a)).toEqual({ band: 'Top', dirty: 1 });
		await computePairs(db, [[a, sid]], NOW);
		expect(await one('SELECT band, dirty FROM contact_scores WHERE contact_id = ?', a)).toEqual({ band: 'Top', dirty: 0 });
		expect(await col('SELECT id FROM score_change_events')).toEqual([]);
		await processScoreTriggers(db, NOW);
		expect(await started(aid)).toEqual([]);
	});

	it('a rename with a new threshold: only the people the threshold moves count as moving', async () => {
		const sid = await score('Lead', [{ label: 'Hot', min: 50 }]);
		const [stays, enters] = [await contact('stays@min.example'), await contact('enters@min.example')];
		for (const [id, points] of [[stays, 60], [enters, 45]] as const)
			await db.prepare("INSERT INTO score_points (contact_id, score_id, points, source_type, source_id, earned_at) VALUES (?, ?, ?, 'manual', ?, ?)").bind(id, sid, points, `m${id}`, NOW.toISOString()).run();
		await scoreOf(stays, sid, 60, 'Hot');
		await scoreOf(enters, sid, 45, null);
		const aid = await flow('Enters', { type: 'score_changed', config: { score_id: sid, mode: 'enters_band', band: 'Hot' } });
		const page = await openPage(sid);
		page.rows[0].label = 'Top';
		page.rows[0].min = '40';
		expect(await savePage(sid, page)).toEqual({ done: 'Saved.' });
		await computePairs(db, [[stays, sid], [enters, sid]], NOW);
		await processScoreTriggers(db, NOW);
		expect(await started(aid)).toEqual([enters]);
	});
});

describe('#886 review: a contact whose read failed is not a lost start', () => {
	it('kept as a pending start; the readable ones start; reading stops after a few failures in a row', async () => {
		const ok = await contact('ok@read.example', { plan: 'pro' });
		const no = await contact('no@read.example', {});
		const bad = await contact('bad@read.example', { plan: 'pro' });
		const flaky = unreadable([bad]);
		expect(await contactsMatchingRulesDetail(flaky, HAS_PLAN as any, [ok, bad, no])).toMatchObject({ matched: [ok], undecided: [bad] });
		const aid = await flow('Reads', { type: 'form_submitted' }, HAS_PLAN);
		const r = await enroll(flaky, aid, [ok, bad, no], { now: NOW, trigger: { id: 1, type: 'form_submitted' } });
		expect(r).toMatchObject({ enrolled: 1, undecided: [bad] });
		expect([await started(aid), await pending(aid)]).toEqual([[ok], [bad]]);
		// Three in a row: the rest are not tried.
		const more = [bad, await contact('b2@read.example'), await contact('b3@read.example'), ok];
		expect(await contactsMatchingRulesDetail(unreadable(more.slice(0, 3)), HAS_PLAN as any, more)).toMatchObject({ matched: [], undecided: more });
		// One bad contact among 500 costs a few reads (halves), not 500.
		const ids = [...Array.from({ length: 498 }, (_, i) => 900_000 + i), bad, ok];
		const reads = { n: 0 };
		expect(await contactsMatchingRulesDetail(unreadable([bad], reads), HAS_PLAN as any, ids)).toMatchObject({ matched: [ok], undecided: [bad] });
		expect(reads.n).toBeLessThan(25);
	});

	const enrollPending = async (d1: D1Database, aid: number, confirm = true) => {
		const fd = new FormData();
		if (confirm) fd.append('confirm', '1');
		return (await (automationPage.actions as any).enrollPending({
			platform: { env: { ...(env as any), DB: d1 } },
			params: { id: String(aid) },
			locals: { user: { id: 1, role: 'admin' } },
			request: new Request('https://app.test/automations/x', { method: 'POST', body: fd })
		})) as any;
	};

	it('Enroll pending: a contact who still can not be read stays listed; a failed read is a plain message', async () => {
		const [ok, bad] = [await contact('ok@pend.example', { plan: 'pro' }), await contact('bad@pend.example', { plan: 'pro' })];
		const aid = await flow('Pending', { type: 'form_submitted' }, HAS_PLAN);
		const trig = await idOf('SELECT id FROM automation_triggers WHERE automation_id = ?', aid);
		await recordPendingTriggers(db, aid, [ok, bad], 'form_submitted', trig);
		expect(await enrollPending(unreadable([bad]), aid)).toMatchObject({ enrolled: 1, skipped: 0, pendingUnread: 1 });
		expect([await started(aid), await pending(aid)]).toEqual([[ok], [bad]]);
		// Only the unreadable one left: still listed, nothing lost; the count says it can't be read.
		expect(await enrollPending(unreadable([bad]), aid)).toMatchObject({ enrolled: 0, pendingUnread: 1 });
		const preview = await enrollPending(unreadable([bad]), aid, false);
		expect(preview.status).toBe(503);
		expect(preview.data.error).toContain('still listed here');
		expect(await pending(aid)).toEqual([bad]);
		expect(await enrollPending(db, aid)).toMatchObject({ enrolled: 1 });
		expect([await started(aid), await pending(aid)]).toEqual([[ok, bad], []]);
	});

	it('Enroll pending: a start that fails is a plain message and nobody is lost', async () => {
		const a = await contact('a@pendfail.example');
		const aid = await flow('Pending', { type: 'form_submitted' });
		await recordPendingTriggers(db, aid, [a], 'form_submitted', null);
		const r = await failingInserts(aid, () => enrollPending(db, aid));
		expect(r.status).toBe(503);
		expect(await pending(aid)).toEqual([a]);
	});

	it('a pending contact who starts another way leaves the list (every time, and restart)', async () => {
		const [a, b] = [await contact('a@live.example'), await contact('b@live.example')];
		for (const reentry of ['multiple', 'restart']) {
			const aid = await flow(`Live ${reentry}`, { type: 'form_submitted' });
			await db.prepare('UPDATE automations SET reentry = ?, restart_window_seconds = 3600 WHERE id = ?').bind(reentry, aid).run();
			const trig = await idOf('SELECT id FROM automation_triggers WHERE automation_id = ?', aid);
			if (reentry === 'restart')
				await db.prepare("INSERT INTO automation_enrollments (automation_id, contact_id, status, enrolled_at) VALUES (?, ?, 'active', '2026-12-20 10:00:00')").bind(aid, a).run();
			await recordPendingTriggers(db, aid, [a, b], 'form_submitted', trig);
			expect(await enroll(db, aid, [a], { now: NOW, trigger: { id: trig, type: 'form_submitted' } }), reentry).toMatchObject({ enrolled: 1 });
			expect(await pending(aid), reentry).toEqual([b]);
		}
	});

	it('a wait that reads well again starts counting read errors from zero', async () => {
		const aid = await idOf("INSERT INTO automations (name, status) VALUES ('Waits', 'active') RETURNING id");
		const sid = await idOf(
			"INSERT INTO automation_steps (automation_id, position, type, wait_config, subject, body_md, from_email) VALUES (?, 0, 'wait', ?, '', '', '') RETURNING id",
			aid,
			JSON.stringify({ mode: 'rules', rules: { match: 'all', rules: [{ field: 'subscribed', op: 'no' }] } })
		);
		const a = await contact('a@wait.example');
		const pass = await idOf(
			"INSERT INTO automation_enrollments (automation_id, contact_id, current_step_id, status, attempts, next_run_at) VALUES (?, ?, ?, 'active', 4, '2026-12-24 11:00:00') RETURNING id",
			aid,
			a,
			sid
		);
		await tick(db, { serverToken: 'x' } as any, { now: NOW });
		expect(await one('SELECT status, attempts FROM automation_enrollments WHERE id = ?', pass)).toEqual({ status: 'active', attempts: 0 });
	});
});

describe('#886 review: retention, editors', () => {
	it('"any form" counts published forms and forms with submissions; a stored window never blocks a resume', async () => {
		await idOf("INSERT INTO forms (name, slug, spec, retention_days, status) VALUES ('Draft', 'draft', '{}', 7, 'draft') RETURNING id");
		expect((await loadRuleRetention(db, NOW)).anyForm).toBeNull();
		await idOf("INSERT INTO forms (name, slug, spec, retention_days, status) VALUES ('Live', 'live', '{}', 90, 'published') RETURNING id");
		expect((await loadRuleRetention(db, NOW)).anyForm).toBe(90);
		const set = { match: 'all' as const, rules: [{ field: 'form_submitted', op: 'no', value: '', value2: '120' }] };
		expect(await conditionRulesProblem(db, 1, set)).toContain('Use 90 days or fewer.');
		expect(await conditionRulesProblem(db, 1, set, { stored: true })).toBeNull();
	});

	it('Create report is refused, with the filter named, when a report can not use it', async () => {
		const actionsFor = async (query: string) => {
			const url = new URL(`https://app.test/contacts?${query}`);
			const page = (await contactsLoad({ platform: { env }, params: {}, url, locals: { user: { id: 1, role: 'admin' } }, cookies: { get: () => undefined }, request: new Request(url), depends: () => {}, setHeaders: () => {} } as any)) as any;
			return page.overviewActions as { reportHref: string | null; reportBlocked: string | null };
		};
		expect((await actionsFor('source=web')).reportHref).toContain('/reports/new?spec=');
		const search = await actionsFor('source=web&q=anna');
		expect(search).toMatchObject({ reportHref: null, reportBlocked: "A report can't use these filters: search. Remove them to create a report." });
		expect((await actionsFor('source=web&form=any')).reportBlocked).toBe("A report can't use these filters: form. Remove them to create a report.");
		const sid = await score('Lead', []);
		expect((await actionsFor(`score=${sid}:gte:50`)).reportHref).toBeNull();
	});

	it('the form condition editor says what was deleted, and a new pick or comparison clears the mark', () => {
		expect(formRuleEditorSource).toContain("'Deleted tag'");
		expect(formRuleEditorSource).toContain("'Deleted list'");
		expect(formRuleEditorSource).toContain('update(i, { value, invalid: undefined })');
		expect(formRuleEditorSource).toContain("update(i, { op, value: op === 'in' ? [] : '', invalid: undefined })");
		// With the mark goes what the condition named: "does not have" a deleted tag never matches everyone.
		expect(ruleBuilderSource).toContain("{ op, invalid: undefined, value: ''");
		expect(scoreRuleFormSource).toContain('{retention}');
	});
});
