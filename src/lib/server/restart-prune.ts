// #812: housekeeping for restart automations. A restart automation ("Every time, and restart if
// they are already in it", such as the Engagement lifecycle) ends a pass every time a contact comes
// back, so ended passes and their timelines would pile up for ever. Once a day the heartbeat
// deletes, per contact and automation, the passes a restart ended once they are older than
// RESTART_PRUNE_DAYS, always keeping the RESTART_KEEP_PASSES most recent ended passes, at most
// RESTART_PRUNE_MAX per batch and RESTART_PRUNE_BATCHES batches per day (the rest goes the next
// day). Only automations in restart mode are pruned: a pass ended by the contact page's manual
// Restart in another automation is left alone. An active pass, or a pass that ended for any other
// reason, is never touched.
//
// Before a pass goes, in the same batch (one transaction):
// - it is counted in `automation_restart_daily` (per automation and day), so the restart totals on
//   the Performance tab and in the enrollment counts stay right;
// - its accepted sends get `recipients.sent_at` from the timeline's "sent" line where it is NULL
//   (the resend limit reads the send time from the timeline otherwise, and the timeline goes);
// - sends from before passes were recorded on them (`enrollment_id` NULL, which the engine counts
//   for the contact's first pass) are pinned to that first pass, so which passes remain never
//   changes what counts as already sent.
import { sqliteUtc } from './businessdays';

export const RESTART_PRUNE_DAYS = 30;
export const RESTART_KEEP_PASSES = 5;
export const RESTART_PRUNE_MAX = 1000;
export const RESTART_PRUNE_BATCHES = 5;
const STAMP_KEY = 'restart_prune_at';
/** The last attempt: a run that threw is retried at the next tick, at most once every 10 minutes. */
const TRY_KEY = 'restart_prune_try_at';
const RETRY_MS = 10 * 60_000;
const DAY_MS = 86400_000;

/** The candidate pairs: found through the partial index `ix_enrollments_restarted` (migration
 *  0151), only in automations in restart mode. ?1 = the cutoff. Exported for the query-plan test. */
export const RESTART_CANDIDATES_SQL = `SELECT DISTINCT e.automation_id, e.contact_id
	FROM automation_enrollments e INDEXED BY ix_enrollments_restarted
	WHERE e.completed_reason = 'restarted' AND e.status = 'cancelled' AND e.ended_at < ?1
	  AND e.automation_id IN (SELECT id FROM automations WHERE reentry = 'restart')`;

/** One batch: up to `max` prunable passes deleted. */
async function pruneBatch(db: D1Database, cutoff: string, keep: number, max: number): Promise<number> {
	const rows = await db
		.prepare(
			`WITH pairs AS (${RESTART_CANDIDATES_SQL}), ranked AS (
			   SELECT e.id, e.status, e.completed_reason, e.ended_at,
			          ROW_NUMBER() OVER (PARTITION BY e.automation_id, e.contact_id ORDER BY e.ended_at DESC, e.id DESC) AS rn
			   FROM automation_enrollments e
			   JOIN pairs p ON p.automation_id = e.automation_id AND p.contact_id = e.contact_id
			   WHERE e.status != 'active' AND e.ended_at IS NOT NULL
			 )
			 SELECT id FROM ranked
			 WHERE rn > CAST(?2 AS INTEGER) AND status = 'cancelled' AND completed_reason = 'restarted' AND ended_at < ?1
			 ORDER BY ended_at, id LIMIT CAST(?3 AS INTEGER)`
		)
		.bind(cutoff, keep, max)
		.all<{ id: number }>();
	const ids = rows.results.map((r) => r.id);
	if (!ids.length) return 0;
	const json = JSON.stringify(ids);
	// The same conditions in every statement, so exactly the counted passes go.
	const only = `id IN (SELECT value FROM json_each(?)) AND status = 'cancelled' AND completed_reason = 'restarted'
	  AND automation_id IN (SELECT id FROM automations WHERE reentry = 'restart')`;
	const res = await db.batch([
		db
			.prepare(
				`INSERT INTO automation_restart_daily (automation_id, day, n)
				 SELECT automation_id, date(ended_at), COUNT(*) FROM automation_enrollments WHERE ${only}
				 GROUP BY automation_id, date(ended_at)
				 ON CONFLICT (automation_id, day) DO UPDATE SET n = n + excluded.n`
			)
			.bind(json),
		// Sends recorded without a pass (from before 0099) belong to the contact's first pass: pin
		// them to it while it still exists, for the pairs being pruned.
		db
			.prepare(
				`UPDATE recipients SET enrollment_id = (
				   SELECT MIN(p.id) FROM automation_enrollments p JOIN campaigns c ON c.id = recipients.campaign_id
				   WHERE p.automation_id = c.automation_id AND p.contact_id = recipients.contact_id)
				 WHERE enrollment_id IS NULL AND status = 'accepted'
				   AND campaign_id IN (SELECT c.id FROM campaigns c WHERE c.automation_id IN (SELECT automation_id FROM automation_enrollments WHERE ${only}))
				   AND contact_id IN (SELECT contact_id FROM automation_enrollments WHERE ${only})`
			)
			.bind(json, json),
		// The send time the resend limit needs, from the timeline that is about to go.
		db
			.prepare(
				`UPDATE recipients SET sent_at = (
				   SELECT MAX(v.at) FROM automation_enrollment_events v JOIN campaigns c ON c.id = recipients.campaign_id
				   WHERE v.enrollment_id = recipients.enrollment_id AND v.step_id = c.automation_step_id AND v.kind = 'sent')
				 WHERE sent_at IS NULL AND status = 'accepted' AND enrollment_id IN (SELECT id FROM automation_enrollments WHERE ${only})`
			)
			.bind(json),
		db.prepare(`DELETE FROM automation_enrollment_events WHERE enrollment_id IN (SELECT id FROM automation_enrollments WHERE ${only})`).bind(json),
		db.prepare(`DELETE FROM automation_branch_hits WHERE enrollment_id IN (SELECT id FROM automation_enrollments WHERE ${only})`).bind(json),
		db.prepare(`DELETE FROM automation_step_runs WHERE enrollment_id IN (SELECT id FROM automation_enrollments WHERE ${only})`).bind(json),
		db.prepare(`DELETE FROM automation_enrollments WHERE ${only}`).bind(json)
	]);
	return res[res.length - 1].meta?.changes ?? 0;
}

