// #843: the outcome built-ins: Email to won, Wins by email, Engagement by signup month and
// Audience growth. Read-only: nothing here sends, schedules, enrolls or writes. Every value is
// bound (never string-built from input); id lists and period edges travel as one JSON value
// (`json_each`), so the 100-bound-variable limit never applies. Rules: docs/reports.md → Funnel,
// wins by email, cohorts and audience growth.
//
// Time columns are compared raw ('YYYY-MM-DD HH:MM:SS', the only format every writer of
// `events.recorded_at`, `recipients.sent_at` / `send_after`, `campaigns.sent_at` / `created_at`,
// `contacts.created_at`, `unsubscribes.created_at`, `replies.received_at`,
// `form_submissions.created_at` and `pipeline_history.created_at` stores), never wrapped in
// `datetime()`, so an index on the column can be used where one exists. Bound edges are
// normalised to that format first. Not every scan is narrowed by an index: Email to won's send
// scan still reads every accepted recipient of every non-system campaign created before the
// range ends (`recipients.sent_at` has no index), and filters them by send time.
//
// Local periods (Settings → Timezone): each period's start and end are computed here, in JS, at
// the zone's offset at that instant (`localMidnightMs`), and rows are bucketed in SQL by comparing
// the raw column with those UTC edges. So a daylight-saving change never moves a row into the
// wrong day, week or month.

import { localDayOf, localMidnightMs } from '$lib/contacts-overview';
import { activeContactSql } from '$lib/server/active-audience';
import { proxyOpenSql } from '$lib/server/engagement';
import { hardBounceSql } from '$lib/server/bounce-filter';
import { closedDealsBetween } from '$lib/server/pipeline-insights';
import { UNSUBSCRIBE_CAUSE_SQL } from '$lib/server/reports/activity';
import { bucketOf, type HistoryBucket } from '$lib/server/reports/history';

const DAY_MS = 86_400_000;
/** Win credit lists travel this many wins per statement (one JSON bind each). */
const WIN_CHUNK = 500;

/** UTC 'YYYY-MM-DD HH:MM:SS'. */
function sqlTime(ms: number): string {
	return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

function parseUtc(value: string): number {
	const s = value.includes('T') ? value : value.replace(' ', 'T');
	return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);
}

/** A bound edge in the stored format, whatever form the window came in ('YYYY-MM-DD' = its midnight). */
function edge(value: string): string {
	const ms = parseUtc(value.length === 10 ? `${value} 00:00:00` : value);
	return Number.isFinite(ms) ? sqlTime(ms) : value;
}

