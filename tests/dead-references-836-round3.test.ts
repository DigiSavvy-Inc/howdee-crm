// #836 third review: exit goals on missing targets block activation, legacy tag gates and topic
// rules are traced and marked, Rebuild keeps frozen points, a pause racing a tick never sends, the
// paused pass is due at once on resume, starts found by an undecidable entry rule wait as pending.
// (Second review:) positive dead references are plain false; negative ones and broken segments
// pause the automation (no per-pass holds); hand-picked conversion of a broken segment is refused;
// dead scoring conditions are frozen; raw cleanups, merges and topic deletes can't drop an
// exclusion or an opt-out; stages are a reference kind; a pruned company group is empty, not
// deleted; the /lists/[id] "not in" filter fails closed.
// Real D1 rows; every match is asserted by exact ids. The only provider is the stubbed Postmark
// batch endpoint, and every test asserts it was never called.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { isRedirect } from '@sveltejs/kit';
import { compileSegment, parseRules, type SegmentRules } from '../src/lib/server/segment-query';
import { contactsMatchingRules, evaluateRules } from '../src/lib/server/condition-eval';
import { contactsWhere, parseContactsFilter, resolveContactsFilter } from '../src/lib/server/contacts-query';
import { deleteGroups, planGroupDelete } from '../src/lib/server/groups-bulk';
import { deleteScoreWithRules } from '../src/lib/server/score-delete';
import { createScore } from '../src/lib/server/scoring/store';
import { addScorePoints } from '../src/lib/server/scoring/contact';
import { validateScore } from '../src/lib/scoring';
import { audienceProblem, AUDIENCE_DEAD_MESSAGE, CONDITION_DEAD_REF, loadRuleHealth, DeadAudienceError } from '../src/lib/server/rule-health';
import { recipientsForAudience, writeAudience } from '../src/lib/server/campaign-audience';
import { processScheduledCampaigns } from '../src/lib/server/scheduled';
import { scheduleDraft } from '../src/lib/server/campaign-schedule-api';
import { enroll, tick } from '../src/lib/server/automations';
import { processSegmentTriggers } from '../src/lib/server/segment-trigger';
import { activationProblems } from '../src/lib/server/automation-bulk';
import { brokenAttention, deleteImpact } from '../src/lib/server/delete-impact';
import { impactCampaignText, impactNeedsTyped, TYPED_DELETE_ERROR } from '../src/lib/delete-impact';
import { DELETED_LIST, DELETED_TAG, parseGateRules } from '../src/lib/condition-rules';
import { actions as compose } from '../src/routes/compose/+page.server';
import { actions as groupsActions } from '../src/routes/groups/[kind]/+page.server';
import { syncLegacyTrigger } from './legacy-trigger';
import { UNSUB_PLACEHOLDER } from '../src/lib/server/email';
import { mergeGroups, handPickedProblem, rulesToHandPicked } from '../src/lib/server/groups-bulk';
import { groupInUse, removeUnusedGroup } from '../src/lib/server/group-cleanup';
import { processConditions, rebuildScore } from '../src/lib/server/scoring/engine';
import { conditionRulesProblem } from '../src/lib/server/condition-eval';
import { DELETED_TAG as TAG_MARK } from '../src/lib/condition-rules';
import { deleteStage } from '../src/lib/server/pipeline';
import { actions as automationActions } from '../src/routes/automations/[id]/+page.server';
import { brokenCause } from '../src/lib/server/rule-health';
import { brokenCauseSummary, ownCauseText, viaCauseParts } from '../src/lib/broken-segment';
import { syncCompanyMembership } from '../src/lib/server/companies';
import { actions as listActions } from '../src/routes/lists/[id]/+page.server';


const db = (env as any).DB as D1Database;
// One clock read for the whole file; Date is pinned to it.
const NOW = new Date();
const BATCH_URL = 'https://api.postmarkapp.com/email/batch';
const SENDING_ENV = { ...(env as any), POSTMARK_TOKEN: 'test', POSTMARK_STREAM: 'broadcast', SESSION_SECRET: 'secret', PUBLIC_BASE_URL: 'https://app.test' };
const cfg = { token: 't', secret: 's', baseUrl: 'https://app.test', stream: 'broadcast' };

