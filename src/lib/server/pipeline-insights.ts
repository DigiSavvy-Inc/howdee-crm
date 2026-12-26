// #789: Sales pipeline insights, read-only. Everything here comes from data the app already
// keeps: stage moves are in `pipeline_history` (one row per add / move / remove, `from_stage_id`
// NULL = added to the board), cards in `pipeline_cards`, conversations in conversations.ts. No
// SvelteKit imports. Only active contacts count (`contacts.archived_at IS NULL`; a deleted
// contact's history joins no contact row), except what is history (#888: Win rate, Stage conversion,
// Recently won and lost, closedDealsBetween), which archiving doesn't change. Every function takes `now`, so one
// clock serves a page.
// Definitions: docs/pipeline.md → Insights.

import { daysSince } from '$lib/pipeline';
import { HOT_NO_PIPELINE_EXTRA, contactsHref, mergedFilter } from './contacts-overview';
import { contactsWhere, parseContactsFilter } from './contacts-query';
import { listedThreads, matchesFilter, type Conversation } from './conversations';

/** Default window of Win rate and Stage conversion. */
export const INSIGHT_DAYS = 90;
/** How many rows the list cards show. */
export const INSIGHT_LIMIT = 5;
/** New deals compares the last NEW_DEALS_DAYS days with the NEW_DEALS_DAYS before. */
export const NEW_DEALS_DAYS = 7;

const DAY = 86_400_000;

/** UTC 'YYYY-MM-DD HH:MM:SS', the format `pipeline_history.created_at` is stored in. */
function sqlTime(d: Date): string {
	return d.toISOString().slice(0, 19).replace('T', ' ');
}

function windowStart(now: Date, days: number): string {
	return sqlTime(new Date(now.getTime() - days * DAY));
}

/** Days between two stored timestamps (fractional, never negative). */
function daysBetween(from: string, to: string): number {
	const t = (s: string) => new Date(s.replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? '' : 'Z')).getTime();
	const d = (t(to) - t(from)) / DAY;
	return Number.isFinite(d) ? Math.max(0, d) : 0;
}

// ── Win rate ────────────────────────────────────────────────────────────────────────────────

export type WinRate = {
	days: number;
	/** Deals whose final outcome in the window is a win (one per deal; an add starts a new deal). */
	won: number;
	/** Deals whose final outcome in the window is a loss (one per deal). */
	lost: number;
	/** won ÷ (won + lost) as a whole percentage; null when nothing closed in the window. */
	rate: number | null;
	/** Average days from the latest add to the board to the counted win, one decimal; null
	 *  without a win that has an earlier add (a card added straight into a won stage is left out). */
	avg_days_to_close: number | null;
};

/**
 * Close rows that are each deal's final outcome. History is keyed by contact, so every "add" row
 * (`from_stage_id IS NULL`, `to_stage_id IS NOT NULL`) starts a new deal for that contact; a row
 * belongs to the deal of the latest add at or before it. A close is a `pipeline_history` move into
 * a won or lost stage (`?2` = now is the upper bound; with `windowed`, `?1` = window start is the
 * lower bound) that
 *   - is a real move (`from_stage_id IS NOT to_stage_id`; a stage deletion's system row is not),
 *   - is not a move between two stages of the same kind (won → another won stage is no new close),
 *   - is not undone within its own deal: no later real move (not an add, from ≠ to, up to now) to
 *     a stage of another kind (an open stage, or the other closing kind) with no add row between
 *     the two (an add in between means that move belongs to a later deal). A won → won move and a
 *     removal (to NULL) never undo a close; re-adding the contact starts a new deal instead.
 * Then the latest such row per deal (`rn = 1`), so every deal counts once, in its final kind; a
 * repeat customer can count once per closed deal. #888: a closed deal counts whether or not its
 * contact was archived later (archiving doesn't change history); a deleted contact's rows join no
 * contact and drop out. Kinds and positions are the stages' current ones (no snapshots). #881: exported
 * for the sales cycle reports, so their wins are these wins.
 */
