// #812: a draft automation from a template ($lib/automation-templates). Shared by the gallery page,
// the Data API, MCP and the assistant. It only creates a DRAFT through createFromSpec: it never
// activates anything, never enrolls anyone and imports no engine, enroll or send code
// (tests/ai-no-send.test.ts walks the assistant's imports through here).
//
// Steps: parse the settings (defaults filled in from this install), find or create the tags the
// template names (and a date field when none was chosen), fill the placeholders, then
// createFromSpec with the steps that still need the operator created unfinished (`ready = 0`), so
// activation is refused until each is opened and saved. The draft remembers which template and
// settings made it (pre-fills for the templates built to sit beside it; the activation check of a
// start left to choose).

import {
	EDIT_ME_TEXT,
	PICKER_TYPES,
	emailSteps,
	fillTemplateText,
	isEmptyValue,
	reentryText,
	resolveTemplateExitRules,
	resolveTemplateSpec,
	sampleValues,
	settingOptional,
	startsWhenLines,
	staticDefault,
	templateByKey,
	templateNeeds,
	templateStepCount,
	type AutomationTemplate,
	type TemplateSetting,
	type TemplateValues
} from '$lib/automation-templates';
import { TAG_MAX, walkSpec, type AutomationSpec, type StepSpec } from '$lib/automation-spec';
import { exitRuleText, normalizeExitRules, parseHHMM } from '$lib/automation-flow';
import { stepTagChanges } from '$lib/automation-tags';
import { createFromSpec, type Actor } from './automation-write';
import { outlineLines } from './automation-outline';
import { getSettings, getTimezone } from './settings';
import { createCustomField } from './custom-fields';

/** The From a template draft's emails get: Settings → General → Default From, else the
 *  POSTMARK_FROM variable. The gallery, the Data API, MCP and the assistant all use this. */
export async function templateDefaultFrom(db: D1Database, envFrom: string | null | undefined): Promise<string> {
	return ((await getSettings(db)).default_from ?? '').trim() || String(envFrom ?? '').trim();
}

export const NO_ADDER_WARNING = 'No automation adds this tag yet, so this will not start.';

/** A template for the Data API / MCP / assistant list: no placeholders, no install data. */
export function templateSummary(t: AutomationTemplate) {
	return {
		key: t.key,
		name: t.name,
		summary: t.summary,
		companion: t.companion ?? null,
		steps: templateStepCount(t),
		starts_when: startsWhenLines(t),
		settings: t.settings.map(settingSchema)
	};
}

/** One setting as the API describes it (no install data). */
function settingSchema(s: TemplateSetting) {
	return {
		key: s.key,
		label: s.label,
		type: s.type,
		default: s.type === 'user' ? 'me' : staticDefault(s),
		optional: settingOptional(s),
		...(s.min !== undefined ? { min: s.min } : {}),
		...(s.max !== undefined ? { max: s.max } : {}),
		...(s.options ? { options: s.options } : {}),
		...(s.help ? { help: s.help } : {})
	};
}

export type PickerData = {
	groups: { id: number; name: string; kind: string }[];
	forms: { id: number; name: string; status: string }[];
	stages: { id: number; name: string }[];
	dateFields: { key: string; label: string }[];
	users: { id: number; label: string; verified: boolean }[];
};

/** What the settings dialog can pick from (active lists / segments / tags, live forms, stages,
 *  active date custom fields, active users). */
