// #849: a built-in report's notes sorted by kind. Status notes (how to read a figure on screen now)
// sit in one short box above the table, method notes (how figures are counted) under How these are
// calculated, and Audience growth's cool or cold count is a stat line labelled as today's figure.
// `notices` (API, assistant, CSV) is unchanged. One fixed clock: Date is faked to NOW.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import resultsSource from '../src/lib/components/ReportResults.svelte?raw';
import { builtInByKey, resolveParams, runBuiltIn } from '../src/lib/server/reports/builtins';
import { STATUS_LINES_SHOWN, statusBox } from '../src/lib/report-view';
import {
	TIER_DATING,
	TIER_HISTORY_KEY,
	tierHistoryLayout,
	tierHistoryNotices,
	type TierHistoryState,
	type TierPeriodPlan,
	type TierWindowCounts
} from '../src/lib/server/tier-history';

const db = (env as { DB: D1Database }).DB;
const NOW = new Date('2026-06-15T19:00:00Z'); // Monday 15 June, 12:00 in Los Angeles
const LA = 'America/Los_Angeles';
const admin = { role: 'admin' as const };

async function run(sql: string, ...binds: unknown[]) {
	await db.prepare(sql).bind(...binds).run();
}

async function cleanup() {
	await run(`DELETE FROM app_state WHERE key IN (?, 'timezone')`, TIER_HISTORY_KEY);
}

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	await cleanup();
});

afterEach(async () => {
	vi.useRealTimers();
	await cleanup();
});

async function report(key: string, query = '') {
	const def = builtInByKey(key)!;
	expect(def, key).toBeTruthy();
	return await runBuiltIn(db, def, resolveParams(def, new URLSearchParams(query), NOW), admin, NOW);
}

async function setState(state: TierHistoryState) {
	await run(`INSERT OR REPLACE INTO app_state (key, value) VALUES ('timezone', ?)`, LA);
	await run(`INSERT OR REPLACE INTO app_state (key, value) VALUES (?, ?)`, TIER_HISTORY_KEY, JSON.stringify(state));
}

/** One sentence: no full stop followed by another sentence. */
function oneSentence(line: string) {
	expect(line, line).not.toMatch(/[.;]\s+[A-Z]/);
}

/** Every date a notice names is somewhere in the page's lines. */
function sameDates(notices: string[], page: string[]) {
	const all = page.join(' ');
	for (const day of new Set(notices.join(' ').match(/\d{4}-\d{2}-\d{2}/g) ?? [])) expect(all, day).toContain(day);
}

function plan(key: string, blank: TierPeriodPlan['blank'], soFar = false): TierPeriodPlan {
	return { period: { key, s: key, e: key }, blank, lastDay: key, cutStart: false, cutEnd: false, soFar };
}

const COUNTS: TierWindowCounts = {
	counts: new Map(),
	plans: [plan('2026-05-11', 'before_start'), plan('2026-06-08', null, true), plan('2026-06-15', 'not_recorded_yet')],
	span: { fromDay: '2026-05-16', toDay: '2026-06-15' },
	today: '2026-06-15'
};

describe('status box', () => {
	it('shows every line up to three, then the first three and a toggle', () => {
		expect(STATUS_LINES_SHOWN).toBe(3);
		expect(statusBox(['a', 'b', 'c'], false)).toEqual({ shown: ['a', 'b', 'c'], toggle: false, hidden: 0 });
		expect(statusBox(['a', 'b', 'c', 'd', 'e'], false)).toEqual({ shown: ['a', 'b', 'c'], toggle: true, hidden: 2 });
		expect(statusBox(['a', 'b', 'c', 'd', 'e'], true)).toEqual({ shown: ['a', 'b', 'c', 'd', 'e'], toggle: true, hidden: 2 });
		expect(statusBox([], false)).toEqual({ shown: [], toggle: false, hidden: 0 });
	});
});

describe('tier record notes', () => {
	it('status lines are one sentence each, the counting rules are method notes, and no date is lost', () => {
		const state: TierHistoryState = {
			baseline: '2026-05-31',
			start: '2026-06-01',
			day: '2026-06-14',
			gaps: [['2026-06-06', '2026-06-09', { causes: ['missed', 'late'], lateAt: '2026-06-09T21:00:00.000Z' }]],
			zone: LA,
			passAt: '2026-06-09T21:00:00.000Z'
		};
		const notices = tierHistoryNotices(state, 'Went quiet and Came back', COUNTS);
		const layout = tierHistoryLayout(state, 'Went quiet and Came back', COUNTS);
		expect(notices).toHaveLength(6);
		// The first day and when the range is complete share one line.
		expect(layout.status).toEqual([
			'The daily tier record starts on 2026-06-01: earlier periods show Went quiet and Came back blank, and a range of this length is complete from 2026-07-01.',
			"Went quiet and Came back are counted through 2026-06-14; today is added after tonight's pass.",
			'A period with no day recorded yet (from today, or after 2026-06-14) shows Went quiet and Came back blank until the next nightly pass.',
			'Moves from 2026-06-06 to 2026-06-09 have no exact day because the nightly pass did not run and a pass ran after 3:00 (at 14:00 on 2026-06-09), so periods with those days show Went quiet and Came back blank.',
			'The last nightly pass ran late (14:00 on 2026-06-09, after 3:00) as the engagement recompute is finishing late, so the days it covers show Went quiet and Came back blank, as will later days until a pass runs by 3:00.'
		]);
		for (const line of layout.status) oneSentence(line);
		expect(layout.method).toContain(TIER_DATING);
		expect(layout.method.join(' ')).toMatch(/never a partial count/);
		expect(layout.status.join(' ')).not.toContain(TIER_DATING);
		sameDates(notices, [...layout.status, ...layout.method]);
		// More than three: the box shows three and offers the rest.
		expect(statusBox(layout.status, false)).toMatchObject({ toggle: true, hidden: 2 });
	});

	it('a range inside the record: just its first day', () => {
		const state: TierHistoryState = { baseline: '2026-05-31', start: '2026-06-01', day: '2026-06-14', gaps: [] };
		const inside: TierWindowCounts = { ...COUNTS, plans: [plan('2026-06-08', null)] };
		expect(tierHistoryLayout(state, 'These numbers', inside, 'these numbers').status).toEqual(['The daily tier record starts on 2026-06-01.']);
	});
});