export function finalClosesSql(windowed: boolean): string {
	return `WITH closes AS (
		  SELECT h.id, h.contact_id, h.from_stage_id, s.kind, s.name AS stage_name, h.created_at AS closed_at,
		         (SELECT MAX(d.id) FROM pipeline_history d
		           WHERE d.contact_id = h.contact_id AND d.from_stage_id IS NULL AND d.to_stage_id IS NOT NULL
		             AND d.id <= h.id) AS deal
		  FROM pipeline_history h
		  JOIN pipeline_stages s ON s.id = h.to_stage_id AND s.kind IN ('won', 'lost')
		  JOIN contacts c ON c.id = h.contact_id
		  WHERE h.created_at <= ?2 ${windowed ? 'AND h.created_at >= ?1' : ''}
		    AND h.from_stage_id IS NOT h.to_stage_id
		    AND NOT EXISTS (SELECT 1 FROM pipeline_stages f WHERE f.id = h.from_stage_id AND f.kind = s.kind)
		    AND NOT EXISTS (
		      SELECT 1 FROM pipeline_history l JOIN pipeline_stages ls ON ls.id = l.to_stage_id
		      WHERE l.contact_id = h.contact_id AND l.id > h.id AND l.created_at <= ?2
		        AND l.from_stage_id IS NOT NULL AND l.from_stage_id IS NOT l.to_stage_id AND ls.kind <> s.kind
		        AND NOT EXISTS (
		          SELECT 1 FROM pipeline_history a
		          WHERE a.contact_id = h.contact_id AND a.from_stage_id IS NULL AND a.to_stage_id IS NOT NULL
		            AND a.id > h.id AND a.id < l.id))
		),
		final AS (
		  SELECT closes.*, ROW_NUMBER() OVER (PARTITION BY contact_id, COALESCE(deal, 0) ORDER BY id DESC) AS rn FROM closes
		)`;
}

/**
 * Deals closed in the last `days` days (on or after the window start, up to `now`), each counted
 * once by its final outcome (see `finalClosesSql`): a deal won, reopened and won again is one win;
 * a deal won then moved to a lost stage is one loss; a deal lost then moved back to an open stage
 * is not counted. A contact removed and added again starts a new deal: the earlier close stands,
 * and the new deal counts only once it closes. Average days to close: for each counted win, from the latest "added to the
 * pipeline" row (`from_stage_id IS NULL`) strictly before the win; a win that is itself the add
 * row (added straight into a won stage) is left out of the average, not counted as 0 days.
 */
export async function winRate(db: D1Database, now: Date, days = INSIGHT_DAYS): Promise<WinRate> {
	return { days, ...(await winRateBetween(db, windowStart(now, days), sqlTime(now))) };
}

/**
 * #834: Win rate over any window: closes from `from` to `to` (UTC 'YYYY-MM-DD HH:MM:SS', both
 * included), each deal by its final outcome as it stood at `to` (a later reopening or loss after
 * `to` doesn't change an earlier window). `winRate` is this with the last `days` days up to now.
 */
export async function winRateBetween(db: D1Database, from: string, to: string): Promise<Omit<WinRate, 'days'>> {
	const rows = await db
		.prepare(
			`${finalClosesSql(true)}
			 SELECT f.kind, f.closed_at,
			        CASE WHEN f.from_stage_id IS NULL THEN NULL ELSE
			          (SELECT a.created_at FROM pipeline_history a
			            WHERE a.contact_id = f.contact_id AND a.from_stage_id IS NULL AND a.to_stage_id IS NOT NULL AND a.id < f.id
			            ORDER BY a.id DESC LIMIT 1) END AS added_at
			 FROM final f WHERE f.rn = 1`
		)
		.bind(from, to)
		.all<{ kind: 'won' | 'lost'; closed_at: string; added_at: string | null }>();
	let won = 0;
	let lost = 0;
	const spans: number[] = [];
	for (const r of rows.results) {
		if (r.kind === 'won') {
			won++;
			if (r.added_at) spans.push(daysBetween(r.added_at, r.closed_at));
		} else lost++;
	}
	const closed = won + lost;
	return {
		won,
		lost,
		rate: closed ? Math.round((won / closed) * 100) : null,
		avg_days_to_close: spans.length ? Math.round((spans.reduce((a, b) => a + b, 0) / spans.length) * 10) / 10 : null
	};
}

