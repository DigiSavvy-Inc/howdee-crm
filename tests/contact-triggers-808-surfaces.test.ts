import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:test';

// #808: the new triggers everywhere an automation is made or read — the Data API, MCP, the
// assistant's build_automation, readSpec / Duplicate, the activation check, Simulate, the editor —
// plus "Count only real people" defaults (new on, stored kept), the settings action, reply capture
// (/api/inbound), a real CSV import and the assistant never causing a start. One fixed clock.

import { generateApiKey, type ApiScope } from '../src/lib/server/api-keys';
import { POST as createPOST } from '../src/routes/api/v1/automations/+server';
import { PUT as specPUT } from '../src/routes/api/v1/automations/[id]/spec/+server';
import { POST as mcpPOST } from '../src/routes/mcp/+server';
import { resetMcpRateLimits } from '../src/lib/server/mcp/server';
import { MCP_TOOLS } from '../src/lib/server/mcp/tools';
import { AUTOMATION_VOCABULARY } from '../src/lib/server/automations-api';
import { TOOLS, runTool, toolByName } from '../src/lib/server/ai/tools';
import type { ToolContext, WriteTool } from '../src/lib/server/ai/tools/types';
import { actionForUser, resolvePending } from '../src/lib/server/ai/actions';
import { createThread } from '../src/lib/server/ai/threads';
import { modelInfo } from '../src/lib/ai-models';
import { createFromSpec, duplicateAutomation, readSpec } from '../src/lib/server/automation-write';
import { activationProblems } from '../src/lib/server/automation-bulk';
import { simulateContact } from '../src/lib/server/automation-simulate';
import { actions as editorActions } from '../src/routes/automations/[id]/+page.server';
import { actions as settingsActions, load as settingsLoad } from '../src/routes/settings/automations/+page.server';
import { actions as contactActions } from '../src/routes/contacts/+page.server';
import { POST as inboundPOST } from '../src/routes/api/inbound/+server';
import { runPolledContactTriggers } from '../src/lib/server/contact-triggers';
import { fireSiteVisitTriggers } from '../src/lib/server/site-trigger';
import { fireSiteActivityTriggers } from '../src/lib/server/site-activity-trigger';
import { getClickSettleMinutes } from '../src/lib/server/click-settle';
import { parseSiteActivityConfig } from '../src/lib/site-activity-trigger';
import { siteVisitRealPeople } from '../src/lib/site-trigger';
import { tagLoopFor } from '../src/lib/server/automation-tag-loops';
import { newContactTriggerNotes, contactWriteTriggerNotes } from '../src/lib/server/ai/tools/trigger-guard';
import { sqliteUtc } from '../src/lib/server/businessdays';
import type { AutomationSpec, TriggerSpec } from '../src/lib/automation-spec';

