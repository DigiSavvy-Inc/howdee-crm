// #345: the automation write vocabulary, shared by the builder, the assistant, the API and an
// MCP server. Universal (no server imports): types for one step / trigger / whole flow, the
// kind lists, and the structural checks of a whole-flow spec that need no database. The DB
// checks and every write live in `src/lib/server/automation-write.ts`.
//
// Step references: a direct write (`updateStep` …) names other steps by their real id
// (`step_id`); inside an `AutomationSpec` they are local `ref` names (`step_ref`), so a flow
// can be exported (`readSpec`) and re-imported (`createFromSpec`) anywhere.

import type { ConditionRule, ConditionRuleSet } from './condition-rules';
import { NO_PREVIOUS_EMAIL, previousEmailStep, waitHasLanes, waitNeedsEmail, type ExitRule, type FlowStepRef, type WaitSpec } from './automation-flow';
import type { EmailRef, ExcludeEntry, LinkPattern } from './engagement-trigger';
import type { SubscriptionEvent, SubscriptionSource } from './subscription-trigger';
import type { FormRuleSet } from './form-logic';
import type { NotifyConfig, UpdateFieldConfig, WebhookSpec } from './automation-actions';
import { isReentryMode, restartSettingsProblem, type ReentryMode } from './automation-reentry';

export const TRIGGER_TYPES = [
	'manual',
	'list_added',
	'company_metric',
	'site_visit',
	'pipeline_stage_entered',
	'email_opened',
	'email_clicked',
	'site_activity',
	'subscription_changed',
	'score_changed',
	'form_submitted',
	'contact_added',
	'tag_removed',
	'replied',
	'field_changed',
	'date_arrives'
] as const;
export type TriggerType = (typeof TRIGGER_TYPES)[number];

/**
 * A trigger. Only the fields of `type` are read:
 * - `list_added`: `list_id` (a list, segment or tag)
 * - `company_metric`: `metric` (a `TRIGGER_METRICS` key), `direction` above|below, `threshold`
 * - `site_visit`: `site_id` (null = any site), `path_op` contains|equals|wildcard, `path`,
 *   `cooldown_hours` (null = 24, 0 = none)
 * - `pipeline_stage_entered`: `stage_id`
 * - `email_opened` / `email_clicked` (#412, stored as JSON in `trigger_config`): `email`
 *   ('any' | { campaign_id } | { step_id } | in a spec { step_ref }), `list_id` (null = any
 *   list), `link` (clicks only: 'any' | { op contains|equals|starts_with, value }), `exclude`
 *   (≤ 10 emails / links that don't count), `ignore_proxy_opens` (opens; default true),
 *   `once_per_email` (default true). See `$lib/engagement-trigger`.
 * - `site_activity` (#434, stored as JSON in `trigger_config`): `measure` pages|visits,
 *   `threshold` 1–1000, `days` 1–180, `site_id` (null = any), `path_op` + `path` (blank = every
 *   page), `cooldown_hours` 0–8760 (default 168). See `$lib/site-activity-trigger`.
 * - `subscription_changed` (#444, stored as JSON in `trigger_config`): `events` (non-empty subset
 *   of unsubscribed|resubscribed|bounced|complained|topic_optout|topic_optin, default
 *   ['unsubscribed']), `topic_list_id` (topic events; null = any topic), `sources` (unsubscribed
 *   only: link|preference_center|manual|api|postmark; [] = any). Runs for unsubscribed contacts
 *   but never emails them. See `$lib/subscription-trigger`.
 * - `score_changed` (#467, stored as JSON in `trigger_config`): `score_id`, `mode`
 *   crosses_above | crosses_below (`threshold`) | enters_band (`band`) | any_change. See
 *   `$lib/score-trigger`.
 * - `form_submitted` (#516, stored as JSON in `trigger_config`): `form_id` (null = any form),
 *   `filter` (optional FormRuleSet over the answers, `$lib/form-logic`). Fires only for forms
 *   whose `settings.enroll` is on. See `$lib/form-trigger`.
 * - #808 (`$lib/contact-triggers`, docs/automation-triggers.md): `contact_added` `added_via`
 *   (form|import|api|manual|integration; [] = any way in); `tag_removed` `list_id` (the tag);
 *   `replied` `email` (like the engagement kinds); `field_changed` `field`, `to` (null = any
 *   change); `date_arrives` `field`, `relation` on|before|after, `days`, `time` 'HH:MM',
 *   `yearly`. `real_people` (default true) on `email_clicked`, `site_visit`, `site_activity`;
 *   on `email_opened` it sets `ignore_proxy_opens`. `site_visit` `path_op` may be 'any'.
 */
