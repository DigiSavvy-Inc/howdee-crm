// #808: the click settle time (Settings → Automations): how long a real click waits before the
// click triggers and tag on click with "Count only real people" act on it, so a security
// scanner's burst can be recognised first (#518). Stored in app_state; default 2 minutes.
import { CLICK_SETTLE_DEFAULT_MINUTES, cleanSettleMinutes } from '$lib/engagement-trigger';

export const CLICK_SETTLE_KEY = 'automation_click_settle_minutes';

export async function getClickSettleMinutes(db: D1Database): Promise<number> {
	try {
		const row = await db.prepare('SELECT value FROM app_state WHERE key = ?').bind(CLICK_SETTLE_KEY).first<{ value: string }>();
		return row ? (cleanSettleMinutes(row.value) ?? CLICK_SETTLE_DEFAULT_MINUTES) : CLICK_SETTLE_DEFAULT_MINUTES;
	} catch {
		return CLICK_SETTLE_DEFAULT_MINUTES;
	}
}

/** Stores a value `cleanSettleMinutes` accepts; anything else is refused (false). */
export async function setClickSettleMinutes(db: D1Database, minutes: number): Promise<boolean> {
	if (cleanSettleMinutes(minutes) === null) return false;
	await db
		.prepare("INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')")
		.bind(CLICK_SETTLE_KEY, String(minutes))
		.run();
	return true;
}
