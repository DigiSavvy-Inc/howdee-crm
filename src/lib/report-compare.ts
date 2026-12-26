// Reports (#827): compare to the previous period. Universal and pure: the engine and the
// built-in runner run a report twice (this window, then the previous one) and `attachComparison`
// merges the two results. `result.columns` and `result.rows` never change; everything the
// comparison adds lives in `result.compare`, so the CSV, the API and the pages read it from there.
//
// What is compared, and what is not:
// - Only numbers that belong to the window (`windowed` in the metric catalog, or a built-in's own
//   column marked so). A running total, a value as it stands today or something counted back from
//   today is listed in `notComparable` with its reason and never gets a previous value or a change.
// - Counts change in percent, rates in percentage points; a previous 0 is "new" and no previous
//   data is "no_data", never a divide-by-zero.
// - Grouped tables match rows by group key. The previous values are read for exactly this period's
//   groups (the engine restricts the second pass to them when this period was cut by the row
//   limit); a group missing from a previous result that was itself cut is unknown, never 0.
// - Weeks and months are matched by position on aligned windows (whole weeks, calendar months),
//   and a bucket that isn't whole in either window is "partial": no change is given for it.

import { localDayOf, localMidnightMs, tzOffsetMinutes } from '$lib/contacts-overview';
import { betterDirection, FINE_RATE_KEYS, metricComparability, reportPct, type Better, type MetricFormat, type ReportEntity } from '$lib/report-metrics';
import { fieldColumnKey, type ReportChart, type ReportSpec, type TimePreset, type TimeRange } from '$lib/report-spec';

export type CompareWindow = { from: string; to: string };

/** How the previous window sits against this one. */
export type CompareAlign = 'before' | 'weeks' | 'months';

export type CompareWindows = {
	current: CompareWindow;
	previous: CompareWindow;
	/** `before`: the same length just before. `weeks` / `months`: shifted back by `shift` weeks / months. */
	align: CompareAlign;
	shift: number;
	/** A custom range that ran past now was cut off at now. */
	clamped: boolean;
	/** The preset the windows came from (for the plain-words line), or null for a custom range. */
	preset: Exclude<TimePreset, 'all'> | null;
	/**
	 * #843: the report's periods are local to this zone (Settings → Timezone): the previous window
	 * was shifted by local weeks / months, and the plain-words line shows local dates.
	 */
	zone?: string;
};

/**
 * Percent for counts, points for rates, `new` (previous 0), `no_data` (no previous value),
 * `partial` (a week or month not whole in one of the windows), null (no value to compare).
 */
export type ChangeValue = number | 'new' | 'no_data' | 'partial' | null;

export type CompareUnit = 'percent' | 'points';

export type CompareMetric = { key: string; label: string; format: MetricFormat; better: Better; unit: CompareUnit; blankWhenAbsent?: boolean; cents?: boolean };

/** `better` is set only when this row's direction differs from the metric's (a lost stage). */
export type CompareCell = { previous: number | null; change: ChangeValue; better?: Better };

export type CompareMode = 'keyed' | 'position' | 'summary';

export type NotComparable = { key: string; label: string; reason: string };

export type ReportComparison = {
	current: CompareWindow;
	previous: CompareWindow;
	align: CompareAlign;
	shift: number;
	clamped: boolean;
	/** The preset the windows came from, or null for a custom range (display only). */
	preset: Exclude<TimePreset, 'all'> | null;
	/** #843: the windows' zone when the report's periods are local (display: local dates). */
	zone?: string;
	mode: CompareMode;
	/** The column rows are matched on (keyed / position by time), else null. */
	key: string | null;
	/** The numbers that get a previous value and a change. */
	metrics: CompareMetric[];
	/** The numbers left out, each with its one-line reason. */
	notComparable: NotComparable[];
	/** Parallel to `result.rows` (empty in summary mode): per compared column. */
	rows: Record<string, CompareCell>[];
	/** Keyed mode, both periods complete: groups found only in the previous period (this period reads 0, a rate blank). */
	onlyPrevious: {
		label: string;
		current: Record<string, number | null>;
		cells: Record<string, CompareCell>;
		/** The row's other text columns from the previous period (pipeline movement's Kind). */
		fields: Record<string, string>;
		/** #833: the row's `rowKeys` identity, when the result has them. */
		rowKey?: string;
	}[];
	/** Summary mode: row count, totals of additive counts and pooled rates. */
	summary: (CompareMetric & { current: number | null; previous: number | null; change: ChangeValue })[];
	previousTotal: number;
	/** A period had more rows than the run returned. */
	partial: boolean;
	/** Some rows have no known previous value (the previous result was cut by the row limit). */
	incomplete: boolean;
	/** Plain notes for the reader, e.g. recent sends still collecting opens. */
	notes: string[];
	/** Nothing in the report can be compared. */
	nothing: boolean;
};

type Column = { key: string; label: string; format: MetricFormat; windowed?: boolean; notComparable?: string; blankWhenAbsent?: boolean; cents?: boolean };

/** The parts of a report result the comparison reads. */
export type ComparableResult = {
	columns: Column[];
	rows: Record<string, unknown>[];
	total: number;
	truncated: boolean;
	rowLabel?: { one: string; many: string };
	/** Row identities to match on when they aren't the key column (pipeline movement: stage ids). */
	rowKeys?: string[];
	/** #888: a rate's own counts over every row, when no column shows its denominator (`ReportResult`). */
	rateTotals?: Record<string, { num: number; den: number }>;
};

const TIME_KEYS = new Set(['week', 'month', 'day']);

/** Values per row that mean nothing added up over a list (an average, an age, a score, a stage-wide count). */
const NOT_ADDITIVE = new Set(['days_since_engagement', 'engagement_score', 'avg_days_in_stage', 'moves', 'won', 'lost']);

