// #836 second review: positive dead references are plain false; negative ones and broken segments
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
import { processConditions } from '../src/lib/server/scoring/engine';
import { deleteStage } from '../src/lib/server/pipeline';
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

describe('refined semantics: positive dead references are false, negative ones pause', () => {
	it('a Condition step "is in list VIP" with VIP deleted takes the NO lane: no pause, no hold', async () => {
		const c = await contact('pos@sem.example');
		const aid = await idOf("INSERT INTO automations (name, status) VALUES ('Pos', 'active') RETURNING id");
		const cond = await stepRow(aid, 'branch', { gate_rules: JSON.stringify({ match: 'all', rules: [{ ...inList(424242), invalid: DELETED_LIST }] }) });
		const no = await stepRow(aid, 'tag', { parent_step_id: cond, branch_label: 'no', tag_action: 'add', tag_name: 'took-no', delay_before_seconds: 3600 });
		await stepRow(aid, 'end', { parent_step_id: cond, branch_label: 'yes' });
		await enroll(db, aid, [c]);
		await tick(db, cfg);
		expect(await status(aid)).toBe('active');
		expect(await one('SELECT status, current_step_id FROM automation_enrollments WHERE automation_id = ?', aid)).toEqual({ status: 'active', current_step_id: no });
		expect(await one('SELECT label FROM automation_branch_hits WHERE step_id = ?', cond)).toEqual({ label: 'no' });
		expect(batches).toEqual([]);
	});

	it('a "not in list X" contact condition with X deleted pauses the automation the first time and enrols nobody', async () => {
		const [a, b] = [await contact('a@neg.example'), await contact('b@neg.example')];
		const aid = await idOf(
			"INSERT INTO automations (name, status, trigger_type, entry_rules) VALUES ('Neg', 'active', 'manual', ?) RETURNING id",
			JSON.stringify({ match: 'all', rules: [inList(989898, 'not')] })
		);
		await stepRow(aid, 'email');
		const r = await enroll(db, aid, [a, b]);
		expect(r.enrolled).toBe(0);
		expect(await status(aid)).toBe('paused');
		expect(await db.prepare("SELECT 1 FROM automation_labels WHERE automation_id = ? AND label = 'uses deleted list'").bind(aid).first()).not.toBeNull();
		expect((await activationProblems(db, aid)).some((p) => /contact conditions/.test(p.message))).toBe(true);
		expect(await count('automation_enrollments')).toBe(0);
		expect(await count('automation_pending_triggers')).toBe(0);
		expect(await count('recipients')).toBe(0);
		expect(batches).toEqual([]);
	});

	it('B2: many passes meeting an unknown rule: one tick pauses the automation, none of its passes stay due, a healthy automation runs all of its passes', async () => {
		const vip = await list('VIP');
		const x = await markedSegment(vip);
		const bad = await idOf("INSERT INTO automations (name, status) VALUES ('Bad', 'active') RETURNING id");
		const cond = await stepRow(bad, 'branch', { gate_rules: JSON.stringify({ match: 'all', rules: [inList(x, 'not')] }) });
		await stepRow(bad, 'email', { parent_step_id: cond, branch_label: 'yes' });
		await stepRow(bad, 'email', { parent_step_id: cond, branch_label: 'no' });
		const good = await idOf("INSERT INTO automations (name, status) VALUES ('Good', 'active') RETURNING id");
		await stepRow(good, 'tag', { tag_action: 'add', tag_name: 'good-ran' });
		const badPeople: number[] = [];
		for (let i = 0; i < 60; i++) badPeople.push(await contact(`bad${i}@b2.example`));
		const goodPeople: number[] = [];
		for (let i = 0; i < 5; i++) goodPeople.push(await contact(`good${i}@b2.example`));
		await enroll(db, bad, badPeople);
		await enroll(db, good, goodPeople);
		// The bad passes are due first, so they fill the tick's batch of 50.
		await db.prepare("UPDATE automation_enrollments SET next_run_at = datetime('now', '-2 hours') WHERE automation_id = ?").bind(bad).run();
		await db.prepare("UPDATE automation_enrollments SET next_run_at = datetime('now', '-1 hour') WHERE automation_id = ?").bind(good).run();

		await tick(db, cfg);
		expect(await status(bad)).toBe('paused');
		expect(await dueOf(bad)).toBe(0);
		const tagged = await one<{ n: number }>(
			"SELECT COUNT(*) AS n FROM list_members lm JOIN lists l ON l.id = lm.list_id WHERE l.kind = 'tag' AND l.name = 'good-ran'"
		);
		expect(tagged.n).toBe(5);
		expect(await count('automation_branch_hits')).toBe(0);
		expect(await count('recipients')).toBe(0);
		expect(batches).toEqual([]);
		// The bad passes are untouched (still at the Condition step, waiting for a fix and a resume).
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ? AND current_step_id = ?', bad, cond)).n).toBe(60);
	});
});

