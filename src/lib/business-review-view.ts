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
