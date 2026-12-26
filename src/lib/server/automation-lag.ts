// #887: is the automation engine falling behind? The Dashboard warns when the oldest due pass of
// an active automation is more than LAG_WARN_MINUTES late. A paused automation's passes are not
// due, so they never count, and after a resume they count as late only from the resume on (they
// were not running late, they were paused). Read-only.

export const LAG_WARN_MINUTES = 15;

export type AutomationLag = {
	/** Due passes of active automations more than LAG_WARN_MINUTES late. */
	late: number;
	/** How many whole minutes the oldest of them is late (null when none is). */
	oldestMinutes: number | null;
};

export async function automationLag(db: D1Database, now: Date = new Date()): Promise<AutomationLag> {
	const cutoff = new Date(now.getTime() - LAG_WARN_MINUTES * 60_000).toISOString().slice(0, 19).replace('T', ' ');
	const row = await db
		.prepare(
			`WITH live AS (
			   SELECT a.id, COALESCE((SELECT MAX(h.at) FROM automation_status_history h WHERE h.automation_id = a.id AND h.to_status = 'active'), '') AS since
			   FROM automations a WHERE a.status = 'active')
			 SELECT COUNT(*) AS late, MIN(MAX(e.next_run_at, live.since)) AS oldest
			 FROM automation_enrollments e JOIN live ON live.id = e.automation_id
			 WHERE e.status = 'active' AND e.next_run_at IS NOT NULL AND e.next_run_at < ?1 AND live.since < ?1`
		)
		.bind(cutoff)
		.first<{ late: number; oldest: string | null }>();
	const late = row?.late ?? 0;
	if (!late || !row?.oldest) return { late: 0, oldestMinutes: null };
	const t = Date.parse(`${row.oldest.replace(' ', 'T')}Z`);
	return { late, oldestMinutes: Number.isFinite(t) ? Math.max(LAG_WARN_MINUTES, Math.floor((now.getTime() - t) / 60_000)) : null };
}

/** The notice's words, e.g. "3 automation steps are running late. The oldest was due 22 minutes ago." */
export function lagText(lag: AutomationLag): string {
	const steps = lag.late === 1 ? '1 automation step is running late.' : `${lag.late} automation steps are running late.`;
	if (lag.oldestMinutes === null) return steps;
	const m = lag.oldestMinutes;
	const ago = m >= 120 ? `${Math.floor(m / 60)} hours ago` : m >= 60 ? '1 hour ago' : `${m} minutes ago`;
	return `${steps} The oldest was due ${ago}.`;
}
