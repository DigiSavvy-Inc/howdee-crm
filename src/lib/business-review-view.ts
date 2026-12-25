// Business review (#862): how the page writes dates, figures and changes. Universal (no server
// imports); the shapes mirror `ReviewFinding` / `ReviewPeriod` in $lib/server/reports/review.ts.

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** 'YYYY-MM-DD' as "16 May 2026" (no locale, so server and browser agree). */
export function dayText(day: string): string {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
	if (!m) return day;
	return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1] ?? ''} ${m[1]}`;
}

/** A period as "16 May to 14 June 2026", the year said once when both days share it. */
export function periodText(p: { fromDay: string; toDay: string }): string {
	const from = dayText(p.fromDay);
	const to = dayText(p.toDay);
	if (p.fromDay.slice(0, 4) === p.toDay.slice(0, 4)) return `${from.replace(/ \d{4}$/, '')} to ${to}`;
	return `${from} to ${to}`;
}

type Figure = {
	figure: number;
	previous: number | null;
	change: number | null;
	format: 'count' | 'pct' | 'currency';
	changeUnit: 'pct' | 'points' | 'diff' | null;
	currency?: string | null;
};

/** A figure as shown: 1,234 · 2.5% · USD 1,200.00. */
export function valueText(value: number, f: Pick<Figure, 'format' | 'currency'>): string {
	if (f.format === 'pct') return `${value}%`;
	if (f.format === 'currency') {
		const n = value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
		return f.currency ? `${f.currency} ${n}` : n;
	}
	return value.toLocaleString('en-US');
}

/** The change in words: "+12.5%", "−0.4 pts", "+15 people". Null = no change to show. */
export function changeText(f: Figure): string | null {
	if (f.change == null || f.changeUnit == null) return null;
	const sign = f.change > 0 ? '+' : f.change < 0 ? '−' : '';
	const abs = Math.abs(f.change);
	if (f.changeUnit === 'points') return `${sign}${abs} pts`;
	if (f.changeUnit === 'pct') return `${sign}${abs}%`;
	return `${sign}${abs.toLocaleString('en-US')}`;
}

/**
 * #872: the Contacts query parameter a Business review next step adds to open the Overview's Save as
 * segment box with this name filled in. It only fills the box: the person checks it and clicks Save.
 */
export const SAVE_SEGMENT_PARAM = 'save_segment';

/**
 * #872: the field the Save as segment form posts when the box was opened from a Business review next
 * step. With it, the save refuses a name any existing list, segment or tag already has (ignoring
 * case), so a review's save never adds people to an existing group or starts its automations.
 */
export const FROM_REVIEW_FIELD = 'from_review';

/** #872: the one-line notes of a finding's next steps, each once, in order (the card shows them under the steps). */
export function actionNotes(actions: { note?: string }[] | undefined): string[] {
	const out: string[] = [];
	for (const a of actions ?? []) if (a.note && !out.includes(a.note)) out.push(a.note);
	return out;
}

/** 'YYYY-MM-DD' as "24 Dec 2026" (short month, no locale). */
function shortDayText(day: string): string {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
	if (!m) return day;
	return `${Number(m[3])} ${(MONTHS[Number(m[2]) - 1] ?? '').slice(0, 3)} ${m[1]}`;
}

/** #872: a period as "24 Nov to 23 Dec 2026" (the year said once when both days share it). Short, for names. */
export function shortPeriodText(p: { fromDay: string; toDay: string }): string {
	const from = shortDayText(p.fromDay);
	const to = shortDayText(p.toDay);
	if (p.fromDay.slice(0, 4) === p.toDay.slice(0, 4)) return `${from.replace(/ \d{4}$/, '')} to ${to}`;
	return `${from} to ${to}`;
}
