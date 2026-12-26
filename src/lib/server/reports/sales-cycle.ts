// #881: reads behind Sales cycle, Pipeline velocity, Expected value by month and Stuck deals.
// Read-only, no SvelteKit imports. Only what the app keeps: stage moves in `pipeline_history`
// (an "add" row = `from_stage_id IS NULL`, `to_stage_id IS NOT NULL`, starts a deal; a move from a
// won or lost stage back to an open one starts a new sales cycle in the same deal), the cards
// as they are today. Wins are Win rate's wins (`finalClosesSql`, a contact archived
// since included, #888). Every function takes its clock
// or window from the caller. Rules: docs/reports.md → Sales cycle, velocity, expected value by
// month and stuck deals.

import { STALLED_DAYS, type DealDates } from '$lib/pipeline';
import { weightedValueSql, type DealTotals } from '$lib/server/pipeline-dashboard';
import { finalClosesSql } from '$lib/server/pipeline-insights';

const DAY = 86_400_000;

/** Fewer past stays than this in a stage: its Stale after setting (else STALLED_DAYS) is the usual days. */
export const MIN_STAGE_STAYS = 5;
/** Fewer counted wins (wins with days) than this: the sales cycle says the sample is small; velocity shows no result. */
export const MIN_CYCLE_WINS = 5;
/** The usual days read from past deals are never under this: near-instant moves would call every deal stuck. */
export const MIN_USUAL_DAYS = 1;
/** The usual days in a stage are read from forward moves in the last this-many months. */
export const STAY_MONTHS = 12;
/** Expected value by month shows this month and this many months after it, one row each. */
export const MONTHS_AHEAD = 5;

/** Milliseconds of a stored UTC 'YYYY-MM-DD HH:MM:SS' (or ISO) time; NaN when unreadable. */
function ms(value: string): number {
	return new Date(value.replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? '' : 'Z')).getTime();
}

/** UTC 'YYYY-MM-DD HH:MM:SS'. */
export function sqlTime(d: Date): string {
	return d.toISOString().slice(0, 19).replace('T', ' ');
}

/** Days from one stored time to another (fractional); null when either can't be read or `to` is earlier. */
export function daysBetween(from: string, to: string): number | null {
	const d = (ms(to) - ms(from)) / DAY;
	return Number.isFinite(d) && d >= 0 ? d : null;
}

/** One decimal. */
export function round1(n: number): number {
	return Math.round(n * 10) / 10;
}

/**
 * The point `p` (0 to 1) of `values`: sorted, numbered from 0, at position (count - 1) × p, read on
 * the straight line between the two values around it. One value: that value. None: null.
 */
