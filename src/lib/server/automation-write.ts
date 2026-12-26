// #345: the automation builder's write layer — one function per edit, shared by the builder's
// form actions (/automations/[id]), and next the assistant, the Data API and an MCP server.
// No SvelteKit imports. Every function takes `(db, automationId, input, actor, opts)` (create
// takes no id) and returns `{ ok: true, data } | { ok: false, error }`; nothing throws for a
// user mistake. Types and the whole-flow `AutomationSpec` live in `$lib/automation-spec`.
//
// Out of scope on purpose: status changes and enrollment. Activate / pause / enroll stay in
// the route and automation-bulk.ts — this module never imports the engine (automations.ts),
// `enroll`, `sendCampaignEmail` or `activationProblem` (tests/automation-write.test.ts). The
// step-tree helpers it needs (nextStep, weekdayDueUtc) come from automation-tree.ts.
//
// `opts.draftOnly` (assistant / API callers): refuse unless the automation is draft or
// paused; a paused one with contacts mid-flow comes back as `needsApproval: true` (nothing
// written) until the caller repeats the call with `opts.approved`. The builder passes
// `draftOnly: false` — it edits live flows (the pointer is a step id, #74).
//
// `actor` says who made the edit (the builder passes the signed-in user). Nothing records it
// yet; it is in the signatures so the audit trail can be added without changing callers.

import { EDIT_MARKER_HOLD, editMarkerProblem } from '$lib/edit-marker';
import { emailStepMarker } from './edit-marker-check';
import { customFieldByKey } from './custom-fields';
import { actionConfigColumns } from './automation-action-config';
import {
	ASK_ADMIN_TO_COPY,
	NOTIFY_OUTSIDE_STEP_ADMIN_ONLY,
	WEBHOOK_ADMIN_ONLY,
	adminOnlyStepError,
	notifyHasOutside,
	parseNotify,
	parseUpdateField,
	parseWebhook
} from '$lib/automation-actions';
import { sqliteUtc } from './businessdays';
import { fromAllowed, getSettings } from './settings';
import { MAX_LABELS_PER_AUTOMATION, addLabel as insertLabel, copyLabels, listLabels, normalizeLabel, removeLabel as deleteLabel } from './automation-labels';
import { TRIGGER_METRICS, decodeCondition, normalizeCondition } from '$lib/company-metrics';
import { DEFAULT_COOLDOWN_HOURS, MAX_COOLDOWN_HOURS, PATTERN_MAX, decodeVisited, isPathOp, normalizeVisited, sitePathProblem, siteVisitRealPeople } from '$lib/site-trigger';
import { normalizeRuleSet, parseGateRules, ruleSetHasUnreadable, type ConditionRuleSet } from '$lib/condition-rules';
import { conditionRulesProblem } from './condition-eval';
import { bodyBlocksColumn, bodyIsEmpty, composeBodyFrom, renderBody, storedBlocks } from './compose-body';
import { getSignature } from './email-signature';
import { STEP_NOT_FINISHED, stepNumbers } from '$lib/automation-action-labels';
import { normalizeTierOverride } from '$lib/tier-override';
import { STEP_COLS, nextStep, weekdayDueUtc, type StepRow } from './automation-tree';
import {
	DEFAULT_WAIT,
	NO_PREVIOUS_EMAIL,
	normalizeExitRules,
	normalizeWait,
	parseExitRules,
	type ExitRule,
	parseWait,
	previousEmailStep,
	stepHasLanes,
	WAIT_RELEASE_PER_TICK,
	waitLengthSeconds,
	waitHasLanes,
	waitNeedsEmail,
	type FlowStepRef,
	type WaitingChoice,
	type WaitSpec
} from '$lib/automation-flow';
import {
	ACTION_KINDS,
	specHasLanes,
	GATE_KINDS,
	NAMED_GATE_KINDS,
	STEP_TYPES,
	TAG_MAX,
	TRIGGER_TYPES,
	VALUE_GATE_KINDS,
	specRefs,
	specStructureProblems,
	specTriggers,
	triggerInputProblem,
	walkSpec,
	type ActionKind,
	type ActionSpec,
	type AutomationSpec,
	type BranchCondition,
	type SpecProblem,
	type StepFields,
	type StepSpec,
	type StepType,
	type TriggerSpec
} from '$lib/automation-spec';
import {
	isEngagementKind,
	LINK_OPS,
	linkMatches,
	linkNeedsReview,
	normalizeEngagementConfig,
	parseEngagementConfig,
	patternValue,
	type LinkOp,
	PATTERN_REVIEW_PROBLEM,
	type EmailRef,
	type EngagementTriggerConfig,
	type ExcludeEntry
} from '$lib/engagement-trigger';
import { isSiteActivityKind, normalizeSiteActivityConfig, parseSiteActivityConfig } from '$lib/site-activity-trigger';
import { isSubscriptionKind, normalizeSubscriptionConfig, parseSubscriptionConfig } from '$lib/subscription-trigger';
import { isFormTriggerKind, normalizeFormTriggerConfig, parseFormTriggerConfig } from '$lib/form-trigger';
import { isScoreTriggerKind, normalizeAdjustScore, normalizeScoreTriggerConfig, parseAdjustScore, parseScoreTriggerConfig } from '$lib/score-trigger';
import { parseBands } from '$lib/scoring';
import { fieldsTagChanges, legacyTagColumns, stepTagChanges, tagChangesProblem, tagListProblem } from '$lib/automation-tags';
import { MAX_TRIGGERS } from '$lib/automation-trigger';
import {
	normalizeContactAdded,
	normalizeDateTrigger,
	normalizeFieldChanged,
	normalizeReplyTrigger,
	parseContactAdded,
	parseDateTrigger,
	parseFieldChanged,
	parseReplyTrigger,
	isStandardWatchField,
	triggerConfigEmailIds
} from '$lib/contact-triggers';
import { TRIGGER_COLUMNS, legacyMirror, triggersOf } from './automation-triggers';
import { repointTriggerRefs, stepTriggerRefProblem, triggerStepRefs, type TriggerStepRef } from './step-trigger-refs';
import {
	cleanResendGuard,
	cleanRestartWindow,
	isReentryMode,
	parseReentry,
	RESEND_GUARD_DEFAULT,
	restartSettingsProblem,
	RESTART_WINDOW_DEFAULT,
	type ReentryMode
} from '$lib/automation-reentry';

/** Who made an edit. `id` = users.id / api_keys.id / … for the kind. */
export type Actor = { kind: 'user' | 'assistant' | 'api' | 'mcp' | 'system'; id?: number | null };

export type WriteOpts = {
	/** Refuse unless the automation is draft or paused (assistant / API). Default false. */
	draftOnly?: boolean;
	/** With draftOnly: the user approved editing a paused automation that has contacts mid-flow. */
	approved?: boolean;
	/** #810: an admin in the builder: may add, change, delete, restore or copy a webhook step and
	 *  type a notify address outside the team. Never set by the API, MCP or the assistant. */
	admin?: boolean;
	/** #810: the request comes from the builder (a signed-in person). A member there may keep
	 *  the outside notify addresses an admin put on a step; the API, MCP and the assistant never. */
	builder?: boolean;
	/** #810: MAIL_TOKEN_KEY, to seal a webhook step's signing secret. */
	mailKey?: string;
	/** #810: the app's own hosts (a webhook may not call them); read from the settings when unset. */
	ownHosts?: string[];
	/**
	 * #833: site addresses the owner confirmed, in the builder's trigger drawer, that a click
	 * trigger should match (every click to that site), for a link condition held for review. Set
	 * only by that control's own form field; never by the API, MCP or the assistant.
	 */
	confirmSiteLinks?: string[];
};

/** #805/#833: the stored trigger id an incoming trigger names: a positive whole number (a
 *  numeric string counts, as the write coerces it), else none. One rule for the write and the
 *  held check. */
export function storedTriggerId(raw: unknown): number | undefined {
	if (raw === undefined || raw === null || raw === '') return undefined;
	const id = Number(raw);
	return Number.isInteger(id) && id > 0 ? id : undefined;
}

/** #833: why a save that writes back a link condition held for review is refused. */
export const HELD_PATTERN_ERROR =
	'This link condition needs to be set again: it was saved with a value that belongs to one recipient, and without it the link is just the site’s address. Enter the page you mean.';

/**
 * #833: while a click trigger's MAIN link is held for review (`review`: a stored pattern that is
 * only a site's address once the app's values are out), a save of THAT row may not bring back a
 * link that matches every click to the site: any non-`equals` pattern that the real matcher finds
 * matching the site's address itself (http and https, with and without the trailing slash).
 * `equals` (only the home page) and any narrower link are fine. Refused unless the owner confirmed
 * that site in the builder (`opts.confirmSiteLinks`). Only rows written under the held row's own id
 * are checked: other triggers, new rows, and a list that drops the held row are not (removing it
 * and adding a new one is a deliberate act). A held exclusion never refuses anything (exclusions
 * only narrow).
 */
