import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';

// #812: the template gallery. Every template file is a valid whole-flow spec, creates a DRAFT
// (never active, nobody enrolled) with default and with non-default settings, creates the tags
// it needs, lists what is left to finish with those steps created unfinished, and passes the
// activation checks only once they are finished. Plus the settings rules, the API scope split,
// MCP, the assistant's card and the starter-text check. The lifecycle's behaviour is in
// automation-lifecycle-812.test.ts, the date templates' in automation-templates-dates-812.test.ts.
const spies = vi.hoisted(() => ({ sendBatch: vi.fn() }));
vi.mock('../src/lib/server/postmark', async (orig) => ({ ...(await orig<object>()), sendBatch: spies.sendBatch }));

import {
	TEMPLATES,
	templateByKey,
	templateStepCount,
	resolveTemplateSpec,
	sampleSpec,
	templateNeeds,
	reentryText,
	TEMPLATE_SETTING_TYPES,
	type AutomationTemplate
} from '../src/lib/automation-templates';
import { createDraftFromTemplate, planFromTemplate, templateInstall, parseTemplateValues, NO_ADDER_WARNING } from '../src/lib/server/automation-templates';
import { createFromSpec, readSpec, validateSpec, type Actor } from '../src/lib/server/automation-write';
import { activationProblems } from '../src/lib/server/automation-bulk';
import { outlineLines } from '../src/lib/server/automation-outline';
import { tick } from '../src/lib/server/automations';
import { walkSpec } from '../src/lib/automation-spec';
import { contentChecks } from '../src/lib/presend-checks';
import { findEditMarker } from '../src/lib/edit-marker';
import { generateApiKey, type ApiScope } from '../src/lib/server/api-keys';
import { MCP_TOOLS, toolsForScope } from '../src/lib/server/mcp/tools';
import { TOOLS, runTool, toolByName } from '../src/lib/server/ai/tools';
import type { ToolContext, WriteTool } from '../src/lib/server/ai/tools/types';
import { actionForUser, resolvePending, undoAction } from '../src/lib/server/ai/actions';
import { createThread } from '../src/lib/server/ai/threads';
import { load as galleryLoad } from '../src/routes/automations/templates/+page.server';
import { load as templateLoad, actions as templateActions } from '../src/routes/automations/templates/[key]/+page.server';
import { GET as listGET } from '../src/routes/api/v1/automation-templates/+server';
import { GET as oneGET, POST as onePOST } from '../src/routes/api/v1/automation-templates/[key]/+server';
import { finishDraft } from './template-helpers';

const db = (env as any).DB as D1Database;
const actor: Actor = { kind: 'system' };
const FROM = 'alan@ourco.example';

beforeEach(async () => {
	vi.clearAllMocks();
	spies.sendBatch.mockImplementation(async (_t: string, msgs: { To: string }[]) => msgs.map((m, i) => ({ ErrorCode: 0, Message: 'OK', MessageID: `pm-${i}-${m.To}`, To: m.To })));
	await db.batch([
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_labels'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts'),
		db.prepare("DELETE FROM custom_fields WHERE key LIKE 'tpl_%' OR key IN ('call_date', 'event_date')"),
		db.prepare("DELETE FROM forms WHERE slug LIKE 'tpl-%'"),
		db.prepare('DELETE FROM api_keys'),
		db.prepare("DELETE FROM users WHERE github_login LIKE 'tpl-%'"),
		// The fixture admin gets a verified address: the templates notify them.
		db.prepare("UPDATE users SET email = 'admin@ourco.example', email_verified_at = datetime('now') WHERE id = 1")
	]);
});

const one = async <T>(sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).first<T>())!;
const unfinishedIds = async (aid: number) => (await db.prepare('SELECT id FROM automation_steps WHERE automation_id = ? AND ready = 0').bind(aid).all<{ id: number }>()).results;

/** A value for every picker setting (lists, forms, a date field). */
async function pickers(): Promise<{ list: number; form: number; field: string }> {
	const list = await one<{ id: number }>("INSERT INTO lists (name, kind) VALUES ('Newsletter', 'list') RETURNING id");
	const form = await one<{ id: number }>("INSERT INTO forms (name, slug, status, spec, version) VALUES ('Contact us', 'tpl-contact', 'published', '{}', 1) RETURNING id");
	await db.prepare("INSERT INTO custom_fields (key, label, type, position) VALUES ('tpl_when', 'Meeting date', 'date', 99)").run();
	return { list: list.id, form: form.id, field: 'tpl_when' };
}

/** Non-default settings for a template: every setting given a value other than its default. */
async function nonDefault(t: AutomationTemplate, p: { list: number; form: number; field: string }): Promise<Record<string, unknown>> {
	const stage = await one<{ id: number }>("SELECT id FROM pipeline_stages WHERE name != 'Proposal' ORDER BY position LIMIT 1");
	const out: Record<string, unknown> = {};
	for (const s of t.settings) {
		if (s.type === 'days') out[s.key] = (s.default as number) + 1;
		else if (s.type === 'hours') out[s.key] = 6;
		else if (s.type === 'time') out[s.key] = '16:45';
		else if (s.type === 'choice') out[s.key] = s.options!.at(-1)!.value;
		else if (s.type === 'tag') out[s.key] = `Custom ${s.key}`;
		else if (s.type === 'group') out[s.key] = p.list;
		else if (s.type === 'form') out[s.key] = p.form;
		else if (s.type === 'stage') out[s.key] = stage.id;
		else if (s.type === 'date_field') out[s.key] = p.field;
		else if (s.type === 'user') out[s.key] = 1;
	}
	return out;
}

/** Choose the start of a draft whose start trigger was left empty (as a person would). */
async function chooseStart(aid: number, t: AutomationTemplate, p: { list: number; form: number }) {
	const s = t.settings.find((x) => x.trigger)!;
	const stage = await one<{ id: number }>('SELECT id FROM pipeline_stages ORDER BY position LIMIT 1');
	const [type, col, val] =
		s.type === 'group' ? ['list_added', 'trigger_list_id', p.list] : s.type === 'form' ? ['form_submitted', 'trigger_config', JSON.stringify({ form_id: p.form })] : ['pipeline_stage_entered', 'trigger_stage_id', stage.id];
	await db.prepare(`INSERT INTO automation_triggers (automation_id, position, trigger_type, ${col}) VALUES (?, 0, ?, ?)`).bind(aid, type, val).run();
	if (s.type === 'form') await db.prepare("UPDATE forms SET spec = json_set(spec, '$.settings.enroll', json('true')) WHERE id = ?").bind(p.form).run();
}

