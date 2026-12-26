// Pipeline (#206): stages, one card per contact, and a history row for every add / stage
// move / remove. No SvelteKit imports on purpose — the automation engine and the Data API
// (#205 part 2) call these directly with their own `Actor`.
import {
	DEAL_TEXT_MAX,
	STALE_DAYS_MAX,
	STALE_DAYS_MIN,
	columnWeighted,
	isCalendarDate,
	isStageColor,
	type ContactDirection,
	type StageColor,
	type StageKind
} from '$lib/pipeline';
import { firePipelineStageTriggers } from './pipeline-trigger';
import { closingThisMonthSql, noNextStepSql, stalledCardSql, weightedValueSql } from './pipeline-dashboard';
import { containsSql } from './sql-match';
import { visibleCampaignSql } from './system-mail';

export type ActorKind = 'user' | 'automation' | 'api' | 'system';
/** Who did it. `id` = users.id for 'user', automations.id for 'automation', api_keys.id for 'api'. */
export type Actor = { kind: ActorKind; id?: number | null };

export type Stage = {
	id: number;
	pipeline_id: number;
	name: string;
	color: string | null;
	position: number;
	kind: StageKind;
	/** #788: 0–100, open stages only (won counts as 100, lost as 0). NULL = none. */
	probability: number | null;
	/** #788: stalled after this many days in the stage. NULL = STALLED_DAYS. */
	stale_days: number | null;
	created_at: string;
};

export type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string };

const NAME_MAX = 40;
const NOTE_MAX = 2000;

async function getStage(db: D1Database, id: number): Promise<Stage | null> {
	return db.prepare('SELECT * FROM pipeline_stages WHERE id = ?').bind(id).first<Stage>();
}

export async function listStages(db: D1Database): Promise<Stage[]> {
	const rows = await db.prepare('SELECT * FROM pipeline_stages ORDER BY position, id').all<Stage>();
	return rows.results;
}

/** The first stage (by position) of a kind — "Mark won" / "Mark lost" target. */
export async function stageOfKind(db: D1Database, kind: StageKind): Promise<Stage | null> {
	return db
		.prepare('SELECT * FROM pipeline_stages WHERE kind = ? ORDER BY position, id LIMIT 1')
		.bind(kind)
		.first<Stage>();
}

function cleanName(name: unknown): string | null {
	const n = String(name ?? '').trim().slice(0, NAME_MAX);
	return n || null;
}

export const PROBABILITY_ERROR = 'Probability must be a whole number from 0 to 100.';
export const STALE_DAYS_ERROR = `Stale after must be a whole number of days from ${STALE_DAYS_MIN} to ${STALE_DAYS_MAX}.`;

/** #788: a whole number in [min, max]; '' / null → null (not set); anything else → undefined (invalid). */
export function parseBoundedInt(v: unknown, min: number, max: number): number | null | undefined {
	if (v === null || v === undefined) return null;
	const s = typeof v === 'number' ? String(v) : String(v).trim().replace(/%$/, '').trim();
	if (!s) return null;
	if (!/^\d+$/.test(s)) return undefined;
	const n = Number(s);
	return n >= min && n <= max ? n : undefined;
}

/** #788: validate a stage's probability / stale_days input (undefined = not given). */
function stageSettings(input: {
	probability?: unknown;
	stale_days?: unknown;
}): { probability?: number | null; stale_days?: number | null } | string {
	const out: { probability?: number | null; stale_days?: number | null } = {};
	if (input.probability !== undefined) {
		const p = parseBoundedInt(input.probability, 0, 100);
		if (p === undefined) return PROBABILITY_ERROR;
		out.probability = p;
	}
	if (input.stale_days !== undefined) {
		const d = parseBoundedInt(input.stale_days, STALE_DAYS_MIN, STALE_DAYS_MAX);
		if (d === undefined) return STALE_DAYS_ERROR;
		out.stale_days = d;
	}
	return out;
}

export async function createStage(
	db: D1Database,
	input: { name: string; color?: string | null; kind?: StageKind; probability?: unknown; stale_days?: unknown }
): Promise<Result<{ id: number }>> {
	const name = cleanName(input.name);
	if (!name) return { ok: false, error: 'Stage name is required.' };
	const color: StageColor = isStageColor(input.color) ? input.color : 'muted';
	const kind: StageKind = input.kind === 'won' || input.kind === 'lost' ? input.kind : 'open';
	const settings = stageSettings(input);
	if (typeof settings === 'string') return { ok: false, error: settings };
	const row = await db
		.prepare(
			`INSERT INTO pipeline_stages (name, color, kind, probability, stale_days, position)
			 VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(position), -1) + 1 FROM pipeline_stages))
			 RETURNING id`
		)
		.bind(name, color, kind, settings.probability ?? null, settings.stale_days ?? null)
		.first<{ id: number }>();
	return { ok: true, id: row!.id };
}

