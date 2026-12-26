// #880: Return on spend. Marketing spend per channel set against Revenue by first touch's figures
// for the same range: new contacts, won deals and the value won. Read-only: nothing here sends,
// schedules, enrolls or writes. Admins only (the built-in is `adminOnly`). Rules: docs/reports.md →
// Marketing spend and return on spend.
//
// The channel grouping, the wins and the value are `firstTouchCredit`'s (attribution.ts): its rows
// split by form are added back together under their stored source, so New contacts and Won deals per
// channel equal Revenue by first touch's for the same range.

import { daysInclusive, spendShare } from '$lib/marketing-spend';
import { localDayOf } from '$lib/contacts-overview';
import { addDays } from '$lib/server/tier-history';
import type { NoticeLayout, PassOptions, ReportColumn, ReportResult } from '$lib/server/reports/engine';
import { firstTouchCredit, SMALL_SAMPLE_WINS, sourceName, UNKNOWN_SOURCE_LABEL } from '$lib/server/reports/attribution';
import { spendOverlapping } from '$lib/server/marketing-spend';

export const SPEND_SHARE_TEXT =
	'An entry that overlaps the range counts for its share of days, both ends included: its days inside the range ÷ all its days. A range that starts or ends partway through a day counts that whole day, and one that runs past today counts up to today. In a comparison, the earlier period counts spend for the same number of days, ending the day before this one starts.';
/** On the report itself: why a custom range can differ from Revenue by first touch's. */
export const CUSTOM_DATES_TEXT =
	'Custom dates here are whole days in Settings → Timezone. Revenue by first touch reads custom dates as UTC days, so for the same dates a contact added or a deal won near midnight can count in one report and not in the other.';
/** Return on spend's memo key: the current period's first day and day count (the previous pass counts as many, just before). */
const CURRENT_DAYS_MEMO = 'return-on-spend:current-days';
export const FUTURE_SPEND_TEXT = 'This range starts after today, so no spend counts yet.';
export const EARLIER_CONTACTS_TEXT = 'Wins in this range may come from contacts who arrived earlier, so a channel you started recently can look worse than it is.';
export const NO_SPEND_TEXT = 'No marketing spend is entered for this range. Add it on Reports → Marketing spend.';
export const NO_ROWS_TEXT = 'No spend, new contacts or won deals in this range.';

export type SpendDays = { fromDay: string; toDay: string };

/**
 * The calendar days a range covers, in `zone`. The last day is never after today, so they are the same
 * whether or not a comparison cut the range off at now. `toDay` is before `fromDay` when the range
 * starts after today.
 */
export function spendDays(from: string, to: string, zone: string, now: Date): SpendDays {
	const day = (v: string) => localDayOf(Date.parse(`${v.replace(' ', 'T')}Z`), zone);
	const today = localDayOf(now.getTime(), zone);
	const last = day(to);
	return { fromDay: day(from), toDay: last < today ? last : today };
}

/** As many days as `count`, ending the day before `firstDay` (none for a count of 0). */
export function daysBefore(firstDay: string, count: number): SpendDays {
	return { fromDay: addDays(firstDay, -count), toDay: addDays(firstDay, -1) };
}

export type SpendChannelRow = {
	key: string;
	source: string;
	label: string;
	/** Minor units, not rounded; null = no entry for this channel overlaps the range. */
	spendMinor: number | null;
	newContacts: number;
	won: number;
	value: number;
	valueKnown: number;
};

/** A ÷ B rounded to cents, or null when there is nothing to divide by (B is 0, or A unknown). */
function per(a: number | null, b: number): number | null {
	if (a == null || b === 0) return null;
	return Math.round((a / b) * 100) / 100;
}

