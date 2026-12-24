import { describe, it, expect, beforeEach, beforeAll } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';

// #805 review fixes: backup restore with several triggers, what started a pass, per-trigger
// cooldowns / once-per-email records, the `trigger` / `triggers` write rules over the API and MCP,
// triggers matched by id, Duplicate, the editor actions, Simulate, activation, the Contacts
// page's segment delete and the activation offer for several segments.

import { enroll, tick } from '../src/lib/server/automations';
import { enrollFromList, processEnrollQueue } from '../src/lib/server/automation-enroll';
import { bulkEnroll } from '../src/lib/server/contact-bulk';
import { fireSiteVisitTriggers } from '../src/lib/server/site-trigger';
import { fireEngagementTriggers } from '../src/lib/server/engagement-trigger';
import { recordPendingTriggers } from '../src/lib/server/automation-flow';
import { simulateContact } from '../src/lib/server/automation-simulate';
import { triggersOf } from '../src/lib/server/automation-triggers';
import { SEVERAL_TRIGGERS_ERROR, createAutomation, createFromSpec, duplicateAutomation, readSpec, replaceSpec, setTriggers } from '../src/lib/server/automation-write';
import { cleanRow, listBackupTables } from '../src/lib/server/backups';
import { deleteGroupsConfirmed, mergeGroups } from '../src/lib/server/groups-bulk';
import { buildRestoreSql } from '../scripts/restore-backup-lib.mjs';
import { generateApiKey, type ApiScope } from '../src/lib/server/api-keys';
import { PATCH as autoPATCH } from '../src/routes/api/v1/automations/[id]/+server';
import { PUT as specPUT } from '../src/routes/api/v1/automations/[id]/spec/+server';
import { POST as createPOST } from '../src/routes/api/v1/automations/+server';
import { POST as enrollPOST } from '../src/routes/api/v1/automations/[id]/enroll/+server';
import { POST as mcpPOST } from '../src/routes/mcp/+server';
import { resetMcpRateLimits } from '../src/lib/server/mcp/server';
import { actions as autoActions } from '../src/routes/automations/[id]/+page.server';
import { actions as contactsActions } from '../src/routes/contacts/+page.server';
import { removeStartConfirm, startSourceText, startedByText } from '../src/lib/automation-trigger';
import { TRIGGERS_DIFFER_ERROR, TRIGGERS_ONLY_ERROR, type AutomationSpec, type TriggerSpec } from '../src/lib/automation-spec';

const db = (env as any).DB as D1Database;
const restoreDb = (env as any).RESTORE_DB as D1Database;
const actor = { kind: 'user', id: 1 } as const;
const NOW = new Date('2026-12-01T12:00:00Z');
const FROM = 'alan@ourco.example';

beforeAll(async () => {
	await applyD1Migrations(restoreDb, (env as any).TEST_MIGRATIONS);
});

beforeEach(async () => {
	resetMcpRateLimits();
	await db.batch([
		db.prepare('DELETE FROM api_keys'),
		db.prepare('DELETE FROM trigger_segment_members'),
		db.prepare('DELETE FROM trigger_segment_state'),
		db.prepare('DELETE FROM trigger_site_fires'),
		db.prepare('DELETE FROM trigger_engagement_fires'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automation_labels'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts'),
		db.prepare("DELETE FROM app_state WHERE key IN ('automation_enroll_queue', 'default_from')")
	]);
	await db.prepare("INSERT INTO app_state (key, value) VALUES ('default_from', ?)").bind(FROM).run();
});

const one = async <T>(sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).first<T>())!;
const contact = async (email: string, source = '') =>
	(await one<{ id: number }>('INSERT INTO contacts (email, subscribed, source) VALUES (?, 1, ?) RETURNING id', email, source)).id;
const list = async (name: string, kind = 'list', rules: unknown = null) =>
	(await one<{ id: number }>('INSERT INTO lists (name, kind, rules) VALUES (?, ?, ?) RETURNING id', name, kind, rules ? JSON.stringify(rules) : null)).id;
const member = (listId: number, contactId: number) => db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(listId, contactId).run();
const segRules = (source: string) => ({ match: 'all', rules: [{ field: 'source', op: 'is', value: source }] });

async function tagStep(aid: number): Promise<void> {
	await db
		.prepare(
			"INSERT INTO automation_steps (automation_id, position, type, tag_action, tag_name, subject, body_md, from_email, delay_before_seconds) VALUES (?, 0, 'tag', 'add', 'x', '', '', '', 3600)"
		)
		.bind(aid)
		.run();
}
/** An automation with these start triggers and one tag step, then the given status. */
async function flow(triggers: TriggerSpec[], status = 'active', reentry: 'once' | 'multiple' = 'once', name = 'Flow'): Promise<number> {
	const made = await createAutomation(db, { name, triggers, reentry }, actor);
	if (!made.ok) throw new Error(made.error);
	await tagStep(made.data.automation_id);
	await db.prepare('UPDATE automations SET status = ? WHERE id = ?').bind(status, made.data.automation_id).run();
	return made.data.automation_id;
}
const passOf = (aid: number, cid: number) =>
	one<{ id: number; start_source: string | null; trigger_id: number | null; started_by: string | null }>(
		'SELECT id, start_source, trigger_id, started_by FROM automation_enrollments WHERE automation_id = ? AND contact_id = ? ORDER BY id DESC LIMIT 1',
		aid,
		cid
	);