describe('the template files', () => {
	it('there are twelve, engagement lifecycle first, keys unique, settings well-formed', () => {
		expect(TEMPLATES).toHaveLength(12);
		expect(TEMPLATES[0].key).toBe('engagement-lifecycle');
		expect(new Set(TEMPLATES.map((t) => t.key)).size).toBe(12);
		expect(new Set(TEMPLATES.map((t) => t.order)).size).toBe(12);
		for (const t of TEMPLATES) {
			expect(t.name && t.summary && t.about, t.key).toBeTruthy();
			for (const s of t.settings) {
				expect(TEMPLATE_SETTING_TYPES as readonly string[], `${t.key}.${s.key}`).toContain(s.type);
				if (s.type === 'choice') expect(s.options!.map((o) => o.value), `${t.key}.${s.key}`).toContain(s.default);
				if (s.trigger) expect(s.if_empty?.to_finish, `${t.key}.${s.key}`).toMatch(/can't be switched on/);
			}
			expect(templateStepCount(t), t.key).toBeGreaterThan(1);
			expect(templateNeeds(t).length).toBeGreaterThan(0);
		}
		expect(templateByKey('nope')).toBeNull();
	});

	it('no webhook step, no outside address; refs exist; copy reads right without a first name; author notes use the one marker', () => {
		for (const t of TEMPLATES) {
			const spec = sampleSpec(t);
			const refs = new Set(walkSpec(spec.steps).map((x) => x.step.ref).filter(Boolean));
			const listed = [...t.to_finish.flatMap((f) => f.steps ?? []), ...t.settings.flatMap((s) => s.if_empty?.steps ?? [])];
			for (const r of listed) expect(refs.has(r), `${t.key}: ${r}`).toBe(true);
			for (const { step } of walkSpec(spec.steps)) {
				expect(step.action?.kind, t.key).not.toBe('webhook');
				if (step.action?.kind === 'notify') {
					expect(step.action.notify?.emails ?? [], t.key).toEqual([]);
					// A contact without a name: the team email names the address.
					expect(`${step.action.notify?.subject} ${step.action.notify?.body}`, t.key).not.toMatch(/first_name|last_name|\{\{name\}\}/);
					expect(step.action.notify?.subject, t.key).toContain('{{email}}');
				}
				if (step.type === 'email') {
					expect(step.body_md, t.key).toMatch(/^Hi \{\{first_name\}\},/);
					// "Hi there," reads right; a name in a subject or mid-sentence would not.
					expect(step.subject, t.key).not.toContain('{{');
					expect(step.body_md!.replace(/^Hi \{\{first_name\}\},/, ''), t.key).not.toContain('{{first_name');
					expect(step.body_md, t.key).not.toMatch(/your-link-here|\]\(your/);
				}
			}
		}
	});

	it('the words are true: forms name “Enrol in automations”, the lifecycle never promises every contact a tag, win-back promises nothing it does not do', () => {
		const all = JSON.stringify(TEMPLATES);
		expect(all).not.toMatch(/Start automations/);
		expect(all).not.toMatch(/every contact always holds/i);
		for (const t of TEMPLATES.filter((x) => JSON.stringify(x.spec).includes('form_submitted'))) {
			expect(`${t.about} ${JSON.stringify(t.to_finish)} ${JSON.stringify(t.after_on ?? [])}`, t.key).toContain('“Enrol in automations”');
		}
		const life = templateByKey('engagement-lifecycle')!;
		expect(life.about).toContain('every subscribed contact who has done something or been added since you switched this on');
		expect(JSON.stringify(life.after_on)).toMatch(/Apple Mail/);
		expect(JSON.stringify(life.after_on)).toMatch(/get a tag only when they next do something, or when you enroll them/);
		const win = JSON.stringify(templateByKey('win-back'));
		expect(win).not.toMatch(/Open this email and you'll keep getting them|We'll stop emailing soon|open or click this one|open this email/i);
		expect(win).toMatch(/click the link below or reply/);
		const onboarding = JSON.stringify(templateByKey('client-onboarding'));
		expect(onboarding).not.toMatch(/every week/);
		const inquiry = JSON.stringify(templateByKey('inquiry-follow-up'));
		expect(inquiry).toContain('We got your message and wanted to make sure you have what you need');
		expect(inquiry).not.toMatch(/Did our answer reach you|our reply reached you/);
	});

	it('an unknown placeholder or setting is refused', () => {
		const t = { ...templateByKey('engagement-lifecycle')!, spec: { name: 'x', steps: [{ type: 'end', wait_seconds: { $nope: 'a' } }] } };
		expect(() => resolveTemplateSpec(t, {}, {})).toThrow(/unknown placeholder/);
		const u = { ...t, spec: { name: 'x', steps: [{ type: 'end', wait_seconds: { $seconds: 'missing' } }] } };
		expect(() => resolveTemplateSpec(u, {}, {})).toThrow(/unknown setting/);
	});

	it('the restart window in words is the automation’s real one', () => {
		const life = templateByKey('engagement-lifecycle')!;
		expect(reentryText(life)).toContain('at most once every 1 day');
		expect(reentryText(life, { restart_hours: 6 })).toContain('at most once every 6 hours');
		expect(reentryText(life)).not.toMatch(/once an hour/);
	});
});

describe('creating a draft from each template', () => {
	it('with default settings: a draft; activation blocked until the “to finish” items are done; then it passes', async () => {
		const p = await pickers();
		for (const t of TEMPLATES) {
			const r = await createDraftFromTemplate(db, t.key, {}, actor, { defaultFrom: FROM, userId: 1 });
			expect(r.ok, `${t.key}: ${r.ok ? '' : r.error}`).toBe(true);
			if (!r.ok) continue;
			const aid = r.data.automation_id;
			expect((await one<{ status: string }>('SELECT status FROM automations WHERE id = ?', aid)).status).toBe('draft');
			const spec = await readSpec(db, aid);
			expect(spec.ok && (await validateSpec(db, spec.data, { defaultFrom: FROM })), t.key).toEqual([]);
			const unfinished = await unfinishedIds(aid);
			expect(unfinished.length, t.key).toBe(r.data.unfinished_steps);
			const startLeft = t.settings.some((s) => s.trigger) && !(await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_triggers WHERE automation_id = ?', aid)).n;
			const problems = await activationProblems(db, aid);
			if (unfinished.length || startLeft) expect(problems.length, t.key).toBeGreaterThan(0);
			else expect(problems, t.key).toEqual([]);
			await finishDraft(db, aid, actor);
			if (startLeft) {
				// Still blocked: the start was left to choose.
				const left = await activationProblems(db, aid);
				expect(left.map((x) => x.message).join(' '), t.key).toMatch(/Choose/);
				await chooseStart(aid, t, p);
			}
			expect(await activationProblems(db, aid), t.key).toEqual([]);
		}
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_enrollments')).n).toBe(0);
	});

	it('with non-default settings: each one is used, and it passes once finished', async () => {
		const p = await pickers();
		for (const t of TEMPLATES) {
			const settings = await nonDefault(t, p);
			const r = await createDraftFromTemplate(db, t.key, settings, actor, { defaultFrom: FROM, userId: 1 });
			expect(r.ok, `${t.key}: ${r.ok ? '' : r.error}`).toBe(true);
			if (!r.ok) continue;
			const aid = r.data.automation_id;
			const read = await readSpec(db, aid);
			const stored = JSON.stringify(read.ok ? read.data : null);
			for (const s of t.settings.filter((x) => x.type === 'tag')) {
				// Every custom tag name the flow names is used (a trigger tag is by id: check the tag exists).
				expect((await one<{ n: number }>("SELECT COUNT(*) AS n FROM lists WHERE kind = 'tag' AND name = ?", `Custom ${s.key}`)).n + (stored.includes(`Custom ${s.key}`) ? 1 : 0), `${t.key}.${s.key}`).toBeGreaterThan(0);
			}
			if (t.settings.some((s) => s.type === 'time')) expect(stored, t.key).toContain('"time":"16:45"');
			if (t.settings.some((s) => s.type === 'date_field')) expect(stored, t.key).toContain('tpl_when');
			const row = await one<{ template_key: string; template_settings: string }>('SELECT template_key, template_settings FROM automations WHERE id = ?', aid);
			expect(row.template_key).toBe(t.key);
			expect(JSON.parse(row.template_settings)).toMatchObject(settings);
			// Blocked exactly while something is unfinished.
			expect((await activationProblems(db, aid)).length > 0, t.key).toBe((await unfinishedIds(aid)).length > 0);
			await finishDraft(db, aid, actor);
			expect(await activationProblems(db, aid), t.key).toEqual([]);
		}
		const life = await one<{ w: number }>("SELECT restart_window_seconds AS w FROM automations WHERE template_key = 'engagement-lifecycle'");
		expect(life.w).toBe(6 * 3600);
	});

	it('steps that wait for the operator are created unfinished in their own insert (no ready draft, even for a moment)', async () => {
		const spec = { name: 'Two emails', triggers: [], steps: [{ type: 'email' as const, subject: 'A', body_md: 'x' }, { type: 'tag' as const, tag_add: ['t812'] }] };
		const r = await createFromSpec(db, spec, actor, { defaultFrom: FROM, unfinished: (s) => s.type === 'email' });
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		const rows = (await db.prepare('SELECT type, ready FROM automation_steps WHERE automation_id = ? ORDER BY position').bind(r.data.automation_id).all<{ type: string; ready: number }>()).results;
		expect(rows).toEqual([
			{ type: 'email', ready: 0 },
			{ type: 'tag', ready: 1 }
		]);
	});
});

describe('settings, tags and what is left to finish', () => {
	it('tags are created when missing, reused when they exist (any case), and the result says which', async () => {
		await db.prepare("INSERT INTO lists (name, kind) VALUES ('engaged', 'tag')").run();
		const r = await createDraftFromTemplate(db, 'engagement-lifecycle', { stale_days: 14 }, actor, { defaultFrom: FROM, userId: 1 });
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.data.created_tags).toEqual(['Stale', 'Disengaged']);
		expect(r.data.unfinished_steps).toBe(0);
		expect((await one<{ n: number }>("SELECT COUNT(*) AS n FROM lists WHERE kind = 'tag' AND name = 'Engaged' COLLATE NOCASE")).n).toBe(1);
		const spec = await readSpec(db, r.data.automation_id);
		expect(spec.ok && spec.data.reentry).toBe('restart');
		expect(spec.ok && (spec.data.triggers ?? [spec.data.trigger]).length).toBe(6);
		expect(spec.ok && spec.data.steps[1].wait).toMatchObject({ mode: 'delay', seconds: 14 * 86400 });
		expect(r.data.to_finish.join(' ')).toContain('“Enrol in automations”');
		expect(await activationProblems(db, r.data.automation_id)).toEqual([]);
	});

	it('settings: unknown keys and wrong types are refused, never coerced; null or "" mean choose later; "me" is the caller, nobody for a key', async () => {
		const inst = await templateInstall(db);
		const life = templateByKey('engagement-lifecycle')!;
		expect(parseTemplateValues(life, { stale_dayz: 3 }, inst, 1)).toMatchObject({ ok: false, setting: 'stale_dayz', error: expect.stringContaining('Unknown setting “stale_dayz”') });
		for (const bad of [{ stale_days: '30' }, { stale_days: 7.5 }, { stale_days: 0 }, { stale_days: 400 }, { restart_hours: 200 }, { engaged_tag: 5 }, { engaged_tag: 'x'.repeat(61) }, { new_contacts: 'nobody' }]) {
			expect(parseTemplateValues(life, bad, inst, 1), JSON.stringify(bad)).toMatchObject({ ok: false });
		}
		// The gallery's form posts text: digits are numbers there.
		expect(parseTemplateValues(life, { stale_days: '30' }, inst, 1, { form: true })).toMatchObject({ ok: true, values: { stale_days: 30 } });
		const welcome = templateByKey('welcome-series')!;
		expect(parseTemplateValues(welcome, { group: null }, inst, 1)).toMatchObject({ ok: true, values: { group: null } });
		expect(parseTemplateValues(welcome, { group: '' }, inst, 1)).toMatchObject({ ok: true, values: { group: null } });
		expect(parseTemplateValues(welcome, { group: '5' }, inst, 1)).toMatchObject({ ok: false });
		const inquiry = templateByKey('inquiry-follow-up')!;
		expect(parseTemplateValues(inquiry, { notify_user: 'me' }, inst, 1)).toMatchObject({ ok: true, values: { notify_user: 1 } });
		expect(parseTemplateValues(inquiry, { notify_user: 'me' }, inst, null)).toMatchObject({ ok: true, values: { notify_user: null } });
		expect(parseTemplateValues(inquiry, {}, inst, null)).toMatchObject({ ok: true, values: { notify_user: null } });
		const event = templateByKey('event-webinar')!;
		expect(parseTemplateValues(event, { start_time: '25:00' }, inst, 1)).toMatchObject({ ok: false, setting: 'start_time' });
		// For an API key "me" is nobody: listed to finish and the notify step unfinished.
		const r = await createDraftFromTemplate(db, 'inquiry-follow-up', { notify_user: 'me' }, actor, { defaultFrom: FROM, userId: null });
		expect(r.ok ? '' : r.error).toBe('');
		if (!r.ok) return;
		expect(r.data.to_finish.some((l) => /Choose who gets the new inquiry email/.test(l))).toBe(true);
		expect((await one<{ ready: number }>("SELECT ready FROM automation_steps WHERE automation_id = ? AND action_kind = 'notify'", r.data.automation_id)).ready).toBe(0);
	});

	it('a bad setting is refused and nothing is created', async () => {
		for (const bad of [{ stale_days: 0 }, { stale_days: 'soon' }, { stale_days: 400 }, { engaged_tag: 'x'.repeat(61) }, { nope: 1 }]) {
			const r = await createDraftFromTemplate(db, 'engagement-lifecycle', bad, actor, { defaultFrom: FROM });
			expect(r).toMatchObject({ ok: false, status: 400 });
		}
		expect(await createDraftFromTemplate(db, 'nope', {}, actor)).toMatchObject({ ok: false, status: 404 });
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automations')).n).toBe(0);
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM lists')).n).toBe(0);
	});

	it('an empty start setting: no trigger, listed to finish, and activation is refused with that message until a start is chosen', async () => {
		const p = await pickers();
		for (const key of ['welcome-series', 'lead-magnet', 'inquiry-follow-up']) {
			const r = await createDraftFromTemplate(db, key, {}, actor, { defaultFrom: FROM, userId: 1 });
			expect(r.ok).toBe(true);
			if (!r.ok) continue;
			const aid = r.data.automation_id;
			expect(r.data.to_finish[0]).toMatch(/Choose (what starts it|the form that starts it)/);
			expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_triggers WHERE automation_id = ?', aid)).n).toBe(0);
			await finishDraft(db, aid, actor);
			const problems = await activationProblems(db, aid);
			expect(problems).toHaveLength(1);
			expect(problems[0].message).toBe(r.data.to_finish[0]);
			await chooseStart(aid, templateByKey(key)!, p);
			expect(await activationProblems(db, aid)).toEqual([]);
		}
	});

	it('the date templates use a “Call date” / “Event date” field, created when missing', async () => {
		const r = await createDraftFromTemplate(db, 'call-booked', {}, actor, { defaultFrom: FROM, userId: 1 });
		expect(r.ok && r.data.created_fields).toEqual(['Call date']);
		expect(r.ok && r.data.created_tags).toEqual(['Call booked', 'No-show']);
		const again = await createDraftFromTemplate(db, 'call-booked', {}, actor, { defaultFrom: FROM, userId: 1 });
		expect(again.ok && again.data.created_fields).toEqual([]);
		const ev = await createDraftFromTemplate(db, 'event-webinar', {}, actor, { defaultFrom: FROM, userId: 1 });
		expect(ev.ok && ev.data.to_finish.join(' ')).toMatch(/The start time 10:00 is in your workspace timezone, \S+/);
	});

	it('the proposal stage defaults to the stage named Proposal; check-ins only on weekdays', async () => {
		const stage = await one<{ id: number }>("SELECT id FROM pipeline_stages WHERE name = 'Proposal' COLLATE NOCASE");
		const r = await createDraftFromTemplate(db, 'proposal-follow-up', {}, actor, { defaultFrom: FROM, userId: 1 });
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		const t = await one<{ trigger_type: string; trigger_stage_id: number }>('SELECT trigger_type, trigger_stage_id FROM automation_triggers WHERE automation_id = ?', r.data.automation_id);
		expect(t).toEqual({ trigger_type: 'pipeline_stage_entered', trigger_stage_id: stage.id });
		const branches = (await db.prepare("SELECT weekday_only FROM automation_steps WHERE automation_id = ? AND type = 'branch'").bind(r.data.automation_id).all<{ weekday_only: number }>()).results;
		expect(branches.map((b) => b.weekday_only)).toEqual([1, 1]);
	});

	it('notify: a team member without a verified address is listed to finish and the step is unfinished', async () => {
		const member = (await one<{ id: number }>("INSERT INTO users (github_login, role) VALUES ('tpl-member', 'member') RETURNING id")).id;
		const r = await createDraftFromTemplate(db, 'inquiry-follow-up', { notify_user: member }, actor, { defaultFrom: FROM, userId: 1 });
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.data.to_finish.some((l) => /no verified email address/.test(l))).toBe(true);
		const notify = await one<{ ready: number }>("SELECT ready FROM automation_steps WHERE automation_id = ? AND action_kind = 'notify'", r.data.automation_id);
		expect(notify.ready).toBe(0);
	});

	it('emails need a sender: without a Default From nothing is created', async () => {
		expect(await createDraftFromTemplate(db, 'welcome-series', {}, actor, { defaultFrom: '' })).toMatchObject({ ok: false, status: 409 });
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automations')).n).toBe(0);
	});
});