describe('the five reports', () => {
	it('Audience growth: method notes, a status box, today as a stat line, notices unchanged', async () => {
		await setState({ baseline: '2026-05-31', start: '2026-06-01', day: '2026-06-14', gaps: [] });
		const result = await report('audience-growth', '?p_range=30d&p_compare=off');
		const layout = result.noticeLayout!;
		expect(layout.method.slice(0, 2)).toEqual([
			'Deleted contacts leave no record and are in none of the columns.',
			'Whether a contact was still subscribed when a bounce, complaint or unsubscribe was recorded is not kept, so Lost can count someone who had already left, and a bounce whose event and suppression row fall on either side of a period edge counts in both periods.'
		]);
		expect(layout.method).toContain(TIER_DATING);
		expect(layout.today?.value).toMatch(/^Cool or cold today: \d+ of \d+ subscribed contacts$/);
		expect(layout.today?.note).toBe("Today's figure, not a period figure, never compared.");
		expect(layout.status.length).toBeLessThanOrEqual(STATUS_LINES_SHOWN);
		for (const line of layout.status) oneSentence(line);
		// The status box holds no method note and no today line.
		for (const line of layout.method) expect(layout.status).not.toContain(line);
		expect(layout.status.join(' ')).not.toMatch(/Cool or cold today/);
		// The API / CSV list keeps every sentence, the today line included.
		expect(result.notices).toContain(`${layout.today!.value}. ${layout.today!.note}`);
		sameDates(result.notices!, [...layout.status, ...layout.method]);
	});

	it('Audience growth before the record starts: one status line', async () => {
		const result = await report('audience-growth', '?p_range=30d&p_compare=off');
		expect(result.noticeLayout?.status).toEqual([
			'Went quiet and Came back appear once the daily tier record has started (the first daily engagement pass records the starting point).'
		]);
		expect(result.noticeLayout?.today?.note).toBe('Today only, never compared: who went quiet in each period is not recorded.');
	});

	it('Score band changes: gap and cut week in the box, counting rules below', async () => {
		await setState({ baseline: '2026-05-31', start: '2026-06-01', day: '2026-06-14', gaps: [['2026-06-06', '2026-06-08', { causes: ['missed'] }]] });
		const result = await report('score-band-changes', '?p_range=custom&p_from=2026-06-03&p_to=2026-06-14');
		const layout = result.noticeLayout!;
		expect(layout.status).toContain(
			'Moves from 2026-06-06 to 2026-06-08 have no exact day because the nightly pass did not run, so periods with those days show these numbers blank.'
		);
		expect(layout.method).toContain(TIER_DATING);
		for (const line of layout.status) oneSentence(line);
		sameDates(result.notices!, [...layout.status, ...layout.method]);
	});

	it('Email to won, Wins by email and Engagement by signup month sort their notes too', async () => {
		const funnel = await report('email-to-won');
		expect(funnel.noticeLayout).toEqual({ status: [], method: funnel.notices });
		const wins = await report('wins-by-email');
		expect(wins.noticeLayout?.method).toEqual(wins.notices?.slice(0, 1));
		const cohorts = await report('signup-cohorts');
		expect(cohorts.noticeLayout).toEqual({ status: [cohorts.notices![1]], method: [cohorts.notices![0]] });
	});
});

describe('ReportResults markup', () => {
	const glossary = resultsSource.indexOf('<details class="glossary">');
	const table = resultsSource.indexOf('<div\n\t\tclass="table-wrap"');

	it('renders method notes inside How these are calculated, never above the table', () => {
		expect(glossary).toBeGreaterThan(0);
		const method = resultsSource.indexOf('{#each notes.method as line');
		expect(method).toBeGreaterThan(glossary);
		expect(resultsSource.lastIndexOf('notes.method', glossary)).toBe(-1);
		expect(resultsSource).toContain('<dt>About these numbers</dt>');
	});

	it('renders the status notes in one box above the table, with a toggle past three', () => {
		expect(resultsSource.match(/class="notice report-status"/g)).toHaveLength(1);
		const box = resultsSource.indexOf('class="notice report-status"');
		expect(box).toBeGreaterThan(0);
		expect(box).toBeLessThan(table);
		expect(resultsSource).toContain('statusBox(notes.status, statusOpen)');
		expect(resultsSource).toContain('{#if box.toggle}');
		expect(resultsSource).toContain('aria-expanded={statusOpen}');
	});

	it('renders today as a stat line, and other reports keep their notices as before', () => {
		expect(resultsSource).toContain('class="count today-stat"');
		expect(resultsSource).toContain('{notes.today.value}');
		expect(resultsSource).toMatch(/\{:else\}\s*\{#each result\.notices \?\? \[\] as notice \(notice\)\}<p class="notice">\{notice\}<\/p>\{\/each\}/);
	});
});
