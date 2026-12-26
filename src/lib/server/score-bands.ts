// #886: renaming or removing a score band without widening any rule. Lives outside `scoring/` on
// purpose (it rewrites segment and automation rules through groups-bulk, which the scoring modules
// must not import).
//
// What names a band (by its label, any case, together with the score id):
//  - `score_band` rules (value = label, value2 = score id): segment rules, Condition steps, an
//    automation's contact conditions, "until conditions are met" waits (scoring conditions can't
//    name a score, see CONDITION_FIELDS);
//  - "Score changes" start triggers set to "enters band" (`trigger_config.band`), in both the
//    trigger rows and the automations' copy of the first trigger;
//  - saved contact views filtered by a band (`filter.band` = "<score id>:<label>").
//  - the band each contact is in (`contact_scores.band`), and changes recorded for the "Score changes"
//    starts but not read yet (`score_change_events.old_band` / `new_band`).
// A RENAME (the same band, a new label) rewrites all of them to the new label, in one batch with the
// score and through one mapping, so two bands can swap labels. The contacts stay in the band they
// were in: the next recompute sees no change, so nobody is recorded as entering or leaving a band and
// no automation starts. A REMOVAL marks the rules `DELETED_BAND` (they match nobody, "is not" too;
// rule-health reads them as dead). A trigger or a view on a removed band is left as it is: nobody
// enters a band that doesn't exist, and the band filter only ever matches people in it. When another
// band takes a removed band's label in the same save, that trigger or view is moved to a label no
// band has (`goneLabel`), so it never picks up the other band's people.
// Nothing here sends, schedules, activates or enrolls.

import { DELETED_BAND, ruleScoreId } from '$lib/condition-rules';
import { SCORE_LIMITS, parseBands, type ScoreInput } from '$lib/scoring';
import { changedMeanwhile, guardedWrites, ruleRewriteStatements, type GuardedRow, type PlannedRow } from './groups-bulk';
import { updateScore, type ScoreRow } from './scoring/store';

export type BandChanges = { renamed: Map<string, string>; removed: Set<string> };

const low = (s: string) => s.trim().toLowerCase();

/** What a trigger, a view or a recorded change on a removed band is set to when another band takes its
 *  label. The prefix comes first so cutting to the label length never gives the old label back. */
export const goneLabel = (label: string) => `(deleted) ${label}`.slice(0, SCORE_LIMITS.bandLabelMax);

/**
 * What a save does to the bands: `renamed` = old label (lower case) → new label, `removed` = labels
 * (lower case) that no longer mean what a stored rule naming them meant: a band no longer on the
 * score, also when a renamed band now has its label. `posted` = the form's bands, each with `from` =
 * the label it had when the page loaded (a band added on the page has none).
 */
export function bandChanges(beforeJson: string | null, after: { label: string }[], posted: unknown): BandChanges {
	const beforeLow = new Set(parseBands(beforeJson).map((b) => low(b.label)));
	const afterLow = new Set(after.map((b) => low(b.label)));
	const renamed = new Map<string, string>();
	for (const p of Array.isArray(posted) ? posted : []) {
		if (!p || typeof p !== 'object') continue;
		const from = (p as { from?: unknown }).from;
		const label = (p as { label?: unknown }).label;
		if (typeof from !== 'string' || typeof label !== 'string') continue;
		const f = low(from);
		const t = label.trim();
		// A case-only change is no rename: labels are compared ignoring case.
		if (!beforeLow.has(f) || !t || low(t) === f || !afterLow.has(low(t))) continue;
		renamed.set(f, t);
	}
	const removed = new Set<string>();
	for (const b of beforeLow) if (!afterLow.has(b) && !renamed.has(b)) removed.add(b);
	// A label a renamed band took over, unless its own band was renamed too (a swap).
	for (const t of renamed.values()) if (!renamed.has(low(t))) removed.add(low(t));
	return { renamed, removed };
}

/** The band list two score rows hold is the same (label and minimum, in order). */
export function sameBands(a: string | null, b: string | null): boolean {
	const norm = (raw: string | null) => JSON.stringify(parseBands(raw).map((x) => [x.label, x.min]));
	return norm(a) === norm(b);
}