// ── Stage conversion ────────────────────────────────────────────────────────────────────────

export type StageConversion = {
	id: number;
	name: string;
	color: string | null;
	/** Contacts whose card entered this stage in the window. */
	entered: number;
	/** Of those, how many later moved to a stage further along (an open stage with a higher
	 *  position, or a won stage), skipped stages included. */
	moved_on: number;
	/** #834: of those not moved on, how many were later moved into a lost stage in the same deal.
	 *  Null when not asked for (the Dashboard card, `outcomes: false`). */
	lost: number | null;
	/** #834: of those neither moved on nor lost, how many have their card in this stage today
	 *  (same deal). Today's state, whatever the window. Null when not asked for. */
	still_there: number | null;
	/** moved_on ÷ entered as a whole percentage; null when nothing entered. */
	rate: number | null;
};

/** Every open stage in board order with its entries in the last `days` days and how many moved on.
 *  A stage deletion's system row (`from_stage_id = to_stage_id`) is neither an entry nor a move on.
 *  "Moved on" is a later real move in the same deal: not an add, and no add row for the contact
 *  between the entry and that move (re-adding the contact starts a new deal). */
export async function stageConversion(db: D1Database, now: Date, days = INSIGHT_DAYS): Promise<StageConversion[]> {
	// The Dashboard card shows entered, moved on and the rate only: lost and still there are not read.
	return await stageConversionBetween(db, windowStart(now, days), sqlTime(now), { outcomes: false });
}

/** A later real move of the same deal (no add row in between) into a stage matching `target`. */
function laterMoveSql(alias: string, stageAlias: string, target: string): string {
	return `EXISTS (
	  SELECT 1 FROM pipeline_history ${alias} JOIN pipeline_stages ${stageAlias} ON ${stageAlias}.id = ${alias}.to_stage_id
	  WHERE ${alias}.contact_id = h.contact_id AND ${alias}.id > h.id AND ${alias}.created_at <= ?2
	    AND ${alias}.from_stage_id IS NOT NULL AND ${alias}.from_stage_id IS NOT ${alias}.to_stage_id
	    AND NOT EXISTS (
	      SELECT 1 FROM pipeline_history a
	      WHERE a.contact_id = h.contact_id AND a.from_stage_id IS NULL AND a.to_stage_id IS NOT NULL
	        AND a.id > h.id AND a.id < ${alias}.id)
	    AND ${target})`;
}

/**
 * #834: Stage conversion over any window (`from` to `to`, UTC, both included). Entries are the
 * moves into each open stage in the window; "moved on" and "lost" count later moves of the same
 * deal up to `to`, so an earlier window is read as it stood at its end. Per contact and stage,
 * each entrant is in at most one of moved on, lost (without moving on first) and still there; the
 * rest moved back or left the board. #888: a contact archived later stays in all of them but still
 * there, which leaves archived contacts out. "Still there" is today's card, not the end of the window: for
 * a past window, a card that entered in it and moved forward only after the window ended is in
 * none of the three. `stageConversion` is this with the last `days` days up to now, without the
 * outcomes (`outcomes: false`: lost and still there are null and not queried).
 */
