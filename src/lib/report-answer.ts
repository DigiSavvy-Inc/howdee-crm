// #892: the one plain sentence that opens a report. Written from what the page already shows (the
// rows, the row count, the column labels), so it can't disagree with the table and never adds a
// figure. Null = no honest sentence, and the page shows none. Rules: docs/reports.md → The sentence
// at the top. Page only: not in the CSV, the API or the assistant.

import { firstTouchGroups, FIRST_TOUCH_KEY } from '$lib/report-groups';
import type { MetricFormat } from '$lib/report-metrics';
import type { ReportSpec } from '$lib/report-spec';
import { formatCell } from '$lib/report-view';
import type { ReportResult } from '$lib/server/reports/engine';

type Row = Record<string, unknown>;

/** The row (or rows, when level) with the highest or lowest value of a column. */
type Lead = { rows: Row[]; value: number };

function num(value: unknown): number | null {
	if (value == null || value === '') return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}

const has = (result: ReportResult, ...keys: string[]) => keys.every((key) => result.columns.some((column) => column.key === key));

/** A row's name in quotes; null when it has none (no sentence is made about an unnamed row). */
function named(row: Row, ...keys: string[]): string | null {
	for (const key of keys) {
		const text = String(row[key] ?? '').trim();
		if (text) return `“${text}”`;
	}
	return null;
}

/**
 * #905: "a" or "an" before a figure as it is read aloud: an 8%, an 80%, an 11%, an 18%, an 800, an
 * 11,000; a 40%, a 1%, a 110%. A figure that doesn't start with a digit keeps "a".
 */
export function articleFor(shown: string): 'a' | 'an' {
	const digits = /^\d[\d,]*/.exec(shown.trim())?.[0].replace(/,/g, '') ?? '';
	if (!digits) return 'a';
	if (digits[0] === '8') return 'an';
	// Eleven and eighteen (also eleven thousand, eighteen million): the leading group is 11 or 18.
	return digits.length % 3 === 2 && (digits.startsWith('11') || digits.startsWith('18')) ? 'an' : 'a';
}

/** "an 80% open rate". */
export const withArticle = (shown: string) => `${articleFor(shown)} ${shown}`;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The leading row by `key`. Blank values never take part. A list cut by the row limit has a leader
 * only when its rows are in the order of that number (so nothing past the cut can beat it, and a tie
 * that runs to the last row shown is not counted).
 */
function lead(result: ReportResult, rows: Row[], key: string, dir: 'most' | 'least' = 'most'): Lead | null {
	const sign = dir === 'most' ? 1 : -1;
	const known = rows.map((row) => ({ row, value: num(row[key]) })).filter((item): item is { row: Row; value: number } => item.value != null);
	// "Lowest" of one row says nothing.
	if (!known.length || (dir === 'least' && known.length < 2)) return null;
	const best = known.reduce((a, b) => (sign * b.value > sign * a.value ? b : a)).value;
	const top = known.filter((item) => item.value === best);
	if (result.truncated) {
		const ordered = known.every((item, i) => i === 0 || sign * known[i - 1]!.value >= sign * item.value);
		if (!ordered || top.length === known.length) return null;
	}
	return { rows: top.map((item) => item.row), value: best };
}

type Top = {
	/** The columns that name a row, first one with text. */
	by: string[];
	key: string;
	dir?: 'most' | 'least';
	/** What the row has: "the most won deals". */
	what: string;
	/** The value in words; default the cell as the table shows it. */
	value?: (row: Row, shown: string) => string;
	rows?: Row[];
	/** A row that can't be the answer on its own (the smallest ones added together). */
	skip?: (row: Row) => boolean;
};

/** "“Form” has the most won deals: 4 (40% of all won)." */
function top(result: ReportResult, o: Top): string | null {
	if (!has(result, o.key)) return null;
	const best = lead(result, o.rows ?? result.rows, o.key, o.dir);
	if (!best || (o.dir !== 'least' && best.value <= 0)) return null;
	if (o.skip && best.rows.some(o.skip)) return null;
	const column = result.columns.find((item) => item.key === o.key)!;
	const shown = formatCell(best.value, column.format, undefined, column.cents);
	if (best.rows.length > 2) return `${best.rows.length} rows are level on ${o.what}: ${shown} each.`;
	const names = best.rows.map((row) => named(row, ...o.by));
	if (names.some((name) => name == null)) return null;
	if (names.length === 2) return `${names[0]} and ${names[1]} are level on ${o.what}: ${shown} each.`;
	return `${names[0]} has ${o.what}: ${o.value ? o.value(best.rows[0]!, shown) : shown}.`;
}

/** The unit a money column names in its label ("Outstanding (USD)" → " USD"). */
function unitOf(result: ReportResult, key: string): string {
	const m = /\(([A-Z]{3})\)$/.exec(result.columns.find((column) => column.key === key)?.label ?? '');
	return m ? ` ${m[1]}` : '';
}

