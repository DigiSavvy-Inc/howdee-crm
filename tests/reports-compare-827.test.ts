// #827: compare to the previous period (engine, built-ins, CSV, API) and the question line.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import {
	attachComparison,
	changeBetween,
	changeSentence,
	changeText,
	comparisonWindows,
	compareOverrides,
	CONTACTS_COMPARE_NOTE,
	NOT_POOLABLE,
	NOT_SUMMABLE,
	PRESENT_DAY_FILTER_REASON,
	PRESENT_DAY_GROUP_REASON,
	RELATIVE_FILTER_REASON,
	alignText,
	comparisonLine,
	NOTHING_COMPARABLE,
	widensContacts,
	RECENT_SENDS_NOTE,
	SITE_RETENTION_DAYS,
	SITE_RETENTION_REASON,
	windowText,
	type ComparableResult
} from '../src/lib/report-compare';
import { betterDirection, NOT_WINDOWED, REPORT_METRICS } from '../src/lib/report-metrics';
import { NL_INSTRUCTIONS, readback, reportCatalog, validateForViewer } from '../src/lib/report-nl';
import { COMPARE_RANGE_ERROR, COMPARE_SEGMENTS_ERROR, parseReportSpec, QUESTION_MAX } from '../src/lib/report-spec';
import { CSV_BOM, CSV_NOT_COMPARABLE, reportCsv } from '../src/lib/report-view';
import { generateApiKey } from '../src/lib/server/api-keys';
import {
	BUILT_IN_REPORTS,
	builtInByKey,
	builtInInfo,
	builtInSpec,
	COMPARE_NOT_OFFERED,
	compareOn,
	isDuplicable,
	NO_EARLIER_PERIOD,
	paramQuery,
	resolveParams,
	runBuiltIn
} from '../src/lib/server/reports/builtins';
import { comparisonNotes, runReport, runReportPass } from '../src/lib/server/reports/engine';
import { capRows } from '../src/lib/server/reports/access';
import { loadAudience } from '../src/lib/server/reports/audience';
import { audienceWideNote } from '../src/lib/report-audience';
import { sqlTime, SITE_EVENTS_MAX_AGE_DAYS } from '../src/lib/server/site-tracking';
import { createReport } from '../src/lib/server/reports/store';
import { POST as runSpecPOST } from '../src/routes/api/v1/reports/run/+server';
import { GET as runRefGET } from '../src/routes/api/v1/reports/[ref]/run/+server';

const db = (env as { DB: D1Database }).DB;
const admin = { role: 'admin' as const };
const member = { role: 'member' as const };
const NOW = new Date('2026-06-15T12:00:00.000Z');
const ms = (s: string) => Date.parse(`${s.replace(' ', 'T')}Z`);

async function cleanup(): Promise<void> {
	const ids = `(SELECT id FROM contacts WHERE email LIKE '%@r827.test')`;
	await db.batch([
		db.prepare(`DELETE FROM list_members WHERE contact_id IN ${ids}`),
		db.prepare(`DELETE FROM contact_engagement WHERE contact_id IN ${ids}`),
		db.prepare(`DELETE FROM pipeline_history WHERE note = 'r827'`),
		db.prepare(`DELETE FROM pipeline_cards WHERE contact_id IN ${ids}`),
		db.prepare(`DELETE FROM contacts WHERE email LIKE '%@r827.test'`),
		db.prepare(`DELETE FROM campaigns WHERE subject LIKE 'r827%'`),
		db.prepare(`DELETE FROM reports WHERE name LIKE 'r827%'`),
		db.prepare(`DELETE FROM api_keys WHERE label = 'r827'`),
		db.prepare(`DELETE FROM app_state WHERE key = 'timezone'`)
	]);
}

beforeEach(cleanup);
afterEach(async () => {
	vi.useRealTimers();
	await cleanup();
});

let seq = 0;
async function contact(source: string, createdAt: string, opts: { subscribed?: 0 | 1; archived?: boolean } = {}): Promise<number> {
	seq += 1;
	const row = await db
		.prepare(`INSERT INTO contacts (email, source, subscribed, archived_at, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id`)
		.bind(`c${seq}@r827.test`, source, opts.subscribed ?? 1, opts.archived ? createdAt : null, createdAt)
		.first<{ id: number }>();
	return row!.id;
}

const BY_SOURCE = {
	entity: 'contacts',
	filters: { match: 'all', rules: [{ field: 'source', op: 'contains', value: 'r827' }] },
	columns: ['contacts'],
	groupBy: 'source',
	sort: { key: 'contacts', dir: 'desc' },
	timeRange: { preset: '30d' },
	compare: 'previous'
};