export async function pickerData(db: D1Database): Promise<PickerData> {
	const [groups, forms, stages, dateFields, users] = await Promise.all([
		db
			.prepare("SELECT id, name, kind FROM lists WHERE kind IN ('list', 'segment', 'tag') AND archived_at IS NULL ORDER BY name COLLATE NOCASE")
			.all<{ id: number; name: string; kind: string }>(),
		db.prepare("SELECT id, name, status FROM forms WHERE status != 'archived' ORDER BY name COLLATE NOCASE").all<{ id: number; name: string; status: string }>(),
		db.prepare('SELECT id, name FROM pipeline_stages ORDER BY position, id').all<{ id: number; name: string }>(),
		db.prepare("SELECT key, label FROM custom_fields WHERE type = 'date' AND archived_at IS NULL ORDER BY position, id").all<{ key: string; label: string }>(),
		db
			.prepare(
				`SELECT id, COALESCE(NULLIF(TRIM(name), ''), github_login, email, 'User ' || id) AS label,
				        (email_verified_at IS NOT NULL AND TRIM(COALESCE(email, '')) <> '') AS verified
				   FROM users WHERE disabled_at IS NULL ORDER BY id`
			)
			.all<{ id: number; label: string; verified: number }>()
	]);
	return {
		groups: groups.results,
		forms: forms.results,
		stages: stages.results,
		dateFields: dateFields.results,
		users: users.results.map((u) => ({ id: u.id, label: u.label, verified: !!u.verified }))
	};
}

/** The settings of the newest automation created from each template (for pre-fills). */
async function templatePrefills(db: D1Database): Promise<Map<string, TemplateValues>> {
	const rows = await db
		.prepare('SELECT template_key, template_settings FROM automations WHERE template_key IS NOT NULL AND template_settings IS NOT NULL ORDER BY id DESC')
		.all<{ template_key: string; template_settings: string }>();
	const out = new Map<string, TemplateValues>();
	for (const r of rows.results) {
		if (out.has(r.template_key)) continue;
		try {
			const v = JSON.parse(r.template_settings);
			if (v && typeof v === 'object' && !Array.isArray(v)) out.set(r.template_key, v as TemplateValues);
		} catch {
			/* unreadable: no pre-fill */
		}
	}
	return out;
}

/** Tag names (lower case) some automation's tag step adds. */
export async function tagsAddedByAutomations(db: D1Database): Promise<Set<string>> {
	const rows = await db
		.prepare("SELECT tag_action, tag_name, tag_changes FROM automation_steps WHERE type = 'tag'")
		.all<{ tag_action: string | null; tag_name: string | null; tag_changes: string | null }>();
	const out = new Set<string>();
	for (const r of rows.results) for (const n of stepTagChanges(r).add) out.add(n.trim().toLowerCase());
	return out;
}

/** Everything about this install a template's settings read. */
export type TemplateInstall = PickerData & { prefills: Map<string, TemplateValues>; adders: Set<string>; timezone: string };

export async function templateInstall(db: D1Database): Promise<TemplateInstall> {
	const [p, prefills, adders, timezone] = await Promise.all([pickerData(db), templatePrefills(db), tagsAddedByAutomations(db), getTimezone(db)]);
	return { ...p, prefills, adders, timezone };
}

export type TemplateSettingView = TemplateSetting & {
	/** The value the dialog starts with (this install's defaults resolved). */
	value: number | string | null;
	/** Pickers and choices: what can be picked. */
	options?: { value: string; label: string }[];
};

/** A date field setting's default: the field whose label is the template's `create_label`. */
function dateFieldDefault(s: TemplateSetting, inst: TemplateInstall): string | null {
	if (!s.create_label) return null;
	return inst.dateFields.find((f) => f.label.trim().toLowerCase() === s.create_label!.trim().toLowerCase())?.key ?? null;
}

/** Each setting with the value the dialog starts with and its choices. `userId` = the person
 *  creating it ("me"); none (an API key) = nobody. */
