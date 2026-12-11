import type { RequestHandler } from '@sveltejs/kit';
import { getDB } from '$lib/server/db';
import { requireKey, apiError, apiData } from '$lib/server/api-v1';
import { getCampaign, apiBaseUrl } from '$lib/server/campaigns-api';
import { unscheduleCampaign } from '$lib/server/campaign-drafts';

// POST /api/v1/campaigns/:id/unschedule (#802) — take a SCHEDULED campaign back to a draft
// (scheduled_at kept as the intended time). Sending or sent → 409, also when the heartbeat
// claims it first. campaigns:schedule or read_write key.
export const POST: RequestHandler = async (event) => {
	const gate = await requireKey(event, 'read_write', { also: ['campaigns:schedule'] });
	if ('response' in gate) return gate.response;
	const id = Number(event.params.id);
	if (!Number.isInteger(id) || id <= 0) return apiError(400, 'Invalid id.');

	const db = getDB(event);
	const res = await unscheduleCampaign(db, id, { key: gate.key, now: new Date() });
	if (!res.ok) return apiError(res.status, res.error);
	const record = await getCampaign(db, id, await apiBaseUrl(event));
	if (!record) return apiError(404, 'No campaign with that id.'); // gone right after the write
	return apiData(record);
};
