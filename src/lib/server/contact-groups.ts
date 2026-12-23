// #825: every list / segment / tag / company the Contacts page shows (the groups rail, the toolbar
// picker, the Filters panel, the bulk bar, the import modal), loaded with a fixed number of
// queries whatever the number of groups (docs/contacts-groups.md):
//  - rule-based segments: up to SEGMENT_COUNT_REFRESH_PER_LOAD stale cached counts recounted
//    (segment-counts.ts), the rest read from `lists.member_count`;
//  - everything else: one grouped query over list_members (active-audience count + raw rows);
//  - one batch for what the rail's quick delete must know: which groups start an automation and
//    which a campaign was sent to, plus `groupRuleRefs` (two reads, whatever the number of groups)
//    for the ones another segment's rules or an automation condition use.

import { activeContactSql, rulesAskForSubscription } from './active-audience';
import { forPicker } from './group-archive';
import { DELETE_CONFIRM_MEMBERS, groupRuleRefs, isManageableKind } from './groups-bulk';
import { parseRules } from './segment-query';
import { refreshStaleSegmentCounts } from './segment-counts';
import { loadRuleHealth } from './rule-health';

export type ContactGroupKind = 'list' | 'segment' | 'tag' | 'company';

export type ContactGroup = {
	id: number;
	name: string;
	created_at: string;
	/** Active members (#705). A rule-based segment never counted yet is null (shown as a dash). */
	count: number | null;
	/** A rule-based segment (#66). */
	dynamic?: boolean;
	/** Archived, kept only because the current `in` / `notin` names it (#472). */
	archived?: boolean;
	/** A rule-based segment whose rules ask about subscription: its links show every status. */
	asksSubscription?: boolean;
	/** True when the rail may delete it in place: the Groups pages would not ask for a typed
	 *  confirmation, nothing else uses it (segment rules, automation conditions) and no campaign was
	 *  sent to it. Otherwise the rail links to the Groups page, where the full warning is (#825). */
	quickDelete: boolean;
};

export type ContactGroups = Record<ContactGroupKind, ContactGroup[]>;

type Row = {
	id: number;
	name: string;
	kind: string;
	rules: string | null;
	created_at: string;
	archived_at: string | null;
	member_count: number | null;
	count: number;
	members: number;
};

/**
 * Lists, segments, tags and companies, newest first. Archived lists / segments are left out
 * except the ids in `keep` (named by the current filter; labelled "(archived)").
 */
export async function loadContactGroups(db: D1Database, opts: { keep?: number[]; now?: Date } = {}): Promise<ContactGroups> {
	const keep = (opts.keep ?? []).filter((n) => Number.isInteger(n) && n > 0);
	// #839: broken segments are counted afresh (a cached count may be from before they broke).
	const health = await loadRuleHealth(db);
	const fresh = await refreshStaleSegmentCounts(db, { now: opts.now, keep, broken: health.brokenSegments });
	const [rows, triggers, sentTo] = await db.batch([
		db.prepare(
			`SELECT l.id, l.name, l.kind, l.rules, l.created_at, l.archived_at, l.member_count,
			        COUNT(c.id) AS count, COUNT(lm.contact_id) AS members
			 FROM lists l
			 LEFT JOIN list_members lm ON lm.list_id = l.id
			 LEFT JOIN contacts c ON c.id = lm.contact_id AND ${activeContactSql('c')}
			 WHERE l.kind IN ('list', 'segment', 'tag', 'company')
			 GROUP BY l.id
			 ORDER BY l.created_at DESC, l.id DESC`
		),
		db.prepare(`SELECT DISTINCT trigger_list_id AS id FROM automation_triggers WHERE trigger_list_id IS NOT NULL`),
		// The same campaign references `deleteGroups` refuses on (list_id or a campaign audience).
		db.prepare(
			`SELECT list_id AS id FROM campaigns WHERE list_id IS NOT NULL
			 UNION SELECT ca.list_id FROM campaign_audiences ca JOIN campaigns c ON c.id = ca.campaign_id`
		)
	]);
	const triggering = new Set(((triggers.results ?? []) as { id: number }[]).map((r) => r.id));
	const campaigned = new Set(((sentTo.results ?? []) as { id: number }[]).map((r) => r.id));
	const allRows = (rows.results ?? []) as Row[];
	const referenced = new Set((await groupRuleRefs(db, allRows.map((r) => r.id))).map((r) => r.groupId));
	const out: ContactGroups = { list: [], segment: [], tag: [], company: [] };
	for (const r of forPicker(allRows, keep)) {
		const kind = r.kind as ContactGroupKind;
		const rules = kind === 'segment' ? parseRules(r.rules) : null;
		const dynamic = rules !== null;
		const g: ContactGroup = {
			id: r.id,
			name: r.name,
			created_at: r.created_at,
			count: dynamic
				? health.brokenSegments.has(r.id)
					? (fresh.get(r.id)?.count ?? null)
					: (fresh.get(r.id)?.count ?? r.member_count ?? null)
				: r.count,
			archived: r.archived,
			quickDelete:
				isManageableKind(kind) &&
				r.members <= DELETE_CONFIRM_MEMBERS &&
				!triggering.has(r.id) &&
				!campaigned.has(r.id) &&
				!referenced.has(r.id)
		};
		if (dynamic) g.dynamic = true;
		if (rules && rulesAskForSubscription(rules)) g.asksSubscription = true;
		out[kind].push(g);
	}
	return out;
}
