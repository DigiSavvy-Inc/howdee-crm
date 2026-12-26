// #891: an Overview tile on Contacts counts within the page's filter. A tile adds its own conditions
// (tier hot, not on the board, added since a day); laid over the filter they used to replace the
// filter's own value, so "Hot, no pipeline card" on a page filtered to Warm counted hot contacts the
// page doesn't show. Here a tile's condition is joined with the page's: the narrower one is kept, and
// when the two can't both hold the tile counts nobody (null).
import { defaultContactsStatus, type ContactsFilter } from './contacts-query';
import { parseTierList } from '$lib/tier-list';

type Params = Record<string, string>;

/** The larger / smaller of a tile's number and the page's (null = the page doesn't ask). */
const larger = (tile: string, page: number | null | undefined) => String(Math.max(Number(tile), page ?? 0));
const smaller = (tile: string, page: number | null | undefined) => (page ? String(Math.min(Number(tile), page)) : tile);
/** The later of two YYYY-MM-DD days. */
const later = (tile: string, page: string | undefined) => (page && page > tile ? page : tile);

/**
 * The tile's `extra` params joined with what `base` already asks for, or null when no contact can
 * match both.
 */
export function narrowedExtra(base: ContactsFilter, extra: Readonly<Params>): Params | null {
	const out: Params = { ...extra };
	if (extra.tier) {
		const want = parseTierList(extra.tier);
		const have = base.tier ? [base.tier] : (base.tiers ?? []);
		const both = have.length ? want.filter((t) => have.includes(t)) : want;
		if (!both.length) return null;
		out.tier = both.join(',');
	}
	if (extra.pipeline) {
		const has = base.pipeline == null ? '' : String(base.pipeline);
		if (has) {
			if (extra.pipeline === 'none' && has !== 'none') return null;
			if (extra.pipeline !== 'none' && has === 'none') return null;
			if (extra.pipeline === 'any') out.pipeline = has; // a stage is narrower than "on the board"
			else if (extra.pipeline !== 'none' && has !== 'any' && extra.pipeline !== has) return null; // two different stages
		}
	}
	if (extra.has_company && base.hasCompany && base.hasCompany !== extra.has_company) return null;
	// A status the page asks for stays. 'all' asks for nothing, and the page's own default (which
	// hides unsubscribed people) was not asked for; with archived contacts shown the default is
	// 'all', so 'active' there was picked on purpose.
	const picked = base.status !== 'all' && base.status !== defaultContactsStatus(base.archived);
	if (extra.status && picked && base.status !== extra.status) {
		if (extra.status === 'all') out.status = base.status;
		// 'active' = subscribed or waiting to confirm, so a tile about subscribed people is narrower.
		else if (!(base.status === 'active' && extra.status === 'subscribed')) return null;
	}
	if (extra.added_from) out.added_from = later(extra.added_from, base.addedFrom);
	if (extra.unsub_from) out.unsub_from = later(extra.unsub_from, base.unsubFrom);
	if (extra.cooled_days) out.cooled_days = smaller(extra.cooled_days, base.cooledDays);
	if (extra.awaiting && base.awaitingDays) out.awaiting_days = larger(extra.awaiting_days ?? '0', base.awaitingDays);
	// One hygiene result at a time in a filter: a tile about another one can't be shown inside it.
	if (extra.hygiene && base.hygiene && base.hygiene !== extra.hygiene) return null;
	return out;
}