export type TriggerSpec = {
	type: TriggerType;
	/** #805: the stored trigger's id on a read. A write keeps the row with this id (its segment
	 *  baseline, pending triggers and cooldowns); ignored on a create and by Duplicate. */
	id?: number;
	list_id?: number | null;
	metric?: string | null;
	direction?: 'above' | 'below' | null;
	threshold?: number | null;
	site_id?: number | null;
	path_op?: string | null;
	path?: string | null;
	cooldown_hours?: number | null;
	stage_id?: number | null;
	email?: EmailRef;
	link?: 'any' | LinkPattern;
	exclude?: ExcludeEntry[];
	ignore_proxy_opens?: boolean;
	once_per_email?: boolean;
	measure?: 'pages' | 'visits';
	days?: number | null;
	events?: SubscriptionEvent[];
	topic_list_id?: number | null;
	sources?: SubscriptionSource[];
	score_id?: number | null;
	mode?: string | null;
	band?: string | null;
	form_id?: number | null;
	filter?: FormRuleSet | null;
	/** #808 */
	added_via?: string[];
	field?: string | null;
	to?: string | null;
	relation?: 'on' | 'before' | 'after' | null;
	time?: string | null;
	yearly?: boolean;
	real_people?: boolean;
};

export const STEP_TYPES = ['email', 'tag', 'branch', 'action', 'end', 'wait'] as const;
export type StepType = (typeof STEP_TYPES)[number];

/** Legacy single-gate condition kinds (`automation_steps.gate_kind`). */
export const GATE_KINDS = [
	'tag',
	'no-tag',
	'field-exists',
	'field-not-exists',
	'field-eq',
	'field-contains',
	'field-not-contains',
	'list-member',
	'opened',
	'clicked',
	'split',
	'company-metric',
	'visited',
	'pipeline-stage'
] as const;
/** Kinds that test a tag / field name (`name`; the field-eq/contains ones also `value`). */
export const NAMED_GATE_KINDS = ['tag', 'no-tag', 'field-exists', 'field-not-exists', 'field-eq', 'field-contains', 'field-not-contains'];
export const VALUE_GATE_KINDS = ['field-eq', 'field-contains', 'field-not-contains'];

/**
 * A branch step's condition. `kind: 'rules'` = a #221 rule set (`match` + `rules`, the
 * RuleBuilder shape; `step_opened`/`step_clicked` rule values are a step id, or a `ref` in a
 * spec). Otherwise a legacy gate, reading only its own fields:
 * - tag / no-tag / field-exists / field-not-exists: `name`
 * - field-eq / field-contains / field-not-contains: `name`, `value`
 * - list-member: `list_id`
 * - opened / clicked: `step_id` (direct writes) or `step_ref` (specs) — an email step
 * - split: `pct` (0–100 to YES, default 50)
 * - company-metric: `metric`, `op`, `value` (number)
 * - visited: `mode` page|event, `name` (path text / event name), `days` (0 = ever)
 * - pipeline-stage: `mode` in|any|none, `stage_id` (for `in`)
 */
export type BranchCondition = {
	kind: 'rules' | (typeof GATE_KINDS)[number];
	match?: 'all' | 'any';
	rules?: ConditionRule[];
	name?: string;
	value?: string | number | null;
	list_id?: number | null;
	step_id?: number | null;
	step_ref?: string | null;
	pct?: number;
	metric?: string;
	op?: string;
	mode?: string;
	days?: number | string;
	stage_id?: number | null;
};

export const ACTION_KINDS = [
	'enroll_automation',
	'end_automation',
	'end_all_automations',
	'goto_step',
	'pipeline_move',
	'pipeline_remove',
	'set_tier',
	'adjust_score',
	'notify',
	'update_field',
	'webhook'
] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

