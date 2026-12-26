// #397: server side of the automation flow capabilities — the per-pass timeline, wait-until
// evaluation, exit goals, the frequency cap, status history and triggers recorded while paused.
// No engine / send / enroll imports here, so the write layer and read paths can use it.

import { displayLinksInText } from '$lib/link-display';
import { isEngagementKind, parseEngagementConfig } from '$lib/engagement-trigger';
import { parseSubscriptionConfig } from '$lib/subscription-trigger';
import { localParts, localToUtc, sqliteUtc } from './businessdays';
import { foldedRestarts } from './restart-prune';
import type { IgnoredReason } from '$lib/automation-reentry';
import { compileSegment, parseRules } from './segment-query';
import { classifyProxyOpen } from './engagement';
import { containsSql } from './sql-match';
import { stepShortTitle } from '$lib/automation-action-labels';
import { withActionTitles } from './automation-action-config';
import { auditStatement, type ApiAuditCtx } from './api-audit';
import {
	FREQUENCY_CAP_OFF,
	FREQUENCY_CAP_PREFIX,
	normalizeFrequencyCap,
	parseHHMM,
	parseLocalDateTime,
	type ExitKind,
	type ExitRule,
	type FrequencyCap,
	type TimelineEvent,
	type WaitSpec
} from '$lib/automation-flow';

type PassRef = { id: number; automation_id: number; contact_id: number };

// ── Timeline ──────────────────────────────────────────────────────────────────────────────

/** Append one event to a pass's timeline. Best-effort: a log write never fails the engine. */
export async function logEvent(
	db: D1Database,
	e: PassRef,
	stepId: number | null,
	kind: string,
	detail: string | null = null,
	// #806: the send a resend-limit skip stands in for, and its time (the step's clock).
	opts: { recipientId?: number | null; at?: string } = {}
): Promise<void> {
	try {
		await db
			.prepare(
				`INSERT INTO automation_enrollment_events (enrollment_id, automation_id, contact_id, step_id, kind, detail, recipient_id, at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`
			)
			.bind(e.id, e.automation_id, e.contact_id, stepId, kind, detail === null ? null : detail.slice(0, 300), opts.recipientId ?? null, opts.at ?? null)
			.run();
	} catch {
		/* best-effort */
	}
}

export type CancelEnrollmentResult =
	| { ok: true; contact_id: number }
	| { ok: false; reason: 'not_found' | 'not_active'; status: string | null };

/**
 * #802: end one ACTIVE pass of `automationId` — the enrollment inspector's Cancel and
 * POST /api/v1/automations/:id/enrollments/:enrollmentId/cancel share it. One conditional UPDATE
 * (a tick that finishes the pass first leaves nothing to cancel; the engine's own writes after
 * its claim are guarded on `status = 'active'`, so a cancel that lands mid-step sticks); a pass
 * of another automation is `not_found`. With `audit` (the API), the audit row is written in the
 * same batch as the UPDATE and only when it changed the row.
 */
export async function cancelEnrollment(
	db: D1Database,
	automationId: number,
	enrollmentId: number,
	opts: { audit?: ApiAuditCtx } = {}
): Promise<CancelEnrollmentResult> {
	const cur = await db
		.prepare('SELECT status, contact_id FROM automation_enrollments WHERE id = ? AND automation_id = ?')
		.bind(enrollmentId, automationId)
		.first<{ status: string; contact_id: number }>();
	if (!cur) return { ok: false, reason: 'not_found', status: null };
	if (cur.status !== 'active') return { ok: false, reason: 'not_active', status: cur.status };
	const update = db
		.prepare(
			`UPDATE automation_enrollments SET status = 'cancelled', next_run_at = NULL, ended_at = datetime('now')
			 WHERE id = ? AND automation_id = ? AND status = 'active'`
		)
		.bind(enrollmentId, automationId);
	const results = await db.batch(
		opts.audit
			? [
					update,
					auditStatement(db, opts.audit, 'enrollment.cancel', { type: 'enrollment', id: enrollmentId }, {
						automation_id: automationId,
						contact_id: cur.contact_id
					})
				]
			: [update]
	);
	if (results[0].meta?.changes) return { ok: true, contact_id: cur.contact_id };
	const now = await db.prepare('SELECT status FROM automation_enrollments WHERE id = ?').bind(enrollmentId).first<{ status: string }>();
	return now ? { ok: false, reason: 'not_active', status: now.status } : { ok: false, reason: 'not_found', status: null };
}

/** `enrolled` events for passes just created (their current step = the entry step). #805: `detail`
 *  = "Started by: …". */