/** Every Postmark batch the stubbed provider received (each test asserts none). */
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
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM automation_labels'),
		db.prepare('DELETE FROM trigger_segment_members'),
		db.prepare('DELETE FROM trigger_segment_state'),
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM campaign_audiences'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL'),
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
const segment = (rules: SegmentRules, name = `Seg ${++seq}`) => idOf("INSERT INTO lists (name, kind, rules) VALUES (?, 'segment', ?) RETURNING id", name, JSON.stringify(rules));
const join = (listId: number, ...contacts: number[]) =>
	db.batch(contacts.map((c) => db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(listId, c)));
async function tagged(name: string, ...contacts: number[]): Promise<number> {
	const id = await list(name, 'tag');
	if (contacts.length) await join(id, ...contacts);
	return id;
}
async function segRules(id: number): Promise<SegmentRules> {
	return parseRules((await one<{ rules: string }>('SELECT rules FROM lists WHERE id = ?', id)).rules)!;
}
async function matching(rules: SegmentRules): Promise<number[]> {
	const c = compileSegment(rules);
	return (await db.prepare(c.sql).bind(...c.binds).all<{ id: number }>()).results.map((r) => r.id).sort((a, b) => a - b);
}
const matchingStored = async (segId: number) => matching(await segRules(segId));
const sorted = (...ids: number[]) => [...ids].sort((a, b) => a - b);
const count = async (table: string) => (await one<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)).n;
const tagRule = (name: string, op = 'is') => ({ field: 'tag', op, value: name });
const inList = (id: number, op = 'in') => ({ field: 'list', op, value: String(id) });

async function makeScore(): Promise<number> {
	const v = validateScore({ name: `Dead ref ${++seq}`, decay_mode: 'none', bands: '[{"label":"Hot","min":50},{"label":"Warm","min":10}]' });
	if (!v.ok) throw new Error(v.error);
	const r = await createScore(db, v.value);
	if (!r.ok) throw new Error(r.error);
	return r.id;
}
const give = (ids: number[], scoreId: number, points: number) => addScorePoints(db, ids, scoreId, { points, expires_days: null, source_type: 'manual' });
const sv = (scoreId: number, op: string, value: string) => ({ field: 'score_value', op, value, value2: String(scoreId) });
const band = (scoreId: number, op: string, value: string) => ({ field: 'score_band', op, value, value2: String(scoreId) });

async function run(fn: (e: any) => unknown, e: any): Promise<{ redirect?: string; result?: any }> {
	try {
		return { result: await fn(e) };
	} catch (err) {
		if (!isRedirect(err)) throw err;
		return { redirect: err.location };
	}
}
function composeEvent(fields: [string, string][]) {
	const fd = new FormData();
	for (const [k, v] of fields) fd.append(k, v);
	const url = new URL('https://app.test/compose?/send');
	return { platform: { env: SENDING_ENV }, params: {}, url, locals: { user: { id: 1, role: 'admin', github_login: 'ourco-admin' } }, request: new Request(url, { method: 'POST', body: fd }) } as any;
}
function groupsEvent(kind: string, fields: [string, string][]) {
	const fd = new FormData();
	for (const [k, v] of fields) fd.append(k, v);
	const url = new URL(`https://app.test/groups/${kind}?/delete`);
	return { platform: { env }, params: { kind }, url, locals: { user: { id: 2, role: 'member' } }, request: new Request(url, { method: 'POST', body: fd }) } as any;
}
const para = (text: string) => ({ id: `p${++seq}`, type: 'paragraph', content: [{ type: 'text', text }] });
const composeBase: [string, string][] = [
	['subject', 'Hello'],
	['from', 'alan@ourco.example'],
	['preheader', 'p'],
	['body_blocks', JSON.stringify([para('A real update with plenty of words. '.repeat(8))])],
	['send_anyway', '1']
];
async function scheduledCampaign(include: number[], exclude: number[]): Promise<number> {
	const id = await idOf(
		`INSERT INTO campaigns (subject, body_md, body_html, body_text, from_email, status, scheduled_at)
		 VALUES ('Spring', 'x', ?, ?, 'alan@ourco.example', 'scheduled', datetime('now', '-1 minute')) RETURNING id`,
		`<p>x <a href="${UNSUB_PLACEHOLDER}">Unsubscribe</a></p>`,
		`x\n\nUnsubscribe: ${UNSUB_PLACEHOLDER}`
	);
	await writeAudience(db, id, { include, exclude });
	return id;
}


