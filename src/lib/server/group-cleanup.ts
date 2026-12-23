// #836: the one check before a raw cleanup removes a group (the assistant's Undo of a create, a
// failed template or automation build removing the tags it made). Standalone on purpose: the
// assistant's drafting modules import it and must reach no sending or enrolling code
// (tests/ai-no-send.test.ts), so it does not import groups-bulk.
import { deleteImpact } from './delete-impact';

/**
 * Why a group may not be removed by a raw cleanup, or null when nothing uses it: members, any
 * campaign (as `list_id` or in its audience, included or excluded), a start trigger, an email topic
 * in use, or anything `deleteImpact` traces (segments, automations, campaigns, reports, scores).
 * Every such path calls this through `removeUnusedGroup`, never a bare DELETE.
 */
export async function groupInUse(db: D1Database, id: number): Promise<string | null> {
	const g = await db
		.prepare(
			`SELECT l.id, l.name, l.kind,
			        (SELECT COUNT(*) FROM list_members lm WHERE lm.list_id = l.id) AS members,
			        (SELECT COUNT(*) FROM campaigns c WHERE c.list_id = l.id OR c.topic_list_id = l.id
			           OR EXISTS (SELECT 1 FROM campaign_audiences ca WHERE ca.campaign_id = c.id AND ca.list_id = l.id)) AS campaigns,
			        (SELECT COUNT(*) FROM automation_triggers t WHERE t.trigger_list_id = l.id)
			          + (SELECT COUNT(*) FROM automations a WHERE a.topic_list_id = l.id) AS automations
			 FROM lists l WHERE l.id = ?`
		)
		.bind(id)
		.first<{ id: number; name: string; kind: string; members: number; campaigns: number; automations: number }>();
	if (!g) return null;
	if (g.members > 0) return 'it has members';
	if (g.campaigns > 0) return 'a campaign uses it';
	if (g.automations > 0) return 'an automation uses it';
	const impact = await deleteImpact(db, { groupIds: [g.id], tagNames: g.kind === 'tag' ? [g.name] : [] });
	if (impact.segments.length || impact.automations.length || impact.campaigns.length || impact.reports.length || impact.scores.length) {
		return 'a segment, automation, campaign, report or score uses it';
	}
	return null;
}

/** Delete a group only when `groupInUse` finds nothing. True when it was deleted. */
export async function removeUnusedGroup(db: D1Database, id: number): Promise<boolean> {
	if (await groupInUse(db, id)) return false;
	const res = await db.batch([
		db.prepare('DELETE FROM list_members WHERE list_id = ?').bind(id),
		db.prepare('DELETE FROM lists WHERE id = ?').bind(id)
	]);
	return (res[1].meta.changes ?? 0) > 0;
}
