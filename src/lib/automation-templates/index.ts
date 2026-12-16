// #812: automation templates — the gallery under Automations → Templates. Each template is data:
// one JSON file in ./templates in the whole-flow spec format (AutomationSpec), with a few
// placeholders filled from the template's settings (docs/automation-templates.md). Adding a file
// adds a template; tests/automation-templates-812.test.ts checks every one. Universal: no server
// imports. Creating the draft is $lib/server/automation-templates.

import { walkSpec, type AutomationSpec, type StepSpec } from '../automation-spec';
import { windowText } from '../automation-reentry';
import { EDIT_MARKER_TEXT } from '../edit-marker';

export const TEMPLATE_SETTING_TYPES = ['days', 'hours', 'time', 'choice', 'tag', 'group', 'form', 'stage', 'date_field', 'user'] as const;
export type TemplateSettingType = (typeof TEMPLATE_SETTING_TYPES)[number];

/** Pickers: the value is an id (a date field: its key) from this install, or empty. */
export const PICKER_TYPES: readonly TemplateSettingType[] = ['group', 'form', 'stage', 'date_field', 'user'];

export type TemplateSetting = {
	key: string;
	label: string;
	type: TemplateSettingType;
	help?: string;
	/** days / hours: a whole number; tag / time / choice: text; user: 'me'; others: none. */
	default?: number | string | null;
	min?: number;
	max?: number;
	/** hours: must be shorter than the smallest of these days settings (24 hours a day). */
	below_days?: string[];
	/** choice: the options. */
	options?: { value: string; label: string }[];
	/** tag: may be left empty (then the steps that name it leave it out). */
	optional?: boolean;
	/** stage: the stage picked by default (name, any case). */
	default_match?: string;
	/** date_field: left empty, a date field with this label is used (created when missing). */
	create_label?: string;
	/** tag: pre-filled from the newest automation created from that template (its setting). */
	prefill?: { template: string; setting: string };
	/** tag: the template starts when this tag is added: warn when no automation's tag step adds it. */
	needs_adder?: boolean;
	/** group / form / stage: this setting is what starts the automation. Left empty, it is listed
	 *  to finish and activation is refused until a start is chosen. */
	trigger?: boolean;
	/** Left empty: listed to finish, and these steps (refs) are marked unfinished. */
	if_empty?: { to_finish: string; steps?: string[] };
};

export type TemplateToFinish = { text: string; steps?: string[] };

export type AutomationTemplate = {
	key: string;
	order: number;
	name: string;
	/** One line, for the card. */
	summary: string;
	/** A short paragraph for the template's page. */
	about: string;
	/** A note shown in the gallery (e.g. "Built to sit beside Engagement lifecycle"). */
	companion?: string;
	/** What to know once it is switched on (shown on the page, in the docs and the API). */
	after_on?: string[];
	settings: TemplateSetting[];
	/** `{timezone}` and `{<setting key>}` in a text are filled in by the server. */
	to_finish: TemplateToFinish[];
	/** The flow, with placeholders (see resolveTemplateSpec). */
	spec: unknown;
	/** Exit goals (the automation's `exit_rules`), with the same placeholders. */
	exit_rules?: unknown[];
};

/** A setting's value once parsed: days / hours a number, tag / time / choice text, the rest an
 *  id / key or null. */
export type TemplateValues = Record<string, number | string | null>;

const files = import.meta.glob('./templates/*.json', { eager: true, import: 'default' }) as Record<string, AutomationTemplate>;

/** Every template, in gallery order. */
export const TEMPLATES: AutomationTemplate[] = Object.values(files).sort((a, b) => a.order - b.order || a.key.localeCompare(b.key));

export function templateByKey(key: string): AutomationTemplate | null {
	return TEMPLATES.find((t) => t.key === key) ?? null;
}

const DAY = 86400;
const HOUR = 3600;

export function isEmptyValue(v: unknown): boolean {
	return v === null || v === undefined || v === '';
}

/** The value a setting starts with, before the install's data is looked at (pickers, the user
 *  and pre-filled tags are resolved on the server). */