describe('templates built to sit beside the lifecycle', () => {
	it('win-back, re-engage and list clean-up pre-fill their tags from the lifecycle; no lifecycle = a warning', async () => {
		const lone = await createDraftFromTemplate(db, 'win-back', {}, actor, { defaultFrom: FROM, userId: 1 });
		expect(lone.ok && lone.data.warnings).toEqual([`“Disengaged”: ${NO_ADDER_WARNING}`]);
		expect(lone.ok && lone.data.to_finish).toContain(`“Disengaged”: ${NO_ADDER_WARNING}`);
		expect(lone.ok && lone.data.to_finish.join(' ')).toMatch(/Leave “Win-back: no answer” out of your sends/);
		await createDraftFromTemplate(db, 'engagement-lifecycle', { engaged_tag: 'Warm', stale_tag: 'Cooling', disengaged_tag: 'Cold' }, actor, { defaultFrom: FROM, userId: 1 });
		const inst = await templateInstall(db);
		for (const [key, setting, want] of [
			['win-back', 'disengaged_tag', 'Cold'],
			['re-engage-stale', 'stale_tag', 'Cooling'],
			['list-cleanup', 'engaged_tag', 'Warm'],
			['list-cleanup', 'stale_tag', 'Cooling'],
			['list-cleanup', 'disengaged_tag', 'Cold']
		]) {
			const plan = await planFromTemplate(db, key, {}, { userId: 1, install: inst });
			expect(plan.ok && plan.plan.values[setting], `${key}.${setting}`).toBe(want);
			expect(plan.ok && plan.plan.warnings, key).toEqual([]);
		}
		// The lifecycle's "also remove when they come back" is pre-filled from a win-back's stop tag.
		await createDraftFromTemplate(db, 'win-back', { stop_tag: 'Sunset' }, actor, { defaultFrom: FROM, userId: 1 });
		const plan = await planFromTemplate(db, 'engagement-lifecycle', {}, { userId: 1 });
		expect(plan.ok && plan.plan.values.comeback_tag).toBe('Sunset');
		expect(plan.ok && plan.plan.outline.join('\n')).toMatch(/Sunset/);
		// Empty by default when there is no win-back.
		await db.prepare("UPDATE automations SET template_key = NULL WHERE template_key = 'win-back'").run();
		const plain = await planFromTemplate(db, 'engagement-lifecycle', {}, { userId: 1 });
		expect(plain.ok && plain.plan.values.comeback_tag).toBe('');
	});
});

