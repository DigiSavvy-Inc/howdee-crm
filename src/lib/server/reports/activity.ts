// #833: reads behind the built-in reports on forms, automations, unsubscribes and link clicks.
// Read-only: nothing here writes, sends, schedules, activates or enrolls, and nothing imports the
// automation engine, send or Postmark code (the report modules are in the assistant's and MCP's
// import graph). Every time column compared here is stored as 'YYYY-MM-DD HH:MM:SS'
// (datetime('now') or the engine's own clock in that format), the format of the window bounds.

import { stepHasLanes, parseWait, waitLaneLabels } from '$lib/automation-flow';
import { stepNumbers, stepShortTitle } from '$lib/automation-action-labels';
import { heldSql } from '$lib/server/forms';
import { realUnsubscribeSql } from '$lib/server/prior-optout';
import { linkClickCounts, type LinkClickRow } from '$lib/server/campaign-read';
import { RESTART_PRUNE_DAYS } from '$lib/server/restart-prune';
import { bounceReasonSql, campaignUnsubSql, otherRemovalSql, personKeySql, removalSql, spamReasonSql } from '$lib/unsubscribe-reasons';

/** A report window: SQLite UTC bounds, null = open on that side (All time). */
export type ActivityWindow = { from: string | null; to: string | null };

type Clause = { sql: string; binds: string[] };

/** `col` inside the window (both ends included); '1' when the window is open on both sides. */
function timeClause(col: string, w: ActivityWindow): Clause {
	const parts: string[] = [];
	const binds: string[] = [];
	if (w.from) {
		parts.push(`${col} >= ?`);
		binds.push(w.from);
	}
	if (w.to) {
		parts.push(`${col} <= ?`);
		binds.push(w.to);
	}
	return { sql: parts.length ? parts.join(' AND ') : '1', binds };
}

function n(value: unknown): number {
	const out = Number(value ?? 0);
	return Number.isFinite(out) ? out : 0;
}

// --- forms --------------------------------------------------------------------------------

export type FormResultRow = {
	form_id: number;
	form: string;
	submissions: number;
	new_contacts: number;
	updated: number;
	no_contact: number;
	held: number;
	spam: number;
};

/**
 * Per form, the submissions received in the window by what happened to them. The five parts add
 * up to `submissions`: added, updated, anonymous (not held), held (#744's `heldSql`), spam + rejected.
 */
export async function formResults(db: D1Database, w: ActivityWindow): Promise<FormResultRow[]> {
	const held = heldSql('fs.');
	const t = timeClause('fs.created_at', w);
	const res = await db
		.prepare(
			`SELECT f.id AS form_id, f.name AS form, COUNT(*) AS submissions,
			        COALESCE(SUM(fs.status = 'added' AND NOT ${held}), 0) AS new_contacts,
			        COALESCE(SUM(fs.status = 'updated' AND NOT ${held}), 0) AS updated,
			        COALESCE(SUM(fs.status = 'anonymous' AND NOT ${held}), 0) AS no_contact,
			        COALESCE(SUM(${held}), 0) AS held,
			        COALESCE(SUM(fs.status IN ('spam', 'rejected') AND NOT ${held}), 0) AS spam
			 FROM form_submissions fs JOIN forms f ON f.id = fs.form_id
			 WHERE ${t.sql}
			 GROUP BY f.id`
		)
		.bind(...t.binds)
		.all<FormResultRow>();
	return (res.results ?? [])
		.map((row) => ({
			form_id: row.form_id,
			form: row.form,
			submissions: n(row.submissions),
			new_contacts: n(row.new_contacts),
			updated: n(row.updated),
			no_contact: n(row.no_contact),
			held: n(row.held),
			spam: n(row.spam)
		}))
		.sort((a, b) => b.submissions - a.submissions || a.form.localeCompare(b.form) || a.form_id - b.form_id);
}

