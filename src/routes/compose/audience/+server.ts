import { error, json, type RequestHandler } from '@sveltejs/kit';
import { getDB } from '$lib/server/db';
import { audienceCount, audienceFromForm, audienceTooBig } from '$lib/server/campaign-audience';
import { resolveTopicId } from '$lib/server/topics';
import { audienceProblem, loadRuleHealth } from '$lib/server/rule-health';
import { parseTopicChoice } from '$lib/topics';

// #332: compose's live recipient count for the chosen audience — union of the included lists /
// segments minus the excluded ones, subscribed and not archived (the send's own rules).
// #414: minus anyone who opted out of the email's topic (`topic_id`: '' automatic, 0 none).
// Session-gated (not in PUBLIC_PREFIXES); form fields `include_id` / `exclude_id` / `topic_id`.
export const POST: RequestHandler = async (event) => {
	let data: FormData;
	try {
		data = await event.request.formData();
	} catch {
		throw error(400, 'Expected form data.');
	}
	const db = getDB(event);
	const audience = audienceFromForm(data);
	// #883: more than 20 included or 20 left-out groups: refused, never cut.
	const tooBig = audienceTooBig(audience);
	if (tooBig) return json({ count: 0, problem: tooBig }, { headers: { 'cache-control': 'no-store' } });
	const topicId = await resolveTopicId(db, parseTopicChoice(data.get('topic_id')), audience);
	// #836: a deleted group or a broken segment in the audience: no count, the reason instead.
	const health = await loadRuleHealth(db); // one snapshot for the check and the count
	const problem = await audienceProblem(db, audience, health);
	if (problem) return json({ count: 0, problem }, { headers: { 'cache-control': 'no-store' } });
	const count = await audienceCount(db, audience, { topicId, health });
	return json({ count }, { headers: { 'cache-control': 'no-store' } });
};
