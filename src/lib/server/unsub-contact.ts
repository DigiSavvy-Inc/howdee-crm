// #884: the contact an unsubscribe link belongs to. The link names the address it was sent to
// (`e`) and, inside its signature, the contact (`k`). The address wins; when no contact has it any
// more (the address was changed since), the signed contact id is used, so the link still
// unsubscribes the person it was sent to. Imports nothing that sends.
import type { UnsubPayload } from './token';

export type UnsubContact = { id: number; email: string; subscribed: number; confirm_pending: number };

/** Shown when nobody could be unsubscribed (never "you are unsubscribed" then). */
export const UNSUB_NOT_DONE =
	"We couldn't unsubscribe this address just now. Please try again, or reply to the email and ask us to remove you.";

export async function unsubContact(db: D1Database, payload: UnsubPayload): Promise<UnsubContact | null> {
	const email = String(payload.e ?? '').trim().toLowerCase();
	const cols = 'SELECT id, email, subscribed, confirm_pending FROM contacts';
	if (email) {
		const byEmail = await db.prepare(`${cols} WHERE email = ?`).bind(email).first<UnsubContact>();
		if (byEmail) return byEmail;
	}
	const k = Number(payload.k);
	if (!Number.isInteger(k) || k <= 0) return null;
	return db.prepare(`${cols} WHERE id = ?`).bind(k).first<UnsubContact>();
}