const db = (env as any).DB as D1Database;
const actor = { kind: 'system' } as const;
const TZ = 'America/Los_Angeles';
const T0 = new Date('2026-12-01T12:00:00Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
const MADE = '2026-11-01 00:00:00';
const FROM = 'alan@ourco.example';
const sonnet = modelInfo('claude-sonnet-5-5')!;
const realFetch = globalThis.fetch;

let TAG = 0;
let SITE = 0;
let CAMPAIGN = 0;

beforeEach(async () => {
	resetMcpRateLimits();
	await db.batch([
		db.prepare('DELETE FROM api_keys'),
		db.prepare('DELETE FROM pending_click_events'),
		db.prepare('DELETE FROM trigger_once_fires'),
		db.prepare('DELETE FROM trigger_contact_queue'),
		db.prepare('DELETE FROM trigger_poll_state'),
		db.prepare('DELETE FROM trigger_site_fires'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM replies'),
		db.prepare('DELETE FROM site_events'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automation_labels'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM custom_fields'),
		db.prepare('DELETE FROM contacts'),
		db.prepare('DELETE FROM tracking_sites'),
		db.prepare("DELETE FROM app_state WHERE key IN ('approved_senders', 'default_from', 'automation_click_settle_minutes')")
	]);
	await db.prepare("INSERT INTO app_state (key, value) VALUES ('default_from', ?)").bind(FROM).run();
	TAG = (await db.prepare("INSERT INTO lists (name, kind) VALUES ('vip', 'tag') RETURNING id").first<{ id: number }>())!.id;
	SITE = (await db.prepare("INSERT INTO tracking_sites (name, domain, origins, site_key) VALUES ('Main', 'ourco.example', '[]', 'sk_808') RETURNING id").first<{ id: number }>())!.id;
	CAMPAIGN = (await db
		.prepare("INSERT INTO campaigns (subject, body_md, body_html, from_email, status) VALUES ('Launch', '', '', ?, 'sent') RETURNING id")
		.bind(FROM)
		.first<{ id: number }>())!.id;
	await db.batch([
		db.prepare(`INSERT INTO custom_fields (key, label, type) VALUES ('plan', 'Plan', 'text')`),
		db.prepare(`INSERT INTO custom_fields (key, label, type) VALUES ('renewal', 'Renewal', 'date')`)
	]);
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

const one = async <T>(sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).first<T>())!;
const passes = async (aid: number, cid?: number) =>
	(await one<{ n: number }>(`SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?${cid ? ' AND contact_id = ?' : ''}`, ...(cid ? [aid, cid] : [aid]))).n;
const steps: AutomationSpec['steps'] = [{ type: 'tag', tag_action: 'add', tag_name: 'started' }];

/** One of each new trigger, with real settings. */
function newTriggers(): TriggerSpec[] {
	return [
		{ type: 'contact_added', added_via: ['form', 'import'] },
		{ type: 'tag_removed', list_id: TAG },
		{ type: 'replied', email: { campaign_id: CAMPAIGN } },
		{ type: 'field_changed', field: 'plan', to: 'gold' },
		{ type: 'date_arrives', field: 'renewal', relation: 'before', days: 3, time: '08:15', yearly: true }
	] as TriggerSpec[];
}
/** Bad settings for each, refused. */
function badTriggers(): TriggerSpec[] {
	return [
		{ type: 'contact_added', sources: ['form'] },
		{ type: 'tag_removed', list_id: 999999 },
		{ type: 'replied', email: { campaign_id: 999999 } },
		{ type: 'field_changed', field: 'no_such_field' },
		{ type: 'date_arrives', field: 'renewal', time: '' }
	] as unknown as TriggerSpec[];
}

async function makeKey(scope: ApiScope): Promise<string> {
	const k = await generateApiKey();
	await db.prepare(`INSERT INTO api_keys (label, token_hash, token_prefix, token_last4, scope) VALUES (?, ?, ?, ?, ?)`).bind('t', k.tokenHash, k.prefix, k.last4, scope).run();
	return k.token;
}
function apiEv(path: string, method: string, token: string, body?: unknown, params: Record<string, string> = {}) {
	const url = new URL(`https://app.test${path}`);
	return {
		request: new Request(url, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) }),
		platform: { env },
		url,
		params
	} as any;
}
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
	return JSON.parse(await res.text());
}
async function storedTrigger(aid: number) {
	return one<{ trigger_type: string; trigger_list_id: number | null; trigger_config: string | null }>(
		'SELECT trigger_type, trigger_list_id, trigger_config FROM automation_triggers WHERE automation_id = ? ORDER BY position LIMIT 1',
		aid
	);
}

