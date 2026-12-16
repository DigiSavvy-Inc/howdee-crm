import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';

// #810: Notify someone, Update a field and Send a webhook steps. One fixed clock: every tick takes
// `now`; webhook calls go to a fake fetch, never the network; mail goes to a mocked sendBatch.
const spies = vi.hoisted(() => ({ sendBatch: vi.fn() }));
vi.mock('../src/lib/server/postmark', async (orig) => ({ ...(await orig<object>()), sendBatch: spies.sendBatch }));

import { pruneStepRuns, tick, type EngineConfig } from '../src/lib/server/automations';
import { setUserEmail } from '../src/lib/server/users';
import { BULK_ACTIVATE_CHECK, bulkSetStatus } from '../src/lib/server/automation-bulk';
import { tableInsertSql } from '../scripts/restore-backup-lib.mjs';
import { cleanRow, REDACTED_COLUMNS } from '../src/lib/server/backups';
import { lastTickJson } from '../src/lib/server/tick-log';
import { notifyUnverifiedWarnings } from '../src/lib/server/automation-action-config';
import { fieldStepHooks } from '../src/lib/server/contact-triggers';
import {
	addStep,
	createFromSpec,
	deleteStep,
	duplicateAutomation,
	moveStep,
	reorderSteps,
	setStepWait,
	readSpec,
	replaceSpec,
	updateStep,
	validateSpec,
	WEBHOOK_SECRET_AGAIN
} from '../src/lib/server/automation-write';
import { activationProblems } from '../src/lib/server/automation-bulk';
import { runWebhook } from '../src/lib/server/automation-actions';
import { notifyOutsideWarnings } from '../src/lib/server/automation-action-config';
import { simulateContact } from '../src/lib/server/automation-simulate';
import { outlineLines } from '../src/lib/server/ai/tools/automation-input';
import { tagLoopFor } from '../src/lib/server/automation-tag-loops';
import { stepTitles } from '../src/lib/server/automation-flow';
import {
	BLOCKED_FIELD_ERROR,
	ASK_ADMIN_TO_COPY,
	NOTIFY_OUTSIDE_ADMIN_ONLY,
	NOTIFY_OUTSIDE_STEP_ADMIN_ONLY,
	NOTIFY_RATE_HELD_DAY,
	STEP_RUN_PENDING,
	NOTIFY_RATE_HELD_MINUTE,
	NOTIFY_TICK_HELD,
	WEBHOOK_ADMIN_ONLY,
	WEBHOOK_RATE_HELD,
	WEBHOOK_TICK_HELD,
	notifyTitle,
	webhookActionUrlProblem
} from '../src/lib/automation-actions';
import { actions } from '../src/routes/automations/[id]/+page.server';
import { generateApiKey } from '../src/lib/server/api-keys';
import { POST as createPOST } from '../src/routes/api/v1/automations/+server';
import { PUT as specPUT } from '../src/routes/api/v1/automations/[id]/spec/+server';
import { PATCH as stepPATCH, DELETE as stepDELETE } from '../src/routes/api/v1/automations/[id]/steps/[stepId]/+server';
import { POST as duplicatePOST } from '../src/routes/api/v1/automations/[id]/duplicate/+server';
import { POST as mcpPOST } from '../src/routes/mcp/+server';
import { resetMcpRateLimits } from '../src/lib/server/mcp/server';
import { TOOLS, runTool } from '../src/lib/server/ai/tools';
import type { ToolContext } from '../src/lib/server/ai/tools/types';
import { createThread } from '../src/lib/server/ai/threads';
import { modelInfo } from '../src/lib/ai-models';
import type { AutomationSpec, TriggerSpec } from '../src/lib/automation-spec';