async function stepRow(aid: number, type: string, extra: Record<string, unknown> = {}): Promise<number> {
	const cols = ['automation_id', 'position', 'type', 'subject', 'body_md', 'from_email', ...Object.keys(extra)];
	const vals = [aid, 0, type, type === 'email' ? 'Hi' : '', type === 'email' ? 'hi' : '', 'alan@ourco.example', ...Object.values(extra)];
	return idOf(`INSERT INTO automation_steps (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) RETURNING id`, ...vals);
}
const status = async (aid: number) => (await one<{ status: string }>('SELECT status FROM automations WHERE id = ?', aid)).status;
const dueOf = async (aid: number) =>
	(await one<{ n: number }>(
		`SELECT COUNT(*) AS n FROM automation_enrollments e JOIN automations a ON a.id = e.automation_id
		 WHERE e.automation_id = ? AND e.status = 'active' AND e.next_run_at <= datetime('now') AND a.status = 'active'`,
		aid
	)).n;
const markedSegment = (vip: number, name = 'X') => segment({ match: 'all', rules: [{ ...inList(vip), invalid: DELETED_LIST }] }, name);


describe('F1: an exit goal on a target that no longer exists blocks activation', () => {
	it('a segment or list goal, and a stage goal, are named; a tag goal as before', async () => {
		const customers = await list('Customers');
		const stage = await idOf("INSERT INTO pipeline_stages (pipeline_id, name, position, kind) VALUES (1, 'Goal stage', 95, 'open') RETURNING id");
		const tag = await tagged('booked');
		const mk = async (goal: object) => {
			const aid = await idOf("INSERT INTO automations (name, status, trigger_type, exit_rules) VALUES ('G', 'paused', 'manual', ?) RETURNING id", JSON.stringify([goal]));
			await stepRow(aid, 'tag', { tag_action: 'add', tag_name: 'x' });
			return aid;
		};
		const onList = await mk({ kind: 'segment', list_id: customers });
		const onStage = await mk({ kind: 'stage', stage_id: stage });
		const onTag = await mk({ kind: 'tag', tag: 'booked', tag_id: tag });
		for (const aid of [onList, onStage, onTag]) expect((await activationProblems(db, aid)).filter((p) => /exit goal/i.test(p.message))).toEqual([]);
		await deleteGroups(db, [customers], 'list');
		await db.prepare('DELETE FROM pipeline_stages WHERE id = ?').bind(stage).run();
		await deleteGroups(db, [tag], 'tag');
		expect((await activationProblems(db, onList)).some((p) => /exit goal names a list or segment that no longer exists/.test(p.message))).toBe(true);
		expect((await activationProblems(db, onStage)).some((p) => /exit goal names a pipeline stage that no longer exists/.test(p.message))).toBe(true);
		expect((await activationProblems(db, onTag)).some((p) => /Exit goal: the tag “booked” was deleted/.test(p.message))).toBe(true);
	});
});

