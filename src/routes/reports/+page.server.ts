import type { PageServerLoad } from './$types';
import { loadHome } from '$lib/server/reports/page';

// #880: admins also get the Marketing spend link.
export const load = (async (event) => ({
	...(await loadHome(event)),
	canSpend: (event.locals?.user ?? null)?.role === 'admin'
})) satisfies PageServerLoad;
