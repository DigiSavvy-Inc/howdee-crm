// #835: saved contact views (docs/contacts-groups.md → Saved views). A view is a named set of
// filters, a sort and the visible columns of the Contacts table, kept in the groups rail. It is
// never a send target: nothing here sends, schedules, enrolls or changes a group.
//
// Storage rules:
//  - the filter is read through the table's own parser (`parseContactsFilter`) and written back
//    with `contactsFilterParams`: only recognised parameters, defaults left out, keys sorted. A raw
//    query string is never stored or replayed; paging and the Overview's options are not kept;
//  - the sort goes through `contactsOrder` (a whitelisted column or the default);
//  - columns are kept only when they are known table columns.
// Permissions: a view is visible to its owner, or to everyone when shared. Changing one needs
// the owner or an admin; sharing / making private needs an admin. Every UPDATE / DELETE repeats
// the permission in its WHERE, so a row that changed hands after the read is not written.
// A view never opens wider than it was saved: its link carries the stored filter as it is, and a
// filter naming something deleted matches nobody (see `filterReferenceNotes`).

import { CONTACT_COLUMN_KEYS } from '$lib/workspace-mode';
import { VIEW_NAME_MAX, VIEW_PARAM, cleanViewName, viewNameKey, type RailView, type ViewGroupRef } from '$lib/contact-views';
import { contactsFilterParams, contactsOrder, parseContactsFilter, type ContactsFilter } from './contacts-query';

/** The signed-in user as far as views care (null = nobody). */
export type ViewUser = { id: number; role: string } | null;

export type ContactViewRow = {
	id: number;
	owner_user_id: number | null;
	name: string;
	filter: string;
	sort: string;
	dir: string;
	columns: string | null;
	shared: number;
	position: number;
};

/** A view's filters and sort in their one canonical form. */
export type CanonicalView = { filter: Record<string, string>; sort: string; dir: 'asc' | 'desc' };

/** The longest address the save actions accept (a longer one is refused, never cut). */
export const PARAMS_MAX = 4000;

/** Views one person may own. */
export const VIEWS_PER_OWNER = 100;
/** Views shared with the team at once. */
export const SHARED_VIEWS_MAX = 100;

/** The canonical filters and sort of an address (unknown parameters and paging are left out). */
export function canonicalView(src: URLSearchParams): CanonicalView {
	const params = contactsFilterParams(parseContactsFilter(src));
	const filter: Record<string, string> = {};
	for (const k of Object.keys(params).sort()) filter[k] = params[k];
	// The same company metric conditions in another order are the same view.
	if (filter.cm) filter.cm = filter.cm.split(',').sort().join(',');
	const { sort, dir } = contactsOrder(src);
	return { filter, sort, dir: dir === 'ASC' ? 'asc' : 'desc' };
}

/** One string per canonical view, for equality. */
export function canonicalKey(c: CanonicalView): string {
	return JSON.stringify([c.filter, c.sort, c.dir]);
}

/** A posted address (`?a=b&…` or `a=b&…`) as parameters; null when longer than `PARAMS_MAX`. */
export function paramsFromForm(raw: unknown): URLSearchParams | null {
	const s = typeof raw === 'string' ? raw : '';
	if (s.length > PARAMS_MAX) return null;
	return new URLSearchParams(s.replace(/^\?/, ''));
}

/** Known column keys from a posted JSON array (deduplicated, in order); null when not an array. */
export function cleanColumns(raw: unknown): string[] | null {
	if (typeof raw !== 'string' || !raw) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!Array.isArray(parsed)) return null;
	const known = new Set<string>(CONTACT_COLUMN_KEYS);
	const out: string[] = [];
	for (const k of parsed) if (typeof k === 'string' && known.has(k) && !out.includes(k)) out.push(k);
	// No known column: no column list (opening the view leaves the columns as they are).
	return out.length ? out : null;
}

