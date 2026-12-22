// #822: the CSV import's targets on /contacts. The main target is a list or a hand-picked segment
// (existing by id, or new by kind + name); an optional second target is a hand-picked segment.
// Planning reads only, so a refused target writes nothing; `resolveTargets` checks both again, then creates.
// Every query here names the kinds it accepts (the lists.kind leak rule): a tag or company row,
// an archived group and a rules segment are never targets.

export type ImportKind = 'list' | 'segment';
export type ImportGroup = { id: number; name: string; kind: ImportKind };
/** An existing group to add to, or one to create once the file is known to be good. `legacy` =
 *  the pre-#822 bare list name: looked up (exact name, any state) only right before the insert,
 *  exactly as before. */
export type ImportPlan = { group: ImportGroup } | { create: { name: string; kind: ImportKind; legacy?: true } };
export type PlanResult = { ok: true; plan: ImportPlan } | { ok: false; error: string };

export const IMPORT_NAME_MAX = 60;
const DEFAULT_LIST_NAME = 'Imported list';

type Row = { id: number; name: string; kind: string; rules: string | null; archived_at: string | null };

const KIND_WORD: Record<ImportKind, string> = { list: 'list', segment: 'segment' };

/** Why a stored group can't take imported contacts, or null when it can. */
function refusal(row: Row, allowed: ImportKind[]): string | null {
	if (!(allowed as string[]).includes(row.kind)) {
		return allowed.length === 1
			? `“${row.name}” is not a hand-picked segment.`
			: `“${row.name}” is not a list or a segment. Import into a list or a hand-picked segment.`;
	}
	if (row.archived_at) return `“${row.name}” is archived. Restore it first, or pick another.`;
	if (row.rules) return `“${row.name}” is built from rules. Contacts join it by matching them, so it can't take an import.`;
	return null;
}

/** Why an existing group of the same kind and name (any case) blocks a new group of that name. */
function nameRefusal(row: Row): string | null {
	if (row.rules) return `A rule-based segment named “${row.name}” already exists. Pick another name.`;
	if (row.archived_at) return `“${row.name}” is archived. Restore it or pick another name.`;
	return null;
}

async function byId(db: D1Database, id: number, allowed: ImportKind[]): Promise<PlanResult> {
	const row = await db
		.prepare(`SELECT id, name, kind, rules, archived_at FROM lists WHERE id = ? AND kind IN ('list', 'segment', 'tag', 'company')`)
		.bind(id)
		.first<Row>();
	if (!row) return { ok: false, error: 'That list or segment no longer exists. Pick another.' };
	const why = refusal(row, allowed);
	if (why) return { ok: false, error: why };
	return { ok: true, plan: { group: { id: row.id, name: row.name, kind: row.kind as ImportKind } } };
}

/** The group of this kind named `name`, matched case-insensitively like the bulk bar's
 *  (`groupByName` in contact-bulk.ts): an exact-case match first, then one that can take contacts. */
function findByName(db: D1Database, kind: ImportKind, name: string): Promise<Row | null> {
	return db
		.prepare(
			`SELECT id, name, kind, rules, archived_at FROM lists WHERE name = ? COLLATE NOCASE AND kind = ?
			 ORDER BY (name = ?) DESC, (rules IS NULL AND archived_at IS NULL) DESC, id LIMIT 1`
		)
		.bind(name, kind, name)
		.first<Row>();
}

async function byName(db: D1Database, kind: ImportKind, name: string): Promise<PlanResult> {
	if (!name) return { ok: false, error: `Enter a name for the new ${KIND_WORD[kind]}.` };
	if (name.length > IMPORT_NAME_MAX) return { ok: false, error: `The ${KIND_WORD[kind]} name is too long (${IMPORT_NAME_MAX} characters at most).` };
	const row = await findByName(db, kind, name);
	if (!row) return { ok: true, plan: { create: { name, kind } } };
	const why = nameRefusal(row);
	if (why) return { ok: false, error: why };
	return { ok: true, plan: { group: { id: row.id, name: row.name, kind } } };
}

function positiveId(raw: FormDataEntryValue | null): number | null {
	const s = String(raw ?? '').trim();
	if (!/^\d{1,15}$/.test(s)) return null;
	const n = Number(s);
	return n > 0 ? n : null;
}

/**
 * The main target from the form: `target_id` (an existing list or hand-picked segment), or
 * `target_kind` (`list` | `segment`) + `list_name` for a new one (an existing one of that name and
 * kind is reused when it can take contacts). Neither field = the old form: the list named
 * `list_name` (default "Imported list"), created when missing, exactly as before #822.
 */