export async function logEnrolled(db: D1Database, enrollmentIds: number[], detail: string | null = null): Promise<void> {
	for (let i = 0; i < enrollmentIds.length; i += 500) {
		try {
			await db
				.prepare(
					`INSERT INTO automation_enrollment_events (enrollment_id, automation_id, contact_id, step_id, kind, detail)
					 SELECT e.id, e.automation_id, e.contact_id, e.current_step_id, 'enrolled', ?
					 FROM automation_enrollments e WHERE e.id IN (SELECT value FROM json_each(?))`
				)
				.bind(detail, JSON.stringify(enrollmentIds.slice(i, i + 500)))
				.run();
		} catch {
			/* best-effort */
		}
	}
}

/**
 * #833: a start trigger's line ("clicked <link> in …") shows its link as the shared cleaner does,
 * also for lines stored before links were stored that way.
 */
export function timelineDetail(kind: string, detail: string | null): string | null {
	return kind.startsWith('trigger:') ? displayLinksInText(detail) : detail;
}

/** Every event of these passes, oldest first, grouped by pass. */
export async function timelineFor(db: D1Database, enrollmentIds: number[]): Promise<Map<number, TimelineEvent[]>> {
	const out = new Map<number, TimelineEvent[]>();
	for (let i = 0; i < enrollmentIds.length; i += 200) {
		const rows = await db
			.prepare(
				`SELECT enrollment_id, step_id, kind, detail, at FROM automation_enrollment_events
				 WHERE enrollment_id IN (SELECT value FROM json_each(?)) ORDER BY id`
			)
			.bind(JSON.stringify(enrollmentIds.slice(i, i + 200)))
			.all<TimelineEvent & { enrollment_id: number }>();
		for (const r of rows.results) {
			const list = out.get(r.enrollment_id) ?? [];
			list.push({ step_id: r.step_id, kind: r.kind, detail: timelineDetail(r.kind, r.detail), at: r.at });
			out.set(r.enrollment_id, list);
		}
	}
	return out;
}

/** Short titles of the steps a timeline mentions (deleted steps are left out). */
export async function stepTitles(db: D1Database, stepIds: number[]): Promise<Map<number, string>> {
	const out = new Map<number, string>();
	const ids = [...new Set(stepIds.filter((n) => Number.isInteger(n) && n > 0))];
	for (let i = 0; i < ids.length; i += 500) {
		const rows = await db
			.prepare(
				`SELECT id, type, subject, tag_action, tag_name, tag_changes, gate_kind, gate_name, gate_rules, split_pct, action_kind, wait_config, action_config
				 FROM automation_steps WHERE id IN (SELECT value FROM json_each(?))`
			)
			.bind(JSON.stringify(ids.slice(i, i + 500)))
			.all<Parameters<typeof stepShortTitle>[0] & { id: number; action_kind: string | null }>();
		// #810: notify steps name every address, update a field steps the field's label.
		for (const r of await withActionTitles(db, rows.results)) out.set(r.id, stepShortTitle(r));
	}
	return out;
}

// ── Funnel ────────────────────────────────────────────────────────────────────────────────

export type FunnelRow = { step_id: number; reached: number; exited: number };
export type FunnelRange = { from?: string | null; to?: string | null };

/** 'YYYY-MM-DD' or null. */
export function cleanDay(s: string | null | undefined): string | null {
	const v = String(s ?? '').trim();
	return /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) ? v : null;
}

/**
 * "Reached step" per step = distinct passes with an `enrolled` / `reached` event there, and
 * "exited by goal" = passes that left on a goal while at that step — both within the range
 * (UTC days, inclusive). Plus the automation-wide goal exits by kind.
 */