describe('Data API, MCP and build_automation take each new trigger (#808)', () => {
	it('POST /api/v1/automations stores each one and refuses bad settings', async () => {
		const key = await makeKey('automations:draft');
		for (const t of newTriggers()) {
			const res = await createPOST(apiEv('/api/v1/automations', 'POST', key, { name: `API ${t.type}`, trigger: t, steps }));
			expect(res.status, t.type).toBe(201);
			const id = (JSON.parse(await res.text()) as { data: { id: number } }).data.id;
			expect((await storedTrigger(id)).trigger_type).toBe(t.type);
		}
		for (const t of badTriggers()) {
			const res = await createPOST(apiEv('/api/v1/automations', 'POST', key, { name: `Bad ${t.type}`, trigger: t, steps }));
			expect(res.status, t.type).toBe(400);
		}
	});

	it('MCP build_automation stores each one and refuses bad settings', async () => {
		const key = await makeKey('automations:draft');
		for (const t of newTriggers()) {
			const body = await mcpCall(key, 'build_automation', { spec: { name: `MCP ${t.type}`, trigger: t, steps } });
			expect(body.result.isError, t.type).toBe(false);
			expect((await storedTrigger(body.result.structuredContent.id)).trigger_type).toBe(t.type);
		}
		for (const t of badTriggers()) {
			const body = await mcpCall(key, 'build_automation', { spec: { name: `Bad ${t.type}`, trigger: t, steps } });
			expect(body.result.isError, t.type).toBe(true);
		}
		const desc = MCP_TOOLS.find((t) => t.name === 'build_automation')!.description;
		for (const word of ['contact_added', 'tag_removed', 'replied', 'field_changed', 'date_arrives', 'form_submitted', 'real_people', 'tag_real_people']) expect(desc).toContain(word);
	});

	it('the vocabulary names each new type, real_people and tag_real_people, in plain words', () => {
		const v = AUTOMATION_VOCABULARY as unknown as { trigger_fields: Record<string, string[]>; real_people: string; step_fields: Record<string, string[]> };
		for (const k of ['contact_added', 'tag_removed', 'replied', 'field_changed', 'date_arrives', 'form_submitted']) expect(v.trigger_fields[k]?.length, k).toBeGreaterThan(0);
		expect(v.real_people).toContain('real_people');
		expect(JSON.stringify(v.step_fields)).toContain('tag_real_people');
		expect(v.trigger_fields.replied.join(' ')).not.toMatch(/ — | – /);
	});

	it('the assistant’s build_automation card says each trigger’s real settings; bad ones go back to the model', async () => {
		const login = `u808-${Date.now()}`;
		const uid = (await one<{ id: number }>("INSERT INTO users (github_login, role) VALUES (?, 'member') RETURNING id", login)).id;
		const user = { id: uid, github_login: login, role: 'member', name: null, avatar_url: null, tourSeen: true, navLayout: 'top', passwordSetAt: null, mustChangePassword: false } as any;
		const ctx: ToolContext = { db, user, baseUrl: 'https://app.test', now: T0, threadId: await createThread(db, uid, sonnet.id, 'medium', 'test') };
		const card = async (t: Record<string, unknown>) => {
			const r = await runTool(ctx, 'build_automation', { name: `Card ${String(t.type)}`, trigger: t, steps: [{ type: 'tag', tag_name: 'x' }] }, TOOLS, `tu_${rpcId++}`);
			return r;
		};
		const words: [Record<string, unknown>, RegExp][] = [
			[{ type: 'contact_added', added_via: ['form', 'import'] }, /When a contact is added through a form or an import/],
			[{ type: 'tag_removed', tag: 'vip' }, /When tag “vip” is removed/],
			[{ type: 'replied', email: { campaign_id: CAMPAIGN } }, /When a contact replies to “Launch”/],
			[{ type: 'field_changed', field: 'plan', to: 'gold' }, /When “Plan” changes to “gold”/],
			[{ type: 'date_arrives', field: 'renewal', relation: 'before', days: 3, time: '08:15', yearly: true }, /3 days before “Renewal” at 08:15, every year/],
			[{ type: 'email_clicked', email: 'any', real_people: false }, /Count only real people is off .* security scanner clicks count too/]
		];
		for (const [t, re] of words) {
			const r = await card(t);
			expect(r.pending, String(t.type)).toBe(true);
			expect(r.action!.scope!.notes!.join('\n')).toMatch(re);
		}
		const bad = await card({ type: 'field_changed', field: 'no_such_field' });
		expect(bad.pending).toBeFalsy();
		expect(JSON.stringify(bad)).toMatch(/no field/i);
		// Approving one makes a draft, never starts anyone.
		const ok = await card({ type: 'contact_added' });
		const row = await actionForUser(db, ok.action!.id, uid);
		const done = await resolvePending(ctx, row!, 'approve', toolByName(row!.tool) as WriteTool);
		expect(done.ok).toBe(true);
		expect((await one<{ n: number }>("SELECT COUNT(*) AS n FROM automations WHERE status != 'draft'")).n).toBe(0);
	});
});

