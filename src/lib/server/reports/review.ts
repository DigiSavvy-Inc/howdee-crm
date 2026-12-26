// Business review (#862, B5a of #824): Reports → Business review reads the built-in reports for
// the owner. For a period of whole local days ending yesterday, against the same number of days
// just before, it lists findings: what changed, why it matters, what to do, each with a link to the
// report behind its number and a link to act.
//
// Rules:
//  - Pure read. `now` and `zone` are passed in; the clock is never read here.
//  - Every figure is read from a built-in report's own rows (or the counts its run keeps behind
//    them), run over the period's exact local days (`runBuiltInBetween`). Nothing is counted a
//    second way. Report links carry `p_localdays=1`, so the linked report reads the same local days.
//  - Email findings count campaigns sent in the period minus its last EMAIL_SETTLE_DAYS days.
//  - Every rule has a minimum: below it the rule emits nothing and adds a `skipped` line. A figure
//    that can't be known for a period is never shown as 0: the rule adds a `skipped` line instead.
//  - A member never gets an admin-only finding, nor a `skipped` line about one (the rule isn't run).
//  - Nothing here sends, schedules, activates or enrolls. No AI model.
// The user guide (docs/reports.md → Business review) lists every rule; keep them in step.

import { periodText, SAVE_SEGMENT_PARAM, shortPeriodText } from '$lib/business-review-view';
import { localDayOf, localMidnightMs } from '$lib/contacts-overview';
import { pooled, changeBetween } from '$lib/report-compare';
import { withArticle } from '$lib/report-answer';
import { reportPct } from '$lib/report-metrics';
import type { ReportViewer } from '$lib/report-spec';
import { ATTENTION_LIMIT, brokenAttention, type BrokenAttention } from '$lib/server/delete-impact';
import { EMAIL_GROUP_NEEDS_FIX } from '$lib/email-group';
import { normalizeAlertConfig } from '$lib/deliverability-alerts';
import { getAlertConfig } from '$lib/server/deliverability-alerts';
import {
	builtInByKey,
	CAMPAIGN_COUNTS_MEMO,
	LOCAL_DAYS,
	LOCAL_DAYS_PARAM,
	QUIET_MEMO,
	resolveParams,
	runBuiltInBetween,
	TIER_STATE_MEMO,
	type ParamValues
} from '$lib/server/reports/builtins';
import { campaignSendRows, type CampaignCounts } from '$lib/server/reports/campaign-counts';
import { CAMPAIGN_FETCH_CAP, type ReportResult } from '$lib/server/reports/engine';
import { NO_CLICK_LABEL } from '$lib/server/reports/outcomes';
import { addDays, type TierHistoryState } from '$lib/server/tier-history';
import { hasSpendBetween } from '$lib/server/marketing-spend';
import { spendFinding } from '$lib/server/reports/spend-review';
import { stuckDealsRule } from '$lib/server/reports/sales-cycle-review';

// --- thresholds -----------------------------------------------------------------------------

/** People added as subscribers plus removals in the period below which the audience rule says nothing. */
export const MIN_AUDIENCE_MOVES = 10;
/**
 * A net loss is worth watching; it needs action only when it is at least this percent of the
 * subscribers at the start of the period (today's subscribers minus the period's net change) …
 */
export const AUDIENCE_ACT_LOSS_PCT = 2;
/** … and at least this many people. */
export const AUDIENCE_ACT_MIN_LOSS = 10;
/** Went quiet plus came back in the period below which the tier rule says nothing. */
export const MIN_TIER_MOVES = 10;
/** Went quiet exceeding came back by at least this many is worth watching. */
export const QUIET_GAP = 5;
/** Subscribed contacts below which today's cool or cold share isn't worth a line. */
export const MIN_SUBSCRIBED = 50;
/**
 * Every email finding counts only campaigns sent in the period minus its last this-many days, in
 * both periods: a campaign sent yesterday has had hours to collect clicks, one sent a month ago a
 * month, so without this a recent send would always look worse. Every counted campaign has had at
 * least this many days. The report link carries the shortened dates, so it shows the same campaigns.
 */
export const EMAIL_SETTLE_DAYS = 3;
/** Campaign recipients in a period below which click, bounce, complaint and unsubscribe rates aren't judged. */
export const MIN_PERIOD_SENDS = 200;
/** Recipients a campaign needs to be named best or weakest by click rate. */
export const MIN_CAMPAIGN_SENDS = 100;
/** A click rate this many percentage points down (or up) on the previous period is worth watching (or good). */
export const CLICK_RATE_MOVE_POINTS = 0.5;
/*
 * Hard bounce and complaint levels are the admin's saved Deliverability alert settings
 * (`getAlertConfig`, the same read the Deliverability page makes, falling back to
 * `DEFAULT_THRESHOLDS`): the warning line gives `watch`, the critical line `act`. They are read on
 * each review, never copied here, so the two pages can't drift. The figures differ in what they
 * count: the review counts per contact over the period's broadcasts (hard bounces by the
 * Deliverability rule, `hardBounceSql`); the Deliverability alerts count per message.
 *
 * Google's sender guidelines ask bulk senders to keep the spam rate below 0.1% as measured in
 * Postmaster Tools (complaints from Gmail users over mail delivered to Gmail inboxes), which is not
 * complaint events over every recipient; the default critical line is 0.1% too. A small sample
 * makes a rate jumpy, so the complaint rate needs action only with {@link COMPLAINT_ACT_MIN}
 * complaints and {@link COMPLAINT_ACT_MIN_SENDS} sends; otherwise it is at most `watch`.
 */
/** Complaints in the period needed before the complaint rate can need action (one complaint is noise). */
export const COMPLAINT_ACT_MIN = 2;
/** Campaign recipients in the period needed before the complaint rate can need action. */
export const COMPLAINT_ACT_MIN_SENDS = 1000;
/**
 * Accepted sends in a period above which the email findings aren't worked out on this page (it would load
 * every event of every campaign); checked with one cheap count before anything is loaded.
 */
export const MAX_REVIEW_SENDS = 200_000;
/** Campaign rows per period the review reads: Campaign performance's own row limit. A cut period is skipped. */
export const REVIEW_CAMPAIGN_ROWS = 100;
/** Unsubscribe rate at or over this percent is worth watching (the Dashboard's last campaign card warns at it, #451). */
export const UNSUB_HIGH_PCT = 0.5;
/** An unsubscribe rate this many points up on the previous period is worth watching. */
export const UNSUB_RISE_POINTS = 0.2;
/** People with the most common unsubscribe reason below which no top reason is named. */
export const MIN_REASON_UNSUBS = 5;
/** Form submissions in a period below which the forms rule says nothing (and the previous period isn't compared). */
export const MIN_FORM_SUBMISSIONS = 10;
/** Form submissions down (or up) this many percent on the previous period are worth watching (or good). */
export const FORM_MOVE_PCT = 25;
/** Failed automation passes in the period from which the automation rule speaks. */
export const MIN_FAILED_PASSES = 1;
/** Deals closed (won + lost) in a period below which the win rate isn't judged (nor compared). */
export const MIN_CLOSED_DEALS = 5;
/** A win rate this many points down (or up) on the previous period is worth watching (or good). */
export const WIN_RATE_MOVE_POINTS = 10;
/** Deals won in a period below which wins from email aren't judged (nor compared). */
export const MIN_WINS = 3;

/** The previous period had too little to compare with. */
const TOO_LITTLE_BEFORE = 'There was too little in the period before to compare.';
/** What the skipped list says for a report that failed (the error itself goes to the log). */
export const UNREADABLE = 'This report could not be read';

// --- periods --------------------------------------------------------------------------------

export const REVIEW_RANGES = ['7d', '30d', '90d'] as const;
export type ReviewRange = (typeof REVIEW_RANGES)[number];
export const DEFAULT_REVIEW_RANGE: ReviewRange = '30d';
export const REVIEW_RANGE_DAYS: Record<ReviewRange, number> = { '7d': 7, '30d': 30, '90d': 90 };
export const REVIEW_RANGE_LABELS: Record<ReviewRange, string> = { '7d': 'Last 7 days', '30d': 'Last 30 days', '90d': 'Last 90 days' };

/** A range from the URL; anything else is the default. */
export function parseReviewRange(raw: unknown): ReviewRange {
	return (REVIEW_RANGES as readonly unknown[]).includes(raw) ? (raw as ReviewRange) : DEFAULT_REVIEW_RANGE;
}

/** Whole local days `fromDay`..`toDay` (both included) and their exact UTC bounds ('YYYY-MM-DD HH:MM:SS', both included). */
export type ReviewPeriod = { fromDay: string; toDay: string; from: string; to: string; days: number };