/** #827: a rate in a list summary, rebuilt from its summed numerator and denominator when both are columns. */
export const SUMMARY_RATE_PARTS: Record<string, { num: string; den: string; fine?: boolean }> = {
	open_rate: { num: 'opens', den: 'recipients' },
	click_rate: { num: 'clicks', den: 'recipients' },
	ctor: { num: 'clicks', den: 'opens' },
	unsub_rate: { num: 'unsubs', den: 'recipients', fine: true },
	bounce_rate: { num: 'bounces', den: 'recipients', fine: true },
	complaint_rate: { num: 'spam', den: 'recipients', fine: true }
};

/** Without its parts, a rate is pooled over the rows weighted by the first of these columns present. */
export const SUMMARY_RATE_WEIGHT: Record<string, string[]> = {
	open_rate: ['recipients', 'sent'],
	click_rate: ['recipients', 'sent'],
	unsub_rate: ['recipients'],
	bounce_rate: ['recipients'],
	complaint_rate: ['recipients'],
	resend_open_rate: ['resend_sent']
};

/** Entities whose row count is a figure for the period (rows = records created / sent in it). */
const ROW_COUNT_COMPARABLE: ReadonlySet<ReportEntity> = new Set(['contacts', 'companies', 'campaigns']);

export const ROWS_KEY = '__rows';

export const RECENT_SENDS_NOTE = 'Recent sends are still collecting opens and clicks';

/** Why a rate has no line in a list summary: neither its counts nor a weight column are in the report. */
export const NOT_POOLABLE = "A rate that can only be pooled from its counts, and this report doesn't show them.";

/** Why a number that belongs to the period still has no line in a list summary. */
export const NOT_SUMMABLE = "A value per row that can't be added up over the list, so the list has no total to compare.";

export const NOTHING_COMPARABLE = 'None of the numbers in this report can be compared with the previous period.';

/** #827: how long site page views are kept (= `SITE_EVENTS_MAX_AGE_DAYS`, the nightly prune; a test pins them together). */
export const SITE_RETENTION_DAYS = 180;

// --- what one run can't compare --------------------------------------------------------

export const CONTACTS_COMPARE_NOTE =
	'Counts everyone who joined in each period, including people who have since unsubscribed or been archived';

/** Contact groups that are where people stand today (custom fields can be edited any time). */
const PRESENT_DAY_GROUPS = new Set(['tag', 'list', 'company', 'engagement_tier', 'pipeline_stage']);

/**
 * Contact rules fixed when someone joins: the source, and the created date as an absolute
 * before / after. Subscription is today's state; "created within N days" counts back from today.
 */
function joinTimeRule(rule: { field: string; op: string }): boolean {
	return rule.field === 'source' || (rule.field === 'created' && (rule.op === 'before' || rule.op === 'after'));
}

/** A rule counted back from today ("within N days"), which moves with today, not with each period. */
function relativeRule(rule: { field: string; op: string }): boolean {
	return rule.field === 'created' && rule.op === 'within';
}

export const PRESENT_DAY_GROUP_REASON = 'Groups show where people stand today, not where they stood then.';
export const PRESENT_DAY_FILTER_REASON = 'The filters pick people by where they stand today, not where they stood then.';
export const RELATIVE_FILTER_REASON = 'A filter counted back from today ("within N days") stays fixed to today, so it cuts each period differently.';
export const LIFETIME_THRESHOLD_REASON = 'The minimum-sends threshold counts sends over all time, not where people stood then.';
export const SITE_RETENTION_REASON = `Site visits are kept for ${SITE_RETENTION_DAYS} days, so the earlier period is incomplete.`;

/**
 * #827: why a report's rows can't be picked the same way for an earlier period, or null.
 * - contacts: grouped by a present-day state, a minimum-sends threshold, an entity filter, or a
 *   rule other than source / absolute created date;
 * - campaigns, companies, site pages: any contact rule (it reads the contacts as they are today,
 *   archived left out), and campaigns' "sent within N days";
 * - companies: a company-metric filter (today's hours, issues, billing).
 */
export function presentDayReason(spec: ReportSpec): string | null {
	const rules = spec.filters.rules as { field: string; op: string }[];
	if (rules.some(relativeRule)) return RELATIVE_FILTER_REASON;
	switch (spec.entity) {
		case 'contacts':
			if (spec.groupBy && (PRESENT_DAY_GROUPS.has(spec.groupBy) || fieldColumnKey(spec.groupBy))) return PRESENT_DAY_GROUP_REASON;
			if (spec.thresholds?.minSent != null) return LIFETIME_THRESHOLD_REASON;
			if (spec.entityFilters?.length || !rules.every(joinTimeRule)) return PRESENT_DAY_FILTER_REASON;
			return null;
		case 'campaigns':
			if (spec.entityFilters?.some((filter) => filter.field === 'sent_at' && filter.op === 'within')) return RELATIVE_FILTER_REASON;
			return rules.length ? PRESENT_DAY_FILTER_REASON : null;
		case 'companies':
			return rules.length || spec.entityFilters?.some((filter) => filter.field !== 'name') ? PRESENT_DAY_FILTER_REASON : null;
		case 'site_pages':
			return rules.length ? PRESENT_DAY_FILTER_REASON : null;
		case 'pipeline':
		case 'segments':
			return null;
		default: {
			const never: never = spec.entity;
			return never;
		}
	}
}

/**
 * #827: how far before the retention cut-off a previous window may start. The nightly prune
 * deletes page views older than {@link SITE_RETENTION_DAYS} days counted from when it runs, so
 * everything since now minus that is still there; a window starting at most a minute earlier
 * (Last 90 days' previous window starts one second earlier) may miss at most that minute.
 */
export const SITE_RETENTION_GRACE_MS = 60_000;

/** Whether the previous window reaches past the site-data retention. */
export function beforeSiteRetention(windows: Pick<CompareWindows, 'previous'>, now: Date): boolean {
	const kept = now.getTime() - SITE_RETENTION_DAYS * 86_400_000;
	return utcMs(windows.previous.from) < kept - SITE_RETENTION_GRACE_MS;
}

/**
 * #827: numbers this run can't compare though the catalog says they belong to the period:
 * rows picked by where people stand today ({@link presentDayReason}), and site data from before
 * the {@link SITE_RETENTION_DAYS}-day retention (the prune drops older page views).
 */
