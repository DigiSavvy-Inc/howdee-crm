import type { RequestHandler } from '@sveltejs/kit';
import { getDB } from '$lib/server/db';
import { requireKey, apiError, apiData } from '$lib/server/api-v1';
import { ageAutomation, keyActor, testToolsOn } from '$lib/server/test-tools';

// POST /api/v1/test/automations/:id/time (#811, read_write) — move time forward for one
// automation: `{ "seconds": n }` (60 to 31,536,000). Everything that happened to the contacts in it
// becomes n seconds older. 404 unless the test tools are on, before the key is even looked at.
export const POST: RequestHandler = async (event) => {
	if (!testToolsOn(event.platform?.env)) return apiError(404, 'Not found.');
	const gate = await requireKey(event, 'read_write');
	if ('response' in gate) return gate.response;
	const automationId = Number(event.params.id);
	if (!Number.isInteger(automationId) || automationId <= 0) return apiError(400, 'Invalid id.');
	let body: { seconds?: unknown } | null;
	try {
		body = await event.request.json();
	} catch {
		return apiError(400, 'Send a JSON object.');
	}
	const seconds = Number(body?.seconds);
	const res = await ageAutomation(getDB(event), automationId, seconds, keyActor(gate.key));
	if (!res.ok) return apiError(res.status, res.error);
	return apiData({ automation_id: automationId, seconds, contacts: res.contacts, skipped: res.skipped, passes: res.passes });
};
