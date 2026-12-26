// #884: what a CSV import does with subscription. A new contact is subscribed only when nothing
// says otherwise: the file's Subscribed column (when mapped) must clearly say subscribed, and the
// address must have no opt-out on record (a contact who unsubscribed and was deleted). An existing
// contact keeps their status; an import never turns an opted-out contact back on.
import { isEmail } from '$lib/csv';
import { parseSubscribedCell, type SubscribedCounts } from '$lib/subscribed-cell';
import { priorOptOuts } from './prior-optout';

/** The addresses (of `emails`) that are already contacts. */
export async function existingEmails(db: D1Database, emails: string[]): Promise<Set<string>> {
	const out = new Set<string>();
	for (let i = 0; i < emails.length; i += 500) {
		const rows = await db
			.prepare('SELECT email FROM contacts WHERE email IN (SELECT value FROM json_each(?))')
			.bind(JSON.stringify(emails.slice(i, i + 500)))
			.all<{ email: string }>();
		for (const r of rows.results) out.add(r.email);
	}
	return out;
}

/** The `subscribed` value a NEW contact gets: 0 when the column doesn't clearly say yes, when the
 *  address opted out before, or when it failed the hygiene check. */
export function newContactSubscribed(cell: string | null, priorOptOut: boolean, invalid: boolean): 0 | 1 {
	if (invalid || priorOptOut) return 0;
	if (cell !== null && parseSubscribedCell(cell) !== 'yes') return 0;
	return 1;
}

/**
 * The import preview's counts over the file's distinct, valid addresses: what the Subscribed
 * column says (`unclear` = anything but a clear yes or no; all `subscribed` when no column is
 * mapped) and how many of the new addresses opted out before.
 */
export async function importSubscriptionPreview(
	db: D1Database,
	rows: Record<string, string>[],
	emailCol: string,
	subscribedCol: string
): Promise<SubscribedCounts & { mapped: boolean; newCount: number; existingCount: number }> {
	// #891: `newCount` / `existingCount` = the file's distinct valid addresses that are new to the
	// CRM / already contacts (who keep their status), so the preview can say them apart.
	const counts = { subscribed: 0, unsubscribed: 0, unclear: 0, priorOptOut: 0, mapped: !!subscribedCol, newCount: 0, existingCount: 0 };
	const seen = new Set<string>();
	for (const r of rows) {
		const email = String(r[emailCol] ?? '').trim().toLowerCase();
		if (!isEmail(email) || seen.has(email)) continue;
		seen.add(email);
		const cell = subscribedCol ? parseSubscribedCell(r[subscribedCol]) : 'yes';
		if (cell === 'yes') counts.subscribed++;
		else if (cell === 'no') counts.unsubscribed++;
		else counts.unclear++;
	}
	const all = [...seen];
	const existing = await existingEmails(db, all);
	const prior = await priorOptOuts(db, all.filter((e) => !existing.has(e)));
	counts.priorOptOut = prior.size;
	counts.existingCount = existing.size;
	counts.newCount = all.length - existing.size;
	return counts;
}