export function staticDefault(s: TemplateSetting): number | string | null {
	if (s.type === 'days' || s.type === 'hours') return typeof s.default === 'number' ? s.default : 1;
	if (s.type === 'tag' || s.type === 'time') return typeof s.default === 'string' ? s.default : '';
	if (s.type === 'choice') return typeof s.default === 'string' ? s.default : (s.options?.[0]?.value ?? '');
	return null;
}

/** Is this setting optional (may be empty)? Pickers, and tags marked optional. */
export function settingOptional(s: TemplateSetting): boolean {
	return PICKER_TYPES.includes(s.type) || (s.type === 'tag' && !!s.optional);
}

const OMIT = Symbol('omit');

/**
 * The template's spec with every placeholder replaced:
 * - `{ "$setting": key }` → the value; an empty value is left out (of a list, or the key holding it)
 * - `{ "$seconds": key }` → a days or hours setting in seconds
 * - `{ "$tag_id": key }` → the id of the tag a tag setting names (`tagIds` by setting key)
 * - `{ "$user_ids": key }` → `[id]` of a team member setting; empty → `[]` (that step is then
 *   created unfinished, with no recipient, by the server)
 * - `{ "$when": key, "then": x, "else"?: y }` → x when the setting has a value, else y (no `else`:
 *   left out)
 * - `{ "$choice": key, "cases": { value: x } }` → the case for the setting's value
 * A start trigger that resolves to null is left out. Unknown placeholders throw (the test catches
 * a broken file).
 */
export function resolveTemplateSpec(t: AutomationTemplate, values: TemplateValues, tagIds: Record<string, number>, name?: string): AutomationSpec {
	const spec = resolvePlaceholders(t, t.spec, values, tagIds) as AutomationSpec;
	if (Array.isArray(spec.triggers)) spec.triggers = spec.triggers.filter((x) => x !== null && x !== undefined);
	if (name) spec.name = name;
	return spec;
}

/** The template's exit goals with the placeholders filled in ([] when it has none). */
export function resolveTemplateExitRules(t: AutomationTemplate, values: TemplateValues): unknown[] {
	return t.exit_rules ? (resolvePlaceholders(t, t.exit_rules, values, {}) as unknown[]) : [];
}

function resolvePlaceholders(t: AutomationTemplate, root: unknown, values: TemplateValues, tagIds: Record<string, number>): unknown {
	const byKey = new Map(t.settings.map((s) => [s.key, s]));
	const need = (key: unknown): string => {
		if (typeof key !== 'string' || !byKey.has(key)) throw new Error(`Template ${t.key}: unknown setting “${String(key)}”.`);
		return key;
	};
	const walk = (v: unknown): unknown => {
		if (Array.isArray(v)) return v.map(walk).filter((x) => x !== OMIT);
		if (!v || typeof v !== 'object') return v;
		const o = v as Record<string, unknown>;
		if ('$setting' in o) {
			const val = values[need(o.$setting)];
			return isEmptyValue(val) ? OMIT : val;
		}
		if ('$seconds' in o) {
			const s = byKey.get(need(o.$seconds))!;
			return Math.round(Number(values[s.key]) * (s.type === 'hours' ? HOUR : DAY));
		}
		if ('$tag_id' in o) {
			const id = tagIds[need(o.$tag_id)];
			if (!id) throw new Error(`Template ${t.key}: no tag id for “${String(o.$tag_id)}”.`);
			return id;
		}
		if ('$user_ids' in o) {
			// Empty: no one (the server creates that notify step unfinished; saving it needs someone).
			const val = values[need(o.$user_ids)];
			return isEmptyValue(val) ? [] : [Number(val)];
		}
		if ('$when' in o) {
			const empty = isEmptyValue(values[need(o.$when)]);
			if (empty && !('else' in o)) return OMIT;
			return walk(empty ? o.else : o.then);
		}
		if ('$choice' in o) {
			const val = String(values[need(o.$choice)] ?? '');
			const cases = (o.cases ?? {}) as Record<string, unknown>;
			if (!(val in cases)) throw new Error(`Template ${t.key}: no case “${val}” for “${String(o.$choice)}”.`);
			return walk(cases[val]);
		}
		const out: Record<string, unknown> = {};
		for (const [k, x] of Object.entries(o)) {
			if (k.startsWith('$')) throw new Error(`Template ${t.key}: unknown placeholder “${k}”.`);
			const r = walk(x);
			if (r !== OMIT) out[k] = r;
		}
		return out;
	};
	return walk(root);
}

