// #881: the Business review's Stuck deals finding. Its figure is the Stuck deals report's own count
// (and, for admins, the value of the stuck deals with a value), read from what that run left in its
// memo. A figure of today, never compared. Each deal is one card, counted once. No other finding
// counts open deals. Only types are imported from review.ts, so there is no cycle at run time.

import type { ReviewFinding } from '$lib/server/reports/review';
import type { ReportResult } from '$lib/server/reports/engine';
import { STALLED_DAYS } from '$lib/pipeline';
import { MIN_STAGE_STAYS } from '$lib/server/reports/sales-cycle';
import { NO_STUCK_TEXT, STUCK_MEMO, type StuckTotals } from '$lib/server/reports/sales-cycle-reports';

type Read = { ok: true; result: ReportResult; memo: Map<string, unknown> } | { ok: false };

function count(n: number): string {
	return n.toLocaleString('en-US');
}

/** Adds the Stuck deals finding, or a skipped line, from a Stuck deals run (`stuck`). */
export function stuckDealsRule(
	findings: ReviewFinding[],
	skip: (key: string, text: string) => void,
	failed: (key: string, label: string) => void,
	stuck: Read,
	admin: boolean
): void {
	if (!stuck.ok) {
		failed('stuck_deals', 'Stuck deals');
		return;
	}
	const totals = (stuck.memo.get(STUCK_MEMO) as StuckTotals | undefined) ?? { count: stuck.result.total, value: null, valued: null };
	const n = totals.count;
	if (n < 1) {
		skip('stuck_deals', NO_STUCK_TEXT);
		return;
	}
	const deals = `${count(n)} open ${n === 1 ? 'deal has' : 'deals have'} been in ${n === 1 ? 'its' : 'their'} stage longer than usual`;
	let money = '';
	if (admin && totals.value != null && totals.valued) {
		money =
			totals.valued === n
				? `, worth ${count(totals.value)} in all`
				: `; the ${count(totals.valued)} of them with a value are worth ${count(totals.value)}`;
	}
	findings.push({
		key: 'stuck_deals',
		level: 'watch',
		headline: `${deals}${money}.`,
		detail: `Usual is how long past deals took to move on from that stage. With fewer than ${MIN_STAGE_STAYS} past deals it is the stage’s own Stale after setting (${STALLED_DAYS} days when none is set). Open each one and set a next step, move it on, or mark it lost.`,
		figure: n,
		previous: null,
		change: null,
		format: 'count',
		changeUnit: null,
		today: true,
		report: { href: '/reports/b/stuck-deals', label: 'Stuck deals' },
		action: { href: '/pipeline', label: 'Open Pipeline' },
		adminOnly: false
	});
}