export async function funnelStats(
	db: D1Database,
	automationId: number,
	range: FunnelRange = {}
): Promise<{
	steps: FunnelRow[];
	goals: { kind: string; n: number }[];
	restarts: number;
	restartsIgnored: number;
	ignoredBy: Record<IgnoredReason, number>;
}> {
	const from = cleanDay(range.from);
	const to = cleanDay(range.to);
	const where = ['automation_id = ?'];
	const binds: unknown[] = [automationId];
	if (from) {
		where.push('at >= ?');
		binds.push(`${from} 00:00:00`);
	}
	if (to) {
		where.push('at <= ?');
		binds.push(`${to} 23:59:59`);
	}
	const w = where.join(' AND ');
	const rows = await db
		.prepare(
			`SELECT step_id,
			        COUNT(DISTINCT CASE WHEN kind IN ('enrolled', 'reached') THEN enrollment_id END) AS reached,
			        COUNT(DISTINCT CASE WHEN kind = 'exit' THEN enrollment_id END) AS exited
			 FROM automation_enrollment_events WHERE ${w} AND step_id IS NOT NULL
			 GROUP BY step_id`
		)
		.bind(...binds)
		.all<FunnelRow>();
	const goals = await db
		.prepare(
			`SELECT substr(detail, 6) AS kind, COUNT(DISTINCT enrollment_id) AS n
			 FROM automation_enrollment_events WHERE ${w} AND kind = 'exit' AND detail LIKE 'goal:%'
			 GROUP BY substr(detail, 6) ORDER BY n DESC`
		)
		.bind(...binds)
		.all<{ kind: string; n: number }>();
	// #806: restarts = passes a restart ended (their closing timeline line), in the range;
	// ignored = start triggers a restart automation ignored, by the day they were ignored.
	const restarts = await db
		.prepare(`SELECT COUNT(DISTINCT enrollment_id) AS n FROM automation_enrollment_events WHERE ${w} AND kind = 'cancelled' AND detail = 'restarted'`)
		.bind(...binds)
		.first<{ n: number }>();
	// #812: plus the restarted passes the heartbeat pruned (counted per day before they went).
	const folded = await foldedRestarts(db, automationId, { from, to });
	const dayWhere = ['automation_id = ?'];
	const dayBinds: unknown[] = [automationId];
	if (from) {
		dayWhere.push('day >= ?');
		dayBinds.push(from);
	}
	if (to) {
		dayWhere.push('day <= ?');
		dayBinds.push(to);
	}
	const ignored = await db
		.prepare(`SELECT reason, SUM(n) AS n FROM automation_ignored_starts WHERE ${dayWhere.join(' AND ')} GROUP BY reason`)
		.bind(...dayBinds)
		.all<{ reason: IgnoredReason; n: number }>();
	const ignoredBy: Record<IgnoredReason, number> = { window: 0, own_change: 0, too_many: 0, lost: 0, daily_limit: 0 };
	for (const r of ignored.results) if (r.reason in ignoredBy) ignoredBy[r.reason] = r.n;
	const restartsIgnored = Object.values(ignoredBy).reduce((a, b) => a + b, 0);
	return { steps: rows.results, goals: goals.results, restarts: (restarts?.n ?? 0) + folded, restartsIgnored, ignoredBy };
}

/**
 * Each step's predecessor in canvas order — the previous step in its lane, else the branch /
 * wait it sits under. Used for "conversion from the previous step".
 */
export function predecessors(steps: { id: number; position: number; parent_step_id: number | null; branch_label: string | null }[]): Map<number, number> {
	const out = new Map<number, number>();
	const lanes = new Map<string, typeof steps>();
	for (const s of steps) {
		const key = `${s.parent_step_id ?? ''}:${s.branch_label ?? ''}`;
		lanes.set(key, [...(lanes.get(key) ?? []), s]);
	}
	for (const lane of lanes.values()) {
		lane.sort((a, b) => a.position - b.position);
		lane.forEach((s, i) => {
			if (i > 0) out.set(s.id, lane[i - 1].id);
			else if (s.parent_step_id !== null) out.set(s.id, s.parent_step_id);
		});
	}
	return out;
}

// ── Wait-until ────────────────────────────────────────────────────────────────────────────

const DOW: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

/** A `date` wait's target instant for a contact who started waiting at `start`. */
export function waitDateTarget(w: WaitSpec, start: Date, tz: string): Date {
	if (w.at) {
		const p = parseLocalDateTime(w.at);
		if (p) return localToUtc(p.y, p.m, p.d, p.hour, p.minute, 0, tz);
		return start;
	}
	const hm = parseHHMM(w.time) ?? { hour: 9, minute: 0 };
	const parts = localParts(start, tz);
	// Local noon as a UTC anchor so stepping days can't skip a date around DST.
	const anchor = new Date(Date.UTC(parts.y, parts.m - 1, parts.day, 12, 0, 0));
	for (let i = 0; i < 9; i++) {
		const wd = anchor.getUTCDay();
		const ok = w.day === 'weekday' || !w.day ? wd >= 1 && wd <= 5 : wd === DOW[w.day];
		if (ok) {
			const t = localToUtc(anchor.getUTCFullYear(), anchor.getUTCMonth() + 1, anchor.getUTCDate(), hm.hour, hm.minute, 0, tz);
			if (t.getTime() > start.getTime()) return t;
		}
		anchor.setUTCDate(anchor.getUTCDate() + 1);
	}
	return start;
}