async function openStageCount(db: D1Database): Promise<number> {
	const r = await db.prepare("SELECT COUNT(*) AS n FROM pipeline_stages WHERE kind = 'open'").first<{ n: number }>();
	return r?.n ?? 0;
}

export async function updateStage(
	db: D1Database,
	id: number,
	input: { name?: string; color?: string | null; kind?: StageKind; probability?: unknown; stale_days?: unknown }
): Promise<Result> {
	const stage = await getStage(db, id);
	if (!stage) return { ok: false, error: 'Stage not found.' };
	const name = input.name === undefined ? stage.name : cleanName(input.name);
	if (!name) return { ok: false, error: 'Stage name is required.' };
	const color = input.color === undefined ? stage.color : isStageColor(input.color) ? input.color : 'muted';
	let kind = stage.kind;
	if (input.kind !== undefined) {
		if (!['open', 'won', 'lost'].includes(input.kind)) return { ok: false, error: 'Unknown stage kind.' };
		kind = input.kind;
	}
	if (stage.kind === 'open' && kind !== 'open' && (await openStageCount(db)) <= 1) {
		return { ok: false, error: 'The pipeline needs at least one open stage.' };
	}
	const settings = stageSettings(input);
	if (typeof settings === 'string') return { ok: false, error: settings };
	const probability = settings.probability === undefined ? stage.probability : settings.probability;
	const staleDays = settings.stale_days === undefined ? stage.stale_days : settings.stale_days;
	const stmts: D1PreparedStatement[] = [
		db
			.prepare('UPDATE pipeline_stages SET name = ?, color = ?, kind = ?, probability = ?, stale_days = ? WHERE id = ?')
			.bind(name, color, kind, probability ?? null, staleDays ?? null, id)
	];
	// #788: a lost reason never outlives the lost stage — a stage that stops being lost clears its cards' reasons.
	if (stage.kind === 'lost' && kind !== 'lost') {
		stmts.push(db.prepare('UPDATE pipeline_cards SET lost_reason = NULL WHERE stage_id = ? AND lost_reason IS NOT NULL').bind(id));
	}
	await db.batch(stmts);
	return { ok: true };
}

/** Set the stage order to `ids` (must name every stage exactly once). */
export async function reorderStages(db: D1Database, ids: number[]): Promise<Result> {
	const stages = await listStages(db);
	const known = new Set(stages.map((s) => s.id));
	if (ids.length !== stages.length || new Set(ids).size !== ids.length || !ids.every((i) => known.has(i))) {
		return { ok: false, error: 'Stage order is out of date — reload and try again.' };
	}
	await db.batch(ids.map((sid, i) => db.prepare('UPDATE pipeline_stages SET position = ? WHERE id = ?').bind(i, sid)));
	return { ok: true };
}

/** Move a stage one place up (-1) or down (+1) — the button/keyboard fallback for drag. */
export async function nudgeStage(db: D1Database, id: number, delta: -1 | 1): Promise<Result> {
	const ids = (await listStages(db)).map((s) => s.id);
	const i = ids.indexOf(id);
	if (i < 0) return { ok: false, error: 'Stage not found.' };
	const j = i + delta;
	if (j < 0 || j >= ids.length) return { ok: true };
	[ids[i], ids[j]] = [ids[j]!, ids[i]!];
	return reorderStages(db, ids);
}

/** Delete a stage. Cards in it (and history that points at it) move to `moveTo`, which is
 *  required when the stage has cards. The last open stage can't be deleted. */
/** `also` (#839): more writes sent in the same batch as the delete (the stage editor's pauses and
 *  rule marks), so they all happen or none does. */
