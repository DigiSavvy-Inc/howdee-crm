// #883: the deliverability hold (#305) as every way of preparing a send reads it. A critical alert
// holds the scheduled campaigns of a list; the hold stays with the campaign when it is taken back
// to a draft, canceled or duplicated, until an admin releases it in Deliverability. While any
// campaign holds a list, no other campaign to that list is sent or scheduled.
// Reads only. Imports nothing that sends or schedules.

import { readAudience, type Audience } from './campaign-audience';

/** SQL: campaign `c` is under a deliverability hold. A hold with no reason (before #479) is one. */
export const deliverabilityHoldSql = (c: string) => `${c}.held_at IS NOT NULL AND COALESCE(${c}.held_reason, 'deliverability') = 'deliverability'`;

/** Compose's Send now on a draft that is itself held. */
export const DRAFT_HELD_MESSAGE =
	'Not sent: this campaign is under a deliverability hold. An admin releases it in Deliverability first.';

/** Anyone else deleting a held campaign or changing its audience. */
export const HELD_ADMIN_ONLY =
	'This campaign is under a deliverability hold. Only an admin can delete it or change who it goes to. An admin releases the hold in Deliverability.';

/** A held campaign and the list (by name) it holds. */
export type HeldBy = { list: string; id: number; subject: string; status: string };

/** The refusal for included groups under another campaign's hold: the lists, and every campaign
 *  that holds one (each has to be released; an old canceled one counts). */
export function heldGroupsMessage(held: HeldBy[]): string {
	const lists = [...new Set(held.map((h) => `“${h.list}”`))].join(', ');
	const by = [...new Map(held.map((h) => [h.id, `“${h.subject}” (#${h.id}, ${h.status})`])).values()];
	const names = by.length > 5 ? `${by.slice(0, 5).join(', ')} and ${by.length - 5} more` : by.join(', ');
	return `Deliverability hold on ${lists} from ${names}: an admin releases it in Deliverability first.`;
}

/** Held campaigns (scheduled, draft or canceled) that also go to one of these included groups. `exceptId` =
 *  the campaign being prepared: its own hold is not a hold from another campaign. */
export async function heldGroups(db: D1Database, include: number[], exceptId: number | null): Promise<HeldBy[]> {
	if (!include.length) return [];
	const rows = await db
		.prepare(
			`SELECT l.name AS list, c.id, c.subject, c.status FROM campaigns c
			 JOIN lists l ON l.id IN (SELECT value FROM json_each(?1))
			   AND (c.list_id = l.id OR EXISTS (SELECT 1 FROM campaign_audiences ca
			        WHERE ca.campaign_id = c.id AND ca.list_id = l.id AND ca.mode = 'include'))
			 WHERE c.status IN ('scheduled', 'draft', 'canceled') AND ${deliverabilityHoldSql('c')} AND c.id IS NOT ?2
			 ORDER BY l.name, c.id`
		)
		.bind(JSON.stringify(include), exceptId)
		.all<HeldBy>();
	return rows.results;
}

/** Campaign `id` is itself under a deliverability hold. */
export async function campaignHeld(db: D1Database, id: number): Promise<boolean> {
	return !!(await db.prepare(`SELECT 1 AS ok FROM campaigns c WHERE c.id = ? AND ${deliverabilityHoldSql('c')}`).bind(id).first());
}

const sorted = (ids: number[]) => [...ids].sort((a, b) => a - b).join(',');

/** Campaign `id` is under a deliverability hold and `next` is not the audience stored on it
 *  (order doesn't matter). Only an admin may write that: the hold is about who it goes to. */
export async function heldAudienceChange(db: D1Database, id: number, next: Audience): Promise<boolean> {
	if (!(await campaignHeld(db, id))) return false;
	const stored = await readAudience(db, id);
	return sorted(stored.include) !== sorted(next.include) || sorted(stored.exclude) !== sorted(next.exclude);
}