/**
 * #627: a `field_date` wait's target instant from the contact's stored value, or null when the
 * value is missing / unreadable (counts as passed). The value is 'YYYY-MM-DD' (an ISO date-time's
 * date part is accepted). `on` = that day at `time`; days / weeks shift the calendar date; hours
 * shift the instant.
 */
export function fieldDateTarget(w: WaitSpec, value: unknown, tz: string): Date | null {
	const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(String(value ?? '').trim());
	if (!m) return null;
	const y = Number(m[1]);
	const mo = Number(m[2]);
	const d = Number(m[3]);
	const probe = new Date(Date.UTC(y, mo - 1, d, 12));
	if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return null;
	const hm = parseHHMM(w.time) ?? { hour: 9, minute: 0 };
	const sign = w.relation === 'before' ? -1 : w.relation === 'after' ? 1 : 0;
	const n = (w.offset ?? 0) * sign;
	if (w.unit === 'hours') {
		return new Date(localToUtc(y, mo, d, hm.hour, hm.minute, 0, tz).getTime() + n * 3600_000);
	}
	probe.setUTCDate(probe.getUTCDate() + n * (w.unit === 'weeks' ? 7 : 1));
	return localToUtc(probe.getUTCFullYear(), probe.getUTCMonth() + 1, probe.getUTCDate(), hm.hour, hm.minute, 0, tz);
}

/** A `window` wait: null when `now` is inside the window, else when it next opens. */
export function windowNextOpen(w: WaitSpec, now: Date, tz: string): Date | null {
	const s = parseHHMM(w.start) ?? { hour: 9, minute: 0 };
	const e = parseHHMM(w.end) ?? { hour: 17, minute: 0 };
	const dayOk = (wd: number) => w.days === 'every' || (wd >= 1 && wd <= 5);
	const p = localParts(now, tz);
	const mins = p.hour * 60 + p.minute;
	if (dayOk(p.weekday) && mins >= s.hour * 60 + s.minute && mins < e.hour * 60 + e.minute) return null;
	const anchor = new Date(Date.UTC(p.y, p.m - 1, p.day, 12, 0, 0));
	for (let i = 0; i < 9; i++) {
		if (dayOk(anchor.getUTCDay())) {
			const t = localToUtc(anchor.getUTCFullYear(), anchor.getUTCMonth() + 1, anchor.getUTCDate(), s.hour, s.minute, 0, tz);
			if (t.getTime() > now.getTime()) return t;
		}
		anchor.setUTCDate(anchor.getUTCDate() + 1);
	}
	return new Date(now.getTime() + 3600_000);
}

/**
 * "The previous email" of a pass: the recipient row of the latest email this pass was sent (the
 * recipients record, as before), or, #806, when the resend limit skipped an email step after
 * that, the earlier send of that same step it stood in for (the skip line's `recipient_id`).
 * Whichever is later wins: the send's `sent_at` against the skip line's time (both the step's
 * clock). A send with no `sent_at` (before 0145) counts as earlier. Null = no email yet.
 */
export async function latestPassEmail(db: D1Database, enrollmentId: number): Promise<number | null> {
	const sent = await db
		.prepare(`SELECT id, sent_at FROM recipients WHERE enrollment_id = ? AND status = 'accepted' ORDER BY id DESC LIMIT 1`)
		.bind(enrollmentId)
		.first<{ id: number; sent_at: string | null }>();
	const skip = await db
		.prepare(
			`SELECT recipient_id, at FROM automation_enrollment_events
			 WHERE enrollment_id = ? AND kind = 'skipped' AND recipient_id IS NOT NULL ORDER BY id DESC LIMIT 1`
		)
		.bind(enrollmentId)
		.first<{ recipient_id: number; at: string }>();
	if (!skip) return sent?.id ?? null;
	if (!sent) return skip.recipient_id;
	return skip.at > (sent.sent_at ?? '') ? skip.recipient_id : sent.id;
}

