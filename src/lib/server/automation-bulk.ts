// #164: bulk management on the /automations list — status, labels, delete. The single
// actions on /automations/[id] share `activationProblems` (#395) and `deleteAutomations` so both
// paths apply the same rules. Every statement binds ≤ 40 ids (D1 caps a query at 100 vars).

import { automationDeadRefProblems } from './delete-impact';
import { cleanResendGuard, cleanRestartWindow, RESEND_GUARD_ERROR, RESTART_NEEDS_TRIGGER, RESTART_WINDOW_ERROR } from '$lib/automation-reentry';
import { MAX_LABELS_PER_AUTOMATION, normalizeLabel } from './automation-labels';
import { STEP_COLS } from './automation-tree';
import { storedStepProblem, storedTriggerProblem, type StoredStep } from './automation-write';
import { GOTO_MAX_JUMPS_PER_PASS, gotoLoopWarnings, numberedStepTitle, stepNumbers, stepShortTitle } from '$lib/automation-action-labels';
import { actionTitles, notifyOutsideWarnings, notifyUnverifiedWarnings } from './automation-action-config';
import { segmentBaselineExists, segmentEligibleCount, segmentTriggersOf } from './segment-trigger';
import { parseWebhook, webhookHost } from '$lib/automation-actions';
import { tagLoopFor } from './automation-tag-loops';
import { templateStartProblem } from './automation-templates';
import { goalTagId } from './automation-flow';
import { parseExitRules, parseWait } from '$lib/automation-flow';
import { windowText } from '$lib/automation-reentry';

/** #810: said for an automation Bulk Activate leaves alone because the builder's Activate would ask first. */
export const BULK_ACTIVATE_CHECK = 'Open it to check and activate';

/** #810: why the builder's Activate would ask before activating (the same questions: a loop of
 *  automations, a go-to loop, a notify step emailing outside the team or with team members who
 *  can't be emailed yet, contacts already overdue, the first offer to enroll a segment's current
 *  members), or null. A webhook step is not a question there, only information (`webhookNotes`). */
export async function activationConfirmReason(db: D1Database, automationId: number): Promise<string | null> {
	if (await tagLoopFor(db, automationId)) return 'it can start other automations in a loop';
	const rows = await db
		.prepare('SELECT id, position, type, parent_step_id, branch_label, action_kind, target_step_id, delay_before_seconds FROM automation_steps WHERE automation_id = ?')
		.bind(automationId)
		.all<{ id: number; position: number; type: string; parent_step_id: number | null; branch_label: string | null; action_kind: string | null; target_step_id: number | null; delay_before_seconds: number | null }>();
	if (gotoLoopWarnings(rows.results, GOTO_MAX_JUMPS_PER_PASS).length) return 'a go-to loops back with no wait';
	if ((await notifyOutsideWarnings(db, automationId)).length) return 'it emails an address outside your team';
	if ((await notifyUnverifiedWarnings(db, automationId)).length) return 'some team members it emails have no confirmed address';
	if ((await overdueEnrollments(db, automationId)) > 0) return 'contacts in it are overdue and would get email within minutes';
	const restart = await restartWindowWarning(db, automationId);
	if (restart) return restart;
	const seen = new Set<number>();
	for (const sg of await segmentTriggersOf(db, automationId)) {
		if (seen.has(sg.list_id)) continue;
		seen.add(sg.list_id);
		if (!(await segmentBaselineExists(db, sg.trigger_id, sg.list_id)) && (await segmentEligibleCount(db, sg.rules)) > 0) {
			return `it can enroll the people already in “${sg.name}”`;
		}
	}
	return null;
}

/**
 * #812: a restart automation whose restart window is at least as long as its shortest set-period
 * wait: a contact who comes back during that time would be missed (they could move on to the next
 * tag change without the restart). A question at Activate, never a refusal. Null = fine.
 */
