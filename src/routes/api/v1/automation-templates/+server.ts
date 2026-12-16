import type { RequestHandler } from '@sveltejs/kit';
import { requireKey, apiData } from '$lib/server/api-v1';
import { TEMPLATES } from '$lib/automation-templates';
import { templateSummary } from '$lib/server/automation-templates';

// GET /api/v1/automation-templates (#812, read or automations:draft) — the template gallery:
// key, name, one-line summary, step count, what starts it and the settings each one asks for.
// Create a draft from one with POST /api/v1/automation-templates/:key.
export const GET: RequestHandler = async (event) => {
	const gate = await requireKey(event, 'read', { also: ['automations:draft'] });
	if ('response' in gate) return gate.response;
	return apiData(TEMPLATES.map(templateSummary));
};