export async function stageConversionBetween(
	db: D1Database,
	from: string,
	to: string,
	opts: { outcomes?: boolean } = {}
): Promise<StageConversion[]> {
	// Without outcomes (the Dashboard) the two extra subqueries are left out: same one query, as before #834.
	const outcomes = opts.outcomes !== false;
	const lostSql = outcomes ? `CASE WHEN h.id IS NULL THEN 0 ELSE ${laterMoveSql('h3', 's3', "s3.kind = 'lost'")} END` : '0';
	const stillSql = outcomes
		? `CASE WHEN h.id IS NULL THEN 0 ELSE EXISTS (
			          SELECT 1 FROM pipeline_cards pc JOIN contacts sc ON sc.id = pc.contact_id AND sc.archived_at IS NULL
			          WHERE pc.contact_id = h.contact_id AND pc.stage_id = s.id
			            AND NOT EXISTS (
			              SELECT 1 FROM pipeline_history a
			              WHERE a.contact_id = h.contact_id AND a.from_stage_id IS NULL AND a.to_stage_id IS NOT NULL AND a.id > h.id)
			        ) END`
		: '0';
	const rows = await db
		.prepare(
			`SELECT s.id, s.name, s.color, h.contact_id AS contact_id,
			        CASE WHEN h.id IS NULL THEN 0 ELSE ${laterMoveSql('h2', 's2', "((s2.kind = 'open' AND s2.position > s.position) OR s2.kind = 'won')")} END AS moved_on,
			        ${lostSql} AS lost,
			        ${stillSql} AS still_there
			 FROM pipeline_stages s
			 LEFT JOIN pipeline_history h
			   ON h.to_stage_id = s.id AND h.created_at >= ?1 AND h.created_at <= ?2
			  AND h.from_stage_id IS NOT h.to_stage_id
			  AND h.contact_id IN (SELECT id FROM contacts)
			 WHERE s.kind = 'open'
			 ORDER BY s.position, s.id, h.id`
		)
		.bind(from, to)
		.all<{ id: number; name: string; color: string | null; contact_id: number | null; moved_on: number; lost: number; still_there: number }>();
	type Flags = { moved: boolean; lost: boolean; still: boolean };
	const stages = new Map<number, { id: number; name: string; color: string | null; people: Map<number, Flags> }>();
	for (const r of rows.results) {
		let stage = stages.get(r.id);
		if (!stage) stages.set(r.id, (stage = { id: r.id, name: r.name, color: r.color, people: new Map() }));
		if (r.contact_id == null) continue;
		const f = stage.people.get(r.contact_id) ?? { moved: false, lost: false, still: false };
		f.moved ||= r.moved_on === 1;
		f.lost ||= r.lost === 1;
		f.still ||= r.still_there === 1;
		stage.people.set(r.contact_id, f);
	}
	return [...stages.values()].map(({ people, ...stage }) => {
		const all = [...people.values()];
		const entered = all.length;
		const moved_on = all.filter((f) => f.moved).length;
		const lost = outcomes ? all.filter((f) => !f.moved && f.lost).length : null;
		const still_there = outcomes ? all.filter((f) => !f.moved && !f.lost && f.still).length : null;
		return { ...stage, entered, moved_on, lost, still_there, rate: entered ? Math.round((moved_on / entered) * 100) : null };
	});
}

// ── Hot, not on the board ───────────────────────────────────────────────────────────────────

export type HotContact = { contact_id: number; name: string | null; email: string; tier: string | null; score: number | null };

export type HotNotOnBoard = {
	count: number;
	top: HotContact[];
	/** `/contacts` with the same filter (the Contacts Overview tile's link). */
	href: string;
	/** The first open stage, for the "Add to pipeline" buttons; null when there is none. */
	stage: { id: number; name: string } | null;
};

/**
 * The Contacts Overview's "Hot, no pipeline card" (`HOT_NO_PIPELINE_EXTRA` over the default
 * /contacts filter, so archived and unsubscribed contacts are left out as there): the count and
 * the top `limit` by engagement score. `now` is unused (the tier is the stored rollup); it is taken
 * for the shared signature.
 */
export async function hotNotOnBoard(db: D1Database, now: Date, limit = INSIGHT_LIMIT): Promise<HotNotOnBoard> {
	void now;
	const f = mergedFilter(parseContactsFilter(new URLSearchParams()), { ...HOT_NO_PIPELINE_EXTRA });
	const w = contactsWhere(f);
	const [count, top, stage] = await db.batch([
		db.prepare(`SELECT COUNT(*) AS n FROM contacts ${w.where}`).bind(...w.params),
		db
			.prepare(
				`SELECT id AS contact_id, name, email,
				        (SELECT ce.tier FROM contact_engagement ce WHERE ce.contact_id = contacts.id) AS tier,
				        (SELECT ce.score FROM contact_engagement ce WHERE ce.contact_id = contacts.id) AS score
				 FROM contacts ${w.where}
				 ORDER BY COALESCE((SELECT ce.score FROM contact_engagement ce WHERE ce.contact_id = contacts.id), 0) DESC, id ASC
				 LIMIT ?`
			)
			.bind(...w.params, limit),
		db.prepare(`SELECT id, name FROM pipeline_stages WHERE kind = 'open' ORDER BY position, id LIMIT 1`)
	]);
	return {
		count: (count.results[0] as { n: number } | undefined)?.n ?? 0,
		top: top.results as HotContact[],
		href: contactsHref(f),
		stage: (stage.results[0] as { id: number; name: string } | undefined) ?? null
	};
}

