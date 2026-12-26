// Pipeline (#206) — universal vocabulary + view math, safe on client and server.

export type StageKind = 'open' | 'won' | 'lost';
export const STAGE_KINDS: StageKind[] = ['open', 'won', 'lost'];

/** Stage colours are keys into existing tokens (status + viz ramp) — no new colours. The
 *  colour is a dot/pill accent only; card text stays in text tokens. */
export const STAGE_COLORS = ['muted', 'accent', 'viz-1', 'viz-2', 'viz-3', 'success', 'warn', 'danger'] as const;
export type StageColor = (typeof STAGE_COLORS)[number];

export function isStageColor(v: unknown): v is StageColor {
	return typeof v === 'string' && (STAGE_COLORS as readonly string[]).includes(v);
}

/** CSS colour for a stage's dot/pill. Unknown/NULL → muted. */
export function stageColorVar(color: string | null | undefined): string {
	return `var(--${isStageColor(color) ? color : 'muted'})`;
}

/** List/kanban choice, remembered in a cookie (like #200's status filter). */
export const VIEW_COOKIE = 'pipeline_view';
export type PipelineView = 'kanban' | 'list';
export function parseView(v: string | null | undefined): PipelineView | null {
	return v === 'kanban' || v === 'list' ? v : null;
}

export function formatValue(v: number | null | undefined): string {
	if (v == null) return '—';
	return '$' + v.toLocaleString('en-US');
}

/** #775: an open deal in its stage longer than this many days counts as stalled (Sales Dashboard). */
export const STALLED_DAYS = 30;

// ---- #788: deal fields + stage settings (docs/pipeline.md) ----

/** Longest next step / lost reason, in characters. */
export const DEAL_TEXT_MAX = 200;
/** Stage "Stale after N days" range (NULL = STALLED_DAYS). */
export const STALE_DAYS_MIN = 1;
export const STALE_DAYS_MAX = 365;

/** The lost-reason picker's presets (all optional, plus free text). */
export const LOST_REASONS = ['Price', 'Timing', 'Chose a competitor', 'No response', 'Not a fit', 'Other'] as const;

/** A real calendar date 'YYYY-MM-DD' (2026-02-30 is not). */
export function isCalendarDate(v: unknown): v is string {
	if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
	const [y, m, d] = v.split('-').map(Number) as [number, number, number];
	const t = new Date(Date.UTC(y, m - 1, d));
	return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

/** The stored lost reason from the picker: "Price: went with a cheaper plan", "Price", the free
 *  text alone, or null when both are empty. Unknown presets are dropped. */
export function lostReasonText(preset: unknown, detail: unknown): string | null {
	const p = (LOST_REASONS as readonly string[]).includes(String(preset ?? '')) ? String(preset) : '';
	const d = String(detail ?? '').trim();
	const s = p && d ? `${p}: ${d}` : p || d;
	return s || null;
}

/** #834: the group a stored lost reason counts under in the Lost reasons report. */
export const NO_LOST_REASON = 'No reason given';
export const WRITTEN_LOST_REASON = 'Written in';

/** #834: a stored lost reason's group: its picker reason ("Price: went cheaper" → Price), a reason
 *  typed without one → Written in, none → No reason given. */
export function lostReasonGroup(reason: string | null | undefined): string {
	const s = String(reason ?? '').trim();
	if (!s) return NO_LOST_REASON;
	for (const preset of LOST_REASONS) {
		if (s === preset || s.startsWith(`${preset}: `)) return preset;
	}
	return WRITTEN_LOST_REASON;
}

/** The probability a stage counts with: won 100, lost 0, open = its own (null = none). */
export function effectiveProbability(kind: StageKind | string, probability: number | null | undefined): number | null {
	if (kind === 'won') return 100;
	if (kind === 'lost') return 0;
	return probability ?? null;
}

/** #782: what the Sales Dashboard's "Pipeline by stage" bars measure: the stage's open value, or
 *  its deal count when every value is 0 (nothing has a value yet). */
export type StageBarBasis = 'value' | 'count';

/** Bar widths (0 to 100, relative to the largest stage) for "Pipeline by stage": by value unless
 *  every stage's total is 0, then by count. Same order as `stages`. */
export function stageBars(stages: { count: number; total: number }[]): { basis: StageBarBasis; widths: number[] } {
	const basis: StageBarBasis = stages.some((s) => (s.total ?? 0) > 0) ? 'value' : 'count';
	const pick = (s: { count: number; total: number }) => Math.max(0, (basis === 'value' ? s.total : s.count) ?? 0);
	const max = Math.max(0, ...stages.map(pick));
	return { basis, widths: stages.map((s) => (max > 0 ? (pick(s) / max) * 100 : 0)) };
}

/** Whole days between a UTC 'YYYY-MM-DD HH:MM:SS' timestamp and now (never negative). */
export function daysSince(ts: string | null | undefined, now: Date = new Date()): number {
	if (!ts) return 0;
	const t = new Date(ts.replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(ts) ? '' : 'Z')).getTime();
	if (Number.isNaN(t)) return 0;
	return Math.max(0, Math.floor((now.getTime() - t) / 86_400_000));
}