const enrolledDetail = async (enrollmentId: number) =>
	(await one<{ detail: string | null }>("SELECT detail FROM automation_enrollment_events WHERE enrollment_id = ? AND kind = 'enrolled'", enrollmentId)).detail;
const passCount = async (aid: number) => (await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?', aid)).n;
const endPasses = (aid: number) => db.prepare("UPDATE automation_enrollments SET status = 'completed', ended_at = datetime('now') WHERE automation_id = ?").bind(aid).run();

function formEvent(aid: number, fields: [string, string][], user = { id: 1, role: 'admin' }) {
	const fd = new FormData();
	for (const [k, v] of fields) fd.append(k, v);
	return {
		platform: { env: { ...(env as any), POSTMARK_FROM: FROM } },
		params: { id: String(aid) },
		locals: { user },
		url: new URL('https://app.test/automations/x'),
		request: new Request('https://app.test/automations/x', { method: 'POST', body: fd })
	} as any;
}

async function makeKey(scope: ApiScope): Promise<string> {
	const k = await generateApiKey();
	await db.prepare('INSERT INTO api_keys (label, token_hash, token_prefix, token_last4, scope) VALUES (?, ?, ?, ?, ?)').bind('t', k.tokenHash, k.prefix, k.last4, scope).run();
	return k.token;
}
function apiEvent(path: string, method: string, token: string, body: unknown, params: Record<string, string> = {}) {
	const url = new URL(`https://app.test${path}`);
	return {
		request: new Request(url, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) }),
		platform: { env },
		url,
		params
	} as any;
}
const jsonOf = async (res: Response) => JSON.parse(await res.text());
let rpcId = 1;
async function mcpCall(token: string, name: string, args: Record<string, unknown>) {
	const url = new URL('https://app.test/mcp');
	const res = await mcpPOST({
		request: new Request(url, {
			method: 'POST',
			headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
			body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name, arguments: args } })
		}),
		platform: { env },
		url,
		params: {}
	} as any);
	return JSON.parse(await res.text()).result as { isError: boolean; content: { text: string }[] };
}

// ── 1. Backup restore ────────────────────────────────────────────────────────────────────

describe('backup restore with several triggers', () => {
	const TABLES = ['lists', 'automations', 'automation_triggers'];
	/** The backup's rows of these tables, in the backup's table order, as the export cleans them. */
	async function snapshot(): Promise<{ name: string; rows: Record<string, unknown>[] }[]> {
		const order = await listBackupTables(db);
		const out = [...TABLES].sort((a, b) => order.indexOf(a) - order.indexOf(b)).map((name) => ({ name, rows: [] as Record<string, unknown>[] }));
		for (const t of out) {
			const rows = (await db.prepare(`SELECT * FROM ${t.name} ORDER BY rowid`).all<Record<string, unknown>>()).results;
			t.rows = rows.map((r) => cleanRow(t.name, r)).filter((r): r is Record<string, unknown> => r !== null);
		}
		return out;
	}
	async function run(target: D1Database, sql: string) {
		for (const stmt of sql.split('\n').filter((l) => l && !l.startsWith('--') && !l.startsWith('PRAGMA'))) await target.prepare(stmt).run();
	}
	const triggerRows = (target: D1Database) =>
		target.prepare('SELECT id, automation_id, position, trigger_type, trigger_list_id FROM automation_triggers ORDER BY id').all().then((r) => r.results);

	it('round-trips a two-trigger automation into an empty database and into the same one', async () => {
		const a = await list('Customers');
		const b = await list('Webinar');
		await flow([
			{ type: 'list_added', list_id: a },
			{ type: 'list_added', list_id: b }
		]);
		const before = await triggerRows(db);
		expect(before).toHaveLength(2);
		const tables = await snapshot();

		// Into an empty database (every migration applied, no rows of ours).
		await run(restoreDb, buildRestoreSql(tables, { mode: 'replace' }));
		expect(await triggerRows(restoreDb)).toEqual(before);

		// Into the same database: a full replace, then a "missing rows" pass on top.
		await run(db, buildRestoreSql(tables, { mode: 'replace' }));
		expect(await triggerRows(db)).toEqual(before);
		await run(db, buildRestoreSql(tables, { mode: 'missing' }));
		expect(await triggerRows(db)).toEqual(before);
	});
});

// ── 2. What started a pass ───────────────────────────────────────────────────────────────

