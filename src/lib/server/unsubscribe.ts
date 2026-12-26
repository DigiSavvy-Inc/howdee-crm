// Shared "unsubscribe from everything" effect: the /unsubscribe page's ?/unsubscribeAll
// action and the RFC 8058 one-click endpoint (#264) both land here.
import { asMailProvider, type MailSource } from './mail';
import type { UnsubPayload } from './token';
import { subscriptionChanged } from './subscription-trigger';
import type { SubscriptionSource } from '$lib/subscription-trigger';
import { unsubContact } from './unsub-contact';
import { clearPending } from './pending-clear';

export async function unsubscribeAll(
	db: D1Database,
	/** #700: the sending provider, or a Postmark credential bundle. */
	postmark: MailSource,
	payload: UnsubPayload,
	reason: string | null,
	detail: string | null,
	// #444: `source` for the "Subscription changes" trigger — `link` (the page / one-click) or
	// `preference_center` (a preference-page save with every topic unticked).
	opts: { onlyOnce?: boolean; source?: SubscriptionSource } = {}
): Promise<{ recorded: boolean; unsubscribed: boolean }> {
	const email = payload.e.trim().toLowerCase();

	// #884: the contact the link was sent to — the address in the link, else (the address was
	// changed since) the contact inside the signed token. Pending confirmation ends too.
	const target = await unsubContact(db, payload);
	const changed = target
		? await db.prepare('UPDATE contacts SET subscribed = 0 WHERE id = ? AND subscribed = 1 RETURNING id').bind(target.id).all<{ id: number }>()
		: { results: [] as { id: number }[] };
	if (target) await clearPending(db, [target.id]);
	// Only a contact that was subscribed fires (a repeat click changes nothing). Best-effort.
	const fire = () => subscriptionChanged(db, changed.results.map((r) => r.id), 'unsubscribed', { source: opts.source ?? 'link' });
	// True only when nobody is left to mail: no contact at all, or the contact is unsubscribed now.
	const isDone = async () =>
		!target || (await db.prepare('SELECT subscribed FROM contacts WHERE id = ?').bind(target.id).first<{ subscribed: number }>())?.subscribed !== 1;

	// One-click POSTs can be retried by the mailbox provider: one row per email + campaign + reason.
	// #884: a record a resubscribe superseded doesn't count; this is a new opt-out.
	if (opts.onlyOnce) {
		const seen = await db
			.prepare('SELECT 1 FROM unsubscribes WHERE email = ? AND campaign_id IS ? AND reason IS ? AND resubscribed_at IS NULL LIMIT 1')
			.bind(email, payload.c, reason)
			.first();
		if (seen) {
			await fire();
			return { recorded: false, unsubscribed: await isDone() };
		}
	}

	// A token can outlive its contact or campaign row; NULL the reference instead of tripping the FK.
	await db
		.prepare(
			`INSERT INTO unsubscribes (contact_id, campaign_id, email, reason, detail)
			 VALUES ((SELECT id FROM contacts WHERE id = ?), (SELECT id FROM campaigns WHERE id = ?), ?, ?, ?)`
		)
		.bind(target?.id ?? payload.k, payload.c, email, reason, detail)
		.run();

	// Best-effort: also suppress on the provider's list (Postmark: the broadcast stream).
	try {
		const mail = asMailProvider(postmark);
		if (mail?.suppressions && mail.streams.broadcast) {
			await mail.suppressions.add(email, 'unsubscribe');
			// #884: the contact's current address too, when it changed since the email was sent.
			const current = target?.email?.trim().toLowerCase();
			if (current && current !== email) await mail.suppressions.add(current, 'unsubscribe');
		}
	} catch {
		/* don't fail the unsubscribe if Postmark sync errors */
	}
	await fire();
	return { recorded: true, unsubscribed: await isDone() };
}