function sqliteTime(ms: number): string {
	return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

function period(fromDay: string, toDay: string, days: number, zone: string): ReviewPeriod {
	return {
		fromDay,
		toDay,
		from: sqliteTime(localMidnightMs(fromDay, zone)),
		to: sqliteTime(localMidnightMs(addDays(toDay, 1), zone) - 1000),
		days
	};
}

/**
 * This period = the `range`'s number of whole local days in `zone` ending yesterday; the previous one
 * = as many days just before it. A day is a whole local day across a clock change.
 */
export function reviewPeriods(now: Date, zone: string, range: ReviewRange): { current: ReviewPeriod; previous: ReviewPeriod } {
	const days = REVIEW_RANGE_DAYS[range];
	const toDay = addDays(localDayOf(now.getTime(), zone), -1);
	const fromDay = addDays(toDay, -(days - 1));
	const prevTo = addDays(fromDay, -1);
	const prevFrom = addDays(prevTo, -(days - 1));
	return { current: period(fromDay, toDay, days, zone), previous: period(prevFrom, prevTo, days, zone) };
}

// --- findings -------------------------------------------------------------------------------

export const REVIEW_LEVELS = ['act', 'watch', 'good', 'info'] as const;
export type ReviewLevel = (typeof REVIEW_LEVELS)[number];
export const LEVEL_ORDER: Record<ReviewLevel, number> = { act: 0, watch: 1, good: 2, info: 3 };
export const LEVEL_HEADINGS: Record<ReviewLevel, string> = {
	act: 'Needs action',
	watch: 'Worth watching',
	good: 'Going well',
	info: 'For the record'
};
/** The text label on each card (colour is never the only signal). */
export const LEVEL_LABELS: Record<ReviewLevel, string> = { act: 'Act', watch: 'Watch', good: 'Good', info: 'Note' };

/** `count` / `currency` change in percent (`pct`), a rate in points, a signed net as a difference. */
export type ReviewFormat = 'count' | 'pct' | 'currency';
export type ReviewChangeUnit = 'pct' | 'points' | 'diff';

export type ReviewFinding = {
	key: string;
	level: ReviewLevel;
	/** One sentence a non-specialist understands. */
	headline: string;
	/** At most two sentences: why it matters and what to do. */
	detail: string;
	/** The figure in words when the number alone would mislead (complaints: "3 complaints of 4,200 sent"). */
	figureText?: string;
	/** What the figure covers when it isn't the whole period, or why there is no comparison (short). */
	note?: string;
	figure: number;
	previous: number | null;
	change: number | null;
	format: ReviewFormat;
	changeUnit: ReviewChangeUnit | null;
	/** A figure of today, not of the period (never compared). */
	today: boolean;
	/** The currency code of a money figure. */
	currency?: string | null;
	report: { href: string; label: string };
	/** The one link the weekly email (#866) shows next to the report link. Unchanged by #872. */
	action?: { href: string; label: string };
	/**
	 * #872: the page's next steps, at most two (`main` first, then `quiet`). Every one only opens a
	 * page (a filtered list, a prefilled Save as segment box, a draft in Compose): never a send,
	 * schedule, activation or enrollment, never a write.
	 */
	actions?: ReviewAction[];
	adminOnly: boolean;
};

/**
 * #872: a next step on a finding. `note` = one short line the card shows under its next steps when
 * the page it opens is not exactly the counted set (say what differs, never hide it).
 */
export type ReviewAction = { href: string; label: string; kind: 'main' | 'quiet'; note?: string };

export type ReviewSkip = { key: string; text: string };

export type BusinessReview = {
	range: ReviewPeriod & { key: ReviewRange };
	previous: ReviewPeriod;
	findings: ReviewFinding[];
	skipped: ReviewSkip[];
	/** How many of the reads behind the review failed (their findings are missing, not "quiet"). */
	unreadable: number;
};

/** Findings by level (act, watch, good, info), keeping the rule order within a level. */
export function sortFindings(findings: ReviewFinding[]): ReviewFinding[] {
	return findings
		.map((finding, index) => ({ finding, index }))
		.sort((a, b) => LEVEL_ORDER[a.finding.level] - LEVEL_ORDER[b.finding.level] || a.index - b.index)
		.map(({ finding }) => finding);
}

// --- helpers --------------------------------------------------------------------------------

function num(value: unknown): number {
	const n = Number(value);
	return Number.isFinite(n) ? n : 0;
}

function count(n: number): string {
	return n.toLocaleString('en-US');
}

function plural(n: number, one: string, many: string): string {
	return `${count(n)} ${n === 1 ? one : many}`;
}

function pctText(n: number): string {
	return `${n}%`;
}

/** Percent change of a count, one decimal; null when there is nothing before to compare with. */
function pctChange(current: number, previous: number | null): number | null {
	if (previous == null || previous === 0) return null;
	return Math.round(((current - previous) / previous) * 1000) / 10;
}

/** A rate's change in points, rounded like the shown rates (two decimals). */
function points(current: number, previous: number | null): number | null {
	if (previous == null) return null;
	return Math.round((current - previous) * 100) / 100;
}

/** Sum of a column over every row. */
function sum(result: ReportResult, key: string): number {
	return result.rows.reduce((total, row) => total + num(row[key]), 0);
}

/**
 * A built-in link on the review's dates: a custom range, plus `p_localdays=1` so the report reads
 * them as the same whole local days (a report of local periods, `compareZone`, already does).
 * `extra` = more `p_` params.
 */
function reportHref(key: string, p: ReviewPeriod | null, extra: Record<string, string> = {}): string {
	const query = new URLSearchParams();
	for (const [name, value] of Object.entries(extra)) query.set(`p_${name}`, value);
	if (p) {
		query.set('p_range', 'custom');
		query.set('p_from', p.fromDay);
		query.set('p_to', p.toDay);
		if (!builtInByKey(key)?.compareZone) query.set(`p_${LOCAL_DAYS_PARAM}`, LOCAL_DAYS);
	}
	const qs = query.toString();
	return `/reports/b/${key}${qs ? `?${qs}` : ''}`;
}

/** A finished read: the report's result and what its run left in `memo`, or a failure. */
type Settled = { ok: true; result: ReportResult; memo: Map<string, unknown> } | { ok: false };

// --- the review -----------------------------------------------------------------------------

export type ReviewInput = {
	now: Date;
	/** Settings → Timezone. */
	zone: string;
	range: ReviewRange;
	/** The signed-in user (only the role is read). */
	user: { role: 'admin' | 'member' } | null | undefined;
};

/**
 * The email periods: the period minus its last {@link EMAIL_SETTLE_DAYS} days, so every campaign
 * counted has had at least that long to collect clicks (a 7-day range leaves 4 days).
 */
export function emailPeriod(p: ReviewPeriod, zone: string): ReviewPeriod {
	return period(p.fromDay, addDays(p.toDay, -EMAIL_SETTLE_DAYS), p.days - EMAIL_SETTLE_DAYS, zone);
}

/**
 * The email findings' previous period: as many local days as `ec`, ending the day before it starts.
 * Exactly the window Campaign performance compares with when its link is opened (`comparisonWindows`
 * with Settings → Timezone), so a card's previous figure is the one the report shows.
 */
export function emailPrevious(ec: ReviewPeriod, zone: string): ReviewPeriod {
	return period(addDays(ec.fromDay, -ec.days), addDays(ec.fromDay, -1), ec.days, zone);
}

/**
 * The business review for `range` ending yesterday in `zone`, as `user` may see it. Runs the
 * built-in reports it reads in parallel; each one's failure only skips its own findings.
 */
export async function buildBusinessReview(db: D1Database, input: ReviewInput): Promise<BusinessReview> {
	const { now, zone, range } = input;
	const viewer: ReportViewer = { role: input.user?.role === 'admin' ? 'admin' : 'member' };
	const admin = viewer.role === 'admin';
	const { current: cur, previous: prev } = reviewPeriods(now, zone, range);
	const emailCur = emailPeriod(cur, zone);
	const emailPrev = emailPrevious(emailCur, zone);
	let unreadable = 0;

	const run = async (key: string, bounds: { from: string; to: string }, extra: ParamValues = {}, limit = CAMPAIGN_FETCH_CAP): Promise<Settled> => {
		try {
			const def = builtInByKey(key);
			if (!def) throw new Error(`Built-in report ${key} is missing.`);
			const params = { ...resolveParams(def, null, now), ...extra };
			const memo = new Map<string, unknown>();
			const result = await runBuiltInBetween(db, def, params, viewer, bounds, now, { zone, limit, memo });
			return { ok: true, result, memo };
		} catch (err) {
			// The error itself never reaches the page: only that the report couldn't be read.
			console.error(`Business review: ${key} could not be read`, err);
			unreadable++;
			return { ok: false };
		}
	};
	// Email: one cheap count of each period's sends first; a period over MAX_REVIEW_SENDS isn't loaded.
	// Then Campaign performance with its own row limit: a period it cuts is skipped, not added up.
	const emailReads = async (): Promise<EmailReads> => {
		let sends: number[];
		try {
			sends = await campaignSendRows(db, [emailCur, emailPrev]);
		} catch (err) {
			console.error('Business review: campaign sends could not be counted', err);
			unreadable++;
			return { cur: { ok: false }, prev: { ok: false } };
		}
		// Over the bound now: nothing is loaded, the period before included (no card can be shown).
		if ((sends[0] ?? 0) > MAX_REVIEW_SENDS) return { cur: null, prev: null };
		const [c, p] = await Promise.all(
			[emailCur, emailPrev].map((bounds, i) => ((sends[i] ?? 0) > MAX_REVIEW_SENDS ? Promise.resolve(null) : run('campaign-performance', bounds, {}, REVIEW_CAMPAIGN_ROWS)))
		);
		return { cur: c ?? null, prev: p ?? null };
	};
	const both = { from: prev.from, to: cur.to };
	const [growth, email, reasons, formsCur, formsPrev, autoCur, autoPrev, winCur, winPrev, creditCur, creditPrev, owed, attention, alerts, spend, stuck] =
		await Promise.all([
			// One daily run covers both periods: each day's row is the same whatever the window. Its run
			// also reads today's cool or cold share and the tier record's state once, into its memo.
			run('audience-growth', both, { by: 'day' }),
			emailReads(),
			run('unsubscribe-reasons', cur, { by: 'reason' }),
			run('form-results', cur),
			run('form-results', prev),
			run('automation-results', cur),
			run('automation-results', prev),
			run('win-rate', cur),
			run('win-rate', prev),
			run('wins-by-email', cur),
			run('wins-by-email', prev),
			// Admin-only: never run for a member, so nothing about it can reach them.
			admin ? run('money-owed', cur) : Promise.resolve(null),
			// The Dashboard's Needs attention notice, with its own limit.
			brokenAttention(db, ATTENTION_LIMIT).catch((err: unknown) => {
				console.error('Business review: Needs attention could not be read', err);
				unreadable++;
				return null;
			}),
			// The admin's saved Deliverability alert levels, read as the Deliverability page reads them.
			getAlertConfig(db).catch((err: unknown) => {
				console.error('Business review: Deliverability alert settings could not be read; using the defaults', err);
				return normalizeAlertConfig(null);
			}),
			// #880: Return on spend, admins only, and only when spend overlaps the period (one cheap read first).
			admin
				? hasSpendBetween(db, cur.fromDay, cur.toDay).then(
						(has): Promise<Settled | null> => (has ? run('return-on-spend', cur) : Promise.resolve(null)),
						(err: unknown) => {
							console.error('Business review: marketing spend could not be read', err);
							unreadable++;
							return { ok: false } as Settled;
						}
					)
				: Promise.resolve(null),
			// #881: open deals stuck today (no period).
			run('stuck-deals', cur)
		]);

	const findings: ReviewFinding[] = [];
	const skipped: ReviewSkip[] = [];
	const skip = (key: string, text: string) => skipped.push({ key, text });
	const failed = (key: string, label: string) => skip(key, `${UNREADABLE}: ${label}.`);

	const quiet = growth.ok ? ((growth.memo.get(QUIET_MEMO) as { quiet: number; subscribed: number } | undefined) ?? null) : null;
	const tierState = growth.ok ? ((growth.memo.get(TIER_STATE_MEMO) as TierHistoryState | null | undefined) ?? null) : null;

	// Audience: net change in subscribers (Audience growth, daily rows added up).
	audienceRules(findings, skip, failed, growth, cur, prev, tierState, quiet, range);
	// Today's cool or cold share (Audience growth's today line, from the same run).
	if (!growth.ok) failed('quiet_today', 'Audience growth');
	else if (!quiet) skip('quiet_today', 'Today’s cool or cold share could not be read.');
	else if (quiet.subscribed < MIN_SUBSCRIBED) {
		skip('quiet_today', `Not enough subscribers to judge how many are cool or cold: ${count(quiet.subscribed)} today, ${MIN_SUBSCRIBED} needed.`);
	} else {
		const share = reportPct(quiet.quiet, quiet.subscribed) ?? 0;
		findings.push({
			key: 'quiet_today',
			level: 'info',
			headline: `${pctText(share)} of your subscribers are cool or cold today: ${count(quiet.quiet)} of ${count(quiet.subscribed)}.`,
			detail: 'Today’s figure, not a change over the period. Cool and cold contacts seldom open or click; a re-engagement email or a cleanup can help.',
			figure: share,
			previous: null,
			change: null,
			format: 'pct',
			changeUnit: null,
			today: true,
			report: { href: reportHref('audience-growth', cur, { by: 'day' }), label: 'Audience growth' },
			// #891: the same people the number counts (subscribed, cool or cold, today).
			action: { href: '/contacts?status=subscribed&tier=cool%2Ccold', label: 'See cool and cold subscribers' },
			adminOnly: false
		});
	}
	// Email: click rate, best and weakest campaign, bounces, complaints, unsubscribes.
	emailRules(findings, skip, failed, email, emailCur, emailPrev, {
		hardWarn: asPct(alerts.hardWarn),
		hardCrit: asPct(alerts.hardCrit),
		complaintWarn: asPct(alerts.complaintWarn),
		complaintCrit: asPct(alerts.complaintCrit)
	});
	// Top unsubscribe reason.
	if (!reasons.ok) failed('unsub_reason', 'Unsubscribe reasons');
	else {
		let top: { label: string; n: number } | null = null;
		for (const row of reasons.result.rows) {
			const n = num(row.unsubs);
			if (n > 0 && (!top || n > top.n)) top = { label: String(row.group ?? ''), n };
		}
		if (!top) skip('unsub_reason', 'No one unsubscribed in this period, so there is no top reason.');
		else if (top.n < MIN_REASON_UNSUBS) {
			skip('unsub_reason', `Not enough unsubscribes to name a top reason: ${count(top.n)} with the most common reason in this period, ${MIN_REASON_UNSUBS} needed.`);
		} else {
			findings.push({
				key: 'unsub_reason',
				level: 'info',
				headline: `The most common unsubscribe reason was “${top.label}”, given by ${plural(top.n, 'person', 'people')}.`,
				detail: 'The reason people give is the clearest hint at what to change: how often you send, or what you send.',
				figure: top.n,
				previous: null,
				change: null,
				format: 'count',
				changeUnit: null,
				today: false,
				report: { href: reportHref('unsubscribe-reasons', cur, { by: 'reason' }), label: 'Unsubscribe reasons' },
				adminOnly: false
			});
		}
	}
	// Forms.
	formRules(findings, skip, failed, formsCur, formsPrev, cur);
	// Automations: failed passes, then Needs attention.
	automationRules(findings, skip, failed, autoCur, autoPrev, cur, attention);
	// Pipeline: deals won and win rate; wins credited to email.
	pipelineRules(findings, skip, failed, winCur, winPrev, creditCur, creditPrev, cur);
	// #881: open deals stuck today (Stuck deals); value for admins only.
	stuckDealsRule(findings, skip, failed, stuck, admin);
	// Money owed (admins only).
	if (admin && owed) moneyRule(findings, skip, failed, owed);
	// #880: marketing spend (admins only; nothing at all when no spend overlaps the period).
	if (admin && spend) {
		if (!spend.ok) failed('spend', 'Return on spend');
		else {
			const f = spendFinding(spend.result, reportHref('return-on-spend', cur));
			if (f && 'skip' in f) skip('spend', f.skip);
			else if (f) {
				findings.push({
					key: f.key,
					level: f.level,
					headline: f.headline,
					detail: f.detail,
					figureText: f.figureText,
					figure: f.figure,
					previous: null,
					change: null,
					format: f.format,
					changeUnit: null,
					today: false,
					report: { href: f.reportHref, label: 'Return on spend' },
					action: { href: '/reports/spend', label: 'Open marketing spend' },
					adminOnly: true
				});
			}
		}
	}

	// #872: each finding's next steps, from the same reads (no extra query).
	const actx: ActionContext = {
		admin,
		cur,
		emailCur,
		range,
		heldForm: formsCur.ok ? topRow(formsCur.result, 'held', 'form') : null,
		topForm: formsCur.ok ? topRow(formsCur.result, 'submissions', 'form', true) : null,
		failedAutomation: autoCur.ok ? topRow(autoCur.result, 'failed', 'automation') : null
	};
	const visible = admin ? findings : findings.filter((f) => !f.adminOnly);
	for (const f of visible) f.actions = findingActions(f, actx);

	return {
		range: { ...cur, key: range },
		previous: prev,
		findings: sortFindings(visible),
		// A reason shared by several findings is listed once (first seen order).
		skipped: skipped.filter((item, i) => skipped.findIndex((other) => other.text === item.text) === i),
		unreadable
	};
}

// --- next steps (#872) ----------------------------------------------------------------------

export { SAVE_SEGMENT_PARAM };
/** The subject idea Compose fills for `?reengage=1` (the suggestions panel's Re-engage, #714). */
export const WIN_BACK_HREF = '/compose?reengage=1';

/** A row of a keyed report (`rowKeys` = record ids) picked by the rules' own rule: the first strict maximum. */
export type TopRow = { id: string; name: string };

/** What the next steps need besides the finding: the periods, the role, the rows the rules named. */
export type ActionContext = {
	admin: boolean;
	cur: ReviewPeriod;
	emailCur: ReviewPeriod;
	range: ReviewRange;
	/** The form with the most held submissions (Form results). */
	heldForm: TopRow | null;
	/** The form with the most submissions: the one the Form submissions card names. */
	topForm: TopRow | null;
	/** The automation with the most failed passes: the one the Failed passes card names. */
	failedAutomation: TopRow | null;
};

/**
 * The row with the largest `col` and its key, chosen as the rules choose it (the first strict
 * maximum in row order); a row with 0 counts only with `zero`. Null without row keys.
 */
export function topRow(result: ReportResult, col: string, nameCol: string, zero = false): TopRow | null {
	let best = -1;
	let bestN = 0;
	for (let i = 0; i < result.rows.length; i++) {
		const n = num(result.rows[i]![col]);
		if ((zero || n > 0) && (best < 0 || n > bestN)) {
			best = i;
			bestN = n;
		}
	}
	if (best < 0) return null;
	const id = result.rowKeys?.[best];
	if (id == null || id === '') return null;
	return { id: String(id), name: String(result.rows[best]![nameCol] ?? '') };
}

/** A Contacts address with these filters, plus the Save as segment box opened with `segment` filled in. */
function contactsHref(filters: Record<string, string>, segment?: string): string {
	const q = new URLSearchParams(filters);
	if (segment) q.set(SAVE_SEGMENT_PARAM, segment);
	const qs = q.toString();
	return `/contacts${qs ? `?${qs}` : ''}`;
}

/** #872: the card's line when Contacts added in the period is not exactly the counted subscribers. */
export const ADDED_LIST_NOTE = 'The list shows contacts added on these days (UTC days) with their status today, so it can differ from the count.';
/** #872: the card's line when the quiet-now list is not the counted moves. */
export const QUIET_LIST_NOTE = 'The list shows who is quiet today, so it can differ from the count.';

/** A record's name in a label, or `fallback` ("this form") when it has none. */
function named(name: string, fallback: string): string {
	const clean = name.trim();
	return clean ? `“${clean}”` : fallback;
}

/** A segment name of at most 60 characters (the Save as segment box's limit). */
function segmentName(name: string): string {
	return name.length > 60 ? name.slice(0, 60).trimEnd() : name;
}

/**
 * #872: a finding's next steps, at most two (the main one first, then a quiet one). Each only opens
 * a page: a filtered Contacts list, the same list with its Save as segment box opened and named, a
 * new campaign in Compose with a subject idea and no audience, a form, an automation's inspector, a
 * settings page (admins only). Never a send, schedule, activation, enrollment or write.
 */
export function findingActions(f: ReviewFinding, ctx: ActionContext): ReviewAction[] {
	const main = (href: string, label: string): ReviewAction => ({ href, label, kind: 'main' });
	const quiet = (href: string, label: string): ReviewAction => ({ href, label, kind: 'quiet' });
	const out: (ReviewAction | null)[] = [];
	// The unsubscribe filter has no end date and counts every unsubscribe: it runs to today.
	const recentUnsubscribes = (day: string) => main(contactsHref({ status: 'all', unsub_from: day }), 'See recent unsubscribes');
	const suppressed = main('/deliverability#suppressed', 'Open the suppressed list');
	const alertSettings = ctx.admin ? quiet('/settings/deliverability', 'Alert settings') : null;
	// Every prefilled name carries the review's own (local) period days, so each period's save is a
	// new name; the save from a review also refuses an existing name (FROM_REVIEW_FIELD).
	const period = shortPeriodText(ctx.cur);
	switch (f.key) {
		case 'audience':
			if (f.level === 'watch' || f.level === 'act') out.push(recentUnsubscribes(ctx.cur.fromDay));
			else {
				const filters = { added_from: ctx.cur.fromDay, added_to: ctx.cur.toDay };
				out.push({ ...main(contactsHref(filters), 'See contacts added in this period'), note: ADDED_LIST_NOTE });
				out.push(quiet(contactsHref(filters, segmentName(`Contacts added ${period}`)), 'Save them as a segment'));
			}
			break;
		case 'went_quiet': {
			const filters = { cooled_days: String(REVIEW_RANGE_DAYS[ctx.range] + 1) };
			out.push({
				...main(contactsHref(filters, segmentName(`Quiet now (review of ${period})`)), 'Save contacts who are quiet now as a segment'),
				note: QUIET_LIST_NOTE
			});
			if (f.level === 'act' || f.level === 'watch') out.push(quiet(WIN_BACK_HREF, 'Draft a win-back email'));
			break;
		}
		case 'quiet_today': {
			// #891: the very people the number counts: subscribed, cool or cold, today.
			const filters = { status: 'subscribed', tier: 'cool,cold' };
			out.push(main(contactsHref(filters), 'See cool and cold subscribers'));
			out.push(quiet(contactsHref(filters, segmentName(`Cool or cold (review of ${period})`)), 'Save them as a segment'));
			break;
		}
		case 'bounce_rate':
		case 'complaint_rate':
			out.push(suppressed, alertSettings);
			break;
		case 'unsub_rate':
			out.push(recentUnsubscribes(ctx.emailCur.fromDay));
			break;
		case 'unsub_reason':
			out.push(recentUnsubscribes(ctx.cur.fromDay));
			out.push(ctx.admin ? quiet('/settings/unsubscribe', 'Unsubscribe page settings') : null);
			break;
		case 'form_held':
			out.push(
				ctx.heldForm
					? main(`/forms/${encodeURIComponent(ctx.heldForm.id)}?tab=submissions`, ctx.heldForm.name.trim() ? `Open ${named(ctx.heldForm.name, 'this form')} submissions` : 'Open this form’s submissions')
					: main('/forms', 'Open Forms')
			);
			if (ctx.heldForm) out.push(quiet('/forms', 'Open Forms'));
			break;
		case 'form_submissions':
			out.push(ctx.topForm ? main(`/forms/${encodeURIComponent(ctx.topForm.id)}`, `Open ${named(ctx.topForm.name, 'this form')}`) : main('/forms', 'Open Forms'));
			if (ctx.topForm) out.push(quiet('/forms', 'Open Forms'));
			break;
		case 'automation_failed':
			// The inspector's failed filter lists every failed pass, not only this period's.
			out.push(
				ctx.failedAutomation
					? main(
							`/automations/${encodeURIComponent(ctx.failedAutomation.id)}?insp_status=failed#inspector`,
							`See all failed passes in ${named(ctx.failedAutomation.name, 'this automation')}`
						)
					: main('/automations', 'Open Automations')
			);
			if (ctx.failedAutomation) out.push(quiet('/automations', 'Open Automations'));
			break;
		case 'money_owed':
			out.push(f.level === 'act' ? main('/companies?filter=overdue', 'See overdue companies') : main('/companies', 'Open Companies'));
			break;
		case 'click_rate':
			break;
		default:
			// Best and weakest campaign, Needs attention, Deals won, Wins from email: their one link.
			if (f.action) {
				const step = main(f.action.href, f.action.label);
				// #891: the segment Needs attention names is broken, so it gets no "Email this group": the note says why.
				out.push(f.key === 'needs_attention' && f.action.href.startsWith('/lists/') ? { ...step, note: EMAIL_GROUP_NEEDS_FIX } : step);
			}
	}
	return out.filter((a): a is ReviewAction => a != null).slice(0, 2);
}

type Skip = (key: string, text: string) => void;
type Failed = (key: string, label: string) => void;

/** Rows of a daily Audience growth run whose day is in `p`. */
function daysOf(result: ReportResult, p: ReviewPeriod): Record<string, unknown>[] {
	return result.rows.filter((_, i) => {
		const day = result.rowKeys?.[i] ?? '';
		return day >= p.fromDay && day <= p.toDay;
	});
}

/** Why the tier record can't give both periods' Went quiet / Came back. */
function tierReason(state: TierHistoryState | null, cur: ReviewPeriod, prev: ReviewPeriod): string {
	if (!state) return 'The daily tier record has not started yet, so who went quiet can’t be counted.';
	if (prev.fromDay < state.start) {
		return `The daily tier record starts on ${state.start}, after the start of the previous period (${prev.fromDay}), so who went quiet can’t be compared yet.`;
	}
	const gap = state.gaps.find(([g0, g1]) => g0 <= cur.toDay && g1 >= prev.fromDay);
	if (gap) return `The daily tier record has a gap from ${gap[0]} to ${gap[1]}, inside these periods, so who went quiet can’t be counted for them.`;
	if (state.day < cur.toDay) return `The daily tier record has not recorded ${cur.toDay} yet (its last day is ${state.day}), so who went quiet can’t be counted yet.`;
	return 'The daily tier record doesn’t cover every day of both periods, so who went quiet can’t be counted.';
}

function audienceRules(
	findings: ReviewFinding[],
	skip: Skip,
	failed: Failed,
	growth: Settled,
	cur: ReviewPeriod,
	prev: ReviewPeriod,
	tierState: TierHistoryState | null,
	quiet: { quiet: number; subscribed: number } | null,
	range: ReviewRange
): void {
	if (!growth.ok) {
		failed('audience', 'Audience growth');
		return;
	}
	const report = { href: reportHref('audience-growth', cur, { by: 'day' }), label: 'Audience growth' };
	const curRows = daysOf(growth.result, cur);
	const prevRows = daysOf(growth.result, prev);
	const total = (rows: Record<string, unknown>[], key: string) => rows.reduce((n, row) => n + num(row[key]), 0);
	// Removals = Lost (total) of each day added up: the report's own total over the days it shows,
	// so a person removed on two days (removed, resubscribed, removed again) counts on both.
	const added = total(curRows, 'added');
	const lost = total(curRows, 'lost_total');
	const net = added - lost;
	const prevAdded = total(prevRows, 'added');
	const prevLost = total(prevRows, 'lost_total');
	const prevOk = prevAdded + prevLost >= MIN_AUDIENCE_MOVES;
	const prevNet = prevOk ? prevAdded - prevLost : null;
	if (added + lost < MIN_AUDIENCE_MOVES) {
		skip('audience', `Not enough change to judge your audience: ${count(added + lost)} additions and removals in this period, counted day by day, ${MIN_AUDIENCE_MOVES} needed.`);
	} else {
		const base = {
			key: 'audience',
			figure: net,
			previous: prevNet,
			change: prevNet == null ? null : net - prevNet,
			format: 'count' as const,
			changeUnit: 'diff' as const,
			today: false,
			report,
			action: { href: '/contacts', label: 'Open Contacts' },
			adminOnly: false,
			...(prevOk ? {} : { note: TOO_LITTLE_BEFORE })
		};
		const removals = 'Removals are unsubscribes, hard bounces, spam complaints and other suppressions, added up day by day, so a person can be counted on more than one day.';
		if (lost > added) {
			// Subscribers at the start of the period, as today's subscribers minus the period's net change.
			const startBase = quiet ? quiet.subscribed - net : null;
			const loss = lost - added;
			const big = startBase != null && startBase > 0 && loss >= AUDIENCE_ACT_MIN_LOSS && loss * 100 >= AUDIENCE_ACT_LOSS_PCT * startBase;
			findings.push({
				...base,
				level: big ? 'act' : 'watch',
				headline: `Removals outnumbered new subscribers: ${plural(lost, 'removal', 'removals')}, ${count(added)} added.`,
				detail: `${removals} See why people leave on Unsubscribe reasons.`,
				...(big
					? {
							note: [`The net loss of ${count(loss)} is about ${AUDIENCE_ACT_LOSS_PCT}% or more of your subscribers.`, prevOk ? '' : TOO_LITTLE_BEFORE]
								.filter(Boolean)
								.join(' ')
						}
					: {})
			});
		} else if (added > lost) {
			findings.push({
				...base,
				level: 'good',
				headline: `New subscribers outnumbered removals by ${count(net)}: ${count(added)} added, ${plural(lost, 'removal', 'removals')}.`,
				detail: removals
			});
		} else {
			findings.push({
				...base,
				level: 'info',
				headline: `New subscribers and removals were level: ${count(added)} added, ${plural(lost, 'removal', 'removals')}.`,
				detail: removals
			});
		}
	}
	// Went quiet and Came back: only when the tier record covers every day of both periods.
	const hasTier = growth.result.columns.some((column) => column.key === 'went_quiet');
	const unknown = [...curRows, ...prevRows].some((row) => row.went_quiet == null || row.came_back == null);
	if (!hasTier || unknown || curRows.length !== cur.days || prevRows.length !== prev.days) {
		skip('went_quiet', tierReason(hasTier ? tierState : null, cur, prev));
		return;
	}
	const wq = total(curRows, 'went_quiet');
	const cb = total(curRows, 'came_back');
	const prevWq = total(prevRows, 'went_quiet');
	const prevTierOk = prevWq + total(prevRows, 'came_back') >= MIN_TIER_MOVES;
	if (wq + cb < MIN_TIER_MOVES) {
		skip('went_quiet', `Not enough tier moves to judge who went quiet: ${count(wq + cb)} in this period, ${MIN_TIER_MOVES} needed.`);
		return;
	}
	const level: ReviewLevel = wq - cb >= QUIET_GAP ? 'watch' : cb > wq ? 'good' : 'info';
	findings.push({
		key: 'went_quiet',
		level,
		headline: `${plural(wq, 'move', 'moves')} into cool or cold and ${plural(cb, 'move', 'moves')} back to hot or warm, added up day by day.`,
		detail:
			level === 'watch'
				? 'There were more moves into cool or cold than back to hot or warm. Send the ones going cold something worth opening, or let a re-engagement automation do it.'
				: level === 'good'
					? 'More people came back than drifted away.'
					: 'About as many people drifted away as came back. Each day’s moves are counted, so someone who left, returned and left again counts twice.',
		...(prevTierOk ? {} : { note: TOO_LITTLE_BEFORE }),
		figure: wq,
		previous: prevTierOk ? prevWq : null,
		change: prevTierOk ? pctChange(wq, prevWq) : null,
		format: 'count',
		changeUnit: 'pct',
		today: false,
		report,
		action: { href: `/contacts?cooled_days=${REVIEW_RANGE_DAYS[range] + 1}`, label: 'See contacts going cold' },
		adminOnly: false
	});
}

type CampaignTotals = { campaigns: number; sent: number; clicks: number; hard: number; spam: number; unsubs: number };

/**
 * The period's totals, added up from Campaign performance's own per-contact counts (left in the
 * run's memo: the rows show rates, the counts behind them stay out of the output). `sent` equals
 * the report's Sent column added up.
 */
function campaignTotals(s: Settled & { ok: true }): CampaignTotals {
	const counts = s.memo.get(CAMPAIGN_COUNTS_MEMO) as Map<string, CampaignCounts> | undefined;
	const t: CampaignTotals = { campaigns: s.result.rows.length, sent: 0, clicks: 0, hard: 0, spam: 0, unsubs: 0 };
	for (const id of s.result.recordIds ?? []) {
		const c = id != null ? counts?.get(String(id)) : undefined;
		if (!c) continue;
		t.sent += c.recipients;
		t.clicks += c.clicks;
		t.hard += c.hard_bounces;
		t.spam += c.spam;
		t.unsubs += c.unsubs;
	}
	return t;
}

/** Every campaign of the period is in the rows (none cut by the row limit). */
function whole(result: ReportResult): boolean {
	return result.total <= result.rows.length;
}

/** One cause that disables every email finding is said once, under this key, naming the family. */
const EMAIL_FAMILY_KEY = 'email';
const EMAIL_FAMILY = 'Email findings (click rate, best and weakest campaign, hard bounces, complaints, unsubscribes)';
/** Too few sends disables the four email rates at once: also said once. */
const EMAIL_RATES_KEY = 'email_rates';
const EMAIL_RATES = 'Email rates (click rate, hard bounces, complaints, unsubscribes)';

/** The Deliverability alert lines, in percent (warning → `watch`, critical → `act`). */
export type EmailLimits = { hardWarn: number; hardCrit: number; complaintWarn: number; complaintCrit: number };

/** A fraction from the alert settings as a percent (0.0005 → 0.05), without float noise. */
function asPct(fraction: number): number {
	return Math.round(fraction * 100 * 1e6) / 1e6;
}

/** A rate pooled over a report's rows exactly as its summary line pools it; null when nothing was sent. */
function summaryRate(result: ReportResult, key: string, fine: boolean): number | null {
	// #888: the unsubscribe rate's own counts (people), as the summary uses them.
	const totals = result.rateTotals?.[key];
	return totals ? reportPct(totals.num, totals.den, fine) : pooled(result.rows, key, 'recipients', fine);
}

/** A count's change in percent as the report's summary computes it; null for "new" or nothing to compare. */
function countChange(current: number, previous: number): number | null {
	const change = changeBetween(current, previous, 'percent');
	return typeof change === 'number' ? change : null;
}

/** A change in points as the report's summary computes it; null when there is nothing to compare. */
function summaryChange(current: number | null, previous: number | null): number | null {
	const change = changeBetween(current, previous, 'points');
	return typeof change === 'number' ? change : null;
}

/** The email reads: each period's Campaign performance run, or null when it has too many sends to load here. */
type EmailReads = { cur: Settled | null; prev: Settled | null };

function emailRules(
	findings: ReviewFinding[],
	skip: Skip,
	failed: Failed,
	reads: EmailReads,
	ec: ReviewPeriod,
	ep: ReviewPeriod,
	limits: EmailLimits
): void {
	const settle = `leaving out the last ${EMAIL_SETTLE_DAYS} days so recent sends have time to collect clicks`;
	const campCur = reads.cur;
	if (!campCur) {
		skip(EMAIL_FAMILY_KEY, `${EMAIL_FAMILY}: too many campaign sends in this period to add up here: more than ${count(MAX_REVIEW_SENDS)} sends, counting resends, to campaigns sent ${periodText(ec)}. Open Campaign performance.`);
		return;
	}
	if (!campCur.ok) {
		skip(EMAIL_FAMILY_KEY, `${EMAIL_FAMILY}: ${UNREADABLE.charAt(0).toLowerCase()}${UNREADABLE.slice(1)}: Campaign performance.`);
		return;
	}
	if (!whole(campCur.result)) {
		skip(EMAIL_FAMILY_KEY, `${EMAIL_FAMILY}: too many campaigns in this period to add up here. Open Campaign performance.`);
		return;
	}
	const c = campaignTotals(campCur);
	if (c.campaigns === 0) {
		skip(EMAIL_FAMILY_KEY, `${EMAIL_FAMILY}: no campaign was sent ${periodText(ec)}, the dates the email findings cover (${settle}).`);
		return;
	}
	const report = { href: reportHref('campaign-performance', ec), label: 'Campaign performance' };
	// Each email card states its own two date ranges: the report's comparison window (the same number
	// of days just before), not the page's previous period.
	const covers = `Covers campaigns sent ${periodText(ec)}, against ${periodText(ep)}, ${settle}.`;
	const coversOne = `Covers campaigns sent ${periodText(ec)}, ${settle}.`;
	// The previous period counts only when it was read in full and has enough sends of its own.
	const campPrev = reads.prev;
	const prevWhole = !!campPrev && campPrev.ok && whole(campPrev.result);
	// The period before was read but cut by the row limit: the report then shows no summary line (only
	// the row count), so the pooled rates it would show can't be matched and those cards are left out.
	const prevCut = !!campPrev && campPrev.ok && !whole(campPrev.result);
	const p = prevWhole && campPrev && campPrev.ok ? campaignTotals(campPrev) : null;
	const prevOk = !!p && p.sent >= MIN_PERIOD_SENDS;
	const prevResult = prevOk && campPrev && campPrev.ok ? campPrev.result : null;
	const why = prevOk
		? ''
		: campPrev && !campPrev.ok
			? 'The period before could not be read.'
			: !campPrev
				? `There were too many sends in the period before to add up here (more than ${count(MAX_REVIEW_SENDS)}, counting resends).`
				: !prevWhole
					? 'There were too many campaigns in the period before to add up here.'
					: TOO_LITTLE_BEFORE;
	const cutSkip = (what: string) =>
		`${what} aren’t shown: the days before (${periodText(ep)}) had more than ${REVIEW_CAMPAIGN_ROWS} campaigns, so Campaign performance shows no summary line to match. Open Campaign performance.`;
	const note = why ? `${covers} ${why}` : covers;
	const notEnough = `not enough sends to judge: ${count(c.sent)} to campaigns sent ${periodText(ec)} (${settle}), ${MIN_PERIOD_SENDS} needed.`;

	// Click rate: pooled like Campaign performance's summary line, so the card equals it.
	if (c.sent < MIN_PERIOD_SENDS) skip(EMAIL_RATES_KEY, `${EMAIL_RATES}: ${notEnough}`);
	else if (prevCut) skip('click_rate', cutSkip('Click rate and unsubscribe rate'));
	else {
		const rate = summaryRate(campCur.result, 'click_rate', false) ?? 0;
		const prevRate = prevResult ? summaryRate(prevResult, 'click_rate', false) : null;
		const change = summaryChange(rate, prevRate);
		const level: ReviewLevel = change != null && change <= -CLICK_RATE_MOVE_POINTS ? 'watch' : change != null && change >= CLICK_RATE_MOVE_POINTS ? 'good' : 'info';
		findings.push({
			key: 'click_rate',
			level,
			headline:
				level === 'watch'
					? `Your click rate fell to ${pctText(rate)}, from ${pctText(prevRate!)}.`
					: level === 'good'
						? `Your click rate rose to ${pctText(rate)}, from ${pctText(prevRate!)}.`
						: prevRate != null
							? `Your click rate was ${pctText(rate)}, about the same as before (${pctText(prevRate)}).`
							: `Your click rate was ${pctText(rate)}.`,
			detail:
				level === 'watch'
					? 'A smaller share of recipients clicked. Compare the weakest campaign with the best one and give each email one clear thing to click.'
					: level === 'good'
						? 'A larger share of recipients clicked. Look at what your best campaign did differently.'
						: 'Clicks are the surest sign people read your email: opens are inflated because some mail apps open messages by themselves.',
			note,
			figure: rate,
			previous: prevRate,
			change,
			format: 'pct',
			changeUnit: 'points',
			today: false,
			report,
			adminOnly: false
		});
	}

	// Best and weakest campaign by click rate, from the report's own rows.
	const ranked = campCur.result.rows
		.map((row, i) => ({ row, id: campCur.result.recordIds?.[i] ?? null, sent: num(row.recipients), rate: row.click_rate }))
		.filter((x): x is { row: Record<string, unknown>; id: number | null; sent: number; rate: number } => x.sent >= MIN_CAMPAIGN_SENDS && typeof x.rate === 'number')
		.sort((a, b) => b.rate - a.rate || b.sent - a.sent || num(a.id) - num(b.id));
	if (ranked.length < 2 || ranked[0]!.rate === ranked[ranked.length - 1]!.rate) {
		skip(
			'best_campaign',
			ranked.length < 2
				? `Not enough campaigns to compare: ${count(ranked.length)} sent to at least ${MIN_CAMPAIGN_SENDS} people ${periodText(ec)}, 2 needed.`
				: 'Every campaign sent to enough people had the same click rate, so none stands out.'
		);
	} else {
		const best = ranked[0]!;
		const worst = ranked[ranked.length - 1]!;
		// A tie is said as one: the campaign named is the one sent to more people (then the older one).
		const bestTied = ranked[1]!.rate === best.rate;
		const worstTied = ranked[ranked.length - 2]!.rate === worst.rate;
		const subject = (row: Record<string, unknown>) => String(row.subject ?? '').trim() || '(no subject)';
		const open = (id: number | null) => (id != null ? { href: `/campaign/${id}`, label: 'Open the campaign' } : undefined);
		findings.push({
			key: 'best_campaign',
			level: 'good',
			headline: `“${subject(best.row)}” ${bestTied ? 'tied for' : 'had'} your best click rate: ${pctText(best.rate)} of ${count(best.sent)} people.`,
			detail: 'It had the highest click rate. Look at what was different about it.',
			note: coversOne,
			figure: best.rate,
			previous: null,
			change: null,
			format: 'pct',
			changeUnit: null,
			today: false,
			report,
			action: open(best.id),
			adminOnly: false
		});
		findings.push({
			key: 'weakest_campaign',
			level: 'info',
			headline: `“${subject(worst.row)}” ${worstTied ? 'tied for' : 'had'} your lowest click rate: ${pctText(worst.rate)} of ${count(worst.sent)} people.`,
			detail: 'Compare its subject and first call to action with the best one before your next send.',
			note: coversOne,
			figure: worst.rate,
			previous: null,
			change: null,
			format: 'pct',
			changeUnit: null,
			today: false,
			report,
			action: open(worst.id),
			adminOnly: false
		});
	}

	const deliverability = { href: '/deliverability', label: 'Open Deliverability' };
	// Levels are decided on the rate as shown (rounded like the report's rates), so a headline can
	// never read "2%, under 2%". The counts are in the headline: no page shows this exact rate.
	if (c.sent >= MIN_PERIOD_SENDS) {
		const rate = reportPct(c.hard, c.sent, true) ?? 0;
		const prevRate = prevOk ? (reportPct(p!.hard, p!.sent, true) ?? 0) : null;
		const level: ReviewLevel = rate >= limits.hardCrit ? 'act' : rate >= limits.hardWarn ? 'watch' : 'good';
		const line =
			level === 'act'
				? `at or over the ${pctText(limits.hardCrit)} critical level`
				: level === 'watch'
					? `at or over the ${pctText(limits.hardWarn)} warning level`
					: `under the ${pctText(limits.hardWarn)} warning level`;
		findings.push({
			key: 'bounce_rate',
			level,
			headline: `Campaign hard bounces: ${plural(c.hard, 'hard bounce', 'hard bounces')} of ${count(c.sent)} sent, ${pctText(rate)}, ${line}.`,
			detail:
				level === 'good'
					? 'Few addresses hard bounced.'
					: 'Mailbox providers trust a sender less when many addresses bounce. Remove bad addresses on Deliverability and never send to old or bought lists.',
			note: `${note} Hard bounces only, once per contact: Campaign performance’s Bounce rate also counts soft bounces, and Deliverability counts per message.`,
			figure: rate,
			previous: prevRate,
			change: points(rate, prevRate),
			format: 'pct',
			changeUnit: 'points',
			today: false,
			report: { href: report.href, label: 'Campaign performance, all bounces' },
			action: deliverability,
			adminOnly: false
		});
	}
	if (c.sent >= MIN_PERIOD_SENDS) {
		const rate = reportPct(c.spam, c.sent, true) ?? 0;
		const prevRate = prevOk ? (reportPct(p!.spam, p!.sent, true) ?? 0) : null;
		const critical = rate >= limits.complaintCrit;
		const sure = c.spam >= COMPLAINT_ACT_MIN && c.sent >= COMPLAINT_ACT_MIN_SENDS;
		const level: ReviewLevel = critical && sure ? 'act' : rate >= limits.complaintWarn ? 'watch' : 'good';
		const line = critical
			? `at or over the ${pctText(limits.complaintCrit)} critical level`
			: level === 'watch'
				? `at or over the ${pctText(limits.complaintWarn)} warning level`
				: `under the ${pctText(limits.complaintWarn)} warning level`;
		findings.push({
			key: 'complaint_rate',
			level,
			// The linked report shows complaint counts (and Sent), not this rate: the counts are the figure.
			headline: `Campaign spam complaints: ${plural(c.spam, 'complaint', 'complaints')} of ${count(c.sent)} sent, ${withArticle(pctText(rate))} rate, ${line}.`,
			detail:
				level === 'act'
					? 'Gmail and Yahoo filter senders whose complaint rate stays this high. Send only to people who asked for your email, and make unsubscribing easy.'
					: critical
						? `Too few complaints or sends to be sure (action needs ${COMPLAINT_ACT_MIN} complaints and ${count(COMPLAINT_ACT_MIN_SENDS)} sends). Send only to people who asked for your email.`
						: level === 'watch'
							? 'Send only to people who asked for your email, and make unsubscribing easy.'
							: 'Very few people marked your email as spam.',
			note: prevRate != null ? `${note} The complaint rate was ${pctText(prevRate)} before.` : note,
			figure: c.spam,
			figureText: `${plural(c.spam, 'complaint', 'complaints')} of ${count(c.sent)} sent`,
			previous: prevOk ? p!.spam : null,
			change: prevOk ? countChange(c.spam, p!.spam) : null,
			format: 'count',
			changeUnit: 'pct',
			today: false,
			report: { href: report.href, label: 'Campaign performance, complaint counts' },
			action: deliverability,
			adminOnly: false
		});
	}
	// Unsubscribe rate: pooled like the report's summary line.
	// Too few sends, or a cut period before: said once, with the click rate.
	if (c.sent >= MIN_PERIOD_SENDS && !prevCut) {
		const rate = summaryRate(campCur.result, 'unsub_rate', true) ?? 0;
		const prevRate = prevResult ? summaryRate(prevResult, 'unsub_rate', true) : null;
		const change = summaryChange(rate, prevRate);
		const high = rate >= UNSUB_HIGH_PCT;
		const rising = change != null && change >= UNSUB_RISE_POINTS;
		const level: ReviewLevel = high || rising ? 'watch' : 'info';
		findings.push({
			key: 'unsub_rate',
			level,
			headline:
				rising && prevRate != null
					? `Your unsubscribe rate rose to ${pctText(rate)}, from ${pctText(prevRate)}.`
					: high
						? `Your unsubscribe rate was ${pctText(rate)}, at or over ${pctText(UNSUB_HIGH_PCT)}.`
						: `Your unsubscribe rate was ${pctText(rate)}.`,
			detail: rising
				? 'A larger share of recipients unsubscribed than in the period before. Check the reasons they give, and whether you send too often.'
				: high
					? `That is at or over ${pctText(UNSUB_HIGH_PCT)}, the level this review watches for. Check the reasons they give, and whether you send too often.`
					: `This is under ${pctText(UNSUB_HIGH_PCT)}, the level this review watches for.`,
			note,
			figure: rate,
			previous: prevRate,
			change,
			format: 'pct',
			changeUnit: 'points',
			today: false,
			report,
			adminOnly: false
		});
	}
}

function formRules(findings: ReviewFinding[], skip: Skip, failed: Failed, formsCur: Settled, formsPrev: Settled, cur: ReviewPeriod): void {
	if (!formsCur.ok) {
		failed('form_held', 'Form results');
		failed('form_submissions', 'Form results');
		return;
	}
	const report = { href: reportHref('form-results', cur), label: 'Form results' };
	const forms = { href: '/forms', label: 'Open Forms' };
	const r = formsCur.result;
	// Held now: today's figure for the period's submissions.
	const held = sum(r, 'held');
	if (!whole(r)) skip('form_held', `Too many forms with submissions in this period to add up (${count(r.total)}).`);
	else if (held < 1) skip('form_held', 'No form submissions from this period are held today.');
	else {
		findings.push({
			key: 'form_held',
			level: 'act',
			headline: `${plural(held, 'form submission', 'form submissions')} from this period ${held === 1 ? 'is' : 'are'} held today.`,
			detail: 'A form’s daily send limit held them: no contact was made and no email went out. Release or discard them on the form’s Submissions tab.',
			figure: held,
			previous: null,
			change: null,
			format: 'count',
			changeUnit: null,
			today: true,
			report,
			action: forms,
			adminOnly: false
		});
	}
	// Submissions against the previous period.
	if (!whole(r)) {
		skip('form_submissions', `Too many forms with submissions in this period to add up (${count(r.total)}).`);
		return;
	}
	if (r.warnings?.length) {
		skip('form_submissions', `Form submissions can’t be counted for this period: ${r.warnings[0]}`);
		return;
	}
	// #888: accepted submissions only: Form results' Submissions minus its Spam or rejected column.
	const subs = sum(r, 'submissions') - sum(r, 'spam');
	if (subs < MIN_FORM_SUBMISSIONS) {
		skip('form_submissions', `Not enough accepted form submissions to judge: ${count(subs)} in this period, ${MIN_FORM_SUBMISSIONS} needed.`);
		return;
	}
	if (!formsPrev.ok) {
		failed('form_submissions', 'Form results for the previous period');
		return;
	}
	if (!whole(formsPrev.result) || formsPrev.result.warnings?.length) {
		const why = formsPrev.result.warnings?.[0] ?? 'too many forms to add up.';
		skip('form_submissions', `Form submissions can’t be compared with the previous period: ${why}`);
		return;
	}
	const prevSubs = sum(formsPrev.result, 'submissions') - sum(formsPrev.result, 'spam');
	// The previous period needs the same minimum before it is compared (never "up from none").
	const prevOk = prevSubs >= MIN_FORM_SUBMISSIONS;
	const change = prevOk ? pctChange(subs, prevSubs) : null;
	const level: ReviewLevel = change != null && change <= -FORM_MOVE_PCT ? 'watch' : change != null && change >= FORM_MOVE_PCT ? 'good' : 'info';
	let top: { name: string; n: number } | null = null;
	for (const row of r.rows) {
		const n = num(row.submissions) - num(row.spam);
		if (!top || n > top.n) top = { name: String(row.form ?? ''), n };
	}
	const topText = top ? ` “${top.name}” got the most: ${count(top.n)}.` : '';
	findings.push({
		key: 'form_submissions',
		level,
		headline: prevOk
			? `Your forms got ${plural(subs, 'accepted submission', 'accepted submissions')}, against ${count(prevSubs)} before.`
			: `Your forms got ${plural(subs, 'accepted submission', 'accepted submissions')}.`,
		detail:
			(level === 'watch'
				? 'Your forms got fewer accepted submissions. Check that the pages carrying them still get visits and still work.'
				: level === 'good'
					? 'Your forms got more accepted submissions.'
					: prevOk
						? 'About as many accepted submissions as before.'
						: 'Submissions in this period, spam and rejected ones left out.') + topText,
		...(prevOk ? {} : { note: TOO_LITTLE_BEFORE }),
		figure: subs,
		previous: prevOk ? prevSubs : null,
		change,
		format: 'count',
		changeUnit: 'pct',
		today: false,
		report,
		action: forms,
		adminOnly: false
	});
}

function automationRules(
	findings: ReviewFinding[],
	skip: Skip,
	failed: Failed,
	autoCur: Settled,
	autoPrev: Settled,
	cur: ReviewPeriod,
	attention: BrokenAttention | null
): void {
	if (!autoCur.ok) failed('automation_failed', 'Automation results');
	else if (!whole(autoCur.result)) skip('automation_failed', `Too many automations in this period to add up (${count(autoCur.result.total)}).`);
	else {
		const n = sum(autoCur.result, 'failed');
		const prevN = autoPrev.ok && whole(autoPrev.result) ? sum(autoPrev.result, 'failed') : null;
		if (n < MIN_FAILED_PASSES) skip('automation_failed', 'No automation passes failed in this period.');
		else {
			let top: { name: string; n: number } | null = null;
			for (const row of autoCur.result.rows) {
				const f = num(row.failed);
				if (f > 0 && (!top || f > top.n)) top = { name: String(row.automation ?? ''), n: f };
			}
			findings.push({
				key: 'automation_failed',
				level: 'watch',
				headline: `${plural(n, 'automation pass', 'automation passes')} failed${top ? `, most in “${top.name}”` : ''}.`,
				detail: 'A failed pass is one that ended because a send kept failing, so that person stopped partway through. Open the automation and check its email steps and sender.',
				figure: n,
				previous: prevN,
				change: pctChange(n, prevN),
				format: 'count',
				changeUnit: 'pct',
				today: false,
				report: { href: reportHref('automation-results', cur), label: 'Automation results' },
				action: { href: '/automations', label: 'Open Automations' },
				adminOnly: false
			});
		}
	}
	if (!attention) {
		failed('needs_attention', 'the Dashboard’s Needs attention list');
		return;
	}
	// Exactly what the Dashboard's Needs attention notice lists (held campaigns included), with its limit.
	const kinds = [
		{ n: attention.campaigns.length, one: 'campaign', many: 'campaigns' },
		{ n: attention.automations.length, one: 'automation', many: 'automations' },
		{ n: attention.segments.length, one: 'segment', many: 'segments' }
	];
	const n = kinds.reduce((t, k) => t + k.n, 0);
	if (n < 1) {
		skip('needs_attention', 'Nothing is under Needs attention on the Dashboard today.');
		return;
	}
	const capped = kinds.some((k) => k.n >= ATTENTION_LIMIT);
	const parts = kinds.filter((k) => k.n > 0).map((k) => plural(k.n, k.one, k.many));
	const list = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0]!;
	const firstCampaign = attention.campaigns[0];
	const firstAuto = attention.automations[0];
	const firstSeg = attention.segments[0];
	findings.push({
		key: 'needs_attention',
		level: 'act',
		headline: capped
			? `At least ${count(n)} things are under Needs attention on the Dashboard today: ${list} or more.`
			: `${n === 1 ? 'One thing is' : `${count(n)} things are`} under Needs attention on the Dashboard today: ${list}.`,
		detail: 'Each one uses something deleted or a rule that can no longer be read, so it may hold a send, skip people or stop. Open each one and fix it.',
		figure: n,
		previous: null,
		change: null,
		format: 'count',
		changeUnit: null,
		today: true,
		report: { href: '/', label: 'Dashboard' },
		action: firstCampaign
			? { href: `/campaign/${firstCampaign.id}`, label: 'Open the campaign' }
			: firstAuto
				? { href: `/automations/${firstAuto.id}`, label: 'Open the automation' }
				: firstSeg
					? { href: `/lists/${firstSeg.id}`, label: 'Open the segment' }
					: undefined,
		adminOnly: false
	});
}

