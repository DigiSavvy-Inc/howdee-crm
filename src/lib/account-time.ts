// #892: a stored UTC time shown in the account's time zone (Settings → Timezone), as
// `YYYY-MM-DD HH:MM`, the way reports and the rest of the app show it. Empty for no value; a
// value that isn't a date-time comes back unchanged.
import { formatDateTime } from '$lib/report-view';

/** A tooltip or line for a component used on pages that pass the account's zone and pages that don't. */
export function timeIn(value: string, tz?: string): string {
	return tz ? accountTime(value, tz) : `${value} UTC`;
}

/** The calendar day of a stored UTC time in the account's zone ('YYYY-MM-DD'). */
export function accountDay(value: string | null | undefined, tz?: string): string {
	return (tz ? accountTime(value, tz) : (value ?? '')).slice(0, 10);
}

export function accountTime(value: string | null | undefined, tz: string): string {
	if (value == null || value === '') return '';
	return formatDateTime(String(value), tz);
}
