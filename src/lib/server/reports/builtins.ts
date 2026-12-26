// Built-in report library (#357). Read-only reports seeded in code, keyed by `key`
// (/reports/b/[key]). Nothing here is stored in the DB.
//
// Each built-in has a spec builder. The engine runs that spec, and "Duplicate to
// customize" copies it. A few reports need something the spec can't say: a second
// sort key, an open-rate threshold, an automation name, a 90-day campaign window,
// the dashboard heatmap or the tier snapshots. Those also have `run`, which either
// post-processes an engine run or reads the same server helpers the dashboard uses.
// `run` returning null falls back to the engine.
//
// Params (X%, N sends, a path pattern, a custom-field key, …) come from the URL as
// `p_<key>` and are shown as inline inputs on the report page.

import { TIERS, TIER_LABELS, isTier } from '$lib/engagement-view';
import { HEAT_DAYS, HEAT_SAMPLED_NOTE, hourLong } from '$lib/engagement-insights-view';
import { stepNumbers } from '$lib/automation-action-labels';
import { reportPct, type Better, type MetricFormat } from '$lib/report-metrics';
import {
	adminOnlyMessage,
	parseReportSpec,
	ReportError,
	validFieldKey,
	type ReportChart,
	type ReportSpec,
	type ReportViewer,
	type TimePreset
} from '$lib/report-spec';
import { specMentionsSensitive, type ReportFolder } from '$lib/report-view';
import { engagementHeatmap, goingCold, tierTrend } from '$lib/server/engagement-insights';
import { readZohoOrg } from '$lib/server/integrations/secrets';
import { BACKFILL_MONTHS } from '$lib/server/integrations/zoho';
import { LOST_REASONS, NO_LOST_REASON, WRITTEN_LOST_REASON, lostReasonGroup } from '$lib/pipeline';
import { FORECAST_BUCKETS, loadDealDates, nextStepsDue, pipelineForecast, type ForecastBucketKey } from '$lib/server/pipeline-dashboard';
import { closedDealsBetween, stageConversionBetween, winRateBetween } from '$lib/server/pipeline-insights';
import {
	CAMPAIGN_FETCH_CAP,
	comparePass,
	comparisonNotes,
	NO_EARLIER_PERIOD,
	noWindowReason,
	runCompared,
	// #895: a built-in's window is worked out before its run, so nothing here reads it as local days twice.
	runReportAsGiven as runReport,
	runReportPass,
	type HeatmapMeta,
	type NoticeLayout,
	type PassOptions,
	type ReportColumn,
	type ReportResult,
	zohoConnected
} from '$lib/server/reports/engine';
import { rateTrend } from '$lib/server/reports/rate-trend';
import {
	automationDropoff,
	automationResults,
	beforeRestartHorizon,
	dropoffAutomation,
	FORM_SOURCE_BY,
	formResults,
	formCutText,
	formRetentions,
	formsCutBefore,
	formSources,
	linkClicks,
	unsubscribeCounts,
	type ActivityWindow,
	type FormSourceBy,
	type UnsubscribeBy
} from '$lib/server/reports/activity';
import {
	audienceGrowth,
	COHORT_MONTHS,
	CREDIT_DAYS,
	DIRECT_LABEL,
	emailToWon,
	foldCreditRows,
	type FunnelOpen,
	FUNNEL_STEPS,
	FUNNEL_WINDOW_DAYS,
	funnelCompareNote,
	funnelOpen,
	funnelOpenText,
	growthPeriods,
	NO_CLICK_LABEL,
	OTHER_SOURCES_LABEL,
	quietToday,
	signupCohorts,
	winsByEmail
} from '$lib/server/reports/outcomes';
import {
	tierCountsForWindow,
	tierHistoryLayout,
	tierHistoryNotices,
	tierHistoryState,
	addDays,
	tierMovesByPair,
	tierPeriods,
	tierShortPeriods,
	TIER_DATING,
	windowSpan,
	type TierHistoryState,
	type TierWindowCounts
} from '$lib/server/tier-history';
import { RESTART_PRUNE_DAYS } from '$lib/server/restart-prune';
import { SALES_CYCLE_REPORTS } from '$lib/server/reports/sales-cycle-reports';
import {
	creditBeforeSiteHistory,
	firstTouchCredit,
	foldAttributionRows,
	lastTouchCredit,
	NO_TOUCH_LABEL,
	NO_WINS_TEXT,
	OTHER_SOURCES_TOUCH_LABEL,
	OTHER_TOUCHES_LABEL,
	SMALL_SAMPLE_WINS,
	CLICK_LANDING_MINUTES,
	UNKNOWN_SOURCE_LABEL,
	type AttributionRow
} from '$lib/server/reports/attribution';
import { returnOnSpendResult, spendCompareDirection } from '$lib/server/reports/spend-report';
import { localDayOf } from '$lib/contacts-overview';
import { compareOverrides, comparisonWindows, SITE_RETENTION_DAYS, widensContacts, type CompareCell, type CompareWindows } from '$lib/report-compare';
import { getTimezone } from '$lib/server/settings';
import { resendPassBreakdown } from '$lib/server/resend-read';
import { applyCounts, campaignCounts } from '$lib/server/reports/campaign-counts';
import { PERIOD_REPORTS, withCurrentPeriod } from '$lib/server/reports/current-period';
import { CALENDAR_DATE_REPORTS, customDatesFor, localDayRange } from '$lib/server/reports/local-days';
import { MANUAL_LABEL, pickScore, scoreDistribution, scoreMovers, scoreRuleActivity } from '$lib/server/scoring/reports';
import {
	companyHistory,
	listHistory,
	pipelineValueHistory,
	pivotHistory,
	bucketOf,
	type CompanyHistoryMetric,
	type HistoryBucket,
	type Pivot
} from '$lib/server/reports/history';

/**
 * `score` (#468) = a score slug, picked from the active scores; blank = the first active one.
 * #833: `automation` / `campaign` = a record id picked from a list (blank = the first automation /
 * every campaign).
 */
export type BuiltInParamKind = 'number' | 'text' | 'select' | 'field' | 'date' | 'score' | 'automation' | 'campaign';

export type BuiltInParam = {
	key: string;
	label: string;
	kind: BuiltInParamKind;
	default: string;
	min?: number;
	max?: number;
	suffix?: string;
	help?: string;
	options?: { value: string; label: string }[];
	/** Shown (and used) only while another param has this value — #456's custom from / to. */
	when?: { key: string; value: string };
};

export type ParamValues = Record<string, string>;

/** #833: see `BuiltInDef.compareLimits`. Notes have no full stop (the reader adds one). */
export type CompareLimits = {
	override?: Record<string, string>;
	notes?: string[];
	/** Rows (and previous-only rows) matched by their `rowKeys` key whose `columns` read n/a. */
	rows?: { keys: string[]; columns: string[] };
};

/**
 * `memo` (#834) lives for one `runBuiltIn` call: a compared run's two passes share it, so a value
 * resolved on the current window's pass (the first) is reused by the previous window's pass.
 * `pass` (#833) = how this pass runs (a compared run's previous pass may be restricted to groups).
 */
type RunContext = {
	db: D1Database;
	viewer: ReportViewer;
	params: ParamValues;
	now: Date;
	memo: Map<string, unknown>;
	pass?: PassOptions;
	/** #843: Settings → Timezone, read once by `runBuiltIn` for a built-in with `compareZone`. */
	zone?: string;
};

export type BuiltInDef = {
	key: string;
	name: string;
	/** #827: the plain question the report answers, shown on Reports home and atop the report. */
	question: string;
	description: string;
	folder: ReportFolder;
	chart: ReportChart;
	params?: BuiltInParam[];
	/**
	 * #827: Compare to the previous period is offered, on (`on`) or off (`off`) by default.
	 * Unset = not offered (no time window, or a `run` that can't run per window).
	 */
	compare?: 'on' | 'off';
	/**
	 * #827: the column rows are matched on when it isn't the spec's `groupBy` (pipeline movement's `stage`).
	 * #843: or a function of the params (Audience growth's period column is named after its bucket).
	 */
	compareKey?: string | ((params: ParamValues) => string);
	/** #827: a row's own good direction for a number (pipeline movement: into a lost stage, fewer is better). */
	compareDirection?: (row: Record<string, unknown>, key: string) => Better | undefined;
	/** #827: count every contact that still exists, unsubscribed and archived included (New contacts). */
	allContacts?: boolean;
	/**
	 * #833: what a compared run of this report can't compare, read before the run: numbers that
	 * can't be rebuilt for the earlier period (data deleted since), notes, and rows whose given
	 * numbers read n/a (their previous value can't be known).
	 */
	compareLimits?: (ctx: { db: D1Database; params: ParamValues; now: Date; windows: CompareWindows }) => Promise<CompareLimits>;
	/**
	 * #843: comparison notes the current window's pass left in `memo` (it runs first), read after
	 * both passes, so a note about the current period never needs the current window run twice.
	 */
	compareMemoNotes?: (memo: Map<string, unknown>) => string[];
	/**
	 * #843: the rows are periods in Settings → Timezone (not UTC): the comparison matches them and
	 * decides which are partial by their local edges.
	 */
	compareZone?: boolean;
	/** The report shows hours, billing or pipeline value through `run`, outside the spec. */
	adminOnly?: boolean;
	/**
	 * #834: needs that integration. While it isn't connected the report doesn't run: an allowed
	 * viewer gets a plain "Connect Zoho Books to see this" state (`ReportResult.setup`), never an
	 * error. Checked after `adminOnly`, so a member learns nothing about the connection.
	 */
	requires?: 'zoho';
	/** #834: the params a member's run uses (a pin an admin made with an admin-only measure). */
	memberParams?: (params: ParamValues) => ParamValues;
	/** #834: the rows are not the spec's records (a filtered list from `run`): no Save as contacts panel. */
	audience?: false;
	/** #834: why this run can't be compared with the previous period (null = it can). */
	compareBlocked?: (ctx: RunContext, windows: CompareWindows) => Promise<string | null>;
	spec: (params: ParamValues, viewer: ReportViewer) => ReportSpec;
	run?: (ctx: RunContext, spec: ReportSpec) => Promise<ReportResult | null>;
	/** Whether Duplicate copies a spec that is the same report. Default: true without `run`. */
	duplicable?: boolean | ((params: ParamValues) => boolean);
};

/** What the page gets: no functions, params with their current values. */
export type BuiltInInfo = {
	key: string;
	name: string;
	question: string;
	description: string;
	folder: ReportFolder;
	chart: ReportChart;
	params: (BuiltInParam & { value: string })[];
	/** #827: null = not offered; else whether this run compares and the built-in's default. */
	compare: { on: boolean; byDefault: boolean } | null;
	/** Results come from `run`, so the spec panel doesn't describe them. */
	custom: boolean;
	duplicable: boolean;
	/** The current params as `p_<key>=…` (CSV link, pin). */
	query: string;
	/** Pinned to Reports home (#456), and whether the pin uses these params. */
	pinned: boolean;
	pinnedHere: boolean;
	/** #834: this viewer may pin, unpin or change the pin (see `pinAdminOnly`). */
	canPin: boolean;
	/** #468: a plain-English line for built-ins the spec readback can't describe. */
	readback: string | null;
	/** #862: `p_localdays=1` is on and the range is custom: the dates are whole local days (Settings → Timezone). */
	localDays?: boolean;
};

const FETCH_ALL = 5000;
const NO_FILTERS = { match: 'all', rules: [] } as const;

const RANGE_OPTIONS: { value: TimePreset; label: string }[] = [
	{ value: '7d', label: 'Last 7 days' },
	{ value: '30d', label: 'Last 30 days' },
	{ value: '90d', label: 'Last 90 days' },
	{ value: '12m', label: 'Last 12 months' },
	{ value: 'all', label: 'All time' }
];

/** #456: the longest custom range, in days. A longer one keeps `to` and moves `from` up. */
export const MAX_CUSTOM_RANGE_DAYS = 730;
const CUSTOM_RANGE_DEFAULT_DAYS = 30;

/** The range select (presets + Custom) and its `from` / `to` dates, shown only for Custom. */
function rangeParams(defaultValue: TimePreset, options: TimePreset[] = ['7d', '30d', '90d', '12m', 'all'], opts: { calendar?: boolean } = {}): BuiltInParam[] {
	const when = { key: 'range', value: 'custom' };
	return [
		{
			key: 'range',
			label: 'Time range',
			kind: 'select',
			default: defaultValue,
			options: [...RANGE_OPTIONS.filter((option) => options.includes(option.value)), { value: 'custom', label: 'Custom range' }]
		},
		{ key: 'from', label: 'From', kind: 'date', default: '', when },
		{
			key: 'to',
			label: 'To',
			kind: 'date',
			default: '',
			when,
			// #895: every custom range is local days, except plain calendar dates (`calendar`), which have no zone.
			help: opts.calendar ? 'Calendar dates, at most 2 years apart.' : 'Dates in Settings → Timezone, at most 2 years apart.'
		}
	];
}

/** The spec's time range for a `rangeParams` built-in. */
function timeRangeFor(p: ParamValues): ReportSpec['timeRange'] {
	if (p.range === 'custom') return { from: p.from!, to: p.to! };
	return { preset: p.range as TimePreset };
}

const RATE_PARAM: BuiltInParam = {
	key: 'rate',
	label: 'Open rate below',
	kind: 'number',
	default: '20',
	min: 0,
	max: 100,
	suffix: '%'
};

const SENDS_PARAM: BuiltInParam = {
	key: 'sends',
	label: 'At least this many sends',
	kind: 'number',
	default: '3',
	min: 1,
	max: 1000
};

// #358: the history reports (company_metrics_daily, list_size_daily).
const HISTORY_DAYS_PARAM: BuiltInParam = {
	key: 'days',
	label: 'Look back',
	kind: 'select',
	default: '365',
	options: [
		{ value: '90', label: 'Last 90 days' },
		{ value: '365', label: 'Last 12 months' },
		{ value: '1095', label: 'Last 3 years' }
	]
};

function historyBucketParam(withDay: boolean): BuiltInParam {
	const options = [
		{ value: 'week', label: 'Week' },
		{ value: 'month', label: 'Month' }
	];
	return { key: 'by', label: 'Per', kind: 'select', default: 'week', options: withDay ? [{ value: 'day', label: 'Day' }, ...options] : options };
}

const HISTORY_TOP = 10;

// #468: the scoring reports.
const SCORE_PARAM: BuiltInParam = { key: 'score', label: 'Score', kind: 'score', default: '', help: 'An active score (Settings → Scoring).' };
const SCORE_RANGE_PARAM: BuiltInParam = {
	key: 'range',
	label: 'Time range',
	kind: 'select',
	default: '30',
	options: [
		{ value: '7', label: 'Last 7 days' },
		{ value: '30', label: 'Last 30 days' },
		{ value: '90', label: 'Last 90 days' }
	]
};
const TOP_SCORE_CONTACTS = 25;

function noScoreResult(): ReportResult {
	const result = makeResult([col('score', 'Score', 'text', 'No score is active (Settings → Scoring).')], [], { chart: 'table' });
	result.note = 'No active score';
	return result;
}

export const DEFAULT_INTENT_PATHS = '/pricing, /contact, /services';
const MAX_PATHS = 10;

// --- the library ----------------------------------------------------------------------