/** Stand-in values (defaults, a pretend date field and form …): for counting and the static outline. */
export function sampleValues(t: AutomationTemplate): { values: TemplateValues; tagIds: Record<string, number> } {
	const values: TemplateValues = {};
	const tagIds: Record<string, number> = {};
	t.settings.forEach((s, i) => {
		values[s.key] = staticDefault(s);
		if (s.type === 'date_field') values[s.key] = 'date';
		if (s.type === 'tag') tagIds[s.key] = i + 1;
	});
	return { values, tagIds };
}

/** The spec with stand-in values: for counting and the static outline. */
export function sampleSpec(t: AutomationTemplate): AutomationSpec {
	const { values, tagIds } = sampleValues(t);
	return resolveTemplateSpec(t, values, tagIds);
}

/** How many steps a template builds (branch lanes included). */
export function templateStepCount(t: AutomationTemplate): number {
	return walkSpec(sampleSpec(t).steps).length;
}

/** Email steps in a spec (each is "edit me" starter copy). */
export function emailSteps(spec: AutomationSpec): StepSpec[] {
	return walkSpec(spec.steps)
		.map((x) => x.step)
		.filter((s) => s.type === 'email');
}

export const EDIT_ME_TEXT = `Edit me: read the starter copy of each email, replace every ${EDIT_MARKER_TEXT} note with your own words and links, and save it. An email that still has one can't be activated or sent.`;

/** "Enrol in automations" exactly as the form's Settings tab labels it. */
export const FORM_SWITCH_TEXT =
	'A form submission only starts an automation when that form has its “Enrol in automations” switch on (the form’s Settings tab). It is off by default.';

/** "Starts when …" in words, one line per start trigger, read from the template itself (the
 *  install's names aren't needed). Empty = started by hand. */
export function startsWhenLines(t: AutomationTemplate, values?: TemplateValues): string[] {
	const raw = (t.spec as { triggers?: unknown[] })?.triggers ?? [];
	const tagName = (v: unknown): string | null => {
		const key = v && typeof v === 'object' ? (v as Record<string, unknown>).$tag_id : undefined;
		const s = t.settings.find((x) => x.key === key);
		if (!s) return null;
		return String((values && !isEmptyValue(values[s.key]) ? values[s.key] : staticDefault(s)) ?? '');
	};
	const out: string[] = [];
	for (const entry of raw) {
		let tr = entry as Record<string, unknown> | null;
		let chosen = '';
		if (tr && '$when' in tr) {
			const s = t.settings.find((x) => x.key === tr!.$when);
			chosen = s ? ` (${s.label.toLowerCase()}; until you choose, it can't be switched on)` : '';
			tr = tr.then as Record<string, unknown>;
		}
		if (!tr) continue;
		switch (tr.type) {
			case 'contact_added': {
				const via = tr.added_via;
				const noImports = via && typeof via === 'object' && '$choice' in (via as object) && values ? values[String((via as Record<string, unknown>).$choice)] === 'no_imports' : false;
				out.push(noImports ? 'A contact is added (not by an import)' : 'A contact is added');
				break;
			}
			case 'email_opened':
				out.push('They open any email (real people only)');
				break;
			case 'email_clicked':
				out.push('They click any email (real people only)');
				break;
			case 'site_visit':
				out.push('They visit your site (real people only)');
				break;
			case 'form_submitted':
				out.push(
					tr.form_id === null
						? 'They submit any form that has its “Enrol in automations” switch on'
						: `They submit the form you choose${chosen} (its “Enrol in automations” switch must be on)`
				);
				break;
			case 'replied':
				out.push('They reply to an email');
				break;
			case 'list_added': {
				const name = tagName(tr.list_id);
				out.push(name !== null ? `The tag “${name}” is added (once per real change)` : `They join the list, segment or tag you choose${chosen}`);
				break;
			}
			case 'pipeline_stage_entered':
				out.push(`A deal enters the pipeline stage you choose${chosen}`);
				break;
			case 'subscription_changed': {
				const ev = (tr.events as string[] | undefined) ?? [];
				out.push(
					ev.includes('resubscribed')
						? 'They unsubscribe, hard-bounce or mark an email as spam, or subscribe again'
						: 'They unsubscribe, hard-bounce or mark an email as spam'
				);
				break;
			}
			default:
				out.push(String(tr.type));
		}
	}
	return out;
}

