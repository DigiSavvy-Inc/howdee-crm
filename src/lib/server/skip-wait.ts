// #811: "Skip this wait" (every install, admins only; also the test tools' Data API). Only a pass
// parked IN a wait step can skip: active, at a wait step whose waiting has started, not in a retry
// backoff, not already skipped and not being worked on by the heartbeat. A step delay, a retry, a
// best-time slot, a frequency-cap or setup hold and a rate-limited action are not waits.
//
// The press is one conditional UPDATE (next_run_at = now, who and when), with the timeline line
// written in the same batch only when that UPDATE changed the pass. The engine (runWaitStep) then
// ends the waiting at that moment and runs the wait's own check first, like a real time-out.
import { sqliteUtc } from './businessdays';
import { skippableSql } from './automation-read';

export { skippableSql };

export type SkipWaitResult =
	| { ok: true; contact_id: number; automation_id: number }
	| { ok: false; reason: 'not_found' | 'not_active' | 'not_waiting' | 'busy' | 'already'; message: string };

export const SKIP_MESSAGES = {
	not_found: 'That pass was not found.',
	not_active: 'Only an active pass can skip a wait.',
	not_waiting: 'This pass is not parked in a wait step, so there is no wait to skip. A delay before a step, a retry, a best time slot and a hold are not waits.',
	busy: 'The heartbeat is working on this pass right now. Try again in a moment.',
	already: 'This wait was already skipped. The contact moves on at the next heartbeat.'
} as const;

/** HTTP status for a refusal. */
export function skipStatus(reason: Exclude<SkipWaitResult, { ok: true }>['reason']): number {
	return reason === 'not_found' ? 404 : reason === 'busy' || reason === 'already' ? 409 : 400;
}

export async function skipWait(
	db: D1Database,
	enrollmentId: number,
	who: string,
	scope: { automationId?: number; contactId?: number } = {},
	now: Date = new Date()
): Promise<SkipWaitResult> {
	const cur = await db
		.prepare('SELECT id, automation_id, contact_id, status FROM automation_enrollments WHERE id = ?')
		.bind(enrollmentId)
		.first<{ id: number; automation_id: number; contact_id: number; status: string }>();
	if (!cur || (scope.automationId !== undefined && cur.automation_id !== scope.automationId) || (scope.contactId !== undefined && cur.contact_id !== scope.contactId)) {
		return { ok: false, reason: 'not_found', message: SKIP_MESSAGES.not_found };
	}
	if (cur.status !== 'active') return { ok: false, reason: 'not_active', message: SKIP_MESSAGES.not_active };
	const at = sqliteUtc(now);
	const detail = `Skip this wait pressed by ${who}`.slice(0, 300);
	const [update] = await db.batch([
		db
			.prepare(
				`UPDATE automation_enrollments SET next_run_at = ?1, wait_skip_by = ?2, wait_skip_at = ?1
				 WHERE id = ?3 AND ${skippableSql('automation_enrollments', '?1')}`
			)
			.bind(at, who.slice(0, 100), enrollmentId),
		db
			.prepare(
				`INSERT INTO automation_enrollment_events (enrollment_id, automation_id, contact_id, step_id, kind, detail, at)
				 SELECT id, automation_id, contact_id, current_step_id, 'wait', ?, ? FROM automation_enrollments
				 WHERE id = ? AND changes() > 0`
			)
			.bind(detail, at, enrollmentId)
	]);
	if (update.meta?.changes) return { ok: true, contact_id: cur.contact_id, automation_id: cur.automation_id };
	const after = await db
		.prepare('SELECT status, claimed_until, wait_skip_by FROM automation_enrollments WHERE id = ?')
		.bind(enrollmentId)
		.first<{ status: string; claimed_until: string | null; wait_skip_by: string | null }>();
	if (!after) return { ok: false, reason: 'not_found', message: SKIP_MESSAGES.not_found };
	if (after.status !== 'active') return { ok: false, reason: 'not_active', message: SKIP_MESSAGES.not_active };
	if (after.claimed_until && after.claimed_until > at) return { ok: false, reason: 'busy', message: SKIP_MESSAGES.busy };
	if (after.wait_skip_by) return { ok: false, reason: 'already', message: SKIP_MESSAGES.already };
	return { ok: false, reason: 'not_waiting', message: SKIP_MESSAGES.not_waiting };
}