export const BUILT_IN_REPORTS: readonly BuiltInDef[] = [
	// Email & campaigns
	{
		key: 'campaign-performance',
		question: 'How did each campaign do?',
		compare: 'on',
		name: 'Campaign performance',
		description:
			'Every campaign sent in the range: sent, delivered, open, click, CTOR, unsubscribe and bounce rates, complaints and replies. Counted per contact: a contact who got the original and the resend is one recipient, and an opener on either pass is one opener. Resent campaigns add the resend pass on its own.',
		folder: 'Email',
		chart: 'table',
		params: rangeParams('90d'),
		// #457: the run recounts per contact and adds the resend columns; the spec can't say
		// either, so a copy would be a different report.
		duplicable: false,
		spec: (p) =>
			parseReportSpec({
				entity: 'campaigns',
				filters: NO_FILTERS,
				entityFilters: [
					{ field: 'status', op: 'is', value: 'sent' },
					{ field: 'kind', op: 'is', value: 'campaign' }
				],
				columns: ['subject', 'recipients', 'rejected', 'delivered', 'open_rate', 'click_rate', 'ctor', 'unsub_rate', 'bounce_rate', 'spam', 'replies', 'sent_at'],
				sort: { key: 'sent_at', dir: 'desc' },
				timeRange: timeRangeFor(p),
				limit: 100,
				chart: 'table'
			}),
		// #862: the per-contact counts behind the rows are left in `memo` (never in the output) for the
		// Business review, which adds them up (clickers, hard bounces) over the period.
		run: async ({ db, viewer, memo }, spec) => perContactCampaigns(db, await runReport(db, spec, viewer), { chart: 'table', memo })
	},
	{
		key: 'campaign-comparison',
		question: 'How do my last 10 campaigns compare on opens and clicks?',
		name: 'Campaign comparison',
		description:
			"Open and click rate of the last 10 campaigns sent, newest first. Counted per contact, so a resend to non-openers doesn't lower the rate; resent campaigns add the resend pass on its own.",
		folder: 'Email',
		chart: 'bar',
		// #457: per-contact rates and resend columns come from the run, not the spec.
		duplicable: false,
		spec: () =>
			parseReportSpec({
				entity: 'campaigns',
				filters: NO_FILTERS,
				entityFilters: [
					{ field: 'status', op: 'is', value: 'sent' },
					{ field: 'kind', op: 'is', value: 'campaign' }
				],
				columns: ['subject', 'open_rate', 'click_rate', 'recipients', 'sent_at'],
				sort: { key: 'sent_at', dir: 'desc' },
				timeRange: { preset: 'all' },
				limit: 10,
				chart: 'bar'
			}),
		run: async ({ db, viewer }, spec) => {
			const result = await runReport(db, spec, viewer);
			// "Last 10" is the whole report: the count line says 10 campaigns, not "15 rows · showing first 10".
			return perContactCampaigns(db, result, { chart: 'bar', yKeys: ['open_rate', 'click_rate'], total: result.rows.length });
		}
	},
	{
		key: 'rate-trend',
		question: 'Are open and click rates going up or down?',
		name: 'Open & click rate trend',
		description: 'Weekly open and click rate over 12 months, weeks starting Monday in Settings → Timezone. Campaigns and automation emails are separate series.',
		folder: 'Email',
		chart: 'line',
		// #456: the rows come from `rateTrend` (campaign + automation series), not the
		// spec, so a copy would be a different (campaigns-only, UTC-week) report.
		duplicable: false,
		spec: () => trendSpec(),
		run: async ({ db, now }) => {
			const tz = await getTimezone(db);
			const rows = await rateTrend(db, now, tz);
			return makeResult(
				[
					col('week', 'Week', 'text', `The Monday (Settings → Timezone, ${tz}) of the week the sends fall in.`),
					col('open_rate', 'Campaign open rate', 'pct', 'Unique openers (human open or click) ÷ sent, for campaigns sent that week.'),
					col('click_rate', 'Campaign click rate', 'pct', 'Unique clickers ÷ sent, for campaigns sent that week.'),
					col('automation_open_rate', 'Automation open rate', 'pct', 'Unique openers (human open or click) ÷ sent, for automation emails whose first delivery or bounce fell in that week.'),
					col('automation_click_rate', 'Automation click rate', 'pct', 'Unique clickers ÷ sent, for automation emails whose first delivery or bounce fell in that week.'),
					col('sent', 'Campaign sent', 'count', 'Recipients Postmark accepted, for campaigns sent that week. 0 = no rate (a gap in the chart).'),
					col('automation_sent', 'Automation sent', 'count', 'Automation recipients whose first delivery or bounce fell in that week. 0 = no rate (a gap in the chart).')
				],
				rows,
				{ chart: 'line', xKey: 'week', yKeys: ['open_rate', 'click_rate', 'automation_open_rate', 'automation_click_rate'] }
			);
		}
	},
	{
		key: 'automation-email-performance',
		question: 'How is each automation email doing?',
		name: 'Automation email performance',
		description:
			'Each automation email step in flow order (sorted by automation, then step position; a deleted step last) with sent, delivered, open, click, CTOR, unsubscribe and bounce rates, complaints and replies. The range counts the emails sent in it. A/B tested steps add a row per variant.',
		folder: 'Email',
		chart: 'table',
		// #456: the run adds the Automation column and sorts by automation and step; the
		// spec can't say either, so a copy would be a different report.
		duplicable: false,
		params: rangeParams('all'),
		spec: (p) =>
			parseReportSpec({
				entity: 'campaigns',
				filters: NO_FILTERS,
				entityFilters: [{ field: 'kind', op: 'is', value: 'automation' }],
				columns: ['subject', 'recipients', 'rejected', 'delivered', 'open_rate', 'click_rate', 'ctor', 'unsub_rate', 'bounce_rate', 'spam', 'replies'],
				timeRange: timeRangeFor(p),
				limit: 200,
				chart: 'table'
			}),
		run: async ({ db, viewer, now }, spec) => {
			// Every step campaign: a step first sent long ago can still send in the range, so the
			// range applies to the recipients (campaignCounts), not to the campaign row.
			const result = await runReport(db, { ...spec, timeRange: { preset: 'all' }, limit: FETCH_ALL }, viewer);
			const ids = (result.recordIds ?? []).filter((id): id is number => id != null);
			// A preset counts from its start to now; a custom range (#456) has both ends.
			const range = spec.timeRange;
			const since = !range ? null : 'preset' in range ? rangeSince(range.preset, now) : range.from;
			const until = range && !('preset' in range) ? range.to : null;
			const { counts, variants } = await campaignCounts(db, ids, { since, until, byVariant: true });
			const info = await automationStepInfo(db, ids);
			type Item = {
				row: Record<string, unknown>;
				id: number | null;
				order: [string, number, number, number];
				automationId: number;
				stepId: number;
			};
			const items: Item[] = [];
			result.rows.forEach((source, index) => {
				const id = result.recordIds?.[index] ?? null;
				const step = id != null ? info.get(id) : undefined;
				const c = id != null ? counts.get(String(id)) : undefined;
				if ((since || until) && !c) return; // nothing sent in the range
				// A deleted step keeps its sends (automation_id stays, the step id is nulled).
				const deleted = !step?.step_id;
				const subject = deleted ? `${String(source.subject ?? '')} (deleted step)`.trim() : String(source.subject ?? '');
				const automation = step?.automation ?? '(deleted automation)';
				const base = {
					id,
					order: [automation, step?.automation_id ?? 0, step?.position ?? Number.MAX_SAFE_INTEGER, id ?? 0] as Item['order'],
					automationId: step?.automation_id ?? 0,
					stepId: step?.step_id ?? 0
				};
				const row: Record<string, unknown> = { ...source, subject, automation, variant: null };
				if (c) applyCounts(row, c);
				// #888: a rejected email has no send time, so with a range it can't be dated: blank.
				if (since || until) row.rejected = null;
				items.push({ row, ...base });
				for (const v of id != null ? (variants.get(id) ?? []) : []) {
					const vc = counts.get(`${id}:${v}`);
					if (!vc) continue;
					const vrow: Record<string, unknown> = { ...source, subject: `${subject} (variant ${v})`, automation, variant: v };
					applyCounts(vrow, vc);
					if (since || until) vrow.rejected = null;
					items.push({ row: vrow, ...base });
				}
			});
			// Stable sort, so a step's variant rows stay right under it.
			items.sort(
				(a, b) =>
					a.order[0].localeCompare(b.order[0]) || a.order[1] - b.order[1] || a.order[2] - b.order[2] || a.order[3] - b.order[3]
			);
			const page = items.slice(0, spec.limit);
			const [subjectCol, ...rest] = result.columns;
			const hasVariants = items.some((item) => item.row.variant != null);
			return makeResult(
				[
					{ ...subjectCol!, label: 'Step email' },
					col('automation', 'Automation', 'text', 'The automation the step belongs to.'),
					...(hasVariants
						? [col('variant', 'A/B variant', 'text', 'The A/B variant (recipients.ab_variant) of the sends on this row; blank = every send of the step.')]
						: []),
					...rest.map((column) =>
						column.key === 'rejected' && (since || until)
							? { ...column, definition: `${column.definition} Blank for a range other than All time: a rejected email has no send time, so it can't be dated.` }
							: column
					)
				],
				page.map((item) => item.row),
				{
					chart: 'table',
					total: items.length,
					recordIds: page.map((item) => item.id),
					links: {
						subject: page.map((item) => (item.automationId && item.stepId ? `/automations/${item.automationId}#step-node-${item.stepId}` : null)),
						automation: page.map((item) => (item.automationId ? `/automations/${item.automationId}` : null))
					}
				}
			);
		}
	},
	{
		key: 'best-send-times',
		question: 'When do people open and click?',
		name: 'Best send times',
		description:
			"How many people open or click, by weekday and hour in Settings → Timezone: each person counts once per slot, auto-opens and review / 1:1 sends are left out. The same data as the dashboard heatmap. Best-time sending uses each contact's own best hour; this is the audience-wide picture.",
		folder: 'Email',
		chart: 'heatmap',
		duplicable: false,
		params: [
			{
				key: 'days',
				label: 'Look back',
				kind: 'select',
				default: '90',
				options: [
					{ value: '30', label: 'Last 30 days' },
					{ value: '90', label: 'Last 90 days' },
					{ value: '180', label: 'Last 180 days' }
				]
			}
		],
		spec: () => placeholderSpec('heatmap'),
		run: async ({ db, params, now }) => {
			const tz = await getTimezone(db);
			const heat = await engagementHeatmap(db, tz, now, Number(params.days) || 90);
			// The full 7 × 24 grid, Monday first, so the API has every weekday and hour.
			const rows: Record<string, unknown>[] = [];
			for (const day of HEAT_DAYS) {
				for (let hour = 0; hour < 24; hour++) {
					const n = heat.grid[day.dow]?.[hour] ?? 0;
					rows.push({ weekday: day.label, hour, count: n, pct: reportPct(n, heat.total) });
				}
			}
			const top = rows
				.map((row, index) => ({ row, index }))
				.filter(({ row }) => Number(row.count) > 0)
				.sort((a, b) => Number(b.row.count) - Number(a.row.count) || a.index - b.index)
				.slice(0, 5)
				.map(({ row }) => ({ slot: `${row.weekday} ${hourLong(Number(row.hour))}`, count: row.count, pct: row.pct }));
			const countCol = col(
				'count',
				'People',
				'count',
				'Distinct people with a real open or click in that hour. Proxy (Apple MPP) opens are left out, like the dashboard heatmap.'
			);
			const pctCol = col('pct', 'Share', 'pct', 'That slot ÷ everyone who opened or clicked in the window (a person can be in several slots).');
			const result = makeResult(
				[col('weekday', 'Weekday', 'text', `Weekday in ${tz}.`), col('hour', 'Hour', 'count', `Hour of the day (0–23) in ${tz}.`), countCol, pctCol],
				rows,
				{
					chart: 'heatmap',
					xKey: 'weekday',
					yKey: 'count',
					truncated: false,
					heatmap: { tz, days: heat.days, proxySkipped: heat.proxySkipped, truncated: heat.truncated, total: heat.total }
				}
			);
			result.secondary = { title: 'Top 5 slots', columns: [col('slot', 'Time slot', 'text', `Weekday and hour in ${tz}.`), countCol, pctCol], rows: top };
			if (heat.truncated) result.note = HEAT_SAMPLED_NOTE;
			return result;
		}
	},

	// Contacts & engagement
	{
		key: 'most-active-contacts',
		question: 'Who engages with us the most?',
		name: 'Most active contacts',
		description: 'Top 100 contacts by engagement score, with opens, clicks, replies, site visits (90 days) and last activity.',
		folder: 'Contacts',
		chart: 'table',
		spec: () =>
			parseReportSpec({
				entity: 'contacts',
				filters: NO_FILTERS,
				columns: ['email', 'name', 'engagement_score', 'opens', 'clicks', 'replies', 'site_visits', 'days_since_engagement', 'last_site_visit'],
				sort: { key: 'engagement_score', dir: 'desc' },
				limit: 100,
				chart: 'table'
			})
	},
	{
		key: 'least-active-contacts',
		question: 'Who gets our emails but rarely opens them?',
		name: 'Least active contacts',
		description: 'Subscribed contacts sent at least 3 campaigns, lowest open rate first, then the oldest last engagement.',
		folder: 'Contacts',
		chart: 'table',
		duplicable: true,
		spec: () =>
			parseReportSpec({
				entity: 'contacts',
				filters: { match: 'all', rules: [{ field: 'subscribed', op: 'yes' }] },
				columns: ['email', 'name', 'sent', 'open_rate', 'click_rate', 'days_since_engagement', 'last_open'],
				sort: { key: 'open_rate', dir: 'asc' },
				thresholds: { minSent: 3 },
				limit: 100,
				chart: 'table'
			}),
		run: async ({ db, viewer }, spec) => {
			const all = await runReport(db, { ...spec, limit: FETCH_ALL }, viewer);
			return refine(all, spec, {
				sort: (a, b) => nullsLast(a.open_rate, b.open_rate, 1) || staleFirst(a.days_since_engagement, b.days_since_engagement)
			});
		}
	},
	{
		key: 'below-open-rate',
		question: 'Which contacts open less than they should?',
		name: 'Below an open-rate threshold',
		description: 'Contacts whose open rate is under X% after at least N sends. Someone sent only one-to-one email has no open rate and is not listed.',
		folder: 'Contacts',
		chart: 'table',
		duplicable: true,
		params: [RATE_PARAM, SENDS_PARAM],
		spec: (p) =>
			parseReportSpec({
				entity: 'contacts',
				filters: NO_FILTERS,
				columns: ['email', 'name', 'sent', 'unique_opens', 'open_rate', 'last_open'],
				sort: { key: 'open_rate', dir: 'asc' },
				thresholds: { minSent: Number(p.sends) },
				limit: 100,
				chart: 'table'
			}),
		run: async ({ db, viewer, params }, spec) => {
			const all = await runReport(db, { ...spec, limit: FETCH_ALL }, viewer);
			const rate = Number(params.rate);
			// #888: the Open rate column's own figure (human opens ÷ campaigns), not opens ÷ emails. No
			// rate (only one-to-one mail, or not worked out yet) is not a low rate: never listed.
			return refine(all, spec, { keep: (row) => row.open_rate != null && num(row.open_rate) < rate });
		}
	},
	{
		key: 'clients-not-opening',
		question: 'Which clients have stopped opening our emails?',
		name: 'Clients not opening',
		description: 'Contacts linked to a company or tagged Client whose open rate is under X%, or who haven\'t opened in N days. Only people sent a campaign or automation email count: someone sent only one-to-one email has no open rate.',
		folder: 'Contacts',
		chart: 'table',
		duplicable: true,
		params: [
			RATE_PARAM,
			{ key: 'days', label: 'Or no open in', kind: 'number', default: '60', min: 1, max: 365, suffix: 'days' }
		],
		spec: () =>
			parseReportSpec({
				entity: 'contacts',
				filters: {
					match: 'any',
					rules: [
						{ field: 'company_id', op: 'exists' },
						{ field: 'tag', op: 'is', value: 'Client' }
					]
				},
				columns: ['email', 'name', 'sent', 'unique_opens', 'open_rate', 'last_open'],
				sort: { key: 'open_rate', dir: 'asc' },
				thresholds: { minSent: 1 },
				limit: 100,
				chart: 'table'
			}),
		run: async ({ db, viewer, params, now }, spec) => {
			const all = await runReport(db, { ...spec, limit: FETCH_ALL }, viewer);
			const rate = Number(params.rate);
			const days = Number(params.days);
			const result = refine(all, spec, {
				keep: (row) => {
					// #888: no rate (only one-to-one mail, or not worked out yet) says nothing about opening.
					if (row.open_rate == null) return false;
					if (num(row.open_rate) < rate) return true;
					const age = ageDays(row.last_open, now);
					return age == null || age > days;
				}
			});
			const companies = await companyNames(db, (result.recordIds ?? []).filter((id): id is number => id != null));
			const rows = result.rows.map((row, index) => ({ ...row, company: companies.get(result.recordIds?.[index] ?? 0) ?? null }));
			const [email, name, ...rest] = result.columns;
			return {
				...result,
				columns: [email!, name!, col('company', 'Company', 'text', 'The linked company, else the company text on the contact.'), ...rest],
				rows
			};
		}
	},
	{
		key: 'never-opened',
		question: 'Who has never opened an email from us?',
		name: 'Never opened',
		description: 'Contacts sent at least 3 emails with no real opens and no clicks (automatic opens don\'t count; a click proves an open).',
		folder: 'Contacts',
		chart: 'table',
		duplicable: true,
		spec: () =>
			parseReportSpec({
				entity: 'contacts',
				filters: NO_FILTERS,
				columns: ['email', 'name', 'sent', 'opens', 'clicks', 'created'],
				sort: { key: 'sent', dir: 'desc' },
				thresholds: { minSent: 3 },
				limit: 100,
				chart: 'table'
			}),
		run: async ({ db, viewer }, spec) => {
			const all = await runReport(db, { ...spec, limit: FETCH_ALL }, viewer);
			// #888: a click proves an open, so someone who clicked has opened.
			return refine(all, spec, { keep: (row) => num(row.opens) <= 0 && num(row.clicks) <= 0 });
		}
	},
	{
		key: 'going-cold',
		question: 'Who has gone cold this month?',
		name: 'Going cold',
		description: 'Subscribed contacts who moved down into cool or cold in the last 30 days, the same list as the dashboard card.',
		folder: 'Contacts',
		chart: 'table',
		duplicable: false,
		spec: () =>
			parseReportSpec({
				entity: 'contacts',
				filters: NO_FILTERS,
				columns: ['email', 'name', 'engagement_tier', 'engagement_score'],
				limit: 500,
				chart: 'table'
			}),
		run: async ({ db, now }, spec) => {
			const cold = await goingCold(db, { limit: spec.limit, now });
			return makeResult(
				[
					col('email', 'Email', 'text', 'The contact email address.'),
					col('name', 'Name', 'text', 'The contact name.'),
					col('prev_tier', 'Was', 'text', 'The tier before the last change.'),
					col('tier', 'Now', 'text', 'The current engagement tier.'),
					col('tier_changed_at', 'Changed', 'date', 'When the tier changed (contact_engagement.tier_changed_at).'),
					col('score', 'Engagement score', 'count', 'The 0–100 engagement score.')
				],
				cold.contacts.map((contact) => ({
					email: contact.email,
					name: contact.name,
					prev_tier: tierLabel(contact.prev_tier),
					tier: tierLabel(contact.tier),
					tier_changed_at: contact.tier_changed_at,
					score: contact.score
				})),
				{ chart: 'table', total: cold.total, recordIds: cold.contacts.map((contact) => contact.id) }
			);
		}
	},
	{
		key: 'tier-mix',
		question: 'How is engagement across our audience changing?',
		name: 'Engagement tier mix over time',
		description:
			'Contacts per engagement tier from the daily snapshots, unsubscribed and archived people included (so it adds up to more than your subscribers). The trend starts with the first snapshot.',
		folder: 'Contacts',
		chart: 'line',
		duplicable: false,
		params: [
			{
				key: 'days',
				label: 'Look back',
				kind: 'select',
				default: '90',
				options: [
					{ value: '30', label: 'Last 30 days' },
					{ value: '90', label: 'Last 90 days' },
					{ value: '365', label: 'Last 12 months' }
				]
			},
			{
				key: 'tier',
				label: 'Chart',
				kind: 'select',
				default: 'hot',
				options: TIERS.map((tier) => ({ value: tier, label: TIER_LABELS[tier] }))
			}
		],
		spec: () => placeholderSpec('line'),
		run: async ({ db, params, now }) => {
			const trend = await tierTrend(db, now, Number(params.days) || 90);
			const rows: Record<string, unknown>[] = [];
			trend.days.forEach((day, index) => {
				if (trend.series.hot[index] == null) return;
				const row: Record<string, unknown> = { day };
				for (const tier of TIERS) row[tier] = trend.series[tier][index];
				rows.push(row);
			});
			const yKey = isTier(params.tier) ? params.tier : 'hot';
			return makeResult(
				[
					col('day', 'Day', 'text', 'The UTC day of the snapshot.'),
					...TIERS.map((tier) => col(tier, TIER_LABELS[tier], 'count', `Contacts in the ${TIER_LABELS[tier]} tier that day (engagement_tier_daily), unsubscribed and archived people included.`))
				],
				rows,
				{ chart: 'line', xKey: 'day', yKey }
			);
		}
	},
	// Scoring (#468): the named scores of #466.
	{
		key: 'score-distribution',
		question: 'How are contacts spread across a score?',
		name: 'Score distribution',
		description:
			'How many contacts sit in each band of a score (10-point buckets when the score has no bands), with the top 25 contacts by value. Archived contacts are left out; a contact with no points counts as 0.',
		folder: 'Contacts',
		chart: 'bar',
		duplicable: false,
		params: [SCORE_PARAM],
		spec: () => placeholderSpec('bar'),
		run: async ({ db, params }) => {
			const score = await pickScore(db, params.score);
			if (!score) return noScoreResult();
			const dist = await scoreDistribution(db, score, TOP_SCORE_CONTACTS);
			const banded = score.bands.length > 0;
			const result = makeResult(
				[
					col('band', banded ? 'Band' : 'Points', 'text', banded ? `The band of ${score.name} (Settings → Scoring).` : `10-point buckets of ${score.name}.`),
					col('range', 'Range', 'text', 'The values the band covers.'),
					col('contacts', 'Contacts', 'count', 'Active (unarchived) contacts whose current value falls in the band.'),
					col('share', 'Share', 'pct', 'That band ÷ every active contact.')
				],
				dist.rows.map((row) => ({ band: row.label, range: row.range, contacts: row.contacts, share: row.share })),
				{ chart: 'bar', xKey: 'band', yKey: 'contacts' }
			);
			result.rowLabel = { one: banded ? 'band' : 'bucket', many: banded ? 'bands' : 'buckets' };
			result.note = `${score.name} · ${dist.total} contact${dist.total === 1 ? '' : 's'}`;
			if (dist.top.length) {
				result.secondary = {
					title: `Top ${TOP_SCORE_CONTACTS} by ${score.name}`,
					columns: [
						col('email', 'Email', 'text', 'The contact email address.'),
						col('name', 'Name', 'text', 'The contact name.'),
						col('value', 'Value', 'count', `The current ${score.name} value (contact_scores).`),
						col('band', 'Band', 'text', 'The band that value falls in.')
					],
					rows: dist.top.map((c) => ({ email: c.email, name: c.name, value: c.value, band: c.band })),
					links: { email: dist.top.map((c) => `/contacts/${c.contact_id}`) }
				};
			}
			return result;
		}
	},
	{
		key: 'score-movers',
		question: 'Whose score moved the most?',
		name: 'Score movers',
		description:
			'Contacts whose score changed the most, up or down, in the range: points earned in it minus points that expired in it, from the score ledger. Shows the current value and the rule that contributed most.',
		folder: 'Contacts',
		chart: 'table',
		duplicable: false,
		params: [SCORE_PARAM, SCORE_RANGE_PARAM],
		spec: () => placeholderSpec('table'),
		run: async ({ db, params, now }, spec) => {
			const score = await pickScore(db, params.score);
			if (!score) return noScoreResult();
			const days = Number(params.range) || 30;
			const movers = await scoreMovers(db, score, days, now, spec.limit);
			const result = makeResult(
				[
					col('email', 'Email', 'text', 'The contact email address.'),
					col('name', 'Name', 'text', 'The contact name.'),
					col('value', 'Now', 'count', `The current ${score.name} value.`),
					col('delta', 'Change', 'count', `Points earned in the range and still held, minus points that expired in the range.${score.decay_mode === 'half_life' ? ' Half-life decay is not included.' : ''} A condition rule's points that went away when the contact stopped matching aren't in the ledger.`),
					col('top_rule', 'Main rule', 'text', `The rule that moved the value most in the same direction ("${MANUAL_LABEL}" = admin adjustments).`),
					col('top_rule_points', 'Rule points', 'count', 'That rule’s share of the change.')
				],
				movers.rows,
				{ chart: 'table', total: movers.total, links: { email: movers.rows.map((m) => `/contacts/${m.contact_id}`) } }
			);
			result.rowLabel = { one: 'contact', many: 'contacts' };
			return result;
		}
	},
	{
		key: 'score-rule-activity',
		question: 'Which scoring rules award the most points?',
		name: 'Score rule activity',
		description:
			'One row per rule of a score: points awarded in the range, how many awards and contacts, and the rule’s share of all points awarded — which rules actually do the work.',
		folder: 'Contacts',
		chart: 'bar',
		duplicable: false,
		params: [SCORE_PARAM, SCORE_RANGE_PARAM],
		spec: () => placeholderSpec('bar'),
		run: async ({ db, params, now }) => {
			const score = await pickScore(db, params.score);
			if (!score) return noScoreResult();
			const rows = await scoreRuleActivity(db, score, Number(params.range) || 30, now);
			const result = makeResult(
				[
					col('rule', 'Rule', 'text', `A rule of ${score.name}${rows.some((r) => r.rule_id == null) ? `, plus "${MANUAL_LABEL}"` : ''}.`),
					col('kind', 'Kind', 'text', 'Event (per action), condition (while the contact matches) or manual.'),
					col('rule_points', 'Points per award', 'count', 'The rule’s points setting.'),
					col('awarded', 'Points awarded', 'count', 'Sum of the ledger rows the rule earned in the range (expired ones included).'),
					col('awards', 'Awards', 'count', 'Ledger rows earned in the range.'),
					col('contacts', 'Contacts', 'count', 'Distinct active contacts awarded in the range.'),
					col('share', 'Share', 'pct', 'This rule’s points ÷ all points awarded in the range (by size, so minus points count too).')
				],
				rows.map((r) => ({ ...r, rule: r.active ? r.rule : `${r.rule} (off)` })),
				{ chart: 'bar', xKey: 'rule', yKey: 'awarded' }
			);
			result.rowLabel = { one: 'rule', many: 'rules' };
			return result;
		}
	},
	{
		key: 'new-contacts-by-week',
		question: 'How many new contacts do we get each week?',
		compare: 'on',
		name: 'New contacts by week',
		description:
			'Contacts created each week (UTC Monday) over the last 12 months, counting every contact that still exists, including those who unsubscribed or were archived since. The Contacts page’s New in period tile counts active contacts only, so it can read lower.',
		folder: 'Contacts',
		chart: 'line',
		// #827: the count includes unsubscribed and archived contacts, which a saved report can't say.
		allContacts: true,
		duplicable: false,
		spec: () =>
			parseReportSpec({
				entity: 'contacts',
				filters: NO_FILTERS,
				columns: ['contacts'],
				groupBy: 'week',
				sort: { key: 'week', dir: 'asc' },
				timeRange: { preset: '12m' },
				limit: 60,
				chart: 'line'
			})
	},
	{
		key: 'new-contacts-by-source',
		question: 'Where do new contacts come from?',
		compare: 'on',
		name: 'New contacts by source',
		description:
			'Contacts created in the range, counted by source, including those who unsubscribed or were archived since. The Contacts page’s New in period tile counts active contacts only, so it can read lower.',
		folder: 'Contacts',
		chart: 'bar',
		allContacts: true,
		duplicable: false,
		params: rangeParams('90d'),
		spec: (p) =>
			parseReportSpec({
				entity: 'contacts',
				filters: NO_FILTERS,
				columns: ['contacts'],
				groupBy: 'source',
				sort: { key: 'contacts', dir: 'desc' },
				timeRange: timeRangeFor(p),
				limit: 100,
				chart: 'bar'
			})
	},
	{
		key: 'custom-field-breakdown',
		question: 'How do contacts split by a custom field?',
		name: 'Breakdown by custom field',
		description: 'Pick a custom field: contacts and open rate for each of its values.',
		folder: 'Contacts',
		chart: 'bar',
		duplicable: (p) => p.field !== '',
		params: [{ key: 'field', label: 'Custom field', kind: 'field', default: '', help: 'A key in the contact\'s custom fields.' }],
		spec: (p) =>
			parseReportSpec({
				entity: 'contacts',
				filters: NO_FILTERS,
				columns: ['contacts', 'open_rate'],
				...(p.field ? { groupBy: `field:${p.field}` } : {}),
				sort: { key: 'contacts', dir: 'desc' },
				limit: 100,
				chart: 'bar'
			}),
		run: async ({ params }) => {
			if (params.field) return null;
			return makeResult(
				[
					col('value', 'Value', 'text', 'The custom field value.'),
					col('contacts', 'Contacts', 'count', 'How many contacts have that value.'),
					col('open_rate', 'Open rate', 'pct', 'Campaigns opened (a human open or a click) ÷ campaigns sent (broadcasts and automation emails, a resend counted once), pooled over the contacts with that value.')
				],
				[],
				{ chart: 'bar' }
			);
		}
	},

	{
		key: 'signup-cohorts',
		question: 'Do new contacts stay engaged?',
		name: 'Engagement by signup month',
		description: `One row per month contacts were added (the last ${COHORT_MONTHS}, Settings → Timezone), then the share of them who clicked an email, replied or submitted a form in each month since. Blank: a month not reached yet, or before the activity history starts. Counts contacts that still exist.`,
		folder: 'Contacts',
		chart: 'table',
		duplicable: false,
		audience: false,
		spec: () => placeholderSpec('table'),
		run: async ({ db, now }) => {
			const tz = await getTimezone(db);
			const cohorts = await signupCohorts(db, now, tz);
			const months = Array.from({ length: COHORT_MONTHS }, (_, k) => k);
			const activeText =
				'A real click on any email (never a scanner), a reply (not one marked automatic), or a form submission that added or updated them, after the moment they were added.';
			const monthText = (k: number) => (k === 0 ? 'in the month they were added' : `${k} calendar month${k === 1 ? '' : 's'} later`);
			const columns: ReportColumn[] = [
				col('cohort', 'Added in', 'text', 'The calendar month the contact was added (Settings → Timezone).'),
				{ ...col('added', 'Contacts added', 'count', 'Contacts added that month that still exist, unsubscribed and archived included.'), short: 'Added' },
				...months.map((k) =>
					({ ...col(`m${k}`, `Month ${k}`, 'pct', `Share of the month's contacts active ${monthText(k)}, whole percent. ${activeText} Blank: not reached yet, or before the history starts.`), short: `M${k}` })
				),
				{
					...col(
						'still_subscribed',
						'Still subscribed today',
						'pct',
						'Share of the month’s contacts subscribed today and not archived (not at the end of any month; pending opt-ins are not subscribed), whole percent.'
					),
					short: 'Subscribed today'
				},
				...months.map((k) => ({ ...col(`m${k}_people`, `Month ${k} (people)`, 'count', `People active in Month ${k}.`), exportOnly: true })),
				{ ...col('still_subscribed_people', 'Still subscribed today (people)', 'count', 'People subscribed today and not archived.'), exportOnly: true }
			];
			const whole = (n: number, d: number) => (d ? Math.round((n / d) * 100) : null);
			const rows = cohorts.rows.map((r) => {
				const row: Record<string, unknown> = { cohort: r.cohort, added: r.added };
				r.active.forEach((n, k) => {
					row[`m${k}`] = n == null || !r.added ? null : whole(n, r.added);
					row[`m${k}_people`] = n == null || !r.added ? null : n;
				});
				row.still_subscribed = whole(r.subscribed, r.added);
				row.still_subscribed_people = r.added ? r.subscribed : null;
				return row;
			});
			const result = makeResult(columns, rows, { chart: 'table' });
			result.rowLabel = { one: 'month', many: 'months' };
			const start = cohorts.historyDay;
			const method = 'Counts contacts that still exist: a deleted contact is in no month.';
			const status = start ? `Activity history starts on ${start}: months before it are blank, never 0.` : 'No click, reply or form submission is recorded yet, so every month is blank.';
			result.notices = [method, status];
			result.noticeLayout = { status: [status], method: [method] };
			const cut = formsCutBefore(await formRetentions(db, { from: cohorts.windowStart, to: sqliteTime(now) }, now), cohorts.windowStart);
			return withWarnings(
				result,
				cut.map((form) => `${formCutText(form).replace(/, so this period is incomplete\.$/, '')}: its earlier submissions are missing from these months (clicks and replies still count).`)
			);
		}
	},
	{
		key: 'audience-growth',
		question: 'Is our audience growing, and who are we losing?',
		compare: 'on',
		compareKey: (p) => growthBucket(p),
		compareZone: true,
		// #854: #843 already marks a period still in progress (or cut) as partial, with no change. A
		// period that is over but counted short because the tier pass fell behind gets n/a for its
		// two tier cells (matched by `rowKeys` = the period) and a note.
		compareLimits: async ({ db, params, now, windows }) => {
			const state = await tierHistoryState(db);
			if (!state) return {};
			const tz = windows.zone ?? (await getTimezone(db));
			const bucket = growthBucket(params);
			const span = windowSpan(windows.current, tz);
			const plans = tierPeriods(growthPeriods(span.fromDay, span.toDay, bucket), bucket, span, state);
			const short = tierShortPeriods(plans, localDayOf(now.getTime(), tz));
			if (!short.length) return {};
			return {
				notes: [
					`Went quiet and Came back are counted only through ${state.day} (the daily tier pass fell behind), so for a period with a later day they read n/a: a count so far is not like for like with the whole period before`
				],
				rows: { keys: short, columns: ['went_quiet', 'came_back'] }
			};
		},
		name: 'Audience growth',
		description:
			'Per day, week or month (Settings → Timezone): contacts added as subscribers, people lost by unsubscribing, a hard bounce, a spam complaint or another suppression (each person once per period in the total), and net = added − lost. Once the daily tier record has started, also who went quiet (hot or warm to cool or cold) and who came back. Also, as one line for today: how many subscribed contacts are cool or cold. Deleted contacts are in none of the columns.',
		folder: 'Contacts',
		chart: 'line',
		duplicable: false,
		audience: false,
		params: [
			{
				key: 'by',
				label: 'Per',
				kind: 'select',
				default: 'week',
				options: [
					{ value: 'day', label: 'Day' },
					{ value: 'week', label: 'Week' },
					{ value: 'month', label: 'Month' }
				]
			},
			...rangeParams('90d', ['7d', '30d', '90d', '12m'])
		],
		spec: (p) =>
			parseReportSpec({
				entity: 'pipeline',
				filters: NO_FILTERS,
				columns: ['cards'],
				...(growthBucket(p) === 'day' ? {} : { groupBy: growthBucket(p) }),
				timeRange: timeRangeFor(p),
				limit: 100,
				chart: 'line'
			}),
		run: async ({ db, params, now, memo, zone }, spec) => {
			const bucket = growthBucket(params);
			const { from, to } = boundsOf(spec.timeRange, now);
			const tz = zone ?? (await getTimezone(db));
			const rows = await audienceGrowth(db, { from, to }, bucket, tz);
			// Today's level, read once per run (a compared run's previous pass reuses it).
			if (!memo.has(QUIET_MEMO)) memo.set(QUIET_MEMO, await quietToday(db));
			const quiet = memo.get(QUIET_MEMO) as Awaited<ReturnType<typeof quietToday>>;
			// #854: Went quiet / Came back from the daily tier record, only once it has started.
			if (!memo.has(TIER_STATE_MEMO)) memo.set(TIER_STATE_MEMO, await tierHistoryState(db));
			const tierState = memo.get(TIER_STATE_MEMO) as TierHistoryState | null;
			// Whole local days: a period the range cuts part way through a day counts that whole day, and a
			// period still in progress counts through the last recorded day. The current window's pass
			// runs first and leaves its first day; the previous window stops the day before it, so the
			// day where the two windows meet counts in the current one only.
			const firstDay = windowSpan({ from, to }, tz).fromDay;
			const currentFirst = memo.get(TIER_FIRST_DAY_MEMO) as string | undefined;
			if (currentFirst === undefined) memo.set(TIER_FIRST_DAY_MEMO, firstDay);
			const toDayMax = currentFirst !== undefined && firstDay < currentFirst ? addDays(currentFirst, -1) : undefined;
			const tiers = tierState ? await tierCountsForWindow(db, rows.map((r) => r.period), bucket, { from, to }, now, tz, tierState, toDayMax) : null;
			const tierColumns: ReportColumn[] = tiers
				? [
						windowed(
							col(
								'went_quiet',
								'Went quiet',
								'count',
								`Contacts whose net move in the period took them from hot or warm (before their first change recorded in the period) to cool or cold (after their last one), subscribed at both ends: an unsubscribe or a resubscribe is not a move here (unsubscribes are in Lost). Contacts still subscribed today and not archived only, so a past period's count can drop later when someone unsubscribes or is archived. Someone who went quiet and came back in the period is in neither. A tier override (by hand, an automation, the assistant or the API) and a change to the scoring settings move tiers too, and count. ${TIER_DATING} ${TIER_BLANK_DEFINITION}`
							)
						),
						windowed(
							col(
								'came_back',
								'Came back',
								'count',
								`The reverse of Went quiet: a net move from cool or cold (before the first change recorded in the period) to hot or warm (after the last one), subscribed at both ends, so resubscribing is not coming back. Contacts still subscribed today and not archived only, so a past period's count can drop later when someone unsubscribes or is archived. Tier overrides and scoring changes count as moves. ${TIER_BLANK_DEFINITION}`
							)
						)
					]
				: [];
			const lost = (key: string, label: string, definition: string) =>
				windowed(col(key, label, 'count', `${definition} Contacts that still exist, each once per period.`));
			const result = makeResult(
				[
					col(bucket, bucket === 'day' ? 'Day' : bucket === 'week' ? 'Week (Monday)' : 'Month', 'text', 'The period, in Settings → Timezone.'),
					windowed(
						col(
							'added',
							'Added as subscribers',
							'count',
							'Contacts added in the period who were subscribed after being added: subscribed today, or with an unsubscribe, hard bounce or spam complaint recorded since. Whether a contact was subscribed at the moment it was added is not recorded.'
						)
					),
					lost('lost_unsub', 'Unsubscribed', 'An unsubscribe that was their own choice (the Unsubscribe reasons rule).'),
					lost('lost_bounce', 'Hard bounced', 'A hard bounce event, or the hard bounce row the webhook or the suppression sync wrote.'),
					lost('lost_spam', 'Spam complaint', 'A spam complaint event, or its row.'),
					lost('lost_other', 'Other suppression', 'Another Postmark suppression the sync recorded.'),
					lost('lost_total', 'Lost (total)', 'Everyone lost in the period, once each: the causes can add up to more when one person has two.'),
					{
						...col('net', 'Net', 'count', 'Added as subscribers − Lost (total), people: can be below zero. It does not count people who came back: a resubscribe is not an add.'),
						windowed: false,
						notComparable: NET_NOT_COMPARED
					},
					...tierColumns
				],
				rows.map((r) => {
					const row: Record<string, unknown> = { ...r, [bucket]: r.period };
					if (tiers) {
						const counts = tiers.counts.get(r.period) ?? null;
						row.went_quiet = counts ? counts.went_quiet : null;
						row.came_back = counts ? counts.came_back : null;
					}
					return row;
				}),
				{ chart: 'line', xKey: bucket, yKeys: ['added', 'lost_total', 'net'] }
			);
			result.rowLabel = { one: bucket, many: `${bucket}s` };
			// #854: rows matched by period, for the n/a cells of a period counted short (compareLimits).
			result.rowKeys = rows.map((r) => r.period);
			const todayValue = `Cool or cold today: ${quiet.quiet.toLocaleString('en-US')} of ${quiet.subscribed.toLocaleString('en-US')} subscribed contacts`;
			const today = `${todayValue}.`;
			const todayNote = tierState ? "Today's figure, not a period figure, never compared." : 'Today only, never compared: who went quiet in each period is not recorded.';
			const method = [
				'Deleted contacts leave no record and are in none of the columns.',
				'Whether a contact was still subscribed when a bounce, complaint or unsubscribe was recorded is not kept, so Lost can count someone who had already left, and a bounce whose event and suppression row fall on either side of a period edge counts in both periods.'
			];
			const notStarted = 'Went quiet and Came back appear once the daily tier record has started (the first daily engagement pass records the starting point).';
			result.notices = [
				...method,
				`${today} ${todayNote}`,
				...(tierState && tiers ? tierHistoryNotices(tierState, 'Went quiet and Came back', tiers) : [notStarted])
			];
			// #849: the page shows status lines in one box, method notes under How these are calculated,
			// and today's count as a stat line.
			const tierLayout = tierState && tiers ? tierHistoryLayout(tierState, 'Went quiet and Came back', tiers) : { status: [notStarted], method: [] };
			result.noticeLayout = {
				status: tierLayout.status,
				method: [...method, ...tierLayout.method],
				today: { value: todayValue, note: todayNote }
			};
			return result;
		}
	},
	{
		key: 'score-band-changes',
		question: 'How are contacts moving between engagement tiers?',
		name: 'Score band changes',
		description:
			'Per week (Monday, Settings → Timezone), from the daily tier record: tier changes, contacts who changed, moves up and down the Hot > Warm > Cool > Cold ladder, who went quiet and who came back, plus moves from each tier to each other. Unsubscribes and resubscribes are left out (Audience growth counts unsubscribes). Counts only. Weeks before the first recorded day or touching a gap are blank; a week the range cuts short or still in progress shows a count so far.',
		folder: 'Contacts',
		chart: 'table',
		// The weeks are local (custom dates read as local days); there is no comparison.
		compareZone: true,
		duplicable: false,
		audience: false,
		params: rangeParams('90d', ['30d', '90d', '12m']),
		spec: (p) =>
			parseReportSpec({
				entity: 'pipeline',
				filters: NO_FILTERS,
				columns: ['cards'],
				groupBy: 'week',
				timeRange: timeRangeFor(p),
				limit: 100,
				chart: 'table'
			}),
		run: async ({ db, now, zone }, spec) => {
			const tz = zone ?? (await getTimezone(db));
			const w = boundsOf(spec.timeRange, now);
			const state = await tierHistoryState(db);
			const blank =
				'Blank, never 0, only when the week starts before the first recorded day, includes a day in a gap the report names, or has no day recorded yet (it starts today). A week the range cuts short counts the days inside the range, and a week in progress counts through the last recorded day; the notices name both.';
			const unsub = 'A move where the contact was unsubscribed before or after it (an unsubscribe or a resubscribe) is left out; unsubscribes are counted on Audience growth.';
			const overrides = 'A tier override (by hand, an automation, the assistant or the API) and a change to the scoring settings move tiers too, and count.';
			const columns: ReportColumn[] = [
				col('week', 'Week (Monday)', 'text', `The week, in Settings → Timezone. ${TIER_DATING}`),
				col('moves', 'Moves', 'count', `Tier changes recorded that week (a contact at most once a day), every contact that still exists. ${unsub} ${overrides} ${blank}`),
				col('contacts', 'Contacts', 'count', `Distinct contacts with a move counted in Moves that week. ${blank}`),
				col('moved_up', 'Moved up', 'count', `Moves up the Hot > Warm > Cool > Cold ladder. A move into or out of New or Never is in neither Moved up nor Moved down. ${unsub} ${blank}`),
				col('moved_down', 'Moved down', 'count', `Moves down the Hot > Warm > Cool > Cold ladder. ${unsub} ${blank}`),
				col('went_quiet', 'Went quiet', 'count', `The net move of the week: hot or warm before its first change, cool or cold after its last one, subscribed at both ends; contacts still subscribed today and not archived, so a past week's count can drop later when someone unsubscribes or is archived. ${blank}`),
				col('came_back', 'Came back', 'count', `The net move of the week: cool or cold before its first change, hot or warm after its last one, subscribed at both ends; contacts still subscribed today and not archived, so a past week's count can drop later. ${blank}`)
			];
			if (!state) {
				const empty = makeResult(columns, [], { chart: 'table' });
				empty.rowLabel = { one: 'week', many: 'weeks' };
				empty.notices = ['The daily tier record has not started yet: the first daily engagement pass records the starting point, and changes are recorded from the next day.'];
				empty.noticeLayout = { status: [...empty.notices], method: [] };
				return empty;
			}
			const { fromDay, toDay } = windowSpan(w, tz);
			const keys = growthPeriods(fromDay, toDay, 'week');
			// A week the range cuts short counts the days inside the range, and the notices say so.
			const tiers = await tierCountsForWindow(db, keys, 'week', w, now, tz, state);
			const rows = keys.map((week) => {
				const c = tiers.counts.get(week) ?? null;
				const row: Record<string, unknown> = { week };
				for (const key of BAND_COUNT_KEYS) row[key] = c ? c[key] : null;
				return row;
			});
			const result = makeResult(columns, rows, { chart: 'table' });
			result.rowLabel = { one: 'week', many: 'weeks' };
			result.notices = [...tierHistoryNotices(state, 'These numbers', tiers, 'these numbers'), ...partialWeekNotices(tiers)];
			// #849: one short box of status lines above the table; the counting rules under How these are calculated.
			const tierLayout = tierHistoryLayout(state, 'These numbers', tiers, 'these numbers');
			result.noticeLayout = { status: [...tierLayout.status, ...partialWeekNotices(tiers)], method: tierLayout.method };
			const pairs = await tierMovesByPair(
				db,
				tiers.plans.filter((p) => p.blank === null).map((p) => p.period)
			);
			if (pairs.length) {
				const label = (tier: string) => (isTier(tier) ? TIER_LABELS[tier] : tier);
				result.secondary = {
					title: 'Moves by tier',
					columns: [
						col('from_tier', 'From', 'text', 'The tier at the pass before.'),
						col('to_tier', 'To', 'text', 'The tier at the pass that recorded the change.'),
						col('moves', 'Moves', 'count', 'Tier changes recorded in the weeks above that have numbers, unsubscribes and resubscribes left out.')
					],
					rows: pairs.map((p) => ({ from_tier: label(p.from_tier), to_tier: label(p.to_tier), moves: p.moves }))
				};
			}
			return result;
		}
	},

	// Site activity
	{
		key: 'top-pages',
		question: 'Which pages do known contacts visit most?',
		compare: 'on',
		name: 'Top pages',
		description: 'Page views and unique known contacts per page.',
		folder: 'Site',
		chart: 'bar',
		params: rangeParams('30d', ['7d', '30d', '90d', '12m']),
		spec: (p) =>
			parseReportSpec({
				entity: 'site_pages',
				filters: NO_FILTERS,
				columns: ['views', 'unique_contacts'],
				groupBy: 'path',
				sort: { key: 'views', dir: 'desc' },
				timeRange: timeRangeFor(p),
				limit: 100,
				chart: 'bar'
			})
	},
	{
		key: 'high-intent-visitors',
		question: 'Who looked at our buying pages recently?',
		name: 'High-intent visitors',
		description: 'Contacts who viewed a page whose path contains one of the patterns in the last N days.',
		folder: 'Site',
		chart: 'table',
		params: [
			{ key: 'paths', label: 'Path contains (comma-separated)', kind: 'text', default: DEFAULT_INTENT_PATHS },
			{ key: 'days', label: 'In the last', kind: 'number', default: '14', min: 1, max: 180, suffix: 'days' }
		],
		spec: (p) =>
			parseReportSpec({
				entity: 'contacts',
				filters: {
					match: 'any',
					rules: intentPaths(p.paths).map((path) => ({ field: 'visited', op: 'contains', value: path, value2: p.days }))
				},
				columns: ['email', 'name', 'site_visits', 'last_site_visit', 'engagement_score', 'pipeline_stage'],
				sort: { key: 'last_site_visit', dir: 'desc' },
				limit: 100,
				chart: 'table'
			})
	},
	{
		key: 'visiting-not-opening',
		question: 'Who visits the site but ignores our emails?',
		name: 'Visiting but not opening',
		description: 'Contacts sent at least one email, with site visits in the last 30 days and no real open or click in 60 days (an automatic open doesn\'t count).',
		folder: 'Site',
		chart: 'table',
		params: [
			{ key: 'visit_days', label: 'Visited in the last', kind: 'number', default: '30', min: 1, max: 180, suffix: 'days' },
			{ key: 'open_days', label: 'No open in', kind: 'number', default: '60', min: 1, max: 365, suffix: 'days' }
		],
		spec: (p) =>
			parseReportSpec({
				entity: 'contacts',
				filters: {
					match: 'all',
					rules: [{ field: 'visited', op: 'contains', value: '/', value2: p.visit_days }]
				},
				// #888: the human rule the Last open column shows. The `last_open_within_days` rule that
				// segments and automations read counts every open, automatic ones too, and stays as it is.
				entityFilters: [{ field: 'last_human_open', op: 'not_within', value: p.open_days }],
				columns: ['email', 'name', 'site_visits', 'last_site_visit', 'last_open', 'engagement_tier'],
				sort: { key: 'last_site_visit', dir: 'desc' },
				// #888: "not opening" needs at least one email sent; someone never emailed isn't ignoring us.
				thresholds: { minSent: 1 },
				limit: 100,
				chart: 'table'
			})
	},
	{
		key: 'traffic-sources',
		question: 'Where do site visits come from?',
		compare: 'on',
		name: 'Traffic sources',
		description: 'Known-contact page views by referrer host, UTM source or UTM campaign.',
		folder: 'Site',
		chart: 'bar',
		params: [
			{
				key: 'by',
				label: 'Group by',
				kind: 'select',
				default: 'referrer_host',
				options: [
					{ value: 'referrer_host', label: 'Referrer' },
					{ value: 'utm_source', label: 'UTM source' },
					{ value: 'utm_campaign', label: 'UTM campaign' }
				]
			},
			...rangeParams('30d', ['7d', '30d', '90d', '12m'])
		],
		spec: (p) =>
			parseReportSpec({
				entity: 'site_pages',
				filters: NO_FILTERS,
				columns: ['views', 'unique_contacts'],
				groupBy: p.by,
				sort: { key: 'views', dir: 'desc' },
				timeRange: timeRangeFor(p),
				limit: 100,
				chart: 'bar'
			})
	},

	// #833: forms, automations, unsubscribes and link clicks (reads in activity.ts).
	{
		key: 'form-results',
		question: 'Which forms bring in people?',
		compare: 'on',
		compareKey: 'form',
		name: 'Form results',
		description:
			'Each form with submissions in the range: how many, and what happened to them (created a contact, updated a contact, no contact, held now by the daily send limit, spam or rejected). The parts add up to Submissions.',
		folder: 'Forms',
		chart: 'bar',
		duplicable: false,
		params: rangeParams('30d'),
		spec: (p) => activitySpec(p, 'bar'),
		compareLimits: formCompareLimits('Created a contact and Updated a contact include held submissions released since, in both periods'),
		run: async ({ db, now, pass }, spec) => {
			const w = windowOf(spec.timeRange, now);
			const rows = await formResults(db, w);
			const result = keyedResult(
				[
					col('form', 'Form', 'text', 'The form. Opens its Submissions tab.'),
					periodCol('submissions', 'Submissions', 'Every submission received in the range, whatever happened to it.'),
					periodCol(
						'new_contacts',
						'Created a contact',
						'Submissions that created a contact. Includes held submissions released since, which count here once released.'
					),
					periodCol(
						'updated',
						'Updated a contact',
						'Submissions that updated a contact who already existed (a count of submissions: one contact can be updated twice). Includes held submissions released since.'
					),
					periodCol('no_contact', 'No contact', 'Accepted without a contact (the form allows that).'),
					{
						...col('held', 'Held now', 'count', 'Submissions from the range still held by the form’s daily send limit today. A released one moves to Created a contact or Updated a contact.'),
						windowed: false,
						notComparable: 'Held is how things stand today: releasing a held submission moves it to Created a contact or Updated a contact, so the earlier period can’t be rebuilt.'
					},
					periodCol('spam', 'Spam or rejected', 'Caught by the spam trap, or refused (an origin the form doesn’t allow).')
				],
				rows.map((row) => ({ key: String(row.form_id), row, links: { form: `/forms/${row.form_id}?tab=submissions` } })),
				spec,
				pass,
				{ chart: 'bar', xKey: 'form', yKey: 'submissions', rowLabel: { one: 'form', many: 'forms' } }
			);
			return withWarnings(result, await formWarnings(db, w, now));
		}
	},
	{
		key: 'form-sources',
		question: 'Where do form sign-ups come from?',
		compare: 'on',
		compareKey: 'source',
		name: 'Form submissions by source',
		description:
			'Accepted form submissions in the range (created a contact, updated a contact or no contact; held, spam and rejected left out), grouped by the UTM source, UTM campaign or referrer the form recorded.',
		folder: 'Forms',
		chart: 'bar',
		duplicable: false,
		params: [
			{
				key: 'by',
				label: 'Group by',
				kind: 'select',
				default: 'utm_source',
				options: [
					{ value: 'utm_source', label: 'UTM source' },
					{ value: 'utm_campaign', label: 'UTM campaign' },
					{ value: 'referrer_host', label: 'Referrer' }
				]
			},
			...rangeParams('30d')
		],
		spec: (p) => activitySpec(p, 'bar'),
		compareLimits: formCompareLimits('Both periods include held submissions released since, counted as accepted once released'),
		run: async ({ db, now, params, pass }, spec) => {
			const by: FormSourceBy = (FORM_SOURCE_BY as readonly string[]).includes(params.by ?? '') ? (params.by as FormSourceBy) : 'utm_source';
			const w = windowOf(spec.timeRange, now);
			const rows = await formSources(db, w, by);
			const label = by === 'referrer_host' ? 'Referrer' : by === 'utm_campaign' ? 'UTM campaign' : 'UTM source';
			const result = keyedResult(
				[
					col(
						'source',
						label,
						'text',
						by === 'referrer_host'
							? 'The host of the page the visitor came from, as the form recorded it.'
							: `The ${label} the form recorded with the submission (from the link the visitor followed), in lower case: News and news are one row.`
					),
					periodCol('submissions', 'Submissions', 'Accepted submissions in the range.'),
					periodCol('new_contacts', 'Created a contact', 'Those that created a contact.')
				],
				rows.map((row) => ({ key: row.key, row: { source: row.label, submissions: row.submissions, new_contacts: row.new_contacts } })),
				spec,
				pass,
				{ chart: 'bar', xKey: 'source', yKey: 'submissions' }
			);
			return withWarnings(result, await formWarnings(db, w, now));
		}
	},
	{
		key: 'automation-results',
		question: 'Are my automations finishing the job?',
		compare: 'on',
		compareKey: 'automation',
		name: 'Automation results',
		description:
			'Each automation: the starts in the range (a person who restarts or comes back starts again), and the passes that ended in the range by how they ended (finished, reached a goal, or left early: cancelled, restarted, failed, a date already passed). In it now is today’s figure and is never compared.',
		folder: 'Automations',
		chart: 'table',
		duplicable: false,
		params: rangeParams('30d'),
		spec: (p) => activitySpec(p, 'table'),
		compareLimits: async ({ db, now, windows }) => {
			if (!beforeRestartHorizon(windows.previous.from, now)) return {};
			const restart = await restartAutomations(db, windows.previous.from, windows.current.to);
			if (!restart.length) return {};
			return {
				notes: [
					`Starts, Restarted and Left early read n/a for automations that restart passes (${restart.map((a) => a.name).join(', ')}): the passes a restart ended are deleted after ${RESTART_PRUNE_DAYS} days, so the earlier period is incomplete`
				],
				rows: { keys: restart.map((a) => String(a.id)), columns: ['started', 'restarted', 'left_early'] }
			};
		},
		run: async ({ db, now, pass, zone }, spec) => {
			const w = windowOf(spec.timeRange, now);
			const rows = await automationResults(db, w, { localDays: !!zone });
			const anyDate = rows.some((row) => row.date_passed > 0);
			const short = beforeRestartHorizon(w.from, now);
			const result = keyedResult(
				[
					col('automation', 'Automation', 'text', 'The automation. Opens it.'),
					periodCol('started', 'Starts', 'Passes that began in the range. A person who restarts or comes back counts again, so this counts starts, not people.'),
					periodCol('finished', 'Finished', 'Passes that reached the end in the range.'),
					periodCol('goal', 'Reached a goal', 'Passes that ended in the range because the person met an exit goal.'),
					periodCol('left_early', 'Left early', 'Passes that ended in the range any other way: the next columns, added up.'),
					periodCol('cancelled', 'Cancelled', 'Ended because the person unsubscribed or was archived, or by hand, another automation or the API.'),
					periodCol(
						'restarted',
						'Restarted',
						`Ended by a restart start trigger. Restarted passes deleted after ${RESTART_PRUNE_DAYS} days count from the tally kept for them per UTC day: ${zone ? 'a day at the edge of the range counts when its midday is inside' : 'the days wholly inside the range'}.`
					),
					periodCol('failed', 'Failed', 'Ended because a send kept failing.'),
					...(anyDate ? [periodCol('date_passed', 'Date passed', 'Ended at a date field wait whose date had already passed.')] : []),
					{
						...col('in_now', 'In it now', 'count', 'People in the automation right now. Opens them in the enrollment inspector.'),
						windowed: false,
						notComparable: 'People in the automation today, not a figure for the period, so it is never compared.'
					}
				],
				rows.map((row) => ({
					key: String(row.automation_id),
					// #833: a restart automation's starts and restarts from before the prune's cut-off are
					// partly deleted: those numbers read n/a (blank) rather than a short count.
					row: short && row.restart_mode ? { ...row, started: null, restarted: null, left_early: null } : row,
					links: {
						automation: `/automations/${row.automation_id}`,
						in_now: row.in_now > 0 ? `/automations/${row.automation_id}?insp_status=active#inspector` : null
					}
				})),
				spec,
				pass,
				{ chart: 'table', rowLabel: { one: 'automation', many: 'automations' } }
			);
			const cut = short ? rows.filter((row) => row.restart_mode).map((row) => row.automation) : [];
			return withWarnings(
				result,
				cut.length
					? [
							`${cut.join(', ')} ${cut.length === 1 ? 'restarts' : 'restart'} passes, and the passes a restart ended are deleted after ${RESTART_PRUNE_DAYS} days, so Starts, Restarted and Left early are left blank for ${cut.length === 1 ? 'it' : 'them'} in this period.`
						]
					: []
			);
		}
	},
	{
		key: 'automation-dropoff',
		question: 'Where do people drop out of this automation?',
		compare: 'on',
		compareKey: 'step',
		name: 'Automation step drop-off',
		description:
			'One automation, step by step in the order the canvas draws them: how many reached each step in the range and, for a condition or a wait with two paths, how many went each way.',
		folder: 'Automations',
		chart: 'bar',
		duplicable: false,
		params: [{ key: 'automation', label: 'Automation', kind: 'automation', default: '' }, ...rangeParams('30d')],
		spec: (p) => activitySpec(p, 'bar'),
		compareLimits: async ({ db, params, now, windows }) => {
			const automation = await dropoffAutomation(db, Number(params.automation) || null);
			const override: Record<string, string> = {};
			if (automation?.has_goto) {
				override.went_yes = DROPOFF_GOTO_REASON;
				override.went_no = DROPOFF_GOTO_REASON;
			}
			if (automation?.restart_mode && beforeRestartHorizon(windows.previous.from, now)) {
				for (const key of ['reached', 'went_yes', 'went_no']) override[key] = DROPOFF_RESTART_REASON;
			}
			return { override };
		},
		run: async ({ db, now, params, pass }, spec) => {
			const w = windowOf(spec.timeRange, now);
			const drop = await automationDropoff(db, Number(params.automation) || null, w);
			const id = drop.automation?.id ?? 0;
			const pathCaveat =
				'Each pass keeps only its latest decision at a step, dated when it was made: a pass that comes back through a Go to counts once, and a wait decides after the arrival, sometimes in a later range, so First path plus Second path can be more than Reached.';
			const result = keyedResult(
				[
					col('step', 'Step', 'text', 'The step, numbered like the canvas. Opens it on the canvas.'),
					col('paths', 'Paths', 'text', 'The names of the two paths of a condition or a wait with two paths.'),
					periodCol('reached', 'Reached', 'Passes that arrived at the step in the range (the automation timeline, as on its Performance tab).'),
					periodCol('went_yes', 'First path', `Went down the first path in the range (Yes, or a wait’s Did it / On time). Blank: the step has one path. ${pathCaveat}`),
					periodCol('went_no', 'Second path', `Went down the second path in the range (No, or a wait’s Timed out / Too late). ${pathCaveat}`)
				],
				drop.rows.map((row) => ({
					key: String(row.step_id),
					row: { step: row.title, paths: row.paths, reached: row.reached, went_yes: row.went_yes, went_no: row.went_no },
					links: { step: `/automations/${id}#step-node-${row.step_id}` }
				})),
				spec,
				pass,
				{ chart: 'bar', xKey: 'step', yKey: 'reached', rowLabel: { one: 'step', many: 'steps' } }
			);
			result.note = drop.automation
				? `${drop.automation.name} · ${drop.started} ${drop.started === 1 ? 'start' : 'starts'} in the range`
				: 'No automations yet';
			return withWarnings(
				result,
				drop.automation?.restart_mode && beforeRestartHorizon(w.from, now)
					? [
							`This automation restarts passes, and the passes a restart ended are deleted after ${RESTART_PRUNE_DAYS} days with their steps and paths, so Reached and the path counts are incomplete for this period.`
						]
					: []
			);
		}
	},
	{
		key: 'unsubscribe-reasons',
		question: 'Why are people unsubscribing?',
		compare: 'on',
		compareKey: 'group',
		name: 'Unsubscribe reasons',
		description:
			'People who unsubscribed in the range, once each, by the reason recorded or by the campaign they unsubscribed from. Hard bounces, spam complaints and other Postmark suppressions also take people off the list but are not unsubscribes: they have their own column and rows, outside the unsubscribe count. More of either is worse.',
		folder: 'Email',
		chart: 'bar',
		duplicable: false,
		params: [
			{
				key: 'by',
				label: 'Group by',
				kind: 'select',
				default: 'reason',
				options: [
					{ value: 'reason', label: 'Reason' },
					{ value: 'campaign', label: 'Campaign' }
				]
			},
			...rangeParams('30d')
		],
		spec: (p) => activitySpec(p, 'bar'),
		run: async ({ db, now, params, pass }, spec) => {
			const by: UnsubscribeBy = params.by === 'campaign' ? 'campaign' : 'reason';
			const counts = await unsubscribeCounts(db, windowOf(spec.timeRange, now), by);
			const result = keyedResult(
				[
					by === 'campaign'
						? col(
								'group',
								'Campaign',
								'text',
								'The campaign the unsubscribe came from. Opens its page. System mail (a confirmation, a notification) is never named and counts under No campaign, and so does an unsubscribe the campaign didn’t cause (by hand, the API). The campaign page counts the same people over all time, so it can be higher than this count for the range.'
							)
						: col(
								'group',
								'Reason',
								'text',
								'The reason recorded: the unsubscribe page’s choices, one-click, preferences, Postmark’s own unsubscribe, an operator or bulk action. Hard bounce, Spam complaint and Other Postmark suppression rows are removals, not unsubscribes.'
							),
					periodCol('unsubs', 'People who unsubscribed', 'People who unsubscribed in the range, each once (an old and a new address of one contact are one person). A person with two reasons counts under each. Hard bounces, spam complaints and other Postmark suppressions are never counted here.'),
					periodCol(
						'bounced_spam',
						'Bounced, spam or other removal',
						'People taken off the list in the range by a hard bounce, a spam complaint or another Postmark suppression (reported by Postmark or found by the suppression sync). Not unsubscribes, and not part of that count.'
					)
				],
				counts.rows.map((row) => ({
					key: row.key,
					row: { group: row.label, unsubs: row.unsubs, bounced_spam: row.bounced_spam },
					links: row.linkable ? { group: `/campaign/${row.campaign_id}` } : undefined
				})),
				spec,
				pass,
				{ chart: 'bar', xKey: 'group', yKey: 'unsubs' }
			);
			result.note = `${counts.total.unsubs} ${counts.total.unsubs === 1 ? 'person' : 'people'} unsubscribed · ${counts.total.bounced_spam} removed by a bounce, spam complaint or other suppression, not counted as unsubscribes`;
			return result;
		}
	},
	{
		key: 'link-clicks',
		question: 'Which links do people click?',
		name: 'Link clicks',
		description:
			'Each link of the broadcasts sent in the range, or of one campaign: the people who clicked it and the clicks. Security-scanner fetches have their own column and are not counted as clicks. Personal tokens the app adds to links are taken out, so each link is one row.',
		folder: 'Email',
		chart: 'table',
		duplicable: false,
		params: [
			{ key: 'campaign', label: 'Campaign', kind: 'campaign', default: '', help: 'Pick one to ignore the time range.' },
			...rangeParams('30d')
		],
		spec: (p) => activitySpec(p, 'table'),
		run: async ({ db, now, params }, spec) => {
			const clicks = await linkClicks(db, Number(params.campaign) || null, windowOf(spec.timeRange, now));
			const asked = Number(params.campaign) || null;
			const all = asked == null;
			const page = clicks.rows.slice(0, spec.limit);
			const result = makeResult(
				[
					col(
						'link',
						'Link',
						'text',
						'The address clicked, without the personal tokens the app adds (the site-tracking dsv parameter, a prefilled form’s c parameter). Unsubscribe page = every unsubscribe link, clicked or fetched by a scanner.'
					),
					col(
						'people',
						'People',
						'count',
						'Distinct people who clicked the link: the contact on the click, or on the recipient row it came from; a click with neither counts once per recipient row (one per campaign).'
					),
					col('clicks', 'Clicks', 'count', 'Every click on the link (scanner fetches left out).'),
					col('scanner_clicks', 'Scanner fetches', 'count', 'Fetches by mail security scanners. Not counted as clicks; shown so you can see what was left out.'),
					...(all ? [col('campaigns', 'Campaigns', 'count', 'How many of the campaigns had a click on the link.')] : [])
				],
				page.map((row) => ({ link: row.url, people: row.people, clicks: row.clicks, scanner_clicks: row.scanner, campaigns: row.campaigns })),
				{ chart: 'table', total: clicks.rows.length }
			);
			result.rowLabel = { one: 'link', many: 'links' };
			result.note = all
				? `${clicks.campaigns} campaign${clicks.campaigns === 1 ? '' : 's'} sent in the range`
				: clicks.campaign
					? `Campaign: ${clicks.campaign.subject || `#${clicks.campaign.id}`}`
					: `Campaign #${asked} not found`;
			return result;
		}
	},

	// #843: email to outcomes (rules: docs/reports.md → Funnel, wins by email, cohorts and audience growth).
	{
		key: 'email-to-won',
		question: 'Does our email turn into deals?',
		compare: 'on',
		compareKey: 'step',
		name: 'Email to won',
		description: `People, not messages, at each step from a campaign or automation email sent in the range to a won deal: sent, delivered, opened (a human open or a click), clicked, a deal opened within ${FUNNEL_WINDOW_DAYS} days after their first click, and that deal won within the same ${FUNNEL_WINDOW_DAYS} days. Each step is counted among the people of the step before, with its share of them.`,
		folder: 'Email',
		chart: 'bar',
		duplicable: false,
		audience: false,
		params: [
			...rangeParams('90d', ['7d', '30d', '90d', '12m']),
			{ key: 'campaign', label: 'Campaign', kind: 'campaign', default: '', help: 'Only this campaign’s sends in the range.' }
		],
		spec: (p) => activitySpec(p, 'bar'),
		// The current window's pass runs first and leaves whether its period is still open.
		compareMemoNotes: (memo) => {
			const open = memo.get(FUNNEL_MEMO) as FunnelOpen | null | undefined;
			return open ? [funnelCompareNote(open)] : [];
		},
		run: async ({ db, params, now, memo }, spec) => {
			const { from, to } = boundsOf(spec.timeRange, now);
			const campaignId = Number(params.campaign) || null;
			const [f, tz] = await Promise.all([emailToWon(db, { from, to }, { campaignId }), getTimezone(db)]);
			const open = funnelOpen(f.windowEnd, to, now, tz);
			if (!memo.has(FUNNEL_MEMO)) memo.set(FUNNEL_MEMO, open);
			const result = makeResult(
				[
					col('step', 'Step', 'text', 'Each step counts people (contacts that still exist, archived left out) among the people of the step before.'),
					windowed(
						col(
							'people',
							'People',
							'count',
							`Sent: an accepted campaign or automation email sent in the range (not one-to-one or system mail; an old automation email with no send time of its own and no delivery or bounce event is left out). Delivered: a delivery event, or a human open or a click on one of those sends. Opened: a human open (not an automatic one) or a click. Clicked: a real click (never a scanner), up to now. Deal opened: their card added to the board after their first click and within ${FUNNEL_WINDOW_DAYS} days. Deal won: that card reached a won stage within the same ${FUNNEL_WINDOW_DAYS} days, even if the deal was lost later (Win rate counts each deal's final outcome instead).`
						)
					),
					windowed(col('step_rate', 'Share of the step before', 'pct', 'People at this step ÷ people at the step before. Blank for Sent.'))
				],
				FUNNEL_STEPS.map((step, i) => ({
					step: step.label,
					people: f.people[step.key],
					step_rate: i ? reportPct(f.people[step.key], f.people[FUNNEL_STEPS[i - 1]!.key]) : null
				})),
				{ chart: 'bar', xKey: 'step', yKey: 'people' }
			);
			result.rowKeys = FUNNEL_STEPS.map((step) => step.key);
			result.rowLabel = { one: 'step', many: 'steps' };
			const method = [
				`A deal counts when the contact's card is added within ${FUNNEL_WINDOW_DAYS} days after their first click on an email sent in the range, and won within the same ${FUNNEL_WINDOW_DAYS} days.`,
				'Deal won counts reaching a won stage within that window, even if the deal was lost later; Win rate counts each deal by its final outcome, so the two can differ for the same deal.'
			];
			const status: string[] = [];
			if (campaignId) {
				// System mail (account emails) is never in the funnel, and its subject is never shown.
				const row = await db
					.prepare('SELECT subject FROM campaigns WHERE id = ? AND system_kind IS NULL')
					.bind(campaignId)
					.first<{ subject: string }>();
				status.push(row ? `Only the sends of “${row.subject || `Campaign #${campaignId}`}”.` : `Campaign #${campaignId} not found: no sends.`);
			}
			result.notices = [...method, ...status];
			result.noticeLayout = { status, method } satisfies NoticeLayout;
			return open ? withWarnings(result, [funnelOpenText(open)]) : result;
		}
	},

	// Segments & lists
	{
		key: 'segment-health',
		question: 'Which lists and segments are healthy?',
		name: 'Segment health',
		description: 'Each list and segment: members, subscribed, average member open and click rate, campaigns sent to it in 90 days and their open rate.',
		folder: 'Segments',
		chart: 'table',
		duplicable: true,
		spec: () =>
			parseReportSpec({
				entity: 'segments',
				filters: NO_FILTERS,
				columns: ['name', 'member_count', 'subscribed_count', 'avg_open_rate', 'avg_click_rate', 'campaigns_sent', 'campaign_open_rate'],
				limit: 200,
				chart: 'table'
			}),
		run: async ({ db, viewer }, spec) => {
			const result = await runReport(db, spec, viewer);
			const sent = await runReport(
				db,
				parseReportSpec({
					entity: 'campaigns',
					filters: NO_FILTERS,
					entityFilters: [{ field: 'status', op: 'is', value: 'sent' }],
					columns: ['recipients', 'opens'],
					timeRange: { preset: '90d' },
					limit: FETCH_ALL
				}),
				viewer
			);
			// #888: per person, as Campaign performance counts (a resend is the same people).
			const sentIds = (sent.recordIds ?? []).filter((id): id is number => id != null);
			const perPerson = (await campaignCounts(db, sentIds, { perContact: true })).counts;
			const byCampaign = new Map<number, { recipients: number; opens: number }>();
			for (const id of sentIds) {
				const c = perPerson.get(String(id));
				byCampaign.set(id, { recipients: c?.recipients ?? 0, opens: c?.opens ?? 0 });
			}
			const pooled = new Map<number, { campaigns: number; recipients: number; opens: number }>();
			for (const slice of chunks([...byCampaign.keys()], 80)) {
				const rows = await db
					.prepare(
						`SELECT DISTINCT campaign_id, list_id FROM campaign_audiences WHERE mode = 'include' AND campaign_id IN (${marks(slice.length)})`
					)
					.bind(...slice)
					.all<{ campaign_id: number; list_id: number }>();
				for (const row of rows.results ?? []) {
					const stats = byCampaign.get(row.campaign_id);
					if (!stats) continue;
					const bucket = pooled.get(row.list_id) ?? { campaigns: 0, recipients: 0, opens: 0 };
					bucket.campaigns += 1;
					bucket.recipients += stats.recipients;
					bucket.opens += stats.opens;
					pooled.set(row.list_id, bucket);
				}
			}
			const rows = result.rows.map((row, index) => {
				const bucket = pooled.get(result.recordIds?.[index] ?? 0);
				return { ...row, campaigns_sent: bucket?.campaigns ?? 0, campaign_open_rate: bucket ? reportPct(bucket.opens, bucket.recipients) : null };
			});
			const columns = result.columns.map((column) => {
				if (column.key === 'campaigns_sent') {
					return { ...column, label: 'Campaigns (90 days)', definition: 'Sent campaigns in the last 90 days that include this group (campaign_audiences).' };
				}
				if (column.key === 'campaign_open_rate') {
					return { ...column, label: 'Campaign open rate (90 days)', definition: 'Human opens ÷ accepted recipients, pooled across those campaigns.' };
				}
				return column;
			});
			return { ...result, columns, rows };
		}
	},

	{
		key: 'list-growth',
		question: 'Are our lists and segments growing?',
		name: 'List and segment growth',
		description:
			'Members (or subscribed members) of each list, segment and tag over time, from the daily snapshots (the size on the last snapshot of each period). Largest 10; no total, since groups share members.',
		folder: 'Segments',
		chart: 'line',
		duplicable: false,
		params: [
			{
				key: 'measure',
				label: 'Count',
				kind: 'select',
				default: 'members',
				options: [
					{ value: 'members', label: 'Members' },
					{ value: 'subscribed', label: 'Subscribed members' }
				]
			},
			historyBucketParam(true),
			HISTORY_DAYS_PARAM,
			{ key: 'list', label: 'List id (0 = largest 10)', kind: 'number', default: '0', min: 0, max: Number.MAX_SAFE_INTEGER }
		],
		spec: () => placeholderSpec('line'),
		run: async ({ db, params, now }) => {
			const bucket: HistoryBucket = params.by === 'day' || params.by === 'month' ? params.by : 'week';
			const measure = params.measure === 'subscribed' ? 'subscribed' : 'members';
			const points = await listHistory(db, measure, { days: Number(params.days) || 365, now, listId: Number(params.list) || null });
			const pivot = pivotHistory(points, bucket);
			const names = await listNamesById(db, pivot.ids.slice(0, HISTORY_TOP));
			return historyResult(pivot, names, {
				bucket,
				format: 'count',
				// #888: no total: groups share members, so a sum would count a person more than once.
				totalLabel: null,
				definition: `${measure === 'subscribed' ? 'Subscribed members' : 'Members'} on the last snapshot of the period (list_size_daily). Archived contacts are never members.`
			});
		}
	},

	// Pipeline
	{
		key: 'pipeline-by-stage',
		question: 'How many deals sit in each stage?',
		name: 'Pipeline by stage',
		description: 'Cards per pipeline stage, and their value for admins.',
		folder: 'Pipeline',
		chart: 'bar',
		spec: (_p, viewer) =>
			parseReportSpec({
				entity: 'pipeline',
				filters: NO_FILTERS,
				columns: viewer.role === 'admin' ? ['cards', 'pipeline_value'] : ['cards'],
				groupBy: 'pipeline_stage',
				// #892: no sort, so the stages come in funnel order (the engine's default for stages).
				limit: 100,
				chart: 'bar'
			})
	},
	{
		key: 'stage-aging',
		question: 'Which deals have been stuck the longest?',
		name: 'Stage aging',
		description: 'Open pipeline cards, longest in their current stage first.',
		folder: 'Pipeline',
		chart: 'table',
		duplicable: true,
		spec: (_p, viewer) =>
			parseReportSpec({
				entity: 'pipeline',
				filters: NO_FILTERS,
				entityFilters: [{ field: 'kind', op: 'is', value: 'open' }],
				columns: viewer.role === 'admin' ? ['pipeline_stage', 'avg_days_in_stage', 'pipeline_value'] : ['pipeline_stage', 'avg_days_in_stage'],
				sort: { key: 'avg_days_in_stage', dir: 'desc' },
				limit: 100,
				chart: 'table'
			}),
		run: async ({ db, viewer }, spec) => {
			const result = await runReport(db, spec, viewer);
			const ids = (result.recordIds ?? []).filter((id): id is number => id != null);
			const people = await contactLabels(db, ids);
			const rows = result.rows.map((row, index) => {
				const who = people.get(result.recordIds?.[index] ?? 0);
				return { contact: who?.name ?? who?.email ?? null, email: who?.email ?? null, ...row };
			});
			const columns = [
				col('contact', 'Contact', 'text', 'The contact on the card.'),
				col('email', 'Email', 'text', 'The contact email address.'),
				...result.columns.map((column) =>
					column.key === 'avg_days_in_stage' ? { ...column, label: 'Days in stage', definition: 'Days since the card entered its current stage.' } : column
				)
			];
			return { ...result, columns, rows };
		}
	},
	{
		key: 'pipeline-movement',
		question: 'Where did deals move in this period?',
		compare: 'on',
		compareKey: 'stage',
		// #827: a move into a lost stage is bad news, so fewer is better there.
		compareDirection: (row, key) => (row.kind === 'lost' && (key === 'moves' || key === 'contacts') ? 'down' : undefined),
		name: 'Pipeline movement',
		description: 'Stage moves in the range from the pipeline history, per destination stage, including won and lost.',
		folder: 'Pipeline',
		chart: 'bar',
		duplicable: false,
		params: rangeParams('30d', ['7d', '30d', '90d', '12m']),
		spec: (p) =>
			parseReportSpec({
				entity: 'pipeline',
				filters: NO_FILTERS,
				columns: ['moves', 'won', 'lost'],
				groupBy: 'pipeline_stage',
				timeRange: timeRangeFor(p),
				limit: 100,
				chart: 'bar'
			}),
		// #827: the bounds come from the spec's range, so a previous-period run reads its own window.
		run: async ({ db, viewer, now }, spec) => {
			const bounds = boundsOf(spec.timeRange, now);
			const admin = viewer.role === 'admin';
			const rows = await db
				.prepare(
					`SELECT ps.id AS stage_id, ps.name AS stage, ps.kind AS kind, COUNT(*) AS moves, COUNT(DISTINCT h.contact_id) AS contacts,
					        (SELECT SUM(pc.value) FROM pipeline_cards pc
					          WHERE pc.contact_id IN (SELECT h2.contact_id FROM pipeline_history h2
					                                  WHERE h2.to_stage_id = ps.id AND h2.created_at >= ? AND h2.created_at <= ?
					                                    AND (h2.from_stage_id IS NULL OR h2.from_stage_id != h2.to_stage_id)
					                                    AND h2.id >= COALESCE((SELECT MAX(d.id) FROM pipeline_history d WHERE d.contact_id = h2.contact_id
					                                                             AND d.from_stage_id IS NULL AND d.to_stage_id IS NOT NULL), 0))) AS value
					 FROM pipeline_history h JOIN pipeline_stages ps ON ps.id = h.to_stage_id
					 WHERE h.created_at >= ? AND h.created_at <= ?
					   AND (h.from_stage_id IS NULL OR h.from_stage_id != h.to_stage_id)
					 GROUP BY ps.id
					 ORDER BY ps.position, ps.id`
				)
				.bind(bounds.from, bounds.to, bounds.from, bounds.to)
				.all<{ stage_id: number; stage: string; kind: string; moves: number; contacts: number; value: number | null }>();
			const columns = [
				col('stage', 'Stage', 'text', 'The stage the card moved into.'),
				col('kind', 'Kind', 'text', 'Open, won or lost.'),
				{ ...col('moves', 'Moves', 'count', 'Moves into the stage in the range (pipeline_history). A card added to the board counts as a move.'), windowed: true },
				{ ...col('contacts', 'Contacts', 'count', 'Distinct contacts moved into the stage.'), windowed: true }
			];
			if (admin) {
				columns.push({
					...col('value', 'Value', 'currency', 'Current card value of those contacts whose move belongs to their current deal (the Recently won and lost rule), in whole currency units. Blank when none has a value.'),
					windowed: false,
					notComparable: 'The cards’ value today, not their value when they moved, so it is not compared.'
				});
			}
			const list = rows.results ?? [];
			const result = makeResult(
				columns,
				list.map((row) => (admin ? { ...row } : { stage: row.stage, kind: row.kind, moves: row.moves, contacts: row.contacts })),
				{ chart: 'bar', xKey: 'stage' }
			);
			// #827: rows are matched on the stage id, so a renamed stage still lines up.
			result.rowKeys = list.map((row) => String(row.stage_id));
			return result;
		}
	},

	// #834: pipeline reports. Each reads the Dashboard's own functions (pipeline-dashboard.ts,
	// pipeline-insights.ts); a window is read as it stood at its end.
	{
		key: 'pipeline-forecast',
		question: 'What is likely to close, and when?',
		name: 'Pipeline forecast',
		description:
			'Open deals by expected close date: this month (an overdue date included), next month, later, no date. Admins also see value and weighted value (value × the stage probability). As of today, in Settings → Timezone.',
		folder: 'Pipeline',
		chart: 'bar',
		duplicable: false,
		spec: () => pipelineSpec('bar'),
		run: async ({ db, viewer, now }) => {
			const admin = viewer.role === 'admin';
			const dates = await loadDealDates(db, now);
			const forecast = await pipelineForecast(db, dates);
			const open = FORECAST_BUCKETS.reduce((n, b) => n + forecast[b.key].count, 0);
			const labels: Record<ForecastBucketKey, string> = {
				this_month: `This month (to ${dates.month_end}, overdue included)`,
				next_month: `Next month (to ${dates.next_month_end})`,
				later: 'Later',
				no_date: 'No expected close date'
			};
			const columns: ReportColumn[] = [
				col('bucket', 'Expected close', 'text', 'When the deal is expected to close (its expected close date, Settings → Timezone). A date already past is in This month: the deal is still open.'),
				col('deals', 'Open deals', 'count', 'Open deals of active contacts in the bucket, today.')
			];
			if (admin) {
				columns.push(
					col('value', 'Value', 'currency', 'Sum of the deals’ values today, in whole currency units.'),
					col('weighted', 'Weighted value', 'currency', 'Sum of value × the stage’s probability ÷ 100, each card rounded; deals without a value or a stage probability are left out.'),
					col('weighted_excluded', 'Not in weighted value', 'count', 'Deals left out of the weighted value: no value, or a stage with no probability.')
				);
			}
			const rows = open
				? FORECAST_BUCKETS.map((b) => ({
						bucket: labels[b.key],
						deals: forecast[b.key].count,
						value: forecast[b.key].value,
						weighted: forecast[b.key].weighted,
						weighted_excluded: forecast[b.key].weighted_excluded
					}))
				: [];
			const result = makeResult(columns, rows, { chart: 'bar', xKey: 'bucket', yKey: admin ? 'weighted' : 'deals' });
			result.rowLabel = { one: 'bucket', many: 'buckets' };
			return result;
		}
	},
	{
		key: 'win-rate',
		question: 'How many deals do we win, and how long does it take?',
		compare: 'on',
		compareKey: 'scope',
		name: 'Win rate',
		description:
			'Deals closed in the range, each counted once by its outcome at the end of the range: won, lost, the win rate and the average days from the deal’s latest add to the board to the win. The Dashboard’s Win rate card, for any range.',
		folder: 'Pipeline',
		chart: 'table',
		duplicable: false,
		params: rangeParams('90d', ['30d', '90d', '12m']),
		spec: (p) => pipelineSpec('table', { range: timeRangeFor(p) }),
		run: async ({ db, now }, spec) => {
			const { from, to } = boundsOf(spec.timeRange, now);
			const w = await winRateBetween(db, from, to);
			const result = makeResult(
				[
					col('scope', 'Deals', 'text', 'Every deal whose final outcome in the range is a close.'),
					windowed(col('won', 'Won', 'count', 'Deals whose final outcome in the range is a win (a deal reopened and won again is one win).')),
					windowed(col('lost', 'Lost', 'count', 'Deals whose final outcome in the range is a loss (a deal won then lost is one loss).')),
					windowed(col('win_rate', 'Win rate', 'pct', 'Won ÷ (won + lost), as a whole percentage. Blank when nothing closed.')),
					windowed(
						col(
							'avg_days_to_close',
							'Avg days to close',
							'count',
							'Average days from the deal’s latest add to the board to its win. A card added straight into a won stage is left out.'
						)
					)
				],
				[{ scope: 'Closed in the range', won: w.won, lost: w.lost, win_rate: w.rate, avg_days_to_close: w.avg_days_to_close }],
				{ chart: 'table' }
			);
			result.rowKeys = ['all'];
			result.rowLabel = { one: 'row', many: 'rows' };
			return result;
		}
	},
	{
		key: 'wins-by-email',
		question: 'Which campaign or automation do our won deals come from?',
		compare: 'on',
		compareKey: 'source',
		name: 'Wins by email',
		description: `Deals won in the range (each once, by its outcome at the end of the range: Win rate's Won), each credited to the campaign or automation of the contact's last email click before the win, no more than ${CREDIT_DAYS} days before it; one-to-one emails share one row. Opens never give credit: mail apps open mail by themselves. Past the row limit the smallest sources are added together, so the rows always add up. Admins also see the value of the wins that are still the contact's current deal.`,
		folder: 'Pipeline',
		chart: 'bar',
		duplicable: false,
		audience: false,
		params: rangeParams('90d', ['30d', '90d', '12m']),
		spec: (p) => pipelineSpec('bar', { range: timeRangeFor(p) }),
		run: async ({ db, viewer, now, pass, memo }, spec) => {
			const admin = viewer.role === 'admin';
			const { from, to } = boundsOf(spec.timeRange, now);
			const credit = await winsByEmail(db, from, to);
			// Within the row limit and still adding up to every win. A compared run's previous pass
			// folds the same way: it keeps the sources the current pass kept (left in `memo`).
			const keep = memo.get(WINS_KEPT_MEMO) as Set<string> | null | undefined;
			const rows = foldCreditRows(credit.rows, spec.limit, keep ?? null);
			if (!memo.has(WINS_KEPT_MEMO)) {
				const folded = rows.some((r) => r.kind === 'other');
				memo.set(WINS_KEPT_MEMO, folded ? new Set(rows.filter((r) => r.kind === 'campaign' || r.kind === 'automation').map((r) => r.key)) : null);
			}
			const columns: ReportColumn[] = [
				col(
					'source',
					'Credited to',
					'text',
					`The campaign or automation of the contact's last real email click before the win, within ${CREDIT_DAYS} days (exactly ${CREDIT_DAYS} days still counts; a click in the same second as the win does not). "${DIRECT_LABEL}": an email with no list and no automation (one-to-one, a conversation reply). "${OTHER_SOURCES_LABEL}": the campaigns and automations past the row limit, added together. "${NO_CLICK_LABEL}" when there was none.`
				),
				windowed(col('won_deals', 'Won deals', 'count', 'Deals whose final outcome in the range is a win (the Win rate rule), credited here.')),
				windowed(col('share', 'Share of all won', 'pct', 'Won deals here ÷ every deal won in the range.'))
			];
			if (admin) {
				columns.push(
					{
						...col('value', 'Value (current deals)', 'currency', 'Sum of the card values of the wins that are still the contact’s current deal and have a value. A past deal’s value was never recorded; an empty value adds nothing.'),
						windowed: false,
						notComparable: 'The cards’ value today, not their value when they were won.'
					},
					{
						...col('value_known', 'Deals with a value', 'count', 'How many of the wins are still the contact’s current deal and have a value on the card, so their value is in Value. A win whose card value is empty is not counted here.'),
						windowed: false,
						notComparable: 'Depends on which deals are still current today.'
					}
				);
			}
			const href = (r: (typeof credit.rows)[number]) => (r.kind === 'campaign' ? `/campaign/${r.id}` : r.kind === 'automation' ? `/automations/${r.id}` : null);
			const result = keyedResult(
				columns,
				rows.map((r) => ({
					key: r.key,
					row: { source: r.label, won_deals: r.won, share: reportPct(r.won, credit.total), value: r.value, value_known: r.valueKnown },
					links: { source: href(r) }
				})),
				{ ...spec, limit: Math.max(spec.limit, rows.length) },
				pass,
				{ chart: 'bar', xKey: 'source', yKey: 'won_deals', rowLabel: { one: 'source', many: 'sources' } }
			);
			const method = [
				`Each win credits one row: the email of the contact’s last click before the win, no more than ${CREDIT_DAYS} days before it. The rows add up to Win rate’s Won for the same range.`
			];
			const status = rows.some((r) => r.kind === 'other')
				? [`More campaigns and automations earned wins than fit in ${spec.limit} rows: the ones with the fewest are added together in “${OTHER_SOURCES_LABEL}”.`]
				: [];
			result.notices = [...method, ...status];
			result.noticeLayout = { status, method } satisfies NoticeLayout;
			return result;
		}
	},
	// #871: revenue attribution (reads in attribution.ts). Wins = Win rate's Won, so the rows add up.
	{
		key: 'revenue-by-first-touch',
		question: 'What first brought in the people who became customers?',
		compare: 'on',
		compareKey: 'channel',
		name: 'Revenue by first touch',
		description:
			"Deals won in the range (each once, by its outcome at the end of the range: Win rate's Won), each credited to how the contact first arrived: their stored source, the grouping New contacts by source uses, split by the hosted form that created them. For each channel also the contacts who arrived in the range and how many of them won a deal. Admins also see the value of the wins that are still the contact's current deal.",
		folder: 'Pipeline',
		chart: 'bar',
		duplicable: false,
		audience: false,
		params: rangeParams('90d', ['30d', '90d', '12m']),
		spec: (p) => pipelineSpec('bar', { range: timeRangeFor(p) }),
		compareMemoNotes: (memo) => attributionFoldNote(memo, 'first'),
		run: async ({ db, viewer, now, pass, memo }, spec) => {
			const { from, to } = boundsOf(spec.timeRange, now);
			const credit = await firstTouchCredit(db, from, to);
			return attributionResult(credit, { kind: 'first', admin: viewer.role === 'admin', spec, pass, memo, from, now });
		}
	},
	{
		key: 'revenue-by-last-touch',
		question: 'What was the last thing a customer did before they bought?',
		compare: 'on',
		compareKey: 'touch',
		name: 'Revenue by last touch',
		description: `Deals won in the range (each once, by its outcome at the end of the range: Win rate's Won), each credited to the contact's last counted touch before the win, no more than ${CREDIT_DAYS} days before it: an email click, a form submission, or a site visit with a known traffic source. Opens never count. Admins also see the value of the wins that are still the contact's current deal.`,
		folder: 'Pipeline',
		chart: 'bar',
		duplicable: false,
		audience: false,
		params: rangeParams('90d', ['30d', '90d', '12m']),
		spec: (p) => pipelineSpec('bar', { range: timeRangeFor(p) }),
		compareLimits: async ({ now, windows }) =>
			creditBeforeSiteHistory(windows.previous.from, now, SITE_RETENTION_DAYS)
				? { notes: [`Site visits are kept for ${SITE_RETENTION_DAYS} days, so some of the previous period's wins may miss a site visit as their last touch`] }
				: {},
		compareMemoNotes: (memo) => attributionFoldNote(memo, 'last'),
		run: async ({ db, viewer, now, pass, memo }, spec) => {
			const { from, to } = boundsOf(spec.timeRange, now);
			const credit = await lastTouchCredit(db, from, to);
			return attributionResult(credit, { kind: 'last', admin: viewer.role === 'admin', spec, pass, memo, from, now });
		}
	},
	// #880: marketing spend against first touch's figures (reads in spend-report.ts). Admins only.
	{
		key: 'return-on-spend',
		question: 'Is our marketing spend paying off?',
		compare: 'on',
		compareKey: 'channel',
		compareDirection: spendCompareDirection,
		// Spend is entered by local day, so a custom range is local days for contacts and wins too.
		compareZone: true,
		name: 'Return on spend',
		description:
			'Marketing spend per channel (Reports → Marketing spend) set against what the channel brought in the range: new contacts, won deals and the value won, with the cost per new contact, the cost per won deal and the return. The figures are Revenue by first touch’s. Admins only.',
		folder: 'Pipeline',
		chart: 'bar',
		adminOnly: true,
		duplicable: false,
		audience: false,
		params: rangeParams('90d', ['30d', '90d', '12m']),
		spec: (p) => pipelineSpec('bar', { range: timeRangeFor(p) }),
		run: async ({ db, now, memo, pass, zone }, spec) => {
			const { from, to } = boundsOf(spec.timeRange, now);
			return await returnOnSpendResult(db, { from, to, zone: zone ?? (await getTimezone(db)), now, memo, pass });
		}
	},
	{
		key: 'stage-conversion',
		question: 'Where do deals stall?',
		compare: 'on',
		compareKey: 'stage',
		name: 'Stage conversion',
		description:
			'For each open stage: contacts whose card entered it in the range, how many of them moved forward (to a later open stage or a won stage) and how many were lost without moving forward first, both counted up to the end of the range, and how many are still in that stage today. Still there is today, not the end of the range: for a past range, a card that entered in it and moved forward only after the range ended is in none of the three.',
		folder: 'Pipeline',
		chart: 'bar',
		duplicable: false,
		params: rangeParams('90d', ['30d', '90d', '12m']),
		spec: (p) => pipelineSpec('bar', { range: timeRangeFor(p) }),
		run: async ({ db, now }, spec) => {
			const { from, to } = boundsOf(spec.timeRange, now);
			const stages = await stageConversionBetween(db, from, to);
			const result = makeResult(
				[
					col('stage', 'Stage', 'text', 'An open stage, in board order.'),
					windowed(col('entered', 'Entered', 'count', 'Contacts whose card moved into the stage in the range (an add to the board counts), archived since or not.')),
					windowed(col('moved_on', 'Moved forward', 'count', 'Of those, how many moved to a later open stage or a won stage by the end of the range, skipped stages included.')),
					windowed(col('lost', 'Lost', 'count', 'Of those not moved forward, how many were moved into a lost stage by the end of the range.')),
					{
						...col(
							'still_there',
							'Still there today',
							'count',
							'Of the rest, how many have their card in this stage today (not at the end of the range), archived contacts left out. For a past range, a card that moved forward or was lost after the range ended is in none of Moved forward, Lost and this column.'
						),
						windowed: false,
						notComparable: 'Where the cards are today, not a figure for the period.'
					},
					windowed(col('conversion_rate', 'Conversion rate', 'pct', 'Moved forward ÷ entered, as a whole percentage. Blank when nothing entered.'))
				],
				stages.map((s) => ({
					stage: s.name,
					entered: s.entered,
					moved_on: s.moved_on,
					lost: s.lost,
					still_there: s.still_there,
					conversion_rate: s.rate
				})),
				{ chart: 'bar', xKey: 'stage', yKey: 'conversion_rate' }
			);
			// Rows are matched on the stage id, so a renamed stage still lines up.
			result.rowKeys = stages.map((s) => String(s.id));
			result.rowLabel = { one: 'stage', many: 'stages' };
			return result;
		}
	},
	{
		key: 'lost-reasons',
		question: 'Why do we lose deals?',
		compare: 'on',
		compareKey: 'reason',
		name: 'Lost reasons',
		description:
			'Deals lost in the range (each deal once, by its outcome at the end of the range) by the reason picked when it was lost. Admins also see the value of the deals that are still the contact’s current deal: a past deal’s value was never recorded.',
		folder: 'Pipeline',
		chart: 'bar',
		duplicable: false,
		params: rangeParams('90d', ['30d', '90d', '12m']),
		spec: (p) => pipelineSpec('bar', { range: timeRangeFor(p) }),
		run: async ({ db, viewer, now }, spec) => {
			const admin = viewer.role === 'admin';
			const { from, to } = boundsOf(spec.timeRange, now);
			const lost = (await closedDealsBetween(db, from, to)).filter((c) => c.kind === 'lost');
			const groups = new Map<string, { deals: number; value: number; known: number }>();
			for (const c of lost) {
				const key = lostReasonGroup(c.deal.lost_reason);
				const g = groups.get(key) ?? { deals: 0, value: 0, known: 0 };
				g.deals++;
				// #875: only a card that has a value counts under Deals with a value (an empty card
				// value is never added as 0), as Wins by email and the attribution reports do.
				if (c.deal.value_known && c.deal.value != null) {
					g.known++;
					g.value += c.deal.value;
				}
				groups.set(key, g);
			}
			const order = [...LOST_REASONS, WRITTEN_LOST_REASON, NO_LOST_REASON] as string[];
			const list = [...groups.entries()].sort((a, b) => b[1].deals - a[1].deals || order.indexOf(a[0]) - order.indexOf(b[0]));
			const columns: ReportColumn[] = [
				col('reason', 'Reason', 'text', `The reason picked when the deal was lost. Written detail counts under its reason; a reason typed without one is "${WRITTEN_LOST_REASON}".`),
				windowed(col('lost', 'Deals lost', 'count', 'Deals whose final outcome in the range is a loss with this reason.'))
			];
			if (admin) {
				columns.push(
					{
						...col('value', 'Value (current deals)', 'currency', 'Sum of the card values of the deals that are still the contact’s current deal and have a value. A past deal’s value was never recorded, so it isn’t in this sum; an empty value adds nothing.'),
						windowed: false,
						notComparable: 'The cards’ value today, not their value when they were lost.'
					},
					{
						...col('value_known', 'Deals with a value', 'count', 'How many of the deals are still the contact’s current deal and have a value on the card, so their value is in Value. A deal whose card value is empty is not counted here.'),
						windowed: false,
						notComparable: 'Depends on which deals are still current today.'
					}
				);
			}
			const result = makeResult(
				columns,
				list.map(([reason, g]) => ({ reason, lost: g.deals, value: g.value, value_known: g.known })),
				{ chart: 'bar', xKey: 'reason', yKey: 'lost' }
			);
			result.rowKeys = list.map(([reason]) => reason);
			result.rowLabel = { one: 'reason', many: 'reasons' };
			return result;
		}
	},
	{
		key: 'deals-by-owner',
		question: 'Who is carrying what?',
		name: 'Deals by owner',
		description:
			'Per owner: open deals today, and deals won and lost in the range. Closes count under the owner on the contact’s card today (a close whose contact has no card today is under "No card today"). Admins also see open value.',
		folder: 'Pipeline',
		chart: 'bar',
		duplicable: false,
		params: rangeParams('90d', ['30d', '90d', '12m']),
		spec: (p) => pipelineSpec('bar', { range: timeRangeFor(p) }),
		run: async ({ db, viewer, now }, spec) => {
			const admin = viewer.role === 'admin';
			const { from, to } = boundsOf(spec.timeRange, now);
			const [open, closed] = await Promise.all([openDealsByOwner(db), closedDealsBetween(db, from, to)]);
			type Row = { owner: number; open_deals: number; open_value: number | null; won: number; lost: number };
			const rows = new Map<number, Row>();
			const row = (owner: number): Row => {
				let r = rows.get(owner);
				if (!r) rows.set(owner, (r = { owner, open_deals: 0, open_value: null, won: 0, lost: 0 }));
				return r;
			};
			for (const o of open) Object.assign(row(o.owner ?? NO_OWNER), { open_deals: o.open_deals, open_value: o.open_value });
			for (const c of closed) row(c.has_card ? (c.owner_user_id ?? NO_OWNER) : NO_CARD)[c.kind]++;
			const names = await ownerNames(db, [...rows.keys()].filter((id) => id > 0));
			const label = (owner: number) => (owner === NO_OWNER ? 'No owner' : owner === NO_CARD ? 'No card today' : (names.get(owner) ?? `User #${owner}`));
			const list = [...rows.values()].sort((a, b) => b.open_deals - a.open_deals || b.won - a.won || label(a.owner).localeCompare(label(b.owner)));
			const columns: ReportColumn[] = [
				col('owner', 'Owner', 'text', 'The owner on the contact’s card today.'),
				col('open_deals', 'Open deals today', 'count', 'Cards in an open stage today, active contacts only.')
			];
			if (admin) columns.push(col('open_value', 'Open value today', 'currency', 'Sum of those cards’ values today, in whole currency units. Blank when none of them has a value.'));
			columns.push(
				col('won', 'Won in range', 'count', 'Deals whose final outcome in the range is a win, under the owner on the card today.'),
				col('lost', 'Lost in range', 'count', 'Deals whose final outcome in the range is a loss, under the owner on the card today.')
			);
			const result = makeResult(
				columns,
				list.map((r) => ({ ...r, owner: label(r.owner) })),
				{ chart: 'bar', xKey: 'owner', yKey: 'open_deals' }
			);
			result.rowLabel = { one: 'owner', many: 'owners' };
			return result;
		}
	},
	{
		key: 'next-steps-due',
		question: 'What needs a follow-up?',
		name: 'Next steps due',
		description:
			'Open deals whose next step is due before today or in the next 7 days, earliest first, with the owner and stage. Dates in Settings → Timezone. The Dashboard card stops at the end of this week; this report looks 7 days ahead.',
		folder: 'Pipeline',
		chart: 'table',
		duplicable: false,
		spec: () => pipelineSpec('table'),
		run: async ({ db, now }) => {
			const dates = await loadDealDates(db, now);
			const due = await nextStepsDue(db, dates, { until: addCalendarDays(dates.today, NEXT_STEP_DAYS), limit: FETCH_ALL });
			const status: Record<string, string> = { overdue: 'Overdue', today: 'Today', week: 'Upcoming' };
			const items = due.groups.flatMap((g) => g.rows.map((r) => ({ ...r, status: status[g.key] })));
			const result = makeResult(
				[
					col('contact', 'Contact', 'text', 'The contact on the card.'),
					col('email', 'Email', 'text', 'The contact email address.'),
					col('next_step', 'Next step', 'text', 'The card’s next step.'),
					col('next_step_due_on', 'Due', 'date', 'The next step’s due date (a calendar date in Settings → Timezone).'),
					col('status', 'Status', 'text', `Overdue (before today), Today, or Upcoming (the next ${NEXT_STEP_DAYS} days).`),
					col('stage', 'Stage', 'text', 'The card’s stage.'),
					col('owner', 'Owner', 'text', 'The card’s owner.')
				],
				items.map((r) => ({
					contact: r.name ?? r.email,
					email: r.email,
					next_step: r.next_step,
					next_step_due_on: r.next_step_due_on,
					status: r.status,
					stage: r.stage_name,
					owner: r.owner_name ?? (r.owner_login ? `@${r.owner_login}` : null)
				})),
				{ chart: 'table', total: due.total, links: { contact: items.map((r) => `/contacts/${r.contact_id}#pipeline`) } }
			);
			result.rowLabel = { one: 'deal', many: 'deals' };
			return result;
		}
	},
	{
		key: 'pipeline-value-history',
		question: 'Is the pipeline growing?',
		name: 'Pipeline value over time',
		description:
			'Open deals, value or weighted value in each open stage and in total, from the daily snapshot. Each day, week or month shows its newest snapshot day: every stage and the total from that one day. A period with no snapshot is a gap (blank, and the line breaks), never 0. History starts on the day the snapshot first ran; what the pipeline was worth before that was never recorded. Members see deal counts only.',
		folder: 'Pipeline',
		chart: 'line',
		duplicable: false,
		params: [
			{
				key: 'measure',
				label: 'Measure',
				kind: 'select',
				default: 'deals',
				options: [
					{ value: 'deals', label: 'Open deals' },
					{ value: 'value', label: 'Value (admins)' },
					{ value: 'weighted', label: 'Weighted value (admins)' }
				]
			},
			historyBucketParam(true),
			HISTORY_DAYS_PARAM
		],
		spec: () => placeholderSpec('line'),
		// #834: a pin an admin made with a value measure runs as Open deals for a member (no error card, no value).
		memberParams: (params) => ({ ...params, measure: 'deals' }),
		run: async ({ db, viewer, params, now }) => {
			const measure = params.measure === 'value' || params.measure === 'weighted' ? params.measure : 'deals';
			if (measure !== 'deals' && viewer.role !== 'admin') throw new ReportError(adminOnlyMessage(['Pipeline value']));
			const bucket: HistoryBucket = params.by === 'day' || params.by === 'month' ? params.by : 'week';
			const column = measure === 'value' ? 'total_value' : measure === 'weighted' ? 'weighted_value' : 'open_deals';
			const history = await pipelineValueHistory(db, column, { days: Number(params.days) || 365, now });
			// Each period is read from its newest snapshot day only, so a total never mixes days.
			const pivot = pivotHistory(history.points, bucket, { sameDay: true });
			const what = measure === 'value' ? 'Value of the open deals' : measure === 'weighted' ? 'Weighted value of the open deals' : 'Open deals';
			const result = withHistoryGaps(
				historyResult(pivot, history.names, {
					bucket,
					format: measure === 'deals' ? 'count' : 'currency',
					totalLabel: 'All open stages',
					definition: `${what} on the newest snapshot day of the period (pipeline_value_daily), active contacts only. Blank: no snapshot in the period.`
				}),
				bucket,
				now
			);
			result.note = history.firstDay
				? `History starts on ${history.firstDay}, the first day the daily snapshot ran.`
				: 'No history yet: the daily snapshot writes its first day with the next heartbeat.';
			return result;
		}
	},
	// #881: Sales cycle, Pipeline velocity, Expected value by month, Stuck deals (sales-cycle-reports.ts).
	...SALES_CYCLE_REPORTS,

	// Clients & integrations
	{
		key: 'clients-by-time',
		question: 'Which clients take the most of our time?',
		name: 'Clients by time spent',
		description: 'Companies by Timing hours: 30 days, 90 days and all time. Admins only.',
		folder: 'Clients & integrations',
		chart: 'bar',
		spec: () =>
			parseReportSpec({
				entity: 'companies',
				filters: NO_FILTERS,
				entityFilters: [{ field: 'hours_total', op: 'gt', value: '0' }],
				columns: ['name', 'hours_30d', 'hours_90d', 'hours_total'],
				sort: { key: 'hours_30d', dir: 'desc' },
				limit: 100,
				chart: 'bar'
			})
	},
	{
		key: 'clients-by-github',
		question: 'Which clients have the most GitHub activity?',
		name: 'Clients by GitHub activity',
		description: 'Companies by GitHub issues opened and closed in 30 days, open issues and last activity.',
		folder: 'Clients & integrations',
		chart: 'bar',
		spec: () =>
			parseReportSpec({
				entity: 'companies',
				filters: NO_FILTERS,
				entityFilters: [{ field: 'issues_open', op: 'gte', value: '0' }],
				columns: ['name', 'issues_opened_30d', 'issues_closed_30d', 'issues_open', 'last_issue_at'],
				sort: { key: 'issues_opened_30d', dir: 'desc' },
				limit: 100,
				chart: 'bar'
			})
	},
	{
		key: 'client-hours-trend',
		question: 'How is time per client changing?',
		name: 'Hours per client over time',
		description:
			'Timing hours per company per week or month, from the daily snapshots (the 7-day total on the last snapshot of each week, the 30-day total for a month). Top 10 companies plus the total. Admins only.',
		folder: 'Clients & integrations',
		chart: 'line',
		adminOnly: true,
		duplicable: false,
		params: [
			historyBucketParam(false),
			HISTORY_DAYS_PARAM,
			{ key: 'company', label: 'Company id (0 = top 10)', kind: 'number', default: '0', min: 0, max: Number.MAX_SAFE_INTEGER }
		],
		spec: () => placeholderSpec('line'),
		run: async ({ db, params, now }) => {
			const bucket: HistoryBucket = params.by === 'month' ? 'month' : 'week';
			const metric: CompanyHistoryMetric = bucket === 'month' ? 'hours_30d' : 'hours_7d';
			const points = await companyHistory(db, metric, { days: Number(params.days) || 365, now, companyId: Number(params.company) || null });
			const pivot = pivotHistory(points, bucket);
			const names = await companyNamesById(db, pivot.ids.slice(0, HISTORY_TOP));
			return historyResult(pivot, names, {
				bucket,
				format: 'hours',
				totalLabel: 'All clients',
				definition: bucket === 'month' ? 'Hours tracked in the 30 days up to the last snapshot of the month (Timing).' : 'Hours tracked in the 7 days up to the last snapshot of the week (Timing).'
			});
		}
	},
	{
		key: 'client-github-trend',
		question: 'How is GitHub activity per client changing?',
		name: 'GitHub activity per client over time',
		description:
			'Issues opened or closed in 30 days, or open issues, per company per week or month, from the daily snapshots (the value on the last snapshot of each period). Top 10 companies plus the total.',
		folder: 'Clients & integrations',
		chart: 'line',
		duplicable: false,
		params: [
			{
				key: 'metric',
				label: 'Measure',
				kind: 'select',
				default: 'issues_opened_30d',
				options: [
					{ value: 'issues_opened_30d', label: 'Issues opened (30 days)' },
					{ value: 'issues_closed_30d', label: 'Issues closed (30 days)' },
					{ value: 'open_issues', label: 'Open issues' }
				]
			},
			historyBucketParam(false),
			HISTORY_DAYS_PARAM,
			{ key: 'company', label: 'Company id (0 = top 10)', kind: 'number', default: '0', min: 0, max: Number.MAX_SAFE_INTEGER }
		],
		spec: () => placeholderSpec('line'),
		run: async ({ db, params, now }) => {
			const bucket: HistoryBucket = params.by === 'month' ? 'month' : 'week';
			const metric: CompanyHistoryMetric =
				params.metric === 'issues_closed_30d' || params.metric === 'open_issues' ? params.metric : 'issues_opened_30d';
			const points = await companyHistory(db, metric, { days: Number(params.days) || 365, now, companyId: Number(params.company) || null });
			const pivot = pivotHistory(points, bucket);
			const names = await companyNamesById(db, pivot.ids.slice(0, HISTORY_TOP));
			const what = metric === 'open_issues' ? 'Open issues' : metric === 'issues_closed_30d' ? 'Issues closed in the last 30 days' : 'Issues opened in the last 30 days';
			return historyResult(pivot, names, {
				bucket,
				format: 'count',
				totalLabel: 'All clients',
				definition: `${what} on the last snapshot of the period (GitHub, company_metrics_daily).`
			});
		}
	},
	{
		key: 'effort-vs-engagement',
		question: 'Do the clients we spend time on read our emails?',
		name: 'Effort vs engagement',
		description: 'Companies with Timing hours in 90 days next to their contacts\' open rate and last reply. Admins only.',
		folder: 'Clients & integrations',
		chart: 'table',
		duplicable: true,
		spec: () =>
			parseReportSpec({
				entity: 'companies',
				filters: NO_FILTERS,
				entityFilters: [{ field: 'hours_90d', op: 'gt', value: '0' }],
				columns: ['name', 'hours_90d', 'contact_count', 'avg_open_rate'],
				sort: { key: 'hours_90d', dir: 'desc' },
				limit: 100,
				chart: 'table'
			}),
		run: async ({ db, viewer }, spec) => {
			const result = await runReport(db, spec, viewer);
			const ids = (result.recordIds ?? []).filter((id): id is number => id != null);
			const replies = new Map<number, string | null>();
			for (const slice of chunks(ids, 80)) {
				const rows = await db
					.prepare(
						`SELECT c.company_id AS company_id, MAX(ce.last_reply_at) AS last_reply
						 FROM contacts c JOIN contact_engagement ce ON ce.contact_id = c.id
						 WHERE c.archived_at IS NULL AND c.company_id IN (${marks(slice.length)})
						 GROUP BY c.company_id`
					)
					.bind(...slice)
					.all<{ company_id: number; last_reply: string | null }>();
				for (const row of rows.results ?? []) replies.set(row.company_id, row.last_reply);
			}
			return {
				...result,
				columns: [...result.columns, col('last_reply', 'Last reply', 'date', 'The newest reply from any of the company\'s contacts.')],
				rows: result.rows.map((row, index) => ({ ...row, last_reply: replies.get(result.recordIds?.[index] ?? 0) ?? null }))
			};
		}
	},
	{
		key: 'revenue-per-hour',
		question: 'Which clients earn the most per hour of work?',
		name: 'Revenue per hour',
		description:
			'Invoiced in Zoho Books ÷ Timing hours, per company, over the last 90 days (Timing keeps no 12-month total), in the organization’s base currency only: other currencies and invoices without a currency are left out, and with no base currency nothing is summed. Admins only.',
		folder: 'Clients & integrations',
		chart: 'bar',
		adminOnly: true,
		requires: 'zoho',
		duplicable: false,
		spec: () =>
			parseReportSpec({
				entity: 'companies',
				filters: NO_FILTERS,
				columns: ['name', 'hours_90d'],
				limit: 100,
				chart: 'bar'
			}),
		run: async ({ db, now }, spec) => {
			const org = await readZohoOrg(db);
			// #834: only the base currency is summed, and an invoice without a currency code is never
			// counted as it; with no base currency nothing is summed (currencies are never added together).
			const currency = org?.currency_code?.toUpperCase() || null;
			const since = sqliteTime(new Date(now.getTime() - 90 * 86_400_000)).slice(0, 10);
			const rows = await db
				.prepare(
					`SELECT co.id AS id, co.name AS name, cm.hours_90d AS hours_90d, cm.invoiced_12m AS invoiced_12m,
					        (SELECT SUM(zi.total) FROM zoho_invoices zi
					          JOIN company_zoho_contacts z ON z.zoho_contact_id = zi.zoho_contact_id
					          WHERE z.company_id = co.id
					            AND LOWER(COALESCE(zi.status, '')) NOT IN ('draft', 'void')
					            AND zi.date >= ?1
					            AND ?2 IS NOT NULL AND UPPER(zi.currency_code) = ?2) AS invoiced_90d
					 FROM companies co LEFT JOIN company_metrics cm ON cm.company_id = co.id
					 WHERE EXISTS (SELECT 1 FROM company_zoho_contacts z WHERE z.company_id = co.id)`
				)
				.bind(since, currency)
				.all<{ id: number; name: string; hours_90d: number | null; invoiced_12m: number | null; invoiced_90d: number | null }>();
			const computed = (rows.results ?? []).map((row) => {
				const hours = num(row.hours_90d);
				const invoiced = currency == null || row.invoiced_90d == null ? null : Number(row.invoiced_90d);
				return {
					id: row.id,
					row: {
						name: row.name,
						invoiced_90d: invoiced == null ? null : Math.round(invoiced),
						hours_90d: row.hours_90d,
						revenue_per_hour: invoiced != null && hours > 0 ? Math.round(invoiced / hours) : null,
						invoiced_12m: row.invoiced_12m == null ? null : Math.round(Number(row.invoiced_12m))
					}
				};
			});
			computed.sort((a, b) => nullsLast(a.row.revenue_per_hour, b.row.revenue_per_hour, -1));
			const page = computed.slice(0, spec.limit);
			const suffix = currency ? ` (${currency})` : '';
			const result = makeResult(
				[
					col('name', 'Company', 'text', 'Companies linked to a Zoho Books customer.'),
					col('revenue_per_hour', `Revenue per hour${suffix}`, 'currency', 'Invoiced in the last 90 days ÷ Timing hours in the last 90 days. Blank without hours.'),
					col('invoiced_90d', `Invoiced (90 days)${suffix}`, 'currency', 'Zoho invoices dated in the last 90 days, draft and void left out, base currency only.'),
					col('hours_90d', 'Hours (90 days)', 'hours', 'Hours tracked in the last 90 days (Timing).'),
					col('invoiced_12m', `Invoiced (12 months)${suffix}`, 'currency', 'Invoiced in the last 12 months (company_metrics.invoiced_12m).')
				],
				page.map((item) => item.row),
				{ chart: 'bar', xKey: 'name', total: computed.length, recordIds: page.map((item) => item.id) }
			);
			if (!currency) result.note = 'Zoho Books has no base currency, so no invoices are summed';
			return result;
		}
	},
	// #834: money reports from the Zoho Books mirror. Admins only; without Zoho they show a plain Connect state.
	{
		key: 'invoiced-paid-by-month',
		question: 'Is money coming in?',
		compare: 'on',
		name: 'Invoiced and paid by month',
		description:
			'Zoho Books invoices (by invoice date, the invoice total) and customer payments (by payment date) per month, in one currency at a time: blank = the organization’s base currency. Every invoice status except draft and void counts as invoiced (sent, viewed, partially paid, paid, overdue, pending approval and so on), the same rule as the company Billing panel. Different currencies are never added together; Totals by currency lists each one. Only customers linked to a company are mirrored, each from 24 months before its first full sync: the history starts where the most recently added customer’s mirror does, a month before that holds no data (blank, not 0), a customer not synced yet is left out, and the report is not compared when the previous period reaches before the start. Admins only.',
		folder: 'Clients & integrations',
		chart: 'line',
		adminOnly: true,
		requires: 'zoho',
		duplicable: false,
		params: [
			...rangeParams('12m', ['90d', '12m'], { calendar: true }),
			{ key: 'currency', label: 'Currency', kind: 'text', default: '', help: 'A currency code such as USD. Blank = the organization’s base currency.' }
		],
		spec: (p) => pipelineSpec('line', { range: timeRangeFor(p), groupBy: 'month' }),
		compareBlocked: async ({ db }, windows) => {
			const mirror = await zohoMirror(db);
			if (!mirror.linked) return 'Not compared: no company is linked to a Zoho Books customer, so there is no invoice history.';
			if (!mirror.start) return 'Not compared: no linked Zoho Books customer is synced yet, so there is no invoice history.';
			if (windows.previous.from.slice(0, 10) < mirror.start) {
				return `Not compared: ${historyStartText(mirror)} The previous period begins before that, so its earlier months hold no data.`;
			}
			return null;
		},
		run: async ({ db, params, now, memo }, spec) => {
			const { from, to } = boundsOf(spec.timeRange, now);
			const [mirror, org] = await Promise.all([zohoMirror(db), readZohoOrg(db)]);
			const start = mirror.start;
			// Only customers whose first full sync finished, and nothing dated before the history
			// starts: such rows are stray, never a month's data.
			const startAt = start ? `${start} 00:00:00` : null;
			const sums = startAt ? await zohoMonthlySums(db, startAt > from ? startAt : from, to, mirror.included) : [];
			// One currency for the whole run: a compared run's previous pass reuses the current pass's.
			let currency = memo.get('currency') as string | null | undefined;
			if (currency === undefined) {
				const asked = /^[A-Za-z]{3,8}$/.test(params.currency ?? '') ? params.currency!.toUpperCase() : null;
				const base = org?.currency_code?.toUpperCase() || null;
				// No base currency: the current window's first currency, a stored code before a missing one.
				currency = asked ?? base ?? sums.find((r) => r.currency)?.currency ?? sums[0]?.currency ?? null;
				memo.set('currency', currency);
			}
			const byMonth = new Map<string, { invoiced: number; paid: number; invoices: number; payments: number }>();
			const totals = new Map<string, { invoiced: number; paid: number; invoices: number; payments: number }>();
			for (const r of sums) {
				const t = totals.get(r.currency) ?? { invoiced: 0, paid: 0, invoices: 0, payments: 0 };
				addSum(t, r);
				totals.set(r.currency, t);
				if (r.currency !== currency) continue;
				const m = byMonth.get(r.month) ?? { invoiced: 0, paid: 0, invoices: 0, payments: 0 };
				addSum(m, r);
				byMonth.set(r.month, m);
			}
			const unit = currency != null ? ` (${currencyLabel(currency)})` : '';
			// The data is only as of the oldest included customer's last sync: no day after it is covered.
			const days = includedDays(from, to, mirror.oldest);
			const rows =
				currency != null && start
					? monthsBetween(from, to).map((month) => {
							const covers = monthCoverage(month, days, start);
							if (covers.none) return { month, covers: covers.text, invoiced: null, paid: null, invoices: null, payments: null };
							const m = byMonth.get(month);
							return { month, covers: covers.text, invoiced: money2(m?.invoiced ?? 0), paid: money2(m?.paid ?? 0), invoices: m?.invoices ?? 0, payments: m?.payments ?? 0 };
						})
					: [];
			const result = makeResult(
				[
					col('month', 'Month', 'text', 'The UTC month the invoice or payment is dated in.'),
					col(
						'covers',
						'Days covered',
						'text',
						'Whole month, or the days of the month in the range, in the history and up to the last Zoho sync (a partial month is not a whole month’s figure). Before the history starts or after the last sync: no data.'
					),
					windowed(col('invoiced', `Invoiced${unit}`, 'currency', 'Sum of the totals of invoices dated in the month, every status except draft and void, in this currency only.')),
					windowed(col('paid', `Paid${unit}`, 'currency', 'Sum of the customer payments dated in the month, in this currency only.')),
					windowed(col('invoices', 'Invoices', 'count', 'Invoices dated in the month (not draft or void), in this currency.')),
					windowed(col('payments', 'Payments', 'count', 'Payments dated in the month, in this currency.'))
				],
				rows,
				{ chart: 'line', xKey: 'month', yKeys: ['invoiced', 'paid'] }
			);
			result.rowLabel = { one: 'month', many: 'months' };
			const others = [...totals.keys()].filter((code) => code !== currency);
			if (others.length) result.note = `Also in ${others.map(currencyLabel).join(', ')}: pick the currency to see them`;
			result.notices = [historyNotice(mirror), ...unsyncedNotice(mirror), zohoSyncText(mirror)];
			// #892: how it is counted goes under How these are calculated; no data yet and freshness stay on top.
			const history = historyNotice(mirror);
			const counted = !!mirror.linked && !!mirror.start;
			result.noticeLayout = {
				status: [...(counted ? [] : [history]), ...unsyncedNotice(mirror), zohoSyncText(mirror)],
				method: counted ? [history] : []
			} satisfies NoticeLayout;
			if (totals.size) {
				const list = [...totals.entries()].sort((a, b) => a[0].localeCompare(b[0]));
				result.secondary = {
					title: 'Totals by currency',
					columns: [
						col('currency', 'Currency', 'text', 'The invoice or payment currency.'),
						col('invoiced', 'Invoiced', 'currency', 'Invoices dated in the range and in the history, every status except draft and void, in that currency.'),
						col('paid', 'Paid', 'currency', 'Payments dated in the range and in the history, in that currency.'),
						col('invoices', 'Invoices', 'count', 'How many invoices.'),
						col('payments', 'Payments', 'count', 'How many payments.')
					],
					rows: list.map(([code, t]) => ({ currency: currencyLabel(code), invoiced: money2(t.invoiced), paid: money2(t.paid), invoices: t.invoices, payments: t.payments }))
				};
			}
			return result;
		}
	},
	{
		key: 'money-owed',
		question: 'Who owes us, and how late?',
		name: 'Money owed',
		description:
			'Per company linked to Zoho Books with something unpaid: outstanding and overdue in the base currency as of each company’s last Zoho sync (overdue = past its due date on that sync’s day), the oldest unpaid invoice and its age today, the date of the last payment in any currency, and unpaid balances in other currencies (listed, never added). Admins only.',
		folder: 'Clients & integrations',
		chart: 'table',
		adminOnly: true,
		requires: 'zoho',
		duplicable: false,
		// Rows are companies: record ids (API, assistant) are company ids. Only those owing, so no Save as contacts.
		audience: false,
		spec: () => parseReportSpec({ entity: 'companies', filters: NO_FILTERS, columns: ['name'], limit: 100, chart: 'table' }),
		run: async ({ db, now }, spec) => {
			const [org, owed, mirror] = await Promise.all([readZohoOrg(db), moneyOwed(db), zohoMirror(db)]);
			const base = org?.currency_code?.toUpperCase() || null;
			const today = sqliteTime(now).slice(0, 10);
			const items = owed
				.map((o) => {
					const home = (o.currency ?? base ?? '').toUpperCase();
					const other = o.balances.filter((b) => b.currency !== home && b.balance > 0);
					return { o, other };
				})
				.filter(({ o, other }) => (o.outstanding ?? 0) > 0 || other.length > 0)
				.sort((a, b) => nullsLast(a.o.outstanding, b.o.outstanding, -1) || a.o.name.localeCompare(b.o.name));
			const page = items.slice(0, spec.limit);
			const unit = base ? ` (${base})` : '';
			const result = makeResult(
				[
					col('name', 'Company', 'text', 'A company linked to a Zoho Books customer.'),
					col('outstanding', `Outstanding${unit}`, 'currency', 'Unpaid balance of its invoices (not draft or void) in the base currency, as of its last Zoho sync.'),
					col('overdue', `Overdue${unit}`, 'currency', 'The part of that balance whose due date was before the day of its last Zoho sync.'),
					col('oldest_unpaid', 'Oldest unpaid invoice', 'date', 'The date of its oldest invoice with a balance, any currency, draft and void left out.'),
					col('oldest_unpaid_days', 'Days since', 'count', 'Days from that invoice’s date to today (UTC).'),
					col('last_payment', 'Last payment (any currency)', 'date', 'The date of its newest payment in any currency, as of its last Zoho sync.'),
					col('other_currencies', 'Unpaid in other currencies', 'text', 'Unpaid balances in other currencies, each in its own currency, never added to Outstanding.')
				],
				page.map(({ o, other }) => ({
					name: o.name,
					outstanding: o.outstanding,
					overdue: o.overdue,
					oldest_unpaid: o.oldest_unpaid,
					oldest_unpaid_days: o.oldest_unpaid ? daysBetweenDates(o.oldest_unpaid, today) : null,
					last_payment: o.last_payment,
					other_currencies: other.length ? other.map((b) => `${currencyLabel(b.currency)} ${money2(b.balance).toFixed(2)}`).join(', ') : null
				})),
				{ chart: 'table', total: items.length, recordIds: page.map(({ o }) => o.id), links: { name: page.map(({ o }) => `/companies/${o.id}`) } }
			);
			result.rowLabel = { one: 'company', many: 'companies' };
			const asOf = 'Outstanding, Overdue and Last payment are as of each company’s latest sync: Overdue counts invoices past their due date on that sync’s day, not today.';
			result.notices = [`${zohoSyncText(mirror)} ${asOf}`, ...unsyncedNotice(mirror)];
			// #892: the same words, the method part under How these are calculated.
			result.noticeLayout = { status: [zohoSyncText(mirror), ...unsyncedNotice(mirror)], method: [asOf] } satisfies NoticeLayout;
			return result;
		}
	}
];

// --- lookup, params, visibility ---------------------------------------------------------

const BY_KEY = new Map(BUILT_IN_REPORTS.map((report) => [report.key, report]));

export function builtInByKey(key: string): BuiltInDef | null {
	return BY_KEY.get(key) ?? null;
}

/** Each param from `source` (`p_<key>`), checked and clamped; anything unusable is the default. */
export function resolveParams(
	def: BuiltInDef,
	source?: { get(name: string): unknown } | null,
	now: Date = new Date(),
	/** #843: Settings → Timezone, for a report of local periods (`compareZone`): a missing "to" is the local today. */
	zone?: string
): ParamValues {
	const out: ParamValues = {};
	for (const param of def.params ?? []) {
		const raw = source?.get(`p_${param.key}`);
		out[param.key] = cleanParam(param, typeof raw === 'string' ? raw : null);
	}
	// #862: `p_localdays=1` (opt-in, a link's choice) reads a custom range as whole local days.
	const local = wantsLocalDays(def, source);
	if (local) out[LOCAL_DAYS_PARAM] = LOCAL_DAYS;
	if (hasDateRange(def)) {
		// #895: a missing custom "to" is the local today wherever the dates are local days.
		Object.assign(out, customRange(out.from ?? '', out.to ?? '', now, calendarDates(def) ? undefined : zone));
	}
	// #827: `p_compare` = previous | off (also true / false / on / none); else the built-in's default.
	// A built-in that offers no comparison keeps an asked-for `previous`, so the run can say why not.
	const choice = compareParam(source?.get('p_compare'));
	if (def.compare) out.compare = choice ?? compareDefault(def);
	else if (choice === COMPARE_ON) out.compare = COMPARE_ON;
	return out;
}

/**
 * #862: the value of the opt-in link parameter `p_localdays` that makes a built-in read a custom range's
 * `from` / `to` as whole local days in Settings → Timezone (the Business review's links), through the
 * same `localDayRange` the local-period reports (`compareZone`) use, the comparison window included.
 * #895: local days are now the default for every custom range (`localDaysOn`), so the flag changes
 * nothing; it is still accepted and kept on a link. A `compareZone` report and one of plain calendar
 * dates (`CALENDAR_DATE_REPORTS`) ignore it.
 */
export const LOCAL_DAYS = '1';
/** #862: the param's key (`p_localdays` in a link). No built-in may declare a param of this name. */
export const LOCAL_DAYS_PARAM = 'localdays';

/** The built-in has a custom range (`from` / `to` date params). */
function hasDateRange(def: BuiltInDef): boolean {
	const kinds = new Map((def.params ?? []).map((param) => [param.key, param.kind]));
	return kinds.get('from') === 'date' && kinds.get('to') === 'date';
}

/** #862: `p_localdays=1` asked for, on a built-in it changes (a custom range, not `compareZone`). Kept on the link (#895). */
function wantsLocalDays(def: BuiltInDef, source?: { get(name: string): unknown } | null): boolean {
	if (def.compareZone || calendarDates(def) || !hasDateRange(def)) return false;
	const raw = source?.get(`p_${LOCAL_DAYS_PARAM}`);
	return typeof raw === 'string' && raw.trim() === LOCAL_DAYS;
}

/** #895: the built-in's rows carry a plain calendar date, so its custom dates are compared as picked, in no zone. */
function calendarDates(def: BuiltInDef): boolean {
	return CALENDAR_DATE_REPORTS.has(def.key);
}

/**
 * #895: this run reads its custom range as whole local days (Settings → Timezone): every built-in with a
 * custom range, except a report of local periods (`compareZone`, which already does) and one of plain
 * calendar dates.
 */
export function localDaysOn(def: BuiltInDef, params: ParamValues): boolean {
	return !def.compareZone && !calendarDates(def) && hasDateRange(def) && params.range === 'custom';
}

/** #827: a compare value from a URL, a pin or a tool: previous / off, or null for "as the report is set". */
function compareParam(raw: unknown): typeof COMPARE_ON | typeof COMPARE_OFF | null {
	const value = typeof raw === 'string' ? raw.trim().toLowerCase() : raw;
	if (value === true || value === COMPARE_ON || value === 'true' || value === 'on') return COMPARE_ON;
	if (value === false || value === COMPARE_OFF || value === 'false' || value === 'none') return COMPARE_OFF;
	return null;
}

/** #827: what a built-in with no comparison says when one is asked for. */
export const COMPARE_NOT_OFFERED =
	"This report can't be compared with a previous period: it has no time window, or its numbers are not figures for a period.";

const COMPARE_ON = 'previous' as const;
const COMPARE_OFF = 'off' as const;

function compareDefault(def: BuiltInDef): string {
	return def.compare === 'on' ? COMPARE_ON : COMPARE_OFF;
}

/** #827: whether this run of the built-in compares to the previous period. */
export function compareOn(def: BuiltInDef, params: ParamValues): boolean {
	return def.compare != null && (params.compare ?? compareDefault(def)) === COMPARE_ON;
}

/**
 * #843: `resolveParams` with Settings → Timezone, so a missing custom "to" is the local today (#895: in
 * every built-in with local custom dates). Read only when the source asks for a custom range.
 */
export async function resolveParamsIn(
	db: D1Database,
	def: BuiltInDef,
	source?: { get(name: string): unknown } | null,
	now: Date = new Date()
): Promise<ParamValues> {
	const custom = hasDateRange(def) && !calendarDates(def) && String(source?.get('p_range') ?? '').trim() === 'custom';
	return resolveParams(def, source, now, custom ? await getTimezone(db) : undefined);
}

/**
 * #456: a usable custom range. A missing `to` is today (in `zone`, else UTC), a missing `from` 30 days
 * before it; reversed dates are swapped; a span over {@link MAX_CUSTOM_RANGE_DAYS} keeps
 * `to` and moves `from` up.
 */
export function customRange(fromRaw: string, toRaw: string, now: Date = new Date(), zone?: string): { from: string; to: string } {
	const today = zone ? Date.parse(`${localDayOf(now.getTime(), zone)}T00:00:00Z`) : NaN;
	let to = dayMs(toRaw) ?? (Number.isFinite(today) ? today : Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
	let from = dayMs(fromRaw) ?? to - CUSTOM_RANGE_DEFAULT_DAYS * 86_400_000;
	if (from > to) [from, to] = [to, from];
	if (to - from > MAX_CUSTOM_RANGE_DAYS * 86_400_000) from = to - MAX_CUSTOM_RANGE_DAYS * 86_400_000;
	return { from: dayKey(from), to: dayKey(to) };
}

function dayMs(value: string): number | null {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (!m) return null;
	const ms = Date.UTC(+m[1], +m[2] - 1, +m[3]);
	const d = new Date(ms);
	return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3] ? ms : null;
}

function dayKey(ms: number): string {
	return new Date(ms).toISOString().slice(0, 10);
}

/** The params as a query string (`p_<key>=…`); params hidden by `when` are left out. */
export function paramQuery(def: BuiltInDef, params: ParamValues): string {
	const query = new URLSearchParams();
	for (const param of def.params ?? []) {
		if (param.when && params[param.when.key] !== param.when.value) continue;
		query.set(`p_${param.key}`, params[param.key] ?? param.default);
	}
	// #827: only a choice that differs from the built-in's default is part of the link.
	if (def.compare && params.compare && params.compare !== compareDefault(def)) query.set('p_compare', params.compare);
	// #862: a link's `p_localdays=1` travels with it (CSV, pin); since #895 local days need no flag.
	if (localDaysOn(def, params) && params[LOCAL_DAYS_PARAM] === LOCAL_DAYS) query.set(`p_${LOCAL_DAYS_PARAM}`, LOCAL_DAYS);
	return query.toString();
}

function cleanParam(param: BuiltInParam, raw: string | null): string {
	const value = raw?.trim() ?? '';
	if (raw == null) return param.default;
	switch (param.kind) {
		case 'number': {
			const n = Number(value);
			if (!value || !Number.isFinite(n)) return param.default;
			const clamped = Math.min(param.max ?? Number.MAX_SAFE_INTEGER, Math.max(param.min ?? 0, Math.floor(n)));
			return String(clamped);
		}
		case 'select':
			return param.options?.some((option) => option.value === value) ? value : param.default;
		case 'field':
			return value && validFieldKey(value) ? value : '';
		case 'text':
			return value ? value.slice(0, 300) : param.default;
		case 'date':
			return dayMs(value) != null ? value : param.default;
		case 'score':
			return /^[a-z0-9-]{1,80}$/.test(value) ? value : param.default;
		case 'automation':
		case 'campaign':
			// #833: a record id; anything else is the default (blank = first automation / every campaign).
			return /^[1-9]\d{0,14}$/.test(value) ? value : param.default;
		default: {
			const never: never = param.kind;
			return never;
		}
	}
}

export function intentPaths(raw: string): string[] {
	const paths = raw
		.split(/[,\n]/)
		.map((path) => path.trim())
		.filter(Boolean)
		.slice(0, MAX_PATHS);
	return paths.length ? paths : intentPaths(DEFAULT_INTENT_PATHS);
}

/**
 * The spec behind the built-in (Duplicate, "Settings this report uses"), with #827's compare when this
 * run compares. `tz` = Settings → Timezone (#907): a custom range starts at the local midnight the run
 * uses, so one that starts today in a zone ahead of UTC has started and keeps its comparison.
 */
export function builtInSpec(def: BuiltInDef, params: ParamValues, viewer: ReportViewer, tz?: string, now: Date = new Date()): ReportSpec {
	const spec = def.spec(params, viewer);
	const zone = def.compareZone || localDaysOn(def, params) ? tz : undefined;
	const range = zone ? localDayRange(spec.timeRange, zone) : spec.timeRange;
	if (!compareOn(def, params) || spec.entity === 'segments' || !comparisonWindows(range, now, { groupBy: spec.groupBy ?? null, ...(zone ? { zone } : {}) })) return spec;
	return { ...spec, compare: 'previous' };
}

export function isDuplicable(def: BuiltInDef, params: ParamValues): boolean {
	if (typeof def.duplicable === 'function') return def.duplicable(params);
	return def.duplicable ?? !def.run;
}

export function builtInInfo(def: BuiltInDef, params: ParamValues): BuiltInInfo {
	return {
		key: def.key,
		name: def.name,
		question: def.question,
		description: def.description,
		folder: def.folder,
		chart: def.chart,
		params: (def.params ?? []).map((param) => ({ ...param, value: params[param.key] ?? param.default })),
		compare: def.compare ? { on: compareOn(def, params), byDefault: def.compare === 'on' } : null,
		// #827: an all-contacts count is outside the spec too, so its settings panel can't describe it in full.
		custom: (!!def.run || !!def.allContacts) && !isDuplicable(def, params),
		duplicable: isDuplicable(def, params),
		query: paramQuery(def, params),
		pinned: false,
		pinnedHere: false,
		canPin: true,
		readback: null,
		localDays: localDaysOn(def, params)
	};
}

/**
 * #834: pins are shared by everyone. Only an admin may pin, unpin or change the pin of a built-in
 * that is admin-only or runs a member with other params (`memberParams`): otherwise a member
 * could replace an admin's pin with their own settings for everyone.
 */
export function pinAdminOnly(def: BuiltInDef): boolean {
	return !!def.adminOnly || !!def.memberParams;
}

/** Whether this viewer may see the report at all (library row and route). */
export async function builtInVisible(db: D1Database, def: BuiltInDef, viewer: ReportViewer): Promise<boolean> {
	if (def.adminOnly && viewer.role !== 'admin') return false;
	if (viewer.role !== 'admin' && specMentionsSensitive(def.spec(resolveParams(def), viewer))) return false;
	// #834: a report that `requires` an integration is listed and shows a Connect state until it is connected.
	return true;
}

export async function builtInsFor(db: D1Database, viewer: ReportViewer): Promise<BuiltInDef[]> {
	const out: BuiltInDef[] = [];
	for (const def of BUILT_IN_REPORTS) if (await builtInVisible(db, def, viewer)) out.push(def);
	return out;
}

/** Run a built-in. Members get the engine's "Admins only" refusal for an admin report. */
export async function runBuiltIn(
	db: D1Database,
	def: BuiltInDef,
	params: ParamValues,
	viewer: ReportViewer,
	now: Date = new Date(),
	opts: { limit?: number | null } = {}
): Promise<ReportResult> {
	const result = await runBuiltInWindows(db, def, params, viewer, now, opts);
	// #888: rows by week or month mark the one still running.
	const calendar = PERIOD_REPORTS[def.key];
	return calendar ? withCurrentPeriod(result, now, calendar === 'local' ? await getTimezone(db) : undefined) : result;
}

async function runBuiltInWindows(
	db: D1Database,
	def: BuiltInDef,
	params: ParamValues,
	viewer: ReportViewer,
	now: Date,
	opts: { limit?: number | null }
): Promise<ReportResult> {
	if (def.adminOnly && viewer.role !== 'admin') throw new ReportError(adminOnlyMessage([def.name]));
	// #834: after the admin check, so only a viewer allowed to see the report learns whether Zoho is connected.
	if (def.requires === 'zoho' && !(await zohoConnected(db))) return zohoSetupResult();
	let spec = def.spec(params, viewer);
	// #456: API and CSV runs may raise (or lower) the built-in's row limit, up to the engine cap.
	if (opts.limit != null && Number.isFinite(opts.limit) && opts.limit >= 1) {
		spec = { ...spec, limit: Math.min(Math.floor(opts.limit), CAMPAIGN_FETCH_CAP) };
	}
	// #843: a report of local periods reads a custom range's dates as local days too; #895: so does
	// every built-in with a custom range, except one of plain calendar dates; the result says which.
	const picked = spec.timeRange;
	const zone = def.compareZone || localDaysOn(def, params) ? await getTimezone(db) : undefined;
	if (zone) spec = { ...spec, timeRange: localDayRange(spec.timeRange, zone) };
	const result = await runBuiltInPasses(db, def, params, viewer, now, spec, zone);
	const customDates = hasDateRange(def) && params.range === 'custom' ? customDatesFor(picked, zone ? { zone } : 'calendar') : null;
	return customDates ? { ...result, customDates } : result;
}

async function runBuiltInPasses(
	db: D1Database,
	def: BuiltInDef,
	params: ParamValues,
	viewer: ReportViewer,
	now: Date,
	spec: ReportSpec,
	zone: string | undefined
): Promise<ReportResult> {
	const base: PassOptions = def.allContacts ? { allContacts: true } : {};
	const ctx: RunContext = { db, viewer, params, now, memo: new Map(), ...(zone ? { zone } : {}) };
	const once = async (s: ReportSpec, pass: PassOptions = base): Promise<ReportResult> =>
		(def.run ? await def.run({ ...ctx, pass }, s) : null) ?? (await runReportPass(db, s, viewer, pass));
	if (!def.compare) {
		const result = await once(spec);
		return params.compare === 'previous' ? { ...result, compareUnavailable: COMPARE_NOT_OFFERED } : result;
	}
	if (!compareOn(def, params)) return await once(spec);
	// #827: this window and the previous one, from one clock reading; the previous pass is the one extra.
	const windows = comparisonWindows(spec.timeRange, now, { groupBy: spec.groupBy ?? null, ...(zone ? { zone } : {}) });
	if (!windows) return { ...(await once(spec)), compareUnavailable: noWindowReason(spec.timeRange) };
	const blocked = def.compareBlocked ? await def.compareBlocked(ctx, windows) : null;
	if (blocked) return { ...(await once(spec)), compareUnavailable: blocked };
	const limits: CompareLimits = def.compareLimits ? await def.compareLimits({ db, params, now, windows }) : {};
	const result = await runCompared(once, spec, windows, {
		key: (typeof def.compareKey === 'function' ? def.compareKey(params) : def.compareKey) ?? spec.groupBy ?? null,
		chart: def.chart,
		entity: spec.entity,
		pass: { ...base, ...comparePass(spec, windows, now) },
		override: { ...compareOverrides(spec, windows, now), ...(limits.override ?? {}) },
		direction: def.compareDirection,
		...(zone ? { zone } : {}),
		notes: async () => [
			...(await comparisonNotes(db, { ...spec, timeRange: windows.current }, now, !!def.allContacts || widensContacts(spec, windows, now))),
			...(limits.notes ?? []),
			...(def.compareMemoNotes ? def.compareMemoNotes(ctx.memo) : [])
		]
	});
	return limits.rows ? unknownPrevious(result, limits.rows) : result;
}

/**
 * #862: run a built-in over exact UTC bounds (`from` / `to` 'YYYY-MM-DD HH:MM:SS', both included), without
 * comparison: the Business review's local days. Otherwise `runBuiltIn`'s uncompared path (the admin and Zoho checks,
 * the row limit, `run` else the engine), so a figure read from the rows is the report's own. `zone` is handed to
 * the run (a report of local periods uses it instead of reading Settings → Timezone again).
 */
export async function runBuiltInBetween(
	db: D1Database,
	def: BuiltInDef,
	params: ParamValues,
	viewer: ReportViewer,
	bounds: { from: string; to: string },
	now: Date,
	opts: { zone?: string; limit?: number | null; memo?: Map<string, unknown> } = {}
): Promise<ReportResult> {
	if (def.adminOnly && viewer.role !== 'admin') throw new ReportError(adminOnlyMessage([def.name]));
	if (def.requires === 'zoho' && !(await zohoConnected(db))) return zohoSetupResult();
	let spec: ReportSpec = { ...def.spec(params, viewer), timeRange: { from: bounds.from, to: bounds.to } };
	if (opts.limit != null && Number.isFinite(opts.limit) && opts.limit >= 1) {
		spec = { ...spec, limit: Math.min(Math.floor(opts.limit), CAMPAIGN_FETCH_CAP) };
	}
	const pass: PassOptions = def.allContacts ? { allContacts: true } : {};
	// `memo` (optional) lets the caller read what the run left there (the review's campaign counts,
	// Audience growth's today line and tier record state), so nothing is read twice.
	const ctx: RunContext = { db, viewer, params, now, memo: opts.memo ?? new Map(), pass, ...(opts.zone ? { zone: opts.zone } : {}) };
	return (def.run ? await def.run(ctx, spec) : null) ?? (await runReportPass(db, spec, viewer, pass));
}

/** #833: the given rows' given numbers have no known previous value (n/a), whatever the run read. */
function unknownPrevious(result: ReportResult, rows: NonNullable<CompareLimits['rows']>): ReportResult {
	const compare = result.compare;
	if (!compare) return result;
	const keys = new Set(rows.keys);
	const blank = (cells: Record<string, CompareCell>): Record<string, CompareCell> => {
		const out = { ...cells };
		for (const column of rows.columns) if (out[column]) out[column] = { previous: null, change: null };
		return out;
	};
	return {
		...result,
		compare: {
			...compare,
			rows: compare.rows.map((cells, i) => (keys.has(result.rowKeys?.[i] ?? '') ? blank(cells) : cells)),
			onlyPrevious: compare.onlyPrevious.map((item) => (item.rowKey != null && keys.has(item.rowKey) ? { ...item, cells: blank(item.cells) } : item))
		}
	};
}

export { NO_EARLIER_PERIOD };

// --- result helpers ---------------------------------------------------------------------

function col(key: string, label: string, format: MetricFormat, definition: string): ReportColumn {
	return { key, label, format, definition };
}

/** #827: a built-in's own column that is a figure for the report's window (compared). */
function windowed(column: ReportColumn): ReportColumn {
	return { ...column, windowed: true };
}

/** #834: the stand-in spec of a pipeline / money built-in: a `pipeline` spec, so the comparison
 *  windows follow its range and grouping and no contact or campaign rule applies. */
function pipelineSpec(chart: ReportChart, opts: { range?: ReportSpec['timeRange']; groupBy?: 'month' } = {}): ReportSpec {
	return parseReportSpec({
		entity: 'pipeline',
		filters: NO_FILTERS,
		columns: ['cards'],
		...(opts.groupBy ? { groupBy: opts.groupBy } : {}),
		...(opts.range ? { timeRange: opts.range } : {}),
		limit: 100,
		chart
	});
}

/** #834: Next steps due looks this many days past today. */
const NEXT_STEP_DAYS = 7;

/** #834: Deals by owner's rows without a user (ids are positive). */
const NO_OWNER = 0;
const NO_CARD = -1;

/** A calendar date 'YYYY-MM-DD' plus `days`. */
function addCalendarDays(day: string, days: number): string {
	const [y, m, d] = day.split('-').map(Number) as [number, number, number];
	return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Whole days from one calendar date to another (never negative). */
function daysBetweenDates(from: string, to: string): number {
	const ms = (day: string) => {
		const [y, m, d] = day.slice(0, 10).split('-').map(Number) as [number, number, number];
		return Date.UTC(y, m - 1, d);
	};
	return Math.max(0, Math.round((ms(to) - ms(from)) / 86_400_000));
}

/** #834: open deals per owner today (cards in an open stage, active contacts). */
async function openDealsByOwner(db: D1Database): Promise<{ owner: number | null; open_deals: number; open_value: number | null }[]> {
	const rows = await db
		.prepare(
			`SELECT pc.owner_user_id AS owner, COUNT(*) AS open_deals, SUM(pc.value) AS open_value
			 FROM pipeline_cards pc
			 JOIN pipeline_stages s ON s.id = pc.stage_id AND s.kind = 'open'
			 JOIN contacts c ON c.id = pc.contact_id AND c.archived_at IS NULL
			 GROUP BY pc.owner_user_id`
		)
		.all<{ owner: number | null; open_deals: number; open_value: number | null }>();
	return rows.results ?? [];
}

/** User id → display name (name, else @login). One JSON-array bind. */
async function ownerNames(db: D1Database, ids: number[]): Promise<Map<number, string>> {
	const out = new Map<number, string>();
	if (!ids.length) return out;
	const rows = await db
		.prepare(`SELECT id, name, github_login FROM users WHERE id IN (SELECT value FROM json_each(?))`)
		.bind(JSON.stringify(ids))
		.all<{ id: number; name: string | null; github_login: string | null }>();
	for (const row of rows.results ?? []) out.set(row.id, row.name?.trim() || (row.github_login ? `@${row.github_login}` : `User #${row.id}`));
	return out;
}

type MoneySum = { kind: 'invoice' | 'payment'; month: string; currency: string; n: number; amount: number };

/**
 * #834: invoices (draft and void left out, the invoice total) and payments of the Zoho mirror per
 * UTC month and currency, dated in the window. A row dated on a day counts from the start of that
 * day, so each day falls in exactly one of two back-to-back windows.
 */
async function zohoMonthlySums(db: D1Database, from: string, to: string, linkIds: number[]): Promise<MoneySum[]> {
	if (!linkIds.length) return [];
	// #834: only the given links' customers (their first full sync finished), as one JSON-array bind.
	const linked = `IN (SELECT zoho_contact_id FROM company_zoho_contacts WHERE id IN (SELECT value FROM json_each(?3)))`;
	const rows = await db
		.prepare(
			`SELECT 'invoice' AS kind, substr(zi.date, 1, 7) AS month, UPPER(COALESCE(zi.currency_code, '')) AS currency,
			        COUNT(*) AS n, COALESCE(SUM(zi.total), 0) AS amount
			 FROM zoho_invoices zi
			 WHERE zi.date IS NOT NULL AND (substr(zi.date, 1, 10) || ' 00:00:00') >= ?1 AND (substr(zi.date, 1, 10) || ' 00:00:00') <= ?2
			   AND zi.zoho_contact_id ${linked}
			   AND LOWER(COALESCE(zi.status, '')) NOT IN ('draft', 'void')
			 GROUP BY month, currency
			 UNION ALL
			 SELECT 'payment' AS kind, substr(zp.date, 1, 7) AS month, UPPER(COALESCE(zp.currency_code, '')) AS currency,
			        COUNT(*) AS n, COALESCE(SUM(zp.amount), 0) AS amount
			 FROM zoho_payments zp
			 WHERE zp.date IS NOT NULL AND (substr(zp.date, 1, 10) || ' 00:00:00') >= ?1 AND (substr(zp.date, 1, 10) || ' 00:00:00') <= ?2
			   AND zp.zoho_contact_id ${linked}
			 GROUP BY month, currency
			 ORDER BY currency, month`
		)
		.bind(from, to, JSON.stringify(linkIds))
		.all<MoneySum>();
	return rows.results ?? [];
}

function addSum(target: { invoiced: number; paid: number; invoices: number; payments: number }, row: MoneySum): void {
	if (row.kind === 'invoice') {
		target.invoiced += Number(row.amount) || 0;
		target.invoices += Number(row.n) || 0;
	} else {
		target.paid += Number(row.amount) || 0;
		target.payments += Number(row.n) || 0;
	}
}

/** Money to the cent. */
function money2(value: number): number {
	return Math.round(value * 100) / 100;
}

/** Every UTC month 'YYYY-MM' from the month of `from` to the month of `to`. */
function monthsBetween(from: string, to: string): string[] {
	const out: string[] = [];
	let [y, m] = from.slice(0, 7).split('-').map(Number) as [number, number];
	const end = to.slice(0, 7);
	for (let guard = 0; guard < 400; guard++) {
		const key = `${y}-${String(m).padStart(2, '0')}`;
		if (key > end) break;
		out.push(key);
		m++;
		if (m > 12) {
			m = 1;
			y++;
		}
	}
	return out;
}

type OwedRow = {
	id: number;
	name: string;
	outstanding: number | null;
	overdue: number | null;
	currency: string | null;
	last_payment: string | null;
	oldest_unpaid: string | null;
	balances: { currency: string; balance: number }[];
};

/** #834: each company linked to Zoho: its billing roll-up, oldest unpaid invoice and unpaid balance per currency. */
async function moneyOwed(db: D1Database): Promise<OwedRow[]> {
	const [companies, balances] = await db.batch([
		db.prepare(
			`SELECT co.id AS id, co.name AS name, cm.ar_outstanding AS outstanding, cm.ar_overdue AS overdue,
			        cm.billing_currency AS currency, cm.last_payment_at AS last_payment,
			        (SELECT MIN(zi.date) FROM zoho_invoices zi JOIN company_zoho_contacts z ON z.zoho_contact_id = zi.zoho_contact_id
			          WHERE z.company_id = co.id AND COALESCE(zi.balance, 0) > 0
			            AND LOWER(COALESCE(zi.status, '')) NOT IN ('draft', 'void')) AS oldest_unpaid
			 FROM companies co LEFT JOIN company_metrics cm ON cm.company_id = co.id
			 WHERE EXISTS (SELECT 1 FROM company_zoho_contacts z WHERE z.company_id = co.id)`
		),
		db.prepare(
			`SELECT z.company_id AS company_id, UPPER(COALESCE(zi.currency_code, '')) AS currency, SUM(zi.balance) AS balance
			 FROM zoho_invoices zi JOIN company_zoho_contacts z ON z.zoho_contact_id = zi.zoho_contact_id
			 WHERE COALESCE(zi.balance, 0) > 0 AND LOWER(COALESCE(zi.status, '')) NOT IN ('draft', 'void')
			 GROUP BY z.company_id, currency`
		)
	]);
	const byCompany = new Map<number, { currency: string; balance: number }[]>();
	for (const row of (balances.results ?? []) as { company_id: number; currency: string; balance: number }[]) {
		const list = byCompany.get(row.company_id) ?? [];
		list.push({ currency: row.currency, balance: Number(row.balance) || 0 });
		byCompany.set(row.company_id, list);
	}
	return ((companies.results ?? []) as Omit<OwedRow, 'balances'>[]).map((row) => ({ ...row, balances: byCompany.get(row.id) ?? [] }));
}

/** #834: a currency code as shown; a row stored without one is "Unknown currency", never a blank code. */
function currencyLabel(code: string | null | undefined): string {
	return code ? code : 'Unknown currency';
}

/** #834: what a Zoho Books report shows while Zoho isn't connected: no rows and a plain Connect state. */
function zohoSetupResult(): ReportResult {
	const result = makeResult([], [], { chart: 'table' });
	result.total = 0;
	result.setup = { text: 'Connect Zoho Books to see this report.', href: '/settings/integrations', link: 'Settings → Integrations' };
	return result;
}

/** #834: what the Zoho mirror holds, per linked customer, read once per run. */
type ZohoMirror = {
	/** Linked customers. */
	linked: number;
	/** Link ids whose first full sync finished: only their invoices and payments are read. */
	included: number[];
	/** Linked customers whose first full sync hasn't finished: left out. */
	unsynced: number;
	/** The first day every included customer is in the mirror (the latest of their starts), and whose start it is. */
	start: string | null;
	startCompany: string | null;
	/** The newest and oldest last successful sync of the included customers (UTC 'YYYY-MM-DD HH:MM:SS'). */
	newest: string | null;
	oldest: string | null;
	oldestCompany: string | null;
};

/**
 * #834: each linked customer's mirror start is `mirror_from`, which the sync writes when it
 * backfills (24 months before that run, `BACKFILL_MONTHS`) and an organization switch resets. A
 * customer whose first full sync hasn't finished (a cursor or the sync stamp missing) has no
 * start and is left out. A link synced before `mirror_from` existed counts from its last
 * successful sync minus 24 months (later than its real start, never earlier).
 */
async function zohoMirror(db: D1Database): Promise<ZohoMirror> {
	const rows = await db
		.prepare(
			`SELECT z.id AS id, co.name AS company, z.last_synced_at AS synced,
			        CASE WHEN z.invoices_cursor IS NULL OR z.payments_cursor IS NULL OR z.last_synced_at IS NULL THEN NULL
			             ELSE COALESCE(z.mirror_from, date(z.last_synced_at, ?)) END AS start
			 FROM company_zoho_contacts z JOIN companies co ON co.id = z.company_id
			 ORDER BY z.id`
		)
		.bind(`-${BACKFILL_MONTHS} months`)
		.all<{ id: number; company: string; synced: string | null; start: string | null }>();
	const all = rows.results ?? [];
	const ready = all.filter((row) => row.start != null);
	const out: ZohoMirror = {
		linked: all.length,
		included: ready.map((row) => row.id),
		unsynced: all.length - ready.length,
		start: null,
		startCompany: null,
		newest: null,
		oldest: null,
		oldestCompany: null
	};
	for (const row of ready) {
		if (out.start == null || row.start! >= out.start) [out.start, out.startCompany] = [row.start, row.company];
		if (out.newest == null || row.synced! > out.newest) out.newest = row.synced;
		if (out.oldest == null || row.synced! < out.oldest) [out.oldest, out.oldestCompany] = [row.synced, row.company];
	}
	return out;
}

/** #834: "History starts on <date>: <Company>, the most recently added customer, is mirrored from then." */
function historyStartText(m: ZohoMirror): string {
	return `History starts on ${m.start}: ${m.startCompany}, the most recently added customer, is mirrored from then.`;
}

/** #834: what Invoiced and paid by month holds, said on the report. */
function historyNotice(m: ZohoMirror): string {
	if (!m.linked) return 'Customers linked to a company only, and no company is linked to a Zoho Books customer yet.';
	if (!m.start) return 'Customers linked to a company only, and none of them is synced yet.';
	return `Customers linked to a company only. ${historyStartText(m)} Unlinking a company removes its invoices from past months.`;
}

/** #834: "N linked customers are not synced yet and are not included." (none: nothing). */
function unsyncedNotice(m: ZohoMirror): string[] {
	if (!m.unsynced) return [];
	return [
		m.unsynced === 1
			? '1 linked customer is not synced yet and is not included.'
			: `${m.unsynced} linked customers are not synced yet and are not included.`
	];
}

function stampMs(at: string): number {
	return Date.parse(`${at.slice(0, 19).replace(' ', 'T')}Z`);
}

/**
 * #834: how fresh the mirror is, from the customers' last successful syncs (an unlink is not a
 * sync). When the newest and oldest are more than a day apart both are named, the oldest with its
 * company, so a company whose sync is failing isn't hidden.
 */
function zohoSyncText(m: ZohoMirror): string {
	if (!m.newest || !m.oldest) return 'Zoho has not synced yet.';
	const show = (at: string) => `${at.slice(0, 16).replace('T', ' ')} UTC`;
	if (stampMs(m.newest) - stampMs(m.oldest) > 86_400_000) return `Newest Zoho sync ${show(m.newest)}. Oldest: ${show(m.oldest)} (${m.oldestCompany}).`;
	return `Zoho last synced ${show(m.newest)}.`;
}

/**
 * #834: the first and last UTC day a window reads (a row dated on a day counts from the start of
 * that day), the last never after the day of `syncedTo` (the data is only as of that sync).
 */
function includedDays(from: string, to: string, syncedTo: string | null = null): { first: string; last: string } {
	const day = from.slice(0, 10);
	const first = from.length > 10 && from.slice(11) !== '00:00:00' ? addCalendarDays(day, 1) : day;
	const toDay = to.slice(0, 10);
	const syncDay = syncedTo ? syncedTo.slice(0, 10) : null;
	return { first, last: syncDay && syncDay < toDay ? syncDay : toDay };
}

/** #834: how much of `month` the window, the history and the last sync cover. `none`: no data at all. */
function monthCoverage(month: string, days: { first: string; last: string }, start: string): { text: string; none: boolean } {
	const monthFirst = `${month}-01`;
	const monthLast = addCalendarDays(nextMonthFirst(month), -1);
	if (monthLast < start) return { text: `No data: history starts on ${start}`, none: true };
	const begin = [monthFirst, days.first, start].sort()[2]!;
	const end = [monthLast, days.last].sort()[0]!;
	if (begin > end) return { text: `No data: synced up to ${days.last}`, none: true };
	return { text: begin === monthFirst && end === monthLast ? 'Whole month' : `${begin} to ${end}`, none: false };
}

function nextMonthFirst(month: string): string {
	const [y, m] = month.split('-').map(Number) as [number, number];
	return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
}

/**
 * #834: a blank row for every period with no snapshot from the first one to the current period
 * (`now`), so a missing day, week or month reads as a gap (blank cells, the line breaks), never as
 * 0 or a line drawn straight through it, and snapshots that stopped don't look current.
 */
function withHistoryGaps(result: ReportResult, bucket: HistoryBucket, now: Date): ReportResult {
	const byPeriod = new Map(result.rows.map((row) => [String(row.period), row]));
	const periods = [...byPeriod.keys()];
	if (!periods.length) return result;
	const current = bucketOf(sqliteTime(now).slice(0, 10), bucket);
	const newest = periods[periods.length - 1]!;
	const last = current > newest ? current : newest;
	const rows: Record<string, unknown>[] = [];
	for (let period = periods[0]!, guard = 0; period <= last && guard < 4000; period = nextPeriod(period, bucket), guard++) {
		rows.push(byPeriod.get(period) ?? { period });
	}
	const out = makeResult(result.columns, rows, { chart: 'line', xKey: 'period', yKey: 'total' });
	return { ...result, rows: out.rows, total: out.total, truncated: out.truncated, chartSeries: out.chartSeries };
}

function nextPeriod(period: string, bucket: HistoryBucket): string {
	if (bucket === 'month') return nextMonthFirst(period).slice(0, 7);
	return addCalendarDays(period, bucket === 'week' ? 7 : 1);
}

function makeResult(
	columns: ReportColumn[],
	rows: Record<string, unknown>[],
	opts: {
		chart: ReportChart;
		xKey?: string;
		yKey?: string;
		/** #454: chart these columns as series (2–4). */
		yKeys?: string[];
		total?: number;
		truncated?: boolean;
		recordIds?: (number | null)[];
		heatmap?: HeatmapMeta;
		links?: Record<string, (string | null)[]>;
	}
): ReportResult {
	const cleaned = rows.map((row) => {
		const out: Record<string, unknown> = {};
		for (const column of columns) out[column.key] = row[column.key] ?? null;
		return out;
	});
	const total = opts.total ?? cleaned.length;
	const result: ReportResult = { columns, rows: cleaned, total, truncated: opts.truncated ?? total > cleaned.length };
	const series = chartFor(opts.chart, columns, cleaned, opts.xKey, opts.yKey, opts.yKeys);
	if (series) result.chartSeries = series;
	if (opts.heatmap) result.heatmap = opts.heatmap;
	if (opts.recordIds?.some((id) => id != null)) result.recordIds = opts.recordIds;
	if (opts.links) result.links = opts.links;
	return result;
}

/** #833: why a drop-off's path counts aren't compared when the automation has a "Go to" step. */
const DROPOFF_GOTO_REASON =
	'This automation has a Go to step: a pass can decide at a step again and only its latest decision is kept, so the paths of an earlier period can’t be rebuilt.';

/** #833: why a restart automation's drop-off isn't compared past the prune's cut-off. */
const DROPOFF_RESTART_REASON = `This automation restarts passes, and the passes a restart ended are deleted after ${RESTART_PRUNE_DAYS} days with their steps and paths, so the earlier period is incomplete.`;

/** #843: moved to local-days.ts (#895), kept here for the callers that import it from builtins. */
export { localDayRange };

/** #843: Audience growth's memo key for today's quiet line. */
export const QUIET_MEMO = 'audience-growth:quiet';

/** #854: Audience growth's memo key for the tier record's state (read once, both passes). */
export const TIER_STATE_MEMO = 'audience-growth:tier-state';

/** #854: the blank and so-far rules, in Audience growth's Went quiet / Came back definitions. */
const TIER_BLANK_DEFINITION =
	"Blank, never 0, only when the period starts before the first recorded day, includes a day in a gap the report names, or has no day recorded yet (it starts today). A period still in progress is counted through the last recorded day (a day is recorded by the next night's pass). When the range starts part way through a day, the first period counts that whole local day, while Added and Lost start at the range's time. In a comparison, the day where the two periods meet counts in this period only.";

/** #854: Audience growth's memo key: the current window's first local day (the previous window stops before it). */
const TIER_FIRST_DAY_MEMO = 'audience-growth:tier-first-day';

/** #854: one notice per week of Score band changes that the range cuts short, naming the days counted. */
function partialWeekNotices(c: TierWindowCounts): string[] {
	const out: string[] = [];
	for (const p of c.plans) {
		if (p.blank !== null || !(p.cutStart || (p.cutEnd && p.lastDay < c.today))) continue;
		const counted = addDays(p.period.e, -1);
		out.push(
			counted >= p.lastDay
				? `The week of ${p.period.key} is partial: it counts ${p.period.s} to ${p.lastDay}, the days inside the range.`
				: `The week of ${p.period.key} is partial: it counts ${p.period.s} to ${counted}, the days inside the range recorded so far (the range runs to ${p.lastDay}).`
		);
	}
	return out;
}

/** #854: Score band changes' columns, in order. */
const BAND_COUNT_KEYS = ['moves', 'contacts', 'moved_up', 'moved_down', 'went_quiet', 'came_back'] as const;

/** #843: why Audience growth's Net gets no change. */
export const NET_NOT_COMPARED = 'A signed difference (added − lost) that can be zero or below zero, so a percent change of it means nothing: compare Added and Lost (total).';

/** #843: Wins by email's memo key for the sources the current period kept (null = nothing folded). */
const WINS_KEPT_MEMO = 'wins-by-email:kept';

/** #843: Email to won's memo key for whether the current period can still grow. */
const FUNNEL_MEMO = 'email-to-won:open';

/** #843: Audience growth's period ('day' | 'week' | 'month'). */
function growthBucket(p: ParamValues): HistoryBucket {
	return p.by === 'day' || p.by === 'month' ? p.by : 'week';
}

/** #833: a result with this period's own caveats (none = unchanged). */
function withWarnings(result: ReportResult, warnings: string[]): ReportResult {
	return warnings.length ? { ...result, warnings: [...(result.warnings ?? []), ...warnings] } : result;
}

/**
 * #833: the automations in restart mode that can be rows of a compared Automation results: with a
 * pass active now, or started or ended between `from` and `to`. By name.
 */
async function restartAutomations(db: D1Database, from: string, to: string): Promise<{ id: number; name: string }[]> {
	const res = await db
		.prepare(
			`SELECT a.id AS id, a.name AS name FROM automations a
			 WHERE a.reentry = 'restart' AND EXISTS (
			   SELECT 1 FROM automation_enrollments e WHERE e.automation_id = a.id
			     AND (e.status = 'active' OR (e.enrolled_at >= ?1 AND e.enrolled_at <= ?2) OR (e.ended_at >= ?1 AND e.ended_at <= ?2)))
			 ORDER BY a.name COLLATE NOCASE, a.id`
		)
		.bind(from, to)
		.all<{ id: number; name: string }>();
	return res.results ?? [];
}

/**
 * #833: a form report's window starts before what some of its forms still keep (`pruneSubmissions`
 * deletes each form's older submissions): one warning per such form.
 */
async function formWarnings(db: D1Database, w: ActivityWindow, now: Date): Promise<string[]> {
	const cut = formsCutBefore(await formRetentions(db, w, now), w.from);
	return cut.sort((a, b) => (a.horizon > b.horizon ? -1 : a.horizon < b.horizon ? 1 : a.name.localeCompare(b.name))).map(formCutText);
}

/**
 * #833: when the previous window starts before what the forms in either period still keep, no
 * number of a form report is compared: the earlier period is missing deleted submissions.
 * `released` notes that a held submission released since counts as what its release made it.
 */
function formCompareLimits(released: string): NonNullable<BuiltInDef['compareLimits']> {
	return async ({ db, now, windows }) => {
		const forms = await formRetentions(db, { from: windows.previous.from, to: windows.current.to }, now);
		const cut = formsCutBefore(forms, windows.previous.from);
		const notes = [released];
		if (!cut.length) return { notes };
		// The form whose deleted submissions reach latest decides the wording.
		const latest = cut.reduce((a, b) => (b.horizon > a.horizon ? b : a));
		const reason =
			latest.by === 'days'
				? `Form submissions are kept for ${Math.min(...cut.filter((f) => f.by === 'days').map((f) => f.days))} days, so the earlier period is incomplete.`
				: `Form submissions from before ${latest.horizon.slice(0, 10)} have been deleted, so the earlier period is incomplete.`;
		const override: Record<string, string> = {};
		for (const key of ['submissions', 'new_contacts', 'updated', 'no_contact', 'held', 'spam']) override[key] = reason;
		return { override, notes };
	};
}

/** #833: a count that is a figure for the period (compared with the previous one). */
function periodCol(key: string, label: string, definition: string): ReportColumn {
	return { ...col(key, label, 'count', definition), windowed: true };
}

/**
 * #833: the stand-in spec of an activity built-in: only its time range and chart matter (the run
 * reads activity.ts). The pipeline entity carries no comparison notes or present-day overrides.
 */
function activitySpec(p: ParamValues, chart: ReportChart): ReportSpec {
	return parseReportSpec({ entity: 'pipeline', filters: NO_FILTERS, columns: ['cards'], timeRange: timeRangeFor(p), limit: 100, chart });
}

/** #833: a spec range as activity.ts window bounds (All time = open on both sides). */
function windowOf(range: ReportSpec['timeRange'], now: Date): ActivityWindow {
	if (!range || ('preset' in range && range.preset === 'all')) return { from: null, to: null };
	return boundsOf(range, now);
}

type KeyedItem = { key: string; row: Record<string, unknown>; links?: Record<string, string | null> };

/**
 * #833: a grouped result whose rows are matched across periods by `key` (`rowKeys`). A pass
 * restricted to some groups (`onlyGroups`, the previous period of a cut report) keeps exactly
 * those, uncut, and says so (`restricted`); otherwise the rows are cut to the spec's limit.
 */
function keyedResult(
	columns: ReportColumn[],
	items: KeyedItem[],
	spec: ReportSpec,
	pass: PassOptions | undefined,
	opts: { chart: ReportChart; xKey?: string; yKey?: string; rowLabel?: { one: string; many: string } }
): ReportResult {
	const only = pass?.onlyGroups ? new Set(pass.onlyGroups.map((key) => String(key))) : null;
	const page = only ? items.filter((item) => only.has(item.key)) : items.slice(0, spec.limit);
	const linkKeys = [...new Set(page.flatMap((item) => Object.keys(item.links ?? {})))];
	const links: Record<string, (string | null)[]> = {};
	for (const key of linkKeys) links[key] = page.map((item) => item.links?.[key] ?? null);
	const result = makeResult(
		columns,
		page.map((item) => item.row),
		{ chart: opts.chart, xKey: opts.xKey, yKey: opts.yKey, total: only ? page.length : items.length, ...(linkKeys.length ? { links } : {}) }
	);
	result.rowKeys = page.map((item) => item.key);
	if (only) result.restricted = true;
	if (opts.rowLabel) result.rowLabel = opts.rowLabel;
	return result;
}

/** #871: the memo key a revenue attribution report's current pass leaves its kept row keys under. */
function attributionMemoKey(kind: 'first' | 'last'): string {
	return kind === 'first' ? 'revenue-by-first-touch:kept' : 'revenue-by-last-touch:kept';
}

/** #871: when the current period folded rows, the previous period's Other row holds every row it didn't keep. */
function attributionFoldNote(memo: Map<string, unknown>, kind: 'first' | 'last'): string[] {
	if (!(memo.get(attributionMemoKey(kind)) instanceof Set)) return [];
	const other = kind === 'first' ? OTHER_SOURCES_TOUCH_LABEL : OTHER_TOUCHES_LABEL;
	return [`The previous period’s “${other}” holds the rows not kept this period`];
}

/** #871: the shared result of the two revenue attribution built-ins. */
function attributionResult(
	credit: { total: number; rows: AttributionRow[] },
	o: { kind: 'first' | 'last'; admin: boolean; spec: ReportSpec; pass: PassOptions | undefined; memo: Map<string, unknown>; from: string; now: Date }
): ReportResult {
	const first = o.kind === 'first';
	const memoKey = attributionMemoKey(o.kind);
	const otherLabel = first ? OTHER_SOURCES_TOUCH_LABEL : OTHER_TOUCHES_LABEL;
	// Within the row limit and still adding up to every win; a compared run's previous pass keeps
	// the rows the current pass kept (left in `memo`).
	const keep = o.memo.get(memoKey) as Set<string> | null | undefined;
	const rows = foldAttributionRows(credit.rows, o.spec.limit, otherLabel, keep ?? null);
	const folded = rows.some((r) => r.kind === 'other');
	if (!o.memo.has(memoKey)) o.memo.set(memoKey, folded ? new Set(rows.filter((r) => r.kind !== 'other').map((r) => r.key)) : null);
	const keyCol = first ? 'channel' : 'touch';
	const columns: ReportColumn[] = [
		first
			? col(
					'channel',
					'First touch',
					'text',
					`How the contact first arrived: their stored source (the grouping New contacts by source uses), with a plain name, split by the hosted form that created them while that form keeps the submission. Two rows that would read the same also show the stored source (or the form’s id). "${UNKNOWN_SOURCE_LABEL}": no source stored. "${OTHER_SOURCES_TOUCH_LABEL}": the channels past the row limit, added together.`
				)
			: col(
					'touch',
					'Last touch',
					'text',
					`The contact's last counted touch before the win, within ${CREDIT_DAYS} days (exactly ${CREDIT_DAYS} days still counts; a touch in the same second as the win does not): a real email click (credited to its campaign or automation; "${DIRECT_LABEL}" for an email with no list and no automation), a hosted form submission that added or updated them, or a site visit with a UTM source or an outside referrer (not the site’s own domain, its subdomains or its allowed origins). A site visit within ${CLICK_LANDING_MINUTES} minutes after a counted email click is that click landing: the click keeps the credit. Opens never count. "${NO_TOUCH_LABEL}" when there was none. "${OTHER_TOUCHES_LABEL}": the touches past the row limit, added together.`
				),
		windowed(col('won_deals', 'Won deals', 'count', 'Deals whose final outcome in the range is a win (the Win rate rule), credited here.')),
		windowed(col('share', 'Share of all won', 'pct', 'Won deals here ÷ every deal won in the range.'))
	];
	if (o.admin) {
		columns.push(
			{
				...col('value', 'Value (current deals)', 'currency', 'Sum of the card values of the wins that are still the contact’s current deal and have a value. A past deal’s value was never recorded; an empty value adds nothing.'),
				windowed: false,
				notComparable: 'The cards’ value today, not their value when they were won.'
			},
			{
				...col('value_known', 'Deals with a value', 'count', 'How many of the wins are still the contact’s current deal and have a value on the card, so their value is in Value. A win whose card value is empty is not counted here.'),
				windowed: false,
				notComparable: 'Depends on which deals are still current today.'
			},
			{
				...col('avg_value', 'Average deal value', 'currency', 'Value (current deals) ÷ Deals with a value: the average over the wins that have a value only. Blank when none has one.'),
				windowed: false,
				notComparable: 'The cards’ value today, not their value when they were won.'
			}
		);
	}
	if (first) {
		columns.push(
			windowed(
				col(
					'new_contacts',
					'New contacts in range',
					'count',
					'Contacts who arrived through this channel in the range and still exist, unsubscribed and archived included (New contacts by source’s count). Not a count of wins.'
				)
			),
			windowed(
				col(
					'new_won',
					'Of them, won a deal',
					'count',
					'Of the new contacts in range, how many have a deal won after they arrived that counts in Won deals: its final outcome at the end of the range is a win (the Win rate rule), so a deal won and then lost is not counted. A conversion figure for those contacts, not the period’s wins: a win by someone who arrived earlier is in Won deals only. A deal counts whether or not the contact was archived later (Win rate counts closed deals as history).'
				)
			),
			windowed(col('new_rate', '% of them won', 'pct', 'Of them, won a deal ÷ New contacts in range. Blank when no contact arrived.'))
		);
	}
	const href = (r: AttributionRow): string | null =>
		r.kind === 'campaign' ? `/campaign/${r.id}` : r.kind === 'automation' ? `/automations/${r.id}` : r.kind === 'form' && r.id != null ? `/forms/${r.id}` : null;
	const result = keyedResult(
		columns,
		rows.map((r) => {
			const row: Record<string, unknown> = { [keyCol]: r.label, won_deals: r.won, share: reportPct(r.won, credit.total) };
			if (o.admin) {
				row.value = r.value;
				row.value_known = r.valueKnown;
				row.avg_value = r.valueKnown ? Math.round((r.value / r.valueKnown) * 100) / 100 : null;
			}
			if (first) {
				row.new_contacts = r.newContacts;
				row.new_won = r.newWon;
				row.new_rate = reportPct(r.newWon, r.newContacts);
			}
			return { key: r.key, row, links: { [keyCol]: href(r) } };
		}),
		{ ...o.spec, limit: Math.max(o.spec.limit, rows.length) },
		o.pass,
		{ chart: 'bar', xKey: keyCol, yKey: 'won_deals', rowLabel: first ? { one: 'channel', many: 'channels' } : { one: 'touch', many: 'touches' } }
	);
	const method = first
		? [
				'Each win credits one row: how the contact first arrived, read from the source stored on them today (the grouping New contacts by source uses), split by the hosted form that created them. A deal is counted once, by its outcome at the end of the range, so the rows add up to Win rate’s Won for the same range. Two rows that would read the same also show the stored source.',
				'The form split reads the contact’s stored form submission. Each form deletes its submissions after its own retention, so a contact whose submission is gone falls back to the plain “Form” row (older wins most often).',
				`“${UNKNOWN_SOURCE_LABEL}” means the contact has no source stored. New contacts in range and Of them, won a deal describe the contacts who arrived in the range, not the period’s wins. Of them, won a deal uses the Won deals rule: a deal won and then lost by the end of the range is not counted.`
			]
		: [
				`Each win credits one row: the contact’s last counted touch before the win, no more than ${CREDIT_DAYS} days before it. Counted touches: a real email click, a hosted form submission that added or updated them, and a site visit with a UTM source or an outside referrer (a host that is not the site’s own domain, one of its subdomains or one of its allowed origins). A site visit within ${CLICK_LANDING_MINUTES} minutes after a counted email click is that click landing, not a touch of its own: the click keeps the credit. Opens never count. A deal is counted once, by its outcome at the end of the range, so the rows add up to Win rate’s Won for the same range.`,
				`“${NO_TOUCH_LABEL}” means none of those in the ${CREDIT_DAYS} days before the win. Site visits are kept for ${SITE_RETENTION_DAYS} days and form submissions for each form’s own retention, so an older touch can’t be credited.`
			];
	if (o.admin)
		method.push(
			'Value is the sum of the card values of the wins that are still the contact’s current deal: a past deal’s value was never recorded. A win whose card value is empty is left out of Value, Deals with a value and the average (never counted as 0); with no value at all the average is blank.'
		);
	const status: string[] = [];
	if (credit.total === 0) status.push(NO_WINS_TEXT);
	else if (credit.total < SMALL_SAMPLE_WINS) status.push(`Only ${credit.total} won deal${credit.total === 1 ? '' : 's'} in this range: too few to tell channels apart.`);
	if (folded)
		status.push(
			`More ${first ? 'channels' : 'touches'} have rows than fit in ${o.spec.limit} rows: the ones with the fewest are added together in “${otherLabel}”.`
		);
	if (!first && credit.total > 0 && creditBeforeSiteHistory(o.from, o.now, SITE_RETENTION_DAYS))
		status.push(`Site visits are kept for ${SITE_RETENTION_DAYS} days, so wins early in this range may miss a site visit as their last touch.`);
	result.notices = [...method, ...status];
	result.noticeLayout = { status, method } satisfies NoticeLayout;
	if (rows.length === 0) result.emptyText = NO_WINS_TEXT;
	return result;
}

const CAMPAIGN_ROW_LABEL = { one: 'campaign', many: 'campaigns' };

/** #862: Campaign performance's memo key for its per-contact counts (`Map<campaign id, CampaignCounts>`). */
export const CAMPAIGN_COUNTS_MEMO = 'campaign-performance:counts';

/**
 * #457: an engine campaign run recounted per contact (one recipient and one opener per
 * contact over the original and the resend), plus the Resend pair when a campaign in it
 * was resent — from the per-pass breakdown the campaign page shows.
 */
async function perContactCampaigns(
	db: D1Database,
	result: ReportResult,
	opts: { chart: ReportChart; yKeys?: string[]; total?: number; memo?: Map<string, unknown> }
): Promise<ReportResult> {
	const ids = (result.recordIds ?? []).filter((id): id is number => id != null);
	const { counts, resent } = await campaignCounts(db, ids, { perContact: true });
	opts.memo?.set(CAMPAIGN_COUNTS_MEMO, counts);
	const passes = new Map(await Promise.all([...resent].map(async (id) => [id, await resendPassBreakdown(db, id)] as const)));
	const rows = result.rows.map((source, index) => {
		const id = result.recordIds?.[index] ?? null;
		const row: Record<string, unknown> = { ...source };
		const c = id != null ? counts.get(String(id)) : undefined;
		if (c) applyCounts(row, c);
		const pass = id != null ? passes.get(id) : undefined;
		row.resend_sent = pass ? pass.resend.sent : null;
		row.resend_open_rate = pass ? reportPct(pass.resend.opens, pass.resend.sent) : null;
		return row;
	});
	const columns = passes.size
		? [
				...result.columns,
				{ ...col('resend_sent', 'Resend sent', 'count', 'Accepted recipients of the resend to non-openers. Sent counts each contact once over both passes.'), windowed: true },
				{ ...col('resend_open_rate', 'Resend open rate', 'pct', 'Resend openers ÷ resend sent, from the per-pass breakdown on the campaign page.'), windowed: true }
			]
		: result.columns;
	const total = opts.total ?? result.total;
	const out = makeResult(columns, rows, {
		chart: opts.chart,
		yKey: opts.chart === 'table' ? undefined : 'open_rate',
		yKeys: opts.yKeys,
		total,
		truncated: total > rows.length,
		recordIds: result.recordIds
	});
	out.rowLabel = CAMPAIGN_ROW_LABEL;
	// #888: the pooled unsubscribe rate divides by people, over every campaign listed.
	if (columns.some((column) => column.key === 'unsub_rate')) {
		const listed = ids.flatMap((id) => counts.get(String(id)) ?? []);
		out.rateTotals = { unsub_rate: { num: listed.reduce((n, c) => n + c.unsubs, 0), den: listed.reduce((n, c) => n + c.people, 0) } };
	}
	return out;
}

/** A range param as a SQLite datetime cut-off (null = all time). */
function rangeSince(range: string, now: Date): string | null {
	if (range === 'all') return null;
	const d = new Date(now.getTime());
	if (range === '12m') d.setUTCMonth(d.getUTCMonth() - 12);
	else d.setTime(d.getTime() - (range === '7d' ? 7 : range === '30d' ? 30 : 90) * 86_400_000);
	return d.toISOString().slice(0, 19).replace('T', ' ');
}

type StepInfo = { automation_id: number; automation: string; step_id: number; position: number | null };

/** #457: each step campaign's automation and the step's place in the flow (canvas order). */
async function automationStepInfo(db: D1Database, campaignIds: number[]): Promise<Map<number, StepInfo>> {
	const out = new Map<number, StepInfo>();
	const automations = new Set<number>();
	for (const slice of chunks(campaignIds, 80)) {
		const rows = await db
			.prepare(
				`SELECT cp.id AS id, a.id AS automation_id, a.name AS automation, COALESCE(cp.automation_step_id, 0) AS step_id
				 FROM campaigns cp LEFT JOIN automations a ON a.id = cp.automation_id
				 WHERE cp.id IN (${marks(slice.length)})`
			)
			.bind(...slice)
			.all<{ id: number; automation_id: number | null; automation: string | null; step_id: number }>();
		for (const row of rows.results ?? []) {
			out.set(row.id, {
				automation_id: row.automation_id ?? 0,
				automation: row.automation ?? '(deleted automation)',
				step_id: row.step_id,
				position: null
			});
			if (row.automation_id) automations.add(row.automation_id);
		}
	}
	type StepRow = { id: number; automation_id: number; parent_step_id: number | null; branch_label: string | null; position: number; type: string };
	const numbers = new Map<number, number>();
	for (const slice of chunks([...automations], 80)) {
		const steps = await db
			.prepare(
				`SELECT id, automation_id, parent_step_id, branch_label, position, type
				 FROM automation_steps WHERE automation_id IN (${marks(slice.length)})`
			)
			.bind(...slice)
			.all<StepRow>();
		const byAutomation = new Map<number, StepRow[]>();
		for (const step of steps.results ?? []) {
			const list = byAutomation.get(step.automation_id) ?? [];
			list.push(step);
			byAutomation.set(step.automation_id, list);
		}
		for (const list of byAutomation.values()) for (const [id, n] of stepNumbers(list)) numbers.set(id, n);
	}
	for (const info of out.values()) info.position = info.step_id ? (numbers.get(info.step_id) ?? null) : null;
	return out;
}

function chartFor(
	chart: ReportChart,
	columns: ReportColumn[],
	rows: Record<string, unknown>[],
	xKey?: string,
	yKey?: string,
	yKeys?: string[]
): ReportResult['chartSeries'] {
	if (chart === 'table') return undefined;
	const y = (yKey ? columns.find((column) => column.key === yKey) : null) ?? columns.find((column) => column.format !== 'text' && column.format !== 'date');
	if (!y) return undefined;
	const x = xKey ?? columns.find((column) => column.format === 'text')?.key ?? y.key;
	const source = chart === 'stat' ? rows.slice(0, 1) : rows;
	// A heatmap keeps a bar series as its fallback. An explicit yKey is one series; with
	// neither, the client charts the numeric columns of y's format (chartSeriesKeys).
	const keys = yKeys ?? (yKey ? [y.key] : undefined);
	return {
		xKey: x,
		yKey: y.key,
		...(keys ? { yKeys: keys } : {}),
		points: source.map((row) => ({ x: String(row[x] ?? ''), y: row[y.key] == null ? null : Number(row[y.key]) }))
	};
}

/** Filter and/or re-sort an engine result fetched with a large limit, then cut to the spec's limit. */
function refine(
	all: ReportResult,
	spec: ReportSpec,
	opts: { keep?: (row: Record<string, unknown>) => boolean; sort?: (a: Record<string, unknown>, b: Record<string, unknown>) => number }
): ReportResult {
	let items = all.rows.map((row, index) => ({ row, id: all.recordIds?.[index] ?? null }));
	if (opts.keep) items = items.filter((item) => opts.keep!(item.row));
	if (opts.sort) items = [...items].sort((a, b) => opts.sort!(a.row, b.row));
	const page = items.slice(0, spec.limit);
	const result = makeResult(
		all.columns,
		page.map((item) => item.row),
		{ chart: spec.chart ?? 'table', xKey: spec.groupBy, total: items.length, recordIds: page.map((item) => item.id) }
	);
	result.truncated = items.length > page.length || all.truncated;
	if (all.warnings?.length) result.warnings = all.warnings; // #888: opens still being worked out
	return result;
}

/** The engine spec behind rate-trend: campaigns only, UTC weeks (the built-in itself runs `rateTrend`, #455). */
function trendSpec(): ReportSpec {
	return parseReportSpec({
		entity: 'campaigns',
		filters: NO_FILTERS,
		entityFilters: [{ field: 'status', op: 'is', value: 'sent' }, { field: 'kind', op: 'is', value: 'campaign' }],
		columns: ['open_rate', 'click_rate'],
		groupBy: 'week',
		// No sort: weekly campaign buckets come back oldest first, and a sort on the
		// group key would ORDER BY a column the campaign query doesn't select.
		timeRange: { preset: '12m' },
		limit: 60,
		chart: 'line'
	});
}

/** A stand-in spec for reports that aren't an engine query (chart kind for the results view). */
function placeholderSpec(chart: ReportChart): ReportSpec {
	return parseReportSpec({ entity: 'campaigns', filters: NO_FILTERS, columns: ['subject'], limit: 100, chart });
}

/**
 * SQLite UTC bounds of a spec range: a preset ends now, a custom range (whole UTC days, or a
 * comparison window, #827) is used as given.
 */
function boundsOf(range: ReportSpec['timeRange'], now: Date): { from: string; to: string } {
	if (range && !('preset' in range)) return { from: range.from, to: range.to };
	const start = new Date(now.getTime());
	switch (range?.preset) {
		case '7d':
			start.setUTCDate(start.getUTCDate() - 7);
			break;
		case '90d':
			start.setUTCDate(start.getUTCDate() - 90);
			break;
		case '12m':
			start.setUTCMonth(start.getUTCMonth() - 12);
			break;
		default:
			start.setUTCDate(start.getUTCDate() - 30);
	}
	return { from: sqliteTime(start), to: sqliteTime(now) };
}

function sqliteTime(d: Date): string {
	return d.toISOString().slice(0, 19).replace('T', ' ');
}

function tierLabel(tier: string | null): string {
	return isTier(tier) ? TIER_LABELS[tier] : (tier ?? '');
}

async function companyNames(db: D1Database, ids: number[]): Promise<Map<number, string | null>> {
	const out = new Map<number, string | null>();
	for (const slice of chunks(ids, 80)) {
		const rows = await db
			.prepare(
				`SELECT c.id AS id, COALESCE(co.name, NULLIF(TRIM(c.company), '')) AS company
				 FROM contacts c LEFT JOIN companies co ON co.id = c.company_id
				 WHERE c.id IN (${marks(slice.length)})`
			)
			.bind(...slice)
			.all<{ id: number; company: string | null }>();
		for (const row of rows.results ?? []) out.set(row.id, row.company);
	}
	return out;
}

async function companyNamesById(db: D1Database, ids: number[]): Promise<Map<number, string>> {
	const out = new Map<number, string>();
	for (const slice of chunks(ids, 80)) {
		const rows = await db
			.prepare(`SELECT id, name FROM companies WHERE id IN (${marks(slice.length)})`)
			.bind(...slice)
			.all<{ id: number; name: string }>();
		for (const row of rows.results ?? []) out.set(row.id, row.name);
	}
	return out;
}

async function listNamesById(db: D1Database, ids: number[]): Promise<Map<number, string>> {
	const out = new Map<number, string>();
	for (const slice of chunks(ids, 80)) {
		const rows = await db
			.prepare(`SELECT id, name, kind FROM lists WHERE id IN (${marks(slice.length)})`)
			.bind(...slice)
			.all<{ id: number; name: string; kind: string }>();
		for (const row of rows.results ?? []) out.set(row.id, row.kind === 'list' ? row.name : `${row.name} (${row.kind})`);
	}
	return out;
}

/**
 * #358: one row per period (oldest first), a total over every series and one column per
 * series for the largest {@link HISTORY_TOP}. The line charts the total.
 */
function historyResult(
	pivot: Pivot,
	names: Map<number, string>,
	// #888: `totalLabel: null` = no total column (series that overlap, like groups sharing members).
	opts: { bucket: HistoryBucket; format: MetricFormat; totalLabel: string | null; definition: string }
): ReportResult {
	const top = pivot.ids.slice(0, HISTORY_TOP);
	const periodLabel = opts.bucket === 'day' ? 'Day' : opts.bucket === 'week' ? 'Week (UTC Monday)' : 'Month';
	const columns: ReportColumn[] = [
		col('period', periodLabel, 'text', 'The UTC period the snapshots fall in.'),
		...(opts.totalLabel != null ? [col('total', opts.totalLabel, opts.format, `Sum over every series. ${opts.definition}`)] : []),
		...top.map((id) => col(`id_${id}`, names.get(id) ?? `#${id}`, opts.format, opts.definition))
	];
	const rows = pivot.periods.map((period) => {
		const values = pivot.values.get(period)!;
		let total = 0;
		for (const value of values.values()) total += value ?? 0;
		const row: Record<string, unknown> = opts.totalLabel != null ? { period, total: Math.round(total * 100) / 100 } : { period };
		for (const id of top) row[`id_${id}`] = values.has(id) ? values.get(id) : null;
		return row;
	});
	if (opts.totalLabel == null) {
		const series = top.slice(0, 4).map((id) => `id_${id}`);
		return makeResult(columns, rows, { chart: 'line', xKey: 'period', yKey: series[0], yKeys: series.length > 1 ? series : undefined });
	}
	return makeResult(columns, rows, { chart: 'line', xKey: 'period', yKey: 'total' });
}

async function contactLabels(db: D1Database, ids: number[]): Promise<Map<number, { email: string; name: string | null }>> {
	const out = new Map<number, { email: string; name: string | null }>();
	for (const slice of chunks(ids, 80)) {
		const rows = await db
			.prepare(
				`SELECT id, email,
				        COALESCE(NULLIF(TRIM(name), ''), NULLIF(TRIM(COALESCE(first_name, '') || ' ' || COALESCE(last_name, '')), '')) AS name
				 FROM contacts WHERE id IN (${marks(slice.length)})`
			)
			.bind(...slice)
			.all<{ id: number; email: string; name: string | null }>();
		for (const row of rows.results ?? []) out.set(row.id, { email: row.email, name: row.name });
	}
	return out;
}

function ageDays(value: unknown, now: Date): number | null {
	if (value == null || value === '') return null;
	const s = String(value).trim();
	const iso = s.includes('T') ? s : s.replace(' ', 'T');
	const ms = Date.parse(/[zZ]|[+-]\d{2}:\d{2}$/.test(iso) ? iso : `${iso}Z`);
	if (Number.isNaN(ms)) return null;
	return (now.getTime() - ms) / 86_400_000;
}

/** Ascending (dir 1) or descending (dir -1), nulls after every number either way. */
function nullsLast(a: unknown, b: unknown, dir: 1 | -1): number {
	const an = a == null ? null : Number(a);
	const bn = b == null ? null : Number(b);
	if (an == null && bn == null) return 0;
	if (an == null) return 1;
	if (bn == null) return -1;
	return (an - bn) * dir;
}

/** Oldest engagement first: never engaged (null days) before any number, then the most days. */
function staleFirst(a: unknown, b: unknown): number {
	if (a == null && b == null) return 0;
	if (a == null) return -1;
	if (b == null) return 1;
	return Number(b) - Number(a);
}

function num(value: unknown): number {
	const n = Number(value ?? 0);
	return Number.isFinite(n) ? n : 0;
}

function marks(n: number): string {
	return Array.from({ length: n }, () => '?').join(', ');
}

function chunks<T>(items: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
	return out;
}
