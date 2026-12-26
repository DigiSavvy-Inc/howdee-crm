// Pipeline (#206) form actions shared by /pipeline and the contact page. Members and admins
// alike can add / move / edit / remove cards; only stage editing is admin-only.
import { fail } from '@sveltejs/kit';
import { lostReasonText } from '$lib/pipeline';
import {
	addToPipeline,
	moveCard,
	parseValue,
	removeFromPipeline,
	stageOfKind,
	updateCard,
	type Actor,
	type CardOpts
} from './pipeline';
import { stageKind, wonMessage, wonValueFrom } from './pipeline-won';

export function userActor(locals: App.Locals): Actor {
	return { kind: 'user', id: locals.user?.id ?? null };
}

function intOrNull(v: FormDataEntryValue | null): number | null {
	const n = Number(v);
	return Number.isInteger(n) && n > 0 ? n : null;
}

/** Owner field: '' → null (unassigned), a user id → that id. */
function parseOwner(v: FormDataEntryValue | null): number | null | undefined {
	if (v === null) return undefined;
	if (String(v) === '') return null;
	const n = intOrNull(v);
	return n ?? undefined;
}

function cardOpts(data: FormData): CardOpts | string {
	const opts: CardOpts = {};
	if (data.has('value')) {
		const v = parseValue(data.get('value'));
		if (v === undefined) return 'Value must be a whole amount, e.g. 1200.';
		opts.value = v;
	}
	if (data.has('note')) opts.note = String(data.get('note') ?? '').trim() || null;
	if (data.has('owner')) {
		const o = parseOwner(data.get('owner'));
		if (o === undefined) return 'Unknown owner.';
		opts.owner = o;
	}
	// #788 deal fields — key-present like the rest ('' clears). Validated by pipeline.ts.
	for (const k of ['expected_close_on', 'next_step', 'next_step_due_on'] as const) {
		if (data.has(k)) opts[k] = String(data.get(k) ?? '').trim() || null;
	}
	return opts;
}

/** #788: the lost-reason picker's fields → the stored reason. `lost_preset` (one of
 *  LOST_REASONS) + `lost_detail` (free text), or a ready `lost_reason`; all optional.
 *  undefined when the form carries none of them. */
function lostReasonFrom(data: FormData): string | null | undefined {
	if (data.has('lost_reason')) return String(data.get('lost_reason') ?? '').trim() || null;
	if (!data.has('lost_preset') && !data.has('lost_detail')) return undefined;
	return lostReasonText(data.get('lost_preset'), data.get('lost_detail'));
}

/** Runs one pipeline form action. `contactId` comes from the route (contact page) or the form. */
export async function runPipelineAction(
	db: D1Database,
	locals: App.Locals,
	action: 'add' | 'move' | 'mark' | 'edit' | 'remove',
	data: FormData,
	contactId: number | null = intOrNull(data.get('contact_id'))
) {
	if (!contactId) return fail(400, { pipelineError: 'Pick a contact.' });
	const actor = userActor(locals);

	if (action === 'add') {
		const stageId = intOrNull(data.get('stage_id'));
		if (!stageId) return fail(400, { pipelineError: 'Pick a stage.' });
		const opts = cardOpts(data);
		if (typeof opts === 'string') return fail(400, { pipelineError: opts });
		// #789: `only_new=1` (the Dashboard's "Hot, not on the board" buttons, which can be stale):
		// a contact already on the board is left alone, never moved.
		const onlyNew = data.get('only_new') === '1';
		const r = await addToPipeline(db, contactId, stageId, actor, opts, { onlyNew });
		if (!r.ok) return fail(400, { pipelineError: r.error });
		if (onlyNew && !r.created) return { pipelineOk: 'Already on the board.', pipelineAlready: true };
		return { pipelineOk: r.created ? 'Added to the pipeline.' : 'Already in the pipeline — moved.' };
	}
	if (action === 'move' || action === 'mark') {
		let stageId: number | null;
		if (action === 'mark') {
			const kind = String(data.get('kind') ?? '');
			if (kind !== 'won' && kind !== 'lost') return fail(400, { pipelineError: 'Mark won or lost.' });
			const s = await stageOfKind(db, kind);
			if (!s) return fail(400, { pipelineError: `There's no ${kind} stage — add one under Stages.` });
			stageId = s.id;
		} else {
			stageId = intOrNull(data.get('stage_id'));
		}
		if (!stageId) return fail(400, { pipelineError: 'Pick a stage.' });
		const posRaw = data.get('position');
		const position = posRaw === null || posRaw === '' ? undefined : Number(posRaw);
		// #891: into a won stage the form may carry the deal's value (asked when the card has none).
		const won = action === 'mark' ? String(data.get('kind')) === 'won' : (await stageKind(db, stageId)) === 'won';
		const wonValue = won ? wonValueFrom(data) : { value: null };
		if ('error' in wonValue) return fail(400, { pipelineError: wonValue.error });
		// The value goes in before the move, so an automation the won stage starts already sees it.
		if (wonValue.value != null) {
			const u = await updateCard(db, contactId, { value: wonValue.value });
			if (!u.ok) return fail(400, { pipelineError: u.error });
		}
		// #788: a move into a lost stage carries the picker's reason (moveCard ignores it otherwise).
		const r = await moveCard(db, contactId, stageId, actor, { position, lostReason: lostReasonFrom(data) });
		if (!r.ok) return fail(400, { pipelineError: wonValue.value != null ? `The value was saved, but the deal was not moved: ${r.error}` : r.error });
		// Reordering a card inside its won stage wins nothing new.
		if (!won || (action === 'move' && !r.changed)) return { pipelineOk: 'Moved.' };
		return { pipelineOk: await wonMessage(db, contactId) };
	}
	if (action === 'edit') {
		const opts = cardOpts(data);
		if (typeof opts === 'string') return fail(400, { pipelineError: opts });
		const r = await updateCard(db, contactId, opts);
		return r.ok ? { pipelineOk: 'Saved.' } : fail(400, { pipelineError: r.error });
	}
	const r = await removeFromPipeline(db, contactId, actor);
	return r.ok ? { pipelineOk: 'Removed from the pipeline.' } : fail(400, { pipelineError: r.error });
}