describe('B1: a broken segment cannot be turned hand-picked', () => {
	it('is refused with the condition to fix; nothing changes', async () => {
		const a = await contact('a@b1.example');
		const vip = await list('VIP');
		await join(vip, a);
		const seg = await segment({ match: 'all', rules: [{ field: 'subscribed', op: 'yes' }, inList(vip)] }, 'Broken');
		await deleteGroups(db, [vip], 'list');
		expect(await handPickedProblem(db, seg)).toMatch(/condition 2 uses something that was deleted/);
		await expect(rulesToHandPicked(db, seg)).rejects.toThrow(/Remove or fix that condition first/);
		expect((await segRules(seg)).rules).toHaveLength(2);
		expect(await count('list_members WHERE list_id = ' + seg)).toBe(0);
	});
});

describe('S1: a dead scoring condition is frozen', () => {
	it('"not in list Churned, +10": after Churned is deleted nobody loses or gains points', async () => {
		const [c1, c2, c3] = [await contact('c1@s1.example'), await contact('c2@s1.example'), await contact('c3@s1.example')];
		const churned = await list('Churned');
		await join(churned, c1);
		const s = await makeScore();
		const rule = await idOf("INSERT INTO score_rules (score_id, kind, rules, points) VALUES (?, 'condition', ?, 10) RETURNING id", s, JSON.stringify({ match: 'all', rules: [inList(churned, 'not')] }));
		const reset = () => db.prepare("DELETE FROM app_state WHERE key IN ('scoring_conditions_at', 'scoring_condition_run')").run();
		const held = async () => (await db.prepare('SELECT contact_id FROM score_points WHERE rule_id = ? ORDER BY contact_id').bind(rule).all<{ contact_id: number }>()).results.map((r) => r.contact_id);
		await reset();
		await processConditions(db, NOW);
		expect(await held()).toEqual(sorted(c2, c3));

		expect((await deleteImpact(db, { groupIds: [churned] })).scores.map((x) => x.id)).toEqual([s]);
		await deleteGroups(db, [churned], 'list');
		const c4 = await contact('c4@s1.example');
		await reset();
		const step = await processConditions(db, NOW);
		expect(step).toMatchObject({ added: 0, removed: 0 });
		expect(await held()).toEqual(sorted(c2, c3));
		expect((await held()).includes(c4)).toBe(false);
	});
});

describe('S2: raw cleanups go through the same checks', () => {
	it('a segment used as an exclusion is kept (the assistant Undo and tag cleanups use this check)', async () => {
		const newsletter = await list('Newsletter');
		const s = await segment({ match: 'all', rules: [{ field: 'subscribed', op: 'yes' }] }, 'Undo me');
		const camp = await idOf("INSERT INTO campaigns (subject, body_md, body_html, from_email, status) VALUES ('D', 'x', 'x', 'alan@ourco.example', 'draft') RETURNING id");
		await writeAudience(db, camp, { include: [newsletter], exclude: [s] });
		expect(await groupInUse(db, s)).toBe('a campaign uses it');
		expect(await removeUnusedGroup(db, s)).toBe(false);
		expect(await one('SELECT mode FROM campaign_audiences WHERE campaign_id = ? AND list_id = ?', camp, s)).toEqual({ mode: 'exclude' });
		const unused = await list('Unused');
		expect(await removeUnusedGroup(db, unused)).toBe(true);
	});
});

