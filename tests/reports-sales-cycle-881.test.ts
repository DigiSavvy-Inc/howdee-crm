// #881: Sales cycle, Pipeline velocity, Expected value by month, Stuck deals, and the Business
// review's Stuck deals finding. Every number below is counted by hand from the seeds.
// One fixed clock: Date is faked to NOW, and NOW (or MONTH_NOW, passed explicitly) is the run's clock.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { builtInByKey, resolveParams, runBuiltIn } from '../src/lib/server/reports/builtins';
import { buildBusinessReview } from '../src/lib/server/reports/review';
import { percentile, stageStays, velocity } from '../src/lib/server/reports/sales-cycle';
import { NO_STUCK_TEXT } from '../src/lib/server/reports/sales-cycle-reports';
import { cellBetter, changeTone } from '../src/lib/report-compare';
import { sourceName } from '../src/lib/server/reports/attribution';
import { deleteStage } from '../src/lib/server/pipeline';
import { dealDates, pipelineForecast } from '../src/lib/server/pipeline-dashboard';
import { generateApiKey } from '../src/lib/server/api-keys';
import { runTool } from '../src/lib/server/ai/tools';
import type { ToolContext } from '../src/lib/server/ai/tools/types';
import { GET as builtInCsvGET } from '../src/routes/reports/b/[key].csv/+server';
import { GET as runRefGET } from '../src/routes/api/v1/reports/[ref]/run/+server';

const db = (env as { DB: D1Database }).DB;
const PREFIX = 'sc881-';
const NOW = new Date('2026-06-15T19:00:00Z'); // Monday 15 June, 12:00 in Los Angeles
const DAY = 86_400_000;
const admin = { role: 'admin' as const };
const member = { role: 'member' as const };
const LA = 'America/Los_Angeles';

function at(daysAgo: number, base: Date = NOW): string {
	return new Date(base.getTime() - daysAgo * DAY).toISOString().slice(0, 19).replace('T', ' ');
}

async function run(sql: string, ...binds: unknown[]) {
	await db.prepare(sql).bind(...binds).run();
}

type Stages = { lead: number; qualified: number; demo: number; proposal: number; won: number; lost: number };
let stage: Stages;

async function cleanup() {
	await db.batch([
		db.prepare(`DELETE FROM app_state WHERE key = 'timezone'`),
		db.prepare(`DELETE FROM api_keys WHERE label = 'sc881'`),
		db.prepare('DELETE FROM pipeline_history'),
		db.prepare('DELETE FROM pipeline_cards'),
		db.prepare('DELETE FROM pipeline_stages'),
		db.prepare(`DELETE FROM contact_engagement WHERE contact_id IN (SELECT id FROM contacts WHERE email LIKE '${PREFIX}%')`),
		db.prepare(`DELETE FROM contacts WHERE email LIKE '${PREFIX}%'`),
		db.prepare(`DELETE FROM users WHERE github_login LIKE '${PREFIX}%'`)
	]);
}

async function stageRow(name: string, position: number, kind: string, probability: number | null, staleDays: number | null = null): Promise<number> {
	const r = await db
		.prepare(`INSERT INTO pipeline_stages (name, color, position, kind, probability, stale_days) VALUES (?, 'muted', ?, ?, ?, ?) RETURNING id`)
		.bind(name, position, kind, probability, staleDays)
		.first<{ id: number }>();
	return r!.id;
}

async function contact(name: string, o: { source?: string; archived?: boolean } = {}): Promise<number> {
	const r = await db
		.prepare(`INSERT INTO contacts (email, name, source, archived_at) VALUES (?, ?, ?, ?) RETURNING id`)
		.bind(`${PREFIX}${name}@x.example`, name, o.source ?? null, o.archived ? '2026-06-01 00:00:00' : null)
		.first<{ id: number }>();
	return r!.id;
}

async function user(login: string, name: string): Promise<number> {
	const r = await db
		.prepare(`INSERT INTO users (github_login, name, role) VALUES (?, ?, 'member') RETURNING id`)
		.bind(`${PREFIX}${login}`, name)
		.first<{ id: number }>();
	return r!.id;
}

