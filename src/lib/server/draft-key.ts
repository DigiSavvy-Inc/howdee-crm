// #904: Compose's Save draft for a new draft posts a random `draft_key` (made in the browser, kept
// until the page moves on to a saved draft or another one). The save that creates the draft writes
// key -> id in app_state in the same batch, so there is never a draft without its key. A second Save
// draft after an unknown outcome (the connection dropped, but the first save did reach the server)
// finds that id and is then an ordinary save of that draft, with every check one with a `draft_id`
// gets: a campaign scheduled, sent or deleted meanwhile is refused, never changed. No migration:
// app_state rows, pruned after two days. Imports nothing that sends or schedules.
// #907: the page numbers its saves (`draft_try`: 1, 2, …) and the highest number written is kept with
// the id ("12:3"), so an earlier save that arrives late never overwrites a newer one.

export const DRAFT_KEY_PREFIX = 'compose_draft_key:';
export const DRAFT_KEY_KEEP_DAYS = 2;

/** The app_state key for the posted key (tied to the person who posts it), or null when absent or
 *  not a plain token (8 to 64 letters, digits, hyphens): the save then goes on without one. */
export function draftKeyFromForm(data: FormData, userId: number | null | undefined): string | null {
	const raw = data.get('draft_key');
	return typeof raw === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(raw) ? `${DRAFT_KEY_PREFIX}${userId ?? 0}:${raw}` : null;
}

/** #907: which save of this page it is; 0 = the page doesn't number them. */
export function draftTryFromForm(data: FormData): number {
	const raw = data.get('draft_try');
	return typeof raw === 'string' && /^[1-9]\d{0,5}$/.test(raw) ? Number(raw) : 0;
}

export const OLDER_SAVE_MESSAGE = 'A newer save of this draft is already stored, so this older one was not written.';

/** A newer save than `attempt` was written under this key. Binds: key, attempt. */
const NEWER_STORED = `SELECT 1 FROM app_state WHERE key = ? AND instr(value, ':') > 0 AND CAST(substr(value, instr(value, ':') + 1) AS INTEGER) > ?`;

export async function newerSaveStored(db: D1Database, key: string, attempt: number): Promise<boolean> {
	return !!(await db.prepare(NEWER_STORED).bind(key, attempt).first());
}

/** For the batch that saves draft `id`: the first statement fails it when a newer save is stored, the
 *  rest remember this one. */
export function inOrder(db: D1Database, key: string, attempt: number, id: number): D1PreparedStatement[] {
	const check = db.prepare(`SELECT CASE WHEN EXISTS (${NEWER_STORED}) THEN json('a newer save is stored') ELSE 1 END AS ok`).bind(key, attempt);
	if (!attempt) return [check];
	return [
		check,
		pruneOldKeys(db),
		db
			.prepare(
				`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, datetime('now'))
				 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
			)
			.bind(key, `${id}:${attempt}`)
	];
}

/** Old keys go, by key range (the primary key), so only this feature's rows are read. */
function pruneOldKeys(db: D1Database): D1PreparedStatement {
	return db
		.prepare(`DELETE FROM app_state WHERE key >= ? AND key < ? AND updated_at < datetime('now', ?)`)
		.bind(DRAFT_KEY_PREFIX, DRAFT_KEY_PREFIX.replace(':', ';'), `-${DRAFT_KEY_KEEP_DAYS} days`);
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
	rest: D1PreparedStatement[],
	attempt = 0
): Promise<{ id: number; created: boolean }> {
	try {
		const res = await db.batch<{ id: number }>([
			pruneOldKeys(db),
			db.prepare(`INSERT INTO app_state (key, value, updated_at) VALUES (?, NULL, datetime('now'))`).bind(key),
			insert,
			db.prepare('UPDATE app_state SET value = CAST(last_insert_rowid() AS TEXT) || ? WHERE key = ?').bind(attempt ? `:${attempt}` : '', key),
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