export async function deleteStage(db: D1Database, id: number, moveTo: number | null, also: D1PreparedStatement[] = []): Promise<Result<{ moved: number }>> {
	const stage = await getStage(db, id);
	if (!stage) return { ok: false, error: 'Stage not found.' };
	if (stage.kind === 'open' && (await openStageCount(db)) <= 1) {
		return { ok: false, error: "The last open stage can't be deleted." };
	}
	const cards = await db
		.prepare('SELECT COUNT(*) AS n FROM pipeline_cards WHERE stage_id = ?')
		.bind(id)
		.first<{ n: number }>();
	const n = cards?.n ?? 0;
	if (moveTo === id) return { ok: false, error: 'Pick a different stage to move cards to.' };
	const dest = moveTo != null ? await getStage(db, moveTo) : null;
	if (moveTo != null && !dest) return { ok: false, error: 'Destination stage not found.' };
	if (n > 0 && moveTo == null) return { ok: false, error: 'This stage has cards — pick a stage to move them to.' };

	const stmts: D1PreparedStatement[] = [];
	if (moveTo != null) {
		// One 'system' history row per moved card. Rows never point at the deleted stage
		// (they're rewritten to the destination below), so the stage name goes in the note.
		stmts.push(
			db
				.prepare(
					`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, actor_id, note)
					 SELECT contact_id, ?1, ?1, 'system', NULL, ?2 FROM pipeline_cards WHERE stage_id = ?3 ORDER BY position, id`
				)
				.bind(moveTo, `Moved here when stage “${stage.name}” was deleted.`.slice(0, NOTE_MAX), id)
		);
		// Moved cards land after the destination's existing cards, keeping their own order.
		stmts.push(
			db
				.prepare(
					`UPDATE pipeline_cards
					 SET stage_id = ?1,
					     position = position + 1 + (SELECT COALESCE(MAX(position), -1) FROM pipeline_cards WHERE stage_id = ?1),
					     lost_reason = CASE WHEN ?3 = 1 THEN lost_reason ELSE NULL END,
					     updated_at = datetime('now')
					 WHERE stage_id = ?2`
				)
				// #788: only a lost destination keeps the cards' lost reasons.
				.bind(moveTo, id, dest?.kind === 'lost' ? 1 : 0),
			db.prepare('UPDATE pipeline_history SET from_stage_id = ? WHERE from_stage_id = ?').bind(moveTo, id),
			// #887: a rewritten row remembers the deleted stage, so it never reads as a real move into
			// the destination (exit goals "Moved to a pipeline stage").
			db.prepare('UPDATE pipeline_history SET to_stage_id = ?, to_stage_deleted = COALESCE(to_stage_deleted, to_stage_id) WHERE to_stage_id = ?').bind(moveTo, id)
		);
	}
	stmts.push(db.prepare('DELETE FROM pipeline_stages WHERE id = ?').bind(id));
	await db.batch([...stmts, ...also]);
	return { ok: true, moved: n };
}

// ---- cards ----

export type CardOpts = {
	value?: number | null;
	note?: string | null;
	owner?: number | null;
	/** #788: 'YYYY-MM-DD' calendar date (Settings → Timezone), null clears. */
	expected_close_on?: string | null;
	/** #788: ≤ DEAL_TEXT_MAX; null clears it and its due date. */
	next_step?: string | null;
	/** #788: only together with a next step. */
	next_step_due_on?: string | null;
	/** #788: ≤ DEAL_TEXT_MAX; only while the card is in a lost stage. */
	lost_reason?: string | null;
};

/** #788: check the deal fields of `opts` (real calendar dates, lengths); trims text, '' → null.
 *  Mutates `opts` to the cleaned values. Returns the error message, or null when fine. */
export function cleanDealFields(opts: CardOpts): string | null {
	for (const k of ['expected_close_on', 'next_step_due_on'] as const) {
		const v = opts[k];
		if (v === undefined) continue;
		const s = v === null ? '' : String(v).trim();
		if (s && !isCalendarDate(s)) {
			return `${k === 'expected_close_on' ? 'Expected close' : 'Next step due'} must be a real date like 2026-03-31.`;
		}
		opts[k] = s || null;
	}
	for (const k of ['next_step', 'lost_reason'] as const) {
		const v = opts[k];
		if (v === undefined) continue;
		const s = v === null ? '' : String(v).trim();
		if (s.length > DEAL_TEXT_MAX) {
			return `${k === 'next_step' ? 'Next step' : 'Lost reason'} can be at most ${DEAL_TEXT_MAX} characters.`;
		}
		opts[k] = s || null;
	}
	return null;
}

export const DUE_NEEDS_STEP_ERROR = 'A due date needs a next step.';
export const LOST_REASON_STAGE_ERROR = 'A lost reason can only be set while the card is in a lost stage.';

/** #788: the cross-field rules for cleaned deal fields (`cleanDealFields` first) on a card that
 *  will sit in a `kind` stage with `storedNextStep` stored. An explicit `next_step: null` clears
 *  the due date whatever was given (`normalizeNextStep`), so it is never refused for that; a due
 *  date while the card ends up with no next step is; a lost reason needs a lost stage. */
export function dealRuleProblem(opts: CardOpts, storedNextStep: string | null, kind: StageKind | string): string | null {
	const step = opts.next_step !== undefined ? opts.next_step : storedNextStep;
	if (opts.next_step !== null && opts.next_step_due_on && !step) return DUE_NEEDS_STEP_ERROR;
	if (opts.lost_reason && kind !== 'lost') return LOST_REASON_STAGE_ERROR;
	return null;
}

/** #788: clearing the next step clears its due date — every path (form, API, assistant). */
function normalizeNextStep(opts: CardOpts): void {
	if (opts.next_step === null) opts.next_step_due_on = null;
}

/** History note for a move into a lost stage: the operator's note exactly as given (as before
 *  #788), then "Lost reason: …" on its own line when there is a reason. */
function lostNote(note: string | null | undefined, reason: string | null): string | null {
	if (!reason) return note ?? null;
	return note ? `${note}\nLost reason: ${reason}` : `Lost reason: ${reason}`;
}