/** A stored row's canonical view: the stored JSON is read back through the parser again. */
export function storedView(row: Pick<ContactViewRow, 'filter' | 'sort' | 'dir'>): CanonicalView {
	const src = new URLSearchParams();
	try {
		const obj = JSON.parse(row.filter) as unknown;
		if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
			for (const [k, v] of Object.entries(obj as Record<string, unknown>)) if (typeof v === 'string') src.set(k, v);
		}
	} catch {
		/* unreadable: no filters */
	}
	src.set('sort', row.sort);
	src.set('dir', row.dir);
	return canonicalView(src);
}

function storedColumns(row: Pick<ContactViewRow, 'columns'>): string[] | null {
	return row.columns === null ? null : cleanColumns(row.columns);
}

/** Visible to the user: their own view, or a shared one. */
export function viewVisible(row: Pick<ContactViewRow, 'owner_user_id' | 'shared'>, user: ViewUser): boolean {
	if (!user) return false;
	return row.shared === 1 || (row.owner_user_id !== null && row.owner_user_id === user.id);
}

/** The user may rename, update or delete it: visible, and the owner or an admin. */
export function viewEditable(row: Pick<ContactViewRow, 'owner_user_id' | 'shared'>, user: ViewUser): boolean {
	if (!user || !viewVisible(row, user)) return false;
	return row.owner_user_id === user.id || user.role === 'admin';
}

function isMissingTable(e: unknown): boolean {
	return e instanceof Error && /no such table: contact_views/i.test(e.message);
}

/** Every view the user may see, in rail order: one query whatever the number of views. */
export async function loadContactViews(db: D1Database, user: ViewUser): Promise<ContactViewRow[]> {
	if (!user) return [];
	try {
		const res = await db
			.prepare(
				`SELECT id, owner_user_id, name, filter, sort, dir, columns, shared, position
				 FROM contact_views WHERE owner_user_id = ? OR shared = 1
				 ORDER BY position, id`
			)
			.bind(user.id)
			.all<ContactViewRow>();
		return res.results ?? [];
	} catch (e) {
		if (isMissingTable(e)) return []; // a Worker running before migration 0154
		throw e;
	}
}

/**
 * What the rail shows for each view. `current` is the page's canonical view. The link carries the
 * stored filter exactly: a filter naming a group (or anything else) that was deleted is kept, so
 * the view matches nobody rather than everyone, and the note comes from `filterReferenceNotes`.
 */
export function railViews(rows: ContactViewRow[], opts: { user: ViewUser; current: CanonicalView }): RailView[] {
	const currentKey = canonicalKey(opts.current);
	return rows.map((row) => {
		const stored = storedView(row);
		const params: Record<string, string> = { ...stored.filter };
		if (stored.sort !== 'created_at') params.sort = stored.sort;
		if (stored.dir !== 'desc') params.dir = stored.dir;
		params[VIEW_PARAM] = String(row.id);
		return {
			id: row.id,
			name: row.name,
			shared: row.shared === 1,
			mine: !!opts.user && row.owner_user_id === opts.user.id,
			canEdit: viewEditable(row, opts.user),
			href: `/contacts?${new URLSearchParams(params)}`,
			active: canonicalKey(stored) === currentKey,
			columns: storedColumns(row)
		};
	});
}

/** The page's filter (sort aside) is a saved view's stored filter. */
export function filterIsAView(rows: ContactViewRow[], current: CanonicalView): boolean {
	const key = JSON.stringify(current.filter);
	return Object.keys(current.filter).length > 0 && rows.some((r) => JSON.stringify(storedView(r).filter) === key);
}

/** What the page loaded about the things a filter can name (no query here). */
export type FilterRefs = {
	/** Every group the page loaded: the live ones plus an archived one `in` / `notin` names. */
	groups: { id: number; archived?: boolean }[];
	/** #836: the broken rule-based segments (rule-health's `brokenSegments`; only `in` / `notin` are read). */
	brokenSegmentIds: readonly number[];
	/** `company_id`'s company row was found (ignored without `company_id`). */
	companyFound: boolean;
	stageIds: number[];
	topicIds: number[];
	formIds: number[];
	/** Score definitions that exist among those `score` / `band` name. */
	scoreIds: number[];
	/** `campaign`'s campaign row was found (ignored without `campaign`). */
	campaignFound: boolean;
};

