// #775: the Sales mode's Dashboard reads — Pipeline by stage, Deals needing attention and the
// pipeline numbers (Open deals, Open value, Won this month, Stalled deals). Read-only, no SvelteKit
// imports. Only cards whose contact is not archived count (`contacts.archived_at IS NULL`).
// #777: `loadPipelineSummary` is the one source for those numbers: the Sales Dashboard tiles and
// the Pipeline page's summary strip both read it, so they can never disagree. #782: the single
// Pipeline tile of the other modes (`loadPipelineTile`) reads it too.

import { daysSince, STALLED_DAYS } from '$lib/pipeline';
import { parseWorkspaceMode, type WorkspaceMode } from '$lib/workspace-mode';

export { STALLED_DAYS };
/**
 * #788: THE stalled test (docs/pipeline.md → Stalled): an open card whose `entered_stage_at` is
 * more than its stage's limit (`stale_days`, else `fallbackDays`) before `nowParam`. Exactly the
 * limit is not stalled. `nowParam` is a SQL expression for a UTC 'YYYY-MM-DD HH:MM:SS' time,
 * normally a bound `?`. `fallbackDays` is written into the SQL as a whole number; the suggestions
 * rule passes its own days setting, everything else the default STALLED_DAYS.
 */
export function stalledCardSql(cardAlias = 'pc', stageAlias = 's', nowParam = '?', fallbackDays: number = STALLED_DAYS): string {
	const days = Math.max(1, Math.floor(Number(fallbackDays) || STALLED_DAYS));
	return `(${stageAlias}.kind = 'open' AND datetime(${cardAlias}.entered_stage_at) < datetime(${nowParam}, '-' || COALESCE(${stageAlias}.stale_days, ${days}) || ' days'))`;
}

/** #788: a stage's limit in days, as SQL (`stale_days`, else STALLED_DAYS). */
export function staleLimitSql(stageAlias = 's'): string {
	return `COALESCE(${stageAlias}.stale_days, ${STALLED_DAYS})`;
}

/** #788: the probability a card counts with: won 100, lost 0, open = the stage's (NULL = none).
 *  SQL twin of `effectiveProbability` in $lib/pipeline. */
export function effectiveProbabilitySql(stageAlias = 's'): string {
	return `(CASE ${stageAlias}.kind WHEN 'won' THEN 100 WHEN 'lost' THEN 0 ELSE ${stageAlias}.probability END)`;
}

/** #788: a card's weighted value = value × probability ÷ 100, rounded to whole units; NULL when
 *  the card has no value or its (open) stage no probability. */
export function weightedValueSql(cardAlias = 'pc', stageAlias = 's'): string {
	const p = effectiveProbabilitySql(stageAlias);
	return `(CASE WHEN ${cardAlias}.value IS NULL OR ${p} IS NULL THEN NULL ELSE CAST(ROUND(${cardAlias}.value * ${p} / 100.0) AS INTEGER) END)`;
}

/** How many deals "Deals needing attention" lists. */
export const ATTENTION_LIMIT = 5;

export type StageSummary = { id: number; name: string; color: string | null; count: number; total: number };

export type AttentionDeal = {
	contact_id: number;
	name: string | null;
	email: string;
	stage_name: string;
	stage_color: string | null;
	value: number | null;
	entered_stage_at: string;
	days: number;
	/** #788: the stage's stalled limit in days (`stale_days`, else STALLED_DAYS). */
	limit: number;
};

/** The pipeline numbers shared by the Sales Dashboard tiles and the Pipeline summary strip. */
export type PipelineSummary = {
	/** Cards in an open stage. */
	open_count: number;
	/** Their total value. */
	open_value: number;
	/** Cards sitting in a won stage whose `entered_stage_at` is in the current UTC month. */
	won_month_count: number;
	won_month_value: number;
	/** Open cards past their stage's limit (#788: `stale_days`, else STALLED_DAYS): `stalledCardSql`. */
	stalled_count: number;
	/** #788: sum of the open cards' weighted values (value × stage probability ÷ 100, rounded). */
	weighted_value: number;
	/** #788: open cards left out of `weighted_value` (no value, or a stage with no probability). */
	weighted_excluded: number;
};

export type SalesDashboard = {
	stages: StageSummary[];
	attention: AttentionDeal[];
	/** = `summary.stalled_count` (kept for the Stalled deals tile). */
	stalled: number;
	summary: PipelineSummary;
};