export function settingsView(t: AutomationTemplate, inst: TemplateInstall, userId: number | null): TemplateSettingView[] {
	return t.settings.map((s): TemplateSettingView => {
		switch (s.type) {
			case 'group':
				return { ...s, value: null, options: inst.groups.map((g) => ({ value: String(g.id), label: g.kind === 'list' ? g.name : `${g.name} (${g.kind})` })) };
			case 'form':
				return { ...s, value: null, options: inst.forms.map((f) => ({ value: String(f.id), label: f.status === 'published' ? f.name : `${f.name} (${f.status})` })) };
			case 'stage': {
				const match = s.default_match ? inst.stages.find((x) => x.name.toLowerCase() === s.default_match!.toLowerCase()) : undefined;
				return { ...s, value: match ? match.id : null, options: inst.stages.map((x) => ({ value: String(x.id), label: x.name })) };
			}
			case 'date_field':
				return { ...s, value: dateFieldDefault(s, inst), options: inst.dateFields.map((f) => ({ value: f.key, label: f.label })) };
			case 'user':
				return {
					...s,
					value: userId && inst.users.some((u) => u.id === userId) ? userId : null,
					options: inst.users.map((u) => ({ value: String(u.id), label: u.verified ? u.label : `${u.label} (no verified address)` }))
				};
			case 'choice':
				return { ...s, value: staticDefault(s), options: s.options ?? [] };
			case 'tag': {
				const from = s.prefill ? inst.prefills.get(s.prefill.template)?.[s.prefill.setting] : undefined;
				return { ...s, value: typeof from === 'string' && from.trim() ? from.trim() : staticDefault(s) };
			}
			default:
				return { ...s, value: staticDefault(s) };
		}
	});
}

export type ParsedValues = { ok: true; values: TemplateValues } | { ok: false; error: string; setting: string };

const DIGITS = /^\d+$/;

/**
 * The posted settings → values. A key left out takes the default from `settingsView`. JSON
 * callers (`form: false`: the API, MCP, the assistant) must send the right type: a whole number
 * for days, hours and ids, text for tags, times, choices and date fields; nothing is coerced.
 * The gallery's form (`form: true`) sends text, so digits are read as numbers there. `null` or
 * `""` = choose later for a picker; "me" for a team member = the caller (an API key: nobody). An
 * unknown key is refused, naming it. Ids are checked against this install.
 */