// ── Replies on open deals ───────────────────────────────────────────────────────────────────

export type ReplyOnDeal = {
	contact_id: number;
	name: string | null;
	email: string;
	value: number | null;
	stage_name: string;
	stage_color: string | null;
	/** The conversation waiting longest on us (`/conversations/<key>`). */
	conv_key: string;
	/** When their last message in it arrived. */
	waiting_since: string;
	days: number;
};

export type RepliesOnOpenDeals = { count: number; top: ReplyOnDeal[] };

/**
 * Contacts with a card in an open stage and a conversation awaiting our reply (the Conversations
 * "Awaiting my reply" rule: `matchesFilter(t, 'awaiting')`, archived threads excluded). Ranked by
 * card value (none = 0), then the longest wait first. `threads`: the caller's `listedThreads(db)`
 * when it already has them (the Sales Dashboard loads them once for this and its awaiting tile).
 */
export async function repliesOnOpenDeals(
	db: D1Database,
	now: Date,
	limit = INSIGHT_LIMIT,
	threads?: Conversation[] | Promise<Conversation[]>
): Promise<RepliesOnOpenDeals> {
	const list = await (threads ?? listedThreads(db));
	const waiting = new Map<number, { key: string; at: string }>();
	for (const t of list) {
		if (t.contact_id == null || !matchesFilter(t, 'awaiting')) continue;
		const at = t.last_at.replace('T', ' ').slice(0, 19);
		const prev = waiting.get(t.contact_id);
		if (!prev || at < prev.at) waiting.set(t.contact_id, { key: t.key, at });
	}
	if (waiting.size === 0) return { count: 0, top: [] };
	const cards = await db
		.prepare(
			`SELECT c.id AS contact_id, c.name, c.email, pc.value, s.name AS stage_name, s.color AS stage_color
			 FROM pipeline_cards pc
			 JOIN pipeline_stages s ON s.id = pc.stage_id AND s.kind = 'open'
			 JOIN contacts c ON c.id = pc.contact_id AND c.archived_at IS NULL
			 WHERE pc.contact_id IN (SELECT value FROM json_each(?))`
		)
		.bind(JSON.stringify([...waiting.keys()]))
		.all<Omit<ReplyOnDeal, 'conv_key' | 'waiting_since' | 'days'>>();
	const rows: ReplyOnDeal[] = cards.results.map((c) => {
		const w = waiting.get(c.contact_id)!;
		return { ...c, conv_key: w.key, waiting_since: w.at, days: daysSince(w.at, now) };
	});
	rows.sort((a, b) => (b.value ?? 0) - (a.value ?? 0) || (a.waiting_since < b.waiting_since ? -1 : a.waiting_since > b.waiting_since ? 1 : 0) || a.contact_id - b.contact_id);
	return { count: rows.length, top: rows.slice(0, limit) };
}

// ── New deals ───────────────────────────────────────────────────────────────────────────────

export type DealPeriod = { count: number; value: number };
export type NewDeals = { days: number; current: DealPeriod; previous: DealPeriod };

/**
 * Cards added to the board (a `pipeline_history` row with `from_stage_id IS NULL`) in the last
 * NEW_DEALS_DAYS days and the NEW_DEALS_DAYS before, one per contact per period. The value is the
 * card's current value (a card removed since adds to the count, not to the value).
 */