/** Parse a form/API value field: '' → null, '1,200' / '$1200' → 1200, junk → undefined. */
export function parseValue(v: unknown): number | null | undefined {
	if (v === null || v === undefined) return null;
	if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined;
	const s = String(v).replace(/[$,\s]/g, '');
	if (!s) return null;
	if (!/^\d+(\.\d+)?$/.test(s)) return undefined;
	const n = Math.round(Number(s));
	return n <= Number.MAX_SAFE_INTEGER ? n : undefined;
}

function historyStmt(db: D1Database, contactId: number, from: number | null, to: number | null, actor: Actor, note?: string | null) {
	return db
		.prepare(
			`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, actor_id, note)
			 VALUES (?, ?, ?, ?, ?, ?)`
		)
		.bind(contactId, from, to, actor.kind, actor.id ?? null, note ? String(note).slice(0, NOTE_MAX) : null);
}

type CardRow = { id: number; contact_id: number; stage_id: number; position: number; next_step: string | null };

/** #207: a card entered `stageId` (added, or moved from another stage) — fire the
 *  "Enters a pipeline stage" automation trigger. Best-effort: never fails the move. A stage
 *  deletion's bulk move (deleteStage) is not an entry and doesn't come through here. */
async function stageEntered(db: D1Database, contactId: number, stageId: number, actor: Actor): Promise<void> {
	try {
		await firePipelineStageTriggers(db, contactId, stageId, actor);
	} catch {
		/* best-effort — a trigger failure must never undo or fail the move */
	}
}

async function getCard(db: D1Database, contactId: number): Promise<CardRow | null> {
	return db
		.prepare('SELECT id, contact_id, stage_id, position, next_step FROM pipeline_cards WHERE contact_id = ?')
		.bind(contactId)
		.first<CardRow>();
}

/** Put a contact on the board. Already there → treated as a move to `stageId` (plus any
 *  value/note/owner given). */
export async function addToPipeline(
	db: D1Database,
	contactId: number,
	stageId: number,
	actor: Actor,
	opts: CardOpts = {},
	// triggers false: don't fire stage-entered automations (the assistant, #301). #789 onlyNew: a
	// contact already on the board is left exactly as it is (no move, no edit, no history).
	flags: { triggers?: boolean; onlyNew?: boolean } = {}
): Promise<Result<{ created: boolean }>> {
	const stage = await getStage(db, stageId);
	if (!stage) return { ok: false, error: 'Stage not found.' };
	const contact = await db.prepare('SELECT id FROM contacts WHERE id = ?').bind(contactId).first();
	if (!contact) return { ok: false, error: 'Contact not found.' };
	const existing = await getCard(db, contactId);
	// #789 onlyNew: an existing card is left exactly as it is, before any check, move or write.
	if (existing && flags.onlyNew) return { ok: true, created: false };
	const fields: CardOpts = { ...opts };
	const bad = cleanDealFields(fields);
	if (bad) return { ok: false, error: bad };
	normalizeNextStep(fields);
	// Every rule is checked here, before any write: a refusal never leaves a half-applied move
	// (history written, triggers fired). The card ends up in `stage`; an existing card keeps its
	// stored next step unless one is given.
	const rule = dealRuleProblem(fields, existing?.next_step ?? null, stage.kind);
	if (rule) return { ok: false, error: rule };
	if (fields.owner != null && !(await db.prepare('SELECT id FROM users WHERE id = ?').bind(fields.owner).first())) {
		return { ok: false, error: 'Owner not found.' };
	}

	const ins = await db
		.prepare(
			`INSERT INTO pipeline_cards (contact_id, stage_id, value, note, owner_user_id,
			                             expected_close_on, next_step, next_step_due_on, lost_reason,
			                             position, entered_stage_at)
			 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9,
			         (SELECT COALESCE(MAX(position), -1) + 1 FROM pipeline_cards WHERE stage_id = ?2),
			         datetime('now'))
			 ON CONFLICT(contact_id) DO NOTHING`
		)
		.bind(
			contactId,
			stageId,
			fields.value ?? null,
			fields.note ? fields.note.slice(0, NOTE_MAX) : null,
			fields.owner ?? null,
			fields.expected_close_on ?? null,
			fields.next_step ?? null,
			fields.next_step ? (fields.next_step_due_on ?? null) : null,
			stage.kind === 'lost' ? (fields.lost_reason ?? null) : null
		)
		.run();
	if (ins.meta.changes) {
		const note = stage.kind === 'lost' ? lostNote(null, fields.lost_reason ?? null) : null;
		await historyStmt(db, contactId, null, stageId, actor, note).run();
		if (flags.triggers ?? true) await stageEntered(db, contactId, stageId, actor);
		return { ok: true, created: true };
	}
	// Added by someone else between the read above and the insert: onlyNew still leaves it alone.
	if (flags.onlyNew) return { ok: true, created: false };
	// Already on the board: a move (a lost reason travels with a stage change), then the other
	// fields (the lost reason too when the card was already in that lost stage).
	const { lost_reason: lostReason, ...rest } = fields;
	const changing = !!existing && existing.stage_id !== stageId;
	const moved = await moveCard(db, contactId, stageId, actor, { triggers: flags.triggers, lostReason: changing ? lostReason : undefined });
	if (!moved.ok) return moved;
	const upd = await updateCard(db, contactId, changing || lostReason === undefined ? rest : { ...rest, lost_reason: lostReason });
	if (!upd.ok) return upd;
	return { ok: true, created: false };
}