/** #789: after this many days without an email either way, a card says "No contact in Nd". */
export const NO_CONTACT_DAYS = 14;

/** #789: which way the newest email went: `in` = they wrote (a reply or a Gmail message from
 *  them), `out` = we wrote (an accepted send or a Gmail message from us). */
export type ContactDirection = 'in' | 'out';

/**
 * #789: a card's last-contact line. "Replied 2d ago" / "Emailed 5d ago" ("today" under a day),
 * "No contact in 21d" once the newest email is more than NO_CONTACT_DAYS days old, and
 * "No contact yet" when there is none.
 */
export function lastContactText(at: string | null | undefined, dir: ContactDirection | null | undefined, now: Date = new Date()): string {
	if (!at) return 'No contact yet';
	const d = daysSince(at, now);
	if (d > NO_CONTACT_DAYS) return `No contact in ${d}d`;
	const ago = d === 0 ? 'today' : `${d}d ago`;
	return dir === 'in' ? `Replied ${ago}` : `Emailed ${ago}`;
}

// ---- #790: forecast, next steps due, age markers (docs/pipeline.md → Forecast and next steps) ----

/** The calendar dates a forecast / next-steps read compares against, all 'YYYY-MM-DD' in the
 *  display timezone (Settings → Timezone). Weeks run Monday to Sunday. */
export type DealDates = {
	today: string;
	month_start: string;
	month_end: string;
	next_month_start: string;
	next_month_end: string;
	/** The Sunday ending this week (today when today is a Sunday). */
	week_end: string;
};

function ymd(y: number, m: number, d: number): string {
	const t = new Date(Date.UTC(y, m - 1, d));
	return t.toISOString().slice(0, 10);
}

/** The DealDates of a calendar day `today` ('YYYY-MM-DD'). Pure date maths, no clock. */
export function dealDatesFor(today: string): DealDates {
	const [y, m, d] = today.split('-').map(Number) as [number, number, number];
	const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = Sunday
	return {
		today: ymd(y, m, d),
		month_start: ymd(y, m, 1),
		month_end: ymd(y, m + 1, 0),
		next_month_start: ymd(y, m + 1, 1),
		next_month_end: ymd(y, m + 2, 0),
		week_end: ymd(y, m, d + (weekday === 0 ? 0 : 7 - weekday))
	};
}

/** A card's age in its stage against the stage's limit: `ok` (neutral), `near` (from 75 % of the
 *  limit) or `past` (more than the limit: the stalled test, `stalledCardSql`). */
export type AgeLevel = 'ok' | 'near' | 'past';
/** From this share of the limit a card is `near`. */
export const AGE_NEAR_SHARE = 0.75;

/** Age marker of a card that entered its stage at `enteredAt` (UTC 'YYYY-MM-DD HH:MM:SS'), in a
 *  stage whose limit is `limitDays` (`stale_days`, else STALLED_DAYS), at `now`. `days` is whole
 *  days in stage; `text` says it in words ("12d", "23d, near limit", "40d, past limit"). */