/**
 * Notes for a filter that names something deleted, archived or broken, from the filter on screen
 * (so they stay while it is on screen, whatever the address carried). Nothing is dropped or
 * widened: a deleted group, company, stage, form, campaign or score makes the filter match nobody
 * (the contacts query fails closed for a deleted score); a deleted Not in group, or a Not in
 * segment whose rule is broken, shows nobody too (#836: `notInDead` in resolveContactsFilter, so
 * "all matching" can't reach everyone). An In segment whose rule is broken matches what the
 * segment itself matches now (its broken rule matches nobody), so its note says the view may not
 * show who it should. `inView` = the filter is a saved view's, so the note speaks of the view.
 */
export function filterReferenceNotes(f: ContactsFilter, refs: FilterRefs, inView: boolean): string[] {
	const subject = inView ? 'This view' : 'This filter';
	const names = inView ? 'This view filters by' : 'This filter names';
	const nobody = (what: string) =>
		`${names} ${what} that was deleted, so it shows nobody. ${inView ? 'Change the filter or delete the view.' : 'Change the filter.'}`;
	const group = (id: number | null) => (id ? refs.groups.find((g) => g.id === id) : undefined);
	const broken = (id: number) => refs.brokenSegmentIds.includes(id);
	// #836: a broken segment's note comes first: "The filter still works." would not be true.
	const brokenSeg = (archived: boolean | undefined) => (archived ? 'a segment that is archived and whose rule is broken' : 'a segment whose rule is broken');
	const fixIt = "Fix the segment's rule or change the filter.";
	const notes: string[] = [];
	if (f.inGroup) {
		const g = group(f.inGroup);
		if (!g) notes.push(nobody('a group'));
		else if (broken(g.id)) notes.push(`${names} ${brokenSeg(g.archived)} (In group), so it may not show the contacts it should. ${fixIt}`);
		else if (g.archived) notes.push(`${names} a group that is archived (In group). The filter still works.`);
	}
	if (f.notInGroup) {
		const g = group(f.notInGroup);
		if (!g) notes.push(`${subject} leaves out a group that was deleted (Not in group), so it shows nobody. ${inView ? 'Change the filter or delete the view.' : 'Change the filter.'}`);
		else if (broken(g.id)) notes.push(`${subject} leaves out ${brokenSeg(g.archived)} (Not in group), so it shows nobody. ${fixIt}`);
		else if (g.archived) notes.push(`${subject} leaves out a group that is archived (Not in group). The filter still works.`);
	}
	if (f.companyId && !refs.companyFound) notes.push(nobody('a company'));
	if (typeof f.pipeline === 'number' && !refs.stageIds.includes(f.pipeline)) notes.push(nobody('a pipeline stage'));
	if (typeof f.form === 'number' && !refs.formIds.includes(f.form)) notes.push(nobody('a form'));
	if (f.campaign && !refs.campaignFound) notes.push(nobody('a campaign'));
	const scoreGone = [f.score?.scoreId, f.band?.scoreId].some((id) => id !== undefined && !refs.scoreIds.includes(id));
	if (scoreGone) notes.push(nobody('a score'));
	if (f.topicOut && !refs.topicIds.includes(f.topicOut)) {
		notes.push(`${subject} filters by a topic that is no longer on the preference page. Only opt-outs still on record match.`);
	}
	return notes;
}

export type ViewResult = { ok: true; id: number; message: string } | { ok: false; status: number; error: string };

const NAME_ERROR = `Name the view (1 to ${VIEW_NAME_MAX} characters).`;
const EMPTY_ERROR = 'Set a filter or a search first: a view with no filters is the whole table.';
const NOT_FOUND = 'View not found.';
const NOT_YOURS = 'Only its owner or an admin can change this view.';
const TOO_LONG = 'This filter is too long to save as a view. Remove a filter and try again.';
const NAME_TAKEN = 'You already have a view with that name. Pick another name.';
const OWNER_NAME_TAKEN = 'The owner already has a view with that name. Pick another name.';
const ORPHAN_NAME_TAKEN = 'Another view with no owner already has that name. Pick another name.';
const OWNER_FULL = `You have ${VIEWS_PER_OWNER} views, the most one person can keep. Delete one first.`;
const SHARED_FULL = `The team already has ${SHARED_VIEWS_MAX} shared views. Make one private or delete one first.`;
const NOT_ADMIN = 'Only admins can share or make private a view.';
const ORPHAN_PRIVATE = 'This view has no owner any more, so nobody could see it if it were private. Delete it instead.';

