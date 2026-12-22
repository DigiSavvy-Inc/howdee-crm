import type { RequestHandler } from '@sveltejs/kit';
import { getDB } from '$lib/server/db';
import { feedExportCsv } from '$lib/server/contacts-overview';

/**
 * #423: "Export feed CSV" on the contacts Overview — the activity feed for the contacts the
 * `/contacts` filter matches (same query string: filter, `feed_types`, `feed_period`,
 * `period`), newest first, capped at 5,000 rows. Session-authed (not in PUBLIC_PREFIXES).
 */
export const GET: RequestHandler = async (event) => {
	const { csv, error } = await feedExportCsv(getDB(event), event.url.searchParams);
	// #825: a filter too big for one query is refused in plain words, not a 500.
	if (error) return new Response(error, { status: 400, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
	return new Response(csv, {
		headers: {
			'Content-Type': 'text/csv; charset=utf-8',
			'Content-Disposition': `attachment; filename="contact-activity-${new Date().toISOString().slice(0, 10)}.csv"`,
			'Cache-Control': 'no-store'
		}
	});
};