describe('readSpec, Duplicate, activation, Simulate (#808)', () => {
	it('readSpec round-trips each new trigger and Duplicate copies it as it is', async () => {
		for (const t of newTriggers()) {
			const r = await createFromSpec(db, { name: `RT ${t.type}`, trigger: t, steps }, actor);
			expect(r.ok, t.type).toBe(true);
			if (!r.ok) continue;
			const spec = await readSpec(db, r.data.automation_id);
			expect(spec.ok && spec.data.triggers![0], t.type).toMatchObject(t);
			const copy = await duplicateAutomation(db, r.data.automation_id, actor);
			expect(copy.ok).toBe(true);
			if (!copy.ok) continue;
			const a = await storedTrigger(r.data.automation_id);
			const b = await storedTrigger(copy.data.automation_id);
			expect(b).toEqual(a); // the config gains no keys on the way
		}
	});

	it('the activation check flags a field or tag that went away since', async () => {
		const field = await createFromSpec(db, { name: 'F', trigger: { type: 'field_changed', field: 'plan' } as TriggerSpec, steps }, actor);
		const date = await createFromSpec(db, { name: 'D', trigger: { type: 'date_arrives', field: 'renewal' } as TriggerSpec, steps }, actor);
		const gone = await createFromSpec(db, { name: 'T', trigger: { type: 'tag_removed', list_id: TAG } as TriggerSpec, steps }, actor);
		if (!field.ok || !date.ok || !gone.ok) throw new Error('setup');
		expect(await activationProblems(db, field.data.automation_id)).toEqual([]);
		await db.prepare("UPDATE custom_fields SET archived_at = '2026-11-30 00:00:00'").run();
		await db.prepare("UPDATE lists SET kind = 'list' WHERE id = ?").bind(TAG).run(); // no longer a tag
		expect((await activationProblems(db, field.data.automation_id)).map((p) => p.message).join(' ')).toMatch(/archived/);
		expect((await activationProblems(db, date.data.automation_id)).map((p) => p.message).join(' ')).toMatch(/archived/);
		expect((await activationProblems(db, gone.data.automation_id)).length).toBeGreaterThan(0);
	});

	it('Simulate names each new trigger as the start', async () => {
		const cid = (await one<{ id: number }>("INSERT INTO contacts (email, subscribed) VALUES ('sim@ourco.example', 1) RETURNING id")).id;
		const expected = [/contact is added/i, /tag “vip” is removed/i, /replies/i, /“Plan” changes/i, /before “Renewal”/i];
		for (const [i, t] of newTriggers().entries()) {
			const r = await createFromSpec(db, { name: `Sim ${t.type}`, trigger: t, steps }, actor);
			if (!r.ok) throw new Error(t.type);
			const trig = await one<{ id: number }>('SELECT id FROM automation_triggers WHERE automation_id = ?', r.data.automation_id);
			const sim = await simulateContact(db, r.data.automation_id, cid, T0, { triggerId: trig.id });
			expect(sim?.started_by, t.type).toMatch(expected[i]);
		}
	});

	it('a tag step that removes a tag another automation starts on the removal of is a loop', async () => {
		const a = await createFromSpec(db, { name: 'A', trigger: { type: 'tag_removed', list_id: TAG } as TriggerSpec, steps: [{ type: 'tag', tag_add: ['vip'] }] } as AutomationSpec, actor);
		const b = await createFromSpec(db, { name: 'B', trigger: { type: 'list_added', list_id: TAG } as TriggerSpec, steps: [{ type: 'tag', tag_remove: ['vip'] }] } as AutomationSpec, actor);
		if (!a.ok || !b.ok) throw new Error('setup');
		await db.prepare("UPDATE automations SET status = 'active'").run();
		expect(await tagLoopFor(db, a.data.automation_id)).toEqual(['A', 'B', 'A']);
	});
});

describe('"Count only real people": new triggers on, stored ones kept (#808)', () => {
	it('API: a new trigger without real_people gets it on; PUT spec keeps a kept trigger’s stored value', async () => {
		const key = await makeKey('automations:draft');
		const triggers = [
			{ type: 'email_clicked', email: 'any' },
			{ type: 'site_visit', path_op: 'any' },
			{ type: 'site_activity', measure: 'pages', threshold: 3, days: 7 }
		];
		const res = await createPOST(apiEv('/api/v1/automations', 'POST', key, { name: 'Real', triggers, steps }));
		expect(res.status).toBe(201);
		const id = (JSON.parse(await res.text()) as { data: { id: number } }).data.id;
		const rows = (await db.prepare('SELECT id, trigger_type, trigger_config FROM automation_triggers WHERE automation_id = ? ORDER BY position').bind(id).all<{ id: number; trigger_type: string; trigger_config: string }>()).results;
		expect(rows.map((r) => JSON.parse(r.trigger_config).real_people)).toEqual([true, true, true]);
		// Make them as stored before #808 (no key = off), then PUT the spec back without the field.
		for (const r of rows) {
			const cfg = JSON.parse(r.trigger_config);
			delete cfg.real_people;
			await db.prepare('UPDATE automation_triggers SET trigger_config = ? WHERE id = ?').bind(JSON.stringify(cfg), r.id).run();
		}
		const put = await specPUT(
			apiEv(`/api/v1/automations/${id}/spec`, 'PUT', key, { name: 'Real', triggers: triggers.map((t, i) => ({ ...t, id: rows[i].id })), steps }, { id: String(id) })
		);
		expect(put.status).toBe(200);
		const after = (await db.prepare('SELECT id, trigger_config FROM automation_triggers WHERE automation_id = ? ORDER BY position').bind(id).all<{ id: number; trigger_config: string }>()).results;
		expect(after.map((r) => r.id)).toEqual(rows.map((r) => r.id));
		expect(after.map((r) => JSON.parse(r.trigger_config).real_people)).toEqual([false, false, false]);
		// A new trigger in the same PUT gets the default.
		const put2 = await specPUT(
			apiEv(`/api/v1/automations/${id}/spec`, 'PUT', key, { name: 'Real', triggers: [{ type: 'email_clicked', email: 'any', link: { op: 'contains', value: '/new' } }], steps }, { id: String(id) })
		);
		expect(put2.status).toBe(200);
		expect(JSON.parse((await storedTrigger(id)).trigger_config!).real_people).toBe(true);
	});

	it('legacy site visit / site activity configs read as off; new ones as on', () => {
		expect(siteVisitRealPeople(null)).toBe(false);
		expect(siteVisitRealPeople('{"real_people":true}')).toBe(true);
		expect(parseSiteActivityConfig('{"measure":"pages"}').real_people).toBe(false);
		expect(parseSiteActivityConfig('{"measure":"pages","real_people":true}').real_people).toBe(true);
	});

	it('the editor saving the site activity form keeps the stored value it was opened with', async () => {
		const r = await createFromSpec(db, { name: 'SA', trigger: { type: 'site_activity', threshold: 2, days: 7, real_people: false } as TriggerSpec, steps }, actor);
		if (!r.ok) throw new Error('setup');
		const aid = r.data.automation_id;
		// What SiteActivityTriggerFields posts: the parsed config, real_people included.
		const cfg = parseSiteActivityConfig((await storedTrigger(aid)).trigger_config);
		const fd = new FormData();
		fd.set('trigger_type', 'site_activity');
		fd.set('trigger_config', JSON.stringify({ ...cfg, threshold: 4 }));
		await editorActions.setTrigger(editorEvent(aid, fd));
		const saved = JSON.parse((await storedTrigger(aid)).trigger_config!);
		expect(saved).toMatchObject({ threshold: 4, real_people: false });
	});
});

