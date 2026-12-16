// #809: "Wait until they do anything" — the activity wait's reads and its prompt wake. No engine,
// send or enroll imports: the mail webhook, the site tracker, form submissions (and their double
// opt-in confirmation) and the inbound reply route call `wakeActivityWaits`, and the engine calls
// `activityWaitCheck`.
//
// What counts (the same "count only real people" rules as the #808 start triggers):
//   opened  — an open of any of our emails that isn't an auto-open (proxyOpenSql)
//   clicked — a `click` event (scanner clicks and unsubscribe-link clicks are other types) that
//             is at least the click settle time old, so a scanner burst is recognised first
//   visited — a page view at least the click settle time old (by the server's receive time, never
//             the visitor's clock), unless a click of the contact within 2 minutes before or after
//             it was judged a security scanner
//   form    — a hosted form submission that added or updated the contact
//   replied — a reply from the contact's own address that isn't an automatic reply
// Only what happened strictly after the wait started and no later than its deadline counts, so a
// late tick never counts activity after the time limit. Nothing a step writes (tags, fields,
// pipeline, scores) is read, so changes the automation made never count.

import { sqliteUtc } from './businessdays';
import { proxyOpenSql } from './engagement';
import { getClickSettleMinutes } from './click-settle';
import { CONTACT_SUBMISSION_STATUSES, submissionAfterSql } from './form-reads';
import { WAIT_ACTIVITIES, type WaitActivity, type WaitSpec } from '$lib/automation-flow';

/** The scanner-visit window, the same as `SCANNER_VISIT_WINDOW_MINUTES` in site-trigger.ts
 *  (kept apart so this module stays free of the engine; a test pins them together). */
export const ACTIVITY_SCANNER_WINDOW_MINUTES = 2;

/** Activities that must first be as old as the click settle time. */
const SETTLED: readonly WaitActivity[] = ['clicked', 'visited'];

function activityStatement(db: D1Database, a: WaitActivity, contactId: number, since: string, until: string, settledUntil: string): D1PreparedStatement {
	switch (a) {
		case 'opened':
			return db
				.prepare(`SELECT 1 AS hit FROM events ev WHERE ev.contact_id = ? AND ev.type = 'open' AND ev.recorded_at > ? AND ev.recorded_at <= ? AND NOT ${proxyOpenSql('ev')} LIMIT 1`)
				.bind(contactId, since, until);
		case 'clicked':
			return db
				.prepare(`SELECT 1 AS hit FROM events ev WHERE ev.contact_id = ? AND ev.type = 'click' AND ev.recorded_at > ? AND ev.recorded_at <= ? LIMIT 1`)
				.bind(contactId, since, settledUntil);
		case 'visited':
			return db
				.prepare(
					`SELECT 1 AS hit FROM site_events se WHERE se.contact_id = ? AND se.kind = 'pageview' AND se.received_at > ? AND se.received_at <= ?
					   AND NOT EXISTS (SELECT 1 FROM events x WHERE x.contact_id = se.contact_id AND x.type = 'scanner_click'
					             AND x.recorded_at >= datetime(se.received_at, ?) AND x.recorded_at <= datetime(se.received_at, ?))
					 LIMIT 1`
				)
				.bind(contactId, since, settledUntil, `-${ACTIVITY_SCANNER_WINDOW_MINUTES} minutes`, `+${ACTIVITY_SCANNER_WINDOW_MINUTES} minutes`);
		case 'form': {
			// A double opt-in submission counts when it was confirmed (submissionAfterSql).
			const after = submissionAfterSql('fs', since, until);
			return db
				.prepare(`SELECT 1 AS hit FROM form_submissions fs WHERE fs.contact_id = ? AND fs.status IN ${CONTACT_SUBMISSION_STATUSES} AND ${after.sql} LIMIT 1`)
				.bind(contactId, ...after.binds);
		}
		case 'replied':
			return db
				.prepare(
					`SELECT 1 AS hit FROM replies rp JOIN contacts c ON c.id = rp.contact_id
					 WHERE rp.contact_id = ? AND lower(trim(rp.from_email)) = lower(trim(c.email)) AND COALESCE(rp.auto_reply, 0) = 0
					   AND rp.received_at > ? AND rp.received_at <= ? LIMIT 1`
				)
				.bind(contactId, since, until);
	}
}

/**
 * Has the contact done any of the wait's activities after `since` (the wait's start) and no later
 * than `deadline` (its end)? A click or page view only counts once it is the click settle time old.
 * `recheckAt` = when the oldest click or page view that is still inside its settle time (and came
 * before the deadline) will have settled; the engine parks the pass until then, even past the
 * deadline, so a real click just before the end is never sent down "Did nothing". Else null.
 */
