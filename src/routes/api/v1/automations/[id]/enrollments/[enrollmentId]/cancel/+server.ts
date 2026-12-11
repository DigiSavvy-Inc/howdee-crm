import type { RequestHandler } from '@sveltejs/kit';
import { getDB } from '$lib/server/db';
import { requireKey, apiError, apiData } from '$lib/server/api-v1';
import { cancelEnrollment } from '$lib/server/automation-flow';

function parseId(raw: string | undefined): number | null {
	const id = Number(raw);
	return Number.isInteger(id) && id > 0 ? id : null;
}

// POST /api/v1/automations/:id/enrollments/:enrollmentId/cancel (#802, read_write) — end one
// ACTIVE pass, the same code as Cancel in the app's enrollment inspector. An enrollment of
// another automation (or none) is 404; one that already ended is 409.
export const POST: RequestHandler = async (event) => {
	const gate = await requireKey(event, 'read_write');
	if ('response' in gate) return gate.response;
	const automationId = parseId(event.params.id);
	const enrollmentId = parseId(event.params.enrollmentId);
	if (!automationId || !enrollmentId) return apiError(400, 'Invalid id.');

	const db = getDB(event);
	// The audit row is written in the same batch as the cancel (#802).
	const res = await cancelEnrollment(db, automationId, enrollmentId, { audit: { key: gate.key, now: new Date() } });
	if (!res.ok) {
		return res.reason === 'not_found'
			? apiError(404, 'No enrollment with that id in this automation.')
			: apiError(409, `Only an active enrollment can be cancelled (this one is ${res.status}).`);
	}
	return apiData({ enrollment_id: enrollmentId, automation_id: automationId, contact_id: res.contact_id, status: 'cancelled' });
};
