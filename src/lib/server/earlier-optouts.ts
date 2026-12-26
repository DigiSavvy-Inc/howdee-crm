// #884: subscribed contacts whose address opted out before an earlier delete, with no recorded
// resubscribe since. Before the consent rules, adding a deleted address again subscribed it, so
// some of these people never agreed; others came back on purpose. The app can't tell them apart:
// this only shows them (the notice on Contacts, the list behind it). Reads and one app_state row;
// it changes no contact and sends nothing.
//
// Cost: `idx_unsubscribes_open_kept` holds only the open records of deleted contacts, at most
// SCAN_CAP of them are read, and each is one lookup by the unique contact address.

/** Most records one read looks at (an install with more says "at least"). */
export const SCAN_CAP = 10_000;
export const LIST_CAP = 500;
const DISMISS_KEY = 'earlier_optouts_dismissed';

const KEPT = 'FROM unsubscribes INDEXED BY idx_unsubscribes_open_kept WHERE contact_id IS NULL AND resubscribed_at IS NULL';
const fromWhere = (cols: string, cap: number) => `FROM (SELECT ${cols} ${KEPT} LIMIT ${cap}) u
	 CROSS JOIN contacts c ON c.email = u.email
	 WHERE c.subscribed = 1 AND c.archived_at IS NULL AND u.created_at <= c.created_at`;

/** The count's SQL (exported for the query-plan test). `scanned` = records read: at the cap there
 *  may be more people than `n`. */
export const earlierOptOutCountSql = (cap = SCAN_CAP) =>
	`SELECT COUNT(DISTINCT c.id) AS n, (SELECT COUNT(*) FROM (SELECT 1 ${KEPT} LIMIT ${cap})) AS scanned ${fromWhere('email, created_at', cap)}`;

export type EarlierOptOut = { id: number; email: string; name: string | null; opted_out_at: string; reason: string | null; added_at: string };

/** The notice's count: null when it was dismissed, when there is nobody, or when it can't be read
 *  (a notice never breaks the Contacts page). */
export async function earlierOptOutNotice(db: D1Database, cap = SCAN_CAP): Promise<{ count: number; atLeast: boolean } | null> {
	try {
		if (await db.prepare('SELECT 1 AS x FROM app_state WHERE key = ?').bind(DISMISS_KEY).first()) return null;
		const r = await db.prepare(earlierOptOutCountSql(cap)).first<{ n: number; scanned: number }>();
		return r?.n ? { count: r.n, atLeast: r.scanned >= cap } : null;
	} catch (e) {
		console.error('earlier opt-outs notice failed:', e instanceof Error ? e.message : e);
		return null;
	}
}

/** The people behind the notice, latest opt-out first (one row each, with that latest record). */
export async function earlierOptOuts(db: D1Database): Promise<{ rows: EarlierOptOut[]; more: boolean }> {
	const res = await db
		.prepare(
			`SELECT c.id, c.email, COALESCE(NULLIF(c.name, ''), NULLIF(TRIM(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, '')), '')) AS name,
			        MAX(u.created_at) AS opted_out_at, u.reason, c.created_at AS added_at
			 ${fromWhere('email, created_at, reason', SCAN_CAP)} GROUP BY c.id ORDER BY opted_out_at DESC, c.id DESC LIMIT ${LIST_CAP + 1}`
		)
		.all<EarlierOptOut>();
	return { rows: res.results.slice(0, LIST_CAP), more: res.results.length > LIST_CAP };
}

/** Hide the notice for everyone (the list stays at its address). */
export async function dismissEarlierOptOuts(db: D1Database, userId: number | null): Promise<void> {
	await db
		.prepare(
			`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, datetime('now'))
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
		)
		.bind(DISMISS_KEY, JSON.stringify({ by: userId }))
		.run();
}
