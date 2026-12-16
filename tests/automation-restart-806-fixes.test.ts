import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';

// #806 review fixes: a restart needs a real change (fix 1), exact self-change tracking (fix 4),
// bulk safety (fix 5), "restarted" counted apart from "cancelled" (fix 6), and the API / MCP /
// assistant / editor checks of the two restart settings (fix 7). One fixed clock: every call
// that compares times takes `now`; the paths that read the real clock run after T0 on purpose.
const spies = vi.hoisted(() => ({ sendBatch: vi.fn() }));
vi.mock('../src/lib/server/postmark', async (orig) => ({ ...(await orig<object>()), sendBatch: spies.sendBatch }));

import { addTag, autoEnroll, enroll, tick } from '../src/lib/server/automations';
import { addTagAndEnroll } from '../src/lib/server/contacts';
import { createAutomation, setReentry } from '../src/lib/server/automation-write';
import { cancelEnrollment, funnelStats } from '../src/lib/server/automation-flow';
import { enrollmentCounts, enrollmentPage, recentEnrollments } from '../src/lib/server/automation-read';
import { triggersOf } from '../src/lib/server/automation-triggers';
import { processSegmentTriggers } from '../src/lib/server/segment-trigger';
import { processScoreTriggers } from '../src/lib/server/score-trigger';
import { ingestMailEvent } from '../src/lib/server/mail-event-ingest';
import { createScore, createRule } from '../src/lib/server/scoring/store';
import { runScoringJob } from '../src/lib/server/scoring/engine';
import { validateRule, validateScore } from '../src/lib/scoring';
import { addToPipeline } from '../src/lib/server/pipeline';
import { createForm, getForm, type FormRow } from '../src/lib/server/forms';
import { handleSubmission } from '../src/lib/server/form-submit';
import { blankField, emptyForm, type FormSpec } from '../src/lib/forms';
import { clearMxCache } from '../src/lib/server/hygiene';
import { actions as contactActions } from '../src/routes/contacts/+page.server';
import { actions as editorActions } from '../src/routes/automations/[id]/+page.server';
import { generateApiKey, type ApiScope } from '../src/lib/server/api-keys';
import { GET as listGET } from '../src/routes/api/v1/automations/+server';
import { GET as oneGET, PATCH as autoPATCH } from '../src/routes/api/v1/automations/[id]/+server';
import { PUT as specPUT } from '../src/routes/api/v1/automations/[id]/spec/+server';
import { GET as contactAutosGET } from '../src/routes/api/v1/contacts/[id]/automations/+server';
import { POST as mcpPOST } from '../src/routes/mcp/+server';
import { resetMcpRateLimits } from '../src/lib/server/mcp/server';
import { TOOLS, runTool } from '../src/lib/server/ai/tools';
import { resolvePending, actionForUser } from '../src/lib/server/ai/actions';
import { createThread } from '../src/lib/server/ai/threads';
import { toolByName } from '../src/lib/server/ai/tools';
import type { ToolContext, WriteTool } from '../src/lib/server/ai/tools/types';
import { modelInfo } from '../src/lib/ai-models';
import { RESTART_CAP, RESTART_ONLY_ERROR, RESEND_GUARD_ERROR } from '../src/lib/automation-reentry';
import type { TriggerSpec } from '../src/lib/automation-spec';