/** Move a card to `stageId` (optionally to index `position` within that column, 0-based).
 *  A stage change stamps `entered_stage_at` and writes history; a same-column reorder doesn't. */
export async function moveCard(
	db: D1Database,
	contactId: number,
	stageId: number,
	actor: Actor,
	// #788: `lostReason` is stored (and added to the history note) on a move INTO a lost stage;
	// a move to a stage that isn't lost clears the card's lost reason. Ignored otherwise.
	opts: { position?: number; note?: string | null; triggers?: boolean; lostReason?: string | null } = {}
): Promise<Result<{ changed: boolean }>> {
	const card = await getCard(db, contactId);
	if (!card) return { ok: false, error: 'Contact is not in the pipeline.' };
	const target = await getStage(db, stageId);
	if (!target) return { ok: false, error: 'Stage not found.' };
	let lostReason: string | null = null;
	if (opts.lostReason !== undefined && opts.lostReason !== null) {
		const f: CardOpts = { lost_reason: opts.lostReason };
		const bad = cleanDealFields(f);
		if (bad) return { ok: false, error: bad };
		lostReason = f.lost_reason ?? null;
	}
	const stageChanged = card.stage_id !== stageId;
	if (!stageChanged && opts.position === undefined) return { ok: true, changed: false };

	const others = await db
		.prepare('SELECT id FROM pipeline_cards WHERE stage_id = ? AND id != ? ORDER BY position, id')
		.bind(stageId, card.id)
		.all<{ id: number }>();
	const order = others.results.map((r) => r.id);
	const at =
		opts.position === undefined || !Number.isFinite(opts.position)
			? order.length
			: Math.max(0, Math.min(order.length, Math.floor(opts.position)));
	order.splice(at, 0, card.id);

	// Into a lost stage: the given reason (or none). Any stage that isn't lost: no reason.
	const intoLost = stageChanged && target.kind === 'lost';
	const stmts: D1PreparedStatement[] = [
		db
			.prepare(
				`UPDATE pipeline_cards
				 SET stage_id = ?1, updated_at = datetime('now'),
				     entered_stage_at = CASE WHEN stage_id = ?1 THEN entered_stage_at ELSE datetime('now') END,
				     lost_reason = CASE WHEN ?3 = 1 THEN ?4 WHEN ?5 = 1 THEN NULL ELSE lost_reason END
				 WHERE id = ?2`
			)
			.bind(stageId, card.id, intoLost ? 1 : 0, lostReason, target.kind !== 'lost' ? 1 : 0),
		...order.map((id, i) => db.prepare('UPDATE pipeline_cards SET position = ? WHERE id = ?').bind(i, id))
	];
	if (stageChanged) {
		stmts.push(historyStmt(db, contactId, card.stage_id, stageId, actor, intoLost ? lostNote(opts.note, lostReason) : opts.note));
	}
	await db.batch(stmts);
	if (stageChanged && (opts.triggers ?? true)) await stageEntered(db, contactId, stageId, actor);
	return { ok: true, changed: stageChanged };
}

export async function removeFromPipeline(
	db: D1Database,
	contactId: number,
	actor: Actor,
	note?: string | null
): Promise<Result<{ removed: boolean }>> {
	const card = await getCard(db, contactId);
	if (!card) return { ok: true, removed: false };
	await db.batch([
		db.prepare('DELETE FROM pipeline_cards WHERE id = ?').bind(card.id),
		historyStmt(db, contactId, card.stage_id, null, actor, note)
	]);
	return { ok: true, removed: true };
}

/** Edit value / note / owner and the #788 deal fields. Key-present semantics: an omitted key is
 *  left alone, null clears. Clearing the next step (null or blank) clears its due date whatever
 *  was given; a due date on a card left with no next step is refused; a lost reason needs a lost
 *  stage. */
