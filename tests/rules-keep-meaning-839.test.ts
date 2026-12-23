// #839: rules keep their meaning when (1) a tag is renamed or merged (every rule store follows it),
// (2) an email step a condition names is deleted (refused; a condition on a step already gone is
// false for "opened", unknown for "did not open"), and (3) a segment's rule names a segment built
// from rules (refused by the shared check, and a stored one matches nobody and makes the segment
// broken). Real D1 rows; matches asserted by exact ids. Nothing here sends, schedules or enrolls.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { checkSegmentRules, checkSegmentRulesIn, compileSegment, handPickedNamedProblem, ruleSegmentProblem, type SegmentRules } from '../src/lib/server/segment-query';
import { previewBranch } from '../src/lib/server/automations';
import { loadContactGroups } from '../src/lib/server/contact-groups';
import { BROKEN_COUNT_PER_LOAD } from '../src/lib/server/segment-counts';
import { deleteGroups, rulesToHandPicked } from '../src/lib/server/groups-bulk';
import { deleteScoreWithRules } from '../src/lib/server/score-delete';
import { actions as stageActions } from '../src/routes/pipeline/stages/+page.server';
import { evaluateRuleSet, type FormRuleSet } from '../src/lib/form-logic';
import { contactsMatchingRules } from '../src/lib/server/condition-eval';
import { mergeGroups, renameGroup } from '../src/lib/server/groups-bulk';
import { brokenCause, loadRuleHealth } from '../src/lib/server/rule-health';
import { brokenAttention } from '../src/lib/server/delete-impact';
import { addStep, createAutomation, deleteStep, type Actor } from '../src/lib/server/automation-write';
import { activationProblems } from '../src/lib/server/automation-bulk';
import { createScore } from '../src/lib/server/scoring/store';
import { validateScore } from '../src/lib/scoring';
import { parseGateRules } from '../src/lib/condition-rules';
import { brokenCauseSummary } from '../src/lib/broken-segment';
import { parseReportSpec } from '../src/lib/report-spec';
import { loadPickers } from '../src/lib/server/reports/page';
import { actions as newReportActions } from '../src/routes/reports/new/+page.server';
import { TOOLS, runTool } from '../src/lib/server/ai/tools';
import type { ToolContext } from '../src/lib/server/ai/tools/types';
import { createThread } from '../src/lib/server/ai/threads';
import { modelInfo } from '../src/lib/ai-models';

