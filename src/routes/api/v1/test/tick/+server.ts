import type { RequestHandler } from '@sveltejs/kit';
import { getDB } from '$lib/server/db';
import { requireKey, apiError, apiData } from '$lib/server/api-v1';
import { keyActor, logStatement, testToolsOn } from '$lib/server/test-tools';
import { INTERNAL_TICK, TEST_TICK, TICK_PATH } from '$lib/server/internal-tick';
import { POST as heartbeat } from '../../../automations/tick/+server';

// POST /api/v1/test/tick (#811, read_write) — run the engine now: one run of the same heartbeat
// route the clock calls every minute (automations, triggers, settled clicks, scheduled sends, …),
// so a script doesn't sleep for a minute. Returns that run's summary. 404 unless the test tools
// are on, before the key is even looked at.
export const POST: RequestHandler = async (event) => {
	const env = event.platform?.env;
	if (!testToolsOn(env)) return apiError(404, 'Not found.');
	const gate = await requireKey(event, 'read_write');
	if ('response' in gate) return gate.response;
	const db = getDB(event);
	await logStatement(db, keyActor(gate.key), 'run_engine', { type: 'install', id: 0 }, {}, new Date()).run();
	// The heartbeat's own in-process call: the env marker no outside request can carry (#729).
	const url = new URL(TICK_PATH, event.url.origin);
	const res = await heartbeat({
		...event,
		url,
		request: new Request(url, { method: 'POST' }),
		platform: { ...event.platform, env: { ...(env as object), [INTERNAL_TICK]: true, [TEST_TICK]: true } }
	} as unknown as Parameters<typeof heartbeat>[0]);
	let summary: unknown = null;
	try {
		summary = await res.json();
	} catch {
		summary = null;
	}
	if (!res.ok) return apiError(502, `The engine run failed (${res.status}).`);
	return apiData({ summary });
};
