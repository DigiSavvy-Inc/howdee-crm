import { error, fail, type Actions } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { getDB } from '$lib/server/db';
import { getFrequencyCap, setFrequencyCap } from '$lib/server/automation-flow';
import { FREQUENCY_CAP_MAX } from '$lib/automation-flow';
import { getClickSettleMinutes, setClickSettleMinutes } from '$lib/server/click-settle';
import { CLICK_SETTLE_MAX_MINUTES, CLICK_SETTLE_MIN_MINUTES, cleanSettleMinutes } from '$lib/engagement-trigger';

// Settings → Automations (#397), admin-only (load + action): the frequency cap — at most N
// automation emails per contact per 24 h and / or 7 days. Off by default. The engine holds an
// email step that would break it until the contact's oldest counted email ages out.
// #808: the click settle time — how long a real click waits before the click triggers and tag on
// click with "Count only real people" act on it (default 2 minutes; 0 = no wait, else 2 to 30).

function requireAdmin(event: { locals: App.Locals }) {
	if (event.locals.user?.role !== 'admin') throw error(403, 'Admins only.');
}

export const load: PageServerLoad = async (event) => {
	requireAdmin(event);
	const db = getDB(event);
	return { cap: await getFrequencyCap(db), max: FREQUENCY_CAP_MAX, settle: await getClickSettleMinutes(db), settleMax: CLICK_SETTLE_MAX_MINUTES };
};

export const actions: Actions = {
	save: async (event) => {
		requireAdmin(event);
		const data = await event.request.formData();
		const on = (k: string) => data.get(`${k}_on`) === '1';
		const db = getDB(event);
		// #808: 0 (no wait) or 2 to 30 minutes; checked before anything is saved. A form without
		// the field keeps the stored value.
		const raw = data.get('click_settle_minutes');
		const settle = raw === null ? null : cleanSettleMinutes(String(raw));
		if (raw !== null && settle === null) {
			return fail(400, { settleError: `The settle time must be 0 (no wait) or a whole number of minutes from ${CLICK_SETTLE_MIN_MINUTES} to ${CLICK_SETTLE_MAX_MINUTES}.` });
		}
		if (settle !== null) await setClickSettleMinutes(db, settle);
		const cap = await setFrequencyCap(db, {
			per_day: on('per_day') ? Number(data.get('per_day')) : null,
			per_week: on('per_week') ? Number(data.get('per_week')) : null
		});
		return { saved: true, cap };
	}
};