function editorEvent(aid: number, fd: FormData, user = { id: 1, role: 'admin' }) {
	return {
		platform: { env: { ...(env as any), POSTMARK_FROM: FROM } },
		params: { id: String(aid) },
		locals: { user },
		url: new URL('https://app.test/automations/x'),
		request: new Request('https://app.test/automations/x', { method: 'POST', body: fd })
	} as any;
}

describe('The editor (#808)', () => {
	it('"Tag is added" saves as the existing list_added trigger on that tag', async () => {
		const r = await createFromSpec(db, { name: 'E', trigger: { type: 'manual' } as TriggerSpec, steps }, actor);
		if (!r.ok) throw new Error('setup');
		const fd = new FormData();
		fd.set('trigger_type', 'tag_added');
		fd.set('trigger_list_id', String(TAG));
		await editorActions.setTrigger(editorEvent(r.data.automation_id, fd));
		const t = await storedTrigger(r.data.automation_id);
		expect([t.trigger_type, t.trigger_list_id]).toEqual(['list_added', TAG]);
	});
});

describe('Page visits: any page and real people (#808)', () => {
	async function visitor(email: string) {
		return (await one<{ id: number }>('INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id', email)).id;
	}
	async function scannerClick(cid: number, when: Date) {
		await db.prepare("INSERT INTO events (contact_id, type, detail, recorded_at) VALUES (?, 'scanner_click', '{}', ?)").bind(cid, sqliteUtc(when)).run();
	}
	it('"any page" matches every path', async () => {
		const r = await createFromSpec(db, { name: 'Any', trigger: { type: 'site_visit', path_op: 'any' } as TriggerSpec, steps }, actor);
		if (!r.ok) throw new Error('setup');
		await db.prepare("UPDATE automations SET status = 'active'").run();
		const c = await visitor('any-page@ourco.example');
		await fireSiteVisitTriggers(db, { siteId: SITE, contactId: c, path: '/some/deep/page' }, T0);
		expect(await passes(r.data.automation_id, c)).toBe(1);
	});

	it('page visit: with real people on, a view right after a scanner is left out; off, it counts', async () => {
		const on = await createFromSpec(db, { name: 'On', trigger: { type: 'site_visit', path_op: 'any' } as TriggerSpec, steps }, actor);
		const off = await createFromSpec(db, { name: 'Off', trigger: { type: 'site_visit', path_op: 'any', real_people: false } as TriggerSpec, steps }, actor);
		if (!on.ok || !off.ok) throw new Error('setup');
		await db.prepare("UPDATE automations SET status = 'active'").run();
		const c = await visitor('scanned@ourco.example');
		await scannerClick(c, at(-1));
		await fireSiteVisitTriggers(db, { siteId: SITE, contactId: c, path: '/pricing' }, T0);
		expect([await passes(on.data.automation_id, c), await passes(off.data.automation_id, c)]).toEqual([0, 1]);
		await fireSiteVisitTriggers(db, { siteId: SITE, contactId: c, path: '/pricing' }, at(10)); // the scanner is long gone
		expect(await passes(on.data.automation_id, c)).toBe(1);
	});

	it('site activity: the same rule', async () => {
		const on = await createFromSpec(db, { name: 'SA on', trigger: { type: 'site_activity', threshold: 1, days: 7 } as TriggerSpec, steps }, actor);
		const off = await createFromSpec(db, { name: 'SA off', trigger: { type: 'site_activity', threshold: 1, days: 7, real_people: false } as TriggerSpec, steps }, actor);
		if (!on.ok || !off.ok) throw new Error('setup');
		await db.prepare("UPDATE automations SET status = 'active'").run();
		const c = await visitor('often@ourco.example');
		await db.prepare("INSERT INTO site_events (site_id, contact_id, kind, name, path, occurred_at) VALUES (?, ?, 'pageview', 'pageview', '/a', ?)").bind(SITE, c, sqliteUtc(T0)).run();
		await scannerClick(c, at(-1));
		await fireSiteActivityTriggers(db, { siteId: SITE, contactId: c, path: '/a' }, T0);
		expect([await passes(on.data.automation_id, c), await passes(off.data.automation_id, c)]).toEqual([0, 1]);
	});
});