export type FormSourceBy = 'utm_source' | 'utm_campaign' | 'referrer_host';

export const FORM_SOURCE_BY: readonly FormSourceBy[] = ['utm_source', 'utm_campaign', 'referrer_host'];

export const FORM_SOURCE_NONE: Record<FormSourceBy, string> = {
	utm_source: 'No UTM source',
	utm_campaign: 'No UTM campaign',
	referrer_host: 'No referrer'
};

export type FormSourceRow = { key: string; label: string; submissions: number; new_contacts: number };

/** A referrer URL's host name (lower case), '' when there is none or it isn't a URL. */
export function referrerHost(raw: string | null | undefined): string {
	const value = String(raw ?? '').trim();
	if (!value) return '';
	try {
		const url = new URL(value);
		return url.protocol === 'http:' || url.protocol === 'https:' ? url.hostname.toLowerCase() : '';
	} catch {
		return '';
	}
}

/**
 * Accepted submissions in the window (added, updated, anonymous; held, spam and rejected left out)
 * grouped by a UTM value (case-insensitive, shown in lower case) or the referrer's host. `key` '' =
 * none recorded.
 */
export async function formSources(db: D1Database, w: ActivityWindow, by: FormSourceBy): Promise<FormSourceRow[]> {
	const t = timeClause('fs.created_at', w);
	// The JSON path is one of two fixed strings, never input.
	const expr =
		by === 'referrer_host'
			? 'fs.referrer'
			: `CASE WHEN json_valid(fs.utm) THEN NULLIF(LOWER(TRIM(json_extract(fs.utm, '$.${by === 'utm_campaign' ? 'utm_campaign' : 'utm_source'}'))), '') END`;
	const res = await db
		.prepare(
			`SELECT ${expr} AS g, COUNT(*) AS submissions, COALESCE(SUM(fs.status = 'added'), 0) AS new_contacts
			 FROM form_submissions fs
			 WHERE fs.status IN ('added', 'updated', 'anonymous') AND NOT ${heldSql('fs.')} AND ${t.sql}
			 GROUP BY g`
		)
		.bind(...t.binds)
		.all<{ g: string | null; submissions: number; new_contacts: number }>();
	const groups = new Map<string, FormSourceRow>();
	for (const row of res.results ?? []) {
		const key = by === 'referrer_host' ? referrerHost(row.g) : String(row.g ?? '');
		const item = groups.get(key) ?? { key, label: key || FORM_SOURCE_NONE[by], submissions: 0, new_contacts: 0 };
		item.submissions += n(row.submissions);
		item.new_contacts += n(row.new_contacts);
		groups.set(key, item);
	}
	return [...groups.values()].sort((a, b) => b.submissions - a.submissions || a.label.localeCompare(b.label));
}

/** The retention a form with no valid `retention_days` gets (`pruneSubmissions`' default). */
export const FORM_RETENTION_DEFAULT_DAYS = 365;

export type FormRetention = {
	id: number;
	name: string;
	/** How many days the form keeps its submissions now. */
	days: number;
	created_at: string;
	/** Submissions from before this may already be deleted ('YYYY-MM-DD HH:MM:SS'). */
	horizon: string;
	/** `days`: the horizon is now minus `days`; `date`: an earlier, shorter retention deleted up to a later date. */
	by: 'days' | 'date';
};

/**
 * #833: every form that existed during the window (created before its end; null = open), with
 * how far back its submissions are still complete. The heartbeat's `pruneSubmissions` deletes
 * each form's submissions older than its retention and records, when it deleted any, up to when
 * (`forms.pruned_before`, migration 0155, never moved back): that is the horizon, so a retention
 * raised later is still seen and a form that never lost a submission is never named. Before the
 * first prune since that column was added it is NULL: now minus `retention_days` is used.
 */
