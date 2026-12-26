// #891: after adding someone who is kept unsubscribed, the banner links to them: Contacts hides
// unsubscribed people (#705), so without a link they look lost. That is a new contact added
// unsubscribed and an existing one who unsubscribed before (adding never changes their status).
// At most `KEPT_LINKS_MAX` people are linked; the banner says how many more there are.

export const KEPT_LINKS_MAX = 10;

/** Of `emails`, the contacts who are unsubscribed now (someone still to confirm is not): the first
 *  `KEPT_LINKS_MAX` in the order given, and how many more. */
export async function keptUnsubscribedPeople(db: D1Database, emails: string[]): Promise<{ people: { id: number; email: string }[]; more: number }> {
	const ids = new Map<string, number>();
	for (let i = 0; i < emails.length; i += 500) {
		const rows = await db
			.prepare('SELECT id, email FROM contacts WHERE subscribed = 0 AND confirm_pending = 0 AND email IN (SELECT value FROM json_each(?))')
			.bind(JSON.stringify(emails.slice(i, i + 500)))
			.all<{ id: number; email: string }>();
		for (const r of rows.results) ids.set(r.email, r.id);
	}
	const kept = emails.flatMap((email) => (ids.has(email) ? [{ id: ids.get(email)!, email }] : []));
	return { people: kept.slice(0, KEPT_LINKS_MAX), more: Math.max(0, kept.length - KEPT_LINKS_MAX) };
}