/** A calendar date ('YYYY-MM-DD') plus `days`. */
function addDays(day: string, days: number): string {
	const [y, m, d] = day.split('-').map(Number) as [number, number, number];
	return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** The calendar month `n` months after 'YYYY-MM'. */
function addMonths(month: string, n: number): string {
	const [y, m] = month.split('-').map(Number) as [number, number];
	return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
}

/** A local period: its label and its UTC edges, start included, end excluded. */
export type LocalPeriod = { key: string; s: string; e: string };

/** The local period labelled `key` ('YYYY-MM-DD' day or Monday, or 'YYYY-MM'), with its UTC edges in `tz`. */
export function localPeriod(key: string, bucket: HistoryBucket, tz: string): LocalPeriod {
	const start = bucket === 'month' ? `${key}-01` : key;
	const next = bucket === 'month' ? `${addMonths(key, 1)}-01` : addDays(start, bucket === 'week' ? 7 : 1);
	return { key, s: sqlTime(localMidnightMs(start, tz)), e: sqlTime(localMidnightMs(next, tz)) };
}

// --- Email to won ---------------------------------------------------------------------------

/** Days after a contact's first click in which a deal counts for the funnel. */
export const FUNNEL_WINDOW_DAYS = 30;

export const FUNNEL_STEPS = [
	{ key: 'sent', label: 'Sent' },
	{ key: 'delivered', label: 'Delivered' },
	{ key: 'opened', label: 'Opened' },
	{ key: 'clicked', label: 'Clicked' },
	{ key: 'deal_opened', label: 'Deal opened' },
	{ key: 'deal_won', label: 'Deal won' }
] as const;

export type FunnelKey = (typeof FUNNEL_STEPS)[number]['key'];

export type EmailToWon = {
	people: Record<FunnelKey, number>;
	/** The latest end of a clicker's 30-day window (UTC), or null without a clicker. */
	windowEnd: string | null;
};

/**
 * Whether a send is in the range [?1, ?2] (recipients `r`, campaigns `cp`): the recipient row's own
 * `sent_at`; without it (rows from before that column), for a broadcast its best-time `send_after`
 * (restamped to the moment the send is claimed, as `lastContacts` in pipeline.ts reads it) else the
 * campaign's sent time, and for an automation email its first delivery or bounce event. An
 * automation email with neither is left out: its campaign row's times are when the step first
 * sent, not this send. A creation date is never used.
 */
const SEND_IN_RANGE_SQL = `(
	   (r.sent_at >= ?1 AND r.sent_at <= ?2)
	OR (r.sent_at IS NULL AND cp.automation_id IS NULL AND cp.automation_step_id IS NULL
	    AND COALESCE(r.send_after, cp.sent_at) BETWEEN ?1 AND ?2)
	OR (r.sent_at IS NULL AND (cp.automation_id IS NOT NULL OR cp.automation_step_id IS NOT NULL)
	    AND (SELECT MIN(x.recorded_at) FROM events x WHERE x.recipient_id = r.id AND x.type IN ('delivery', 'bounce')) BETWEEN ?1 AND ?2)
)`;

/** A human open (not an automatic one) or a click, on event `e`. */
function realOpenOrClick(e: string): string {
	return `(${e}.type = 'click' OR (${e}.type = 'open' AND ${proxyOpenSql(e)} = 0))`;
}

/**
 * People at each step of Email to won for sends from `from` to `to` (UTC, both included).
 * `campaignId` narrows every step to that campaign's sends. Each step is counted among the people
 * of the step before, so every step is a subset of the one before.
 */
export async function emailToWon(
	db: D1Database,
	w: { from: string; to: string },
	opts: { campaignId?: number | null } = {}
): Promise<EmailToWon> {
	const row = await db
		.prepare(
			`WITH sends AS (
			   SELECT r.id AS rid, r.contact_id AS cid
			   FROM campaigns cp
			   JOIN recipients r ON r.campaign_id = cp.id
			   JOIN contacts c ON c.id = r.contact_id AND c.archived_at IS NULL
			   WHERE cp.created_at <= ?2
			     AND (cp.list_id IS NOT NULL OR cp.automation_id IS NOT NULL OR cp.automation_step_id IS NOT NULL)
			     AND cp.system_kind IS NULL
			     AND (?3 IS NULL OR cp.id = ?3)
			     AND r.status = 'accepted'
			     AND ${SEND_IN_RANGE_SQL}
			 ),
			 sent AS (SELECT DISTINCT cid FROM sends),
			 delivered AS (
			   SELECT DISTINCT s.cid FROM sends s
			   WHERE EXISTS (SELECT 1 FROM events e WHERE e.recipient_id = s.rid
			     AND (e.type = 'delivery' OR ${realOpenOrClick('e')}))
			 ),
			 opened AS (
			   SELECT DISTINCT s.cid FROM sends s
			   WHERE s.cid IN (SELECT cid FROM delivered)
			     AND EXISTS (SELECT 1 FROM events e WHERE e.recipient_id = s.rid AND ${realOpenOrClick('e')})
			 ),
			 clicked AS (
			   SELECT s.cid AS cid, MIN(e.recorded_at) AS first_click
			   FROM sends s JOIN events e ON e.recipient_id = s.rid AND e.type = 'click'
			   WHERE s.cid IN (SELECT cid FROM opened)
			   GROUP BY s.cid
			 ),
			 deals AS (
			   SELECT k.cid AS cid, k.first_click AS first_click,
			          datetime(k.first_click, '+${FUNNEL_WINDOW_DAYS} days') AS window_end,
			          (SELECT MIN(h.id) FROM pipeline_history h
			            WHERE h.contact_id = k.cid AND h.from_stage_id IS NULL AND h.to_stage_id IS NOT NULL
			              AND h.created_at > k.first_click
			              AND h.created_at <= datetime(k.first_click, '+${FUNNEL_WINDOW_DAYS} days')) AS add_id
			   FROM clicked k
			 )
			 SELECT (SELECT COUNT(*) FROM sent) AS sent,
			        (SELECT COUNT(*) FROM delivered) AS delivered,
			        (SELECT COUNT(*) FROM opened) AS opened,
			        (SELECT COUNT(*) FROM clicked) AS clicked,
			        (SELECT COUNT(*) FROM deals WHERE add_id IS NOT NULL) AS deal_opened,
			        (SELECT COUNT(*) FROM deals d WHERE d.add_id IS NOT NULL AND EXISTS (
			           SELECT 1 FROM pipeline_history wh JOIN pipeline_stages ws ON ws.id = wh.to_stage_id AND ws.kind = 'won'
			           WHERE wh.contact_id = d.cid AND wh.id >= d.add_id AND wh.from_stage_id IS NOT wh.to_stage_id
			             AND wh.created_at <= d.window_end)) AS deal_won,
			        (SELECT MAX(window_end) FROM deals) AS window_end`
		)
		.bind(edge(w.from), edge(w.to), opts.campaignId ?? null)
		.first<Record<FunnelKey, number> & { window_end: string | null }>();
	const people = {} as Record<FunnelKey, number>;
	for (const step of FUNNEL_STEPS) people[step.key] = Number(row?.[step.key]) || 0;
	return { people, windowEnd: row?.window_end ?? null };
}

/** Why a funnel period can still grow: deals still arriving (until a local date) and/or sends under 30 days old. */
export type FunnelOpen = { until: string | null; recentSends: boolean };

/**
 * #843: whether this run's numbers can still grow. `until` = the latest clicker's window end as a
 * local date, when it is after now. `recentSends` = the range ends less than
 * {@link FUNNEL_WINDOW_DAYS} days before now: opens and clicks are counted up to now, so its sends
 * have had less time than an older range's. Null when neither holds.
 */
export function funnelOpen(windowEnd: string | null, rangeTo: string, now: Date, tz: string): FunnelOpen | null {
	let until: string | null = null;
	if (windowEnd) {
		const ms = parseUtc(windowEnd);
		if (Number.isFinite(ms) && ms > now.getTime()) until = localDayOf(ms, tz);
	}
	const toMs = parseUtc(edge(rangeTo));
	const recentSends = Number.isFinite(toMs) && toMs > now.getTime() - FUNNEL_WINDOW_DAYS * DAY_MS;
	return until || recentSends ? { until, recentSends } : null;
}

function funnelOpenParts(open: FunnelOpen): string[] {
	const parts: string[] = [];
	if (open.recentSends) parts.push(`some sends are less than ${FUNNEL_WINDOW_DAYS} days old and can still be opened and clicked`);
	if (open.until) parts.push(`deals can still arrive until ${open.until}`);
	return parts;
}

/** The report's own warning while the period is still open. */
export function funnelOpenText(open: FunnelOpen): string {
	const text = funnelOpenParts(open).join(', and ');
	return `${text.charAt(0).toUpperCase()}${text.slice(1)}: Opened, Clicked, Deal opened and Deal won can still grow.`;
}

/** The comparison's note while the current period is still open. */
export function funnelCompareNote(open: FunnelOpen): string {
	return `This period is still open (${funnelOpenParts(open).join(', and ')}), so its Opened, Clicked, Deal opened and Deal won can still grow against the previous period`;
}

// --- Wins by email ---------------------------------------------------------------------------

/** How far before a win a click may be to get the credit (exactly this many days still counts). */
export const CREDIT_DAYS = 90;

export const NO_CLICK_LABEL = 'No email click before the win';
export const DIRECT_LABEL = 'One-to-one email';
export const OTHER_SOURCES_LABEL = 'Other campaigns and automations';

export type WinCreditRow = {
	/** `c:<campaign id>`, `a:<automation id>`, `direct`, `other` or `none`. */
	key: string;
	kind: 'campaign' | 'automation' | 'direct' | 'other' | 'none';
	id: number | null;
	label: string;
	won: number;
	/** Sum of the values of the wins that are still the contact's current deal. */
	value: number;
	/** How many wins that value covers. */
	valueKnown: number;
};

/**
 * #843: the deals Win rate counts as won from `from` to `to` (`closedDealsBetween`, so the rows add
 * up to Win rate's Won), each credited to the email of the contact's last real click before the
 * win, no more than {@link CREDIT_DAYS} days before it: an automation's email credits the
 * automation, a broadcast its campaign, and any email with no list and no automation (one-to-one,
 * a conversation reply, review mail) the single {@link DIRECT_LABEL} row. System mail and scanner
 * or unsubscribe-link fetches (other event types) never credit; opens never do.
 */
export async function winsByEmail(db: D1Database, from: string, to: string): Promise<{ total: number; rows: WinCreditRow[] }> {
	const wins = (await closedDealsBetween(db, from, to)).filter((c) => c.kind === 'won');
	const credit = new Map<number, number | null>();
	for (let start = 0; start < wins.length; start += WIN_CHUNK) {
		const part = wins.slice(start, start + WIN_CHUNK).map((win, i) => ({ i: start + i, c: win.deal.contact_id, at: edge(win.deal.at) }));
		const res = await db
			.prepare(
				`SELECT json_extract(w.value, '$.i') AS i,
				        (SELECT e.campaign_id FROM events e JOIN campaigns cp ON cp.id = e.campaign_id
				          WHERE e.contact_id = json_extract(w.value, '$.c') AND e.type = 'click' AND cp.system_kind IS NULL
				            AND e.recorded_at < json_extract(w.value, '$.at')
				            AND e.recorded_at >= datetime(json_extract(w.value, '$.at'), '-${CREDIT_DAYS} days')
				          ORDER BY e.recorded_at DESC, e.id DESC LIMIT 1) AS campaign_id
				 FROM json_each(?) w`
			)
			.bind(JSON.stringify(part))
			.all<{ i: number; campaign_id: number | null }>();
		for (const r of res.results ?? []) credit.set(Number(r.i), r.campaign_id == null ? null : Number(r.campaign_id));
	}
	const campaignIds = [...new Set([...credit.values()].filter((id): id is number => id != null))];
	type CampaignInfo = { subject: string; automation_id: number | null; direct: boolean };
	const campaigns = new Map<number, CampaignInfo>();
	if (campaignIds.length) {
		const res = await db
			.prepare(
				`SELECT id, subject, automation_id,
				        (list_id IS NULL AND automation_id IS NULL AND automation_step_id IS NULL) AS direct
				 FROM campaigns WHERE id IN (SELECT value FROM json_each(?))`
			)
			.bind(JSON.stringify(campaignIds))
			.all<{ id: number; subject: string; automation_id: number | null; direct: number }>();
		for (const r of res.results ?? []) campaigns.set(r.id, { subject: r.subject, automation_id: r.automation_id, direct: !!r.direct });
	}
	const automationIds = [...new Set([...campaigns.values()].map((c) => c.automation_id).filter((id): id is number => id != null))];
	const automations = new Map<number, string>();
	if (automationIds.length) {
		const res = await db
			.prepare(`SELECT id, name FROM automations WHERE id IN (SELECT value FROM json_each(?))`)
			.bind(JSON.stringify(automationIds))
			.all<{ id: number; name: string }>();
		for (const r of res.results ?? []) automations.set(r.id, r.name);
	}
	const rows = new Map<string, WinCreditRow>();
	wins.forEach((win, i) => {
		const campaignId = credit.get(i) ?? null;
		const campaign = campaignId == null ? null : (campaigns.get(campaignId) ?? null);
		let row: Omit<WinCreditRow, 'won' | 'value' | 'valueKnown'>;
		if (campaignId == null) row = { key: 'none', kind: 'none', id: null, label: NO_CLICK_LABEL };
		else if (campaign?.automation_id != null) {
			const id = campaign.automation_id;
			row = { key: `a:${id}`, kind: 'automation', id, label: `Automation: ${automations.get(id) ?? `#${id}`}` };
		} else if (campaign?.direct) row = { key: 'direct', kind: 'direct', id: null, label: DIRECT_LABEL };
		else row = { key: `c:${campaignId}`, kind: 'campaign', id: campaignId, label: campaign?.subject || `Campaign #${campaignId}` };
		const out = rows.get(row.key) ?? { ...row, won: 0, value: 0, valueKnown: 0 };
		out.won++;
		// #875: only a win whose current card has a value counts under Deals with a value (an empty
		// card value is never added as 0), as Revenue by first / last touch do (#871).
		if (win.deal.value_known && win.deal.value != null) {
			out.valueKnown++;
			out.value += win.deal.value ?? 0;
		}
		rows.set(row.key, out);
	});
	return { total: wins.length, rows: foldCreditRows([...rows.values()], Infinity) };
}

/**
 * #843: at most `cap` rows that still add up to every win: campaigns and automations by won deals
 * (then label), the ones past the room left folded into one {@link OTHER_SOURCES_LABEL} row, then
 * {@link DIRECT_LABEL} and {@link NO_CLICK_LABEL}, which are never folded. With `keep` (the keys a
 * compared run's current period kept), exactly those are kept and every other source is folded,
 * so the previous period's Other row holds the same kind of sources as the current one's.
 */
export function foldCreditRows(rows: WinCreditRow[], cap: number, keep: ReadonlySet<string> | null = null): WinCreditRow[] {
	const sources = rows
		.filter((r) => r.kind === 'campaign' || r.kind === 'automation' || r.kind === 'other')
		.sort((a, b) => b.won - a.won || a.label.localeCompare(b.label) || a.key.localeCompare(b.key));
	const fixed = [...rows.filter((r) => r.kind === 'direct'), ...rows.filter((r) => r.kind === 'none')];
	const room = Math.max(1, cap - fixed.length);
	if (!keep && sources.length <= room) return [...sources, ...fixed];
	const kept = keep ? sources.filter((r) => keep.has(r.key)) : sources.slice(0, room - 1);
	const rest = keep ? sources.filter((r) => !keep.has(r.key)) : sources.slice(room - 1);
	if (!rest.length) return [...kept, ...fixed];
	const other: WinCreditRow = { key: 'other', kind: 'other', id: null, label: OTHER_SOURCES_LABEL, won: 0, value: 0, valueKnown: 0 };
	for (const r of rest) {
		other.won += r.won;
		other.value += r.value;
		other.valueKnown += r.valueKnown;
	}
	return [...kept, other, ...fixed];
}

// --- Engagement by signup month ---------------------------------------------------------------

export const COHORT_MONTHS = 12;

export type CohortRow = {
	/** 'YYYY-MM', Settings → Timezone. */
	cohort: string;
	added: number;
	/** Subscribed today and not archived (the active-contact rule, pending opt-ins left out). */
	subscribed: number;
	/** People active in Month 0 … Month 11; null = not reached yet, or before the history starts. */
	active: (number | null)[];
};

export type SignupCohorts = {
	rows: CohortRow[];
	/** The earliest tracked event, reply or form submission (UTC), null when there is none. */
	historyStart: string | null;
	/** The history start as a local date, null when there is none. */
	historyDay: string | null;
	/** The first cohort's start (UTC), for the form retention warnings. */
	windowStart: string;
};

/**
 * #843: the last {@link COHORT_MONTHS} months of new contacts (every contact that still exists,
 * unsubscribed and archived included), each with the people who clicked an email, replied (not
 * automatically) or submitted a form that added or updated them, per calendar month since they
 * were added. Months in Settings → Timezone, each at the zone's offset in force at its own edges.
 */
export async function signupCohorts(db: D1Database, now: Date, tz: string): Promise<SignupCohorts> {
	const current = localDayOf(now.getTime(), tz).slice(0, 7);
	const first = addMonths(current, -(COHORT_MONTHS - 1));
	const months = Array.from({ length: COHORT_MONTHS }, (_, k) => localPeriod(addMonths(first, k), 'month', tz));
	const windowStart = months[0]!.s;
	const periods = JSON.stringify(months);
	const [added, active, history] = await db.batch([
		db
			.prepare(
				`SELECT json_extract(p.value, '$.key') AS cohort, COUNT(*) AS added,
				        SUM(CASE WHEN ${activeContactSql('c')} AND c.subscribed = 1 THEN 1 ELSE 0 END) AS subscribed
				 FROM contacts c JOIN json_each(?1) p
				   ON c.created_at >= json_extract(p.value, '$.s') AND c.created_at < json_extract(p.value, '$.e')
				 WHERE c.created_at >= ?2
				 GROUP BY cohort`
			)
			.bind(periods, windowStart),
		db
			.prepare(
				`SELECT json_extract(pc.value, '$.key') AS cohort, json_extract(pa.value, '$.key') AS month, COUNT(DISTINCT c.id) AS n
				 FROM contacts c
				 JOIN json_each(?1) pc ON c.created_at >= json_extract(pc.value, '$.s') AND c.created_at < json_extract(pc.value, '$.e')
				 JOIN (
				   SELECT contact_id AS cid, recorded_at AS at FROM events WHERE type = 'click' AND contact_id IS NOT NULL AND recorded_at >= ?2
				   UNION ALL
				   SELECT contact_id, received_at FROM replies WHERE contact_id IS NOT NULL AND COALESCE(auto_reply, 0) = 0 AND received_at >= ?2
				   UNION ALL
				   SELECT contact_id, created_at FROM form_submissions WHERE contact_id IS NOT NULL AND status IN ('added', 'updated') AND created_at >= ?2
				 ) a ON a.cid = c.id
				 JOIN json_each(?1) pa ON a.at >= json_extract(pa.value, '$.s') AND a.at < json_extract(pa.value, '$.e')
				 WHERE c.created_at >= ?2 AND a.at > c.created_at
				 GROUP BY cohort, month`
			)
			.bind(periods, windowStart),
		db.prepare(
			`SELECT MIN(t) AS start FROM (
			   SELECT MIN(recorded_at) AS t FROM events
			   UNION ALL SELECT MIN(received_at) FROM replies
			   UNION ALL SELECT MIN(created_at) FROM form_submissions
			 )`
		)
	]);
	const historyStart = ((history!.results ?? []) as { start: string | null }[])[0]?.start ?? null;
	const historyDay = historyStart ? localDayOf(parseUtc(historyStart), tz) : null;
	const historyMonth = historyDay ? historyDay.slice(0, 7) : null;
	const addedBy = new Map(
		((added!.results ?? []) as { cohort: string; added: number; subscribed: number }[]).map((r) => [r.cohort, r])
	);
	const activeBy = new Map<string, number>();
	for (const r of (active!.results ?? []) as { cohort: string; month: string; n: number }[]) activeBy.set(`${r.cohort}|${r.month}`, Number(r.n) || 0);
	const rows: CohortRow[] = [];
	for (const { key: cohort } of months) {
		const a = addedBy.get(cohort);
		const activeRow: (number | null)[] = [];
		for (let k = 0; k < COHORT_MONTHS; k++) {
			const month = addMonths(cohort, k);
			if (month > current || !historyMonth || month < historyMonth) activeRow.push(null);
			else activeRow.push(activeBy.get(`${cohort}|${month}`) ?? 0);
		}
		rows.push({ cohort, added: Number(a?.added) || 0, subscribed: Number(a?.subscribed) || 0, active: activeRow });
	}
	return { rows, historyStart, historyDay, windowStart };
}

// --- Audience growth -------------------------------------------------------------------------

export type GrowthRow = {
	period: string;
	added: number;
	lost_unsub: number;
	lost_bounce: number;
	lost_spam: number;
	lost_other: number;
	lost_total: number;
	net: number;
};

/** Every period from the local day `fromDay` to `toDay`, oldest first (labels: day, Monday or 'YYYY-MM'). */
export function growthPeriods(fromDay: string, toDay: string, bucket: HistoryBucket): string[] {
	const out: string[] = [];
	const start = Date.parse(`${fromDay}T00:00:00Z`);
	const end = Date.parse(`${toDay}T00:00:00Z`);
	for (let ms = start, guard = 0; ms <= end && guard < 4000; ms += DAY_MS, guard++) {
		const period = bucketOf(new Date(ms).toISOString().slice(0, 10), bucket);
		if (out[out.length - 1] !== period) out.push(period);
	}
	return out;
}

/**
 * #843: per day, week or month from `from` to `to` (UTC instants; periods in Settings → Timezone,
 * each with its own offset): contacts added as subscribers, people lost by cause (each once per
 * period and cause, and once in the total) and net. Contacts that still exist only (a deleted
 * contact leaves no record).
 */
export async function audienceGrowth(db: D1Database, w: { from: string; to: string }, bucket: HistoryBucket, tz: string): Promise<GrowthRow[]> {
	const from = edge(w.from);
	const to = edge(w.to);
	const periods = growthPeriods(localDayOf(parseUtc(from), tz), localDayOf(parseUtc(to), tz), bucket).map((key) => localPeriod(key, bucket, tz));
	const json = JSON.stringify(periods);
	const inPeriod = (col: string) => `JOIN json_each(?3) p ON ${col} >= json_extract(p.value, '$.s') AND ${col} < json_extract(p.value, '$.e')`;
	const [added, lost] = await db.batch([
		db
			.prepare(
				`SELECT json_extract(p.value, '$.key') AS period, COUNT(*) AS n
				 FROM contacts c ${inPeriod('c.created_at')}
				 WHERE c.created_at >= ?1 AND c.created_at <= ?2
				   AND (c.subscribed = 1
				     OR EXISTS (SELECT 1 FROM unsubscribes u WHERE u.contact_id = c.id AND u.created_at >= c.created_at)
				     OR EXISTS (SELECT 1 FROM events x WHERE x.contact_id = c.id AND x.type = 'spam')
				     OR EXISTS (SELECT 1 FROM events x WHERE x.contact_id = c.id AND x.type = 'bounce' AND ${hardBounceSql('x')}))
				 GROUP BY period`
			)
			.bind(from, to, json),
		db
			.prepare(
				`SELECT DISTINCT period, cid, cause FROM (
				   SELECT json_extract(p.value, '$.key') AS period, u.contact_id AS cid, ${UNSUBSCRIBE_CAUSE_SQL} AS cause
				   FROM unsubscribes u JOIN contacts c ON c.id = u.contact_id ${inPeriod('u.created_at')}
				   WHERE u.created_at >= ?1 AND u.created_at <= ?2
				   UNION ALL
				   SELECT json_extract(p.value, '$.key'), x.contact_id, 'bounce'
				   FROM events x JOIN contacts c ON c.id = x.contact_id ${inPeriod('x.recorded_at')}
				   WHERE x.type = 'bounce' AND ${hardBounceSql('x')} AND x.recorded_at >= ?1 AND x.recorded_at <= ?2
				   UNION ALL
				   SELECT json_extract(p.value, '$.key'), x.contact_id, 'spam'
				   FROM events x JOIN contacts c ON c.id = x.contact_id ${inPeriod('x.recorded_at')}
				   WHERE x.type = 'spam' AND x.recorded_at >= ?1 AND x.recorded_at <= ?2
				 )`
			)
			.bind(from, to, json)
	]);
	const rows = new Map<string, GrowthRow>(
		periods.map(({ key }) => [key, { period: key, added: 0, lost_unsub: 0, lost_bounce: 0, lost_spam: 0, lost_other: 0, lost_total: 0, net: 0 }])
	);
	for (const r of (added!.results ?? []) as { period: string; n: number }[]) {
		const row = rows.get(r.period);
		if (row) row.added += Number(r.n) || 0;
	}
	const people = new Map<string, Record<'unsub' | 'bounce' | 'spam' | 'other' | 'total', Set<number>>>();
	for (const r of (lost!.results ?? []) as { period: string; cid: number; cause: 'unsub' | 'bounce' | 'spam' | 'other' }[]) {
		if (!rows.has(r.period)) continue;
		let sets = people.get(r.period);
		if (!sets) people.set(r.period, (sets = { unsub: new Set(), bounce: new Set(), spam: new Set(), other: new Set(), total: new Set() }));
		sets[r.cause].add(r.cid);
		sets.total.add(r.cid);
	}
	for (const [period, sets] of people) {
		const row = rows.get(period)!;
		row.lost_unsub = sets.unsub.size;
		row.lost_bounce = sets.bounce.size;
		row.lost_spam = sets.spam.size;
		row.lost_other = sets.other.size;
		row.lost_total = sets.total.size;
	}
	const out = [...rows.values()];
	for (const row of out) row.net = row.added - row.lost_total;
	return out;
}

/**
 * #843: today's quiet share, live: subscribed contacts (the active-contact rule, pending opt-ins
 * left out) and how many of them are in the cool or cold tier now (`contact_engagement.tier`, the
 * effective tier; the Dashboard's Going cold tiers). No row = not engaged yet, not quiet.
 */
export async function quietToday(db: D1Database): Promise<{ quiet: number; subscribed: number }> {
	const row = await db
		.prepare(
			`SELECT COUNT(*) AS subscribed, COALESCE(SUM(CASE WHEN ce.tier IN ('cool', 'cold') THEN 1 ELSE 0 END), 0) AS quiet
			 FROM contacts c LEFT JOIN contact_engagement ce ON ce.contact_id = c.id
			 WHERE ${activeContactSql('c')} AND c.subscribed = 1`
		)
		.first<{ subscribed: number; quiet: number }>();
	return { quiet: Number(row?.quiet) || 0, subscribed: Number(row?.subscribed) || 0 };
}
