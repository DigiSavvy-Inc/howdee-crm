// #790 (sales pipeline 3/4): forecast buckets, Closing this month, Next steps due, card age
// markers, the new quick filters, the lost reason in Recently won and lost, and the
// `next_step_overdue` suggestion rule. One fixed clock per test (NOW, or a `now` passed in).
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { env } from 'cloudflare:test';
import { boardData, listStages, updateCard } from '../src/lib/server/pipeline';
import {
	closingThisMonth,
	dealDates,
	loadDealDates,
	loadPipelineSummary,
	nextStepsDue,
	pipelineForecast,
	salesDashboardFor,
	FORECAST_BUCKETS
} from '../src/lib/server/pipeline-dashboard';
import { noteLostReason, recentlyClosed } from '../src/lib/server/pipeline-insights';
import { ageMarker, columnWeighted, dealDatesFor, dueStatus, parseQuick, QUICK_FILTERS } from '../src/lib/pipeline';
import { nextStepOverdue, type RuleContext } from '../src/lib/server/suggestions/rules';
import { runSuggestions } from '../src/lib/server/suggestions/engine';
import { CONFIG_KEY } from '../src/lib/server/suggestions/config';
import {
	defaultSuggestionsConfig,
	normalizeSuggestionsConfig,
	suggestionsConfigProblems,
	RULE_KEYS,
	RULE_KIND,
	RULE_THRESHOLDS,
	type SuggestionsConfig
} from '../src/lib/suggestions';
import { MODE_CONFIG, dashboardSections } from '../src/lib/workspace-mode';
import { load as pipelineLoad } from '../src/routes/pipeline/+page.server';
import dashPage from '../src/routes/+page.svelte?raw';
import pipelinePage from '../src/routes/pipeline/+page.svelte?raw';

const db = (env as { DB: D1Database }).DB;
const PREFIX = 'fc790-';
const DAY = 86_400_000;
// 2026-12-01 05:00 UTC = Mon Nov 30, 21:00 in Los Angeles and Tue Dec 1, 18:00 in Auckland.
const NOW = new Date('2026-12-01T05:00:00Z');