export async function restartWindowWarning(db: D1Database, automationId: number): Promise<string | null> {
	const a = await db.prepare('SELECT reentry, restart_window_seconds FROM automations WHERE id = ?').bind(automationId).first<{ reentry: string; restart_window_seconds: number | null }>();
	if (!a || a.reentry !== 'restart') return null;
	const window = a.restart_window_seconds ?? 3600;
	const waits = (await db.prepare("SELECT wait_config FROM automation_steps WHERE automation_id = ? AND type = 'wait'").bind(automationId).all<{ wait_config: string | null }>()).results
		.map((r) => parseWait(r.wait_config))
		.filter((w) => w?.mode === 'delay')
		.map((w) => w!.seconds ?? 0)
		.filter((n) => n > 0);
	if (!waits.length) return null;
	const shortest = Math.min(...waits);
	if (window < shortest) return null;
	return `its restart window (${windowText(window)}) is at least as long as its shortest wait (${windowText(shortest)}): a contact who comes back during that time would be missed`;
}

/** #812: exit goals naming a tag that was deleted (inert until fixed): the goal texts. */
export async function deletedGoalTags(db: D1Database, exitRules: string | null): Promise<string[]> {
	const out: string[] = [];
	for (const r of parseExitRules(exitRules)) {
		if ((r.kind === 'tag' || r.kind === 'no_tag') && (await goalTagId(db, r)) === null) out.push(r.tag);
	}
	return out;
}

/** #810: "This automation sends contact data to <host>" for each webhook step (information shown
 *  with the Activate confirm and the Bulk Activate result, never a reason to stop). */
export async function webhookNotes(db: D1Database, automationId: number): Promise<string[]> {
	const rows = (
		await db
			.prepare("SELECT action_config FROM automation_steps WHERE automation_id = ? AND action_kind = 'webhook'")
			.bind(automationId)
			.all<{ action_config: string | null }>()
	).results;
	const hosts = [...new Set(rows.map((r) => parseWebhook(r.action_config)).filter((c) => !!c).map((c) => webhookHost(c!.url)))];
	return hosts.map((h) => `This automation sends contact data to ${h}.`);
}
import { logStatusChanges } from './automation-flow';
import { triggersOf } from './automation-triggers';

export const BULK_CHUNK = 40;

export type Skipped = { id: number; name: string; reason: string };
/** `notes` (#810): information about what was activated (a webhook step's host). */
export type BulkResult = { changed: number; skipped: Skipped[]; notes?: string[] };

function chunk<T>(arr: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
	return out;
}

/** Positive integer ids, deduped, in input order. */
export function cleanIds(ids: unknown[]): number[] {
	const out = new Set<number>();
	for (const v of ids) {
		const n = Number(v);
		if (Number.isInteger(n) && n > 0) out.add(n);
	}
	return [...out];
}

/** Why an automation can't be activated, or null when it can — the quick shape check
 *  (`activationProblems` below runs it first, then the full one). */
export function activationProblem(
	a: { trigger_type: string; trigger_list_id: number | null },
	stepCount: number
): 'no steps' | 'no trigger list' | null {
	if (stepCount === 0) return 'no steps';
	if ((a.trigger_type === 'list_added' || a.trigger_type === 'tag_removed') && !a.trigger_list_id) return 'no trigger list'; // #808: tag_removed too
	return null;
}

/** One reason an automation can't go live. `step_id` = the step to open (null = the
 *  automation itself: no steps, the trigger). `code` keeps #164's short bulk reasons. */
export type ActivationProblem = { step_id: number | null; message: string; code?: 'no steps' | 'no trigger list' | 'no trigger' };

/**
 * #395: everything that must be true before an automation is activated — the single
 * `activate` action and `bulkSetStatus` both go through this. Steps: every one finished
 * (`ready`) and complete as the drawer's save would require (email subject / body /
 * approved From; tag name; a configured condition or rule set; action / go-to targets that
 * exist and aren't itself; pipeline stages). Trigger: configured, and its list / segment /
 * tag / company, stage or site still exists. Problems come in canvas order (step ids, so
 * the editor can link to each).
 */