function pipelineRules(
	findings: ReviewFinding[],
	skip: Skip,
	failed: Failed,
	winCur: Settled,
	winPrev: Settled,
	creditCur: Settled,
	creditPrev: Settled,
	cur: ReviewPeriod
): void {
	const pipeline = { href: '/pipeline', label: 'Open Pipeline' };
	if (!winCur.ok) failed('deals_won', 'Win rate');
	else {
		const row = winCur.result.rows[0] ?? {};
		const won = num(row.won);
		const lost = num(row.lost);
		if (won + lost < MIN_CLOSED_DEALS) {
			skip('deals_won', `Not enough deals closed to judge your win rate: ${count(won + lost)} in this period, ${MIN_CLOSED_DEALS} needed.`);
		} else {
			const rate = num(row.win_rate);
			const prow = winPrev.ok ? (winPrev.result.rows[0] ?? {}) : null;
			// The previous period needs the same minimum before it is compared.
			const prevOk = !!prow && num(prow.won) + num(prow.lost) >= MIN_CLOSED_DEALS && typeof prow.win_rate === 'number';
			const prevWon = prevOk ? num(prow!.won) : null;
			const prevRate = prevOk ? (prow!.win_rate as number) : null;
			const rateChange = points(rate, prevRate);
			const level: ReviewLevel =
				rateChange != null && rateChange <= -WIN_RATE_MOVE_POINTS ? 'watch' : rateChange != null && rateChange >= WIN_RATE_MOVE_POINTS ? 'good' : 'info';
			findings.push({
				key: 'deals_won',
				level,
				headline:
					prevRate != null
						? `You won ${plural(won, 'deal', 'deals')}, ${withArticle(pctText(rate))} win rate (it was ${pctText(prevRate)}).`
						: `You won ${plural(won, 'deal', 'deals')}, ${withArticle(pctText(rate))} win rate.`,
				detail:
					level === 'watch'
						? `Your win rate fell by ${WIN_RATE_MOVE_POINTS} points or more. Look at the lost reasons to see what to fix.`
						: level === 'good'
							? `Your win rate rose by ${WIN_RATE_MOVE_POINTS} points or more.`
							: prevOk
								? `Your win rate is within ${WIN_RATE_MOVE_POINTS} points of the period before.`
								: 'Win rate is won ÷ (won + lost) for the deals closed in the period.',
				...(prevOk ? {} : { note: TOO_LITTLE_BEFORE }),
				figure: won,
				previous: prevWon,
				change: pctChange(won, prevWon),
				format: 'count',
				changeUnit: 'pct',
				today: false,
				report: { href: reportHref('win-rate', cur), label: 'Win rate' },
				action: pipeline,
				adminOnly: false
			});
		}
	}
	if (!creditCur.ok) {
		failed('wins_email', 'Wins by email');
		return;
	}
	const credited = (result: ReportResult) => {
		const total = sum(result, 'won_deals');
		const none = result.rows.filter((row) => row.source === NO_CLICK_LABEL).reduce((n, row) => n + num(row.won_deals), 0);
		return { total, email: total - none };
	};
	const c = credited(creditCur.result);
	if (c.total < MIN_WINS) {
		skip('wins_email', `Not enough deals won to judge where they come from: ${count(c.total)} in this period, ${MIN_WINS} needed.`);
		return;
	}
	const pc = creditPrev.ok ? credited(creditPrev.result) : null;
	// The previous period needs the same minimum before it is compared.
	const p = pc && pc.total >= MIN_WINS ? pc : null;
	findings.push({
		key: 'wins_email',
		level: c.email > 0 ? 'good' : 'info',
		headline: `${count(c.email)} of the ${plural(c.total, 'deal', 'deals')} you won came after an email click.`,
		detail:
			c.email > 0
				? 'Each win is credited to the last email the contact clicked in the 90 days before it. Wins by email shows which campaigns and automations they followed.'
				: 'None of the contacts you won clicked an email in the 90 days before. A follow-up email to open deals can help.',
		...(p ? {} : { note: TOO_LITTLE_BEFORE }),
		figure: c.email,
		previous: p ? p.email : null,
		change: pctChange(c.email, p ? p.email : null),
		format: 'count',
		changeUnit: 'pct',
		today: false,
		report: { href: reportHref('wins-by-email', cur), label: 'Wins by email' },
		action: pipeline,
		adminOnly: false
	});
}

