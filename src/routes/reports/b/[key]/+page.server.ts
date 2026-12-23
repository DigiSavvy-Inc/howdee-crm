import type { Actions, PageServerLoad } from './$types';
import { getDB } from '$lib/server/db';
import { audienceAction, loadAudience } from '$lib/server/reports/audience';
import { builtInByKey } from '$lib/server/reports/builtins';
import { duplicateBuiltInAction, loadBuilder, pinBuiltInAction, reportViewer } from '$lib/server/reports/page';

export const load = (async (event) => {
	const data = await loadBuilder(event, 'builtin');
	// #834: no audience for a Connect state, or for a built-in whose rows aren't the spec's records.
	const offered = data.result && !data.result.setup && builtInByKey(event.params.key ?? '')?.audience !== false;
	const audience = offered ? await loadAudience(getDB(event), data.spec, reportViewer(event), null) : null;
	return { ...data, audience, wideLayout: true as const };
}) satisfies PageServerLoad;

export const actions = {
	duplicate: duplicateBuiltInAction,
	pin: pinBuiltInAction,
	saveSegment: audienceAction('segment'),
	saveList: audienceAction('list'),
	addTag: audienceAction('tag'),
	removeTag: audienceAction('untag')
} satisfies Actions;