describe('F4: legacy tag gates', () => {
	it('a "has no tag VIP" gate is traced, converted to a marked rule on delete, and pauses at run time', async () => {
		const c = await contact('a@f4.example');
		const vip = await tagged('VIP');
		const aid = await idOf("INSERT INTO automations (name, status) VALUES ('Gate', 'active') RETURNING id");
		const cond = await stepRow(aid, 'branch', { gate_kind: 'no-tag', gate_name: 'VIP' });
		await stepRow(aid, 'email', { parent_step_id: cond, branch_label: 'yes' });
		await stepRow(aid, 'email', { parent_step_id: cond, branch_label: 'no' });
		expect((await deleteImpact(db, { groupIds: [vip], tagNames: ['VIP'] })).automations.map((a) => a.parts)).toEqual([['condition_step']]);
		await enroll(db, aid, [c]);
		await deleteGroups(db, [vip], 'tag');
		expect(await status(aid)).toBe('paused');
		const row = await one<{ gate_kind: string | null; gate_rules: string }>('SELECT gate_kind, gate_rules FROM automation_steps WHERE id = ?', cond);
		expect(row.gate_kind).toBeNull();
		expect(JSON.parse(row.gate_rules)).toEqual({ match: 'all', rules: [{ field: 'tag', op: 'not', value: 'VIP', invalid: TAG_MARK }] });
		// Resumed anyway (data from before this change): the first contact pauses it again, nothing sent.
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();
		await tick(db, cfg);
		expect(await status(aid)).toBe('paused');
		expect(await count('recipients')).toBe(0);
		expect(batches).toEqual([]);
	});
});

describe('F5: topic rules', () => {
	it('"opted out of topic T" with T deleted is marked, named by the check, and pauses at run time', async () => {
		const c = await contact('a@f5.example');
		const topic = await idOf("INSERT INTO lists (name, kind, public_topic) VALUES ('News', 'list', 1) RETURNING id");
		const aid = await idOf("INSERT INTO automations (name, status) VALUES ('Topic', 'active') RETURNING id");
		const set = { match: 'all', rules: [{ field: 'topic', op: 'out', value: String(topic) }] };
		const cond = await stepRow(aid, 'branch', { gate_rules: JSON.stringify(set) });
		await stepRow(aid, 'email', { parent_step_id: cond, branch_label: 'yes' });
		await stepRow(aid, 'email', { parent_step_id: cond, branch_label: 'no' });
		await enroll(db, aid, [c]);
		await deleteGroups(db, [topic], 'list');
		const marked = parseGateRules((await one<{ gate_rules: string }>('SELECT gate_rules FROM automation_steps WHERE id = ?', cond)).gate_rules)!;
		expect(marked.rules[0].invalid).toBe(DELETED_LIST);
		expect(await conditionRulesProblem(db, aid, { match: 'all', rules: [{ field: 'topic', op: 'out', value: String(topic) }] })).toMatch(/topic no longer exists/);
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();
		await tick(db, cfg);
		expect(await status(aid)).toBe('paused');
		expect(await count('recipients')).toBe(0);
		expect(batches).toEqual([]);
	});
});

describe('F7: Rebuild keeps a frozen condition\'s points', () => {
	it('points held by a condition on a deleted list survive Rebuild and the following run', async () => {
		const [c1, c2] = [await contact('c1@f7.example'), await contact('c2@f7.example')];
		const churned = await list('Churned');
		await join(churned, c1);
		const s = await makeScore();
		const rule = await idOf("INSERT INTO score_rules (score_id, kind, rules, points) VALUES (?, 'condition', ?, 10) RETURNING id", s, JSON.stringify({ match: 'all', rules: [inList(churned, 'not')] }));
		const reset = () => db.prepare("DELETE FROM app_state WHERE key IN ('scoring_conditions_at', 'scoring_condition_run')").run();
		const held = async () => (await db.prepare('SELECT contact_id FROM score_points WHERE rule_id = ? ORDER BY contact_id').bind(rule).all<{ contact_id: number }>()).results.map((r) => r.contact_id);
		await reset();
		await processConditions(db, NOW);
		expect(await held()).toEqual([c2]);
		const stamps = () => db.prepare('SELECT contact_id, earned_at, expires_at FROM score_points WHERE rule_id = ? ORDER BY id').bind(rule).all();
		const before = (await stamps()).results;
		await deleteGroups(db, [churned], 'list');
		await rebuildScore(db, s, NOW);
		expect(await held()).toEqual([c2]);
		expect((await stamps()).results).toEqual(before); // earned_at / expires_at unchanged
		await processConditions(db, NOW);
		expect(await held()).toEqual([c2]);
		// Fixed afterwards (a list that exists, nobody in it): the re-check keeps one row for c2, no duplicate.
		const other = await list('Other');
		await db.prepare('UPDATE score_rules SET rules = ? WHERE id = ?').bind(JSON.stringify({ match: 'all', rules: [inList(other, 'not')] }), rule).run();
		await reset();
		await processConditions(db, NOW);
		expect(await held()).toEqual(sorted(c1, c2));
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM score_points WHERE rule_id = ? AND contact_id = ?', rule, c2)).n).toBe(1);
	});
});

