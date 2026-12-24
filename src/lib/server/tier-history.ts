// #854: engagement tier history. A daily record of who moved from one engagement tier to
// another (migration 0156), and the reads Audience growth and Score band changes count from.
// Rules: docs/reports.md → Engagement tier history.
//
// Write: `recordTierChanges` runs once per local day (Settings → Timezone) from the heartbeat's
// engagement job, after the backlog is drained. It compares `contact_engagement.tier` (the
// effective tier) and `contacts.subscribed` with what was remembered at the last pass
// (`engagement_tier_seen`) in set-based SQL, all in one `db.batch`, guarded on the state it read
// (compare-and-set), so a second run on the same day, or two overlapping ticks, write nothing new.
// The first pass only remembers. The pass normally runs just after local midnight, so its rows are
// dated with the day before it (the last whole day it covers). When passes were missed, the days
// between are kept as a gap: their moves all carry the last day, so no period touching a gap is
// counted.
//
// Read-only otherwise: nothing here sends, schedules, enrolls or changes a contact. Days are
// 'YYYY-MM-DD' text compared as text, so a daylight-saving change can't move a row.

import { localDayOf, tzOffsetMinutes } from '$lib/contacts-overview';
import { activeContactSql } from '$lib/server/active-audience';
import { DEFAULT_TIMEZONE, isValidTimezone } from '$lib/server/settings';
import type { HistoryBucket } from '$lib/server/reports/history';

/** app_state key: JSON {@link TierHistoryState}. */
export const TIER_HISTORY_KEY = 'engagement_tier_history';

/** Rows older than this many days before the recorded day are pruned (the tier totals' rule). */
export const TIER_HISTORY_KEEP_DAYS = 400;

/** At most this many gaps are kept; past it the oldest is dropped and the first recorded day moves after it. */
export const TIER_HISTORY_MAX_GAPS = 20;

/**
 * A pass whose local clock time is after this (seconds after 00:00, so 03:00) is late: its rows,
 * dated the day before, also hold that morning's moves, and the next pass's rows miss them. Three
 * hours leaves room for a slow backlog after the nightly full recompute without letting a real
 * outage go unnamed; a later pass stores its own day as a gap. It is the time on the clock, as the
 * reports word it ("by 3:00"), so a daylight-saving day is judged the same way as any other.
 */
export const TIER_PASS_LATE_AFTER_SECONDS = 3 * 60 * 60;

/** Why a gap's days cannot be placed: a pass ran after 3:00, days had no pass, the timezone changed. */
export type TierGapCause = 'late' | 'missed' | 'zone';

/** A gap's causes (every distinct one, when gaps merge) and the time (ISO) of its latest late pass. */
export type TierGapWhy = { causes: TierGapCause[]; lateAt?: string };

/** Days `[first, last]` (both included) whose moves cannot be placed on an exact day, and why. */
export type TierGap = [string, string, TierGapWhy];

const GAP_CAUSES: readonly TierGapCause[] = ['missed', 'late', 'zone'];

/** The local clock at `ms` in `tz`: the day, the seconds since 00:00 on the clock and 'HH:MM'. */
export function localClock(ms: number, tz: string): { day: string; seconds: number; hhmm: string } {
	const iso = new Date(ms + tzOffsetMinutes(tz, new Date(ms)) * 60_000).toISOString();
	const [h, m, sec] = iso.slice(11, 19).split(':').map(Number) as [number, number, number];
	return { day: iso.slice(0, 10), seconds: h * 3600 + m * 60 + sec, hhmm: iso.slice(11, 16) };
}

/** Whether a pass at `ms` in `tz` is late (its clock time is after 03:00). */
export function tierPassLate(ms: number, tz: string): boolean {
	return localClock(ms, tz).seconds > TIER_PASS_LATE_AFTER_SECONDS;
}

/**
 * `baseline` = the local day of the first pass (it recorded nothing); `start` = the first day whose
 * changes are fully recorded (baseline + 1, moved forward by the prune); `day` = the last day
 * recorded (the day before the last pass); `gaps` = runs of days whose moves cannot be placed on
 * an exact day (a missed pass, a late pass, a timezone change); `zone` / `passAt` = the timezone
 * and the time (ISO) of the last pass.
 */