/** Did the contact open (a real open, or a click) / click this sent email, at any time since it went out? */
export async function recipientEngaged(db: D1Database, recipientId: number, event: 'opened' | 'clicked', until?: string): Promise<boolean> {
	// #811: `until` = only what was recorded by then (a skipped wait ends at the press).
	const upTo = until ? ' AND ev.recorded_at <= ?' : '';
	const upBind = until ? [until] : [];
	if (event === 'clicked') {
		return !!(await db.prepare(`SELECT 1 FROM events ev WHERE ev.recipient_id = ? AND ev.type = 'click'${upTo} LIMIT 1`).bind(recipientId, ...upBind).first());
	}
	const rows = await db
		.prepare(
			`SELECT ev.type, ev.detail, ev.recorded_at,
			        (SELECT MIN(d.recorded_at) FROM events d WHERE d.recipient_id = ev.recipient_id AND d.type = 'delivery') AS delivered_at
			 FROM events ev WHERE ev.recipient_id = ? AND ev.type IN ('open', 'click')${upTo} ORDER BY ev.type = 'click' DESC LIMIT 50`
		)
		.bind(recipientId, ...upBind)
		.all<{ type: string; detail: string | null; recorded_at: string; delivered_at: string | null }>();
	// Apple Mail / prefetch auto-opens don't count (the opened condition's rule, #395).
	return rows.results.some((x) => {
		if (x.type === 'click') return true;
		let detail: unknown = {};
		try {
			detail = x.detail ? JSON.parse(x.detail) : {};
		} catch {
			/* truncated */
		}
		return !classifyProxyOpen(detail, x.delivered_at, x.recorded_at);
	});
}

/** Has an `event` wait's event happened for this pass (since `since`, for reply / visit)? #811:
 *  `until` = no later than then (a skipped wait ends at the moment of the press). */
export async function waitEventHappened(db: D1Database, w: WaitSpec, e: PassRef, since: string, until?: string): Promise<boolean> {
	if (w.event === 'opened' || w.event === 'clicked') {
		// "The previous email" = the latest email this pass was sent (#806: or the earlier send a
		// resend-limit skip stood in for, judged on its real opens / clicks since it went out).
		const r = await latestPassEmail(db, e.id);
		if (r === null) return false;
		return recipientEngaged(db, r, w.event, until);
	}
	const upTo = until ? ' AND {col} <= ?' : '';
	const upBind = until ? [until] : [];
	if (w.event === 'replied') {
		return !!(await db
			// #812: like the reply trigger and the Replied rule: only a reply that is not automatic,
			// from the contact's own address, counts.
			.prepare(
				`SELECT 1 FROM replies rp JOIN contacts c ON c.id = rp.contact_id
				 WHERE rp.contact_id = ? AND rp.received_at >= ?${upTo.replace('{col}', 'rp.received_at')}
				   AND COALESCE(rp.auto_reply, 0) = 0 AND lower(trim(rp.from_email)) = lower(trim(c.email)) LIMIT 1`
			)
			.bind(e.contact_id, since, ...upBind)
			.first());
	}
	if (w.event === 'visited') {
		return !!(await db
			.prepare(
				`SELECT 1 FROM site_events WHERE contact_id = ? AND kind = 'pageview' AND ${containsSql('path')} AND occurred_at >= ?${upTo.replace('{col}', 'occurred_at')} LIMIT 1`
			)
			.bind(e.contact_id, w.path ?? '', since, ...upBind) // #485: no LIKE pattern cap (URLs run long)
			.first());
	}
	return false;
}

// ── Exit goals ────────────────────────────────────────────────────────────────────────────

/** #812: a tag goal's tag id: the stored one, else (a goal stored before #812, name only) the tag
 *  of that name, resolved when read. Null = no such tag (deleted). */
export async function goalTagId(db: D1Database, rule: { tag: string; tag_id?: number }): Promise<number | null> {
	if (rule.tag_id) {
		const row = await db.prepare("SELECT id FROM lists WHERE id = ? AND kind = 'tag'").bind(rule.tag_id).first<{ id: number }>();
		return row?.id ?? null;
	}
	const row = await db.prepare("SELECT id FROM lists WHERE kind = 'tag' AND name = ? COLLATE NOCASE ORDER BY id LIMIT 1").bind(rule.tag).first<{ id: number }>();
	return row?.id ?? null;
}

/** The first exit rule this pass meets, or null. Reply and stage count only after enrollment;
 *  tag and segment are the contact's state right now. A deleted list / stage never matches; a tag
 *  goal whose tag was deleted is inert (never true), by id, so a rename or merge changes nothing. */
