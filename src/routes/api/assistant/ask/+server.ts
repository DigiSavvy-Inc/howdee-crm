import { json, type RequestHandler } from '@sveltejs/kit';
import { askStatus, handleAsk } from '$lib/server/ai/business-ask';

// Ask about your business (#882), session-gated (not a PUBLIC_PREFIX). GET: whether the box can be
// used, what to set up when it can't, and example questions. POST: answer one question from the
// CRM's own reports (read only). See src/lib/server/ai/business-ask.ts.
export const GET: RequestHandler = async (event) => {
	const user = event.locals?.user ?? null;
	if (!user) return json({ error: 'Not signed in.' }, { status: 401 });
	const db = event.platform?.env?.DB;
	if (!db) return json({ error: 'No database.' }, { status: 500 });
	return json(await askStatus(db, event.platform?.env, user));
};

export const POST: RequestHandler = (event) => handleAsk(event);