export function percentile(values: number[], p: number): number | null {
	if (!values.length) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const pos = (sorted.length - 1) * p;
	const lo = Math.floor(pos);
	const hi = Math.ceil(pos);
	return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

// ── Sales cycle ─────────────────────────────────────────────────────────────────────────────

export type WonCycle = {
	contact_id: number;
	closed_at: string;
	/** Days from the cycle's start (the add row, or a later move back from won / lost) to the win; null = left out. */
	days: number | null;
	/** Why it is left out: no recorded entry, or added straight into a won stage. Null when counted. */
	left_out: 'no_entry' | 'straight' | null;
	/** The contact's stored source ('' when none). */
	source: string;
	/** The owner on the contact's card today; null with no owner. */
	owner_user_id: number | null;
	has_card: boolean;
	/** The card's value, only when this win is the contact's current deal; else null. */
	value: number | null;
};

/**
 * Every deal Win rate counts as closed from `from` to `to` (UTC, both included), in one query: each
 * deal once, by its outcome as it stood at `to` (`finalClosesSql`); the wins as cycles, the losses as
 * a count. A cycle starts at the latest of these before the win: the add row that started the deal, or
 * a move from a won / lost stage back to an open one. Never the card's creation date.
 */
export async function salesClosesBetween(db: D1Database, from: string, to: string): Promise<{ cycles: WonCycle[]; lost: number }> {
	const rows = await db
		.prepare(
			`${finalClosesSql(true)}
			 SELECT f.kind, f.contact_id, f.closed_at, f.from_stage_id,
			        (SELECT d.created_at FROM pipeline_history d WHERE d.id = COALESCE(
			          (SELECT MAX(r.id) FROM pipeline_history r
			            JOIN pipeline_stages rf ON rf.id = r.from_stage_id AND rf.kind IN ('won', 'lost')
			            JOIN pipeline_stages rt ON rt.id = r.to_stage_id AND rt.kind = 'open'
			            WHERE r.contact_id = f.contact_id AND r.id < f.id AND r.id > COALESCE(f.deal, 0)),
			          f.deal)) AS started_at,
			        COALESCE(c.source, '') AS source, pc.contact_id AS card_contact, pc.owner_user_id, pc.value,
			        CASE WHEN pc.contact_id IS NOT NULL AND f.deal IS NOT NULL AND f.deal =
			          (SELECT MAX(d.id) FROM pipeline_history d
			            WHERE d.contact_id = f.contact_id AND d.from_stage_id IS NULL AND d.to_stage_id IS NOT NULL)
			        THEN 1 ELSE 0 END AS current_deal
			 FROM final f
			 JOIN contacts c ON c.id = f.contact_id
			 LEFT JOIN pipeline_cards pc ON pc.contact_id = f.contact_id
			 WHERE f.rn = 1
			 ORDER BY f.closed_at, f.id`
		)
		.bind(from, to)
		.all<{
			kind: 'won' | 'lost';
			contact_id: number;
			closed_at: string;
			from_stage_id: number | null;
			started_at: string | null;
			source: string;
			card_contact: number | null;
			owner_user_id: number | null;
			value: number | null;
			current_deal: number;
		}>();
	const closes = rows.results ?? [];
	const won = closes.filter((r) => r.kind === 'won');
	const cycles = won.map((r): WonCycle => {
		// The win is itself the add row: added straight into a won stage, no days to count.
		const straight = r.from_stage_id == null;
		const days = straight || !r.started_at ? null : daysBetween(r.started_at, r.closed_at);
		return {
			contact_id: r.contact_id,
			closed_at: r.closed_at,
			days: days == null ? null : round1(days),
			left_out: straight ? 'straight' : days == null ? 'no_entry' : null,
			source: r.source ?? '',
			owner_user_id: r.card_contact != null ? (r.owner_user_id ?? null) : null,
			has_card: r.card_contact != null,
			value: r.current_deal === 1 ? r.value : null
		};
	});
	return { cycles, lost: closes.length - won.length };
}

export type CycleStats = {
	/** Wins counted (with days). */
	wins: number;
	left_out: number;
	median: number | null;
	q1: number | null;
	q3: number | null;
};

/** Median and middle half of the counted wins' days, one decimal; left out counted apart. */
export function cycleStats(cycles: WonCycle[]): CycleStats {
	const days = cycles.flatMap((c) => (c.days == null ? [] : [c.days]));
	const point = (p: number) => {
		const v = percentile(days, p);
		return v == null ? null : round1(v);
	};
	return { wins: days.length, left_out: cycles.length - days.length, median: point(0.5), q1: point(0.25), q3: point(0.75) };
}

// ── Pipeline velocity ───────────────────────────────────────────────────────────────────────

/** Open cards of active contacts with a value on the card, today. */
export async function openDealsWithValue(db: D1Database): Promise<number> {
	const row = await db
		.prepare(
			`SELECT COUNT(*) AS n FROM pipeline_cards pc
			 JOIN pipeline_stages s ON s.id = pc.stage_id AND s.kind = 'open'
			 JOIN contacts c ON c.id = pc.contact_id AND c.archived_at IS NULL
			 WHERE pc.value IS NOT NULL`
		)
		.first<{ n: number }>();
	return row?.n ?? 0;
}

export type VelocityInputs = {
	open_with_value: number;
	won: number;
	lost: number;
	/** Average card value of the wins that are still the contact's current deal and have a value. */
	avg_won_value: number | null;
	/** How many wins that average is over. */
	valued_wins: number;
	/** The median of the timed wins' days, one decimal; null with no timed win. */
	median_days: number | null;
	/** How many wins that median is over (won minus the ones left out). */
	timed_wins: number;
};

export type Velocity = {
	/** Exact win share (won ÷ closed); null when nothing closed. */
	share: number | null;
	deals_per_day: number | null;
	value_per_day: number | null;
	/** The same two for 30 days, one decimal: for the sentence when a day's figure is under 1. */
	deals_per_month: number | null;
	value_per_month: number | null;
	/** What is missing for the result, in plain words (empty = the result is shown). */
	missing: string[];
	/** For the deals-only result (members): the same, without the value input. */
	missing_deals: string[];
};

/**
 * Expected value won per day = open deals with a value × win share × average won value ÷ median
 * cycle days; expected deals won per day = the same without the average value. Blank (null) with an
 * input missing, or with fewer than MIN_CYCLE_WINS deals won or wins behind the median.
 */
export function velocity(i: VelocityInputs): Velocity {
	const closed = i.won + i.lost;
	const share = closed ? i.won / closed : null;
	const missing_deals: string[] = [];
	if (i.open_with_value === 0) missing_deals.push('no open deal has a value');
	if (share == null) missing_deals.push('no deal was closed in the range, so there is no win rate');
	if (i.timed_wins === 0 || i.median_days == null) missing_deals.push('no won deal has a recorded entry, so there is no sales cycle to measure');
	if (i.won < MIN_CYCLE_WINS) missing_deals.push(`only ${i.won} ${i.won === 1 ? 'deal was' : 'deals were'} won in the range, ${MIN_CYCLE_WINS} are needed`);
	else if (i.timed_wins > 0 && i.timed_wins < MIN_CYCLE_WINS) {
		missing_deals.push(`only ${i.timed_wins} of the ${i.won} wins ${i.timed_wins === 1 ? 'has' : 'have'} a recorded entry to count days from, ${MIN_CYCLE_WINS} are needed for the median cycle days`);
	}
	if (i.timed_wins > 0 && i.median_days != null && i.median_days <= 0) missing_deals.push('the median cycle days round to 0 (half of the counted wins came within about an hour of their entry), so there is nothing to divide by');
	const missing = i.avg_won_value == null ? [...missing_deals, 'no won deal still has a value on its card'] : [...missing_deals];
	const deals = !missing_deals.length ? (i.open_with_value * share!) / i.median_days! : null;
	const value = !missing.length ? (i.open_with_value * share! * i.avg_won_value!) / i.median_days! : null;
	return {
		share,
		// Two decimals, or two figures when that would read 0.
		deals_per_day: deals == null ? null : deals >= 0.01 ? Math.round(deals * 100) / 100 : Number(deals.toPrecision(2)),
		value_per_day: value == null ? null : value >= 1 ? Math.round(value) : Number(value.toPrecision(2)),
		deals_per_month: deals == null ? null : round1(deals * 30),
		value_per_month: value == null ? null : round1(value * 30),
		missing,
		missing_deals
	};
}

// ── Expected value by month ─────────────────────────────────────────────────────────────────

export type MonthBucket = { key: string; label: string; kind: 'overdue' | 'month' | 'later' | 'no_date' } & DealTotals;

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** 'YYYY-MM' of `month` months after the month of the calendar day `day`. */
function monthKey(day: string, add: number): string {
	const [y, m] = day.split('-').map(Number) as [number, number];
	const t = new Date(Date.UTC(y, m - 1 + add, 1));
	return t.toISOString().slice(0, 7);
}

function monthLabel(key: string): string {
	const [y, m] = key.split('-').map(Number) as [number, number];
	return `${MONTH_NAMES[m - 1]} ${y}`;
}

/**
 * Every open deal of an active contact in exactly one row by its expected close date (calendar
 * dates in Settings → Timezone, `dates`): Overdue (before today), this month, the next MONTHS_AHEAD
 * months, Later, No date. The same cards and sums as `pipelineForecast`, split by month.
 */
export async function expectedByMonth(db: D1Database, dates: DealDates): Promise<MonthBucket[]> {
	const weighted = weightedValueSql('pc', 's');
	const rows = await db
		.prepare(
			`SELECT pc.expected_close_on AS day, COUNT(*) AS count, COALESCE(SUM(pc.value), 0) AS value,
			        COALESCE(SUM(${weighted}), 0) AS weighted, COALESCE(SUM(${weighted} IS NULL), 0) AS weighted_excluded
			 FROM pipeline_cards pc
			 JOIN pipeline_stages s ON s.id = pc.stage_id AND s.kind = 'open'
			 JOIN contacts c ON c.id = pc.contact_id AND c.archived_at IS NULL
			 GROUP BY pc.expected_close_on`
		)
		.all<DealTotals & { day: string | null }>();
	const months = Array.from({ length: MONTHS_AHEAD + 1 }, (_, i) => monthKey(dates.today, i));
	const buckets: MonthBucket[] = [
		{ key: 'overdue', label: `Overdue (before ${dates.today})`, kind: 'overdue', count: 0, value: 0, weighted: 0, weighted_excluded: 0 },
		...months.map((key, i) => ({
			key,
			label: i === 0 ? `${monthLabel(key)} (from today)` : monthLabel(key),
			kind: 'month' as const,
			count: 0,
			value: 0,
			weighted: 0,
			weighted_excluded: 0
		})),
		{ key: 'later', label: `Later (after ${monthLabel(months[months.length - 1]!)})`, kind: 'later', count: 0, value: 0, weighted: 0, weighted_excluded: 0 },
		{ key: 'no_date', label: 'No expected close date', kind: 'no_date', count: 0, value: 0, weighted: 0, weighted_excluded: 0 }
	];
	const byKey = new Map(buckets.map((b) => [b.key, b]));
	for (const r of rows.results ?? []) {
		const day = r.day ? String(r.day) : null;
		const key = day == null ? 'no_date' : day < dates.today ? 'overdue' : byKey.has(day.slice(0, 7)) ? day.slice(0, 7) : 'later';
		const b = byKey.get(key)!;
		b.count += r.count;
		b.value += r.value;
		b.weighted += r.weighted;
		b.weighted_excluded += r.weighted_excluded;
	}
	return buckets;
}

// ── Stuck deals ─────────────────────────────────────────────────────────────────────────────

export type UsualRule = 'past' | 'setting' | 'default';

export type StageUsual = {
	id: number;
	name: string;
	/** Past deals counted: one stay each (the last forward one in the window). */
	stays: number;
	usual_days: number;
	rule: UsualRule;
};

/**
 * Days of past stays in each open stage that ended with a forward move (to an open stage further
 * along or a won stage) from `from` to `to`. A stay runs from the move into the stage to the card's
 * next move; stage-deletion system rows (`from_stage_id = to_stage_id`) are not moves. The exit
 * must be a move (not an add, which starts a new deal). A deal (from its add row) that passed through
 * the stage more than once in the window counts once, by its last such stay. #895: contacts archived
 * since count too, #888's rule for closed deals (archiving doesn't change how long a deal took).
 */
export async function stageStays(db: D1Database, from: string, to: string): Promise<Map<number, number[]>> {
	const rows = await db
		.prepare(
			`WITH moves AS (
			   SELECT h.id, h.contact_id, h.to_stage_id, h.created_at,
			          COALESCE(MAX(CASE WHEN h.from_stage_id IS NULL THEN h.id END) OVER w, 0) AS deal,
			          LEAD(h.from_stage_id) OVER w AS next_from,
			          LEAD(h.to_stage_id) OVER w AS next_to,
			          LEAD(h.created_at) OVER w AS next_at
			   FROM pipeline_history h
			   WHERE h.from_stage_id IS NOT h.to_stage_id
			   WINDOW w AS (PARTITION BY h.contact_id ORDER BY h.id)
			 ),
			 stays AS (
			   SELECT m.id, m.to_stage_id AS stage_id, m.created_at AS entered_at, m.next_at AS left_at,
			          ROW_NUMBER() OVER (PARTITION BY m.contact_id, m.deal, m.to_stage_id ORDER BY m.id DESC) AS rn
			   FROM moves m
			   JOIN pipeline_stages s ON s.id = m.to_stage_id AND s.kind = 'open'
			   JOIN pipeline_stages n ON n.id = m.next_to
			   JOIN contacts c ON c.id = m.contact_id
			   WHERE m.next_from IS NOT NULL
			     AND ((n.kind = 'open' AND n.position > s.position) OR n.kind = 'won')
			     AND m.next_at >= ?1 AND m.next_at <= ?2
			 )
			 SELECT stage_id, entered_at, left_at FROM stays WHERE rn = 1 ORDER BY id`
		)
		.bind(from, to)
		.all<{ stage_id: number; entered_at: string; left_at: string }>();
	const out = new Map<number, number[]>();
	for (const r of rows.results ?? []) {
		const d = daysBetween(r.entered_at, r.left_at);
		if (d == null) continue;
		const list = out.get(r.stage_id) ?? [];
		list.push(d);
		out.set(r.stage_id, list);
	}
	return out;
}

/** The start of the usual-days window: STAY_MONTHS calendar months (UTC) before `now`. */
export function stayWindowStart(now: Date): string {
	const start = new Date(now.getTime());
	start.setUTCMonth(start.getUTCMonth() - STAY_MONTHS);
	return sqlTime(start);
}

/** Each open stage's usual days and the rule behind them, in board order. */
export async function stageUsualDays(db: D1Database, now: Date): Promise<StageUsual[]> {
	const [stages, stays] = await Promise.all([
		db
			.prepare(`SELECT id, name, stale_days FROM pipeline_stages WHERE kind = 'open' ORDER BY position, id`)
			.all<{ id: number; name: string; stale_days: number | null }>(),
		stageStays(db, stayWindowStart(now), sqlTime(now))
	]);
	return (stages.results ?? []).map((s) => {
		const days = stays.get(s.id) ?? [];
		if (days.length >= MIN_STAGE_STAYS) {
			return { id: s.id, name: s.name, stays: days.length, usual_days: Math.max(MIN_USUAL_DAYS, round1(percentile(days, 0.75)!)), rule: 'past' as const };
		}
		const setting = s.stale_days != null;
		return { id: s.id, name: s.name, stays: days.length, usual_days: setting ? s.stale_days! : STALLED_DAYS, rule: setting ? ('setting' as const) : ('default' as const) };
	});
}

export type StuckDeal = {
	contact_id: number;
	name: string | null;
	email: string;
	stage_id: number;
	stage_name: string;
	days_in_stage: number;
	usual_days: number;
	rule: UsualRule;
	stays: number;
	next_step: string | null;
	next_step_due_on: string | null;
	owner: string | null;
	value: number | null;
};

/**
 * Open cards of active contacts whose days in their stage (from `entered_stage_at`) are more than
 * the stage's usual days, the most overdue (days ÷ usual) first. Both are compared as shown (one
 * decimal), so "8 days, usual 8" is never stuck.
 */
export async function stuckDeals(db: D1Database, now: Date): Promise<{ deals: StuckDeal[]; stages: StageUsual[] }> {
	const [stages, cards] = await Promise.all([
		stageUsualDays(db, now),
		db
			.prepare(
				`SELECT c.id AS contact_id, c.name, c.email, pc.stage_id, pc.entered_stage_at, pc.next_step, pc.next_step_due_on, pc.value,
				        u.name AS owner_name, u.github_login AS owner_login
				 FROM pipeline_cards pc
				 JOIN pipeline_stages s ON s.id = pc.stage_id AND s.kind = 'open'
				 JOIN contacts c ON c.id = pc.contact_id AND c.archived_at IS NULL
				 LEFT JOIN users u ON u.id = pc.owner_user_id
				 ORDER BY pc.id`
			)
			.all<{
				contact_id: number;
				name: string | null;
				email: string;
				stage_id: number;
				entered_stage_at: string;
				next_step: string | null;
				next_step_due_on: string | null;
				value: number | null;
				owner_name: string | null;
				owner_login: string | null;
			}>()
	]);
	const usual = new Map(stages.map((s) => [s.id, s]));
	const nowAt = sqlTime(now);
	const deals: StuckDeal[] = [];
	for (const c of cards.results ?? []) {
		const stage = usual.get(c.stage_id);
		const raw = daysBetween(c.entered_stage_at, nowAt);
		if (!stage || raw == null) continue;
		const days = round1(raw);
		if (days <= stage.usual_days) continue;
		deals.push({
			contact_id: c.contact_id,
			name: c.name,
			email: c.email,
			stage_id: stage.id,
			stage_name: stage.name,
			days_in_stage: days,
			usual_days: stage.usual_days,
			rule: stage.rule,
			stays: stage.stays,
			next_step: c.next_step?.trim() ? c.next_step : null,
			next_step_due_on: c.next_step?.trim() ? c.next_step_due_on : null,
			owner: c.owner_name?.trim() || (c.owner_login ? `@${c.owner_login}` : null),
			value: c.value
		});
	}
	const over = (d: StuckDeal) => (d.usual_days > 0 ? d.days_in_stage / d.usual_days : Number.POSITIVE_INFINITY);
	deals.sort((a, b) => over(b) - over(a) || b.days_in_stage - a.days_in_stage || a.contact_id - b.contact_id);
	return { deals, stages };
}

/** The rule column's words. */
export function usualRuleText(s: { rule: UsualRule; stays: number }): string {
	if (s.rule === 'past') return `Past deals (${s.stays})`;
	return s.rule === 'setting' ? `Stage setting (fewer than ${MIN_STAGE_STAYS} past deals)` : `Default ${STALLED_DAYS} days (fewer than ${MIN_STAGE_STAYS} past deals)`;
}