export async function goalHit(
	db: D1Database,
	rules: ExitRule[],
	e: { contact_id: number; enrolled_at: string }
): Promise<ExitKind | null> {
	for (const rule of rules) {
		if (rule.kind === 'reply') {
			// #812: the same test as the reply trigger, the Replied rule and the "they reply" wait:
			// not an automatic reply, and from the contact's own address.
			const hit = await db
				.prepare(
					`SELECT 1 FROM replies rp JOIN contacts c ON c.id = rp.contact_id
					 WHERE rp.contact_id = ? AND rp.received_at >= ?
					   AND COALESCE(rp.auto_reply, 0) = 0 AND lower(trim(rp.from_email)) = lower(trim(c.email)) LIMIT 1`
				)
				.bind(e.contact_id, e.enrolled_at)
				.first();
			if (hit) return 'reply';
		} else if (rule.kind === 'tag' || rule.kind === 'no_tag') {
			const tagId = await goalTagId(db, rule);
			if (tagId === null) continue; // deleted: inert
			const has = await db.prepare('SELECT 1 FROM list_members WHERE contact_id = ? AND list_id = ? LIMIT 1').bind(e.contact_id, tagId).first();
			if (rule.kind === 'tag' && has) return 'tag';
			if (rule.kind === 'no_tag' && !has) return 'no_tag';
		} else if (rule.kind === 'segment') {
			const list = await db.prepare('SELECT id, kind, rules FROM lists WHERE id = ?').bind(rule.list_id).first<{ id: number; kind: string; rules: string | null }>();
			if (!list) continue;
			const segRules = list.kind === 'segment' ? parseRules(list.rules) : null;
			let hit: unknown;
			if (segRules) {
				const compiled = compileSegment(segRules);
				hit = await db.prepare(`SELECT 1 FROM (${compiled.sql}) WHERE id = ? LIMIT 1`).bind(...compiled.binds, e.contact_id).first();
			} else {
				hit = await db.prepare('SELECT 1 FROM list_members WHERE list_id = ? AND contact_id = ? LIMIT 1').bind(list.id, e.contact_id).first();
			}
			if (hit) return 'segment';
		} else if (rule.kind === 'stage') {
			// #887: a real move only. A stage delete writes a system row from = to (the cards it moved)
			// and rewrites earlier moves into the deleted stage (`to_stage_deleted` set): neither counts.
			// A person's move out of the deleted stage into this one also reads from = to now: it counts.
			const hit = await db
				.prepare(
					`SELECT 1 FROM pipeline_history WHERE contact_id = ? AND to_stage_id = ? AND created_at >= ?
					   AND NOT (from_stage_id IS to_stage_id AND actor_kind = 'system') AND to_stage_deleted IS NULL LIMIT 1`
				)
				.bind(e.contact_id, rule.stage_id, e.enrolled_at)
				.first();
			if (hit) return 'stage';
		}
	}
	return null;
}

// ── Frequency cap ─────────────────────────────────────────────────────────────────────────

const CAP_KEY = 'automation_frequency_cap';

export async function getFrequencyCap(db: D1Database): Promise<FrequencyCap> {
	try {
		const row = await db.prepare('SELECT value FROM app_state WHERE key = ?').bind(CAP_KEY).first<{ value: string }>();
		return row?.value ? normalizeFrequencyCap(JSON.parse(row.value)) : FREQUENCY_CAP_OFF;
	} catch {
		return FREQUENCY_CAP_OFF;
	}
}