function heldPatternProblem(current: { id: number; cols: TriggerCols }[], incoming: (TriggerSpec | (Omit<TriggerSpec, 'id'> & { id?: unknown }))[], opts: WriteOpts): string | null {
	const originOf = (v: string): string | null => {
		try {
			return new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`).host.toLowerCase();
		} catch {
			return null;
		}
	};
	const confirmed = new Set((opts.confirmSiteLinks ?? []).map((v) => originOf(v.trim())).filter(Boolean));
	for (const t of incoming) {
		if (!t || t.type !== 'email_clicked') continue;
		// The same id rule as the write (triggerListColumns), so a row the write keeps is checked.
		const id = storedTriggerId((t as { id?: unknown }).id);
		if (id === undefined) continue;
		const stored = current.find((c) => c.id === id);
		if (!stored || stored.cols.trigger_type !== 'email_clicked') continue;
		const held = parseEngagementConfig('email_clicked', stored.cols.trigger_config ?? null, { allowRefs: true }).link;
		if (held === 'any' || !held.review) continue;
		const host = originOf(held.value.trim());
		if (!host || confirmed.has(host)) continue;
		const link = (t as { link?: unknown }).link;
		if (!link || typeof link !== 'object') continue;
		const op = String((link as { op?: unknown }).op ?? '') as LinkOp;
		const value = typeof (link as { value?: unknown }).value === 'string' ? patternValue(String((link as { value: string }).value).trim()) : '';
		if (!value || op === 'equals' || !LINK_OPS.some((l) => l.op === op)) continue;
		const variants = [`https://${host}/`, `https://${host}`, `http://${host}/`, `http://${host}`];
		if (variants.some((v) => linkMatches(v, { op, value }))) return HELD_PATTERN_ERROR;
	}
	return null;
}

/** An automation's stored trigger row as columns, with its id (triggerCols). */
type StoredTriggerCols = { id: number; cols: TriggerCols };

/**
 * #853: does this incoming site_visit trigger write back one of the stored rows (by id, the
 * write's own id rule) with the same `trigger_path`? Then its path is not re-checked for a
 * host: a row saved before #853 (e.g. `shop.example/pricing`) keeps working, and a spec read
 * and written back unchanged is not refused for it. A changed path is checked as usual.
 */
function keepsStoredPath(current: StoredTriggerCols[] | undefined, t: TriggerSpec, path: string | null): boolean {
	if (!current?.length || path === null) return false;
	const id = storedTriggerId((t as { id?: unknown }).id);
	if (id === undefined) return false;
	const stored = current.find((c) => c.id === id);
	return !!stored && stored.cols.trigger_type === 'site_visit' && stored.cols.trigger_path === path;
}

/** #853: `opts` with `current` kept only for the first trigger of a list naming a given id. */
function firstUseOpts<O extends { current?: StoredTriggerCols[] }>(opts: O, t: TriggerSpec, seen: Set<number>): O {
	const id = storedTriggerId((t as { id?: unknown } | null)?.id);
	if (id === undefined) return opts;
	if (seen.has(id)) return { ...opts, current: undefined };
	seen.add(id);
	return opts;
}

export type WriteFailure = {
	ok: false;
	error: string;
	/** 404 = the automation / step doesn't exist; 409 = draftOnly and it isn't draft or paused. */
	status?: 400 | 404 | 409 | 500;
	/** draftOnly: paused with active enrollments — nothing written; repeat with `approved`. */
	needsApproval?: true;
	activeEnrollments?: number;
	/** createFromSpec: every problem found by validateSpec. */
	problems?: SpecProblem[];
};

export type WriteResult<T = null> = { ok: true; data: T } | WriteFailure;

const fail = (error: string, status?: 400 | 404 | 409 | 500): WriteFailure => (status ? { ok: false, error, status } : { ok: false, error });

type AutomationRow = { id: number; name: string; status: string };

/** The automation, or a failure: missing (404), or — with draftOnly — not editable. */
async function guard(db: D1Database, automationId: number, opts: WriteOpts): Promise<{ ok: true; automation: AutomationRow } | WriteFailure> {
	const a = await db.prepare('SELECT id, name, status FROM automations WHERE id = ?').bind(automationId).first<AutomationRow>();
	if (!a) return fail('Automation not found.', 404);
	if (!opts.draftOnly) return { ok: true, automation: a };
	if (a.status !== 'draft' && a.status !== 'paused') {
		return fail(`“${a.name}” is ${a.status}. Only draft or paused automations can be edited this way — pause it first.`, 409);
	}
	if (a.status === 'paused' && !opts.approved) {
		const n = await db
			.prepare("SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ? AND status = 'active'")
			.bind(automationId)
			.first<{ n: number }>();
		if ((n?.n ?? 0) > 0) {
			return {
				ok: false,
				needsApproval: true,
				activeEnrollments: n!.n,
				error: `“${a.name}” is paused with ${n!.n} contact${n!.n === 1 ? '' : 's'} mid-flow — approve the edit first.`
			};
		}
	}
	return { ok: true, automation: a };
}

// ── Automation-level edits ───────────────────────────────────────────────────────────────

type TriggerCols = {
	trigger_type: string;
	trigger_list_id: number | null;
	trigger_metric: string | null;
	trigger_direction: string | null;
	trigger_threshold: number | null;
	trigger_site_id: number | null;
	trigger_path_op: string | null;
	trigger_path: string | null;
	trigger_cooldown_hours: number | null;
	trigger_stage_id: number | null;
	/** #412: JSON config of the newer kinds (email_opened / email_clicked, #434 site_activity, #444 subscription_changed); NULL for the rest. */
	trigger_config: string | null;
};

/** #412: an engagement trigger's config → its stored JSON, after checking every campaign /
 *  email step / list it names still exists. `refs` (whole-flow specs) lets `step_ref` name
 *  one of the spec's own email steps; it is stored as-is and swapped for the real id by
 *  `resolveConfigRefs` once the steps exist. */
async function engagementConfigColumn(
	db: D1Database,
	t: TriggerSpec,
	refs?: Map<string, StepType>
): Promise<{ ok: true; json: string } | WriteFailure> {
	const kind = t.type as 'email_opened' | 'email_clicked';
	const r = normalizeEngagementConfig(kind, t as unknown as Record<string, unknown>, { allowRefs: !!refs });
	if (!r.ok) return fail(r.error);
	const cfg = r.config;
	const checkEmail = async (ref: EmailRef | ExcludeEntry, where: string): Promise<string | null> => {
		if (ref === 'any' || 'link' in ref) return null;
		if ('campaign_id' in ref) {
			const c = await db
				.prepare('SELECT id FROM campaigns WHERE id = ? AND automation_step_id IS NULL')
				.bind(ref.campaign_id)
				.first();
			return c ? null : `${where}: that campaign no longer exists.`;
		}
		if ('step_id' in ref) {
			const s = await db.prepare("SELECT id FROM automation_steps WHERE id = ? AND type = 'email'").bind(ref.step_id).first();
			return s ? null : `${where}: that email step no longer exists.`;
		}
		if ('step_ref' in ref) return refs?.get(ref.step_ref) === 'email' ? null : `${where}: no email step has the ref “${ref.step_ref}”.`;
		return null;
	};
	const e = await checkEmail(cfg.email, 'Trigger email');
	if (e) return fail(e);
	for (const [i, x] of cfg.exclude.entries()) {
		const p = await checkEmail(x, `Condition ${i + 1}`);
		if (p) return fail(p);
	}
	if (cfg.list_id && !(await db.prepare('SELECT id FROM lists WHERE id = ?').bind(cfg.list_id).first())) {
		return fail('The trigger’s list, segment or tag no longer exists.');
	}
	return { ok: true, json: JSON.stringify(cfg) };
}

/** #412: swap the `step_ref` entries of a stored engagement config for real step ids
 *  (whole-flow create / replace). An unknown ref is left out of the excludes; as the main
 *  email it falls back to 'any' (validation already refused that case). */
function resolveConfigRefs(json: string | null, ids: Map<string, number>): string | null {
	if (!json) return json;
	let cfg: EngagementTriggerConfig;
	try {
		cfg = JSON.parse(json);
	} catch {
		return json;
	}
	const fix = <T extends EmailRef | ExcludeEntry>(r: T): T | null => {
		if (r && typeof r === 'object' && 'step_ref' in r) {
			const id = ids.get(r.step_ref);
			return id ? ({ step_id: id } as T) : null;
		}
		return r;
	};
	cfg.email = fix(cfg.email) ?? 'any';
	cfg.exclude = (cfg.exclude ?? []).map(fix).filter((x): x is ExcludeEntry => x !== null);
	return JSON.stringify(cfg);
}

/** #412: rewrite every `{ step_id }` of a stored config through `map` (duplicate → the copies,
 *  readSpec → refs). Unparseable JSON comes back unchanged. */
function remapConfigSteps(
	json: string,
	map: (stepId: number) => number | { step_ref: string }
): string {
	let cfg: EngagementTriggerConfig;
	try {
		cfg = JSON.parse(json);
	} catch {
		return json;
	}
	const fix = <T extends EmailRef | ExcludeEntry>(r: T): T => {
		if (r && typeof r === 'object' && 'step_id' in r) {
			const to = map(r.step_id);
			return (typeof to === 'number' ? { step_id: to } : to) as T;
		}
		return r;
	};
	if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return json;
	// #808: only the keys the config has (a config without `email` / `exclude` gains none).
	const out: Record<string, unknown> = { ...cfg };
	if ('email' in cfg) out.email = fix(cfg.email);
	if (Array.isArray(cfg.exclude)) out.exclude = cfg.exclude.map(fix);
	const s = JSON.stringify(out);
	return s === JSON.stringify(cfg) ? json : s;
}

/** A trigger → the automations.trigger_* columns, with the builder's validation. */
async function triggerColumns(
	db: D1Database,
	t: TriggerSpec,
	opts: { refs?: Map<string, StepType>; stored?: boolean; current?: StoredTriggerCols[] } = {}
): Promise<{ ok: true; cols: TriggerCols } | WriteFailure> {
	const type = String(t?.type ?? 'manual');
	if (!(TRIGGER_TYPES as readonly string[]).includes(type)) return fail('Invalid trigger type.');
	const cols: TriggerCols = {
		trigger_type: type,
		trigger_list_id: null,
		trigger_metric: null,
		trigger_direction: null,
		trigger_threshold: null,
		trigger_site_id: null,
		trigger_path_op: null,
		trigger_path: null,
		trigger_cooldown_hours: null,
		trigger_stage_id: null,
		trigger_config: null
	};
	// #412: "Opens an email" / "Clicks a link in an email" — fired by the Postmark webhook.
	if (isEngagementKind(type)) {
		const c = await engagementConfigColumn(db, t, opts.refs);
		if (!c.ok) return c;
		cols.trigger_config = c.json;
	}
	// #434: "Visits the site often" — counted at ingest (/api/track); the other kinds' columns stay NULL.
	if (isSiteActivityKind(type)) {
		const r = normalizeSiteActivityConfig(t as unknown as Record<string, unknown>);
		if (!r.ok) return fail(r.error);
		if (r.config.site_id !== null && !(await db.prepare('SELECT id FROM tracking_sites WHERE id = ?').bind(r.config.site_id).first())) {
			return fail('That tracking site no longer exists.');
		}
		cols.trigger_config = JSON.stringify(r.config);
	}
	// #444: "Subscription changes" — fired by the unsubscribe / resubscribe / bounce / topic writes.
	if (isSubscriptionKind(type)) {
		const r = normalizeSubscriptionConfig(t as unknown as Record<string, unknown>);
		if (!r.ok) return fail(r.error);
		if (
			r.config.topic_list_id !== null &&
			!(await db.prepare("SELECT id FROM lists WHERE id = ? AND kind = 'list'").bind(r.config.topic_list_id).first())
		) {
			return fail('That topic list no longer exists.');
		}
		cols.trigger_config = JSON.stringify(r.config);
	}
	// #467: "Score changes" — fired from the changes the scoring engine records.
	if (isScoreTriggerKind(type)) {
		const r = normalizeScoreTriggerConfig(t as unknown as Record<string, unknown>);
		if (!r.ok) return fail(r.error);
		const score = await db.prepare('SELECT bands FROM score_defs WHERE id = ?').bind(r.config.score_id).first<{ bands: string | null }>();
		if (!score) return fail('That score no longer exists.');
		if (r.config.mode === 'enters_band') {
			const band = parseBands(score.bands).find((b) => b.label.toLowerCase() === (r.config.band ?? '').toLowerCase());
			if (!band) return fail('That band is not one of the score’s bands.');
			r.config.band = band.label;
		}
		cols.trigger_config = JSON.stringify(r.config);
	}
	// #516: "Form submitted" — fired by handleSubmission (form-submit.ts) after the contact write.
	if (isFormTriggerKind(type)) {
		const r = normalizeFormTriggerConfig(t as unknown as Record<string, unknown>);
		if (!r.ok) return fail(r.error);
		if (r.config.form_id !== null && !(await db.prepare('SELECT id FROM forms WHERE id = ?').bind(r.config.form_id).first())) {
			return fail('That form no longer exists.');
		}
		cols.trigger_config = JSON.stringify(r.config);
	}
	if (type === 'list_added') {
		cols.trigger_list_id = Number(t.list_id) || null;
		if (!cols.trigger_list_id) return fail('Choose a list/segment for the “added to list” trigger.');
	}
	// #808: the triggers about the contact itself ($lib/contact-triggers, docs/automation-triggers.md).
	if (type === 'tag_removed') {
		cols.trigger_list_id = Number(t.list_id) || null;
		const tag = cols.trigger_list_id
			? await db.prepare("SELECT id FROM lists WHERE id = ? AND kind = 'tag'").bind(cols.trigger_list_id).first()
			: null;
		if (!tag) return fail('Choose a tag for the “tag is removed” trigger.');
	}
	if (type === 'contact_added') {
		const r = normalizeContactAdded(t as unknown as Record<string, unknown>);
		if (!r.ok) return fail(r.error);
		cols.trigger_config = JSON.stringify(r.config);
	}
	if (type === 'replied') {
		const r = normalizeReplyTrigger(t as unknown as Record<string, unknown>, { allowRefs: !!opts.refs });
		if (!r.ok) return fail(r.error);
		const e = r.config.email;
		if (e !== 'any') {
			if ('campaign_id' in e && !(await db.prepare('SELECT id FROM campaigns WHERE id = ? AND automation_step_id IS NULL').bind(e.campaign_id).first())) {
				return fail('Reply trigger: that campaign no longer exists.');
			}
			if ('step_id' in e && !(await db.prepare("SELECT id FROM automation_steps WHERE id = ? AND type = 'email'").bind(e.step_id).first())) {
				return fail('Reply trigger: that email step no longer exists.');
			}
			if ('step_ref' in e && opts.refs?.get(e.step_ref) !== 'email') return fail(`Reply trigger: no email step has the ref “${e.step_ref}”.`);
		}
		cols.trigger_config = JSON.stringify(r.config);
	}
	if (type === 'field_changed') {
		const r = normalizeFieldChanged(t as unknown as Record<string, unknown>);
		if (!r.ok) return fail(r.error);
		// A standard field, or a defined custom field that isn't archived (checked again on activate).
		if (!isStandardWatchField(r.config.field)) {
			const cf = await customFieldByKey(db, r.config.field);
			if (!cf) return fail(`There is no field “${r.config.field}”. Choose a custom field or a contact field.`);
			if (cf.archived_at) return fail(`“${cf.label}” is archived. Choose an active field.`);
		}
		cols.trigger_config = JSON.stringify(r.config);
	}
	if (type === 'date_arrives') {
		const r = normalizeDateTrigger(t as unknown as Record<string, unknown>);
		if (!r.ok) return fail(r.error);
		// Like the date-field wait (#627): a defined, active custom field of type date.
		const cf = await customFieldByKey(db, r.config.field);
		if (!cf) return fail('That custom field no longer exists. Choose a date field.');
		if (cf.type !== 'date') return fail(`“${cf.label}” is not a date field. Choose a custom field of type Date.`);
		if (cf.archived_at) return fail(`“${cf.label}” is archived. Choose an active date field.`);
		cols.trigger_config = JSON.stringify(r.config);
	}
	// #170: "Company metric crossed" — evaluated after each integration sync.
	if (type === 'company_metric') {
		const metric = String(t.metric ?? '');
		if (!TRIGGER_METRICS.some((m) => m.key === metric)) return fail('Choose a company metric for the trigger.');
		cols.trigger_metric = metric;
		cols.trigger_direction = t.direction === 'below' ? 'below' : 'above';
		const threshold = t.threshold === null || t.threshold === undefined ? NaN : Number(t.threshold);
		if (!Number.isFinite(threshold)) return fail('Set a numeric threshold for the trigger.');
		cols.trigger_threshold = threshold;
	}
	// #154: "Visits a page" — evaluated at ingest (/api/track), per-contact cooldown.
	if (type === 'site_visit') {
		if (t.site_id !== null && t.site_id !== undefined) {
			const siteId = Number(t.site_id);
			const site = Number.isInteger(siteId)
				? await db.prepare('SELECT id FROM tracking_sites WHERE id = ?').bind(siteId).first<{ id: number }>()
				: null;
			if (!site) return fail('That tracking site no longer exists.');
			cols.trigger_site_id = siteId;
		}
		const pathOp = String(t.path_op ?? 'contains');
		// #808: 'any' = every page (no path).
		if (pathOp !== 'any' && !isPathOp(pathOp)) return fail('Choose how the page path is matched.');
		cols.trigger_path_op = pathOp;
		cols.trigger_path = pathOp === 'any' ? null : String(t.path ?? '').trim().slice(0, PATTERN_MAX);
		if (pathOp !== 'any' && !cols.trigger_path) return fail('Set the page path for the “visits a page” trigger, or choose any page.');
		// #853: the pattern is a path; the site is picked in its own field. A stored row is only
		// re-read here (activation checks), never refused for it, and neither is a write that
		// brings back a stored row (by id) with its path unchanged (like heldPatternProblem, #833).
		if (pathOp !== 'any' && !opts.stored && !keepsStoredPath(opts.current, t, cols.trigger_path)) {
			const hostProblem = sitePathProblem(cols.trigger_path);
			if (hostProblem) return fail(hostProblem);
		}
		// #808 "Count only real people": always stored (a stored trigger without it reads as off);
		// a new trigger that leaves it out gets it on.
		cols.trigger_config = JSON.stringify({ real_people: t.real_people === undefined || t.real_people === null ? true : t.real_people !== false });
		const cooldown = t.cooldown_hours === null || t.cooldown_hours === undefined ? DEFAULT_COOLDOWN_HOURS : Number(t.cooldown_hours);
		if (!Number.isInteger(cooldown) || cooldown < 0 || cooldown > MAX_COOLDOWN_HOURS) {
			return fail('Cooldown must be a whole number of hours (0 or more).');
		}
		cols.trigger_cooldown_hours = cooldown;
	}
	// #207: "Enters a pipeline stage" — fired by pipeline.ts on every add/move into the stage.
	if (type === 'pipeline_stage_entered') {
		cols.trigger_stage_id = Number(t.stage_id) || null;
		const stage = cols.trigger_stage_id
			? await db.prepare('SELECT id FROM pipeline_stages WHERE id = ?').bind(cols.trigger_stage_id).first<{ id: number }>()
			: null;
		if (!stage) return fail('Choose a pipeline stage for the trigger.');
	}
	return { ok: true, cols };
}

/** Create a draft automation (never active). Triggers default to none (manual only), re-entry
 *  to once. #805: `triggers` (a list) wins over the single `trigger`. */
/** #812: columns a template draft sets in the same INSERT as the automation (its template, the
 *  settings it was made with, and its exit goals, already validated). */
export type AutomationExtra = { template_key?: string | null; template_settings?: string | null; exit_rules?: string | null };

export async function createAutomation(
	db: D1Database,
	input: {
		name: string;
		trigger?: TriggerSpec;
		triggers?: TriggerSpec[];
		reentry?: ReentryMode;
		restart_window_seconds?: number;
		resend_guard_days?: number;
	},
	actor: Actor,
	opts: { refs?: Map<string, StepType>; extra?: AutomationExtra } = {}
): Promise<WriteResult<{ automation_id: number }>> {
	void actor;
	const name = String(input.name ?? '').trim();
	if (!name) return fail('Give the automation a name.');
	if (input.reentry !== undefined && !isReentryMode(input.reentry)) return fail('Invalid re-entry policy.');
	// #806: the restart settings only with 'restart'; checked before anything is written.
	const bad = restartSettingsProblem(input.reentry ?? 'once', input);
	if (bad) return fail(bad.message);
	const window = cleanRestartWindow(input.restart_window_seconds) ?? RESTART_WINDOW_DEFAULT;
	const resend = cleanResendGuard(input.resend_guard_days) ?? RESEND_GUARD_DEFAULT;
	const t = await triggerListColumns(db, input.triggers ?? (input.trigger ? [input.trigger] : []), opts);
	if (!t.ok) return t;
	// A new automation never takes ids from a spec (they belong to another automation).
	// Inserted as manual, then the trigger rows, then the copy of the first one (#805).
	const row = await db
		.prepare(
			`INSERT INTO automations (name, status, trigger_type, reentry, restart_window_seconds, resend_guard_days, template_key, template_settings, exit_rules)
			 VALUES (?, 'draft', 'manual', ?, ?, ?, ?, ?, ?) RETURNING id`
		)
		.bind(name, input.reentry ?? 'once', window, resend, opts.extra?.template_key ?? null, opts.extra?.template_settings ?? null, opts.extra?.exit_rules ?? null)
		.first<{ id: number }>();
	await writeTriggerRows(db, row!.id, t.cols.map((c) => ({ cols: c.cols })));
	return { ok: true, data: { automation_id: row!.id } };
}

/** #805: every trigger of a list validated (manual ones dropped, at most MAX_TRIGGERS), each
 *  with the stored `id` it says it is (a positive whole number, else none). */
async function triggerListColumns(
	db: D1Database,
	list: TriggerSpec[],
	opts: { refs?: Map<string, StepType>; current?: StoredTriggerCols[] } = {}
): Promise<{ ok: true; cols: { id?: number; cols: TriggerCols; omitsRealPeople?: boolean }[] } | WriteFailure> {
	if (!Array.isArray(list)) return fail('Triggers must be a list.');
	const real = list.filter((t) => !(t && typeof t === 'object' && t.type === 'manual'));
	if (real.length > MAX_TRIGGERS) return fail(`An automation can have at most ${MAX_TRIGGERS} start triggers.`);
	const out: { id?: number; cols: TriggerCols; omitsRealPeople?: boolean }[] = [];
	// #853: only the first entry naming a stored id may skip the host check (keepsStoredPath);
	// a repeat of that id is written as a new row, so it is checked like one.
	const seen = new Set<number>();
	for (const [i, t] of real.entries()) {
		const r = await triggerColumns(db, t, firstUseOpts(opts, t, seen));
		if (!r.ok) return real.length > 1 ? fail(`Trigger ${i + 1}: ${r.error}`, r.status) : r;
		const id = storedTriggerId((t as { id?: unknown }).id);
		const omits = omitsRealPeople(t); // #808
		out.push(id !== undefined ? { id, cols: r.cols, omitsRealPeople: omits } : { cols: r.cols, omitsRealPeople: omits });
	}
	return { ok: true, cols: out };
}

/** #805: pair incoming triggers with the stored rows. An incoming `id` that is one of this
 *  automation's rows keeps that row; then a trigger with no id (or an id that isn't one of
 *  this automation's) that is the same type with the same settings as a still unpaired row
 *  keeps that row; anything else is new. A kept row keeps
 *  its segment baseline, pending triggers and cooldown / once-per-email records; unpaired
 *  stored rows are removed by writeTriggerRows. */
export function matchTriggerRows(
	current: { id: number; cols: TriggerCols }[],
	incoming: { id?: number; cols: TriggerCols; omitsRealPeople?: boolean }[]
): { id?: number; cols: TriggerCols }[] {
	// #808: an incoming trigger that left "Count only real people" out keeps the stored row's
	// value (and is compared with it that way); a new one keeps the default (on).
	const keep = (t: { cols: TriggerCols; omitsRealPeople?: boolean }, stored: TriggerCols) =>
		t.omitsRealPeople ? withRealPeople(t.cols, storedRealPeople(stored)) : t.cols;
	const free = new Set(current.map((c) => c.id));
	// An id that isn't one of this automation's rows (a spec copied from another automation, a
	// stale read) counts as no id, so the "identical trigger keeps its row" rule still applies.
	const byId = incoming.map((t) => {
		if (t.id === undefined || !free.has(t.id)) return null;
		free.delete(t.id);
		return t.id;
	});
	const same = (a: TriggerCols, b: TriggerCols) => TRIGGER_COLUMNS.every((k) => (a[k] ?? null) === (b[k] ?? null));
	return incoming.map((t, i) => {
		const kept = byId[i];
		if (kept !== null) return { id: kept, cols: keep(t, current.find((c) => c.id === kept)!.cols) };
		const hit = current.find((c) => free.has(c.id) && same(c.cols, keep(t, c.cols)));
		if (!hit) return { cols: t.cols };
		free.delete(hit.id);
		return { id: hit.id, cols: keep(t, hit.cols) };
	});
}

/** #808: does changing a stored trigger to `next` make its state meaningless? A new type; for
 *  "Date arrives" another field, relation or every-year setting; for "Field changes" another
 *  field. (The time of day and the number of days keep it.) */
export function triggerStateResets(prev: TriggerCols, next: TriggerCols): boolean {
	if (prev.trigger_type !== next.trigger_type) return true;
	if (next.trigger_type === 'date_arrives') {
		const a = parseDateTrigger(prev.trigger_config);
		const b = parseDateTrigger(next.trigger_config);
		return a?.field !== b?.field || a?.relation !== b?.relation || a?.yearly !== b?.yearly;
	}
	if (next.trigger_type === 'field_changed') return parseFieldChanged(prev.trigger_config)?.field !== parseFieldChanged(next.trigger_config)?.field;
	return false;
}

/** #808: the statements that clear one trigger's state (poll position, fire and cooldown records,
 *  queued contacts, segment baseline, the starts it held while paused) and date it as made
 *  `now`, so it starts like a trigger just turned on: nothing from before fires. */
function resetTriggerState(db: D1Database, triggerId: number, now: string): D1PreparedStatement[] {
	return [
		...[
			'trigger_poll_state',
			'trigger_once_fires',
			'trigger_contact_queue',
			'trigger_site_fires',
			'trigger_engagement_fires',
			'trigger_segment_members',
			'trigger_segment_state',
			'automation_pending_triggers'
		].map(
			(table) => db.prepare(`DELETE FROM ${table} WHERE trigger_id = ?`).bind(triggerId)
		),
		db.prepare('UPDATE automation_triggers SET created_at = ? WHERE id = ?').bind(now, triggerId)
	];
}

/** #808: the trigger kinds with "Count only real people". */
const REAL_PEOPLE_KINDS = ['email_opened', 'email_clicked', 'site_visit', 'site_activity'];

/** #808: does this trigger input leave "Count only real people" out? (opens: also the older
 *  `ignore_proxy_opens`, which is the same switch). */
function omitsRealPeople(t: TriggerSpec): boolean {
	if (!t || typeof t !== 'object' || !REAL_PEOPLE_KINDS.includes(String(t.type))) return false;
	if (t.real_people !== undefined && t.real_people !== null) return false;
	return !(t.type === 'email_opened' && t.ignore_proxy_opens !== undefined && t.ignore_proxy_opens !== null);
}

/** #808: a stored trigger's "Count only real people" (null for kinds without it). */
function storedRealPeople(c: TriggerCols): boolean | null {
	if (c.trigger_type === 'email_opened' || c.trigger_type === 'email_clicked') return parseEngagementConfig(c.trigger_type, c.trigger_config).real_people;
	if (c.trigger_type === 'site_visit') return siteVisitRealPeople(c.trigger_config);
	if (c.trigger_type === 'site_activity') return parseSiteActivityConfig(c.trigger_config).real_people;
	return null;
}

/** #808: trigger columns with "Count only real people" set to `value` (null = unchanged). */
function withRealPeople(c: TriggerCols, value: boolean | null): TriggerCols {
	if (value === null || !REAL_PEOPLE_KINDS.includes(c.trigger_type)) return c;
	let cfg: Record<string, unknown> = {};
	try {
		const v = c.trigger_config ? JSON.parse(c.trigger_config) : {};
		if (v && typeof v === 'object') cfg = v;
	} catch {
		cfg = {};
	}
	cfg.real_people = value;
	if (c.trigger_type === 'email_opened') cfg.ignore_proxy_opens = value;
	return { ...c, trigger_config: JSON.stringify(cfg) };
}

/** #805: make an automation's trigger rows these, in this order. An item with an `id` updates
 *  that row (it keeps its id, and so its segment baseline); one without is added; rows not
 *  listed are removed. Then the first trigger is copied to the old `automations.trigger_*`. */
async function writeTriggerRows(db: D1Database, automationId: number, items: { id?: number; cols: TriggerCols }[]): Promise<number[]> {
	const stored = new Map((await triggerCols(db, automationId)).map((c) => [c.id, c.cols]));
	const existing = new Set(stored.keys());
	// #808: a kept row whose type or key settings change starts over, as if just turned on.
	const nowText = sqliteUtc(new Date());
	const set = TRIGGER_COLUMNS.map((c) => `${c} = ?`).join(', ');
	const values = (c: TriggerCols) => TRIGGER_COLUMNS.map((k) => c[k]);
	const kept = new Set<number>();
	const stmts: D1PreparedStatement[] = [];
	items.forEach((item, i) => {
		if (item.id && existing.has(item.id)) {
			kept.add(item.id);
			stmts.push(db.prepare(`UPDATE automation_triggers SET position = ?, ${set} WHERE id = ?`).bind(i, ...values(item.cols), item.id));
			const prev = stored.get(item.id)!;
			if (triggerStateResets(prev, item.cols)) stmts.push(...resetTriggerState(db, item.id, nowText));
			// Any other edit of a "Field changes" trigger (its "changes to" value included) drops the
			// starts still queued for it: they were seen under the old settings.
			else if (item.cols.trigger_type === 'field_changed' && prev.trigger_config !== item.cols.trigger_config) {
				stmts.push(db.prepare('DELETE FROM trigger_contact_queue WHERE trigger_id = ?').bind(item.id));
			}
		} else {
			stmts.push(
				db
					.prepare(`INSERT INTO automation_triggers (automation_id, position, ${TRIGGER_COLUMNS.join(', ')}) VALUES (?, ?, ${TRIGGER_COLUMNS.map(() => '?').join(', ')})`)
					.bind(automationId, i, ...values(item.cols))
			);
		}
	});
	const gone = [...existing].filter((id) => !kept.has(id));
	if (gone.length) stmts.unshift(db.prepare('DELETE FROM automation_triggers WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(gone)));
	stmts.push(legacyMirror(db, automationId));
	await db.batch(stmts);
	return (await db.prepare('SELECT id FROM automation_triggers WHERE automation_id = ? ORDER BY position, id').bind(automationId).all<{ id: number }>()).results.map(
		(r) => r.id
	);
}

export async function renameAutomation(
	db: D1Database,
	automationId: number,
	input: { name: string },
	actor: Actor,
	opts: WriteOpts = {}
): Promise<WriteResult> {
	void actor;
	const name = String(input.name ?? '').trim();
	if (!name) return fail('Name cannot be empty.');
	const g = await guard(db, automationId, opts);
	if (!g.ok) return g;
	await db.prepare('UPDATE automations SET name = ? WHERE id = ?').bind(name, automationId).run();
	return { ok: true, data: null };
}

/** #805: setTrigger on an automation with several start triggers, without naming one. */
export const SEVERAL_TRIGGERS_ERROR = 'This automation has several start triggers. Edit, add or remove them one at a time.';

/** Set the only trigger (every type, with its fields): the automation's start triggers become
 *  just this one (manual = none). Kept for callers that think in one trigger (#805). */
export async function setTrigger(
	db: D1Database,
	automationId: number,
	input: TriggerSpec,
	actor: Actor,
	opts: WriteOpts = {}
): Promise<WriteResult> {
	// The one stored trigger (if that is all there is) keeps its row unless the input names another.
	// With several stored, a call that names none of them is refused: it would replace them all.
	const current = input && input.id === undefined ? await triggerCols(db, automationId) : [];
	if (current.length >= 2) return fail(SEVERAL_TRIGGERS_ERROR);
	const one = current.length === 1 && input.type !== 'manual' ? { ...input, id: current[0].id } : input;
	const r = await setTriggers(db, automationId, { triggers: [one] }, actor, opts);
	return r.ok ? { ok: true, data: null } : r;
}

/** #805: replace every start trigger (in order; manual ones dropped, [] = started only by hand). */
export async function setTriggers(
	db: D1Database,
	automationId: number,
	input: { triggers: TriggerSpec[] },
	actor: Actor,
	opts: WriteOpts = {}
): Promise<WriteResult<{ trigger_ids: number[] }>> {
	void actor;
	// #853: the stored rows first, so a row written back with its path unchanged isn't re-checked.
	const current = await triggerCols(db, automationId);
	const t = await triggerListColumns(db, input.triggers, { current });
	if (!t.ok) return t;
	const g = await guard(db, automationId, opts);
	if (!g.ok) return g;
	// Paired with the stored rows by id, then by being the same trigger (matchTriggerRows).
	const held = heldPatternProblem(current, input.triggers, opts);
	if (held) return fail(held);
	return { ok: true, data: { trigger_ids: await writeTriggerRows(db, automationId, matchTriggerRows(current, t.cols)) } };
}

/** #805: add one start trigger at the end. */
export async function addTrigger(
	db: D1Database,
	automationId: number,
	input: TriggerSpec,
	actor: Actor,
	opts: WriteOpts = {}
): Promise<WriteResult<{ trigger_id: number }>> {
	void actor;
	if (!input || input.type === 'manual') return fail('Choose what starts the automation.');
	const t = await triggerColumns(db, input);
	if (!t.ok) return t;
	const g = await guard(db, automationId, opts);
	if (!g.ok) return g;
	const current = await triggerCols(db, automationId);
	if (current.length >= MAX_TRIGGERS) return fail(`An automation can have at most ${MAX_TRIGGERS} start triggers.`);
	const ids = await writeTriggerRows(db, automationId, [...current, { cols: t.cols }]);
	return { ok: true, data: { trigger_id: ids[ids.length - 1] } };
}

/** #805: change one start trigger in place (it keeps its id and place). Manual = remove it. */
export async function updateTrigger(
	db: D1Database,
	automationId: number,
	input: { trigger_id: number; trigger: TriggerSpec },
	actor: Actor,
	opts: WriteOpts = {}
): Promise<WriteResult> {
	if (input.trigger?.type === 'manual') return removeTrigger(db, automationId, { trigger_id: input.trigger_id }, actor, opts);
	void actor;
	// #853: this row, written back with its path unchanged, isn't re-checked for a host.
	const current = await triggerCols(db, automationId);
	const t = await triggerColumns(db, { ...input.trigger, id: input.trigger_id }, { current });
	if (!t.ok) return t;
	const g = await guard(db, automationId, opts);
	if (!g.ok) return g;
	const at = current.findIndex((c) => c.id === input.trigger_id);
	if (at < 0) return fail('That trigger no longer exists.', 404);
	const held = heldPatternProblem(current, [{ ...input.trigger, id: input.trigger_id }], opts);
	if (held) return fail(held);
	await writeTriggerRows(db, automationId, current.map((c, i) => (i === at ? { id: c.id, cols: t.cols } : c)));
	return { ok: true, data: null };
}

/** #805: remove one start trigger. Removing the last leaves "only when someone is added by hand". */
export async function removeTrigger(
	db: D1Database,
	automationId: number,
	input: { trigger_id: number },
	actor: Actor,
	opts: WriteOpts = {}
): Promise<WriteResult> {
	void actor;
	const g = await guard(db, automationId, opts);
	if (!g.ok) return g;
	const current = await triggerCols(db, automationId);
	if (!current.some((c) => c.id === input.trigger_id)) return fail('That trigger no longer exists.', 404);
	await writeTriggerRows(db, automationId, current.filter((c) => c.id !== input.trigger_id));
	return { ok: true, data: null };
}

/** #805: an automation's stored triggers as columns (in order), with their ids. */
async function triggerCols(db: D1Database, automationId: number): Promise<StoredTriggerCols[]> {
	return (await triggersOf(db, automationId)).map((r) => ({
		id: r.id,
		cols: Object.fromEntries(TRIGGER_COLUMNS.map((c) => [c, r[c] ?? null])) as TriggerCols
	}));
}

/** #412: why an entry-condition rule set can't be stored, or null. Same checks as a
 *  Condition step's rules, except email-step rules (an entry check runs before the contact
 *  has received anything from this automation). */
export async function entryRulesProblem(db: D1Database, automationId: number, set: ConditionRuleSet | null): Promise<string | null> {
	if (!set) return null;
	if (set.rules.some((r) => r.field === 'step_opened' || r.field === 'step_clicked')) {
		return 'Entry conditions can’t use “opened / clicked email step” rules.';
	}
	// #516: a form answer is read from the pass's submission, which doesn't exist before entry.
	if (set.rules.some((r) => r.field === 'form_answer')) {
		return 'Entry conditions can’t use “answer to a form question” rules — use the trigger’s answer filter.';
	}
	const p = await conditionRulesProblem(db, automationId, set);
	return p ? `Entry conditions: ${p}` : null;
}

/** #412: entry conditions for every trigger kind — the whole rule set, replaced (null or no
 *  rules = none). enroll() skips a contact who doesn't match. */
export async function setEntryRules(
	db: D1Database,
	automationId: number,
	input: { rules: unknown },
	actor: Actor,
	opts: WriteOpts = {}
): Promise<WriteResult<{ count: number }>> {
	void actor;
	const raw = input.rules;
	const set = raw === null || raw === undefined || raw === '' ? null : normalizeRuleSet(raw);
	if (raw && typeof raw === 'object' && Array.isArray((raw as { rules?: unknown }).rules) && (raw as { rules: unknown[] }).rules.length > 0 && !set) {
		return fail('Entry conditions: invalid rules.');
	}
	const g = await guard(db, automationId, opts);
	if (!g.ok) return g;
	const problem = await entryRulesProblem(db, automationId, set);
	if (problem) return fail(problem);
	await db
		.prepare('UPDATE automations SET entry_rules = ? WHERE id = ?')
		.bind(set ? JSON.stringify(set) : null, automationId)
		.run();
	return { ok: true, data: { count: set?.rules.length ?? 0 } };
}

/** Re-entry policy: 'once' (any prior pass blocks re-enrollment — the default),
 *  'multiple' (a contact can re-enter after a pass ends; one active pass at a time) or, #806,
 *  'restart' (also: a start trigger for a contact mid-flow moves them back to the first step).
 *  `restart_window_seconds` ("Do not restart more often than every …") and `resend_guard_days`
 *  ("Do not send the same email to a contact again within …") are kept when left out, and only
 *  accepted with 'restart'. Everything is checked before the write (no partial save). */
export async function setReentry(
	db: D1Database,
	automationId: number,
	input: { reentry: string; restart_window_seconds?: unknown; resend_guard_days?: unknown },
	actor: Actor,
	opts: WriteOpts = {}
): Promise<WriteResult> {
	void actor;
	if (!isReentryMode(input.reentry)) return fail('Invalid re-entry policy.');
	const bad = restartSettingsProblem(input.reentry, input);
	if (bad) return fail(bad.message);
	const g = await guard(db, automationId, opts);
	if (!g.ok) return g;
	await db
		.prepare(
			`UPDATE automations SET reentry = ?, restart_window_seconds = COALESCE(?, restart_window_seconds),
			   resend_guard_days = COALESCE(?, resend_guard_days) WHERE id = ?`
		)
		.bind(input.reentry, cleanRestartWindow(input.restart_window_seconds), cleanResendGuard(input.resend_guard_days), automationId)
		.run();
	return { ok: true, data: null };
}

/**
 * #397 / #812: exit goals checked and resolved for saving. A list / segment and a stage must
 * exist. A tag goal ("Tag is added" / "Tag is removed") must name a tag that exists (by its id,
 * or by name, any case): it is stored with the tag's id and current name, so a rename or merge
 * never changes what it means. A typo is refused; `createTags` (the builder, when the operator
 * picked "Create" in the tag picker, marked `create: true` on the goal) creates the missing tag.
 */
export async function resolveExitRules(
	db: D1Database,
	raw: unknown,
	opts: { createTags?: boolean } = {}
): Promise<{ ok: true; rules: ExitRule[] } | { ok: false; error: string }> {
	const r = normalizeExitRules(raw);
	if (!r.ok) return r;
	const wantsCreate = (i: number) => opts.createTags === true && Array.isArray(raw) && (raw[i] as { create?: unknown } | null)?.create === true;
	const out: ExitRule[] = [];
	for (const [i, rule] of r.rules.entries()) {
		if (rule.kind === 'segment' && !(await db.prepare('SELECT id FROM lists WHERE id = ?').bind(rule.list_id).first())) {
			return { ok: false, error: 'That list or segment no longer exists.' };
		}
		if (rule.kind === 'stage' && !(await db.prepare('SELECT id FROM pipeline_stages WHERE id = ?').bind(rule.stage_id).first())) {
			return { ok: false, error: 'That pipeline stage no longer exists.' };
		}
		if (rule.kind === 'tag' || rule.kind === 'no_tag') {
			let tag = rule.tag_id
				? await db.prepare("SELECT id, name FROM lists WHERE id = ? AND kind = 'tag'").bind(rule.tag_id).first<{ id: number; name: string }>()
				: null;
			tag ??= await db.prepare("SELECT id, name FROM lists WHERE kind = 'tag' AND name = ? COLLATE NOCASE ORDER BY id LIMIT 1").bind(rule.tag).first<{ id: number; name: string }>();
			if (!tag && wantsCreate(i)) tag = await db.prepare("INSERT INTO lists (name, kind) VALUES (?, 'tag') RETURNING id, name").bind(rule.tag).first<{ id: number; name: string }>();
			if (!tag) return { ok: false, error: `There is no tag “${rule.tag}”. Pick a tag from the list (or create it there on purpose).` };
			out.push({ kind: rule.kind, tag: tag.name, tag_id: tag.id });
			continue;
		}
		out.push(rule);
	}
	return { ok: true, rules: out };
}

/** #812: the stored exit goals for a spec read (none: no key). A tag goal reads with the tag's
 *  current name; one whose tag was deleted keeps its stored name and id (inert until fixed). */
async function exitRulesRead(db: D1Database, json: string | null): Promise<{ exit_rules?: ExitRule[] }> {
	const rules = parseExitRules(json);
	if (!rules.length) return {};
	const out: ExitRule[] = [];
	for (const r of rules) {
		if ((r.kind === 'tag' || r.kind === 'no_tag') && r.tag_id) {
			const t = await db.prepare("SELECT name FROM lists WHERE id = ? AND kind = 'tag'").bind(r.tag_id).first<{ name: string }>();
			out.push(t ? { ...r, tag: t.name } : r);
		} else out.push(r);
	}
	return { exit_rules: out };
}

/** #397: exit conditions (goals) — the whole list, replaced (empty = none). See resolveExitRules. */
export async function setExitRules(
	db: D1Database,
	automationId: number,
	input: { rules: unknown; createTags?: boolean },
	actor: Actor,
	opts: WriteOpts = {}
): Promise<WriteResult<{ count: number }>> {
	void actor;
	const n = normalizeExitRules(input.rules);
	if (!n.ok) return fail(n.error);
	const g = await guard(db, automationId, opts);
	if (!g.ok) return g;
	const r = await resolveExitRules(db, input.rules, { createTags: input.createTags });
	if (!r.ok) return fail(r.error);
	await db
		.prepare('UPDATE automations SET exit_rules = ? WHERE id = ?')
		.bind(r.rules.length ? JSON.stringify(r.rules) : null, automationId)
		.run();
	return { ok: true, data: { count: r.rules.length } };
}

/** Free-form label (#74); a case-insensitive duplicate is a no-op success. */
export async function addLabel(
	db: D1Database,
	automationId: number,
	input: { label: string },
	actor: Actor,
	opts: WriteOpts = {}
): Promise<WriteResult<{ label: string }>> {
	void actor;
	const g = await guard(db, automationId, opts);
	if (!g.ok) return g;
	const r = await insertLabel(db, automationId, String(input.label ?? ''));
	return r.ok ? { ok: true, data: { label: r.label } } : fail(r.error);
}

export async function removeLabel(
	db: D1Database,
	automationId: number,
	input: { label: string },
	actor: Actor,
	opts: WriteOpts = {}
): Promise<WriteResult> {
	void actor;
	const g = await guard(db, automationId, opts);
	if (!g.ok) return g;
	await deleteLabel(db, automationId, String(input.label ?? ''));
	return { ok: true, data: null };
}

// ── Step configuration ───────────────────────────────────────────────────────────────────

/** Where a step's references resolve: real ids in this automation (direct writes), or a
 *  spec's local refs (`refs` set — then the ids are filled in by `fixups` after insert). */
type StepCtx = {
	automationId: number;
	stepId: number | null;
	/** #810: see WriteOpts; `check` = re-checking a stored step (activation), nothing written. */
	admin?: boolean;
	builder?: boolean;
	mailKey?: string;
	ownHosts?: string[];
	check?: boolean;
	/** #810: a whole-flow spec write and what its opaque webhook entries (`{ kind, id }`) mean:
	 *  `replace` keeps the stored step of this automation; `create` copies it (cleared unless admin). */
	specWebhooks?: { mode: 'replace' | 'create'; automationId: number | null };
	refs?: Map<string, StepType>;
	selfRef?: string;
	defaultFrom?: string;
	/** #812: the step is created unfinished (a notify step may have no recipient yet). */
	unfinished?: boolean;
};

type Cols = Record<string, string | number | null>;
type Fixup = (ids: Map<string, number>) => Cols;
type StepColsResult = { ok: true; cols: Cols; fixups: Fixup[] } | WriteFailure;

// #128: `enroll_automation` / `end_automation` need a target that exists and isn't this
// automation (the engine re-checks at run time — the FK nulls on delete, and status can
// change). `end_all_automations` must NOT carry a target.
async function validateActionTarget(
	db: D1Database,
	automationId: number,
	kind: Exclude<ActionKind, 'goto_step' | 'pipeline_move' | 'pipeline_remove' | 'set_tier'>,
	targetId: number | null
): Promise<string | null> {
	if (kind === 'end_all_automations') {
		return targetId !== null ? "End all other automations can't also target a specific automation." : null;
	}
	if (!targetId) return 'Choose a target automation for this action.';
	if (targetId === automationId) return "An action can't target its own automation.";
	const target = await db.prepare('SELECT id FROM automations WHERE id = ?').bind(targetId).first<{ id: number }>();
	return target ? null : 'That automation no longer exists.';
}

// #146: a goto_step target must be another step of the SAME automation (trunk or a branch
// lane) — never the goto step itself. The FK nulls it if the target is deleted later.
async function validateGotoTarget(db: D1Database, automationId: number, stepId: number | null, targetStepId: number | null): Promise<string | null> {
	if (!targetStepId) return 'Choose a step to go to.';
	if (targetStepId === stepId) return "A step can't go to itself.";
	const target = await db
		.prepare('SELECT id FROM automation_steps WHERE id = ? AND automation_id = ?')
		.bind(targetStepId, automationId)
		.first<{ id: number }>();
	return target ? null : 'That step is not in this automation.';
}

// #207: pipeline_move needs an existing destination stage; the optional only-from stage must
// exist and differ from it. pipeline_remove takes no stage.
async function validatePipelineStages(db: D1Database, kind: string, stageId: number | null, onlyFromId: number | null): Promise<string | null> {
	if (kind === 'pipeline_remove') return null;
	const exists = async (sid: number) => !!(await db.prepare('SELECT id FROM pipeline_stages WHERE id = ?').bind(sid).first<{ id: number }>());
	if (!stageId || !(await exists(stageId))) return 'Choose the pipeline stage to move the contact to.';
	if (onlyFromId !== null) {
		if (onlyFromId === stageId) return '“Only from” must be a different stage.';
		if (!(await exists(onlyFromId))) return 'That “only from” stage no longer exists.';
	}
	return null;
}

const posId = (v: unknown): number | null => Number(v) || null;

// #467: adjust_score stores `action_config` JSON { score_id, points, expires_days }.
async function scoreActionColumns(db: D1Database, a: ActionSpec): Promise<{ ok: true; cols: Cols } | { ok: false; error: string }> {
	const n = normalizeAdjustScore({ score_id: a.score_id, points: a.points, expires_days: a.expires_days });
	if (!n.ok) return n;
	if (!(await db.prepare('SELECT id FROM score_defs WHERE id = ?').bind(n.value.score_id).first())) return { ok: false, error: 'That score no longer exists.' };
	return { ok: true, cols: { action_config: JSON.stringify(n.value) } };
}

// #460: set_tier stores `target_tier` (a tier, or 'clear') and `tier_days` (1–365, NULL =
// until cleared; always NULL for a clear).
function tierActionColumns(a: ActionSpec): { ok: true; cols: Cols } | { ok: false; error: string } {
	if (a.tier === null || a.tier === undefined || a.tier === '') return { ok: false, error: 'Choose the tier to set, or Clear.' };
	const n = normalizeTierOverride({ tier: a.tier, days: a.days });
	if (!n.ok) return n;
	return { ok: true, cols: { target_tier: n.value.tier ?? 'clear', tier_days: n.value.days } };
}

/** One step's fields → the columns its type stores (only those; the rest of the row is left
 *  alone), validated the way the builder's drawer is. */
async function stepColumns(db: D1Database, type: string, f: StepFields, ctx: StepCtx): Promise<StepColsResult> {
	const timing: Cols = {
		delay_before_seconds: Math.max(0, Math.floor(Number(f.wait_seconds) || 0)),
		// #119: opt-in "weekdays only" on this step's wait.
		weekday_only: f.weekday_only ? 1 : 0
	};
	const spec = !!ctx.refs;

	if (type === 'end') return { ok: true, cols: timing, fixups: [] };

	// #397: wait-until step. Only event / rules waits (#626) have lanes, so switching a wait whose lanes hold
	// steps to another mode is refused (the steps would be stranded).
	if (type === 'wait') {
		const w = normalizeWait(f.wait, { stored: ctx.check }); // #886: a stored wait is read as the engine reads it
		if (!w.ok) return fail(w.error);
		// #627: the field must be a defined custom field of type date.
		if (w.wait.mode === 'field_date') {
			const cf = await customFieldByKey(db, w.wait.field ?? '');
			if (!cf) return fail('That custom field no longer exists. Choose another date field.');
			if (cf.type !== 'date') return fail(`“${cf.label}” is not a date field. Choose a custom field of type Date.`);
			if (cf.archived_at) return fail(`“${cf.label}” is archived. Choose an active date field.`);
		}
		if (!waitHasLanes(w.wait) && ctx.stepId) {
			const child = await db.prepare('SELECT 1 FROM automation_steps WHERE parent_step_id = ? LIMIT 1').bind(ctx.stepId).first();
			if (child) {
				return fail(
					'This wait has steps in its two paths, and only these waits have paths: “Until they do one chosen thing”, “Until specific conditions are met”, “Until they do any of several things”, and a date field wait that takes the “Too late” path. Pick one of those, or empty both paths first.'
				);
			}
		}
		// #626: the rules are checked like a Condition step's (complete, lists / forms exist,
		// compilable). Email-step rules were already refused by normalizeWait.
		if (w.wait.mode === 'rules') {
			const problem = await conditionRulesProblem(db, ctx.automationId, w.wait.rules ?? null, { stored: ctx.check });
			if (problem) return fail(`Wait conditions: ${problem}`);
			// #809: "Only count what happens after the wait starts". Left out = the stored rules
			// wait's value on an edit (off for waits made before the switch), on for a new one.
			if (w.wait.since_start === undefined) {
				const stored = ctx.stepId && !spec
					? parseWait((await db.prepare('SELECT wait_config FROM automation_steps WHERE id = ?').bind(ctx.stepId).first<{ wait_config: string | null }>())?.wait_config ?? null)
					: null;
				w.wait.since_start = stored?.mode === 'rules' ? stored.since_start === true : true;
			}
		}
		// #625: opens / clicks "the previous email" needs an email step before this one. A spec's
		// tree is checked as a whole in specStructureProblems (no ids yet).
		if (waitNeedsEmail(w.wait) && ctx.stepId && !ctx.refs) {
			const rows = await db
				.prepare('SELECT id, type, parent_step_id, branch_label, position FROM automation_steps WHERE automation_id = ?')
				.bind(ctx.automationId)
				.all<FlowStepRef>();
			if (!previousEmailStep(rows.results, ctx.stepId)) return fail(NO_PREVIOUS_EMAIL);
		}
		return { ok: true, cols: { wait_config: JSON.stringify(w.wait), ...timing }, fixups: [] };
	}

	// #807: several tags added and removed together; the legacy columns mirror the first change.
	if (type === 'tag') {
		const listProblem = tagListProblem(f);
		if (listProblem) return fail(listProblem);
		const changes = fieldsTagChanges(f);
		const problem = tagChangesProblem(changes);
		if (problem) return fail(problem);
		const cols: Cols = { ...legacyTagColumns(changes), tag_changes: JSON.stringify(changes), ...timing };
		// "Let this change start other automations": given = stored; left out = kept on an edit,
		// on for a step a spec creates (a new step).
		if (f.tag_fires_triggers !== undefined && f.tag_fires_triggers !== null) cols.tag_fires_triggers = f.tag_fires_triggers === true ? 1 : 0;
		else if (spec) cols.tag_fires_triggers = 1;
		return { ok: true, cols, fixups: [] };
	}

	// Action step (#128): act on the contact's membership in ANOTHER automation; #146: or
	// move the contact to another step in THIS one; #207: or act on the pipeline card. Only
	// the target column the kind uses is stored; the others are nulled.
	if (type === 'action') {
		const a: ActionSpec = f.action ?? { kind: 'enroll_automation' };
		if (!(ACTION_KINDS as readonly string[]).includes(a.kind)) return fail('Unknown action kind.');
		// #810: notify / update a field / webhook keep their settings in action_config.
		if ((a.kind === 'webhook' || a.kind === 'notify') && a.id !== undefined && a.id !== null) {
			const t = await opaqueStepColumns(db, a, ctx);
			if (!t.ok) return t;
			return {
				ok: true,
				cols: { action_kind: a.kind, target_automation_id: null, target_step_id: null, target_stage_id: null, only_from_stage_id: null, target_tier: null, tier_days: null, ...t.cols, ...timing },
				fixups: []
			};
		}
		if (a.kind === 'notify' || a.kind === 'update_field' || a.kind === 'webhook') {
			const t = await actionConfigColumns(db, a, { stepId: ctx.stepId, admin: ctx.admin, builder: ctx.builder, mailKey: ctx.mailKey, check: ctx.check, ownHosts: ctx.ownHosts, unfinished: ctx.unfinished });
			if (!t.ok) return fail(t.error);
			return {
				ok: true,
				cols: { action_kind: a.kind, target_automation_id: null, target_step_id: null, target_stage_id: null, only_from_stage_id: null, target_tier: null, tier_days: null, ...t.cols, ...timing },
				fixups: []
			};
		}
		const noTier: Cols = { target_tier: null, tier_days: null, action_config: null, action_secret: null, action_secret_hint: null };
		// #460: set (or clear) the contact's engagement tier override.
		if (a.kind === 'set_tier') {
			const t = tierActionColumns(a);
			if (!t.ok) return fail(t.error);
			return {
				ok: true,
				cols: { action_kind: a.kind, target_automation_id: null, target_step_id: null, target_stage_id: null, only_from_stage_id: null, action_config: null, action_secret: null, action_secret_hint: null, ...t.cols, ...timing },
				fixups: []
			};
		}
		// #467: add (or take away) points on one of the contact's scores.
		if (a.kind === 'adjust_score') {
			const t = await scoreActionColumns(db, a);
			if (!t.ok) return fail(t.error);
			return {
				ok: true,
				cols: { action_kind: a.kind, target_automation_id: null, target_step_id: null, target_stage_id: null, only_from_stage_id: null, target_tier: null, tier_days: null, action_secret: null, action_secret_hint: null, ...t.cols, ...timing },
				fixups: []
			};
		}
		if (a.kind === 'pipeline_move' || a.kind === 'pipeline_remove') {
			const stageId = posId(a.stage_id);
			const onlyFrom = posId(a.only_from_stage_id);
			const problem = await validatePipelineStages(db, a.kind, stageId, onlyFrom);
			if (problem) return fail(problem);
			const move = a.kind === 'pipeline_move';
			return {
				ok: true,
				cols: {
					action_kind: a.kind,
					target_automation_id: null,
					target_step_id: null,
					target_stage_id: move ? stageId : null,
					only_from_stage_id: move ? onlyFrom : null,
					...noTier,
					...timing
				},
				fixups: []
			};
		}
		const base: Cols = { action_kind: a.kind, target_automation_id: null, target_step_id: null, target_stage_id: null, only_from_stage_id: null, ...noTier, ...timing };
		if (a.kind === 'goto_step') {
			if (spec) {
				const ref = String(a.step_ref ?? '');
				if (a.step_id != null) return fail('Inside a spec, a go-to names its target by step_ref.');
				if (!ref) return fail('Choose a step to go to.');
				if (!ctx.refs!.has(ref)) return fail(`No step has the ref “${ref}”.`);
				if (ref === ctx.selfRef) return fail("A step can't go to itself.");
				return { ok: true, cols: base, fixups: [(ids) => ({ target_step_id: ids.get(ref) ?? null })] };
			}
			const target = posId(a.step_id);
			const problem = await validateGotoTarget(db, ctx.automationId, ctx.stepId, target);
			if (problem) return fail(problem);
			return { ok: true, cols: { ...base, target_step_id: target }, fixups: [] };
		}
		const targetId = a.automation_id === null || a.automation_id === undefined ? null : posId(a.automation_id);
		const problem = await validateActionTarget(db, ctx.automationId, a.kind, targetId);
		if (problem) return fail(problem);
		return { ok: true, cols: { ...base, target_automation_id: targetId }, fixups: [] };
	}

	// Branch condition (#75/#76; unified with gates #13/0029): a #221 rule set, or one legacy
	// gate. Only the fields the kind uses are stored; the rest are nulled.
	if (type === 'branch') {
		const c: BranchCondition = f.condition ?? { kind: 'tag' };
		if (c.kind === 'rules') {
			const set = normalizeRuleSet({ match: c.match, rules: c.rules });
			const refs = ctx.refs;
			const problem = await conditionRulesProblem(
				db,
				ctx.automationId,
				set,
				{ ...(refs ? { emailStepRef: (v: string) => refs.get(v) === 'email' } : {}), stored: ctx.check }
			);
			if (problem || !set) return fail(problem ?? 'Add at least one rule.');
			const cols: Cols = { gate_rules: JSON.stringify(set), gate_kind: null, gate_name: null, gate_value: null, gate_ref_id: null, split_pct: null, ...timing };
			const stepRule = (field: string) => field === 'step_opened' || field === 'step_clicked';
			const fixups: Fixup[] =
				refs && set.rules.some((r) => stepRule(r.field))
					? [
							(ids) => ({
								gate_rules: JSON.stringify({
									...set,
									rules: set.rules.map((r) => (stepRule(r.field) ? { ...r, value: String(ids.get((r.value ?? '').trim()) ?? '') } : r))
								})
							})
						]
					: [];
			return { ok: true, cols, fixups };
		}

		const kind = String(c.kind ?? '');
		if (!(GATE_KINDS as readonly string[]).includes(kind)) return fail('Unknown condition kind.');
		let gateName: string | null = null;
		let gateValue: string | null = null;
		let refId: number | null = null;
		let splitPct: number | null = null;
		const fixups: Fixup[] = [];

		if (NAMED_GATE_KINDS.includes(kind)) {
			gateName = String(c.name ?? '').trim().slice(0, 60) || null;
			if (!gateName) return fail('Set the tag/field name for this branch.');
			if (VALUE_GATE_KINDS.includes(kind)) gateValue = String(c.value ?? '').trim().slice(0, 120) || null;
			if ((kind === 'field-contains' || kind === 'field-not-contains') && !gateValue) return fail('Set the text to look for in the field.');
		} else if (kind === 'list-member') {
			refId = posId(c.list_id);
			if (!refId) return fail('Choose a list or segment for this branch.');
		} else if (kind === 'opened' || kind === 'clicked') {
			if (spec) {
				const ref = String(c.step_ref ?? '');
				if (c.step_id != null) return fail('Inside a spec, an opened / clicked condition names its email step by step_ref.');
				if (!ref) return fail('Choose which email step this branch checks.');
				if (ctx.refs!.get(ref) !== 'email') return fail(`No email step has the ref “${ref}”.`);
				fixups.push((ids) => ({ gate_ref_id: ids.get(ref) ?? null }));
			} else {
				refId = posId(c.step_id);
				if (!refId) return fail('Choose which email step this branch checks.');
				const ref = await db
					.prepare("SELECT id FROM automation_steps WHERE id = ? AND automation_id = ? AND type = 'email'")
					.bind(refId, ctx.automationId)
					.first<{ id: number }>();
				if (!ref) return fail('That email step no longer exists.');
			}
		} else if (kind === 'company-metric') {
			// #170: gate_name = metric key, gate_value = 'op:value' (same operators as the filter).
			const cond = normalizeCondition(String(c.metric ?? ''), String(c.op ?? ''), String(c.value ?? ''));
			if (!cond) return fail('Choose a company metric, operator and number for this condition.');
			gateName = cond.metric;
			gateValue = `${cond.op}:${cond.value}`;
		} else if (kind === 'visited') {
			// #154: gate_name = path text (contains) / event name, gate_value = 'page|event:<days>'.
			const cond = normalizeVisited(String(c.mode ?? ''), String(c.name ?? ''), c.days ?? '');
			if (!cond) return fail('Set the page path or event name (and a whole number of days) for this condition.');
			gateName = cond.match;
			gateValue = `${cond.mode}:${cond.days}`;
		} else if (kind === 'pipeline-stage') {
			// #207: gate_value 'in' (gate_ref_id = stage id) | 'any' (on the board) | 'none' (not on it).
			const mode = String(c.mode ?? 'in');
			gateValue = mode === 'any' || mode === 'none' ? mode : 'in';
			if (gateValue === 'in') {
				refId = posId(c.stage_id);
				const stage = refId ? await db.prepare('SELECT id FROM pipeline_stages WHERE id = ?').bind(refId).first<{ id: number }>() : null;
				if (!stage) return fail('Choose a pipeline stage for this condition.');
			}
		} else if (kind === 'split') {
			splitPct = Math.min(100, Math.max(0, Math.floor(Number(c.pct) || 50)));
		}
		return {
			ok: true,
			cols: { gate_kind: kind, gate_name: gateName, gate_value: gateValue, gate_ref_id: refId, split_pct: splitPct, gate_rules: null, ...timing },
			fixups
		};
	}

	if (type !== 'email') return fail('Unknown step type.');
	const subject = String(f.subject ?? '').trim();
	const from = String(f.from_email ?? ctx.defaultFrom ?? '').trim();
	// #254: visual-editor blocks (sanitised) win; `body_md` keeps their markdown export.
	const body = composeBodyFrom(f.body_blocks ?? '', f.body_md);
	const preheader = String(f.preheader ?? '').trim();
	if (!subject) return fail('Step subject is required.');
	if (!from) return fail('Step from address is required.');
	if (bodyIsEmpty(body)) return fail('Step body is empty.');
	const settings = await getSettings(db);
	if (!fromAllowed(from, settings.approved_senders)) {
		return fail(`From “${from}” isn't an approved Postmark sender (Settings → Approved senders).`);
	}
	// Engagement auto-tags (#42): applied at webhook time when Postmark reports the open/click.
	const tagOnOpen = f.tag_on_open ? String(f.tag_on_open).trim() || null : null;
	const tagOnClick = f.tag_on_click ? String(f.tag_on_click).trim() || null : null;
	if ((tagOnOpen && tagOnOpen.length > TAG_MAX) || (tagOnClick && tagOnClick.length > TAG_MAX)) return fail('Tag is too long (60 chars max).');
	const cols: Cols = {
		subject,
		from_email: from,
		body_md: body.md,
		body_blocks: bodyBlocksColumn(body),
		preheader: preheader || null,
		tag_on_open: tagOnOpen,
		tag_on_click: tagOnClick,
		...timing
	};
	// #808 "Count only real people" for tag on open / click: given = stored; left out = kept on an
	// edit, on for a step a spec creates (a new step; steps from before #808 keep 0).
	if (f.tag_real_people !== undefined && f.tag_real_people !== null) cols.tag_real_people = f.tag_real_people === true ? 1 : 0;
	else if (spec) cols.tag_real_people = 1;
	return { ok: true, cols, fixups: [] };
}

/** Columns this module may write (the keys of `Cols` objects — never user input). */
const WRITABLE = new Set([
	'delay_before_seconds',
	'weekday_only',
	'subject',
	'from_email',
	'body_md',
	'body_blocks',
	'preheader',
	'tag_on_open',
	'tag_on_click',
	'tag_action',
	'tag_name',
	'tag_changes',
	'tag_fires_triggers',
	'tag_real_people',
	'gate_kind',
	'gate_name',
	'gate_value',
	'gate_ref_id',
	'split_pct',
	'gate_rules',
	'action_kind',
	'target_automation_id',
	'target_step_id',
	'target_stage_id',
	'only_from_stage_id',
	'target_tier',
	'tier_days',
	'action_config',
	'action_secret', // #810
	'action_secret_hint', // #810
	'wait_config'
]);

function colsStatement(db: D1Database, automationId: number, stepId: number, cols: Cols): D1PreparedStatement | null {
	const keys = Object.keys(cols).filter((k) => WRITABLE.has(k));
	if (!keys.length) return null;
	return db
		.prepare(`UPDATE automation_steps SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ? AND automation_id = ?`)
		.bind(...keys.map((k) => cols[k]), stepId, automationId);
}

async function writeCols(db: D1Database, automationId: number, stepId: number, cols: Cols): Promise<void> {
	const stmt = colsStatement(db, automationId, stepId, cols);
	if (stmt) await stmt.run();
}

// ── Step edits ───────────────────────────────────────────────────────────────────────────
// The engine pointer is a step ID (#74), so add / duplicate / move / reorder are safe while
// enrollments are active: an in-flight contact keeps pointing at its step, and "next"
// resolves from the new order at advance time. Deleting a step is the one structural edit
// that touches in-flight state — deleteStep re-points its enrollments.

export type AddStepInput = {
	type: StepType;
	/** A branch step of this automation + its lane; omitted = the trunk. */
	parent_step_id?: number | null;
	branch_label?: 'yes' | 'no' | null;
	/** Index within the lane (0 = first); omitted = last. */
	position?: number | null;
	/** The From a bare email step starts with (the builder passes POSTMARK_FROM). */
	from_email?: string;
	/** A bare action step's kind (+ target, validated when one is given). Default enroll_automation. */
	action?: ActionSpec;
	/** Full configuration, validated and saved like `updateStep`; omitted = a bare step the
	 *  drawer configures (email: empty, tag: add '', branch: has-tag '', action: `action`). */
	fields?: StepFields;
};

export async function addStep(
	db: D1Database,
	automationId: number,
	input: AddStepInput,
	actor: Actor,
	opts: WriteOpts = {}
): Promise<WriteResult<{ step_id: number }>> {
	const type = input.type;
	if (!(STEP_TYPES as readonly string[]).includes(type)) return fail('Unknown step type.');
	const g = await guard(db, automationId, opts);
	if (!g.ok) return g;

	// Target sibling group (#76): trunk by default, or inside a branch path.
	let parentId: number | null = null;
	let label: string | null = null;
	if (input.parent_step_id) {
		parentId = Number(input.parent_step_id);
		label = input.branch_label === 'no' ? 'no' : 'yes';
		const parent = await db
			.prepare("SELECT id, type, wait_config FROM automation_steps WHERE id = ? AND automation_id = ? AND type IN ('branch', 'wait')")
			.bind(parentId, automationId)
			.first<{ id: number; type: string; wait_config: string | null }>();
		// #397: an event wait has lanes too ("Did it" / "Timed out").
		if (!parent || !stepHasLanes(parent)) return fail('Branch not found.');
	}

	// Action steps (#128): a bare step seeded with its kind; a posted target is validated the
	// same way as updateStep's.
	let actionKind: string | null = null;
	let targetAutomationId: number | null = null;
	let targetStepId: number | null = null;
	let targetStageId: number | null = null;
	let onlyFromStageId: number | null = null;
	let tierCols: Cols | null = null;
	if (type === 'action') {
		const a: ActionSpec = input.action ?? { kind: 'enroll_automation' };
		if (!(ACTION_KINDS as readonly string[]).includes(a.kind)) return fail('Unknown action kind.');
		actionKind = a.kind;
		if (a.kind === 'pipeline_move' || a.kind === 'pipeline_remove') {
			// #207: a stage given here is validated like updateStep's; none = configure later.
			if (a.kind === 'pipeline_move' && posId(a.stage_id)) {
				const problem = await validatePipelineStages(db, a.kind, posId(a.stage_id), posId(a.only_from_stage_id));
				if (problem) return fail(problem);
				targetStageId = posId(a.stage_id);
				onlyFromStageId = posId(a.only_from_stage_id);
			}
		} else if (a.kind === 'goto_step') {
			// #146: the new step can't be its own target — it has no id yet.
			if (posId(a.step_id)) {
				const problem = await validateGotoTarget(db, automationId, null, posId(a.step_id));
				if (problem) return fail(problem);
				targetStepId = posId(a.step_id);
			}
		} else if (a.kind === 'set_tier') {
			// #460: a tier given here is validated like updateStep's; none = configure later.
			if (a.tier) {
				const t = tierActionColumns(a);
				if (!t.ok) return fail(t.error);
				tierCols = t.cols;
			}
		} else if (a.kind === 'adjust_score') {
			// #467: a score given here is validated like updateStep's; none = configure later.
			if (a.score_id) {
				const t = await scoreActionColumns(db, a);
				if (!t.ok) return fail(t.error);
				tierCols = t.cols;
			}
		} else if (a.kind === 'notify' || a.kind === 'update_field' || a.kind === 'webhook') {
			// #810: only admins add a webhook step; settings given here are checked like updateStep's.
			if (a.kind === 'webhook' && !opts.admin) return fail(WEBHOOK_ADMIN_ONLY);
			if (a.notify || a.update_field || a.webhook) {
				const t = await actionConfigColumns(db, a, { stepId: null, admin: opts.admin, builder: opts.builder, mailKey: opts.mailKey, ownHosts: opts.ownHosts });
				if (!t.ok) return fail(t.error);
				tierCols = t.cols;
			}
		} else {
			const targetId = a.automation_id === null || a.automation_id === undefined ? null : posId(a.automation_id);
			if (targetId || a.kind === 'end_all_automations') {
				const problem = await validateActionTarget(db, automationId, a.kind, targetId);
				if (problem) return fail(problem);
				targetAutomationId = targetId;
			}
		}
	}

	const max = await db
		.prepare('SELECT COALESCE(MAX(position), -1) AS m FROM automation_steps WHERE automation_id = ? AND parent_step_id IS ? AND branch_label IS ?')
		.bind(automationId, parentId, label)
		.first<{ m: number }>();
	const end = (max?.m ?? -1) + 1;
	let position = end;
	if (input.position !== null && input.position !== undefined) {
		const p = Math.floor(Number(input.position));
		if (!Number.isFinite(p) || p < 0 || p > end) return fail(`Position must be between 0 and ${end}.`);
		position = p;
		if (position < end) {
			await db
				.prepare('UPDATE automation_steps SET position = position + 1 WHERE automation_id = ? AND parent_step_id IS ? AND branch_label IS ? AND position >= ?')
				.bind(automationId, parentId, label, position)
				.run();
		}
	}
	const created = await db
		.prepare(
			`INSERT INTO automation_steps
			   (automation_id, position, delay_before_seconds, type, tag_action, tag_name, gate_kind,
			    subject, body_md, preheader, from_email, parent_step_id, branch_label, action_kind, target_automation_id, target_step_id,
			    target_stage_id, only_from_stage_id, ready, wait_config, tag_fires_triggers, tag_real_people)
			 VALUES (?, ?, 0, ?, ?, '', ?, '', '', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
		)
		// #395: a bare step isn't ready (the engine holds contacts there) until a save passes
		// validation — `configure` below, or the drawer's updateStep. An end step has nothing to set.
		.bind(
			automationId,
			position,
			type,
			type === 'tag' ? 'add' : null,
			type === 'branch' ? 'tag' : null, // branches seed with a has-tag condition
			input.from_email ?? '',
			parentId,
			label,
			actionKind,
			targetAutomationId,
			targetStepId,
			targetStageId,
			onlyFromStageId,
			type === 'end' ? 1 : 0,
			// #625: a bare wait starts as "A set period of time", 1 day.
			type === 'wait' ? JSON.stringify(DEFAULT_WAIT) : null,
			// #807: a new tag step may start other automations (steps from before #807 keep 0).
			type === 'tag' ? 1 : 0,
			// #808: a new email step's tag on open / click counts only real people.
			type === 'email' ? 1 : 0
		)
		.first<{ id: number }>();
	const stepId = created!.id;
	if (tierCols) await writeCols(db, automationId, stepId, tierCols);

	if (input.fields) {
		const r = await configure(db, automationId, stepId, type, input.fields, opts);
		if (!r.ok) {
			await db.prepare('DELETE FROM automation_steps WHERE id = ? AND automation_id = ?').bind(stepId, automationId).run();
			await compactPositions(db, automationId);
			return r;
		}
	}
	void actor;
	return { ok: true, data: { step_id: stepId } };
}

async function configure(db: D1Database, automationId: number, stepId: number, type: string, fields: StepFields, opts: WriteOpts = {}): Promise<WriteResult> {
	const r = await stepColumns(db, type, fields, { automationId, stepId, admin: opts.admin, builder: opts.builder, mailKey: opts.mailKey, ownHosts: opts.ownHosts });
	if (!r.ok) return r;
	await writeCols(db, automationId, stepId, r.cols);
	await markReady(db, automationId, stepId);
	if (type === 'email') await syncStepCampaign(db, stepId, r.cols);
	return { ok: true, data: null };
}

/** #395: a step saved with a valid configuration is ready; contacts held there (the engine's
 *  STEP_NOT_FINISHED) are released to run on the next tick. */
async function markReady(db: D1Database, automationId: number, stepId: number): Promise<void> {
	await db.batch([
		db.prepare('UPDATE automation_steps SET ready = 1 WHERE id = ? AND automation_id = ? AND ready = 0').bind(stepId, automationId),
		db
			.prepare(
				`UPDATE automation_enrollments SET next_run_at = datetime('now'), last_error = NULL
				 WHERE automation_id = ? AND current_step_id = ? AND status = 'active' AND last_error IN (?, ?)`
			)
			.bind(automationId, stepId, STEP_NOT_FINISHED, EDIT_MARKER_HOLD)
	]);
}

/** #395: the step's campaign row (created on its first send) keeps the archive copy —
 *  re-render it on every save so the campaign page shows what is sent now. */
async function syncStepCampaign(db: D1Database, stepId: number, cols: Cols): Promise<void> {
	const md = String(cols.body_md ?? '');
	const { html } = renderBody(
		{ blocks: storedBlocks(cols.body_blocks === null ? null : String(cols.body_blocks ?? '')), md },
		{ preheader: cols.preheader ? String(cols.preheader) : undefined, signature: await getSignature(db) }
	);
	await db
		.prepare('UPDATE campaigns SET subject = ?, body_md = ?, body_html = ?, from_email = ? WHERE automation_step_id = ?')
		.bind(cols.subject, md, html, cols.from_email, stepId)
		.run();
}

/** Replace a step's configuration (its type's fields + the wait). Not a patch: an omitted
 *  field takes its default (read the step with `readSpec` first to patch). The type can't
 *  change; end steps have nothing to edit. Step references are real ids. */
export async function updateStep(
	db: D1Database,
	automationId: number,
	// #809: `waiting` = what a new wait length or kind means for the contacts already waiting at
	// this wait step: `keep` (default — their original wait) or `apply` (the new length from when
	// each one started waiting). `now` = the clock for the release, `releasePerTick` = how many are
	// released per heartbeat minute (tests; default WAIT_RELEASE_PER_TICK).
	input: { step_id: number; fields: StepFields; waiting?: WaitingChoice; now?: Date; releasePerTick?: number },
	actor: Actor,
	opts: WriteOpts = {}
): Promise<WriteResult> {
	void actor;
	const g = await guard(db, automationId, opts);
	if (!g.ok) return g;
	const step = await db
		.prepare('SELECT id, type, wait_config, action_kind, action_config FROM automation_steps WHERE id = ? AND automation_id = ?')
		.bind(input.step_id, automationId)
		.first<{ id: number; type: string; wait_config: string | null; action_kind: string | null; action_config: string | null }>();
	if (!step) return fail('Step not found.', 404);
	if (step.type === 'end') return fail('End steps have nothing to edit.');
	// #810: a webhook step, or a notify step with an outside address, is changed only by an admin
	// in the builder (anything in it, its wait included, and also into another kind).
	const adminOnly = adminOnlyStepError(step);
	if (adminOnly && !opts.admin) return fail(adminOnly);
	if (step.type !== 'wait') return await configure(db, automationId, step.id, step.type, input.fields ?? {}, opts);
	// #809: a wait's new configuration and what it means for the contacts already waiting there
	// are written in one batch (one transaction): if the second part fails, nothing is saved.
	const c = await stepColumns(db, 'wait', input.fields ?? {}, { automationId, stepId: step.id });
	if (!c.ok) return c;
	const write = colsStatement(db, automationId, step.id, c.cols);
	const after = typeof c.cols.wait_config === 'string' ? parseWait(c.cols.wait_config) : null;
	const waiting = waitChangeStatements(db, automationId, step.id, parseWait(step.wait_config), after, input.waiting ?? 'keep', input.now ?? new Date(), input.releasePerTick);
	const stmts = [...(write ? [write] : []), ...waiting];
	if (stmts.length) {
		try {
			await db.batch(stmts);
		} catch (e) {
			console.error('wait save failed:', e);
			return fail(WAIT_SAVE_FAILED, 500);
		}
	}
	await markReady(db, automationId, step.id);
	return { ok: true, data: null };
}

/** #809: the wait and its waiting contacts are saved together; this is said when that fails. */
export const WAIT_SAVE_FAILED =
	'Couldn’t update the contacts waiting at this step, so the wait was not saved. Nothing changed. Try again in a minute.';

/**
 * #809: how many contacts are waiting at this step: every active pass whose current step it is,
 * the same count as the canvas pill, the popover, Performance and the delete dialog
 * (`automationStepStats`). It includes passes still parked by an earlier kind of wait after a
 * "keep" (no wait start yet).
 */
export async function waitingAtStep(db: D1Database, automationId: number, stepId: number): Promise<number> {
	const row = await db
		.prepare(`SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ? AND current_step_id = ? AND status = 'active'`)
		.bind(automationId, stepId)
		.first<{ n: number }>();
	return row?.n ?? 0;
}

/**
 * #809: the statements that settle what a saved wait means for the contacts waiting at it (run in
 * the same batch as the step's own write). "Waiting" = every active pass at the step (as counted
 * by `waitingAtStep`); "started" = those that have started this wait (a wait start stamp). A pass
 * without one is either just arriving (due now) or still parked by an earlier kind of wait after a
 * "keep"; it starts the wait fresh when it next runs.
 * - Same kind, same length (or a kind without a length): nothing.
 * - Same kind, `keep`: each started pass keeps the length it started with (passes from before
 *   #809 get the old length stamped now). No wake time changes.
 * - Same kind, `apply`: each started pass gets the new length from when it started waiting. Ends
 *   still ahead move their wake up when sooner; ends already passed are released through the
 *   spread, oldest first, and so are passes parked without a start (they start the wait then).
 * - Another kind: `keep` changes no wake time — each pass stays parked until its current wait
 *   wakes it, then meets the new kind as a contact arriving at the step at that moment (its wait
 *   start and stamped length are cleared now; that moves nobody). `apply` re-wakes everyone
 *   through the spread, and the new kind starts fresh for each of them then.
 * The spread releases at most `perTick` (WAIT_RELEASE_PER_TICK) per heartbeat minute. It numbers
 * the rows once and joins (linear, not a lookup per row). Passes being worked on right now
 * (`claimed_until` set) keep their wake; their stamp is updated.
 */
function waitChangeStatements(
	db: D1Database,
	automationId: number,
	stepId: number,
	before: WaitSpec | null,
	after: WaitSpec | null,
	choice: WaitingChoice,
	now: Date,
	perTick: number = WAIT_RELEASE_PER_TICK
): D1PreparedStatement[] {
	if (!before || !after) return [];
	const here = `automation_id = ? AND current_step_id = ? AND status = 'active'`;
	const started = `${here} AND wait_started_at IS NOT NULL`;
	const oldLen = waitLengthSeconds(before);
	const newLen = waitLengthSeconds(after);
	const nowText = sqliteUtc(now);
	const per = Math.max(1, Math.floor(Number(perTick) || WAIT_RELEASE_PER_TICK));
	// Released `per` per minute from now, in `order`; `extra` narrows who (SQL over the table).
	const spread = (order: string, extra: string, extraBinds: unknown[]) =>
		db
			.prepare(
				`UPDATE automation_enrollments
				 SET next_run_at = datetime(?, '+' || (((d.rn - 1) / ${per}) * 60) || ' seconds')
				 FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY ${order}) AS rn FROM automation_enrollments
				       WHERE ${here} AND claimed_until IS NULL${extra}) AS d
				 WHERE automation_enrollments.id = d.id AND automation_enrollments.status = 'active'
				   AND automation_enrollments.claimed_until IS NULL AND automation_enrollments.current_step_id = ?`
			)
			.bind(nowText, automationId, stepId, ...extraBinds, stepId);

	if (before.mode !== after.mode) {
		// Their wait start and stamped length are cleared, so the new kind measures from the moment
		// it first runs for them, never looking back over the old wait. Keep writes nothing else:
		// each pass stays parked until its own wake time. Apply first re-wakes everyone through the
		// spread.
		const clear = db.prepare(`UPDATE automation_enrollments SET wait_started_at = NULL, wait_length_seconds = NULL WHERE ${started}`).bind(automationId, stepId);
		return choice === 'apply' ? [spread('next_run_at, id', '', []), clear] : [clear];
	}

	if (oldLen === null || newLen === null || oldLen === newLen) return [];
	if (choice !== 'apply') {
		return [db.prepare(`UPDATE automation_enrollments SET wait_length_seconds = ? WHERE ${started} AND wait_length_seconds IS NULL`).bind(oldLen, automationId, stepId)];
	}
	const plus = `+${newLen} seconds`;
	const stmts = [db.prepare(`UPDATE automation_enrollments SET wait_length_seconds = ? WHERE ${started}`).bind(newLen, automationId, stepId)];
	// Parked without a start (an earlier kind's wake): moved now, to start this wait fresh.
	const parked = 'wait_started_at IS NULL AND next_run_at > ?';
	if (newLen > 0) {
		// A conditions wait with no time limit (0) has no end: nothing to bring forward or release.
		stmts.push(
			db
				.prepare(
					`UPDATE automation_enrollments SET next_run_at = datetime(wait_started_at, ?)
					 WHERE ${started} AND claimed_until IS NULL AND datetime(wait_started_at, ?) > ? AND next_run_at > datetime(wait_started_at, ?)`
				)
				.bind(plus, automationId, stepId, plus, nowText, plus),
			spread('wait_started_at IS NULL, wait_started_at, id', ` AND ((${parked}) OR (wait_started_at IS NOT NULL AND datetime(wait_started_at, ?) <= ?))`, [nowText, plus, nowText])
		);
	} else {
		stmts.push(spread('next_run_at, id', ` AND ${parked}`, [nowText]));
	}
	return stmts;
}

/** #398: the A/B test's variant B on an email step. */
export type VariantInput = { subject: string; preheader?: string | null; body_md?: string | null };
export const AB_SUBJECT_MAX = 300;

/**
 * #398: start (or edit) an A/B test on an email step — variant B's subject (required), and
 * optionally its own preheader / markdown body (blank = same as A). `variant: null` stops the
 * test without a winner. Starting or editing clears an earlier winner.
 */
export async function setStepVariant(
	db: D1Database,
	automationId: number,
	input: { step_id: number; variant: VariantInput | null },
	actor: Actor,
	opts: WriteOpts = {}
): Promise<WriteResult> {
	void actor;
	const g = await guard(db, automationId, opts);
	if (!g.ok) return g;
	const step = await db
		.prepare('SELECT id, type, subject FROM automation_steps WHERE id = ? AND automation_id = ?')
		.bind(input.step_id, automationId)
		.first<{ id: number; type: string; subject: string }>();
	if (!step) return fail('Step not found.', 404);
	if (step.type !== 'email') return fail('Only email steps can be A/B tested.');
	if (!input.variant) {
		await db.prepare('UPDATE automation_steps SET ab_enabled = 0 WHERE id = ?').bind(step.id).run();
		return { ok: true, data: null };
	}
	const subject = String(input.variant.subject ?? '').trim();
	if (!subject) return fail('Variant B needs a subject.');
	if (subject.length > AB_SUBJECT_MAX) return fail(`A subject can be at most ${AB_SUBJECT_MAX} characters.`);
	const preheader = String(input.variant.preheader ?? '').trim() || null;
	const body = String(input.variant.body_md ?? '').trim() || null;
	if (subject === step.subject.trim() && !preheader && !body) return fail('Variant B is the same as A — change its subject or content.');
	await db
		.prepare(
			`UPDATE automation_steps SET ab_enabled = 1, ab_subject = ?, ab_preheader = ?, ab_body_md = ?, ab_winner = NULL, ab_decided_at = NULL
			 WHERE id = ?`
		)
		.bind(subject, preheader, body, step.id)
		.run();
	return { ok: true, data: null };
}

/**
 * #398: end a running A/B test with the operator's pick. B winning copies its subject (and
 * its preheader / body when it has its own) into the step and re-renders the step's campaign
 * row; A winning keeps the step as it is. Either way the test stops and the winner is kept.
 */
export async function pickVariantWinner(
	db: D1Database,
	automationId: number,
	input: { step_id: number; winner: 'a' | 'b' },
	actor: Actor,
	opts: WriteOpts = {}
): Promise<WriteResult> {
	void actor;
	const g = await guard(db, automationId, opts);
	if (!g.ok) return g;
	if (input.winner !== 'a' && input.winner !== 'b') return fail('Pick variant A or B.');
	const s = await db
		.prepare(
			`SELECT id, type, subject, preheader, body_md, body_blocks, from_email, ab_enabled, ab_subject, ab_preheader, ab_body_md
			 FROM automation_steps WHERE id = ? AND automation_id = ?`
		)
		.bind(input.step_id, automationId)
		.first<{
			id: number;
			type: string;
			subject: string;
			preheader: string | null;
			body_md: string;
			body_blocks: string | null;
			from_email: string;
			ab_enabled: number;
			ab_subject: string | null;
			ab_preheader: string | null;
			ab_body_md: string | null;
		}>();
	if (!s) return fail('Step not found.', 404);
	if (s.type !== 'email' || !s.ab_enabled || !s.ab_subject) return fail('This step has no A/B test running.');
	if (input.winner === 'b') {
		const cols: Cols = {
			subject: s.ab_subject,
			preheader: s.ab_preheader ?? s.preheader,
			body_md: s.ab_body_md ?? s.body_md,
			body_blocks: s.ab_body_md ? null : s.body_blocks,
			from_email: s.from_email
		};
		await db
			.prepare('UPDATE automation_steps SET subject = ?, preheader = ?, body_md = ?, body_blocks = ? WHERE id = ?')
			.bind(cols.subject, cols.preheader, cols.body_md, cols.body_blocks, s.id)
			.run();
		await syncStepCampaign(db, s.id, cols);
	}
	await db
		.prepare("UPDATE automation_steps SET ab_enabled = 0, ab_winner = ?, ab_decided_at = datetime('now') WHERE id = ?")
		.bind(input.winner, s.id)
		.run();
	return { ok: true, data: null };
}

/** Change only a step's wait (and its weekdays-only flag), leaving its configuration alone —
 *  the canvas's inline wait node (#396). Any step type, end steps included. */
export async function setStepWait(
	db: D1Database,
	automationId: number,
	input: { step_id: number; wait_seconds: number; weekday_only: boolean },
	actor: Actor,
	opts: WriteOpts = {}
): Promise<WriteResult> {
	void actor;
	const g = await guard(db, automationId, opts);
	if (!g.ok) return g;
	if (!opts.admin) {
		// #810: an admin-only step's wait moves it in time: admins only.
		const cur = await db
			.prepare('SELECT action_kind, action_config FROM automation_steps WHERE id = ? AND automation_id = ?')
			.bind(input.step_id, automationId)
			.first<{ action_kind: string | null; action_config: string | null }>();
		const refused = cur ? adminOnlyStepError(cur) : null;
		if (refused) return fail(refused);
	}
	const r = await db
		.prepare('UPDATE automation_steps SET delay_before_seconds = ?, weekday_only = ? WHERE id = ? AND automation_id = ?')
		.bind(Math.max(0, Math.floor(Number(input.wait_seconds) || 0)), input.weekday_only ? 1 : 0, input.step_id, automationId)
		.run();
	if (!r.meta.changes) return fail('Step not found.', 404);
	return { ok: true, data: null };
}

/** Copy a step right after itself in its lane. A branch is copied with both of its lanes
 *  (#396); references inside the copied subtree point at the copies. */
export async function duplicateStep(
	db: D1Database,
	automationId: number,
	input: { step_id: number },
	actor: Actor,
	opts: WriteOpts = {}
): Promise<WriteResult<{ step_id: number; cleared_steps: number[] }>> {
	void actor;
	const g = await guard(db, automationId, opts);
	if (!g.ok) return g;
	const src = await db
		.prepare(`SELECT ${STEP_COLS}, tag_on_open, tag_on_click FROM automation_steps WHERE id = ? AND automation_id = ?`)
		.bind(input.step_id, automationId)
		.first<StepRow & { tag_on_open: string | null; tag_on_click: string | null }>();
	if (!src) return fail('Step not found.', 404);
	// #810: a non-admin copying an admin-only step (or a step whose lanes hold one) inside a live
	// automation is refused; in a draft (or a paused one with nobody in it) the copy is cleared.
	if (!opts.admin && adminOnlyRowsError(src.type === 'branch' || src.type === 'wait' ? await subtreeRows(db, automationId, src.id) : [src]) && (await isLive(db, automationId))) {
		return fail(ASK_ADMIN_TO_COPY);
	}

	// Open a gap after the source WITHIN its sibling group, then insert the copy.
	await db
		.prepare('UPDATE automation_steps SET position = position + 1 WHERE automation_id = ? AND parent_step_id IS ? AND branch_label IS ? AND position > ?')
		.bind(automationId, src.parent_step_id, src.branch_label, src.position)
		.run();
	if (src.type === 'branch' || src.type === 'wait') {
		const rows = await subtreeRows(db, automationId, src.id);
		const ids = await insertSubtree(db, automationId, rows, { parentId: src.parent_step_id, label: src.branch_label, position: src.position + 1 }, opts.admin ? 'copy' : 'copy-cleared');
		const cleared = opts.admin ? [] : rows.filter((r) => adminOnlyStepError(r)).map((r) => ids.get(r.id)!).filter(Boolean);
		return { ok: true, data: { step_id: ids.get(src.id)!, cleared_steps: cleared } };
	}
	const row = await db
		.prepare(
			`INSERT INTO automation_steps
			   (automation_id, position, delay_before_seconds, type, tag_action, tag_name, tag_on_open, tag_on_click, gate_kind, gate_name, gate_value, subject, body_md, preheader, from_email, parent_step_id, branch_label, gate_ref_id, split_pct, weekday_only, action_kind, target_automation_id, target_step_id,
			    target_stage_id, only_from_stage_id, gate_rules, body_blocks, ready, target_tier, tier_days, action_config, tag_changes, tag_fires_triggers, tag_real_people)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
		)
		// #146: a copied goto keeps the same target step (same automation, still valid).
		.bind(automationId, src.position + 1, src.delay_before_seconds, src.type, src.tag_action, src.tag_name, src.tag_on_open, src.tag_on_click, src.gate_kind, src.gate_name, src.gate_value, src.subject, src.body_md, src.preheader, src.from_email, src.parent_step_id, src.branch_label, src.gate_ref_id, src.split_pct, src.weekday_only, src.action_kind, src.target_automation_id, src.target_step_id, src.target_stage_id, src.only_from_stage_id, src.gate_rules, src.body_blocks ?? null, src.ready ?? 1, src.target_tier ?? null, src.tier_days ?? null, src.action_config ?? null, src.tag_changes ?? null, src.tag_fires_triggers ?? 0, src.tag_real_people ?? 0)
		.first<{ id: number }>();
	// #810: an admin's copy of a webhook step keeps its secret; anyone else's is cleared.
	const cleared = opts.admin ? (await copyActionSecrets(db, [[src, row!.id]]), []) : await clearGuardedCopies(db, [[src, row!.id]]);
	return { ok: true, data: { step_id: row!.id, cleared_steps: cleared } };
}

/** #839: the email step ids an "opened / clicked step" condition of this step names: its rule set's
 *  `step_opened` / `step_clicked` rules, a rules wait's, or the legacy opened / clicked gate. */
function conditionEmailRefs(s: { gate_kind: string | null; gate_ref_id: number | null; gate_rules: string | null; wait_config: string | null }): number[] {
	const out: number[] = [];
	const fromRules = (rules: unknown) => {
		if (!Array.isArray(rules)) return;
		for (const r of rules as { field?: unknown; value?: unknown }[]) {
			if (!r || typeof r !== 'object' || (r.field !== 'step_opened' && r.field !== 'step_clicked')) continue;
			const id = Number(String(r.value ?? '').trim());
			if (Number.isInteger(id) && id > 0) out.push(id);
		}
	};
	const set = parseGateRules(s.gate_rules);
	if (set) fromRules(set.rules);
	else if ((s.gate_kind === 'opened' || s.gate_kind === 'clicked') && s.gate_ref_id) out.push(s.gate_ref_id);
	if (s.wait_config) {
		try {
			const cfg = JSON.parse(s.wait_config) as { rules?: { rules?: unknown } } | null;
			if (cfg && typeof cfg === 'object' && cfg.rules && typeof cfg.rules === 'object') fromRules(cfg.rules.rules);
		} catch {
			/* an unreadable wait names nothing */
		}
	}
	return out;
}

/**
 * #839: why the steps `doomedIds` (a step and its lanes) can't be deleted, or null: a step of the
 * same automation outside them has a condition naming one of their email steps. Deleting it would
 * detach that email's sent mail, so "did not open step X" would become true for everyone.
 */
export async function stepInUseProblem(db: D1Database, automationId: number, doomedIds: number[], rootId: number): Promise<string | null> {
	const rows = (
		await db
			.prepare(
				'SELECT id, type, parent_step_id, branch_label, position, gate_kind, gate_ref_id, gate_rules, wait_config FROM automation_steps WHERE automation_id = ?'
			)
			.bind(automationId)
			.all<{
				id: number;
				type: string;
				parent_step_id: number | null;
				branch_label: string | null;
				position: number;
				gate_kind: string | null;
				gate_ref_id: number | null;
				gate_rules: string | null;
				wait_config: string | null;
			}>()
	).results;
	const doomed = new Set(doomedIds);
	const emails = new Set(rows.filter((r) => doomed.has(r.id) && r.type === 'email').map((r) => r.id));
	if (!emails.size) return null;
	const numbers = stepNumbers(rows);
	for (const r of rows) {
		if (doomed.has(r.id)) continue;
		const named = conditionEmailRefs(r).find((id) => emails.has(id));
		if (named === undefined) continue;
		const which = named === rootId ? 'this email' : 'an email in the lanes of this step';
		return `Step ${numbers.get(r.id) ?? r.id} uses ${which} in a condition. Change or remove that condition first, then delete this step.`;
	}
	return null;
}

/** Delete a step — a branch takes its whole subtree (#75). Contacts waiting anywhere in it
 *  move to the step that follows (the engine's traversal) or complete at the end of the
 *  flow; sent steps' campaigns are detached, keeping their stats. #839: refused while a
 *  condition outside the subtree names one of its email steps (`stepInUseProblem`). */
export async function deleteStep(
	db: D1Database,
	automationId: number,
	input: { step_id: number },
	actor: Actor,
	opts: WriteOpts = {}
): Promise<WriteResult<{ deleted: number[] }>> {
	void actor;
	const g = await guard(db, automationId, opts);
	if (!g.ok) return g;
	const step = await db
		.prepare(`SELECT ${STEP_COLS} FROM automation_steps WHERE id = ? AND automation_id = ?`)
		.bind(input.step_id, automationId)
		.first<StepRow>();
	if (!step) return fail('Step not found.', 404);
	// #810: deleting a webhook step (or a step whose lanes hold one) is for admins in the builder.
	// An empty cleared copy of a webhook step may be deleted by anyone who can edit the automation.
	if (!opts.admin) {
		const refused = adminOnlyRowsError(await subtreeRows(db, automationId, step.id));
		if (refused) return fail(refused);
	}

	// Collect the subtree depth-first (deepest first) so children go before their parents.
	const subtree = await db
		.prepare(
			`WITH RECURSIVE sub(id, depth) AS (
			   SELECT id, 0 FROM automation_steps WHERE id = ?
			   UNION ALL
			   SELECT s.id, sub.depth + 1 FROM automation_steps s JOIN sub ON s.parent_step_id = sub.id
			 )
			 SELECT id FROM sub ORDER BY depth DESC`
		)
		.bind(step.id)
		.all<{ id: number }>();
	const doomedIds = subtree.results.map((r) => r.id);
	// #839: an email step a condition outside the subtree names ("opened step 2") can't go: its sent
	// mail would be detached and the condition's answer would change for everyone. Before any write.
	const inUse = (await stepInUseProblem(db, automationId, doomedIds, step.id)) ?? (await stepTriggerRefProblem(db, automationId, doomedIds)); // #887: starts too
	if (inUse) return fail(inUse, 409);
	const ph = doomedIds.map(() => '?').join(', ');

	// Re-point in-flight enrollments waiting anywhere IN the subtree (#74) to the step that
	// follows the deleted step in the tree, or complete them at the end of the flow.
	// #395: contacts held at an unfinished step in the subtree are freed along with them.
	await db
		.prepare(
			`UPDATE automation_enrollments SET last_error = NULL
			 WHERE automation_id = ? AND current_step_id IN (${ph}) AND status = 'active' AND last_error = ?`
		)
		.bind(automationId, ...doomedIds, STEP_NOT_FINISHED)
		.run();
	const next = await nextStep(db, step);
	if (next) {
		const dueLiteral = await weekdayDueUtc(db, next.delay_before_seconds, next.weekday_only);
		if (dueLiteral) {
			await db
				.prepare(
					`UPDATE automation_enrollments
					 SET current_step_id = ?, next_run_at = ?, attempts = 0, wait_started_at = NULL, claimed_until = NULL
					 WHERE automation_id = ? AND current_step_id IN (${ph}) AND status = 'active'`
				)
				.bind(next.id, dueLiteral, automationId, ...doomedIds)
				.run();
		} else {
			await db
				.prepare(
					`UPDATE automation_enrollments
					 SET current_step_id = ?, next_run_at = datetime('now', ?), attempts = 0, wait_started_at = NULL, claimed_until = NULL
					 WHERE automation_id = ? AND current_step_id IN (${ph}) AND status = 'active'`
				)
				.bind(next.id, `+${Math.max(0, next.delay_before_seconds)} seconds`, automationId, ...doomedIds)
				.run();
		}
	} else {
		await db
			.prepare(
				`UPDATE automation_enrollments
				 SET status = 'completed', next_run_at = NULL, current_step_id = NULL, claimed_until = NULL, ended_at = datetime('now')
				 WHERE automation_id = ? AND current_step_id IN (${ph}) AND status = 'active'`
			)
			.bind(automationId, ...doomedIds)
			.run();
	}
	// Non-active enrollments may still reference subtree steps (FK) — null them out.
	await db.prepare(`UPDATE automation_enrollments SET current_step_id = NULL WHERE current_step_id IN (${ph})`).bind(...doomedIds).run();
	// Steps that already sent have campaign rows referencing them (FK, no cascade).
	await db.prepare(`UPDATE campaigns SET automation_step_id = NULL WHERE automation_step_id IN (${ph})`).bind(...doomedIds).run();

	// Deepest-first (FK: children reference parents via parent_step_id).
	for (const doomed of doomedIds) {
		await db.prepare('DELETE FROM automation_steps WHERE id = ? AND automation_id = ?').bind(doomed, automationId).run();
	}
	await compactPositions(db, automationId);
	return { ok: true, data: { deleted: doomedIds } };
}

// ── Subtree copies: branch duplicate + delete undo (#396) ─────────────────────────────────

/** #810: copy each webhook step's sealed signing secret (and its hint) onto its copy: the columns
 *  are never read into a row, so the copies above leave them out. Admins' copies only. */
async function copyActionSecrets(db: D1Database, pairs: [Pick<StepRow, 'id' | 'action_kind'>, number][]): Promise<void> {
	const hooks = pairs.filter(([src]) => src.action_kind === 'webhook');
	if (!hooks.length) return;
	await db.batch(
		hooks.map(([src, copy]) =>
			db
				.prepare(
					`UPDATE automation_steps SET (action_secret, action_secret_hint) = (SELECT action_secret, action_secret_hint FROM automation_steps WHERE id = ?) WHERE id = ?`
				)
				.bind(src.id, copy)
		)
	);
}

/** #810: a copy of admin-only steps for someone who may not copy them (not an admin in the
 *  builder). A webhook step keeps its place unfinished (activation is refused until an admin sets
 *  it up) with no URL, no ticked fields and no secret. A notify step loses its outside addresses
 *  and is unfinished when no team member is left. Returns the ids of the copies changed. */
async function clearGuardedCopies(db: D1Database, pairs: [Pick<StepRow, 'id' | 'action_kind' | 'action_config'>, number][]): Promise<number[]> {
	const hooks = pairs.filter(([src]) => src.action_kind === 'webhook').map(([, copy]) => copy);
	const stmts: D1PreparedStatement[] = [];
	if (hooks.length) {
		stmts.push(
			db
				.prepare(
					`UPDATE automation_steps SET action_config = NULL, action_secret = NULL, action_secret_hint = NULL, ready = 0
					 WHERE id IN (SELECT value FROM json_each(?))`
				)
				.bind(JSON.stringify(hooks))
		);
	}
	const notes: number[] = [];
	for (const [src, copy] of pairs) {
		if (src.action_kind !== 'notify' || !notifyHasOutside(src.action_config)) continue;
		notes.push(copy);
		stmts.push(
			db
				.prepare(`UPDATE automation_steps SET action_config = ?, ready = CASE WHEN ? THEN ready ELSE 0 END WHERE id = ?`)
				.bind(...withoutOutside(src.action_config), copy)
		);
	}
	if (stmts.length) await db.batch(stmts);
	return [...hooks, ...notes];
}

/** #810: a stored notify config without its outside addresses, and whether a team member is left. */
function withoutOutside(json: string | null | undefined): [string, number] {
	let cfg: Record<string, unknown> = {};
	try {
		cfg = JSON.parse(json ?? '{}');
	} catch {
		cfg = {};
	}
	const next: Record<string, unknown> = { ...cfg, emails: [] };
	delete next.admin_saved;
	return [JSON.stringify(next), Array.isArray(cfg.user_ids) && cfg.user_ids.length > 0 ? 1 : 0];
}

/** #810: an empty cleared copy of a webhook step (no URL, no fields, no secret, not ready):
 *  anyone who can edit the automation may delete it. */
function isClearedWebhook(r: { action_kind: string | null; action_config?: string | null; ready?: number | null; has_secret?: number | null }): boolean {
	return r.action_kind === 'webhook' && !r.action_config && !r.has_secret && !r.ready;
}

/** #810: the refusal for a non-admin acting on these rows (admin-only steps: webhooks, notify
 *  steps with an outside address), or null. Empty cleared webhook copies don't count. */
function adminOnlyRowsError(rows: { action_kind: string | null; action_config?: string | null; ready?: number | null; has_secret?: number | null }[]): string | null {
	for (const r of rows) {
		if (isClearedWebhook(r)) continue;
		const e = adminOnlyStepError(r);
		if (e) return e;
	}
	return null;
}

/** #810: an automation where copying an admin-only step needs an admin: active, or paused with
 *  contacts in it. */
async function isLive(db: D1Database, automationId: number): Promise<boolean> {
	const row = await db
		.prepare(
			`SELECT status, EXISTS (SELECT 1 FROM automation_enrollments WHERE automation_id = a.id AND status = 'active') AS busy FROM automations a WHERE id = ?`
		)
		.bind(automationId)
		.first<{ status: string; busy: number }>();
	return row?.status === 'active' || (row?.status === 'paused' && !!row.busy);
}

/**
 * #810: the columns of an opaque entry `{ kind, id }` in a whole-flow spec (what a spec read gives
 * for an admin-only step: a webhook step, or a notify step with an outside address). In a replace
 * of the same automation, the entry sent back unchanged keeps the stored step exactly (settings,
 * secret, finished or not) for anyone allowed to write the spec; only an admin may change it
 * there. In a create (a copy made from a read), an admin's copy is whole; anyone else's webhook
 * comes over unfinished and empty, and a notify step loses its outside addresses (unfinished when
 * no team member is left).
 */
async function opaqueStepColumns(db: D1Database, a: ActionSpec, ctx: StepCtx): Promise<{ ok: true; cols: Cols } | WriteFailure> {
	const id = posId(a.id);
	const kind = a.kind;
	const refusal = kind === 'webhook' ? WEBHOOK_ADMIN_ONLY : NOTIFY_OUTSIDE_STEP_ADMIN_ONLY;
	const changed = Object.keys(a).some((k) => k !== 'kind' && k !== 'id');
	if (!ctx.specWebhooks && !ctx.check) return fail(refusal);
	if (changed && !ctx.admin) return fail(refusal);
	const row = id
		? await db
				.prepare('SELECT automation_id, action_config, action_secret, action_secret_hint, ready FROM automation_steps WHERE id = ? AND action_kind = ?')
				.bind(id, kind)
				.first<{ automation_id: number; action_config: string | null; action_secret: string | null; action_secret_hint: string | null; ready: number }>()
		: null;
	const stored = (r: NonNullable<typeof row>): Cols => ({ action_config: r.action_config, action_secret: r.action_secret, action_secret_hint: r.action_secret_hint, ready: r.ready });
	const mode = ctx.specWebhooks?.mode ?? 'create';
	if (mode === 'replace') {
		if (!row || row.automation_id !== ctx.specWebhooks?.automationId) return fail('That step isn’t in this automation: send back the entry the spec read gave.');
		if (!changed) return { ok: true, cols: stored(row) };
		if (kind === 'notify') {
			const t = await actionConfigColumns(db, { kind: 'notify', notify: a.notify }, { stepId: null, admin: ctx.admin, builder: ctx.builder });
			return t.ok ? { ok: true, cols: { ...t.cols, ready: 1 } } : fail(t.error);
		}
		const t = await actionConfigColumns(db, { kind: 'webhook', webhook: a.webhook }, { stepId: null, admin: ctx.admin, mailKey: ctx.mailKey, ownHosts: ctx.ownHosts });
		if (!t.ok) return fail(t.error);
		// No new secret given: the stored one stays with the step.
		const keep = a.webhook && typeof a.webhook === 'object' && a.webhook.secret === undefined;
		return { ok: true, cols: { ...t.cols, ...(keep ? { action_secret: row.action_secret, action_secret_hint: row.action_secret_hint } : {}), ready: 1 } };
	}
	if (ctx.admin && row && !changed) return { ok: true, cols: stored(row) };
	if (kind === 'notify' && row) {
		const [cfg, teamLeft] = withoutOutside(row.action_config);
		return { ok: true, cols: { action_config: cfg, action_secret: null, action_secret_hint: null, ready: teamLeft ? row.ready : 0 } };
	}
	return { ok: true, cols: { action_config: null, action_secret: null, action_secret_hint: null, ready: 0 } };
}

/** A step and everything under it, parents before children (root first). */
async function subtreeRows(db: D1Database, automationId: number, stepId: number): Promise<SpecRow[]> {
	const rows = await db
		.prepare(
			`WITH RECURSIVE sub(id, depth) AS (
			   SELECT id, 0 FROM automation_steps WHERE id = ? AND automation_id = ?
			   UNION ALL
			   SELECT s.id, sub.depth + 1 FROM automation_steps s JOIN sub ON s.parent_step_id = sub.id
			 )
			 SELECT ${STEP_COLS.replace(/(^|,\s*)(\w+)/g, '$1s.$2')}, s.tag_on_open, s.tag_on_click, s.action_secret IS NOT NULL AS has_secret
			 FROM sub JOIN automation_steps s ON s.id = sub.id
			 ORDER BY sub.depth, s.parent_step_id, s.branch_label, s.position`
		)
		.bind(stepId, automationId)
		.all<SpecRow>();
	return rows.results;
}

const SUBTREE_COPY_COLS = [
	'delay_before_seconds', 'type', 'subject', 'body_md', 'body_blocks', 'preheader', 'from_email', 'tag_action', 'tag_name',
	'tag_on_open', 'tag_on_click', 'gate_kind', 'gate_name', 'gate_value', 'gate_rules', 'gate_ref_id', 'split_pct', 'weekday_only',
	'action_kind', 'target_automation_id', 'target_step_id', 'target_stage_id', 'only_from_stage_id', 'wait_config', 'target_tier', 'tier_days',
	'action_config', 'tag_changes', 'tag_fires_triggers', 'tag_real_people'
] as const;

/**
 * Insert copies of `rows` (root first, parents before children). The root lands in
 * `place` (the caller opened the gap); the rest keep their lane and order under the copied
 * parent. Step references inside the set point at the copies; references outside it are
 * kept when that step (or target automation) still exists, else cleared. Returns old → new ids.
 */
async function insertSubtree(
	db: D1Database,
	automationId: number,
	rows: SpecRow[],
	place: { parentId: number | null; label: string | null; position: number },
	// #810: `copy` = an admin's copy (webhook secrets copied), `copy-cleared` = anyone else's
	// (webhook steps unfinished, no settings), `restore` = an undo (a webhook step that had a
	// secret comes back unfinished: the secret was not kept, so it is entered again).
	mode: 'copy' | 'copy-cleared' | 'restore'
): Promise<Map<number, number>> {
	const inSet = new Set(rows.map((r) => r.id));
	const outsideIds = [...new Set(rows.flatMap((r) => [r.target_step_id, stepGateRef(r)].filter((x): x is number => !!x && !inSet.has(x))))];
	const liveSteps = new Set<number>();
	for (const id of outsideIds) {
		const hit = await db.prepare('SELECT id FROM automation_steps WHERE id = ? AND automation_id = ?').bind(id, automationId).first<{ id: number }>();
		if (hit) liveSteps.add(id);
	}
	const liveAutomations = new Set<number>();
	for (const id of new Set(rows.map((r) => r.target_automation_id).filter((x): x is number => !!x))) {
		if (await db.prepare('SELECT id FROM automations WHERE id = ?').bind(id).first()) liveAutomations.add(id);
	}

	const idMap = new Map<number, number>();
	const root = rows[0]?.id;
	for (const r of rows) {
		const isRoot = r.id === root;
		const parentId = isRoot ? place.parentId : (idMap.get(r.parent_step_id ?? -1) ?? null);
		if (!isRoot && parentId === null) continue; // orphan (shouldn't happen)
		const vals: Record<string, unknown> = {};
		for (const c of SUBTREE_COPY_COLS) vals[c] = (r as Record<string, unknown>)[c] ?? null;
		vals.tag_fires_triggers ??= 0; // #807: NOT NULL (an undo snapshot from before #807 has none)
		vals.tag_real_people ??= 0; // #808: NOT NULL (an undo snapshot from before #808 has none)
		// Refs inside the set are fixed up below; outside ones only while they still exist.
		vals.target_step_id = r.target_step_id && !inSet.has(r.target_step_id) && liveSteps.has(r.target_step_id) ? r.target_step_id : null;
		const gref = stepGateRef(r);
		if (gref) vals.gate_ref_id = !inSet.has(gref) && liveSteps.has(gref) ? gref : null;
		if (r.target_automation_id && !liveAutomations.has(r.target_automation_id)) vals.target_automation_id = null;
		vals.gate_rules = remapRuleSteps(r.gate_rules, (id) => (inSet.has(id) ? null : id));
		const cols = ['automation_id', 'position', 'parent_step_id', 'branch_label', ...SUBTREE_COPY_COLS];
		const ins = await db
			.prepare(`INSERT INTO automation_steps (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) RETURNING id`)
			.bind(automationId, isRoot ? place.position : r.position, parentId, isRoot ? place.label : r.branch_label, ...SUBTREE_COPY_COLS.map((c) => vals[c]))
			.first<{ id: number }>();
		idMap.set(r.id, ins!.id);
	}
	const pairs = rows.filter((r) => idMap.has(r.id)).map((r) => [r, idMap.get(r.id)!] as [SpecRow, number]);
	if (mode === 'copy') await copyActionSecrets(db, pairs);
	else if (mode === 'copy-cleared') await clearGuardedCopies(db, pairs);
	else {
		const signed = pairs.filter(([r]) => r.action_kind === 'webhook' && !!r.has_secret).map(([, copy]) => copy);
		if (signed.length) {
			await db
				.prepare('UPDATE automation_steps SET action_secret = NULL, action_secret_hint = NULL, ready = 0 WHERE id IN (SELECT value FROM json_each(?))')
				.bind(JSON.stringify(signed))
				.run();
		}
	}

	// Internal references → the copies.
	for (const r of rows) {
		const copy = idMap.get(r.id);
		if (!copy) continue;
		const sets: string[] = [];
		const binds: unknown[] = [];
		if (r.target_step_id && inSet.has(r.target_step_id)) {
			sets.push('target_step_id = ?');
			binds.push(idMap.get(r.target_step_id) ?? null);
		}
		const gref = stepGateRef(r);
		if (gref && inSet.has(gref)) {
			sets.push('gate_ref_id = ?');
			binds.push(idMap.get(gref) ?? null);
		}
		const set = parseGateRules(r.gate_rules);
		if (set?.rules.some((x) => (x.field === 'step_opened' || x.field === 'step_clicked') && inSet.has(Number(x.value)))) {
			sets.push('gate_rules = ?');
			binds.push(remapRuleSteps(r.gate_rules, (id) => (inSet.has(id) ? (idMap.get(id) ?? null) : id)));
		}
		if (sets.length) await db.prepare(`UPDATE automation_steps SET ${sets.join(', ')} WHERE id = ?`).bind(...binds, copy).run();
	}
	return idMap;
}

/** An opened / clicked condition's email-step id (gate_ref_id is a list id for list-member). */
function stepGateRef(r: { gate_kind: string | null; gate_ref_id: number | null }): number | null {
	return (r.gate_kind === 'opened' || r.gate_kind === 'clicked') && r.gate_ref_id ? r.gate_ref_id : null;
}

/** Rewrite the email-step ids inside a rule set (step_opened / step_clicked); null → ''. */
function remapRuleSteps(raw: string | null, map: (id: number) => number | null): string | null {
	const set = parseGateRules(raw);
	if (!set || !set.rules.some((x) => x.field === 'step_opened' || x.field === 'step_clicked')) return raw;
	const rules = set.rules.map((x) =>
		x.field === 'step_opened' || x.field === 'step_clicked' ? { ...x, value: String(map(Number(x.value)) ?? '') } : x
	);
	return JSON.stringify({ ...set, rules });
}

/** What deleting a step removes, kept so the delete can be undone (#396). */
export type StepSnapshot = {
	v: 1;
	automation_id: number;
	parent_step_id: number | null;
	branch_label: string | null;
	position: number;
	rows: SpecRow[];
	/** Steps outside the subtree that pointed into it (go-to targets, opened / clicked refs). */
	referrers: { id: number; field: 'target_step_id' | 'gate_ref_id'; old: number }[];
	/** #887: start triggers that named an email step of the subtree (re-pointed on undo). */
	triggers?: TriggerStepRef[];
};

/** Read a step's subtree before it is deleted; null when the step doesn't exist. */
export async function stepSnapshot(db: D1Database, automationId: number, stepId: number): Promise<StepSnapshot | null> {
	const rows = await subtreeRows(db, automationId, stepId);
	if (!rows.length) return null;
	const ids = new Set(rows.map((r) => r.id));
	const others = await db
		.prepare('SELECT id, gate_kind, gate_ref_id, target_step_id FROM automation_steps WHERE automation_id = ?')
		.bind(automationId)
		.all<{ id: number; gate_kind: string | null; gate_ref_id: number | null; target_step_id: number | null }>();
	const referrers: StepSnapshot['referrers'] = [];
	for (const o of others.results) {
		if (ids.has(o.id)) continue;
		if (o.target_step_id && ids.has(o.target_step_id)) referrers.push({ id: o.id, field: 'target_step_id', old: o.target_step_id });
		const g = stepGateRef(o);
		if (g && ids.has(g)) referrers.push({ id: o.id, field: 'gate_ref_id', old: g });
	}
	const root = rows[0];
	const triggers = await triggerStepRefs(db, [...ids]); // #887
	return { v: 1, automation_id: automationId, parent_step_id: root.parent_step_id, branch_label: root.branch_label, position: root.position, rows, referrers, triggers };
}

/**
 * Put a deleted step (and its subtree) back where it was (#396 undo). The rows get new ids;
 * go-to / opened / clicked references that pointed at them are re-pointed when they are
 * still empty or still name the old id. Contacts that deleteStep moved on stay where they are.
 */
export async function restoreStepSnapshot(
	db: D1Database,
	automationId: number,
	snap: StepSnapshot,
	actor: Actor,
	opts: WriteOpts = {}
): Promise<WriteResult<{ step_id: number; notice?: string }>> {
	void actor;
	if (!snap || snap.v !== 1 || snap.automation_id !== automationId || !Array.isArray(snap.rows) || !snap.rows.length) {
		return fail('Nothing to restore.');
	}
	const g = await guard(db, automationId, opts);
	if (!g.ok) return g;
	// #810: putting a webhook step back is for admins in the builder, like adding one.
	if (!opts.admin) {
		const refused = adminOnlyRowsError(snap.rows);
		if (refused) return fail(refused);
	}
	let parentId = snap.parent_step_id;
	let label = snap.branch_label;
	if (parentId !== null) {
		const parent = await db
			.prepare("SELECT id, type, wait_config FROM automation_steps WHERE id = ? AND automation_id = ? AND type IN ('branch', 'wait')")
			.bind(parentId, automationId)
			.first<{ id: number; type: string; wait_config: string | null }>();
		if (!parent || !stepHasLanes(parent)) return fail('The condition this step was in no longer exists.');
	} else label = null;
	const lane = await laneIds(db, automationId, parentId, label);
	const position = Math.max(0, Math.min(Number(snap.position) || 0, lane.length));
	await db
		.prepare('UPDATE automation_steps SET position = position + 1 WHERE automation_id = ? AND parent_step_id IS ? AND branch_label IS ? AND position >= ?')
		.bind(automationId, parentId, label, position)
		.run();
	const ids = await insertSubtree(db, automationId, snap.rows, { parentId, label, position }, 'restore');
	for (const r of snap.referrers ?? []) {
		const now = ids.get(r.old);
		if (!now || (r.field !== 'target_step_id' && r.field !== 'gate_ref_id')) continue;
		await db
			.prepare(`UPDATE automation_steps SET ${r.field} = ? WHERE id = ? AND automation_id = ? AND (${r.field} IS NULL OR ${r.field} = ?)`)
			.bind(now, r.id, automationId, r.old)
			.run();
	}
	await repointTriggerRefs(db, snap.triggers, ids); // #887: starts that named a restored email step
	await compactPositions(db, automationId);
	const secretLost = snap.rows.some((r) => r.action_kind === 'webhook' && !!r.has_secret);
	return { ok: true, data: { step_id: ids.get(snap.rows[0].id)!, ...(secretLost ? { notice: WEBHOOK_SECRET_AGAIN } : {}) } };
}

/** #810: said after an Undo brings back a webhook step that had a signing secret. */
export const WEBHOOK_SECRET_AGAIN = 'The webhook step is back but unfinished: its signing secret was not kept. Open it, enter the signing secret again and save it.';

/** Swap a step with its neighbour in its own lane; a no-op at either end. */
export async function moveStep(
	db: D1Database,
	automationId: number,
	input: { step_id: number; dir: 'up' | 'down' },
	actor: Actor,
	opts: WriteOpts = {}
): Promise<WriteResult> {
	void actor;
	const g = await guard(db, automationId, opts);
	if (!g.ok) return g;
	const me = await db
		.prepare('SELECT parent_step_id, branch_label FROM automation_steps WHERE id = ? AND automation_id = ?')
		.bind(input.step_id, automationId)
		.first<{ parent_step_id: number | null; branch_label: string | null }>();
	if (!me) return fail('Step not found.', 404);
	const ids = await laneIds(db, automationId, me.parent_step_id, me.branch_label);
	const i = ids.indexOf(input.step_id);
	const j = input.dir === 'up' ? i - 1 : i + 1;
	if (i < 0 || j < 0 || j >= ids.length) return { ok: true, data: null };
	// #810: a swap moves both steps: either being an admin-only step (or holding one in its
	// lanes) needs an admin.
	if (!opts.admin) {
		for (const id of [ids[i], ids[j]]) {
			const refused = adminOnlyRowsError(await subtreeRows(db, automationId, id));
			if (refused) return fail(refused);
		}
	}
	[ids[i], ids[j]] = [ids[j], ids[i]];
	await writeOrder(db, automationId, ids);
	return { ok: true, data: null };
}

/** Reorder one lane (default: the trunk): `order` must be exactly that lane's step ids. */
export async function reorderSteps(
	db: D1Database,
	automationId: number,
	input: { order: number[]; parent_step_id?: number | null; branch_label?: 'yes' | 'no' | null },
	actor: Actor,
	opts: WriteOpts = {}
): Promise<WriteResult> {
	void actor;
	const g = await guard(db, automationId, opts);
	if (!g.ok) return g;
	const parent = input.parent_step_id ? Number(input.parent_step_id) : null;
	const label = parent ? (input.branch_label === 'no' ? 'no' : 'yes') : null;
	const current = new Set(await laneIds(db, automationId, parent, label));
	const proposed = (input.order ?? []).map(Number);
	const proposedSet = new Set(proposed);
	const valid = proposed.length === current.size && proposedSet.size === proposed.length && [...current].every((x) => proposedSet.has(x));
	if (!valid) return fail('Invalid step order.');
	// #810: an admin-only step (or a step whose lanes hold one) keeps its place unless an admin
	// moves it. Moving other steps before or after it stays allowed; moving one across it changes
	// its place (the same as moving it), so that needs an admin too.
	if (!opts.admin) {
		const before = await laneIds(db, automationId, parent, label);
		for (const [i, id] of before.entries()) {
			if (proposed[i] === id) continue;
			const refused = adminOnlyRowsError(await subtreeRows(db, automationId, id));
			if (refused) return fail(refused);
		}
	}
	await writeOrder(db, automationId, proposed);
	return { ok: true, data: null };
}

async function laneIds(db: D1Database, automationId: number, parentId: number | null, label: string | null): Promise<number[]> {
	const rows = await db
		.prepare('SELECT id FROM automation_steps WHERE automation_id = ? AND parent_step_id IS ? AND branch_label IS ? ORDER BY position')
		.bind(automationId, parentId, label)
		.all<{ id: number }>();
	return rows.results.map((r) => r.id);
}

/** Rewrite positions to 0..n-1 in the given id order (ids assumed to be this automation's). */
async function writeOrder(db: D1Database, automationId: number, ids: number[]): Promise<void> {
	if (ids.length === 0) return;
	const stmt = db.prepare('UPDATE automation_steps SET position = ? WHERE id = ? AND automation_id = ?');
	await db.batch(ids.map((sid, idx) => stmt.bind(idx, sid, automationId)));
}

/** Renumber steps to 0..n-1 WITHIN each (parent_step_id, branch_label) sibling group —
 *  positions are sibling order in the tree (#75), never global. */
async function compactPositions(db: D1Database, automationId: number): Promise<void> {
	const rows = await db
		.prepare(
			`SELECT id, parent_step_id, branch_label FROM automation_steps
			 WHERE automation_id = ? ORDER BY parent_step_id, branch_label, position`
		)
		.bind(automationId)
		.all<{ id: number; parent_step_id: number | null; branch_label: string | null }>();
	const groups = new Map<string, number[]>();
	for (const r of rows.results) {
		const key = `${r.parent_step_id ?? 'trunk'}:${r.branch_label ?? ''}`;
		const grp = groups.get(key) ?? [];
		grp.push(r.id);
		groups.set(key, grp);
	}
	for (const ids of groups.values()) await writeOrder(db, automationId, ids);
}

// ── Whole-flow spec ──────────────────────────────────────────────────────────────────────

export type SpecOpts = {
	/** The From for email steps that omit `from_email` (Settings default From, else POSTMARK_FROM). */
	defaultFrom?: string;
	/** #805: how many start triggers the automation a spec replaces has (a replace only): with
	 *  two or more, a spec with only the old single `trigger` is refused (it would drop the rest). */
	storedTriggers?: number;
	/** #810: an admin in the builder (webhook steps and outside notify addresses). No API, MCP or
	 *  assistant caller sets it. */
	admin?: boolean;
	/** #810: set by replaceSpec: opaque webhook entries keep that automation's stored steps. */
	replaceOf?: number;
	/** #812: steps for which this is true are created unfinished (`ready = 0`) in their own
	 *  INSERT, so a draft is never ready for a moment (a template's starter emails, the steps
	 *  that wait for something the operator must finish). */
	unfinished?: (step: StepSpec) => boolean;
	/** #812: see AutomationExtra (createFromSpec only). */
	extra?: AutomationExtra;
};

/** #810: the webhook part of a spec write's step context. */
function specWebhookCtx(opts: SpecOpts): Pick<StepCtx, 'admin' | 'specWebhooks'> {
	return { admin: opts.admin, specWebhooks: opts.replaceOf ? { mode: 'replace', automationId: opts.replaceOf } : { mode: 'create', automationId: null } };
}

/** #810: a spec's opaque entries (`{ kind: 'webhook' | 'notify', id }`, admin-only steps): their
 *  paths, ids, the step's own wait, and `under`: the conditions it sits under (each ancestor's ref
 *  and the lane), which a spec write must keep. */
function specOpaqueEntries(spec: AutomationSpec): { path: string; id: number | null; wait: number; weekday: boolean; under: string }[] {
	if (!Array.isArray(spec?.steps)) return [];
	const out: { path: string; id: number | null; wait: number; weekday: boolean; under: string }[] = [];
	const walk = (steps: StepSpec[], path: string, under: string[], depth: number) => {
		steps.forEach((step, i) => {
			if (!step || typeof step !== 'object') return;
			const here = `${path}[${i}]`;
			const a = step.type === 'action' ? step.action : undefined;
			if (a && (a.kind === 'webhook' || a.kind === 'notify') && a.id !== undefined && a.id !== null) {
				out.push({ path: here, id: posId(a.id), wait: Math.max(0, Math.floor(Number(step.wait_seconds) || 0)), weekday: !!step.weekday_only, under: under.join('/') });
			}
			if (depth < 20 && specHasLanes(step)) {
				const name = step.ref ?? `?${here}`;
				walk(step.yes ?? [], `${here}.yes`, [...under, `${name}:yes`], depth + 1);
				walk(step.no ?? [], `${here}.no`, [...under, `${name}:no`], depth + 1);
			}
		});
	};
	walk(spec.steps, 'steps', [], 0);
	return out;
}

/** Every problem in a spec at once (empty = valid), each with a path like `steps[2].yes[0]`. */
export async function validateSpec(db: D1Database, spec: AutomationSpec, opts: SpecOpts = {}): Promise<SpecProblem[]> {
	const problems = specStructureProblems(spec);
	if (!spec || typeof spec !== 'object') return problems;
	// #805: `trigger` and `triggers` together must agree; `trigger` alone can't replace several.
	const both = triggerInputProblem(spec, opts.storedTriggers ?? 0);
	if (both) problems.unshift({ path: 'trigger', message: both });
	// #805: every start trigger (`triggers[i]`, or the old single `trigger`).
	const settledTriggers = new Set(problems.map((p) => p.path));
	// #853: a replace's stored rows, so a trigger written back with its path unchanged passes.
	const current = opts.replaceOf ? await triggerCols(db, opts.replaceOf) : [];
	const seen = new Set<number>();
	for (const { trigger, path } of specTriggers(spec)) {
		if (!trigger || typeof trigger !== 'object' || settledTriggers.has(path)) continue;
		const t = await triggerColumns(db, trigger, firstUseOpts({ refs: specRefs(spec), current }, trigger, seen));
		if (!t.ok) problems.push({ path, message: t.error });
		else if (t.cols.trigger_list_id) {
			const l = await db.prepare('SELECT id FROM lists WHERE id = ?').bind(t.cols.trigger_list_id).first();
			if (!l) problems.push({ path, message: 'That list, segment or tag no longer exists.' });
		}
	}
	// #412: entry conditions.
	if (spec.entry_rules !== undefined && spec.entry_rules !== null) {
		const set = normalizeRuleSet(spec.entry_rules);
		if (!set) problems.push({ path: 'entry_rules', message: 'Entry conditions need at least one valid rule (or null for none).' });
		else {
			const p = await entryRulesProblem(db, 0, set);
			if (p) problems.push({ path: 'entry_rules', message: p });
		}
	}
	// #812: exit goals (tags must exist; see resolveExitRules).
	if (spec.exit_rules !== undefined && spec.exit_rules !== null) {
		const x = await resolveExitRules(db, spec.exit_rules);
		if (!x.ok) problems.push({ path: 'exit_rules', message: x.error });
	}
	if (Array.isArray(spec.labels)) {
		const seen = new Set<string>();
		spec.labels.forEach((raw, i) => {
			const l = normalizeLabel(String(raw ?? ''));
			if (!l) problems.push({ path: `labels[${i}]`, message: 'Labels are 1–30 characters.' });
			else seen.add(l.toLowerCase());
		});
		if (seen.size > MAX_LABELS_PER_AUTOMATION) problems.push({ path: 'labels', message: `An automation can have up to ${MAX_LABELS_PER_AUTOMATION} labels.` });
	}
	if (!Array.isArray(spec.steps)) return problems;
	const refs = specRefs(spec);
	const settled = new Set(problems.map((p) => p.path));
	for (const { step, path } of walkSpec(spec.steps)) {
		if (!step || typeof step !== 'object' || !(STEP_TYPES as readonly string[]).includes(step.type) || settled.has(path)) continue;
		const r = await stepColumns(db, step.type, step, { automationId: 0, stepId: null, refs, selfRef: step.ref, defaultFrom: opts.defaultFrom, unfinished: opts.unfinished?.(step) === true, ...specWebhookCtx(opts) });
		if (!r.ok) problems.push({ path, message: r.error });
	}
	// #810: one stored webhook step can stand in one place only.
	const hookIds = specOpaqueEntries(spec).map((x) => x.id);
	if (new Set(hookIds).size !== hookIds.length) problems.push({ path: 'steps', message: 'The same step is in the spec twice.' });
	return problems;
}

/**
 * Create a draft automation from a whole-flow spec: validate everything first, then insert
 * the automation, every step (lane by lane), the ref fix-ups (go-to targets, opened / clicked
 * refs) and the labels. If anything fails part-way the rows written so far are deleted.
 */
export async function createFromSpec(
	db: D1Database,
	spec: AutomationSpec,
	actor: Actor,
	opts: SpecOpts = {}
): Promise<WriteResult<{ automation_id: number; step_ids: Record<string, number>; cleared_steps: string[] }>> {
	opts = { ...opts, replaceOf: undefined };
	const problems = await validateSpec(db, spec, opts);
	if (problems.length) {
		const first = problems[0];
		return { ok: false, error: `${first.path ? `${first.path}: ` : ''}${first.message}${problems.length > 1 ? ` (+${problems.length - 1} more)` : ''}`, problems };
	}
	// #812: exit goals, resolved (tag ids), go in the automation's own INSERT.
	const exits = spec.exit_rules ? await resolveExitRules(db, spec.exit_rules) : null;
	if (exits && !exits.ok) return fail(exits.error);
	const extra: AutomationExtra = { ...opts.extra, ...(exits?.ok && exits.rules.length ? { exit_rules: JSON.stringify(exits.rules) } : {}) };
	const created = await createAutomation(db, { name: spec.name, triggers: specTriggers(spec).map((t) => t.trigger), reentry: spec.reentry, restart_window_seconds: spec.restart_window_seconds, resend_guard_days: spec.resend_guard_days }, actor, {
		refs: specRefs(spec),
		extra
	});
	if (!created.ok) return created;
	const id = created.data.automation_id;
	let ids = new Map<string, number>();
	try {
		const inserted = await insertSpecSteps(db, id, spec, opts);
		if (!inserted.ok) {
			await discardAutomation(db, id);
			return fail(inserted.error);
		}
		ids = inserted.ids;
		await writeSpecTriggerExtras(db, id, spec, ids);
		for (const label of spec.labels ?? []) {
			const r = await insertLabel(db, id, String(label));
			if (!r.ok) {
				await discardAutomation(db, id);
				return fail(r.error);
			}
		}
	} catch (e) {
		await discardAutomation(db, id);
		return fail(`Couldn't create the automation: ${e instanceof Error ? e.message : String(e)}`);
	}
	// #810: webhook steps copied from a read come over unfinished and empty unless an admin copied them.
	const cleared = opts.admin ? [] : specOpaqueEntries(spec).map((x) => x.path);
	return { ok: true, data: { automation_id: id, step_ids: Object.fromEntries(ids), cleared_steps: cleared } };
}

/** #412: after a spec's steps exist — the trigger config's own-step refs → real ids, and the
 *  entry conditions (validated already). */
async function writeSpecTriggerExtras(db: D1Database, automationId: number, spec: AutomationSpec, ids: Map<string, number>): Promise<void> {
	await resolveTriggerRefs(db, automationId, ids);
	const set = spec.entry_rules ? normalizeRuleSet(spec.entry_rules) : null;
	await db.prepare('UPDATE automations SET entry_rules = ? WHERE id = ?').bind(set ? JSON.stringify(set) : null, automationId).run();
}

/** #805: rewrite every trigger config of an automation through `fix` (own-step refs → ids,
 *  duplicate → the copies), then refresh the copy in the old columns. */
async function rewriteTriggerConfigs(db: D1Database, automationId: number, fix: (json: string) => string | null): Promise<void> {
	const stmts: D1PreparedStatement[] = [];
	for (const t of await triggersOf(db, automationId)) {
		if (!t.trigger_config) continue;
		const next = fix(t.trigger_config);
		if (next !== t.trigger_config) stmts.push(db.prepare('UPDATE automation_triggers SET trigger_config = ? WHERE id = ?').bind(next, t.id));
	}
	if (stmts.length) await db.batch([...stmts, legacyMirror(db, automationId)]);
}

/** #412 / #805: a spec's own-step refs in every trigger config → the real step ids. */
async function resolveTriggerRefs(db: D1Database, automationId: number, ids: Map<string, number>): Promise<void> {
	await rewriteTriggerConfigs(db, automationId, (json) => resolveConfigRefs(json, ids));
}

/** Insert every step of a (validated) spec into an automation, lane by lane, then apply the
 *  ref fix-ups. On failure, `inserted` lists the rows written so far (for the caller to drop). */
async function insertSpecSteps(
	db: D1Database,
	automationId: number,
	spec: AutomationSpec,
	opts: SpecOpts
): Promise<{ ok: true; ids: Map<string, number>; inserted: number[] } | { ok: false; error: string; inserted: number[] }> {
	const refs = specRefs(spec);
	const ids = new Map<string, number>();
	const inserted: number[] = [];
	const pending: { stepId: number; fixups: Fixup[] }[] = [];
	const insertLane = async (steps: StepSpec[], parentId: number | null, label: string | null): Promise<string | null> => {
		for (let i = 0; i < steps.length; i++) {
			const s = steps[i];
			const unfinished = opts.unfinished?.(s) === true;
			const r = await stepColumns(db, s.type, s, { automationId, stepId: null, refs, selfRef: s.ref, defaultFrom: opts.defaultFrom, unfinished, ...specWebhookCtx(opts) });
			if (!r.ok) return r.error;
			const row: Cols = {
				automation_id: automationId,
				position: i,
				type: s.type,
				parent_step_id: parentId,
				branch_label: label,
				subject: '',
				body_md: '',
				from_email: '',
				...r.cols,
				...(unfinished ? { ready: 0 } : {})
			};
			// #810: `ready` comes only from an opaque webhook entry (a kept step, or an unfinished copy),
			// and (#812) from `opts.unfinished`.
			const keys = Object.keys(row).filter((k) => WRITABLE.has(k) || ['automation_id', 'position', 'type', 'parent_step_id', 'branch_label', 'ready'].includes(k));
			const ins = await db
				.prepare(`INSERT INTO automation_steps (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')}) RETURNING id`)
				.bind(...keys.map((k) => row[k]))
				.first<{ id: number }>();
			const stepId = ins!.id;
			inserted.push(stepId);
			if (s.ref) ids.set(s.ref, stepId);
			if (r.fixups.length) pending.push({ stepId, fixups: r.fixups });
			if (specHasLanes(s)) {
				const yes = await insertLane(s.yes ?? [], stepId, 'yes');
				if (yes) return yes;
				const no = await insertLane(s.no ?? [], stepId, 'no');
				if (no) return no;
			}
		}
		return null;
	};
	const problem = await insertLane(spec.steps, null, null);
	if (problem) return { ok: false, error: problem, inserted };
	for (const p of pending) {
		for (const fix of p.fixups) await writeCols(db, automationId, p.stepId, fix(ids));
	}
	return { ok: true, ids, inserted };
}

/** Delete a set of this automation's step rows, whatever points at them (parents, go-to
 *  targets, enrollment pointers, sent campaigns) cleared first. */
async function deleteStepRows(db: D1Database, automationId: number, stepIds: number[]): Promise<void> {
	for (let i = 0; i < stepIds.length; i += 40) {
		const part = stepIds.slice(i, i + 40);
		const ph = part.map(() => '?').join(', ');
		await db.batch([
			db.prepare(`UPDATE automation_enrollments SET current_step_id = NULL WHERE current_step_id IN (${ph})`).bind(...part),
			db.prepare(`UPDATE campaigns SET automation_step_id = NULL WHERE automation_step_id IN (${ph})`).bind(...part),
			db
				.prepare(`UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL WHERE automation_id = ? AND id IN (${ph})`)
				.bind(automationId, ...part)
		]);
	}
	for (let i = 0; i < stepIds.length; i += 40) {
		const part = stepIds.slice(i, i + 40);
		await db
			.prepare(`DELETE FROM automation_steps WHERE automation_id = ? AND id IN (${part.map(() => '?').join(', ')})`)
			.bind(automationId, ...part)
			.run();
	}
}

/** Enrollment passes of any status (a replace / delete needs none at all). */
async function enrollmentTotal(db: D1Database, automationId: number): Promise<number> {
	const n = await db.prepare('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?').bind(automationId).first<{ n: number }>();
	return n?.n ?? 0;
}

/**
 * #347: replace a DRAFT's whole flow with a spec — name, trigger, re-entry, every step and
 * (when the spec has `labels`) the labels. Refused (409) unless the automation is a draft
 * with no enrollments at all. The new steps are written before the old ones are dropped, so
 * a failure part-way leaves the old flow as it was.
 */
export async function replaceSpec(
	db: D1Database,
	automationId: number,
	spec: AutomationSpec,
	actor: Actor,
	opts: SpecOpts = {}
): Promise<WriteResult<{ step_ids: Record<string, number> }>> {
	void actor;
	const a = await db.prepare('SELECT id, name, status FROM automations WHERE id = ?').bind(automationId).first<AutomationRow>();
	if (!a) return fail('Automation not found.', 404);
	if (a.status !== 'draft') return fail(`“${a.name}” is ${a.status}. Only a draft's whole flow can be replaced.`, 409);
	const enrolled = await enrollmentTotal(db, automationId);
	if (enrolled > 0) return fail(`“${a.name}” has ${enrolled} enrollment${enrolled === 1 ? '' : 's'}; its flow can't be replaced.`, 409);

	const current = await triggerCols(db, automationId);
	// #833: before anything is changed.
	const held = heldPatternProblem(current, specTriggers(spec).map((x) => x.trigger), opts);
	if (held) return fail(held);
	opts = { ...opts, replaceOf: automationId };
	const problems = await validateSpec(db, spec, { ...opts, storedTriggers: current.length });
	if (problems.length) {
		const first = problems[0];
		return { ok: false, error: `${first.path ? `${first.path}: ` : ''}${first.message}${problems.length > 1 ? ` (+${problems.length - 1} more)` : ''}`, problems };
	}
	const oldRows = (
		await db
			.prepare(
				`SELECT id, action_kind, action_config, ready, action_secret IS NOT NULL AS has_secret, delay_before_seconds, weekday_only FROM automation_steps WHERE automation_id = ?`
			)
			.bind(automationId)
			.all<{ id: number; action_kind: string | null; action_config: string | null; ready: number; has_secret: number; delay_before_seconds: number; weekday_only: number }>()
	).results;
	const old = oldRows.map((r) => r.id);
	// #810: leaving out an admin-only step deletes it, and moving it or changing its wait moves it:
	// admins only. Each must come back as its entry from the spec read, in the same place.
	if (!opts.admin) {
		const entries = specOpaqueEntries(spec);
		const now = await readSpec(db, automationId);
		const placeOf = new Map(now.ok ? specOpaqueEntries(now.data).map((x) => [x.id, x.under]) : []);
		for (const r of oldRows) {
			const refusal = adminOnlyRowsError([r]);
			if (!refusal) continue;
			const entry = entries.find((x) => x.id === r.id);
			if (!entry) return fail(`${refusal} Keep each such step's entry from the spec read (its kind and id) as it is.`);
			// Same conditions and lane (steps may be added or removed before or after it) and the same wait.
			if (entry.under !== placeOf.get(r.id) || entry.wait !== (r.delay_before_seconds ?? 0) || entry.weekday !== !!r.weekday_only) {
				return fail(`${refusal} Keep it under the same conditions with the same wait.`);
			}
		}
	}
	const inserted = await insertSpecSteps(db, automationId, spec, opts);
	if (!inserted.ok) {
		await deleteStepRows(db, automationId, inserted.inserted);
		return fail(inserted.error);
	}
	await deleteStepRows(db, automationId, old);

	// #805: every start trigger, paired with the stored ones by id, then by being the same
	// trigger (validated above).
	const t = await triggerListColumns(db, specTriggers(spec).map((x) => x.trigger), { refs: specRefs(spec), current });
	if (!t.ok) return t;
	await writeTriggerRows(db, automationId, matchTriggerRows(current, t.cols));
	await resolveTriggerRefs(db, automationId, inserted.ids);
	await db
		.prepare(
			`UPDATE automations SET name = ?, reentry = ?, restart_window_seconds = COALESCE(?, restart_window_seconds),
			   resend_guard_days = COALESCE(?, resend_guard_days) WHERE id = ?`
		)
		.bind(spec.name.trim(), spec.reentry ?? 'once', spec.restart_window_seconds ?? null, spec.resend_guard_days ?? null, automationId)
		.run();
	// #812: exit goals only when the spec has the key (null or [] clears them).
	if (spec.exit_rules !== undefined) {
		const x = spec.exit_rules ? await resolveExitRules(db, spec.exit_rules) : { ok: true as const, rules: [] };
		if (!x.ok) return fail(x.error);
		await db.prepare('UPDATE automations SET exit_rules = ? WHERE id = ?').bind(x.rules.length ? JSON.stringify(x.rules) : null, automationId).run();
	}
	// #412: entry conditions only when the spec has the key (null clears them).
	if (spec.entry_rules !== undefined) {
		const set = spec.entry_rules ? normalizeRuleSet(spec.entry_rules) : null;
		await db.prepare('UPDATE automations SET entry_rules = ? WHERE id = ?').bind(set ? JSON.stringify(set) : null, automationId).run();
	}
	if (Array.isArray(spec.labels)) {
		await db.prepare('DELETE FROM automation_labels WHERE automation_id = ?').bind(automationId).run();
		for (const label of spec.labels) {
			const r = await insertLabel(db, automationId, String(label));
			if (!r.ok) return fail(r.error);
		}
	}
	return { ok: true, data: { step_ids: Object.fromEntries(inserted.ids) } };
}

/**
 * Duplicate a whole automation as a draft copy (#77) — steps, tree structure, branch
 * conditions and labels. Parent / step refs are remapped to the copies; list, stage and
 * other-automation ids are copied as-is. (Moved here from the builder's `duplicate` action
 * for #347, unchanged.)
 */
export async function duplicateAutomation(
	db: D1Database,
	automationId: number,
	actor: Actor,
	// #810: only an admin in the builder copies webhook steps whole (URL, fields, secret); anyone
	// else's copy keeps them in place, unfinished and empty (`cleared_steps` = the copies' ids).
	opts: { admin?: boolean } = {}
): Promise<WriteResult<{ automation_id: number; cleared_steps: number[] }>> {
	void actor;
	const src = await db
		.prepare(
			`SELECT name, exit_rules, entry_rules, reentry, restart_window_seconds, resend_guard_days FROM automations WHERE id = ?`
		)
		.bind(automationId)
		.first<{
			name: string;
			exit_rules: string | null;
			entry_rules: string | null;
			reentry: string;
			restart_window_seconds: number | null;
			resend_guard_days: number | null;
		}>();
	if (!src) return fail('Automation not found.', 404);

	// #805: inserted as manual; every start trigger is copied below (no check: the copy is a draft).
	// #806: the re-entry choice and the restart limit come along.
	const created = await db
		.prepare(
			`INSERT INTO automations (name, status, trigger_type, exit_rules, entry_rules, reentry, restart_window_seconds, resend_guard_days)
			 VALUES (?, 'draft', 'manual', ?, ?, ?, ?, ?) RETURNING id`
		)
		.bind(
			`${src.name} (copy)`,
			src.exit_rules, // #397: exit goals hold list / stage / tag names, never step ids — copied as-is
			src.entry_rules, // #412: no step refs (refused on save) — copied as-is
			parseReentry(src.reentry),
			src.restart_window_seconds ?? RESTART_WINDOW_DEFAULT,
			src.resend_guard_days ?? RESEND_GUARD_DEFAULT
		)
		.first<{ id: number }>();
	const newId = created!.id;
	await writeTriggerRows(db, newId, (await triggerCols(db, automationId)).map((c) => ({ cols: c.cols })));

	const steps = await db
		.prepare(`SELECT ${STEP_COLS}, tag_on_open, tag_on_click FROM automation_steps WHERE automation_id = ? ORDER BY position`)
		.bind(automationId)
		.all<SpecRow>();

	// Parents before children: insert in passes, mapping old→new ids as we go.
	const idMap = new Map<number, number>();
	let remaining = [...steps.results];
	while (remaining.length) {
		const ready = remaining.filter((s) => s.parent_step_id === null || idMap.has(s.parent_step_id));
		if (ready.length === 0) break; // orphaned rows (shouldn't happen) — skip them
		for (const s of ready) {
			const row = await db
				.prepare(
					`INSERT INTO automation_steps
					   (automation_id, position, delay_before_seconds, type, tag_action, tag_name, tag_on_open, tag_on_click,
					    gate_kind, gate_name, gate_value, subject, body_md, preheader, from_email,
					    parent_step_id, branch_label, gate_ref_id, split_pct, weekday_only, action_kind, target_automation_id,
					    target_stage_id, only_from_stage_id, gate_rules, body_blocks, ready, wait_config, target_tier, tier_days, action_config,
					    tag_changes, tag_fires_triggers, tag_real_people)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
				)
				.bind(
					newId, s.position, s.delay_before_seconds, s.type, s.tag_action, s.tag_name,
					s.tag_on_open, s.tag_on_click, s.gate_kind, s.gate_name, s.gate_value,
					s.subject, s.body_md, s.preheader, s.from_email,
					s.parent_step_id === null ? null : idMap.get(s.parent_step_id)!,
					s.branch_label,
					s.gate_ref_id, // remapped below once every step id is known
					s.split_pct,
					s.weekday_only,
					// #128: target_automation_id points at a DIFFERENT automation entirely
					// (not a step in this tree) — copied as-is, never remapped.
					s.action_kind,
					s.target_automation_id,
					// #207: stage ids are global (not steps in this tree) — copied as-is.
					s.target_stage_id,
					s.only_from_stage_id,
					s.gate_rules, // #221: email-step refs inside are remapped below
					s.body_blocks ?? null,
					s.ready ?? 1,
					s.wait_config ?? null, // #397
					s.target_tier ?? null, // #460
					s.tier_days ?? null,
					s.action_config ?? null, // #467
					s.tag_changes ?? null, // #807
					s.tag_fires_triggers ?? 0,
					s.tag_real_people ?? 0 // #808
				)
				.first<{ id: number }>();
			idMap.set(s.id, row!.id);
		}
		remaining = remaining.filter((s) => !idMap.has(s.id));
	}
	const pairs = steps.results.filter((s) => idMap.has(s.id)).map((s) => [s, idMap.get(s.id)!] as [SpecRow, number]);
	const cleared = opts.admin ? (await copyActionSecrets(db, pairs), []) : await clearGuardedCopies(db, pairs); // #810

	// Remap opened/clicked email-step refs to the copies (list-member refs are list
	// ids — left as-is). A ref outside the copy (deleted step) nulls out.
	for (const s of steps.results) {
		if ((s.gate_kind === 'opened' || s.gate_kind === 'clicked') && s.gate_ref_id) {
			await db
				.prepare('UPDATE automation_steps SET gate_ref_id = ? WHERE id = ?')
				.bind(idMap.get(s.gate_ref_id) ?? null, idMap.get(s.id)!)
				.run();
		}
		// #221: rule-set email-step refs (step_opened/step_clicked) → the copies; list ids stay.
		const set = parseGateRules(s.gate_rules);
		if (set && idMap.has(s.id) && set.rules.some((r) => r.field === 'step_opened' || r.field === 'step_clicked')) {
			const rules = set.rules.map((r) =>
				r.field === 'step_opened' || r.field === 'step_clicked' ? { ...r, value: String(idMap.get(Number(r.value)) ?? '') } : r
			);
			await db
				.prepare('UPDATE automation_steps SET gate_rules = ? WHERE id = ?')
				.bind(JSON.stringify({ ...set, rules }), idMap.get(s.id)!)
				.run();
		}
		// #146: goto_step targets are steps in this tree — point them at the copies.
		if (s.target_step_id && idMap.has(s.id)) {
			await db
				.prepare('UPDATE automation_steps SET target_step_id = ? WHERE id = ?')
				.bind(idMap.get(s.target_step_id) ?? null, idMap.get(s.id)!)
				.run();
		}
	}

	// #412: an engagement trigger on one of this automation's own email steps → the copy's step
	// (another automation's step stays as-is).
	await rewriteTriggerConfigs(db, newId, (json) => remapConfigSteps(json, (id) => idMap.get(id) ?? id));

	await copyLabels(db, automationId, newId);
	return { ok: true, data: { automation_id: newId, cleared_steps: cleared } };
}

/** #347: delete a DRAFT that never ran — no enrollments of any status and no campaign rows
 *  (else 409). Steps, labels and branch hits go with it. */
export async function deleteDraftAutomation(db: D1Database, automationId: number, actor: Actor): Promise<WriteResult> {
	void actor;
	const a = await db.prepare('SELECT id, name, status FROM automations WHERE id = ?').bind(automationId).first<AutomationRow>();
	if (!a) return fail('Automation not found.', 404);
	if (a.status !== 'draft') return fail(`“${a.name}” is ${a.status}. Only a draft can be deleted this way.`, 409);
	if ((await enrollmentTotal(db, automationId)) > 0) return fail(`“${a.name}” has enrollments and can't be deleted.`, 409);
	const sent = await db.prepare('SELECT COUNT(*) AS n FROM campaigns WHERE automation_id = ?').bind(automationId).first<{ n: number }>();
	if ((sent?.n ?? 0) > 0) return fail(`“${a.name}” has campaign rows and can't be deleted.`, 409);
	await db.batch([
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL WHERE automation_id = ?').bind(automationId),
		db.prepare("DELETE FROM automations WHERE id = ? AND status = 'draft'").bind(automationId)
	]);
	return { ok: true, data: null };
}

/** Delete a just-created automation and everything createFromSpec wrote for it. */
async function discardAutomation(db: D1Database, id: number): Promise<void> {
	// Leaves first: a step can only go once no step points at it as its parent.
	for (let guardN = 0; guardN < 50; guardN++) {
		const r = await db
			.prepare(
				`DELETE FROM automation_steps WHERE automation_id = ?
				   AND id NOT IN (SELECT parent_step_id FROM automation_steps WHERE automation_id = ? AND parent_step_id IS NOT NULL)`
			)
			.bind(id, id)
			.run();
		if (!r.meta.changes) break;
	}
	await db.prepare('DELETE FROM automation_labels WHERE automation_id = ?').bind(id).run();
	await db.prepare("DELETE FROM automations WHERE id = ? AND status = 'draft'").bind(id).run();
}

type SpecRow = StepRow & { tag_on_open: string | null; tag_on_click: string | null; has_secret?: number };

/**
 * An automation as a whole-flow spec, in canonical form (every field of the step's type
 * present, defaults included), so `createFromSpec(readSpec(x))` rebuilds the same flow.
 * Steps that other steps point at (go-to targets, opened / clicked email steps) get refs
 * `s<N>` — N = the step's place in depth-first order (branch, YES lane, NO lane). A
 * reference to a deleted step reads as `step_ref: null` (re-import then asks for one).
 */
export async function readSpec(db: D1Database, automationId: number): Promise<WriteResult<AutomationSpec>> {
	const a = await db
		.prepare(
			`SELECT name, reentry, restart_window_seconds, resend_guard_days, entry_rules, exit_rules FROM automations WHERE id = ?`
		)
		.bind(automationId)
		.first<{ name: string; reentry: string; restart_window_seconds: number | null; resend_guard_days: number | null; entry_rules: string | null; exit_rules: string | null }>();
	if (!a) return fail('Automation not found.', 404);
	const stored = await triggerCols(db, automationId); // #805
	const triggers = stored.map((t) => t.cols);
	const rows = (
		await db
			.prepare(`SELECT ${STEP_COLS}, tag_on_open, tag_on_click FROM automation_steps WHERE automation_id = ? ORDER BY position, id`)
			.bind(automationId)
			.all<SpecRow>()
	).results;
	const lanes = new Map<string, SpecRow[]>();
	for (const r of rows) {
		const key = `${r.parent_step_id ?? ''}:${r.branch_label ?? ''}`;
		lanes.set(key, [...(lanes.get(key) ?? []), r]);
	}
	const lane = (parent: number | null, label: string | null) => lanes.get(`${parent ?? ''}:${label ?? ''}`) ?? [];

	// Depth-first order → ref names for the referenced steps.
	const order: SpecRow[] = [];
	const walk = (steps: SpecRow[], depth: number) => {
		for (const s of steps) {
			order.push(s);
			if (stepHasLanes(s) && depth < 20) {
				walk(lane(s.id, 'yes'), depth + 1);
				walk(lane(s.id, 'no'), depth + 1);
			}
		}
	};
	walk(lane(null, null), 0);
	const referenced = new Set<number>();
	for (const s of order) {
		if (s.action_kind === 'goto_step' && s.target_step_id) referenced.add(s.target_step_id);
		if (!s.gate_rules && (s.gate_kind === 'opened' || s.gate_kind === 'clicked') && s.gate_ref_id) referenced.add(s.gate_ref_id);
		for (const r of parseGateRules(s.gate_rules)?.rules ?? []) {
			if (r.field === 'step_opened' || r.field === 'step_clicked') referenced.add(Number(r.value));
		}
	}
	// #412: an engagement trigger on one of this automation's own email steps names it by ref.
	const own = new Set(rows.map((r) => r.id));
	for (const t of triggers) {
		// #808: "Contact replies" names an email the same way.
		for (const id of triggerConfigEmailIds(t.trigger_type, t.trigger_config)?.steps ?? []) if (own.has(id)) referenced.add(id);
	}
	// #810: the steps an admin-only step sits under get refs, so a spec write can tell that it
	// stayed under the same conditions (see replaceSpec).
	const byId = new Map(rows.map((r) => [r.id, r]));
	for (const s of order) {
		if (!adminOnlyRowsError([s])) continue;
		for (let p = s.parent_step_id, n = 0; p && n < 20; p = byId.get(p)?.parent_step_id ?? null, n++) referenced.add(p);
	}
	const refOf = new Map<number, string>();
	order.forEach((s, i) => {
		if (referenced.has(s.id)) refOf.set(s.id, `s${i + 1}`);
	});
	const ref = (stepId: number | null | undefined) => (stepId ? (refOf.get(stepId) ?? null) : null);
	const stepRefOf = (id: number) => (refOf.has(id) ? { step_ref: refOf.get(id)! } : id);

	const toSpec = (s: SpecRow): StepSpec => {
		const out: StepSpec = { type: s.type as StepType };
		if (refOf.has(s.id)) out.ref = refOf.get(s.id);
		out.wait_seconds = s.delay_before_seconds ?? 0;
		out.weekday_only = !!s.weekday_only;
		if (s.type === 'email') {
			out.subject = s.subject;
			out.from_email = s.from_email;
			out.preheader = s.preheader ?? null;
			const blocks = storedBlocks(s.body_blocks);
			if (blocks) out.body_blocks = blocks;
			else out.body_md = s.body_md;
			out.tag_on_open = s.tag_on_open ?? null;
			out.tag_on_click = s.tag_on_click ?? null;
			// #808: written out only when off (on is what a spec step gets when it says nothing).
			if (s.tag_real_people !== 1) out.tag_real_people = false;
		} else if (s.type === 'tag') {
			// #807: one change reads in the one-tag form, as before; several as tag_add / tag_remove
			// (the full picture), plus tag_action / tag_name set to the first change so an older
			// client still sees a tag on the step. A write with tag_add / tag_remove ignores those two.
			// The switch is written out only when off (on is what a spec step gets when it says nothing).
			const c = stepTagChanges(s);
			out.tag_action = c.add.length ? 'add' : c.remove.length ? 'remove' : 'add';
			out.tag_name = c.add[0] ?? c.remove[0] ?? '';
			if (c.add.length + c.remove.length > 1) {
				out.tag_add = c.add;
				out.tag_remove = c.remove;
			}
			if (s.tag_fires_triggers !== 1) out.tag_fires_triggers = false;
		} else if (s.type === 'branch') {
			out.condition = conditionSpec(s, ref);
			out.yes = lane(s.id, 'yes').map(toSpec);
			out.no = lane(s.id, 'no').map(toSpec);
		} else if (s.type === 'action') {
			out.action = actionSpec(s, ref);
		} else if (s.type === 'wait') {
			// #397: an unreadable config reads as the bare default (re-import then validates it).
			out.wait = parseWait(s.wait_config) ?? { ...DEFAULT_WAIT };
			// #809: always said for a rules wait, so a re-import (left out = on) keeps an older wait off.
			if (out.wait.mode === 'rules') out.wait.since_start = out.wait.since_start === true;
			if (waitHasLanes(out.wait)) {
				out.yes = lane(s.id, 'yes').map(toSpec);
				out.no = lane(s.id, 'no').map(toSpec);
			}
		}
		return out;
	};

	return {
		ok: true,
		data: {
			name: a.name,
			// #805: `triggers` = every start trigger with its `id`; `trigger` = a copy of the first
			// (manual when none) for older clients. Sent back together they agree, so a write
			// accepts them (triggerInputProblem) and uses `triggers`.
			trigger: stored.length ? { id: stored[0].id, ...triggerSpec(stored[0].cols, stepRefOf) } : { type: 'manual' },
			triggers: stored.map((t) => ({ id: t.id, ...triggerSpec(t.cols, stepRefOf) })),
			reentry: parseReentry(a.reentry),
			// #806: only with 'restart', so other flows read back unchanged.
			...(a.reentry === 'restart'
				? {
						restart_window_seconds: a.restart_window_seconds ?? RESTART_WINDOW_DEFAULT,
						resend_guard_days: a.resend_guard_days ?? RESEND_GUARD_DEFAULT
					}
				: {}),
			labels: await listLabels(db, automationId),
			// #412: only when set, so a flow without entry conditions reads back unchanged.
			...(a.entry_rules && parseGateRules(a.entry_rules) ? { entry_rules: parseGateRules(a.entry_rules) } : {}),
			// #812: exit goals (a tag goal with its id and the tag's current name).
			...(await exitRulesRead(db, a.exit_rules)),
			steps: lane(null, null).map(toSpec)
		}
	};
}

// ── Activation checks (#395) ─────────────────────────────────────────────────────────────
// The activate action (automation-bulk.ts `activationProblems`) re-runs the save validation
// on what is stored, so a flow can't go live with a step that was never finished or whose
// references (list, stage, step, automation, site) were deleted since it was saved.

export type StoredStep = SpecRow;

/** Why one stored trigger can't fire, or null. */
export async function storedTriggerProblem(db: D1Database, a: TriggerCols): Promise<string | null> {
	// #833: a stored link condition that, without one recipient's value, is only a site's address.
	if (a.trigger_type === 'email_clicked' && linkNeedsReview(parseEngagementConfig('email_clicked', a.trigger_config ?? null))) return PATTERN_REVIEW_PROBLEM;
	const t = await triggerColumns(db, triggerSpec(a), { stored: true });
	if (!t.ok) return t.error;
	if (t.cols.trigger_list_id) {
		const l = await db.prepare('SELECT id FROM lists WHERE id = ?').bind(t.cols.trigger_list_id).first();
		if (!l) return 'The trigger’s list, segment, tag or company no longer exists.';
	}
	return null;
}

/** #870: activation refuses a Condition step or rules wait whose stored rules hold an entry that is
 *  not a condition (so resuming a paused automation needs the step saved again first). */
export const UNREADABLE_STEP_PROBLEM = 'A condition here could not be read. Open the step, check its conditions and save.';

function jsonOrNull(raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

/** Why one stored step isn't complete, or null. Real ids, not spec refs. */
export async function storedStepProblem(db: D1Database, automationId: number, s: StoredStep): Promise<string | null> {
	// #812: starter copy with an instruction to the author still in it (the templates' marker).
	if (s.type === 'email') {
		const marker = emailStepMarker(s);
		if (marker) return editMarkerProblem(marker);
	}
	if (s.ready === 0) return 'This step isn’t finished — open it and save it.';
	if (s.type === 'end') return null;
	const fields: StepFields = { wait_seconds: s.delay_before_seconds ?? 0, weekday_only: !!s.weekday_only };
	if (s.type === 'email') {
		if (s.ab_enabled && !(s.ab_subject ?? '').trim()) return 'Its A/B test has no variant B subject.';
		Object.assign(fields, {
			subject: s.subject,
			from_email: s.from_email,
			body_blocks: storedBlocks(s.body_blocks) ?? '',
			body_md: s.body_md,
			preheader: s.preheader,
			tag_on_open: s.tag_on_open,
			tag_on_click: s.tag_on_click
		});
	} else if (s.type === 'tag') {
		const c = stepTagChanges(s); // #807
		fields.tag_add = c.add;
		fields.tag_remove = c.remove;
	} else if (s.type === 'branch') {
		// #870: a stored entry that is not a condition (the editor drops it, the engine pauses on it).
		if (s.gate_rules && ruleSetHasUnreadable(jsonOrNull(s.gate_rules))) return UNREADABLE_STEP_PROBLEM;
		// Email-step refs stay real ids (the "ref" is the id itself).
		const c = conditionSpec(s, (id) => (id ? String(id) : null));
		fields.condition = c.kind === 'opened' || c.kind === 'clicked' ? { kind: c.kind, step_id: s.gate_ref_id } : c;
		if (!s.gate_rules && s.gate_kind === 'list-member' && s.gate_ref_id) {
			const l = await db.prepare('SELECT id FROM lists WHERE id = ?').bind(s.gate_ref_id).first();
			if (!l) return 'Its list or segment no longer exists.';
		}
	} else if (s.type === 'action') {
		const a = actionSpec(s, () => null);
		// #810: a webhook step is checked on its stored settings, not its opaque spec entry.
		const hook = s.action_kind === 'webhook' ? parseWebhook(s.action_config ?? null) : null;
		const note = s.action_kind === 'notify' ? parseNotify(s.action_config ?? null) : null;
		fields.action =
			a.kind === 'goto_step'
				? { kind: 'goto_step', step_id: s.target_step_id }
				: s.action_kind === 'webhook'
					? { kind: 'webhook', ...(hook ? { webhook: hook } : {}) }
					: s.action_kind === 'notify'
						? { kind: 'notify', ...(note ? { notify: note } : {}) }
						: a;
	} else if (s.type === 'wait') {
		// #397: the stored JSON as-is, so an invalid config reports its own problem.
		try {
			fields.wait = s.wait_config ? JSON.parse(s.wait_config) : undefined;
		} catch {
			fields.wait = undefined;
		}
		// #870: the same for an "until conditions are met" wait.
		const w = fields.wait as { mode?: unknown; rules?: unknown } | undefined;
		if (w && typeof w === 'object' && w.mode === 'rules' && ruleSetHasUnreadable(w.rules)) return UNREADABLE_STEP_PROBLEM;
	} else {
		return 'Unknown step type.';
	}
	const r = await stepColumns(db, s.type, fields, { automationId, stepId: s.id, check: true });
	return r.ok ? null : r.error;
}

function triggerSpec(a: TriggerCols, stepRef?: (stepId: number) => number | { step_ref: string }): TriggerSpec {
	switch (a.trigger_type) {
		case 'email_opened':
		case 'email_clicked': {
			// #412: the stored config as-is (an unreadable one reads as the defaults).
			const json = a.trigger_config && stepRef ? remapConfigSteps(a.trigger_config, stepRef) : a.trigger_config;
			const cfg = parseEngagementConfig(a.trigger_type, json, { allowRefs: true });
			const out: TriggerSpec = {
				type: a.trigger_type,
				email: cfg.email,
				list_id: cfg.list_id,
				exclude: cfg.exclude,
				once_per_email: cfg.once_per_email
			};
			if (a.trigger_type === 'email_clicked') out.link = cfg.link;
			else out.ignore_proxy_opens = cfg.ignore_proxy_opens;
			// #808: "Count only real people", written only when off.
			if (!cfg.real_people) out.real_people = false;
			return out;
		}
		case 'site_activity':
			return { type: 'site_activity', ...parseSiteActivityConfig(a.trigger_config) } as TriggerSpec;
		case 'subscription_changed':
			return { type: 'subscription_changed', ...parseSubscriptionConfig(a.trigger_config) };
		case 'score_changed':
			return { type: 'score_changed', ...parseScoreTriggerConfig(a.trigger_config) };
		case 'form_submitted':
			return { type: 'form_submitted', ...parseFormTriggerConfig(a.trigger_config) };
		case 'list_added':
			return { type: 'list_added', list_id: a.trigger_list_id };
		case 'company_metric':
			return { type: 'company_metric', metric: a.trigger_metric, direction: a.trigger_direction === 'below' ? 'below' : 'above', threshold: a.trigger_threshold };
		case 'site_visit': {
			const out: TriggerSpec = { type: 'site_visit', site_id: a.trigger_site_id, path_op: a.trigger_path_op, path: a.trigger_path, cooldown_hours: a.trigger_cooldown_hours };
			if (!siteVisitRealPeople(a.trigger_config)) out.real_people = false; // #808: written only when off
			return out;
		}
		// #808
		case 'contact_added':
			return { type: 'contact_added', ...parseContactAdded(a.trigger_config) };
		case 'tag_removed':
			return { type: 'tag_removed', list_id: a.trigger_list_id };
		case 'replied': {
			const json = a.trigger_config && stepRef ? remapConfigSteps(a.trigger_config, stepRef) : a.trigger_config;
			return { type: 'replied', email: parseReplyTrigger(json, { allowRefs: true }).email };
		}
		case 'field_changed': {
			const c = parseFieldChanged(a.trigger_config);
			return { type: 'field_changed', field: c?.field ?? null, to: c?.to ?? null };
		}
		case 'date_arrives': {
			const c = parseDateTrigger(a.trigger_config);
			return c ? { type: 'date_arrives', ...c } : { type: 'date_arrives', field: null };
		}
		case 'pipeline_stage_entered':
			return { type: 'pipeline_stage_entered', stage_id: a.trigger_stage_id };
		default:
			return { type: 'manual' };
	}
}

function conditionSpec(s: SpecRow, ref: (id: number | null) => string | null): BranchCondition {
	const set: ConditionRuleSet | null = parseGateRules(s.gate_rules);
	if (set) {
		return {
			kind: 'rules',
			match: set.match,
			rules: set.rules.map((r) => (r.field === 'step_opened' || r.field === 'step_clicked' ? { ...r, value: ref(Number(r.value)) ?? '' } : r))
		};
	}
	const kind = s.gate_kind ?? 'tag';
	if (NAMED_GATE_KINDS.includes(kind)) {
		const c: BranchCondition = { kind: kind as BranchCondition['kind'], name: s.gate_name ?? '' };
		if (VALUE_GATE_KINDS.includes(kind) && s.gate_value !== null) c.value = s.gate_value;
		return c;
	}
	switch (kind) {
		case 'list-member':
			return { kind, list_id: s.gate_ref_id };
		case 'opened':
		case 'clicked':
			return { kind, step_ref: ref(s.gate_ref_id) };
		case 'split':
			return { kind, pct: s.split_pct ?? 50 };
		case 'company-metric': {
			const c = decodeCondition(`${s.gate_name ?? ''}:${s.gate_value ?? ''}`);
			return { kind, metric: c?.metric ?? s.gate_name ?? '', op: c?.op ?? '', value: c?.value ?? null };
		}
		case 'visited': {
			const v = decodeVisited(s.gate_name, s.gate_value);
			return { kind, mode: v?.mode ?? 'page', name: v?.match ?? s.gate_name ?? '', days: v?.days ?? 0 };
		}
		case 'pipeline-stage':
			return s.gate_value === 'any' || s.gate_value === 'none' ? { kind, mode: s.gate_value } : { kind, mode: 'in', stage_id: s.gate_ref_id };
		default:
			return { kind: kind as BranchCondition['kind'], name: s.gate_name ?? '' };
	}
}

function actionSpec(s: SpecRow, ref: (id: number | null) => string | null): ActionSpec {
	switch (s.action_kind) {
		case 'end_automation':
			return { kind: 'end_automation', automation_id: s.target_automation_id };
		case 'end_all_automations':
			return { kind: 'end_all_automations' };
		case 'goto_step':
			return { kind: 'goto_step', step_ref: ref(s.target_step_id) };
		case 'pipeline_move':
			return { kind: 'pipeline_move', stage_id: s.target_stage_id, only_from_stage_id: s.only_from_stage_id };
		case 'pipeline_remove':
			return { kind: 'pipeline_remove' };
		case 'set_tier':
			return { kind: 'set_tier', tier: s.target_tier ?? null, days: s.tier_days ?? null };
		case 'adjust_score': {
			const c = parseAdjustScore(s.action_config ?? null);
			return { kind: 'adjust_score', score_id: c?.score_id ?? null, points: c?.points ?? null, expires_days: c?.expires_days ?? null };
		}
		// #810: the stored settings as written (an unreadable one reads as missing, so a re-check
		// reports it). A webhook step reads as an opaque entry: its kind and id, nothing else.
		case 'notify': {
			// An outside address makes it an admin-only step: an opaque entry, like a webhook step.
			if (notifyHasOutside(s.action_config)) return { kind: 'notify', id: s.id };
			const c = parseNotify(s.action_config ?? null, { allowEmpty: true });
			return c ? { kind: 'notify', notify: { user_ids: c.user_ids, emails: c.emails, subject: c.subject, body: c.body } } : { kind: 'notify' };
		}
		case 'update_field': {
			const c = parseUpdateField(s.action_config ?? null);
			return c ? { kind: 'update_field', update_field: c } : { kind: 'update_field' };
		}
		case 'webhook':
			return { kind: 'webhook', id: s.id };
		default:
			return { kind: 'enroll_automation', automation_id: s.target_automation_id };
	}
}
