import type { RequestHandler } from '@sveltejs/kit';
import { getDB } from '$lib/server/db';
import { requireKey, apiError, apiData } from '$lib/server/api-v1';
import { keyActor, parseSimulateInput, simulateEvent, testToolsOn } from '$lib/server/test-tools';
import { publicBaseUrlFor } from '$lib/server/public-url';
import { waitUntilFor } from '$lib/server/form-submit';

// POST /api/v1/test/contacts/:id/events (#811, read_write) — record an event as if the contact did
// it (docs/automation-testing.md). 404 unless the install sets AUTOMATION_TEST_TOOLS=1, before the
// key is even looked at.
export const POST: RequestHandler = async (event) => {
	const env = event.platform?.env;
	if (!testToolsOn(env)) return apiError(404, 'Not found.');
	const gate = await requireKey(event, 'read_write');
	if ('response' in gate) return gate.response;
	const contactId = Number(event.params.id);
	if (!Number.isInteger(contactId) || contactId <= 0) return apiError(400, 'Invalid id.');
	let body: unknown;
	try {
		body = await event.request.json();
	} catch {
		return apiError(400, 'Send a JSON object.');
	}
	const input = parseSimulateInput(body);
	if (typeof input === 'string') return apiError(400, input);
	const res = await simulateEvent(getDB(event), contactId, input, {
		actor: keyActor(gate.key),
		env: (env ?? {}) as Record<string, string>,
		baseUrl: await publicBaseUrlFor(event),
		waitUntil: waitUntilFor(event)
	});
	if (!res.ok) return apiError(res.status, res.error);
	return apiData({ contact_id: contactId, type: res.type, detail: res.detail });
};
