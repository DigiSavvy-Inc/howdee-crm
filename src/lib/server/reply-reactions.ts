// #811: what a stored reply sets off: the engagement dirty flag, the "Contact replies" start
// trigger (#808) and the activity-wait wake (#809). Only a reply that is not automatic starts or
// wakes anything. Shared by the inbound webhook (/api/inbound) and the test tools' simulated
// reply. `failed` = the trigger call failed (the webhook leaves the reply open for a redelivery).
import { markDirty } from './engagement';
import { fireReplyTriggers } from './contact-triggers';
import { wakeActivityWaits } from './activity-wait';

export async function replyReactions(
	db: D1Database,
	reply: { contactId: number; campaignId: number | null; fromEmail: string; autoReply: boolean; now?: Date }
): Promise<{ failed: boolean }> {
	// `now`: the test tools pass their fixed clock; the inbound webhook passes nothing (real time).
	const { contactId, campaignId, fromEmail, autoReply, now } = reply;
	// Contact engagement rollup (#111/#113): a reply is a strong engagement signal — flag the
	// contact for recompute on the next heartbeat tick. Best-effort.
	try {
		await markDirty(db, [contactId]);
	} catch (e) {
		console.error('engagement markDirty failed:', e);
	}
	if (autoReply) return { failed: false };
	// #808: the "Contact replies" start trigger (best-effort inside). Only a reply that is not
	// automatic (out of office, an auto-responder) and comes from the contact's own address.
	const failed = !!(await fireReplyTriggers(db, { contactId, campaignId, fromEmail, now })).failed;
	// #809: wake this contact's passes waiting "until they do anything" for a reply (the engine
	// still checks it came from their own address). Best-effort.
	try {
		await wakeActivityWaits(db, contactId, 'replied', now ?? new Date());
	} catch (e) {
		console.error('activity wait wake failed:', e);
	}
	return { failed };
}