export function parseTemplateValues(
	t: AutomationTemplate,
	raw: Record<string, unknown>,
	inst: TemplateInstall,
	userId: number | null,
	opts: { form?: boolean } = {}
): ParsedValues {
	const known = new Set(t.settings.map((s) => s.key));
	const unknown = Object.keys(raw).find((k) => !known.has(k));
	if (unknown !== undefined) {
		return { ok: false, setting: unknown, error: `Unknown setting “${unknown.slice(0, 60)}”. This template’s settings are: ${t.settings.map((s) => s.key).join(', ')}.` };
	}
	const view = settingsView(t, inst, userId);
	const values: TemplateValues = {};
	for (const s of view) {
		const has = Object.prototype.hasOwnProperty.call(raw, s.key);
		const given = has ? raw[s.key] : undefined;
		const bad = (error: string): ParsedValues => ({ ok: false, error: `${s.label}: ${error}`, setting: s.key });
		const whole = (v: unknown): number | null => {
			if (typeof v === 'number') return Number.isInteger(v) ? v : null;
			if (opts.form && typeof v === 'string' && DIGITS.test(v.trim())) return Number(v.trim());
			return null;
		};
		if (s.type === 'days' || s.type === 'hours') {
			const unit = s.type === 'days' ? 'days' : 'hours';
			const min = s.min ?? 1;
			const max = s.max ?? (s.type === 'days' ? 365 : 168);
			const n = !has || (opts.form && given === '') ? Number(s.value) : whole(given);
			if (n === null || !Number.isInteger(n) || n < min || n > max) return bad(`give a whole number of ${unit} from ${min} to ${max}.`);
			values[s.key] = n;
		} else if (s.type === 'tag') {
			if (has && typeof given !== 'string' && !(s.optional && given === null)) return bad('give the tag name as text.');
			const name = has ? String(given ?? '').trim() : String(s.value ?? '').trim();
			if (!name) {
				if (!s.optional) return bad('enter a tag name.');
				values[s.key] = '';
				continue;
			}
			if (name.length > TAG_MAX) return bad(`a tag name is at most ${TAG_MAX} characters.`);
			values[s.key] = name;
		} else if (s.type === 'time') {
			if (has && typeof given !== 'string') return bad('give a time of day as text, like "14:30".');
			const time = has ? String(given).trim() : String(s.value ?? '');
			if (!parseHHMM(time)) return bad('give a time of day as HH:MM, like 14:30.');
			values[s.key] = time;
		} else if (s.type === 'choice') {
			if (has && typeof given !== 'string') return bad(`choose one of: ${(s.options ?? []).map((o) => o.value).join(', ')}.`);
			const v = has ? String(given) : String(s.value ?? '');
			if (!(s.options ?? []).some((o) => o.value === v)) return bad(`choose one of: ${(s.options ?? []).map((o) => o.value).join(', ')}.`);
			values[s.key] = v;
		} else if (s.type === 'date_field') {
			if (has && given !== null && typeof given !== 'string') return bad('give the date field’s key as text, or null to choose later.');
			const key = has ? (String(given ?? '').trim() || null) : (s.value as string | null);
			if (key && !inst.dateFields.some((f) => f.key === key)) return bad('choose an active custom field of type Date.');
			values[s.key] = key;
		} else {
			// group, form, stage, user: an id, or empty = choose later. "me" for a team member.
			let id: number | null;
			if (!has) id = s.value === null ? null : Number(s.value);
			else if (given === null || given === '') id = null;
			else if (s.type === 'user' && given === 'me') id = userId && inst.users.some((u) => u.id === userId) ? userId : null;
			else {
				id = whole(given);
				if (id === null || id <= 0) return bad(s.type === 'user' ? 'give a team member’s user id, "me", or null to choose later.' : 'give an id from the list, or null to choose later.');
			}
			if (id !== null) {
				const found =
					s.type === 'group'
						? inst.groups.some((g) => g.id === id)
						: s.type === 'form'
							? inst.forms.some((f) => f.id === id)
							: s.type === 'stage'
								? inst.stages.some((x) => x.id === id)
								: inst.users.some((u) => u.id === id);
				if (!found) return bad('that choice no longer exists.');
			}
			values[s.key] = id;
		}
	}
	// #812: an hours setting that must stay shorter than some days settings (the lifecycle's repeat
	// window must be shorter than N and M, or a quiet contact could never move on). Left out, it is
	// capped at the shortest of those days minus one hour; given, it is refused when not shorter.
	for (const s of t.settings.filter((x) => x.type === 'hours' && x.below_days?.length)) {
		const days = Math.min(...s.below_days!.map((k) => Number(values[k])));
		const limit = days * 24;
		const given = Object.prototype.hasOwnProperty.call(raw, s.key) && !(opts.form && raw[s.key] === '');
		if (!given) values[s.key] = Math.min(Number(values[s.key]), limit - 1);
		else if (Number(values[s.key]) >= limit) {
			return {
				ok: false,
				setting: s.key,
				error: `${s.label}: it must be shorter than the shortest wait, ${days} day${days === 1 ? '' : 's'} (${limit} hours). Choose at most ${limit - 1} hours, or more days.`
			};
		}
	}
	return { ok: true, values };
}

/** A setting's value in words, with this install's names. */
export function settingValueText(s: TemplateSetting, v: number | string | null, inst: TemplateInstall): string {
	const later = 'choose later';
	switch (s.type) {
		case 'days':
			return `${v} day${v === 1 ? '' : 's'}`;
		case 'hours':
			return `${v} hour${v === 1 ? '' : 's'}`;
		case 'time':
			return `${v} (${inst.timezone})`;
		case 'choice':
			return s.options?.find((o) => o.value === v)?.label ?? String(v);
		case 'tag':
			return isEmptyValue(v) ? 'none' : `“${v}”`;
		case 'group': {
			const g = inst.groups.find((x) => x.id === v);
			return g ? `${g.kind} “${g.name}”` : later;
		}
		case 'form': {
			const f = inst.forms.find((x) => x.id === v);
			return f ? `form “${f.name}”` : later;
		}
		case 'stage': {
			const x = inst.stages.find((y) => y.id === v);
			return x ? `stage “${x.name}”` : later;
		}
		case 'date_field': {
			const f = inst.dateFields.find((x) => x.key === v);
			if (f) return `field “${f.label}”`;
			return s.create_label ? `field “${s.create_label}” (created)` : later;
		}
		case 'user': {
			const u = inst.users.find((x) => x.id === v);
			return u ? u.label : later;
		}
	}
}