describe('started by', () => {
	it('stores every source on the pass and in the enrolled event', async () => {
		const seg = await list('Gold', 'segment', segRules('gold'));
		const other = await flow([], 'active', 'multiple', 'Nurture');
		const form = (await one<{ id: number }>("INSERT INTO forms (name, slug, status, spec) VALUES ('Signup', 'signup-805', 'draft', '{}') RETURNING id")).id;
		const aid = await flow([], 'active', 'multiple');
		const cases: [Parameters<typeof enroll>[3], string, string][] = [
			[{ source: { kind: 'manual' } }, 'manual', 'added by hand'],
			[{ source: { kind: 'bulk' } }, 'bulk', 'bulk enroll'],
			[{ source: { kind: 'api' } }, 'api', 'the Data API'],
			[{ source: { kind: 'automation', automationId: other } }, 'automation', 'the automation “Nurture”'],
			[{ source: { kind: 'form', formId: form } }, 'form', 'the form “Signup”'],
			[{ source: { kind: 'activation', listId: seg } }, 'activation', 'already in segment “Gold” when the automation was turned on'],
			[{ source: { kind: 'job' } }, 'job', 'bulk enroll (queued)'],
			[{ source: { kind: 'restart' } }, 'restart', 'restarted by hand'],
			[{ source: { kind: 'pending' } }, 'pending', 'a start trigger while the automation was paused']
		];
		for (const [i, [opts, kind, words]] of cases.entries()) {
			const c = await contact(`src${i}@ourco.example`);
			await enroll(db, aid, [c], { now: NOW, ...opts });
			const p = await passOf(aid, c);
			expect(p.start_source, kind).toBe(kind);
			expect(p.started_by, kind).toBe(words);
			expect(await enrolledDetail(p.id), kind).toBe(`Started by: ${words}`);
		}
		expect(startSourceText('manual')).toBe('added by hand');
	});

	it('a pass with no recorded source has no line and no event detail', async () => {
		const aid = await flow([]);
		const c = await contact('legacy@ourco.example');
		await enroll(db, aid, [c], { now: NOW });
		const p = await passOf(aid, c);
		expect(p.start_source).toBeNull();
		expect(startedByText(p.started_by)).toBeNull();
		expect(await enrolledDetail(p.id)).toBeNull();
	});

	it('each app path records its own source', async () => {
		const l = await list('Customers');
		const aid = await flow([], 'active', 'multiple');
		const c1 = await contact('bulk@ourco.example');
		const c2 = await contact('modal@ourco.example');
		const c3 = await contact('queued@ourco.example');
		const c4 = await contact('picked@ourco.example');
		const c5 = await contact('api@ourco.example');

		expect((await bulkEnroll(db, { ok: true, ids: [c1], all: false, missing: 0 }, aid)).ok).toBe(true);
		expect((await passOf(aid, c1)).start_source).toBe('bulk');

		await member(l, c2);
		expect((await enrollFromList(db, aid, l)).ok).toBe(true);
		expect((await passOf(aid, c2)).start_source).toBe('bulk');

		await db
			.prepare("INSERT INTO app_state (key, value) VALUES ('automation_enroll_queue', ?)")
			.bind(JSON.stringify([{ automation_id: aid, list_id: l, after_id: c2 }]))
			.run();
		await member(l, c3);
		await processEnrollQueue(db);
		expect((await passOf(aid, c3)).start_source).toBe('job');

		await autoActions.enrollContacts(formEvent(aid, [['contact_ids', String(c4)]]));
		expect((await passOf(aid, c4)).start_source).toBe('manual');
		await autoActions.enrollContacts(formEvent(aid, [['contact_ids', String(c4)], ['restart_ids', String(c4)]]));
		expect((await passOf(aid, c4)).start_source).toBe('restart');

		const key = await makeKey('read_write');
		const res = await enrollPOST(apiEvent(`/api/v1/automations/${aid}/enroll`, 'POST', key, { contact_ids: [c5] }, { id: String(aid) }));
		expect(res.status).toBe(200);
		expect((await passOf(aid, c5)).started_by).toBe('the Data API');
	});

	it('another automation’s start-automation step names it', async () => {
		const target = await flow([], 'active', 'once', 'Target');
		const from = (await createAutomation(db, { name: 'Welcome' }, actor)) as { ok: true; data: { automation_id: number } };
		const src = from.data.automation_id;
		await db
			.prepare(
				"INSERT INTO automation_steps (automation_id, position, delay_before_seconds, subject, body_md, from_email, type, action_kind, target_automation_id) VALUES (?, 0, 0, '', '', '', 'action', 'enroll_automation', ?)"
			)
			.bind(src, target)
			.run();
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(src).run();
		const c = await contact('chain@ourco.example');
		await enroll(db, src, [c], { source: { kind: 'manual' } });
		await tick(db, { token: 'x', secret: 's', baseUrl: 'https://x', stream: 'broadcast' } as any);
		expect((await passOf(target, c)).started_by).toBe('the automation “Welcome”');
	});

	it('resuming enrolls each pending group as started by its trigger, or as pending', async () => {
		const a = await list('A');
		const aid = await flow([{ type: 'list_added', list_id: a }]);
		const [t] = await triggersOf(db, aid);
		const c1 = await contact('p1@ourco.example');
		const c2 = await contact('p2@ourco.example');
		await recordPendingTriggers(db, aid, [c1], 'list_added', t.id);
		await recordPendingTriggers(db, aid, [c2], 'list_added', null);
		await autoActions.enrollPending(formEvent(aid, [['confirm', '1']]));
		expect((await passOf(aid, c1)).started_by).toBe('added to list “A”');
		expect((await passOf(aid, c2)).started_by).toBe('a start trigger while the automation was paused');
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_pending_triggers WHERE automation_id = ?', aid)).n).toBe(0);
	});

	it('trigger words are plain, with no editor-only suffix', async () => {
		const aid = await flow([{ type: 'site_visit', site_id: null, path_op: 'contains', path: '/pricing', cooldown_hours: 24 }]);
		const c = await contact('visit@ourco.example');
		await fireSiteVisitTriggers(db, { siteId: 1, contactId: c, path: '/pricing' }, NOW);
		expect((await passOf(aid, c)).started_by).toBe('visits a page containing “/pricing” on any tracked site');
	});
});

