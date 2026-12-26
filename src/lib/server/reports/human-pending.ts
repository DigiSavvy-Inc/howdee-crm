// #888: contacts whose report open figures (`marketing_sent`, `human_*`, `last_human_open_at`,
// migration 0165) are not worked out yet. The heartbeat fills them in, so for a short while after
// the update they are NULL: unknown, not "never opens". Reports leave those contacts out of any
// "doesn't open" list and say how many are still missing.

import type { ReportEntity, ReportSpec } from '$lib/report-spec';

/** Report columns read from the human-open columns, per entity. */
const HUMAN_COLUMNS: Partial<Record<ReportEntity, readonly string[]>> = {
	contacts: ['unique_opens', 'open_rate', 'click_rate', 'last_open', 'days_since_engagement'],
	companies: ['avg_open_rate', 'median_open_rate'],
	segments: ['avg_open_rate', 'avg_click_rate']
};

/** The report shows, sorts by or filters on a human-open figure. */
export function usesHumanOpens(spec: Pick<ReportSpec, 'entity' | 'columns' | 'sort' | 'entityFilters'>): boolean {
	const keys = HUMAN_COLUMNS[spec.entity];
	if (!keys) return false;
	return (
		spec.columns.some((key) => keys.includes(key)) ||
		(spec.sort != null && keys.includes(spec.sort.key)) ||
		(spec.entityFilters ?? []).some((filter) => filter.field === 'last_human_open')
	);
}

/** Active contacts whose figures are blank (no engagement row yet, or one from before 0165). */
export async function humanPendingCount(db: D1Database): Promise<number> {
	const row = await db
		.prepare(
			`SELECT COUNT(*) AS n FROM contacts c LEFT JOIN contact_engagement ce ON ce.contact_id = c.id
			 WHERE c.archived_at IS NULL AND ce.marketing_sent IS NULL`
		)
		.first<{ n: number }>();
	return Number(row?.n) || 0;
}

/** The line a report shows while any are blank, or null. */
export async function humanPendingWarning(db: D1Database): Promise<string | null> {
	const n = await humanPendingCount(db);
	if (!n) return null;
	return `Opens are still being worked out for ${n.toLocaleString('en-US')} ${n === 1 ? 'contact' : 'contacts'}. Until then their open figures are blank and they are left out of lists of people who don't open. This finishes on its own.`;
}