export async function updateCard(db: D1Database, contactId: number, input: CardOpts): Promise<Result> {
	const opts: CardOpts = { ...input };
	const bad = cleanDealFields(opts);
	if (bad) return { ok: false, error: bad };
	normalizeNextStep(opts);
	const sets: string[] = [];
	const binds: (string | number | null)[] = [];
	const dealKeys = ['expected_close_on', 'next_step', 'next_step_due_on', 'lost_reason'] as const;
	if (dealKeys.some((k) => opts[k] !== undefined)) {
		const cur = await db
			.prepare(
				`SELECT pc.next_step, s.kind FROM pipeline_cards pc JOIN pipeline_stages s ON s.id = pc.stage_id
				 WHERE pc.contact_id = ?`
			)
			.bind(contactId)
			.first<{ next_step: string | null; kind: StageKind }>();
		if (!cur) return { ok: false, error: 'Contact is not in the pipeline.' };
		const rule = dealRuleProblem(opts, cur.next_step, cur.kind);
		if (rule) return { ok: false, error: rule };
		const nextStep = opts.next_step !== undefined ? opts.next_step : cur.next_step;
		if (opts.expected_close_on !== undefined) {
			sets.push('expected_close_on = ?');
			binds.push(opts.expected_close_on);
		}
		if (opts.next_step !== undefined) {
			sets.push('next_step = ?');
			binds.push(opts.next_step);
		}
		if (!nextStep) {
			sets.push('next_step_due_on = NULL'); // no next step, no due date
		} else if (opts.next_step_due_on !== undefined) {
			sets.push('next_step_due_on = ?');
			binds.push(opts.next_step_due_on);
		}
		if (opts.lost_reason !== undefined) {
			sets.push('lost_reason = ?');
			binds.push(opts.lost_reason);
		}
	}
	if (opts.value !== undefined) {
		sets.push('value = ?');
		binds.push(opts.value);
	}
	if (opts.note !== undefined) {
		sets.push('note = ?');
		binds.push(opts.note ? opts.note.slice(0, NOTE_MAX) : null);
	}
	if (opts.owner !== undefined) {
		if (opts.owner != null) {
			const u = await db.prepare('SELECT id FROM users WHERE id = ?').bind(opts.owner).first();
			if (!u) return { ok: false, error: 'Owner not found.' };
		}
		sets.push('owner_user_id = ?');
		binds.push(opts.owner);
	}
	if (!sets.length) return { ok: true };
	const res = await db
		.prepare(`UPDATE pipeline_cards SET ${sets.join(', ')}, updated_at = datetime('now') WHERE contact_id = ?`)
		.bind(...binds, contactId)
		.run();
	if (!res.meta.changes) return { ok: false, error: 'Contact is not in the pipeline.' };
	return { ok: true };
}

// ---- reads ----

export type BoardCard = {
	id: number;
	contact_id: number;
	stage_id: number;
	stage_position: number;
	name: string;
	email: string;
	company: string | null;
	value: number | null;
	/** #788: value × stage probability ÷ 100, rounded; null = no value or no probability. */
	weighted: number | null;
	note: string | null;
	expected_close_on: string | null;
	next_step: string | null;
	next_step_due_on: string | null;
	lost_reason: string | null;
	owner_user_id: number | null;
	owner_login: string | null;
	owner_name: string | null;
	position: number;
	entered_stage_at: string;
	days_in_stage: number;
	last_activity_at: string | null;
	/** #789: the contact's engagement tier (no rollup row → null; the page shows "New"). */
	tier: string | null;
	/** #790: 1 when the contact is archived. The board still shows the card (archived contacts are
	 *  deliberately not filtered from it), but it counts in no total and matches no #790 chip. */
	archived: number;
	/** #789: the newest email either way (boardData only; null elsewhere or when there is none). */
	last_contact_at?: string | null;
	last_contact_dir?: ContactDirection | null;
};

/** `weighted` / `weighted_excluded` (#790): an open column's weighted value and how many of its
 *  cards have none, active contacts only (`columnWeighted`); null for won and lost columns. */
export type BoardStage = Stage & {
	cards: BoardCard[];
	count: number;
	total: number;
	weighted: number | null;
	weighted_excluded: number | null;
};

const CARD_SELECT = `
	SELECT pc.id, pc.contact_id, pc.stage_id, s.position AS stage_position,
	       COALESCE(NULLIF(TRIM(c.name), ''), NULLIF(TRIM(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, '')), ''), c.email) AS name,
	       c.email, c.company, pc.value, ${weightedValueSql('pc', 's')} AS weighted, pc.note,
	       pc.expected_close_on, pc.next_step, pc.next_step_due_on, pc.lost_reason, pc.owner_user_id,
	       u.github_login AS owner_login, u.name AS owner_name,
	       pc.position, pc.entered_stage_at,
	       CAST(MAX(0, julianday('now') - julianday(pc.entered_stage_at)) AS INTEGER) AS days_in_stage,
	       MAX(COALESCE((SELECT MAX(e.recorded_at) FROM events e WHERE e.contact_id = c.id), ''),
	           COALESCE((SELECT MAX(r.received_at) FROM replies r WHERE r.contact_id = c.id), '')) AS last_activity_at,
	       ce.tier AS tier,
	       CASE WHEN c.archived_at IS NULL THEN 0 ELSE 1 END AS archived
	FROM pipeline_cards pc
	JOIN contacts c ON c.id = pc.contact_id
	JOIN pipeline_stages s ON s.id = pc.stage_id
	LEFT JOIN users u ON u.id = pc.owner_user_id
	LEFT JOIN contact_engagement ce ON ce.contact_id = c.id`;

