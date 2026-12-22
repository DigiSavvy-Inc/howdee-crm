/**
 * #825: the Contacts page's groups rail — pure helpers (sections, search, the toggle link, the
 * collapse preference), so the component stays presentational and the rules are testable.
 * See docs/contacts-groups.md.
 */

export type RailKind = 'list' | 'segment' | 'tag';
export type RailGroup = {
	id: number;
	name: string;
	count: number | null;
	dynamic?: boolean;
	archived?: boolean;
	quickDelete?: boolean;
	/** A rules segment whose rules ask about subscription (see `groupLinkStatus`). */
	asksSubscription?: boolean;
};
export type RailSection = {
	kind: RailKind;
	title: string;
	/** Rows to show (the largest `RAIL_LIMIT` unless expanded or searching). */
	items: RailGroup[];
	/** Rows in the section (after search). */
	total: number;
	/** True when rows are hidden behind "Show all N". */
	more: boolean;
	manageHref: string;
};

/** A long section shows this many rows (largest first) before "Show all N". */
export const RAIL_LIMIT = 8;
/** localStorage key: `collapsed` when the rail is folded away. */
export const RAIL_STORAGE_KEY = 'contacts.groups-rail';
/** A rules segment's count that was never computed. */
export const NOT_COUNTED = '–';

export const RAIL_KINDS: { kind: RailKind; title: string; singular: string }[] = [
	{ kind: 'list', title: 'Lists', singular: 'list' },
	{ kind: 'segment', title: 'Segments', singular: 'segment' },
	{ kind: 'tag', title: 'Tags', singular: 'tag' }
];

/** Largest first; a count not computed yet goes last; then by name. */
export function byCount(a: RailGroup, b: RailGroup): number {
	return (b.count ?? -1) - (a.count ?? -1) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
}

/**
 * Lists · Segments · Tags. Archived groups are left out. A query (any part of the name, any
 * case) filters all three and hides sections with no match, and shows every match; otherwise a
 * section shows its `RAIL_LIMIT` largest groups unless its kind is in `expanded`.
 */
export function railSections(
	groups: Record<RailKind, RailGroup[]>,
	query = '',
	expanded: Iterable<RailKind> = []
): RailSection[] {
	const q = query.trim().toLowerCase();
	const open = new Set(expanded);
	const out: RailSection[] = [];
	for (const { kind, title } of RAIL_KINDS) {
		const rows = (groups[kind] ?? []).filter((g) => !g.archived && (!q || g.name.toLowerCase().includes(q))).sort(byCount);
		if (q && rows.length === 0) continue;
		const all = !!q || open.has(kind);
		out.push({
			kind,
			title,
			items: all ? rows : rows.slice(0, RAIL_LIMIT),
			total: rows.length,
			more: !all && rows.length > RAIL_LIMIT,
			manageHref: `/groups/${kind}`
		});
	}
	return out;
}

/**
 * The row's `in` value: the group's id, or null (clear the group filter) when it is the active
 * one. The page builds the link with its own URL helper, which keeps every other filter.
 */
export function railToggle(id: number, active: number | null): number | null {
	return active === id ? null : id;
}

/**
 * The `status` a group link sets (undefined = leave it as it is). A rules segment whose rules ask
 * about subscription counts unsubscribed people too, so its link shows every status (`all`),
 * the way its own page does, unless the URL already picks subscribed or pending. Every other link
 * leaves the status alone: an All the person may have picked is never taken away (the Status
 * pills show it, one click goes back to Active).
 */
export function groupLinkStatus(targetAsks: boolean, status: string): 'all' | undefined {
	if (!targetAsks) return undefined;
	return status === 'subscribed' || status === 'pending' ? undefined : 'all';
}

/** The count as shown: grouped thousands, or a dash when never counted. */
export function countLabel(n: number | null): string {
	return n === null ? NOT_COUNTED : n.toLocaleString('en-US');
}

/** #825: the same preference as a cookie, so the server renders the rail folded or not (no
 *  layout jump after hydration). Not HttpOnly: the page writes it. */
export const RAIL_COOKIE = 'contacts_rail';

/** The folded state from the cookie value (anything but `collapsed` = open). */
export function railCollapsedFromCookie(v: string | null | undefined): boolean {
	return v === 'collapsed';
}

/** The `document.cookie` line that stores the preference for a year, for /contacts only. */
export function railCookieLine(collapsed: boolean): string {
	return `${RAIL_COOKIE}=${collapsed ? 'collapsed' : 'open'}; Path=/contacts; Max-Age=31536000; SameSite=Lax`;
}

/** Read the collapse preference; false when storage is missing or throws. */
export function loadRailCollapsed(storage: Pick<Storage, 'getItem'> | null | undefined): boolean {
	try {
		return storage?.getItem(RAIL_STORAGE_KEY) === 'collapsed';
	} catch {
		return false;
	}
}

/** Save the collapse preference; a storage that throws is ignored (the page works without it). */
export function saveRailCollapsed(storage: Pick<Storage, 'setItem' | 'removeItem'> | null | undefined, collapsed: boolean): void {
	try {
		if (collapsed) storage?.setItem(RAIL_STORAGE_KEY, 'collapsed');
		else storage?.removeItem(RAIL_STORAGE_KEY);
	} catch {
		/* private mode, quota: keep it for this page only */
	}
}

/** Store the preference in the cookie too (the server reads it); a blocked cookie is ignored. */
export function saveRailCookie(doc: { cookie: string } | null | undefined, collapsed: boolean): void {
	try {
		if (doc) doc.cookie = railCookieLine(collapsed);
	} catch {
		/* cookies blocked: the localStorage copy still works after load */
	}
}

/** Where a group that needs a typed delete confirmation is deleted (the Groups page, filtered to it). */
export function groupsPageDeleteHref(kind: RailKind, name: string): string {
	return `/groups/${kind}?q=${encodeURIComponent(name)}`;
}