// ── 3. Per-trigger cooldowns and once-per-email records ─────────────────────────────────────

describe('per-trigger state', () => {
	it('two site triggers on one automation keep separate cooldowns', async () => {
		const aid = await flow(
			[
				{ type: 'site_visit', site_id: null, path_op: 'contains', path: '/a', cooldown_hours: 24 },
				{ type: 'site_visit', site_id: null, path_op: 'contains', path: '/b', cooldown_hours: 24 }
			],
			'active',
			'multiple'
		);
		const [ta, tb] = await triggersOf(db, aid);
		const c = await contact('sites@ourco.example');
		expect((await fireSiteVisitTriggers(db, { siteId: 1, contactId: c, path: '/a' }, NOW)).enrolled).toBe(1);
		await endPasses(aid);
		// /a is cooling down; /b has its own clock and still enrolls.
		expect((await fireSiteVisitTriggers(db, { siteId: 1, contactId: c, path: '/a' }, NOW)).cooling).toBe(1);
		const b = await fireSiteVisitTriggers(db, { siteId: 1, contactId: c, path: '/b' }, NOW);
		expect(b.enrolled).toBe(1);
		const fires = (await db.prepare('SELECT trigger_id FROM trigger_site_fires WHERE contact_id = ? ORDER BY trigger_id').bind(c).all()).results;
		expect(fires).toEqual([{ trigger_id: ta.id }, { trigger_id: tb.id }]);
	});

	it('two engagement triggers keep separate once-per-email records', async () => {
		const aid = await flow(
			[
				{ type: 'email_clicked', email: 'any', link: 'any', once_per_email: true },
				{ type: 'email_clicked', email: 'any', link: { op: 'contains', value: '/pricing' }, once_per_email: true }
			],
			'active',
			'multiple'
		);
		const [t1, t2] = await triggersOf(db, aid);
		const camp = (
			await one<{ id: number }>(
				"INSERT INTO campaigns (subject, body_md, body_html, from_email, status) VALUES ('Launch', '', '', ?, 'sent') RETURNING id",
				FROM
			)
		).id;
		const c = await contact('clicks@ourco.example');
		const click = () =>
			fireEngagementTriggers(db, { type: 'click', campaignId: camp, contactId: c, recipientId: null, detail: { OriginalLink: 'https://ourco.example/pricing' }, now: NOW });
		await click();
		expect((await passOf(aid, c)).trigger_id).toBe(t1.id);
		await endPasses(aid);
		// The first trigger has fired for this email; the second has not, so it still can.
		await click();
		expect((await passOf(aid, c)).trigger_id).toBe(t2.id);
		await endPasses(aid);
		await click();
		expect(await passCount(aid)).toBe(2);
	});
});

// ── 4. `trigger` / `triggers` write rules ─────────────────────────────────────────────────

