// #904: Compose's Save draft for a new draft posts a random `draft_key` (made in the browser, kept
// until the page moves on to a saved draft or another one). The save that creates the draft writes
// key -> id in app_state in the same batch, so there is never a draft without its key. A second Save
// draft after an unknown outcome (the connection dropped, but the first save did reach the server)
// finds that id and is then an ordinary save of that draft, with every check one with a `draft_id`
// gets: a campaign scheduled, sent or deleted meanwhile is refused, never changed. No migration:
// app_state rows, pruned after two days. Imports nothing that sends or schedules.

export const DRAFT_KEY_PREFIX = 'compose_draft_key:';
export const DRAFT_KEY_KEEP_DAYS = 2;

/** The app_state key for the posted key (tied to the person who posts it), or null when absent or
 *  not a plain token (8 to 64 letters, digits, hyphens): the save then goes on without one. */
export function draftKeyFromForm(data: FormData, userId: number | null | undefined): string | null {
	const raw = data.get('draft_key');
	return typeof raw === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(raw) ? `${DRAFT_KEY_PREFIX}${userId ?? 0}:${raw}` : null;
}

/** The campaign a key already created, whatever became of it. Null = none yet. */
export async function draftForKey(db: D1Database, key: string): Promise<number | null> {
	const row = await db.prepare('SELECT CAST(value AS INTEGER) AS id FROM app_state WHERE key = ?').bind(key).first<{ id: number }>();
	return row?.id || null;
}

/**
 * Creates the draft and remembers its key, all or nothing. `insert` adds the row (RETURNING id); `rest`
 * writes what hangs off it (it finds the id through the key). When another save with the same key got
 * there first, the key is taken, nothing is written and `created` is false: `id` is that draft.
 */
export async function createKeyedDraft(
	db: D1Database,
	key: string,
	insert: D1PreparedStatement,
	rest: D1PreparedStatement[]
): Promise<{ id: number; created: boolean }> {
	try {
		const res = await db.batch<{ id: number }>([
			// Old keys go first, by key range (the primary key), so only this feature's rows are read.
			db
				.prepare(`DELETE FROM app_state WHERE key >= ? AND key < ? AND updated_at < datetime('now', ?)`)
				.bind(DRAFT_KEY_PREFIX, DRAFT_KEY_PREFIX.replace(':', ';'), `-${DRAFT_KEY_KEEP_DAYS} days`),
			db.prepare(`INSERT INTO app_state (key, value, updated_at) VALUES (?, NULL, datetime('now'))`).bind(key),
			insert,
			db.prepare('UPDATE app_state SET value = CAST(last_insert_rowid() AS TEXT) WHERE key = ?').bind(key),
			...rest
		]);
		return { id: res[2]!.results[0]!.id, created: true };
	} catch (e) {
		// The key is taken (or this batch did land and only its answer was lost): that is the draft.
		const id = await draftForKey(db, key);
		if (!id) throw e;
		return { id, created: false };
	}
}
