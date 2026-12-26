// #881: Sales cycle, Pipeline velocity, Expected value by month and Stuck deals, the built-in
// definitions. The reads are in sales-cycle.ts; builtins.ts lists these with its own (one spread).
// Only a type is imported from builtins.ts, so there is no import cycle at run time.
// Money (value, average won value, expected value) is admins only: a member's run builds no money
// column, and `result` keeps only the columns it was given, so no money field reaches a member's
// page, CSV, API response or assistant result. Rules: docs/reports.md → Sales cycle, velocity,
// expected value by month and stuck deals.

import { parseReportSpec, type ReportChart, type ReportSpec, type TimePreset } from '$lib/report-spec';
import type { Better, MetricFormat } from '$lib/report-metrics';
import type { BuiltInDef, BuiltInParam, ParamValues } from '$lib/server/reports/builtins';
import type { NoticeLayout, ReportColumn, ReportResult } from '$lib/server/reports/engine';
import { loadDealDates } from '$lib/server/pipeline-dashboard';
import { sourceName } from '$lib/server/reports/attribution';
import {
	cycleStats,
	expectedByMonth,
	MIN_CYCLE_WINS,
	MIN_STAGE_STAYS,
	MIN_USUAL_DAYS,
	openDealsWithValue,
	salesClosesBetween,
	sqlTime,
	STAY_MONTHS,
	stuckDeals,
	usualRuleText,
	velocity,
	type StuckDeal,
	type Velocity,
	type WonCycle
} from '$lib/server/reports/sales-cycle';

/** What the Business review reads from a Stuck deals run: the count, and for admins the value. */
export const STUCK_MEMO = 'stuck-deals:totals';
export type StuckTotals = { count: number; value: number | null; valued: number | null };

export const NO_WINS_TEXT = 'No deals were won in this range.';
export const NO_STUCK_TEXT = 'No open deal has been in its stage longer than usual.';

// --- small helpers (builtins.ts keeps its own private) -----------------------------------

function col(key: string, label: string, format: MetricFormat, definition: string): ReportColumn {
	return { key, label, format, definition };
}

function windowed(column: ReportColumn): ReportColumn {
	return { ...column, windowed: true };
}

/** Compared days: blank, never 0, for a period with no win to count from (#881). */
function daysColumn(column: ReportColumn): ReportColumn {
	return { ...windowed(column), blankWhenAbsent: true };
}

/** A result with exactly these columns: a row field without a column is dropped. */
function result(
	columns: ReportColumn[],
	rows: Record<string, unknown>[],
	opts: { chart: ReportChart; xKey?: string; yKey?: string; total?: number; links?: Record<string, (string | null)[]> }
): ReportResult {
	const cleaned = rows.map((row) => Object.fromEntries(columns.map((c) => [c.key, row[c.key] ?? null])));
	const total = opts.total ?? cleaned.length;
	const out: ReportResult = { columns, rows: cleaned, total, truncated: total > cleaned.length };
	if (opts.chart !== 'table' && opts.xKey && opts.yKey) {
		const y = opts.yKey;
		out.chartSeries = { xKey: opts.xKey, yKey: y, yKeys: [y], points: cleaned.map((r) => ({ x: String(r[opts.xKey!] ?? ''), y: r[y] == null ? null : Number(r[y]) })) };
	}
	if (opts.links) out.links = opts.links;
	return out;
}

function withNotes(r: ReportResult, status: string[], method: string[]): ReportResult {
	r.notices = [...status, ...method];
	r.noticeLayout = { status, method } satisfies NoticeLayout;
	return r;
}

const RANGE_LABELS: Record<string, string> = { '30d': 'Last 30 days', '90d': 'Last 90 days', '12m': 'Last 12 months' };

