import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { getDB } from '$lib/server/db';
import { earlierOptOuts, LIST_CAP } from '$lib/server/earlier-optouts';

// #884: the people behind the Contacts page's "opted out before" notice. Read only, admins only.
export const load: PageServerLoad = async (event) => {
	if ((event.locals?.user ?? null)?.role !== 'admin') throw error(403, 'Admins only.');
	return { ...(await earlierOptOuts(getDB(event))), cap: LIST_CAP };
};