export function compareOverrides(spec: ReportSpec, windows: Pick<CompareWindows, 'previous'>, now: Date): Record<string, string> {
	const out: Record<string, string> = {};
	const present = presentDayReason(spec);
	if (present) {
		for (const key of [...spec.columns, ROWS_KEY]) out[key] = present;
	}
	if (beforeSiteRetention(windows, now)) {
		if (spec.entity === 'site_pages') for (const key of spec.columns) out[key] = out[key] ?? SITE_RETENTION_REASON;
		if (spec.entity === 'contacts' && spec.columns.includes('site_visits')) out.site_visits = out.site_visits ?? SITE_RETENTION_REASON;
	}
	return out;
}

/**
 * #827: whether a compared contacts report counts everyone who joined (unsubscribed and archived
 * included) in both passes. Only when a comparison of its people actually runs: nothing blocks it
 * and something is compared (the row count of a list, the Contacts count, or site visits).
 */
export function widensContacts(spec: ReportSpec, windows: Pick<CompareWindows, 'previous'>, now: Date): boolean {
	if (spec.entity !== 'contacts' || presentDayReason(spec)) return false;
	if (!spec.groupBy || spec.columns.includes('contacts')) return true;
	return spec.columns.includes('site_visits') && !beforeSiteRetention(windows, now);
}

// --- windows --------------------------------------------------------------------------

const DAY = 86_400_000;