describe('Settings → Automations: the click settle time (#808)', () => {
	const ev = (fields: Record<string, string>, role = 'admin') => {
		const fd = new FormData();
		for (const [k, v] of Object.entries(fields)) fd.set(k, v);
		return { request: new Request('https://app.test/settings/automations?/save', { method: 'POST', body: fd }), platform: { env }, locals: { user: { id: 1, role } } } as any;
	};
	it('0 or 2 to 30; 1 is refused; a form without the field keeps it; admins only', async () => {
		expect(((await settingsActions.save(ev({ click_settle_minutes: '1' }))) as any).status).toBe(400);
		expect(((await settingsActions.save(ev({ click_settle_minutes: '31' }))) as any).status).toBe(400);
		expect(await getClickSettleMinutes(db)).toBe(2);
		expect(await settingsActions.save(ev({ click_settle_minutes: '5' }))).toMatchObject({ saved: true });
		expect(await getClickSettleMinutes(db)).toBe(5);
		const stamp = await one<{ updated_at: string }>("SELECT updated_at FROM app_state WHERE key = 'automation_click_settle_minutes'");
		expect(stamp.updated_at).toBeTruthy();
		await settingsActions.save(ev({}));
		expect(await getClickSettleMinutes(db)).toBe(5);
		await settingsActions.save(ev({ click_settle_minutes: '0' }));
		expect(await getClickSettleMinutes(db)).toBe(0);
		const status = async (fn: () => unknown) => {
			try {
				await fn();
				return 200;
			} catch (e) {
				return (e as { status?: number }).status ?? 500;
			}
		};
		expect(await status(() => settingsActions.save(ev({ click_settle_minutes: '3' }, 'member')))).toBe(403);
		expect(await status(() => settingsLoad({ locals: { user: { id: 1, role: 'member' } }, platform: { env } } as any))).toBe(403);
		expect(await getClickSettleMinutes(db)).toBe(0);
	});
});