describe('old clients never lose edits silently', () => {
	const steps: AutomationSpec['steps'] = [{ type: 'tag', tag_action: 'add', tag_name: 'x' }];

	async function draftWith(triggers: TriggerSpec[]): Promise<number> {
		const made = await createFromSpec(db, { name: 'Draft', triggers, steps }, actor);
		if (!made.ok) throw new Error(made.error);
		return made.data.automation_id;
	}
	const patch = (key: string, aid: number, body: unknown) => autoPATCH(apiEvent(`/api/v1/automations/${aid}`, 'PATCH', key, body, { id: String(aid) }));
	const put = (key: string, aid: number, body: unknown) => specPUT(apiEvent(`/api/v1/automations/${aid}/spec`, 'PUT', key, body, { id: String(aid) }));

	it('PATCH: triggers only, trigger only, both agreeing, both differing', async () => {
		const key = await makeKey('automations:draft');
		const a = await list('A');
		const b = await list('B');
		const c = await list('C');
		const aid = await draftWith([{ type: 'list_added', list_id: a }]);

		// Only `trigger`, one stored trigger: used (and it keeps its row).
		const [first] = await triggersOf(db, aid);
		expect((await patch(key, aid, { trigger: { type: 'list_added', list_id: b } })).status).toBe(200);
		expect((await triggersOf(db, aid)).map((t) => [t.id, t.trigger_list_id])).toEqual([[first.id, b]]);

		// Only `triggers`: used.
		expect((await patch(key, aid, { triggers: [{ type: 'list_added', list_id: a }, { type: 'list_added', list_id: c }] })).status).toBe(200);
		expect((await triggersOf(db, aid)).map((t) => t.trigger_list_id)).toEqual([a, c]);

		// Only `trigger`, two stored: refused, nothing changed.
		const only = await patch(key, aid, { trigger: { type: 'list_added', list_id: b } });
		expect(only.status).toBe(400);
		expect(JSON.stringify(await jsonOf(only))).toContain('several start triggers');
		expect((await triggersOf(db, aid)).map((t) => t.trigger_list_id)).toEqual([a, c]);

		// Both, agreeing: `triggers` is used.
		expect((await patch(key, aid, { trigger: { type: 'list_added', list_id: b }, triggers: [{ type: 'list_added', list_id: b }, { type: 'list_added', list_id: c }] })).status).toBe(200);
		expect((await triggersOf(db, aid)).map((t) => t.trigger_list_id)).toEqual([b, c]);

		// Both, differing: refused, naming the one to send.
		const differ = await patch(key, aid, { trigger: { type: 'list_added', list_id: a }, triggers: [{ type: 'list_added', list_id: b }] });
		expect(differ.status).toBe(400);
		expect(JSON.stringify(await jsonOf(differ))).toContain('Send `triggers`');
		expect((await triggersOf(db, aid)).map((t) => t.trigger_list_id)).toEqual([b, c]);
	});

	it('PATCH says exactly why with several triggers', async () => {
		const key = await makeKey('automations:draft');
		const aid = await draftWith([
			{ type: 'list_added', list_id: await list('A') },
			{ type: 'list_added', list_id: await list('B') }
		]);
		const res = await patch(key, aid, { trigger: { type: 'manual' } });
		expect(res.status).toBe(400);
		expect(JSON.stringify(await jsonOf(res))).toContain('several start triggers. Send');
	});

	it('PUT spec and create follow the same rules', async () => {
		const key = await makeKey('automations:draft');
		const a = await list('A');
		const b = await list('B');
		const aid = await draftWith([
			{ type: 'list_added', list_id: a },
			{ type: 'list_added', list_id: b }
		]);
		// A spec read back (both keys, agreeing) is accepted as-is.
		const back = await readSpec(db, aid);
		if (!back.ok) throw new Error(back.error);
		expect((await put(key, aid, back.data)).status).toBe(200);
		expect((await triggersOf(db, aid)).map((t) => t.trigger_list_id)).toEqual([a, b]);
		// An old client edits `trigger` only: refused (it would drop the second).
		const { triggers: _drop, ...old } = back.data;
		void _drop;
		const res = await put(key, aid, { ...old, trigger: { type: 'list_added', list_id: b } });
		expect(res.status).toBe(400);
		expect(JSON.stringify(await jsonOf(res))).toContain('several start triggers');
		// An old client edits `trigger` and sends the unchanged `triggers`: refused.
		const differ = await put(key, aid, { ...back.data, trigger: { type: 'list_added', list_id: b } });
		expect(differ.status).toBe(400);
		// Create: differing keys refused; a single `trigger` accepted.
		const bad = await createPOST(apiEvent('/api/v1/automations', 'POST', key, { name: 'X', trigger: { type: 'list_added', list_id: a }, triggers: [], steps }));
		expect(bad.status).toBe(400);
		const good = await createPOST(apiEvent('/api/v1/automations', 'POST', key, { name: 'Y', trigger: { type: 'list_added', list_id: a }, steps }));
		expect(good.status).toBe(201);
	});

	it('MCP update_automation and replace_automation_spec follow the same rules', async () => {
		const key = await makeKey('automations:draft');
		const a = await list('A');
		const b = await list('B');
		const aid = await draftWith([
			{ type: 'list_added', list_id: a },
			{ type: 'list_added', list_id: b }
		]);
		const only = await mcpCall(key, 'update_automation', { automation_id: aid, trigger: { type: 'list_added', list_id: b } });
		expect(only.isError).toBe(true);
		expect(only.content[0].text).toContain('several start triggers');
		const differ = await mcpCall(key, 'update_automation', { automation_id: aid, trigger: { type: 'list_added', list_id: a }, triggers: [{ type: 'list_added', list_id: b }] });
		expect(differ.isError).toBe(true);
		expect(differ.content[0].text).toContain('differ');
		const agree = await mcpCall(key, 'update_automation', {
			automation_id: aid,
			trigger: { type: 'list_added', list_id: b },
			triggers: [{ type: 'list_added', list_id: b }, { type: 'list_added', list_id: a }]
		});
		expect(agree.isError).toBe(false);
		expect((await triggersOf(db, aid)).map((t) => t.trigger_list_id)).toEqual([b, a]);
		const back = await readSpec(db, aid);
		if (!back.ok) throw new Error(back.error);
		const { triggers: _t, ...old } = back.data;
		void _t;
		const replaced = await mcpCall(key, 'replace_automation_spec', { automation_id: aid, spec: { ...old, trigger: { type: 'list_added', list_id: a } } });
		expect(replaced.isError).toBe(true);
		expect(replaced.content[0].text).toContain('several start triggers');
	});

	it('the messages say what to send', () => {
		expect(TRIGGERS_ONLY_ERROR).toBe('This automation has several start triggers. Send `triggers`.');
		expect(TRIGGERS_DIFFER_ERROR).toContain('Send `triggers`');
	});
});