describe('F9 / F10: a pause racing the tick never sends; the paused pass resumes promptly', () => {
	it('an automation paused between select and claim: its pass is not claimed and nothing is sent', async () => {
		const c = await contact('a@f9.example');
		const aid = await idOf("INSERT INTO automations (name, status) VALUES ('Race', 'active') RETURNING id");
		await stepRow(aid, 'email');
		await enroll(db, aid, [c]);
		await db.prepare("UPDATE automation_enrollments SET next_run_at = datetime('now', '-1 minute')").run();
		let fired = false;
		const racing = new Proxy(db, {
			get(t, prop) {
				if (prop === 'prepare') {
					return (sql: string) => {
						const st = t.prepare(sql);
						if (fired || !sql.includes('claimed_until = datetime(MAX')) return st;
						fired = true;
						return {
							bind: (...args: unknown[]) => {
								const bound = st.bind(...args);
								return {
									run: async () => {
										await t.prepare("UPDATE automations SET status = 'paused' WHERE id = ?").bind(aid).run();
										return bound.run();
									}
								};
							}
						};
					};
				}
				const v = (t as any)[prop];
				return typeof v === 'function' ? v.bind(t) : v;
			}
		}) as D1Database;
		await tick(racing, cfg);
		expect(fired).toBe(true);
		expect(await count('recipients')).toBe(0);
		expect(batches).toEqual([]);
	});

	it('the pass that caused a pause is due again at once (not an hour later)', async () => {
		const vip = await list('VIP');
		const x = await markedSegment(vip);
		const c = await contact('a@f10.example');
		const aid = await idOf("INSERT INTO automations (name, status) VALUES ('Due', 'active') RETURNING id");
		const cond = await stepRow(aid, 'branch', { gate_rules: JSON.stringify({ match: 'all', rules: [inList(x, 'not')] }) });
		await stepRow(aid, 'email', { parent_step_id: cond, branch_label: 'yes' });
		await enroll(db, aid, [c]);
		await tick(db, cfg);
		expect(await status(aid)).toBe('paused');
		expect((await one<{ due: number }>("SELECT next_run_at <= datetime('now') AS due FROM automation_enrollments WHERE automation_id = ?", aid)).due).toBe(1);
	});
});

describe('F11: a start found by an undecidable entry rule waits as a pending start', () => {
	it('the triggering contact is recorded, nobody is enrolled', async () => {
		const c = await contact('a@f11.example');
		const aid = await idOf(
			"INSERT INTO automations (name, status, trigger_type, entry_rules) VALUES ('Entry', 'active', 'manual', ?) RETURNING id",
			JSON.stringify({ match: 'all', rules: [inList(919191, 'not')] })
		);
		await stepRow(aid, 'email');
		const trig = await idOf("INSERT INTO automation_triggers (automation_id, position, trigger_type) VALUES (?, 0, 'site_visit') RETURNING id", aid);
		const r = await enroll(db, aid, [c], { trigger: { id: trig, type: 'site_visit' } });
		expect(r.enrolled).toBe(0);
		expect(await status(aid)).toBe('paused');
		expect(await count('automation_enrollments')).toBe(0);
		expect((await db.prepare('SELECT contact_id FROM automation_pending_triggers WHERE automation_id = ?').bind(aid).all<{ contact_id: number }>()).results.map((x) => x.contact_id)).toEqual([c]);
	});
});