function rangeParams(): BuiltInParam[] {
	const when = { key: 'range', value: 'custom' };
	return [
		{
			key: 'range',
			label: 'Time range',
			kind: 'select',
			default: '90d',
			options: [...Object.entries(RANGE_LABELS).map(([value, label]) => ({ value, label })), { value: 'custom', label: 'Custom range' }]
		},
		{ key: 'from', label: 'From', kind: 'date', default: '', when },
		{ key: 'to', label: 'To', kind: 'date', default: '', when, help: 'Dates in Settings → Timezone, at most 2 years apart.' }
	];
}

function timeRangeFor(p: ParamValues): ReportSpec['timeRange'] {
	if (p.range === 'custom') return { from: p.from!, to: p.to! };
	return { preset: (p.range in RANGE_LABELS ? p.range : '90d') as TimePreset };
}

/** A `pipeline` stand-in spec, as builtins.ts's pipeline reports use. */
function pipelineSpec(chart: ReportChart, range?: ReportSpec['timeRange']): ReportSpec {
	return parseReportSpec({ entity: 'pipeline', filters: { match: 'all', rules: [] }, columns: ['cards'], ...(range ? { timeRange: range } : {}), limit: 100, chart });
}

/** UTC bounds of a spec range: a preset ends now; a custom range is used as given (#895: local days, turned into UTC edges by the runner). */
function boundsOf(range: ReportSpec['timeRange'], now: Date): { from: string; to: string } {
	if (range && !('preset' in range)) return { from: range.from, to: range.to };
	const start = new Date(now.getTime());
	if (range?.preset === '12m') start.setUTCMonth(start.getUTCMonth() - 12);
	else start.setUTCDate(start.getUTCDate() - (range?.preset === '30d' ? 30 : range?.preset === '7d' ? 7 : 90));
	return { from: sqlTime(start), to: sqlTime(now) };
}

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

function count(n: number): string {
	return n.toLocaleString('en-US');
}

// --- Sales cycle ----------------------------------------------------------------------------

const CYCLE_BY: { value: string; label: string }[] = [
	{ value: 'all', label: 'All wins only' },
	{ value: 'source', label: 'Source' },
	{ value: 'owner', label: 'Owner' }
];

const DAYS_KEYS = new Set(['median_days', 'q1_days', 'q3_days']);

type Group = { key: string; label: string; cycles: WonCycle[] };

async function cycleGroups(db: D1Database, cycles: WonCycle[], by: string): Promise<Group[]> {
	const groups = new Map<string, Group>();
	const add = (key: string, label: string, c: WonCycle) => {
		const g = groups.get(key) ?? { key, label, cycles: [] };
		g.cycles.push(c);
		groups.set(key, g);
	};
	if (by === 'source') {
		for (const c of cycles) add(`source:${c.source}`, sourceName(c.source), c);
	} else if (by === 'owner') {
		const names = await ownerNames(db, [...new Set(cycles.flatMap((c) => (c.owner_user_id != null ? [c.owner_user_id] : [])))]);
		for (const c of cycles) {
			if (!c.has_card) add('owner:nocard', 'No card today', c);
			else if (c.owner_user_id == null) add('owner:none', 'No owner', c);
			else add(`owner:${c.owner_user_id}`, names.get(c.owner_user_id) ?? `User #${c.owner_user_id}`, c);
		}
	}
	return [...groups.values()].sort((a, b) => b.cycles.length - a.cycles.length || a.label.localeCompare(b.label));
}

