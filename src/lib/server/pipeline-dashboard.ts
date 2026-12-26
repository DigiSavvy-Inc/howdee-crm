// #775: the Sales mode's Dashboard reads — Pipeline by stage, Deals needing attention and the
// pipeline numbers (Open deals, Open value, Won this month, Stalled deals). Read-only, no SvelteKit
// imports. Only cards whose contact is not archived count (`contacts.archived_at IS NULL`).
// #777: `loadPipelineSummary` is the one source for those numbers: the Sales Dashboard tiles and
// the Pipeline page's summary strip both read it, so they can never disagree. #782: the single
// Pipeline tile of the other modes (`loadPipelineTile`) reads it too.

import { daysSince, dealDatesFor, STALLED_DAYS, type DealDates } from '$lib/pipeline';
import { parseWorkspaceMode, type WorkspaceMode } from '$lib/workspace-mode';
import { localParts } from './businessdays';
import { getTimezone } from './settings';
import { wonThisMonth } from './won-this-month';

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
	/** Null when no open deal has a value (#888): unknown, shown as a dash, never 0. */
	open_value: number | null;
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
	/** #790: Closing this month and Next steps due, and the dates they used. */
	closing: ClosingThisMonth;
	nextSteps: NextStepsDue;
	dates: DealDates;
};