/** "Starts when" with this install's names in place of "the … you choose". */
function startsWhenNamed(t: AutomationTemplate, values: TemplateValues, inst: TemplateInstall): string[] {
	const lines = startsWhenLines(t, values);
	const picked = t.settings.filter((s) => s.trigger && !isEmptyValue(values[s.key]));
	return lines.map((l) => {
		for (const s of picked) {
			const name = settingValueText(s, values[s.key], inst);
			l = l
				.replace(/the form you choose \([^)]*\)/, name)
				.replace('the form you choose', name)
				.replace(/the list, segment or tag you choose( \([^)]*\))?/, name)
				.replace(/the pipeline stage you choose( \([^)]*\))?/, name.replace(/^stage /, 'the stage '));
		}
		return l;
	});
}

/** Template tag names that some automation's tag step should add for this one to ever start. */
function adderWarnings(t: AutomationTemplate, values: TemplateValues, inst: TemplateInstall): string[] {
	return t.settings
		.filter((s) => s.type === 'tag' && s.needs_adder && !isEmptyValue(values[s.key]) && !inst.adders.has(String(values[s.key]).toLowerCase()))
		.map((s) => `“${values[s.key]}”: ${NO_ADDER_WARNING}`);
}

/** Every tag a resolved spec names in a tag step's add list (so they exist before activation). */
function stepTagNames(spec: AutomationSpec): string[] {
	const out: string[] = [];
	for (const { step } of walkSpec(spec.steps)) {
		if (step.type === 'tag') for (const n of step.tag_add ?? []) if (typeof n === 'string' && n.trim()) out.push(n.trim());
	}
	return out;
}

/** The plan of a draft before it is created: what it will start on, its steps, the tags it will
 *  create, and what is left to finish. Nothing is written. */
export type TemplatePlan = {
	template: AutomationTemplate;
	name: string;
	values: TemplateValues;
	/** "Label: value" for every setting. */
	settings: string[];
	/** Re-entry in words, with the real restart window. */
	reentry: string;
	/** Exit goals in words ("Tag “Call booked” is removed …"). */
	exit_goals: string[];
	starts_when: string[];
	outline: string[];
	new_tags: string[];
	/** Date fields that will be created (labels). */
	new_fields: string[];
	to_finish: string[];
	warnings: string[];
	unfinishedRefs: Set<string>;
	spec: AutomationSpec;
	tagSettings: TemplateSetting[];
};

export type PlanResult = { ok: true; plan: TemplatePlan } | { ok: false; error: string; status: number; setting?: string };

/** Build the plan from the requested settings (what the assistant's card shows, and what
 *  createDraftFromTemplate then creates). */