export async function setFrequencyCap(db: D1Database, cap: FrequencyCap): Promise<FrequencyCap> {
	const clean = normalizeFrequencyCap(cap);
	await db
		.prepare(
			`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, datetime('now'))
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
		)
		.bind(CAP_KEY, JSON.stringify(clean))
		.run();
	return clean;
}

/**
 * Would one more automation email break the cap for this contact? Counts the timeline's
 * `sent` events (every automation) in the last 24 h / 7 days. Null = send; else when the
 * oldest counted send ages out of the window, and the reason for `last_error`.
 */
export async function frequencyHold(
	db: D1Database,
	contactId: number,
	cap: FrequencyCap,
	now: Date = new Date()
): Promise<{ until: string; reason: string } | null> {
	let until = 0;
	const reasons: string[] = [];
	const windows: [number | null, number, string][] = [
		[cap.per_day, 86400, '24 h'],
		[cap.per_week, 7 * 86400, '7 days']
	];
	for (const [limit, seconds, label] of windows) {
		if (!limit) continue;
		const since = sqliteUtc(new Date(now.getTime() - seconds * 1000));
		const rows = await db
			.prepare(`SELECT at FROM automation_enrollment_events WHERE contact_id = ? AND kind = 'sent' AND at > ? ORDER BY at DESC LIMIT ?`)
			.bind(contactId, since, limit)
			.all<{ at: string }>();
		if (rows.results.length < limit) continue;
		// The limit-th newest send has to age out before another one fits.
		const oldest = Date.parse(`${rows.results[limit - 1].at.replace(' ', 'T')}Z`);
		until = Math.max(until, oldest + seconds * 1000 + 1000);
		reasons.push(`${limit} per ${label}`);
	}
	if (!until) return null;
	const at = sqliteUtc(new Date(until));
	return { until: at, reason: `${FREQUENCY_CAP_PREFIX}: ${reasons.join(', ')} — waits until ${at.slice(0, 16)} UTC` };
}

// ── Status history + triggers while paused ────────────────────────────────────────────────

export type StatusChange = { id: number; from: string | null; to: string };

export async function logStatusChanges(db: D1Database, changes: StatusChange[], reason: string | null, userId: number | null): Promise<void> {
	if (!changes.length) return;
	const why = reason ? reason.trim().slice(0, 300) || null : null;
	const stmt = db.prepare('INSERT INTO automation_status_history (automation_id, from_status, to_status, reason, by_user_id) VALUES (?, ?, ?, ?, ?)');
	await db.batch(changes.map((c) => stmt.bind(c.id, c.from, c.to, why, userId)));
}

export type StatusHistoryRow = { id: number; from_status: string | null; to_status: string; reason: string | null; at: string; by_login: string | null };

export async function statusHistory(db: D1Database, automationId: number, limit = 50): Promise<StatusHistoryRow[]> {
	const rows = await db
		.prepare(
			`SELECT h.id, h.from_status, h.to_status, h.reason, h.at, u.github_login AS by_login
			 FROM automation_status_history h LEFT JOIN users u ON u.id = h.by_user_id
			 WHERE h.automation_id = ? ORDER BY h.id DESC LIMIT ?`
		)
		.bind(automationId, limit)
		.all<StatusHistoryRow>();
	return rows.results;
}

/** Record contacts that triggered a PAUSED automation (first trigger per contact kept). */
export async function recordPendingTriggers(
	db: D1Database,
	automationId: number,
	contactIds: number[],
	source: string,
	triggerId: number | null = null, // #805: which start trigger fired (the first one wins per contact)
	// #806: the restart rules the live start would apply, kept for the resume: `restartable` = the
	// contacts a list / tag add really added (undefined = all); the start was this automation's own
	// change for `ownChangeIds`, or for everyone when `actorAutomationId` is this automation.
	// #887: `campaignId` = the email an opens / clicks start fired on (its "once per email" record
	// is written when the pending start is enrolled).
	rules: { restartable?: number[]; actorAutomationId?: number | null; ownChangeIds?: number[]; campaignId?: number | null } = {}
): Promise<void> {
	const ids = [...new Set(contactIds.filter((n) => Number.isInteger(n) && n > 0))];
	const restartable = rules.restartable ? new Set(rules.restartable) : null;
	const own = new Set(rules.ownChangeIds ?? []);
	const rows = ids.map((c) => ({
		c,
		r: restartable && !restartable.has(c) ? 0 : 1,
		a: rules.actorAutomationId === automationId || own.has(c) ? automationId : null
	}));
	for (let i = 0; i < rows.length; i += 500) {
		// The first start per contact wins (its source, trigger and recorded time stay). Only for a
		// restart automation may a later start lift the row's limits: a real addition makes it
		// restartable, a start that was not its own change clears the actor. For any other
		// automation a repeat changes nothing, as with the INSERT OR IGNORE before #806.
		await db
			.prepare(
				`INSERT INTO automation_pending_triggers (automation_id, contact_id, source, trigger_id, can_restart, actor_automation_id, campaign_id)
				 SELECT ?, c.id, ?, ?, json_extract(j.value, '$.r'), json_extract(j.value, '$.a'), ?
				 FROM json_each(?) j JOIN contacts c ON c.id = json_extract(j.value, '$.c') WHERE true
				 ON CONFLICT(automation_id, contact_id) DO UPDATE SET
				   can_restart = MAX(can_restart, excluded.can_restart),
				   actor_automation_id = CASE WHEN actor_automation_id IS excluded.actor_automation_id THEN actor_automation_id END
				 WHERE (SELECT a.reentry FROM automations a WHERE a.id = automation_pending_triggers.automation_id) = 'restart'`
			)
			.bind(automationId, source.slice(0, 60), triggerId, rules.campaignId ?? null, JSON.stringify(rows.slice(i, i + 500)))
			.run();
	}
}

export async function pendingTriggerCount(db: D1Database, automationId: number): Promise<number> {
	const row = await db.prepare('SELECT COUNT(*) AS n FROM automation_pending_triggers WHERE automation_id = ?').bind(automationId).first<{ n: number }>();
	return row?.n ?? 0;
}

export async function pendingTriggerIds(db: D1Database, automationId: number): Promise<number[]> {
	const rows = await db
		.prepare('SELECT contact_id FROM automation_pending_triggers WHERE automation_id = ? ORDER BY id')
		.bind(automationId)
		.all<{ contact_id: number }>();
	return rows.results.map((r) => r.contact_id);
}

/** #805: the recorded contacts grouped by the trigger that fired (null = unknown / from before
 *  several triggers), so resuming enrolls each group as started by its trigger. */
export async function pendingTriggerGroups(
	db: D1Database,
	automationId: number
): Promise<{ triggerId: number | null; contactIds: number[]; restartable: number[]; ownChangeIds: number[] }[]> {
	const rows = await db
		.prepare('SELECT contact_id, trigger_id, can_restart, actor_automation_id FROM automation_pending_triggers WHERE automation_id = ? ORDER BY id')
		.bind(automationId)
		.all<{ contact_id: number; trigger_id: number | null; can_restart: number; actor_automation_id: number | null }>();
	const groups = new Map<number | null, { contactIds: number[]; restartable: number[]; ownChangeIds: number[] }>();
	for (const r of rows.results) {
		const g = groups.get(r.trigger_id) ?? { contactIds: [], restartable: [], ownChangeIds: [] };
		g.contactIds.push(r.contact_id);
		if (r.can_restart) g.restartable.push(r.contact_id); // #806
		if (r.actor_automation_id === automationId) g.ownChangeIds.push(r.contact_id);
		groups.set(r.trigger_id, g);
	}
	return [...groups].map(([triggerId, g]) => ({ triggerId, ...g }));
}

/** One start trigger as `pendingOptedOut` reads it. */
type PendingTrigger = { trigger_type: string; trigger_list_id: number | null; trigger_config: string | null };

/**
 * #884: of these recorded contacts, who has since opted out of the topic list their start is about:
 * the list they were added to, the topic they opted in to, or the list an opens / clicks start asks
 * for. Any opt-out counts for "added to a list" (someone opted out is never recorded there), else
 * one made since the contact was recorded. A start fired BY an opt-out or an unsubscribe is left
 * alone. `triggers` = the trigger that fired, or every trigger of the automation when that is gone.
 */
export async function pendingOptedOut(db: D1Database, automationId: number, contactIds: number[], triggers: PendingTrigger[]): Promise<Set<number>> {
	const checks: { list: number; ever: boolean; optIn: boolean }[] = [];
	for (const t of triggers) {
		const list =
			t.trigger_type === 'list_added'
				? t.trigger_list_id
				: t.trigger_type === 'subscription_changed'
					? parseSubscriptionConfig(t.trigger_config).topic_list_id
					: isEngagementKind(t.trigger_type)
						? parseEngagementConfig(t.trigger_type, t.trigger_config).list_id
						: null;
		if (list) checks.push({ list, ever: t.trigger_type === 'list_added', optIn: t.trigger_type === 'subscription_changed' });
	}
	const out = new Set<number>();
	for (const c of checks) {
		for (let i = 0; i < contactIds.length; i += 500) {
			const rows = await db
				.prepare(
					`SELECT p.contact_id FROM automation_pending_triggers p JOIN topic_optouts o ON o.contact_id = p.contact_id
					 WHERE p.automation_id = ?1 AND p.contact_id IN (SELECT value FROM json_each(?2)) AND o.list_id = ?3
					   AND (?4 = 1 OR o.created_at >= p.at) AND (?5 = 0 OR p.source = 'subscription:topic_optin')`
				)
				.bind(automationId, JSON.stringify(contactIds.slice(i, i + 500)), c.list, c.ever ? 1 : 0, c.optIn ? 1 : 0)
				.all<{ contact_id: number }>();
			for (const r of rows.results) out.add(r.contact_id);
		}
	}
	return out;
}

/** #805: drop the recorded rows of these contacts only (the groups a resume did enroll). */
export async function clearPendingTriggerContacts(db: D1Database, automationId: number, contactIds: number[]): Promise<void> {
	for (let i = 0; i < contactIds.length; i += 500) {
		await db
			.prepare('DELETE FROM automation_pending_triggers WHERE automation_id = ? AND contact_id IN (SELECT value FROM json_each(?))')
			.bind(automationId, JSON.stringify(contactIds.slice(i, i + 500)))
			.run();
	}
}

export async function clearPendingTriggers(db: D1Database, automationId: number): Promise<number> {
	const r = await db.prepare('DELETE FROM automation_pending_triggers WHERE automation_id = ?').bind(automationId).run();
	return r.meta.changes ?? 0;
}