function moneyRule(findings: ReviewFinding[], skip: Skip, failed: Failed, owed: Settled): void {
	if (!owed.ok) {
		failed('money_owed', 'Money owed');
		return;
	}
	const r = owed.result;
	if (r.setup) {
		skip('money_owed', 'Zoho Books isn’t connected, so money owed can’t be shown.');
		return;
	}
	if (!whole(r)) {
		skip('money_owed', `Too many companies owe money to add up (${count(r.total)}).`);
		return;
	}
	const outstanding = sum(r, 'outstanding');
	const overdue = sum(r, 'overdue');
	if (!r.rows.length || outstanding <= 0) {
		skip('money_owed', 'No company owes money in the base currency, as of the last Zoho sync.');
		return;
	}
	const label = r.columns.find((column) => column.key === 'outstanding')?.label ?? '';
	const currency = /\(([A-Z]{3})\)$/.exec(label)?.[1] ?? null;
	const money = (n: number) => `${currency ? `${currency} ` : ''}${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
	const companies = r.rows.filter((row) => num(row.outstanding) > 0).length;
	findings.push({
		key: 'money_owed',
		level: overdue > 0 ? 'act' : 'info',
		headline:
			overdue > 0
				? `${money(overdue)} is overdue as of the last Zoho sync, out of ${money(outstanding)} owed by ${plural(companies, 'company', 'companies')}.`
				: `${money(outstanding)} is owed by ${plural(companies, 'company', 'companies')} as of the last Zoho sync, none of it overdue.`,
		detail:
			overdue > 0
				? 'Each company’s figures are as of its last Zoho sync. Follow up with the companies owing the most first.'
				: 'Each company’s figures are as of its last Zoho sync.',
		figure: Math.round((overdue > 0 ? overdue : outstanding) * 100) / 100,
		previous: null,
		change: null,
		format: 'currency',
		changeUnit: null,
		today: false,
		currency,
		report: { href: reportHref('money-owed', null), label: 'Money owed' },
		action: { href: '/companies', label: 'Open Companies' },
		adminOnly: true
	});
}