export async function formRetentions(db: D1Database, w: ActivityWindow, now: Date): Promise<FormRetention[]> {
	const res = await db
		.prepare(
			`SELECT f.id AS id, f.name AS name, f.created_at AS created_at, f.pruned_before AS pruned_before,
			        CASE WHEN f.retention_days > 0 THEN f.retention_days ELSE ? END AS days
			 FROM forms f WHERE ? IS NULL OR f.created_at <= ?`
		)
		.bind(FORM_RETENTION_DEFAULT_DAYS, w.to, w.to)
		.all<{ id: number; name: string; created_at: string; pruned_before: string | null; days: number }>();
	const ms = (t: string) => Date.parse(`${t.replace(' ', 'T')}Z`);
	return (res.results ?? []).map((row) => {
		const days = n(row.days);
		const byDays = daysBefore(now, days);
		const pruned = row.pruned_before ? String(row.pruned_before) : null;
		const horizon = pruned ?? byDays;
		// A recorded point within a day of now minus the retention is that retention at work.
		const by: FormRetention['by'] = pruned == null || Math.abs(ms(pruned) - ms(byDays)) <= 86_400_000 ? 'days' : 'date';
		return { id: row.id, name: row.name, days, created_at: String(row.created_at ?? ''), horizon, by };
	});
}