/** The user's permission as SQL: the owner, or an admin for a shared view (see `viewEditable`). */
const EDITABLE_SQL = '(owner_user_id = ? OR (shared = 1 AND ? = 1))';
function editableBinds(user: NonNullable<ViewUser>): [number, number] {
	return [user.id, user.role === 'admin' ? 1 : 0];
}
/** An owner's views (at most `VIEWS_PER_OWNER`, so the comparison can run here, in any case). */
async function ownerViews(db: D1Database, owner: number | null): Promise<{ id: number; name: string }[]> {
	const res = await db.prepare('SELECT id, name FROM contact_views WHERE owner_user_id IS ?').bind(owner).all<{ id: number; name: string }>();
	return res.results ?? [];
}

/** Another of these views has the name: trimmed, spaces collapsed, any case (accents included). */
function nameClash(rows: { id: number; name: string }[], name: string, except = 0): boolean {
	const key = viewNameKey(name);
	return rows.some((r) => r.id !== except && viewNameKey(r.name) === key);
}

/** The duplicate-name message, worded for who owns the view being named. */
function nameTakenError(owner: number | null, user: NonNullable<ViewUser>): string {
	if (owner === null) return ORPHAN_NAME_TAKEN;
	return owner === user.id ? NAME_TAKEN : OWNER_NAME_TAKEN;
}

/** Why a new view can't be saved now (cap first: another name would not help), or null. */
function createProblem(rows: { id: number; name: string }[], name: string): string | null {
	if (rows.length >= VIEWS_PER_OWNER) return OWNER_FULL;
	if (nameClash(rows, name)) return NAME_TAKEN;
	return null;
}

/** After a write changed no row: read the view again and say which condition failed. */
async function whyNotWritten(
	db: D1Database,
	user: NonNullable<ViewUser>,
	id: number,
	extra?: (row: ContactViewRow) => Promise<{ status: number; error: string } | null>
): Promise<{ ok: false; status: number; error: string }> {
	const found = await editableRow(db, user, id);
	if (!('row' in found)) return { ok: false, ...found };
	const why = extra ? await extra(found.row) : null;
	return why ? { ok: false, ...why } : { ok: false, status: 409, error: 'The view changed while saving. Reload and try again.' };
}

function viewId(raw: unknown): number | null {
	const n = Number(raw);
	return Number.isInteger(n) && n > 0 ? n : null;
}

/** The row when the user may see it; null otherwise (missing or someone else's private view). */
async function visibleRow(db: D1Database, user: ViewUser, rawId: unknown): Promise<ContactViewRow | null> {
	const id = viewId(rawId);
	if (!id || !user) return null;
	const row = await db
		.prepare('SELECT id, owner_user_id, name, filter, sort, dir, columns, shared, position FROM contact_views WHERE id = ?')
		.bind(id)
		.first<ContactViewRow>();
	return row && viewVisible(row, user) ? row : null;
}

async function editableRow(db: D1Database, user: ViewUser, rawId: unknown): Promise<{ row: ContactViewRow } | { status: number; error: string }> {
	const row = await visibleRow(db, user, rawId);
	if (!row) return { status: 404, error: NOT_FOUND };
	if (!viewEditable(row, user)) return { status: 403, error: NOT_YOURS };
	return { row };
}