const salesCycle: BuiltInDef = {
	key: 'sales-cycle',
	question: 'How long does it take to win a deal?',
	name: 'Sales cycle',
	description:
		'Deals won in the range (Win rate’s Won, each deal once): the median days from the deal’s entry into the pipeline (or its last move back from a won or lost stage) to the win, and the middle half of them. One row for all wins, then one per source or owner. A win with no recorded entry is counted in Left out, never as 0 days.',
	folder: 'Pipeline',
	chart: 'bar',
	compare: 'on',
	compareKey: 'group',
	compareDirection: (_row, key) => (DAYS_KEYS.has(key) ? ('down' as Better) : key === 'left_out' ? null : undefined),
	duplicable: false,
	audience: false,
	params: [...rangeParams(), { key: 'by', label: 'Per', kind: 'select', default: 'all', options: CYCLE_BY }],
	spec: (p) => pipelineSpec('bar', timeRangeFor(p)),
	run: async ({ db, now, params }, spec) => {
		const { from, to } = boundsOf(spec.timeRange, now);
		const { cycles } = await salesClosesBetween(db, from, to);
		const groups: Group[] = [{ key: 'all', label: 'All wins', cycles }, ...(await cycleGroups(db, cycles, params.by ?? 'all'))];
		const columns: ReportColumn[] = [
			col('group', 'Wins', 'text', 'All wins, then one row per source (the contact’s stored source) or per owner (on the contact’s card today), as Per is set.'),
			windowed(col('won_deals', 'Won deals (counted)', 'count', 'Deals won in the range with a recorded entry into the pipeline (Win rate’s Won rule).')),
			daysColumn(col('median_days', 'Median days', 'count', 'The middle of the counted wins’ days from the start of the sale to the win. Blank with no counted win. Win rate’s Avg days to close is an average and always counts from the add, so the two can differ.')),
			daysColumn(col('q1_days', 'Quarter point', 'count', 'A quarter of the counted wins took this many days or fewer.')),
			daysColumn(col('q3_days', 'Three-quarter point', 'count', 'Three quarters of the counted wins took this many days or fewer.')),
			windowed(col('left_out', 'Left out', 'count', 'Wins with no recorded entry (on the board before stage history was kept) or added straight into a won stage.'))
		];
		const rows = groups.map((g) => {
			const s = cycleStats(g.cycles);
			return { group: g.label, won_deals: s.wins, median_days: s.median, q1_days: s.q1, q3_days: s.q3, left_out: s.left_out };
		});
		const r = result(columns, cycles.length ? rows : [], { chart: 'bar', xKey: 'group', yKey: 'median_days' });
		r.rowKeys = cycles.length ? groups.map((g) => g.key) : [];
		r.rowLabel = { one: 'row', many: 'rows' };
		if (!cycles.length) r.emptyText = NO_WINS_TEXT;
		const all = cycleStats(cycles);
		const status: string[] = [];
		if (all.left_out === cycles.length && all.left_out > 0) {
			status.push(
				all.left_out === 1
					? 'The only win in this range has no days to count: no recorded entry into the pipeline, or added straight into a won stage.'
					: `None of the ${count(all.left_out)} wins in this range has days to count: no recorded entry into the pipeline, or added straight into a won stage.`
			);
		} else if (all.left_out) {
			status.push(`${count(all.left_out)} of the ${count(cycles.length)} wins ${all.left_out === 1 ? 'is' : 'are'} left out: no recorded entry into the pipeline, or added straight into a won stage.`);
		}
		if (all.wins && all.wins < MIN_CYCLE_WINS) status.push(`Only ${count(all.wins)} counted ${all.wins === 1 ? 'win' : 'wins'}: a small sample, so read the days with care.`);
		const act = 'Open deals in a stage longer than usual are listed in Stuck deals: start there.';
		if (all.wins >= MIN_CYCLE_WINS) status.push(`Half of the counted wins took between ${all.q1} and ${all.q3} days. ${act}`);
		else if (cycles.length) status.push(act);
		const method = [
			'A deal starts at its entry into the pipeline (the add to the board that started it); a contact added again after a close starts a new deal. A card moved back from a won or lost stage to an open one starts again at that move. The card’s creation date is never used.',
				'Win rate’s Avg days to close is an average and always counts from the add, so it can differ from these days.'
		];
		return withNotes(r, status, method);
	}
};

// --- Pipeline velocity ----------------------------------------------------------------------

