// #884: a contact's address is changed to one that opted out before (that person's contact was
// deleted, or the record belongs to someone else). The opt-out is about the address, so the contact
// is unsubscribed and whoever made the change is told. The contact's own old records don't count:
// it is subscribed after them. Only a recorded resubscribe made afterwards ends it. Sends nothing.
import { clearPending } from './pending-clear';
import { subscriptionChanged } from './subscription-trigger';

/** Shown to the person who changed the address. */
export const ADDRESS_OPTED_OUT =
	'This address was unsubscribed before, so the contact is now unsubscribed. Resubscribe them only if they agreed to get your email.';

/** Does `email` have an open opt-out that isn't this contact's own? */
export async function addressOptedOut(db: D1Database, email: string, contactId: number): Promise<boolean> {
	return !!(await db
		.prepare('SELECT 1 AS x FROM unsubscribes WHERE email = ? AND resubscribed_at IS NULL AND contact_id IS NOT ? LIMIT 1')
		.bind(email.trim().toLowerCase(), contactId)
		.first());
}

/** Unsubscribe the contact (or end its pending confirmation: that link went to the old address).
 *  No new record: the address has one. Starts no automation. Returns whether anything changed. */
export async function unsubscribeForAddress(db: D1Database, contactId: number): Promise<boolean> {
	const flipped = await db.prepare('UPDATE contacts SET subscribed = 0 WHERE id = ? AND subscribed = 1').bind(contactId).run();
	const pending = await clearPending(db, [contactId]);
	const changed = (flipped.meta.changes ?? 0) > 0;
	if (changed) await subscriptionChanged(db, [contactId], 'unsubscribed', { source: 'manual', triggers: false });
	return changed || pending > 0;
}