/** "Save this view" / "Save as new": a private view of the posted address and columns. */
export async function createContactView(
	db: D1Database,
	user: ViewUser,
	input: { name: unknown; params: unknown; columns: unknown }
): Promise<ViewResult> {
	if (!user) return { ok: false, status: 401, error: 'Sign in again to save a view.' };
	const name = cleanViewName(input.name);
	if (!name) return { ok: false, status: 400, error: NAME_ERROR };
	const src = paramsFromForm(input.params);
	if (!src) return { ok: false, status: 400, error: TOO_LONG };
	const c = canonicalView(src);
	if (!Object.keys(c.filter).length) return { ok: false, status: 400, error: EMPTY_ERROR };
	const cols = cleanColumns(input.columns);
	const before = createProblem(await ownerViews(db, user.id), name);
	if (before) return { ok: false, status: 400, error: before };
	// The cap and the name check are part of the insert too, so two saves at once can't pass them
	// both (LOWER covers ASCII letters; the check above compares every letter).
	const row = await db
		.prepare(
			`INSERT INTO contact_views (owner_user_id, name, filter, sort, dir, columns, shared, position)
			 SELECT ?1, ?2, ?3, ?4, ?5, ?6, 0, (SELECT COALESCE(MAX(position), 0) + 1 FROM contact_views)
			 WHERE (SELECT COUNT(*) FROM contact_views WHERE owner_user_id = ?1) < ?7
			   AND NOT EXISTS (SELECT 1 FROM contact_views WHERE owner_user_id = ?1 AND LOWER(name) = LOWER(?2))
			 RETURNING id`
		)
		.bind(user.id, name, JSON.stringify(c.filter), c.sort, c.dir, cols ? JSON.stringify(cols) : null, VIEWS_PER_OWNER)
		.first<{ id: number }>();
	if (!row) {
		const after = createProblem(await ownerViews(db, user.id), name);
		return { ok: false, status: after ? 400 : 409, error: after ?? 'The view was not saved. Try again.' };
	}
	return { ok: true, id: row.id, message: `Saved view “${name}”.` };
}

/** "Update view": the view's filters, sort and columns become the posted ones. */
export async function updateContactView(
	db: D1Database,
	user: ViewUser,
	input: { id: unknown; params: unknown; columns: unknown }
): Promise<ViewResult> {
	const found = await editableRow(db, user, input.id);
	if (!('row' in found)) return { ok: false, ...found };
	if (!user) return { ok: false, status: 404, error: NOT_FOUND };
	const src = paramsFromForm(input.params);
	if (!src) return { ok: false, status: 400, error: TOO_LONG };
	const c = canonicalView(src);
	if (!Object.keys(c.filter).length) return { ok: false, status: 400, error: EMPTY_ERROR };
	const cols = cleanColumns(input.columns);
	const res = await db
		.prepare(
			`UPDATE contact_views SET filter = ?, sort = ?, dir = ?, columns = ?, updated_at = datetime('now')
			 WHERE id = ? AND ${EDITABLE_SQL}`
		)
		.bind(JSON.stringify(c.filter), c.sort, c.dir, cols ? JSON.stringify(cols) : null, found.row.id, ...editableBinds(user))
		.run();
	if (!res.meta.changes) return whyNotWritten(db, user, found.row.id);
	return { ok: true, id: found.row.id, message: `Updated view “${found.row.name}”.` };
}

/** Rename: the owner, or an admin for a shared view. Names are unique per owner, in any case. */
export async function renameContactView(db: D1Database, user: ViewUser, input: { id: unknown; name: unknown }): Promise<ViewResult> {
	const found = await editableRow(db, user, input.id);
	if (!('row' in found)) return { ok: false, ...found };
	if (!user) return { ok: false, status: 404, error: NOT_FOUND };
	const name = cleanViewName(input.name);
	if (!name) return { ok: false, status: 400, error: NAME_ERROR };
	const owner = found.row.owner_user_id;
	const clash = async (row: ContactViewRow) =>
		nameClash(await ownerViews(db, row.owner_user_id), name, row.id) ? { status: 400, error: nameTakenError(row.owner_user_id, user) } : null;
	const before = await clash(found.row);
	if (before) return { ok: false, ...before };
	// The permission and the name check are in the write itself. Names are stored trimmed with
	// spaces collapsed, so SQL's LOWER catches a racing duplicate in ASCII letters; `nameClash`
	// (above, and again on a refusal) compares every letter.
	const res = await db
		.prepare(
			`UPDATE contact_views SET name = ?, updated_at = datetime('now')
			 WHERE id = ? AND ${EDITABLE_SQL} AND owner_user_id IS ?
			   AND NOT EXISTS (SELECT 1 FROM contact_views o WHERE o.owner_user_id IS ? AND o.id != ? AND LOWER(o.name) = LOWER(?))`
		)
		.bind(name, found.row.id, ...editableBinds(user), owner, owner, found.row.id, name)
		.run();
	if (!res.meta.changes) return whyNotWritten(db, user, found.row.id, clash);
	return { ok: true, id: found.row.id, message: `Renamed the view to “${name}”.` };
}