export async function planFromTemplate(
	db: D1Database,
	key: string,
	raw: Record<string, unknown>,
	opts: { userId?: number | null; name?: string | null; form?: boolean; defaultFrom?: string; install?: TemplateInstall } = {}
): Promise<PlanResult> {
	const t = templateByKey(key);
	if (!t) return { ok: false, status: 404, error: 'No template with that key.' };
	const inst = opts.install ?? (await templateInstall(db));
	const parsed = parseTemplateValues(t, raw, inst, opts.userId ?? null, { form: opts.form });
	if (!parsed.ok) return { ok: false, status: 400, error: parsed.error, setting: parsed.setting };
	const values = parsed.values;
	const name = (opts.name ?? '').trim() || t.name;
	if (name.length > 200) return { ok: false, status: 400, error: 'A name is at most 200 characters.' };

	// A date field left empty uses (or creates) the template's own field: its key is known now.
	const newFields: string[] = [];
	for (const s of t.settings.filter((x) => x.type === 'date_field' && isEmptyValue(values[x.key]) && x.create_label)) {
		const existing = dateFieldDefault(s, inst);
		if (existing) values[s.key] = existing;
		else {
			values[s.key] = fieldKeyFor(s.create_label!, inst);
			newFields.push(s.create_label!);
		}
	}

	// The spec with stand-in tag ids (the real ones exist only once the tags do).
	const tagSettings = t.settings.filter((s) => s.type === 'tag');
	const spec = resolveTemplateSpec(t, values, Object.fromEntries(tagSettings.map((s, i) => [s.key, i + 1])), name);
	if (emailSteps(spec).length && opts.defaultFrom !== undefined && !opts.defaultFrom.trim()) {
		return { ok: false, status: 409, error: 'Set a Default From address in Settings → General first: the template’s emails need a sender.' };
	}

	// Required tag settings (what starts it, what it adds) and every tag a step adds; an optional
	// tag that is only removed is not created.
	const names = [...tagSettings.filter((s) => !s.optional).map((s) => String(values[s.key] ?? '')).filter(Boolean), ...stepTagNames(spec)];
	const existingTags = new Set(inst.groups.filter((g) => g.kind === 'tag').map((g) => g.name.toLowerCase()));
	const newTags: string[] = [];
	for (const n of names) if (!existingTags.has(n.toLowerCase()) && !newTags.some((x) => x.toLowerCase() === n.toLowerCase())) newTags.push(n);

	// What is left to finish, and the steps that wait for it.
	const toFinish: string[] = [];
	const unfinishedRefs = new Set<string>();
	const fill = (text: string) => fillTemplateText(text, values, { timezone: inst.timezone });
	for (const s of t.settings) {
		if (s.if_empty && isEmptyValue(values[s.key])) {
			toFinish.push(fill(s.if_empty.to_finish));
			for (const r of s.if_empty.steps ?? []) unfinishedRefs.add(r);
		}
	}
	for (const f of t.to_finish) {
		toFinish.push(fill(f.text));
		for (const r of f.steps ?? []) unfinishedRefs.add(r);
	}
	for (const s of t.settings.filter((x) => x.type === 'user' && !isEmptyValue(values[x.key]))) {
		if (!inst.users.find((u) => u.id === values[s.key])?.verified) {
			toFinish.push(`${s.label}: the chosen team member has no verified email address. Pick someone who has, or verify the address in Account.`);
			for (const r of s.if_empty?.steps ?? []) unfinishedRefs.add(r);
		}
	}
	const warnings = adderWarnings(t, values, inst);
	toFinish.push(...warnings);
	if (emailSteps(spec).length) toFinish.push(EDIT_ME_TEXT);

	const outline = (await outlineLines(db, { ...spec, triggers: [] })).slice(1).map((l) => l.trimEnd());
	return {
		ok: true,
		plan: {
			template: t,
			name,
			values,
			settings: t.settings.map((s) => `${s.label}: ${settingValueText(s, values[s.key], inst)}`),
			reentry: reentryText(t, values),
			exit_goals: (() => {
				const r = normalizeExitRules(resolveTemplateExitRules(t, values));
				return r.ok ? r.rules.map((x) => exitRuleText(x)) : [];
			})(),
			starts_when: startsWhenNamed(t, values, inst),
			outline,
			new_tags: newTags,
			new_fields: newFields,
			to_finish: toFinish,
			warnings,
			unfinishedRefs,
			spec,
			tagSettings
		}
	};
}

/** A free custom field key from a label ("Call date" → call_date, call_date_2 …). */
function fieldKeyFor(label: string, inst: TemplateInstall): string {
	const base = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'date';
	const taken = new Set(inst.dateFields.map((f) => f.key));
	let key = base;
	for (let i = 2; taken.has(key) && i < 100; i++) key = `${base}_${i}`;
	return key;
}

/** One template in full: the summary, the flow in words, what it needs and what is left to
 *  finish, and each setting. `choices` adds this install's defaults and pickable choices (lists,
 *  forms, stages, date fields, pre-filled tags); `people` also the team members. Without
 *  `choices` nothing of the install is read (an `automations:draft` key). */