function parseObject(raw: string | null): Record<string, unknown> | null {
	if (!raw) return null;
	try {
		const v = JSON.parse(raw) as unknown;
		return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

/**
 * The contacts' stored bands and the changes not read yet, moved through one mapping. A label a
 * renamed band took over (`removed`): the contacts who had it get the band their value is in now
 * (`after`), so they never read as the other band's people, and nothing is recorded for it.
 */
function storedBandStatements(db: D1Database, scoreId: number, changes: BandChanges, before: string[], after: { label: string; min: number }[]): D1PreparedStatement[] {
	const afterLow = new Set(after.map((b) => low(b.label)));
	const map = [
		...[...changes.renamed].map(([f, t]) => ({ f, t, gone: 0 })),
		...[...changes.removed].filter((l) => afterLow.has(l)).map((l) => ({ f: l, t: goneLabel(l), gone: 1 }))
	];
	if (!map.length) return [];
	// SQLite's LOWER only folds A to Z, so a label like "ÉLITE" is also looked up as it folds there.
	for (const label of before) {
		const f = label.trim().replace(/[A-Z]/g, (c) => c.toLowerCase());
		const m = f === low(label) ? undefined : map.find((x) => x.f === low(label));
		if (m) map.push({ ...m, f });
	}
	const json = JSON.stringify(map);
	const hit = (col: string) => `FROM json_each(?1) m WHERE json_extract(m.value, '$.f') = LOWER(TRIM(${col}))`;
	const moved = (col: string) => `COALESCE((SELECT json_extract(m.value, '$.t') ${hit(col)}), ${col})`;
	return [
		db
			.prepare(
				`UPDATE contact_scores SET band = (SELECT CASE WHEN json_extract(m.value, '$.gone') = 1
					THEN (SELECT json_extract(b.value, '$.label') FROM json_each(?2) b WHERE contact_scores.value >= json_extract(b.value, '$.min') ORDER BY json_extract(b.value, '$.min') DESC LIMIT 1)
					ELSE json_extract(m.value, '$.t') END ${hit('contact_scores.band')})
				 WHERE score_id = ?3 AND band IS NOT NULL AND EXISTS (SELECT 1 ${hit('contact_scores.band')})`
			)
			.bind(json, JSON.stringify(after), scoreId),
		db.prepare(`UPDATE score_change_events SET old_band = ${moved('old_band')}, new_band = ${moved('new_band')} WHERE score_id = ?2`).bind(json, scoreId)
	];
}

/** The writes (not run) for `changes` on score `scoreId`, and the rows they are guarded on. `after` =
 *  the score's bands as saved, `before` = the labels it had. */
export async function bandRewriteStatements(db: D1Database, scoreId: number, changes: BandChanges, before: string[], after: { label: string; min: number }[]): Promise<{ stmts: D1PreparedStatement[]; planned: PlannedRow[] }> {
	const stmts: D1PreparedStatement[] = [];
	const planned: PlannedRow[] = [];
	if (!changes.renamed.size && !changes.removed.size) return { stmts, planned };
	const rw = await ruleRewriteStatements(db, (r) => {
		if (r.invalid || r.field !== 'score_band' || ruleScoreId(r) !== scoreId || typeof r.value !== 'string') return null;
		const v = low(r.value);
		const to = changes.renamed.get(v);
		if (to !== undefined) return { ...r, value: to };
		if (changes.removed.has(v)) return { ...r, invalid: DELETED_BAND };
		return null;
	});
	stmts.push(...rw.stmts);
	planned.push(...rw.planned);
	if (!changes.renamed.size) return { stmts, planned };
	stmts.push(...storedBandStatements(db, scoreId, changes, before, after));

	const afterLow = new Set(after.map((b) => low(b.label)));
	/** The label a trigger or a view naming `label` gets, or undefined to leave it. */
	const movedLabel = (label: string): string | undefined =>
		changes.renamed.get(low(label)) ?? (changes.removed.has(low(label)) && afterLow.has(low(label)) ? goneLabel(label.trim()) : undefined);

	// "Score changes" starts set to "enters band".
	for (const table of ['automation_triggers', 'automations'] as const) {
		const rows = new Map<number, GuardedRow>();
		const res = await db
			.prepare(`SELECT id, trigger_config FROM ${table} WHERE trigger_type = 'score_changed' AND trigger_config IS NOT NULL`)
			.all<{ id: number; trigger_config: string }>();
		for (const t of res.results) {
			const cfg = parseObject(t.trigger_config);
			if (!cfg || Number(cfg.score_id) !== scoreId || typeof cfg.band !== 'string') continue;
			const to = movedLabel(cfg.band);
			if (to === undefined) continue;
			rows.set(t.id, { set: { trigger_config: JSON.stringify({ ...cfg, band: to }) }, old: { trigger_config: t.trigger_config } });
			planned.push({ table, id: t.id, old: { trigger_config: t.trigger_config }, where: 'a Score changes start' });
		}
		if (rows.size) stmts.push(...guardedWrites(db, table, rows));
	}

	// Saved contact views filtered by the band.
	const viewRows = new Map<number, GuardedRow>();
	const views = await db.prepare('SELECT id, name, filter FROM contact_views').all<{ id: number; name: string; filter: string }>();
	for (const v of views.results) {
		const f = parseObject(v.filter);
		const band = f && typeof f.band === 'string' ? f.band : null;
		if (!f || !band) continue;
		const i = band.indexOf(':');
		if (i < 0 || Number(band.slice(0, i)) !== scoreId) continue;
		const to = movedLabel(band.slice(i + 1));
		if (to === undefined) continue;
		viewRows.set(v.id, { set: { filter: JSON.stringify({ ...f, band: `${scoreId}:${to}` }) }, old: { filter: v.filter } });
		planned.push({ table: 'contact_views', id: v.id, old: { filter: v.filter }, where: `the saved view «${v.name}»` });
	}
	if (viewRows.size) stmts.push(...guardedWrites(db, 'contact_views', viewRows));
	return { stmts, planned };
}

export const BANDS_OUT_OF_DATE = 'Not saved: the bands were changed after this page was opened. Reload the page, then make your change again.';

class BandsOutOfDate extends Error {}

/**
 * Save a score's settings (`updateScore`) and, in the same batch, rename or mark what names its
 * bands. `loadedBands` = the stored band list the page was opened with: when the score holds another
 * list by now (or the page didn't say), a save that would change the bands is refused, because its
 * `from` labels no longer say which band is which. A batch that fails because a rewritten row was
 * saved meanwhile is built again and tried once more; a final failure saves nothing and says so.
 */
export async function saveScoreWithBands(
	db: D1Database,
	id: number,
	input: ScoreInput,
	postedBands: unknown,
	loadedBands: string | null | undefined
): Promise<{ ok: true } | { ok: false; error: string }> {
	for (let attempt = 1; ; attempt++) {
		let planned: PlannedRow[] = [];
		try {
			return await updateScore(db, id, input, {
				extra: async (before: ScoreRow) => {
					const saving = JSON.stringify(input.bands);
					if (loadedBands === undefined ? !sameBands(before.bands, saving) : !sameBands(before.bands, loadedBands)) throw new BandsOutOfDate();
					planned = [{ table: 'score_defs', id, old: { bands: before.bands }, where: 'this score' }];
					const built = await bandRewriteStatements(db, id, bandChanges(before.bands, input.bands, postedBands), parseBands(before.bands).map((b) => b.label), input.bands);
					planned.push(...built.planned);
					return built.stmts;
				}
			});
		} catch (e) {
			if (e instanceof BandsOutOfDate) return { ok: false, error: BANDS_OUT_OF_DATE };
			const changed = await changedMeanwhile(db, planned);
			if (changed.length && attempt < 2) continue;
			console.error('score save failed:', e instanceof Error ? e.message : String(e));
			return {
				ok: false,
				error: changed.length
					? `Not saved: ${changed.slice(0, 5).join(', ')} ${changed.length === 1 ? 'was' : 'were'} changed at the same moment. Try again.`
					: 'Not saved: the bands could not be updated everywhere they are used. Try again.'
			};
		}
	}
}