export async function activationProblems(db: D1Database, automationId: number): Promise<ActivationProblem[]> {
	const a = await db
		.prepare('SELECT id, reentry, restart_window_seconds, resend_guard_days, template_key, template_settings, exit_rules FROM automations WHERE id = ?')
		.bind(automationId)
		.first<{ id: number; reentry: string; restart_window_seconds: number | null; resend_guard_days: number | null; template_key: string | null; template_settings: string | null; exit_rules: string | null }>();
	if (!a) return [{ step_id: null, message: 'Automation not found.' }];
	// #805: every start trigger is checked (none = started only by hand, nothing to check).
	const triggers = await triggersOf(db, automationId);
	const steps = (
		await db
			.prepare(`SELECT ${STEP_COLS}, tag_on_open, tag_on_click FROM automation_steps WHERE automation_id = ?`)
			.bind(automationId)
			.all<StoredStep>()
	).results;

	const problems: ActivationProblem[] = [];
	if (steps.length === 0) return [{ step_id: null, code: 'no steps', message: 'Add at least one step before activating.' }];
	for (const [i, t] of triggers.entries()) {
		const which = triggers.length > 1 ? `Trigger ${i + 1}` : 'Trigger';
		if (activationProblem(t, steps.length) === 'no trigger list') {
			problems.push({
				step_id: null,
				code: 'no trigger list',
				message:
					triggers.length > 1
						? `${which}: set its list before activating, or remove it.`
						: 'Set a trigger list before activating, or switch the trigger to Manual.'
			});
			continue;
		}
		const p = await storedTriggerProblem(db, t);
		if (p) problems.push({ step_id: null, message: `${which}: ${p}` });
	}

	// #812: a draft from a template whose start was left to choose stays off until one is chosen.
	const startProblem = templateStartProblem(a.template_key, a.template_settings, triggers.filter((t) => t.trigger_type && t.trigger_type !== 'manual').length);
	if (startProblem) problems.push({ step_id: null, code: 'no trigger', message: startProblem });

	// #812: an exit goal whose tag was deleted is inert: name it.
	const goneGoalTags = await deletedGoalTags(db, a.exit_rules);
	for (const tag of goneGoalTags) {
		problems.push({ step_id: null, message: `Exit goal: the tag “${tag}” was deleted, so the goal can never be met. Pick another tag in Exit goals, or remove the goal.` });
	}
	// #836: a deleted list, tag or score, or a segment that uses one, anywhere in the automation
	// (trigger, contact conditions, Condition and wait rules, exit goals) keeps it off until fixed.
	for (const message of await automationDeadRefProblems(db, automationId)) {
		problems.push({ step_id: null, message });
	}

	// #806: "restart if they are already in it" only happens when a start trigger fires.
	if (a.reentry === 'restart') {
		if (!triggers.some((t) => t.trigger_type && t.trigger_type !== 'manual')) problems.push({ step_id: null, message: RESTART_NEEDS_TRIGGER });
		if (cleanRestartWindow(a.restart_window_seconds) === null) problems.push({ step_id: null, message: RESTART_WINDOW_ERROR });
		if (cleanResendGuard(a.resend_guard_days) === null) problems.push({ step_id: null, message: RESEND_GUARD_ERROR });
	}

	const numbers = stepNumbers(steps);
	const ordered = [...steps].sort((x, y) => (numbers.get(x.id) ?? 0) - (numbers.get(y.id) ?? 0));
	// #810: notify steps name every address, update a field steps the field's label.
	const titles = await actionTitles(db, steps);
	for (const s of ordered) {
		const p = await storedStepProblem(db, automationId, s);
		if (p) problems.push({ step_id: s.id, message: `${numberedStepTitle(numbers.get(s.id), stepShortTitle({ ...s, action_title: titles.get(s.id) ?? null }))}: ${p}` });
	}
	return problems;
}

/** Contacts mid-flow whose next step is already due — they go out within minutes of activation. */
export async function overdueEnrollments(db: D1Database, automationId: number): Promise<number> {
	const row = await db
		.prepare(
			`SELECT COUNT(*) AS n FROM automation_enrollments
			 WHERE automation_id = ? AND status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= datetime('now')`
		)
		.bind(automationId)
		.first<{ n: number }>();
	return row?.n ?? 0;
}

