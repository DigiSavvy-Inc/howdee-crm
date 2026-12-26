// #895: a custom report range's whole days, read in a time zone. Universal and pure, so the builder's
// preview of the earlier period uses the same edges as the server (reports/local-days.ts runs it).

import { localMidnightMs } from '$lib/contacts-overview';
import type { ReportSpec } from '$lib/report-spec';

type TimeRange = ReportSpec['timeRange'];

/** A custom range of whole picked days ('YYYY-MM-DD 00:00:00' to '… 23:59:59', how the spec stores them), not one given as exact UTC times (#907). */
export function isWholeDayRange(range: TimeRange): range is { from: string; to: string } {
	return !!range && !('preset' in range) && !range.exact && range.from.slice(11) === '00:00:00' && range.to.slice(11) === '23:59:59';
}

/**
 * #843: a custom range of whole days read as local days in `zone`: from the first day's local
 * midnight to one second before the local midnight after the last day. A preset, or a range with
 * times, is unchanged.
 */
export function localDayRange(range: TimeRange, zone: string): TimeRange {
	if (!isWholeDayRange(range)) return range;
	return {
		from: sqliteTime(localMidnightMs(range.from.slice(0, 10), zone)),
		to: sqliteTime(localMidnightMs(nextDay(range.to.slice(0, 10)), zone) - 1000)
	};
}

/** The spec's rows are calendar weeks or months in UTC (the engine's `week` / `month` groups). */
export function specUsesUtcBuckets(spec: Pick<ReportSpec, 'groupBy'>): boolean {
	return spec.groupBy === 'week' || spec.groupBy === 'month';
}

function nextDay(day: string): string {
	const ms = Date.parse(`${day}T00:00:00Z`) + 86_400_000;
	return new Date(ms).toISOString().slice(0, 10);
}

function sqliteTime(ms: number): string {
	return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}