type CardOpts = { value?: number | null; owner?: number | null; close?: string | null; step?: string | null; due?: string | null; entered?: number };
async function card(contactId: number, stageId: number, o: CardOpts = {}) {
	await run(
		`INSERT INTO pipeline_cards (contact_id, stage_id, value, owner_user_id, expected_close_on, next_step, next_step_due_on, entered_stage_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		contactId,
		stageId,
		o.value ?? null,
		o.owner ?? null,
		o.close ?? null,
		o.step ?? null,
		o.due ?? null,
		at(o.entered ?? 1)
	);
}

async function hist(contactId: number, from: number | null, to: number | null, daysAgo: number) {
	await run(
		`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, ?, ?, 'user', ?)`,
		contactId,
		from,
		to,
		at(daysAgo)
	);
}

async function report(key: string, query = '', viewer: { role: 'admin' | 'member' } = admin, now: Date = NOW) {
	const def = builtInByKey(key)!;
	expect(def, key).toBeTruthy();
	return await runBuiltIn(db, def, resolveParams(def, new URLSearchParams(query), now), viewer, now);
}

let una: number;
let bo: number;

/**
 * Wins in the last 90 days (6, Win rate's Won), each cycle counted by hand:
 *   ann  add Lead 40d, Lead → Proposal 30d, won 10d: 30 days (source csv, owner Una, value 1300)
 *   bob  an old deal (add 190d, won 170d, removed 165d), re-added 26d, won 20d: 6 days, the new
 *        entry (source form, no owner, value 700); the old win is in the previous 90 days (20 days)
 *   dan  Lead → Won 5d with no add row: left out, no recorded entry (source csv, card value 800, not
 *        the current deal as there is no entry)
 *   eve  added straight into Won 8d: left out (no source, value 900)
 *   fay  add Lead 15d, Lead → Won 3d, skipping every other stage: 12 days (source form, no value)
 *   gus  add Lead 45d, Lead → Demo 40d, Demo → Won 25d, Demo deleted later: 20 days (csv, Bo, 3100)
 * Lost: cat, won 30d then lost 15d (a win then a loss is a loss).
 * Counted days 6, 12, 20, 30: median 16, quarter point 10.5, three-quarter point 22.5.
 * Open today: hal Proposal 4700, jay Lead 2900, ivy Qualified (no value), zed Lead 9999 archived.
 */
async function seedWins() {
	una = await user('una', 'Una');
	bo = await user('bo', 'Bo');
	const ann = await contact('ann', { source: 'csv' });
	await hist(ann, null, stage.lead, 40);
	await hist(ann, stage.lead, stage.proposal, 30);
	await hist(ann, stage.proposal, stage.won, 10);
	await card(ann, stage.won, { value: 1300, owner: una });
	const bob = await contact('bob', { source: 'form' });
	await hist(bob, null, stage.lead, 190);
	await hist(bob, stage.lead, stage.won, 170);
	await hist(bob, stage.won, null, 165);
	await hist(bob, null, stage.qualified, 26);
	await hist(bob, stage.qualified, stage.won, 20);
	await card(bob, stage.won, { value: 700 });
	const cat = await contact('cat', { source: 'csv' });
	await hist(cat, null, stage.lead, 60);
	await hist(cat, stage.lead, stage.won, 30);
	await hist(cat, stage.won, stage.lost, 15);
	await card(cat, stage.lost, { value: 5 });
	const dan = await contact('dan', { source: 'csv' });
	await hist(dan, stage.lead, stage.won, 5);
	await card(dan, stage.won, { value: 800 });
	const eve = await contact('eve');
	await hist(eve, null, stage.won, 8);
	await card(eve, stage.won, { value: 900 });
	const fay = await contact('fay', { source: 'form' });
	await hist(fay, null, stage.lead, 15);
	await hist(fay, stage.lead, stage.won, 3);
	await card(fay, stage.won, {});
	const gus = await contact('gus', { source: 'csv' });
	await hist(gus, null, stage.lead, 45);
	await hist(gus, stage.lead, stage.demo, 40);
	await hist(gus, stage.demo, stage.won, 25);
	await card(gus, stage.won, { value: 3100, owner: bo });
	const deleted = await deleteStage(db, stage.demo, stage.proposal);
	expect(deleted.ok).toBe(true);
	const hal = await contact('hal');
	await card(hal, stage.proposal, { value: 4700 });
	const jay = await contact('jay');
	await card(jay, stage.lead, { value: 2900 });
	const ivy = await contact('ivy');
	await card(ivy, stage.qualified, {});
	const zed = await contact('zed', { archived: true });
	await card(zed, stage.lead, { value: 9999 });
}

/** One more win for seedWins: kim, added to Lead 26d, won 10d = 16 days, no value. 5 timed wins, 7 won. */
async function fifthTimedWin() {
	const kim = await contact('kim', { source: 'form' });
	await hist(kim, null, stage.lead, 26);
	await hist(kim, stage.lead, stage.won, 10);
	await card(kim, stage.won, {});
}

/**
 * Usual days: Lead has 5 forward stays of 2, 4, 6, 8, 10 days (three-quarter point 8: "Past deals
 * (5)"). Not counted in Lead: a stay that ended in a loss, a removal, and one whose forward move was
 * over 12 months ago. Qualified has 2 forward stays (fewer than 5, no setting: the default 30) plus
 * one that ended in a move back. Proposal has none and a Stale after setting of 14.
 * Open today: o1 Lead 9 days (stuck, 9 > 8), o2 Lead 8 days (exactly usual: not stuck), o3
 * Qualified 31 days (stuck), o4 Proposal 15 days (stuck), o5 Proposal 14 days (not), ghost
 * Proposal 99 days but archived. Most overdue first: o1 (9/8), o4 (15/14), o3 (31/30).
 */
async function seedStuck() {
	una = await user('una', 'Una');
	await run('UPDATE pipeline_stages SET stale_days = 14 WHERE id = ?', stage.proposal);
	let i = 0;
	for (const d of [2, 4, 6, 8, 10]) {
		const p = await contact(`p${++i}`);
		await hist(p, null, stage.lead, 100 + d);
		await hist(p, stage.lead, stage.qualified, 100);
	}
	for (const [d, name] of [[10, 'q1'], [20, 'q2']] as const) {
		const q = await contact(name);
		await hist(q, null, stage.qualified, 40 + d);
		await hist(q, stage.qualified, stage.proposal, 40);
	}
	const back = await contact('back');
	await hist(back, null, stage.qualified, 60);
	await hist(back, stage.qualified, stage.lead, 50);
	await hist(back, stage.lead, stage.lost, 49);
	const gone = await contact('gone');
	await hist(gone, null, stage.lead, 30);
	await hist(gone, stage.lead, null, 2);
	const old = await contact('old');
	await hist(old, null, stage.lead, 500);
	await hist(old, stage.lead, stage.qualified, 400);
	const o1 = await contact('o1');
	await card(o1, stage.lead, { entered: 9, value: 5300, owner: una, step: 'Call', due: '2026-06-10' });
	const o2 = await contact('o2');
	await card(o2, stage.lead, { entered: 8, value: 7 });
	const o3 = await contact('o3');
	await card(o3, stage.qualified, { entered: 31 });
	const o4 = await contact('o4');
	await card(o4, stage.proposal, { entered: 15, value: 6100 });
	const o5 = await contact('o5');
	await card(o5, stage.proposal, { entered: 14 });
	const ghost = await contact('ghost', { archived: true });
	await card(ghost, stage.proposal, { entered: 99, value: 9999 });
}

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	await cleanup();
	stage = {
		lead: await stageRow('Lead', 0, 'open', 10),
		qualified: await stageRow('Qualified', 1, 'open', 25),
		demo: await stageRow('Demo', 2, 'open', 40),
		proposal: await stageRow('Proposal', 3, 'open', 50),
		won: await stageRow('Won', 4, 'won', null),
		lost: await stageRow('Lost', 5, 'lost', null)
	};
	await run(`INSERT INTO app_state (key, value) VALUES ('timezone', ?)`, LA);
});

afterEach(() => {
	vi.useRealTimers();
});

afterAll(async () => {
	await cleanup();
});

describe('percentile', () => {
	it('reads small samples on the straight line between the values around the point', () => {
		expect(percentile([], 0.5)).toBeNull();
		expect([0.25, 0.5, 0.75].map((p) => percentile([7], p))).toEqual([7, 7, 7]);
		expect([0.25, 0.5, 0.75].map((p) => percentile([4, 1, 3, 2], p))).toEqual([1.75, 2.5, 3.25]);
		expect([0.25, 0.5, 0.75].map((p) => percentile([10, 2, 8, 4, 6], p))).toEqual([4, 6, 8]);
		expect(percentile([3, 9], 0.75)).toBe(7.5);
	});
});

describe('sales cycle', () => {
	it('counts Win rate’s wins from each deal’s entry; re-entry, a win then a loss, a missing entry and a skipped stage', async () => {
		await seedWins();
		const cycle = await report('sales-cycle');
		expect(cycle.columns.map((c) => c.key)).toEqual(['group', 'won_deals', 'median_days', 'q1_days', 'q3_days', 'left_out']);
		expect(cycle.rows).toEqual([{ group: 'All wins', won_deals: 4, median_days: 16, q1_days: 10.5, q3_days: 22.5, left_out: 2 }]);
		const win = await report('win-rate');
		expect(win.rows[0]).toMatchObject({ won: 6, lost: 1 });
		expect((cycle.rows[0]!.won_deals as number) + (cycle.rows[0]!.left_out as number)).toBe(win.rows[0]!.won);
		expect(cycle.notices!.join(' ')).toMatch(/2 of the 6 wins are left out/);
		expect(cycle.notices!.join(' ')).toMatch(/Only 4 counted wins/);
		// Under 5 counted wins the middle half is not put into a sentence; the pointer to Stuck deals stays.
		expect(cycle.notices!.join(' ')).not.toMatch(/Half of/);
		expect(cycle.notices!.join(' ')).toMatch(/Stuck deals: start there/);
		// Bob's earlier deal is in the 90 days before: one counted win of 20 days.
		expect(cycle.compare!.rows[0]).toMatchObject({ won_deals: { previous: 1 }, median_days: { previous: 20 } });
	});

	it('one row per source and per owner after all wins', async () => {
		await seedWins();
		const bySource = await report('sales-cycle', 'p_by=source');
		expect(bySource.rows).toEqual([
			{ group: 'All wins', won_deals: 4, median_days: 16, q1_days: 10.5, q3_days: 22.5, left_out: 2 },
			{ group: sourceName('csv'), won_deals: 2, median_days: 25, q1_days: 22.5, q3_days: 27.5, left_out: 1 },
			{ group: sourceName('form'), won_deals: 2, median_days: 9, q1_days: 7.5, q3_days: 10.5, left_out: 0 },
			{ group: sourceName(''), won_deals: 0, median_days: null, q1_days: null, q3_days: null, left_out: 1 }
		]);
		const byOwner = await report('sales-cycle', 'p_by=owner');
		expect(byOwner.rows.slice(1)).toEqual([
			{ group: 'No owner', won_deals: 2, median_days: 9, q1_days: 7.5, q3_days: 10.5, left_out: 2 },
			{ group: 'Bo', won_deals: 1, median_days: 20, q1_days: 20, q3_days: 20, left_out: 0 },
			{ group: 'Una', won_deals: 1, median_days: 30, q1_days: 30, q3_days: 30, left_out: 0 }
		]);
	});

	it('a card moved back from Won or Lost starts a new cycle at that move; the latest start before the win counts', async () => {
		const wonBig = await stageRow('Won big', 6, 'won', null);
		// Loss then win: lost 40d, back to Lead 20d, won 8d: 12 days (42 from the add).
		const lw = await contact('lw');
		await hist(lw, null, stage.lead, 50);
		await hist(lw, stage.lead, stage.lost, 40);
		await hist(lw, stage.lost, stage.lead, 20);
		await hist(lw, stage.lead, stage.won, 8);
		// Lost straight to Won: never back on an open stage, so 42 days from the add.
		const direct = await contact('direct');
		await hist(direct, null, stage.lead, 50);
		await hist(direct, stage.lead, stage.lost, 40);
		await hist(direct, stage.lost, stage.won, 8);
		// Won to another won stage is no second win: the first one, 10 days.
		const ww = await contact('ww');
		await hist(ww, null, stage.lead, 30);
		await hist(ww, stage.lead, stage.won, 20);
		await hist(ww, stage.won, wonBig, 10);
		// Back from Won 15d, won again 5d: one win, 10 days (55 from the add).
		const again = await contact('again');
		await hist(again, null, stage.lead, 60);
		await hist(again, stage.lead, stage.won, 40);
		await hist(again, stage.won, stage.proposal, 15);
		await hist(again, stage.proposal, stage.won, 5);
		// Back from Won 70d, removed, added again 12d, won 5d: the later add starts it, 7 days.
		const readd = await contact('readd');
		await hist(readd, null, stage.lead, 90);
		await hist(readd, stage.lead, stage.won, 80);
		await hist(readd, stage.won, stage.lead, 70);
		await hist(readd, stage.lead, null, 65);
		await hist(readd, null, stage.lead, 12);
		await hist(readd, stage.lead, stage.won, 5);
		const cycle = await report('sales-cycle');
		// 7, 10, 10, 12, 42.
		expect(cycle.rows).toEqual([{ group: 'All wins', won_deals: 5, median_days: 10, q1_days: 10, q3_days: 12, left_out: 0 }]);
		expect(cycle.notices!.join(' ')).toMatch(/Half of the counted wins took between 10 and 12 days\. .*Stuck deals/);
		// Win rate counts from the add: (42 + 42 + 10 + 55 + 7) ÷ 5 = 31.2.
		expect((await report('win-rate')).rows[0]).toMatchObject({ won: 5, lost: 0, avg_days_to_close: 31.2 });
	});

	it('an earlier period with no wins has blank days, never 0 or New, on the page and in the CSV', async () => {
		const c = await contact('solo', { source: 'csv' });
		await hist(c, null, stage.lead, 15);
		await hist(c, stage.lead, stage.won, 5);
		await card(c, stage.won);
		const r = await report('sales-cycle', 'p_range=30d');
		expect(r.rows[0]).toMatchObject({ won_deals: 1, median_days: 10 });
		for (const key of ['median_days', 'q1_days', 'q3_days']) expect(r.compare!.rows[0]![key], key).toMatchObject({ previous: null, change: 'no_data' });
		expect(r.compare!.rows[0]!.won_deals).toMatchObject({ previous: 0, change: 'new' });
		const url = new URL('https://crm.test/reports/b/sales-cycle.csv?p_range=30d');
		const res = await builtInCsvGET({ request: new Request(url), url, params: { key: 'sales-cycle' }, locals: { user: { id: 1, role: 'admin' } }, platform: { env } } as any);
		const lines = (await res.text()).split('\r\n');
		expect(lines[1]).toContain('0,new,,no earlier data,,no earlier data,,no earlier data');
		// The other way round: wins only in the earlier period.
		const later = await report('sales-cycle', 'p_range=30d', admin, new Date(NOW.getTime() + 30 * DAY));
		expect(later.compare!.onlyPrevious[0]!.current).toMatchObject({ won_deals: 0, median_days: null, q1_days: null, q3_days: null });
	});

	it('Left out has no good direction: neither better nor worse; fewer days is better', async () => {
		await seedWins();
		const r = await report('sales-cycle');
		const metric = (key: string) => r.compare!.metrics.find((m) => m.key === key)!;
		const cell = r.compare!.rows[0]!;
		expect(cellBetter(metric('left_out'), cell.left_out)).toBeNull();
		expect(changeTone(50, cellBetter(metric('left_out'), cell.left_out))).toBeNull();
		expect(cellBetter(metric('median_days'), cell.median_days)).toBe('down');
		expect(cellBetter(metric('won_deals'), cell.won_deals)).toBe('up');
	});

	it('one win, left out: said naturally, and no count of 0 wins', async () => {
		const c = await contact('direct');
		await hist(c, null, stage.won, 5);
		await card(c, stage.won);
		const text = (await report('sales-cycle')).notices!.join(' ');
		expect(text).toContain('The only win in this range has no days to count');
		expect(text).not.toMatch(/Only 0|1 of the 1/);
	});

	it('no wins: no rows and a sentence, never 0 days', async () => {
		const cycle = await report('sales-cycle');
		expect(cycle.rows).toEqual([]);
		expect(cycle.emptyText).toBe('No deals were won in this range.');
	});
});

describe('pipeline velocity', () => {
	it('open deals with a value × win rate × average won value ÷ median cycle days', async () => {
		await seedWins();
		await fifthTimedWin();
		const v = await report('pipeline-velocity');
		// 2 open with a value (hal, jay; zed is archived), 7 won of 8 closed, average won value of the
		// current deals with a value (1300 + 700 + 900 + 3100) ÷ 4 = 1500, median of 6, 12, 16, 20, 30 = 16.
		// 2 × 7/8 × 1500 ÷ 16 = 164.06 a day; 2 × 7/8 ÷ 16 = 0.109 deals a day, 3.3 in 30 days.
		expect(v.rows).toEqual([
			{ open_with_value: 2, won: 7, win_rate: 88, avg_won_value: 1500, valued_wins: 4, median_days: 16, deals_per_day: 0.11, value_per_day: 164 }
		]);
		expect(v.compare).toBeUndefined();
		const m = await report('pipeline-velocity', '', member);
		expect(m.columns.map((c) => c.key)).toEqual(['open_with_value', 'won', 'win_rate', 'median_days', 'deals_per_day']);
		expect(m.rows).toEqual([{ open_with_value: 2, won: 7, win_rate: 88, median_days: 16, deals_per_day: 0.11 }]);
		expect(m.notices![0]).toMatch(/wins about 3\.3 deals a month\./);
		const win = await report('win-rate');
		expect(win.rows[0]).toMatchObject({ won: 7, lost: 1, win_rate: 88 });
	});

	it('6 wins but only 4 with a recorded entry: no result, and that is the reason given', async () => {
		await seedWins();
		const v = await report('pipeline-velocity');
		expect(v.rows[0]).toMatchObject({ won: 6, median_days: 16, deals_per_day: null, value_per_day: null });
		expect(v.notices![0]).toBe('No result yet: only 4 of the 6 wins have a recorded entry to count days from, 5 are needed for the median cycle days.');
	});

	it('reads the closes once', async () => {
		await seedWins();
		const sql: string[] = [];
		const counting = new Proxy(db, {
			get(t, k) {
				if (k === 'prepare') return (q: string) => (sql.push(q), t.prepare(q));
				const v = Reflect.get(t, k);
				return typeof v === 'function' ? v.bind(t) : v;
			}
		});
		const def = builtInByKey('pipeline-velocity')!;
		await runBuiltIn(counting, def, resolveParams(def, new URLSearchParams(), NOW), admin, NOW);
		expect(sql.filter((q) => q.includes('WITH closes'))).toHaveLength(1);
	});

	it('a tiny pace is never shown as 0', () => {
		// 1 × 5/10 ÷ 200 = 0.0025 a day, 0.075 in 30 days (0.1); × 100 = 0.25 a day, 7.5 in 30 days.
		expect(velocity({ open_with_value: 1, won: 5, lost: 5, avg_won_value: 100, valued_wins: 5, median_days: 200, timed_wins: 5 })).toMatchObject({
			deals_per_day: 0.0025,
			deals_per_month: 0.1,
			value_per_day: 0.25,
			value_per_month: 7.5
		});
	});

	it('no result with an input missing or under 5 wins, saying what is missing', () => {
		const few = velocity({ open_with_value: 3, won: 4, lost: 1, avg_won_value: 100, valued_wins: 4, median_days: 10, timed_wins: 4 });
		expect(few).toMatchObject({ deals_per_day: null, value_per_day: null });
		expect(few.missing).toEqual(['only 4 deals were won in the range, 5 are needed']);
		const none = velocity({ open_with_value: 0, won: 0, lost: 0, avg_won_value: null, valued_wins: 0, median_days: null, timed_wins: 0 });
		expect(none.share).toBeNull();
		expect(none.missing).toHaveLength(5);
		const noValue = velocity({ open_with_value: 3, won: 6, lost: 0, avg_won_value: null, valued_wins: 0, median_days: 10, timed_wins: 6 });
		expect(noValue).toMatchObject({ deals_per_day: 0.3, value_per_day: null, missing_deals: [], missing: ['no won deal still has a value on its card'] });
		const instant = velocity({ open_with_value: 3, won: 6, lost: 0, avg_won_value: 100, valued_wins: 6, median_days: 0, timed_wins: 6 });
		expect(instant.deals_per_day).toBeNull();
		expect(instant.missing).toHaveLength(1);
		expect(instant.missing[0]).toMatch(/^the median cycle days round to 0 /);
		const noEntry = velocity({ open_with_value: 3, won: 6, lost: 0, avg_won_value: 100, valued_wins: 6, median_days: null, timed_wins: 0 });
		expect(noEntry.missing).toEqual(['no won deal has a recorded entry, so there is no sales cycle to measure']);
	});
});

describe('expected value by month', () => {
	// 03:00 UTC on 1 July is still 30 June in Los Angeles: June is this month, and 30 June is not overdue.
	const MONTH_NOW = new Date('2026-07-01T03:00:00Z');

	it('splits Pipeline forecast by local month; the totals are the forecast’s', async () => {
		const dates: [string, string | null, number][] = [
			['m1', '2026-06-29', 100],
			['m2', '2026-06-30', 200],
			['m3', '2026-07-01', 300],
			['m4', '2026-11-30', 400],
			['m5', '2026-12-01', 500],
			['m6', null, 600]
		];
		for (const [name, close, value] of dates) await card(await contact(name), stage.lead, { close, value });
		await card(await contact('arch', { archived: true }), stage.lead, { close: '2026-07-15', value: 9999 });
		await card(await contact('done'), stage.won, { close: '2026-07-15', value: 9999 });
		const r = await report('expected-by-month', '', admin, MONTH_NOW);
		expect(r.rows).toEqual([
			{ bucket: 'Overdue (before 2026-06-30)', deals: 1, value: 100, weighted: 10, weighted_excluded: 0 },
			{ bucket: 'June 2026 (from today)', deals: 1, value: 200, weighted: 20, weighted_excluded: 0 },
			{ bucket: 'July 2026', deals: 1, value: 300, weighted: 30, weighted_excluded: 0 },
			{ bucket: 'August 2026', deals: 0, value: 0, weighted: 0, weighted_excluded: 0 },
			{ bucket: 'September 2026', deals: 0, value: 0, weighted: 0, weighted_excluded: 0 },
			{ bucket: 'October 2026', deals: 0, value: 0, weighted: 0, weighted_excluded: 0 },
			{ bucket: 'November 2026', deals: 1, value: 400, weighted: 40, weighted_excluded: 0 },
			{ bucket: 'Later (after November 2026)', deals: 1, value: 500, weighted: 50, weighted_excluded: 0 },
			{ bucket: 'No expected close date', deals: 1, value: 600, weighted: 60, weighted_excluded: 0 }
		]);
		const f = await pipelineForecast(db, dealDates(MONTH_NOW, LA));
		const sum = (rows: Record<string, unknown>[], key: string) => rows.reduce((n, row) => n + Number(row[key]), 0);
		expect(sum(r.rows.slice(0, 2), 'value')).toBe(f.this_month.value);
		expect(r.rows[2]!.value).toBe(f.next_month.value);
		expect(sum(r.rows.slice(3, 8), 'value')).toBe(f.later.value);
		expect(r.rows[8]!.value).toBe(f.no_date.value);
		const all = Object.values(f);
		for (const key of ['deals', 'value', 'weighted'] as const) {
			const fk = key === 'deals' ? 'count' : key;
			expect(sum(r.rows, key), key).toBe(all.reduce((n, t) => n + t[fk], 0));
		}
		const m = await report('expected-by-month', '', member, MONTH_NOW);
		expect(m.columns.map((c) => c.key)).toEqual(['bucket', 'deals']);
	});
});

describe('stuck deals', () => {
	it('usual = the three-quarter point of past forward stays, else the stage setting, said per row', async () => {
		await seedStuck();
		const r = await report('stuck-deals');
		expect(r.rows).toEqual([
			{ contact: 'o1', stage: 'Lead', days_in_stage: 9, usual_days: 8, rule: 'Past deals (5)', next_step: 'Call', next_step_due_on: '2026-06-10', owner: 'Una', value: 5300 },
			{ contact: 'o4', stage: 'Proposal', days_in_stage: 15, usual_days: 14, rule: 'Stage setting (fewer than 5 past deals)', next_step: null, next_step_due_on: null, owner: null, value: 6100 },
			{ contact: 'o3', stage: 'Qualified', days_in_stage: 31, usual_days: 30, rule: 'Default 30 days (fewer than 5 past deals)', next_step: null, next_step_due_on: null, owner: null, value: null }
		]);
		expect(r.links!.contact).toHaveLength(3);
		expect(r.links!.contact.every((href) => /^\/contacts\/\d+#pipeline$/.test(href ?? ''))).toBe(true);
		expect(r.secondary!.rows).toEqual([
			{ stage: 'Lead', usual_days: 8, rule: 'Past deals (5)' },
			{ stage: 'Qualified', usual_days: 30, rule: 'Default 30 days (fewer than 5 past deals)' },
			{ stage: 'Demo', usual_days: 30, rule: 'Default 30 days (fewer than 5 past deals)' },
			{ stage: 'Proposal', usual_days: 14, rule: 'Stage setting (fewer than 5 past deals)' }
		]);
		const m = await report('stuck-deals', '', member);
		expect(m.columns.map((c) => c.key)).not.toContain('value');
		expect(m.rows).toHaveLength(3);
	});

	it('a deal that passed through a stage twice counts once, by its last stay; a re-added contact is a new deal', async () => {
		let i = 0;
		for (const d of [2, 4, 6, 8]) {
			const p = await contact(`t${++i}`);
			await hist(p, null, stage.lead, 100 + d);
			await hist(p, stage.lead, stage.qualified, 100);
		}
		// Lead 2 days, back from Qualified, then Lead 9 days: only the 9.
		const twice = await contact('twice');
		await hist(twice, null, stage.lead, 100);
		await hist(twice, stage.lead, stage.qualified, 98);
		await hist(twice, stage.qualified, stage.lead, 90);
		await hist(twice, stage.lead, stage.qualified, 81);
		expect((await stageStays(db, at(365), at(0))).get(stage.lead)).toEqual([2, 4, 6, 8, 9]);
		// 8.04 days is shown as 8, and the usual is 8: not stuck. 8.1 is.
		await card(await contact('even'), stage.lead, { entered: 8.04 });
		await card(await contact('over'), stage.lead, { entered: 8.1 });
		const r = await report('stuck-deals');
		expect(r.rows.map((x) => [x.contact, x.days_in_stage, x.usual_days, x.rule])).toEqual([['over', 8.1, 8, 'Past deals (5)']]);
		await hist(twice, stage.qualified, null, 60);
		await hist(twice, null, stage.lead, 40);
		await hist(twice, stage.lead, stage.qualified, 30);
		expect((await stageStays(db, at(365), at(0))).get(stage.lead)).toEqual([2, 4, 6, 8, 9, 10]);
	});

	it('near-instant moves: the usual is never under 1 day', async () => {
		for (let i = 0; i < 5; i++) {
			const p = await contact(`n${i}`);
			await hist(p, null, stage.lead, 50.001);
			await hist(p, stage.lead, stage.qualified, 50);
		}
		await card(await contact('fresh'), stage.lead, { entered: 0.5 });
		await card(await contact('day'), stage.lead, { entered: 1 });
		await card(await contact('late'), stage.lead, { entered: 1.5 });
		const r = await report('stuck-deals');
		expect(r.rows.map((x) => [x.contact, x.days_in_stage, x.usual_days, x.rule])).toEqual([['late', 1.5, 1, 'Past deals (5)']]);
	});

	it('a deleted stage’s past stays count in the stage its cards moved to; its system row is no move', async () => {
		const d1 = await contact('d1');
		await hist(d1, null, stage.lead, 70);
		await hist(d1, stage.lead, stage.demo, 60);
		await hist(d1, stage.demo, stage.proposal, 50);
		const e1 = await contact('e1');
		await hist(e1, null, stage.demo, 5);
		await card(e1, stage.demo, { entered: 5 });
		expect((await deleteStage(db, stage.demo, stage.qualified)).ok).toBe(true);
		const stays = await stageStays(db, at(365), at(0));
		expect(stays.get(stage.lead)).toEqual([10]);
		expect(stays.get(stage.qualified)).toEqual([10]);
		expect(stays.has(stage.demo)).toBe(false);
	});
});

describe('business review', () => {
	it('one stuck deals finding: the count for everyone, the value for admins only', async () => {
		await seedStuck();
		const a = await buildBusinessReview(db, { now: NOW, zone: LA, range: '30d', user: admin });
		const fa = a.findings.find((f) => f.key === 'stuck_deals')!;
		expect(fa).toMatchObject({ level: 'watch', figure: 3, today: true, previous: null, report: { href: '/reports/b/stuck-deals' } });
		expect(fa.headline).toBe('3 open deals have been in their stage longer than usual; the 2 of them with a value are worth 11,400.');
		expect(fa.detail).toContain('With fewer than 5 past deals it is the stage’s own Stale after setting (30 days when none is set).');
		const m = await buildBusinessReview(db, { now: NOW, zone: LA, range: '30d', user: member });
		const fm = m.findings.find((f) => f.key === 'stuck_deals')!;
		expect(fm.headline).toBe('3 open deals have been in their stage longer than usual.');
		expect(JSON.stringify(m)).not.toMatch(/11,400|11400|5300|6100/);
	});

	it('no stuck deal: a skipped line', async () => {
		const r = await buildBusinessReview(db, { now: NOW, zone: LA, range: '30d', user: admin });
		expect(r.findings.some((f) => f.key === 'stuck_deals')).toBe(false);
		expect(r.skipped.find((s) => s.key === 'stuck_deals')?.text).toBe(NO_STUCK_TEXT);
	});
});

describe('members: page, CSV, API and the assistant', () => {
	const KEYS = ['sales-cycle', 'pipeline-velocity', 'expected-by-month', 'stuck-deals'];
	const VALUE_KEYS = ['value', 'weighted', 'weighted_excluded', 'avg_won_value', 'valued_wins', 'value_per_day'];
	// The seeds' money figures (card values, the average won value, the value per day).
	const MONEY = ['1300', '700', '900', '3100', '1500', '164', '328', '4700', '2900', '9999', '5300', '6100', '11400', '11,400'];
	// Record links carry contact ids, which are not money: they are left out before looking.
	const figures = (raw: string) => {
		const text = raw.replace(/\/contacts\/\d+/g, '/contacts/');
		return MONEY.filter((n) => new RegExp(`(?<!\\d|\\d[.,-])${n}(?!\\d|,\\d{3}(?!\\d))`).test(text));
	};

	async function seedAll() {
		await seedWins();
		await fifthTimedWin();
		// Two open cards stuck in Lead with values: Lead's 6 past forward stays (5, 10, 12, 16, 20, 30
		// days) make its usual 19 days. Open with a value is now 4: 4 × 7/8 × 1500 ÷ 16 = 328 a day.
		await card(await contact('s1'), stage.lead, { entered: 40, value: 5300 });
		await card(await contact('s2'), stage.lead, { entered: 50, value: 6100, close: '2026-08-01' });
	}

	it('the report run, CSV, API and assistant carry no money for a member', async () => {
		await seedAll();
		const adminText = JSON.stringify(await Promise.all(KEYS.map((key) => report(key))));
		expect(figures(adminText)).toEqual(expect.arrayContaining(['1500', '328', '5300', '6100']));

		for (const key of KEYS) {
			const r = await report(key, '', member);
			expect(r.columns.map((c) => c.key).filter((k) => VALUE_KEYS.includes(k)), key).toEqual([]);
			for (const row of r.rows) expect(Object.keys(row).filter((k) => VALUE_KEYS.includes(k)), key).toEqual([]);
			expect(figures(JSON.stringify(r)), key).toEqual([]);
		}

		const k = await generateApiKey();
		await run(`INSERT INTO api_keys (label, token_hash, token_prefix, token_last4, scope) VALUES ('sc881', ?, ?, ?, 'read')`, k.tokenHash, k.prefix, k.last4);
		for (const key of KEYS) {
			const url = new URL(`https://crm.test/api/v1/reports/builtin:${key}/run`);
			const event = { request: new Request(url, { headers: { authorization: `Bearer ${k.token}` } }), url, params: { ref: `builtin:${key}` }, platform: { env } } as never;
			const res = await runRefGET(event);
			expect(res.status, key).toBe(200);
			const text = await res.text();
			expect(figures(text), key).toEqual([]);
			expect([...text.matchAll(/"key":"([^"]+)"/g)].map((m) => m[1]).filter((x) => VALUE_KEYS.includes(x!)), key).toEqual([]);
		}

		for (const key of KEYS) {
			const url = new URL(`https://crm.test/reports/b/${key}.csv`);
			const event = { request: new Request(url), url, params: { key }, locals: { user: { id: 0, role: 'member' } }, platform: { env } } as never;
			const res = await builtInCsvGET(event);
			expect(res.status, key).toBe(200);
			const text = await res.text();
			expect(figures(text), key).toEqual([]);
			expect(text, key).not.toMatch(/Average won value|Expected value won|Weighted value|,Value/);
		}

		const memberId = (await db.prepare(`INSERT INTO users (github_login, role) VALUES (?, 'member') RETURNING id`).bind(`${PREFIX}ai`).first<{ id: number }>())!.id;
		const ctx = {
			db,
			user: { id: memberId, github_login: `${PREFIX}ai`, name: null, avatar_url: null, role: 'member', tourSeen: true, navLayout: 'top', passwordSetAt: null, mustChangePassword: false },
			baseUrl: 'https://app.test',
			now: NOW
		} as unknown as ToolContext;
		for (const key of KEYS) {
			const out = await runTool(ctx, 'get_report_results', { report: `builtin:${key}` });
			expect(out.ok, key).toBe(true);
			expect(figures(out.content), key).toEqual([]);
		}
	});
});
