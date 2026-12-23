// #836: deleting a score without widening any audience. Lives outside `scoring/` on purpose:
// it pauses automations and rewrites segment / Condition rules (groups-bulk), which the scoring
// modules must not import (their import graph is walked by the assistant / MCP tests).
//
// What can name a score, and what a delete does with it (what depends on it is traced through
// segments by `deleteImpact`: a segment naming a segment that names the score depends on it too):
//  - segment rules (`lists.rules`, `score_value` / `score_band`, score id in `value2`)
//                                  → marked `invalid: DELETED_SCORE` (shared invalidation).
//  - Condition steps (`automation_steps.gate_rules`) → marked the same way.
//  - an automation's contact conditions (`automations.entry_rules`) and "Until specific
//    conditions are met" waits (`automation_steps.wait_config`) → marked the same way; the
//    automation is paused.
//  - scoring condition rules of OTHER scores never name a score (CONDITION_FIELDS), but can name a
//    segment that does: such a condition is frozen (scoring/engine.ts `conditionFrozen`) and the
//    score is listed in the delete impact with what reads it.
//  - start triggers `score_changed` (`automation_triggers.trigger_config.score_id`) → never fire
//    again; the automation is paused; queued score changes and pending starts for it are cleared.
//  - Adjust score steps (`action_config.score_id`) → skipped by the engine ("deleted score");
//    listed and tagged, not a reason to pause.
//  - campaigns whose audience includes or excludes a segment that depends on it → listed; the
//    scheduler holds them (rule-health.ts).
//  - reports: a saved report's filters can't hold a score rule (the spec parser refuses
//    `score_value` / `score_band`) but can name a segment that depends on it; pinned built-in
//    score reports (`params.score` = the slug) are unpinned, since they'd fall back to another score.
//  - the /contacts Score filters (URL only) → the compiler fails closed.
//  - form logic names no score.
// Nothing here sends, schedules, activates or enrolls.

import { changedMeanwhile, pauseStatements, scoreRuleMarks } from './groups-bulk';
import { deleteScoreStatements } from './scoring/store';
import { setBuiltInPin } from './reports/store';
import { deleteImpact, deleteImpacts } from './delete-impact';
import type { DeleteImpact } from '$lib/delete-impact';

/** Label put on an automation that used a deleted score. */
export const SCORE_DELETED_LABEL = 'score deleted';

/** What depends on each score, by score id (see `deleteImpacts`). Only non-empty ones are kept. */
export async function scoreUsageAll(db: D1Database): Promise<Map<number, DeleteImpact>> {
	const ids = (await db.prepare('SELECT id FROM score_defs ORDER BY id').all<{ id: number }>()).results.map((r) => r.id);
	const impacts = await deleteImpacts(db, ids.map((id) => ({ scoreIds: [id] })));
	const out = new Map<number, DeleteImpact>();
	ids.forEach((id, i) => {
		const u = impacts[i];
		if (u.segments.length || u.automations.length || u.campaigns.length || u.reports.length) out.set(id, u);
	});
	return out;
}

/** What depends on one score. */
export async function scoreUsage(db: D1Database, scoreId: number): Promise<DeleteImpact> {
	return deleteImpact(db, { scoreIds: [scoreId] });
}

export type ScoreDeleteResult = {
	deleted: boolean;
	paused: { id: number; name: string }[];
	rulesInvalidated: { segmentRules: number; conditions: number };
	/** Pinned built-in score reports that showed it, now unpinned. */
	unpinned: number;
	/** Set when the delete did not go through (the score is kept, nothing was paused). */
	failed?: string;
};

/**
 * Delete a score so that no audience grows. In one batch (all or none): every active automation that
 * depends on it (outside an Adjust score step) is paused, and every one that uses it gets the "score
 * deleted" label; segment and Condition rules naming it are marked
 * `DELETED_SCORE` (they count as false), the cached counts of the segments that depend on it are
 * marked stale, its queued score changes and pending starts (`score:<id>`) are cleared, and the
 * score, its rules, points and cached values go. A failure of that batch changes nothing (reported
 * in `failed`); one caused by an item edited meanwhile is built again and tried once more. Pinned
 * score reports are unpinned after. Nothing is sent or enrolled.
 */
export async function deleteScoreWithRules(db: D1Database, scoreId: number): Promise<ScoreDeleteResult> {
	const result: ScoreDeleteResult = { deleted: false, paused: [], rulesInvalidated: { segmentRules: 0, conditions: 0 }, unpinned: 0 };
	if (!Number.isInteger(scoreId) || scoreId <= 0) return result;
	const exists = await db.prepare('SELECT 1 FROM score_defs WHERE id = ?').bind(scoreId).first();
	if (!exists) return result;

	// #839: pause, labels, marks and the delete in ONE batch (nothing is paused when the delete does
	// not go through). An item edited after the read makes it fail (guardedWrites): built again from
	// what is stored and tried once more.
	let impact: Awaited<ReturnType<typeof scoreUsage>>;
	for (let attempt = 1; ; attempt++) {
		impact = await scoreUsage(db, scoreId);
		const pause = pauseStatements(db, impact.automations, SCORE_DELETED_LABEL);
		const marks = await scoreRuleMarks(db, [scoreId]);
		const stale = impact.segments.map((s) => s.id).filter((id) => !marks.segmentIds.includes(id));
		const stmts: D1PreparedStatement[] = [...pause.stmts, ...marks.stmts];
		if (stale.length) stmts.push(db.prepare('UPDATE lists SET member_count_at = NULL WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(stale)));
		stmts.push(db.prepare('DELETE FROM score_change_events WHERE score_id = ?').bind(scoreId));
		stmts.push(db.prepare('DELETE FROM automation_pending_triggers WHERE source = ?').bind(`score:${scoreId}`));
		stmts.push(...deleteScoreStatements(db, scoreId));
		try {
			const res = await db.batch(stmts);
			result.deleted = (res[res.length - 1].meta.changes ?? 0) > 0;
			result.paused = pause.paused(res, 0);
			result.rulesInvalidated = { segmentRules: marks.segmentRules, conditions: marks.conditions };
			break;
		} catch (e) {
			const changed = await changedMeanwhile(db, marks.planned ?? []);
			if (changed.length && attempt < 2) continue;
			console.error('score delete failed:', e instanceof Error ? e.message : String(e));
			result.failed = changed.length
				? `The delete did not go through: ${changed.slice(0, 5).join(', ')} ${changed.length === 1 ? 'was' : 'were'} changed by someone else at the same moment. The score was kept and no automation was paused. Try again.`
				: 'The delete did not go through: the score was kept, and no automation was paused.';
			return result;
		}
	}
	// A pinned score report would otherwise show another score under the same card: unpin it.
	const pinned = impact.reports.filter((r) => r.key);
	for (const r of pinned) await setBuiltInPin(db, r.key!, null);
	result.unpinned = pinned.length;
	return result;
}