// ── 5. Triggers matched by id ─────────────────────────────────────────────────────────────

describe('matching triggers by id', () => {
	it('removing the first of two by spec keeps the second’s id, baseline and pending rows', async () => {
		const a = await list('A');
		const gold = await list('Gold', 'segment', segRules('gold'));
		const steps: AutomationSpec['steps'] = [{ type: 'tag', tag_action: 'add', tag_name: 'x' }];
		const made = await createFromSpec(db, { name: 'Draft', triggers: [{ type: 'list_added', list_id: a }, { type: 'list_added', list_id: gold }], steps }, actor);
		if (!made.ok) throw new Error(made.error);
		const aid = made.data.automation_id;
		const [, second] = await triggersOf(db, aid);
		const c = await contact('kept@ourco.example', 'gold');
		await db.batch([
			db.prepare("INSERT INTO trigger_segment_state (trigger_id, list_id) VALUES (?, ?)").bind(second.id, gold),
			db.prepare('INSERT INTO trigger_segment_members (trigger_id, contact_id) VALUES (?, ?)').bind(second.id, c)
		]);
		await recordPendingTriggers(db, aid, [c], 'list_added', second.id);

		const back = await readSpec(db, aid);
		if (!back.ok) throw new Error(back.error);
		const spec = { ...back.data, triggers: back.data.triggers!.slice(1), trigger: back.data.triggers![1] };
		const r = await replaceSpec(db, aid, spec, actor);
		expect(r.ok).toBe(true);
		const after = await triggersOf(db, aid);
		expect(after.map((t) => t.id)).toEqual([second.id]);
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM trigger_segment_state WHERE trigger_id = ?', second.id)).n).toBe(1);
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM trigger_segment_members WHERE trigger_id = ?', second.id)).n).toBe(1);
		expect((await one<{ trigger_id: number }>('SELECT trigger_id FROM automation_pending_triggers WHERE automation_id = ?', aid)).trigger_id).toBe(second.id);

		// A trigger sent without its id but unchanged keeps its row too; a changed one is new.
		const again = await replaceSpec(db, aid, { ...spec, trigger: undefined, triggers: [{ type: 'list_added', list_id: gold }] }, actor);
		expect(again.ok).toBe(true);
		expect((await triggersOf(db, aid)).map((t) => t.id)).toEqual([second.id]);
		await replaceSpec(db, aid, { ...spec, trigger: undefined, triggers: [{ type: 'list_added', list_id: a }] }, actor);
		expect((await triggersOf(db, aid)).map((t) => t.id)).not.toContain(second.id);
	});

	it('an id from another automation counts as no id, so an identical trigger keeps its row and records', async () => {
		const aid = await flow(
			[
				{ type: 'site_visit', site_id: null, path_op: 'contains', path: '/a', cooldown_hours: 24 },
				{ type: 'list_added', list_id: await list('Other') }
			],
			'draft'
		);
		const otherAid = await flow([{ type: 'list_added', list_id: await list('Elsewhere') }], 'draft', 'once', 'Other flow');
		const [site, second] = await triggersOf(db, aid);
		const [foreign] = await triggersOf(db, otherAid);
		const c = await contact('cool@ourco.example');
		await db.prepare("INSERT INTO trigger_site_fires (trigger_id, contact_id, fired_at) VALUES (?, ?, '2026-12-01 11:00:00')").bind(site.id, c).run();
		const r = await setTriggers(
			db,
			aid,
			{
				triggers: [
					{ id: foreign.id, type: 'site_visit', site_id: null, path_op: 'contains', path: '/a', cooldown_hours: 24 },
					{ id: second.id, type: 'list_added', list_id: second.trigger_list_id }
				]
			},
			actor
		);
		expect(r.ok).toBe(true);
		expect((await triggersOf(db, aid)).map((t) => t.id)).toEqual([site.id, second.id]);
		expect((await triggersOf(db, otherAid)).map((t) => t.id)).toEqual([foreign.id]);
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM trigger_site_fires WHERE trigger_id = ?', site.id)).n).toBe(1);
	});

	it('reads give every trigger its id', async () => {
		const a = await list('A');
		const aid = await flow([{ type: 'list_added', list_id: a }], 'draft');
		const [t] = await triggersOf(db, aid);
		const back = await readSpec(db, aid);
		if (!back.ok) throw new Error(back.error);
		expect(back.data.triggers).toEqual([{ id: t.id, type: 'list_added', list_id: a }]);
		expect(back.data.trigger).toEqual({ id: t.id, type: 'list_added', list_id: a });
	});
});

// ── Duplicate ──────────────────────────────────────────────────────────────────────────

