// #884: "Pending confirmation" (double opt-in, #510) ends when a person is unsubscribed or
// resubscribed by any path: the flag is cleared and the open confirmation link stops working.
// Imports nothing that sends.

function sqlNow(d: Date): string {
	return d.toISOString().slice(0, 19).replace('T', ' ');
}

/** The two statements, for a caller's own batch. `idsJson` = a JSON array of contact ids. */
export function clearPendingStatements(db: D1Database, idsJson: string, now: Date = new Date()): D1PreparedStatement[] {
	return [
		db
			.prepare(
				`UPDATE subscription_confirmations SET cancelled_at = ?
				 WHERE contact_id IN (SELECT value FROM json_each(?)) AND confirmed_at IS NULL AND cancelled_at IS NULL`
			)
			.bind(sqlNow(now), idsJson),
		db.prepare(`UPDATE contacts SET confirm_pending = 0 WHERE confirm_pending = 1 AND id IN (SELECT value FROM json_each(?))`).bind(idsJson)
	];
}

/** Clear pending for these contacts (chunks of 500). Returns how many were pending. */
export async function clearPending(db: D1Database, ids: number[], now: Date = new Date()): Promise<number> {
	let n = 0;
	const clean = ids.filter((id) => Number.isInteger(id) && id > 0);
	for (let i = 0; i < clean.length; i += 500) {
		const res = await db.batch(clearPendingStatements(db, JSON.stringify(clean.slice(i, i + 500)), now));
		n += res[1].meta.changes ?? 0;
	}
	return n;
}