export async function newDeals(db: D1Database, now: Date): Promise<NewDeals> {
	const cur = windowStart(now, NEW_DEALS_DAYS);
	const prev = windowStart(now, 2 * NEW_DEALS_DAYS);
	const rows = await db
		.prepare(
			`SELECT CASE WHEN a.at >= ?2 THEN 'current' ELSE 'previous' END AS period,
			        COUNT(*) AS count, COALESCE(SUM(pc.value), 0) AS value
			 FROM (SELECT h.contact_id, MAX(h.created_at) AS at
			         FROM pipeline_history h
			         JOIN contacts c ON c.id = h.contact_id AND c.archived_at IS NULL
			        WHERE h.from_stage_id IS NULL AND h.to_stage_id IS NOT NULL
			          AND h.created_at >= ?1 AND h.created_at <= ?3
			        GROUP BY h.contact_id, h.created_at >= ?2) a
			 LEFT JOIN pipeline_cards pc ON pc.contact_id = a.contact_id
			 GROUP BY period`
		)
		.bind(prev, cur, sqlTime(now))
		.all<{ period: 'current' | 'previous'; count: number; value: number }>();
	const pick = (p: 'current' | 'previous'): DealPeriod => {
		const r = rows.results.find((x) => x.period === p);
		return { count: r?.count ?? 0, value: r?.value ?? 0 };
	};
	return { days: NEW_DEALS_DAYS, current: pick('current'), previous: pick('previous') };
}

// ── Recently won and lost ───────────────────────────────────────────────────────────────────

export type ClosedDeal = {
	contact_id: number;
	name: string | null;
	email: string;
	/** The card's value, only when this close is the contact's current deal (its add row is the
	 *  contact's latest add and the card still exists); else null, with `value_known` false. */
	value: number | null;
	/** False for a past deal: its value at the time is not recorded (no snapshots). */
	value_known: boolean;
	stage_name: string;
	at: string;
	/** #790: a lost deal's reason. While this is the contact's current deal and its card is still in
	 *  a lost stage, the card is the source of truth: its `lost_reason`, null when cleared (the
	 *  history note's old reason never comes back). Otherwise the "Lost reason: …" line of that
	 *  close's history note. Null when none was given, and for wins. */
	lost_reason: string | null;
};
export type RecentlyClosed = { won: ClosedDeal[]; lost: ClosedDeal[] };

/** #790: the reason a move into a lost stage wrote into its history note (`lostNote` in
 *  pipeline.ts puts it on its own last line as "Lost reason: …"), else null. */
export function noteLostReason(note: string | null | undefined): string | null {
	const lines = String(note ?? '').split('\n');
	for (let i = lines.length - 1; i >= 0; i--) {
		const m = /^Lost reason: (.+)$/.exec(lines[i]!.trim());
		if (m) return m[1]!.trim() || null;
	}
	return null;
}

/** The last `limit` deals won and the last `limit` lost (up to `now`), newest first. Each deal
 *  once, by its final outcome (the Win rate rule, no window): a deal won then lost is only in
 *  Lost, a deal lost then reopened is in neither. A repeat customer (removed and added again) can
 *  appear once per closed deal; only the current deal shows the card's value. One query: the
 *  final closes ranked per kind, split in JS. */
export async function recentlyClosed(db: D1Database, now: Date, limit = INSIGHT_LIMIT): Promise<RecentlyClosed> {
	const rows = await db
		.prepare(
			`${finalClosesSql(false)},
			 ranked AS (
			   SELECT f.*, ROW_NUMBER() OVER (PARTITION BY f.kind ORDER BY f.closed_at DESC, f.id DESC) AS rk
			   FROM final f WHERE f.rn = 1
			 )
			 SELECT ${closedDealColumns('r')}
			 FROM ranked r
			 JOIN contacts c ON c.id = r.contact_id
			 LEFT JOIN pipeline_cards pc ON pc.contact_id = r.contact_id
			 WHERE r.rk <= ?3
			 ORDER BY r.kind, r.rk`
		)
		.bind(null, sqlTime(now), limit)
		.all<ClosedDealRow>();
	const out: RecentlyClosed = { won: [], lost: [] };
	for (const row of rows.results) out[row.kind].push(toClosedDeal(row));
	return out;
}

/** The columns of a final close row `alias` (from `finalClosesSql`) joined to its contact `c` and
 *  the contact's card today `pc`, read by `toClosedDeal`. */