/**
 * An action step. Only the fields of `kind` are read:
 * - enroll_automation / end_automation: `automation_id` (another automation)
 * - end_all_automations: none (a target is refused)
 * - goto_step: `step_id` (direct writes) or `step_ref` (specs) — a step of this automation
 * - pipeline_move: `stage_id`, optional `only_from_stage_id`
 * - pipeline_remove: none
 * - set_tier (#460): `tier` (hot | warm | cool | cold | never | new, or 'clear' = back to
 *   automatic) and optional `days` (1–365; omitted = until cleared)
 * - adjust_score (#467): `score_id`, `points` (± whole number, not 0) and optional
 *   `expires_days` (omitted = never) — a ledger row `source_type='automation'`
 * - notify (#810): `notify` { user_ids, emails, subject, body }: an email about the contact to
 *   team members (typed addresses outside the team only by an admin in the builder)
 * - update_field (#810): `update_field` { field, mode value|today|clear, value? }
 * - webhook (#810): a read gives an opaque entry `{ kind: 'webhook', id }` (the stored step's
 *   id, nothing else). Sent back unchanged, a whole-flow replace keeps the stored step as it is
 *   (secret included); anything else about a webhook step (`webhook` { url, fields,
 *   stop_on_failure, secret? }, a changed or missing entry) is for admins only.
 */
export type ActionSpec = {
	kind: ActionKind;
	automation_id?: number | null;
	step_id?: number | null;
	step_ref?: string | null;
	stage_id?: number | null;
	only_from_stage_id?: number | null;
	tier?: string | null;
	days?: number | null;
	score_id?: number | null;
	points?: number | null;
	expires_days?: number | null;
	notify?: NotifyConfig;
	update_field?: UpdateFieldConfig;
	webhook?: WebhookSpec;
	/** #810: a webhook entry from a spec read: the stored step's id (read-only). */
	id?: number;
};

/**
 * One step's configuration. Common: `wait_seconds` (before the step, default 0) and
 * `weekday_only` (#119). Then, by type:
 * - email: `subject`, `from_email` (approved sender; a spec may omit it for the default
 *   From), `body_blocks` (visual-editor blocks, sanitised — wins) or `body_md`, `preheader`,
 *   `tag_on_open` / `tag_on_click` (null = off)
 * - tag (#807): `tag_add` / `tag_remove` (up to 10 names each, applied together), and
 *   `tag_fires_triggers` ("Let this change start other automations"; a new step defaults to on,
 *   an edit that leaves it out keeps the stored value). The one-tag form `tag_action` add|remove +
 *   `tag_name` is still accepted (used when neither list is given).
 * - branch: `condition`
 * - action: `action`
 * - end: nothing
 * - wait (#397): `wait` (a `WaitSpec`: a set delay `{ mode: 'delay', seconds, weekdays_only? }`
 *   (#625), event + timeout, a date / time, a send window, (#627) a contact's date custom field
 *   `{ mode: 'field_date', field, relation, offset?, unit?, time?, if_passed? }`, or (#626)
 *   `{ mode: 'rules', rules, timeout_seconds? }`). An event / rules wait has lanes like a branch:
 *   `yes` = the event happened / the contact matched, `no` = timed out. An opened / clicked wait needs an
 *   email step before it. A wait step's own `wait_seconds` is an extra delay before it starts.
 */
export type StepFields = {
	wait_seconds?: number;
	weekday_only?: boolean;
	subject?: string;
	from_email?: string | null;
	preheader?: string | null;
	body_md?: string | null;
	body_blocks?: unknown;
	tag_on_open?: string | null;
	tag_on_click?: string | null;
	tag_action?: 'add' | 'remove';
	tag_name?: string;
	tag_add?: string[];
	tag_remove?: string[];
	tag_fires_triggers?: boolean;
	/** #808: email steps — tag on open / click counts only real people (a new step: on). */
	tag_real_people?: boolean;
	condition?: BranchCondition;
	action?: ActionSpec;
	wait?: WaitSpec;
};