const db = (env as any).DB as D1Database;
const cfg = { token: 'x', secret: 's', baseUrl: 'https://app.test', stream: 'broadcast' };
const actor = { kind: 'system' } as const;
const T0 = new Date('2026-12-01T12:00:00Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
const realFetch = globalThis.fetch;

beforeEach(async () => {
	vi.clearAllMocks();
	resetMcpRateLimits();
	spies.sendBatch.mockImplementation(async (_t: string, msgs: unknown[]) =>
		msgs.map((_, i) => ({ ErrorCode: 0, Message: 'OK', MessageID: `m-${Math.random()}-${i}` }))
	);
	await db.batch([
		db.prepare('DELETE FROM api_keys'),
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM trigger_segment_members'),
		db.prepare('DELETE FROM trigger_segment_state'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM automation_ignored_starts'),
		db.prepare('DELETE FROM automation_own_changes'),
		db.prepare('DELETE FROM score_change_events'),
		db.prepare('DELETE FROM score_actor_sources'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automation_labels'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM pipeline_cards'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts')
	]);
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

const one = async <T>(sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).first<T>())!;
let seq = 0;
async function contact(email = `c${++seq}@restart.test`): Promise<number> {
	return (await one<{ id: number }>('INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id', email)).id;
}
async function group(name: string, kind: 'tag' | 'list' = 'tag', rules: unknown = null): Promise<number> {
	return (
		await one<{ id: number }>(
			'INSERT INTO lists (name, kind, rules) VALUES (?, ?, ?) RETURNING id',
			name,
			rules ? 'segment' : kind,
			rules ? JSON.stringify(rules) : null
		)
	).id;
}
type StepOpts = Record<string, string | number | null>;
async function step(aid: number, position: number, type: string, o: StepOpts = {}): Promise<number> {
	const cols: StepOpts = {
		automation_id: aid,
		position,
		type,
		delay_before_seconds: 0,
		subject: type === 'email' ? 'Hello' : '',
		body_md: type === 'email' ? 'Body' : '',
		from_email: type === 'email' ? 'alan@ourco.example' : '',
		...o
	};
	const keys = Object.keys(cols);
	return (
		await one<{ id: number }>(
			`INSERT INTO automation_steps (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')}) RETURNING id`,
			...keys.map((k) => cols[k])
		)
	).id;
}
const WAIT_DAY = { wait_config: JSON.stringify({ mode: 'delay', seconds: 86400 }) };
async function flow(trigger: TriggerSpec, reentry: 'once' | 'multiple' | 'restart' = 'restart') {
	const made = await createAutomation(db, { name: `Flow ${++seq}`, triggers: [trigger], reentry }, actor);
	if (!made.ok) throw new Error(made.error);
	const aid = made.data.automation_id;
	const trig = (await triggersOf(db, aid))[0];
	return { aid, trigger: { id: trig.id, type: trig.trigger_type } };
}
const activate = (aid: number) => db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();
const statuses = async (aid: number, cid: number) =>
	(
		await db.prepare('SELECT status, completed_reason FROM automation_enrollments WHERE automation_id = ? AND contact_id = ? ORDER BY id').bind(aid, cid).all<{
			status: string;
			completed_reason: string | null;
		}>()
	).results.map((p) => (p.completed_reason === 'restarted' ? 'restarted' : p.status));
const ignoredBy = async (aid: number) => (await funnelStats(db, aid)).ignoredBy;

describe('fix 1: a restart needs a real change', () => {
	async function ownTagFlow() {
		const tag = await group('opened-welcome');
		const f = await flow({ type: 'list_added', list_id: tag });
		await step(f.aid, 0, 'email', { tag_on_open: 'opened-welcome' });
		await step(f.aid, 1, 'wait', WAIT_DAY);
		await activate(f.aid);
		return { ...f, tag };
	}
	async function openEmail(cid: number, payload: Record<string, unknown>) {
		const r = await one<{ id: number; campaign_id: number; email: string; message_id: string }>(
			'SELECT id, campaign_id, email, message_id FROM recipients WHERE contact_id = ?',
			cid
		);
		await ingestMailEvent(db, {
			payload: { RecordType: 'Open', MessageID: r.message_id, ReceivedAt: '2026-12-01T13:00:00Z', ...payload },
			type: 'open',
			messageId: r.message_id,
			email: r.email,
			recipient: { id: r.id, campaign_id: r.campaign_id, contact_id: cid, email: r.email },
			label: 'test'
		});
	}

	it('tag on open of its own email does not restart it, with and without an Apple Mail auto-open', async () => {
		const { aid, trigger } = await ownTagFlow();
		const a = await contact();
		const b = await contact();
		await enroll(db, aid, [a, b], { trigger, now: T0 });
		await tick(db, cfg, { now: T0 });
		expect(spies.sendBatch).toHaveBeenCalledTimes(2);

		await openEmail(a, { UserAgent: 'Mozilla/5.0 (Windows NT 10.0) Firefox/120.0', FirstOpen: true });
		await openEmail(b, { UserAgent: 'Mozilla/5.0', Client: { Name: 'Apple Mail', Family: 'Apple Mail' }, FirstOpen: true });
		expect(await one('SELECT COUNT(*) AS n FROM list_members lm JOIN lists l ON l.id = lm.list_id WHERE l.name = ?', 'opened-welcome')).toEqual({ n: 2 });
		expect(await statuses(aid, a)).toEqual(['active']);
		expect(await statuses(aid, b)).toEqual(['active']);
		expect((await ignoredBy(aid)).own_change).toBe(2);
	});

	it('a contact who already has the tag is not restarted when it is added again', async () => {
		const tag = await group('vip');
		const { aid, trigger } = await flow({ type: 'list_added', list_id: tag });
		await step(aid, 0, 'email', { delay_before_seconds: 86400 });
		await activate(aid);
		const c = await contact();
		expect(await addTag(db, 'vip', c)).toBe(true);
		await enroll(db, aid, [c], { trigger, now: T0 });
		// Later (the real clock, well after T0 and the restart limit): the same tag again.
		expect(await addTag(db, 'vip', c)).toBe(false);
		await addTagAndEnroll(db, 'vip', c);
		expect(await statuses(aid, c)).toEqual(['active']);
		// A tag they did not have is a real start: it restarts them.
		await db.prepare('DELETE FROM list_members WHERE contact_id = ?').bind(c).run();
		await addTagAndEnroll(db, 'vip', c);
		expect(await statuses(aid, c)).toEqual(['restarted', 'active']);
	});

	it('a CSV re-import of 500 members restarts nobody while 5 new rows enroll', async () => {
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = new URL(String(input));
			return new Response(JSON.stringify({ Answer: [{ type: url.searchParams.get('type') === 'MX' ? 15 : 1 }] }), { status: 200 });
		}) as typeof fetch;
		clearMxCache();
		const listId = await group('Imported', 'list');
		const { aid, trigger } = await flow({ type: 'list_added', list_id: listId });
		await step(aid, 0, 'email', { delay_before_seconds: 86400 });
		await activate(aid);
		const emails = Array.from({ length: 500 }, (_, i) => `m${i}@csvimport.test`);
		await db.prepare(`INSERT INTO contacts (email, subscribed) SELECT value, 1 FROM json_each(?)`).bind(JSON.stringify(emails)).run();
		await db.prepare(`INSERT INTO list_members (list_id, contact_id) SELECT ?, id FROM contacts WHERE email LIKE '%@csvimport.test'`).bind(listId).run();
		const ids = (await db.prepare(`SELECT id FROM contacts WHERE email LIKE '%@csvimport.test'`).all<{ id: number }>()).results.map((r) => r.id);
		await enroll(db, aid, ids, { trigger, now: T0 });

		const fresh = Array.from({ length: 5 }, (_, i) => `n${i}@csvimport.test`);
		const fd = new FormData();
		fd.set('file', new File([['email', ...emails, ...fresh].join('\n')], 'people.csv', { type: 'text/csv' }));
		fd.set('email_col', 'email');
		fd.set('list_name', 'Imported');
		await contactActions.import({ platform: { env }, request: new Request('https://app.test/contacts?/import', { method: 'POST', body: fd }) } as any);

		expect(await one('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ? AND completed_reason = ?', aid, 'restarted')).toEqual({ n: 0 });
		expect(await one("SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ? AND status = 'active'", aid)).toEqual({ n: 505 });
	});

	it('a repeat form submission to a list they are already on restarts nobody', async () => {
		const news = await group('Form news', 'list');
		const { aid, trigger } = await flow({ type: 'list_added', list_id: news });
		await step(aid, 0, 'email', { delay_before_seconds: 86400 });
		await activate(aid);
		const id = await createForm(db, 'Signup', null);
		const spec: FormSpec = emptyForm('Signup');
		spec.fields.push({ ...blankField('checkbox', 'News'), key: 'news', map: { to: 'list', list_id: news } } as never);
		await db.prepare("UPDATE forms SET spec = ?, status = 'published' WHERE id = ?").bind(JSON.stringify(spec), id).run();
		const form = (await getForm(db, id)) as FormRow;
		const submit = () =>
			handleSubmission(
				db,
				{ SESSION_SECRET: 'test-secret' },
				form,
				{ answers: { email: 'repeat@forms.test', news: 'on' } },
				{ origin: 'https://crm.test', crmOrigins: ['https://crm.test'], ip: `10.0.6.${++seq}`, mxLookup: async () => 'ok' }
			);
		// Already on the list and in the automation since T0 (long before the real clock these
		// submissions read), so only the "already a member" rule stops a restart.
		const c = await contact('repeat@forms.test');
		await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(news, c).run();
		await enroll(db, aid, [c], { trigger, now: T0 });
		expect((await submit()).ok).toBe(true);
		expect((await submit()).ok).toBe(true);
		expect(await statuses(aid, c)).toEqual(['active']);
	});

	it('once and multiple enroll the same contacts as before (a re-add still re-enrolls a finished multiple pass)', async () => {
		const tag = await group('again');
		const { aid, trigger } = await flow({ type: 'list_added', list_id: tag }, 'multiple');
		await step(aid, 0, 'tag', { tag_action: 'add', tag_name: 'x' });
		await activate(aid);
		const c = await contact();
		await enroll(db, aid, [c], { trigger, now: T0 });
		await db.prepare("UPDATE automation_enrollments SET status = 'completed' WHERE automation_id = ?").bind(aid).run();
		await autoEnroll(db, tag, [c], { added: [] });
		expect(await statuses(aid, c)).toEqual(['completed', 'active']);
	});
});

describe('fix 4: exact self-change tracking', () => {
	/** A restart automation started by a rule-based segment; `steps` make the change itself. */
	async function segmentCase(rules: unknown, addSteps: (aid: number) => Promise<void>, before?: (cid: number) => Promise<void>) {
		const seg = await group(`Seg ${++seq}`, 'tag', { match: 'all', rules });
		const f = await flow({ type: 'list_added', list_id: seg });
		await addSteps(f.aid);
		await step(f.aid, 9, 'wait', WAIT_DAY);
		await activate(f.aid);
		const c = await contact();
		if (before) await before(c);
		await processSegmentTriggers(db, T0); // baseline: not in it yet
		await enroll(db, f.aid, [c], { trigger: f.trigger, now: T0 });
		await tick(db, cfg, { now: T0 }); // the step makes the change
		return { ...f, c };
	}
	async function expectOwn(aid: number, c: number) {
		await processSegmentTriggers(db, at(10)); // an unrelated poll first does not use the marker
		const s = await processSegmentTriggers(db, at(180)); // a delayed poll, well past the restart limit
		void s;
		expect(await statuses(aid, c)).toEqual(['active']);
		expect((await ignoredBy(aid)).own_change).toBe(1);
		expect(await one('SELECT COUNT(*) AS n FROM automation_own_changes WHERE automation_id = ?', aid)).toEqual({ n: 0 });
	}

	it('tag add', async () => {
		const r = await segmentCase([{ field: 'tag', op: 'has', value: 'x' }], (aid) => step(aid, 0, 'tag', { tag_action: 'add', tag_name: 'x' }).then(() => {}));
		await expectOwn(r.aid, r.c);
	});

	it('tag remove', async () => {
		const r = await segmentCase(
			[{ field: 'tag', op: 'not', value: 'y' }],
			(aid) => step(aid, 0, 'tag', { tag_action: 'remove', tag_name: 'y' }).then(() => {}),
			async (cid) => {
				await addTag(db, 'y', cid);
			}
		);
		await expectOwn(r.aid, r.c);
	});

	it('pipeline move (segment) and pipeline remove (segment)', async () => {
		const stage = (await one<{ id: number }>("SELECT id FROM pipeline_stages WHERE kind = 'open' ORDER BY position LIMIT 1")).id;
		const moved = await segmentCase([{ field: 'pipeline_stage', op: 'is', value: String(stage) }], (aid) =>
			step(aid, 0, 'action', { action_kind: 'pipeline_move', target_stage_id: stage }).then(() => {})
		);
		await expectOwn(moved.aid, moved.c);
		const removed = await segmentCase(
			[{ field: 'pipeline_stage', op: 'none' }],
			(aid) => step(aid, 0, 'action', { action_kind: 'pipeline_remove' }).then(() => {}),
			async (cid) => {
				await addToPipeline(db, cid, stage, { kind: 'system' } as never);
			}
		);
		await expectOwn(removed.aid, removed.c);
	});

	it('pipeline move into its own "Enters pipeline stage" start: no restart, counted', async () => {
		const stage = (await one<{ id: number }>("SELECT id FROM pipeline_stages WHERE kind = 'open' ORDER BY position LIMIT 1")).id;
		const { aid, trigger } = await flow({ type: 'pipeline_stage_entered', stage_id: stage } as TriggerSpec);
		await step(aid, 0, 'action', { action_kind: 'pipeline_move', target_stage_id: stage });
		await step(aid, 1, 'wait', WAIT_DAY);
		await activate(aid);
		const c = await contact();
		await enroll(db, aid, [c], { trigger, now: T0 });
		await tick(db, cfg, { now: T0 });
		expect(await statuses(aid, c)).toEqual(['active']);
		expect((await ignoredBy(aid)).own_change).toBe(1);
	});

	it('set tier', async () => {
		const r = await segmentCase([{ field: 'engagement_tier', op: 'is', value: 'hot' }], (aid) =>
			step(aid, 0, 'action', { action_kind: 'set_tier', target_tier: 'hot' }).then(() => {})
		);
		await expectOwn(r.aid, r.c);
	});

	async function makeScore(): Promise<number> {
		const v = validateScore({ name: `Interest ${++seq}`, decay_mode: 'none', bands: '[{"label":"Hot","min":50}]' });
		if (!v.ok) throw new Error(v.error);
		const r = await createScore(db, v.value);
		if (!r.ok) throw new Error(r.error);
		return r.id;
	}

	it('adjust score, through a segment and through the score change queue', async () => {
		const sid = await makeScore();
		const bySeg = await segmentCase([{ field: 'score_value', op: 'gte', value: '10', value2: String(sid) }], (aid) =>
			step(aid, 0, 'action', { action_kind: 'adjust_score', action_config: JSON.stringify({ score_id: sid, points: 20, expires_days: null }) }).then(() => {})
		);
		await expectOwn(bySeg.aid, bySeg.c);

		await db.prepare('DELETE FROM score_change_events').run();
		const { aid, trigger } = await flow({ type: 'score_changed', score_id: sid, mode: 'any_change' } as TriggerSpec);
		await step(aid, 0, 'action', { action_kind: 'adjust_score', action_config: JSON.stringify({ score_id: sid, points: 5, expires_days: null }) });
		await step(aid, 1, 'wait', WAIT_DAY);
		await activate(aid);
		const c = await contact();
		await enroll(db, aid, [c], { trigger, now: T0 });
		await tick(db, cfg, { now: T0 });
		expect(await one('SELECT actor_automation_id AS a FROM score_change_events WHERE contact_id = ?', c)).toEqual({ a: aid });
		await processScoreTriggers(db, at(180));
		expect(await statuses(aid, c)).toEqual(['active']);
		expect((await ignoredBy(aid)).own_change).toBe(1);
	});

	it('score points a rule earns from its own tag step carry the automation too', async () => {
		const sid = await makeScore();
		const tag = await group('scored');
		const rule = validateRule({ kind: 'event', event_type: 'list_added', points: '15', filter: JSON.stringify({ list_id: tag }) }, 'none');
		if (!rule.ok) throw new Error(rule.error);
		expect((await createRule(db, sid, rule.value, T0)).ok).toBe(true);
		await runScoringJob(db, T0); // watermarks up to now
		await db.prepare('DELETE FROM score_change_events').run();
		const { aid, trigger } = await flow({ type: 'score_changed', score_id: sid, mode: 'any_change' } as TriggerSpec);
		await step(aid, 0, 'tag', { tag_action: 'add', tag_name: 'scored' });
		await step(aid, 1, 'wait', WAIT_DAY);
		await activate(aid);
		const c = await contact();
		await enroll(db, aid, [c], { trigger, now: T0 });
		await tick(db, cfg, { now: T0 });
		await runScoringJob(db, at(1));
		expect(await one('SELECT actor_automation_id AS a FROM score_change_events WHERE contact_id = ?', c)).toEqual({ a: aid });
		await processScoreTriggers(db, at(180));
		expect(await statuses(aid, c)).toEqual(['active']);
	});

	it('starting another automation never targets itself', async () => {
		const { aid, trigger } = await flow({ type: 'list_added', list_id: await group('self') });
		await step(aid, 0, 'action', { action_kind: 'enroll_automation', target_automation_id: aid });
		await step(aid, 1, 'wait', WAIT_DAY);
		await activate(aid);
		const c = await contact();
		await enroll(db, aid, [c], { trigger, now: T0 });
		await tick(db, cfg, { now: T0 });
		expect(await statuses(aid, c)).toEqual(['active']);
		expect(await one("SELECT label FROM automation_branch_hits WHERE label LIKE 'skipped%'")).toEqual({ label: 'skipped: self' });
	});

	it('an unrelated tag change does not suppress a real restart (segment poll and a direct tag add)', async () => {
		const r = await segmentCase([{ field: 'tag', op: 'has', value: 'x' }], (aid) => step(aid, 0, 'tag', { tag_action: 'add', tag_name: 'a' }).then(() => {}));
		await processSegmentTriggers(db, at(10)); // looks at the contact: its own marker is used up
		await addTag(db, 'x', r.c); // someone else tags them
		await processSegmentTriggers(db, at(180));
		expect(await statuses(r.aid, r.c)).toEqual(['restarted', 'active']);

		const tag = await group('direct');
		const d = await flow({ type: 'list_added', list_id: tag });
		await step(d.aid, 0, 'tag', { tag_action: 'add', tag_name: 'b' });
		await step(d.aid, 1, 'wait', WAIT_DAY);
		await activate(d.aid);
		const c = await contact();
		await enroll(db, d.aid, [c], { trigger: d.trigger, now: T0 });
		await tick(db, cfg, { now: T0 }); // its own tag step just ran
		await autoEnroll(db, tag, [c], { added: [c] }); // a real add, no actor (the real clock, after T0)
		expect(await statuses(d.aid, c)).toEqual(['restarted', 'active']);
	});

	it('opens of its own email through "opens an email" are real engagement and do restart', async () => {
		const { aid, trigger } = await flow({ type: 'email_opened', email: 'any', once_per_email: false, ignore_proxy_opens: false } as TriggerSpec);
		await step(aid, 0, 'email');
		await step(aid, 1, 'wait', WAIT_DAY);
		await activate(aid);
		const c = await contact();
		await enroll(db, aid, [c], { trigger, now: T0 });
		await tick(db, cfg, { now: T0 });
		const r = await one<{ id: number; email: string; message_id: string; campaign_id: number }>('SELECT id, email, message_id, campaign_id FROM recipients WHERE contact_id = ?', c);
		await ingestMailEvent(db, {
			payload: { RecordType: 'Open', MessageID: r.message_id, ReceivedAt: '2026-12-01T15:00:00Z', UserAgent: 'Mozilla/5.0 Firefox/120.0' },
			type: 'open',
			messageId: r.message_id,
			email: r.email,
			recipient: { id: r.id, campaign_id: r.campaign_id, contact_id: c, email: r.email },
			label: 'test'
		});
		expect(await statuses(aid, c)).toEqual(['restarted', 'active']);
	});
});

describe('fix 5: bulk safety', () => {
	async function many(n: number, prefix: string): Promise<number[]> {
		const emails = Array.from({ length: n }, (_, i) => `${prefix}${i}@bulk.test`);
		await db.prepare('INSERT INTO contacts (email, subscribed) SELECT value, 1 FROM json_each(?)').bind(JSON.stringify(emails)).run();
		return (await db.prepare(`SELECT id FROM contacts WHERE email LIKE ? ORDER BY id`).bind(`${prefix}%@bulk.test`).all<{ id: number }>()).results.map((r) => r.id);
	}

	it('3,000 mid-flow plus 100 new: the 100 enroll, 1,000 restart, 2,000 are "too many at once"', async () => {
		const { aid, trigger } = await flow({ type: 'list_added', list_id: await group('bulk') });
		await step(aid, 0, 'email', { delay_before_seconds: 86400 });
		await activate(aid);
		const old = await many(3000, 'o');
		await enroll(db, aid, old, { trigger, now: T0 });
		const fresh = await many(100, 'f');

		const r = await enroll(db, aid, [...old, ...fresh], { trigger, now: at(120) });
		expect(r.restarted).toBe(RESTART_CAP);
		expect(r.ignored?.too_many).toBe(2000);
		expect(r.enrolled).toBe(1100);
		expect(await one("SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ? AND status = 'active'", aid)).toEqual({ n: 3100 });
		expect(await one('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ? AND completed_reason = ?', aid, 'restarted')).toEqual({ n: 1000 });
		// Timeline rows were written with each restart.
		expect(await one("SELECT COUNT(*) AS n FROM automation_enrollment_events WHERE automation_id = ? AND kind = 'cancelled' AND detail = 'restarted'", aid)).toEqual({ n: 1000 });
		const f = await funnelStats(db, aid);
		expect(f.restarts).toBe(1000);
		expect(f.ignoredBy.too_many).toBe(2000);
	});

	it('a failure in the restart sweep still enrolls the new contacts', async () => {
		const { aid, trigger } = await flow({ type: 'list_added', list_id: await group('bulk2') });
		await step(aid, 0, 'email', { delay_before_seconds: 86400 });
		await activate(aid);
		const old = await many(30, 'p');
		await enroll(db, aid, old, { trigger, now: T0 });
		const fresh = await many(10, 'q');
		const broken = new Proxy(db, {
			get(t, p) {
				if (p === 'batch')
					return async () => {
						throw new Error('batch refused');
					};
				const v = Reflect.get(t, p);
				return typeof v === 'function' ? v.bind(t) : v;
			}
		}) as D1Database;
		const err = vi.spyOn(console, 'error').mockImplementation(() => {});
		const r = await enroll(broken, aid, [...old, ...fresh], { trigger, now: at(120) });
		err.mockRestore();
		expect(r.restarted).toBe(0);
		expect(r.enrolled).toBe(10);
		expect(await one("SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ? AND status = 'active'", aid)).toEqual({ n: 40 });
	});
});

describe('fix 6: restarted is not cancelled', () => {
	async function restartedSetup() {
		const { aid, trigger } = await flow({ type: 'list_added', list_id: await group('counts') });
		await step(aid, 0, 'email', { delay_before_seconds: 86400 });
		await activate(aid);
		const a = await contact();
		const b = await contact();
		await enroll(db, aid, [a, b], { trigger, now: T0 });
		await enroll(db, aid, [a], { trigger, now: at(120) }); // a restarted
		const bPass = await one<{ id: number }>("SELECT id FROM automation_enrollments WHERE contact_id = ? AND status = 'active'", b);
		expect((await cancelEnrollment(db, aid, bPass.id)).ok).toBe(true); // b cancelled
		return { aid, a, b };
	}

	it('enrollmentCounts, the inspector filters and recent passes keep them apart', async () => {
		const { aid, a, b } = await restartedSetup();
		expect(await enrollmentCounts(db, aid)).toEqual({ active: 1, completed: 0, cancelled: 1, restarted: 1, failed: 0 });
		const restarted = await enrollmentPage(db, aid, { status: 'restarted' });
		expect(restarted.rows.map((r) => r.contact_id)).toEqual([a]);
		const cancelled = await enrollmentPage(db, aid, { status: 'cancelled' });
		expect(cancelled.rows.map((r) => r.contact_id)).toEqual([b]);
		expect((await recentEnrollments(db, aid, { status: 'restarted' })).map((r) => r.contact_id)).toEqual([a]);
	});

	it('the API (automation stats, contact passes with their end reason) and the assistant', async () => {
		const { aid, a } = await restartedSetup();
		const key = await makeKey('read');
		const rec = await jsonOf(await oneGET(apiEv(`/api/v1/automations/${aid}`, 'GET', key, undefined, { id: String(aid) })));
		expect(rec.data.stats.enrollments).toMatchObject({ cancelled: 1, restarted: 1 });
		const passes = await jsonOf(await contactAutosGET(apiEv(`/api/v1/contacts/${a}/automations`, 'GET', key, undefined, { id: String(a) })));
		expect(passes.data.map((p: { end_reason: string | null }) => p.end_reason)).toEqual([null, 'restarted']);

		const ctx = await toolCtx();
		const got = await runTool(ctx, 'get_automation', { automation_id: aid }, TOOLS, `tu_${++seq}`);
		expect(JSON.stringify(got)).toContain('\\"restarted\\":1');
		const list = await runTool(ctx, 'list_automation_enrollments', { automation_id: aid, status: 'restarted' }, TOOLS, `tu_${++seq}`);
		expect(JSON.stringify(list)).toContain(`\\"contact_id\\":${a}`);
	});

	it('scoring never counts a restart as completed', async () => {
		const v = validateScore({ name: `Done ${++seq}`, decay_mode: 'none' });
		if (!v.ok) throw new Error(v.error);
		const s = await createScore(db, v.value);
		if (!s.ok) throw new Error(s.error);
		const rule = validateRule({ kind: 'event', event_type: 'automation_completed', points: '10' }, 'none');
		if (!rule.ok) throw new Error(rule.error);
		await createRule(db, s.id, rule.value, T0);
		await runScoringJob(db, T0);
		const { a } = await restartedSetup();
		await runScoringJob(db, at(130));
		expect(await db.prepare('SELECT value FROM contact_scores WHERE contact_id = ? AND score_id = ?').bind(a, s.id).first()).toBeNull();
		expect(await one("SELECT COUNT(*) AS n FROM automation_enrollment_events WHERE contact_id = ? AND kind = 'completed'", a)).toEqual({ n: 0 });
	});
});

// ── API / MCP / assistant / editor (fix 7) ────────────────────────────────────────────────

async function makeKey(scope: ApiScope): Promise<string> {
	const k = await generateApiKey();
	await db.prepare('INSERT INTO api_keys (label, token_hash, token_prefix, token_last4, scope) VALUES (?, ?, ?, ?, ?)').bind('t', k.tokenHash, k.prefix, k.last4, scope).run();
	return k.token;
}
function apiEv(path: string, method: string, token: string, body?: unknown, params: Record<string, string> = {}) {
	const url = new URL(`https://app.test${path}`);
	return {
		request: new Request(url, {
			method,
			headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
			body: body === undefined ? undefined : JSON.stringify(body)
		}),
		platform: { env },
		url,
		params
	} as any;
}
const jsonOf = async (res: Response) => JSON.parse(await res.text());

let user: { id: number; github_login: string; role: 'admin' };
beforeAll(async () => {
	const login = `restart-${Date.now()}`;
	user = { id: (await one<{ id: number }>("INSERT INTO users (github_login, role) VALUES (?, 'admin') RETURNING id", login)).id, github_login: login, role: 'admin' };
});
async function toolCtx(): Promise<ToolContext> {
	const sonnet = modelInfo('claude-sonnet-5-5')!;
	const threadId = await createThread(db, user.id, sonnet.id, 'medium', 'test');
	const sessionUser = { ...user, name: null, avatar_url: null, tourSeen: true, navLayout: 'top', passwordSetAt: null, mustChangePassword: false } as any;
	return { db, user: sessionUser, baseUrl: 'https://app.test', now: T0, threadId };
}

describe('fix 7: the two settings over the API, MCP, the assistant and the editor', () => {
	async function draft(reentry: 'multiple' | 'restart') {
		const made = await createAutomation(db, { name: `Draft ${++seq}`, triggers: [{ type: 'list_added', list_id: await group(`d${seq}`) }], reentry }, actor);
		if (!made.ok) throw new Error(made.error);
		return made.data.automation_id;
	}
	const row = (id: number) => one<object>('SELECT name, reentry, restart_window_seconds, resend_guard_days FROM automations WHERE id = ?', id);

	it('PATCH: integers only, in range, only with restart; a bad value saves nothing', async () => {
		const key = await makeKey('automations:draft');
		const id = await draft('restart');
		const patch = (body: object) => autoPATCH(apiEv(`/api/v1/automations/${id}`, 'PATCH', key, body, { id: String(id) }));
		const before = await row(id);
		for (const body of [{ restart_window_seconds: '600' }, { resend_guard_days: 400 }, { resend_guard_days: 1.5 }, { name: 'Renamed', restart_window_seconds: 10 }, { reentry: 'multiple', resend_guard_days: 5 }]) {
			const res = await patch(body);
			expect(res.status).toBe(400);
		}
		expect(await row(id)).toEqual(before);
		expect((await patch({ restart_window_seconds: 900, resend_guard_days: 0 })).status).toBe(200);
		expect(await row(id)).toMatchObject({ reentry: 'restart', restart_window_seconds: 900, resend_guard_days: 0 });

		const other = await draft('multiple');
		const res = await autoPATCH(apiEv(`/api/v1/automations/${other}`, 'PATCH', key, { resend_guard_days: 5 }, { id: String(other) }));
		expect(res.status).toBe(400);
		expect(JSON.stringify(await jsonOf(res))).toContain(RESTART_ONLY_ERROR);
		const ok = await autoPATCH(apiEv(`/api/v1/automations/${other}`, 'PATCH', key, { reentry: 'restart', resend_guard_days: 5 }, { id: String(other) }));
		expect(ok.status).toBe(200);
	});

	it('PUT spec refuses the settings without restart; reads return them only for restart automations', async () => {
		const key = await makeKey('read_write');
		const id = await draft('restart');
		const spec = { name: 'Spec', triggers: [], reentry: 'multiple', resend_guard_days: 5, steps: [{ type: 'tag', tag_action: 'add', tag_name: 'x' }] };
		const bad = await specPUT(apiEv(`/api/v1/automations/${id}/spec`, 'PUT', key, spec, { id: String(id) }));
		expect(bad.status).toBe(400);
		expect(JSON.stringify(await jsonOf(bad))).toContain(RESTART_ONLY_ERROR);

		const rec = await jsonOf(await oneGET(apiEv(`/api/v1/automations/${id}`, 'GET', key, undefined, { id: String(id) })));
		expect(rec.data).toMatchObject({ reentry: 'restart', restart_window_seconds: 3600, resend_guard_days: 30 });
		expect(rec.data.spec).toMatchObject({ restart_window_seconds: 3600, resend_guard_days: 30 });
		const multi = await draft('multiple');
		const rec2 = await jsonOf(await oneGET(apiEv(`/api/v1/automations/${multi}`, 'GET', key, undefined, { id: String(multi) })));
		expect(rec2.data).toMatchObject({ restart_window_seconds: null, resend_guard_days: null });
		const listed = await jsonOf(await listGET(apiEv('/api/v1/automations', 'GET', key)));
		const byId = new Map(listed.data.map((a: { id: number }) => [a.id, a]));
		expect(byId.get(id)).toMatchObject({ restart_window_seconds: 3600, resend_guard_days: 30 });
		expect(byId.get(multi)).toMatchObject({ restart_window_seconds: null, resend_guard_days: null });
	});

	it('MCP update_automation takes them (integers) and refuses bad ones', async () => {
		const key = await makeKey('automations:draft');
		const id = await draft('multiple');
		const call = async (args: object) => {
			const res = await mcpPOST({
				request: new Request('https://app.test/mcp', {
					method: 'POST',
					headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${key}` },
					body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name: 'update_automation', arguments: { automation_id: id, ...args } } })
				}),
				platform: { env },
				url: new URL('https://app.test/mcp'),
				params: {}
			} as any);
			return JSON.parse(await res.text()).result;
		};
		expect((await call({ resend_guard_days: 5 })).isError).toBe(true);
		expect((await call({ reentry: 'restart', resend_guard_days: 5, restart_window_seconds: 120 })).isError).toBe(false);
		expect(await row(id)).toMatchObject({ reentry: 'restart', restart_window_seconds: 120, resend_guard_days: 5 });
		expect((await call({ resend_guard_days: '7' })).isError).toBe(true);
	});

	it('build_automation: the settings only with restart; approved, the draft carries them', async () => {
		await group('Newsletter', 'list');
		const ctx = await toolCtx();
		const base = { name: 'Built', triggers: [{ type: 'list_added', list: 'Newsletter' }], steps: [{ type: 'tag', tag_name: 'x' }] };
		const bad = await runTool(ctx, 'build_automation', { ...base, reentry: 'multiple', resend_guard_days: 5 }, TOOLS, `tu_${++seq}`);
		expect(JSON.stringify(bad)).toContain(RESTART_ONLY_ERROR);
		const badDays = await runTool(ctx, 'build_automation', { ...base, reentry: 'restart', resend_guard_days: 500 }, TOOLS, `tu_${++seq}`);
		expect(JSON.stringify(badDays)).toContain(RESEND_GUARD_ERROR);
		const ok = await runTool(ctx, 'build_automation', { ...base, reentry: 'restart', resend_guard_days: 5, restart_window_seconds: 600 }, TOOLS, `tu_${++seq}`);
		expect(ok.pending).toBe(true);
		const pending = await actionForUser(db, ok.action!.id, user.id);
		const done = await resolvePending(ctx, pending!, 'approve', toolByName('build_automation') as WriteTool);
		expect(done.ok).toBe(true);
		const made = await one<object>("SELECT reentry, restart_window_seconds, resend_guard_days, status FROM automations WHERE name = 'Built'");
		expect(made).toEqual({ reentry: 'restart', restart_window_seconds: 600, resend_guard_days: 5, status: 'draft' });
	});

	it('the editor action checks both settings before saving anything', async () => {
		const id = await draft('multiple');
		const post = (fields: Record<string, string>) => {
			const fd = new FormData();
			for (const [k, v] of Object.entries(fields)) fd.set(k, v);
			return editorActions.setReentry({
				platform: { env },
				params: { id: String(id) },
				locals: { user: { ...user, name: null } },
				request: new Request(`https://app.test/automations/${id}?/setReentry`, { method: 'POST', body: fd })
			} as any);
		};
		const before = await row(id);
		const bad = (await post({ reentry: 'restart', restart_window_seconds: '30', resend_guard_days: '5' })) as any;
		expect(bad.status).toBe(400);
		expect(await row(id)).toEqual(before);
		expect(((await post({ reentry: 'multiple', resend_guard_days: '5' })) as any).status).toBe(400);
		expect(await row(id)).toEqual(before);
		expect(await post({ reentry: 'restart', restart_window_seconds: '7200', resend_guard_days: '14' })).toEqual({ ok: true });
		expect(await row(id)).toMatchObject({ reentry: 'restart', restart_window_seconds: 7200, resend_guard_days: 14 });
		// Switching back keeps the stored settings (read back only while restart).
		expect(await setReentry(db, id, { reentry: 'multiple' }, actor)).toMatchObject({ ok: true });
	});
});

describe('second review (#806)', () => {
	/** Email 1 → wait until they open it (1 day) → YES: tag "did" / NO: a reminder email. */
	async function openedWaitFlow() {
		const { aid, trigger } = await flow({ type: 'list_added', list_id: await group(`w${++seq}`) });
		await step(aid, 0, 'email', { subject: 'Email 1' });
		const wait = await step(aid, 1, 'wait', { wait_config: JSON.stringify({ mode: 'event', event: 'opened', timeout_seconds: 86400 }) });
		await step(aid, 0, 'tag', { parent_step_id: wait, branch_label: 'yes', tag_action: 'add', tag_name: 'did' });
		await step(aid, 0, 'email', { parent_step_id: wait, branch_label: 'no', subject: 'Reminder' });
		await activate(aid);
		return { aid, trigger };
	}
	const subjects = () => spies.sendBatch.mock.calls.flatMap((c) => (c[1] as { Subject: string }[]).map((m) => m.Subject));
	async function realOpen(cid: number) {
		const r = await one<{ id: number; campaign_id: number }>('SELECT id, campaign_id FROM recipients WHERE contact_id = ? ORDER BY id LIMIT 1', cid);
		await db
			.prepare(`INSERT INTO events (campaign_id, recipient_id, contact_id, type, detail, recorded_at) VALUES (?, ?, ?, 'open', ?, ?)`)
			.bind(r.campaign_id, r.id, cid, JSON.stringify({ UserAgent: 'Mozilla/5.0 Firefox/120.0' }), sqliteUtcOf(at(30)))
			.run();
	}
	const sqliteUtcOf = (d: Date) => d.toISOString().replace('T', ' ').slice(0, 19);
	const lanes = async (aid: number, cid: number) =>
		(
			await db
				.prepare(
					`SELECT v.detail FROM automation_enrollment_events v JOIN automation_enrollments e ON e.id = v.enrollment_id
					 WHERE e.automation_id = ? AND e.contact_id = ? AND v.kind = 'wait' ORDER BY v.id`
				)
				.bind(aid, cid)
				.all<{ detail: string }>()
		).results.map((r) => r.detail);

	it('fix 1: after a skipped Email 1, "wait until they open it" reads the earlier send: opened → YES, no reminder', async () => {
		const { aid, trigger } = await openedWaitFlow();
		const c = await contact();
		await enroll(db, aid, [c], { trigger, now: T0 });
		await tick(db, cfg, { now: T0 }); // Email 1
		await realOpen(c);
		await tick(db, cfg, { now: at(60) }); // the wait: opened → YES
		await tick(db, cfg, { now: at(61) }); // tag "did", the pass completes
		expect(await lanes(aid, c)).toEqual(['opened']);

		await enroll(db, aid, [c], { trigger, now: at(120) }); // a new pass (the last one ended)
		await tick(db, cfg, { now: at(120) }); // Email 1 skipped by the resend limit
		await tick(db, cfg, { now: at(121) }); // the wait reads that earlier send → YES at once
		await tick(db, cfg, { now: at(122) });
		expect(subjects()).toEqual(['Email 1']);
		expect(await lanes(aid, c)).toEqual(['opened', 'opened']);
	});

	it('fix 1: not opened → the wait still waits, then takes NO (the reminder goes out)', async () => {
		const { aid, trigger } = await openedWaitFlow();
		const c = await contact();
		await enroll(db, aid, [c], { trigger, now: T0 });
		await tick(db, cfg, { now: T0 });
		await tick(db, cfg, { now: at(60) }); // waiting
		await enroll(db, aid, [c], { trigger, now: at(120) }); // restart mid-wait
		await tick(db, cfg, { now: at(120) }); // Email 1 skipped
		await tick(db, cfg, { now: at(121) }); // the wait starts: not opened, parks
		expect(await lanes(aid, c)).toEqual([]);
		expect(subjects()).toEqual(['Email 1']);
		await tick(db, cfg, { now: at(121 + 24 * 60 + 1) }); // past its day: NO
		await tick(db, cfg, { now: at(121 + 24 * 60 + 2) }); // the reminder
		expect(await lanes(aid, c)).toEqual(['timed out']);
		expect(subjects()).toEqual(['Email 1', 'Reminder']);
	});

	it('fix 1: Simulate says the wait goes YES when the skipped email’s earlier send was opened', async () => {
		const { aid, trigger } = await openedWaitFlow();
		const c = await contact();
		await enroll(db, aid, [c], { trigger, now: T0 });
		await tick(db, cfg, { now: T0 });
		await realOpen(c);
		const { simulateContact } = await import('../src/lib/server/automation-simulate');
		const sim = await simulateContact(db, aid, c, at(120));
		expect(sim!.path[0].decision).toBe('Would be skipped: “Email 1”');
		expect(sim!.path[1].decision).toMatch(/right away/);
		expect(sim!.path.some((s) => s.decision === 'Sends “Reminder”')).toBe(false);
	});

	it('fix 2: a paused restart automation keeps the restart rules for the resume', async () => {
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = new URL(String(input));
			return new Response(JSON.stringify({ Answer: [{ type: url.searchParams.get('type') === 'MX' ? 15 : 1 }] }), { status: 200 });
		}) as typeof fetch;
		clearMxCache();
		const listId = await group('Paused import', 'list');
		const { aid, trigger } = await flow({ type: 'list_added', list_id: listId });
		await step(aid, 0, 'email', { delay_before_seconds: 86400 });
		await activate(aid);
		const member = await contact('member@pausedimport.test');
		const outsider = await contact('outsider@pausedimport.test');
		await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(listId, member).run();
		await enroll(db, aid, [member, outsider], { trigger, now: T0 }); // both mid-pass since T0
		await db.prepare("UPDATE automations SET status = 'paused' WHERE id = ?").bind(aid).run();

		const fd = new FormData();
		fd.set('file', new File(['email\nmember@pausedimport.test\noutsider@pausedimport.test'], 'people.csv', { type: 'text/csv' }));
		fd.set('email_col', 'email');
		fd.set('list_name', 'Paused import');
		await contactActions.import({ platform: { env }, request: new Request('https://app.test/contacts?/import', { method: 'POST', body: fd }) } as any);
		expect(
			(await db.prepare('SELECT contact_id, can_restart FROM automation_pending_triggers WHERE automation_id = ? ORDER BY contact_id').bind(aid).all()).results
		).toEqual([
			{ contact_id: member, can_restart: 0 },
			{ contact_id: outsider, can_restart: 1 }
		]);

		await activate(aid);
		const post = new FormData();
		post.set('confirm', '1');
		await editorActions.enrollPending({
			platform: { env },
			params: { id: String(aid) },
			locals: { user: { ...user, name: null } },
			request: new Request(`https://app.test/automations/${aid}?/enrollPending`, { method: 'POST', body: post })
		} as any);
		expect(await statuses(aid, member)).toEqual(['active']); // already on the list: untouched
		expect(await statuses(aid, outsider)).toEqual(['restarted', 'active']); // a real addition
	});

	it('fix 2: an own change recorded while paused is ignored on resume', async () => {
		const tag = await group('own-paused');
		const { aid, trigger } = await flow({ type: 'list_added', list_id: tag });
		await step(aid, 0, 'email', { delay_before_seconds: 86400 });
		await activate(aid);
		const c = await contact();
		await enroll(db, aid, [c], { trigger, now: T0 });
		await db.prepare("UPDATE automations SET status = 'paused' WHERE id = ?").bind(aid).run();
		await autoEnroll(db, tag, [c], { added: [c], actorAutomationId: aid });
		await activate(aid);
		const post = new FormData();
		post.set('confirm', '1');
		await editorActions.enrollPending({
			platform: { env },
			params: { id: String(aid) },
			locals: { user: { ...user, name: null } },
			request: new Request(`https://app.test/automations/${aid}?/enrollPending`, { method: 'POST', body: post })
		} as any);
		expect(await statuses(aid, c)).toEqual(['active']);
		expect((await ignoredBy(aid)).own_change).toBe(1);
	});

	it('fix 3: a restart that lands mid-send waits two minutes; an overlapping tick sends nothing', async () => {
		const F0 = new Date('2031-01-01T12:00:00Z'); // ahead of the real clock, so it is the one in charge
		const fa = (min: number) => new Date(F0.getTime() + min * 60_000);
		const made = await createAutomation(
			db,
			{ name: 'Overlap', triggers: [{ type: 'list_added', list_id: await group('overlap') }], reentry: 'restart', restart_window_seconds: 60 },
			actor
		);
		if (!made.ok) throw new Error(made.error);
		const aid = made.data.automation_id;
		const trig = (await triggersOf(db, aid))[0];
		const trigger = { id: trig.id, type: trig.trigger_type };
		await step(aid, 0, 'email', { subject: 'First' });
		await step(aid, 1, 'wait', WAIT_DAY);
		await activate(aid);
		const c = await contact();
		await enroll(db, aid, [c], { trigger, now: F0 });

		spies.sendBatch.mockImplementationOnce(async (_t: string, msgs: unknown[]) => {
			await enroll(db, aid, [c], { trigger, now: fa(2) }); // the restart lands while sending
			await tick(db, cfg, { now: fa(2) }); // an overlapping tick right then
			return msgs.map((_, i) => ({ ErrorCode: 0, Message: 'OK', MessageID: `overlap-${i}` }));
		});
		await tick(db, cfg, { now: F0 });
		expect(spies.sendBatch).toHaveBeenCalledTimes(1);
		const fresh = await one<{ id: number; next_run_at: string }>("SELECT id, next_run_at FROM automation_enrollments WHERE contact_id = ? AND status = 'active'", c);
		expect(fresh.next_run_at).toBe(sqliteUtcOf(fa(4)));
		await tick(db, cfg, { now: fa(3) }); // still inside the two minutes
		expect(spies.sendBatch).toHaveBeenCalledTimes(1);
		await tick(db, cfg, { now: fa(5) }); // the old send's row exists: the resend limit skips it
		expect(spies.sendBatch).toHaveBeenCalledTimes(1);
		expect(await one("SELECT COUNT(*) AS n FROM automation_enrollment_events WHERE enrollment_id = ? AND kind = 'skipped'", fresh.id)).toEqual({ n: 1 });
	});

	it('fix 4: markers only for restart automations, and old ones are cleared by the poll', async () => {
		const multi = await flow({ type: 'list_added', list_id: await group('m4') }, 'multiple');
		await step(multi.aid, 0, 'tag', { tag_action: 'add', tag_name: 'm4tag' });
		await activate(multi.aid);
		const c = await contact();
		await enroll(db, multi.aid, [c], { trigger: multi.trigger, now: T0 });
		await tick(db, cfg, { now: T0 });
		expect(await one('SELECT COUNT(*) AS n FROM automation_own_changes')).toEqual({ n: 0 });

		const seg = await group('Seg4', 'tag', { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'z4' }] });
		const r = await flow({ type: 'list_added', list_id: seg });
		await activate(r.aid);
		await db.prepare('INSERT INTO automation_own_changes (automation_id, contact_id, at) VALUES (?, ?, ?)').bind(r.aid, c, sqliteUtcOf(T0)).run();
		await processSegmentTriggers(db, at(8 * 24 * 60));
		expect(await one('SELECT COUNT(*) AS n FROM automation_own_changes')).toEqual({ n: 0 });
	});
});