describe('the starter-text check', () => {
	it('activation names the email step that still holds a [[EDIT ME: …]] note; the engine never sends it; the pre-send check blocks it', async () => {
		const r = await createDraftFromTemplate(db, 'lead-magnet', { form: null }, actor, { defaultFrom: FROM, userId: 1 });
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		const aid = r.data.automation_id;
		const deliver = await one<{ id: number; body_md: string }>("SELECT id, body_md FROM automation_steps WHERE automation_id = ? AND subject = 'Your download is ready'", aid);
		expect(findEditMarker(deliver.body_md)).toBe('[[EDIT ME: the link to your download]]');
		// Marked ready by hand: activation still refuses it, naming the step.
		await db.prepare('UPDATE automation_steps SET ready = 1 WHERE automation_id = ?').bind(aid).run();
		const problems = await activationProblems(db, aid);
		const marked = problems.find((p) => p.step_id === deliver.id);
		expect(marked?.message).toMatch(/^1\. Your download is ready: It still has starter text to replace: \[\[EDIT ME: the link to your download\]\]/);
		// The engine holds a pass at it and sends nothing.
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();
		const cid = (await one<{ id: number }>("INSERT INTO contacts (email, subscribed) VALUES ('marker@example.test', 1) RETURNING id")).id;
		await db
			.prepare("INSERT INTO automation_enrollments (automation_id, contact_id, current_step_id, status, next_run_at) VALUES (?, ?, ?, 'active', datetime('now'))")
			.bind(aid, cid, deliver.id)
			.run();
		await tick(db, { token: 'x', secret: 's', baseUrl: 'https://app.test', stream: 'broadcast', envFrom: FROM }, { now: new Date() });
		expect(spies.sendBatch).not.toHaveBeenCalled();
		expect((await one<{ last_error: string }>('SELECT last_error FROM automation_enrollments WHERE contact_id = ?', cid)).last_error).toBeTruthy();
		// Compose's pre-send checks block it too.
		const checks = contentChecks({ subject: 'Hi', preheader: 'x', html: '<p>[[EDIT ME: your link]]</p>', contentText: '[[EDIT ME: your link]]', mailingAddress: null });
		expect(checks.find((c) => c.id === 'content.edit_marker')).toMatchObject({ level: 'block' });
		expect(contentChecks({ subject: 'Hi', preheader: 'x', html: '<p>Hello</p>', contentText: 'Hello', mailingAddress: null }).find((c) => c.id === 'content.edit_marker')).toBeUndefined();
	});
});