export async function templateDetail(db: D1Database, t: AutomationTemplate, opts: { userId?: number | null; choices?: boolean; people?: boolean } = {}) {
	const base = {
		...templateSummary(t),
		about: t.about,
		after_on: t.after_on ?? [],
		needs: templateNeeds(t).map((n) => n.text)
	};
	if (!opts.choices) {
		const { values, tagIds } = sampleValues(t);
		for (const s of t.settings) if (s.type === 'date_field') values[s.key] = s.create_label ?? 'date';
		const spec = { ...resolveTemplateSpec(t, values, tagIds), triggers: [] };
		const exits = normalizeExitRules(resolveTemplateExitRules(t, values));
		return {
			...base,
			reentry: reentryText(t),
			exit_goals: exits.ok ? exits.rules.map((x) => exitRuleText(x)) : [],
			outline: (await outlineLines(db, spec, { people: false })).slice(1).map((l) => l.trimEnd()),
			to_finish: [...t.to_finish.map((f) => fillTemplateText(f.text, values, { timezone: 'your workspace timezone' })), ...(emailSteps(spec).length ? [EDIT_ME_TEXT] : [])]
		};
	}
	const inst = await templateInstall(db);
	const view = settingsView(t, inst, opts.userId ?? null);
	const plan = await planFromTemplate(db, t.key, {}, { userId: opts.userId ?? null, install: inst });
	const values = plan.ok ? plan.plan.values : Object.fromEntries(view.map((s) => [s.key, s.value]));
	return {
		...base,
		reentry: reentryText(t, values),
		exit_goals: plan.ok ? plan.plan.exit_goals : [],
		outline: plan.ok ? plan.plan.outline : [],
		to_finish: plan.ok ? plan.plan.to_finish : [],
		warnings: plan.ok ? plan.plan.warnings : [],
		settings: view.map((s) => ({
			...settingSchema(s),
			default: s.type === 'user' && !opts.people ? 'me' : s.value,
			...(s.options && (s.type !== 'user' || opts.people) ? { choices: s.options } : {})
		})),
		...(view.some((s) => s.type === 'tag' && s.needs_adder) ? { tags_added_by_automations: [...inst.adders] } : {})
	};
}

export type TemplateDraft = {
	automation_id: number;
	name: string;
	created_tags: string[];
	/** The same tags with their ids (the assistant's Undo removes them while unused). */
	created_tag_rows: { id: number; name: string }[];
	created_fields: string[];
	to_finish: string[];
	warnings: string[];
	unfinished_steps: number;
};

export type TemplateDraftResult = { ok: true; data: TemplateDraft } | { ok: false; error: string; status: number };

/** Template tag names → ids, creating the missing tags (case-insensitive match). */
async function ensureTags(db: D1Database, names: string[]): Promise<{ ids: Map<string, number>; created: { id: number; name: string }[] }> {
	const ids = new Map<string, number>();
	const created: { id: number; name: string }[] = [];
	for (const name of names) {
		const key = name.toLowerCase();
		if (ids.has(key)) continue;
		const found = await db.prepare("SELECT id FROM lists WHERE kind = 'tag' AND name = ? COLLATE NOCASE").bind(name).first<{ id: number }>();
		if (found) {
			ids.set(key, found.id);
			continue;
		}
		const row = await db.prepare("INSERT INTO lists (name, kind) VALUES (?, 'tag') RETURNING id").bind(name).first<{ id: number }>();
		ids.set(key, row!.id);
		created.push({ id: row!.id, name });
	}
	return { ids, created };
}

/**
 * Create a draft automation from a template. `raw` = the settings (see parseTemplateValues);
 * `name` overrides the template's. Returns the draft's id, the tags (and date fields) created,
 * what is left to finish, and how many steps are unfinished. Never activates, never enrolls.
 */