type BulkRow = {
	id: number;
	name: string;
	status: string;
	trigger_type: string;
	trigger_list_id: number | null;
	step_count: number;
	campaign_count: number;
	label_count: number;
	has_label: number;
};

/** Existing automations among `ids` (unknown ids simply don't come back), with the
 *  counts every bulk action needs. `label` feeds `has_label` (pass null if unused). */
async function loadRows(db: D1Database, ids: number[], label: string | null = null): Promise<BulkRow[]> {
	const rows: BulkRow[] = [];
	for (const part of chunk(ids, BULK_CHUNK)) {
		const ph = part.map(() => '?').join(', ');
		const res = await db
			.prepare(
				`SELECT a.id, a.name, a.status, a.trigger_type, a.trigger_list_id,
				        (SELECT COUNT(*) FROM automation_steps s WHERE s.automation_id = a.id) AS step_count,
				        (SELECT COUNT(*) FROM campaigns c WHERE c.automation_id = a.id) AS campaign_count,
				        (SELECT COUNT(*) FROM automation_labels al WHERE al.automation_id = a.id) AS label_count,
				        EXISTS (SELECT 1 FROM automation_labels al WHERE al.automation_id = a.id AND al.label = ?) AS has_label
				 FROM automations a WHERE a.id IN (${ph})`
			)
			.bind(label ?? '', ...part)
			.all<BulkRow>();
		rows.push(...res.results);
	}
	return rows;
}

/** Activate or pause many automations. Activation skips (never fails) an automation that
 *  `activationProblems` rejects; one already in the target status is left alone. */
export async function bulkSetStatus(
	db: D1Database,
	rawIds: unknown[],
	status: 'active' | 'paused',
	opts: { userId?: number | null; reason?: string | null } = {}
): Promise<BulkResult> {
	const rows = await loadRows(db, cleanIds(rawIds));
	const fromStatus = new Map(rows.map((r) => [r.id, r.status]));
	const skipped: Skipped[] = [];
	const notes: string[] = [];
	const toChange: number[] = [];
	for (const r of rows) {
		if (r.status === status) continue;
		if (status === 'active') {
			const problems = await activationProblems(db, r.id);
			if (problems.length) {
				const first = problems[0];
				const more = problems.length > 1 ? ` (+${problems.length - 1} more)` : '';
				skipped.push({ id: r.id, name: r.name, reason: `${first.code ?? first.message}${more}` });
				continue;
			}
			// #810: what the builder's Activate asks about first is never skipped here.
			const confirm = await activationConfirmReason(db, r.id);
			if (confirm) {
				skipped.push({ id: r.id, name: r.name, reason: `${confirm}. ${BULK_ACTIVATE_CHECK}` });
				continue;
			}
		}
		toChange.push(r.id);
		if (status === 'active') for (const n of await webhookNotes(db, r.id)) notes.push(`${r.name}: ${n}`);
	}
	let changed = 0;
	for (const part of chunk(toChange, BULK_CHUNK)) {
		const ph = part.map(() => '?').join(', ');
		const res = await db
			.prepare(`UPDATE automations SET status = ? WHERE id IN (${ph}) RETURNING id`)
			.bind(status, ...part)
			.all<{ id: number }>();
		changed += res.results.length;
		await noteStatusChange(db, res.results.map((r) => r.id));
		// #397: status history.
		await logStatusChanges(
			db,
			res.results.map((r) => ({ id: r.id, from: fromStatus.get(r.id) ?? null, to: status })),
			opts.reason ?? null,
			opts.userId ?? null
		);
	}
	return { changed, skipped, ...(notes.length ? { notes } : {}) };
}

// #396: when an automation last changed status, for the editor's status strip ("Live since …").
// Kept in app_state (no migration); unknown for changes made before this shipped.
const STATUS_AT = 'automation_status_at:';