function sqliteTime(ms: number): string {
	return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

function utcMs(value: string): number {
	const s = value.trim();
	const iso = s.includes('T') ? s : s.replace(' ', 'T');
	return Date.parse(/[zZ]|[+-]\d{2}:\d{2}$/.test(iso) ? iso : `${iso}Z`);
}

/** The start of a preset window ending at `now` (12 months = the calendar 12 months back). */
function presetStart(preset: Exclude<TimePreset, 'all'>, now: number): number {
	switch (preset) {
		case '7d':
			return now - 7 * DAY;
		case '30d':
			return now - 30 * DAY;
		case '90d':
			return now - 90 * DAY;
		case '12m':
			return addMonths(now, -12);
		default: {
			const never: never = preset;
			return never;
		}
	}
}

/** `ms` moved by whole calendar months, the day kept (or the month's last day when it has fewer). */
function addMonths(ms: number, months: number): number {
	const d = new Date(ms);
	const day = d.getUTCDate();
	d.setUTCDate(1);
	d.setUTCMonth(d.getUTCMonth() + months);
	const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
	d.setUTCDate(Math.min(day, last));
	return d.getTime();
}

/** The first second of a UTC month. */
function isMonthStart(ms: number): boolean {
	const d = new Date(ms);
	return d.getUTCDate() === 1 && d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0;
}

/** The last second of a UTC month. */
function isMonthEnd(ms: number): boolean {
	const next = new Date(ms + 1000);
	return next.getUTCDate() === 1 && next.getUTCHours() === 0 && next.getUTCMinutes() === 0 && next.getUTCSeconds() === 0;
}

/**
 * This window and the previous one, as UTC `YYYY-MM-DD HH:MM:SS`, from one clock reading.
 * A preset ends at `now`; a custom range is used as given, but cut off at `now` when it runs
 * past it (so a part-finished period is never set against a whole one). The previous window:
 * - by default the same length, ending one second before this one starts;
 * - grouped by week: this window moved back by whole weeks (floor(length ÷ 7 days), at least
 *   one: 364 days for 12 months, 28 for 30 days, 84 for 90 days, 7 for 7 days), so every week
 *   lines up with the same weekday span;
 * - grouped by month: moved back by whole calendar months (the length in months, rounded, at
 *   least one), so months line up with months.
 * Null for no range, All time, or a range that starts after now.
 */
export function comparisonWindows(
	range: TimeRange | undefined,
	now: Date,
	opts: { groupBy?: string | null; zone?: string } = {}
): CompareWindows | null {
	if (!range) return null;
	const nowMs = Math.floor(now.getTime() / 1000) * 1000;
	let from: number;
	let to: number;
	let clamped = false;
	const preset = 'preset' in range && range.preset !== 'all' ? range.preset : null;
	if ('preset' in range) {
		if (range.preset === 'all') return null;
		from = Math.floor(presetStart(range.preset, nowMs) / 1000) * 1000;
		to = nowMs;
	} else {
		from = utcMs(range.from);
		to = utcMs(range.to);
		if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return null;
		if (from > nowMs) return null;
		if (to > nowMs) {
			to = nowMs;
			clamped = true;
		}
	}
	const current = { from: sqliteTime(from), to: sqliteTime(to) };
	const zone = opts.zone;
	if (zone) {
		// #843: shift on the local wall clock, then read the previous edges back as UTC instants.
		const wall = (ms: number) => ms + tzOffsetMinutes(zone, new Date(ms)) * 60_000;
		const shifted = previousWindow(wall(from), wall(to), opts.groupBy ?? null);
		// The plain "just before" window always ends the second before this one starts, so the two
		// touch whatever the offsets did in between. Its start, like every other edge, is read back
		// from the wall clock, so it is as long in local time as this one (1 to 30 April against
		// 2 to 31 March, each from local midnight, even across a daylight-saving change).
		const prevTo = shifted.align === 'before' ? from - 1000 : fromWall(shifted.to, zone);
		const prevFrom = fromWall(shifted.from, zone);
		const previous = { from: sqliteTime(prevFrom), to: sqliteTime(prevTo) };
		return { current, previous, align: shifted.align, shift: shifted.shift, clamped, preset, zone };
	}
	const shifted = previousWindow(from, to, opts.groupBy ?? null);
	return { current, previous: { from: sqliteTime(shifted.from), to: sqliteTime(shifted.to) }, align: shifted.align, shift: shifted.shift, clamped, preset };
}

/**
 * #843: a local wall-clock time (ms, read as if UTC) back to its UTC instant in `zone`. 00:00:00 is
 * the day's local start (`localMidnightMs`) and 23:59:59 the second before the next day's, both
 * exact on a 23- or 25-hour day. Any other time: the instant whose local time is that wall time,
 * from the offsets found in two passes (and the offsets 14 hours either side, so both sides of a
 * change are tried). A wall time that occurs twice (the repeated hour in autumn) is its EARLIER
 * occurrence; one that never occurs (the skipped hour in spring) is the LATER candidate, the
 * instant just after the gap.
 */
function fromWall(wallMs: number, zone: string): number {
	const day = new Date(wallMs).toISOString().slice(0, 10);
	const dayStart = Date.parse(`${day}T00:00:00Z`);
	const t = wallMs - dayStart;
	if (t === 0) return localMidnightMs(day, zone);
	if (t === DAY - 1000) return localMidnightMs(new Date(dayStart + DAY).toISOString().slice(0, 10), zone) - 1000;
	const off = (ms: number) => tzOffsetMinutes(zone, new Date(ms)) * 60_000;
	const g1 = wallMs - off(wallMs);
	const g2 = wallMs - off(g1);
	const candidates = [...new Set([g1, g2, wallMs - off(wallMs - 14 * 3_600_000), wallMs - off(wallMs + 14 * 3_600_000)])];
	const exact = candidates.filter((g) => g + off(g) === wallMs);
	return exact.length ? Math.min(...exact) : Math.max(...candidates);
}

/** The previous window's [from, to] (ms, inclusive) for a window, by the rules above. */
function previousWindow(from: number, to: number, groupBy: string | null): { from: number; to: number; align: CompareAlign; shift: number } {
	const length = to - from;
	if (groupBy === 'week') {
		// The end second is inclusive: Monday 00:00 to Sunday 23:59:59 is one whole week.
		const weeks = Math.max(1, Math.floor((length + 1000) / (7 * DAY)));
		const shift = weeks * 7 * DAY;
		// A whole number of weeks long: the shifted end would be this start, so end a second before.
		const prevTo = to - shift === from ? from - 1000 : to - shift;
		return { from: from - shift, to: prevTo, align: 'weeks', shift: weeks };
	}
	if (groupBy === 'month') {
		const months = Math.max(1, Math.round((length + 1000) / (30.4375 * DAY)));
		const prevFrom = addMonths(from, -months);
		// A window ending on a month's last second ends the previous one on its month's last second
		// too, so April compares with the whole of March, not March 1 to 30.
		const wholeMonths = isMonthStart(from) && isMonthEnd(to);
		const shifted = wholeMonths ? addMonths(to + 1000, -months) - 1000 : addMonths(to, -months);
		const prevTo = shifted === from ? from - 1000 : shifted;
		return { from: prevFrom, to: prevTo, align: 'months', shift: months };
	}
	const prevTo = from - 1000;
	return { from: prevTo - length, to: prevTo, align: 'before', shift: 0 };
}

const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The preset's own length in words. */
const PRESET_LENGTH: Record<Exclude<TimePreset, 'all'>, string> = { '7d': '7 days', '30d': '30 days', '90d': '90 days', '12m': '12 months' };

/** "1 Apr 2026" (with `year`) or "1 Apr", from a stored UTC time. Deterministic: no locale. */
function dayText(value: string, year: boolean): string {
	const [y, m, d] = value.slice(0, 10).split('-').map(Number);
	return `${d} ${MONTH_SHORT[(m ?? 1) - 1]}${year ? ` ${y}` : ''}`;
}

/**
 * A window as an owner reads it, UTC dates, inclusive: "1 to 30 Apr 2026", "25 Jun to 23 Sep
 * 2026", "15 Dec 2025 to 14 Jan 2026". With `time` (a custom range that isn't whole days):
 * "1 Apr 2026 09:00 to 15 Apr 2026 17:30 UTC".
 */
export function windowDates(window: CompareWindow, time = false): string {
	if (time) return `${dayText(window.from, true)} ${window.from.slice(11, 16)} to ${dayText(window.to, true)} ${window.to.slice(11, 16)} UTC`;
	const from = window.from.slice(0, 10);
	const to = window.to.slice(0, 10);
	if (from === to) return dayText(to, true);
	if (from.slice(0, 7) === to.slice(0, 7)) return `${Number(from.slice(8, 10))} to ${dayText(to, true)}`;
	return `${dayText(from, from.slice(0, 4) !== to.slice(0, 4))} to ${dayText(to, true)}`;
}

/**
 * #827: the comparison line for the page and the CSV's trailing rows, in plain words.
 * A preset: "Compared with the 90 days before: 25 Jun to 23 Sep 2026. This period: 23 Sep to
 * 22 Dec 2026." (an earlier 90 days when the windows were moved back by whole weeks or months).
 * A custom range: dates only for whole days, a time with UTC otherwise. The API keeps the exact
 * `from` / `to`; this is display text.
 */
export function comparisonLine(windows: Pick<CompareWindows, 'current' | 'previous' | 'preset' | 'zone'>): string {
	const whole = (w: CompareWindow) => w.from.slice(11) === '00:00:00' && w.to.slice(11) === '23:59:59';
	// #843: a zoned comparison reads its windows as local dates and times (no "UTC").
	const zone = windows.zone;
	const shown = (w: CompareWindow): CompareWindow => (zone ? { from: wallText(w.from, zone), to: wallText(w.to, zone) } : w);
	const cur = shown(windows.current);
	const prev = shown(windows.previous);
	const time = windows.preset == null && !(whole(cur) && whole(prev));
	const strip = (text: string) => (zone ? text.replace(/ UTC$/, '') : text);
	const previous = strip(windowDates(prev, time));
	const current = strip(windowDates(cur, time));
	if (windows.preset) {
		const length = PRESET_LENGTH[windows.preset];
		const adjacent = utcMs(windows.previous.to) + 1000 === utcMs(windows.current.from);
		return `Compared with ${adjacent ? `the ${length} before` : `an earlier ${length}`}: ${previous}. This period: ${current}.`;
	}
	return `Compared with ${previous}. This period: ${current}.`;
}

/** #843: a stored UTC time as the local wall-clock time in `zone`, same format. */
function wallText(value: string, zone: string): string {
	const ms = utcMs(value);
	return sqliteTime(ms + tzOffsetMinutes(zone, new Date(ms)) * 60_000);
}

/**
 * A window in words, UTC: whole days as "2026-03-01 to 2026-03-31", else with the time,
 * "2026-05-16 12:00 to 2026-06-15 12:00", so the previous end never looks like this start.
 */
export function windowText(window: CompareWindow): string {
	const wholeDays = window.from.slice(11) === '00:00:00' && window.to.slice(11) === '23:59:59';
	if (wholeDays) return `${window.from.slice(0, 10)} to ${window.to.slice(0, 10)}`;
	return `${window.from.slice(0, 16)} to ${window.to.slice(0, 16)}`;
}

/** One plain sentence on how the windows line up (empty for the plain "just before" case). */
export function alignText(windows: Pick<CompareWindows, 'align' | 'shift' | 'clamped' | 'current' | 'previous'>): string {
	const parts: string[] = [];
	const days = (w: CompareWindow) => Math.round((utcMs(w.to) + 1000 - utcMs(w.from)) / DAY);
	if (windows.clamped) parts.push('The range runs past today, so both periods are cut off at now.');
	if (windows.align === 'weeks') {
		parts.push(`Each week is compared with the week ${windows.shift} ${windows.shift === 1 ? 'week' : 'weeks'} earlier, so weeks line up.`);
	} else if (windows.align === 'months') {
		parts.push(`Each month is compared with the month ${windows.shift} ${windows.shift === 1 ? 'month' : 'months'} earlier.`);
		const now = days(windows.current);
		const before = days(windows.previous);
		if (now !== before) parts.push(`The periods differ in length (${now} and ${before} days), as calendar months do.`);
	}
	return parts.join(' ');
}

// --- change ---------------------------------------------------------------------------

export function unitFor(format: MetricFormat): CompareUnit {
	return format === 'pct' ? 'points' : 'percent';
}

function round(value: number, places: number): number {
	const f = 10 ** places;
	const out = Math.round(value * f) / f;
	return Object.is(out, -0) ? 0 : out;
}

/** The change from `previous` to `current`. Counts in percent (one decimal), rates in points (two). */
export function changeBetween(current: number | null, previous: number | null, unit: CompareUnit): ChangeValue {
	if (previous == null) return 'no_data';
	if (current == null) return null;
	if (unit === 'points') return round(current - previous, 2);
	if (previous === 0) return current === 0 ? 0 : 'new';
	return round(((current - previous) / Math.abs(previous)) * 100, 1);
}

/** The change as a table cell: "+12.5%", "-3 pts", "New", "No earlier data", "Partial", "n/a". */
export function changeText(change: ChangeValue, unit: CompareUnit): string {
	if (change === 'new') return 'New';
	if (change === 'no_data') return 'No earlier data';
	if (change === 'partial') return 'Partial';
	if (change == null) return 'n/a';
	const sign = change > 0 ? '+' : '';
	return unit === 'points' ? `${sign}${change} pts` : `${sign}${change}%`;
}

/**
 * Which way is good for this cell: the row's own direction when it has one, also when that is a
 * deliberate null (no direction: no word and no colour), else the metric's.
 */
export function cellBetter(metric: Pick<CompareMetric, 'better'>, cell: Pick<CompareCell, 'better'> | null | undefined): Better {
	return cell?.better !== undefined ? cell.better : metric.better;
}

/** Whether the change is good news, bad news or neither (for a tone and the words). */
export function changeTone(change: ChangeValue, better: Better): 'better' | 'worse' | null {
	if (typeof change !== 'number' || change === 0 || better == null) return null;
	return (change > 0) === (better === 'up') ? 'better' : 'worse';
}

function valueText(value: number, format: MetricFormat): string {
	if (format === 'pct') return `${value}%`;
	if (format === 'currency') return value.toLocaleString('en-US');
	return String(value);
}

/** One sentence for a summary number: "Up 25% from 40 the period before (better)". */
export function changeSentence(metric: Pick<CompareMetric, 'format' | 'better' | 'unit'>, cell: CompareCell): string {
	const { change, previous } = cell;
	if (change === 'no_data') return 'No earlier data';
	if (change === 'partial') return 'Partial period: not compared';
	if (change === 'new') return 'None in the earlier period';
	if (change == null) return previous == null ? 'Not known for the period before' : `No value now, ${valueText(previous, metric.format)} the period before`;
	const before = previous == null ? '' : ` from ${valueText(previous, metric.format)} the period before`;
	if (change === 0) return `No change${before}`;
	const amount = metric.unit === 'points' ? `${Math.abs(change)} pts` : `${Math.abs(change)}%`;
	const tone = changeTone(change, cellBetter(metric, cell));
	return `${change > 0 ? 'Up' : 'Down'} ${amount}${before}${tone ? ` (${tone})` : ''}`;
}

// --- merge ----------------------------------------------------------------------------

function numberOf(value: unknown): number | null {
	if (value == null || value === '') return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}

/** Split a result's numbers into the ones compared and the ones left out (with why). */
export function splitComparable(
	columns: Column[],
	key: string | null,
	entity: ReportEntity,
	override: Record<string, string> = {}
): { metrics: CompareMetric[]; notComparable: NotComparable[] } {
	const metrics: CompareMetric[] = [];
	const notComparable: NotComparable[] = [];
	for (const column of columns) {
		if (column.key === key || column.format === 'text' || column.format === 'date') continue;
		const verdict = override[column.key]
			? { comparable: false, reason: override[column.key]! }
			: column.windowed === true
				? { comparable: true, reason: null }
				: column.windowed === false
					? { comparable: false, reason: column.notComparable ?? metricComparability(entity, column.key).reason }
					: metricComparability(entity, column.key);
		if (verdict.comparable) {
			metrics.push({ key: column.key, label: column.label, format: column.format, better: betterDirection(column.key), unit: unitFor(column.format), ...(column.blankWhenAbsent ? { blankWhenAbsent: true } : {}), ...(column.cents ? { cents: true } : {}) });
		} else {
			notComparable.push({ key: column.key, label: column.label, reason: verdict.reason ?? '' });
		}
	}
	return { metrics, notComparable };
}

/** A value missing from a period: a count is 0 there (when the period had any data), a rate (or a `blankWhenAbsent` column, #880) is blank. */
function missing(metric: CompareMetric, hadData: boolean): number | null {
	return hadData && metric.format !== 'pct' && !metric.blankWhenAbsent ? 0 : null;
}

type Direction = (row: Record<string, unknown>, key: string) => Better | undefined;

function cellsFor(
	metrics: CompareMetric[],
	current: Record<string, unknown> | null,
	previous: Record<string, unknown> | null,
	opts: { previousHadData: boolean; currentHadData?: boolean; unknown?: boolean; partial?: boolean; direction?: Direction }
): Record<string, CompareCell> {
	const out: Record<string, CompareCell> = {};
	const source = current ?? previous;
	for (const metric of metrics) {
		const prev = previous ? numberOf(previous[metric.key]) : opts.unknown ? null : missing(metric, opts.previousHadData);
		const cur = current ? numberOf(current[metric.key]) : missing(metric, opts.currentHadData ?? true);
		const change: ChangeValue = opts.partial ? 'partial' : opts.unknown && !previous ? null : changeBetween(cur, prev, metric.unit);
		const cell: CompareCell = { previous: prev, change };
		const better = source && opts.direction ? opts.direction(source, metric.key) : undefined;
		if (better !== undefined && better !== metric.better) cell.better = better;
		out[metric.key] = cell;
	}
	return out;
}

function dayIndex(value: string): number | null {
	const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
	if (!m) return null;
	return Math.round(Date.UTC(+m[1], +m[2] - 1, +m[3]) / DAY);
}

function monthIndex(value: string): number | null {
	const m = /^(\d{4})-(\d{2})/.exec(value);
	return m ? +m[1] * 12 + +m[2] - 1 : null;
}

/** Monday on or before a day index (day 0 = 1970-01-01, a Thursday). */
function mondayOf(day: number): number {
	return day - ((day + 3) % 7);
}

type Unit = 'week' | 'month' | 'day';

function unitOf(key: string, label: unknown): Unit {
	if (key === 'month' || /^\d{4}-\d{2}$/.test(String(label ?? ''))) return 'month';
	return key === 'week' ? 'week' : 'day';
}

/**
 * The first bucket index of a window (a Monday's day index, a month index, a day index). With
 * `zone` (#843) the window's start is read as a local day in that zone.
 */
function startIndex(unit: Unit, windowFrom: string, zone?: string): number | null {
	const from = zone ? localDayOf(utcMs(windowFrom), zone) : windowFrom;
	if (unit === 'month') return monthIndex(from);
	const day = dayIndex(from);
	if (day == null) return null;
	return unit === 'week' ? mondayOf(day) : day;
}

/** A bucket's index from its label (week = its Monday's day index). */
function bucketIndex(unit: Unit, label: unknown): number | null {
	const text = String(label ?? '');
	if (unit === 'month') return monthIndex(text);
	const day = dayIndex(text);
	if (day == null) return null;
	return unit === 'week' ? mondayOf(day) : day;
}

/** How many buckets a bucket index sits after the window's first bucket. */
function offsetFrom(unit: Unit, index: number, start: number): number {
	return unit === 'week' ? Math.round((index - start) / 7) : index - start;
}

/**
 * UTC ms bounds [start, end] (end = last second) of a bucket index. With `zone` (#843) the bucket
 * is a local day, week or month in that zone, each edge at the offset in force then.
 */
function bucketBounds(unit: Unit, index: number, zone?: string): { start: number; end: number } {
	let start: number;
	let next: number;
	if (unit === 'month') {
		const y = Math.floor(index / 12);
		const m = index % 12;
		start = Date.UTC(y, m, 1);
		next = Date.UTC(y, m + 1, 1);
	} else {
		start = index * DAY;
		next = start + (unit === 'week' ? 7 : 1) * DAY;
	}
	if (zone) {
		const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
		start = localMidnightMs(day(start), zone);
		next = localMidnightMs(day(next), zone);
	}
	return { start, end: next - 1000 };
}

/** Whether a bucket lies wholly inside the window. */
function whole(unit: Unit, index: number, window: CompareWindow, zone?: string): boolean {
	const { start, end } = bucketBounds(unit, index, zone);
	return start >= utcMs(window.from) && end <= utcMs(window.to);
}

/** The bucket index `offset` buckets after `start`. */
function indexAt(unit: Unit, start: number, offset: number): number {
	return unit === 'week' ? start + offset * 7 : start + offset;
}

export type AttachOptions = {
	windows: CompareWindows;
	/** The column rows are matched on: a group key, or null for an ungrouped report. */
	key: string | null;
	chart: ReportChart;
	entity: ReportEntity;
	/** The previous run was restricted to this period's groups, so a group it lacks had nothing then. */
	previousExact?: boolean;
	/** A row's own good direction for a metric (a lost stage: fewer is better). */
	direction?: Direction;
	notes?: string[];
	/**
	 * Numbers that this particular run can't compare, with the reason (a contacts count grouped by
	 * where people stand today, site data older than its retention). `__rows` covers the row count.
	 */
	override?: Record<string, string>;
	/**
	 * #843: the rows' days, weeks or months are local to this zone (Settings → Timezone), not UTC:
	 * position matching and the Partial check use their local edges.
	 */
	zone?: string;
};

/** Whether a run with this key compares row by row against groups (and not by position or as a list). */
export function compareModeFor(key: string | null): CompareMode {
	if (!key || key === 'campaign') return 'summary';
	return TIME_KEYS.has(key) ? 'position' : 'keyed';
}

/**
 * A group's identity: type and value, so a custom field's number 5 and text "5" (two groups in
 * SQLite) never share a previous value. 5 and 5.0 both come back as the number 5, one group.
 */
function identityOf(value: unknown): string {
	return `${typeof value}:${String(value)}`;
}

function identities(result: ComparableResult, key: string): string[] {
	return result.rowKeys ?? result.rows.map((row) => identityOf(row[key] ?? ''));
}

/**
 * The values the engine restricts a previous run to: this period's group keys, as the query
 * returned them (a number stays a number, so SQL compares 5.0 with 5 as equal), one per identity.
 */
export function currentGroupKeys(result: ComparableResult, key: string): unknown[] {
	if (result.rowKeys) return [...new Set(result.rowKeys)];
	const seen = new Map<string, unknown>();
	for (const row of result.rows) {
		const value = row[key] ?? '';
		if (!seen.has(identityOf(value))) seen.set(identityOf(value), value);
	}
	return [...seen.values()];
}

/**
 * Merge a previous-period run into the current one: `current` comes back with `compare` set,
 * its columns and rows untouched.
 */
export function attachComparison<T extends ComparableResult>(current: T, previous: ComparableResult, opts: AttachOptions): T & { compare: ReportComparison } {
	const asked = opts.key && current.columns.some((column) => column.key === opts.key) ? opts.key : null;
	const mode = compareModeFor(asked);
	const key = mode === 'summary' ? null : asked;
	const override = opts.override ?? {};
	const { metrics, notComparable } = splitComparable(current.columns, key, opts.entity, override);
	// A pass that ran in full and found nothing for a group is a real 0, not missing data. Where the
	// previous result was cut, a missing group is unknown instead (`unknown` below).
	const previousHadData = true;
	const comparison: ReportComparison = {
		current: opts.windows.current,
		previous: opts.windows.previous,
		align: opts.windows.align,
		shift: opts.windows.shift,
		clamped: opts.windows.clamped,
		preset: opts.windows.preset,
		...(opts.zone ?? opts.windows.zone ? { zone: opts.zone ?? opts.windows.zone } : {}),
		mode,
		key,
		metrics: mode === 'summary' ? [] : metrics,
		notComparable,
		rows: [],
		onlyPrevious: [],
		summary: [],
		previousTotal: previous.total,
		partial: current.truncated || previous.truncated,
		incomplete: false,
		notes: [...(opts.notes ?? [])],
		nothing: false
	};
	const direction = opts.direction;

	if (mode === 'summary') {
		const rowsReason = override[ROWS_KEY];
		comparison.summary = summarize(current, previous, metrics, opts.entity, rowsReason == null);
		if (rowsReason && ROW_COUNT_COMPARABLE.has(opts.entity)) {
			notComparable.unshift({ key: ROWS_KEY, label: rowsLabel(current), reason: rowsReason });
		}
		// A per-row value (an average, an age, a stage-wide count) can't be added up over a list.
		if (!comparison.partial) {
			for (const metric of metrics) {
				if (comparison.summary.some((item) => item.key === metric.key)) continue;
				if (sameAsRowCount(metric.key, opts.entity)) continue;
				notComparable.push({ key: metric.key, label: metric.label, reason: metric.format === 'pct' ? NOT_POOLABLE : NOT_SUMMABLE });
			}
		}
		comparison.nothing = metrics.length === 0 && comparison.summary.length === 0;
	} else if (mode === 'keyed' && key) {
		// Complete: the previous result holds every group it had (restricted to ours, or not cut).
		const complete = opts.previousExact === true || !previous.truncated;
		const prevIds = identities(previous, key);
		const byKey = new Map<string, Record<string, unknown>>();
		previous.rows.forEach((row, i) => byKey.set(prevIds[i]!, row));
		const seen = new Set<string>();
		const ids = identities(current, key);
		comparison.rows = current.rows.map((row, i) => {
			const id = ids[i]!;
			seen.add(id);
			const prev = byKey.get(id) ?? null;
			if (!prev && !complete) comparison.incomplete = true;
			return cellsFor(metrics, row, prev, { previousHadData, unknown: !complete, direction });
		});
		// Only when neither period was cut: a cut run may hold the group further down.
		if (!current.truncated && !previous.truncated && opts.previousExact !== true) {
			previous.rows.forEach((row, i) => {
				const id = prevIds[i]!;
				if (seen.has(id)) return;
				const now: Record<string, number | null> = {};
				for (const metric of metrics) now[metric.key] = missing(metric, true);
				const fields: Record<string, string> = {};
				for (const column of previous.columns) {
					if (column.key !== key && column.format === 'text' && row[column.key] != null) fields[column.key] = String(row[column.key]);
				}
				comparison.onlyPrevious.push({
					label: String(row[key] ?? ''),
					current: now,
					cells: cellsFor(metrics, null, row, { previousHadData: true, direction }),
					fields,
					// #833: the row's identity when the result gives one (two groups can share a label).
					...(previous.rowKeys ? { rowKey: id } : {})
				});
			});
		}
		comparison.nothing = metrics.length === 0;
	} else if (key) {
		const unit = unitOf(key, current.rows[0]?.[key] ?? previous.rows[0]?.[key]);
		const zone = opts.zone ?? opts.windows.zone;
		const curStart = startIndex(unit, opts.windows.current.from, zone);
		const prevStart = startIndex(unit, opts.windows.previous.from, zone);
		const byOffset = new Map<number, Record<string, unknown>>();
		if (prevStart != null) {
			for (const row of previous.rows) {
				const index = bucketIndex(unit, row[key]);
				if (index == null) continue;
				const at = offsetFrom(unit, index, prevStart);
				if (!byOffset.has(at)) byOffset.set(at, row);
			}
		}
		comparison.rows = current.rows.map((row) => {
			const index = bucketIndex(unit, row[key]);
			if (index == null || curStart == null || prevStart == null) {
				return cellsFor(metrics, row, null, { previousHadData, unknown: true });
			}
			const at = offsetFrom(unit, index, curStart);
			const partial =
				!whole(unit, index, opts.windows.current, zone) || !whole(unit, indexAt(unit, prevStart, at), opts.windows.previous, zone);
			const prev = byOffset.get(at) ?? null;
			const unknown = !prev && previous.truncated;
			if (unknown) comparison.incomplete = true;
			return cellsFor(metrics, row, prev, { previousHadData, unknown, partial });
		});
		comparison.nothing = metrics.length === 0;
	}
	return { ...current, compare: comparison };
}

function rowsLabel(current: ComparableResult): string {
	const label = current.rowLabel?.many ?? 'rows';
	return label.charAt(0).toUpperCase() + label.slice(1);
}

/** A contacts list's Contacts column is 1 per row: its total is the row count, shown once. */
function sameAsRowCount(key: string, entity: ReportEntity): boolean {
	return entity === 'contacts' && key === 'contacts';
}

function summarize(
	current: ComparableResult,
	previous: ComparableResult,
	metrics: CompareMetric[],
	entity: ReportEntity,
	rowsComparable: boolean
): ReportComparison['summary'] {
	const out: ReportComparison['summary'] = [];
	if (ROW_COUNT_COMPARABLE.has(entity) && rowsComparable) {
		const rowsMetric: CompareMetric = { key: ROWS_KEY, label: rowsLabel(current), format: 'count', better: null, unit: 'percent' };
		out.push({ ...rowsMetric, current: current.total, previous: previous.total, change: changeBetween(current.total, previous.total, 'percent') });
	}
	// Totals need every row of both periods; a run cut by the row limit compares its count only.
	if (current.truncated || previous.truncated) return out;
	const has = (key: string) => current.columns.some((column) => column.key === key);
	for (const metric of metrics) {
		if (sameAsRowCount(metric.key, entity)) continue;
		if (metric.format === 'pct') {
			const totals = current.rateTotals?.[metric.key];
			if (totals) {
				const before = previous.rateTotals?.[metric.key];
				const fine = FINE_RATE_KEYS.has(metric.key);
				const cur = reportPct(totals.num, totals.den, fine);
				const prev = before ? reportPct(before.num, before.den, fine) : null;
				out.push({ ...metric, current: cur, previous: prev, change: changeBetween(cur, prev, 'points') });
				continue;
			}
			const parts = SUMMARY_RATE_PARTS[metric.key];
			if (parts && has(parts.num) && has(parts.den)) {
				const cur = ratio(current.rows, parts.num, parts.den, parts.fine);
				const prev = previous.rows.length ? ratio(previous.rows, parts.num, parts.den, parts.fine) : null;
				out.push({ ...metric, current: cur, previous: prev, change: changeBetween(cur, prev, 'points') });
				continue;
			}
			const weight = (SUMMARY_RATE_WEIGHT[metric.key] ?? []).find(has);
			if (!weight) continue;
			const cur = pooled(current.rows, metric.key, weight, FINE_RATE_KEYS.has(metric.key));
			const prev = pooled(previous.rows, metric.key, weight, FINE_RATE_KEYS.has(metric.key));
			out.push({ ...metric, current: cur, previous: prev, change: changeBetween(cur, prev, 'points') });
			continue;
		}
		if (NOT_ADDITIVE.has(metric.key)) continue;
		const cur = sum(current.rows, metric.key);
		// Both periods ran in full here, so no rows before is a real 0.
		const prev = sum(previous.rows, metric.key);
		out.push({ ...metric, current: cur, previous: prev, change: changeBetween(cur, prev, 'percent') });
	}
	return out;
}

function sum(rows: Record<string, unknown>[], key: string): number {
	let total = 0;
	for (const row of rows) total += numberOf(row[key]) ?? 0;
	return Math.round(total * 100) / 100;
}

/** Σ numerator ÷ Σ denominator as a report percent; null when the denominator is 0. */
function ratio(rows: Record<string, unknown>[], num: string, den: string, fine = false): number | null {
	const n = sum(rows, num);
	const d = sum(rows, den);
	if (d <= 0) return null;
	const p = (n / d) * 100;
	const scale = fine && p < 1 ? 100 : 10;
	return Math.round(p * scale) / scale;
}

/**
 * Σ(rate × weight) ÷ Σ weight at the rows' precision; null when nothing was sent. Used only without the rate's parts.
 * #862: exported so the Business review's rates equal a report's summary line exactly.
 */
export function pooled(rows: Record<string, unknown>[], key: string, weight: string, fine = false): number | null {
	let num = 0;
	let den = 0;
	for (const row of rows) {
		const rate = numberOf(row[key]);
		const w = numberOf(row[weight]) ?? 0;
		if (rate == null || w <= 0) continue;
		num += (rate / 100) * w;
		den += w;
	}
	if (den <= 0) return null;
	const p = (num / den) * 100;
	return round(p, fine && p < 1 ? 2 : 1);
}

// --- outputs --------------------------------------------------------------------------

/** "Open rate, previous period" / "Open rate, change". */
export function compareLabel(metric: Pick<CompareMetric, 'label'>, part: 'previous' | 'change'): string {
	return part === 'previous' ? `${metric.label}, previous period` : `${metric.label}, change`;
}

/** "Opens (a running total ...)". The not-comparable numbers, one line each. */
export function notComparableText(item: NotComparable): string {
	return `${item.label}: ${item.reason}`;
}

/** The API shape (snake case), or null without a comparison. */
export function compareJson(compare: ReportComparison | undefined | null): Record<string, unknown> | null {
	if (!compare) return null;
	return {
		current: compare.current,
		previous: compare.previous,
		align: compare.align,
		shift: compare.shift,
		clamped: compare.clamped,
		mode: compare.mode,
		key: compare.key,
		metrics: compare.metrics,
		not_comparable: compare.notComparable,
		rows: compare.rows,
		only_previous: compare.onlyPrevious,
		summary: compare.summary,
		previous_total: compare.previousTotal,
		partial: compare.partial,
		incomplete: compare.incomplete,
		notes: compare.notes,
		nothing: compare.nothing,
		...(compare.nothing ? { nothing_reason: NOTHING_COMPARABLE } : {})
	};
}