export async function activityWaitCheck(
	db: D1Database,
	w: WaitSpec,
	contactId: number,
	since: string,
	now: Date,
	deadline: Date,
	settleMinutes?: number
): Promise<{ did: WaitActivity | null; recheckAt: Date | null }> {
	const list = w.activities ?? [];
	if (!list.length) return { did: null, recheckAt: null };
	const needsSettle = list.some((a) => SETTLED.includes(a));
	const settle = needsSettle ? (settleMinutes ?? (await getClickSettleMinutes(db))) : 0;
	const until = sqliteUtc(new Date(Math.min(now.getTime(), deadline.getTime())));
	const settledBefore = sqliteUtc(new Date(now.getTime() - settle * 60_000));
	const settledUntil = settledBefore < until ? settledBefore : until;
	const res = await db.batch<{ hit: number }>(list.map((a) => activityStatement(db, a, contactId, since, until, settledUntil)));
	const did = list.find((_, i) => res[i].results.length > 0) ?? null;
	if (did || !needsSettle || settle <= 0) return { did, recheckAt: null };
	// Unsettled clicks / page views after the wait started and no later than its deadline.
	const from = settledBefore > since ? settledBefore : since;
	const parts: string[] = [];
	const binds: unknown[] = [];
	if (list.includes('clicked')) {
		parts.push(`SELECT MIN(recorded_at) AS at FROM events WHERE contact_id = ? AND type = 'click' AND recorded_at > ? AND recorded_at <= ?`);
		binds.push(contactId, from, until);
	}
	if (list.includes('visited')) {
		parts.push(`SELECT MIN(received_at) AS at FROM site_events WHERE contact_id = ? AND kind = 'pageview' AND received_at > ? AND received_at <= ?`);
		binds.push(contactId, from, until);
	}
	const pending = await db
		.prepare(`SELECT MIN(at) AS at FROM (${parts.join(' UNION ALL ')})`)
		.bind(...binds)
		.first<{ at: string | null }>();
	const at = pending?.at ? Date.parse(`${pending.at.replace(' ', 'T')}Z`) + settle * 60_000 : NaN;
	return { did: null, recheckAt: Number.isFinite(at) ? new Date(at) : null };
}

/**
 * The wake's statement. The contact index is forced (`INDEXED BY`): without planner statistics
 * SQLite would pick the due index and read every waiting pass for each event. The step check is a
 * correlated lookup of the pass's own `current_step_id`, not a scan of every step.
 */
export const WAKE_SQL = `UPDATE automation_enrollments INDEXED BY idx_enrollments_contact SET next_run_at = ?
 WHERE contact_id = ? AND status = 'active' AND claimed_until IS NULL AND wait_started_at IS NOT NULL
   AND next_run_at > ?
   AND EXISTS (
     SELECT 1 FROM automation_steps s
     WHERE s.id = automation_enrollments.current_step_id AND s.type = 'wait' AND json_valid(s.wait_config)
       AND json_extract(s.wait_config, '$.mode') = 'activity'
       AND EXISTS (SELECT 1 FROM json_each(s.wait_config, '$.activities') j WHERE j.value = ?))`;

/**
 * The prompt wake: a counted event was just recorded for this contact, so every pass of theirs
 * parked in an activity wait that counts `activity` comes due at `at` (default now; a click or a
 * page view passes now + the click settle time). Only passes that already started waiting, aren't
 * being worked on right now (`claimed_until` NULL) and aren't due sooner. Best-effort for the
 * callers: they catch. The engine still decides: an event that doesn't count (an auto-open, a
 * scanner) just parks the pass again. Returns how many passes were woken; an activity no wait can
 * count runs no query.
 */
export async function wakeActivityWaits(db: D1Database, contactId: number, activity: WaitActivity, at: Date = new Date()): Promise<number> {
	if (!(WAIT_ACTIVITIES as readonly string[]).includes(activity) || !contactId) return 0;
	const when = sqliteUtc(at);
	const res = await db.prepare(WAKE_SQL).bind(when, contactId, when, activity).run();
	return res.meta?.changes ?? 0;
}

/** `wakeActivityWaits` for a click or a page view: due once it has settled. */
export async function wakeActivityWaitsSettled(db: D1Database, contactId: number, activity: 'clicked' | 'visited', now: Date = new Date()): Promise<number> {
	const settle = await getClickSettleMinutes(db);
	return await wakeActivityWaits(db, contactId, activity, new Date(now.getTime() + settle * 60_000));
}

/** `wakeActivityWaits` for a click: due once the click has settled. */
export async function wakeActivityWaitsForClick(db: D1Database, contactId: number, now: Date = new Date()): Promise<number> {
	return await wakeActivityWaitsSettled(db, contactId, 'clicked', now);
}