describe('S3: merge never drops an exclusion', () => {
	it('is refused when one campaign sends to one group and excludes the other', async () => {
		const a = await list('A');
		const b = await list('B');
		const camp = await idOf("INSERT INTO campaigns (subject, body_md, body_html, from_email, status) VALUES ('Mixed', 'x', 'x', 'alan@ourco.example', 'scheduled') RETURNING id");
		await writeAudience(db, camp, { include: [a], exclude: [b] });
		const r = await mergeGroups(db, { intoId: a }, [b], 'list');
		expect(r.ok).toBe(false);
		expect(r.ok ? '' : r.error).toMatch(/“Mixed” sends to one of them and excludes another/);
		expect((await db.prepare('SELECT list_id, mode FROM campaign_audiences WHERE campaign_id = ? ORDER BY mode').bind(camp).all()).results).toEqual([
			{ list_id: b, mode: 'exclude' },
			{ list_id: a, mode: 'include' }
		]);
	});
});

describe('S4: a topic in use is not deleted', () => {
	it('a scheduled campaign on the topic blocks the delete and the opt-outs stay', async () => {
		const c = await contact('opt@s4.example');
		const topic = await idOf("INSERT INTO lists (name, kind, public_topic) VALUES ('Product news', 'list', 1) RETURNING id");
		await db.prepare('INSERT INTO topic_optouts (contact_id, list_id) VALUES (?, ?)').bind(c, topic).run();
		const other = await list('Newsletter');
		const camp = await scheduledCampaign([other], []);
		await db.prepare('UPDATE campaigns SET topic_list_id = ? WHERE id = ?').bind(topic, camp).run();
		const r = await deleteGroups(db, [topic], 'list');
		expect(r.deleted).toBe(0);
		expect(r.skipped[0].reason).toMatch(/email topic of “Spring”/);
		expect(await count('topic_optouts')).toBe(1);
	});
});

describe('S5: pipeline stages are a reference kind', () => {
	it('"stage is not S" matches the same or fewer people after S is deleted, and the rule is marked', async () => {
		const [a, b, c] = [await contact('a@s5.example'), await contact('b@s5.example'), await contact('c@s5.example')];
		const s1 = await idOf("INSERT INTO pipeline_stages (pipeline_id, name, position, kind) VALUES (1, 'S1', 90, 'open') RETURNING id");
		const s2 = await idOf("INSERT INTO pipeline_stages (pipeline_id, name, position, kind) VALUES (1, 'S2', 91, 'open') RETURNING id");
		await db.prepare("INSERT INTO pipeline_cards (contact_id, stage_id, position, entered_stage_at) VALUES (?, ?, 0, datetime('now')), (?, ?, 1, datetime('now'))").bind(a, s1, b, s2).run();
		const rules = { match: 'all' as const, rules: [{ field: 'pipeline_stage', op: 'not', value: String(s1) }] };
		const seg = await segment(rules, 'Not S1');
		const before = await matching(rules);
		expect(before).toEqual(sorted(b, c));
		expect((await deleteStage(db, s1, s2)).ok).toBe(true);
		const after = await matching(rules);
		expect(after.every((id) => before.includes(id))).toBe(true);
		expect(after).toEqual([]);
		// The stages page marks rules after the delete; the health snapshot sees the dead rule even before.
		expect((await loadRuleHealth(db)).brokenSegments.has(seg)).toBe(true);
		await db.batch([db.prepare('DELETE FROM pipeline_history WHERE contact_id IN (?, ?)').bind(a, b), db.prepare('DELETE FROM pipeline_cards WHERE contact_id IN (?, ?)').bind(a, b), db.prepare('DELETE FROM pipeline_stages WHERE id = ?').bind(s2)]);
	});
});

