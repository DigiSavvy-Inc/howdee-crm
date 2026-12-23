import { error, fail, type Actions } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { getDB } from '$lib/server/db';
import { createStage, deleteStage, listStages, nudgeStage, reorderStages, updateStage } from '$lib/server/pipeline';
import { deleteImpact, deleteImpacts } from '$lib/server/delete-impact';
import { changedMeanwhile, pauseStatements, stageRuleMarks } from '$lib/server/groups-bulk';
import { DEAD_REF_LABEL } from '$lib/server/rule-health';
import { impactLines } from '$lib/delete-impact';
import type { StageKind } from '$lib/pipeline';

// Pipeline stages (#206): admins only — checked in load AND every action (like /settings/users).
function requireAdmin(locals: App.Locals) {
	if (locals.user?.role !== 'admin') throw error(403, 'Admins only.');
}

function id(v: FormDataEntryValue | null): number | null {
	const n = Number(v);
	return Number.isInteger(n) && n > 0 ? n : null;
}

function kind(v: FormDataEntryValue | null): StageKind | undefined {
	const k = String(v ?? '');
	return k === 'open' || k === 'won' || k === 'lost' ? k : undefined;
}

/** #788: Probability % and Stale after N days, key-present ('' clears); validated by pipeline.ts. */
function settings(data: FormData): { probability?: string; stale_days?: string } {
	return {
		...(data.has('probability') ? { probability: String(data.get('probability') ?? '') } : {}),
		...(data.has('stale_days') ? { stale_days: String(data.get('stale_days') ?? '') } : {})
	};
}

export const load: PageServerLoad = async (event) => {
	requireAdmin(event.locals);
	const db = getDB(event);
	const stages = await listStages(db);
	const counts = await db
		.prepare('SELECT stage_id, COUNT(*) AS n FROM pipeline_cards GROUP BY stage_id')
		.all<{ stage_id: number; n: number }>();
	const byStage = new Map(counts.results.map((r) => [r.stage_id, r.n]));
	// #836: what depends on each stage (rules naming it, traced through segments), for the confirm.
	// One read of the tables for every stage.
	const impacts = await deleteImpacts(db, stages.map((s) => ({ stageIds: [s.id] })));
	return { stages: stages.map((s, i) => ({ ...s, cards: byStage.get(s.id) ?? 0, impact: impactLines(impacts[i]) })) };
};

export const actions: Actions = {
	create: async (event) => {
		requireAdmin(event.locals);
		const data = await event.request.formData();
		const r = await createStage(getDB(event), {
			name: String(data.get('name') ?? ''),
			color: String(data.get('color') ?? ''),
			kind: kind(data.get('kind')),
			...settings(data)
		});
		return r.ok ? { ok: 'Stage added.' } : fail(400, { error: r.error });
	},

	update: async (event) => {
		requireAdmin(event.locals);
		const data = await event.request.formData();
		const sid = id(data.get('id'));
		if (!sid) return fail(400, { error: 'Missing stage.', errorId: null });
		const r = await updateStage(getDB(event), sid, {
			name: data.has('name') ? String(data.get('name')) : undefined,
			color: data.has('color') ? String(data.get('color')) : undefined,
			kind: kind(data.get('kind')),
			...settings(data)
		});
		return r.ok ? { ok: 'Saved.' } : fail(400, { error: r.error, errorId: sid });
	},

	// Arrow buttons (keyboard/touch fallback for drag).
	nudge: async (event) => {
		requireAdmin(event.locals);
		const data = await event.request.formData();
		const sid = id(data.get('id'));
		if (!sid) return fail(400, { error: 'Missing stage.' });
		const r = await nudgeStage(getDB(event), sid, data.get('dir') === 'up' ? -1 : 1);
		return r.ok ? { ok: null } : fail(400, { error: r.error });
	},

	// Drag reorder: the full ordered id list.
	reorder: async (event) => {
		requireAdmin(event.locals);
		const data = await event.request.formData();
		const ids = String(data.get('order') ?? '')
			.split(',')
			.map(Number)
			.filter((n) => Number.isInteger(n) && n > 0);
		const r = await reorderStages(getDB(event), ids);
		return r.ok ? { ok: null } : fail(400, { error: r.error });
	},

	delete: async (event) => {
		requireAdmin(event.locals);
		const data = await event.request.formData();
		const sid = id(data.get('id'));
		if (!sid) return fail(400, { error: 'Missing stage.', errorId: null });
		const db = getDB(event);
		// #836 / #839: what depends on the stage is paused and labelled, and the rules naming it are
		// marked "Deleted stage", in the same batch as the delete: all of it or none. A rule edited
		// after the read makes the batch fail; it is built again and tried once more.
		let r: Awaited<ReturnType<typeof deleteStage>> | null = null;
		for (let attempt = 1; ; attempt++) {
			const impact = await deleteImpact(db, { stageIds: [sid] });
			const pause = pauseStatements(db, impact.automations, DEAD_REF_LABEL);
			const marks = await stageRuleMarks(db, [sid]);
			const stale = impact.segments.map((sg) => sg.id).filter((x) => !marks.segmentIds.includes(x));
			const also = [...pause.stmts, ...marks.stmts];
			if (stale.length) also.push(db.prepare('UPDATE lists SET member_count_at = NULL WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(stale)));
			try {
				r = await deleteStage(db, sid, id(data.get('move_to')), also);
				break;
			} catch (e) {
				const changed = await changedMeanwhile(db, marks.planned ?? []);
				if (changed.length && attempt < 2) continue;
				console.error('stage delete failed:', e instanceof Error ? e.message : String(e));
				return fail(409, {
					error: changed.length
						? `The stage was not deleted: ${changed.slice(0, 5).join(', ')} ${changed.length === 1 ? 'was' : 'were'} changed by someone else at the same moment. Nothing was changed. Try again.`
						: 'The stage was not deleted. Nothing was changed. Try again.',
					errorId: sid
				});
			}
		}
		if (!r.ok) return fail(400, { error: r.error, errorId: sid });
		return { ok: r.moved ? `Stage deleted — ${r.moved} card${r.moved === 1 ? '' : 's'} moved.` : 'Stage deleted.' };
	}
};