/** "about 1.5 deals a day"; under 1 a day, per month (30 days) instead. */
function dealsPace(v: Velocity): string {
	if (v.deals_per_day! >= 1) return `about ${v.deals_per_day} ${v.deals_per_day === 1 ? 'deal' : 'deals'} a day`;
	const month = v.deals_per_month!;
	return month > 0 ? `about ${month} ${month === 1 ? 'deal' : 'deals'} a month` : 'fewer than 0.1 deals a month';
}

const pipelineVelocity: BuiltInDef = {
	key: 'pipeline-velocity',
	question: 'How fast does money move through the pipeline?',
	name: 'Pipeline velocity',
	description:
		'Expected value won per day = open deals with a value × win rate × average won value ÷ median cycle days, with all four inputs beside it. Everyone sees expected deals won per day; value is for admins. No result when an input is missing, or fewer than 5 deals were won or have days to count.',
	folder: 'Pipeline',
	chart: 'table',
	duplicable: false,
	audience: false,
	params: rangeParams(),
	spec: (p) => pipelineSpec('table', timeRangeFor(p)),
	run: async ({ db, viewer, now }, spec) => {
		const admin = viewer.role === 'admin';
		const { from, to } = boundsOf(spec.timeRange, now);
		// One query for every close: won, lost, the won values and the days come from the same rows.
		const [open, { cycles, lost }] = await Promise.all([openDealsWithValue(db), salesClosesBetween(db, from, to)]);
		const won = cycles.length;
		const values = cycles.flatMap((c) => (c.value != null ? [c.value] : []));
		const avg = values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : null;
		const { median, wins: timed } = cycleStats(cycles);
		const v = velocity({ open_with_value: open, won, lost, avg_won_value: avg, valued_wins: values.length, median_days: median, timed_wins: timed });
		const columns: ReportColumn[] = [
			col('open_with_value', 'Open deals with a value', 'count', 'Open deals of active contacts with a value on the card, today.'),
			col('won', 'Won in range', 'count', 'Deals won in the range (Win rate’s Won).'),
			col('win_rate', 'Win rate', 'pct', 'Won ÷ (won + lost) in the range, a whole percent as in Win rate. The result uses the exact share.')
		];
		if (admin) {
			columns.push(
				col('avg_won_value', 'Average won value', 'currency', 'Average card value of the wins that are still the contact’s current deal and have a value. An empty value is left out.'),
				col('valued_wins', 'Wins with a value', 'count', 'How many wins that average is over.')
			);
		}
		columns.push(
			col('median_days', 'Median cycle days', 'count', 'Sales cycle’s median days to win, over the wins in the range with a recorded entry.'),
			col('deals_per_day', 'Expected deals won per day', 'count', 'Open deals with a value × win rate ÷ median cycle days. Blank when an input is missing.')
		);
		if (admin) columns.push(col('value_per_day', 'Expected value won per day', 'currency', 'Open deals with a value × win rate × average won value ÷ median cycle days. Blank when an input is missing.'));
		const row = {
			open_with_value: open,
			won,
			win_rate: v.share == null ? null : Math.round(v.share * 100),
			avg_won_value: avg,
			valued_wins: values.length,
			median_days: median,
			deals_per_day: v.deals_per_day,
			value_per_day: v.value_per_day
		};
		// Nothing open with a value and nothing closed: there is nothing to show yet.
		const empty = open === 0 && won + lost === 0;
		const r = result(columns, empty ? [] : [row], { chart: 'table' });
		r.rowLabel = { one: 'row', many: 'rows' };
		if (empty) {
			r.emptyText = 'No open deal has a value and no deal was closed in this range, so there is nothing to measure yet.';
			return r;
		}
		const missing = admin ? v.missing : v.missing_deals;
		const status: string[] = missing.length
			? [`No result yet: ${missing.join('; ')}.`]
			: [
					admin
						? `At this pace the pipeline wins about ${v.value_per_day! >= 1 ? `${count(v.value_per_day!)} a day` : `${count(v.value_per_month!)} a month`}. To raise it: add deals with a value, win more of them, sell bigger deals, or close them faster.`
						: `At this pace the pipeline wins ${dealsPace(v)}. To raise it: add deals with a value, win more of them, or close them faster.`
				];
		const method = [
			admin
				? 'Expected value won per day = open deals with a value × win rate × average won value ÷ median cycle days. Open deals are today’s; the rest are for the range.'
				: 'Expected deals won per day = open deals with a value × win rate ÷ median cycle days. Open deals are today’s; the rest are for the range.'
		];
		return withNotes(r, status, method);
	}
};