const db = (env as any).DB as D1Database;
const actor = { kind: 'system' } as const;
const T0 = new Date('2026-12-01T12:00:00Z');
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
// A MAIL_TOKEN_KEY made at run time (32 random bytes, base64url).
const MAIL_KEY = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
	.replace(/\+/g, '-')
	.replace(/\//g, '_')
	.replace(/=+$/, '');
// A made-up signing phrase, put together at run time so no scanner reads it as a key.
const SIGNING = ['made', 'up', 'phrase', 'for', 'tests'].join('-');
const OTHER_SIGNING = ['another', 'made', 'up', 'phrase'].join('-');

type Call = { url: string; init: RequestInit };
function fakeFetch(status = 200, calls: Call[] = [], headers: Record<string, string> = {}): typeof fetch {
	return (async (url: string, init: RequestInit) => {
		calls.push({ url, init });
		return new Response('ok', { status, headers });
	}) as unknown as typeof fetch;
}
const cfg = (over: Partial<EngineConfig> = {}): EngineConfig => ({
	token: 'x',
	secret: 's',
	baseUrl: 'https://app.test',
	stream: 'broadcast',
	envFrom: 'team@ourco.example',
	mailKey: MAIL_KEY,
	fieldSteps: fieldStepHooks,
	fetch: fakeFetch(),
	...over
});

beforeEach(async () => {
	vi.clearAllMocks();
	resetMcpRateLimits();
	spies.sendBatch.mockImplementation(async (_t: string, msgs: unknown[]) => msgs.map((_, i) => ({ ErrorCode: 0, Message: 'OK', MessageID: `m-${Math.random()}-${i}` })));
	await db.batch([
		db.prepare('DELETE FROM automation_step_runs'),
		db.prepare('DELETE FROM automation_action_calls'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM trigger_contact_queue'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automation_labels'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM unsubscribes'),
		db.prepare('DELETE FROM api_keys'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare("DELETE FROM app_state WHERE key IN ('automation_frequency_cap', 'timezone') OR key LIKE 'step_undo:%'"),
		db.prepare("DELETE FROM custom_fields WHERE key IN ('plan', 'renewal')"),
		db.prepare('DELETE FROM contacts'),
		db.prepare("DELETE FROM users WHERE github_login LIKE 't810-%'")
	]);
	await db.prepare("INSERT INTO app_state (key, value) VALUES ('timezone', 'UTC')").run();
});

const one = async <T>(sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).first<T>())!;

async function contact(email: string, meta: Record<string, string> = {}, firstName: string | null = 'Jane'): Promise<number> {
	return (await one<{ id: number }>('INSERT INTO contacts (email, first_name, subscribed, meta) VALUES (?, ?, 1, ?) RETURNING id', email, firstName, JSON.stringify(meta))).id;
}
/** A team member; their address is verified unless `verified` is false. */
async function user(email: string | null, role: 'admin' | 'member' = 'member', verified = true): Promise<number> {
	const login = `t810-${Math.random().toString(36).slice(2, 10)}`;
	return (
		await one<{ id: number }>(
			'INSERT INTO users (github_login, role, email, email_verified_at) VALUES (?, ?, ?, ?) RETURNING id',
			login,
			role,
			email,
			email && verified ? '2026-11-01 00:00:00' : null
		)
	).id;
}
async function make(spec: AutomationSpec, opts = {}): Promise<number> {
	const r = await createFromSpec(db, spec, actor, opts);
	if (!r.ok) throw new Error(JSON.stringify(r));
	return r.data.automation_id;
}
async function active(spec: AutomationSpec, opts = {}): Promise<number> {
	const id = await make(spec, opts);
	await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(id).run();
	return id;
}
async function firstStep(automationId: number): Promise<number> {
	return (await one<{ id: number }>('SELECT id FROM automation_steps WHERE automation_id = ? AND parent_step_id IS NULL ORDER BY position LIMIT 1', automationId)).id;
}
async function enrollAt(automationId: number, contactId: number, extra: { chain_hops?: number; chain_started_at?: string } = {}): Promise<number> {
	return (
		await one<{ id: number }>(
			"INSERT INTO automation_enrollments (automation_id, contact_id, current_step_id, status, next_run_at, enrolled_at, chain_hops, chain_started_at) VALUES (?, ?, ?, 'active', '2026-12-01 11:00:00', '2026-12-01 11:00:00', ?, ?) RETURNING id",
			automationId,
			contactId,
			await firstStep(automationId),
			extra.chain_hops ?? 0,
			extra.chain_started_at ?? null
		)
	).id;
}
async function events(enrollmentId: number) {
	return (await db.prepare('SELECT kind, detail FROM automation_enrollment_events WHERE enrollment_id = ? ORDER BY id').bind(enrollmentId).all<{ kind: string; detail: string | null }>()).results;
}
const pass = (id: number) => one<{ status: string; last_error: string | null; next_run_at: string | null }>('SELECT status, last_error, next_run_at FROM automation_enrollments WHERE id = ?', id);
const runs = async (automationId: number) => (await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_step_runs WHERE automation_id = ?', automationId)).n;
const calls810 = async (automationId: number) => (await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_action_calls WHERE automation_id = ?', automationId)).n;
/** `n` earlier real calls of a step kind in the call record, `secondsAgo` before T0. */
async function pastRuns(automationId: number, kind: string, n: number, secondsAgo: number, host: string | null = null): Promise<void> {
	await db
		.prepare(`INSERT INTO automation_action_calls (automation_id, kind, host, at) SELECT ?, ?, ?, datetime(?, ?) FROM json_each(?)`)
		.bind(automationId, kind, host, '2026-12-01 12:00:00', `-${secondsAgo} seconds`, JSON.stringify([...Array(n).keys()]))
		.run();
}

/** An automation with a lone webhook step, added the way the builder does it for an admin. */
async function webhookFlow(webhook: Record<string, unknown>, status = 'active'): Promise<{ id: number; stepId: number }> {
	const id = await make({ name: 'Hook', triggers: [], steps: [{ type: 'end' }] });
	await db.prepare('DELETE FROM automation_steps WHERE automation_id = ?').bind(id).run();
	const r = await addStep(db, id, { type: 'action', action: { kind: 'webhook', webhook: webhook as never } }, actor, { admin: true, builder: true, mailKey: MAIL_KEY });
	if (!r.ok) throw new Error(JSON.stringify(r));
	await db.prepare('UPDATE automation_steps SET ready = 1 WHERE id = ?').bind(r.data.step_id).run();
	await db.prepare('UPDATE automations SET status = ? WHERE id = ?').bind(status, id).run();
	return { id, stepId: r.data.step_id };
}

// ── Surfaces: the builder's actions, the Data API, MCP and the assistant ─────────────────────

const platformEnv = { ...(env as any), POSTMARK_TOKEN: 'srv', POSTMARK_STREAM: 'broadcast', POSTMARK_FROM: 'team@ourco.example', SESSION_SECRET: 'sec', PUBLIC_BASE_URL: 'https://app.test', MAIL_TOKEN_KEY: MAIL_KEY };
function builder(aid: number, fields: Record<string, string | string[]>, u: { id: number; role: string }) {
	const fd = new FormData();
	for (const [k, v] of Object.entries(fields)) for (const x of Array.isArray(v) ? v : [v]) fd.append(k, x);
	const url = new URL(`https://app.test/automations/${aid}`);
	return { platform: { env: platformEnv }, params: { id: String(aid) }, url, locals: { user: u }, request: new Request(url, { method: 'POST', body: fd }) } as any;
}
async function draftKey(): Promise<string> {
	const k = await generateApiKey();
	await db
		.prepare('INSERT INTO api_keys (label, token_hash, token_prefix, token_last4, scope) VALUES (?, ?, ?, ?, ?)')
		.bind('t', k.tokenHash, k.prefix, k.last4, 'automations:draft')
		.run();
	return k.token;
}
function api(path: string, method: string, token: string, body?: unknown, params: Record<string, string> = {}) {
	const url = new URL(`https://app.test${path}`);
	const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
	return { request: new Request(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), platform: { env }, url, params } as any;
}
const jsonOf = async (res: Response) => JSON.parse(await res.text());
async function mcp(token: string, name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; text: string }> {
	const url = new URL('https://app.test/mcp');
	const res = await mcpPOST({
		request: new Request(url, {
			method: 'POST',
			headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
		}),
		platform: { env },
		url,
		params: {}
	} as any);
	const r = JSON.parse(await res.text()).result;
	return { isError: r.isError, text: r.content[0].text };
}
let seq = 0;
async function assistant(memberId: number): Promise<ToolContext> {
	const threadId = await createThread(db, memberId, modelInfo('claude-sonnet-5-5')!.id, 'medium', 'test');
	const u = { id: memberId, github_login: 't810-m', role: 'member', name: null, avatar_url: null, tourSeen: true, navLayout: 'top', passwordSetAt: null, mustChangePassword: false } as any;
	return { db, user: u, baseUrl: 'https://app.test', now: T0, threadId };
}
const tool = (ctx: ToolContext, name: string, input: Record<string, unknown>) => runTool(ctx, name, input, TOOLS, `tu_${++seq}`);
const toolText = (r: unknown) => JSON.stringify(r);

/** Runs the engine's claim, then cancels the pass before the step runs (a cancel racing the tick). */
function cancelAfterClaim(base: D1Database, enrollmentId: number): D1Database {
	const wrapStmt = (stmt: D1PreparedStatement): D1PreparedStatement =>
		new Proxy(stmt, {
			get(t, k) {
				if (k === 'bind') return (...args: unknown[]) => wrapStmt(t.bind(...args));
				if (k === 'run')
					return async () => {
						const r = await t.run();
						await base.prepare("UPDATE automation_enrollments SET status = 'cancelled', ended_at = datetime('now') WHERE id = ?").bind(enrollmentId).run();
						return r;
					};
				const v = (t as any)[k];
				return typeof v === 'function' ? v.bind(t) : v;
			}
		});
	return new Proxy(base, {
		get(t, k) {
			if (k === 'prepare') return (sql: string) => (sql.includes('claimed_until = datetime(MAX') ? wrapStmt(t.prepare(sql)) : t.prepare(sql));
			const v = (t as any)[k];
			return typeof v === 'function' ? v.bind(t) : v;
		}
	});
}

describe('Notify someone', () => {
	it('emails only the team, as system mail, once per visit and outside the frequency cap', async () => {
		await user('owner@ourco.example');
		const sales = await user('sales@ourco.example');
		const c = await contact('jane@customer.test');
		// The contact already got an automation email today and the cap is 1 per day.
		await db.prepare("INSERT INTO app_state (key, value) VALUES ('automation_frequency_cap', ?)").bind(JSON.stringify({ per_day: 1, per_week: null })).run();
		const owner = (await one<{ id: number }>("SELECT id FROM users WHERE email = 'owner@ourco.example'")).id;
		const id = await active({
			name: 'Notify',
			triggers: [],
			steps: [{ type: 'action', action: { kind: 'notify', notify: { user_ids: [owner, sales], emails: ['sales@ourco.example'], subject: 'Lead {{first_name}}', body: 'Look at {{email}}' } } }]
		});
		const e = await enrollAt(id, c);
		await db
			.prepare("INSERT INTO automation_enrollment_events (enrollment_id, automation_id, contact_id, step_id, kind, at) VALUES (?, ?, ?, NULL, 'sent', '2026-12-01 10:00:00')")
			.bind(e, id, c)
			.run();
		const summary = await tick(db, cfg(), { now: T0 });

		expect(spies.sendBatch).toHaveBeenCalledTimes(1);
		const sent = (spies.sendBatch.mock.calls[0][1] as { To: string }[]).map((m) => m.To).sort();
		expect(sent).toEqual(['owner@ourco.example', 'sales@ourco.example']);
		const msg = spies.sendBatch.mock.calls[0][1][0] as { Subject: string; HtmlBody: string };
		expect(msg.Subject).toBe('Lead Jane');
		expect(msg.HtmlBody).toContain('https://app.test/contacts/');
		expect(msg.HtmlBody).not.toContain('%%UNSUB_URL%%');
		expect((await one<{ system_kind: string }>('SELECT system_kind FROM campaigns ORDER BY id DESC LIMIT 1')).system_kind).toBe('automation_notify');
		const ev = await events(e);
		expect(ev.some((x) => x.kind === 'action' && x.detail === 'notified owner@ourco.example and sales@ourco.example')).toBe(true);
		expect(ev.filter((x) => x.kind === 'sent')).toHaveLength(1); // only the earlier email: notify never counts
		expect((await pass(e)).status).toBe('completed');
		expect(summary.actions.notified).toBe(1);

		// A crashed tick re-running the same visit finds the claim and sends nothing more.
		await db.prepare("UPDATE automation_enrollments SET status = 'active', next_run_at = '2026-12-01 11:00:00', ended_at = NULL WHERE id = ?").bind(e).run();
		await tick(db, cfg(), { now: T0 });
		expect(spies.sendBatch).toHaveBeenCalledTimes(1);
	});

	it('never emails the contact or a suppressed address', async () => {
		const a = await user('owner@ourco.example');
		const b = await user('bounced@ourco.example');
		const c = await contact('owner@ourco.example'); // the contact is a team member too
		await db.prepare("INSERT INTO unsubscribes (email, reason, detail) VALUES ('bounced@ourco.example', 'HardBounce', 'via Postmark')").run();
		const id = await active({ name: 'N', triggers: [], steps: [{ type: 'action', action: { kind: 'notify', notify: { user_ids: [a, b], emails: [], subject: 'S', body: 'B' } } }] });
		const e = await enrollAt(id, c);
		await tick(db, cfg(), { now: T0 });
		expect(spies.sendBatch).not.toHaveBeenCalled();
		expect((await events(e)).some((x) => x.detail === 'skipped: no one to notify')).toBe(true);
	});

	it('holds when sending is not set up, like an email step', async () => {
		await user('sales@ourco.example');
		const c = await contact('jane@customer.test');
		const id = await active({ name: 'N', triggers: [], steps: [{ type: 'action', action: { kind: 'notify', notify: { user_ids: [], emails: ['sales@ourco.example'], subject: 'S', body: 'B' } } }] });
		const e = await enrollAt(id, c);
		await tick(db, cfg({ token: '', provider: null }), { now: T0 });
		expect(spies.sendBatch).not.toHaveBeenCalled();
		const row = await pass(e);
		expect(row.status).toBe('active');
		expect(row.last_error).toMatch(/sending/i);
		expect(await runs(id)).toBe(0);
	});

	it('needs someone to notify', async () => {
		const problems = await validateSpec(db, { name: 'x', triggers: [], steps: [{ type: 'action', action: { kind: 'notify', notify: { user_ids: [], emails: [], subject: 'S', body: '' } } }] });
		expect(problems[0].message).toMatch(/who to notify/);
		const nobody = await user(null);
		const id = await active({ name: 'N', triggers: [], steps: [{ type: 'action', action: { kind: 'notify', notify: { user_ids: [nobody], emails: [], subject: 'S', body: '' } } }] });
		expect((await activationProblems(db, id))[0]?.message).toMatch(/No one to notify/);
	});

	it('takes an outside address only from an admin in the builder', async () => {
		const admin = await user('boss@ourco.example', 'admin');
		const member = await user('mem@ourco.example');
		const outside = { kind: 'notify' as const, notify: { user_ids: [member], emails: ['someone@elsewhere.test'], subject: 'S', body: 'B' } };
		const spec: AutomationSpec = { name: 'Out', triggers: [], steps: [{ type: 'action', action: outside }] };

		// Whole-flow spec (also what the assistant and the API create from).
		expect((await validateSpec(db, spec))[0]?.message).toContain(NOTIFY_OUTSIDE_ADMIN_ONLY);
		// The Data API, create and step edit.
		const key = await draftKey();
		const created = await createPOST(api('/api/v1/automations', 'POST', key, spec));
		expect(created.status).toBe(400);
		expect(JSON.stringify(await jsonOf(created))).toContain('does not belong to a team member');
		const id = await make({ name: 'Team', triggers: [], steps: [{ type: 'action', action: { kind: 'notify', notify: { user_ids: [member], emails: [], subject: 'S', body: 'B' } } }] });
		const step = await firstStep(id);
		const patch = await stepPATCH(api(`/api/v1/automations/${id}/steps/${step}`, 'PATCH', key, { action: outside }, { id: String(id), stepId: String(step) }));
		expect(patch.status).toBe(400);
		// MCP.
		const m = await mcp(key, 'edit_automation_step', { automation_id: id, step_id: step, fields: { action: outside } });
		expect(m.isError).toBe(true);
		expect(m.text).toContain('does not belong to a team member');
		// The assistant.
		const ctx = await assistant(member);
		const r = await tool(ctx, 'build_automation', { name: 'Asst', steps: [{ type: 'action', action: outside }] });
		expect(toolText(r)).toContain('does not belong to a team member');
		expect((await one<{ n: number }>("SELECT COUNT(*) AS n FROM automations WHERE name = 'Asst'")).n).toBe(0);
		// A member in the builder may not add one…
		const asMember = (await actions.updateStep(
			builder(id, { step_id: String(step), action_kind: 'notify', notify_user_id: String(member), notify_emails: 'someone@elsewhere.test', notify_subject: 'S', notify_body: 'B' }, { id: member, role: 'member' })
		)) as any;
		expect(asMember.status).toBe(400);
		expect(asMember.data.error).toContain(NOTIFY_OUTSIDE_ADMIN_ONLY);
		// …an admin may; the step is then admin-only: a member can't even change its subject.
		const asAdmin = (await actions.updateStep(
			builder(id, { step_id: String(step), action_kind: 'notify', notify_user_id: String(member), notify_emails: 'someone@elsewhere.test', notify_subject: 'S', notify_body: 'B' }, { id: admin, role: 'admin' })
		)) as any;
		expect(asAdmin).toMatchObject({ ok: true });
		const keep = (await actions.updateStep(
			builder(id, { step_id: String(step), action_kind: 'notify', notify_user_id: String(member), notify_emails: 'someone@elsewhere.test', notify_subject: 'New subject', notify_body: 'B' }, { id: member, role: 'member' })
		)) as any;
		expect(keep.data.error).toBe(NOTIFY_OUTSIDE_STEP_ADMIN_ONLY);
	});

	it('names every address everywhere, and says "the team" only when every one is a team member', async () => {
		const ids = [await user('a@ourco.example'), await user('b@ourco.example'), await user('c@ourco.example'), await user('d@ourco.example')];
		const people = ids.map((id, i) => ({ id, email: `${'abcd'[i]}@ourco.example` }));
		const team = { user_ids: ids, emails: [], subject: 'Hot lead', body: 'B' };
		expect(notifyTitle(team, people)).toBe('Notify the team: a@ourco.example, b@ourco.example, c@ourco.example and 1 more · Hot lead');
		const mixed = { user_ids: [ids[0]], emails: ['x@elsewhere.test'], subject: 'Hot lead', body: 'B' };
		const title = notifyTitle(mixed, people);
		expect(title).toBe('Email to a@ourco.example and x@elsewhere.test · Hot lead');
		expect(title).not.toMatch(/team|internal/i);

		// The assistant's approval outline lists every address in full.
		const outline = (await outlineLines(db, { name: 'O', triggers: [], steps: [{ type: 'action', action: { kind: 'notify', notify: mixed } }] })).join('\n');
		expect(outline).toContain('Email to a@ourco.example and x@elsewhere.test');
		expect(outline).not.toMatch(/internal|to the team/i);
		const teamOutline = (await outlineLines(db, { name: 'O', triggers: [], steps: [{ type: 'action', action: { kind: 'notify', notify: team } }] })).join('\n');
		expect(teamOutline).toContain('a@ourco.example, b@ourco.example, c@ourco.example and d@ourco.example');

		// An admin's step with an outside address: the activation confirm and the check titles name it.
		const id = await make({ name: 'Mixed', triggers: [], steps: [{ type: 'action', action: { kind: 'notify', notify: mixed } }] }, { admin: true });
		const warnings = await notifyOutsideWarnings(db, id);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain('x@elsewhere.test');
		expect(warnings[0]).toContain('outside your team');
		await db.prepare('UPDATE users SET disabled_at = datetime(\'now\') WHERE id = ?').bind(ids[0]).run();
		const step = await firstStep(id);
		await db.prepare('UPDATE automation_steps SET ready = 0 WHERE id = ?').bind(step).run();
		expect((await activationProblems(db, id))[0].message).toContain('Email to x@elsewhere.test');
		// The timeline's step title and Simulate.
		expect((await stepTitles(db, [step])).get(step)).toContain('x@elsewhere.test');
		await db.prepare('UPDATE users SET disabled_at = NULL WHERE id = ?').bind(ids[0]).run();
		await db.prepare('UPDATE automation_steps SET ready = 1 WHERE id = ?').bind(step).run();
		const c = await contact('jane@customer.test');
		const sim = await simulateContact(db, id, c, T0);
		expect(sim!.path[0].decision).toBe('Would email: a@ourco.example and x@elsewhere.test (not sent in a simulation)');
	});

	it('sends at most 60 a minute, 500 a day and the per-run cap; the rest wait and go out later', async () => {
		const owner = await user('owner@ourco.example');
		const flow = () => active({ name: 'N', triggers: [], steps: [{ type: 'action', action: { kind: 'notify', notify: { user_ids: [owner], emails: [], subject: 'S', body: 'B' } } }] });

		// A minute: 60 runs in the last 60 seconds hold the next one until the oldest leaves.
		const m = await flow();
		await pastRuns(m, 'notify', 60, 30);
		const e = await enrollAt(m, await contact('jane@customer.test'));
		await tick(db, cfg(), { now: T0 });
		expect(spies.sendBatch).not.toHaveBeenCalled();
		const held = await pass(e);
		expect(held).toMatchObject({ status: 'active', last_error: NOTIFY_RATE_HELD_MINUTE, next_run_at: '2026-12-01 12:00:30' });
		expect((await events(e)).filter((x) => x.kind === 'held' && x.detail === NOTIFY_RATE_HELD_MINUTE)).toHaveLength(1);
		expect(await calls810(m)).toBe(60); // a held pass makes no call
		expect(await runs(m)).toBe(0);
		await tick(db, cfg(), { now: at(31) });
		expect(spies.sendBatch).toHaveBeenCalledTimes(1);
		expect(await pass(e)).toMatchObject({ status: 'completed', last_error: null });

		// A day (limit lowered for the test).
		const d = await flow();
		await pastRuns(d, 'notify', 2, 3600);
		const e2 = await enrollAt(d, await contact('joe@customer.test'));
		await tick(db, cfg({ actionLimits: { notifyPerDay: 2 } }), { now: T0 });
		expect(await pass(e2)).toMatchObject({ status: 'active', last_error: NOTIFY_RATE_HELD_DAY, next_run_at: '2026-12-02 11:00:00' });
		// (The engine also picks passes due by the real clock: end this one so it stays out of the next part.)
		await db.prepare("UPDATE automation_enrollments SET status = 'cancelled' WHERE id = ?").bind(e2).run();

		// One engine run (limit lowered for the test): the second pass waits for the next run.
		vi.clearAllMocks();
		const p = await flow();
		const p1 = await enrollAt(p, await contact('p1@customer.test'));
		const p2 = await enrollAt(p, await contact('p2@customer.test'));
		await tick(db, cfg({ actionLimits: { notifyPerTick: 1 } }), { now: at(100) });
		expect(spies.sendBatch).toHaveBeenCalledTimes(1);
		const states = [await pass(p1), await pass(p2)];
		expect(states.map((s) => s.status).sort()).toEqual(['active', 'completed']);
		expect(states.find((s) => s.status === 'active')!.last_error).toBe(NOTIFY_TICK_HELD);
		await tick(db, cfg({ actionLimits: { notifyPerTick: 1 } }), { now: at(200) });
		expect(spies.sendBatch).toHaveBeenCalledTimes(2);
		expect((await pass(p1)).status).toBe('completed');
		expect((await pass(p2)).status).toBe('completed');
	});
});

describe('Update a field', () => {
	it('sets a custom field from a merge value and a standard field to today, never email or status', async () => {
		await db.prepare("INSERT INTO custom_fields (key, label, type) VALUES ('plan', 'Plan', 'text')").run();
		const c = await contact('jane@customer.test', { tier: 'gold' });
		const id = await active({
			name: 'F',
			triggers: [],
			steps: [
				{ type: 'action', action: { kind: 'update_field', update_field: { field: 'plan', mode: 'value', value: 'pro-{{field:tier}}' } } },
				{ type: 'action', action: { kind: 'update_field', update_field: { field: 'last_name', mode: 'today' } } }
			]
		});
		const e = await enrollAt(id, c);
		const s1 = await tick(db, cfg(), { now: T0 });
		expect(s1.actions.fields).toBe(1);
		await db.prepare("UPDATE automation_enrollments SET next_run_at = '2026-12-01 11:00:00' WHERE id = ?").bind(e).run();
		await tick(db, cfg(), { now: T0 });
		const row = await one<{ meta: string; last_name: string; email: string; subscribed: number }>('SELECT meta, last_name, email, subscribed FROM contacts WHERE id = ?', c);
		expect(JSON.parse(row.meta).plan).toBe('pro-gold');
		expect(row.last_name).toBe('2026-12-01'); // the fixed clock, in Settings → Timezone (UTC)
		expect(row.email).toBe('jane@customer.test');
		expect(row.subscribed).toBe(1);
		const ev = (await events(e)).map((x) => x.detail);
		expect(ev).toContain('field updated: “Plan”'); // the label, not the key
		expect(ev).toContain('field updated: “Last name”');
	});

	it('uses the timezone setting for today', async () => {
		await db.prepare("UPDATE app_state SET value = 'Pacific/Auckland' WHERE key = 'timezone'").run();
		const c = await contact('jane@customer.test');
		const id = await active({ name: 'F', triggers: [], steps: [{ type: 'action', action: { kind: 'update_field', update_field: { field: 'company', mode: 'today' } } }] });
		await enrollAt(id, c);
		await tick(db, cfg(), { now: T0 });
		expect((await one<{ company: string }>('SELECT company FROM contacts WHERE id = ?', c)).company).toBe('2026-12-02');
	});

	it('cannot touch the email address or the subscription status, in any casing or spelling', async () => {
		for (const field of ['email', 'Email', 'EMAIL', 'e-mail', 'Email_Address', 'email address', 'subscribed', 'Subscribed', 'subscription', 'Subscription Status', 'STATUS', 'unsubscribed', 'hygiene', 'HYGIENE']) {
			const p = await validateSpec(db, { name: 'x', triggers: [], steps: [{ type: 'action', action: { kind: 'update_field', update_field: { field, mode: 'value', value: 'x' } } }] });
			expect(p[0]?.message, field).toBe(BLOCKED_FIELD_ERROR);
		}
		const unknown = await validateSpec(db, { name: 'x', triggers: [], steps: [{ type: 'action', action: { kind: 'update_field', update_field: { field: 'no_such', mode: 'clear' } } }] });
		expect(unknown[0]?.message).toMatch(/no longer exists/);
	});

	it('never writes a greeting stand-in: an empty value does nothing and says so', async () => {
		await db.prepare("INSERT INTO custom_fields (key, label, type) VALUES ('plan', 'Plan', 'text')").run();
		const c = await contact('jane@customer.test', { plan: 'old' }, null);
		const id = await active({ name: 'F', triggers: [], steps: [{ type: 'action', action: { kind: 'update_field', update_field: { field: 'plan', mode: 'value', value: '{{first_name}}' } } }] });
		const e = await enrollAt(id, c);
		await tick(db, cfg(), { now: T0 });
		expect(JSON.parse((await one<{ meta: string }>('SELECT meta FROM contacts WHERE id = ?', c)).meta).plan).toBe('old');
		const ev = await events(e);
		expect(ev.some((x) => x.detail === 'skipped: the value for “Plan” came out empty, so nothing was written')).toBe(true);
		expect(JSON.stringify(ev)).not.toContain('there');
		// A merge tag next to text leaves the text, never "there".
		const id2 = await active({ name: 'G', triggers: [], steps: [{ type: 'action', action: { kind: 'update_field', update_field: { field: 'plan', mode: 'value', value: 'hi {{first_name}}!' } } }] });
		await enrollAt(id2, c);
		await tick(db, cfg(), { now: T0 });
		expect(JSON.parse((await one<{ meta: string }>('SELECT meta FROM contacts WHERE id = ?', c)).meta).plan).toBe('hi !');
	});

	it('starts "Field changes" automations with the acting automation and its hop count', async () => {
		await db.prepare("INSERT INTO custom_fields (key, label, type) VALUES ('plan', 'Plan', 'text')").run();
		const c = await contact('jane@customer.test');
		const watcher = await active({ name: 'Watcher', triggers: [{ type: 'field_changed', field: 'plan' } as TriggerSpec], steps: [{ type: 'tag', tag_action: 'add', tag_name: 'seen' }] });
		const actorId = await active({ name: 'Writer', triggers: [], steps: [{ type: 'action', action: { kind: 'update_field', update_field: { field: 'plan', mode: 'value', value: 'pro' } } }] });
		await enrollAt(actorId, c, { chain_hops: 2, chain_started_at: '2026-12-01 10:00:00' });
		await tick(db, cfg(), { now: T0 });
		const started = await one<{ chain_hops: number; chain_started_at: string; status: string }>('SELECT chain_hops, chain_started_at, status FROM automation_enrollments WHERE automation_id = ?', watcher);
		expect(started).toMatchObject({ chain_hops: 3, chain_started_at: '2026-12-01 10:00:00', status: 'active' });
		// The writer never starts itself, and Activate warns about a visible loop.
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?', actorId)).n).toBe(1);
		const back = await addStep(db, watcher, { type: 'action', action: { kind: 'update_field', update_field: { field: 'plan', mode: 'clear' } } }, actor);
		expect(back.ok).toBe(true);
		await db.prepare("INSERT INTO automation_triggers (automation_id, trigger_type, trigger_config) VALUES (?, 'field_changed', ?)").bind(actorId, JSON.stringify({ field: 'plan', to: null })).run();
		expect(await tagLoopFor(db, actorId)).toEqual(['Writer', 'Watcher', 'Writer']);
	});

	it('records a chain stop like a tag step, and still marks "Date arrives" for a recheck', async () => {
		await db.prepare("INSERT INTO custom_fields (key, label, type) VALUES ('renewal', 'Renewal', 'date')").run();
		const c = await contact('jane@customer.test');
		const watcher = await active({ name: 'Watcher', triggers: [{ type: 'field_changed', field: 'renewal' } as TriggerSpec], steps: [{ type: 'end' }] });
		const dated = await active({ name: 'Dated', triggers: [{ type: 'date_arrives', field: 'renewal', time: '09:00' } as TriggerSpec], steps: [{ type: 'end' }] });
		const writer = await active({ name: 'Writer', triggers: [], steps: [{ type: 'action', action: { kind: 'update_field', update_field: { field: 'renewal', mode: 'today' } } }] });
		const e = await enrollAt(writer, c, { chain_hops: 5, chain_started_at: '2026-12-01 10:00:00' });
		await tick(db, cfg(), { now: T0 });
		expect(JSON.parse((await one<{ meta: string }>('SELECT meta FROM contacts WHERE id = ?', c)).meta).renewal).toBe('2026-12-01');
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?', watcher)).n).toBe(0);
		expect((await one<{ chain_capped_count: number }>('SELECT chain_capped_count FROM automations WHERE id = ?', writer)).chain_capped_count).toBe(1);
		expect((await events(e)).some((x) => /5 automations/.test(x.detail ?? ''))).toBe(true);
		const queued = await one<{ n: number }>(
			'SELECT COUNT(*) AS n FROM trigger_contact_queue q JOIN automation_triggers t ON t.id = q.trigger_id WHERE t.automation_id = ? AND q.contact_id = ?',
			dated,
			c
		);
		expect(queued.n).toBe(1);
	});
});

describe('Send a webhook', () => {
	it('refuses unsafe URLs', () => {
		const own = { ownHosts: ['app.test', 'crm.ourco.example'] };
		for (const u of [
			'http://hooks.example.com/x',
			'https://localhost/x',
			'https://localhost.../x',
			'https://box.internal../x',
			'https://printer.local./x',
			'https://10.0.0.5/x',
			'https://169.254.169.254/latest',
			'https://8.8.8.8/x',
			'https://[2001:db8::1]/x',
			'https://user:pw@hooks.example.com/x',
			'https://hooks.example.com:8443/x',
			'https://app.test/api/x',
			'https://APP.TEST../x',
			'https://crm.ourco.example/x'
		]) {
			expect(webhookActionUrlProblem(u, own), u).not.toBeNull();
		}
		expect(webhookActionUrlProblem('https://hooks.example.com/crm', own)).toBeNull();
		expect(webhookActionUrlProblem('https://hooks.example.com:443/crm', own)).toBeNull();
		expect(webhookActionUrlProblem('https://app.test.example.com/x', own)).toBeNull();
	});

	it('signs the body (checked against an HMAC made here), sends tags as rows, and never follows a redirect', async () => {
		const { seal } = await import('../src/lib/server/crypto-box');
		const cid = await contact('jane@customer.test', { plan: 'pro', private_note: 'no' });
		await db.prepare("UPDATE contacts SET last_name = 'Doe', company = 'Acme' WHERE id = ?").bind(cid).run();
		for (const name of ['trial, paid', 'vip']) {
			const l = await one<{ id: number }>("INSERT INTO lists (name, kind) VALUES (?, 'tag') RETURNING id", name);
			await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(l.id, cid).run();
		}
		const c = { id: cid, email: 'jane@customer.test', name: null, first_name: 'Jane', last_name: 'Doe', company: 'Acme', meta: '{"plan":"pro","private_note":"no"}', tags: 'trial, paid,vip' };
		const call = { automation: { id: 3, name: 'Hook' }, stepId: 9, now: T0, deliveryId: '5-9-0' };
		const calls: Call[] = [];
		const ok = await runWebhook(db, JSON.stringify({ url: 'https://hooks.example.com/x', fields: ['plan'] }), await seal(MAIL_KEY, SIGNING), c, { ...call, mailKey: MAIL_KEY, fetch: fakeFetch(200, calls) });
		expect(ok.ok).toBe(true);
		expect(calls).toHaveLength(1);
		expect(calls[0].init.redirect).toBe('manual');
		const body = String(calls[0].init.body);
		expect(JSON.parse(body).contact).toEqual({ id: cid, email: 'jane@customer.test', name: 'Jane Doe', tags: ['trial, paid', 'vip'], fields: { plan: 'pro' } });
		const header = (calls[0].init.headers as Record<string, string>)['X-DSV-Signature'];
		const t = Math.floor(T0.getTime() / 1000);
		const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SIGNING), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
		const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${body}`)));
		expect(header).toBe(`t=${t},v1=${[...mac].map((b) => b.toString(16).padStart(2, '0')).join('')}`);
		expect(String(t)).toBe('1796126400');

		// A redirect, even to a private address, is not followed: one request, a failure.
		const hop: Call[] = [];
		const redirected = await runWebhook(db, JSON.stringify({ url: 'https://hooks.example.com/x', fields: [] }), null, c, { ...call, fetch: fakeFetch(302, hop, { location: 'https://10.0.0.1/admin' }) });
		expect(redirected).toMatchObject({ ok: false, label: 'webhook failed: redirect (HTTP 302) not followed' });
		expect(hop.map((h) => h.url)).toEqual(['https://hooks.example.com/x']);

		// The app's own host is refused at call time too.
		const self: Call[] = [];
		const own = await runWebhook(db, JSON.stringify({ url: 'https://app.test/hook', fields: [] }), null, c, { ...call, fetch: fakeFetch(200, self), ownHosts: ['app.test'] });
		expect(own.ok).toBe(false);
		expect(self).toHaveLength(0);

		const hang = (async (_u: string, init: RequestInit) =>
			new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))))) as unknown as typeof fetch;
		const slow = await runWebhook(db, JSON.stringify({ url: 'https://hooks.example.com/x', fields: [] }), null, c, { ...call, fetch: hang, timeoutMs: 20 });
		expect(slow).toEqual({ ok: false, label: 'webhook failed: no answer within 10 seconds', called: true });
	});

	it('records a failure and continues, or fails the pass with Stop on failure', async () => {
		const c = await contact('jane@customer.test');
		const go = await webhookFlow({ url: 'https://hooks.example.com/x' });
		const e1 = await enrollAt(go.id, c);
		await tick(db, cfg({ fetch: fakeFetch(500) }), { now: T0 });
		expect((await events(e1)).some((x) => x.detail === 'webhook failed: HTTP 500')).toBe(true);
		expect((await pass(e1)).status).toBe('completed');

		const stop = await webhookFlow({ url: 'https://hooks.example.com/x', stop_on_failure: true });
		const e2 = await enrollAt(stop.id, c);
		await tick(db, cfg({ fetch: fakeFetch(500) }), { now: T0 });
		expect((await pass(e2)).status).toBe('failed');
	});

	it('waits once the automation made 60 calls in the last 60 seconds, then goes in the next window', async () => {
		const c = await contact('jane@customer.test');
		const go = await webhookFlow({ url: 'https://hooks.example.com/x' });
		await pastRuns(go.id, 'webhook', 60, 20);
		const e = await enrollAt(go.id, c);
		const calls: Call[] = [];
		await tick(db, cfg({ fetch: fakeFetch(200, calls) }), { now: T0 });
		expect(calls).toHaveLength(0);
		expect(await pass(e)).toMatchObject({ status: 'active', last_error: WEBHOOK_RATE_HELD, next_run_at: '2026-12-01 12:00:40' });
		expect(await calls810(go.id)).toBe(60); // the held try is not a call
		await tick(db, cfg({ fetch: fakeFetch(200, calls) }), { now: at(41) });
		expect(calls).toHaveLength(1);
		expect(await pass(e)).toMatchObject({ status: 'completed', last_error: null });
		expect(await calls810(go.id)).toBe(61);
	});

	it('shares a per-run budget: calls and time; the rest are held to the next run', async () => {
		const go = await webhookFlow({ url: 'https://hooks.example.com/x' });
		const e1 = await enrollAt(go.id, await contact('a@customer.test'));
		const e2 = await enrollAt(go.id, await contact('b@customer.test'));
		const calls: Call[] = [];
		const s = await tick(db, cfg({ fetch: fakeFetch(200, calls), actionLimits: { webhookCallsPerTick: 1 } }), { now: T0 });
		expect(calls).toHaveLength(1);
		expect(s.actions.webhooks).toBe(1);
		const held = [await pass(e1), await pass(e2)].find((x) => x.status === 'active')!;
		expect(held.last_error).toBe(WEBHOOK_TICK_HELD);
		await tick(db, cfg({ fetch: fakeFetch(200, calls), actionLimits: { webhookCallsPerTick: 1 } }), { now: at(5) });
		expect(calls).toHaveLength(2);
		expect([(await pass(e1)).status, (await pass(e2)).status]).toEqual(['completed', 'completed']);

		// A call that could run past the time budget waits too.
		const slow = await webhookFlow({ url: 'https://hooks.example.com/y' });
		const e3 = await enrollAt(slow.id, await contact('c@customer.test'));
		await tick(db, cfg({ fetch: fakeFetch(200, calls), actionLimits: { webhookMsPerTick: 5000, webhookTimeoutMs: 10_000 } }), { now: at(10) });
		expect(calls).toHaveLength(2);
		expect((await pass(e3)).last_error).toBe(WEBHOOK_TICK_HELD);
	});

	it('only admins in the builder add, change, delete, restore or copy one', async () => {
		const admin = await user('boss@ourco.example', 'admin');
		const member = await user('mem@ourco.example');
		const spec: AutomationSpec = { name: 'x', triggers: [], steps: [{ type: 'action', action: { kind: 'webhook', webhook: { url: 'https://hooks.example.com/x' } } }] };
		expect((await createFromSpec(db, spec, actor)).ok).toBe(false);
		const plain = await make({ name: 'A', triggers: [], steps: [{ type: 'end' }] });
		expect(await addStep(db, plain, { type: 'action', action: { kind: 'webhook' } }, actor)).toMatchObject({ ok: false, error: WEBHOOK_ADMIN_ONLY });

		const hook = await webhookFlow({ url: 'https://hooks.example.com/x', secret: SIGNING }, 'draft');
		const stored = await one<{ action_config: string; action_secret: string; action_secret_hint: string }>('SELECT action_config, action_secret, action_secret_hint FROM automation_steps WHERE id = ?', hook.stepId);
		expect(stored.action_secret).toBeTruthy();
		expect(stored.action_secret_hint).toBe(SIGNING.slice(-4));
		expect(stored.action_config).not.toContain(SIGNING.slice(-4)); // no hint in the settings anyone reads

		// The write layer (the API, MCP and the assistant use it without the admin flag).
		const edit = await updateStep(db, hook.id, { step_id: hook.stepId, fields: { action: { kind: 'notify', notify: { user_ids: [member], emails: [], subject: 'S', body: '' } } } }, actor);
		expect(edit).toMatchObject({ ok: false, error: WEBHOOK_ADMIN_ONLY });
		expect(await deleteStep(db, hook.id, { step_id: hook.stepId }, actor)).toMatchObject({ ok: false, error: WEBHOOK_ADMIN_ONLY });

		// The Data API.
		const key = await draftKey();
		const p = { id: String(hook.id), stepId: String(hook.stepId) };
		const apiEdit = await stepPATCH(api(`/api/v1/automations/${hook.id}/steps/${hook.stepId}`, 'PATCH', key, { action: { kind: 'webhook', webhook: { url: 'https://evil.example.com/x' } } }, p));
		expect(apiEdit.status).toBe(400);
		expect(JSON.stringify(await jsonOf(apiEdit))).toContain(WEBHOOK_ADMIN_ONLY);
		const apiDel = await stepDELETE(api(`/api/v1/automations/${hook.id}/steps/${hook.stepId}`, 'DELETE', key, undefined, p));
		expect(apiDel.status).toBe(400);
		// MCP.
		const mEdit = await mcp(key, 'edit_automation_step', { automation_id: hook.id, step_id: hook.stepId, fields: { action: { kind: 'webhook', webhook: { url: 'https://evil.example.com/x' } } } });
		expect(mEdit).toMatchObject({ isError: true });
		expect(mEdit.text).toContain(WEBHOOK_ADMIN_ONLY);
		const mDel = await mcp(key, 'delete_automation_step', { automation_id: hook.id, step_id: hook.stepId });
		expect(mDel.text).toContain(WEBHOOK_ADMIN_ONLY);
		// The assistant: edit and delete (and so no undo of either).
		const ctx = await assistant(member);
		expect(toolText(await tool(ctx, 'edit_automation_step', { automation_id: hook.id, step_id: hook.stepId, action: { kind: 'notify', notify: { user_ids: [member], subject: 'S', body: 'B' } } }))).toContain(WEBHOOK_ADMIN_ONLY);
		expect(toolText(await tool(ctx, 'delete_automation_step', { automation_id: hook.id, step_id: hook.stepId }))).toContain(WEBHOOK_ADMIN_ONLY);
		expect(toolText(await tool(ctx, 'add_automation_step', { automation_id: hook.id, step: { type: 'action', action: { kind: 'webhook', webhook: { url: 'https://evil.example.com/x' } } } }))).toContain(WEBHOOK_ADMIN_ONLY);
		// The builder, as a member: the same refusal for add, edit and delete.
		const bAdd = (await actions.addStep(builder(hook.id, { type: 'action', action_kind: 'webhook', webhook_url: 'https://evil.example.com/x' }, { id: member, role: 'member' }))) as any;
		expect(bAdd.data.error).toBe(WEBHOOK_ADMIN_ONLY);
		const bEdit = (await actions.updateStep(builder(hook.id, { step_id: String(hook.stepId), action_kind: 'webhook', webhook_url: 'https://evil.example.com/x' }, { id: member, role: 'member' }))) as any;
		expect(bEdit.data.error).toBe(WEBHOOK_ADMIN_ONLY);
		const bDel = (await actions.deleteStep(builder(hook.id, { step_id: String(hook.stepId) }, { id: member, role: 'member' }))) as any;
		expect(bDel.data.error).toBe(WEBHOOK_ADMIN_ONLY);
		const unchanged = await one<{ action_config: string; action_secret: string }>('SELECT action_config, action_secret FROM automation_steps WHERE id = ?', hook.stepId);
		expect(unchanged).toEqual({ action_config: stored.action_config, action_secret: stored.action_secret });

		// An admin deletes it; a member can't undo that; the admin's undo brings it back unfinished,
		// without its secret, and says to enter it again.
		const del = (await actions.deleteStep(builder(hook.id, { step_id: String(hook.stepId) }, { id: admin, role: 'admin' }))) as any;
		expect(del).toMatchObject({ ok: true });
		const memberUndo = (await actions.restoreStep(builder(hook.id, { token: del.undoToken }, { id: member, role: 'member' }))) as any;
		expect(memberUndo.data.error).toBe(WEBHOOK_ADMIN_ONLY);
		const del2 = await webhookFlow({ url: 'https://hooks.example.com/x', secret: SIGNING }, 'draft');
		const d2 = (await actions.deleteStep(builder(del2.id, { step_id: String(del2.stepId) }, { id: admin, role: 'admin' }))) as any;
		const undone = (await actions.restoreStep(builder(del2.id, { token: d2.undoToken }, { id: admin, role: 'admin' }))) as any;
		expect(undone).toMatchObject({ ok: true, notice: WEBHOOK_SECRET_AGAIN });
		const back = await one<{ ready: number; action_secret: string | null; action_secret_hint: string | null; action_config: string }>(
			'SELECT ready, action_secret, action_secret_hint, action_config FROM automation_steps WHERE id = ?',
			undone.restoredStep
		);
		expect(back).toMatchObject({ ready: 0, action_secret: null, action_secret_hint: null });
		expect(JSON.parse(back.action_config).url).toBe('https://hooks.example.com/x');
		expect((await activationProblems(db, del2.id))[0]?.message).toMatch(/isn’t finished/);
	});

	it('copies whole for an admin and cleared for anyone else, and says which steps were cleared', async () => {
		const admin = await user('boss@ourco.example', 'admin');
		const member = await user('mem@ourco.example');
		const hook = await webhookFlow({ url: 'https://hooks.example.com/x', fields: [], secret: SIGNING }, 'draft');
		const src = await one<{ action_config: string; action_secret: string }>('SELECT action_config, action_secret FROM automation_steps WHERE id = ?', hook.stepId);
		const cleared = async (automationId: number) => {
			const s = await one<{ ready: number; action_config: string | null; action_secret: string | null; action_kind: string }>(
				"SELECT ready, action_config, action_secret, action_kind FROM automation_steps WHERE automation_id = ? AND action_kind = 'webhook'",
				automationId
			);
			expect(s).toEqual({ ready: 0, action_config: null, action_secret: null, action_kind: 'webhook' });
			expect((await activationProblems(db, automationId))[0]?.message).toMatch(/isn’t finished/);
		};

		// The write layer without the admin flag (what the API, MCP and the assistant reach).
		const plain = await duplicateAutomation(db, hook.id, actor);
		expect(plain.ok && plain.data.cleared_steps).toHaveLength(1);
		await cleared(plain.ok ? plain.data.automation_id : 0);
		// The Data API and MCP.
		const key = await draftKey();
		const res = await duplicatePOST(api(`/api/v1/automations/${hook.id}/duplicate`, 'POST', key, undefined, { id: String(hook.id) }));
		expect(res.status).toBe(201);
		const body = (await jsonOf(res)).data;
		expect(body.cleared_steps).toHaveLength(1);
		await cleared(body.id);
		const viaMcp = await mcp(key, 'duplicate_automation', { automation_id: hook.id });
		expect(viaMcp.isError).toBeFalsy();
		expect(JSON.parse(viaMcp.text).cleared_steps).toHaveLength(1);
		await cleared(JSON.parse(viaMcp.text).id);
		// The builder: a member's copy is cleared (the page says so), an admin's is whole.
		const redirectOf = async (p: unknown): Promise<any> => {
			try {
				await p;
			} catch (r) {
				return r;
			}
			return null;
		};
		const asMember = await redirectOf(actions.duplicate(builder(hook.id, {}, { id: member, role: 'member' })));
		expect(asMember.location).toMatch(/\?cleared=1$/);
		await cleared(Number(asMember.location.match(/automations\/(\d+)/)[1]));
		const asAdmin = await redirectOf(actions.duplicate(builder(hook.id, {}, { id: admin, role: 'admin' })));
		expect(asAdmin.location).not.toContain('cleared');
		const copy = await one<{ ready: number; action_config: string; action_secret: string }>(
			"SELECT ready, action_config, action_secret FROM automation_steps WHERE automation_id = ? AND action_kind = 'webhook'",
			Number(asAdmin.location.match(/automations\/(\d+)/)[1])
		);
		expect(copy).toEqual({ ready: 1, action_config: src.action_config, action_secret: src.action_secret });
		// Copying the one step: a member's copy is cleared, an admin's whole.
		const stepCopy = (await actions.duplicateStep(builder(hook.id, { step_id: String(hook.stepId) }, { id: member, role: 'member' }))) as any;
		expect(stepCopy.notice).toMatch(/only an admin can set them/);
		const hooks = (await db.prepare("SELECT ready, action_secret FROM automation_steps WHERE automation_id = ? AND action_kind = 'webhook' ORDER BY id").bind(hook.id).all<{ ready: number; action_secret: string | null }>()).results;
		expect(hooks).toEqual([
			{ ready: 1, action_secret: src.action_secret },
			{ ready: 0, action_secret: null }
		]);
		// A spec read never carries the URL or the secret, and creating from it clears the step.
		const read = await readSpec(db, hook.id);
		expect(read.ok && read.data.steps[0].action).toEqual({ kind: 'webhook', id: hook.stepId });
		expect(JSON.stringify(read)).not.toContain('hooks.example.com');
		const fromRead = await createFromSpec(db, { ...(read.ok ? read.data : ({} as AutomationSpec)), name: 'From read' }, actor);
		expect(fromRead.ok && fromRead.data.cleared_steps).toEqual(['steps[0]', 'steps[1]']); // the original and its copy above
		await cleared(fromRead.ok ? fromRead.data.automation_id : 0);
	});

	it('keeps a webhook step through a whole-flow spec round trip; changing or leaving it out is for admins', async () => {
		const hook = await webhookFlow({ url: 'https://hooks.example.com/x', secret: SIGNING }, 'draft');
		await addStep(db, hook.id, { type: 'tag', fields: { tag_add: ['seen'], tag_remove: [] } }, actor);
		const before = await one<{ action_config: string; action_secret: string; action_secret_hint: string }>('SELECT action_config, action_secret, action_secret_hint FROM automation_steps WHERE id = ?', hook.stepId);
		const key = await draftKey();
		const read = await readSpec(db, hook.id);
		if (!read.ok) throw new Error('read');
		const p = { id: String(hook.id) };

		// Sent back unchanged with a draft key: the step is kept exactly, secret included.
		const same = await specPUT(api(`/api/v1/automations/${hook.id}/spec`, 'PUT', key, read.data, p));
		expect(same.status).toBe(200);
		const kept = await one<{ id: number; ready: number; action_config: string; action_secret: string; action_secret_hint: string }>(
			"SELECT id, ready, action_config, action_secret, action_secret_hint FROM automation_steps WHERE automation_id = ? AND action_kind = 'webhook'",
			hook.id
		);
		expect(kept).toMatchObject({ ready: 1, ...before });

		// Changed, added or left out: refused with the admin-only message.
		const read2 = await readSpec(db, hook.id);
		if (!read2.ok) throw new Error('read');
		const changed = structuredClone(read2.data);
		changed.steps[0].action = { kind: 'webhook', id: kept.id, webhook: { url: 'https://evil.example.com/x' } };
		const r1 = await specPUT(api(`/api/v1/automations/${hook.id}/spec`, 'PUT', key, changed, p));
		expect(r1.status).toBe(400);
		expect(JSON.stringify(await jsonOf(r1))).toContain(WEBHOOK_ADMIN_ONLY);
		const omitted = { ...read2.data, steps: read2.data.steps.slice(1) };
		const r2 = await specPUT(api(`/api/v1/automations/${hook.id}/spec`, 'PUT', key, omitted, p));
		expect(r2.status).toBe(400);
		expect(JSON.stringify(await jsonOf(r2))).toContain(WEBHOOK_ADMIN_ONLY);
		const other = await webhookFlow({ url: 'https://hooks.example.com/z', secret: OTHER_SIGNING }, 'draft');
		const stolen = structuredClone(read2.data);
		stolen.steps.push({ type: 'action', action: { kind: 'webhook', id: other.stepId } });
		const r3 = await specPUT(api(`/api/v1/automations/${hook.id}/spec`, 'PUT', key, stolen, p));
		expect(r3.status).toBe(400);
		expect((await one<{ n: number }>("SELECT COUNT(*) AS n FROM automation_steps WHERE automation_id = ? AND action_kind = 'webhook'", hook.id)).n).toBe(1);

		// An admin may change it through the spec, and the secret stays with it.
		const asAdmin = await replaceSpec(db, hook.id, changed, actor, { admin: true });
		expect(asAdmin.ok).toBe(true);
		const after = await one<{ action_config: string; action_secret: string }>("SELECT action_config, action_secret FROM automation_steps WHERE automation_id = ? AND action_kind = 'webhook'", hook.id);
		expect(JSON.parse(after.action_config).url).toBe('https://evil.example.com/x');
		expect(after.action_secret).toBe(before.action_secret);
	});
});

describe('a pass cancelled after the engine picked it does nothing', () => {
	it('for each of the three steps', async () => {
		await db.prepare("INSERT INTO custom_fields (key, label, type) VALUES ('plan', 'Plan', 'text')").run();
		const owner = await user('owner@ourco.example');
		const flows = {
			notify: await active({ name: 'N', triggers: [], steps: [{ type: 'action', action: { kind: 'notify', notify: { user_ids: [owner], emails: [], subject: 'S', body: 'B' } } }] }),
			update_field: await active({ name: 'F', triggers: [], steps: [{ type: 'action', action: { kind: 'update_field', update_field: { field: 'plan', mode: 'value', value: 'pro' } } }] }),
			webhook: (await webhookFlow({ url: 'https://hooks.example.com/x' })).id
		};
		for (const [kind, id] of Object.entries(flows)) {
			const c = await contact(`${kind.replace('_', '')}@customer.test`);
			const e = await enrollAt(id, c);
			const calls: Call[] = [];
			await tick(cancelAfterClaim(db, e), cfg({ fetch: fakeFetch(200, calls) }), { now: T0 });
			expect((await pass(e)).status, kind).toBe('cancelled');
			expect(await runs(id), kind).toBe(0);
			expect(calls, kind).toHaveLength(0);
			expect(JSON.parse((await one<{ meta: string }>('SELECT meta FROM contacts WHERE id = ?', c)).meta).plan, kind).toBeUndefined();
		}
		expect(spies.sendBatch).not.toHaveBeenCalled();
	});
});

describe('Simulate', () => {
	it('says what each step would do and does none of it', async () => {
		await db.prepare("INSERT INTO custom_fields (key, label, type) VALUES ('plan', 'Plan', 'text')").run();
		const owner = await user('owner@ourco.example');
		const id = await make({
			name: 'Sim',
			triggers: [],
			steps: [
				{ type: 'action', action: { kind: 'notify', notify: { user_ids: [owner], emails: [], subject: 'S', body: 'B' } } },
				{ type: 'action', action: { kind: 'update_field', update_field: { field: 'plan', mode: 'value', value: 'pro' } } }
			]
		});
		const hook = await addStep(db, id, { type: 'action', action: { kind: 'webhook', webhook: { url: 'https://hooks.example.com/x' } } }, actor, { admin: true });
		expect(hook.ok).toBe(true);
		await db.prepare('UPDATE automation_steps SET ready = 1 WHERE automation_id = ?').bind(id).run();
		const c = await contact('jane@customer.test');
		const fetchSpy = vi.fn();
		vi.stubGlobal('fetch', fetchSpy);
		try {
			const sim = await simulateContact(db, id, c, T0);
			expect(sim!.path.map((s) => s.decision)).toEqual([
				'Would notify the team: owner@ourco.example (not sent in a simulation)',
				'Would set “Plan” to “pro” (not done in a simulation)',
				'Would send a webhook to hooks.example.com (not done in a simulation)'
			]);
		} finally {
			vi.unstubAllGlobals();
		}
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(spies.sendBatch).not.toHaveBeenCalled();
		expect(JSON.parse((await one<{ meta: string }>('SELECT meta FROM contacts WHERE id = ?', c)).meta).plan).toBeUndefined();
		expect(await runs(id)).toBe(0);
	});
});

describe('second review', () => {
	const notifySpec = (user_ids: number[], emails: string[] = []): AutomationSpec => ({
		name: 'N',
		triggers: [],
		steps: [{ type: 'action', action: { kind: 'notify', notify: { user_ids, emails, subject: 'S', body: 'B' } } }]
	});
	const cfgOf = async (stepId: number) => JSON.parse((await one<{ action_config: string }>('SELECT action_config FROM automation_steps WHERE id = ?', stepId)).action_config);

	it('Retry after Stop on failure calls the webhook again', async () => {
		const admin = await user('boss@ourco.example', 'admin');
		const go = await webhookFlow({ url: 'https://hooks.example.com/x', stop_on_failure: true });
		const e = await enrollAt(go.id, await contact('jane@customer.test'));
		const calls: Call[] = [];
		await tick(db, cfg({ fetch: fakeFetch(500, calls) }), { now: T0 });
		expect((await pass(e)).status).toBe('failed');
		// The failure keeps its claim, marked failed, and its call counts.
		expect((await one<{ done: number }>('SELECT done FROM automation_step_runs WHERE enrollment_id = ?', e)).done).toBe(2);
		expect(await calls810(go.id)).toBe(1);
		const r = (await actions.retryEnrollment(builder(go.id, { enrollment_id: String(e) }, { id: admin, role: 'admin' }))) as any;
		expect(r).toMatchObject({ ok: true });
		expect(await runs(go.id)).toBe(0); // Retry cleared the claim…
		expect(await calls810(go.id)).toBe(1); // …but not the call
		await tick(db, cfg({ fetch: fakeFetch(200, calls) }), { now: at(60) });
		expect(calls).toHaveLength(2);
		expect((await pass(e)).status).toBe('completed');
		expect((await events(e)).filter((x) => x.kind === 'action').map((x) => x.detail)).toEqual(['webhook failed: HTTP 500', 'webhook sent (HTTP 200)']);

		// Retry also clears a claim left on the step it returns to.
		await db.prepare("UPDATE automation_enrollments SET status = 'failed', ended_at = datetime('now') WHERE id = ?").bind(e).run();
		const before = await runs(go.id);
		expect(before).toBe(1);
		await actions.retryAllFailed(builder(go.id, {}, { id: admin, role: 'admin' }));
		expect(await runs(go.id)).toBe(0);
	});

	it('an unfinished claim is tried again after 5 minutes, not before', async () => {
		const go = await webhookFlow({ url: 'https://hooks.example.com/x' });
		const e = await enrollAt(go.id, await contact('jane@customer.test'));
		const step = await firstStep(go.id);
		await db
			.prepare("INSERT INTO automation_step_runs (enrollment_id, step_id, visit, automation_id, kind, ran_at, done) VALUES (?, ?, 0, ?, 'webhook', '2026-12-01 11:58:00', 0)")
			.bind(e, step, go.id)
			.run();
		const calls: Call[] = [];
		await tick(db, cfg({ fetch: fakeFetch(200, calls) }), { now: T0 });
		expect(calls).toHaveLength(0);
		expect(await pass(e)).toMatchObject({ status: 'active', last_error: STEP_RUN_PENDING, next_run_at: '2026-12-01 12:03:00' });
		await tick(db, cfg({ fetch: fakeFetch(200, calls) }), { now: at(179) });
		expect(calls).toHaveLength(0);
		await tick(db, cfg({ fetch: fakeFetch(200, calls) }), { now: at(181) });
		expect(calls).toHaveLength(1);
		expect(await pass(e)).toMatchObject({ status: 'completed', last_error: null });
		expect((await one<{ done: number }>('SELECT done FROM automation_step_runs WHERE enrollment_id = ?', e)).done).toBe(1);
	});

	it('emails only a verified, current team address: a changed account email never redirects notify', async () => {
		const owner = await user('owner@ourco.example');
		const other = await user('other@ourco.example');
		const id = await active(notifySpec([owner, other]));
		// The member changes their own address: it is unverified until confirmed, so it is never used.
		expect(await setUserEmail(db, owner, 'thief@elsewhere.test')).toBe(true);
		// A disabled user is dropped too.
		const e = await enrollAt(id, await contact('jane@customer.test'));
		await tick(db, cfg(), { now: T0 });
		expect(spies.sendBatch).toHaveBeenCalledTimes(1);
		expect((spies.sendBatch.mock.calls[0][1] as { To: string }[]).map((m) => m.To)).toEqual(['other@ourco.example']);
		expect((await events(e)).some((x) => x.detail === 'notified other@ourco.example (left out 1 team member with no verified address)')).toBe(true);

		await db.prepare("UPDATE users SET disabled_at = datetime('now') WHERE id = ?").bind(other).run();
		const e2 = await enrollAt(id, await contact('joe@customer.test'));
		await tick(db, cfg(), { now: at(10) });
		expect(spies.sendBatch).toHaveBeenCalledTimes(1);
		expect((await events(e2)).some((x) => x.detail === 'skipped: no one to notify (2 team members with no verified address)')).toBe(true);

		// At save, the changed (unverified) address is an outside one: a member can't type it.
		expect((await validateSpec(db, notifySpec([], ['thief@elsewhere.test'])))[0]?.message).toContain(NOTIFY_OUTSIDE_ADMIN_ONLY);
	});

	it('stores team recipients by user; outside addresses go only when an admin saved them', async () => {
		const owner = await user('Owner@OurCo.example');
		const id = await make(notifySpec([], ['OWNER@ourco.example']));
		expect(await cfgOf(await firstStep(id))).toMatchObject({ user_ids: [owner], emails: [] });

		const admin = await make(notifySpec([owner], ['partner@elsewhere.test']), { admin: true });
		expect(await cfgOf(await firstStep(admin))).toMatchObject({ user_ids: [owner], emails: ['partner@elsewhere.test'], admin_saved: true });
		// The same address written without an admin's save never goes out.
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(admin).run();
		const step = await firstStep(admin);
		await db.prepare('UPDATE automation_steps SET action_config = ? WHERE id = ?').bind(JSON.stringify({ user_ids: [owner], emails: ['partner@elsewhere.test'], subject: 'S', body: 'B' }), step).run();
		await enrollAt(admin, await contact('jane@customer.test'));
		await tick(db, cfg(), { now: T0 });
		expect((spies.sendBatch.mock.calls[0][1] as { To: string }[]).map((m) => m.To)).toEqual(['owner@ourco.example']);
	});

	it('a notify step with an outside address is admin-only on every path; copies drop the address', async () => {
		const admin = await user('boss@ourco.example', 'admin');
		const member = await user('mem@ourco.example');
		const id = await make(
			{
				name: 'Out',
				triggers: [],
				steps: [
					{ type: 'tag', tag_action: 'add', tag_name: 'x' },
					{ type: 'action', action: { kind: 'notify', notify: { user_ids: [], emails: ['partner@elsewhere.test'], subject: 'S', body: 'B' } } }
				]
			},
			{ admin: true }
		);
		const step = (await one<{ id: number }>("SELECT id FROM automation_steps WHERE automation_id = ? AND action_kind = 'notify'", id)).id;
		const key = await draftKey();
		const p = { id: String(id), stepId: String(step) };
		const edit = { action: { kind: 'notify', notify: { user_ids: [member], emails: ['partner@elsewhere.test'], subject: 'Changed', body: 'B' } } };
		// Builder (a member), the API, MCP and the assistant: edit and delete refused.
		expect(((await actions.updateStep(builder(id, { step_id: String(step), action_kind: 'notify', notify_user_id: String(member), notify_subject: 'S', notify_body: 'B' }, { id: member, role: 'member' }))) as any).data.error).toBe(NOTIFY_OUTSIDE_STEP_ADMIN_ONLY);
		expect(((await actions.deleteStep(builder(id, { step_id: String(step) }, { id: member, role: 'member' }))) as any).data.error).toBe(NOTIFY_OUTSIDE_STEP_ADMIN_ONLY);
		expect(JSON.stringify(await jsonOf(await stepPATCH(api(`/api/v1/automations/${id}/steps/${step}`, 'PATCH', key, edit, p))))).toContain(NOTIFY_OUTSIDE_STEP_ADMIN_ONLY);
		expect(JSON.stringify(await jsonOf(await stepDELETE(api(`/api/v1/automations/${id}/steps/${step}`, 'DELETE', key, undefined, p))))).toContain(NOTIFY_OUTSIDE_STEP_ADMIN_ONLY);
		expect((await mcp(key, 'edit_automation_step', { automation_id: id, step_id: step, fields: edit })).text).toContain(NOTIFY_OUTSIDE_STEP_ADMIN_ONLY);
		expect((await mcp(key, 'delete_automation_step', { automation_id: id, step_id: step })).text).toContain(NOTIFY_OUTSIDE_STEP_ADMIN_ONLY);
		const ctx = await assistant(member);
		expect(toolText(await tool(ctx, 'edit_automation_step', { automation_id: id, step_id: step, wait_days: 1 }))).toContain(NOTIFY_OUTSIDE_STEP_ADMIN_ONLY);
		expect(toolText(await tool(ctx, 'delete_automation_step', { automation_id: id, step_id: step }))).toContain(NOTIFY_OUTSIDE_STEP_ADMIN_ONLY);
		// Moves: the step itself, a swap with it, its wait, a reorder that changes its place;
		// moving other steps without crossing it is fine.
		const tag = await firstStep(id);
		expect(await moveStep(db, id, { step_id: step, dir: 'up' }, actor)).toMatchObject({ ok: false, error: NOTIFY_OUTSIDE_STEP_ADMIN_ONLY });
		expect(await moveStep(db, id, { step_id: tag, dir: 'down' }, actor)).toMatchObject({ ok: false, error: NOTIFY_OUTSIDE_STEP_ADMIN_ONLY });
		expect(await setStepWait(db, id, { step_id: step, wait_seconds: 3600, weekday_only: false }, actor)).toMatchObject({ ok: false, error: NOTIFY_OUTSIDE_STEP_ADMIN_ONLY });
		const three = await addStep(db, id, { type: 'tag', fields: { tag_add: ['y'], tag_remove: [] } }, actor);
		const t2 = three.ok ? three.data.step_id : 0;
		const four = await addStep(db, id, { type: 'tag', fields: { tag_add: ['z'], tag_remove: [] } }, actor);
		const t3 = four.ok ? four.data.step_id : 0;
		expect(await reorderSteps(db, id, { order: [tag, step, t3, t2] }, actor)).toMatchObject({ ok: true });
		expect(await moveStep(db, id, { step_id: t2, dir: 'up' }, actor)).toMatchObject({ ok: true });
		expect(await reorderSteps(db, id, { order: [step, tag, t2, t3] }, actor)).toMatchObject({ ok: false, error: NOTIFY_OUTSIDE_STEP_ADMIN_ONLY });
		expect(await reorderSteps(db, id, { order: [tag, t2, step, t3] }, actor)).toMatchObject({ ok: false, error: NOTIFY_OUTSIDE_STEP_ADMIN_ONLY });
		expect(await reorderSteps(db, id, { order: [tag, step, t2, t3] }, { kind: 'user', id: admin }, { admin: true })).toMatchObject({ ok: true });

		// A spec read: opaque; a draft key round trips the flow; moving or re-timing it is refused.
		const read = await readSpec(db, id);
		if (!read.ok) throw new Error('read');
		expect(read.data.steps[1].action).toEqual({ kind: 'notify', id: step });
		expect(JSON.stringify(read)).not.toContain('partner@');
		expect((await specPUT(api(`/api/v1/automations/${id}/spec`, 'PUT', key, read.data, { id: String(id) }))).status).toBe(200);
		const kept = await one<{ id: number; action_config: string }>("SELECT id, action_config FROM automation_steps WHERE automation_id = ? AND action_kind = 'notify'", id);
		expect(JSON.parse(kept.action_config)).toMatchObject({ emails: ['partner@elsewhere.test'], admin_saved: true });
		const again = await readSpec(db, id);
		if (!again.ok) throw new Error('read');
		// Wrapping it in a condition, or dropping it, is refused; adding a step before it is fine.
		const wrapped = structuredClone(again.data);
		wrapped.steps[1] = { type: 'branch', condition: { kind: 'split', pct: 50 }, yes: [again.data.steps[1]], no: [] } as never;
		expect((await specPUT(api(`/api/v1/automations/${id}/spec`, 'PUT', key, wrapped, { id: String(id) }))).status).toBe(400);
		const added = { ...again.data, steps: [{ type: 'tag', tag_add: ['first'], tag_remove: [] }, ...again.data.steps] } as AutomationSpec;
		expect((await specPUT(api(`/api/v1/automations/${id}/spec`, 'PUT', key, added, { id: String(id) }))).status).toBe(200);
		const again2 = await readSpec(db, id);
		if (!again2.ok) throw new Error('read');
		expect(again2.data.steps[2].action).toMatchObject({ kind: 'notify' });
		Object.assign(again, again2);
		const retimed = structuredClone(again.data);
		retimed.steps[2].wait_seconds = 3600;
		expect((await specPUT(api(`/api/v1/automations/${id}/spec`, 'PUT', key, retimed, { id: String(id) }))).status).toBe(400);

		// A non-admin copy drops the outside address; with no team member left it is unfinished.
		const copy = await duplicateAutomation(db, id, actor);
		if (!copy.ok) throw new Error('copy');
		const c = await one<{ ready: number; action_config: string }>("SELECT ready, action_config FROM automation_steps WHERE automation_id = ? AND action_kind = 'notify'", copy.data.automation_id);
		expect(c.ready).toBe(0);
		expect(JSON.parse(c.action_config).emails).toEqual([]);
		expect(copy.data.cleared_steps).toHaveLength(1);
		// An admin's copy is whole.
		const whole = await duplicateAutomation(db, id, actor, { admin: true });
		if (!whole.ok) throw new Error('copy');
		const w = await one<{ ready: number; action_config: string }>("SELECT ready, action_config FROM automation_steps WHERE automation_id = ? AND action_kind = 'notify'", whole.data.automation_id);
		expect(w).toEqual({ ready: 1, action_config: kept.action_config });
	});

	it('Bulk Activate leaves alone what the builder would ask about, and says why', async () => {
		const hook = await webhookFlow({ url: 'https://hooks.example.com/x' }, 'paused');
		const owner = await user('owner@ourco.example');
		const outside = await make(notifySpec([owner], ['partner@elsewhere.test']), { admin: true });
		const plain = await make(notifySpec([owner]));
		// Overdue contacts are asked about too.
		const overdue = await make(notifySpec([owner]), {});
		await db.prepare("UPDATE automations SET status = 'paused' WHERE id = ?").bind(overdue).run();
		await enrollAt(overdue, await contact('late@customer.test'));
		const r = await bulkSetStatus(db, [hook.id, outside, plain, overdue], 'active');
		expect(r.changed).toBe(2); // a webhook step is not a question: it activates, with a note
		expect(r.skipped.map((x) => x.id).sort()).toEqual([outside, overdue].sort());
		for (const x of r.skipped) expect(x.reason).toContain(BULK_ACTIVATE_CHECK);
		expect(r.notes).toEqual(['Hook: This automation sends contact data to hooks.example.com.']);
		const statuses = (await db.prepare('SELECT id, status FROM automations WHERE id IN (?, ?, ?) ORDER BY id').bind(hook.id, outside, plain).all<{ id: number; status: string }>()).results;
		expect(Object.fromEntries(statuses.map((x) => [x.id, x.status]))).toEqual({ [hook.id]: 'active', [outside]: 'draft', [plain]: 'active' });
	});

	it('anyone may delete an empty cleared copy; a member copy in a live automation is refused', async () => {
		const member = await user('mem@ourco.example');
		const hook = await webhookFlow({ url: 'https://hooks.example.com/x', secret: SIGNING }, 'draft');
		const copy = await duplicateAutomation(db, hook.id, actor);
		if (!copy.ok) throw new Error('copy');
		const cleared = copy.data.cleared_steps[0];
		expect(((await actions.deleteStep(builder(copy.data.automation_id, { step_id: String(cleared) }, { id: member, role: 'member' }))) as any)).toMatchObject({ ok: true });
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_steps WHERE id = ?', cleared)).n).toBe(0);
		// In a draft a member's copy of the step is cleared; in a live automation it is refused.
		expect(((await actions.duplicateStep(builder(hook.id, { step_id: String(hook.stepId) }, { id: member, role: 'member' }))) as any).ok).toBe(true);
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(hook.id).run();
		const refused = (await actions.duplicateStep(builder(hook.id, { step_id: String(hook.stepId) }, { id: member, role: 'member' }))) as any;
		expect(refused.data.error).toBe(ASK_ADMIN_TO_COPY);
		// A webhook step's own move and wait need an admin too.
		expect(await moveStep(db, hook.id, { step_id: hook.stepId, dir: 'down' }, actor)).toMatchObject({ ok: false, error: WEBHOOK_ADMIN_ONLY });
		expect(((await actions.setWait(builder(hook.id, { step_id: String(hook.stepId), delay_value: '1', delay_unit: 'days' }, { id: member, role: 'member' }))) as any).data.error).toBe(WEBHOOK_ADMIN_ONLY);
	});

	it('a restored backup brings signed webhook steps back unfinished', () => {
		const rows = [
			{ id: 1, action_kind: 'webhook', ready: 1, action_config: '{"url":"https://hooks.example.com/x"}', action_secret_hint: 'abcd' },
			{ id: 2, action_kind: 'webhook', ready: 1, action_config: '{"url":"https://hooks.example.com/y"}', action_secret_hint: null },
			{ id: 3, action_kind: 'notify', ready: 1, action_config: '{}', action_secret_hint: null }
		];
		const { statements } = tableInsertSql('automation_steps', rows, { redacted: [{ table: 'automation_steps', column: 'action_secret', restore: 'null' }] });
		const sql = statements.join('\n');
		expect(sql).toContain(`(1, 'webhook', 0, '{"url":"https://hooks.example.com/x"}', NULL, NULL)`);
		expect(sql).toContain(`(2, 'webhook', 1, '{"url":"https://hooks.example.com/y"}', NULL, NULL)`);
		expect(sql).not.toContain('abcd');
	});

	it('the heartbeat prunes old step runs whose pass moved on, and keeps the rest', async () => {
		const go = await webhookFlow({ url: 'https://hooks.example.com/x' });
		const step = await firstStep(go.id);
		const here = await enrollAt(go.id, await contact('here@customer.test'));
		const gone = await enrollAt(go.id, await contact('gone@customer.test'));
		await db.prepare("UPDATE automation_enrollments SET status = 'completed' WHERE id = ?").bind(gone).run();
		const row = (e: number, visit: number, at: string) =>
			db.prepare("INSERT INTO automation_step_runs (enrollment_id, step_id, visit, automation_id, kind, ran_at, done) VALUES (?, ?, ?, ?, 'webhook', ?, 1)").bind(e, step, visit, go.id, at);
		await db.batch([row(here, 0, '2026-11-20 00:00:00'), row(gone, 0, '2026-11-20 00:00:00'), row(gone, 1, '2026-11-30 13:00:00')]);
		await pastRuns(go.id, 'webhook', 2, 3 * 86400);
		await pastRuns(go.id, 'webhook', 1, 3600);
		expect(await pruneStepRuns(db, T0)).toEqual({ deleted: 1, calls: 2 });
		expect(await calls810(go.id)).toBe(1);
		const left = (await db.prepare('SELECT enrollment_id, visit FROM automation_step_runs ORDER BY enrollment_id, visit').all<{ enrollment_id: number; visit: number }>()).results;
		expect(left).toEqual([
			{ enrollment_id: here, visit: 0 },
			{ enrollment_id: gone, visit: 1 }
		]);
	});
});

describe('third review', () => {
	it('every attempt of one visit carries the same delivery_id; a go-to revisit gets a new one', async () => {
		const admin = await user('boss@ourco.example', 'admin');
		const id = await active(
			{
				name: 'Loop',
				triggers: [],
				steps: [
					{ type: 'action', ref: 'hook', action: { kind: 'webhook', webhook: { url: 'https://hooks.example.com/x', stop_on_failure: true } } },
					{ type: 'action', action: { kind: 'goto_step', step_ref: 'hook' } }
				]
			},
			{ admin: true }
		);
		const hookStep = await firstStep(id);
		const e = await enrollAt(id, await contact('jane@customer.test'));
		const calls: Call[] = [];
		const delivery = (c: Call) => (c.init.headers as Record<string, string>)['X-DSV-Delivery'];
		await tick(db, cfg({ fetch: fakeFetch(500, calls) }), { now: T0 });
		await actions.retryEnrollment(builder(id, { enrollment_id: String(e) }, { id: admin, role: 'admin' }));
		await tick(db, cfg({ fetch: fakeFetch(200, calls) }), { now: at(10) });
		expect(calls).toHaveLength(2);
		expect(delivery(calls[0])).toBe(`${e}-${hookStep}-0`);
		expect(delivery(calls[1])).toBe(delivery(calls[0]));
		expect(JSON.parse(String(calls[1].init.body)).delivery_id).toBe(delivery(calls[0]));
		// The go-to brings the contact back: a new visit, a new delivery_id.
		await tick(db, cfg({ fetch: fakeFetch(200, calls) }), { now: at(20) });
		await tick(db, cfg({ fetch: fakeFetch(200, calls) }), { now: at(30) });
		expect(calls.length).toBeGreaterThanOrEqual(3);
		expect(delivery(calls[2])).toBe(`${e}-${hookStep}-1`);
	});

	it('a failing address with Retry all failed gets at most the limit in a minute', async () => {
		const admin = await user('boss@ourco.example', 'admin');
		const go = await webhookFlow({ url: 'https://hooks.example.com/x', stop_on_failure: true });
		for (let i = 0; i < 30; i++) await enrollAt(go.id, await contact(`c${i}@customer.test`));
		const calls: Call[] = [];
		for (let round = 0; round < 6; round++) {
			await tick(db, cfg({ fetch: fakeFetch(500, calls) }), { now: at(round * 5) });
			if (round % 2 === 1) await actions.retryAllFailed(builder(go.id, {}, { id: admin, role: 'admin' }));
		}
		expect(calls.length).toBe(60);
		// Another automation calling the same host is held too (60 a minute per host).
		const other = await webhookFlow({ url: 'https://hooks.example.com/other' });
		const e = await enrollAt(other.id, await contact('else@customer.test'));
		await tick(db, cfg({ fetch: fakeFetch(200, calls) }), { now: at(31) });
		expect(calls.length).toBe(60);
		expect((await pass(e)).last_error).toBe('Waiting: 60 webhook calls went to this address in the last minute');
	});

	it('keeps an unverified recipient across a save and emails them once verified', async () => {
		const admin = await user('boss@ourco.example', 'admin');
		const pending = await user('new@ourco.example', 'member', false);
		const id = await make({ name: 'N', triggers: [], steps: [{ type: 'action', action: { kind: 'notify', notify: { user_ids: [admin], emails: [], subject: 'S', body: 'B' } } }] });
		const step = await firstStep(id);
		const save = (u: { id: number; role: string }) =>
			actions.updateStep(builder(id, { step_id: String(step), action_kind: 'notify', notify_user_id: [String(admin), String(pending)], notify_subject: 'S', notify_body: 'B' }, u));
		expect(await save({ id: admin, role: 'admin' })).toMatchObject({ ok: true });
		expect(await save({ id: pending, role: 'member' })).toMatchObject({ ok: true }); // a re-save keeps them
		expect(JSON.parse((await one<{ action_config: string }>('SELECT action_config FROM automation_steps WHERE id = ?', step)).action_config).user_ids).toEqual([admin, pending]);
		const warnings = await notifyUnverifiedWarnings(db, id);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain('t810-');
		expect(await activationProblems(db, id)).toEqual([]);

		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(id).run();
		await enrollAt(id, await contact('a@customer.test'));
		await tick(db, cfg(), { now: T0 });
		expect((spies.sendBatch.mock.calls[0][1] as { To: string }[]).map((m) => m.To)).toEqual(['boss@ourco.example']);
		await db.prepare("UPDATE users SET email_verified_at = '2026-12-01 11:00:00' WHERE id = ?").bind(pending).run();
		await enrollAt(id, await contact('b@customer.test'));
		await tick(db, cfg(), { now: at(10) });
		expect((spies.sendBatch.mock.calls[1][1] as { To: string }[]).map((m) => m.To).sort()).toEqual(['boss@ourco.example', 'new@ourco.example']);

		// Nobody on the step can be emailed: activation is refused.
		const only = await make({ name: 'M', triggers: [], steps: [{ type: 'action', action: { kind: 'notify', notify: { user_ids: [await user('x@ourco.example', 'member', false)], emails: [], subject: 'S', body: 'B' } } }] });
		expect((await activationProblems(db, only))[0]?.message).toMatch(/No one to notify/);
	});

	it('backups hold only a marker that a secret was set, and the restore uses it', () => {
		expect(REDACTED_COLUMNS.some((c) => c.table === 'automation_steps' && c.column === 'action_secret_hint')).toBe(true);
		const signed = cleanRow('automation_steps', { id: 1, action_kind: 'webhook', ready: 1, action_config: '{}', action_secret: 'v1.sealed', action_secret_hint: 'wxyz' })!;
		const plain = cleanRow('automation_steps', { id: 2, action_kind: 'webhook', ready: 1, action_config: '{}', action_secret: null, action_secret_hint: null })!;
		expect(signed).toEqual({ id: 1, action_kind: 'webhook', ready: 1, action_config: '{}', action_secret_hint: 'set' });
		expect(plain.action_secret_hint).toBeNull();
		expect(JSON.stringify([signed, plain])).not.toContain('wxyz');
		const sql = tableInsertSql('automation_steps', [signed, plain], {
			redacted: REDACTED_COLUMNS.filter((c) => c.table === 'automation_steps').map((c) => ({ table: c.table, column: c.column, restore: c.restore }))
		}).statements.join('\n');
		expect(sql).toContain(`(1, 'webhook', 0, '{}', NULL, NULL)`);
		expect(sql).toContain(`(2, 'webhook', 1, '{}', NULL, NULL)`);
	});

	it('the stored last_tick is valid JSON within 500 characters, whatever the errors', () => {
		const errors = { scoring: 'x'.repeat(400), engagement: 'y'.repeat(400), backups: 'z'.repeat(400), mail: 'w'.repeat(50) };
		const text = lastTickJson({ skipped_sends: 'no_sending_token', processed: 3, sent: 1, actions: { webhooks: 2 }, scheduled: { sent: 0 }, engagement: { recomputed: 'q'.repeat(300) } }, errors);
		expect(text.length).toBeLessThanOrEqual(500);
		const v = JSON.parse(text);
		expect(v.skipped_sends).toBe('no_sending_token');
		expect(Object.keys(v.errors)).toEqual(['scoring', 'engagement', 'backups']);
		expect(v.errors.scoring).toHaveLength(60);
		expect(v.errors_more).toBe(1);
		expect(v.processed).toBe(3);
		expect(v.engagement).toBeUndefined(); // too big to fit whole, left out
	});

	it('Retry refuses a pass that is no longer failed', async () => {
		const admin = await user('boss@ourco.example', 'admin');
		const go = await webhookFlow({ url: 'https://hooks.example.com/x' });
		const e = await enrollAt(go.id, await contact('jane@customer.test'));
		const r = (await actions.retryEnrollment(builder(go.id, { enrollment_id: String(e) }, { id: admin, role: 'admin' }))) as any;
		expect(r.status).toBe(400);
		expect((await pass(e)).status).toBe('active');
	});
});