export async function planMainTarget(db: D1Database, data: FormData): Promise<PlanResult> {
	const rawId = data.get('target_id');
	const rawKind = String(data.get('target_kind') ?? '').trim();
	const name = String(data.get('list_name') ?? '').trim();
	if (rawId !== null && String(rawId).trim() !== '') {
		const id = positiveId(rawId);
		if (!id) return { ok: false, error: 'That list or segment no longer exists. Pick another.' };
		return byId(db, id, ['list', 'segment']);
	}
	if (rawKind) {
		if (rawKind !== 'list' && rawKind !== 'segment') return { ok: false, error: 'Import into a list or a hand-picked segment.' };
		return byName(db, rawKind, name);
	}
	// Legacy: a bare list name, reused whatever its state, as before. Looked up in resolveTargets,
	// right before the insert, as main did.
	return { ok: true, plan: { create: { name: name || DEFAULT_LIST_NAME, kind: 'list', legacy: true } } };
}

/** The optional "Also add to segment": `also_segment_id`, or `also_segment_name` for a new one. Null = none. */
export async function planAlsoSegment(db: D1Database, data: FormData): Promise<PlanResult | null> {
	const rawId = data.get('also_segment_id');
	const name = String(data.get('also_segment_name') ?? '').trim();
	if (rawId !== null && String(rawId).trim() !== '' && String(rawId).trim() !== '__new__') {
		const id = positiveId(rawId);
		if (!id) return { ok: false, error: 'That segment no longer exists. Pick another.' };
		return byId(db, id, ['segment']);
	}
	if (name) return byName(db, 'segment', name);
	if (String(rawId ?? '').trim() === '__new__') return { ok: false, error: 'Enter a name for the new segment.' };
	return null;
}

export type ResolvedTargets = { ok: true; target: ImportGroup; also: ImportGroup | null } | { ok: false; error: string };

type Step = { group: ImportGroup } | { create: { name: string; kind: ImportKind } } | { error: string };

/** The final look at one plan, reading only. A new group's name is looked up again: an existing
 *  one is reused when it can take contacts and refused otherwise (a rules or archived group is
 *  never written into). The legacy bare list name reuses any list of that exact name. */
async function finalCheck(db: D1Database, plan: ImportPlan): Promise<Step> {
	if ('group' in plan) return plan;
	const { name, kind, legacy } = plan.create;
	if (legacy) {
		const row = await db.prepare(`SELECT id FROM lists WHERE name = ? AND kind = 'list'`).bind(name).first<{ id: number }>();
		return row ? { group: { id: row.id, name, kind: 'list' } } : { create: { name, kind } };
	}
	const row = await findByName(db, kind, name);
	if (!row) return { create: { name, kind } };
	const why = nameRefusal(row);
	return why ? { error: why } : { group: { id: row.id, name: row.name, kind } };
}

async function create(db: D1Database, name: string, kind: ImportKind): Promise<ImportGroup> {
	const row = await db
		.prepare(`INSERT INTO lists (name, kind) VALUES (?, ?) RETURNING id`)
		.bind(name, kind)
		.first<{ id: number }>();
	return { id: row!.id, name, kind };
}

/** Both targets' final checks first, then the inserts (hand-picked: rules NULL), so a refused
 *  also-segment never leaves a new, empty main group behind. */
export async function resolveTargets(db: D1Database, main: ImportPlan, also: ImportPlan | null): Promise<ResolvedTargets> {
	const a = await finalCheck(db, main);
	if ('error' in a) return { ok: false, error: a.error };
	const b = also ? await finalCheck(db, also) : null;
	if (b && 'error' in b) return { ok: false, error: b.error };
	const target = 'group' in a ? a.group : await create(db, a.create.name, a.create.kind);
	const second = !b ? null : 'group' in b ? b.group : await create(db, b.create.name, b.create.kind);
	return { ok: true, target, also: second && second.id !== target.id ? second : null };
}

/** A main target and an also-segment that are the same group: only one is used. */
export function samePlan(a: ImportPlan, b: ImportPlan): boolean {
	if ('group' in a && 'group' in b) return a.group.id === b.group.id;
	if ('create' in a && 'create' in b) return a.create.kind === b.create.kind && a.create.name.toLowerCase() === b.create.name.toLowerCase();
	return false;
}

/** The import modal's preselected target from `/contacts?import=<id>`: an id that can take contacts, else null. */
export async function presetImportTarget(db: D1Database, raw: string | null): Promise<ImportGroup | null> {
	const id = positiveId(raw);
	if (!id) return null;
	const res = await byId(db, id, ['list', 'segment']);
	return res.ok && 'group' in res.plan ? res.plan.group : null;
}