// --- Expected value by month ----------------------------------------------------------------

const expectedMonth: BuiltInDef = {
	key: 'expected-by-month',
	question: 'What do we expect to close each month?',
	name: 'Expected value by month',
	description:
		'Open deals by expected close date: overdue, this month, the next five months, later and no date. Deals for everyone; admins also see value and weighted value. The rows add up to Pipeline forecast. As of today, in Settings → Timezone.',
	folder: 'Pipeline',
	chart: 'bar',
	duplicable: false,
	audience: false,
	spec: () => pipelineSpec('bar'),
	run: async ({ db, viewer, now }) => {
		const admin = viewer.role === 'admin';
		const dates = await loadDealDates(db, now);
		const buckets = await expectedByMonth(db, dates);
		const open = buckets.reduce((n, b) => n + b.count, 0);
		const columns: ReportColumn[] = [
			col('bucket', 'Expected close', 'text', 'The month of the deal’s expected close date (Settings → Timezone). A date already past is Overdue: the deal is still open.'),
			col('deals', 'Open deals', 'count', 'Open deals of active contacts in the row, today.')
		];
		if (admin) {
			columns.push(
				col('value', 'Value', 'currency', 'Sum of the deals’ values today.'),
				col('weighted', 'Weighted value', 'currency', 'Sum of value × the stage’s probability ÷ 100, each card rounded.'),
				col('weighted_excluded', 'Not in weighted value', 'count', 'Deals with no value, or in a stage with no probability.')
			);
		}
		const rows = buckets.map((b) => ({ bucket: b.label, deals: b.count, value: b.value, weighted: b.weighted, weighted_excluded: b.weighted_excluded }));
		const r = result(columns, open ? rows : [], { chart: 'bar', xKey: 'bucket', yKey: admin ? 'weighted' : 'deals' });
		r.rowLabel = { one: 'row', many: 'rows' };
		if (!open) r.emptyText = 'There are no open deals.';
		const overdue = buckets.find((b) => b.kind === 'overdue')!.count;
		const noDate = buckets.find((b) => b.kind === 'no_date')!.count;
		const status: string[] = [];
		if (overdue) status.push(`${count(overdue)} open ${overdue === 1 ? 'deal is' : 'deals are'} past the expected close date: update the date or close ${overdue === 1 ? 'it' : 'them'}.`);
		if (noDate) status.push(`${count(noDate)} open ${noDate === 1 ? 'deal has' : 'deals have'} no expected close date: add one so the months mean more.`);
		return withNotes(r, status, ['Overdue and this month together are Pipeline forecast’s This month; the rows add up to its total.']);
	}
};

// --- Stuck deals ----------------------------------------------------------------------------