describe('previous window', () => {
	it('is the same length and ends one second before, for every preset', () => {
		for (const preset of ['7d', '30d', '90d', '12m'] as const) {
			const w = comparisonWindows({ preset }, NOW)!;
			expect(w.current.to).toBe('2026-06-15 12:00:00');
			expect(ms(w.current.to) - ms(w.current.from)).toBe(ms(w.previous.to) - ms(w.previous.from));
			expect(ms(w.current.from) - ms(w.previous.to)).toBe(1000);
			expect(w).toMatchObject({ align: 'before', clamped: false });
		}
		expect(comparisonWindows({ preset: '7d' }, NOW)).toMatchObject({
			current: { from: '2026-06-08 12:00:00', to: '2026-06-15 12:00:00' },
			previous: { from: '2026-06-01 11:59:59', to: '2026-06-08 11:59:59' }
		});
		expect(comparisonWindows({ preset: '12m' }, NOW)!.current.from).toBe('2025-06-15 12:00:00');
	});

	it('a custom range compares with the days just before it', () => {
		const spec = parseReportSpec({ entity: 'contacts', columns: ['contacts'], timeRange: { from: '2026-04-01', to: '2026-04-30' } });
		expect(comparisonWindows(spec.timeRange, NOW)).toMatchObject({
			current: { from: '2026-04-01 00:00:00', to: '2026-04-30 23:59:59' },
			previous: { from: '2026-03-02 00:00:00', to: '2026-03-31 23:59:59' }
		});
	});

	it('grouped by week, moves back by whole weeks so weeks line up', () => {
		const w30 = comparisonWindows({ preset: '30d' }, NOW, { groupBy: 'week' })!;
		expect(w30).toMatchObject({
			align: 'weeks',
			shift: 4,
			current: { from: '2026-05-16 12:00:00', to: '2026-06-15 12:00:00' },
			previous: { from: '2026-04-18 12:00:00', to: '2026-05-18 12:00:00' }
		});
		const w12 = comparisonWindows({ preset: '12m' }, NOW, { groupBy: 'week' })!;
		expect(w12.shift).toBe(52);
		expect((ms(w12.current.from) - ms(w12.previous.from)) / 86_400_000).toBe(364);
		// A whole number of weeks: the previous window ends a second before this one.
		const w7 = comparisonWindows({ preset: '7d' }, NOW, { groupBy: 'week' })!;
		expect(w7.previous).toEqual({ from: '2026-06-01 12:00:00', to: '2026-06-08 11:59:59' });
		const two = comparisonWindows({ from: '2026-06-01 00:00:00', to: '2026-06-14 23:59:59' }, NOW, { groupBy: 'week' })!;
		expect(two.previous).toEqual({ from: '2026-05-18 00:00:00', to: '2026-05-31 23:59:59' });
	});

	it('grouped by month, moves back by whole calendar months', () => {
		const w = comparisonWindows({ preset: '90d' }, NOW, { groupBy: 'month' })!;
		expect(w).toMatchObject({
			align: 'months',
			shift: 3,
			current: { from: '2026-03-17 12:00:00' },
			previous: { from: '2025-12-17 12:00:00', to: '2026-03-15 12:00:00' }
		});
		expect(comparisonWindows({ preset: '12m' }, NOW, { groupBy: 'month' })!.previous).toEqual({
			from: '2024-06-15 12:00:00',
			to: '2025-06-15 11:59:59'
		});
	});

	it('a range ending in the future is cut off at now; one starting later has nothing to compare', () => {
		const w = comparisonWindows({ from: '2026-06-01 00:00:00', to: '2026-06-30 23:59:59' }, NOW)!;
		expect(w).toMatchObject({
			clamped: true,
			current: { from: '2026-06-01 00:00:00', to: '2026-06-15 12:00:00' },
			previous: { from: '2026-05-17 11:59:59', to: '2026-05-31 23:59:59' }
		});
		expect(comparisonWindows({ from: '2026-07-01 00:00:00', to: '2026-07-31 23:59:59' }, NOW)).toBeNull();
	});

	it('the comparison line uses plain dates, a time only for a custom range of part days', () => {
		expect(comparisonLine(comparisonWindows({ preset: '90d' }, new Date('2026-12-22T21:54:00Z'))!)).toBe(
			'Compared with the 90 days before: 25 Jun to 23 Sep 2026. This period: 23 Sep to 22 Dec 2026.'
		);
		expect(comparisonLine(comparisonWindows({ preset: '7d' }, new Date('2026-01-03T10:00:00Z'))!)).toBe(
			'Compared with the 7 days before: 20 to 27 Dec 2025. This period: 27 Dec 2025 to 3 Jan 2026.'
		);
		expect(comparisonLine(comparisonWindows({ preset: '30d' }, NOW, { groupBy: 'week' })!)).toBe(
			'Compared with an earlier 30 days: 18 Apr to 18 May 2026. This period: 16 May to 15 Jun 2026.'
		);
		expect(comparisonLine(comparisonWindows({ from: '2026-04-01 00:00:00', to: '2026-04-30 23:59:59' }, NOW, { groupBy: 'month' })!)).toBe(
			'Compared with 1 to 31 Mar 2026. This period: 1 to 30 Apr 2026.'
		);
		expect(comparisonLine(comparisonWindows({ from: '2026-06-01 00:00:00', to: '2026-06-30 23:59:59' }, NOW)!)).toBe(
			'Compared with 17 May 2026 11:59 to 31 May 2026 23:59 UTC. This period: 1 Jun 2026 00:00 to 15 Jun 2026 12:00 UTC.'
		);
	});

	it('nothing comparable leads with that sentence and drops the Compared with line', async () => {
		await contact('r827-z', '2026-06-01 10:00:00');
		const result = await runReport(db, parseReportSpec({ ...BY_SOURCE, columns: ['opens'], sort: { key: 'opens', dir: 'desc' } }), admin, { now: NOW });
		const lines = reportCsv(result.columns, result.rows, { compare: result.compare }).replace(CSV_BOM, '').trimEnd().split('\r\n');
		const after = lines.slice(lines.indexOf('') + 1);
		expect(after[0]).toBe(NOTHING_COMPARABLE);
		expect(after.some((line) => line.includes('Compared with'))).toBe(false);
	});

	it('the window text never shows the previous end as this start', () => {
		const w = comparisonWindows({ preset: '7d' }, NOW)!;
		expect(windowText(w.previous)).toBe('2026-06-01 11:59 to 2026-06-08 11:59');
		expect(windowText(w.current)).toBe('2026-06-08 12:00 to 2026-06-15 12:00');
		expect(windowText({ from: '2026-04-01 00:00:00', to: '2026-04-30 23:59:59' })).toBe('2026-04-01 to 2026-04-30');
	});

	it('bounds use the same text format as every writer of the compared date columns', async () => {
		const format = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
		const w = comparisonWindows({ preset: '30d' }, NOW)!;
		for (const bound of [w.current.from, w.current.to, w.previous.from, w.previous.to]) expect(bound).toMatch(format);
		const sqlite = await db.prepare(`SELECT datetime('now') AS t`).first<{ t: string }>();
		expect(sqlite!.t).toMatch(format);
		expect(sqlTime(NOW.getTime())).toMatch(format);
		// Both ends are inclusive and the two windows never share a second. #895: custom dates are days in
		// Settings → Timezone, so this edge check runs in UTC.
		await db.prepare(`INSERT OR REPLACE INTO app_state (key, value) VALUES ('timezone', 'UTC')`).run();
		await contact('r827-edge', '2026-06-01 00:00:00');
		await contact('r827-edge', '2026-05-31 23:59:59');
		await contact('r827-edge', '2026-06-14 23:59:59');
		const result = await runReport(
			db,
			parseReportSpec({ ...BY_SOURCE, timeRange: { from: '2026-06-01', to: '2026-06-14' } }),
			admin,
			{ now: NOW }
		);
		expect(result.rows).toEqual([{ source: 'r827-edge', contacts: 2 }]);
		expect(result.compare!.rows).toEqual([{ contacts: { previous: 1, change: 100 } }]);
	});

	it('All time and no range have no earlier period', () => {
		expect(comparisonWindows({ preset: 'all' }, NOW)).toBeNull();
		expect(comparisonWindows(undefined, NOW)).toBeNull();
	});
});

describe('change', () => {
	it('counts in percent, rates in points, never a divide-by-zero', () => {
		expect(changeBetween(50, 40, 'percent')).toBe(25);
		expect(changeBetween(30, 40, 'percent')).toBe(-25);
		expect(changeBetween(23, 20, 'points')).toBe(3);
		expect(changeBetween(0.4, 1.25, 'points')).toBe(-0.85);
		expect(changeBetween(5, 0, 'percent')).toBe('new');
		expect(changeBetween(0, 0, 'percent')).toBe(0);
		expect(changeBetween(5, null, 'percent')).toBe('no_data');
		expect(changeBetween(null, 20, 'points')).toBeNull();
		expect(changeText(12.5, 'percent')).toBe('+12.5%');
		expect(changeText(-3, 'points')).toBe('-3 pts');
		expect(changeText('new', 'percent')).toBe('New');
		expect(changeText('no_data', 'points')).toBe('No earlier data');
		expect(changeText('partial', 'percent')).toBe('Partial');
		expect(changeText(null, 'percent')).toBe('n/a');
	});

	it('marks which direction is good, in words', () => {
		expect(betterDirection('opens')).toBe('up');
		expect(betterDirection('bounce_rate')).toBe('down');
		expect(betterDirection('hours_30d')).toBeNull();
		expect(betterDirection('zoho_ar')).toBe('down');
		expect(changeSentence({ format: 'pct', better: 'down', unit: 'points' }, { previous: 20, change: 3 })).toBe(
			'Up 3 pts from 20% the period before (worse)'
		);
		expect(changeSentence({ format: 'count', better: 'up', unit: 'percent' }, { previous: 40, change: 25 })).toBe(
			'Up 25% from 40 the period before (better)'
		);
		expect(changeSentence({ format: 'count', better: 'up', unit: 'percent' }, { previous: 0, change: 'new' })).toBe('None in the earlier period');
	});
});

describe('spec', () => {
	it('compare needs a range other than All time, and no segments', () => {
		expect(parseReportSpec(BY_SOURCE).compare).toBe('previous');
		expect(parseReportSpec(parseReportSpec(BY_SOURCE))).toEqual(parseReportSpec(BY_SOURCE));
		expect(() => parseReportSpec({ ...BY_SOURCE, timeRange: { preset: 'all' } })).toThrow(COMPARE_RANGE_ERROR);
		expect(() => parseReportSpec({ ...BY_SOURCE, timeRange: undefined })).toThrow(COMPARE_RANGE_ERROR);
		expect(() => parseReportSpec({ entity: 'segments', columns: ['name'], timeRange: { preset: '30d' }, compare: 'previous' })).toThrow(
			COMPARE_SEGMENTS_ERROR
		);
		expect(() => parseReportSpec({ ...BY_SOURCE, compare: 'last-year' })).toThrow(/Unknown compare/);
		expect('compare' in parseReportSpec({ ...BY_SOURCE, compare: 'off' })).toBe(false);
	});

	it('a saved spec without the setting parses and runs as before', async () => {
		const stored = JSON.parse(JSON.stringify({ entity: 'contacts', columns: ['contacts'], groupBy: 'source', timeRange: { preset: '30d' } }));
		const spec = parseReportSpec(stored);
		expect(Object.keys(spec)).not.toContain('compare');
		const result = await runReport(db, spec, admin, { now: NOW });
		expect(result.compare).toBeUndefined();
	});

	it('question is optional plain text up to the limit', () => {
		expect(parseReportSpec({ ...BY_SOURCE, question: '  Where do   people come from? ' }).question).toBe('Where do people come from?');
		expect(() => parseReportSpec({ ...BY_SOURCE, question: 'x'.repeat(QUESTION_MAX + 1) })).toThrow(/longer/);
		expect('question' in parseReportSpec({ ...BY_SOURCE, question: '  ' })).toBe(false);
	});

	it('the readback says it compares', () => {
		expect(readback(parseReportSpec(BY_SOURCE))).toContain('compared with the previous period');
	});

	it('Describe it knows "compared to last month" and validates the reply', () => {
		expect(NL_INSTRUCTIONS).toContain('compared to last month');
		expect(reportCatalog({ role: 'member' }).compare).toEqual(['previous']);
		const reply = { entity: 'contacts', columns: ['contacts'], groupBy: 'source', timeRange: { preset: '30d' }, compare: 'previous' };
		expect(validateForViewer(reply, member).compare).toBe('previous');
		expect(() => validateForViewer({ ...reply, timeRange: { preset: 'all' } }, member)).toThrow(COMPARE_RANGE_ERROR);
	});
});

