import type { RequestHandler } from '@sveltejs/kit';
import { getDB } from '$lib/server/db';
import { requireKey, apiError, apiData } from '$lib/server/api-v1';
import { ageContact, keyActor, testToolsOn } from '$lib/server/test-tools';

// POST /api/v1/test/contacts/:id/time (#811, read_write) — age one contact: `{ "seconds": n }`
// (60 to 31,536,000). Everything that happened to the contact becomes n seconds older. 409 while
// the heartbeat is working on one of their passes. 404 unless the test tools are on.
export const POST: RequestHandler = async (event) => {
	if (!testToolsOn(event.platform?.env)) return apiError(404, 'Not found.');
	const gate = await requireKey(event, 'read_write');
	if ('response' in gate) return gate.response;
	const contactId = Number(event.params.id);
	if (!Number.isInteger(contactId) || contactId <= 0) return apiError(400, 'Invalid id.');
	let body: { seconds?: unknown } | null;
	try {
		body = await event.request.json();
	} catch {
		return apiError(400, 'Send a JSON object.');
	}
	const seconds = Number(body?.seconds);
	const res = await ageContact(getDB(event), contactId, seconds, keyActor(gate.key));
	if (!res.ok) return apiError(res.status, res.error);
	return apiData({ contact_id: contactId, seconds, passes: res.passes });
};
