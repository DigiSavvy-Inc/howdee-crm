import type { RequestHandler } from '@sveltejs/kit';
import { getDB } from '$lib/server/db';
import { requireKey, apiData, apiError } from '$lib/server/api-v1';
import { json } from '@sveltejs/kit';
import { passesWithTimeline } from '$lib/server/pass-timeline-api';

function parseId(raw: string | undefined): number | null {
	const id = Number(raw);
	return Number.isInteger(id) && id > 0 ? id : null;
}

type ContactAutomationRow = {
	enrollment_id: number;
	automation_id: number;
	automation_name: string;
	status: string;
	current_step_id: number | null;
	next_run_at: string | null;
	enrolled_at: string;
	last_step_at: string | null;
	ended_at: string | null;
	/** #806: why the pass ended: 'restarted', 'goal:<kind>', … (null = no reason recorded). */
	end_reason: string | null;
};


// GET /api/v1/contacts/:id/automations — one contact's enrollment passes (read scope),
// active passes first, then most-recently-enrolled first. 404 if the contact doesn't exist.
// #811: `?timeline=1` (read_write keys) returns `{ data, passes_more, before }`: the 20 most recent
// passes (`?before=<enrollment id>` for older ones), each with `timeline` (≤ 200 most recent lines,
// `events_more`), `current_step`, `lanes`, `last_error`, `hold_reason`, `hop_count`, `started_by`.
// What it may show: src/lib/server/pass-timeline-api.ts.
export const GET: RequestHandler = async (event) => {
	const gate = await requireKey(event, 'read');
	if ('response' in gate) return gate.response;
	// #811: the full path (?timeline=1) needs a read_write key; plain reads keep working with read.
	const withTimeline = event.url.searchParams.get('timeline') === '1';
	if (withTimeline && gate.key.scope !== 'read_write') return apiError(403, 'timeline=1 needs a read_write key.');

	const id = parseId(event.params.id);
	if (id === null) return apiError(400, 'Invalid contact id.');

	const db = getDB(event);
	const contact = await db.prepare('SELECT id FROM contacts WHERE id = ?').bind(id).first<{ id: number }>();
	if (!contact) return apiError(404, 'Contact not found.');

	if (withTimeline) {
		const rawBefore = event.url.searchParams.get('before');
		const before = rawBefore === null ? null : parseId(rawBefore);
		if (rawBefore !== null && before === null) return apiError(400, 'before must be an enrollment id.');
		return json(await passesWithTimeline(db, id, before));
	}

	const rows = await db
		.prepare(
			`SELECT e.id AS enrollment_id, e.automation_id, a.name AS automation_name, e.status,
			        e.current_step_id, e.next_run_at, e.enrolled_at, e.last_step_at, e.ended_at, e.completed_reason AS end_reason
			 FROM automation_enrollments e
			 JOIN automations a ON a.id = e.automation_id
			 WHERE e.contact_id = ?
			 ORDER BY (e.status = 'active') DESC, e.enrolled_at DESC`
		)
		.bind(id)
		.all<ContactAutomationRow>();

	return apiData(rows.results);
};