/** The restart window a template sets, in seconds (with the given values, else the defaults). */
export function templateRestartWindow(t: AutomationTemplate, values?: TemplateValues): number | null {
	const spec = t.spec as { reentry?: string; restart_window_seconds?: unknown };
	if (spec.reentry !== 'restart') return null;
	const w = spec.restart_window_seconds;
	if (typeof w === 'number') return w;
	if (w && typeof w === 'object' && '$seconds' in w) {
		const s = t.settings.find((x) => x.key === (w as Record<string, unknown>).$seconds);
		if (!s) return null;
		const n = Number(values && !isEmptyValue(values[s.key]) ? values[s.key] : staticDefault(s));
		return Math.round(n * (s.type === 'hours' ? HOUR : DAY));
	}
	return 3600;
}

/** Re-entry in words, with the automation's real restart window. */
export function reentryText(t: AutomationTemplate, values?: TemplateValues): string {
	const spec = t.spec as { reentry?: string };
	if (spec.reentry === 'restart') {
		const w = templateRestartWindow(t, values) ?? 3600;
		return `Restart if already in it: counted activity starts it again from the top, at most once every ${windowText(w)} (activity inside that time is ignored).`;
	}
	if (spec.reentry === 'multiple') return 'Every time, after they finish.';
	return 'Once per contact.';
}

/** What a template needs, in words, from its settings and its flow (the server adds whether the
 *  install has each one). */
export type TemplateNeed = { kind: 'tag' | 'group' | 'form' | 'stage' | 'date_field' | 'user' | 'sending' | 'site' | 'finish'; text: string; setting?: string };

export function templateNeeds(t: AutomationTemplate): TemplateNeed[] {
	const out: TemplateNeed[] = [];
	const words: Record<string, string> = {
		group: 'A list, segment or tag',
		form: 'A form',
		stage: 'A pipeline stage',
		date_field: 'A date custom field',
		user: 'A team member with a verified email address'
	};
	for (const s of t.settings) {
		if (s.type === 'days' || s.type === 'hours' || s.type === 'time' || s.type === 'choice') continue;
		if (s.type === 'tag') {
			if (s.optional && !staticDefault(s)) continue;
			out.push({ kind: 'tag', text: `The tag “${staticDefault(s)}”${s.optional ? ' (optional)' : ''}`, setting: s.key });
		} else if (s.type === 'date_field' && s.create_label) {
			out.push({ kind: 'date_field', text: `A date custom field: ${s.label.toLowerCase()} (“${s.create_label}” is created if you have none)`, setting: s.key });
		} else out.push({ kind: s.type, text: `${words[s.type]}: ${s.label.toLowerCase()}`, setting: s.key });
	}
	const spec = sampleSpec(t);
	if (emailSteps(spec).length) out.push({ kind: 'sending', text: 'Sending set up' });
	if ((spec.triggers ?? []).some((x) => x.type === 'site_visit')) out.push({ kind: 'site', text: 'Site tracking (optional: for site visits to count)' });
	for (const f of t.to_finish) out.push({ kind: 'finish', text: f.text });
	return out;
}

/** A template's text with `{timezone}` and `{<setting key>}` filled in. */
export function fillTemplateText(text: string, values: TemplateValues, extra: Record<string, string> = {}): string {
	return text.replace(/\{([a-z_]+)\}/g, (all, key: string) => {
		if (key in extra) return extra[key];
		if (key in values && !isEmptyValue(values[key])) return String(values[key]);
		return all;
	});
}
