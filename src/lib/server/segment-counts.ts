// #825: the cached member count of a rule-based segment (`lists.member_count` /
// `member_count_at`, migration 0152; docs/contacts-groups.md). Counting a rules segment runs its
// whole compiled query, so a page load recounts only a few stale ones and shows the cached number
// for the rest. No SvelteKit imports, no send / enrol code: the assistant's segment tools call it.

import { compileSegment, parseRules, type SegmentRules } from './segment-query';
import { segmentAudienceSql } from './active-audience';

/** A cached count older than this is recounted (a few per page load). */
export const SEGMENT_COUNT_STALE_MINUTES = 10;
/** At most this many stale counts are recomputed by one page load. */
export const SEGMENT_COUNT_REFRESH_PER_LOAD = 3;

/** `Date` → the 'YYYY-MM-DD HH:MM:SS' UTC text SQLite's datetime() writes. */
export function sqlTime(d: Date): string {
	return d.toISOString().slice(0, 19).replace('T', ' ');
}

/** A rules segment's count: the active audience its rules match (#705), the rules deciding about
 *  subscription when they ask about it. The one count rule (#825 / #826): the rail's cached
 *  count, the live "N people match" while editing rules and the group page header all use it. */
export async function segmentRulesCount(db: D1Database, rules: SegmentRules): Promise<number> {
	const c = compileSegment(rules);
	const row = await db
		.prepare(`SELECT COUNT(*) AS n FROM contacts c WHERE c.id IN (${c.sql}) AND ${segmentAudienceSql(rules, 'c')}`)
		.bind(...c.binds)
		.first<{ n: number }>();
	return row?.n ?? 0;
}

/**
 * Recount one segment now and store it (called wherever a segment's rules are saved). A
 * hand-picked segment (no rules) gets its cache cleared. Returns the count, or null when the
 * group is not a segment. Never throws: a failed count leaves the cache as it was.
 */
export async function refreshSegmentCount(db: D1Database, id: number, now = new Date()): Promise<number | null> {
	try {
		const g = await db.prepare(`SELECT kind, rules FROM lists WHERE id = ?`).bind(id).first<{ kind: string; rules: string | null }>();
		if (!g || g.kind !== 'segment') return null;
		const rules = parseRules(g.rules);
		if (!rules) {
			await db.prepare('UPDATE lists SET member_count = NULL, member_count_at = NULL WHERE id = ?').bind(id).run();
			return null;
		}
		const n = await segmentRulesCount(db, rules);
		await db.prepare('UPDATE lists SET member_count = ?, member_count_at = ? WHERE id = ?').bind(n, sqlTime(now), id).run();
		return n;
	} catch (e) {
		console.error('segment count refresh failed:', e instanceof Error ? e.message : e);
		return null;
	}
}

/**
 * Recount at most `limit` rules segments never tried (or marked stale) or last tried more than
 * `SEGMENT_COUNT_STALE_MINUTES` ago: those first, then the oldest attempt. A failed count is
 * stamped with the attempt time and stored as NULL (a dash), so it waits like the others. Archived segments are
 * left alone unless their id is in `keep`. One read, `limit` counts, one batched write: the cost
 * does not depend on how many segments exist. Returns the fresh counts by id. Never throws: on
 * a failed read or write it returns an empty map.
 */
export async function refreshStaleSegmentCounts(
	db: D1Database,
	opts: { now?: Date; limit?: number; keep?: number[] } = {}
): Promise<Map<number, { count: number; at: string }>> {
	const now = opts.now ?? new Date();
	const limit = Math.max(0, opts.limit ?? SEGMENT_COUNT_REFRESH_PER_LOAD);
	const out = new Map<number, { count: number; at: string }>();
	if (!limit) return out;
	try {
		const cutoff = sqlTime(new Date(now.getTime() - SEGMENT_COUNT_STALE_MINUTES * 60_000));
		const keep = (opts.keep ?? []).filter((n) => Number.isInteger(n) && n > 0);
		const stale = await db
			.prepare(
				`SELECT id, rules FROM lists
				 WHERE kind = 'segment' AND COALESCE(rules, '') != ''
				   AND (archived_at IS NULL OR id IN (SELECT value FROM json_each(?)))
				   AND (member_count_at IS NULL OR member_count_at < ?)
				 ORDER BY member_count_at IS NOT NULL, member_count_at, id
				 LIMIT ?`
			)
			.bind(JSON.stringify(keep), cutoff, limit)
			.all<{ id: number; rules: string | null }>();
		const at = sqlTime(now);
		const writes: D1PreparedStatement[] = [];
		for (const s of stale.results) {
			const rules = parseRules(s.rules);
			if (!rules) continue;
			try {
				const n = await segmentRulesCount(db, rules);
				out.set(s.id, { count: n, at });
				writes.push(db.prepare('UPDATE lists SET member_count = ?, member_count_at = ? WHERE id = ?').bind(n, at, s.id));
			} catch (e) {
				// The attempt is stamped and the count left empty (a dash), so a segment that keeps
				// failing waits its turn like any other instead of taking every slot on every load.
				console.error('segment count refresh failed:', e instanceof Error ? e.message : e);
				writes.push(db.prepare('UPDATE lists SET member_count = NULL, member_count_at = ? WHERE id = ?').bind(at, s.id));
			}
		}
		if (writes.length) await db.batch(writes);
		return out;
	} catch (e) {
		// The page still renders: counts not refreshed show their cached value, or a dash.
		console.error('segment count refresh failed:', e instanceof Error ? e.message : e);
		return new Map();
	}
}