const db = (env as any).DB as D1Database;
// One clock read for the whole file; Date is pinned to it.
const NOW = new Date();
const actor: Actor = { kind: 'system' };

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	// Children before parents.
	await db.batch([
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM automation_labels'),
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
		db.prepare('DELETE FROM topic_optouts'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare("DELETE FROM forms WHERE slug LIKE 'm839-%'"),
		db.prepare("DELETE FROM reports WHERE name LIKE 'M839 %'"),
		db.prepare("DELETE FROM contact_views WHERE name LIKE 'M839 %'"),
		db.prepare("DELETE FROM webhook_keys WHERE label LIKE 'M839 %'"),
		db.prepare("DELETE FROM app_state WHERE key = 'segment_counts_broken'"),
		db.prepare('DELETE FROM contacts')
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
const contact = (email: string) => idOf('INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id', email);
const group = (name: string, kind = 'list') => idOf('INSERT INTO lists (name, kind) VALUES (?, ?) RETURNING id', name, kind);
const segment = (rules: SegmentRules, name = `Seg ${++seq}`) =>
	idOf("INSERT INTO lists (name, kind, rules) VALUES (?, 'segment', ?) RETURNING id", name, JSON.stringify(rules));
const join = (listId: number, ...contacts: number[]) =>
	db.batch(contacts.map((c) => db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(listId, c)));
const inList = (id: number, op = 'in') => ({ field: 'list', op, value: String(id) });

async function matching(rules: SegmentRules): Promise<number[]> {
	const c = compileSegment(rules);
	return (await db.prepare(c.sql).bind(...c.binds).all<{ id: number }>()).results.map((r) => r.id).sort((a, b) => a - b);
}

async function makeScore(): Promise<number> {
	const v = validateScore({ name: `Meaning ${++seq}`, decay_mode: 'none', bands: '[{"label":"Hot","min":50}]' });
	if (!v.ok) throw new Error(v.error);
	const r = await createScore(db, v.value);
	if (!r.ok) throw new Error(r.error);
	return r.id;
}

describe('1: tag rename and merge rewrite every rule store', () => {
	type Stores = { entry: number; wait: number; score: number };

	/** The three stores #839 adds, each with one tag rule on `tag` (op `has` or `not`). */
	async function stores(tag: string, op: 'has' | 'not'): Promise<Stores> {
		const set = { match: 'all', rules: [{ field: 'tag', op, value: tag }] };
		const entry = await idOf("INSERT INTO automations (name, status, entry_rules) VALUES (?, 'draft', ?) RETURNING id", `Entry ${op} ${++seq}`, JSON.stringify(set));
		const auto = await idOf("INSERT INTO automations (name, status) VALUES (?, 'draft') RETURNING id", `Wait ${op} ${++seq}`);
		const wait = await idOf(
			"INSERT INTO automation_steps (automation_id, position, delay_before_seconds, subject, body_md, from_email, type, wait_config) VALUES (?, 1, 0, '', '', '', 'wait', ?) RETURNING id",
			auto,
			JSON.stringify({ mode: 'rules', rules: set, timeout_seconds: 7200 })
		);
		const s = await makeScore();
		const score = await idOf("INSERT INTO score_rules (score_id, kind, rules, points) VALUES (?, 'condition', ?, 10) RETURNING id", s, JSON.stringify(set));
		return { entry, wait, score };
	}

	/** Who each store's rules match now, and the tag name each one names. */
	async function read(s: Stores, ids: number[]) {
		const entryJson = (await one<{ entry_rules: string }>('SELECT entry_rules FROM automations WHERE id = ?', s.entry)).entry_rules;
		const waitCfg = JSON.parse((await one<{ wait_config: string }>('SELECT wait_config FROM automation_steps WHERE id = ?', s.wait)).wait_config);
		const scoreSet = JSON.parse((await one<{ rules: string }>('SELECT rules FROM score_rules WHERE id = ?', s.score)).rules) as SegmentRules;
		const entrySet = parseGateRules(entryJson)!;
		const waitSet = parseGateRules(JSON.stringify(waitCfg.rules))!;
		return {
			names: [entrySet.rules[0].value, waitSet.rules[0].value, scoreSet.rules[0].value],
			entry: await contactsMatchingRules(db, entrySet, ids),
			wait: await contactsMatchingRules(db, waitSet, ids),
			score: (await matching(scoreSet)).filter((id) => ids.includes(id))
		};
	}

	for (const op of ['has', 'not'] as const) {
		it(`rename: "${op}" rules in contact conditions, rules waits and scoring conditions match the same people`, async () => {
			const [a, b] = [await contact('a@rename.example'), await contact('b@rename.example')];
			const vip = await group('VIP', 'tag');
			await join(vip, a);
			const s = await stores('VIP', op);
			const before = await read(s, [a, b]);
			expect(before.entry).toEqual(op === 'has' ? [a] : [b]);
			expect(before.wait).toEqual(before.entry);
			expect(before.score).toEqual(before.entry);

			const r = await renameGroup(db, vip, 'Gold', 'tag');
			expect(r.ok).toBe(true);
			const after = await read(s, [a, b]);
			expect(after.names).toEqual(['Gold', 'Gold', 'Gold']);
			expect({ entry: after.entry, wait: after.wait, score: after.score }).toEqual({ entry: before.entry, wait: before.wait, score: before.score });
		});

		it(`merge: "${op}" rules follow the tag they were merged into and match the same people`, async () => {
			const [a, b] = [await contact('a@merge.example'), await contact('b@merge.example')];
			const vip = await group('VIP', 'tag');
			const gold = await group('Gold', 'tag');
			await join(vip, a);
			const s = await stores('VIP', op);
			const before = await read(s, [a, b]);

			const r = await mergeGroups(db, { intoId: gold }, [vip], 'tag');
			expect(r.ok).toBe(true);
			const after = await read(s, [a, b]);
			expect(after.names).toEqual(['Gold', 'Gold', 'Gold']);
			expect({ entry: after.entry, wait: after.wait, score: after.score }).toEqual({ entry: before.entry, wait: before.wait, score: before.score });
		});
	}
});

describe('2: an email step a condition names', () => {
	const email = (subject: string) => ({ subject, from_email: 'alan@ourco.example', body_md: 'Hi' });

	async function flow(): Promise<{ aid: number; mail: number }> {
		const made = await createAutomation(db, { name: `Flow ${++seq}` }, actor);
		if (!made.ok) throw new Error(made.error);
		const mail = await addStep(db, made.data.automation_id, { type: 'email', fields: email('Welcome') }, actor);
		if (!mail.ok) throw new Error(mail.error);
		return { aid: made.data.automation_id, mail: mail.data.step_id };
	}
	const stepCount = async (aid: number) => (await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_steps WHERE automation_id = ?', aid)).n;

	it('a Condition rule ("did not click step 1") refuses the delete and names the step', async () => {
		const { aid, mail } = await flow();
		const br = await addStep(
			db,
			aid,
			{ type: 'branch', fields: { condition: { kind: 'rules', match: 'all', rules: [{ field: 'step_clicked', op: 'no', value: String(mail) }] } } },
			actor
		);
		if (!br.ok) throw new Error(br.error);
		const r = await deleteStep(db, aid, { step_id: mail }, actor);
		expect(r).toEqual({ ok: false, status: 409, error: 'Step 2 uses this email in a condition. Change or remove that condition first, then delete this step.' });
		expect(await stepCount(aid)).toBe(2);
		// Remove the condition first, then the email goes.
		expect((await deleteStep(db, aid, { step_id: br.data.step_id }, actor)).ok).toBe(true);
		expect((await deleteStep(db, aid, { step_id: mail }, actor)).ok).toBe(true);
	});

	it('the legacy opened gate refuses the delete', async () => {
		const { aid, mail } = await flow();
		const br = await addStep(db, aid, { type: 'branch', fields: { condition: { kind: 'opened', step_id: mail } } }, actor);
		if (!br.ok) throw new Error(br.error);
		const r = await deleteStep(db, aid, { step_id: mail }, actor);
		expect(r.ok).toBe(false);
		expect(!r.ok && r.error).toMatch(/^Step 2 uses this email in a condition\./);
	});

	it('a rules wait naming the step refuses the delete', async () => {
		const { aid, mail } = await flow();
		await db
			.prepare("INSERT INTO automation_steps (automation_id, position, delay_before_seconds, subject, body_md, from_email, type, wait_config) VALUES (?, 99, 0, '', '', '', 'wait', ?)")
			.bind(aid, JSON.stringify({ mode: 'rules', rules: { match: 'all', rules: [{ field: 'step_opened', op: 'yes', value: String(mail) }] } }))
			.run();
		const r = await deleteStep(db, aid, { step_id: mail }, actor);
		expect(r.ok).toBe(false);
		expect(!r.ok && r.error).toMatch(/^Step 2 uses this email in a condition\./);
	});

	it('a branch whose own condition names an email inside it can be deleted whole; one named from outside it cannot', async () => {
		const { aid, mail } = await flow();
		const br = await addStep(db, aid, { type: 'branch', fields: { condition: { kind: 'opened', step_id: mail } } }, actor);
		if (!br.ok) throw new Error(br.error);
		const inner = await addStep(db, aid, { type: 'email', parent_step_id: br.data.step_id, branch_label: 'yes', fields: email('Thanks') }, actor);
		if (!inner.ok) throw new Error(inner.error);
		// A Condition after the branch checks the email inside it.
		const after = await addStep(
			db,
			aid,
			{ type: 'branch', fields: { condition: { kind: 'rules', match: 'all', rules: [{ field: 'step_opened', op: 'no', value: String(inner.data.step_id) }] } } },
			actor
		);
		if (!after.ok) throw new Error(after.error);
		const refused = await deleteStep(db, aid, { step_id: br.data.step_id }, actor);
		expect(refused.ok).toBe(false);
		expect(!refused.ok && refused.error).toMatch(/uses an email in the lanes of this step in a condition/);
		// Once that outside condition is gone, the branch (its condition names only an email outside it) goes.
		expect((await deleteStep(db, aid, { step_id: after.data.step_id }, actor)).ok).toBe(true);
		expect((await deleteStep(db, aid, { step_id: br.data.step_id }, actor)).ok).toBe(true);
	});

	it('a rule naming a step that is already gone: "opened" is false, "did not open" is unknown and matches nobody; activation names it', async () => {
		const a = await contact('a@gone-step.example');
		const { mail } = await flow();
		const gone = { field: 'step_opened', op: 'no', value: '987654' };
		const goneYes = { ...gone, op: 'yes' };
		const h = await loadRuleHealth(db);
		expect(h.stepMissing(987654)).toBe(true);
		expect(h.stepMissing(mail)).toBe(false);
		expect(h.ruleSetUnknown([gone])).toBe(true);
		expect(h.ruleSetUnknown([goneYes])).toBe(false);
		expect(await contactsMatchingRules(db, parseGateRules(JSON.stringify({ match: 'all', rules: [gone] }))!, [a])).toEqual([]);
		expect(await contactsMatchingRules(db, parseGateRules(JSON.stringify({ match: 'all', rules: [goneYes] }))!, [a])).toEqual([]);
		// An existing step the contact never opened: "did not open" is true as before.
		expect(await contactsMatchingRules(db, parseGateRules(JSON.stringify({ match: 'all', rules: [{ ...gone, value: String(mail) }] }))!, [a])).toEqual([a]);

		const aid = await idOf("INSERT INTO automations (name, status) VALUES ('Gone step', 'draft') RETURNING id");
		await db
			.prepare("INSERT INTO automation_steps (automation_id, position, delay_before_seconds, subject, body_md, from_email, type, gate_rules) VALUES (?, 1, 0, '', '', '', 'branch', ?)")
			.bind(aid, JSON.stringify({ match: 'all', rules: [gone] }))
			.run();
		const problems = await activationProblems(db, aid);
		expect(problems.some((p) => /that email step no longer exists/.test(p.message))).toBe(true);
		expect((await brokenAttention(db)).automations.some((x) => x.id === aid)).toBe(true);
	});
});

describe('3: a segment rule naming a segment built from rules', () => {
	it('the shared check refuses it with a plain message; a hand-picked group passes', async () => {
		const vips = await segment({ match: 'all', rules: [{ field: 'subscribed', op: 'yes' }] }, 'VIPs');
		const picked = await group('Picked', 'segment');
		const list = await group('Customers');
		const raw = (rules: object[]) => JSON.stringify({ match: 'all', rules });
		const refused = await checkSegmentRulesIn(db, raw([inList(vips, 'not')]));
		expect(refused).toEqual({
			ok: false,
			error:
				'Condition 1 names «VIPs», a segment built from rules. Inside a segment, "is in" and "is not in" can use a list, a tag, a company or a hand-picked segment. Copy that segment\'s conditions here instead, or turn it into a hand-picked segment first.'
		});
		expect((await checkSegmentRulesIn(db, raw([{ field: 'subscribed', op: 'yes' }, inList(vips)]))).ok).toBe(false);
		expect((await checkSegmentRulesIn(db, raw([inList(picked, 'not'), inList(list)]))).ok).toBe(true);
		// The segment being saved can't name itself (it is built from rules once saved).
		expect((await checkSegmentRulesIn(db, raw([inList(picked)]), { id: picked, name: 'Picked' })).ok).toBe(false);
		// The sync form, given the names, says the same.
		expect(checkSegmentRules(raw([inList(vips)]), { ruleSegments: new Map([[vips, 'VIPs']]) }).ok).toBe(false);
		expect(await ruleSegmentProblem(db, [inList(vips)])).toMatch(/^Condition 1 names «VIPs»/);
		expect(await ruleSegmentProblem(db, [inList(list, 'not')])).toBeNull();
	});

	it('one stored before matches nobody (not everyone), and the segment is broken and listed under Needs attention', async () => {
		const [a, b] = [await contact('a@nested.example'), await contact('b@nested.example')];
		const vips = await segment({ match: 'all', rules: [{ field: 'subscribed', op: 'no' }] }, 'VIPs');
		// Rows kept from before VIPs had rules never count either.
		await join(vips, a);
		const notIn = await segment({ match: 'all', rules: [inList(vips, 'not')] }, 'Not VIPs');
		const isIn = await segment({ match: 'all', rules: [inList(vips)] }, 'In VIPs');
		expect(await matching({ match: 'all', rules: [inList(vips, 'not')] })).toEqual([]);
		expect(await matching({ match: 'all', rules: [inList(vips)] })).toEqual([]);

		const h = await loadRuleHealth(db);
		expect(h.brokenSegments.has(notIn)).toBe(true);
		expect(h.brokenSegments.has(isIn)).toBe(true);
		expect(h.brokenSegments.has(vips)).toBe(false);
		const cause = brokenCause(h, notIn)!;
		expect(cause.ruleBased).toEqual([{ id: vips, name: 'VIPs' }]);
		expect(cause.own).toEqual([]);
		expect(brokenCauseSummary(cause)).toBe('It names «VIPs», a segment built from rules.');
		const attention = await brokenAttention(db);
		// By name: "In VIPs", then "Not VIPs".
		expect(attention.segments.map((s) => s.id)).toEqual([isIn, notIn]);
		expect(attention.segments.find((s) => s.id === notIn)?.why).toBe('It names «VIPs», a segment built from rules.');
		// Automation conditions still follow the named segment's rules (not broken there).
		expect(h.ruleSetUnknown([inList(vips, 'not')])).toBe(false);
		expect(await contactsMatchingRules(db, parseGateRules(JSON.stringify({ match: 'all', rules: [inList(vips, 'not')] }))!, [a, b])).toEqual([a, b]);
	});

	it('the report builder does not offer rule-based segments, and Save as live segment refuses one', async () => {
		const vips = await segment({ match: 'all', rules: [{ field: 'subscribed', op: 'yes' }] }, 'VIPs');
		const picked = await group('Picked', 'segment');
		const list = await group('Customers');
		const pickers = await loadPickers(db);
		const ids = pickers.groups.map((g) => g.id);
		expect(ids).toContain(picked);
		expect(ids).toContain(list);
		expect(ids).not.toContain(vips);

		const admin = await one<{ id: number }>("SELECT id FROM users WHERE github_login = 'ourco-admin'");
		const spec = parseReportSpec({ entity: 'contacts', filters: { match: 'all', rules: [inList(vips, 'not')] }, columns: ['email'], limit: 25 });
		const body = new FormData();
		body.set('spec', JSON.stringify(spec));
		body.set('name', 'From report');
		const event = {
			request: new Request('https://crm.test/reports/new', { method: 'POST', body }),
			url: new URL('https://crm.test/reports/new'),
			params: {},
			locals: { user: { id: admin.id, role: 'admin' } },
			platform: { env }
		} as any;
		const res = await newReportActions.saveSegment(event);
		expect(res).toMatchObject({ status: 400, data: { audienceError: expect.stringMatching(/^Condition 1 names «VIPs», a segment built from rules\./) } });
		expect(await db.prepare("SELECT 1 FROM lists WHERE name = 'From report'").first()).toBeNull();
	});

	it("the assistant's create_segment and update_segment_rules refuse it", async () => {
		const vips = await segment({ match: 'all', rules: [{ field: 'subscribed', op: 'yes' }] }, 'VIPs');
		const own = await segment({ match: 'all', rules: [{ field: 'subscribed', op: 'no' }] }, 'Own');
		const admin = await one<{ id: number; github_login: string }>("SELECT id, github_login FROM users WHERE github_login = 'ourco-admin'");
		const threadId = await createThread(db, admin.id, modelInfo('claude-sonnet-5-5')!.id, 'medium', 'test 839');
		const ctx: ToolContext = {
			db,
			user: { id: admin.id, github_login: admin.github_login, role: 'admin', name: null, avatar_url: null, tourSeen: true, navLayout: 'top', passwordSetAt: null, mustChangePassword: false } as any,
			baseUrl: 'https://app.test',
			now: NOW,
			threadId
		};
		const created = await runTool(ctx, 'create_segment', { name: 'Nested', rules: [inList(vips, 'not')] }, TOOLS, 'tu_839_1');
		expect(created.ok).toBe(false);
		expect(created.content).toMatch(/^Condition 1 names «VIPs», a segment built from rules\./);
		expect(await db.prepare("SELECT 1 FROM lists WHERE name = 'Nested'").first()).toBeNull();

		const updated = await runTool(ctx, 'update_segment_rules', { segment_id: own, rules: [inList(vips)] }, TOOLS, 'tu_839_2');
		expect(updated.ok).toBe(false);
		expect(updated.content).toMatch(/^Condition 1 names «VIPs», a segment built from rules\./);
		expect((await one<{ rules: string }>('SELECT rules FROM lists WHERE id = ?', own)).rules).toBe(JSON.stringify({ match: 'all', rules: [{ field: 'subscribed', op: 'no' }] }));
	});
});

describe('review: a legacy opened / clicked Condition on an email step that is gone', () => {
	it('pauses (unknown, not NO), is named by activation, and is listed under Needs attention', async () => {
		const a = await contact('a@legacy-gone.example');
		const aid = await idOf("INSERT INTO automations (name, status) VALUES ('Legacy gone', 'draft') RETURNING id");
		for (const kind of ['opened', 'clicked']) {
			const st = await idOf(
				"INSERT INTO automation_steps (automation_id, position, delay_before_seconds, subject, body_md, from_email, type, gate_kind, gate_ref_id) VALUES (?, ?, 0, '', '', '', 'branch', ?, 987655) RETURNING id",
				aid,
				kind === 'opened' ? 1 : 2,
				kind
			);
			const row = await one<Record<string, unknown>>('SELECT * FROM automation_steps WHERE id = ?', st);
			expect(await previewBranch(db, row as any, a, 1)).toBe('unknown');
		}
		const problems = await activationProblems(db, aid);
		expect(problems.filter((p) => /email step no longer exists/i.test(p.message)).length).toBe(2);
		const attention = await brokenAttention(db);
		expect(attention.automations.find((x) => x.id === aid)?.parts).toEqual(['condition_step']);
	});

	it('an existing email step still decides YES / NO as before', async () => {
		const a = await contact('a@legacy-ok.example');
		const made = await createAutomation(db, { name: `Legacy ok ${++seq}` }, actor);
		if (!made.ok) throw new Error(made.error);
		const mail = await addStep(db, made.data.automation_id, { type: 'email', fields: { subject: 'Hi', from_email: 'alan@ourco.example', body_md: 'Hi' } }, actor);
		if (!mail.ok) throw new Error(mail.error);
		const br = await addStep(db, made.data.automation_id, { type: 'branch', fields: { condition: { kind: 'opened', step_id: mail.data.step_id } } }, actor);
		if (!br.ok) throw new Error(br.error);
		const row = await one<Record<string, unknown>>('SELECT * FROM automation_steps WHERE id = ?', br.data.step_id);
		expect(await previewBranch(db, row as any, a, 1)).toBe('no');
		expect((await brokenAttention(db)).automations.some((x) => x.id === made.data.automation_id)).toBe(false);
	});
});

describe('review: rename and merge are one batch with every rule rewrite', () => {
	/** `db`, except every batch also runs a statement that fails, so the whole batch is undone. */
	const failing = {
		prepare: (sql: string) => db.prepare(sql),
		batch: (stmts: D1PreparedStatement[]) => db.batch([...stmts, db.prepare('INSERT INTO no_such_table_839 (x) VALUES (1)')])
	} as unknown as D1Database;

	it('a rewrite that fails leaves the rename undone (no "does not have VIP" left naming a tag nobody has)', async () => {
		const vip = await group('VIP', 'tag');
		const set = JSON.stringify({ match: 'all', rules: [{ field: 'tag', op: 'not', value: 'VIP' }] });
		const seg = await segment({ match: 'all', rules: [{ field: 'tag', op: 'not', value: 'VIP' }] });
		const auto = await idOf("INSERT INTO automations (name, status, entry_rules) VALUES ('Not VIP', 'draft', ?) RETURNING id", set);
		await expect(renameGroup(failing, vip, 'Gold', 'tag')).rejects.toThrow();
		expect((await one<{ name: string }>('SELECT name FROM lists WHERE id = ?', vip)).name).toBe('VIP');
		expect((await one<{ rules: string }>('SELECT rules FROM lists WHERE id = ?', seg)).rules).toContain('"VIP"');
		expect((await one<{ entry_rules: string }>('SELECT entry_rules FROM automations WHERE id = ?', auto)).entry_rules).toBe(set);
	});

	it('a merge that fails moves nothing and deletes nothing', async () => {
		const [a] = [await contact('a@merge-fail.example')];
		const vip = await group('VIP', 'tag');
		const gold = await group('Gold', 'tag');
		await join(vip, a);
		const seg = await segment({ match: 'all', rules: [{ field: 'tag', op: 'has', value: 'VIP' }] });
		await expect(mergeGroups(failing, { intoId: gold }, [vip], 'tag')).rejects.toThrow();
		expect(await db.prepare('SELECT 1 FROM lists WHERE id = ?').bind(vip).first()).not.toBeNull();
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM list_members WHERE list_id = ?', gold)).n).toBe(0);
		expect((await one<{ rules: string }>('SELECT rules FROM lists WHERE id = ?', seg)).rules).toContain('"VIP"');
	});

	it('a merge into a new name that fails leaves no new tag behind', async () => {
		const vip = await group('VIP', 'tag');
		await expect(mergeGroups(failing, { newName: 'Brand new' }, [vip], 'tag')).rejects.toThrow();
		expect(await db.prepare("SELECT 1 FROM lists WHERE name = 'Brand new'").first()).toBeNull();
	});
});

describe('review: tag names are matched the way each reader matches them', () => {
	it('rename: a scoring / segment / report rule "has vip" (stored tag "VIP") still names nobody; automation and form rules follow', async () => {
		const a = await contact('a@case.example');
		const vip = await group('VIP', 'tag');
		await join(vip, a);
		const lowerSet = { match: 'all' as const, rules: [{ field: 'tag', op: 'has', value: 'vip' }] };
		const seg = await segment(lowerSet);
		const s = await makeScore();
		const sr = await idOf("INSERT INTO score_rules (score_id, kind, rules, points) VALUES (?, 'condition', ?, 10) RETURNING id", s, JSON.stringify(lowerSet));
		const rep = await idOf(
			"INSERT INTO reports (name, spec) VALUES ('M839 case', ?) RETURNING id",
			JSON.stringify({ entity: 'contacts', filters: lowerSet, columns: ['email'], limit: 25 })
		);
		const auto = await idOf("INSERT INTO automations (name, status, entry_rules) VALUES ('Case', 'draft', ?) RETURNING id", JSON.stringify(lowerSet));
		expect(await matching(lowerSet)).toEqual([]); // exact: "vip" is not "VIP"
		expect(await contactsMatchingRules(db, parseGateRules(JSON.stringify(lowerSet))!, [a])).toEqual([a]); // ignoring case

		expect((await renameGroup(db, vip, 'Gold', 'tag')).ok).toBe(true);
		for (const [sql, id] of [
			['SELECT rules AS j FROM lists WHERE id = ?', seg],
			['SELECT rules AS j FROM score_rules WHERE id = ?', sr]
		] as const) {
			const set = JSON.parse((await one<{ j: string }>(sql, id)).j) as SegmentRules;
			expect(set.rules[0].value).toBe('vip');
			expect(await matching(set)).toEqual([]);
		}
		expect(JSON.parse((await one<{ spec: string }>('SELECT spec FROM reports WHERE id = ?', rep)).spec).filters.rules[0].value).toBe('vip');
		const entry = parseGateRules((await one<{ entry_rules: string }>('SELECT entry_rules FROM automations WHERE id = ?', auto)).entry_rules)!;
		expect(entry.rules[0].value).toBe('Gold');
		expect(await contactsMatchingRules(db, entry, [a])).toEqual([a]);
	});

	it('rename and merge refuse while another tag differs only by capital letters', async () => {
		const vip = await group('VIP', 'tag');
		await group('vip', 'tag');
		const gold = await group('Gold', 'tag');
		const r = await renameGroup(db, vip, 'Platinum', 'tag');
		expect(r.ok).toBe(false);
		expect(!r.ok && r.error).toMatch(/^Another tag, “vip”, has the same name apart from capital letters\./);
		const m = await mergeGroups(db, { intoId: gold }, [vip], 'tag');
		expect(m.ok).toBe(false);
		expect((await one<{ name: string }>('SELECT name FROM lists WHERE id = ?', vip)).name).toBe('VIP');
	});
});

describe('review: forms, reports and saved views follow a rename or merge', () => {
	const formSpec = (tag: string, listId: number) => ({
		fields: [],
		pages: [],
		outcomes: [
			{ id: 'o1', when: { match: 'all', rules: [{ field: 'contact.has_tag', op: 'neq', value: tag }] }, actions: [{ type: 'enroll_automation', automation_id: 1 }] },
			{ id: 'o2', when: { match: 'all', rules: [{ field: 'contact.in_list', op: 'eq', value: String(listId) }] }, actions: [{ type: 'add_tag', tag }, { type: 'add_to_list', list_id: listId }] }
		],
		settings: {}
	});

	it('rename: "does not have Customer then enroll" keeps meaning; add / remove tag actions follow', async () => {
		const customer = await group('Customer', 'tag');
		const list = await group('Newsletter');
		const form = await idOf("INSERT INTO forms (name, slug, status, spec) VALUES ('Signup', 'm839-rename', 'draft', ?) RETURNING id", JSON.stringify(formSpec('customer', list)));
		const before = (contactTags: string[]) => ({ tags: contactTags, has_tag: contactTags, in_list: [] as string[] });
		expect((await renameGroup(db, customer, 'Client', 'tag')).ok).toBe(true);
		const spec = JSON.parse((await one<{ spec: string }>('SELECT spec FROM forms WHERE id = ?', form)).spec);
		expect(spec.outcomes[0].when.rules[0].value).toBe('Client');
		expect(spec.outcomes[1].actions[0]).toEqual({ type: 'add_tag', tag: 'Client' });
		expect(spec.outcomes[1].actions[1]).toEqual({ type: 'add_to_list', list_id: list }); // a list id: untouched by a tag rename
		// A contact who has the tag (now Client, read lowercased) does not match "does not have".
		expect(evaluateRuleSet(spec.outcomes[0].when as FormRuleSet, {}, before(['client']))).toBe(false);
		expect(evaluateRuleSet(spec.outcomes[0].when as FormRuleSet, {}, before([]))).toBe(true);
	});

	it('merge: form list rules and actions, report audience filters and saved views follow the merged list', async () => {
		const a = await group('Old list');
		const b = await group('Kept list');
		const form = await idOf("INSERT INTO forms (name, slug, status, spec) VALUES ('Signup', 'm839-merge', 'draft', ?) RETURNING id", JSON.stringify(formSpec('x', a)));
		const rep = await idOf(
			"INSERT INTO reports (name, spec) VALUES ('M839 audience', ?) RETURNING id",
			JSON.stringify({ entity: 'campaigns', filters: { match: 'all', rules: [] }, entityFilters: [{ field: 'audience', op: 'is', value: String(a) }], columns: ['subject'], limit: 25 })
		);
		const view = await idOf("INSERT INTO contact_views (name, filter) VALUES ('M839 view', ?) RETURNING id", JSON.stringify({ in: String(a), tier: 'hot' }));
		const r = await mergeGroups(db, { intoId: b }, [a], 'list');
		expect(r.ok).toBe(true);
		const spec = JSON.parse((await one<{ spec: string }>('SELECT spec FROM forms WHERE id = ?', form)).spec);
		expect(spec.outcomes[1].when.rules[0].value).toBe(String(b));
		expect(spec.outcomes[1].actions[1]).toEqual({ type: 'add_to_list', list_id: b });
		expect(JSON.parse((await one<{ spec: string }>('SELECT spec FROM reports WHERE id = ?', rep)).spec).entityFilters[0].value).toBe(String(b));
		expect(JSON.parse((await one<{ filter: string }>('SELECT filter FROM contact_views WHERE id = ?', view)).filter)).toEqual({ in: String(b), tier: 'hot' });
	});

	it('merge by id: entry rules, rules waits and scoring conditions naming the merged tag by id follow it', async () => {
		const vip = await group('VIP', 'tag');
		const gold = await group('Gold', 'tag');
		const set = JSON.stringify({ match: 'all', rules: [inList(vip, 'not')] });
		const entry = await idOf("INSERT INTO automations (name, status, entry_rules) VALUES ('By id', 'draft', ?) RETURNING id", set);
		const wait = await idOf(
			"INSERT INTO automation_steps (automation_id, position, delay_before_seconds, subject, body_md, from_email, type, wait_config) VALUES (?, 1, 0, '', '', '', 'wait', ?) RETURNING id",
			entry,
			JSON.stringify({ mode: 'rules', rules: JSON.parse(set), timeout_seconds: 7200 })
		);
		const sr = await idOf("INSERT INTO score_rules (score_id, kind, rules, points) VALUES (?, 'condition', ?, 10) RETURNING id", await makeScore(), set);
		expect((await mergeGroups(db, { intoId: gold }, [vip], 'tag')).ok).toBe(true);
		const want = String(gold);
		expect(JSON.parse((await one<{ entry_rules: string }>('SELECT entry_rules FROM automations WHERE id = ?', entry)).entry_rules).rules[0].value).toBe(want);
		expect(JSON.parse((await one<{ wait_config: string }>('SELECT wait_config FROM automation_steps WHERE id = ?', wait)).wait_config).rules.rules[0].value).toBe(want);
		expect(JSON.parse((await one<{ rules: string }>('SELECT rules FROM score_rules WHERE id = ?', sr)).rules).rules[0].value).toBe(want);
	});
});

describe('review: a merge refuses while one set of conditions names two of the groups', () => {
	for (const match of ['any', 'all'] as const) {
		it(`"has VIP ${match === 'any' ? 'or' : 'and'} does not have Gold" refuses the merge, naming where`, async () => {
			const vip = await group('VIP', 'tag');
			const gold = await group('Gold', 'tag');
			const rules: SegmentRules = { match, rules: [{ field: 'tag', op: 'has', value: 'VIP' }, { field: 'tag', op: 'not', value: 'Gold' }] };
			await segment(rules, 'Both');
			const r = await mergeGroups(db, { intoId: gold }, [vip], 'tag');
			expect(r).toEqual({
				ok: false,
				error: "These can't be merged: segment «Both» uses two of these tags in the same set of conditions, so merging would change who it matches. Change those conditions first."
			});
			expect(await db.prepare('SELECT 1 FROM lists WHERE id = ?').bind(vip).first()).not.toBeNull();
		});
	}

	it('an automation rule naming both (by name and by id) refuses too; a merge into a new name checks it as well', async () => {
		const vip = await group('VIP', 'tag');
		const gold = await group('Gold', 'tag');
		await idOf(
			"INSERT INTO automations (name, status, entry_rules) VALUES ('Both auto', 'draft', ?) RETURNING id",
			JSON.stringify({ match: 'any', rules: [{ field: 'tag', op: 'has', value: 'vip' }, inList(gold, 'not')] })
		);
		const r = await mergeGroups(db, { intoId: gold }, [vip], 'tag');
		expect(!r.ok && r.error).toMatch(/the contact conditions of «Both auto»/);
		const fresh = await mergeGroups(db, { newName: 'Gold' }, [vip], 'tag');
		expect(fresh.ok).toBe(false);
	});
});

describe('review: merge where a contact already had the surviving tag', () => {
	it('keeps one membership, counts the duplicate, and "has VIP" now reads "has Gold"', async () => {
		const [a, b, c] = [await contact('a@dup.example'), await contact('b@dup.example'), await contact('c@dup.example')];
		const vip = await group('VIP', 'tag');
		const gold = await group('Gold', 'tag');
		await join(vip, a, b);
		await join(gold, b, c);
		const set = { match: 'all' as const, rules: [{ field: 'tag', op: 'has', value: 'VIP' }] };
		const seg = await segment(set);
		const r = await mergeGroups(db, { intoId: gold }, [vip], 'tag');
		expect(r.ok && { added: r.membersAdded, duplicates: r.duplicates }).toEqual({ added: 1, duplicates: 1 });
		expect((await db.prepare('SELECT contact_id FROM list_members WHERE list_id = ? ORDER BY contact_id').bind(gold).all<{ contact_id: number }>()).results.map((x) => x.contact_id)).toEqual([a, b, c]);
		const after = JSON.parse((await one<{ rules: string }>('SELECT rules FROM lists WHERE id = ?', seg)).rules) as SegmentRules;
		expect(after.rules[0].value).toBe('Gold');
		// The merge says VIP and Gold are one tag: the rule now matches everyone who has it.
		expect(await matching(after)).toEqual([a, b, c]);
	});
});

describe('review: a hand-picked segment other segments name cannot be given rules', () => {
	it('the shared check refuses and lists them; one nothing names may get rules', async () => {
		const picked = await group('Picked', 'segment');
		const free = await group('Free', 'segment');
		await segment({ match: 'all', rules: [inList(picked, 'not')] }, 'Uses picked');
		await idOf("INSERT INTO score_rules (score_id, kind, rules, points) VALUES (?, 'condition', ?, 5) RETURNING id", await makeScore(), JSON.stringify({ match: 'all', rules: [inList(picked)] }));
		const raw = JSON.stringify({ match: 'all', rules: [{ field: 'subscribed', op: 'yes' }] });
		const r = await checkSegmentRulesIn(db, raw, { id: picked, name: 'Picked' });
		expect(r.ok).toBe(false);
		expect(!r.ok && r.error).toMatch(/^«Picked» can't be given rules while the segment «Uses picked», a scoring condition of «Meaning \d+» name it in an "is in" or "is not in" condition/);
		expect((await checkSegmentRulesIn(db, raw, { id: free, name: 'Free' })).ok).toBe(true);
		// Already built from rules: nothing changes for the conditions naming it, so no refusal here.
		const ruled = await segment({ match: 'all', rules: [{ field: 'subscribed', op: 'no' }] }, 'Ruled');
		await segment({ match: 'all', rules: [inList(ruled)] }, 'Names ruled');
		expect(await handPickedNamedProblem(db, { id: ruled, name: 'Ruled' })).toBeNull();
	});
});

describe('review: a broken segment never shows a count from before it broke', () => {
	it('the groups rail counts it afresh (what its rules match now), not the cached number', async () => {
		await contact('a@count.example');
		const vips = await segment({ match: 'all', rules: [{ field: 'subscribed', op: 'yes' }] }, 'VIPs');
		const nested = await segment({ match: 'all', rules: [inList(vips)] }, 'Nested');
		// Cached a moment ago, as counted from VIPs' old stored members.
		await db.prepare('UPDATE lists SET member_count = 5, member_count_at = datetime(?) WHERE id = ?').bind(NOW.toISOString().slice(0, 19).replace('T', ' '), nested).run();
		expect((await loadRuleHealth(db)).brokenSegments.has(nested)).toBe(true);
		const g = await loadContactGroups(db, { now: NOW });
		expect(g.segment.find((s) => s.id === nested)?.count).toBe(0);
		expect((await one<{ member_count: number }>('SELECT member_count FROM lists WHERE id = ?', nested)).member_count).toBe(0);
	});
});

describe('second review: merge refusals', () => {
	const campaign = (subject: string, status: string) =>
		idOf("INSERT INTO campaigns (subject, body_md, body_html, from_email, status) VALUES (?, 'x', 'x', 'alan@ourco.example', ?) RETURNING id", subject, status);
	const audience = (cid: number, listId: number, mode: 'include' | 'exclude') =>
		db.prepare('INSERT INTO campaign_audiences (campaign_id, list_id, mode) VALUES (?, ?, ?)').bind(cid, listId, mode).run();

	it('a public topic merged into a list that is not one is refused; into a topic it is allowed', async () => {
		const topic = await idOf("INSERT INTO lists (name, kind, public_topic) VALUES ('Product news', 'list', 1) RETURNING id");
		const plain = await group('Plain');
		const r = await mergeGroups(db, { intoId: plain }, [topic], 'list');
		expect(r).toEqual({
			ok: false,
			error: '“Product news” is a topic on the preference page and “Plain” is not. Merging would drop its opt-outs and its place on that page. Make “Plain” a topic first, or merge into a topic.'
		});
		expect((await mergeGroups(db, { newName: 'Brand new list' }, [topic], 'list')).ok).toBe(false);
		const other = await idOf("INSERT INTO lists (name, kind, public_topic) VALUES ('Other topic', 'list', 1) RETURNING id");
		const c = await contact('a@topic-merge.example');
		await db.prepare('INSERT INTO topic_optouts (contact_id, list_id) VALUES (?, ?)').bind(c, topic).run();
		expect((await mergeGroups(db, { intoId: other }, [topic], 'list')).ok).toBe(true);
		expect(await db.prepare('SELECT 1 FROM topic_optouts WHERE contact_id = ? AND list_id = ?').bind(c, other).first()).not.toBeNull();
	});

	it('exit goals "gets VIP" and "loses Gold" refuse the merge', async () => {
		const vip = await group('VIP', 'tag');
		const gold = await group('Gold', 'tag');
		await idOf(
			"INSERT INTO automations (name, status, exit_rules) VALUES ('Goals', 'draft', ?) RETURNING id",
			JSON.stringify([{ kind: 'tag', tag: 'VIP', tag_id: vip }, { kind: 'no_tag', tag: 'Gold', tag_id: gold }])
		);
		const r = await mergeGroups(db, { intoId: gold }, [vip], 'tag');
		expect(!r.ok && r.error).toMatch(/the exit goals of «Goals» uses two of these tags/);
	});

	it('an include / exclude split blocks whatever the campaign status (sent, canceled and later reopened), and follows segment rules one level', async () => {
		const a = await group('List A');
		const b = await group('List B');
		const sent = await campaign('Sent long ago', 'sent');
		await audience(sent, a, 'include');
		await audience(sent, b, 'exclude');
		// A sent campaign can be duplicated with its audience: merging would lose its exclusion.
		const r1 = await mergeGroups(db, { intoId: b }, [a], 'list');
		expect(!r1.ok && r1.error).toMatch(/^These can't be merged: “Sent long ago” sends to one of them and excludes another/);
		await db.prepare('DELETE FROM campaign_audiences WHERE campaign_id = ?').bind(sent).run();

		// A canceled, never-sent campaign can be reopened as a draft.
		const canceled = await campaign('Canceled', 'canceled');
		const notInB = await segment({ match: 'all', rules: [inList(b, 'not')] }, 'Not B');
		await audience(canceled, a, 'include');
		await audience(canceled, notInB, 'exclude');
		const r2 = await mergeGroups(db, { intoId: b }, [a], 'list');
		expect(r2).toEqual({
			ok: false,
			error: "These can't be merged: “Canceled” sends to one of them and excludes another (directly or through a segment's rules), and the merged list can't be both. Change that campaign's audience first."
		});
		await db.prepare("UPDATE campaigns SET status = 'draft' WHERE id = ?").bind(canceled).run();
		expect((await mergeGroups(db, { intoId: b }, [a], 'list')).ok).toBe(false);
		await db.prepare('DELETE FROM campaign_audiences WHERE campaign_id = ?').bind(canceled).run();
		expect((await mergeGroups(db, { intoId: b }, [a], 'list')).ok).toBe(true);
	});
});

describe('second review: a rename or merge onto a name rules already use', () => {
	it('segment / scoring / report rules match the name exactly; automation rules, forms, steps and webhook keys ignoring case', async () => {
		const client = await group('Client', 'tag');
		// Exact readers: "customer" is not "Customer", so these don't block.
		await segment({ match: 'all', rules: [{ field: 'tag', op: 'has', value: 'customer' }] }, 'Lower');
		expect((await renameGroup(db, client, 'Customer', 'tag')).ok).toBe(true);
		expect((await renameGroup(db, client, 'Client', 'tag')).ok).toBe(true);

		await segment({ match: 'all', rules: [{ field: 'tag', op: 'has', value: 'Customer' }] }, 'Exact');
		const r = await renameGroup(db, client, 'Customer', 'tag');
		expect(r).toEqual({
			ok: false,
			error: 'segment «Exact» already names “Customer”, a tag that doesn\'t exist yet. Renaming under that name would make it match this tag\'s members. Change that first, or pick another name.'
		});
		await db.prepare("DELETE FROM lists WHERE name = 'Exact'").run();

		await idOf("INSERT INTO automations (name, status, entry_rules) VALUES ('Lower auto', 'draft', ?) RETURNING id", JSON.stringify({ match: 'all', rules: [{ field: 'tag', op: 'not', value: 'customer' }] }));
		const r2 = await renameGroup(db, client, 'Customer', 'tag');
		expect(!r2.ok && r2.error).toMatch(/^the contact conditions of «Lower auto» already names “Customer”/);
		await db.prepare("DELETE FROM automations WHERE name = 'Lower auto'").run();

		await idOf(
			"INSERT INTO forms (name, slug, status, spec) VALUES ('Form', 'm839-target', 'draft', ?) RETURNING id",
			JSON.stringify({ fields: [], pages: [], outcomes: [{ id: 'o', when: null, actions: [{ type: 'add_tag', tag: 'CUSTOMER' }] }], settings: {} })
		);
		const r3 = await renameGroup(db, client, 'Customer', 'tag');
		expect(!r3.ok && r3.error).toMatch(/^a form action already names/);
		await db.prepare("DELETE FROM forms WHERE slug = 'm839-target'").run();

		await db.prepare("INSERT INTO webhook_keys (label, token, default_tags) VALUES ('M839 key', 'tok839', 'customer, x')").run();
		const r4 = await mergeGroups(db, { newName: 'Customer' }, [client], 'tag');
		expect(!r4.ok && r4.error).toMatch(/^the webhook key «M839 key» already names “Customer”, a tag that doesn't exist yet\. Merging under that name/);
		expect(await db.prepare("SELECT 1 FROM lists WHERE name = 'Customer'").first()).toBeNull();
	});

	it('a list renamed to the name a webhook key or the Luma setting uses is refused', async () => {
		const list = await group('Old name');
		await db.prepare("INSERT INTO webhook_keys (label, token, default_list) VALUES ('M839 list key', 'tok839b', 'Newsletter')").run();
		const r = await renameGroup(db, list, 'newsletter', 'list');
		expect(!r.ok && r.error).toMatch(/^the webhook key «M839 list key» already names “newsletter”, a list that doesn't exist yet/);
	});
});

describe('second review: a hand-picked segment named by a report or a form cannot be given rules', () => {
	it('names the report and the form', async () => {
		const picked = await group('Picked', 'segment');
		await idOf("INSERT INTO reports (name, spec) VALUES ('M839 picked', ?) RETURNING id", JSON.stringify({ entity: 'contacts', filters: { match: 'all', rules: [inList(picked, 'not')] }, columns: ['email'], limit: 25 }));
		await idOf(
			"INSERT INTO forms (name, slug, status, spec) VALUES ('Picked form', 'm839-picked', 'draft', ?) RETURNING id",
			JSON.stringify({ fields: [], pages: [], outcomes: [{ id: 'o', when: { match: 'all', rules: [{ field: 'contact.in_list', op: 'eq', value: String(picked) }] }, actions: [] }], settings: {} })
		);
		const r = await handPickedNamedProblem(db, { id: picked, name: 'Picked' });
		expect(r).toMatch(/^«Picked» can't be given rules while the report «M839 picked», the form «Picked form» name it/);
	});
});

describe('second review: an item edited while a rename runs', () => {
	/** `db`, but before the first `times` batches someone saves a segment's rules. */
	const racing = (seg: number, rules: () => string, times: number) => {
		let n = 0;
		return {
			prepare: (sql: string) => db.prepare(sql),
			batch: async (stmts: D1PreparedStatement[]) => {
				if (n++ < times) await db.prepare('UPDATE lists SET rules = ? WHERE id = ?').bind(rules(), seg).run();
				return db.batch(stmts);
			}
		} as unknown as D1Database;
	};

	it('is never overwritten: the rename is tried again on what was saved, and the saved rules follow it', async () => {
		const vip = await group('VIP', 'tag');
		const seg = await segment({ match: 'all', rules: [{ field: 'tag', op: 'has', value: 'VIP' }] });
		const saved = JSON.stringify({ match: 'any', rules: [{ field: 'tag', op: 'not', value: 'VIP' }, { field: 'subscribed', op: 'no' }] });
		const r = await renameGroup(racing(seg, () => saved, 1), vip, 'Gold', 'tag');
		expect(r.ok).toBe(true);
		expect(JSON.parse((await one<{ rules: string }>('SELECT rules FROM lists WHERE id = ?', seg)).rules)).toEqual({
			match: 'any',
			rules: [{ field: 'tag', op: 'not', value: 'Gold' }, { field: 'subscribed', op: 'no' }]
		});
	});

	it('edited again on the second try: nothing is renamed and the message says which item', async () => {
		const vip = await group('VIP', 'tag');
		const seg = await segment({ match: 'all', rules: [{ field: 'tag', op: 'has', value: 'VIP' }] }, 'Busy');
		let k = 0;
		const r = await renameGroup(racing(seg, () => JSON.stringify({ match: 'all', rules: [{ field: 'tag', op: 'not', value: 'VIP' }, { field: 'source', op: 'is', value: `s${++k}` }] }), 5), vip, 'Gold', 'tag');
		expect(r).toEqual({ ok: false, error: 'Nothing was renamed: segment «Busy» was changed by someone else at the same moment. Try again.' });
		expect((await one<{ name: string }>('SELECT name FROM lists WHERE id = ?', vip)).name).toBe('VIP');
		expect((await one<{ rules: string }>('SELECT rules FROM lists WHERE id = ?', seg)).rules).toContain('"VIP"');
	});

	it('a merge edited twice is refused, moves nothing and leaves no new tag', async () => {
		const vip = await group('VIP', 'tag');
		const c = await contact('a@race.example');
		await join(vip, c);
		const seg = await segment({ match: 'all', rules: [{ field: 'tag', op: 'has', value: 'VIP' }] }, 'Busy merge');
		let k = 0;
		const r = await mergeGroups(racing(seg, () => JSON.stringify({ match: 'all', rules: [{ field: 'tag', op: 'has', value: 'VIP' }, { field: 'source', op: 'is', value: `m${++k}` }] }), 5), { newName: 'Fresh' }, [vip], 'tag');
		expect(r).toEqual({ ok: false, error: 'Nothing was merged: segment «Busy merge» was changed by someone else at the same moment. Try again.' });
		expect(await db.prepare("SELECT 1 FROM lists WHERE name = 'Fresh'").first()).toBeNull();
		expect(await db.prepare('SELECT 1 FROM list_members WHERE list_id = ? AND contact_id = ?').bind(vip, c).first()).not.toBeNull();
	});
});

describe('second review: a merge that fails while building its writes', () => {
	it('leaves no new survivor behind', async () => {
		const vip = await group('VIP', 'tag');
		let made = false;
		const flaky = {
			prepare: (sql: string) => {
				if (sql.startsWith('INSERT INTO lists')) made = true;
				if (made && sql.startsWith('SELECT id, name, spec FROM reports')) throw new Error('read failed');
				return db.prepare(sql);
			},
			batch: (stmts: D1PreparedStatement[]) => db.batch(stmts)
		} as unknown as D1Database;
		await expect(mergeGroups(flaky, { newName: 'Orphan' }, [vip], 'tag')).rejects.toThrow('read failed');
		expect(made).toBe(true);
		expect(await db.prepare("SELECT 1 FROM lists WHERE name = 'Orphan'").first()).toBeNull();
	});
});

describe('second review: large rewrites are split into small bound values', () => {
	it('a rename touching more JSON than one value holds still rewrites every form, in one batch', async () => {
		const customer = await group('Customer', 'tag');
		const big = 'x'.repeat(90_000);
		const ids: number[] = [];
		for (let i = 0; i < 4; i++) {
			ids.push(
				await idOf(
					"INSERT INTO forms (name, slug, status, spec) VALUES (?, ?, 'draft', ?) RETURNING id",
					`Big ${i}`,
					`m839-big-${i}`,
					JSON.stringify({ fields: [], pages: [], outcomes: [{ id: 'o', when: null, actions: [{ type: 'add_tag', tag: 'Customer' }, { type: 'message_md', md: big }] }], settings: {} })
				)
			);
		}
		let statements = 0;
		const counting = {
			prepare: (sql: string) => db.prepare(sql),
			batch: (stmts: D1PreparedStatement[]) => {
				statements = stmts.length;
				return db.batch(stmts);
			}
		} as unknown as D1Database;
		expect((await renameGroup(counting, customer, 'Client', 'tag')).ok).toBe(true);
		for (const id of ids) expect(JSON.parse((await one<{ spec: string }>('SELECT spec FROM forms WHERE id = ?', id)).spec).outcomes[0].actions[0].tag).toBe('Client');
		// The rename, the tag-name updates, and two or more chunks (update + check each) for the forms.
		expect(statements).toBeGreaterThanOrEqual(1 + 6 + 4);
	});
});

describe('second review: broken segment counts', () => {
	it('a fresh count taken while broken is reused; archived ones are not counted; more than the limit rotate', async () => {
		const vips = await segment({ match: 'all', rules: [{ field: 'subscribed', op: 'yes' }] }, 'VIPs');
		const broken: number[] = [];
		for (let i = 0; i < BROKEN_COUNT_PER_LOAD + 2; i++) broken.push(await segment({ match: 'all', rules: [inList(vips)] }, `Nested ${i}`));
		const archived = await segment({ match: 'all', rules: [inList(vips)] }, 'Archived nested');
		await db.prepare("UPDATE lists SET archived_at = datetime('now'), member_count = 7, member_count_at = NULL WHERE id = ?").bind(archived).run();
		let counts = 0;
		const counting = {
			prepare: (sql: string) => {
				if (sql.startsWith('SELECT COUNT(*) AS n FROM contacts c')) counts++;
				return db.prepare(sql);
			},
			batch: (stmts: D1PreparedStatement[]) => db.batch(stmts)
		} as unknown as D1Database;
		const first = await loadContactGroups(counting, { now: NOW });
		const shown = (g: typeof first) => broken.map((id) => g.segment.find((s) => s.id === id)?.count ?? null);
		expect(shown(first).filter((n) => n === 0).length).toBe(BROKEN_COUNT_PER_LOAD);
		expect(shown(first).filter((n) => n === null).length).toBe(2);
		const firstCounts = counts;
		counts = 0;
		const second = await loadContactGroups(counting, { now: NOW });
		// The ten counted a moment ago are reused; only the two left over are counted now.
		expect(shown(second).every((n) => n === 0)).toBe(true);
		expect(counts).toBeLessThan(firstCounts);
		expect((await one<{ member_count_at: string | null }>('SELECT member_count_at FROM lists WHERE id = ?', archived)).member_count_at).toBeNull();
	});
});

describe('third review: deletes racing an edit', () => {
	/** `db`, but before the first `times` batches someone saves a segment's rules. */
	const racing = (seg: number, rules: () => string, times: number) => {
		let n = 0;
		return {
			prepare: (sql: string) => db.prepare(sql),
			batch: async (stmts: D1PreparedStatement[]) => {
				if (n++ < times) await db.prepare('UPDATE lists SET rules = ? WHERE id = ?').bind(rules(), seg).run();
				return db.batch(stmts);
			}
		} as unknown as D1Database;
	};
	const activeOn = async (rules: object) =>
		idOf("INSERT INTO automations (name, status, entry_rules) VALUES (?, 'active', ?) RETURNING id", `Uses ${++seq}`, JSON.stringify(rules));
	const status = async (id: number) => (await one<{ status: string }>('SELECT status FROM automations WHERE id = ?', id)).status;

	it('a group delete is built again once; edited twice, nothing is deleted, marked or paused', async () => {
		const vip = await group('VIP', 'tag');
		const seg = await segment({ match: 'all', rules: [{ field: 'tag', op: 'not', value: 'VIP' }] }, 'Race seg');
		const auto = await activeOn({ match: 'all', rules: [{ field: 'tag', op: 'not', value: 'VIP' }] });
		let k = 0;
		const edit = () => JSON.stringify({ match: 'all', rules: [{ field: 'tag', op: 'not', value: 'VIP' }, { field: 'source', op: 'is', value: `d${++k}` }] });
		const r = await deleteGroups(racing(seg, edit, 5), [vip], 'tag');
		expect(r.deleted).toBe(0);
		expect(r.failed).toBe('The delete did not go through: segment «Race seg» was changed by someone else at the same moment. Nothing was deleted or paused. Try again.');
		expect(await db.prepare('SELECT 1 FROM lists WHERE id = ?').bind(vip).first()).not.toBeNull();
		expect(await status(auto)).toBe('active');
		expect((await one<{ rules: string }>('SELECT rules FROM lists WHERE id = ?', seg)).rules).not.toContain('invalid');

		// Edited once: built again from what was saved, then deleted, and the saved rules are marked.
		const ok = await deleteGroups(racing(seg, edit, 1), [vip], 'tag');
		expect(ok.deleted).toBe(1);
		expect(ok.failed).toBeUndefined();
		const after = JSON.parse((await one<{ rules: string }>('SELECT rules FROM lists WHERE id = ?', seg)).rules);
		expect(after.rules).toHaveLength(2);
		expect(after.rules[0].invalid).toBeTruthy();
		expect(await status(auto)).toBe('paused');
	});

	it('a score delete edited twice keeps the score and pauses nothing', async () => {
		const sid = await makeScore();
		const rule = { field: 'score_value', op: 'gt', value: '5', value2: String(sid) };
		const seg = await segment({ match: 'all', rules: [rule] }, 'Score race');
		const auto = await activeOn({ match: 'all', rules: [rule] });
		let k = 0;
		const r = await deleteScoreWithRules(racing(seg, () => JSON.stringify({ match: 'all', rules: [rule, { field: 'source', op: 'is', value: `s${++k}` }] }), 5), sid);
		expect(r.deleted).toBe(false);
		expect(r.failed).toMatch(/^The delete did not go through: segment «Score race» was changed by someone else at the same moment\. The score was kept and no automation was paused\./);
		expect(await db.prepare('SELECT 1 FROM score_defs WHERE id = ?').bind(sid).first()).not.toBeNull();
		expect(await status(auto)).toBe('active');
	});

	it('a stage delete edited twice returns a plain message, not an error page, and changes nothing; edited once it goes through', async () => {
		const admin = await one<{ id: number }>("SELECT id FROM users WHERE github_login = 'ourco-admin'");
		const stage = await idOf("INSERT INTO pipeline_stages (pipeline_id, name, color, position, kind) VALUES (1, 'Race stage', 'viz-1', 99, 'open') RETURNING id");
		const rule = { field: 'pipeline_stage', op: 'not', value: String(stage) };
		const seg = await segment({ match: 'all', rules: [rule] }, 'Stage race');
		const entry = JSON.stringify({ match: 'all', rules: [rule] });
		const auto = await activeOn({ match: 'all', rules: [rule] });
		let k = 0;
		const edit = () => JSON.stringify({ match: 'all', rules: [rule, { field: 'source', op: 'is', value: `p${++k}` }] });
		const run = (raceDb: D1Database) => {
			const body = new FormData();
			body.set('id', String(stage));
			return (stageActions.delete as any)({
				request: new Request('https://crm.test/pipeline/stages?/delete', { method: 'POST', body }),
				url: new URL('https://crm.test/pipeline/stages'),
				params: {},
				locals: { user: { id: admin.id, role: 'admin' } },
				platform: { env: { ...(env as object), DB: raceDb } }
			});
		};
		const res = await run(racing(seg, edit, 5));
		expect(res).toMatchObject({ status: 409, data: { error: 'The stage was not deleted: segment «Stage race» was changed by someone else at the same moment. Nothing was changed. Try again.' } });
		expect(await db.prepare('SELECT 1 FROM pipeline_stages WHERE id = ?').bind(stage).first()).not.toBeNull();
		expect(await status(auto)).toBe('active');
		expect((await one<{ entry_rules: string }>('SELECT entry_rules FROM automations WHERE id = ?', auto)).entry_rules).toBe(entry);

		const done = await run(racing(seg, edit, 1));
		expect(done).toEqual({ ok: 'Stage deleted.' });
		expect(await db.prepare('SELECT 1 FROM pipeline_stages WHERE id = ?').bind(stage).first()).toBeNull();
		expect(await status(auto)).toBe('paused');
		expect(JSON.parse((await one<{ entry_rules: string }>('SELECT entry_rules FROM automations WHERE id = ?', auto)).entry_rules).rules[0].invalid).toBeTruthy();
	});
});

describe('fourth review: pauses are decided by status inside the batch', () => {
	/** `db`, but `before` runs just before every batch. */
	const meanwhile = (before: () => Promise<unknown>) =>
		({
			prepare: (sql: string) => db.prepare(sql),
			batch: async (stmts: D1PreparedStatement[]) => {
				await before();
				return db.batch(stmts);
			}
		}) as unknown as D1Database;
	const labels = async (id: number) => (await db.prepare('SELECT label FROM automation_labels WHERE automation_id = ?').bind(id).all<{ label: string }>()).results.map((r) => r.label);

	it('an automation that is a draft at the read and active when the batch runs is paused and reported', async () => {
		const vip = await group('VIP', 'tag');
		const auto = await idOf("INSERT INTO automations (name, status, entry_rules) VALUES ('Late', 'draft', ?) RETURNING id", JSON.stringify({ match: 'all', rules: [{ field: 'tag', op: 'not', value: 'VIP' }] }));
		const draft = await idOf("INSERT INTO automations (name, status, entry_rules) VALUES ('Still draft', 'draft', ?) RETURNING id", JSON.stringify({ match: 'all', rules: [{ field: 'tag', op: 'not', value: 'VIP' }] }));
		const r = await deleteGroups(meanwhile(() => db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(auto).run()), [vip], 'tag');
		expect(r.deleted).toBe(1);
		expect((await one<{ status: string }>('SELECT status FROM automations WHERE id = ?', auto)).status).toBe('paused');
		expect(r.automationsPaused).toEqual([{ id: auto, name: 'Late' }]);
		expect(await labels(auto)).toEqual(['uses deleted list']);
		// Still a draft: not paused, but labelled like every automation that uses it.
		expect((await one<{ status: string }>('SELECT status FROM automations WHERE id = ?', draft)).status).toBe('draft');
		expect(await labels(draft)).toEqual(['uses deleted list']);
	});

	it('an automation deleted between the read and the batch does not fail the delete', async () => {
		const vip = await group('VIP', 'tag');
		const auto = await idOf("INSERT INTO automations (name, status, entry_rules) VALUES ('Gone', 'active', ?) RETURNING id", JSON.stringify({ match: 'all', rules: [{ field: 'tag', op: 'not', value: 'VIP' }] }));
		const r = await deleteGroups(meanwhile(() => db.prepare('DELETE FROM automations WHERE id = ?').bind(auto).run()), [vip], 'tag');
		expect(r.failed).toBeUndefined();
		expect(r.deleted).toBe(1);
		expect(r.automationsPaused).toEqual([]);
	});

	it('a score delete pauses an automation activated meanwhile', async () => {
		const sid = await makeScore();
		const rule = { field: 'score_value', op: 'gt', value: '5', value2: String(sid) };
		const auto = await idOf("INSERT INTO automations (name, status, entry_rules) VALUES ('Late score', 'draft', ?) RETURNING id", JSON.stringify({ match: 'all', rules: [rule] }));
		const r = await deleteScoreWithRules(meanwhile(() => db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(auto).run()), sid);
		expect(r.deleted).toBe(true);
		expect(r.paused).toEqual([{ id: auto, name: 'Late score' }]);
		expect((await one<{ status: string }>('SELECT status FROM automations WHERE id = ?', auto)).status).toBe('paused');
	});
});

describe('third review: a count taken while broken does not outlive the fix', () => {
	it('turning the named segment hand-picked marks the segments naming it for a recount', async () => {
		const vips = await segment({ match: 'all', rules: [{ field: 'subscribed', op: 'yes' }] }, 'VIPs');
		const nested = await segment({ match: 'all', rules: [inList(vips)] }, 'Nested');
		const outer = await segment({ match: 'all', rules: [inList(nested)] }, 'Outer');
		await db.prepare("UPDATE lists SET member_count = 0, member_count_at = datetime('now') WHERE id IN (?, ?)").bind(nested, outer).run();
		await rulesToHandPicked(db, vips);
		for (const id of [nested, outer]) expect((await one<{ member_count_at: string | null }>('SELECT member_count_at FROM lists WHERE id = ?', id)).member_count_at).toBeNull();
	});
});
