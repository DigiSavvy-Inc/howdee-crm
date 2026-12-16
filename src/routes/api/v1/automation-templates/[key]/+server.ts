import type { RequestHandler } from '@sveltejs/kit';
import { json } from '@sveltejs/kit';
import { getDB } from '$lib/server/db';
import { requireKey, apiData, apiError } from '$lib/server/api-v1';
import { templateByKey } from '$lib/automation-templates';
import { createDraftFromTemplate, templateDefaultFrom, templateDetail } from '$lib/server/automation-templates';
import { actorFor, automationRecord, baseUrl, readBody } from '$lib/server/automations-api';

// GET /api/v1/automation-templates/:key (#812) — one template: the flow in words, what it needs,
// what is left to finish, after-switch-on notes and each setting. Who sees what:
// - `automations:draft`: the template itself (description and settings schema), nothing of this
//   install.
// - `read`: also this install's defaults and pickable choices (lists, segments, tags, forms,
//   stages, date fields, pre-filled tag names) — not the team members.
// - `read_write`: everything, team members included.
export const GET: RequestHandler = async (event) => {
	const gate = await requireKey(event, 'read', { also: ['automations:draft'] });
	if ('response' in gate) return gate.response;
	const t = templateByKey(event.params.key ?? '');
	if (!t) return apiError(404, 'No template with that key.');
	const scope = gate.key.scope;
	const choices = scope === 'read' || scope === 'read_write';
	return apiData(await templateDetail(getDB(event), t, { userId: null, choices, people: scope === 'read_write' }));
};

// POST /api/v1/automation-templates/:key (#812, automations:draft or read_write) — body
// `{ settings?: { <key>: value }, name?: string }` → a DRAFT automation (never active, nobody
// enrolled), 201 with the record, `created_tags`, `created_fields`, `to_finish`, `warnings` and
// `unfinished_steps`. Settings left out take their defaults. An unknown setting or a value of the
// wrong type is refused (400), never coerced; `null` or "" = choose later for a picker. "me" for
// a team member means nobody for a key: it is then listed to finish.
export const POST: RequestHandler = async (event) => {
	const gate = await requireKey(event, 'automations:draft');
	if ('response' in gate) return gate.response;
	const parsed = await readBody(event);
	if ('response' in parsed) return parsed.response;
	const body = parsed.body;
	const unknown = Object.keys(body).find((k) => k !== 'settings' && k !== 'name');
	if (unknown) return apiError(400, `Unknown field “${unknown}”. Send { settings, name }.`);
	const settings = body.settings ?? {};
	if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return apiError(400, '“settings” must be an object.');
	if (body.name !== undefined && typeof body.name !== 'string') return apiError(400, '“name” must be text.');
	const db = getDB(event);
	const env = event.platform?.env as Record<string, string> | undefined;
	const r = await createDraftFromTemplate(db, event.params.key ?? '', settings as Record<string, unknown>, actorFor(gate.key), {
		defaultFrom: await templateDefaultFrom(db, env?.POSTMARK_FROM),
		userId: null,
		name: (body.name as string | undefined) ?? null
	});
	if (!r.ok) return apiError(r.status, r.error);
	const record = await automationRecord(db, r.data.automation_id, await baseUrl(event));
	return json(
		{
			data: {
				...record,
				created_tags: r.data.created_tags,
				created_fields: r.data.created_fields,
				to_finish: r.data.to_finish,
				warnings: r.data.warnings,
				unfinished_steps: r.data.unfinished_steps
			}
		},
		{ status: 201 }
	);
};