function sqlTime(ms: number): string {
	return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

const STAGES = `INSERT INTO pipeline_stages (name, color, position, kind, probability, stale_days) VALUES
 ('Lead','muted',0,'open',10,NULL),('Proposal','viz-2',1,'open',50,20),('Draft','viz-1',2,'open',NULL,NULL),
 ('Won','success',3,'won',NULL,NULL),('Lost','danger',4,'lost',NULL,NULL)`;

async function setTz(tz: string | null) {
	if (tz == null) await db.prepare(`DELETE FROM app_state WHERE key = 'timezone'`).run();
	else
		await db
			.prepare(`INSERT INTO app_state (key, value) VALUES ('timezone', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
			.bind(tz)
			.run();
}

async function clearAll() {
	await db.batch([
		db.prepare('DELETE FROM suggestions'),
		db.prepare(`DELETE FROM app_state WHERE key LIKE 'suggestions_%' OR key = 'timezone'`),
		db.prepare('DELETE FROM pipeline_history'),
		db.prepare('DELETE FROM pipeline_cards'),
		db.prepare('DELETE FROM pipeline_stages'),
		db.prepare('DELETE FROM contacts WHERE email LIKE ?').bind(`${PREFIX}%`),
		db.prepare('DELETE FROM users WHERE github_login LIKE ?').bind(`${PREFIX}%`)
	]);
}
beforeEach(async () => {
	await clearAll();
	await db.prepare(STAGES).run();
});
afterAll(clearAll);

async function stage(name: string): Promise<number> {
	return (await listStages(db)).find((s) => s.name === name)!.id;
}
async function contact(name: string, archived = false): Promise<number> {
	return (await db
		.prepare('INSERT INTO contacts (email, name, archived_at) VALUES (?, ?, ?) RETURNING id')
		.bind(`${PREFIX}${name}@deals.example`, name, archived ? sqlTime(NOW.getTime() - DAY) : null)
		.first<{ id: number }>())!.id;
}
async function userRow(login: string, disabled = false): Promise<number> {
	return (await db
		.prepare(`INSERT INTO users (github_login, role, disabled_at) VALUES (?, 'member', ?) RETURNING id`)
		.bind(`${PREFIX}${login}`, disabled ? sqlTime(NOW.getTime()) : null)
		.first<{ id: number }>())!.id;
}
type DealOpts = {
	value?: number | null;
	close?: string | null;
	step?: string | null;
	due?: string | null;
	owner?: number | null;
	ageMs?: number;
	archived?: boolean;
};
/** A card placed directly in `stageName`. Returns the contact id. */
async function deal(name: string, stageName: string, o: DealOpts = {}): Promise<number> {
	const id = await contact(name, o.archived);
	await db
		.prepare(
			`INSERT INTO pipeline_cards (contact_id, stage_id, value, expected_close_on, next_step, next_step_due_on, owner_user_id, entered_stage_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
		)
		.bind(id, await stage(stageName), o.value ?? null, o.close ?? null, o.step ?? null, o.due ?? null, o.owner ?? null, sqlTime(NOW.getTime() - (o.ageMs ?? DAY)))
		.run();
	return id;
}
async function cardId(contactId: number): Promise<number> {
	return (await db.prepare('SELECT id FROM pipeline_cards WHERE contact_id = ?').bind(contactId).first<{ id: number }>())!.id;
}

// ── calendar edges ─────────────────────────────────────────────────────────────────────────────

describe('deal dates', () => {
	it('month and week edges (pure)', () => {
		expect(dealDatesFor('2026-12-01')).toEqual({
			today: '2026-12-01',
			month_start: '2026-12-01',
			month_end: '2026-12-31',
			next_month_start: '2027-01-01',
			next_month_end: '2027-01-31',
			week_end: '2026-12-06'
		});
		// A Sunday ends its own week; February in a leap year; the next month of January.
		expect(dealDatesFor('2026-12-06').week_end).toBe('2026-12-06');
		expect(dealDatesFor('2028-02-10')).toMatchObject({ month_end: '2028-02-29', next_month_end: '2028-03-31' });
		expect(dealDatesFor('2027-01-31')).toMatchObject({ month_end: '2027-01-31', next_month_start: '2027-02-01', next_month_end: '2027-02-28', week_end: '2027-01-31' });
		expect(dealDatesFor('2026-11-30')).toMatchObject({ month_end: '2026-11-30', week_end: '2026-12-06' });
	});

	it('today is the display timezone\'s date, not UTC', async () => {
		expect(dealDates(NOW, 'America/Los_Angeles')).toMatchObject({ today: '2026-11-30', month_end: '2026-11-30', week_end: '2026-12-06' });
		expect(dealDates(NOW, 'Pacific/Auckland')).toMatchObject({ today: '2026-12-01', month_end: '2026-12-31', week_end: '2026-12-06' });
		expect(dealDates(NOW, 'UTC').today).toBe('2026-12-01');
		await setTz('Pacific/Auckland');
		expect((await loadDealDates(db, NOW)).today).toBe('2026-12-01');
		await setTz(null); // unset = the default, America/Los_Angeles
		expect((await loadDealDates(db, NOW)).today).toBe('2026-11-30');
	});

	it('due status against today', () => {
		expect(dueStatus('2026-11-29', '2026-11-30')).toBe('overdue');
		expect(dueStatus('2026-11-30', '2026-11-30')).toBe('today');
		expect(dueStatus('2026-12-01', '2026-11-30')).toBe('later');
		expect(dueStatus(null, '2026-11-30')).toBeNull();
		// Only an open card can be overdue or due today; a won or lost card's date is just shown.
		expect(dueStatus('2026-11-29', '2026-11-30', 'open')).toBe('overdue');
		expect(dueStatus('2026-11-29', '2026-11-30', 'won')).toBe('closed');
		expect(dueStatus('2026-11-29', '2026-11-30', 'lost')).toBe('closed');
		expect(dueStatus('2026-11-30', '2026-11-30', 'lost')).toBe('closed');
		expect(dueStatus(null, '2026-11-30', 'won')).toBeNull();
		// The page passes the column's kind.
		expect(pipelinePage).toContain('dueStatus(c.next_step_due_on, data.dates.today, s.kind)');
	});
});

// ── age markers ────────────────────────────────────────────────────────────────────────────────

describe('age marker', () => {
	const at = (ms: number) => sqlTime(NOW.getTime() - ms);
	it('neutral, near from 75 % of the limit, past after the limit', () => {
		expect(ageMarker(at(12 * DAY), 30, NOW)).toEqual({ days: 12, level: 'ok', text: '12d' });
		expect(ageMarker(at(22.5 * DAY - 1000), 30, NOW).level).toBe('ok');
		expect(ageMarker(at(22.5 * DAY), 30, NOW)).toMatchObject({ level: 'near', text: '22d, near limit' });
		expect(ageMarker(at(30 * DAY), 30, NOW)).toMatchObject({ level: 'near', text: '30d, near limit' }); // exactly the limit: not stalled
		expect(ageMarker(at(30 * DAY + 1000), 30, NOW)).toMatchObject({ level: 'past', text: '30d, past limit' });
		expect(ageMarker(at(15 * DAY), 20, NOW).level).toBe('near');
		// No limit given = the default 30 days.
		expect(ageMarker(at(25 * DAY), null, NOW).level).toBe('near');
	});

	it('the page shows the marker as words plus a style', () => {
		expect(pipelinePage).toContain('ageMarker(c.entered_stage_at, limitOf(s), now)');
		expect(pipelinePage).toContain('{age.text}');
		expect(pipelinePage).toContain('No next step');
		expect(pipelinePage).toContain('overdue, was due');
		expect(pipelinePage).not.toContain('{@html');
	});
});

// ── column weighted values ─────────────────────────────────────────────────────────────────────

describe('column weighted value', () => {
	it('sums active cards only and counts the unweighted ones', () => {
		expect(
			columnWeighted([
				{ weighted: 100, archived: 0 },
				{ weighted: null, archived: 0 },
				{ weighted: 500, archived: 1 },
				{ weighted: null, archived: 1 },
				{ weighted: 40 }
			])
		).toEqual({ weighted: 140, excluded: 1 });
		expect(columnWeighted([])).toEqual({ weighted: 0, excluded: 0 });
	});

	it('the Pipeline load returns per-column totals that add up to the forecast strip and the Dashboard tile', async () => {
		await setTz('America/Los_Angeles');
		await deal('lead-a', 'Lead', { value: 1000, close: '2000-01-15' }); // 10 % → 100
		await deal('lead-novalue', 'Lead', { value: null }); // no value → not counted
		await deal('lead-arch', 'Lead', { value: 5000, close: '2000-01-15', archived: true }); // shown, never counted
		await deal('prop-arch-novalue', 'Proposal', { value: null, archived: true }); // shown, not in "not counted"
		await deal('prop-a', 'Proposal', { value: 400, close: '2099-01-05' }); // 50 % → 200
		await deal('prop-b', 'Proposal', { value: 30 }); // 50 % → 15
		await deal('draft-a', 'Draft', { value: 700 }); // no probability → not counted
		await deal('won', 'Won', { value: 9000 });
		await deal('lost', 'Lost', { value: 50 });
		const ev = {
			url: new URL('https://crm.test/pipeline'),
			platform: { env },
			params: {},
			locals: { user: { id: 1, github_login: 'jdoe', name: null, avatar_url: null, role: 'member', tourSeen: true, navLayout: 'top', workspaceMode: 'sales' } },
			cookies: { get: () => undefined, set: () => {} },
			depends: () => {}
		} as any;
		const res = (await pipelineLoad(ev)) as any;
		const cols = Object.fromEntries(
			res.board.stages.map((s: any) => [s.name, { cards: s.cards.length, weighted: s.weighted, excluded: s.weighted_excluded }])
		);
		expect(cols).toEqual({
			Lead: { cards: 3, weighted: 100, excluded: 1 }, // the archived card is shown but not counted
			Proposal: { cards: 3, weighted: 215, excluded: 0 },
			Draft: { cards: 1, weighted: 0, excluded: 1 },
			Won: { cards: 1, weighted: null, excluded: null },
			Lost: { cards: 1, weighted: null, excluded: null }
		});
		const open = res.board.stages.filter((s: any) => s.kind === 'open');
		const colWeighted = open.reduce((a: number, s: any) => a + s.weighted, 0);
		const colExcluded = open.reduce((a: number, s: any) => a + s.weighted_excluded, 0);
		// The forecast strip (same load) and the Dashboard's Weighted pipeline tile, same data.
		const strip = Object.values(res.forecast as Record<string, { weighted: number; weighted_excluded: number }>);
		expect(strip.reduce((a, b) => a + b.weighted, 0)).toBe(colWeighted);
		expect(strip.reduce((a, b) => a + b.weighted_excluded, 0)).toBe(colExcluded);
		const dash = await salesDashboardFor(db, 'sales', new Date(res.now));
		expect(dash!.summary.weighted_value).toBe(colWeighted);
		expect(dash!.summary.weighted_excluded).toBe(colExcluded);
		expect(colWeighted).toBe(315);
		expect(colExcluded).toBe(2);
	});
});

// ── forecast, closing this month, next steps ───────────────────────────────────────────────────

describe('forecast', () => {
	it('buckets add up to the open total and the weighted total', async () => {
		await setTz('Pacific/Auckland'); // today 2026-12-01
		const d = await loadDealDates(db, NOW);
		await deal('overdue', 'Lead', { value: 100, close: '2026-11-15' }); // past date: this month
		await deal('this', 'Proposal', { value: 1000, close: '2026-12-31' });
		await deal('next', 'Proposal', { value: 400, close: '2027-01-01' });
		await deal('next-end', 'Lead', { value: 50, close: '2027-01-31' });
		await deal('later', 'Draft', { value: 700, close: '2027-02-01' }); // no probability
		await deal('nodate', 'Lead', { value: null });
		await deal('won', 'Won', { value: 9000, close: '2026-12-02' }); // not open
		await deal('arch', 'Lead', { value: 5000, close: '2026-12-02', archived: true }); // archived
		const f = await pipelineForecast(db, d);
		expect(Object.keys(f).sort()).toEqual(FORECAST_BUCKETS.map((b) => b.key).sort());
		expect(f.this_month).toEqual({ count: 2, value: 1100, weighted: 510, weighted_excluded: 0 });
		expect(f.next_month).toEqual({ count: 2, value: 450, weighted: 205, weighted_excluded: 0 });
		expect(f.later).toEqual({ count: 1, value: 700, weighted: 0, weighted_excluded: 1 });
		expect(f.no_date).toEqual({ count: 1, value: 0, weighted: 0, weighted_excluded: 1 });
		const s = await loadPipelineSummary(db, NOW);
		const sum = (k: 'count' | 'value' | 'weighted' | 'weighted_excluded') => Object.values(f).reduce((a, b) => a + b[k], 0);
		expect(sum('count')).toBe(s.open_count);
		expect(sum('value')).toBe(s.open_value);
		expect(sum('weighted')).toBe(s.weighted_value);
		expect(sum('weighted_excluded')).toBe(s.weighted_excluded);
	});

	it('the month edge follows the display timezone', async () => {
		await deal('dec1', 'Lead', { value: 10, close: '2026-12-01' });
		await setTz('America/Los_Angeles'); // today Nov 30: Dec 1 is next month
		expect((await pipelineForecast(db, await loadDealDates(db, NOW))).next_month.count).toBe(1);
		await setTz('Pacific/Auckland'); // today Dec 1: this month
		expect((await pipelineForecast(db, await loadDealDates(db, NOW))).this_month.count).toBe(1);
	});
});

describe('closing this month', () => {
	it('lists overdue close dates first and says "was due"; counts value and weighted', async () => {
		await setTz('Pacific/Auckland'); // today 2026-12-01, month end 2026-12-31
		const d = await loadDealDates(db, NOW);
		await deal('soon', 'Proposal', { value: 200, close: '2026-12-10' });
		await deal('late', 'Lead', { value: 300, close: '2026-11-20' });
		await deal('later', 'Lead', { value: 900, close: '2026-11-28' });
		await deal('today', 'Draft', { value: 50, close: '2026-12-01' });
		await deal('jan', 'Lead', { value: 999, close: '2027-01-02' });
		await deal('lost', 'Lost', { value: 999, close: '2026-12-02' });
		await deal('arch', 'Lead', { value: 999, close: '2026-12-02', archived: true });
		const c = await closingThisMonth(db, d);
		expect(c).toMatchObject({ count: 4, value: 1450, weighted: 100 + 30 + 90, weighted_excluded: 1, overdue: 2, month_end: '2026-12-31' });
		expect(c.deals.map((x) => [x.name, x.was_due])).toEqual([
			['late', true],
			['later', true],
			['today', false],
			['soon', false]
		]);
		expect((await closingThisMonth(db, d, 2)).deals).toHaveLength(2);
	});
});

describe('next steps due', () => {
	it('groups Overdue, Today, This week; Mine only; leaves out later, closed and archived', async () => {
		await setTz('America/Los_Angeles'); // today Mon 2026-11-30, week ends Sun 2026-12-06
		const d = await loadDealDates(db, NOW);
		const me = await userRow('me');
		const other = await userRow('other');
		await deal('o1', 'Lead', { step: 'Call back', due: '2026-11-20', owner: me });
		await deal('o2', 'Lead', { step: 'Send quote', due: '2026-11-25', owner: other });
		await deal('t1', 'Proposal', { step: 'Demo', due: '2026-11-30', owner: me });
		await deal('w1', 'Proposal', { step: 'Follow up', due: '2026-12-06' });
		await deal('next-week', 'Lead', { step: 'Later', due: '2026-12-07', owner: me });
		await deal('won', 'Won', { step: 'Invoice', due: '2026-11-20', owner: me });
		await deal('arch', 'Lead', { step: 'Ghost', due: '2026-11-20', owner: me, archived: true });
		const all = await nextStepsDue(db, d);
		expect(all.total).toBe(4);
		expect(all.groups.map((g) => [g.key, g.count, g.rows.map((r) => r.name)])).toEqual([
			['overdue', 2, ['o1', 'o2']],
			['today', 1, ['t1']],
			['week', 1, ['w1']]
		]);
		expect(all.groups[0].rows[0]).toMatchObject({ next_step: 'Call back', owner_login: `${PREFIX}me` });
		const mine = await nextStepsDue(db, d, { mine: me });
		expect(mine.groups.map((g) => g.rows.map((r) => r.name))).toEqual([['o1'], ['t1'], []]);
		// The same day is "today" in Los Angeles and overdue in Auckland (Dec 1 there).
		const nz = await nextStepsDue(db, dealDates(NOW, 'Pacific/Auckland'));
		expect(nz.groups.find((g) => g.key === 'overdue')!.rows.map((r) => r.name)).toEqual(['o1', 'o2', 't1']);
	});

	it('loads only in Sales mode, with Mine only', async () => {
		const me = await userRow('me');
		await deal('mine', 'Lead', { step: 'x', due: '2026-11-01', owner: me });
		await deal('theirs', 'Lead', { step: 'y', due: '2026-11-01' });
		expect(await salesDashboardFor(db, 'email', NOW)).toBeNull();
		expect(await salesDashboardFor(db, 'crm', NOW)).toBeNull();
		const s = await salesDashboardFor(db, 'sales', NOW, { mine: me });
		expect(s?.nextSteps.total).toBe(1);
		expect(s?.closing).toMatchObject({ count: 0 });
		expect((await salesDashboardFor(db, 'sales', NOW))?.nextSteps.total).toBe(2);
	});

	it('the Dashboard keys are Sales only and have a snippet each', () => {
		const sales = dashboardSections(MODE_CONFIG.sales.dashboard.layout);
		const i = sales.indexOf('recently_closed');
		expect(sales.slice(i + 1, i + 3)).toEqual(['closing_month', 'next_steps_due']);
		expect(MODE_CONFIG.sales.dashboard.tiles.slice(0, 3)).toEqual(['open_deals', 'open_value', 'weighted_value']);
		for (const mode of ['email', 'crm'] as const) {
			const keys = [...dashboardSections(MODE_CONFIG[mode].dashboard.layout), ...MODE_CONFIG[mode].dashboard.tiles] as string[];
			for (const k of ['closing_month', 'next_steps_due', 'weighted_value']) expect(keys).not.toContain(k);
		}
		expect(dashPage).toContain('{#snippet closingMonthCard()}');
		expect(dashPage).toContain('{#snippet nextStepsDueCard()}');
		expect(dashPage).toContain("key === 'weighted_value'");
		expect(dashPage).toContain('was due');
		expect(dashPage).not.toContain('{@html');
	});
});

// ── quick filters ──────────────────────────────────────────────────────────────────────────────

describe('quick filters', () => {
	it('Stalled, Closing this month and No next step parse and filter', async () => {
		expect(QUICK_FILTERS).toEqual(['all', 'mine', 'over', 'stalled', 'closing', 'nonext']);
		expect(parseQuick('closing')).toBe('closing');
		expect(parseQuick('nope')).toBe('all');
		await deal('stalled', 'Proposal', { ageMs: 21 * DAY, step: 'x' }); // stage limit 20
		await deal('fresh', 'Proposal', { ageMs: 19 * DAY, close: '2026-11-30', step: 'y' });
		await deal('nostep', 'Lead', { close: '2027-03-01' });
		await deal('won-nostep', 'Won', {});
		// Archived contacts' cards stay on the board but match none of these chips.
		await deal('arch-stalled', 'Proposal', { ageMs: 21 * DAY, step: 'x', archived: true });
		await deal('arch-closing', 'Proposal', { close: '2026-11-30', step: 'y', archived: true });
		await deal('arch-nostep', 'Lead', { archived: true });
		const names = async (f: Parameters<typeof boardData>[1]) =>
			(await boardData(db, f)).stages.flatMap((s) => s.cards.map((c) => c.name)).sort();
		expect(await names({ stalledAt: sqlTime(NOW.getTime()) })).toEqual(['stalled']);
		expect(await names({ closingBy: '2026-11-30' })).toEqual(['fresh']);
		expect(await names({ noNextStep: true })).toEqual(['nostep']);
		expect(await names({})).toEqual(['arch-closing', 'arch-nostep', 'arch-stalled', 'fresh', 'nostep', 'stalled', 'won-nostep']);
	});

	it('they combine with owner, Over a value and search', async () => {
		const me = await userRow('me');
		await deal('a-mine', 'Lead', { owner: me, value: 500 });
		await deal('b-mine', 'Lead', { owner: me, value: 50, step: 'z' });
		await deal('c-theirs', 'Lead', { value: 900 });
		const names = async (f: Parameters<typeof boardData>[1]) =>
			(await boardData(db, f)).stages.flatMap((s) => s.cards.map((c) => c.name)).sort();
		expect(await names({ noNextStep: true })).toEqual(['a-mine', 'c-theirs']);
		expect(await names({ noNextStep: true, owner: me })).toEqual(['a-mine']);
		expect(await names({ noNextStep: true, over: 600 })).toEqual(['c-theirs']);
		expect(await names({ noNextStep: true, q: 'theirs' })).toEqual(['c-theirs']);
	});

	it('the Pipeline load applies the chip with the display timezone and returns the dates', async () => {
		// The load reads its own clock once; the dates are checked against the `now` it returns,
		// and the close dates are far enough either side that any clock gives the same buckets.
		await setTz('Pacific/Auckland');
		await deal('dec', 'Lead', { close: '2000-01-15' });
		await deal('jan', 'Lead', { close: '2099-01-05' });
		const ev = (qs: string, mode = 'email') =>
			({
				url: new URL(`https://crm.test/pipeline${qs}`),
				platform: { env },
				params: {},
				locals: { user: { id: 1, github_login: 'jdoe', name: null, avatar_url: null, role: 'member', tourSeen: true, navLayout: 'top', workspaceMode: mode } },
				cookies: { get: () => undefined, set: () => {} },
				depends: () => {}
			}) as any;
		const res = (await pipelineLoad(ev('?quick=closing'))) as any;
		expect(res.filter.quick).toBe('closing');
		expect(res.board.stages.flatMap((s: any) => s.cards.map((c: any) => c.name))).toEqual(['dec']);
		expect(res.forecast).toBeNull(); // Email mode: no strip, no forecast
		expect(res.dates).toEqual(dealDates(new Date(res.now), 'Pacific/Auckland'));
		const sales = (await pipelineLoad(ev('', 'sales'))) as any;
		expect(sales.forecast.this_month.count).toBe(1);
		expect(sales.forecast.later.count).toBe(1);
	});
});

// ── recently won and lost ──────────────────────────────────────────────────────────────────────

describe('recently won and lost', () => {
	it('shows the lost reason: the card\'s for the current deal, else the history note\'s', async () => {
		expect(noteLostReason('Called them\nLost reason: Price: too high')).toBe('Price: too high');
		expect(noteLostReason('just a note')).toBeNull();
		expect(noteLostReason(null)).toBeNull();
		const lead = await stage('Lead');
		const lost = await stage('Lost');
		const won = await stage('Won');
		// History written with fixed times (moveCard would stamp the real clock); the history note
		// is what `lostNote` writes for a move into a lost stage with a reason.
		const a = await deal('a', 'Lost', {});
		const b = await deal('b', 'Won', {});
		// A move into a lost stage with a reason stores it on the card too (moveCard).
		await db.prepare(`UPDATE pipeline_cards SET lost_reason = 'Timing' WHERE contact_id = ?`).bind(a).run();
		// A past deal: lost (reason in the note), removed, then added again as a new open deal, so
		// the card no longer speaks for that close and the note's reason is shown.
		const c = await deal('c', 'Lead', {});
		const at = (days: number) => sqlTime(NOW.getTime() - days * DAY);
		await db
			.prepare(
				`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, note, created_at) VALUES
				 (?1, NULL, ?2, 'user', NULL, ?4), (?1, ?2, ?3, 'user', 'Lost reason: Budget', ?5),
				 (?1, ?3, NULL, 'user', NULL, ?6), (?1, NULL, ?2, 'user', NULL, ?7)`
			)
			.bind(c, lead, lost, at(10), at(9), at(8), at(7))
			.run();
		await db
			.prepare(
				`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, note, created_at) VALUES
				 (?1, NULL, ?3, 'user', NULL, ?5), (?1, ?3, ?4, 'user', 'Lost reason: Timing', ?6),
				 (?2, NULL, ?3, 'user', NULL, ?5), (?2, ?3, ?7, 'user', NULL, ?6)`
			)
			.bind(a, b, lead, lost, at(5), at(2), won)
			.run();
		let r = await recentlyClosed(db, NOW);
		expect(r.lost.map((x) => [x.name, x.lost_reason])).toEqual([
			['a', 'Timing'],
			['c', 'Budget']
		]);
		expect(r.won[0].lost_reason).toBeNull();
		// Edited on the card while still lost: the card's reason wins for the current deal.
		expect((await updateCard(db, a, { lost_reason: 'Chose a competitor' })).ok).toBe(true);
		r = await recentlyClosed(db, NOW);
		expect(r.lost[0]).toMatchObject({ name: 'a', lost_reason: 'Chose a competitor' });
		// Cleared on the card while still lost: no reason, and the history note's old one stays gone.
		expect((await updateCard(db, a, { lost_reason: null })).ok).toBe(true);
		r = await recentlyClosed(db, NOW);
		expect(r.lost.map((x) => [x.name, x.lost_reason])).toEqual([
			['a', null],
			['c', 'Budget']
		]);
		expect(dashPage).toContain('{#if d.lost_reason} · {d.lost_reason}{/if}');
	});
});

// ── suggestions rule ───────────────────────────────────────────────────────────────────────────

function cfg(over: (c: SuggestionsConfig) => void = () => {}): SuggestionsConfig {
	const c = defaultSuggestionsConfig();
	c.enabled = true;
	over(c);
	return c;
}
const ctx = (c: SuggestionsConfig = cfg(), now = NOW): RuleContext => ({ db, cfg: c, now, threads: async () => [] });
async function setConfig(c: SuggestionsConfig) {
	await db
		.prepare(`INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
		.bind(CONFIG_KEY, JSON.stringify(c))
		.run();
}
async function rows() {
	return (await db.prepare(`SELECT * FROM suggestions WHERE rule = 'next_step_overdue' ORDER BY id`).all<Record<string, any>>()).results;
}

describe('next_step_overdue rule', () => {
	it('is a follow-up rule, on by default, with a 0-day threshold', () => {
		expect(RULE_KEYS).toContain('next_step_overdue');
		expect(RULE_KIND.next_step_overdue).toBe('follow_up');
		const d = defaultSuggestionsConfig();
		expect(d.rules.next_step_overdue).toEqual({ on: true, days: 0 });
		expect(RULE_THRESHOLDS.next_step_overdue).toEqual([expect.objectContaining({ key: 'days', default: 0, min: 0, max: 90 })]);
		expect(normalizeSuggestionsConfig({ rules: { next_step_overdue: { days: 500 } } }).rules.next_step_overdue.days).toBe(90);
		expect(suggestionsConfigProblems({ rules: { next_step_overdue: { days: -1 } } })).toEqual([
			{ path: 'rules.next_step_overdue.days', message: expect.any(String) }
		]);
	});

	it('fires for an open deal whose step is past due in the display timezone, assigned to the owner', async () => {
		await setTz('America/Los_Angeles'); // today 2026-11-30
		const owner = await userRow('owner');
		const gone = await userRow('gone', true);
		const a = await deal('ann', 'Lead', { step: 'Send the proposal', due: '2026-11-29', owner });
		const b = await deal('bob', 'Proposal', { step: 'Call', due: '2026-11-10', owner: gone });
		await deal('today', 'Lead', { step: 'Due today', due: '2026-11-30', owner });
		await deal('nostep', 'Lead', {});
		await deal('won', 'Won', { step: 'Invoice', due: '2026-11-01', owner });
		await deal('arch', 'Lead', { step: 'x', due: '2026-11-01', archived: true });
		const out = await nextStepOverdue(ctx());
		expect(out.map((c) => c.subject_label)).toEqual(['bob', 'ann']);
		const ann = out.find((c) => c.subject_label === 'ann')!;
		expect(ann).toMatchObject({
			rule: 'next_step_overdue',
			kind: 'follow_up',
			subject_type: 'deal',
			subject_id: await cardId(a),
			assigned_user_id: owner,
			why: 'The next step on the deal with ann, “Send the proposal”, was due on Nov 29.'
		});
		expect(ann.evidence.map((e) => e.type)).toEqual(['deal', 'next_step']);
		expect(out.find((c) => c.subject_label === 'bob')!.assigned_user_id).toBeNull(); // disabled owner → team
		expect(b).toBeTruthy();
		// In Auckland it is already Dec 1, so the step due "today" in Los Angeles is past due.
		await setTz('Pacific/Auckland');
		expect((await nextStepOverdue(ctx())).map((c) => c.subject_label)).toEqual(['bob', 'ann', 'today']);
		// At least N days past due (today 2026-11-30 in Los Angeles): with 1, due Nov 29 fires and
		// due Nov 30 does not; with 0, the same; with 2, Nov 29 no longer fires.
		await setTz('America/Los_Angeles');
		const withDays = async (n: number) =>
			(await nextStepOverdue(ctx(cfg((c) => (c.rules.next_step_overdue.days = n))))).map((c) => c.subject_label);
		expect(await withDays(1)).toEqual(['bob', 'ann']);
		expect(await withDays(0)).toEqual(['bob', 'ann']);
		expect(await withDays(2)).toEqual(['bob']);
		expect(await withDays(20)).toEqual(['bob']); // due Nov 10: exactly 20 days
		expect(await withDays(21)).toEqual([]);
	});

	it('runs in the pass, respects its switch and the cooldown, and closes when done or rescheduled', async () => {
		await setTz('America/Los_Angeles');
		const owner = await userRow('owner');
		const a = await deal('ann', 'Lead', { step: 'Send the proposal', due: '2026-11-20', owner });
		const run = () => runSuggestions(db, { now: NOW, force: true });

		// Switched off: nothing.
		await setConfig(cfg((c) => (c.rules.next_step_overdue.on = false)));
		await run();
		expect(await rows()).toEqual([]);

		// On: one open row for the deal, assigned to the owner.
		await setConfig(cfg());
		await run();
		expect(await rows()).toMatchObject([{ status: 'open', subject_type: 'deal', subject_id: await cardId(a), assigned_user_id: owner }]);

		// Rescheduled to another past date: refreshed in place (new evidence), still one row.
		const before = (await rows())[0];
		expect((await updateCard(db, a, { next_step_due_on: '2026-11-25' })).ok).toBe(true);
		await run();
		const refreshed = await rows();
		expect(refreshed).toHaveLength(1);
		expect(refreshed[0].input_hash).not.toBe(before.input_hash);

		// Rescheduled to the future: closed by the rules.
		expect((await updateCard(db, a, { next_step_due_on: '2026-12-15' })).ok).toBe(true);
		await run();
		expect(await rows()).toMatchObject([{ status: 'done', closed_by: 'rules' }]);

		// Past due again, then dismissed by a person: quiet for the cooldown with the same step.
		expect((await updateCard(db, a, { next_step_due_on: '2026-11-25' })).ok).toBe(true);
		await run();
		expect((await rows()).filter((r) => r.status === 'open')).toHaveLength(1);
		await db
			.prepare(`UPDATE suggestions SET status = 'dismissed', closed_by = 'user', closed_by_user_id = ?, closed_at = ? WHERE status = 'open'`)
			.bind(owner, sqlTime(NOW.getTime() - DAY))
			.run();
		expect(await run()).toMatchObject({ created: 0, cooldown: 1 });

		// Step done (cleared): nothing comes back.
		expect((await updateCard(db, a, { next_step: null })).ok).toBe(true);
		await run();
		expect((await rows()).filter((r) => r.status === 'open')).toHaveLength(0);
	});
});
