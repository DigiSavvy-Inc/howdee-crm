import { error, fail, type Actions, type RequestEvent } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { getDB } from '$lib/server/db';
import { getEngagementConfig } from '$lib/server/engagement';
import { getScore, listScores, setScoreStatus } from '$lib/server/scoring/store';
import { deleteScoreWithRules, scoreUsage, scoreUsageAll } from '$lib/server/score-delete';
import { impactNeedsTyped, TYPED_DELETE_ERROR, type DeleteImpact } from '$lib/delete-impact';
import { lastScoringRun, rebuildScore } from '$lib/server/scoring/engine';

// Settings → Scoring (#466), admin-only (load AND every action): the built-in Engagement
// score explained, then every custom score with Pause / Resume, Rebuild and Delete.
// Create / edit is ./[id].

function isAdmin(event: RequestEvent): boolean {
	return event.locals?.user?.role === 'admin';
}

export const load: PageServerLoad = async (event) => {
	if (!isAdmin(event)) throw error(403, 'Admins only.');
	const db = getDB(event);
	const formId = Number(event.url.searchParams.get('form')) || 0;
	const [scores, engagement, lastRun, addForm, usageAll] = await Promise.all([
		listScores(db),
		getEngagementConfig(db),
		lastScoringRun(db),
		// #621: ?form=<id> (a form's "Add a score rule") — pick a score, its page opens the rule.
		formId
			? db.prepare('SELECT id, name FROM forms WHERE id = ?').bind(formId).first<{ id: number; name: string }>()
			: Promise.resolve(null),
		// #836: what uses each score, for the delete confirm.
		scoreUsageAll(db)
	]);
	const usage: Record<number, DeleteImpact> = {};
	for (const s of scores) {
		const u = usageAll.get(s.id);
		if (u) usage[s.id] = u;
	}
	return { scores, engagement, lastRun, addForm, usage };
};

async function idFrom(event: RequestEvent): Promise<{ form: FormData; id: number }> {
	const form = await event.request.formData();
	return { form, id: Number(form.get('id')) || 0 };
}

export const actions: Actions = {
	status: async (event) => {
		if (!isAdmin(event)) return fail(403, { error: 'Admins only.' });
		const { form, id } = await idFrom(event);
		const status = form.get('status') === 'paused' ? 'paused' : 'active';
		if (!(await setScoreStatus(getDB(event), id, status))) return fail(404, { error: 'That score no longer exists.' });
		return { done: status === 'paused' ? 'Score paused — it stops earning points until you resume it.' : 'Score resumed.' };
	},

	rebuild: async (event) => {
		if (!isAdmin(event)) return fail(403, { error: 'Admins only.' });
		const { id } = await idFrom(event);
		const db = getDB(event);
		const score = await getScore(db, id);
		if (!score) return fail(404, { error: 'That score no longer exists.' });
		await rebuildScore(db, id);
		return { done: `Rebuilding “${score.name}” from the last 365 days — it fills in over the next heartbeat ticks.` };
	},

	delete: async (event) => {
		if (!isAdmin(event)) return fail(403, { error: 'Admins only.' });
		const { form, id } = await idFrom(event);
		const db = getDB(event);
		// #836: the typed gate, re-checked here from the database (never the page's data): an active
		// automation or a scheduled campaign depends on the score.
		if (impactNeedsTyped(await scoreUsage(db, id)) && String(form.get('confirm') ?? '').trim().toLowerCase() !== 'delete') {
			return fail(400, { error: TYPED_DELETE_ERROR });
		}
		// #836: rules naming it are marked and match nobody; automations that use it are paused.
		const res = await deleteScoreWithRules(db, id);
		if (res.failed) return fail(500, { error: `${res.failed}${res.paused.length ? ` Paused: ${res.paused.map((a) => a.name).join(', ')}.` : ''}` });
		if (!res.deleted) return fail(404, { error: 'That score no longer exists.' });
		const notes = ['Score deleted, with its points.'];
		const marked = res.rulesInvalidated.segmentRules + res.rulesInvalidated.conditions;
		if (marked) notes.push('Segment and Condition rules that used it now match nobody and show "Deleted score".');
		if (res.paused.length) notes.push(`Paused: ${res.paused.map((a) => a.name).join(', ')}.`);
		if (res.unpinned) notes.push(`${res.unpinned} pinned report${res.unpinned === 1 ? '' : 's'} on it unpinned.`);
		return { done: notes.join(' ') };
	}
};