describe('Reply capture into "Contact replies" (#808)', () => {
	async function inbound(payload: Record<string, unknown>) {
		const url = new URL('https://app.test/api/inbound?key=k');
		return inboundPOST({
			url,
			request: new Request(url, { method: 'POST', body: JSON.stringify(payload) }),
			platform: { env: { DB: db, INBOUND_KEY: 'k', POSTMARK_FROM: 'me@ourco.example' } }
		} as any);
	}
	it('a real reply starts it once; an automatic reply, another sender and a repeated delivery do not', async () => {
		const r = await createFromSpec(db, { name: 'Replies', reentry: 'multiple', trigger: { type: 'replied' } as TriggerSpec, steps }, actor);
		if (!r.ok) throw new Error('setup');
		await db.prepare("UPDATE automations SET status = 'active'").run();
		const aid = r.data.automation_id;
		const ann = (await one<{ id: number }>("INSERT INTO contacts (email, subscribed) VALUES ('ann@reply.example', 1) RETURNING id")).id;
		await db.prepare("INSERT INTO recipients (campaign_id, contact_id, email, message_id, status) VALUES (?, ?, 'ann@reply.example', 'sent-808', 'accepted')").bind(CAMPAIGN, ann).run();

		const res = await inbound({ MessageID: 'in-1', FromFull: { Email: 'Ann@Reply.example' }, Subject: 'Re: Launch', TextBody: 'Yes please', Headers: [] });
		expect(res.status).toBe(200);
		expect(await passes(aid, ann)).toBe(1);
		await db.prepare("UPDATE automation_enrollments SET status = 'completed'").run();

		const again = await inbound({ MessageID: 'in-1', FromFull: { Email: 'ann@reply.example' }, Subject: 'Re: Launch', TextBody: 'Yes please', Headers: [] });
		expect(JSON.parse(await again.text())).toMatchObject({ duplicate: true });
		await inbound({ MessageID: 'in-2', FromFull: { Email: 'ann@reply.example' }, Subject: 'Automatic reply: away', TextBody: 'Out until Monday', Headers: [{ Name: 'Auto-Submitted', Value: 'auto-replied' }] });
		await inbound({
			MessageID: 'in-3',
			FromFull: { Email: 'assistant@other.example' },
			Subject: 'Re: Launch',
			TextBody: 'Forwarding for Ann',
			Headers: [{ Name: 'In-Reply-To', Value: '<sent-808@mtasv.net>' }]
		});
		expect(await passes(aid, ann)).toBe(1);
		const stored = await db.prepare('SELECT inbound_message_id, auto_reply, contact_id FROM replies ORDER BY id').all<{ inbound_message_id: string; auto_reply: number; contact_id: number | null }>();
		expect(stored.results).toEqual([
			{ inbound_message_id: 'in-1', auto_reply: 0, contact_id: ann },
			{ inbound_message_id: 'in-2', auto_reply: 1, contact_id: ann },
			{ inbound_message_id: 'in-3', auto_reply: 0, contact_id: ann }
		]);
	});
});

describe('A real CSV import into "Contact is added" (#808)', () => {
	it('300 rows with 200 existing: one tick stops at its batch (50 here), the rest follow, one pass each', async () => {
		const limits = { contactAddedBatch: 50 }; // production 500 (checked in contact-triggers-808)
		globalThis.fetch = (async () => new Response('{}', { status: 503 })) as typeof fetch; // no DNS lookups
		const r = await createFromSpec(db, { name: 'Imported', trigger: { type: 'contact_added', added_via: ['import'] } as TriggerSpec, steps }, actor);
		if (!r.ok) throw new Error('setup');
		const aid = r.data.automation_id;
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();
		await db.prepare('UPDATE automation_triggers SET created_at = ? WHERE automation_id = ?').bind(MADE, aid).run();
		await db
			.prepare(
				`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200)
				 INSERT INTO contacts (email, subscribed, created_at) SELECT 'p' || i || '@import.example', 1, '2026-10-01 00:00:00' FROM n`
			)
			.run();
		const csv = ['email', ...Array.from({ length: 300 }, (_, i) => `p${i + 1}@import.example`)].join('\n');
		const fd = new FormData();
		fd.set('file', new File([csv], 'people.csv', { type: 'text/csv' }));
		fd.set('email_col', 'email');
		fd.set('list_name', 'Imported 808');
		const out = (await contactActions.import({ platform: { env }, request: new Request('https://app.test/contacts?/import', { method: 'POST', body: fd }) } as any)) as any;
		expect(out).toMatchObject({ success: true, added: 100, updated: 200 });
		// The new rows were made "now" by the database; date them just before the fixed clock.
		await db.prepare("UPDATE contacts SET created_at = ? WHERE created_at > '2026-11-30 00:00:00'").bind(sqliteUtc(at(-5))).run();
		expect((await one<{ n: number }>("SELECT COUNT(*) AS n FROM contacts WHERE added_via = 'import'")).n).toBe(100);
		await runPolledContactTriggers(db, T0, TZ, limits);
		expect(await passes(aid)).toBe(50);
		await runPolledContactTriggers(db, at(1), TZ, limits);
		await runPolledContactTriggers(db, at(2), TZ, limits);
		const r2 = await one<{ n: number; d: number }>('SELECT COUNT(*) AS n, COUNT(DISTINCT contact_id) AS d FROM automation_enrollments WHERE automation_id = ?', aid);
		expect(r2).toEqual({ n: 100, d: 100 });
	});
});