/** Does this spec step carry YES / NO lanes? A branch, or an event / rules / activity wait (#397,
 *  #626, #809), or (#812) a date field wait that takes the "Too late" lane. */
export function specHasLanes(step: { type?: unknown; wait?: { mode?: unknown; if_passed?: unknown } | null }): boolean {
	return step.type === 'branch' || (step.type === 'wait' && waitHasLanes(step.wait));
}

/** A step inside a whole-flow spec: its type + fields, an optional local `ref` (what
 *  go-to / opened / clicked conditions point at) and, for a branch, its two lanes. */
export type StepSpec = StepFields & {
	type: StepType;
	ref?: string;
	yes?: StepSpec[];
	no?: StepSpec[];
};

export type AutomationSpec = {
	name: string;
	/** #805: the start triggers (≤ MAX_SPEC_TRIGGERS); any one enrolls a contact. [] (or only
	 *  manual ones) = started only by hand or by the API. Wins over `trigger`. */
	triggers?: TriggerSpec[];
	/** The single trigger of specs from before #805: read as `triggers: [trigger]`. `readSpec`
	 *  fills it with the first trigger (manual when there is none) and adds `triggers` only when
	 *  the automation has several. */
	trigger?: TriggerSpec;
	/** #806: 'restart' = a start trigger for a contact mid-flow moves them back to the first step. */
	reentry?: ReentryMode;
	/** #806: with 'restart' only, "Do not restart more often than every …" in seconds (60 – 30 days,
	 *  default 3600). Kept as stored when left out; refused with any other `reentry`. */
	restart_window_seconds?: number;
	/** #806: with 'restart' only, "Do not send the same email to a contact again within …" days
	 *  (0 = always send, at most 365, default 30). Kept when left out; refused otherwise. */
	resend_guard_days?: number;
	labels?: string[];
	/** #412: entry conditions — a contact who doesn't match is not enrolled (null = none). */
	entry_rules?: ConditionRuleSet | null;
	/** #812: exit goals (`$lib/automation-flow` ExitRule; a tag goal names an existing tag, stored
	 *  by id). Left out = none on a create, kept on a replace; null or [] clears them. */
	exit_rules?: ExitRule[] | null;
	steps: StepSpec[];
};

/** One problem in a spec; `path` is like `steps[2].yes[0]` or `trigger`. */
export type SpecProblem = { path: string; message: string };

export const SPEC_MAX_STEPS = 200;
/** #805: start triggers per automation (same as MAX_TRIGGERS in $lib/automation-trigger). */
export const MAX_SPEC_TRIGGERS = 10;

/** #805: a spec's start triggers with the path each problem is reported under: `triggers` when
 *  given (a list), else the old single `trigger`. Manual triggers are left out (manual = none). */
export function specTriggers(spec: Pick<AutomationSpec, 'trigger' | 'triggers'> | null | undefined): { trigger: TriggerSpec; path: string }[] {
	if (!spec || typeof spec !== 'object') return [];
	const list: { trigger: TriggerSpec; path: string }[] = Array.isArray(spec.triggers)
		? spec.triggers.map((trigger, i) => ({ trigger, path: `triggers[${i}]` }))
		: spec.trigger && typeof spec.trigger === 'object'
			? [{ trigger: spec.trigger, path: 'trigger' }]
			: [];
	return list.filter((t) => !(t.trigger && typeof t.trigger === 'object' && t.trigger.type === 'manual'));
}
/** #805: two triggers are the same when every field but `id` is (keys in any order). */
export function sameTriggerSpec(a: unknown, b: unknown): boolean {
	const manual = (t: unknown) => t === undefined || t === null || (typeof t === 'object' && (t as { type?: unknown }).type === 'manual');
	if (manual(a) || manual(b)) return manual(a) && manual(b);
	const canon = (v: unknown): unknown => {
		if (Array.isArray(v)) return v.map(canon);
		if (v && typeof v === 'object') {
			return Object.fromEntries(
				Object.keys(v as object)
					.filter((k) => k !== 'id' && (v as Record<string, unknown>)[k] !== undefined)
					.sort()
					.map((k) => [k, canon((v as Record<string, unknown>)[k])])
			);
		}
		return v;
	};
	return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}

