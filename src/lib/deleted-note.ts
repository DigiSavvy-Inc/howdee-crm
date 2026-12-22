// #826: the "Deleted “name”." note on /groups/[kind] after a group is deleted from its own page,
// which redirects to /groups/<kind>?deleted=<name>. The note is read when the page is arrived at,
// then the parameter is taken out of the address bar (a shallow, replacing navigation) so a reload
// or a later visit doesn't show it again. Universal, so tests can drive it.

export const DELETED_PARAM = 'deleted';
const NAME_MAX = 60;

/** The deleted group's name in `url`, or null. */
export function deletedParam(url: URL | null | undefined): string | null {
	return (url?.searchParams.get(DELETED_PARAM) ?? '').trim().slice(0, NAME_MAX) || null;
}

/** `url` without the parameter, or null when it has none (nothing to strip). */
export function withoutDeleted(url: URL): URL | null {
	if (!url.searchParams.has(DELETED_PARAM)) return null;
	const next = new URL(url.href);
	next.searchParams.delete(DELETED_PARAM);
	return next;
}

/**
 * The note after a navigation. Our own shallow strip keeps it (it is the same arrival); any real
 * arrival (first load, the delete's redirect, a link, back / forward) takes it from that URL, so
 * it is shown once and gone on the next page.
 */
export function deletedNoteAfter(prev: string | null, nav: { shallow: boolean; to: { url: URL } | null }): string | null {
	if (nav.shallow) return prev;
	return deletedParam(nav.to?.url);
}