/** 'YYYY-MM-DD HH:MM:SS' (UTC) `days` before `now`. */
export function daysBefore(now: Date, days: number): string {
	return new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * #833: the forms whose submissions from before `from` (null = the start of time) may already be
 * deleted: `from` is before the form's horizon (a window starting at it holds only what was kept),
 * and the form existed before it.
 */
export function formsCutBefore(forms: FormRetention[], from: string | null): FormRetention[] {
	return forms.filter((form) => (from == null || from < form.horizon) && form.created_at < form.horizon);
}

/** #833: why a form's earlier period is incomplete (the shortest-kept form named first). */
export function formCutText(form: FormRetention): string {
	return form.by === 'days'
		? `${form.name} keeps submissions for ${form.days} days, so this period is incomplete.`
		: `${form.name} has deleted its submissions from before ${form.horizon.slice(0, 10)}, so this period is incomplete.`;
}

// --- automations --------------------------------------------------------------------------

export type AutomationResultRow = {
	automation_id: number;
	automation: string;
	/** In restart mode (`reentry = 'restart'`): its restarted passes are pruned after 30 days (#812). */
	restart_mode: boolean;
	started: number;
	finished: number;
	goal: number;
	left_early: number;
	cancelled: number;
	restarted: number;
	failed: number;
	date_passed: number;
	in_now: number;
};

/**
 * Per automation (#833): passes started in the window, passes that ended in it by how, and the
 * passes active now (today's value, whatever the window). A goal is `completed_reason` 'goal:…'; a
 * date field wait whose date had passed is 'wait:…' (#627); a restart ends a pass 'cancelled' with
 * 'restarted' (#806), and restarted passes the heartbeat pruned are added from their daily tally
 * (#812) for the UTC days wholly inside the window only (a day the window cuts is left out, so no
 * day counts in two windows). #895: with `localDays` (a window of whole local days, whose edges cut a
 * UTC day) a UTC day counts when its midday is inside (`middayDays`), so back-to-back ranges miss none. Rows: automations with anything in the window or anyone in them now;
 * only those enrollment rows are read (active, or started or ended in the window).
 */
export async function automationResults(db: D1Database, w: ActivityWindow, opts: { localDays?: boolean } = {}): Promise<AutomationResultRow[]> {
	const started = timeClause('e.enrolled_at', w);
	const ended = timeClause('e.ended_at', w);
	const goal = "e.status = 'completed' AND substr(COALESCE(e.completed_reason, ''), 1, 5) = 'goal:'";
	const datePassed = "e.status = 'completed' AND substr(COALESCE(e.completed_reason, ''), 1, 5) = 'wait:'";
	const finished = `e.status = 'completed' AND NOT (${goal}) AND NOT (${datePassed})`;
	const restarted = "e.status = 'cancelled' AND COALESCE(e.completed_reason, '') = 'restarted'";
	const cancelled = "e.status = 'cancelled' AND COALESCE(e.completed_reason, '') != 'restarted'";
	const failed = "e.status = 'failed'";
	const endedIn = (cond: string) => `COALESCE(SUM(e.ended_at IS NOT NULL AND ${ended.sql} AND ${cond}), 0)`;
	const binds = [
		...started.binds,
		...ended.binds,
		...ended.binds,
		...ended.binds,
		...ended.binds,
		...ended.binds,
		...ended.binds,
		// The WHERE: every number above reads only rows that are active, started or ended in the window.
		...started.binds,
		...ended.binds
	];
	const res = await db
		.prepare(
			`SELECT a.id AS automation_id, a.name AS automation, a.reentry = 'restart' AS restart_mode,
			        COALESCE(SUM(${started.sql}), 0) AS started,
			        ${endedIn(finished)} AS finished,
			        ${endedIn(goal)} AS goal,
			        ${endedIn(cancelled)} AS cancelled,
			        ${endedIn(restarted)} AS restarted,
			        ${endedIn(failed)} AS failed,
			        ${endedIn(datePassed)} AS date_passed,
			        COALESCE(SUM(e.status = 'active'), 0) AS in_now
			 FROM automation_enrollments e JOIN automations a ON a.id = e.automation_id
			 WHERE e.status = 'active' OR (${started.sql}) OR (e.ended_at IS NOT NULL AND ${ended.sql})
			 GROUP BY a.id`
		)
		.bind(...binds)
		.all<Omit<AutomationResultRow, 'left_early'>>();
	const days = timeClause('d.day', opts.localDays ? middayDays(w) : wholeDays(w));
	const pruned = await db
		.prepare(`SELECT d.automation_id AS id, COALESCE(SUM(d.n), 0) AS n FROM automation_restart_daily d WHERE ${days.sql} GROUP BY d.automation_id`)
		.bind(...days.binds)
		.all<{ id: number; n: number }>();
	const folded = new Map((pruned.results ?? []).map((row) => [row.id, n(row.n)]));
	return (res.results ?? [])
		.map((row) => {
			const restartedAll = n(row.restarted) + (folded.get(row.automation_id) ?? 0);
			const out: AutomationResultRow = {
				automation_id: row.automation_id,
				automation: row.automation,
				restart_mode: !!row.restart_mode,
				started: n(row.started),
				finished: n(row.finished),
				goal: n(row.goal),
				cancelled: n(row.cancelled),
				restarted: restartedAll,
				failed: n(row.failed),
				date_passed: n(row.date_passed),
				left_early: 0,
				in_now: n(row.in_now)
			};
			out.left_early = out.cancelled + out.restarted + out.failed + out.date_passed;
			return out;
		})
		.filter((row) => row.started + row.finished + row.goal + row.left_early + row.in_now > 0)
		.sort((a, b) => b.started - a.started || a.automation.localeCompare(b.automation) || a.automation_id - b.automation_id);
}

/**
 * #833: the first and last UTC day ('YYYY-MM-DD') wholly inside the window. A window starting
 * after midnight starts its days the next day; one ending before 23:59:59 ends them the day before.
 */
export function wholeDays(w: ActivityWindow): { from: string | null; to: string | null } {
	const shift = (day: string, by: number) => new Date(Date.parse(`${day}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10);
	const from = w.from ? (w.from.slice(11) === '00:00:00' ? w.from.slice(0, 10) : shift(w.from.slice(0, 10), 1)) : null;
	const to = w.to ? (w.to.slice(11) === '23:59:59' ? w.to.slice(0, 10) : shift(w.to.slice(0, 10), -1)) : null;
	return { from, to };
}

/**
 * #895: the first and last UTC day whose midday (12:00 UTC) is inside the window: each UTC day falls in
 * exactly one of two back-to-back windows, the local day that holds most of it. Whole UTC days: the same days.
 */
export function middayDays(w: ActivityWindow): { from: string | null; to: string | null } {
	const day = (t: string, by: number) => new Date(Date.parse(`${t.replace(' ', 'T')}Z`) + by).toISOString().slice(0, 10);
	const half = 12 * 3_600_000;
	return { from: w.from ? day(w.from, half - 1000) : null, to: w.to ? day(w.to, -half) : null };
}

/**
 * #833: in a restart-mode automation the heartbeat deletes passes a restart ended once they are
 * older than {@link RESTART_PRUNE_DAYS} days, with their timeline and path decisions. A window
 * starting before this cut-off is missing their starts, arrivals and decisions.
 */
export function restartHorizon(now: Date): string {
	return daysBefore(now, RESTART_PRUNE_DAYS);
}

/** Whether a window starts before the restart prune's cut-off (All time always does). */
export function beforeRestartHorizon(from: string | null, now: Date): boolean {
	return from == null || from < restartHorizon(now);
}

export type DropoffRow = {
	step_id: number;
	number: number;
	title: string;
	paths: string | null;
	reached: number;
	went_yes: number | null;
	went_no: number | null;
};

export type Dropoff = {
	automation: { id: number; name: string; restart_mode: boolean } | null;
	rows: DropoffRow[];
	started: number;
	/** The automation has a "Go to" step: a pass can arrive at a step and decide at it more than once. */
	has_goto: boolean;
};

type StepRow = {
	id: number;
	position: number;
	type: string;
	parent_step_id: number | null;
	branch_label: string | null;
	subject: string | null;
	tag_action: string | null;
	tag_name: string | null;
	tag_changes: string | null;
	gate_kind: string | null;
	gate_name: string | null;
	gate_rules: string | null;
	split_pct: number | null;
	action_kind: string | null;
	wait_config: string | null;
	target_tier: string | null;
	tier_days: number | null;
	action_config: string | null;
};

/**
 * #833: the automation step drop-off reads (`automationId` null = the first by name), whether it is
 * in restart mode and whether it has a "Go to" step.
 */
export async function dropoffAutomation(
	db: D1Database,
	automationId: number | null
): Promise<{ id: number; name: string; restart_mode: boolean; has_goto: boolean } | null> {
	const cols = `a.id AS id, a.name AS name, a.reentry = 'restart' AS restart_mode,
	              EXISTS (SELECT 1 FROM automation_steps s WHERE s.automation_id = a.id AND s.type = 'action' AND s.action_kind = 'goto_step') AS has_goto`;
	type Row = { id: number; name: string; restart_mode: number; has_goto: number };
	const row = automationId
		? await db.prepare(`SELECT ${cols} FROM automations a WHERE a.id = ?`).bind(automationId).first<Row>()
		: await db.prepare(`SELECT ${cols} FROM automations a ORDER BY a.name COLLATE NOCASE, a.id LIMIT 1`).first<Row>();
	return row ? { id: row.id, name: row.name, restart_mode: !!row.restart_mode, has_goto: !!row.has_goto } : null;
}

/**
 * #833: one automation's steps in canvas order with the passes that reached each in the window
 * (the automation timeline, `automation_enrollment_events` 'enrolled' / 'reached', the
 * Performance tab's count) and, for a step with two paths, the decisions taken in the window
 * (`automation_branch_hits`, which keeps each pass's latest decision at the step). `automationId`
 * null = the first automation by name.
 */
export async function automationDropoff(db: D1Database, automationId: number | null, w: ActivityWindow): Promise<Dropoff> {
	const found = await dropoffAutomation(db, automationId);
	if (!found) return { automation: null, rows: [], started: 0, has_goto: false };
	const automation = { id: found.id, name: found.name, restart_mode: found.restart_mode };
	const steps = await db
		.prepare(
			`SELECT id, position, type, parent_step_id, branch_label, subject, tag_action, tag_name, tag_changes, gate_kind, gate_name,
			        gate_rules, split_pct, action_kind, wait_config, target_tier, tier_days, action_config
			 FROM automation_steps WHERE automation_id = ?`
		)
		.bind(automation.id)
		.all<StepRow>();
	const at = timeClause('ev.at', w);
	const reached = await db
		.prepare(
			`SELECT ev.step_id AS step_id, COUNT(DISTINCT ev.enrollment_id) AS n
			 FROM automation_enrollment_events ev
			 WHERE ev.automation_id = ? AND ev.step_id IS NOT NULL AND ev.kind IN ('enrolled', 'reached') AND ${at.sql}
			 GROUP BY ev.step_id`
		)
		.bind(automation.id, ...at.binds)
		.all<{ step_id: number; n: number }>();
	const started = await db
		.prepare(
			`SELECT COUNT(DISTINCT ev.enrollment_id) AS n FROM automation_enrollment_events ev
			 WHERE ev.automation_id = ? AND ev.kind = 'enrolled' AND ${at.sql}`
		)
		.bind(automation.id, ...at.binds)
		.first<{ n: number }>();
	const decided = timeClause('bh.decided_at', w);
	const hits = await db
		.prepare(
			`SELECT bh.step_id AS step_id, COALESCE(SUM(bh.label = 'yes'), 0) AS yes, COALESCE(SUM(bh.label = 'no'), 0) AS no
			 FROM automation_branch_hits bh JOIN automation_steps s ON s.id = bh.step_id
			 WHERE s.automation_id = ? AND ${decided.sql}
			 GROUP BY bh.step_id`
		)
		.bind(automation.id, ...decided.binds)
		.all<{ step_id: number; yes: number; no: number }>();
	const reachedBy = new Map((reached.results ?? []).map((row) => [row.step_id, n(row.n)]));
	const hitsBy = new Map((hits.results ?? []).map((row) => [row.step_id, row]));
	const list = steps.results ?? [];
	const numbers = stepNumbers(list);
	const rows: DropoffRow[] = list
		.filter((step) => numbers.has(step.id))
		.map((step) => {
			const lanes = stepHasLanes(step);
			const names = step.type === 'wait' ? waitLaneLabels(parseWait(step.wait_config)) : { yes: 'Yes', no: 'No' };
			const hit = hitsBy.get(step.id);
			const number = numbers.get(step.id)!;
			return {
				step_id: step.id,
				number,
				title: `${number}. ${stepShortTitle(step)}`,
				paths: lanes ? `${names.yes} · ${names.no}` : null,
				reached: reachedBy.get(step.id) ?? 0,
				went_yes: lanes ? n(hit?.yes) : null,
				went_no: lanes ? n(hit?.no) : null
			};
		})
		.sort((a, b) => a.number - b.number);
	return { automation, rows, started: n(started?.n), has_goto: found.has_goto };
}

// --- unsubscribes -------------------------------------------------------------------------

export type UnsubscribeBy = 'reason' | 'campaign';

export const NO_REASON_LABEL = 'No reason given';
export const NO_CAMPAIGN_LABEL = 'No campaign, or system mail';
export const HARD_BOUNCE_LABEL = 'Hard bounce (not an unsubscribe)';
export const SPAM_COMPLAINT_LABEL = 'Spam complaint (not an unsubscribe)';
export const OTHER_REMOVAL_LABEL = 'Other Postmark suppression (not an unsubscribe)';

export { BOUNCE_REASONS, SPAM_REASONS } from '$lib/unsubscribe-reasons';
// #888: the reason rules live in unsubscribe-reasons.ts, shared with every campaign figure.
const BOUNCE_SQL = bounceReasonSql('u');
const SPAM_SQL = spamReasonSql('u');
const OTHER_SQL = otherRemovalSql('u');
const REMOVED_SQL = removalSql('u');
const PERSON_SQL = personKeySql('u');

/**
 * #843: what an `unsubscribes` row aliased `u` records, by the rule above: 'bounce' (a hard
 * bounce), 'spam' (a spam complaint), 'other' (another Postmark suppression) or 'unsub' (a choice
 * to unsubscribe). Audience growth's Lost columns.
 */
export const UNSUBSCRIBE_CAUSE_SQL = `CASE WHEN ${BOUNCE_SQL} THEN 'bounce' WHEN ${SPAM_SQL} THEN 'spam' WHEN ${OTHER_SQL} THEN 'other' ELSE 'unsub' END`;

export type UnsubscribeRow = {
	key: string;
	label: string;
	/** Distinct addresses that unsubscribed (bounces and spam complaints never count here). */
	unsubs: number;
	/** Distinct addresses removed by a hard bounce, a spam complaint or another Postmark suppression. */
	bounced_spam: number;
	campaign_id: number | null;
	linkable: boolean;
};

export type UnsubscribeCounts = {
	rows: UnsubscribeRow[];
	/** Distinct addresses over the whole window: unsubscribed, and removed by a bounce or spam. */
	total: { unsubs: number; bounced_spam: number };
};

/**
 * People (`personKeySql`: an old and a new address of one contact are one person) who unsubscribed in the window, by the
 * recorded reason or by the campaign the unsubscribe came from, and apart from them the people a
 * hard bounce or spam complaint removed. By campaign, system mail (`system_kind` set) is never
 * named: it counts under "No campaign, or system mail". #888: a campaign's row counts the causes
 * its own Unsubscribes count (`campaignUnsubSql`); any other cause that is not a removal goes under
 * "No campaign", so the total still holds everyone.
 */
export async function unsubscribeCounts(db: D1Database, w: ActivityWindow, by: UnsubscribeBy): Promise<UnsubscribeCounts> {
	const t = timeClause('u.created_at', w);
	const totals = await db
		.prepare(
			`SELECT COUNT(DISTINCT CASE WHEN NOT ${REMOVED_SQL} THEN ${PERSON_SQL} END) AS unsubs,
			        COUNT(DISTINCT CASE WHEN ${REMOVED_SQL} THEN ${PERSON_SQL} END) AS bounced_spam
			 FROM unsubscribes u WHERE ${t.sql} AND ${realUnsubscribeSql()}`
		)
		.bind(...t.binds)
		.first<{ unsubs: number; bounced_spam: number }>();
	const total = { unsubs: n(totals?.unsubs), bounced_spam: n(totals?.bounced_spam) };
	const order = (a: UnsubscribeRow, b: UnsubscribeRow) => b.unsubs - a.unsubs || b.bounced_spam - a.bounced_spam || a.label.localeCompare(b.label);
	if (by === 'campaign') {
		const res = await db
			.prepare(
				`SELECT CASE WHEN cp.id IS NOT NULL AND cp.system_kind IS NULL AND (${REMOVED_SQL} OR ${campaignUnsubSql('u')}) THEN cp.id END AS campaign_id,
				        MAX(cp.subject) AS subject,
				        COUNT(DISTINCT CASE WHEN NOT ${REMOVED_SQL} THEN ${PERSON_SQL} END) AS unsubs,
				        COUNT(DISTINCT CASE WHEN ${REMOVED_SQL} THEN ${PERSON_SQL} END) AS bounced_spam
				 FROM unsubscribes u LEFT JOIN campaigns cp ON cp.id = u.campaign_id
				 WHERE ${t.sql} AND ${realUnsubscribeSql()}
				 GROUP BY 1`
			)
			.bind(...t.binds)
			.all<{ campaign_id: number | null; subject: string | null; unsubs: number; bounced_spam: number }>();
		const rows = (res.results ?? []).map((row) => ({
			key: row.campaign_id == null ? 'none' : String(row.campaign_id),
			label: row.campaign_id == null ? NO_CAMPAIGN_LABEL : row.subject?.trim() || `Campaign #${row.campaign_id}`,
			unsubs: n(row.unsubs),
			bounced_spam: n(row.bounced_spam),
			campaign_id: row.campaign_id,
			linkable: row.campaign_id != null
		}));
		return { rows: rows.sort(order), total };
	}
	const res = await db
		.prepare(
			`SELECT CASE WHEN ${BOUNCE_SQL} THEN 'removed:bounce' WHEN ${SPAM_SQL} THEN 'removed:spam' WHEN ${OTHER_SQL} THEN 'removed:other'
			             ELSE COALESCE(NULLIF(TRIM(u.reason), ''), '') END AS reason,
			        COUNT(DISTINCT ${PERSON_SQL}) AS people
			 FROM unsubscribes u WHERE ${t.sql} AND ${realUnsubscribeSql()}
			 GROUP BY 1`
		)
		.bind(...t.binds)
		.all<{ reason: string; people: number }>();
	const rows = (res.results ?? []).map((row) => {
		const removed = row.reason.startsWith('removed:');
		const label =
			row.reason === 'removed:bounce'
				? HARD_BOUNCE_LABEL
				: row.reason === 'removed:spam'
					? SPAM_COMPLAINT_LABEL
					: row.reason === 'removed:other'
						? OTHER_REMOVAL_LABEL
						: row.reason || NO_REASON_LABEL;
		return {
			key: row.reason,
			label,
			unsubs: removed ? 0 : n(row.people),
			bounced_spam: removed ? n(row.people) : 0,
			campaign_id: null,
			linkable: false
		};
	});
	return { rows: rows.sort(order), total };
}