/** UTC 'YYYY-MM-DD HH:MM:SS', the format `entered_stage_at` is stored in. */
function sqlTime(d: Date): string {
	return d.toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Open deals, Open value, Won this month and Stalled deals in one read, over cards whose contact
 * is active (#782: also behind the Email / CRM Pipeline tile, `loadPipelineTile`). "Won this month" is the #207 rule: a
 * card in a won stage whose `entered_stage_at` is on or after the first of the current UTC month
 * (`strftime('%Y-%m-01 00:00:00', …)`), taken from `now` instead of SQLite's clock so both rules
 * use one clock. Stalled = `stalledCardSql` (#788: the stage's `stale_days`, else STALLED_DAYS;
 * exactly the limit is not stalled). Weighted value / excluded = `weightedValueSql` over open
 * cards. Covers the whole pipeline (no owner / search).
 */
export async function loadPipelineSummary(db: D1Database, now: Date = new Date()): Promise<PipelineSummary> {
	const at = sqlTime(now);
	const weighted = weightedValueSql('pc', 's');
	const row = await db
		.prepare(
			`SELECT
			   COALESCE(SUM(s.kind = 'open'), 0) AS open_count,
			   COALESCE(SUM(CASE WHEN s.kind = 'open' THEN pc.value END), 0) AS open_value,
			   COALESCE(SUM(s.kind = 'won' AND pc.entered_stage_at >= strftime('%Y-%m-01 00:00:00', ?)), 0) AS won_month_count,
			   COALESCE(SUM(CASE WHEN s.kind = 'won' AND pc.entered_stage_at >= strftime('%Y-%m-01 00:00:00', ?) THEN pc.value END), 0) AS won_month_value,
			   COALESCE(SUM(${stalledCardSql('pc', 's', '?')}), 0) AS stalled_count,
			   COALESCE(SUM(CASE WHEN s.kind = 'open' THEN ${weighted} END), 0) AS weighted_value,
			   COALESCE(SUM(s.kind = 'open' AND ${weighted} IS NULL), 0) AS weighted_excluded
			 FROM pipeline_cards pc
			 JOIN pipeline_stages s ON s.id = pc.stage_id
			 JOIN contacts c ON c.id = pc.contact_id AND c.archived_at IS NULL`
		)
		.bind(at, at, at)
		.first<PipelineSummary>();
	return (
		row ?? { open_count: 0, open_value: 0, won_month_count: 0, won_month_value: 0, stalled_count: 0, weighted_value: 0, weighted_excluded: 0 }
	);
}

/** Every open stage in board order with its active cards' count and total value. */
export async function pipelineStageSummary(db: D1Database): Promise<StageSummary[]> {
	// A card of an archived contact joins no contact row, so it adds neither to the count nor to
	// the total.
	const rows = await db
		.prepare(
			`SELECT s.id, s.name, s.color,
			        COUNT(c.id) AS count,
			        COALESCE(SUM(CASE WHEN c.id IS NOT NULL THEN pc.value END), 0) AS total
			 FROM pipeline_stages s
			 LEFT JOIN pipeline_cards pc ON pc.stage_id = s.id
			 LEFT JOIN contacts c ON c.id = pc.contact_id AND c.archived_at IS NULL
			 WHERE s.kind = 'open'
			 GROUP BY s.id
			 ORDER BY s.position, s.id`
		)
		.all<StageSummary>();
	return rows.results;
}

/** Open deals ranked by time in stage ÷ that stage's limit (#788), highest first; ties go to the
 *  longest in stage. At most `limit`. */
export async function dealsNeedingAttention(db: D1Database, now: Date, limit = ATTENTION_LIMIT): Promise<AttentionDeal[]> {
	const rows = await db
		.prepare(
			`SELECT c.id AS contact_id, c.name, c.email, s.name AS stage_name, s.color AS stage_color,
			        pc.value, pc.entered_stage_at, ${staleLimitSql('s')} AS "limit"
			 FROM pipeline_cards pc
			 JOIN pipeline_stages s ON s.id = pc.stage_id AND s.kind = 'open'
			 JOIN contacts c ON c.id = pc.contact_id AND c.archived_at IS NULL
			 ORDER BY (julianday(?) - julianday(pc.entered_stage_at)) / ${staleLimitSql('s')} DESC,
			          pc.entered_stage_at ASC, pc.id ASC
			 LIMIT ?`
		)
		.bind(sqlTime(now), limit)
		.all<Omit<AttentionDeal, 'days'>>();
	return rows.results.map((r) => ({ ...r, days: daysSince(r.entered_stage_at, now) }));
}

/** Open deals of active contacts past their stage's limit (`stalledCardSql`). */
export async function stalledDealCount(db: D1Database, now: Date): Promise<number> {
	return (await loadPipelineSummary(db, now)).stalled_count;
}

/** The Sales Dashboard data, or null in any other mode (nothing is read then). */
export async function salesDashboardFor(db: D1Database, mode: WorkspaceMode | string | null | undefined, now: Date): Promise<SalesDashboard | null> {
	if (parseWorkspaceMode(mode) !== 'sales') return null;
	const [stages, attention, summary] = await Promise.all([
		pipelineStageSummary(db),
		dealsNeedingAttention(db, now),
		loadPipelineSummary(db, now)
	]);
	return { stages, attention, stalled: summary.stalled_count, summary };
}