/**
 * The daily prune. Skipped (no reads beyond small ones) unless 24 hours have passed since the last
 * run that finished, 10 minutes since the last attempt, and some automation is in restart mode;
 * `force` runs it now (tests). The daily stamp is written only once a run finishes without
 * throwing, so a failed run is retried at a later tick.
 */
export async function pruneRestartedPasses(
	db: D1Database,
	now: Date = new Date(),
	opts: { max?: number; days?: number; keep?: number; batches?: number; force?: boolean } = {}
): Promise<{ ran: boolean; deleted: number }> {
	const stamp = (key: string) =>
		db.prepare('INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(key, now.toISOString()).run();
	if (!opts.force) {
		const rows = await db.prepare('SELECT key, value FROM app_state WHERE key IN (?, ?)').bind(STAMP_KEY, TRY_KEY).all<{ key: string; value: string | null }>();
		const at = (key: string) => {
			const v = rows.results.find((r) => r.key === key)?.value;
			const t = v ? Date.parse(v) : NaN;
			return Number.isFinite(t) && t <= now.getTime() ? t : null;
		};
		const done = at(STAMP_KEY);
		const tried = at(TRY_KEY);
		if (done !== null && now.getTime() - done < DAY_MS) return { ran: false, deleted: 0 };
		if (tried !== null && now.getTime() - tried < RETRY_MS) return { ran: false, deleted: 0 };
	}
	await stamp(TRY_KEY);
	const restart = await db.prepare("SELECT 1 FROM automations WHERE reentry = 'restart' LIMIT 1").first();
	if (!restart) {
		await stamp(STAMP_KEY);
		return { ran: true, deleted: 0 };
	}
	const max = Math.max(1, Math.min(opts.max ?? RESTART_PRUNE_MAX, RESTART_PRUNE_MAX));
	const keep = Math.max(0, Math.floor(opts.keep ?? RESTART_KEEP_PASSES));
	const cutoff = sqliteUtc(new Date(now.getTime() - (opts.days ?? RESTART_PRUNE_DAYS) * DAY_MS));
	let deleted = 0;
	for (let i = 0; i < Math.max(1, opts.batches ?? RESTART_PRUNE_BATCHES); i++) {
		const n = await pruneBatch(db, cutoff, keep, max);
		deleted += n;
		if (n < max) break;
	}
	await stamp(STAMP_KEY);
	return { ran: true, deleted };
}

/** Restarts folded into `automation_restart_daily`: for one automation, optionally a day range
 *  ('YYYY-MM-DD', inclusive). */
export async function foldedRestarts(db: D1Database, automationId: number, range: { from?: string | null; to?: string | null } = {}): Promise<number> {
	const where = ['automation_id = ?'];
	const binds: unknown[] = [automationId];
	if (range.from) {
		where.push('day >= ?');
		binds.push(range.from);
	}
	if (range.to) {
		where.push('day <= ?');
		binds.push(range.to);
	}
	const row = await db
		.prepare(`SELECT COALESCE(SUM(n), 0) AS n FROM automation_restart_daily WHERE ${where.join(' AND ')}`)
		.bind(...binds)
		.first<{ n: number }>();
	return row?.n ?? 0;
}