// --- link clicks --------------------------------------------------------------------------

export type LinkClicks = { campaigns: number; rows: LinkClickRow[]; campaign: { id: number; subject: string } | null };

/** #833: the campaigns Link clicks reads, the ones its picker offers: sent broadcasts to a list
 *  or segment (no automation step, no 1:1 or review send, no system mail). SQL over `cp`. */
export const LINK_CLICK_CAMPAIGNS_SQL =
	"cp.status = 'sent' AND cp.list_id IS NOT NULL AND cp.automation_step_id IS NULL AND cp.automation_id IS NULL AND cp.system_kind IS NULL";

/**
 * Per-link clicks (#833) for one campaign, or for every broadcast sent in the window (both
 * {@link LINK_CLICK_CAMPAIGNS_SQL}). `campaignId` set ignores the window; a campaign of another
 * kind is not found.
 */
export async function linkClicks(db: D1Database, campaignId: number | null, w: ActivityWindow): Promise<LinkClicks> {
	if (campaignId) {
		const one = await db
			.prepare(`SELECT id, subject FROM campaigns cp WHERE cp.id = ? AND ${LINK_CLICK_CAMPAIGNS_SQL}`)
			.bind(campaignId)
			.first<{ id: number; subject: string | null }>();
		if (!one) return { campaigns: 0, rows: [], campaign: null };
		return { campaigns: 1, rows: await linkClickCounts(db, [one.id]), campaign: { id: one.id, subject: one.subject ?? '' } };
	}
	const t = timeClause('COALESCE(cp.sent_at, cp.created_at)', w);
	const ids = await db
		.prepare(
			`SELECT cp.id AS id FROM campaigns cp WHERE ${LINK_CLICK_CAMPAIGNS_SQL} AND ${t.sql}`
		)
		.bind(...t.binds)
		.all<{ id: number }>();
	const list = (ids.results ?? []).map((row) => row.id);
	return { campaigns: list.length, rows: await linkClickCounts(db, list), campaign: null };
}