describe('the gallery, the API, MCP and the assistant', () => {
	function pageEvent(path: string, params: Record<string, string>, fields?: Record<string, string>) {
		const url = new URL(`https://app.test${path}`);
		const fd = new FormData();
		for (const [k, v] of Object.entries(fields ?? {})) fd.set(k, v);
		return {
			url,
			params,
			platform: { env: { ...(env as object), POSTMARK_FROM: FROM } },
			locals: { user: { id: 1, role: 'admin' } },
			request: new Request(url, { method: 'POST', body: fd })
		} as any;
	}

	it('the gallery lists twelve cards; a template page shows its flow, needs, after-on notes and to-finish; Use creates a draft', async () => {
		const gallery = (await galleryLoad({} as any)) as any;
		expect(gallery.templates).toHaveLength(12);
		expect(gallery.templates[0]).toMatchObject({ key: 'engagement-lifecycle', steps: 6 });
		const page = (await templateLoad(pageEvent('/automations/templates/engagement-lifecycle', { key: 'engagement-lifecycle' }))) as any;
		expect(page.startsWhen).toHaveLength(6);
		expect(page.outline.join('\n')).toMatch(/Add tag “Engaged”/);
		expect(page.reentry).toContain('at most once every 1 day');
		expect(page.template.afterOn.join(' ')).toMatch(/Apple Mail/);
		expect(page.toFinish.join(' ')).toContain('“Enrol in automations”');
		expect(page.needs.map((n: { text: string }) => n.text)).toContain('The tag “Stale”');
		const r = (await templateActions.use(pageEvent('/automations/templates/engagement-lifecycle', { key: 'engagement-lifecycle' }, { name: 'My lifecycle', s_stale_days: '20' }))) as any;
		expect(r.created).toMatchObject({ name: 'My lifecycle', created_tags: ['Engaged', 'Stale', 'Disengaged'] });
		expect((await one<{ status: string }>('SELECT status FROM automations WHERE id = ?', r.created.automation_id)).status).toBe('draft');
		const bad = (await templateActions.use(pageEvent('/automations/templates/engagement-lifecycle', { key: 'engagement-lifecycle' }, { s_stale_days: '0' }))) as any;
		expect(bad.status).toBe(400);
		await expect(templateLoad(pageEvent('/automations/templates/nope', { key: 'nope' }))).rejects.toMatchObject({ status: 404 });
		// The win-back page warns while no automation adds its tag.
		const win = (await templateLoad(pageEvent('/automations/templates/win-back', { key: 'win-back' }))) as any;
		expect(win.addedTags).toContain('disengaged');
		expect(win.noAdderWarning).toBe(NO_ADDER_WARNING);
	});

	it('Data API: draft keys get the template only; read keys also the choices; read_write keys also the team members', async () => {
		await pickers();
		const read = await makeKey('read');
		const draft = await makeKey('automations:draft');
		const rw = await makeKey('read_write');
		const list = await listGET(apiEvent('/api/v1/automation-templates', null, read, {}, 'GET'));
		expect(list.status).toBe(200);
		expect(((await list.json()) as any).data).toHaveLength(12);
		const get = async (token: string) => ((await (await oneGET(apiEvent('/api/v1/automation-templates/inquiry-follow-up', null, token, { key: 'inquiry-follow-up' }, 'GET'))).json()) as any).data;
		const asDraft = await get(draft);
		expect(asDraft.key).toBe('inquiry-follow-up');
		expect(asDraft.settings.every((s: Record<string, unknown>) => !('choices' in s))).toBe(true);
		expect(JSON.stringify(asDraft)).not.toMatch(/Contact us|Newsletter|admin@ourco/);
		const asRead = await get(read);
		expect(asRead.settings.find((s: { key: string }) => s.key === 'form').choices.map((c: { label: string }) => c.label)).toContain('Contact us');
		expect(asRead.settings.find((s: { key: string }) => s.key === 'notify_user').choices).toBeUndefined();
		expect(asRead.settings.find((s: { key: string }) => s.key === 'notify_user').default).toBe('me');
		const asRw = await get(rw);
		expect(asRw.settings.find((s: { key: string }) => s.key === 'notify_user').choices.length).toBeGreaterThan(0);
		expect((await oneGET(apiEvent('/api/v1/automation-templates/nope', null, read, { key: 'nope' }, 'GET'))).status).toBe(404);
		// Create: draft keys and read_write; a read key may not; unknown fields and settings refused.
		expect((await onePOST(apiEvent('/api/v1/automation-templates/list-cleanup', {}, read, { key: 'list-cleanup' }))).status).toBe(403);
		expect((await onePOST(apiEvent('/api/v1/automation-templates/list-cleanup', { status: 'active' }, draft, { key: 'list-cleanup' }))).status).toBe(400);
		const unknown = await onePOST(apiEvent('/api/v1/automation-templates/list-cleanup', { settings: { stoped_tag: 'x' } }, draft, { key: 'list-cleanup' }));
		expect(unknown.status).toBe(400);
		expect(((await unknown.json()) as any).error).toContain('stoped_tag');
		const wrongType = await onePOST(apiEvent('/api/v1/automation-templates/engagement-lifecycle', { settings: { stale_days: '30' } }, draft, { key: 'engagement-lifecycle' }));
		expect(wrongType.status).toBe(400);
		const res = await onePOST(apiEvent('/api/v1/automation-templates/list-cleanup', { settings: { stopped_tag: 'No mail', engaged_tag: null }, name: 'Clean' }, draft, { key: 'list-cleanup' }));
		expect(res.status).toBe(201);
		const body = (await res.json()) as any;
		expect(body.data).toMatchObject({ name: 'Clean', status: 'draft', created_tags: ['No mail'], to_finish: [] });
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_enrollments')).n).toBe(0);
	});

	it('MCP: list (and one in full, by the key’s scope) for read and draft keys, create for draft keys', async () => {
		await pickers();
		const draft = await makeKey('automations:draft');
		const read = await makeKey('read');
		const listTool = MCP_TOOLS.find((t) => t.name === 'list_automation_templates')!;
		const createTool = MCP_TOOLS.find((t) => t.name === 'create_automation_from_template')!;
		expect(toolsForScope('read')).toContain('list_automation_templates');
		expect(toolsForScope('automations:draft')).toEqual(expect.arrayContaining(['list_automation_templates', 'create_automation_from_template']));
		expect(toolsForScope('read')).not.toContain('create_automation_from_template');
		const event = apiEvent('/mcp', null, draft, {}, 'POST');
		expect(((await listTool.run({ event, args: {} })) as unknown[]).length).toBe(12);
		const detailDraft = (await listTool.run({ event, args: { key: 'lead-magnet' } })) as any;
		expect(detailDraft.settings[0].choices).toBeUndefined();
		const detailRead = (await listTool.run({ event: apiEvent('/mcp', null, read, {}, 'POST'), args: { key: 'lead-magnet' } })) as any;
		expect(detailRead.settings[0].choices.map((c: { label: string }) => c.label)).toContain('Contact us');
		const made = (await createTool.run({ event, args: { key: 'engagement-lifecycle', settings: { stale_days: 7 } } })) as any;
		expect(made).toMatchObject({ status: 'draft', created_tags: ['Engaged', 'Stale', 'Disengaged'] });
	});

	it('the assistant: the read tool lists them; the card shows exactly what Approve creates (non-default settings); Undo removes it', async () => {
		const p = await pickers();
		const member = (await one<{ id: number }>("INSERT INTO users (github_login, name, role, email, email_verified_at) VALUES ('tpl-sam', 'Sam Lee', 'member', 'sam@ourco.example', datetime('now')) RETURNING id")).id;
		const ctx: ToolContext = {
			db,
			user: { id: 1, github_login: 'ourco-admin', role: 'admin', name: null, avatar_url: null } as any,
			baseUrl: 'https://app.test',
			now: new Date(),
			envFrom: FROM,
			threadId: await createThread(db, 1, 'claude-sonnet-5-5', 'medium', 'tpl')
		};
		const listed = await runTool(ctx, 'list_automation_templates', {}, TOOLS, 'tu_l');
		expect(listed.ok).toBe(true);
		expect(JSON.parse(listed.content).templates).toHaveLength(12);
		const detail = await runTool(ctx, 'list_automation_templates', { key: 'inquiry-follow-up' }, TOOLS, 'tu_d');
		expect(JSON.parse(detail.content).settings.find((s: { key: string }) => s.key === 'notify_user').choices.length).toBeGreaterThan(0);

		const input = { key: 'inquiry-follow-up', name: 'Sales inquiries', settings: { form: p.form, notify_user: member } };
		const r = await runTool(ctx, 'create_automation_from_template', input, TOOLS, 'tu_c');
		expect(r.pending).toBe(true);
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automations')).n).toBe(0);
		const row = await actionForUser(db, r.action!.id, 1);
		const card = JSON.stringify(row);
		for (const want of ['Sales inquiries', 'New inquiry follow-up', 'The inquiry form: form “Contact us”', 'Who to notify: Sam Lee', 'They submit form “Contact us”']) expect(card, want).toContain(want);
		expect(card).not.toContain('the form you choose');
		expect(card).toContain('Re-entry: Every time, after they finish.');
		const done = await resolvePending(ctx, row!, 'approve', toolByName(row!.tool) as WriteTool);
		expect(done).toMatchObject({ ok: true });
		const a = await one<{ id: number; status: string; name: string }>('SELECT id, status, name FROM automations');
		expect(a).toMatchObject({ status: 'draft', name: 'Sales inquiries' });
		// Every step line on the card is the created draft's own outline.
		const spec = await readSpec(db, a.id);
		const created = spec.ok ? (await outlineLines(db, { ...spec.data, triggers: [] })).slice(1).map((l) => l.trimEnd()) : [];
		for (const line of created) expect(card, line).toContain(JSON.stringify(line).slice(1, -1));
		expect((await one<{ trigger_config: string }>('SELECT trigger_config FROM automation_triggers WHERE automation_id = ?', a.id)).trigger_config).toContain(`"form_id":${p.form}`);
		expect((await one<{ action_config: string }>("SELECT action_config FROM automation_steps WHERE automation_id = ? AND action_kind = 'notify'", a.id)).action_config).toContain(`[${member}]`);
		await undoAction(ctx, (await actionForUser(db, r.action!.id, 1))!, toolByName('create_automation_from_template') as WriteTool);
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automations')).n).toBe(0);
		await db.prepare('DELETE FROM users WHERE id = ?').bind(member).run();
	});

	it('the assistant refuses a wrong setting on the card, before anything is created', async () => {
		const ctx: ToolContext = { db, user: { id: 1, github_login: 'ourco-admin', role: 'admin', name: null, avatar_url: null } as any, baseUrl: 'https://app.test', now: new Date(), envFrom: FROM, threadId: await createThread(db, 1, 'claude-sonnet-5-5', 'medium', 'tpl2') };
		const r = await runTool(ctx, 'create_automation_from_template', { key: 'engagement-lifecycle', settings: { stale_days: '30' } }, TOOLS, 'tu_x');
		expect(r.ok).toBe(false);
		expect(r.content).toMatch(/whole number of days/);
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automations')).n).toBe(0);
	});
});