const stuck: BuiltInDef = {
	key: 'stuck-deals',
	question: 'Which open deals are taking longer than usual?',
	name: 'Stuck deals',
	description: `Open deals that have been in their stage longer than usual: about three in four past deals moved on from the stage within that many days, over the last ${STAY_MONTHS} months. With fewer than ${MIN_STAGE_STAYS} such deals, the stage’s Stale after setting. Admins also see value. As of today.`,
	folder: 'Pipeline',
	chart: 'table',
	duplicable: false,
	audience: false,
	spec: () => pipelineSpec('table'),
	run: async ({ db, viewer, now, memo }, spec) => {
		const admin = viewer.role === 'admin';
		const { deals, stages } = await stuckDeals(db, now);
		const columns: ReportColumn[] = [
			col('contact', 'Contact', 'text', 'The contact on the card. Opens their pipeline card.'),
			col('stage', 'Stage', 'text', 'The card’s stage today.'),
			col('days_in_stage', 'Days in stage', 'count', 'Days since the card’s last move into the stage, as on the Pipeline board.'),
			col('usual_days', 'Usual days', 'count', 'How long deals usually stay in the stage (see Rule).'),
			col('rule', 'Rule', 'text', `Past deals (N): about three in four of N past deals moved on within that many days, each deal once, never under ${MIN_USUAL_DAYS} day. Stage setting or Default: fewer than ${MIN_STAGE_STAYS} past deals.`),
			col('next_step', 'Next step', 'text', 'The card’s next step, if any.'),
			col('next_step_due_on', 'Due', 'date', 'The next step’s due date (Settings → Timezone).'),
			col('owner', 'Owner', 'text', 'The card’s owner.')
		];
		if (admin) columns.push(col('value', 'Value', 'currency', 'The card’s value today.'));
		const page = deals.slice(0, spec.limit);
		const row = (d: StuckDeal) => ({
			contact: d.name?.trim() || d.email,
			stage: d.stage_name,
			days_in_stage: d.days_in_stage,
			usual_days: d.usual_days,
			rule: usualRuleText(d),
			next_step: d.next_step,
			next_step_due_on: d.next_step_due_on,
			owner: d.owner,
			value: d.value
		});
		const r = result(columns, page.map(row), { chart: 'table', total: deals.length, links: { contact: page.map((d) => `/contacts/${d.contact_id}#pipeline`) } });
		r.rowLabel = { one: 'deal', many: 'deals' };
		if (!deals.length) r.emptyText = NO_STUCK_TEXT;
		r.secondary = {
			title: 'Usual days per stage',
			columns: [
				col('stage', 'Stage', 'text', 'An open stage, in board order.'),
				col('usual_days', 'Usual days', 'count', 'How long deals usually stay in the stage.'),
				col('rule', 'Rule', 'text', 'Which rule set the usual days.')
			],
			rows: stages.map((s) => ({ stage: s.name, usual_days: s.usual_days, rule: usualRuleText(s) }))
		};
		const valued = deals.filter((d) => d.value != null);
		const totals: StuckTotals = {
			count: deals.length,
			value: admin ? valued.reduce((n, d) => n + d.value!, 0) : null,
			valued: admin ? valued.length : null
		};
		memo.set(STUCK_MEMO, totals);
		const noStep = deals.filter((d) => !d.next_step).length;
		const status: string[] = deals.length
			? [
					`${count(deals.length)} open ${deals.length === 1 ? 'deal is' : 'deals are'} in ${deals.length === 1 ? 'its' : 'their'} stage longer than usual. Open each one and set a next step, move it on, or mark it lost.`,
					...(noStep ? [`${count(noStep)} of them ${noStep === 1 ? 'has' : 'have'} no next step.`] : [])
				]
			: [];
		const method = [
			`Usual days: about three in four past deals moved forward from the stage within this many days, over the last ${STAY_MONTHS} months, each deal once by its last stay there, never under ${MIN_USUAL_DAYS} day. With fewer than ${MIN_STAGE_STAYS} such deals, the stage’s Stale after setting, else 30 days.`
		];
		return withNotes(r, status, method);
	}
};

/** The four built-ins, in the order the library lists them. */
export const SALES_CYCLE_REPORTS: readonly BuiltInDef[] = [salesCycle, pipelineVelocity, expectedMonth, stuck];