/** The per-channel figures of a range (the report's rows before columns). */
export async function spendChannelRows(db: D1Database, from: string, to: string, days: SpendDays): Promise<{ rows: SpendChannelRow[]; totalWon: number; spendEntries: number }> {
	const [credit, entries] = await Promise.all([
		firstTouchCredit(db, from, to),
		days.toDay < days.fromDay ? Promise.resolve([]) : spendOverlapping(db, days.fromDay, days.toDay)
	]);
	const rows = new Map<string, SpendChannelRow>();
	const rowFor = (source: string) => {
		const key = `s:${source}`;
		let row = rows.get(key);
		if (!row) {
			row = { key, source, label: source === '' ? UNKNOWN_SOURCE_LABEL : sourceName(source), spendMinor: null, newContacts: 0, won: 0, value: 0, valueKnown: 0 };
			rows.set(key, row);
		}
		return row;
	};
	for (const r of credit.rows) {
		if (r.won === 0 && r.newContacts === 0) continue;
		const row = rowFor(r.source ?? '');
		row.won += r.won;
		row.newContacts += r.newContacts;
		row.value += r.value;
		row.valueKnown += r.valueKnown;
	}
	for (const e of entries) {
		const row = rowFor(e.channel);
		row.spendMinor = (row.spendMinor ?? 0) + spendShare(e, days);
	}
	// Two channels that would read the same also show the stored source.
	const byLabel = new Map<string, number>();
	for (const r of rows.values()) byLabel.set(r.label, (byLabel.get(r.label) ?? 0) + 1);
	for (const r of rows.values()) if ((byLabel.get(r.label) ?? 0) > 1) r.label = `${r.label} (source: ${r.source === '' ? 'none' : r.source})`;
	const list = [...rows.values()].sort(
		(a, b) => (b.spendMinor ?? -1) - (a.spendMinor ?? -1) || b.won - a.won || b.newContacts - a.newContacts || a.label.localeCompare(b.label)
	);
	return { rows: list, totalWon: credit.total, spendEntries: entries.length };
}

/** Money figures: a channel absent from a period had no entry there, which is blank, never 0. */
const BLANK_WHEN_ABSENT = new Set(['spend', 'cost_per_new', 'cost_per_won', 'return']);

function col(key: string, label: string, format: ReportColumn['format'], definition: string, compared: boolean | string): ReportColumn {
	return {
		key,
		label,
		format,
		definition,
		...(compared === true ? { windowed: true } : { windowed: false, notComparable: String(compared) }),
		...(BLANK_WHEN_ABSENT.has(key) ? { blankWhenAbsent: true } : {}),
		...(format === 'currency' ? { cents: true } : {})
	};
}

export const SPEND_COLUMNS: readonly ReportColumn[] = [
	{ key: 'channel', label: 'Channel', format: 'text', definition: 'The contact source, with the plain name Revenue by first touch uses; its rows split by form are added together here.' },
	col('spend', 'Spend', 'currency', 'The spend entries for this channel that overlap the range, each counted for its share of days. Blank when no entry overlaps the range.', true),
	col('new_contacts', 'New contacts', 'count', 'Contacts who arrived through this channel in the range and still exist: Revenue by first touch’s New contacts in range.', true),
	col('cost_per_new', 'Cost per new contact', 'currency', 'Spend ÷ New contacts. Blank when there is no spend or no new contact.', true),
	col('won_deals', 'Won deals', 'count', 'Deals won in the range credited to this channel: Revenue by first touch’s Won deals (Win rate’s Won).', true),
	col('cost_per_won', 'Cost per won deal', 'currency', 'Spend ÷ Won deals. Blank when there is no spend or no won deal.', true),
	col(
		'value_won',
		'Value won',
		'currency',
		'The card values of those wins that are still the contact’s current deal and have a value (Revenue by first touch’s Value). Blank when none has a value.',
		'The cards’ value today, not their value when they were won.'
	),
	col('return', 'Return', 'count', 'Value won ÷ Spend, as a multiple: 3 means the wins are worth three times the spend. Blank when there is no spend, no value, or the spend is 0.', 'Uses Value won, the cards’ value today.')
];