export const TRIGGERS_ONLY_ERROR = 'This automation has several start triggers. Send `triggers`.';
export const TRIGGERS_DIFFER_ERROR =
	'`trigger` and `triggers[0]` differ. Send `triggers` (every start trigger); `trigger` is only a copy of the first one for older clients.';

/**
 * #805: the rules for a write that may carry the old single `trigger`, the list `triggers`, or
 * both (a spec read back and sent again has both). `stored` = how many start triggers the
 * automation has now (0 for a new one). Null = fine:
 * - only `triggers`: it is used;
 * - only `trigger`: used when the automation has at most one trigger, else refused;
 * - both: accepted when `trigger` is the same as `triggers[0]` (then `triggers` is used),
 *   else refused, naming the one to send.
 */
export function triggerInputProblem(input: { trigger?: unknown; triggers?: unknown }, stored: number): string | null {
	const hasOne = input.trigger !== undefined;
	const hasList = input.triggers !== undefined;
	if (hasOne && hasList) {
		const first = Array.isArray(input.triggers) ? input.triggers[0] : undefined;
		return sameTriggerSpec(input.trigger, first) ? null : TRIGGERS_DIFFER_ERROR;
	}
	if (hasOne && stored >= 2) return TRIGGERS_ONLY_ERROR;
	return null;
}

export const SPEC_MAX_DEPTH = 10;
export const NAME_MAX = 200;
export const TAG_MAX = 60;
export const REF_RE = /^[A-Za-z0-9_-]{1,40}$/;

/** The drawer's wait (value + unit) in seconds; negative / junk = 0. */
export function toSeconds(value: number, unit: string): number {
	const v = Math.max(0, Math.floor(Number.isFinite(value) ? value : 0));
	if (unit === 'weeks') return v * 604800; // #625: the wait step's delay
	if (unit === 'days') return v * 86400;
	if (unit === 'hours') return v * 3600;
	return v * 60; // minutes
}

/** Every step of a spec, depth-first (a branch, then its YES lane, then its NO lane), with
 *  its path and depth (0 = trunk). The order `readSpec` numbers refs in. */
export function walkSpec(steps: StepSpec[], base = 'steps', depth = 0): { step: StepSpec; path: string; depth: number }[] {
	const out: { step: StepSpec; path: string; depth: number }[] = [];
	if (!Array.isArray(steps)) return out;
	steps.forEach((step, i) => {
		const path = `${base}[${i}]`;
		out.push({ step, path, depth });
		if (step && typeof step === 'object' && specHasLanes(step)) {
			out.push(...walkSpec(step.yes ?? [], `${path}.yes`, depth + 1));
			out.push(...walkSpec(step.no ?? [], `${path}.no`, depth + 1));
		}
	});
	return out;
}

/** Structural problems of a spec — no database needed: name, step list, known types, lanes
 *  only on branches, refs well-formed and unique, size and nesting caps. The server's
 *  `validateSpec` adds the per-step checks (incl. that each `step_ref` resolves) and the DB
 *  ones. */