async function makeKey(scope: ApiScope): Promise<string> {
	const k = await generateApiKey();
	await db.prepare('INSERT INTO api_keys (label, token_hash, token_prefix, token_last4, scope) VALUES (?, ?, ?, ?, ?)').bind(`tpl ${scope}`, k.tokenHash, k.prefix, k.last4, scope).run();
	return k.token;
}
function apiEvent(path: string, body: unknown, token: string, params: Record<string, string>, method = 'POST') {
	const url = new URL(`https://app.test${path}`);
	const headers: Record<string, string> = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
	return {
		request: new Request(url, { method, headers, ...(method === 'GET' || body === null ? {} : { body: JSON.stringify(body) }) }),
		platform: { env: { ...(env as object), POSTMARK_FROM: FROM } },
		url,
		params,
		locals: {}
	} as any;
}

describe('second review (#812)', () => {
	const cfg = { token: 'x', secret: 's', baseUrl: 'https://app.test', stream: 'broadcast', envFrom: FROM };
	const NOW = Date.parse('2030-06-03T10:00:00Z');
	const at = (h: number) => new Date(NOW + h * 3600_000);

	it('the lifecycle’s repeat window must be shorter than N and M; left out, it is capped at the shortest minus an hour', async () => {
		const inst = await templateInstall(db);
		const life = templateByKey('engagement-lifecycle')!;
		const refused = parseTemplateValues(life, { stale_days: 1, restart_hours: 24 }, inst, 1);
		expect(refused).toMatchObject({ ok: false, setting: 'restart_hours' });
		expect(!refused.ok && refused.error).toMatch(/shorter than the shortest wait, 1 day \(24 hours\)\. Choose at most 23 hours/);
		expect(parseTemplateValues(life, { stale_days: 1 }, inst, 1)).toMatchObject({ ok: true, values: { restart_hours: 23 } });
		expect(parseTemplateValues(life, { disengaged_days: 2, restart_hours: 47 }, inst, 1)).toMatchObject({ ok: true });
		expect(parseTemplateValues(life, { disengaged_days: 2, restart_hours: 48 }, inst, 1)).toMatchObject({ ok: false });
		expect(parseTemplateValues(life, {}, inst, 1)).toMatchObject({ ok: true, values: { restart_hours: 24 } });
		// The API refuses it too.
		const draft = await makeKey('automations:draft');
		const res = await onePOST(apiEvent('/api/v1/automation-templates/engagement-lifecycle', { settings: { stale_days: 1, restart_hours: 24 } }, draft, { key: 'engagement-lifecycle' }));
		expect(res.status).toBe(400);
	});

	it('a team member left to choose: the notify step is created unfinished with no one in it; saving it unchanged is refused', async () => {
		const r = await createDraftFromTemplate(db, 'inquiry-follow-up', {}, actor, { defaultFrom: FROM, userId: null });
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		const step = await one<{ id: number; ready: number; action_config: string }>("SELECT id, ready, action_config FROM automation_steps WHERE automation_id = ? AND action_kind = 'notify'", r.data.automation_id);
		expect(step.ready).toBe(0);
		expect(JSON.parse(step.action_config).user_ids).toEqual([]);
		const plan = await planFromTemplate(db, 'inquiry-follow-up', {}, { userId: null });
		expect(plan.ok && plan.plan.outline.join('\n')).toContain('Notify the person you choose');
		const spec = await readSpec(db, r.data.automation_id);
		const fields = spec.ok ? spec.data.steps[0] : null;
		const { updateStep } = await import('../src/lib/server/automation-write');
		const saved = await updateStep(db, r.data.automation_id, { step_id: step.id, fields: { action: fields!.action } }, actor);
		expect(saved).toMatchObject({ ok: false, error: expect.stringMatching(/^Choose who to notify/) });
	});

	it('the template, its settings and its exit goal are stored with the draft', async () => {
		const r = await createDraftFromTemplate(db, 'call-booked', {}, actor, { defaultFrom: FROM, userId: 1 });
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		const row = await one<{ template_key: string; template_settings: string; exit_rules: string }>('SELECT template_key, template_settings, exit_rules FROM automations WHERE id = ?', r.data.automation_id);
		expect(row.template_key).toBe('call-booked');
		const tagId = (await one<{ id: number }>("SELECT id FROM lists WHERE kind = 'tag' AND name = 'Call booked'")).id;
		expect(JSON.parse(row.exit_rules)).toEqual([{ kind: 'no_tag', tag: 'Call booked', tag_id: tagId }]);
		const plan = await planFromTemplate(db, 'event-webinar', {}, { userId: 1 });
		expect(plan.ok && plan.plan.exit_goals).toEqual(['Tag “Event registered” is removed (they no longer have it)']);
	});

	it('an EDIT ME note is found in the rendered text: split by bold, with a non-breaking space, in any case', async () => {
		const md = 'Hi {{first_name}},\n\nRead it: [[**EDIT** me: your link]]';
		const spec = { name: 'Marked', triggers: [], steps: [{ type: 'email' as const, subject: 'Hello', body_md: md }] };
		const made = await createFromSpec(db, spec, actor, { defaultFrom: FROM });
		expect(made.ok).toBe(true);
		if (!made.ok) return;
		const aid = made.data.automation_id;
		const problems = await activationProblems(db, aid);
		expect(problems.map((p) => p.message).join(' ')).toMatch(/starter text to replace: \[\[EDIT me: your link\]\]/);
		// The pre-send check reads the rendered HTML the same way.
		const html = '<p>Read it: [[<strong>EDIT</strong>&nbsp;Me: <a href="#">your link</a>]]</p>';
		expect(contentChecks({ subject: 'Hi', preheader: 'x', html, contentText: 'Read it', mailingAddress: null }).find((c) => c.id === 'content.edit_marker')).toMatchObject({ level: 'block' });

		// The engine holds the contact with its own reason and one timeline line, then fails the pass after 24 hours.
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();
		const step = await one<{ id: number }>('SELECT id FROM automation_steps WHERE automation_id = ?', aid);
		const cid = (await one<{ id: number }>("INSERT INTO contacts (email, subscribed) VALUES ('held812@example.test', 1) RETURNING id")).id;
		await db.prepare("INSERT INTO automation_enrollments (automation_id, contact_id, current_step_id, status, next_run_at) VALUES (?, ?, ?, 'active', datetime('now'))").bind(aid, cid, step.id).run();
		for (const h of [0, 1, 2]) await tick(db, cfg, { now: at(h) });
		expect(spies.sendBatch).not.toHaveBeenCalled();
		const pass = await one<{ id: number; status: string; last_error: string }>('SELECT id, status, last_error FROM automation_enrollments WHERE contact_id = ?', cid);
		expect(pass).toMatchObject({ status: 'active', last_error: 'An email still has an EDIT ME note' });
		expect((await one<{ n: number }>("SELECT COUNT(*) AS n FROM automation_enrollment_events WHERE enrollment_id = ? AND kind = 'held' AND detail = 'An email still has an EDIT ME note'", pass.id)).n).toBe(1);
		await tick(db, cfg, { now: at(25) });
		expect(await one<{ status: string; last_error: string }>('SELECT status, last_error FROM automation_enrollments WHERE id = ?', pass.id)).toEqual({
			status: 'failed',
			last_error: 'An email still had an EDIT ME note after 24 hours'
		});
	});

	it('a “they reply” wait ignores an automatic reply and a reply from another address', async () => {
		const spec = {
			name: 'Reply wait',
			triggers: [],
			steps: [
				{ type: 'wait' as const, wait: { mode: 'event' as const, event: 'replied' as const, timeout_seconds: 86400 }, yes: [{ type: 'tag' as const, tag_add: ['did-reply'] }], no: [{ type: 'tag' as const, tag_add: ['no-reply'] }] }
			]
		};
		const made = await createFromSpec(db, spec, actor, { defaultFrom: FROM });
		expect(made.ok).toBe(true);
		if (!made.ok) return;
		const aid = made.data.automation_id;
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();
		const step = await one<{ id: number }>("SELECT id FROM automation_steps WHERE automation_id = ? AND type = 'wait'", aid);
		const add = async (email: string) => {
			const cid = (await one<{ id: number }>('INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id', email)).id;
			await db.prepare("INSERT INTO automation_enrollments (automation_id, contact_id, current_step_id, status, next_run_at) VALUES (?, ?, ?, 'active', datetime('now'))").bind(aid, cid, step.id).run();
			return cid;
		};
		const ooo = await add('ooo812@example.test');
		const other = await add('other812@example.test');
		const real = await add('real812@example.test');
		await tick(db, cfg, { now: at(0) });
		const reply = (cid: number, from: string, auto: number) =>
			db.prepare('INSERT INTO replies (contact_id, from_email, subject, text, auto_reply, received_at) VALUES (?, ?, ?, ?, ?, ?)').bind(cid, from, 'Re', 'x', auto, at(1).toISOString().slice(0, 19).replace('T', ' ')).run();
		await reply(ooo, 'ooo812@example.test', 1);
		await reply(other, 'someone812@example.test', 0);
		await reply(real, 'real812@example.test', 0);
		for (const h of [2, 3, 25, 26]) await tick(db, cfg, { now: at(h) });
		const tags = async (cid: number) =>
			(await db.prepare("SELECT l.name FROM list_members m JOIN lists l ON l.id = m.list_id WHERE m.contact_id = ? AND l.kind = 'tag'").bind(cid).all<{ name: string }>()).results.map((x) => x.name);
		expect(await tags(ooo)).toEqual(['no-reply']);
		expect(await tags(other)).toEqual(['no-reply']);
		expect(await tags(real)).toEqual(['did-reply']);
	});
});