/** Lower costs are better; spend has no good direction. */
export function spendCompareDirection(_row: Record<string, unknown>, key: string): 'up' | 'down' | null | undefined {
	if (key === 'spend') return null;
	if (key === 'cost_per_new' || key === 'cost_per_won') return 'down';
	return undefined;
}

/**
 * The Return on spend result for one pass. A compared run's two passes share `memo` and the current
 * period runs first: the previous one then counts spend for as many days, ending the day before the
 * current one starts, so flat spend shows no change and no day counts twice. New contacts and wins keep
 * the exact windows, as on Revenue by first touch.
 */
export async function returnOnSpendResult(
	db: D1Database,
	o: { from: string; to: string; zone: string; now: Date; memo: Map<string, unknown>; pass?: PassOptions }
): Promise<ReportResult> {
	const current = o.memo.get(CURRENT_DAYS_MEMO) as { first: string; count: number } | undefined;
	const days = current ? daysBefore(current.first, current.count) : spendDays(o.from, o.to, o.zone, o.now);
	if (!current) o.memo.set(CURRENT_DAYS_MEMO, { first: days.fromDay, count: daysInclusive(days.fromDay, days.toDay) });
	const data = await spendChannelRows(db, o.from, o.to, days);
	const only = o.pass?.onlyGroups ? new Set(o.pass.onlyGroups.map(String)) : null;
	const list = only ? data.rows.filter((r) => only.has(r.key)) : data.rows;
	// Every channel is shown (the rows are never cut): spend with no result still shows.
	const page = list;
	const rows = page.map((r) => {
		const spend = r.spendMinor == null ? null : Math.round(r.spendMinor) / 100;
		const value = r.valueKnown > 0 ? r.value : null;
		return {
			channel: r.label,
			spend,
			new_contacts: r.newContacts,
			cost_per_new: per(spend, r.newContacts),
			won_deals: r.won,
			cost_per_won: per(spend, r.won),
			value_won: value,
			return: spend === 0 ? null : per(value, spend ?? 0)
		};
	});
	const result: ReportResult = {
		columns: [...SPEND_COLUMNS],
		rows,
		total: list.length,
		truncated: false,
		chartSeries: { xKey: 'channel', yKey: 'spend', yKeys: ['spend'], points: rows.map((r) => ({ x: r.channel, y: r.spend })) },
		rowKeys: page.map((r) => r.key),
		rowLabel: { one: 'channel', many: 'channels' }
	};
	if (only) result.restricted = true;
	const totalSpend = data.rows.reduce((t, r) => t + (r.spendMinor ?? 0), 0);
	const method = [
		SPEND_SHARE_TEXT,
		CUSTOM_DATES_TEXT,
		'New contacts, Won deals and Value won are Revenue by first touch’s for the same range, so the columns add up to its totals. A cost or return with nothing to divide by is blank, never 0.'
	];
	const status = [EARLIER_CONTACTS_TEXT];
	if (days.toDay < days.fromDay) status.push(FUTURE_SPEND_TEXT);
	else if (data.spendEntries === 0) status.push(NO_SPEND_TEXT);
	else status.push(`Spend in this range: ${(Math.round(totalSpend) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} from ${data.spendEntries} ${data.spendEntries === 1 ? 'entry' : 'entries'}, ${days.fromDay} to ${days.toDay}.`);
	if (data.totalWon > 0 && data.totalWon < SMALL_SAMPLE_WINS) status.push(`Only ${data.totalWon} won deal${data.totalWon === 1 ? '' : 's'} in this range: too few to judge a channel’s return.`);
	result.notices = [...method, ...status];
	result.noticeLayout = { status, method } satisfies NoticeLayout;
	if (rows.length === 0) result.emptyText = NO_ROWS_TEXT;
	return result;
}
