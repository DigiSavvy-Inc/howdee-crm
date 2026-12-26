// Campaign page Activity panel (#529): the latest events of one campaign, filtered by type
// in SQL, plus per-filter counts. scanner_click is always left out (#518). Unsubscribes are not the
// provider's events: they are the people the campaign's Unsubscribes tile counts (#888).
import { ACTIVITY_FILTERS, ACTIVITY_MAX_ROWS, ACTIVITY_TYPES, activityLabel, type ActivityFilter } from '$lib/campaign-activity';
import { campaignUnsubCountSql, campaignUnsubSql, personKeySql } from '$lib/unsubscribe-reasons';

export type ActivityRow = {
	id: number;
	type: string;
	label: string;
	recorded_at: string;
	who: string;
	contact_id: number | null;
	recipient_id: number | null;
};

export type CampaignActivity = {
	rows: ActivityRow[];
	hasMore: boolean;
	counts: Record<ActivityFilter, number>;
};

export type CampaignUnsub = { id: number; email: string; contact_id: number | null; recipient_id: number | null; when: string; extra: string };

/** #888: who the campaign made leave, one row per person (their latest record), newest first: the
 *  same people `campaignUnsubCountSql` counts. */
export async function campaignUnsubPeople(db: D1Database, campaignId: number, limit: number): Promise<CampaignUnsub[]> {
	const rows = await db
		.prepare(
			`SELECT MAX(u.id) AS id, MAX(LOWER(TRIM(u.email))) AS email,
			        COALESCE(MAX(u.contact_id),
			          (SELECT r.contact_id FROM recipients r WHERE r.campaign_id = ?1 AND LOWER(TRIM(r.email)) = LOWER(TRIM(u.email)) LIMIT 1)) AS contact_id,
			        (SELECT r.id FROM recipients r WHERE r.campaign_id = ?1
			           AND (r.contact_id = u.contact_id OR LOWER(TRIM(r.email)) = LOWER(TRIM(u.email))) ORDER BY r.id LIMIT 1) AS recipient_id,
			        MAX(u.created_at) AS "when",
			        GROUP_CONCAT(DISTINCT COALESCE(NULLIF(u.reason, ''), 'No reason given')) AS extra
			 FROM unsubscribes u
			 WHERE u.campaign_id = ?1 AND ${campaignUnsubSql('u')}
			 GROUP BY ${personKeySql('u')}
			 ORDER BY "when" DESC
			 LIMIT ?2`
		)
		.bind(campaignId, limit)
		.all<CampaignUnsub>();
	return rows.results;
}

export async function campaignActivity(
	db: D1Database,
	campaignId: number,
	filter: ActivityFilter,
	rows: number
): Promise<CampaignActivity> {
	const limit = Math.max(1, Math.min(ACTIVITY_MAX_ROWS, Math.floor(rows) || 1));
	const types = filter === 'unsubscribes' ? null : ACTIVITY_TYPES[filter];
	const typeSql = types ? `AND e.type IN (${types.map(() => '?').join(', ')})` : '';
	// One extra row tells us whether "Show more" has anything to show.
	const [found, grouped, unsubs] = await Promise.all([
		filter === 'unsubscribes'
			? campaignUnsubPeople(db, campaignId, limit + 1).then((people) => people.map((p): Omit<ActivityRow, 'label'> => ({ id: p.id, type: 'unsubscribe', recorded_at: p.when, who: p.email, contact_id: p.contact_id, recipient_id: p.recipient_id })))
			: db
			.prepare(
				`SELECT e.id, e.type, e.recorded_at, COALESCE(r.email, e.message_id) AS who,
				        COALESCE(r.contact_id, e.contact_id) AS contact_id, e.recipient_id
				 FROM events e
				 LEFT JOIN recipients r ON r.id = e.recipient_id
				 WHERE e.campaign_id = ? AND e.type <> 'scanner_click' ${typeSql}
				 ORDER BY e.recorded_at DESC, e.id DESC
				 LIMIT ?`
			)
			.bind(campaignId, ...(types ?? []), limit + 1)
			.all<Omit<ActivityRow, 'label'>>()
			.then((r) => r.results),
		db
			.prepare(
				`SELECT type, COUNT(*) AS n FROM events
				 WHERE campaign_id = ? AND type <> 'scanner_click'
				 GROUP BY type`
			)
			.bind(campaignId)
			.all<{ type: string; n: number }>(),
		db.prepare(`SELECT ${campaignUnsubCountSql('?1')} AS n`).bind(campaignId).first<{ n: number }>()
	]);

	const byType = new Map(grouped.results.map((g) => [g.type, g.n]));
	const counts = {} as Record<ActivityFilter, number>;
	for (const f of ACTIVITY_FILTERS) {
		if (f.key === 'unsubscribes') {
			counts.unsubscribes = unsubs?.n ?? 0;
			continue;
		}
		const t = ACTIVITY_TYPES[f.key];
		counts[f.key] = t
			? t.reduce((sum, k) => sum + (byType.get(k) ?? 0), 0)
			: [...byType.values()].reduce((sum, n) => sum + n, 0);
	}

	return {
		rows: found.slice(0, limit).map((e) => ({ ...e, label: activityLabel(e.type) })),
		hasMore: found.length > limit,
		counts
	};
}