export function ageMarker(
	enteredAt: string | null | undefined,
	limitDays: number | null | undefined,
	now: Date
): { days: number; level: AgeLevel; text: string } {
	const days = daysSince(enteredAt, now);
	const limit = Math.max(1, Math.floor(Number(limitDays) || STALLED_DAYS));
	const t = enteredAt ? new Date(enteredAt.replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(enteredAt) ? '' : 'Z')).getTime() : NaN;
	const elapsed = Number.isNaN(t) ? 0 : now.getTime() - t;
	const level: AgeLevel = elapsed > limit * 86_400_000 ? 'past' : elapsed >= AGE_NEAR_SHARE * limit * 86_400_000 ? 'near' : 'ok';
	return { days, level, text: level === 'past' ? `${days}d, past limit` : level === 'near' ? `${days}d, near limit` : `${days}d` };
}

/** Where a next step's due date stands against today: before today, today, or later. Only a
 *  card in an open stage can be overdue or due today (like Next steps due and the
 *  `next_step_overdue` rule); on a won or lost card the date is just shown, `closed`. */
export function dueStatus(
	due: string | null | undefined,
	today: string,
	kind: StageKind | string = 'open'
): 'overdue' | 'today' | 'later' | 'closed' | null {
	if (!due) return null;
	if (kind !== 'open') return 'closed';
	return due < today ? 'overdue' : due === today ? 'today' : 'later';
}

/** #790: an open column's weighted value (the cards' own `weighted`, summed) and how many cards
 *  have none (no value, or the stage has no probability). Active contacts only: an archived
 *  contact's card stays on the board but counts in neither number, as in the forecast strip and
 *  the Dashboard. The board's loader and the page (after a drag) both use this. */
export function columnWeighted(
	cards: readonly { weighted: number | null; archived?: number | boolean | null }[]
): { weighted: number; excluded: number } {
	let weighted = 0;
	let excluded = 0;
	for (const c of cards) {
		if (c.archived) continue;
		if (c.weighted == null) excluded++;
		else weighted += c.weighted;
	}
	return { weighted, excluded };
}

/** #905: a column's count and total value, archived contacts' cards left out (the header's rule,
 *  `openDealsHeader`; the card itself still shows, marked Archived). */
export function columnCount(
	cards: readonly { value: number | null; archived?: number | boolean | null }[]
): { count: number; total: number } {
	let count = 0;
	let total = 0;
	for (const c of cards) {
		if (c.archived) continue;
		count++;
		total += c.value ?? 0;
	}
	return { count, total };
}

/** #789 / #790: the Pipeline page's quick filters (URL `?quick=`); `over` reads `?over=<value>`.
 *  #790 adds `stalled`, `closing` (closing this month) and `nonext` (no next step). */
export const QUICK_FILTERS = ['all', 'mine', 'over', 'stalled', 'closing', 'nonext'] as const;
export type QuickFilter = (typeof QUICK_FILTERS)[number];

/** `?quick=` → a quick filter; unknown or missing → all. */
export function parseQuick(v: string | null | undefined): QuickFilter {
	return (QUICK_FILTERS as readonly string[]).includes(v ?? '') ? (v as QuickFilter) : 'all';
}

/** #790: the chips that need no extra input, in display order, with their labels. */
export const QUICK_CHIPS: { key: Exclude<QuickFilter, 'all' | 'mine' | 'over'>; label: string }[] = [
	{ key: 'stalled', label: 'Stalled' },
	{ key: 'closing', label: 'Closing this month' },
	{ key: 'nonext', label: 'No next step' }
];

/** #789: the URL params the "Over a value" form carries along (everything but `quick` / `over`),
 *  each with a key unique even when a name repeats (`tag=a&tag=b`). */
export function keptQuickParams(sp: Pick<URLSearchParams, 'entries'>): { key: string; name: string; value: string }[] {
	return [...sp.entries()]
		.filter(([k]) => k !== 'quick' && k !== 'over')
		.map(([name, value], i) => ({ key: `${i}:${name}`, name, value }));
}

