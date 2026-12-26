import { error, json, type RequestHandler } from '@sveltejs/kit';
import { getDB } from '$lib/server/db';
import { checkSegmentRulesIn, SEGMENT_RULES_MAX_RAW } from '$lib/server/segment-query';
import { segmentRulesCount } from '$lib/server/groups-bulk';
import { cannotCountText } from '$lib/live-count';

// #826: the rule editor's live "N people match" — the rules being edited, checked exactly like
// ?/saveRules, counted like the saved segment's member count. Read-only. Session-gated (not in
// PUBLIC_PREFIXES; hooks.server.ts also refuses a cross-site POST). Form field `rules` (JSON).

/** Bytes: the most rules text the check reads, plus room for the form encoding. Larger → 413 unread. */
const COUNT_BODY_MAX = SEGMENT_RULES_MAX_RAW + 4096;

export const POST: RequestHandler = async (event) => {
	if (!(event.locals?.user ?? null)) throw error(401, 'Sign in first.');
	const db = getDB(event);
	const id = Number(event.params.id);
	const g = Number.isInteger(id) && id > 0 ? await db.prepare('SELECT kind, name FROM lists WHERE id = ?').bind(id).first<{ kind: string; name: string }>() : null;
	if (g?.kind !== 'segment') throw error(404, 'Segment not found.');
	const length = Number(event.request.headers.get('content-length') ?? '');
	if (Number.isFinite(length) && length > COUNT_BODY_MAX) throw error(413, 'These rules are too long to count.');
	let data: FormData;
	try {
		data = await event.request.formData();
	} catch {
		throw error(400, 'Expected form data.');
	}
	// #839: the same check as saving, so a condition naming a rule-based segment says why here too.
	const checked = await checkSegmentRulesIn(db, String(data.get('rules') ?? ''), { id, name: g.name });
	const headers = { 'cache-control': 'no-store' };
	// #870: a condition that could not be read is not a bad request: the editor shows it and the
	// owner removes it. Say it can't be counted yet (200, no console error), never a wider count.
	if (!checked.ok && checked.unreadable) return json({ count: null, cannotCount: cannotCountText(checked.error) }, { headers });
	// Only deleted things: such a segment matches nobody, and the editor marks each condition already.
	if (!checked.ok && checked.allDeleted) return json({ count: 0 }, { headers });
	if (!checked.ok) return json({ error: checked.error }, { status: 400, headers });
	const count = await segmentRulesCount(db, checked.rules);
	return json({ count }, { headers });
};
