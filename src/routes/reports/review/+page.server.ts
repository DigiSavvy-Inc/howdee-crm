// Business review (#862): findings for the last 7, 30 or 90 days ending yesterday, against the
// period before. Read only. Members get the review without admin-only findings.
import type { PageServerLoad } from './$types';
import { getDB } from '$lib/server/db';
import { getTimezone } from '$lib/server/settings';
import { reportViewer } from '$lib/server/reports/page';
import { buildBusinessReview, LEVEL_HEADINGS, LEVEL_LABELS, parseReviewRange, REVIEW_LEVELS, REVIEW_RANGE_LABELS, REVIEW_RANGES } from '$lib/server/reports/review';

export const load = (async (event) => {
	const viewer = reportViewer(event);
	const db = getDB(event);
	const range = parseReviewRange(event.url.searchParams.get('range'));
	const zone = await getTimezone(db);
	const review = await buildBusinessReview(db, { now: new Date(), zone, range, user: viewer });
	return {
		review,
		zone,
		ranges: REVIEW_RANGES.map((key) => ({ key, label: REVIEW_RANGE_LABELS[key] })),
		levels: REVIEW_LEVELS.map((level) => ({ level, heading: LEVEL_HEADINGS[level], label: LEVEL_LABELS[level] }))
	};
}) satisfies PageServerLoad;