export async function noteStatusChange(db: D1Database, ids: number[]): Promise<void> {
	if (!ids.length) return;
	const stmt = db.prepare(
		`INSERT INTO app_state (key, value, updated_at) VALUES (?, datetime('now'), datetime('now'))
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
	);
	await db.batch(ids.map((id) => stmt.bind(`${STATUS_AT}${id}`)));
}

/** 'YYYY-MM-DD HH:MM:SS' UTC, or null when it was never recorded. */
export async function statusChangedAt(db: D1Database, id: number): Promise<string | null> {
	const row = await db.prepare('SELECT value FROM app_state WHERE key = ?').bind(`${STATUS_AT}${id}`).first<{ value: string }>();
	return row?.value ?? null;
}

/** Add or remove one label across many automations. Add enforces
 *  MAX_LABELS_PER_AUTOMATION per automation (over the cap → skipped); an automation that
 *  already has the label (case-insensitive) is left alone, as is removing a label an
 *  automation doesn't have. Returns `{ error }` when the label doesn't normalize. */
export async function bulkLabel(
	db: D1Database,
	rawIds: unknown[],
	raw: string,
	op: 'add' | 'remove'
): Promise<BulkResult | { error: string }> {
	const label = normalizeLabel(raw);
	if (!label) return { error: 'Tags are 1–30 characters.' };
	const ids = cleanIds(rawIds);

	if (op === 'remove') {
		let changed = 0;
		for (const part of chunk(ids, BULK_CHUNK)) {
			const ph = part.map(() => '?').join(', ');
			const res = await db
				.prepare(`DELETE FROM automation_labels WHERE label = ? AND automation_id IN (${ph}) RETURNING automation_id`)
				.bind(label, ...part)
				.all();
			changed += res.results.length;
		}
		return { changed, skipped: [] };
	}

	const rows = await loadRows(db, ids, label);
	const skipped: Skipped[] = [];
	const toAdd: number[] = [];
	for (const r of rows) {
		if (r.has_label) continue;
		if (r.label_count >= MAX_LABELS_PER_AUTOMATION) {
			skipped.push({ id: r.id, name: r.name, reason: `already has ${MAX_LABELS_PER_AUTOMATION} tags` });
			continue;
		}
		toAdd.push(r.id);
	}
	let changed = 0;
	for (const part of chunk(toAdd, BULK_CHUNK)) {
		const values = part.map(() => '(?, ?)').join(', ');
		const res = await db
			.prepare(`INSERT OR IGNORE INTO automation_labels (automation_id, label) VALUES ${values} RETURNING automation_id`)
			.bind(...part.flatMap((id) => [id, label]))
			.all();
		changed += res.results.length;
	}
	return { changed, skipped };
}

export const DELETE_SENT_REASON = 'already sent emails — pause it instead';

/** Delete automations — the one path behind both the single `delete` action and
 *  `bulkDelete`. An automation that has sent anything (a campaign row references it, no
 *  cascade) is skipped. Steps, enrollments (→ branch hits) and labels cascade via FK; the
 *  two FKs pointing INTO automation_steps (enrollments.current_step_id, steps.parent_step_id
 *  / target_step_id) are nulled first because cascade order is unspecified. */
export async function deleteAutomations(db: D1Database, rawIds: unknown[]): Promise<BulkResult> {
	const rows = await loadRows(db, cleanIds(rawIds));
	const skipped: Skipped[] = [];
	const toDelete: number[] = [];
	for (const r of rows) {
		if (r.campaign_count > 0) skipped.push({ id: r.id, name: r.name, reason: DELETE_SENT_REASON });
		else toDelete.push(r.id);
	}
	let changed = 0;
	for (const part of chunk(toDelete, BULK_CHUNK)) {
		const ph = part.map(() => '?').join(', ');
		const res = await db.batch([
			db.prepare(`UPDATE automation_enrollments SET current_step_id = NULL WHERE automation_id IN (${ph})`).bind(...part),
			db
				.prepare(`UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL WHERE automation_id IN (${ph})`)
				.bind(...part),
			// RETURNING, not meta.changes — cascaded rows inflate `changes`.
			db.prepare(`DELETE FROM automations WHERE id IN (${ph}) RETURNING id`).bind(...part)
		]);
		changed += res[res.length - 1].results.length;
	}
	return { changed, skipped };
}
