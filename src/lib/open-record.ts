// #907: which record (draft, template, form, contact …) the address names, and the key the root layout
// remounts the page on. Most editors read their record once, when the component is created, but
// SvelteKit keeps the component when only the address changes: /compose?draft=1 -> ?draft=2, or
// /templates/1 -> /templates/2. Without a remount the page shows and posts the first record's content
// under the second one's address. Pure, so tests read it as it is; the state is in open-record.svelte.ts.

/** Compose's own parameters that don't say what is being written. */
const NOT_IDENTITY = new Set(['saved', 'separate']);

/** A URL as `page.url` gives it (read-only) or an ordinary one. */
type Address = { pathname: string; searchParams: Iterable<[string, string]> & { get(name: string): string | null } };

/** The draft the address names (`?draft=`), or 0. */
export const draftInUrl = (url: Address): number => (url.pathname === '/compose' ? Math.max(0, Number(url.searchParams.get('draft')) || 0) : 0);

/**
 * What the address is about. Route params everywhere; in Compose the draft, or for a new email the
 * prefill (?include_id=, ?to=, ?opening= …), so a link that fills something in starts a new email.
 */
export function recordId(url: Address, params: Record<string, string | undefined> = {}): string {
	if (url.pathname !== '/compose') return JSON.stringify(params);
	const draft = draftInUrl(url);
	if (draft) return `compose:${draft}`;
	const prefill = [...url.searchParams].filter(([k]) => !NOT_IDENTITY.has(k) && !k.startsWith('/')).map(([k, v]) => `${k}=${v}`);
	return `compose:new:${prefill.sort().join('&')}`;
}

/** What a refused submit says about the drafts: `values.draft_id` = the one it was for, `mixedUp` = the
 *  content was not that draft's. */
type Refused = { values?: unknown; mixedUp?: { from: number; target: number } } | null | undefined;

/**
 * Which draft the content on the page belongs to after a refused save. A new email whose first save did
 * reach the server gets that draft's number; a mix-up never changes it (else the next press would pass).
 */
export function ownDraft(mine: number | null, refused: Refused): number | null {
	if (refused?.mixedUp) return mine;
	return mine ?? (Number((refused?.values as { draft_id?: number } | undefined)?.draft_id) || null);
}

/** `n` tells visits to the same new email apart; `to` keeps the mounted page's `key` for one more record. */
export type Kept = { n: number; to: string | null; key: string };

export const NOTHING_KEPT: Kept = { n: 0, to: null, key: '' };

/** The key to mount the page under: a new one for another record, the same one for a record `keepFor` named. */
export const recordKey = (kept: Kept, id: string): string => (kept.to === id ? kept.key : `${id}#${kept.n}`);

/** The page at `from` was just saved as `to` (a new email got its number): that address keeps the page. */
export const keepFor = (kept: Kept, from: string, to: string): Kept => (from === to ? kept : { n: kept.n, to, key: recordKey(kept, from) });

/**
 * After a navigation to `id`. Once the page is at the record it was kept for, the address it came from
 * is a new email again (Back must not show the saved one, #907). Anywhere else nothing is kept, and
 * when that is the address the page was already at (New campaign clicked while the redirect was
 * loading), the page there is the saved draft's: it starts again too.
 */
export function arrivedAt(kept: Kept, id: string): Kept {
	if (kept.to === null) return kept;
	if (kept.to === id) return { ...kept, n: kept.n + 1 };
	return { n: kept.n + (abandonedAt(kept, id) ? 1 : 0), to: null, key: '' };
}

/** The navigation to the record the page was kept for was given up, and `id` is where the page already was. */
export const abandonedAt = (kept: Kept, id: string): boolean => kept.to !== null && kept.to !== id && recordKey({ n: kept.n, to: null, key: '' }, id) === kept.key;
