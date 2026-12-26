// #883: every write to an existing draft (Compose's Save draft, the Data API's PATCH, the
// assistant's draft tools) goes through here, so the content, the audience and the topic change
// together, and only while the row is still a draft. Imports nothing that sends or schedules.

/**
 * Run `stmts` as one batch, all or nothing. The first statement fails the batch unless `id` is
 * still a draft, so a campaign scheduled or sent meanwhile is never changed. False = no longer a
 * draft, nothing written; any other failure throws with nothing written.
 */
export async function writeIfDraft(db: D1Database, id: number, stmts: D1PreparedStatement[]): Promise<boolean> {
	const check = db
		.prepare(`SELECT CASE WHEN EXISTS (SELECT 1 FROM campaigns WHERE id = ? AND status = 'draft') THEN 1 ELSE json('no longer a draft') END AS ok`)
		.bind(id);
	try {
		await db.batch([check, ...stmts]);
		return true;
	} catch (e) {
		const still = await db.prepare(`SELECT 1 AS ok FROM campaigns WHERE id = ? AND status = 'draft'`).bind(id).first();
		if (!still) return false;
		throw e;
	}
}

/** The same for a draft just inserted without its audience: a failed batch removes the new row, so
 *  a draft never stays behind with only part of its audience. */
export async function writeNewDraft(db: D1Database, id: number, stmts: D1PreparedStatement[]): Promise<void> {
	try {
		await db.batch(stmts);
	} catch (e) {
		await db.prepare(`DELETE FROM campaigns WHERE id = ? AND status = 'draft'`).bind(id).run();
		throw e;
	}
}