function closedDealColumns(alias: string): string {
	return `${alias}.kind AS kind, c.id AS contact_id, c.name AS name, c.email AS email, ${alias}.stage_name AS stage_name,
	        ${alias}.closed_at AS at, pc.value AS value, pc.lost_reason AS card_reason, pc.owner_user_id AS card_owner,
	        pc.contact_id AS card_contact,
	        (SELECT ps.kind FROM pipeline_stages ps WHERE ps.id = pc.stage_id) AS card_kind,
	        (SELECT hn.note FROM pipeline_history hn WHERE hn.id = ${alias}.id) AS close_note,
	        CASE WHEN pc.contact_id IS NOT NULL AND ${alias}.deal IS NOT NULL AND ${alias}.deal =
	          (SELECT MAX(d.id) FROM pipeline_history d
	            WHERE d.contact_id = ${alias}.contact_id AND d.from_stage_id IS NULL AND d.to_stage_id IS NOT NULL)
	        THEN 1 ELSE 0 END AS current_deal`;
}

type ClosedDealRow = {
	kind: 'won' | 'lost';
	contact_id: number;
	name: string | null;
	email: string;
	stage_name: string;
	at: string;
	value: number | null;
	current_deal: number;
	card_reason: string | null;
	card_kind: string | null;
	card_owner: number | null;
	card_contact: number | null;
	close_note: string | null;
};

/** A close row as a ClosedDeal: the card's value only for the contact's current deal; a lost
 *  deal's reason from the card while it is the current deal and still lost (even when cleared),
 *  else the "Lost reason: …" line of the close's history note. */
function toClosedDeal(row: ClosedDealRow): ClosedDeal {
	const known = row.current_deal === 1;
	const lost_reason =
		row.kind !== 'lost' ? null : known && row.card_kind === 'lost' ? row.card_reason || null : noteLostReason(row.close_note);
	return {
		contact_id: row.contact_id,
		name: row.name,
		email: row.email,
		value: known ? row.value : null,
		value_known: known,
		stage_name: row.stage_name,
		at: row.at,
		lost_reason
	};
}

/** #834: a deal closed in a window, with the card today (Deals by owner, Lost reasons). */
export type ClosedInWindow = {
	kind: 'won' | 'lost';
	deal: ClosedDeal;
	/** The owner on the contact's card today; null with no owner or no card. */
	owner_user_id: number | null;
	/** Whether the contact has a card today. */
	has_card: boolean;
};

/**
 * #834: every deal whose final outcome (the Win rate rule, as it stood at `to`) is a close from
 * `from` to `to` (UTC, both included), oldest first. Value and lost reason follow
 * `recentlyClosed` (the value only for the contact's current deal).
 */
export async function closedDealsBetween(db: D1Database, from: string, to: string): Promise<ClosedInWindow[]> {
	const rows = await db
		.prepare(
			`${finalClosesSql(true)}
			 SELECT ${closedDealColumns('f')}
			 FROM final f
			 JOIN contacts c ON c.id = f.contact_id
			 LEFT JOIN pipeline_cards pc ON pc.contact_id = f.contact_id
			 WHERE f.rn = 1
			 ORDER BY f.closed_at, f.id`
		)
		.bind(from, to)
		.all<ClosedDealRow>();
	return rows.results.map((row) => ({
		kind: row.kind,
		deal: toClosedDeal(row),
		owner_user_id: row.card_owner ?? null,
		has_card: row.card_contact != null
	}));
}

// ── The Sales Dashboard's insight cards ─────────────────────────────────────────────────────

export type PipelineInsights = {
	winRate: WinRate;
	conversion: StageConversion[];
	hot: HotNotOnBoard;
	replies: RepliesOnOpenDeals;
	newDeals: NewDeals;
	closed: RecentlyClosed;
};

/** Every insight at once (one Promise.all); the Dashboard calls it in Sales mode only. `threads`:
 *  the Dashboard's one `listedThreads(db)` load, shared with its awaiting-reply tile. */
export async function loadPipelineInsights(
	db: D1Database,
	now: Date,
	threads?: Conversation[] | Promise<Conversation[]>
): Promise<PipelineInsights> {
	const [w, conversion, hot, replies, nd, closed] = await Promise.all([
		winRate(db, now),
		stageConversion(db, now),
		hotNotOnBoard(db, now),
		repliesOnOpenDeals(db, now, INSIGHT_LIMIT, threads),
		newDeals(db, now),
		recentlyClosed(db, now)
	]);
	return { winRate: w, conversion, hot, replies, newDeals: nd, closed };
}