describe('duplicate', () => {
	it('copies every trigger with new ids, re-pointing a trigger on its own email step', async () => {
		const a = await list('A');
		const spec: AutomationSpec = {
			name: 'Welcome',
			triggers: [
				{ type: 'list_added', list_id: a },
				{ type: 'email_opened', email: { step_ref: 'w' } as any }
			],
			steps: [
				{ type: 'email', ref: 'w', subject: 'Hello', body_md: 'Hi' },
				{ type: 'tag', tag_action: 'add', tag_name: 'x' }
			]
		};
		const made = await createFromSpec(db, spec, actor, { defaultFrom: FROM });
		if (!made.ok) throw new Error(made.error);
		const src = made.data.automation_id;
		const srcStep = made.data.step_ids.w;
		const dup = await duplicateAutomation(db, src, actor);
		if (!dup.ok) throw new Error(dup.error);
		const copy = dup.data.automation_id;
		const srcRows = await triggersOf(db, src);
		const copyRows = await triggersOf(db, copy);
		expect(copyRows.map((t) => t.trigger_type)).toEqual(['list_added', 'email_opened']);
		expect(copyRows.some((t) => srcRows.some((s) => s.id === t.id))).toBe(false);
		const copyStep = (await one<{ id: number }>("SELECT id FROM automation_steps WHERE automation_id = ? AND type = 'email'", copy)).id;
		expect(JSON.parse(srcRows[1].trigger_config!).email).toEqual({ step_id: srcStep });
		expect(JSON.parse(copyRows[1].trigger_config!).email).toEqual({ step_id: copyStep });
		expect((await one<{ trigger_list_id: number }>('SELECT trigger_list_id FROM automations WHERE id = ?', copy)).trigger_list_id).toBe(a);
	});
});

// ── Editor, Simulate, activation ────────────────────────────────────────────────────────

describe('editor', () => {
	it('adds, updates and removes a start', async () => {
		const a = await list('A');
		const b = await list('B');
		const aid = await flow([{ type: 'list_added', list_id: a }], 'draft');
		await autoActions.setTrigger(formEvent(aid, [['add', '1'], ['trigger_type', 'list_added'], ['trigger_list_id', String(b)]]));
		const [ta, tb] = await triggersOf(db, aid);
		expect([ta.trigger_list_id, tb.trigger_list_id]).toEqual([a, b]);
		await autoActions.setTrigger(formEvent(aid, [['trigger_id', String(tb.id)], ['trigger_type', 'list_added'], ['trigger_list_id', String(a)]]));
		expect((await triggersOf(db, aid)).map((t) => [t.id, t.trigger_list_id])).toEqual([
			[ta.id, a],
			[tb.id, a]
		]);
		await autoActions.removeTrigger(formEvent(aid, [['trigger_id', String(ta.id)]]));
		expect((await triggersOf(db, aid)).map((t) => t.id)).toEqual([tb.id]);
	});

	it('a form post that names no start is refused when there are several', async () => {
		const a = await list('A');
		const b = await list('B');
		const c = await list('C');
		const aid = await flow(
			[
				{ type: 'list_added', list_id: a },
				{ type: 'list_added', list_id: b }
			],
			'draft'
		);
		const before = (await triggersOf(db, aid)).map((t) => [t.id, t.trigger_list_id]);
		const r: any = await autoActions.setTrigger(formEvent(aid, [['trigger_type', 'list_added'], ['trigger_list_id', String(c)]]));
		expect(r.status).toBe(400);
		expect(r.data.error).toBe(SEVERAL_TRIGGERS_ERROR);
		expect((await triggersOf(db, aid)).map((t) => [t.id, t.trigger_list_id])).toEqual(before);
	});

	it('asks in plain words before removing a start from an active automation', () => {
		expect(removeStartConfirm('When added to list “A”', false)).toBe(
			'This automation is on. Remove this start: added to list “A”? From now on it will no longer enroll anyone this way. Contacts already in the automation carry on.'
		);
		expect(removeStartConfirm('When added to list “A”', true)).toContain('It will then only start when someone is added by hand.');
	});

	it('Simulate uses the chosen start', async () => {
		const a = await list('A');
		const b = await list('B');
		const aid = await flow([
			{ type: 'list_added', list_id: a },
			{ type: 'list_added', list_id: b }
		]);
		const [, tb] = await triggersOf(db, aid);
		const c = await contact('sim@ourco.example');
		const r = await simulateContact(db, aid, c, NOW, { triggerId: tb.id });
		expect(r?.started_by).toBe('Started by: added to list “B”');
		expect(await passCount(aid)).toBe(0);
	});

	it('activation names each start that needs fixing', async () => {
		const a = await list('A');
		const b = await list('B');
		const aid = await flow(
			[
				{ type: 'list_added', list_id: a },
				{ type: 'list_added', list_id: b }
			],
			'draft'
		);
		await db.prepare('UPDATE automation_triggers SET trigger_list_id = NULL WHERE automation_id = ? AND trigger_list_id = ?').bind(aid, b).run();
		const r: any = await autoActions.activate(formEvent(aid, []));
		expect(r.status).toBe(400);
		expect(r.data.activationProblems.map((p: { message: string }) => p.message)).toEqual(['Trigger 2: set its list before activating, or remove it.']);
	});
});

