import type { RequestHandler } from '@sveltejs/kit';
import { getDB } from '$lib/server/db';
import { requireKey, apiError, apiData } from '$lib/server/api-v1';
import { keyActor, skipStatus, skipWait, testToolsOn } from '$lib/server/test-tools';

// POST /api/v1/test/enrollments/:id/skip (#811, read_write) — "Skip this wait" for one pass parked
// in a wait step. 400 not in a wait, 404 no such pass, 409 the heartbeat holds it or it was already
// skipped. 404 unless the test tools are on (in the app, Skip this wait works on every install).
export const POST: RequestHandler = async (event) => {
	if (!testToolsOn(event.platform?.env)) return apiError(404, 'Not found.');
	const gate = await requireKey(event, 'read_write');
	if ('response' in gate) return gate.response;
	const enrollmentId = Number(event.params.id);
	if (!Number.isInteger(enrollmentId) || enrollmentId <= 0) return apiError(400, 'Invalid id.');
	const res = await skipWait(getDB(event), enrollmentId, keyActor(gate.key));
	if (!res.ok) return apiError(skipStatus(res.reason), res.message);
	return apiData({ enrollment_id: enrollmentId, contact_id: res.contact_id, automation_id: res.automation_id, skipped: true });
};