describe('more pause cases', () => {
	it('a rules wait with "not in segment X", X broken, pauses the automation; no lane, nothing sent', async () => {
		const vip = await list('VIP');
		const x = await markedSegment(vip);
		const c = await contact('a@wait.example');
		const aid = await idOf("INSERT INTO automations (name, status) VALUES ('Wait', 'active') RETURNING id");
		const w = await stepRow(aid, 'wait', { wait_config: JSON.stringify({ mode: 'rules', rules: { match: 'all', rules: [inList(x, 'not')] }, timeout_seconds: 7200 }) });
		await stepRow(aid, 'email', { parent_step_id: w, branch_label: 'yes' });
		await stepRow(aid, 'email', { parent_step_id: w, branch_label: 'no' });
		await enroll(db, aid, [c]);
		await tick(db, cfg);
		expect(await status(aid)).toBe('paused');
		expect(await one('SELECT current_step_id FROM automation_enrollments WHERE automation_id = ?', aid)).toEqual({ current_step_id: w });
		expect(await count('automation_branch_hits')).toBe(0);
		expect(await count('recipients')).toBe(0);
		expect(batches).toEqual([]);
	});

	it('a second automation pausing inside the refill batch of the same tick: both paused, the healthy one runs', async () => {
		const vip = await list('VIP');
		const x = await markedSegment(vip);
		const badRules = JSON.stringify({ match: 'all', rules: [inList(x, 'not')] });
		const mkBad = async (name: string, n: number, ago: string) => {
			const aid = await idOf("INSERT INTO automations (name, status) VALUES (?, 'active') RETURNING id", name);
			const cond = await stepRow(aid, 'branch', { gate_rules: badRules });
			await stepRow(aid, 'email', { parent_step_id: cond, branch_label: 'yes' });
			const people: number[] = [];
			for (let i = 0; i < n; i++) people.push(await contact(`${name}${i}@refill.example`));
			await enroll(db, aid, people);
			await db.prepare(`UPDATE automation_enrollments SET next_run_at = datetime('now', ?) WHERE automation_id = ?`).bind(ago, aid).run();
			return aid;
		};
		const first = await mkBad('first', 50, '-3 hours'); // fills the whole first batch
		const second = await mkBad('second', 10, '-2 hours'); // meets the refill batch
		const good = await idOf("INSERT INTO automations (name, status) VALUES ('Good', 'active') RETURNING id");
		await stepRow(good, 'tag', { tag_action: 'add', tag_name: 'refill-good' });
		const goodPeople: number[] = [];
		for (let i = 0; i < 3; i++) goodPeople.push(await contact(`good${i}@refill.example`));
		await enroll(db, good, goodPeople);
		await db.prepare("UPDATE automation_enrollments SET next_run_at = datetime('now', '-1 hour') WHERE automation_id = ?").bind(good).run();
		await tick(db, cfg);
		expect(await status(first)).toBe('paused');
		expect(await status(second)).toBe('paused');
		expect(await dueOf(first)).toBe(0);
		expect(await dueOf(second)).toBe(0);
		const ran = await one<{ n: number }>("SELECT COUNT(*) AS n FROM list_members lm JOIN lists l ON l.id = lm.list_id WHERE l.kind = 'tag' AND l.name = 'refill-good'");
		expect(ran.n).toBe(3);
		expect(await count('recipients')).toBe(0);
		expect(batches).toEqual([]);
	});
});

function confirmEvent(aid: number) {
	const fd = new FormData();
	fd.append('confirm', '1');
	return { platform: { env }, params: { id: String(aid) }, locals: { user: { id: 1, role: 'admin' } }, request: new Request('https://app.test/automations/x', { method: 'POST', body: fd }) } as any;
}