describe('The assistant never causes a start (#808)', () => {
	async function assistantCtx(): Promise<{ ctx: ToolContext; uid: number }> {
		const login = `a808-${rpcId++}`;
		const uid = (await one<{ id: number }>("INSERT INTO users (github_login, role) VALUES (?, 'admin') RETURNING id", login)).id;
		const user = { id: uid, github_login: login, role: 'admin', name: null, avatar_url: null, tourSeen: true, navLayout: 'top', passwordSetAt: null, mustChangePassword: false } as any;
		return { uid, ctx: { db, user, baseUrl: 'https://app.test', now: T0, threadId: await createThread(db, uid, sonnet.id, 'medium', 'test'), mxLookup: async () => 'ok' } as ToolContext };
	}
	async function live(trigger: TriggerSpec): Promise<number> {
		const r = await createFromSpec(db, { name: `Live ${trigger.type}`, reentry: 'multiple', trigger, steps }, actor);
		if (!r.ok) throw new Error(JSON.stringify(r));
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(r.data.automation_id).run();
		await db.prepare('UPDATE automation_triggers SET created_at = ? WHERE automation_id = ?').bind(MADE, r.data.automation_id).run();
		return r.data.automation_id;
	}

	it('create_contact, then ticks: "Contact is added" (any way) starts nobody', async () => {
		const aid = await live({ type: 'contact_added' } as TriggerSpec);
		const { ctx } = await assistantCtx();
		const r = await runTool(ctx, 'create_contact', { email: 'via-assistant@ourco.example', first_name: 'Ida' }, TOOLS, `tu_${rpcId++}`);
		expect(r.ok).toBe(true);
		const c = await one<{ id: number; added_via: string }>("SELECT id, added_via FROM contacts WHERE email = 'via-assistant@ourco.example'");
		expect(c.added_via).toBe('assistant');
		await db.prepare('UPDATE contacts SET created_at = ? WHERE id = ?').bind(sqliteUtc(at(-5)), c.id).run();
		for (let i = 0; i < 3; i++) await runPolledContactTriggers(db, at(i), TZ);
		expect(await passes(aid)).toBe(0);
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_pending_triggers')).n).toBe(0);
	});

	it('its field writes, date writes and tag removals start nothing and mark nothing', async () => {
		const field = await live({ type: 'field_changed', field: 'plan' } as TriggerSpec);
		const name = await live({ type: 'field_changed', field: 'contact:first_name' } as TriggerSpec);
		const removed = await live({ type: 'tag_removed', list_id: TAG } as TriggerSpec);
		await live({ type: 'date_arrives', field: 'renewal' } as TriggerSpec);
		const c = (await one<{ id: number }>("INSERT INTO contacts (email, subscribed, first_name) VALUES ('edit@ourco.example', 1, 'Old') RETURNING id")).id;
		await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(TAG, c).run();
		const { ctx, uid } = await assistantCtx();
		const call = async (tool: string, input: Record<string, unknown>) => {
			const r = await runTool(ctx, tool, input, TOOLS, `tu_${rpcId++}`);
			if (r.pending) {
				const row = await actionForUser(db, r.action!.id, uid);
				await resolvePending(ctx, row!, 'approve', toolByName(row!.tool) as WriteTool);
			}
			return r;
		};
		await call('update_contact', { contact_id: c, first_name: 'New', custom_fields: { plan: 'gold', renewal: sqliteUtc(T0).slice(0, 10) } });
		await call('remove_tag', { contact_ids: [c], tag: 'vip' });
		const meta = await one<{ meta: string; first_name: string }>('SELECT meta, first_name FROM contacts WHERE id = ?', c);
		expect(JSON.parse(meta.meta)).toMatchObject({ plan: 'gold' });
		expect(meta.first_name).toBe('New');
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM list_members WHERE contact_id = ?', c)).n).toBe(0);
		expect([await passes(field), await passes(name), await passes(removed)]).toEqual([0, 0, 0]);
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM trigger_contact_queue')).n).toBe(0);
	});

	it('the approval text names a "Date arrives" field; nothing for "Contact is added"', async () => {
		await live({ type: 'contact_added' } as TriggerSpec);
		expect(await newContactTriggerNotes(db, { tags: [], listIds: [], company: false, fields: ['plan'] })).toEqual([]);
		await live({ type: 'date_arrives', field: 'renewal' } as TriggerSpec);
		const notes = await newContactTriggerNotes(db, { tags: [], listIds: [], company: false, fields: ['Renewal'] });
		expect(notes).toEqual(['Active automation “Live date_arrives” starts on the date in “renewal”. When the date written here comes, it can start the contact.']);
		const c = (await one<{ id: number }>("INSERT INTO contacts (email, subscribed) VALUES ('note@ourco.example', 1) RETURNING id")).id;
		expect(await contactWriteTriggerNotes(db, [c], { fields: ['renewal'] })).toHaveLength(1);
		expect(await contactWriteTriggerNotes(db, [c], { fields: ['plan'] })).toEqual([]);
	});
});