export async function createDraftFromTemplate(
	db: D1Database,
	key: string,
	raw: Record<string, unknown>,
	actor: Actor,
	opts: { defaultFrom?: string; userId?: number | null; name?: string | null; form?: boolean } = {}
): Promise<TemplateDraftResult> {
	const planned = await planFromTemplate(db, key, raw, { userId: opts.userId ?? null, name: opts.name, form: opts.form, defaultFrom: opts.defaultFrom ?? '' });
	if (!planned.ok) return planned;
	const p = planned.plan;
	const t = p.template;

	const createdFields: string[] = [];
	for (const s of t.settings.filter((x) => x.type === 'date_field' && x.create_label && p.new_fields.includes(x.create_label))) {
		const made = await createCustomField(db, { key: String(p.values[s.key]), label: s.create_label!, type: 'date' });
		if (!made.ok) return { ok: false, status: made.status, error: `Couldn’t create the date field “${s.create_label}”: ${made.error}` };
		createdFields.push(s.create_label!);
	}
	const tags = await ensureTags(db, [...p.tagSettings.filter((s) => !s.optional).map((s) => String(p.values[s.key] ?? '')).filter(Boolean), ...stepTagNames(p.spec)]);
	const tagIds = Object.fromEntries(p.tagSettings.filter((s) => tags.ids.has(String(p.values[s.key] ?? '').toLowerCase())).map((s) => [s.key, tags.ids.get(String(p.values[s.key]).toLowerCase())!]));
	const spec = resolveTemplateSpec(t, p.values, tagIds, p.name);

	// Steps created unfinished: every starter email, and the steps that wait for a "to finish" item.
	const unfinished = (s: StepSpec) => s.type === 'email' || (!!s.ref && p.unfinishedRefs.has(s.ref));
	// The template, its settings and its exit goals (tags by id, created above) go in the same
	// INSERT as the draft.
	const exitRules = resolveTemplateExitRules(t, p.values);
	if (exitRules.length) spec.exit_rules = exitRules as AutomationSpec['exit_rules'];
	const created = await createFromSpec(db, spec, actor, {
		defaultFrom: opts.defaultFrom,
		unfinished,
		extra: { template_key: t.key, template_settings: JSON.stringify(p.values) }
	});
	if (!created.ok) {
		// Leave nothing behind: a tag or field this call created and nothing uses yet goes again.
		for (const tag of tags.created) {
			await db
				.prepare(
					`DELETE FROM lists WHERE id = ? AND kind = 'tag'
					   AND id NOT IN (SELECT list_id FROM list_members WHERE list_id = ?)
					   AND id NOT IN (SELECT trigger_list_id FROM automation_triggers WHERE trigger_list_id IS NOT NULL)`
				)
				.bind(tag.id, tag.id)
				.run();
		}
		for (const s of t.settings.filter((x) => x.type === 'date_field' && x.create_label && createdFields.includes(x.create_label))) {
			await db.prepare('DELETE FROM custom_fields WHERE key = ?').bind(String(p.values[s.key])).run();
		}
		return { ok: false, status: 400, error: created.error };
	}
	const id = created.data.automation_id;
	const unfinishedCount = await db.prepare('SELECT COUNT(*) AS n FROM automation_steps WHERE automation_id = ? AND ready = 0').bind(id).first<{ n: number }>();
	return {
		ok: true,
		data: {
			automation_id: id,
			name: p.name,
			created_tags: tags.created.map((x) => x.name),
			created_tag_rows: tags.created,
			created_fields: createdFields,
			to_finish: p.to_finish,
			warnings: p.warnings,
			unfinished_steps: unfinishedCount?.n ?? 0
		}
	};
}

/** #812 (M5): an automation made from a template whose start was left to choose: the
 *  activation problem while it still has no start trigger, else null. */
export function templateStartProblem(templateKey: string | null, settingsJson: string | null, startTriggers: number): string | null {
	if (!templateKey || startTriggers > 0) return null;
	const t = templateByKey(templateKey);
	if (!t) return null;
	let values: TemplateValues = {};
	try {
		values = JSON.parse(settingsJson ?? '{}') ?? {};
	} catch {
		/* unreadable: treat as empty */
	}
	const s = t.settings.find((x) => x.trigger && isEmptyValue(values[x.key]));
	return s ? (s.if_empty?.to_finish ?? `Choose ${s.label.toLowerCase()} before switching it on.`) : null;
}

export { PICKER_TYPES };
