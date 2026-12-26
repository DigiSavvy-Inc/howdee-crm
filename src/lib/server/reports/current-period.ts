// #888: which row of a by-week / by-month report is the period still running. The page shows it
// with "(so far)" in the table and on the chart, so an unfinished week never reads as a drop.
// The stored value stays the plain date key (sorting, comparing and the CSV use it).

import { utcMonth, utcWeekStart } from '$lib/report-spec';
import { localParts } from '$lib/server/businessdays';
import type { ReportResult } from '$lib/server/reports/engine';

/** Built-ins with a row per week, month or day of activity, and whose calendar the rows follow. */
export const PERIOD_REPORTS: Readonly<Record<string, 'utc' | 'local'>> = {
	'rate-trend': 'local',
	'new-contacts-by-week': 'utc',
	'signup-cohorts': 'local',
	'audience-growth': 'local',
	'score-band-changes': 'local',
	'list-growth': 'utc',
	'pipeline-value-history': 'utc',
	'client-hours-trend': 'utc',
	'client-github-trend': 'utc',
	'invoiced-paid-by-month': 'utc'
};

/** `now` as 'YYYY-MM-DD' in `tz` (UTC without one). */
function dayIn(now: Date, tz?: string): string {
	if (!tz) return now.toISOString().slice(0, 10);
	const p = localParts(now, tz);
	return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** The result with `currentPeriod` set when one of its rows is the week, month or day of `now`. */
export function withCurrentPeriod(result: ReportResult, now: Date, tz?: string): ReportResult {
	const column = result.columns.find((c) => ['week', 'month', 'day', 'period'].includes(c.key));
	if (!column) return result;
	const day = dayIn(now, tz);
	const unit = column.key === 'period' ? column.label.toLowerCase().split(' ')[0] : column.key;
	// A `period` of one day holds that day's finished snapshot: nothing is still running in it.
	const current = unit === 'week' ? utcWeekStart(day) : unit === 'month' ? utcMonth(day) : column.key === 'day' ? day : null;
	if (!current || !result.rows.some((row) => row[column.key] === current)) return result;
	return { ...result, currentPeriod: current };
}