/** Board filter: `owner` = a user id, or 'none' for unassigned. `q` matches name/email/company.
 *  #789 quick filters, ANDed with the rest: `mine` = cards owned by that user id, `over` = cards
 *  whose value is above that amount (a card without a value never matches). #790: `stalledAt` =
 *  open cards stalled at that UTC 'YYYY-MM-DD HH:MM:SS' time (`stalledCardSql`); `closingBy` =
 *  open cards expected to close on or before that date (`closingThisMonthSql`, the month's last
 *  day); `noNextStep` = open cards without a next step. Those three match active contacts only
 *  (like the Dashboard and the summary strip); without them the board shows archived contacts'
 *  cards too, as it always has. */
export type BoardFilter = {
	owner?: number | 'none' | null;
	q?: string | null;
	mine?: number | null;
	over?: number | null;
	stalledAt?: string | null;
	closingBy?: string | null;
	noNextStep?: boolean;
};

/**
 * #789: the newest email either way for each contact, in one query for all of them: a send they
 * would recognise as us emailing them (an accepted `recipients` row on a campaign that passes
 * `visibleCampaignSql`, the rule Conversations uses, so account mail is left out), a reply they
 * sent, or a Gmail message either way. A send is dated by that recipient's own send time where
 * one is kept (the best-time `send_after`, restamped when the send is claimed; else the first
 * delivery event for that recipient), else the campaign's sent time. Timestamps are compared as
 * UTC 'YYYY-MM-DD HH:MM:SS'.
 */
export async function lastContacts(
	db: D1Database,
	contactIds: number[]
): Promise<Map<number, { at: string; dir: ContactDirection }>> {
	const out = new Map<number, { at: string; dir: ContactDirection }>();
	if (contactIds.length === 0) return out;
	const norm = (col: string) => `replace(substr(${col}, 1, 19), 'T', ' ')`;
	const rows = await db
		.prepare(
			`WITH ids(id) AS (SELECT value FROM json_each(?1)),
			 t(cid, at, dir) AS (
			   SELECT r.contact_id,
			          ${norm(`COALESCE(r.send_after,
			            (SELECT MIN(d.recorded_at) FROM events d WHERE d.recipient_id = r.id AND d.type = 'delivery'),
			            cp.sent_at, cp.created_at)`)}, 'out'
			   FROM recipients r JOIN campaigns cp ON cp.id = r.campaign_id
			   WHERE r.status = 'accepted' AND ${visibleCampaignSql('cp')} AND r.contact_id IN (SELECT id FROM ids)
			   UNION ALL
			   SELECT rp.contact_id, ${norm('rp.received_at')}, 'in'
			   FROM replies rp WHERE rp.contact_id IN (SELECT id FROM ids)
			   UNION ALL
			   SELECT mmc.contact_id, ${norm('mm.sent_at')}, mm.direction
			   FROM mail_message_contacts mmc JOIN mail_messages mm ON mm.id = mmc.message_id
			   WHERE mmc.contact_id IN (SELECT id FROM ids)
			 )
			 SELECT cid, dir, MAX(at) AS at FROM t WHERE at IS NOT NULL GROUP BY cid, dir`
		)
		.bind(JSON.stringify(contactIds))
		.all<{ cid: number; dir: ContactDirection; at: string }>();
	for (const r of rows.results) {
		const prev = out.get(r.cid);
		// The newer one wins; on an exact tie their reply counts (they wrote last).
		if (!prev || r.at > prev.at || (r.at === prev.at && r.dir === 'in')) out.set(r.cid, { at: r.at, dir: r.dir });
	}
	return out;
}