describe('S6: a company group left empty is empty, not deleted', () => {
	it('a rule naming it keeps it; "not in" it is true for everyone and it is never broken', async () => {
		const [a, b] = [await contact('a@s6.example'), await contact('b@s6.example')];
		await syncCompanyMembership(db, a, 'Acme', { enroll: false });
		const g = (await one<{ id: number }>("SELECT id FROM lists WHERE kind = 'company' AND name = 'Acme'")).id;
		const seg = await segment({ match: 'all', rules: [inList(g, 'not')] }, 'Not Acme');
		await syncCompanyMembership(db, a, null, { enroll: false }); // the last member leaves
		expect(await db.prepare('SELECT 1 FROM lists WHERE id = ?').bind(g).first()).not.toBeNull();
		expect(await matchingStored(seg)).toEqual(sorted(a, b));
		expect((await loadRuleHealth(db)).brokenSegments.has(seg)).toBe(false);
	});
});

describe('S7: /lists/[id] "not in" a deleted group matches nobody, also for "all matching"', () => {
	it('bulk tag on all matching with notin=<deleted> tags nobody', async () => {
		const [a, b] = [await contact('a@s7.example'), await contact('b@s7.example')];
		const l = await list('Members');
		await join(l, a, b);
		const tagAll = async (tag: string, notin?: string) => {
			const fd = new FormData();
			for (const [k, v] of [['all', '1'], ['tag', tag], ['status', 'all'], ...(notin ? [['notin', notin]] : [])]) fd.append(k, v);
			const url = new URL(`https://app.test/lists/${l}?/bulkTag`);
			await listActions.bulkTag({ platform: { env }, params: { id: String(l) }, url, locals: { user: { id: 1, role: 'admin', github_login: 'ourco-admin' } }, request: new Request(url, { method: 'POST', body: fd }) } as any);
			const r = await db.prepare("SELECT lm.contact_id FROM list_members lm JOIN lists t ON t.id = lm.list_id WHERE t.kind = 'tag' AND t.name = ? ORDER BY lm.contact_id").bind(tag).all<{ contact_id: number }>();
			return r.results.map((x) => x.contact_id);
		};
		expect(await tagAll('swept', '767676')).toEqual([]);
		expect(await tagAll('control')).toEqual(sorted(a, b)); // the same action with a healthy filter
	});
});

describe('segment trigger: someone who joins while the segment is broken', () => {
	it('enters on repair, as a pending start because the delete paused the automation; nobody else starts', async () => {
		const [a, b] = [await contact('a@join.example'), await contact('b@join.example')];
		await db.prepare("UPDATE contacts SET source = 'vip'").run();
		const l = await list('Gate');
		await join(l, a, b);
		const seg = await segment({ match: 'all', rules: [{ field: 'source', op: 'is', value: 'vip' }, inList(l)] }, 'Trig');
		const aid = await idOf("INSERT INTO automations (name, status, trigger_type, trigger_list_id) VALUES ('Flow', 'active', 'list_added', ?) RETURNING id", seg);
		await syncLegacyTrigger(db, aid);
		await stepRow(aid, 'tag', { tag_action: 'add', tag_name: 'x', delay_before_seconds: 3600 });
		await processSegmentTriggers(db, NOW); // baseline: a, b
		await deleteGroups(db, [l], 'list');
		const joiner = await contact('joiner@join.example');
		await db.prepare("UPDATE contacts SET source = 'vip' WHERE id = ?").bind(joiner).run();
		await processSegmentTriggers(db, NOW); // broken: not polled
		expect(await count('automation_pending_triggers')).toBe(0);
		await db.prepare('UPDATE lists SET rules = ? WHERE id = ?').bind(JSON.stringify({ match: 'all', rules: [{ field: 'source', op: 'is', value: 'vip' }] }), seg).run();
		await processSegmentTriggers(db, NOW);
		expect(await count('automation_enrollments')).toBe(0);
		expect((await db.prepare('SELECT contact_id FROM automation_pending_triggers').all<{ contact_id: number }>()).results.map((r) => r.contact_id)).toEqual([joiner]);
		expect(batches).toEqual([]);
	});
});