/** #789: the stage delete confirmation. Deleting a won or lost stage moves its history to the
 *  destination stage, so the insights re-read those past deals under the destination's kind. */
export function stageDeleteConfirm(name: string, kind: StageKind): string {
	const ask = `Delete the “${name}” stage?`;
	if (kind === 'open') return ask;
	return `${ask} Its past ${kind} deals will then count under the stage you move its cards to (an open stage drops them from Win rate, a ${kind === 'won' ? 'lost' : 'won'} stage turns them into ${kind === 'won' ? 'losses' : 'wins'}), or drop out of Win rate if it has no cards.`;
}

/** `?over=` → a whole amount ≥ 0, else null (the "Over a value" chip then filters nothing). */
export function parseOver(v: string | null | undefined): number | null {
	const s = String(v ?? '').replace(/[$,\s]/g, '');
	if (!/^\d{1,12}$/.test(s)) return null;
	return Number(s);
}

export function initials(s: string | null | undefined): string {
	const parts = String(s ?? '').trim().split(/[\s@._-]+/).filter(Boolean);
	return parts.slice(0, 2).map((p) => p[0]!.toUpperCase()).join('');
}

/** A pipeline_history row as the contact page / timeline / feed read it (#206, #207). */
export type HistoryLike = {
	from_stage_id: number | null;
	to_stage_id: number | null;
	from_name: string | null;
	to_name: string | null;
	actor_kind: string;
	actor_label: string | null;
};

/** "Added to Lead" / "Qualified → Proposal" / "Removed from Proposal". A stage deletion's
 *  system row has from = to (both the destination) and reads "Moved to Lead" — its note
 *  says why. A stage that's gone reads "(deleted stage)". */
export function historyMoveText(h: HistoryLike): string {
	const to = h.to_name ?? '(deleted stage)';
	const from = h.from_name ?? '(deleted stage)';
	if (h.to_stage_id == null) return h.from_stage_id == null ? 'Removed from the pipeline' : `Removed from ${from}`;
	if (h.from_stage_id == null) return `Added to ${to}`;
	if (h.from_stage_id === h.to_stage_id) return `Moved to ${to}`;
	return `${from} → ${to}`;
}

/** Who made the change: "@jdoe", "automation “Nurture”", "the API", or "system". */
export function historyActorText(h: HistoryLike): string {
	if (h.actor_kind === 'user') return h.actor_label ?? 'a user';
	if (h.actor_kind === 'automation') return h.actor_label ? `automation “${h.actor_label}”` : 'an automation';
	return h.actor_kind === 'api' ? 'the API' : 'system';
}

/** "by @jdoe" — except the system, which is just "system" (nobody did it). */
export function historyByText(h: HistoryLike): string {
	return h.actor_kind === 'system' ? 'system' : `by ${historyActorText(h)}`;
}

/** The fields the list view sorts on (a subset of a board card). */
export type SortableCard = {
	name: string;
	stage_position: number;
	value: number | null;
	owner_login: string | null;
	days_in_stage: number;
	last_activity_at: string | null;
};
export const LIST_SORTS = ['name', 'stage', 'value', 'owner', 'days', 'activity'] as const;
export type ListSort = (typeof LIST_SORTS)[number];

/** List view sort. NULLs (no value / owner / activity) always go last, either direction. */
export function sortCards<T extends SortableCard>(cards: T[], sort: ListSort, dir: 'asc' | 'desc'): T[] {
	const key = (c: T): string | number | null => {
		switch (sort) {
			case 'name': return c.name.toLowerCase();
			case 'stage': return c.stage_position;
			case 'value': return c.value;
			case 'owner': return c.owner_login?.toLowerCase() ?? null;
			case 'days': return c.days_in_stage;
			case 'activity': return c.last_activity_at;
		}
	};
	const sign = dir === 'asc' ? 1 : -1;
	return [...cards].sort((a, b) => {
		const ka = key(a);
		const kb = key(b);
		if (ka == null && kb == null) return 0;
		if (ka == null) return 1;
		if (kb == null) return -1;
		return ka < kb ? -sign : ka > kb ? sign : 0;
	});
}
