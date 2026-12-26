// #888: "Won this month" = Win rate's rule over the current month in Settings → Timezone. Each deal
// once, by its final outcome as it stands now (`closedDealsBetween`): a deal won and then moved back
// to an open stage is not a win, a deal moved from one won stage to another is still one win, and a
// closed deal counts whether or not its contact was archived later. The value is the card's value
// for the contact's current deal only (the Recently won and lost rule); null when none of the wins
// has a value, so an unknown total never reads as 0. Read-only, no SvelteKit imports.

import { localMidnightMs } from '$lib/contacts-overview';
import { closedDealsBetween } from './pipeline-insights';
import { localParts } from './businessdays';
import { getTimezone } from './settings';

export type WonThisMonth = { count: number; value: number | null; from: string };

function sqlTime(d: Date): string {
	return d.toISOString().slice(0, 19).replace('T', ' ');
}

/** The UTC start ('YYYY-MM-DD HH:MM:SS') of the local month holding `now` in `tz`. */
export function localMonthStartUtc(now: Date, tz: string): string {
	const p = localParts(now, tz);
	const first = `${p.y}-${String(p.m).padStart(2, '0')}-01`;
	const ms = localMidnightMs(first, tz);
	return Number.isFinite(ms) ? sqlTime(new Date(ms)) : `${first} 00:00:00`;
}

export async function wonThisMonth(db: D1Database, now: Date, tz?: string): Promise<WonThisMonth> {
	const zone = tz ?? (await getTimezone(db));
	const from = localMonthStartUtc(now, zone);
	const deals = await closedDealsBetween(db, from, sqlTime(now));
	let count = 0;
	let value: number | null = null;
	for (const d of deals) {
		if (d.kind !== 'won') continue;
		count++;
		if (d.deal.value != null) value = (value ?? 0) + d.deal.value;
	}
	return { count, value, from };
}
