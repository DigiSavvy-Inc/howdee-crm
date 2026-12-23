/**
 * #835: saved contact views in the groups rail — pure helpers shared by the page, the rail and
 * the server (docs/contacts-groups.md → Saved views). A view is a named set of filters, a sort
 * and the visible columns; it is never a send target.
 */

/** A view's name is 1 to this many characters. */
export const VIEW_NAME_MAX = 60;

/** The one line of help shown in the Views section while it is empty. */
export const VIEW_HELP = 'A view remembers your filters. A segment is a group you can send to.';

/** The address parameter a view link carries so the page can apply its columns once. */
export const VIEW_PARAM = 'view';

/** What the rail shows for one view. */
export type RailView = {
	id: number;
	name: string;
	shared: boolean;
	/** Made by the signed-in user. */
	mine: boolean;
	/** The signed-in user may rename, update or delete it. */
	canEdit: boolean;
	/** `/contacts?…&view=<id>`: exactly the stored filters and sort (never widened, #835). */
	href: string;
	/** The page's filters and sort are exactly the view's. */
	active: boolean;
	/** Columns to apply when opened (null = leave the columns as they are). */
	columns: string[] | null;
};

/** Views whose name contains the query (any case); every view for an empty query. */
export function filterViews<T extends { name: string }>(views: T[], query: string): T[] {
	const q = query.trim().toLowerCase();
	return q ? views.filter((v) => v.name.toLowerCase().includes(q)) : views;
}

/** A name to save: trimmed, inner spaces collapsed; null when empty or too long. */
export function cleanViewName(raw: unknown): string | null {
	const name = String(raw ?? '').normalize('NFC').trim().replace(/\s+/g, ' ');
	return name && name.length <= VIEW_NAME_MAX ? name : null;
}

/**
 * Which save controls the Views section shows:
 *  - `update`: a view was opened and the page no longer matches it, or its columns were changed
 *    on this page (Update view + Save as new);
 *  - `new`: at least one filter or a search is set and no view matches (Save this view);
 *  - `none`: nothing to save, or the page matches a view as it was saved.
 * `opened` is the view last opened on this page (null when none, or it was deleted).
 * `narrowed` = the page has anything a view would store (the Archived view alone counts).
 */
export function viewSaveMode(opts: {
	narrowed: boolean;
	activeId: number | null;
	opened: number | null;
	columnsChanged?: boolean;
}): 'update' | 'new' | 'none' {
	if (!opts.narrowed) return 'none';
	if (opts.activeId !== null) return opts.columnsChanged && opts.opened === opts.activeId ? 'update' : 'none';
	return opts.opened !== null ? 'update' : 'new';
}

/** Two column lists hold the same columns (order is not compared). */
export function sameColumns(a: string[], b: string[]): boolean {
	const x = new Set(a);
	const y = new Set(b);
	return x.size === y.size && [...x].every((k) => y.has(k));
}

/**
 * The view the page treats as opened (the Update view target) and the one the rail highlights.
 * The view the user opened (its link, or the one just saved) wins over the first view with the
 * same filters, so two views that differ only in columns are never mixed up.
 *  - `fromLink`: the id the page's address named (`view=`), null when none;
 *  - `previous`: the view treated as opened before this load (null when none).
 */
export function pickViews(
	views: { id: number; active: boolean }[],
	opts: { fromLink: number | null; previous: number | null }
): { openedId: number | null; activeId: number | null } {
	const exists = (id: number | null) => id !== null && views.some((v) => v.id === id);
	const isActive = (id: number | null) => id !== null && views.some((v) => v.id === id && v.active);
	const firstActive = views.find((v) => v.active)?.id ?? null;
	let openedId = exists(opts.fromLink) ? opts.fromLink : exists(opts.previous) ? opts.previous : null;
	// Filters now match another view exactly: that one is open now.
	if (!isActive(openedId) && firstActive !== null) openedId = firstActive;
	return { openedId, activeId: isActive(openedId) ? openedId : firstActive };
}

/** The columns on screen differ from the opened view's, which this page applied (`appliedId`). */
export function viewColumnsChanged(view: { id: number; columns: string[] | null } | null, appliedId: number | null, cols: string[]): boolean {
	return !!view?.columns && appliedId === view.id && !sameColumns(view.columns, cols);
}

/** The groups one saved view's filter names: In group and Not in group (null = none). */
export type ViewGroupRef = { in: number | null; notin: number | null };

/** Views naming any of `ids`: `in` = by In group (a view naming both counts here), `notin` = only by Not in group. */
export function viewsNaming(refs: ViewGroupRef[], ids: number[]): { in: number; notin: number } {
	let inN = 0;
	let notinN = 0;
	for (const r of refs) {
		if (r.in !== null && ids.includes(r.in)) inN++;
		else if (r.notin !== null && ids.includes(r.notin)) notinN++;
	}
	return { in: inN, notin: notinN };
}

/**
 * The confirmation line for deleting or archiving groups that saved views name. Delete: views
 * filtering by the group show nobody, views leaving it out leave nobody out (counted apart).
 * Archive: both keep working.
 */
export function viewGroupNote(n: { in: number; notin: number }, op: 'delete' | 'archive', several = false): string | null {
	const which = several ? 'these groups' : 'this group';
	const total = n.in + n.notin;
	if (total <= 0) return null;
	if (op === 'archive') {
		const head = total === 1 ? `1 saved view filters by ${which}.` : `${total} saved views filter by ${which}.`;
		return `${head} ${total === 1 ? 'It' : 'They'} will keep working and show a note.`;
	}
	const parts: string[] = [];
	if (n.in) parts.push(n.in === 1 ? `1 saved view filters by ${which} and will show nobody.` : `${n.in} saved views filter by ${which} and will show nobody.`);
	if (n.notin) {
		parts.push(
			n.notin === 1
				? `1 saved view leaves ${which} out and will leave nobody out.`
				: `${n.notin} saved views leave ${which} out and will leave nobody out.`
		);
	}
	return parts.join(' ');
}

/** A view name as compared for duplicates: trimmed, inner spaces collapsed, any-case (Unicode). */
export function viewNameKey(name: string): string {
	return name.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}