/** Why sharing (or making private) this row is refused now, or null. */
async function shareProblem(db: D1Database, row: ContactViewRow, shared: boolean): Promise<{ status: number; error: string } | null> {
	if (!shared && row.owner_user_id === null) return { status: 400, error: ORPHAN_PRIVATE };
	if (shared && row.shared !== 1) {
		const n = await db.prepare('SELECT COUNT(*) AS n FROM contact_views WHERE shared = 1').first<{ n: number }>();
		if ((n?.n ?? 0) >= SHARED_VIEWS_MAX) return { status: 400, error: SHARED_FULL };
	}
	return null;
}

/** Share with the team / make private: admins only. */
export async function shareContactView(db: D1Database, user: ViewUser, input: { id: unknown; shared: boolean }): Promise<ViewResult> {
	const row = await visibleRow(db, user, input.id);
	if (!row || !user) return { ok: false, status: 404, error: NOT_FOUND };
	if (user.role !== 'admin') return { ok: false, status: 403, error: NOT_ADMIN };
	const before = await shareProblem(db, row, input.shared);
	if (before) return { ok: false, ...before };
	// The permission again in the write: an admin, a view they can see, an owner left when made
	// private, and the shared cap when sharing.
	const res = await db
		.prepare(
			`UPDATE contact_views SET shared = ?1, updated_at = datetime('now')
			 WHERE id = ?2 AND ?3 = 1 AND (shared = 1 OR owner_user_id = ?4)
			   AND (?1 = 1 OR owner_user_id IS NOT NULL)
			   AND (?1 = 0 OR shared = 1 OR (SELECT COUNT(*) FROM contact_views WHERE shared = 1) < ?5)`
		)
		.bind(input.shared ? 1 : 0, row.id, 1, user.id, SHARED_VIEWS_MAX)
		.run();
	if (!res.meta.changes) {
		// Read it again: gone or no longer visible, or a cap / owner condition that changed meanwhile.
		const now = await visibleRow(db, user, row.id);
		if (!now) return { ok: false, status: 404, error: NOT_FOUND };
		const why = await shareProblem(db, now, input.shared);
		return { ok: false, ...(why ?? { status: 409, error: 'The view changed while saving. Reload and try again.' }) };
	}
	return {
		ok: true,
		id: row.id,
		message: input.shared ? `“${row.name}” is shared with the team.` : `“${row.name}” is private again.`
	};
}

/** Delete: the owner, or an admin for a shared view. Contacts and groups are not touched. */
export async function deleteContactView(db: D1Database, user: ViewUser, input: { id: unknown }): Promise<ViewResult> {
	const found = await editableRow(db, user, input.id);
	if (!('row' in found)) return { ok: false, ...found };
	if (!user) return { ok: false, status: 404, error: NOT_FOUND };
	const res = await db
		.prepare(`DELETE FROM contact_views WHERE id = ? AND ${EDITABLE_SQL}`)
		.bind(found.row.id, ...editableBinds(user))
		.run();
	if (!res.meta.changes) return whyNotWritten(db, user, found.row.id);
	return { ok: true, id: found.row.id, message: `Deleted view “${found.row.name}”.` };
}

/** Per view, the groups its stored filter names (`in`, `notin`); views naming none left out. */
export function viewGroupIds(rows: ContactViewRow[]): ViewGroupRef[] {
	const out: ViewGroupRef[] = [];
	for (const r of rows) {
		const f = storedView(r).filter;
		const ref = { in: f.in ? Number(f.in) : null, notin: f.notin ? Number(f.notin) : null };
		if (ref.in !== null || ref.notin !== null) out.push(ref);
	}
	return out;
}