export type TierHistoryState = { baseline: string; start: string; day: string; gaps: TierGap[]; zone?: string; passAt?: string };

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A calendar date ('YYYY-MM-DD') plus `days`. */
export function addDays(day: string, days: number): string {
	const [y, m, d] = day.split('-').map(Number) as [number, number, number];
	return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** The stored state, or null when the record has not started (or the value is unreadable). */
export function parseTierHistoryState(raw: string | null | undefined): TierHistoryState | null {
	if (!raw) return null;
	try {
		const v = JSON.parse(raw) as Partial<Record<keyof TierHistoryState, unknown>>;
		if (typeof v.baseline !== 'string' || typeof v.start !== 'string' || typeof v.day !== 'string') return null;
		if (!DAY_RE.test(v.baseline) || !DAY_RE.test(v.start) || !DAY_RE.test(v.day)) return null;
		const gaps: TierGap[] = [];
		if (v.gaps !== undefined) {
			if (!Array.isArray(v.gaps)) return null;
			for (const g of v.gaps) {
				if (!Array.isArray(g) || g.length < 2 || g.length > 3 || typeof g[0] !== 'string' || typeof g[1] !== 'string') return null;
				if (!DAY_RE.test(g[0]) || !DAY_RE.test(g[1])) return null;
				const why = (g[2] ?? {}) as Partial<TierGapWhy>;
				const causes = Array.isArray(why.causes) ? GAP_CAUSES.filter((c) => (why.causes as unknown[]).includes(c)) : [];
				gaps.push([g[0], g[1], typeof why.lateAt === 'string' && why.lateAt ? { causes, lateAt: why.lateAt } : { causes }]);
			}
		}
		const out: TierHistoryState = { baseline: v.baseline, start: v.start, day: v.day, gaps };
		if (typeof v.zone === 'string' && v.zone) out.zone = v.zone;
		if (typeof v.passAt === 'string' && v.passAt) out.passAt = v.passAt;
		return out;
	} catch {
		return null;
	}
}

/**
 * Settings → Timezone for the pass: the setting, or the default when it is not set (or not a valid
 * zone, as `getTimezone` reads it), or null when the read itself failed.
 */
async function passZone(db: D1Database): Promise<string | null> {
	try {
		const row = await db.prepare(`SELECT value FROM app_state WHERE key = 'timezone'`).first<{ value: string | null }>();
		const tz = row?.value?.trim();
		return tz && isValidTimezone(tz) ? tz : DEFAULT_TIMEZONE;
	} catch (err) {
		console.error('tier history: timezone setting could not be read, pass skipped', err);
		return null;
	}
}

async function rawState(db: D1Database): Promise<string | null> {
	const row = await db.prepare(`SELECT value FROM app_state WHERE key = ?`).bind(TIER_HISTORY_KEY).first<{ value: string | null }>();
	return row?.value ?? null;
}

export async function tierHistoryState(db: D1Database): Promise<TierHistoryState | null> {
	return parseTierHistoryState(await rawState(db));
}

export type TierHistoryRun = {
	/** The day this pass dates its rows with: the local day before the pass ('' when skipped). */
	day: string;
	/** The timezone setting could not be read: nothing was recorded, a later tick tries again. */
	skipped?: 'zone_unread';
	/** False when this day was already recorded (or another tick won the race). */
	ran: boolean;
	/** The first pass: only remembered every tier, recorded no change. */
	first: boolean;
	/** Change rows written. */
	changes: number;
};

/** How the pass ran: late (after 03:00 on the clock), in which zone, and when (ISO). */
export type TierPassInfo = { late?: boolean; zone?: string; passAt?: string };

/**
 * The state after a pass that records `day`, from the state before (null = the first pass, on
 * local day `passDay`): a new gap when moves cannot be placed on an exact day, then the prune and
 * the gap bound, both of which only ever move the first recorded day forward.
 */
export function nextTierHistoryState(state: TierHistoryState | null, day: string, passDay: string, info: TierPassInfo = {}): TierHistoryState {
	const cutoff = addDays(day, -TIER_HISTORY_KEEP_DAYS);
	let start = state ? state.start : addDays(passDay, 1);
	let gaps: TierGap[] = state ? state.gaps.map((g) => [g[0], g[1], { ...g[2], causes: [...g[2].causes] }] as TierGap) : [];
	if (state) {
		const firstOpen = addDays(state.day, 1);
		const causes: TierGapCause[] = [];
		let to: string | null = null;
		// Days after the last recorded one and before this one had no pass of their own: their moves
		// are in this pass's rows, dated `day`, so `day` belongs to the gap too.
		if (day > firstOpen) {
			causes.push('missed');
			to = day;
		}
		// A late pass's rows also hold this morning's moves, and the next pass's rows (dated today)
		// miss them; after a timezone change the days no longer line up. Either way the gap runs
		// through the pass's own day.
		const zoneChanged = !!state.zone && !!info.zone && state.zone !== info.zone;
		if (info.late) causes.push('late');
		if (zoneChanged) causes.push('zone');
		if (info.late || zoneChanged) to = passDay;
		if (to) {
			const why: TierGapWhy = info.late && info.passAt ? { causes, lateAt: info.passAt } : { causes };
			const last = gaps[gaps.length - 1];
			if (last && last[1] >= addDays(firstOpen, -1)) {
				if (firstOpen < last[0]) last[0] = firstOpen;
				if (to > last[1]) last[1] = to;
				last[2] = {
					causes: GAP_CAUSES.filter((c) => last[2].causes.includes(c) || causes.includes(c)),
					...(why.lateAt ? { lateAt: why.lateAt } : last[2].lateAt ? { lateAt: last[2].lateAt } : {})
				};
			} else gaps.push([firstOpen, to, why]);
		}
	}
	if (start < cutoff) start = cutoff;
	while (gaps.length > TIER_HISTORY_MAX_GAPS) {
		const dropped = gaps.shift()!;
		const after = addDays(dropped[1], 1);
		if (after > start) start = after;
	}
	gaps = gaps.filter((g) => g[1] >= start);
	const out: TierHistoryState = { baseline: state?.baseline ?? passDay, start, day, gaps };
	if (info.zone) out.zone = info.zone;
	if (info.passAt) out.passAt = info.passAt;
	return out;
}

/**
 * #854: the daily tier pass. Once per local day: write one `engagement_tier_changes` row per
 * contact whose tier differs from the one remembered at the last pass (dated the day before the
 * pass), remember every tier and subscription now, prune rows older than
 * {@link TIER_HISTORY_KEEP_DAYS} days and move the state on. Every statement of the batch only runs
 * while the state still holds the value read (`IS ?`), so a racing tick that got there first
 * leaves this one with nothing to do.
 */
export async function recordTierChanges(db: D1Database, now: Date = new Date(), tz?: string): Promise<TierHistoryRun> {
	const zone = tz ?? (await passZone(db));
	// A failed read is not "not set": recording with the default zone would store a false timezone
	// change (and a second one when the read works again). Skip; a later tick runs the pass.
	if (zone === null) return { day: '', ran: false, first: false, changes: 0, skipped: 'zone_unread' };
	const passDay = localDayOf(now.getTime(), zone);
	const day = addDays(passDay, -1);
	const raw = await rawState(db);
	const state = parseTierHistoryState(raw);
	if (state && day <= state.day) return { day, ran: false, first: false, changes: 0 };
	const first = !state;
	const late = tierPassLate(now.getTime(), zone);
	const next = nextTierHistoryState(state, day, passDay, { late, zone, passAt: now.toISOString() });
	const cutoff = addDays(day, -TIER_HISTORY_KEEP_DAYS);
	// The compare-and-set guard: the state row still holds what this pass read (NULL = no row).
	const guard = `(SELECT value FROM app_state WHERE key = ?2) IS ?3`;
	const subscribedNow = `(CASE WHEN c.subscribed = 1 THEN 1 ELSE 0 END)`;
	// A row still marked for recompute holds a tier from before its latest change, so its new
	// subscription is not taken yet (a resubscribe would otherwise sit next to the old cold tier and
	// make the next day's move look like Came back): the remembered value stays until it is computed.
	const subscribedSeen = `(CASE WHEN ce.dirty = 1 THEN COALESCE((SELECT s2.subscribed FROM engagement_tier_seen s2 WHERE s2.contact_id = ce.contact_id), ${subscribedNow}) ELSE ${subscribedNow} END)`;
	const statements: D1PreparedStatement[] = [];
	if (!first) {
		statements.push(
			db
				.prepare(
					`INSERT OR IGNORE INTO engagement_tier_changes (contact_id, day, from_tier, to_tier, from_subscribed, to_subscribed)
					 SELECT ce.contact_id, ?1, s.tier, ce.tier, s.subscribed, (CASE WHEN ce.dirty = 1 THEN s.subscribed ELSE ${subscribedNow} END)
					 FROM contact_engagement ce
					 JOIN engagement_tier_seen s ON s.contact_id = ce.contact_id
					 JOIN contacts c ON c.id = ce.contact_id
					 WHERE ce.tier IS NOT NULL AND ce.tier IS NOT s.tier AND ${guard}`
				)
				.bind(day, TIER_HISTORY_KEY, raw)
		);
	}
	statements.push(
		db
			.prepare(
				`INSERT INTO engagement_tier_seen (contact_id, tier, subscribed)
				 SELECT ce.contact_id, ce.tier, ${subscribedSeen}
				 FROM contact_engagement ce JOIN contacts c ON c.id = ce.contact_id
				 WHERE ce.tier IS NOT NULL AND ?1 IS NOT NULL AND ${guard}
				 ON CONFLICT(contact_id) DO UPDATE SET tier = excluded.tier, subscribed = excluded.subscribed
				 WHERE engagement_tier_seen.tier IS NOT excluded.tier OR engagement_tier_seen.subscribed IS NOT excluded.subscribed`
			)
			.bind(day, TIER_HISTORY_KEY, raw),
		db.prepare(`DELETE FROM engagement_tier_changes WHERE day < ?1 AND ${guard}`).bind(cutoff, TIER_HISTORY_KEY, raw),
		db
			.prepare(
				`INSERT INTO app_state (key, value, updated_at)
				 SELECT ?2, ?1, datetime('now') WHERE ${guard}
				 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
			)
			.bind(JSON.stringify(next), TIER_HISTORY_KEY, raw)
	);
	const results = await db.batch(statements);
	const wrote = Number(results[results.length - 1]?.meta?.changes ?? 0) > 0;
	if (!wrote) return { day, ran: false, first: false, changes: 0 };
	return { day, ran: true, first, changes: first ? 0 : Number(results[0]?.meta?.changes ?? 0) };
}

// --- reads ----------------------------------------------------------------------------------

/** The local days a period labelled `key` covers: start included, `end` excluded. */
export function periodDays(key: string, bucket: HistoryBucket): { start: string; end: string } {
	if (bucket === 'month') {
		const [y, m] = key.split('-').map(Number) as [number, number];
		return { start: `${key}-01`, end: new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10) };
	}
	return { start: key, end: addDays(key, bucket === 'week' ? 7 : 1) };
}

/**
 * Why a period has no tier figures: the record had not started, the period starts before the first
 * recorded day or touches a gap ({@link tierPeriodBlank}), or none of its days is recorded yet
 * (`not_recorded_yet`: it starts today, or after the last recorded day), so there is nothing to
 * count so far.
 */
export type TierBlankReason = 'not_started' | 'before_start' | 'gap' | 'not_recorded_yet';

/**
 * Whether the counted days `[first, last]` (both included) can be counted, and if not why: they
 * start on or after the first recorded day and none is in a gap. Days after the last recorded
 * day are not a reason: the count runs through it ({@link tierPeriods}).
 */
export function tierPeriodBlank(first: string, last: string, state: TierHistoryState | null): TierBlankReason | null {
	if (!state) return 'not_started';
	if (first < state.start) return 'before_start';
	if (state.gaps.some(([g0, g1]) => g0 <= last && g1 >= first)) return 'gap';
	return null;
}

/** {@link tierPeriodBlank} as a yes / no. */
export function tierPeriodAvailable(first: string, last: string, state: TierHistoryState | null): boolean {
	return tierPeriodBlank(first, last, state) === null;
}

export type TierPeriodCounts = {
	went_quiet: number;
	came_back: number;
	moves: number;
	contacts: number;
	moved_up: number;
	moved_down: number;
};

/** A counted period: its label and the local days counted, start included, end excluded. */
export type TierPeriod = { key: string; s: string; e: string };

/** A report window (UTC instants) as local days, both included. */
export type TierSpan = { fromDay: string; toDay: string };

/** A stored UTC time ('YYYY-MM-DD HH:MM:SS', ISO, or a bare date = its midnight) as ms. */
function utcMs(value: string): number {
	const s = value.length === 10 ? `${value}T00:00:00` : value.includes('T') ? value : value.replace(' ', 'T');
	return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);
}

/** The report window `w` (UTC instants) as a {@link TierSpan} in `tz`. */
export function windowSpan(w: { from: string; to: string }, tz: string): TierSpan {
	return { fromDay: localDayOf(utcMs(w.from), tz), toDay: localDayOf(utcMs(w.to), tz) };
}

/** How a move is dated, in the notices and column definitions. */
export const TIER_DATING =
	'A move is dated by the day the nightly pass recorded it: the day it happened, except a move in the hours after midnight before the pass ran (by 3:00), which carries the day before. Days the pass could not place are named as gaps.';

/** One period of a report, as the tier figures count it. */
export type TierPeriodPlan = {
	/** The days queried: `s` = the first day inside the window, `e` = the day after the last one counted. */
	period: TierPeriod;
	/** Why it is blank; null = it has numbers. */
	blank: TierBlankReason | null;
	/** The last day inside the window (`period.e` stops earlier when the record does). */
	lastDay: string;
	/** The window starts after the period does, or ends before it does: a part period. */
	cutStart: boolean;
	cutEnd: boolean;
	/** Days inside the window are after the last recorded day: a count so far, through `state.day`. */
	soFar: boolean;
};

/**
 * The periods labelled `keys`, clipped to the window's local days (a period the window cuts part
 * way through a day counts that whole local day) and to the last recorded day (a period still in
 * progress counts so far), each with why it is blank (null = it has numbers).
 */
export function tierPeriods(keys: string[], bucket: HistoryBucket, span: TierSpan, state: TierHistoryState | null): TierPeriodPlan[] {
	return keys.map((key) => {
		const days = periodDays(key, bucket);
		const periodLast = addDays(days.end, -1);
		const s = days.start > span.fromDay ? days.start : span.fromDay;
		const lastDay = periodLast < span.toDay ? periodLast : span.toDay;
		const counted = state && state.day < lastDay ? state.day : lastDay;
		const e = counted < s ? s : addDays(counted, 1);
		return {
			period: { key, s, e },
			blank: tierPeriodBlank(s, counted < s ? s : counted, state) ?? (counted < s ? 'not_recorded_yet' : null),
			lastDay,
			cutStart: days.start < span.fromDay,
			cutEnd: periodLast > span.toDay,
			soFar: !!state && lastDay > state.day
		};
	});
}

/** The tier figures of the periods `keys` for the report window `w`. */
export type TierWindowCounts = {
	/** Per period: counts, or null (blank). */
	counts: Map<string, TierPeriodCounts | null>;
	plans: TierPeriodPlan[];
	span: TierSpan;
	/** The local day of `now`. */
	today: string;
};

/**
 * The counts of the periods labelled `keys` for the report window `w` (UTC instants), in `tz`
 * ({@link tierPeriods}). Only periods with numbers are queried.
 */
export async function tierCountsForWindow(
	db: D1Database,
	keys: string[],
	bucket: HistoryBucket,
	w: { from: string; to: string },
	now: Date,
	tz: string,
	state: TierHistoryState | null,
	/** The last local day this window may count (the previous window of a comparison stops before the current one starts). */
	toDayMax?: string
): Promise<TierWindowCounts> {
	const span = windowSpan(w, tz);
	if (toDayMax && span.toDay > toDayMax) span.toDay = toDayMax;
	const plans = tierPeriods(keys, bucket, span, state);
	const counts = await tierPeriodCounts(
		db,
		plans.filter((p) => p.blank === null).map((p) => p.period)
	);
	const out = new Map<string, TierPeriodCounts | null>();
	for (const { period, blank } of plans) out.set(period.key, blank === null ? (counts.get(period.key) ?? null) : null);
	return { counts: out, plans, span, today: localDayOf(now.getTime(), tz) };
}

/**
 * The periods that are over before today and counted, but only through an earlier day (the daily
 * pass fell behind): a comparison would not be like for like. A period that includes today is
 * already marked partial by the comparison.
 */
export function tierShortPeriods(plans: TierPeriodPlan[], today: string): string[] {
	return plans.filter((p) => p.blank === null && p.soFar && p.lastDay < today).map((p) => p.period.key);
}

/**
 * The report notices: where the record starts (and when a range of this length is counted in
 * full), how far a period still in progress is counted, and the gaps that touch the window.
 * `columns` starts a sentence, `inSentence` is the same words inside one.
 */
export function tierHistoryNotices(state: TierHistoryState, columns: string, c: TierWindowCounts, inSentence: string = columns): string[] {
	const f = tierFacts(state, c);
	const out = [
		`${columns} are read from the daily tier record, whose first recorded day is ${state.start}: a period that starts before it shows them blank, never a partial count. ${TIER_DATING}`
	];
	if (f.fullFrom) {
		out.push(`This range starts before ${state.start}, so its earlier periods are blank. A range of this length has ${inSentence} in every period from ${f.fullFrom}.`);
	}
	if (f.soFar) {
		out.push(
			f.soFar.behind
				? `${columns} are counted through ${state.day}: the daily tier pass has not recorded the days since, so a period with a later day shows a count so far.`
				: `${columns} are counted through ${state.day}; today is added after tonight's pass.`
		);
	}
	if (f.notRecordedYet) {
		out.push(`A period with no day recorded yet (one that starts today, or after ${state.day}) shows ${inSentence} blank until the next nightly pass records it.`);
	}
	for (const gap of f.gaps) {
		const because = gap.because ? ` because ${gap.because}` : '';
		out.push(`Moves ${gap.days} cannot be placed on an exact day${because}, so a period that includes any of those days shows ${inSentence} blank.`);
	}
	if (f.late) {
		out.push(
			`The last nightly pass ran at ${f.late.hhmm} on ${f.late.day}, more than 3 hours after midnight: the engagement recompute is finishing late, so the days it covers show ${inSentence} blank, and so will later days until a pass runs by 3:00.`
		);
	}
	return out;
}

/**
 * #849: the same facts as {@link tierHistoryNotices}, sorted for the page: `status` = one short
 * sentence each, for the box above the table (the first recorded day and when a range of this length
 * is complete, counted through, no day recorded yet, each gap and why, a late last pass); `method` =
 * how the figures are counted (the blank rule and the dating rule), for How these are calculated.
 */
export function tierHistoryLayout(
	state: TierHistoryState,
	columns: string,
	c: TierWindowCounts,
	inSentence: string = columns
): { status: string[]; method: string[] } {
	const f = tierFacts(state, c);
	const status = [
		f.fullFrom
			? `The daily tier record starts on ${state.start}: earlier periods show ${inSentence} blank, and a range of this length is complete from ${f.fullFrom}.`
			: `The daily tier record starts on ${state.start}.`
	];
	if (f.soFar) {
		status.push(
			f.soFar.behind
				? `${columns} are counted through ${state.day}: the daily tier pass is behind, so a period with a later day shows a count so far.`
				: `${columns} are counted through ${state.day}; today is added after tonight's pass.`
		);
	}
	if (f.notRecordedYet) status.push(`A period with no day recorded yet (from today, or after ${state.day}) shows ${inSentence} blank until the next nightly pass.`);
	for (const gap of f.gaps) {
		status.push(`Moves ${gap.days} have no exact day${gap.because ? ` because ${gap.because}` : ''}, so periods with those days show ${inSentence} blank.`);
	}
	if (f.late) {
		status.push(
			`The last nightly pass ran late (${f.late.hhmm} on ${f.late.day}, after 3:00) as the engagement recompute is finishing late, so the days it covers show ${inSentence} blank, as will later days until a pass runs by 3:00.`
		);
	}
	return {
		status,
		method: [
			`${columns} are read from the daily tier record: a period that starts before its first recorded day, includes a day in a named gap, or has no day recorded yet shows them blank, never a partial count.`,
			TIER_DATING
		]
	};
}

/** What the tier notices state, in one place for both wordings. */
type TierFacts = {
	/** The range starts before the record: the day from which a range of this length is complete. */
	fullFrom: string | null;
	/** A period with numbers is counted only through `state.day`; `behind` = days before yesterday are missing. */
	soFar: { behind: boolean } | null;
	notRecordedYet: boolean;
	/** The gaps that touch the window: their days ('on d' / 'from a to b') and why, in words. */
	gaps: { days: string; because: string }[];
	/** The last pass ran late and the newest days are in its gap. */
	late: { hhmm: string; day: string } | null;
};

function tierFacts(state: TierHistoryState, c: TierWindowCounts): TierFacts {
	let fullFrom: string | null = null;
	if (c.plans.some((p) => p.blank === 'before_start')) {
		const length = Math.round((Date.parse(`${c.today}T00:00:00Z`) - Date.parse(`${c.span.fromDay}T00:00:00Z`)) / 86_400_000);
		fullFrom = addDays(state.start, length);
	}
	const soFar = c.plans.some((p) => p.blank === null && p.soFar) ? { behind: state.day < addDays(c.today, -1) } : null;
	const zone = state.zone ?? DEFAULT_TIMEZONE;
	const gaps: TierFacts['gaps'] = [];
	for (const [g0, g1, why] of state.gaps) {
		if (g1 < c.span.fromDay || g0 > c.span.toDay) continue;
		gaps.push({ days: g0 === g1 ? `on ${g0}` : `from ${g0} to ${g1}`, because: listText(why.causes.map((cause) => gapCauseText(cause, why, zone))) });
	}
	// The last pass ran late: say why the newest days are blank and what ends it.
	let late: TierFacts['late'] = null;
	if (state.passAt) {
		const at = localClock(Date.parse(state.passAt), zone);
		if (at.seconds > TIER_PASS_LATE_AFTER_SECONDS && state.gaps.some(([g0, g1]) => g0 <= at.day && g1 >= at.day)) late = { hhmm: at.hhmm, day: at.day };
	}
	return { fullFrom, soFar, notRecordedYet: c.plans.some((p) => p.blank === 'not_recorded_yet'), gaps, late };
}

/** A gap cause in plain words, for the notice. */
function gapCauseText(cause: TierGapCause, why: TierGapWhy, zone: string): string {
	if (cause === 'missed') return 'the nightly pass did not run';
	if (cause === 'zone') return 'the timezone was changed';
	if (!why.lateAt) return 'a pass ran after 3:00';
	const at = localClock(Date.parse(why.lateAt), zone);
	return `a pass ran after 3:00 (at ${at.hhmm} on ${at.day})`;
}

/** 'a', 'a and b', 'a, b and c'. */
function listText(items: string[]): string {
	return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

const QUIET = `('cool', 'cold')`;
const ENGAGED = `('hot', 'warm')`;

function rank(col: string): string {
	return `(CASE ${col} WHEN 'hot' THEN 3 WHEN 'warm' THEN 2 WHEN 'cool' THEN 1 WHEN 'cold' THEN 0 END)`;
}

/** A change row whose two ends were both subscribed (an unsubscribe or resubscribe is left out). */
const BOTH_SUBSCRIBED = `t.from_subscribed = 1 AND t.to_subscribed = 1`;

/**
 * Per period (only the ones passed; pass the available ones): Went quiet and Came back, the net
 * move of each contact still subscribed today and not archived (the tier and subscription before
 * the first change of the period, and after its last one; either end unsubscribed counts in
 * neither); and Moves, Contacts, Moved up / down over the change rows whose two ends were
 * subscribed, every contact that still exists (a deleted contact's rows are gone with it). One
 * JSON bind of the periods.
 */
export async function tierPeriodCounts(db: D1Database, periods: TierPeriod[]): Promise<Map<string, TierPeriodCounts>> {
	const out = new Map<string, TierPeriodCounts>();
	for (const p of periods) out.set(p.key, { went_quiet: 0, came_back: 0, moves: 0, contacts: 0, moved_up: 0, moved_down: 0 });
	if (!periods.length) return out;
	const json = JSON.stringify(periods);
	const join = `JOIN json_each(?1) p ON t.day >= json_extract(p.value, '$.s') AND t.day < json_extract(p.value, '$.e')`;
	const [quiet, moves] = await db.batch([
		db
			.prepare(
				`WITH ch AS (
				   SELECT json_extract(p.value, '$.key') AS period, t.contact_id AS cid, t.day AS day,
				          t.from_tier AS f, t.to_tier AS l, t.from_subscribed AS fs, t.to_subscribed AS ls
				   FROM engagement_tier_changes t ${join}
				   JOIN contacts c ON c.id = t.contact_id
				   WHERE ${activeContactSql('c')} AND c.subscribed = 1
				 ),
				 ends AS (
				   SELECT DISTINCT period, cid,
				          FIRST_VALUE(f) OVER (PARTITION BY period, cid ORDER BY day ASC) AS first_from,
				          FIRST_VALUE(fs) OVER (PARTITION BY period, cid ORDER BY day ASC) AS first_sub,
				          FIRST_VALUE(l) OVER (PARTITION BY period, cid ORDER BY day DESC) AS last_to,
				          FIRST_VALUE(ls) OVER (PARTITION BY period, cid ORDER BY day DESC) AS last_sub
				   FROM ch
				 )
				 SELECT period,
				        SUM(CASE WHEN first_sub = 1 AND last_sub = 1 AND first_from IN ${ENGAGED} AND last_to IN ${QUIET} THEN 1 ELSE 0 END) AS went_quiet,
				        SUM(CASE WHEN first_sub = 1 AND last_sub = 1 AND first_from IN ${QUIET} AND last_to IN ${ENGAGED} THEN 1 ELSE 0 END) AS came_back
				 FROM ends GROUP BY period`
			)
			.bind(json),
		db
			.prepare(
				`SELECT json_extract(p.value, '$.key') AS period, COUNT(*) AS moves, COUNT(DISTINCT t.contact_id) AS contacts,
				        SUM(CASE WHEN ${rank('t.to_tier')} > ${rank('t.from_tier')} THEN 1 ELSE 0 END) AS moved_up,
				        SUM(CASE WHEN ${rank('t.to_tier')} < ${rank('t.from_tier')} THEN 1 ELSE 0 END) AS moved_down
				 FROM engagement_tier_changes t ${join}
				 WHERE ${BOTH_SUBSCRIBED}
				 GROUP BY period`
			)
			.bind(json)
	]);
	for (const r of (quiet!.results ?? []) as { period: string; went_quiet: number; came_back: number }[]) {
		const row = out.get(r.period);
		if (!row) continue;
		row.went_quiet = Number(r.went_quiet) || 0;
		row.came_back = Number(r.came_back) || 0;
	}
	for (const r of (moves!.results ?? []) as { period: string; moves: number; contacts: number; moved_up: number; moved_down: number }[]) {
		const row = out.get(r.period);
		if (!row) continue;
		row.moves = Number(r.moves) || 0;
		row.contacts = Number(r.contacts) || 0;
		row.moved_up = Number(r.moved_up) || 0;
		row.moved_down = Number(r.moved_down) || 0;
	}
	return out;
}

/** Moves from each tier to each other over the periods passed, most first (both ends subscribed). */
export async function tierMovesByPair(db: D1Database, periods: TierPeriod[]): Promise<{ from_tier: string; to_tier: string; moves: number }[]> {
	if (!periods.length) return [];
	const res = await db
		.prepare(
			`SELECT t.from_tier AS from_tier, t.to_tier AS to_tier, COUNT(*) AS moves
			 FROM engagement_tier_changes t
			 JOIN json_each(?1) p ON t.day >= json_extract(p.value, '$.s') AND t.day < json_extract(p.value, '$.e')
			 WHERE ${BOTH_SUBSCRIBED}
			 GROUP BY t.from_tier, t.to_tier
			 ORDER BY moves DESC, t.from_tier, t.to_tier`
		)
		.bind(JSON.stringify(periods))
		.all<{ from_tier: string; to_tier: string; moves: number }>();
	return (res.results ?? []).map((r) => ({ from_tier: r.from_tier, to_tier: r.to_tier, moves: Number(r.moves) || 0 }));
}
