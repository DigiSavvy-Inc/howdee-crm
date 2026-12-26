// #880: the Business review's marketing spend finding (admins only). Read from Return on spend's
// own rows for the review's period, so the figures are the report's. Page links only: never a send,
// schedule, activation, enrollment or write. Rules: docs/reports.md → Marketing spend and return on
// spend → In the Business review.

import type { ReportResult } from '$lib/server/reports/engine';

/** A channel needs this many won deals in the period before its return is named. */
export const MIN_SPEND_WINS = 5;

export const SPEND_FEW_WINS_TEXT = `Marketing spend: no channel with spend had at least ${MIN_SPEND_WINS} won deals in this period to judge its return.`;

export const SPEND_NO_VALUE_TEXT = `Marketing spend: the channels with at least ${MIN_SPEND_WINS} won deals have no value on those deals, so their return can't be worked out.`;

/** The parts of a review finding this rule fills (the review adds the rest). */
export type SpendFinding = {
	key: 'spend_no_contacts' | 'spend_best_return' | 'spend_low_return';
	level: 'watch' | 'good';
	headline: string;
	detail: string;
	figure: number;
	format: 'currency' | 'count';
	figureText: string;
	reportHref: string;
};

function money(n: number): string {
	return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function num(v: unknown): number | null {
	if (v == null || v === '') return null;
	const n = Number(v);
	return Number.isFinite(n) ? n : null;
}

/**
 * The finding for Return on spend's rows: a channel that spent and brought no new contacts (the one
 * that spent the most), else the channel with the best return among those with at least
 * {@link MIN_SPEND_WINS} won deals: good only when it returned more than it cost, else worth
 * watching. `{ skip }` when neither; null when no channel spent.
 */
export function spendFinding(result: ReportResult, reportHref: string): SpendFinding | { skip: string } | null {
	const rows = result.rows.map((row) => ({
		channel: String(row.channel ?? ''),
		spend: num(row.spend),
		newContacts: num(row.new_contacts) ?? 0,
		won: num(row.won_deals) ?? 0,
		value: num(row.value_won),
		ret: num(row.return)
	}));
	const spent = rows.filter((r) => r.spend != null && r.spend > 0);
	if (!spent.length) return null;
	const empty = spent.filter((r) => r.newContacts === 0).sort((a, b) => (b.spend ?? 0) - (a.spend ?? 0))[0];
	if (empty) {
		return {
			key: 'spend_no_contacts',
			level: 'watch',
			headline: `You spent ${money(empty.spend!)} on ${empty.channel} in this period and it brought no new contacts.`,
			detail: 'Check the channel’s source is set on the contacts it brings in, or whether the spend is working. Spend is counted for its share of days in the period.',
			figure: Math.round(empty.spend! * 100) / 100,
			format: 'currency',
			figureText: `${money(empty.spend!)} spent, 0 new contacts`,
			reportHref
		};
	}
	const best = spent
		.filter((r) => r.won >= MIN_SPEND_WINS && r.ret != null)
		.sort((a, b) => (b.ret ?? 0) - (a.ret ?? 0) || b.won - a.won)[0];
	if (!best) return { skip: spent.some((r) => r.won >= MIN_SPEND_WINS) ? SPEND_NO_VALUE_TEXT : SPEND_FEW_WINS_TEXT };
	const figures = { figure: best.ret!, format: 'count' as const, figureText: `${best.ret} times the spend, ${best.won} won deals`, reportHref };
	const sums = `${money(best.value ?? 0)} won on ${money(best.spend!)} spent`;
	if (best.ret! <= 1) {
		return {
			key: 'spend_low_return',
			level: 'watch',
			headline: `No channel with at least ${MIN_SPEND_WINS} won deals returned more than its spend. The best, ${best.channel}, returned ${best.ret} times its spend: ${sums}.`,
			detail: 'Won deals with no value on their card add nothing to the return, so check those first. Value is the won cards’ value today.',
			...figures
		};
	}
	return {
		key: 'spend_best_return',
		level: 'good',
		headline: `${best.channel} returned ${best.ret} times its spend: ${sums}.`,
		detail: 'Value is the won cards’ value today. Wins may come from contacts who arrived before the period, so a newer channel can look worse than it is.',
		...figures
	};
}
