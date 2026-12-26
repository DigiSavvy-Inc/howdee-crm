// #884: "this address opted out before". An unsubscribe record (table `unsubscribes`) is kept when
// its contact is deleted; when the same address is created again, every create path reads these
// records first and creates the contact unsubscribed when the address still has an opt-out (a row
// no later resubscribe superseded: `resubscribed_at` NULL). Imports nothing that sends.

function isMissingColumn(e: unknown): boolean {
	return /no such column/i.test(e instanceof Error ? e.message : String(e));
}

// Every writer stores `unsubscribes.email` lowercased and trimmed (0161 brought older rows in
// line), so the bare column is compared and idx_unsubscribes_email is used.
const WITH_COLUMN = `SELECT DISTINCT u.email AS email FROM unsubscribes u
	 WHERE u.email IN (SELECT value FROM json_each(?)) AND u.resubscribed_at IS NULL`;
// Before migration 0161: every record counts (when unclear, no mail).
const WITHOUT_COLUMN = `SELECT DISTINCT LOWER(TRIM(u.email)) AS email FROM unsubscribes u
	 WHERE LOWER(TRIM(u.email)) IN (SELECT value FROM json_each(?))`;

/** The addresses (of `emails`, lowercased) that still have an opt-out on record. */
export async function priorOptOuts(db: D1Database, emails: string[]): Promise<Set<string>> {
	const out = new Set<string>();
	const clean = [...new Set(emails.map((e) => String(e ?? '').trim().toLowerCase()).filter(Boolean))];
	for (let i = 0; i < clean.length; i += 500) {
		const part = JSON.stringify(clean.slice(i, i + 500));
		let rows: { email: string }[];
		try {
			rows = (await db.prepare(WITH_COLUMN).bind(part).all<{ email: string }>()).results;
		} catch (e) {
			if (!isMissingColumn(e)) throw e;
			rows = (await db.prepare(WITHOUT_COLUMN).bind(part).all<{ email: string }>()).results;
		}
		for (const r of rows) out.add(r.email);
	}
	return out;
}

/** One address: true when it still has an opt-out on record. */
export async function hasPriorOptOut(db: D1Database, email: string): Promise<boolean> {
	return (await priorOptOuts(db, [email])).has(email.trim().toLowerCase());
}

/** Supersede these records only (undoing the action that wrote them). */
export async function markRecordsResubscribed(db: D1Database, recordIds: number[]): Promise<void> {
	if (!recordIds.length) return;
	await db
		.prepare(`UPDATE unsubscribes SET resubscribed_at = datetime('now') WHERE resubscribed_at IS NULL AND id IN (SELECT value FROM json_each(?))`)
		.bind(JSON.stringify(recordIds))
		.run();
}

/**
 * A recorded resubscribe (the person's own, an operator's, the API's): every open opt-out of these
 * contacts, and of their addresses, is superseded. Call it after `subscribed` is set to 1.
 */
export async function markResubscribed(db: D1Database, ids: number[]): Promise<void> {
	for (let i = 0; i < ids.length; i += 500) {
		const json = JSON.stringify(ids.slice(i, i + 500));
		await db
			.prepare(
				`UPDATE unsubscribes SET resubscribed_at = datetime('now')
				 WHERE resubscribed_at IS NULL
				   AND (contact_id IN (SELECT value FROM json_each(?))
				        OR email IN (SELECT LOWER(TRIM(email)) FROM contacts WHERE id IN (SELECT value FROM json_each(?))))`
			)
			.bind(json, json)
			.run();
	}
}

/** `unsubscribes.reason` of the record written when an unsubscribed contact is deleted. It only
 *  keeps the opt-out; nobody unsubscribed at that moment, so no report or rate counts it. */
export const KEPT_OPTOUT_REASON = 'opt-out kept when the contact was deleted';

/** SQL: this unsubscribe record is a real unsubscribe (not the record kept by a delete). */
export const realUnsubscribeSql = (alias = 'u') => `COALESCE(${alias}.reason, '') != '${KEPT_OPTOUT_REASON}'`;

/**
 * For `deleteContactsByIds`, run before `contact_id` is cleared and the contacts go.
 * `idsJson` = a JSON array of contact ids.
 * 1. A contact subscribed now resubscribed after its own records, so they are superseded and the
 *    address isn't held back later. A record that isn't the contact's own stays open: nothing says
 *    the person agreed since.
 * 2. A contact unsubscribed now whose current address has no open record gets one: its opt-out
 *    never had a record, or the record names an older address. A contact waiting on a confirmation
 *    gets one only when it has an opt-out of its own.
 */
export function optOutOnDeleteStatements(db: D1Database, idsJson: string): D1PreparedStatement[] {
	return [
		db
			.prepare(
				`UPDATE unsubscribes SET resubscribed_at = datetime('now')
				 WHERE resubscribed_at IS NULL AND id IN (
				   SELECT u.id FROM contacts c JOIN unsubscribes u ON u.contact_id = c.id
				   WHERE c.subscribed = 1 AND c.id IN (SELECT value FROM json_each(?))
				 )`
			)
			.bind(idsJson),
		db
			.prepare(
				`INSERT INTO unsubscribes (contact_id, campaign_id, email, reason, detail)
				 SELECT NULL, NULL, LOWER(TRIM(c.email)), ?, NULL FROM contacts c
				 WHERE c.subscribed = 0 AND c.id IN (SELECT value FROM json_each(?))
				   AND (c.confirm_pending = 0
				        OR EXISTS (SELECT 1 FROM unsubscribes o WHERE o.contact_id = c.id AND o.resubscribed_at IS NULL))
				   AND NOT EXISTS (SELECT 1 FROM unsubscribes u WHERE u.email = LOWER(TRIM(c.email)) AND u.resubscribed_at IS NULL)`
			)
			.bind(KEPT_OPTOUT_REASON, idsJson)
	];
}
