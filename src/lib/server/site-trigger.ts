// #154: the "Visits a page" (`site_visit`) automation trigger, evaluated at ingest time by
// /api/track. Separate from ./site-activity because it enrolls through the engine
// (./automations imports site-activity for the `visited` Condition — avoids an import cycle).

import { DEFAULT_COOLDOWN_HOURS, pathMatches, siteVisitRealPeople } from '$lib/site-trigger';
import { enroll } from './automations';
import { sqlTime } from './site-tracking';
import { recordPendingTriggers } from './automation-flow';

export type SiteVisitSummary = { matched: number; enrolled: number; cooling: number };

/** #808: how long after a security scanner fetched a contact's email links a page view may be
 *  that scanner's (a "Count only real people" visit trigger skips it). */
export const SCANNER_VISIT_WINDOW_MINUTES = 2;

/** #808: true when the contact had a scanner click (#518) in the last few minutes and no real
 *  click: the page view is most likely the scanner opening the link, not the person. */
export async function scannerVisit(db: D1Database, contactId: number, now: Date): Promise<boolean> {
	const since = sqlTime(now.getTime() - SCANNER_VISIT_WINDOW_MINUTES * 60_000);
	const r = await db
		.prepare(
			`SELECT SUM(type = 'scanner_click') AS scanner, SUM(type = 'click') AS real FROM events
			 WHERE contact_id = ? AND type IN ('scanner_click', 'click') AND recorded_at >= ?`
		)
		.bind(contactId, since)
		.first<{ scanner: number | null; real: number | null }>();
	return (r?.scanner ?? 0) > 0 && (r?.real ?? 0) === 0;
}


type TriggerRow = {
	id: number;
	trigger_id: number;
	status: string;
	trigger_path_op: string | null;
	trigger_path: string | null;
	trigger_cooldown_hours: number | null;
	trigger_config: string | null;
	last_fired: string | null;
};

/**
 * A stored pageview → enroll the contact into every ACTIVE `site_visit` automation whose
 * site (NULL = any) and path pattern match. Per (trigger, contact) cooldown (#805:
 * `trigger_site_fires`, so another trigger on the same automation keeps its own): if the
 * trigger enrolled this contact less than `trigger_cooldown_hours` ago (default 24), skip —
 * so a refresh or a second matching page doesn't re-trigger. `enroll()` applies the rest
 * (unsubscribed skipped, one active pass, the automation's re-entry policy). The cooldown
 * clock only starts when a pass was actually created.
 */
export async function fireSiteVisitTriggers(
	db: D1Database,
	ev: { siteId: number; contactId: number; path: string | null },
	now: Date = new Date()
): Promise<SiteVisitSummary> {
	const summary: SiteVisitSummary = { matched: 0, enrolled: 0, cooling: 0 };
	const autos = await db
		.prepare(
			`SELECT a.id, t.id AS trigger_id, a.status, t.trigger_path_op, t.trigger_path, t.trigger_cooldown_hours, t.trigger_config, f.fired_at AS last_fired
			 FROM automation_triggers t
			 JOIN automations a ON a.id = t.automation_id
			 LEFT JOIN trigger_site_fires f ON f.trigger_id = t.id AND f.contact_id = ?
			 WHERE a.status IN ('active', 'paused') AND t.trigger_type = 'site_visit'
			   AND (t.trigger_site_id IS NULL OR t.trigger_site_id = ?)
			 ORDER BY a.id, t.position, t.id`
		)
		.bind(ev.contactId, ev.siteId)
		.all<TriggerRow>();

	let scanner: boolean | null = null;
	for (const a of autos.results) {
		// #808: 'any' = every page; other ops need a path.
		if (a.trigger_path_op !== 'any' && (!a.trigger_path || !pathMatches(ev.path, a.trigger_path_op ?? 'contains', a.trigger_path))) continue;
		if (siteVisitRealPeople(a.trigger_config)) {
			scanner ??= await scannerVisit(db, ev.contactId, now);
			if (scanner) continue;
		}
		// #887: the cooldown applies to a paused automation too (a visit inside it is not recorded).
		const hours = a.trigger_cooldown_hours ?? DEFAULT_COOLDOWN_HOURS;
		let cooling = false;
		if (a.last_fired && hours > 0) {
			const last = Date.parse(a.last_fired.replace(' ', 'T') + 'Z');
			cooling = Number.isFinite(last) && now.getTime() - last < hours * 3_600_000;
		}
		// #397: a paused automation records the trigger (offered on resume), never enrolls.
		if (a.status === 'paused') {
			if (!cooling) await recordPendingTriggers(db, a.id, [ev.contactId], 'site_visit', a.trigger_id);
			continue;
		}
		summary.matched++;
		if (cooling) {
			summary.cooling++;
			continue;
		}
		const res = await enroll(db, a.id, [ev.contactId], { now, trigger: { id: a.trigger_id, type: 'site_visit' } });
		if (res.enrolled === 0) continue;
		summary.enrolled++;
		await db
			.prepare(
				`INSERT INTO trigger_site_fires (trigger_id, contact_id, fired_at) VALUES (?, ?, ?)
				 ON CONFLICT(trigger_id, contact_id) DO UPDATE SET fired_at = excluded.fired_at`
			)
			.bind(a.trigger_id, ev.contactId, sqlTime(now.getTime()))
			.run();
	}
	return summary;
}