export async function boardData(db: D1Database, filter: BoardFilter = {}): Promise<{ stages: BoardStage[]; count: number; total: number }> {
	const where: string[] = [];
	const binds: (string | number)[] = [];
	if (filter.owner === 'none') where.push('pc.owner_user_id IS NULL');
	else if (typeof filter.owner === 'number') {
		where.push('pc.owner_user_id = ?');
		binds.push(filter.owner);
	}
	if (typeof filter.mine === 'number') {
		where.push('pc.owner_user_id = ?');
		binds.push(filter.mine);
	}
	if (typeof filter.over === 'number' && Number.isFinite(filter.over)) {
		where.push('pc.value > ?');
		binds.push(filter.over);
	}
	if (filter.stalledAt) {
		where.push(`c.archived_at IS NULL AND ${stalledCardSql('pc', 's', '?')}`);
		binds.push(filter.stalledAt);
	}
	if (filter.closingBy) {
		where.push(`c.archived_at IS NULL AND s.kind = 'open' AND ${closingThisMonthSql('pc', '?')}`);
		binds.push(filter.closingBy);
	}
	if (filter.noNextStep) where.push(`c.archived_at IS NULL AND s.kind = 'open' AND ${noNextStepSql('pc')}`);
	const q = (filter.q ?? '').trim().slice(0, 100);
	if (q) {
		// #485: instr, not LIKE (D1 caps LIKE patterns at 50 bytes).
		const fields = ['c.email', 'c.name', 'c.company', "TRIM(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, ''))"];
		where.push(`(${fields.map((f) => containsSql(f)).join(' OR ')})`);
		binds.push(q, q, q, q);
	}
	const [stages, cards] = await Promise.all([
		listStages(db),
		db
			.prepare(`${CARD_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY s.position, pc.position, pc.id`)
			.bind(...binds)
			.all<BoardCard>()
	]);
	// #789: one query for every card's last contact, never one per card.
	const contact = await lastContacts(db, cards.results.map((c) => c.contact_id));
	const byStage = new Map<number, BoardCard[]>();
	for (const card of cards.results) {
		if (!card.last_activity_at) card.last_activity_at = null;
		const lc = contact.get(card.contact_id);
		card.last_contact_at = lc?.at ?? null;
		card.last_contact_dir = lc?.dir ?? null;
		const list = byStage.get(card.stage_id) ?? [];
		list.push(card);
		byStage.set(card.stage_id, list);
	}
	const out = stages.map((s) => {
		const list = byStage.get(s.id) ?? [];
		const w = s.kind === 'open' ? columnWeighted(list) : null;
		return {
			...s,
			cards: list,
			count: list.length,
			total: list.reduce((a, c) => a + (c.value ?? 0), 0),
			weighted: w ? w.weighted : null,
			weighted_excluded: w ? w.excluded : null
		};
	});
	return {
		stages: out,
		count: cards.results.length,
		total: out.reduce((a, s) => a + s.total, 0)
	};
}

export type HistoryRow = {
	id: number;
	from_stage_id: number | null;
	to_stage_id: number | null;
	from_name: string | null;
	to_name: string | null;
	actor_kind: ActorKind;
	actor_id: number | null;
	actor_label: string | null;
	note: string | null;
	created_at: string;
};

export async function historyFor(db: D1Database, contactId: number, limit = 5): Promise<HistoryRow[]> {
	const rows = await db
		.prepare(
			`SELECT h.id, h.from_stage_id, h.to_stage_id, fs.name AS from_name, ts.name AS to_name,
			        h.actor_kind, h.actor_id, h.note, h.created_at,
			        CASE h.actor_kind
			          WHEN 'user' THEN (SELECT '@' || github_login FROM users WHERE id = h.actor_id)
			          WHEN 'automation' THEN (SELECT name FROM automations WHERE id = h.actor_id)
			          ELSE NULL END AS actor_label
			 FROM pipeline_history h
			 LEFT JOIN pipeline_stages fs ON fs.id = h.from_stage_id
			 LEFT JOIN pipeline_stages ts ON ts.id = h.to_stage_id
			 WHERE h.contact_id = ?
			 ORDER BY h.id DESC LIMIT ?`
		)
		.bind(contactId, limit)
		.all<HistoryRow>();
	return rows.results;
}

/** The contact's card (with its stage) + recent history, for the contact page. */
export async function cardFor(
	db: D1Database,
	contactId: number,
	historyLimit = 5
): Promise<{ card: (BoardCard & { stage_name: string; stage_color: string | null; stage_kind: StageKind }) | null; history: HistoryRow[] }> {
	const card = await db
		.prepare(
			`SELECT * FROM (${CARD_SELECT} WHERE pc.contact_id = ?) x
			 JOIN (SELECT id AS sid, name AS stage_name, color AS stage_color, kind AS stage_kind FROM pipeline_stages) st
			   ON st.sid = x.stage_id`
		)
		.bind(contactId)
		.first<BoardCard & { stage_name: string; stage_color: string | null; stage_kind: StageKind }>();
	if (card && !card.last_activity_at) card.last_activity_at = null;
	return { card: card ?? null, history: await historyFor(db, contactId, historyLimit) };
}

/** Active users, for the owner pickers. */
export async function ownerOptions(db: D1Database): Promise<{ id: number; github_login: string; name: string | null }[]> {
	const rows = await db
		.prepare('SELECT id, github_login, name FROM users WHERE disabled_at IS NULL ORDER BY github_login COLLATE NOCASE')
		.all<{ id: number; github_login: string; name: string | null }>();
	return rows.results;
}
