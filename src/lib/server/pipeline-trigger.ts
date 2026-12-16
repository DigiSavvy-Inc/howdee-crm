// #207: the "Enters a pipeline stage" automation trigger. Called by pipeline.ts whenever a
// card lands in a stage (added, or moved from another stage) — whoever moved it. Kept out of
// pipeline.ts so that module stays a plain data layer; this one only knows how to enroll.
import { countIgnoredStarts, enroll } from './automations';
import { recordPendingTriggers } from './automation-flow';
import { liveTriggersOfType } from './automation-triggers';
import type { Actor } from './pipeline';

/** Enroll the contact into every active `pipeline_stage_entered` automation watching
 *  `stageId`. Re-entry policy and "one active pass" apply as usual (enroll()). An
 *  automation never re-triggers itself: a move made by its own action step is skipped,
 *  so "enters Proposal → move to Proposal" can't loop. Returns passes created. #397: a
 *  paused one records the contact instead (offered on resume, never automatic). */
export async function firePipelineStageTriggers(
	db: D1Database,
	contactId: number,
	stageId: number,
	actor: Actor
): Promise<number> {
	// #805: every "Enters pipeline stage" trigger on this stage (an automation may have several).
	const autos = (await liveTriggersOfType(db, 'pipeline_stage_entered', 't.trigger_stage_id = ?', [stageId])).map((t) => ({
		id: t.automation_id,
		status: t.status,
		trigger_id: t.id
	}));
	let created = 0;
	for (const a of autos) {
		if (actor.kind === 'automation' && actor.id === a.id) {
			// #806: a restart-mode automation counts it as a start ignored as its own change.
			const r = await db.prepare('SELECT reentry FROM automations WHERE id = ?').bind(a.id).first<{ reentry: string }>();
			if (r?.reentry === 'restart' && a.status !== 'paused') await countIgnoredStarts(db, a.id, { own_change: 1 }, new Date());
			continue;
		}
		if (a.status === 'paused') {
			await recordPendingTriggers(db, a.id, [contactId], 'pipeline_stage_entered', a.trigger_id);
			continue;
		}
		created += (await enroll(db, a.id, [contactId], { trigger: { id: a.trigger_id, type: 'pipeline_stage_entered' } })).enrolled;
	}
	return created;
}