/** A list of people or deals: how many, in the report's own terms. `total` is the count on the page. */
function listed(result: ReportResult, one: string, many: string, rest: string): string | null {
	if (result.total === 0) return `No ${many} match.`;
	// Marked as cut though every row is here: the app read only part of its contacts, so the count isn't known.
	if (result.truncated && result.total <= result.rows.length) return null;
	return `${plural(result.total, one, many)} ${rest}.`;
}

type Answer = (result: ReportResult) => string | null;

const clickRate =
	(what: string): Answer =>
	(result) =>
		top(result, {
			by: ['subject'],
			key: 'click_rate',
			what,
			rows: result.rows.filter((row) => !row.variant),
			value: (row, shown) => (num(row.recipients) == null ? shown : `${shown} of ${row.recipients} sent`)
		});

const wonDeals =
	(by: string, other: string): Answer =>
	(result) =>
		top(result, {
			by: [by],
			key: 'won_deals',
			what: 'the most won deals',
			skip: (row) => row[by] === other,
			value: (row, shown) => (num(row.share) == null ? shown : `${shown} (${formatCell(row.share, 'pct')} of all won)`)
		});

/** One entry per built-in; a report left out (or null) has no honest one-sentence answer. */
const ANSWERS: Record<string, Answer> = {
	'campaign-performance': clickRate('the highest click rate'),
	'campaign-comparison': clickRate('the highest click rate'),
	'automation-email-performance': clickRate('the highest click rate'),
	'rate-trend': (result) => {
		// The newest week that sent a campaign (a week with none has no rate).
		const row = [...result.rows].reverse().find((item) => num(item.open_rate) != null);
		if (!row || num(row.click_rate) == null) return null;
		const soFar = row.week === result.currentPeriod ? ' so far' : '';
		return `Campaigns sent in the week of ${row.week}, the latest with any, have ${withArticle(formatCell(row.open_rate, 'pct'))} open rate and ${withArticle(formatCell(row.click_rate, 'pct'))} click rate${soFar}.`;
	},
	'best-send-times': (result) => {
		const slots = result.secondary?.rows ?? [];
		if (!slots.length || result.heatmap?.truncated || slots[0]!.count === slots[1]?.count) return null;
		return `More people open or click on ${slots[0]!.slot} than at any other hour: ${plural(Number(slots[0]!.count), 'person', 'people')}.`;
	},
	'most-active-contacts': (result) => top(result, { by: ['name', 'email'], key: 'engagement_score', what: 'the highest engagement score' }),
	'least-active-contacts': (result) => top(result, { by: ['name', 'email'], key: 'open_rate', dir: 'least', what: 'the lowest open rate' }),
	'below-open-rate': (result) => listed(result, 'contact', 'contacts', 'with at least that many sends opened less than the rate above'),
	'clients-not-opening': (result) => listed(result, 'client contact', 'client contacts', 'opened less than the rate above, or not at all in the days above'),
	'never-opened': (result) => listed(result, 'contact', 'contacts', 'sent at least 3 emails never opened or clicked one'),
	'going-cold': (result) => listed(result, 'subscribed contact', 'subscribed contacts', 'moved down to cool or cold in the last 30 days'),
	'tier-mix': (result) => {
		const row = result.rows[result.rows.length - 1];
		if (!row || !has(result, 'hot', 'warm', 'cool', 'cold')) return null;
		const parts = ['hot', 'warm', 'cool', 'cold'].map((tier) => (num(row[tier]) == null ? null : `${row[tier]} ${tier}`));
		if (parts.some((part) => part == null)) return null;
		return `On ${row.day}, the latest day recorded, ${parts.slice(0, 3).join(', ')} and ${parts[3]} contacts were counted.`;
	},
	'score-distribution': (result) => top(result, { by: ['band'], key: 'contacts', what: 'the most contacts', value: (row, shown) => `${shown} (${formatCell(row.share, 'pct')})` }),
	'score-movers': (result) => {
		const first = result.rows[0];
		const change = num(first?.delta);
		if (!first || !change || Math.abs(num(result.rows[1]?.delta) ?? 0) >= Math.abs(change)) return null;
		const name = named(first, 'name', 'email');
		return name ? `${name} moved the most: ${change > 0 ? 'up' : 'down'} ${plural(Math.abs(change), 'point', 'points')}.` : null;
	},
	'score-rule-activity': (result) => top(result, { by: ['rule'], key: 'awarded', what: 'the most points awarded' }),
	'new-contacts-by-week': (result) => {
		const best = lead(result, result.rows, 'contacts');
		if (!best || best.value <= 0 || best.rows.length !== 1) return null;
		return `The week of ${best.rows[0]!.week} brought the most new contacts: ${best.value}.`;
	},
	'new-contacts-by-source': (result) => top(result, { by: ['source'], key: 'contacts', what: 'the most new contacts' }),
	'custom-field-breakdown': (result) => top(result, { by: ['value'], key: 'contacts', what: 'the most contacts' }),
	'audience-growth': (result) => {
		const best = lead(result, result.rows, 'net');
		if (!best) return null;
		const unit = result.rowLabel?.one ?? 'period';
		if (best.value <= 0) return result.rows.every((row) => !num(row.added) && !num(row.lost_total)) ? null : `No ${unit} shown gained more subscribers than it lost.`;
		if (best.rows.length !== 1) return null;
		const row = best.rows[0]!;
		const label = String(row[unit] ?? '');
		if (!label) return null;
		return `${unit === 'week' ? `The week of ${label}` : label} grew the most: ${row.added} added as subscribers, ${row.lost_total} lost, net ${best.value}.`;
	},
	'score-band-changes': (result) => {
		const best = lead(result, result.rows, 'moves');
		if (!best || best.value <= 0 || best.rows.length !== 1) return null;
		return `The week of ${best.rows[0]!.week} had the most tier changes: ${best.value}.`;
	},
	'top-pages': (result) => top(result, { by: ['path'], key: 'views', what: 'the most page views', value: (row, shown) => `${shown}, by ${plural(Number(row.unique_contacts), 'known contact', 'known contacts')}` }),
	'high-intent-visitors': (result) => listed(result, 'contact', 'contacts', 'viewed one of these pages in the days above'),
	'visiting-not-opening': (result) => listed(result, 'contact', 'contacts', 'visited the site but opened and clicked no email in the days above'),
	'traffic-sources': (result) => top(result, { by: ['referrer_host', 'utm_source', 'utm_campaign'], key: 'views', what: 'the most page views' }),
	'form-results': (result) =>
		top(result, { by: ['form'], key: 'new_contacts', what: 'the most submissions that created a contact', value: (row, shown) => `${shown} of its ${row.submissions}` }),
	'form-sources': (result) => top(result, { by: ['source'], key: 'submissions', what: 'the most accepted submissions' }),
	'automation-results': (result) => top(result, { by: ['automation'], key: 'finished', what: 'the most finished passes' }),
	'unsubscribe-reasons': (result) => top(result, { by: ['group'], key: 'unsubs', what: 'the most unsubscribes', value: (_row, shown) => `${shown} ${shown === '1' ? 'person' : 'people'}` }),
	'link-clicks': (result) => top(result, { by: ['link'], key: 'people', what: 'the most people who clicked' }),
	'email-to-won': (result) => {
		const people = (key: string) => {
			const i = result.rowKeys?.indexOf(key) ?? -1;
			return i < 0 ? null : num(result.rows[i]?.people);
		};
		const [sent, clicked, won] = [people('sent'), people('clicked'), people('deal_won')];
		if (!sent || clicked == null || won == null) return null;
		return `Of ${plural(sent, 'person', 'people')} sent an email, ${clicked} clicked and ${won} went on to a won deal.`;
	},
	'segment-health': (result) => top(result, { by: ['name'], key: 'avg_open_rate', what: 'the highest average member open rate' }),
	'pipeline-by-stage': (result) => top(result, { by: ['pipeline_stage'], key: 'cards', what: 'the most deals' }),
	'stage-aging': (result) => {
		const best = lead(result, result.rows, 'avg_days_in_stage');
		if (!best || best.rows.length !== 1) return null;
		const row = best.rows[0]!;
		const name = named(row, 'contact', 'email');
		return name && row.pipeline_stage ? `${name} has been in one stage the longest: ${plural(best.value, 'day', 'days')} in ${row.pipeline_stage}.` : null;
	},
	'pipeline-movement': (result) => top(result, { by: ['stage'], key: 'moves', what: 'the most moves into it' }),
	'pipeline-forecast': (result) => {
		const now = num(result.rows[0]?.deals);
		if (now == null) return null;
		return `${plural(now, 'open deal is', 'open deals are')} expected to close this month, overdue dates included.`;
	},
	'win-rate': (result) => {
		const row = result.rows[0];
		const [won, lost] = [num(row?.won), num(row?.lost)];
		if (!row || won == null || lost == null) return null;
		if (won + lost === 0) return 'No deals were closed in this range.';
		return num(row.win_rate) == null ? null : `${won} won and ${lost} lost: ${withArticle(formatCell(row.win_rate, 'pct'))} win rate.`;
	},
	'wins-by-email': wonDeals('source', 'Other campaigns and automations'),
	'revenue-by-last-touch': wonDeals('touch', 'Other touches'),
	'return-on-spend': (result) => top(result, { by: ['channel'], key: 'return', what: 'the highest return', value: (_row, shown) => `${shown} times its spend` }),
	'stage-conversion': (result) =>
		top(result, {
			by: ['stage'],
			key: 'conversion_rate',
			dir: 'least',
			what: 'the lowest share of deals moving forward',
			value: (row, shown) => `${shown} of the ${row.entered} that entered it`
		}),
	'lost-reasons': (result) => top(result, { by: ['reason'], key: 'lost', what: 'the most lost deals' }),
	'deals-by-owner': (result) => top(result, { by: ['owner'], key: 'open_deals', what: 'the most open deals today' }),
	'next-steps-due': (result) => listed(result, 'open deal', 'open deals', `${result.total === 1 ? 'has' : 'have'} a next step overdue or due in the next 7 days`),
	'clients-by-time': (result) => top(result, { by: ['name'], key: 'hours_30d', what: 'the most hours in the last 30 days' }),
	'clients-by-github': (result) => top(result, { by: ['name'], key: 'issues_opened_30d', what: 'the most issues opened in 30 days' }),
	'effort-vs-engagement': (result) =>
		top(result, {
			by: ['name'],
			key: 'hours_90d',
			what: 'the most hours in 90 days',
			value: (row, shown) => (num(row.avg_open_rate) == null ? shown : `${shown}, and its contacts’ average open rate is ${formatCell(row.avg_open_rate, 'pct')}`)
		}),
	'revenue-per-hour': (result) =>
		top(result, { by: ['name'], key: 'revenue_per_hour', what: 'the most invoiced per hour', value: (_row, shown) => `${shown}${unitOf(result, 'revenue_per_hour')}` }),
	'invoiced-paid-by-month': (result) => {
		const best = has(result, 'paid') ? lead(result, result.rows, 'paid') : null;
		if (!best || best.value <= 0 || best.rows.length !== 1) return null;
		const column = result.columns.find((item) => item.key === 'paid')!;
		return `${best.rows[0]!.month} had the most paid: ${formatCell(best.value, 'currency', undefined, column.cents)}${unitOf(result, 'paid')}.`;
	},
	'money-owed': (result) => top(result, { by: ['name'], key: 'outstanding', what: 'the most outstanding', value: (_row, shown) => `${shown}${unitOf(result, 'outstanding')}` }),
	'sales-cycle': (result) => {
		const i = result.rowKeys?.indexOf('all') ?? -1;
		const row = i < 0 ? null : result.rows[i];
		if (!row || num(row.median_days) == null || !num(row.won_deals)) return null;
		return `The median won deal took ${plural(Number(row.median_days), 'day', 'days')}, over ${plural(Number(row.won_deals), 'win', 'wins')}.`;
	},
	'pipeline-velocity': (result) => {
		const pace = num(result.rows[0]?.deals_per_day);
		return pace == null ? null : `At this range’s pace, expect about ${pace} deals won per day.`;
	},
	'expected-by-month': (result) => top(result, { by: ['bucket'], key: 'deals', what: 'the most open deals' }),
	'stuck-deals': (result) => (result.total ? listed(result, 'open deal', 'open deals', `${result.total === 1 ? 'has' : 'have'} been in the stage longer than usual`) : null)
};

