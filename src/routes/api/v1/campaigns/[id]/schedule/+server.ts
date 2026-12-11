import { json, type RequestHandler } from '@sveltejs/kit';
import { getDB } from '$lib/server/db';
import { requireKey, apiError, apiData } from '$lib/server/api-v1';
import { getCampaign, apiBaseUrl } from '$lib/server/campaigns-api';
import { parseScheduleBody, scheduleDraft } from '$lib/server/campaign-schedule-api';

// POST /api/v1/campaigns/:id/schedule (#802) — schedule a DRAFT for { scheduled_at }, at least
// 15 minutes and at most 90 days ahead. Only a campaigns:schedule key: read_write is refused.
// Same validation, pre-send checks and "is sending set up" as Compose's Schedule button; any
// problem is a 409 with `problems` and nothing changes. There is no send-now endpoint.
export const POST: RequestHandler = async (event) => {
	const gate = await requireKey(event, 'campaigns:schedule');
	if ('response' in gate) return gate.response;
	const id = Number(event.params.id);
	if (!Number.isInteger(id) || id <= 0) return apiError(400, 'Invalid id.');

	let raw: unknown;
	try {
		raw = await event.request.json();
	} catch {
		return apiError(400, 'Body must be valid JSON.');
	}
	const now = new Date();
	const parsed = parseScheduleBody(raw, now);
	if ('error' in parsed) return apiError(400, parsed.error);

	const db = getDB(event);
	const res = await scheduleDraft(db, id, parsed.at, { env: event.platform?.env, media: event.platform?.env?.MEDIA, key: gate.key, now });
	if (!res.ok) return json(res.problems ? { error: res.error, problems: res.problems } : { error: res.error }, { status: res.status });
	const record = await getCampaign(db, id, await apiBaseUrl(event));
	if (!record) return apiError(404, 'No campaign with that id.'); // gone right after the write
	// `held`: a draft that still carries a deliverability hold is scheduled but won't fire until
	// an admin releases it; `notice` says so in words.
	return apiData({ ...record, held: !!res.hold, notice: res.hold?.message ?? null });
};