describe('engine', () => {
	it('grouped tables match rows by key; groups in one period only still appear', async () => {
		for (let i = 0; i < 3; i++) await contact('r827-webinar', '2026-06-01 10:00:00');
		for (let i = 0; i < 2; i++) await contact('r827-webinar', '2026-05-01 10:00:00');
		await contact('r827-csv', '2026-06-02 10:00:00');
		for (let i = 0; i < 2; i++) await contact('r827-ads', '2026-05-02 10:00:00');
		await contact('r827-old', '2026-01-01 10:00:00');

		const result = await runReport(db, parseReportSpec(BY_SOURCE), admin, { now: NOW });
		expect(result.rows).toEqual([
			{ source: 'r827-webinar', contacts: 3 },
			{ source: 'r827-csv', contacts: 1 }
		]);
		const cmp = result.compare!;
		expect(cmp.mode).toBe('keyed');
		expect(cmp.previous).toEqual(comparisonWindows({ preset: '30d' }, NOW)!.previous);
		expect(cmp.rows).toEqual([{ contacts: { previous: 2, change: 50 } }, { contacts: { previous: 0, change: 'new' } }]);
		expect(cmp.onlyPrevious).toEqual([{ label: 'r827-ads', current: { contacts: 0 }, cells: { contacts: { previous: 2, change: -100 } }, fields: {} }]);
	});

	it('weeks are matched by position from each window’s start', async () => {
		await contact('r827-w', '2026-06-02 10:00:00');
		await contact('r827-w', '2026-06-03 10:00:00');
		await contact('r827-w', '2026-06-09 10:00:00');
		await contact('r827-w', '2026-05-19 10:00:00');
		await contact('r827-w', '2026-05-26 10:00:00');
		const spec = parseReportSpec({
			...BY_SOURCE,
			groupBy: 'week',
			sort: { key: 'week', dir: 'asc' },
			timeRange: { from: '2026-06-01', to: '2026-06-14' },
			chart: 'line'
		});
		const result = await runReport(db, spec, admin, { now: NOW });
		expect(result.rows).toEqual([
			{ week: '2026-06-01', contacts: 2 },
			{ week: '2026-06-08', contacts: 1 }
		]);
		expect(result.compare!.mode).toBe('position');
		expect(result.compare!.align).toBe('weeks');
		expect(result.compare!.rows).toEqual([{ contacts: { previous: 1, change: 100 } }, { contacts: { previous: 1, change: 0 } }]);
	});

	it('a week not whole in either window is partial and gets no change', async () => {
		await contact('r827-p', '2026-06-09 10:00:00'); // this period, week of 8 June (whole)
		await contact('r827-p', '2026-05-12 10:00:00'); // previous period, week of 11 May (whole), 4 weeks earlier
		await contact('r827-p', '2026-06-15 09:00:00'); // this week, still in progress
		const spec = parseReportSpec({ ...BY_SOURCE, groupBy: 'week', sort: { key: 'week', dir: 'asc' }, chart: 'line' });
		const result = await runReport(db, spec, admin, { now: NOW });
		expect(result.rows).toEqual([
			{ week: '2026-06-08', contacts: 1 },
			{ week: '2026-06-15', contacts: 1 }
		]);
		expect(result.compare!.rows).toEqual([{ contacts: { previous: 1, change: 0 } }, { contacts: { previous: 0, change: 'partial' } }]);
	});

	it('a previous period that ran in full and found nobody is a real 0, not missing data', async () => {
		await contact('r827-new', '2026-06-01 10:00:00');
		const result = await runReport(db, parseReportSpec(BY_SOURCE), admin, { now: NOW });
		expect(result.compare!.rows).toEqual([{ contacts: { previous: 0, change: 'new' } }]);
	});

	it('a compared contacts count takes everyone who joined, in both periods, and says so', async () => {
		await contact('r827-j', '2026-06-01 10:00:00');
		await contact('r827-j', '2026-06-02 10:00:00', { subscribed: 0 });
		await contact('r827-j', '2026-05-02 10:00:00', { archived: true });
		const compared = await runReport(db, parseReportSpec(BY_SOURCE), admin, { now: NOW });
		expect(compared.rows).toEqual([{ source: 'r827-j', contacts: 2 }]);
		expect(compared.compare!.rows).toEqual([{ contacts: { previous: 1, change: 100 } }]);
		expect(compared.compare!.notes).toEqual([CONTACTS_COMPARE_NOTE]);
		// Without comparison the report keeps today's active audience, as before.
		const plain = { ...BY_SOURCE, timeRange: { from: '2026-06-01', to: '2026-06-14' } } as Record<string, unknown>;
		delete plain.compare;
		expect((await runReport(db, parseReportSpec(plain), admin, { now: NOW })).rows).toEqual([{ source: 'r827-j', contacts: 1 }]);
	});

	it('a contacts count split by where people stand today is not compared', async () => {
		await contact('r827-t', '2026-06-01 10:00:00');
		const byTier = await runReport(db, parseReportSpec({ ...BY_SOURCE, groupBy: 'engagement_tier', sort: { key: 'contacts', dir: 'desc' } }), admin, { now: NOW });
		expect(byTier.compare!.metrics).toEqual([]);
		expect(byTier.compare!.notComparable).toEqual([{ key: 'contacts', label: 'Contacts', reason: PRESENT_DAY_GROUP_REASON }]);
		expect(byTier.compare!.nothing).toBe(true);
		for (const extra of [
			{ groupBy: 'field:plan' },
			{ thresholds: { minSent: 1 } },
			{ filters: { match: 'all', rules: [{ field: 'tag', op: 'is', value: 'vip' }] } }
		]) {
			const windows = comparisonWindows({ preset: '30d' }, NOW)!;
			expect(compareOverrides(parseReportSpec({ ...BY_SOURCE, ...extra, sort: undefined }), windows, NOW).contacts, JSON.stringify(extra)).toBeTruthy();
		}
		// Source and a fixed created date are set when someone joins.
		const w30 = comparisonWindows({ preset: '30d' }, NOW)!;
		const ok = parseReportSpec({
			...BY_SOURCE,
			filters: { match: 'all', rules: [{ field: 'source', op: 'contains', value: 'x' }, { field: 'created', op: 'after', value: '2020-01-01' }] }
		});
		expect(compareOverrides(ok, w30, NOW)).toEqual({});
		// Subscription is today's state; "created within N days" is counted back from today.
		const subscribed = parseReportSpec({ ...BY_SOURCE, filters: { match: 'all', rules: [{ field: 'subscribed', op: 'yes' }] } });
		expect(compareOverrides(subscribed, w30, NOW).contacts).toBe(PRESENT_DAY_FILTER_REASON);
		const within = parseReportSpec({ ...BY_SOURCE, filters: { match: 'all', rules: [{ field: 'created', op: 'within', value: '30' }] } });
		expect(compareOverrides(within, w30, NOW).contacts).toBe(RELATIVE_FILTER_REASON);
		// Campaigns, companies and site pages filtered by contacts read them as they are today.
		const rule = { match: 'all', rules: [{ field: 'source', op: 'contains', value: 'x' }] };
		for (const [entity, columns] of [
			['campaigns', ['recipients']],
			['site_pages', ['views']],
			['companies', ['name']]
		] as const) {
			const spec = parseReportSpec({ entity, filters: rule, columns: [...columns], timeRange: { preset: '30d' } });
			expect(compareOverrides(spec, w30, NOW)[columns[0]], entity).toBe(PRESENT_DAY_FILTER_REASON);
		}
		const sentWithin = parseReportSpec({
			entity: 'campaigns',
			columns: ['recipients'],
			entityFilters: [{ field: 'sent_at', op: 'within', value: '30' }],
			timeRange: { preset: '30d' }
		});
		expect(compareOverrides(sentWithin, w30, NOW).recipients).toBe(RELATIVE_FILTER_REASON);
	});

	it('compare on keeps today\'s audience when nothing about the people is compared', async () => {
		const range = { from: '2026-06-01', to: '2026-06-14' };
		const id = await contact('r827-g', '2026-06-01 10:00:00');
		await contact('r827-g', '2026-06-02 10:00:00', { subscribed: 0 });
		const tag = await db.prepare(`INSERT INTO lists (name, kind) VALUES ('r827 vip', 'tag') RETURNING id`).first<{ id: number }>();
		await db.prepare(`INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)`).bind(tag!.id, id).run();
		try {
			const spec = { ...BY_SOURCE, groupBy: 'tag', sort: undefined, timeRange: range };
			const off = await runReport(db, parseReportSpec({ ...spec, compare: undefined }), admin, { now: NOW });
			const on = await runReport(db, parseReportSpec(spec), admin, { now: NOW });
			expect(on.rows).toEqual(off.rows);
			expect(on.compare!.notes).toEqual([]);
			expect(widensContacts(parseReportSpec(spec), comparisonWindows(parseReportSpec(spec).timeRange, NOW, {})!, NOW)).toBe(false);
		} finally {
			await db.prepare(`DELETE FROM list_members WHERE list_id = ?`).bind(tag!.id).run();
			await db.prepare(`DELETE FROM lists WHERE id = ?`).bind(tag!.id).run();
		}
	});

	it('the audience panel says saving takes today\'s active contacts when the table counts everyone', async () => {
		await contact('r827-aud', '2026-06-01 10:00:00');
		await contact('r827-aud', '2026-06-02 10:00:00', { subscribed: 0 });
		const wide = await loadAudience(db, parseReportSpec({ ...BY_SOURCE, groupBy: undefined, sort: undefined, columns: ['email'], timeRange: { preset: '30d' } }), admin, null);
		expect(wide!.tableCountsEveryone).toBe(true);
		const plain = await loadAudience(db, parseReportSpec({ ...BY_SOURCE, compare: undefined, groupBy: undefined, sort: undefined, columns: ['email'] }), admin, null);
		expect(plain!.tableCountsEveryone).toBe(false);
		expect(audienceWideNote('3 contacts')).toContain("Saving takes today's active contacts only: 3 contacts.");
	});

	it('the CSV of a list summary carries the notes after a blank row', async () => {
		await contact('r827-cs', '2026-06-01 10:00:00');
		const list = await runReport(db, parseReportSpec({ ...BY_SOURCE, groupBy: undefined, sort: undefined, columns: ['email'] }), admin, { now: NOW });
		const lines = reportCsv(list.columns, list.rows, { compare: list.compare }).replace(CSV_BOM, '').trimEnd().split('\r\n');
		expect(lines[0]).toBe('Email');
		expect(lines.indexOf('')).toBe(2);
		expect(lines).toContain(`"Note: ${CONTACTS_COMPARE_NOTE}."`);
	});

	it('an ungrouped contacts list shows one Contacts line', async () => {
		await contact('r827-l', '2026-06-01 10:00:00');
		const list = await runReport(db, parseReportSpec({ ...BY_SOURCE, groupBy: undefined, sort: undefined, columns: ['email', 'contacts'] }), admin, { now: NOW });
		expect(list.compare!.summary.map((item) => item.key)).toEqual(['__rows']);
		expect(list.compare!.notComparable).toEqual([]);
	});

	it('builder pipeline numbers are not compared, and a stage deletion is not a move', async () => {
		const stage = await db.prepare(`SELECT id FROM pipeline_stages WHERE kind = 'open' ORDER BY position LIMIT 1`).first<{ id: number }>();
		const other = await db.prepare(`SELECT id FROM pipeline_stages WHERE kind = 'open' ORDER BY position LIMIT 1 OFFSET 1`).first<{ id: number }>();
		const id = await contact('r827-card', '2026-01-01 10:00:00');
		await db.prepare(`INSERT INTO pipeline_cards (contact_id, stage_id, position, entered_stage_at) VALUES (?, ?, 0, '2026-06-01 10:00:00')`).bind(id, stage!.id).run();
		const history = (from: number | null, to: number) =>
			db
				.prepare(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, note, created_at) VALUES (?, ?, ?, 'system', 'r827', '2026-06-01 10:00:00')`)
				.bind(id, from, to)
				.run();
		await history(other!.id, stage!.id);
		await history(stage!.id, stage!.id); // a stage deletion moving cards here
		const spec = parseReportSpec({ entity: 'pipeline', columns: ['moves'], groupBy: 'pipeline_stage', timeRange: { from: '2026-06-01', to: '2026-06-14' } });
		const plain = await runReport(db, spec, admin, { now: NOW });
		expect(plain.rows.map((row) => row.moves)).toEqual([1]);
		const compared = await runReport(db, { ...spec, compare: 'previous' }, admin, { now: NOW });
		expect(compared.compare!.metrics).toEqual([]);
		expect(compared.compare!.notComparable).toEqual([{ key: 'moves', label: 'Moves', reason: NOT_WINDOWED.pipelineRows }]);
	});

	it('a numeric custom-field group is matched as the same number in the restricted pass', async () => {
		const id = await contact('r827-n', '2026-05-01 10:00:00');
		await db.prepare(`UPDATE contacts SET meta = '{"n": 5.0}' WHERE id = ?`).bind(id).run();
		const spec = parseReportSpec({ ...BY_SOURCE, groupBy: 'field:n', sort: undefined, timeRange: { from: '2026-04-01', to: '2026-05-31' } });
		const ran = await runReportPass(db, spec, admin, { onlyGroups: [5] });
		expect(ran.rows).toEqual([{ 'field:n': 5, contacts: 1 }]);
		expect(ran.restricted).toBe(true);
	});

	it('Last 90 days still compares site data: the limit allows its one-second edge', async () => {
		for (const spec of [
			builtInSpec(builtInByKey('top-pages')!, resolveParams(builtInByKey('top-pages')!, new URLSearchParams('p_range=90d'), NOW), admin),
			builtInSpec(builtInByKey('traffic-sources')!, resolveParams(builtInByKey('traffic-sources')!, new URLSearchParams('p_range=90d'), NOW), admin),
			parseReportSpec({ ...BY_SOURCE, columns: ['contacts', 'site_visits'], timeRange: { preset: '90d' } })
		]) {
			expect(compareOverrides(spec, comparisonWindows(spec.timeRange, NOW, { groupBy: spec.groupBy ?? null })!, NOW), spec.entity).toEqual({});
		}
		const def = builtInByKey('top-pages')!;
		const ran = await runBuiltIn(db, def, resolveParams(def, new URLSearchParams('p_range=90d'), NOW), admin, NOW);
		expect(ran.compare!.metrics.map((m) => m.key)).toEqual(['views', 'unique_contacts']);
	});

	it('site numbers are not compared when the previous period starts before the 180-day limit', () => {
		expect(SITE_RETENTION_DAYS).toBe(SITE_EVENTS_MAX_AGE_DAYS);
		const top = parseReportSpec({ entity: 'site_pages', columns: ['views', 'unique_contacts'], groupBy: 'path', timeRange: { preset: '12m' } });
		expect(compareOverrides(top, comparisonWindows(top.timeRange, NOW)!, NOW)).toEqual({ views: SITE_RETENTION_REASON, unique_contacts: SITE_RETENTION_REASON });
		const custom = parseReportSpec({ ...top, timeRange: { from: '2026-02-01', to: '2026-06-15' } });
		expect(compareOverrides(custom, comparisonWindows(custom.timeRange, NOW)!, NOW).views).toBe(SITE_RETENTION_REASON);
		const recent = parseReportSpec({ ...top, timeRange: { preset: '30d' } });
		expect(compareOverrides(recent, comparisonWindows(recent.timeRange, NOW)!, NOW)).toEqual({});
		const visits = parseReportSpec({ ...BY_SOURCE, columns: ['contacts', 'site_visits'], timeRange: { preset: '12m' } });
		expect(compareOverrides(visits, comparisonWindows(visits.timeRange, NOW)!, NOW)).toEqual({ site_visits: SITE_RETENTION_REASON });
	});

	it('one whole month compares with the whole month before', async () => {
		expect(comparisonWindows({ from: '2026-04-01 00:00:00', to: '2026-04-30 23:59:59' }, NOW, { groupBy: 'month' })!.previous).toEqual({
			from: '2026-03-01 00:00:00',
			to: '2026-03-31 23:59:59'
		});
		expect(comparisonWindows({ from: '2026-02-01 00:00:00', to: '2026-02-28 23:59:59' }, NOW, { groupBy: 'month' })!.previous).toEqual({
			from: '2026-01-01 00:00:00',
			to: '2026-01-31 23:59:59'
		});
		expect(alignText(comparisonWindows({ from: '2026-04-01 00:00:00', to: '2026-04-30 23:59:59' }, NOW, { groupBy: 'month' })!)).toContain(
			'The periods differ in length (30 and 31 days)'
		);
		// Not starting on the 1st: moved back day for day, no snap to the month's end.
		expect(comparisonWindows({ from: '2026-04-15 00:00:00', to: '2026-04-30 23:59:59' }, NOW, { groupBy: 'month' })!.previous).toEqual({
			from: '2026-03-15 00:00:00',
			to: '2026-03-30 23:59:59'
		});
		// A preset ending on a month's last second doesn't snap either.
		const lastSecond = new Date('2026-04-30T23:59:59.000Z');
		const preset = comparisonWindows({ preset: '30d' }, lastSecond, { groupBy: 'month' })!;
		expect(preset.previous.to).toBe('2026-03-30 23:59:59');
		await contact('r827-m', '2026-04-10 10:00:00');
		await contact('r827-m', '2026-04-11 10:00:00');
		await contact('r827-m', '2026-03-31 10:00:00');
		await contact('r827-m', '2026-02-10 10:00:00');
		await contact('r827-m', '2026-01-05 10:00:00');
		await contact('r827-m', '2026-01-31 10:00:00');
		const month = (from: string, to: string) =>
			runReport(db, parseReportSpec({ ...BY_SOURCE, groupBy: 'month', sort: { key: 'month', dir: 'asc' }, timeRange: { from, to } }), admin, { now: NOW });
		expect((await month('2026-04-01', '2026-04-30')).compare!.rows).toEqual([{ contacts: { previous: 1, change: 100 } }]);
		expect((await month('2026-02-01', '2026-02-28')).compare!.rows).toEqual([{ contacts: { previous: 2, change: -50 } }]);
	});

	it('admin-only metrics stay refused for members, in both periods', async () => {
		const spec = parseReportSpec({
			entity: 'pipeline',
			columns: ['moves', 'pipeline_value'],
			groupBy: 'pipeline_stage',
			timeRange: { preset: '30d' },
			compare: 'previous'
		});
		await expect(runReport(db, spec, member, { now: NOW })).rejects.toThrow(/Admins only/);
		const ok = await runReport(db, spec, admin, { now: NOW });
		expect(ok.compare?.metrics).toEqual([]);
		expect(ok.compare?.notComparable).toEqual([
			{ key: 'moves', label: 'Moves', reason: NOT_WINDOWED.pipelineRows },
			{ key: 'pipeline_value', label: 'Value', reason: NOT_WINDOWED.snapshot }
		]);
	});

	it('a limit smaller than the group count still reads each row’s real previous value', async () => {
		// Now: a 5, b 3, c 2. Before: d 9, e 8, b 4, a 1. With limit 2, "a" ranks out of the
		// previous top 2, so a per-period limit would call it New.
		for (const [source, now, before] of [
			['r827-a', 5, 1],
			['r827-b', 3, 4],
			['r827-c', 2, 0],
			['r827-d', 0, 9],
			['r827-e', 0, 8]
		] as const) {
			for (let i = 0; i < now; i++) await contact(source, '2026-06-01 10:00:00');
			for (let i = 0; i < before; i++) await contact(source, '2026-05-01 10:00:00');
		}
		const result = await runReport(db, parseReportSpec({ ...BY_SOURCE, limit: 2 }), admin, { now: NOW });
		expect(result.truncated).toBe(true);
		expect(result.rows).toEqual([
			{ source: 'r827-a', contacts: 5 },
			{ source: 'r827-b', contacts: 3 }
		]);
		expect(result.compare!.rows).toEqual([{ contacts: { previous: 1, change: 400 } }, { contacts: { previous: 4, change: -25 } }]);
		// This period was cut, so "only in the previous period" would be guesswork.
		expect(result.compare!.onlyPrevious).toEqual([]);
		expect(result.compare!.incomplete).toBe(false);

		// The same through a built-in with a run limit (the API's ?limit=).
		const def = builtInByKey('new-contacts-by-source')!;
		const ran = await runBuiltIn(db, def, resolveParams(def, new URLSearchParams('p_range=30d'), NOW), admin, NOW, { limit: 1 });
		expect(ran.rows).toEqual([{ source: 'r827-a', contacts: 5 }]);
		expect(ran.compare!.rows).toEqual([{ contacts: { previous: 1, change: 400 } }]);
	});

	it('only numbers that belong to the period are compared; the rest say why', async () => {
		await contact('r827-x', '2026-06-01 10:00:00');
		const result = await runReport(
			db,
			parseReportSpec({ ...BY_SOURCE, columns: ['contacts', 'opens', 'open_rate', 'engagement_score', 'site_visits'] }),
			admin,
			{ now: NOW }
		);
		expect(result.compare!.metrics.map((metric) => metric.key)).toEqual(['contacts', 'site_visits']);
		expect(result.compare!.notes).toEqual([CONTACTS_COMPARE_NOTE]);
		expect(result.compare!.notComparable).toEqual([
			{ key: 'opens', label: 'Opens', reason: NOT_WINDOWED.lifetime },
			{ key: 'open_rate', label: 'Open rate', reason: NOT_WINDOWED.lifetimeRate },
			{ key: 'engagement_score', label: 'Engagement score', reason: NOT_WINDOWED.snapshot }
		]);
		expect(Object.keys(result.compare!.rows[0]!)).toEqual(['contacts', 'site_visits']);

		const nothing = await runReport(
			db,
			parseReportSpec({ ...BY_SOURCE, columns: ['opens', 'engagement_score'], sort: { key: 'opens', dir: 'desc' } }),
			admin,
			{ now: NOW }
		);
		expect(nothing.compare!.nothing).toBe(true);
		expect(nothing.compare!.metrics).toEqual([]);
	});

	it('every catalog metric says whether it belongs to the period, with a reason when not', () => {
		for (const metric of REPORT_METRICS) {
			expect(typeof metric.windowed, `${metric.entity}.${metric.key}`).toBe('boolean');
			if (!metric.windowed) expect(metric.notWindowed, `${metric.entity}.${metric.key}`).toBeTruthy();
		}
		const windowed = (entity: string) =>
			REPORT_METRICS.filter((m) => m.entity === entity && m.windowed && m.format !== 'text' && m.format !== 'date').map((m) => m.key);
		expect(windowed('contacts')).toEqual(['contacts', 'site_visits']);
		expect(windowed('companies')).toEqual([]);
		expect(windowed('pipeline')).toEqual([]);
		expect(windowed('site_pages')).toEqual(['views', 'unique_contacts']);
		expect(windowed('segments')).toEqual([]);
	});

	it('campaigns sent in the last 3 days carry the recent-sends note', async () => {
		await db
			.prepare(`INSERT INTO campaigns (subject, body_md, body_html, from_email, status, list_id, sent_at) VALUES ('r827 recent', 'x', 'x', 'a@r827.test', 'sent', NULL, ?)`)
			.bind('2026-06-14 09:00:00')
			.run();
		const spec = parseReportSpec({ entity: 'campaigns', columns: ['subject', 'recipients'], timeRange: { preset: '30d' } });
		const windows = comparisonWindows(spec.timeRange, NOW)!;
		expect(await comparisonNotes(db, { ...spec, timeRange: windows.current }, NOW)).toEqual([RECENT_SENDS_NOTE]);
		expect(await comparisonNotes(db, { ...spec, timeRange: windows.previous }, NOW)).toEqual([]);
	});
});

describe('merge shapes', () => {
	const windows = comparisonWindows({ preset: '30d' }, NOW)!;
	const campaigns = (rows: Record<string, unknown>[], total = rows.length): ComparableResult => ({
		columns: [
			{ key: 'subject', label: 'Subject', format: 'text' },
			{ key: 'recipients', label: 'Sent', format: 'count' },
			{ key: 'open_rate', label: 'Open rate', format: 'pct' },
			{ key: 'engagement_score', label: 'Score', format: 'count' }
		],
		rows,
		total,
		truncated: total > rows.length,
		rowLabel: { one: 'campaign', many: 'campaigns' }
	});

	it('a list of records gets a summary: row count, totals, pooled rates', () => {
		const out = attachComparison(
			campaigns([
				{ subject: 'A', recipients: 100, open_rate: 20, engagement_score: 50 },
				{ subject: 'B', recipients: 300, open_rate: 40, engagement_score: 60 }
			]),
			campaigns([{ subject: 'C', recipients: 100, open_rate: 30, engagement_score: 10 }]),
			{ windows, key: null, chart: 'table', entity: 'campaigns' }
		);
		expect(out.compare.mode).toBe('summary');
		expect(out.compare.rows).toEqual([]);
		const by = Object.fromEntries(out.compare.summary.map((item) => [item.key, item]));
		expect(by.__rows).toMatchObject({ label: 'Campaigns', current: 2, previous: 1, change: 100 });
		expect(by.recipients).toMatchObject({ current: 400, previous: 100, change: 300 });
		expect(by.open_rate).toMatchObject({ current: 35, previous: 30, change: 5, unit: 'points' });
		expect(by.engagement_score).toBeUndefined();
		// The report's own rows are untouched.
		expect(out.rows).toHaveLength(2);
		expect(out.columns).toHaveLength(4);
	});

	it('rates in a grouped table change in points', () => {
		const make = (rate: number | null): ComparableResult => ({
			columns: [
				{ key: 'source', label: 'Source', format: 'text' },
				{ key: 'open_rate', label: 'Open rate', format: 'pct' }
			],
			rows: [{ source: 'x', open_rate: rate }],
			total: 1,
			truncated: false
		});
		expect(attachComparison(make(23), make(20), { windows, key: 'source', chart: 'bar', entity: 'campaigns' }).compare.rows[0]).toEqual({
			open_rate: { previous: 20, change: 3 }
		});
		expect(attachComparison(make(23), make(null), { windows, key: 'source', chart: 'bar', entity: 'campaigns' }).compare.rows[0]).toEqual({
			open_rate: { previous: null, change: 'no_data' }
		});
	});

	it('pooled rates come from summed opens over summed sent when both are columns', () => {
		const cols = [
			{ key: 'subject', label: 'Subject', format: 'text' as const },
			{ key: 'recipients', label: 'Sent', format: 'count' as const },
			{ key: 'opens', label: 'Opens', format: 'count' as const },
			{ key: 'open_rate', label: 'Open rate', format: 'pct' as const }
		];
		const make = (rows: Record<string, unknown>[]): ComparableResult => ({ columns: cols, rows, total: rows.length, truncated: false });
		// Rounded per-row rates (33.3 and 66.7) would pool to 50.0 too, but 1 of 3 and 2 of 3 sum to exactly 3 of 6.
		const out = attachComparison(
			make([
				{ subject: 'A', recipients: 3, opens: 1, open_rate: 33.3 },
				{ subject: 'B', recipients: 3, opens: 2, open_rate: 66.7 }
			]),
			make([{ subject: 'C', recipients: 7, opens: 1, open_rate: 14.3 }]),
			{ windows, key: null, chart: 'table', entity: 'campaigns' }
		);
		expect(out.compare.summary.find((item) => item.key === 'open_rate')).toMatchObject({ current: 50, previous: 14.3, change: 35.7 });
	});

	it('a cut list compares its count only; a stage-wide count is never summed', () => {
		const cut = attachComparison(campaigns([{ subject: 'A', recipients: 1, open_rate: 1, engagement_score: 1 }], 5), campaigns([]), {
			windows,
			key: null,
			chart: 'table',
			entity: 'campaigns'
		});
		expect(cut.compare.summary.map((item) => item.key)).toEqual(['__rows']);
		const pipe = (rows: Record<string, unknown>[]): ComparableResult => ({
			columns: [
				{ key: 'pipeline_stage', label: 'Stage', format: 'text' },
				// A built-in's own stage-wide count that belongs to the period.
				{ key: 'moves', label: 'Moves', format: 'count', windowed: true }
			],
			rows,
			total: rows.length,
			truncated: false
		});
		const list = attachComparison(pipe([{ pipeline_stage: 'Lead', moves: 5 }, { pipeline_stage: 'Lead', moves: 5 }]), pipe([]), {
			windows,
			key: null,
			chart: 'table',
			entity: 'pipeline'
		});
		expect(list.compare.summary).toEqual([]);
		expect(list.compare.notComparable).toEqual([{ key: 'moves', label: 'Moves', reason: NOT_SUMMABLE }]);
	});

	it('a summary-number chart with no grouping compares as a list, never first row to first row', () => {
		const out = attachComparison(campaigns([{ subject: 'A', recipients: 10, open_rate: 10, engagement_score: 1 }]), campaigns([{ subject: 'B', recipients: 5, open_rate: 20, engagement_score: 1 }]), {
			windows,
			key: null,
			chart: 'stat',
			entity: 'campaigns'
		});
		expect(out.compare.mode).toBe('summary');
		expect(out.compare.rows).toEqual([]);
	});

	it('a group missing from a previous result that was cut is unknown, never 0 or New', () => {
		const make = (rows: Record<string, unknown>[], truncated: boolean): ComparableResult => ({
			columns: [
				{ key: 'source', label: 'Source', format: 'text' },
				{ key: 'contacts', label: 'Contacts', format: 'count' }
			],
			rows,
			total: rows.length + (truncated ? 10 : 0),
			truncated
		});
		const out = attachComparison(make([{ source: 'a', contacts: 5 }], false), make([{ source: 'b', contacts: 9 }], true), {
			windows,
			key: 'source',
			chart: 'table',
			entity: 'contacts'
		});
		expect(out.compare.rows).toEqual([{ contacts: { previous: null, change: null } }]);
		expect(out.compare.incomplete).toBe(true);
		expect(out.compare.onlyPrevious).toEqual([]);
		expect(reportCsv(out.columns, out.rows, { compare: out.compare }).replace(CSV_BOM, '').split('\r\n')[1]).toBe('a,5,,n/a');
	});

	it('pooled rates keep the rows’ precision; a rate without its counts says why', () => {
		const cols = [
			{ key: 'subject', label: 'Subject', format: 'text' as const },
			{ key: 'recipients', label: 'Sent', format: 'count' as const },
			{ key: 'bounce_rate', label: 'Bounce rate', format: 'pct' as const },
			{ key: 'ctor', label: 'CTOR', format: 'pct' as const }
		];
		const make = (rate: number): ComparableResult => ({ columns: cols, rows: [{ subject: 'A', recipients: 1000, bounce_rate: rate, ctor: 10 }], total: 1, truncated: false });
		const out = attachComparison(make(0.36), make(0.44), { windows, key: null, chart: 'table', entity: 'campaigns' });
		expect(out.compare.summary.find((item) => item.key === 'bounce_rate')).toMatchObject({ current: 0.36, previous: 0.44, change: -0.08 });
		expect(out.compare.notComparable).toEqual([{ key: 'ctor', label: 'CTOR', reason: NOT_POOLABLE }]);
	});

	it('a number group and a text group with the same digits stay apart', () => {
		const make = (rows: Record<string, unknown>[]): ComparableResult => ({
			columns: [
				{ key: 'field:n', label: 'n', format: 'text' },
				{ key: 'contacts', label: 'Contacts', format: 'count', windowed: true }
			],
			rows,
			total: rows.length,
			truncated: false
		});
		const out = attachComparison(make([{ 'field:n': 5, contacts: 3 }, { 'field:n': '5', contacts: 1 }]), make([{ 'field:n': '5', contacts: 2 }]), {
			windows,
			key: 'field:n',
			chart: 'table',
			entity: 'contacts'
		});
		expect(out.compare.rows).toEqual([{ contacts: { previous: 0, change: 'new' } }, { contacts: { previous: 2, change: -50 } }]);
	});

	it('cutting rows for the API marks the comparison partial', () => {
		const make = (rows: Record<string, unknown>[]): ComparableResult => ({
			columns: [
				{ key: 'source', label: 'Source', format: 'text' },
				{ key: 'contacts', label: 'Contacts', format: 'count' }
			],
			rows,
			total: rows.length,
			truncated: false
		});
		const out = attachComparison(make([{ source: 'a', contacts: 1 }, { source: 'b', contacts: 2 }]), make([]), { windows, key: 'source', chart: 'table', entity: 'contacts' });
		expect(out.compare.partial).toBe(false);
		const capped = capRows(out as never, 1);
		expect(capped.compare!.partial).toBe(true);
		expect(capped.compare!.rows).toHaveLength(1);
	});
});

describe('CSV', () => {
	it('adds previous and change columns, words for new, and the groups only before', async () => {
		await contact('r827-webinar', '2026-06-01 10:00:00');
		await contact('r827-webinar', '2026-05-01 10:00:00');
		await contact('r827-csv', '2026-06-02 10:00:00');
		await contact('r827-ads', '2026-05-02 10:00:00');
		const result = await runReport(db, parseReportSpec({ ...BY_SOURCE, sort: { key: 'source', dir: 'desc' } }), admin, { now: NOW });
		const lines = reportCsv(result.columns, result.rows, { compare: result.compare }).replace(CSV_BOM, '').trimEnd().split('\r\n');
		expect(lines).toEqual([
			'Source,Contacts,"Contacts, previous period","Contacts, change (%)"',
			'r827-webinar,1,1,0',
			'r827-csv,1,0,new',
			'r827-ads,0,1,-100',
			// A blank row, then the comparison's explanation as one-cell rows.
			'',
			'Compared with the 30 days before: 16 Apr to 16 May 2026. This period: 16 May to 15 Jun 2026.',
			`"Note: ${CONTACTS_COMPARE_NOTE}."` // quoted: the note has commas
		]);
		expect(reportCsv(result.columns, result.rows).split('\r\n')[0]).toBe(`${CSV_BOM}Source,Contacts`);

		const mixed = await runReport(db, parseReportSpec({ ...BY_SOURCE, columns: ['contacts', 'opens'], sort: { key: 'source', dir: 'desc' } }), admin, { now: NOW });
		const [head, first] = reportCsv(mixed.columns, mixed.rows, { compare: mixed.compare }).replace(CSV_BOM, '').split('\r\n');
		expect(head).toBe('Source,Contacts,Opens,"Contacts, previous period","Contacts, change (%)","Opens, change"');
		expect(first).toBe(`r827-webinar,1,0,1,0,${CSV_NOT_COMPARABLE}`);
	});

	it('a rate gets (%) for the previous value and (pts) for the change; a summary adds no columns', () => {
		const windows = comparisonWindows({ preset: '30d' }, NOW)!;
		const base: ComparableResult = {
			columns: [
				{ key: 'source', label: 'Source', format: 'text' },
				{ key: 'open_rate', label: 'Open rate', format: 'pct' }
			],
			rows: [{ source: '=x', open_rate: 23 }],
			total: 1,
			truncated: false
		};
		const keyed = attachComparison(base, { ...base, rows: [{ source: '=x', open_rate: 20 }] }, { windows, key: 'source', chart: 'table', entity: 'campaigns' });
		const [header, row] = reportCsv(keyed.columns, keyed.rows, { compare: keyed.compare }).replace(CSV_BOM, '').split('\r\n');
		expect(header).toBe('Source,Open rate (%),"Open rate, previous period (%)","Open rate, change (pts)"');
		expect(row).toBe("'=x,23,20,3"); // the formula guard still applies
		const summary = attachComparison(base, base, { windows, key: null, chart: 'table', entity: 'campaigns' });
		expect(reportCsv(summary.columns, summary.rows, { compare: summary.compare }).replace(CSV_BOM, '').split('\r\n')[0]).toBe('Source,Open rate (%)');
	});
});

describe('built-ins', () => {
	it('every built-in has a short question', () => {
		for (const def of BUILT_IN_REPORTS) {
			expect(def.question.length, def.key).toBeGreaterThan(5);
			expect(def.question.length, def.key).toBeLessThanOrEqual(QUESTION_MAX);
			expect(def.question.endsWith('?'), def.key).toBe(true);
		}
	});

	it('comparison is on by default where it adds meaning, and not offered elsewhere', () => {
		const on = BUILT_IN_REPORTS.filter((def) => def.compare === 'on').map((def) => def.key);
		expect(on.sort()).toEqual(
			[
				'campaign-performance',
				'new-contacts-by-source',
				'new-contacts-by-week',
				'pipeline-movement',
				'top-pages',
				'traffic-sources',
				// #833
				'form-results',
				'form-sources',
				'automation-results',
				'automation-dropoff',
				'unsubscribe-reasons',
				// #834
				'win-rate',
				'stage-conversion',
				'lost-reasons',
				'invoiced-paid-by-month',
				// #843
				'email-to-won',
				'wins-by-email',
				'audience-growth',
				// #871
				'revenue-by-first-touch',
				'revenue-by-last-touch',
				// #880
				'return-on-spend',
				// #881
				'sales-cycle'
			].sort()
		);
		for (const key of ['best-send-times', 'rate-trend', 'tier-mix', 'most-active-contacts', 'segment-health', 'list-growth']) {
			expect(builtInByKey(key)!.compare, key).toBeUndefined();
			expect(builtInInfo(builtInByKey(key)!, resolveParams(builtInByKey(key)!)).compare).toBeNull();
		}
	});

	it('p_compare turns it off; only a non-default choice is in the link', () => {
		const def = builtInByKey('new-contacts-by-source')!;
		const params = resolveParams(def, new URLSearchParams('p_range=30d'), NOW);
		expect(compareOn(def, params)).toBe(true);
		expect(paramQuery(def, params)).toBe('p_range=30d');
		const off = resolveParams(def, new URLSearchParams('p_range=30d&p_compare=off'), NOW);
		expect(compareOn(def, off)).toBe(false);
		expect(paramQuery(def, off)).toBe('p_range=30d&p_compare=off');
	});

	it('runs both windows: keyed by source, pipeline movement by stage, All time says why not', async () => {
		await contact('r827-webinar', '2026-06-01 10:00:00');
		const source = builtInByKey('new-contacts-by-source')!;
		const result = await runBuiltIn(db, source, resolveParams(source, new URLSearchParams('p_range=30d'), NOW), admin, NOW);
		expect(result.compare?.mode).toBe('keyed');
		expect(result.compare?.current).toEqual(comparisonWindows({ preset: '30d' }, NOW)!.current);

		const movement = builtInByKey('pipeline-movement')!;
		const moved = await runBuiltIn(db, movement, resolveParams(movement, null, NOW), admin, NOW);
		expect(moved.compare).toMatchObject({ mode: 'keyed', key: 'stage' });

		const all = await runBuiltIn(db, source, resolveParams(source, new URLSearchParams('p_range=all'), NOW), admin, NOW);
		expect(all.compare).toBeUndefined();
		expect(all.compareUnavailable).toBe(NO_EARLIER_PERIOD);

		const off = await runBuiltIn(db, source, resolveParams(source, new URLSearchParams('p_range=30d&p_compare=off'), NOW), admin, NOW);
		expect(off.compare).toBeUndefined();

		// true works like previous; a built-in without comparison says why instead of ignoring it.
		expect(compareOn(source, resolveParams(source, new URLSearchParams('p_range=30d&p_compare=true'), NOW))).toBe(true);
		const byStage = builtInByKey('pipeline-by-stage')!;
		const asked = await runBuiltIn(db, byStage, resolveParams(byStage, new URLSearchParams('p_compare=true'), NOW), admin, NOW);
		expect(asked.compare).toBeUndefined();
		expect(asked.compareUnavailable).toBe(COMPARE_NOT_OFFERED);
		const plain = await runBuiltIn(db, byStage, resolveParams(byStage, null, NOW), admin, NOW);
		expect(plain.compareUnavailable).toBeUndefined();
	});

	it('new contacts count every contact that still exists, unsubscribed and archived included', async () => {
		await contact('r827-all', '2026-06-01 10:00:00');
		await contact('r827-all', '2026-06-01 10:00:00', { subscribed: 0 });
		await contact('r827-all', '2026-06-01 10:00:00', { archived: true });
		await contact('r827-all', '2026-05-01 10:00:00', { subscribed: 0 });
		const def = builtInByKey('new-contacts-by-source')!;
		const result = await runBuiltIn(db, def, resolveParams(def, new URLSearchParams('p_range=30d'), NOW), admin, NOW);
		const index = result.rows.findIndex((row) => row.source === 'r827-all');
		expect(result.rows[index]).toEqual({ source: 'r827-all', contacts: 3 });
		expect(result.compare!.rows[index]).toEqual({ contacts: { previous: 1, change: 200 } });
		expect(isDuplicable(def, resolveParams(def))).toBe(false);
		expect(isDuplicable(builtInByKey('new-contacts-by-week')!, {})).toBe(false);
	});

	it('pipeline movement: rows keyed by stage id, fewer lost moves is better, value not compared', async () => {
		const lost = await db.prepare(`SELECT id, name FROM pipeline_stages WHERE kind = 'lost' ORDER BY position LIMIT 1`).first<{ id: number; name: string }>();
		const id = await contact('r827-pipe', '2026-01-01 10:00:00');
		const move = (at: string) =>
			db
				.prepare(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, note, created_at) VALUES (?, NULL, ?, 'user', 'r827', ?)`)
				.bind(id, lost!.id, at)
				.run();
		await move('2026-06-01 10:00:00');
		await move('2026-06-02 10:00:00');
		await move('2026-05-01 10:00:00');
		const def = builtInByKey('pipeline-movement')!;
		const result = await runBuiltIn(db, def, resolveParams(def, null, NOW), admin, NOW);
		const index = result.rows.findIndex((row) => row.stage === lost!.name);
		expect(result.rowKeys?.[index]).toBe(String(lost!.id));
		expect(result.compare!.rows[index]!.moves).toEqual({ previous: 1, change: 100, better: 'down' });
		expect(changeSentence(result.compare!.metrics.find((m) => m.key === 'moves')!, result.compare!.rows[index]!.moves!)).toContain('(worse)');
		expect(result.compare!.metrics.map((m) => m.key)).toEqual(['moves', 'contacts']);
		expect(result.compare!.notComparable.map((m) => m.key)).toEqual(['value']);

		// A stage with moves only before is listed with its kind filled in.
		const open = await db.prepare(`SELECT id, name FROM pipeline_stages WHERE kind = 'open' ORDER BY position LIMIT 1`).first<{ id: number; name: string }>();
		await db
			.prepare(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, note, created_at) VALUES (?, NULL, ?, 'user', 'r827', '2026-05-02 10:00:00')`)
			.bind(id, open!.id)
			.run();
		const again = await runBuiltIn(db, def, resolveParams(def, null, NOW), admin, NOW);
		expect(again.compare!.onlyPrevious).toEqual([
			expect.objectContaining({ label: open!.name, fields: { kind: 'open' } })
		]);
		const csv = reportCsv(again.columns, again.rows, { compare: again.compare }).replace(CSV_BOM, '').trimEnd().split('\r\n');
		expect(csv.some((line) => line.startsWith(`${open!.name},open,0,0`))).toBe(true);
		expect(csv).toContain(`"Not compared: Value: The cards’ value today, not their value when they moved, so it is not compared."`);
	});
});

describe('API', () => {
	async function makeKey(): Promise<string> {
		const k = await generateApiKey();
		await db
			.prepare(`INSERT INTO api_keys (label, token_hash, token_prefix, token_last4, scope) VALUES (?, ?, ?, ?, 'read')`)
			.bind('r827', k.tokenHash, k.prefix, k.last4)
			.run();
		return k.token;
	}

	function ev(path: string, token: string, opts: { params?: Record<string, string>; body?: unknown } = {}) {
		const url = new URL(`https://app.test${path}`);
		const init: RequestInit = { headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } };
		if (opts.body !== undefined) {
			init.method = 'POST';
			init.body = JSON.stringify(opts.body);
		}
		return { request: new Request(url, init), platform: { env }, url, params: opts.params ?? {} } as any;
	}

	it('run endpoints take compare and return previous + change', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(NOW);
		await contact('r827-webinar', '2026-06-01 10:00:00');
		await contact('r827-webinar', '2026-05-01 10:00:00');
		const key = await makeKey();

		const ran = await runSpecPOST(ev('/api/v1/reports/run', key, { body: BY_SOURCE }));
		expect(ran.status).toBe(200);
		const data = (await ran.json<any>()).data;
		expect(data.rows).toEqual([{ source: 'r827-webinar', contacts: 1 }]);
		expect(data.compare).toMatchObject({ mode: 'keyed', key: 'source', only_previous: [], partial: false });
		expect(data.compare.rows).toEqual([{ contacts: { previous: 1, change: 0 } }]);
		expect(data.compare.previous).toEqual(comparisonWindows({ preset: '30d' }, NOW)!.previous);

		const bad = await runSpecPOST(ev('/api/v1/reports/run', key, { body: { ...BY_SOURCE, timeRange: { preset: 'all' } } }));
		expect(bad.status).toBe(400);

		const plain = { ...BY_SOURCE } as Record<string, unknown>;
		delete plain.compare;
		const saved = await createReport(db, { name: 'r827 saved', spec: plain }, admin);
		const savedEv = (q: string) => ev(`/api/v1/reports/${saved.id}/run${q}`, key, { params: { ref: String(saved.id) } });
		expect((await (await runRefGET(savedEv(''))).json<any>()).data.compare).toBeNull();
		expect((await (await runRefGET(savedEv('?compare=previous'))).json<any>()).data.compare.mode).toBe('keyed');

		const builtin = await runRefGET(ev('/api/v1/reports/builtin:top-pages/run?p_compare=off', key, { params: { ref: 'builtin:top-pages' } }));
		expect((await builtin.json<any>()).data.compare).toBeNull();
		const on = await runRefGET(ev('/api/v1/reports/builtin:top-pages/run?compare=true', key, { params: { ref: 'builtin:top-pages' } }));
		expect((await on.json<any>()).data.compare).toMatchObject({ mode: 'keyed', not_comparable: [] });
		const none = await runRefGET(ev('/api/v1/reports/builtin:pipeline-by-stage/run?compare=true', key, { params: { ref: 'builtin:pipeline-by-stage' } }));
		const noneData = (await none.json<any>()).data;
		expect(noneData.compare).toBeNull();
		expect(noneData.compare_unavailable).toBe(COMPARE_NOT_OFFERED);
	});
});
