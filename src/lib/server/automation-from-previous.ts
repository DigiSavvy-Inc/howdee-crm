// #888: the automation Performance tab's "From previous", read-only. For each step with a step
// before it (`predecessors` in automation-flow.ts): of the passes that reached the step before in
// the date range, how many went on to reach this step (at or after reaching the step before, at
// any time). Both sides are the same passes, so the share never mixes two groups of contacts.
// Reads the appended timeline (`automation_enrollment_events`, kinds 'enrolled' / 'reached').

export type FromPrevious = { base: number; went: number };

/** `range`: UTC days 'YYYY-MM-DD', either end open. Keys of the result are step ids. */
export async function fromPreviousStats(
	db: D1Database,
	automationId: number,
	predecessors: Map<number, number>,
	range: { from?: string | null; to?: string | null } = {}
): Promise<Record<string, FromPrevious>> {
	const pairs = [...predecessors].map(([step, prev]) => ({ s: step, p: prev }));
	if (!pairs.length) return {};
	const since = range.from ? `${range.from} 00:00:00` : null;
	const until = range.to ? `${range.to} 23:59:59` : null;
	// The pairs are one JSON value (json_each), so any number of steps binds four variables.
	const rows = await db
		.prepare(
			`SELECT json_extract(j.value, '$.s') AS step_id,
			        COUNT(DISTINCT p.enrollment_id) AS base,
			        COUNT(DISTINCT CASE WHEN EXISTS (
			          SELECT 1 FROM automation_enrollment_events q
			          WHERE q.enrollment_id = p.enrollment_id AND q.step_id = json_extract(j.value, '$.s')
			            AND q.kind IN ('enrolled', 'reached') AND q.at >= p.at
			        ) THEN p.enrollment_id END) AS went
			 FROM json_each(?2) j
			 LEFT JOIN automation_enrollment_events p
			   ON p.automation_id = ?1 AND p.step_id = json_extract(j.value, '$.p') AND p.kind IN ('enrolled', 'reached')
			  AND (?3 IS NULL OR p.at >= ?3) AND (?4 IS NULL OR p.at <= ?4)
			 GROUP BY j.key`
		)
		.bind(automationId, JSON.stringify(pairs), since, until)
		.all<{ step_id: number; base: number; went: number }>();
	const out: Record<string, FromPrevious> = {};
	for (const r of rows.results ?? []) out[String(r.step_id)] = { base: Number(r.base) || 0, went: Number(r.went) || 0 };
	return out;
}