describe('fourth review: S1 pending starts keep the restart rules and the trigger source', () => {
	it("the automation's own change, recorded while paused by an unknown entry rule, is not turned into a restart by Enroll pending", async () => {
		const c = await contact('own@s1r.example');
		const aid = await idOf(
			"INSERT INTO automations (name, status, trigger_type, reentry, entry_rules) VALUES ('Restart', 'active', 'manual', 'restart', ?) RETURNING id",
			JSON.stringify({ match: 'all', rules: [inList(818181, 'not')] })
		);
		await stepRow(aid, 'tag', { tag_action: 'add', tag_name: 'x', delay_before_seconds: 3600 });
		const trig = await idOf("INSERT INTO automation_triggers (automation_id, position, trigger_type) VALUES (?, 0, 'tag_added') RETURNING id", aid);
		const running = await idOf(
			"INSERT INTO automation_enrollments (automation_id, contact_id, status, next_run_at, enrolled_at) VALUES (?, ?, 'active', datetime('now', '+1 hour'), datetime('now', '-1 day')) RETURNING id",
			aid,
			c
		);
		// Its own tag step starts it again while the contact conditions can't be decided.
		await enroll(db, aid, [c], { trigger: { id: trig, type: 'tag_added' }, actorAutomationId: aid });
		expect(await status(aid)).toBe('paused');
		expect(await one('SELECT source, actor_automation_id FROM automation_pending_triggers WHERE automation_id = ?', aid)).toEqual({ source: 'tag_added', actor_automation_id: aid });
		// The owner fixes the rule, resumes and confirms Enroll pending.
		await db.prepare("UPDATE automations SET entry_rules = NULL, status = 'active' WHERE id = ?").bind(aid).run();
		await automationActions.enrollPending(confirmEvent(aid));
		const passes = (await db.prepare('SELECT id, status FROM automation_enrollments WHERE automation_id = ? ORDER BY id').bind(aid).all()).results;
		expect(passes).toEqual([{ id: running, status: 'active' }]);
		expect(batches).toEqual([]);
	});

	it('a score-change start recorded this way is removed when that score is deleted', async () => {
		const c = await contact('score@s1r.example');
		const s = await makeScore();
		const aid = await idOf(
			"INSERT INTO automations (name, status, trigger_type, entry_rules) VALUES ('Score', 'active', 'manual', ?) RETURNING id",
			JSON.stringify({ match: 'all', rules: [inList(828282, 'not')] })
		);
		await stepRow(aid, 'email');
		const trig = await idOf(
			"INSERT INTO automation_triggers (automation_id, position, trigger_type, trigger_config) VALUES (?, 0, 'score_changed', ?) RETURNING id",
			aid,
			JSON.stringify({ score_id: s, mode: 'any_change' })
		);
		await enroll(db, aid, [c], { trigger: { id: trig, type: 'score_changed' } });
		expect(await one('SELECT source FROM automation_pending_triggers WHERE automation_id = ?', aid)).toEqual({ source: `score:${s}` });
		await deleteScoreWithRules(db, s);
		expect(await count('automation_pending_triggers')).toBe(0);
	});
});

describe('fourth review: S2 a tag differing only by case survives', () => {
	it('deleting "VIP" leaves a "vip" gate, a "not vip" rule set and their automations alone; the dialog lists neither', async () => {
		const [a, b] = [await contact('a@case.example'), await contact('b@case.example')];
		const upper = await tagged('VIP', a);
		await tagged('vip', b);
		const gateAuto = await idOf("INSERT INTO automations (name, status) VALUES ('Gate vip', 'active') RETURNING id");
		const gate = await stepRow(gateAuto, 'branch', { gate_kind: 'tag', gate_name: 'vip' });
		const ruleAuto = await idOf("INSERT INTO automations (name, status) VALUES ('Rule vip', 'active') RETURNING id");
		const ruleStep = await stepRow(ruleAuto, 'branch', { gate_rules: JSON.stringify({ match: 'all', rules: [{ field: 'tag', op: 'not', value: 'vip' }] }) });
		const exactSeg = await segment({ match: 'all', rules: [tagRule('VIP', 'not')] }, 'Not VIP exactly');
		const lowerSeg = await segment({ match: 'all', rules: [tagRule('vip', 'not')] }, 'Not vip exactly');

		const plan = await planGroupDelete(db, [upper], 'tag');
		expect(plan.impact.automations).toEqual([]);
		expect(plan.impact.segments).toEqual([{ id: exactSeg, name: 'Not VIP exactly' }]);
		await deleteGroups(db, [upper], 'tag');
		expect(await one('SELECT gate_kind, gate_name, gate_rules FROM automation_steps WHERE id = ?', gate)).toEqual({ gate_kind: 'tag', gate_name: 'vip', gate_rules: null });
		expect(JSON.parse((await one<{ gate_rules: string }>('SELECT gate_rules FROM automation_steps WHERE id = ?', ruleStep)).gate_rules).rules[0].invalid).toBeUndefined();
		expect(await status(gateAuto)).toBe('active');
		expect(await status(ruleAuto)).toBe('active');
		// Segments compare tag names exactly: the "VIP" rule is marked, the "vip" one is not.
		expect((await segRules(exactSeg)).rules[0].invalid).toBe(TAG_MARK);
		expect((await segRules(lowerSeg)).rules[0].invalid).toBeUndefined();
	});
});

