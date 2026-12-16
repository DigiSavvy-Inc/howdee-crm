// #811: what happens once a site event is accepted: the row, the site's last-event stamp, the
// engagement dirty flag and, for a page view, the "Visits a page" / "Visits the site often" start
// triggers and the activity-wait wake. Shared by the tracking beacon (/api/track) and the test
// tools' simulated visit, so both react exactly the same way.
import { markDirty } from './engagement';
import { fireSiteVisitTriggers } from './site-trigger';
import { fireSiteActivityTriggers } from './site-activity-trigger';
import { wakeActivityWaitsSettled } from './activity-wait';
import type { TrackInput } from './site-tracking';

export async function storeSiteEvent(
	db: D1Database,
	ev: { siteId: number; contactId: number; input: TrackInput; country: string | null; at: string; receivedAt?: string }
): Promise<void> {
	const { siteId, contactId, input, country, at } = ev;
	await db.batch([
		db
			.prepare(
				`INSERT INTO site_events (site_id, contact_id, kind, name, path, title, referrer_host, utm, props, country, occurred_at, received_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`
			)
			// #811: `receivedAt` only from the test tools (their clock); a real beacon = the database's.
			.bind(siteId, contactId, input.kind, input.name, input.path, input.title, input.referrer_host, input.utm, input.props, country, at, ev.receivedAt ?? null),
		db.prepare(`UPDATE tracking_sites SET last_event_at = datetime('now') WHERE id = ?`).bind(siteId)
	]);

	try {
		await markDirty(db, [contactId]);
	} catch (e) {
		console.error('site tracking markDirty failed:', e);
	}
	// #154: "Visits a page" automation triggers — best-effort, never fails the beacon.
	if (input.kind === 'pageview') {
		try {
			await fireSiteVisitTriggers(db, { siteId, contactId, path: input.path });
		} catch (e) {
			console.error('site_visit trigger failed:', e);
		}
		// #434: "Visits the site often" — counts include this (already stored) pageview.
		try {
			await fireSiteActivityTriggers(db, { siteId, contactId, path: input.path });
		} catch (e) {
			console.error('site_activity trigger failed:', e);
		}
		// #809: wake this contact's passes waiting for any activity, once the visit has settled
		// (a security scanner's click next to it is recognised first).
		try {
			await wakeActivityWaitsSettled(db, contactId, 'visited');
		} catch (e) {
			console.error('activity wait wake failed:', e);
		}
	}
}