/** UTC 'YYYY-MM-DD HH:MM:SS', the format `entered_stage_at` is stored in. */
function sqlTime(d: Date): string {
	return d.toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Open deals, Open value, Won this month and Stalled deals in one read, over cards whose contact
 * is active (#782: also behind the Email / CRM Pipeline tile, `loadPipelineTile`). "Won this month"
 * (#888) is Win rate's rule over the current month in Settings → Timezone (`wonThisMonth`): each
 * deal once by its final outcome, archived contacts' closed deals included. Stalled = `stalledCardSql` (#788: the stage's `stale_days`, else STALLED_DAYS;
 * exactly the limit is not stalled). Open value is null when no open deal has a value (#888). Weighted value / excluded = `weightedValueSql` over open
 * cards. Covers the whole pipeline (no owner / search).
 */
export async function loadPipelineSummary(db: D1Database, now: Date = new Date()): Promise<PipelineSummary> {
	const at = sqlTime(now);
	const weighted = weightedValueSql('pc', 's');
	const row = await db
		.prepare(
			`SELECT
			   COALESCE(SUM(s.kind = 'open'), 0) AS open_count,
			   SUM(CASE WHEN s.kind = 'open' THEN pc.value END) AS open_value,
			   COALESCE(SUM(${stalledCardSql('pc', 's', '?')}), 0) AS stalled_count,
			   COALESCE(SUM(CASE WHEN s.kind = 'open' THEN ${weighted} END), 0) AS weighted_value,
			   COALESCE(SUM(s.kind = 'open' AND ${weighted} IS NULL), 0) AS weighted_excluded
			 FROM pipeline_cards pc
			 JOIN pipeline_stages s ON s.id = pc.stage_id
			 JOIN contacts c ON c.id = pc.contact_id AND c.archived_at IS NULL`
		)
		.bind(at)
		.first<Omit<PipelineSummary, 'won_month_count' | 'won_month_value'>>();
	// #888: Won this month = Win rate's rule over the local month (won-this-month.ts).
	const won = await wonThisMonth(db, now);
	return {
		...(row ?? { open_count: 0, open_value: null, stalled_count: 0, weighted_value: 0, weighted_excluded: 0 }),
		won_month_count: won.count,
		won_month_value: won.value ?? 0
	};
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

// ── #790: forecast and next steps (docs/pipeline.md → Forecast and next steps) ───────────────

/** The DealDates of `now` in the IANA zone `tz` (Settings → Timezone). */
export function dealDates(now: Date, tz: string): DealDates {
	const p = localParts(now, tz);
	return dealDatesFor(`${p.y}-${String(p.m).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`);
}

/** The DealDates of `now` in the app's display timezone (one settings read). */
export async function loadDealDates(db: D1Database, now: Date): Promise<DealDates> {
	return dealDates(now, await getTimezone(db));
}

/** "Closing this month" as SQL on the card alias: an open card whose expected close is on or
 *  before the end of the current month, overdue dates from earlier months included (they are
 *  still open, so still expected). The stage alias must be an open-stage check elsewhere. */
export function closingThisMonthSql(cardAlias = 'pc', monthEndParam = '?'): string {
	return `(${cardAlias}.expected_close_on IS NOT NULL AND ${cardAlias}.expected_close_on <= ${monthEndParam})`;
}

/** "No next step" as SQL on the card alias. */
export function noNextStepSql(cardAlias = 'pc'): string {
	return `(${cardAlias}.next_step IS NULL OR TRIM(${cardAlias}.next_step) = '')`;
}

/** Count, value and weighted value of a set of open deals; `weighted_excluded` = deals with no
 *  weighted value (no value, or a stage with no probability). */
export type DealTotals = { count: number; value: number; weighted: number; weighted_excluded: number };

export type ClosingDeal = {
	contact_id: number;
	name: string | null;
	email: string;
	stage_name: string;
	stage_color: string | null;
	value: number | null;
	weighted: number | null;
	expected_close_on: string;
	/** The close date is before today and the deal is still open: the card says "was due". */
	was_due: boolean;
};

export type ClosingThisMonth = DealTotals & { overdue: number; deals: ClosingDeal[]; month_end: string };

/** How many deals "Closing this month" lists. */
export const CLOSING_LIMIT = 5;

const ZERO_TOTALS: DealTotals = { count: 0, value: 0, weighted: 0, weighted_excluded: 0 };

/**
 * Open deals of active contacts expected to close by the end of the current month (display
 * timezone): `closingThisMonthSql`, so a close date already past is still counted and listed
 * (first, as it sorts earliest, with `was_due`). Count, value, weighted value, and up to `limit`
 * deals by close date (then the larger value first).
 */
export async function closingThisMonth(db: D1Database, dates: DealDates, limit = CLOSING_LIMIT): Promise<ClosingThisMonth> {
	const weighted = weightedValueSql('pc', 's');
	const from = `FROM pipeline_cards pc
		 JOIN pipeline_stages s ON s.id = pc.stage_id AND s.kind = 'open'
		 JOIN contacts c ON c.id = pc.contact_id AND c.archived_at IS NULL
		 WHERE ${closingThisMonthSql('pc', '?1')}`;
	const [totals, rows] = await db.batch([
		db
			.prepare(
				`SELECT COUNT(*) AS count, COALESCE(SUM(pc.value), 0) AS value,
				        COALESCE(SUM(${weighted}), 0) AS weighted,
				        COALESCE(SUM(${weighted} IS NULL), 0) AS weighted_excluded,
				        COALESCE(SUM(pc.expected_close_on < ?2), 0) AS overdue
				 ${from}`
			)
			.bind(dates.month_end, dates.today),
		db
			.prepare(
				`SELECT c.id AS contact_id, c.name, c.email, s.name AS stage_name, s.color AS stage_color,
				        pc.value, ${weighted} AS weighted, pc.expected_close_on
				 ${from}
				 ORDER BY pc.expected_close_on ASC, COALESCE(pc.value, -1) DESC, pc.id ASC
				 LIMIT ?2`
			)
			.bind(dates.month_end, limit)
	]);
	const t = ((totals.results as (DealTotals & { overdue: number })[])[0] ?? { ...ZERO_TOTALS, overdue: 0 });
	const deals = (rows.results as Omit<ClosingDeal, 'was_due'>[]).map((r) => ({ ...r, was_due: r.expected_close_on < dates.today }));
	return { ...t, deals, month_end: dates.month_end };
}

export type NextStepRow = {
	contact_id: number;
	name: string | null;
	email: string;
	next_step: string;
	next_step_due_on: string;
	owner_user_id: number | null;
	owner_login: string | null;
	owner_name: string | null;
	/** #834: the card's stage. */
	stage_name: string;
};

export type NextStepGroupKey = 'overdue' | 'today' | 'week';
export type NextStepsDue = { groups: { key: NextStepGroupKey; count: number; rows: NextStepRow[] }[]; total: number; week_end: string };

/** How many rows each "Next steps due" group lists. */
export const NEXT_STEPS_LIMIT = 5;

/**
 * Open deals of active contacts with a next step due on or before the end of this week (display
 * timezone, Monday to Sunday), grouped Overdue (before today), Today and This week (after today,
 * up to Sunday). Earliest due first in each group; at most `limit` rows per group, with the full
 * count. `mine` = only cards owned by that user.
 */
export async function nextStepsDue(
	db: D1Database,
	dates: DealDates,
	opts: { mine?: number | null; limit?: number; until?: string } = {}
): Promise<NextStepsDue> {
	const limit = opts.limit ?? NEXT_STEPS_LIMIT;
	// #834: the last due date included: the Dashboard's is the end of this week, the report's
	// today + 7 days. Dates after today land in the third group either way.
	const until = opts.until ?? dates.week_end;
	const mine = typeof opts.mine === 'number' ? opts.mine : null;
	const rows = await db
		.prepare(
			`SELECT c.id AS contact_id, c.name, c.email, pc.next_step, pc.next_step_due_on, pc.owner_user_id,
			        u.github_login AS owner_login, u.name AS owner_name, s.name AS stage_name
			 FROM pipeline_cards pc
			 JOIN pipeline_stages s ON s.id = pc.stage_id AND s.kind = 'open'
			 JOIN contacts c ON c.id = pc.contact_id AND c.archived_at IS NULL
			 LEFT JOIN users u ON u.id = pc.owner_user_id
			 WHERE NOT ${noNextStepSql('pc')} AND pc.next_step_due_on IS NOT NULL AND pc.next_step_due_on <= ?
			   ${mine != null ? 'AND pc.owner_user_id = ?' : ''}
			 ORDER BY pc.next_step_due_on ASC, pc.id ASC`
		)
		.bind(...(mine != null ? [until, mine] : [until]))
		.all<NextStepRow>();
	const keyOf = (r: NextStepRow): NextStepGroupKey =>
		r.next_step_due_on < dates.today ? 'overdue' : r.next_step_due_on === dates.today ? 'today' : 'week';
	const groups = (['overdue', 'today', 'week'] as NextStepGroupKey[]).map((key) => {
		const all = rows.results.filter((r) => keyOf(r) === key);
		return { key, count: all.length, rows: all.slice(0, limit) };
	});
	return { groups, total: rows.results.length, week_end: dates.week_end };
}

export type ForecastBucketKey = 'this_month' | 'next_month' | 'later' | 'no_date';
export const FORECAST_BUCKETS: { key: ForecastBucketKey; label: string }[] = [
	{ key: 'this_month', label: 'This month' },
	{ key: 'next_month', label: 'Next month' },
	{ key: 'later', label: 'Later' },
	{ key: 'no_date', label: 'No date' }
];
export type Forecast = Record<ForecastBucketKey, DealTotals>;

/**
 * Every open deal of an active contact in exactly one bucket by its expected close date (display
 * timezone): This month = on or before the end of this month (an overdue date included, the
 * "Closing this month" set), Next month, Later, No date. So the four counts and values add up to
 * `loadPipelineSummary`'s open deals and open value, and the weighted values to its weighted value.
 */
export async function pipelineForecast(db: D1Database, dates: DealDates): Promise<Forecast> {
	const weighted = weightedValueSql('pc', 's');
	const rows = await db
		.prepare(
			`SELECT CASE WHEN pc.expected_close_on IS NULL THEN 'no_date'
			             WHEN ${closingThisMonthSql('pc', '?1')} THEN 'this_month'
			             WHEN pc.expected_close_on <= ?2 THEN 'next_month'
			             ELSE 'later' END AS bucket,
			        COUNT(*) AS count, COALESCE(SUM(pc.value), 0) AS value,
			        COALESCE(SUM(${weighted}), 0) AS weighted,
			        COALESCE(SUM(${weighted} IS NULL), 0) AS weighted_excluded
			 FROM pipeline_cards pc
			 JOIN pipeline_stages s ON s.id = pc.stage_id AND s.kind = 'open'
			 JOIN contacts c ON c.id = pc.contact_id AND c.archived_at IS NULL
			 GROUP BY bucket`
		)
		.bind(dates.month_end, dates.next_month_end)
		.all<DealTotals & { bucket: ForecastBucketKey }>();
	const out = {} as Forecast;
	for (const b of FORECAST_BUCKETS) out[b.key] = { ...ZERO_TOTALS };
	for (const { bucket, ...t } of rows.results) out[bucket] = t;
	return out;
}

/** The Sales Dashboard data, or null in any other mode (nothing is read then). #790: `mine` =
 *  the "Mine only" toggle of Next steps due (a user id, else everyone's). */
export async function salesDashboardFor(
	db: D1Database,
	mode: WorkspaceMode | string | null | undefined,
	now: Date,
	opts: { mine?: number | null } = {}
): Promise<SalesDashboard | null> {
	if (parseWorkspaceMode(mode) !== 'sales') return null;
	const dates = await loadDealDates(db, now);
	const [stages, attention, summary, closing, nextSteps] = await Promise.all([
		pipelineStageSummary(db),
		dealsNeedingAttention(db, now),
		loadPipelineSummary(db, now),
		closingThisMonth(db, dates),
		nextStepsDue(db, dates, { mine: opts.mine })
	]);
	return { stages, attention, stalled: summary.stalled_count, summary, closing, nextSteps, dates };
}