describe('fourth review: N1 a pause after the claim, before the provider call', () => {
	it('releases the pass with nothing sent; after resume it sends exactly once', async () => {
		const c = await contact('late@n1.example');
		const aid = await idOf("INSERT INTO automations (name, status) VALUES ('Late pause', 'active') RETURNING id");
		await stepRow(aid, 'email');
		await enroll(db, aid, [c]);
		await db.prepare("UPDATE automation_enrollments SET next_run_at = datetime('now', '-1 minute')").run();
		let claimed = false;
		let fired = false;
		const late = new Proxy(db, {
			get(t, prop) {
				if (prop === 'prepare') {
					return (sql: string) => {
						const st = t.prepare(sql);
						if (sql.includes('claimed_until = datetime(MAX')) claimed = true;
						// The read that follows the claim (the step): the automation is paused just before it.
						if (fired || !claimed || !sql.includes('FROM automation_steps WHERE id = ? AND automation_id = ?')) return st;
						fired = true;
						return {
							bind: (...args: unknown[]) => {
								const bound = st.bind(...args);
								return {
									first: async () => {
										await t.prepare("UPDATE automations SET status = 'paused' WHERE id = ?").bind(aid).run();
										return bound.first();
									}
								};
							}
						};
					};
				}
				const v = (t as any)[prop];
				return typeof v === 'function' ? v.bind(t) : v;
			}
		}) as D1Database;
		await tick(late, cfg);
		expect(fired).toBe(true);
		expect(await count('recipients')).toBe(0);
		expect(batches).toEqual([]);
		expect(await one('SELECT claimed_until, next_run_at <= datetime(\'now\') AS due FROM automation_enrollments WHERE automation_id = ?', aid)).toEqual({ claimed_until: null, due: 1 });
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();
		await tick(db, cfg);
		expect((batches as { To: string }[][]).flat().map((m) => m.To)).toEqual(['late@n1.example']);
	});
});

describe('the broken-rule note names its real cause', () => {
	it('own rule, another segment, or both: the right sentences and never the other one', async () => {
		const vip = await list('VIP');
		const own = await markedSegment(vip, 'Own');
		const via = await segment({ match: 'all', rules: [inList(own)] }, 'Via');
		const both = await segment({ match: 'all', rules: [{ ...inList(vip), invalid: DELETED_LIST }, inList(own)] }, 'Both');
		const h = await loadRuleHealth(db);

		const o = brokenCause(h, own)!;
		expect(ownCauseText(o)).toBe(
			'A rule here uses a deleted list, so this segment matches nobody. Campaigns that send to it or exclude it are held, and automations that use it are paused, until you pick another or remove the rule.'
		);
		expect(o.via).toEqual([]);

		const v = brokenCause(h, via)!;
		expect(ownCauseText(v)).toBeNull();
		expect(v.via).toEqual([{ id: own, name: 'Own' }]);
		const p = viaCauseParts(v.via[0]);
		expect(`${p.before}${p.name}${p.after}`).toBe(
			'This segment uses «Own», which has a broken rule. Campaigns that send to it or exclude it are held, and automations that use it are paused, until that segment is fixed or you remove the rule that uses it.'
		);

		const b = brokenCause(h, both)!;
		expect(ownCauseText(b)).toMatch(/^A rule here uses a deleted list/);
		expect(b.via).toEqual([{ id: own, name: 'Own' }]);
		expect(brokenCauseSummary(b)).toBe('A rule here uses a deleted list, so it matches nobody. It uses «Own», which has a broken rule.');
		expect(brokenCause(h, vip)).toBeNull();
		// Same wording on the Dashboard's Needs attention row.
		expect((await brokenAttention(db)).segments.find((sg) => sg.id === via)?.why).toBe('It uses «Own», which has a broken rule.');
	});
});
