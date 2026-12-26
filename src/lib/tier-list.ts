// #891: the Contacts filter's `tier` takes one tier or several (`tier=cool,cold`), so a link such as
// the Business review's "cool or cold" opens exactly the people its number counts. Universal: the
// chips and the filter parser read the same rules.
import { TIERS, TIER_LABELS, isTier, type TierName } from './engagement-view';

/** `tier=` → the valid tiers named, each once, in ladder order (unknown words are dropped). */
export function parseTierList(raw: string | null | undefined): TierName[] {
	const named = new Set(
		String(raw ?? '')
			.split(',')
			.map((t) => t.trim().toLowerCase())
			.filter(isTier)
	);
	return TIERS.filter((t) => named.has(t));
}

/** "Cool or Cold" (labels joined; the last with "or"). */
export function tierListLabel(tiers: readonly TierName[]): string {
	const labels = tiers.map((t) => TIER_LABELS[t]);
	if (labels.length <= 1) return labels.join('');
	return `${labels.slice(0, -1).join(', ')} or ${labels[labels.length - 1]}`;
}