// ── 6. Segment delete from the Contacts page ─────────────────────────────────────────────
// #825: the old unguarded `?/deleteSegment` is gone. The Contacts rail sends a group that starts
// an automation to the Groups page, whose delete (`deleteGroupsConfirmed`, typed "delete") is the
// live path; it must still release the triggers and mark the rules that used the segment.

describe('contacts page segment delete', () => {
	const formEventFor = (name: string, fields: Record<string, string>) => {
		const fd = new FormData();
		for (const [k, v] of Object.entries(fields)) fd.append(k, v);
		return {
			platform: { env },
			locals: { user: { id: 1, role: 'admin' } },
			url: new URL('https://app.test/contacts'),
			request: new Request(`https://app.test/contacts?/${name}`, { method: 'POST', body: fd })
		} as any;
	};

	it('the rail refuses a segment that starts an automation; the confirmed delete pauses and labels it', async () => {
		const a = await list('A');
		const seg = await list('Picked', 'segment');
		const user = await list('Uses Picked', 'segment', { match: 'all', rules: [{ field: 'list', op: 'in', value: String(seg) }] });
		const aid = await flow([
			{ type: 'list_added', list_id: a },
			{ type: 'list_added', list_id: seg }
		]);
		expect((contactsActions as any).deleteSegment).toBeUndefined();

		const refused: any = await contactsActions.deleteGroup(formEventFor('deleteGroup', { id: String(seg) }));
		expect(refused.status).toBe(400);
		expect(refused.data.groupHref).toBe('/groups/segment?q=Picked');
		expect((await one<{ status: string }>('SELECT status FROM automations WHERE id = ?', aid)).status).toBe('active');

		expect(await deleteGroupsConfirmed(db, [seg], 'segment', '')).toEqual({ ok: false, error: 'Type “delete” to confirm.' });
		const r = await deleteGroupsConfirmed(db, [seg], 'segment', 'delete');
		if (!r.ok) throw new Error(r.error);
		expect(r.result.automationsPaused).toEqual([{ id: aid, name: 'Flow' }]);
		expect(r.result.rulesInvalidated.segmentRules).toBe(1);
		expect((await one<{ status: string }>('SELECT status FROM automations WHERE id = ?', aid)).status).toBe('paused');
		expect((await triggersOf(db, aid)).map((t) => t.trigger_list_id)).toEqual([a, null]);
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_labels WHERE automation_id = ?', aid)).n).toBe(1);
		const rules = JSON.parse((await one<{ rules: string }>('SELECT rules FROM lists WHERE id = ?', user)).rules);
		expect(rules.rules[0].invalid).toBeTruthy();
	});
});

// ── 7. The activation offer with two segments ────────────────────────────────────────────

describe('activation offer', () => {
	it('lists each new segment with its count and enrolls only the ticked ones', async () => {
		const gold = await list('Gold', 'segment', segRules('gold'));
		const vip = await list('VIP', 'segment', segRules('vip'));
		const g1 = await contact('g1@ourco.example', 'gold');
		const g2 = await contact('g2@ourco.example', 'gold');
		const v1 = await contact('v1@ourco.example', 'vip');
		const aid = await flow(
			[
				{ type: 'list_added', list_id: gold },
				{ type: 'list_added', list_id: vip }
			],
			'draft'
		);
		const ask: any = await autoActions.activate(formEvent(aid, []));
		expect(ask.activateConfirm).toEqual({
			overdue: 0,
			segments: [
				{ list_id: gold, name: 'Gold', members: 2 },
				{ list_id: vip, name: 'VIP', members: 1 }
			]
		});
		const done: any = await autoActions.activate(formEvent(aid, [['confirm', '1'], ['enroll_list', String(vip)]]));
		expect(done.enrolled).toBe(1);
		const rows = (await db.prepare('SELECT contact_id, start_source, started_by FROM automation_enrollments WHERE automation_id = ?').bind(aid).all()).results;
		expect(rows).toEqual([{ contact_id: v1, start_source: 'activation', started_by: 'already in segment “VIP” when the automation was turned on' }]);
		// Both are baselined: Gold's current members are not new entrants later.
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM trigger_segment_state ts JOIN automation_triggers t ON t.id = ts.trigger_id WHERE t.automation_id = ?', aid)).n).toBe(2);
		expect([g1, g2]).not.toContain(rows[0].contact_id);
	});
});

// ── 8. Nits ─────────────────────────────────────────────────────────────────────────────

describe('group merge', () => {
	it('counts automations, not trigger rows', async () => {
		const a = await list('A');
		const b = await list('B');
		const into = await list('C');
		await flow(
			[
				{ type: 'list_added', list_id: a },
				{ type: 'list_added', list_id: b }
			],
			'draft'
		);
		const r = await mergeGroups(db, { intoId: into }, [into, a, b], 'list');
		if (!r.ok) throw new Error(r.error);
		expect(r.automations).toBe(1);
	});
});