/** The built-ins that can have a sentence (Revenue by first touch included). */
export const ANSWERED_REPORTS: readonly string[] = [...Object.keys(ANSWERS), FIRST_TOUCH_KEY];

const TIME_GROUPS = ['week', 'month', 'day'];
const RANKED: readonly MetricFormat[] = ['count', 'hours', 'currency'];

/** A builder or saved report: only a grouped one, by the column it is sorted on, else its first number. */
function groupedAnswer(spec: ReportSpec, result: ReportResult): string | null {
	const by = spec.groupBy;
	if (!by || TIME_GROUPS.includes(by) || by === 'campaign' || !has(result, by)) return null;
	const ranked = result.columns.filter((column) => column.key !== by && RANKED.includes(column.format));
	const column = ranked.find((item) => item.key === spec.sort?.key) ?? ranked[0];
	return column ? top(result, { by: [by], key: column.key, what: `the highest “${column.label}”` }) : null;
}

/** The sentence for a report, or null. `builtIn` = the built-in's key, null for a builder or saved report. */
export function reportAnswer(builtIn: string | null, spec: ReportSpec, result: ReportResult): string | null {
	if (result.setup || (result.emptyText && result.rows.length === 0)) return null;
	if (builtIn == null) return groupedAnswer(spec, result);
	if (builtIn === FIRST_TOUCH_KEY) {
		// One line per source, as the page shows them.
		const groups = firstTouchGroups(builtIn, result, false);
		return wonDeals('channel', 'Other sources')(groups ? { ...result, rows: groups.map((group) => group.row) } : result);
	}
	return Object.hasOwn(ANSWERS, builtIn) ? ANSWERS[builtIn]!(result) : null;
}