export function specStructureProblems(spec: AutomationSpec): SpecProblem[] {
	const out: SpecProblem[] = [];
	if (!spec || typeof spec !== 'object') return [{ path: '', message: 'The spec must be an object.' }];
	const name = typeof spec.name === 'string' ? spec.name.trim() : '';
	if (!name) out.push({ path: 'name', message: 'Give the automation a name.' });
	else if (name.length > NAME_MAX) out.push({ path: 'name', message: `A name can be at most ${NAME_MAX} characters.` });
	if (spec.triggers !== undefined) {
		if (!Array.isArray(spec.triggers)) out.push({ path: 'triggers', message: 'Triggers must be a list.' });
		else {
			if (spec.triggers.length > MAX_SPEC_TRIGGERS) out.push({ path: 'triggers', message: `At most ${MAX_SPEC_TRIGGERS} start triggers.` });
			spec.triggers.forEach((t, i) => {
				if (!t || typeof t !== 'object' || Array.isArray(t)) out.push({ path: `triggers[${i}]`, message: 'Each trigger must be an object.' });
			});
		}
	} else if (!spec.trigger || typeof spec.trigger !== 'object') out.push({ path: 'trigger', message: 'Set a trigger.' });
	if (spec.reentry !== undefined && !isReentryMode(spec.reentry)) {
		out.push({ path: 'reentry', message: 'Invalid re-entry policy.' });
	}
	const restartBad = restartSettingsProblem(spec.reentry ?? 'once', spec, { strict: true });
	if (restartBad) out.push(restartBad);
	if (spec.labels !== undefined && !Array.isArray(spec.labels)) out.push({ path: 'labels', message: 'Labels must be a list.' });
	if (!Array.isArray(spec.steps)) {
		out.push({ path: 'steps', message: 'Steps must be a list.' });
		return out;
	}
	const all = walkSpec(spec.steps);
	if (all.length > SPEC_MAX_STEPS) out.push({ path: 'steps', message: `At most ${SPEC_MAX_STEPS} steps.` });
	const refs = new Map<string, StepType>();
	for (const { step, path, depth } of all) {
		if (!step || typeof step !== 'object') {
			out.push({ path, message: 'Each step must be an object.' });
			continue;
		}
		if (!(STEP_TYPES as readonly string[]).includes(step.type)) {
			out.push({ path, message: `Unknown step type “${String(step.type)}” (${STEP_TYPES.join(', ')}).` });
		}
		if (depth > SPEC_MAX_DEPTH) out.push({ path, message: `Branches nest at most ${SPEC_MAX_DEPTH} deep.` });
		if (specHasLanes(step)) {
			for (const lane of ['yes', 'no'] as const) {
				if (step[lane] !== undefined && !Array.isArray(step[lane])) out.push({ path: `${path}.${lane}`, message: 'A lane must be a list of steps.' });
			}
		} else if (step.yes !== undefined || step.no !== undefined) {
			out.push({ path, message: 'Only a branch step or an event / rules wait has yes / no lanes.' });
		}
		if (step.ref !== undefined) {
			if (typeof step.ref !== 'string' || !REF_RE.test(step.ref)) {
				out.push({ path: `${path}.ref`, message: 'A ref is 1–40 letters, digits, - or _.' });
			} else if (refs.has(step.ref)) {
				out.push({ path: `${path}.ref`, message: `The ref “${step.ref}” is used twice.` });
			} else refs.set(step.ref, step.type);
		}
	}
	out.push(...specWaitEmailProblems(spec.steps));
	return out;
}

/** #625: an opened / clicked wait needs an email step before it in its path. */
export function specWaitEmailProblems(steps: StepSpec[]): SpecProblem[] {
	const nodes: (FlowStepRef & { path: string; step: StepSpec })[] = [];
	const flatten = (lane: StepSpec[], parent: number | null, label: string | null, base: string, depth: number) => {
		if (!Array.isArray(lane) || depth > SPEC_MAX_DEPTH + 1) return;
		lane.forEach((step, i) => {
			if (!step || typeof step !== 'object') return;
			const id = nodes.length + 1;
			const path = `${base}[${i}]`;
			nodes.push({ id, type: String(step.type), parent_step_id: parent, branch_label: label, position: i, path, step });
			if (specHasLanes(step)) {
				flatten(step.yes ?? [], id, 'yes', `${path}.yes`, depth + 1);
				flatten(step.no ?? [], id, 'no', `${path}.no`, depth + 1);
			}
		});
	};
	flatten(steps, null, null, 'steps', 0);
	return nodes
		.filter((n) => n.type === 'wait' && waitNeedsEmail(n.step.wait) && !previousEmailStep(nodes, n.id))
		.map((n) => ({ path: n.path, message: NO_PREVIOUS_EMAIL }));
}

/** The refs a spec defines → their step type. */
export function specRefs(spec: AutomationSpec): Map<string, StepType> {
	const refs = new Map<string, StepType>();
	for (const { step } of walkSpec(spec?.steps ?? [])) {
		if (step && typeof step.ref === 'string' && REF_RE.test(step.ref) && !refs.has(step.ref)) refs.set(step.ref, step.type);
	}
	return refs;
}
