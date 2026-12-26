// #895: a custom report range's dates are whole days in Settings → Timezone, in every built-in and
// every saved or ad-hoc report (page, CSV, API, assistant). Rules: docs/reports.md → Custom dates
// are days in your time zone. Presets are never changed. A report whose rows are UTC weeks or months
// keeps UTC days, so its first and last rows stay whole, and says so. A report of plain calendar
// dates (invoices, payments) compares the dates as picked: no zone ever moves them.
//
// No clock. `withLocalDays` reads Settings → Timezone once (only when there is a custom range);
// everything else is pure (the range edges are in $lib/report-local-days, shared with the builder).

import { getTimezone } from '$lib/server/settings';
import { periodText } from '$lib/business-review-view';
import { windowDates } from '$lib/report-compare';
import { isWholeDayRange, localDayRange, specUsesUtcBuckets } from '$lib/report-local-days';
import type { ReportSpec } from '$lib/report-spec';

export { isWholeDayRange, localDayRange, specUsesUtcBuckets };

type TimeRange = ReportSpec['timeRange'];

/** What a report says about the time zone its custom dates were read in (null = no custom range). */
export type CustomDates = {
	/** Settings → Timezone, 'UTC' (UTC weeks or months, or a range given with times), or null: plain calendar dates, no zone. */
	zone: string | null;
	/** The first and last day picked ('YYYY-MM-DD'). */
	fromDay: string;
	toDay: string;
	/** One plain sentence for the page, the CSV, the API and the assistant. */
	note: string;
};

/** Built-ins whose rows carry a plain calendar date and no time (Zoho Books): no time zone applies to their range. */
export const CALENDAR_DATE_REPORTS: ReadonlySet<string> = new Set(['invoiced-paid-by-month']);

/** Why a UTC-bucket report keeps UTC days. */
export const UTC_BUCKETS_NOTE = 'Custom dates are whole UTC days here, because the rows are UTC weeks or months.';

/** Why a report of calendar dates has no time zone. */
export const CALENDAR_DATES_NOTE = 'Invoices and payments carry a calendar date and no time, so custom dates are compared as they are, in no time zone.';

/** How the dates of a custom range were read: a zone's days, UTC days for UTC rows, or plain calendar dates. */
export type DatesReadAs = { zone: string } | 'utc-buckets' | 'calendar';

/**
 * The sentence for a custom range (before it was turned into local edges). A range given with times
 * (only the API and the assistant can) is used as given, in UTC, and says that. Null for a preset.
 */
export function customDatesFor(range: TimeRange, as: DatesReadAs): CustomDates | null {
	if (!range || 'preset' in range) return null;
	const fromDay = range.from.slice(0, 10);
	const toDay = range.to.slice(0, 10);
	if (!isWholeDayRange(range)) return { zone: 'UTC', fromDay, toDay, note: `This range has times, read in UTC: ${windowDates(range, true)}.` };
	const shown = periodText({ fromDay, toDay });
	if (as === 'utc-buckets') return { zone: 'UTC', fromDay, toDay, note: `${UTC_BUCKETS_NOTE} Showing ${shown}.` };
	if (as === 'calendar') return { zone: null, fromDay, toDay, note: `${CALENDAR_DATES_NOTE} Showing ${shown}.` };
	return { zone: as.zone, fromDay, toDay, note: `Custom dates are whole days in ${as.zone} (Settings, Timezone): ${shown}.` };
}

/**
 * A spec ready to run: a custom range of whole days becomes local days in Settings → Timezone,
 * unless the rows are UTC weeks or months (then the dates stay UTC days). `customDates` says which,
 * for the report to state. A preset, or a range with times, is returned as it is (no read), and a
 * segments report, which reads no dates, says nothing about them.
 */
export async function withLocalDays(
	db: D1Database,
	spec: ReportSpec
): Promise<{ spec: ReportSpec; zone: string | undefined; customDates: CustomDates | undefined }> {
	const range = spec.timeRange;
	if (!range || 'preset' in range || spec.entity === 'segments') return { spec, zone: undefined, customDates: undefined };
	if (!isWholeDayRange(range) || specUsesUtcBuckets(spec)) {
		return { spec, zone: undefined, customDates: customDatesFor(range, 'utc-buckets') ?? undefined };
	}
	const zone = await getTimezone(db);
	return { spec: { ...spec, timeRange: localDayRange(range, zone) }, zone, customDates: customDatesFor(range, { zone }) ?? undefined };
}

/** The `custom_dates` object the API and the assistant return (`time_zone` null = plain calendar dates). */
export function customDatesJson(c: CustomDates | undefined): { time_zone: string | null; note: string } | undefined {
	return c ? { time_zone: c.zone, note: c.note } : undefined;
}
