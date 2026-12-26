// #895: custom report dates are whole days in Settings → Timezone in every built-in and saved report
// (page, CSV, API, assistant); rows by UTC week or month keep UTC days and say so; saved links keep
// working; Return on spend, Revenue by first touch and Win rate agree; Stuck deals' usual days count
// archived contacts' past deals; the Contacts Growth chart counts unsubscribes like its tile.
// One fixed clock: Date is faked to NOW and NOW is passed everywhere.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { env } from 'cloudflare:test';
import {
	builtInByKey,
	builtInInfo,
	LOCAL_DAYS_PARAM,
	localDaysOn,
	paramQuery,
	resolveParams,
	resolveParamsIn,
	runBuiltIn
} from '../src/lib/server/reports/builtins';
import { runReport } from '../src/lib/server/reports/engine';
import { resultData } from '../src/lib/server/reports/api';
import { customDatesFor, localDayRange, UTC_BUCKETS_NOTE } from '../src/lib/server/reports/local-days';
import { automationResults, middayDays, wholeDays } from '../src/lib/server/reports/activity';
import { BUILT_IN_REPORTS } from '../src/lib/server/reports/builtins';
import { builtInCsvResponse, loadBuilder } from '../src/lib/server/reports/page';
import { runReportRef } from '../src/lib/server/reports/access';
import { audienceAction, loadAudience } from '../src/lib/server/reports/audience';
import { reportTools } from '../src/lib/server/ai/tools/reports';
import { stageStays } from '../src/lib/server/reports/sales-cycle';
import { loadContactsOverview } from '../src/lib/server/contacts-overview';
import { parseContactsFilter } from '../src/lib/server/contacts-query';
import { localDayOf, localMidnightMs } from '../src/lib/contacts-overview';
import { parseReportSpec } from '../src/lib/report-spec';
import { CSV_BOM, reportCsv } from '../src/lib/report-view';
import { DEFAULT_TIMEZONE, setSettings } from '../src/lib/server/settings';
import builderSource from '../src/lib/components/ReportBuilder.svelte?raw';

const db = (env as { DB: D1Database }).DB;
const PREFIX = 'ld895-';
const NOW = new Date('2026-06-15T19:00:00Z');
const HOUR = 3_600_000;
const DAY = 86_400_000;
const admin = { role: 'admin' as const };
const LA = 'America/Los_Angeles';
const AUCKLAND = 'Pacific/Auckland';
const RANGE = 'p_range=custom&p_from=2026-03-01&p_to=2026-06-14&p_compare=off';

function sql(ms: number): string {
	return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

/** `hours` after local midnight on `day` in `zone`, as a stored time (negative = the evening before). */
function localAt(day: string, hours: number, zone: string): string {
	return sql(localMidnightMs(day, zone) + hours * HOUR);
}

async function run(statement: string, ...binds: unknown[]) {
	await db.prepare(statement).bind(...binds).run();
}

async function id(statement: string, ...binds: unknown[]): Promise<number> {
	return (await db.prepare(statement).bind(...binds).first<{ id: number }>())!.id;
}

async function cleanup() {
	// Child rows before contacts.
	await db.batch([
		db.prepare('DELETE FROM zoho_payments'),
		db.prepare('DELETE FROM zoho_invoices'),
		db.prepare('DELETE FROM company_zoho_contacts'),
		db.prepare(`DELETE FROM companies WHERE name LIKE '${PREFIX}%'`),
		db.prepare(`DELETE FROM integration_secrets WHERE provider = 'zoho_books'`),
		db.prepare(`DELETE FROM automation_enrollments WHERE automation_id IN (SELECT id FROM automations WHERE name LIKE '${PREFIX}%')`),
		db.prepare(`DELETE FROM automation_restart_daily WHERE automation_id IN (SELECT id FROM automations WHERE name LIKE '${PREFIX}%')`),
		db.prepare(`DELETE FROM automations WHERE name LIKE '${PREFIX}%'`),
		db.prepare(`DELETE FROM list_members WHERE list_id IN (SELECT id FROM lists WHERE name LIKE '${PREFIX}%')`),
		db.prepare(`DELETE FROM lists WHERE name LIKE '${PREFIX}%'`),
		db.prepare(`DELETE FROM app_state WHERE key IN ('timezone', 'zoho_books_org')`),
		db.prepare(`DELETE FROM unsubscribes WHERE email LIKE '${PREFIX}%'`),
		db.prepare('DELETE FROM form_submissions'),
		db.prepare('DELETE FROM pipeline_history'),
		db.prepare('DELETE FROM pipeline_cards'),
		db.prepare('DELETE FROM pipeline_stages'),
		db.prepare(`DELETE FROM contacts WHERE email LIKE '${PREFIX}%'`)
	]);
}

let seq = 0;

async function contact(source: string, created: string, opts: { subscribed?: 0 | 1; archived?: boolean } = {}): Promise<number> {
	seq += 1;
	return await id(
		`INSERT INTO contacts (email, source, subscribed, archived_at, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id`,
		`${PREFIX}${seq}@x.example`,
		source,
		opts.subscribed ?? 1,
		opts.archived ? created : null,
		created
	);
}

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	await cleanup();
});

afterEach(() => {
	vi.useRealTimers();
});

afterAll(async () => {
	await cleanup();
});

async function builtIn(key: string, query: string) {
	const def = builtInByKey(key)!;
	expect(def, key).toBeTruthy();
	return await runBuiltIn(db, def, await resolveParamsIn(db, def, new URLSearchParams(query), NOW), admin, NOW);
}

function total(rows: Record<string, unknown>[], key: string): number {
	return rows.reduce((n, row) => n + (Number(row[key]) || 0), 0);
}

/** This test's channel rows only. */
function ours(rows: Record<string, unknown>[]): Record<string, unknown>[] {
	return rows.filter((row) => String(row.channel ?? '').toLowerCase().includes('lt895'));
}

describe('Return on spend, Revenue by first touch and Win rate agree for the same custom range', () => {
	for (const zone of [LA, AUCKLAND]) {
		it(`in ${zone}, with contacts and wins near both local midnights`, async () => {
			await setSettings(db, { timezone: zone });
			const lead = await id(`INSERT INTO pipeline_stages (name, color, position, kind) VALUES ('Lead', 'muted', 0, 'open') RETURNING id`);
			const won = await id(`INSERT INTO pipeline_stages (name, color, position, kind) VALUES ('Won', 'muted', 1, 'won') RETURNING id`);
			const win = async (when: string) => {
				const who = await contact('lt895', sql(NOW.getTime() - 400 * DAY));
				await run(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, NULL, ?, 'user', ?)`, who, lead, sql(Date.parse(`${when.replace(' ', 'T')}Z`) - 40 * DAY));
				await run(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, ?, ?, 'user', ?)`, who, lead, won, when);
				await run(`INSERT INTO pipeline_cards (contact_id, stage_id, value, entered_stage_at) VALUES (?, ?, 100, ?)`, who, won, when);
			};
			// New contacts: 01:00 on the first day and 22:00 on the last day are in; 23:00 the evening before is out.
			await contact('lt895', localAt('2026-03-01', 1, zone));
			await contact('lt895', localAt('2026-06-14', 22, zone));
			await contact('lt895', localAt('2026-03-01', -1, zone));
			// Wins: the same edges, plus 01:00 the day after the last (out).
			await win(localAt('2026-03-01', 1, zone));
			await win(localAt('2026-06-14', 22, zone));
			await win(localAt('2026-03-01', -1, zone));
			await win(localAt('2026-06-15', 1, zone));

			const spend = await builtIn('return-on-spend', RANGE);
			const first = await builtIn('revenue-by-first-touch', RANGE);
			const rate = await builtIn('win-rate', RANGE);
			expect(total(ours(first.rows), 'new_contacts')).toBe(2);
			expect(total(ours(first.rows), 'won_deals')).toBe(2);
			expect(total(ours(spend.rows), 'new_contacts')).toBe(total(ours(first.rows), 'new_contacts'));
			expect(total(ours(spend.rows), 'won_deals')).toBe(total(ours(first.rows), 'won_deals'));
			expect(rate.rows[0]!.won).toBe(2);
			// Each says the time zone it used.
			for (const r of [spend, first, rate]) {
				expect(r.customDates).toMatchObject({ zone, fromDay: '2026-03-01', toDay: '2026-06-14' });
				expect(r.customDates!.note).toContain(zone);
			}
		});
	}
});

describe('saved and new reports', () => {
	const spec = (extra: Record<string, unknown> = {}) =>
		parseReportSpec({
			entity: 'contacts',
			filters: { match: 'all', rules: [{ field: 'source', op: 'contains', value: 'sv895' }] },
			columns: ['contacts'],
			groupBy: 'source',
			timeRange: { from: '2026-06-01', to: '2026-06-14' },
			...extra
		});

	it('read custom dates as local days and say so; presets are unchanged', async () => {
		await setSettings(db, { timezone: LA });
		await contact('sv895', '2026-06-01 03:00:00'); // 31 May, 20:00 in Los Angeles: out
		await contact('sv895', '2026-06-05 10:00:00');
		await contact('sv895', '2026-06-15 03:00:00'); // 14 June, 20:00 in Los Angeles: in
		const result = await runReport(db, spec(), admin, { now: NOW });
		expect(result.rows).toEqual([{ source: 'sv895', contacts: 2 }]);
		expect(result.customDates).toMatchObject({ zone: LA, fromDay: '2026-06-01', toDay: '2026-06-14' });
		expect(result.customDates!.note).toBe(`Custom dates are whole days in ${LA} (Settings, Timezone): 1 June to 14 June 2026.`);
		const preset = await runReport(db, spec({ timeRange: { preset: '30d' } }), admin, { now: NOW });
		expect(preset.customDates).toBeUndefined();
	});

	it('rows by UTC week keep UTC days and say why', async () => {
		await setSettings(db, { timezone: LA });
		await contact('sv895', '2026-06-01 03:00:00');
		await contact('sv895', '2026-06-15 03:00:00');
		const result = await runReport(db, spec({ groupBy: 'week', sort: { key: 'week', dir: 'asc' } }), admin, { now: NOW });
		expect(result.rows).toEqual([{ week: '2026-06-01', contacts: 1 }]);
		expect(result.customDates!.zone).toBe('UTC');
		expect(result.customDates!.note.startsWith(UTC_BUCKETS_NOTE)).toBe(true);
	});

	it('the comparison window is moved back on the local calendar', async () => {
		await setSettings(db, { timezone: LA });
		await contact('sv895', '2026-06-01 03:00:00'); // 31 May local: the previous window
		await contact('sv895', '2026-06-01 08:00:00'); // 1 June local: this window
		await contact('sv895', '2026-05-18 03:00:00'); // 17 May local: before both
		const result = await runReport(db, spec({ compare: 'previous' }), admin, { now: NOW });
		expect(result.rows).toEqual([{ source: 'sv895', contacts: 1 }]);
		expect(result.compare!.rows[0]).toMatchObject({ contacts: { previous: 1 } });
	});

	it('the API, the CSV and the page state the time zone', async () => {
		await setSettings(db, { timezone: AUCKLAND });
		await contact('sv895', '2026-06-05 10:00:00');
		const result = await runReport(db, spec(), admin, { now: NOW });
		const body = (await resultData(result, 100).json()) as { data: { custom_dates?: { time_zone: string; note: string } } };
		expect(body.data.custom_dates).toEqual({ time_zone: AUCKLAND, note: result.customDates!.note });
		const csv = reportCsv(result.columns, result.rows, { dates: result.customDates!.note });
		const lines = csv.replace(CSV_BOM, '').trimEnd().split('\r\n');
		// The sentence has commas, so the CSV quotes it as one cell.
		expect(lines.at(-1)).toBe(`"${result.customDates!.note}"`);
		expect(lines.at(-2)).toBe('');
		expect(builderSource).toContain('data.result.customDates.note');
	});
});

describe('built-in links', () => {
	it('a custom range reads local days with or without the old p_localdays flag; the flag is kept when given', () => {
		const def = builtInByKey('win-rate')!;
		const plain = resolveParams(def, new URLSearchParams('p_range=custom&p_from=2026-03-01&p_to=2026-06-14'), NOW, LA);
		expect(localDaysOn(def, plain)).toBe(true);
		expect(builtInInfo(def, plain).localDays).toBe(true);
		expect(paramQuery(def, plain)).not.toContain('p_localdays');
		const flagged = resolveParams(def, new URLSearchParams('p_range=custom&p_from=2026-03-01&p_to=2026-06-14&p_localdays=1'), NOW, LA);
		expect(flagged[LOCAL_DAYS_PARAM]).toBe('1');
		expect(paramQuery(def, flagged)).toContain('p_localdays=1');
		const preset = resolveParams(def, new URLSearchParams('p_range=90d'), NOW, LA);
		expect(localDaysOn(def, preset)).toBe(false);
	});

	it('the custom-dates sentence and the local edges', () => {
		const range = { from: '2026-06-01 00:00:00', to: '2026-06-14 23:59:59' };
		expect(localDayRange(range, LA)).toEqual({ from: '2026-06-01 07:00:00', to: '2026-06-15 06:59:59' });
		expect(localDayRange(range, AUCKLAND)).toEqual({ from: '2026-05-31 12:00:00', to: '2026-06-14 11:59:59' });
		expect(localDayRange({ preset: '30d' }, LA)).toEqual({ preset: '30d' });
		expect(customDatesFor({ preset: '30d' }, { zone: LA })).toBeNull();
		expect(customDatesFor(range, 'utc-buckets')!.zone).toBe('UTC');
	});
});

describe("Stuck deals' usual days", () => {
	it("count past deals of contacts archived since (#888's rule)", async () => {
		const lead = await id(`INSERT INTO pipeline_stages (name, color, position, kind) VALUES ('Lead', 'muted', 0, 'open') RETURNING id`);
		const next = await id(`INSERT INTO pipeline_stages (name, color, position, kind) VALUES ('Qualified', 'muted', 1, 'open') RETURNING id`);
		const deal = async (archived: boolean) => {
			const who = await contact('sd895', '2026-01-01 10:00:00', { archived });
			await run(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, NULL, ?, 'user', '2026-05-01 10:00:00')`, who, lead);
			await run(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, ?, ?, 'user', '2026-05-06 10:00:00')`, who, lead, next);
		};
		await deal(false);
		await deal(true);
		const stays = await stageStays(db, '2026-01-01 00:00:00', sql(NOW.getTime()));
		expect(stays.get(lead)).toEqual([5, 5]);
	});
});

describe('Contacts Growth chart', () => {
	it('counts the unsubscribes the "Unsubscribed in period" tile counts', async () => {
		const gone = await contact('gc895', sql(NOW.getTime() - 100 * DAY), { subscribed: 0 });
		const email = (await db.prepare('SELECT email FROM contacts WHERE id = ?').bind(gone).first<{ email: string }>())!.email;
		await run(`INSERT INTO unsubscribes (email, reason, created_at) VALUES (?, 'x', ?)`, email, sql(NOW.getTime() - 3 * DAY));
		const ov = await loadContactsOverview(db, parseContactsFilter(new URLSearchParams('source=gc895')), { period: '30d', tz: 'UTC', now: NOW });
		const tile = ov.tiles.find((t) => t.key === 'unsubscribed')!.value;
		expect(tile).toBe(1);
		expect(ov.growth.reduce((n, p) => n + p.unsubscribed, 0)).toBe(tile);
		// Someone who left, came back and left again is one person, on the day they last left.
		await run(`INSERT INTO unsubscribes (email, reason, created_at) VALUES (?, 'x', ?)`, email, sql(NOW.getTime() - 20 * DAY));
		const twice = await loadContactsOverview(db, parseContactsFilter(new URLSearchParams('source=gc895')), { period: '30d', tz: 'UTC', now: NOW });
		expect(twice.tiles.find((t) => t.key === 'unsubscribed')!.value).toBe(1);
		expect(twice.growth.map((p) => p.unsubscribed)).toEqual(ov.growth.map((p) => p.unsubscribed));
		// Archived contacts: in neither by default, in both when the page shows them.
		const old = await contact('gc895', sql(NOW.getTime() - 100 * DAY), { subscribed: 0, archived: true });
		const oldEmail = (await db.prepare('SELECT email FROM contacts WHERE id = ?').bind(old).first<{ email: string }>())!.email;
		await run(`INSERT INTO unsubscribes (email, reason, created_at) VALUES (?, 'x', ?)`, oldEmail, sql(NOW.getTime() - 3 * DAY));
		for (const [query, people] of [['source=gc895', 1], ['source=gc895&archived=all', 2], ['source=gc895&archived=1', 1], ['source=gc895&status=unsubscribed', 1], [`source=gc895&unsub_from=2026-06-15`, 0]] as const) {
			const view = await loadContactsOverview(db, parseContactsFilter(new URLSearchParams(query)), { period: '30d', tz: 'UTC', now: NOW });
			expect(view.tiles.find((t) => t.key === 'unsubscribed')!.value, query).toBe(people);
			expect(view.growth.reduce((n, p) => n + p.unsubscribed, 0), query).toBe(people);
		}
		// A status the page picks narrows both the same way.
		const subscribed = await loadContactsOverview(db, parseContactsFilter(new URLSearchParams('source=gc895&status=subscribed')), { period: '30d', tz: 'UTC', now: NOW });
		expect(subscribed.growth.reduce((n, p) => n + p.unsubscribed, 0)).toBe(0);
	});
});

const KOLKATA = 'Asia/Kolkata';
const span = (from: string, to: string) => ({ from: `${from} 00:00:00`, to: `${to} 23:59:59` });

describe('range edges', () => {
	it('a single day, both daylight-saving changes, a half-hour zone and UTC', () => {
		const cases: [string, string, string, string, string][] = [
			// Los Angeles: 23 hours on 8 March, 25 on 1 November.
			[LA, '2026-03-08', '2026-03-08', '2026-03-08 08:00:00', '2026-03-09 06:59:59'],
			[LA, '2026-11-01', '2026-11-01', '2026-11-01 07:00:00', '2026-11-02 07:59:59'],
			[LA, '2026-06-10', '2026-06-10', '2026-06-10 07:00:00', '2026-06-11 06:59:59'],
			// Auckland: summer time ends on 5 April (25 hours) and starts on 27 September (23 hours).
			[AUCKLAND, '2026-04-05', '2026-04-05', '2026-04-04 11:00:00', '2026-04-05 11:59:59'],
			[AUCKLAND, '2026-09-27', '2026-09-27', '2026-09-26 12:00:00', '2026-09-27 10:59:59'],
			[KOLKATA, '2026-06-01', '2026-06-14', '2026-05-31 18:30:00', '2026-06-14 18:29:59'],
			['UTC', '2026-06-01', '2026-06-14', '2026-06-01 00:00:00', '2026-06-14 23:59:59']
		];
		for (const [zone, from, to, start, end] of cases) expect(localDayRange(span(from, to), zone), `${zone} ${from}`).toEqual({ from: start, to: end });
	});

	it('back-to-back days leave no second out and share none, all year', () => {
		for (const zone of [LA, AUCKLAND, KOLKATA, 'UTC', 'America/Santiago']) {
			let end: number | null = null;
			for (let ms = Date.parse('2026-01-01T00:00:00Z'); ms < Date.parse('2027-01-01T00:00:00Z'); ms += DAY) {
				const day = new Date(ms).toISOString().slice(0, 10);
				const r = localDayRange(span(day, day), zone) as { from: string; to: string };
				const start = Date.parse(`${r.from.replace(' ', 'T')}Z`);
				if (end != null) expect(start, `${zone} ${day}`).toBe(end + 1000);
				end = Date.parse(`${r.to.replace(' ', 'T')}Z`);
			}
		}
	});

	it('every contact is in exactly one day around both changes', async () => {
		for (const [zone, first] of [[LA, '2026-03-07'], [LA, '2025-11-01'], [AUCKLAND, '2026-04-04'], [AUCKLAND, '2025-09-27'], [KOLKATA, '2026-06-01']] as const) {
			await cleanup();
			await setSettings(db, { timezone: zone });
			const start = localMidnightMs(first, zone);
			const days = [0, 1, 2].map((n) => new Date(Date.parse(`${first}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10));
			const made = new Map<string, number>();
			// One contact each half hour, plus the seconds either side of every local midnight.
			const times = Array.from({ length: 150 }, (_, i) => start + i * 1_800_000);
			for (const day of days) times.push(localMidnightMs(day, zone) - 1000);
			await db.batch(times.map((ms, i) => db.prepare(`INSERT INTO contacts (email, source, created_at) VALUES (?, 'edge895', ?)`).bind(`${PREFIX}e${i}@x.example`, sql(ms))));
			for (const ms of times) made.set(localDayOf(ms, zone), (made.get(localDayOf(ms, zone)) ?? 0) + 1);
			for (const day of days) {
				const r = await builtIn('new-contacts-by-source', `p_range=custom&p_from=${day}&p_to=${day}&p_compare=off`);
				expect(total(r.rows.filter((row) => row.source === 'edge895'), 'contacts'), `${zone} ${day}`).toBe(made.get(day));
			}
			const all = await builtIn('new-contacts-by-source', `p_range=custom&p_from=${days[0]}&p_to=${days[2]}&p_compare=off`);
			expect(total(all.rows.filter((row) => row.source === 'edge895'), 'contacts'), zone).toBe(days.reduce((n, day) => n + made.get(day)!, 0));
		}
	});

	it('an unset or unusable timezone falls back to the app default and says which', async () => {
		for (const stored of [null, 'Not/AZone', '']) {
			await run(`DELETE FROM app_state WHERE key = 'timezone'`);
			if (stored != null) await run(`INSERT INTO app_state (key, value) VALUES ('timezone', ?)`, stored);
			const r = await builtIn('win-rate', RANGE);
			expect(r.customDates!.zone).toBe(DEFAULT_TIMEZONE);
			expect(r.customDates!.note).toContain(DEFAULT_TIMEZONE);
		}
	});
});

describe('every reader reads the same days', () => {
	const dated = BUILT_IN_REPORTS.filter((d) => d.params?.some((p) => p.key === 'from'));

	it('every built-in with custom dates: old flags change nothing, each says its zone, presets say none', async () => {
		await setSettings(db, { timezone: AUCKLAND });
		await contact('all895', localAt('2026-03-01', 1, AUCKLAND));
		await contact('all895', localAt('2026-06-15', 1, AUCKLAND));
		expect(dated.length).toBeGreaterThan(20);
		for (const def of dated) {
			const plain = await builtIn(def.key, RANGE);
			if (plain.setup) continue; // waits on an integration: no dates to state
			for (const flag of ['1', '0']) expect(await builtIn(def.key, `${RANGE}&p_localdays=${flag}`), `${def.key} ${flag}`).toEqual(plain);
			expect(plain.customDates?.zone, def.key).toBe(AUCKLAND);
			const preset = def.params!.find((p) => p.key === 'range')!.options![0]!.value;
			expect((await builtIn(def.key, `p_range=${preset}&p_localdays=1`)).customDates, def.key).toBeUndefined();
		}
	});

	it('the page, the CSV, the API path and the assistant show the same figures and the same sentence', async () => {
		await setSettings(db, { timezone: LA });
		await contact('same895', localAt('2026-06-01', 0, LA));
		await contact('same895', localAt('2026-06-01', -1, LA));
		await contact('same895', localAt('2026-06-14', 23, LA));
		await contact('same895', localAt('2026-06-15', 0, LA));
		const query = 'p_range=custom&p_from=2026-06-01&p_to=2026-06-14&p_compare=off';
		const event = {
			url: new URL(`https://crm.test/reports/b/new-contacts-by-source?${query}`),
			params: { key: 'new-contacts-by-source' },
			locals: { user: { id: 0, role: 'admin' } },
			platform: { env }
		} as never;
		const page = (await loadBuilder(event, 'builtin')).result!;
		expect(page.rows).toEqual([{ source: 'same895', contacts: 2 }]);
		const note = page.customDates!.note;
		const csv = await (await builtInCsvResponse(event)).text();
		expect(csv.replace(CSV_BOM, '').split('\r\n')).toEqual(expect.arrayContaining(['same895,2', `"${note}"`]));
		const def = { kind: 'builtin' as const, key: 'new-contacts-by-source' };
		const api = await runReportRef(db, def, { role: 'member' }, new URLSearchParams(query), NOW);
		expect(api!.result.rows).toEqual(page.rows);
		expect(api!.result.customDates!.note).toBe(note);
		const tool = reportTools.find((t) => t.name === 'get_report_results')!;
		const said = (await (tool as unknown as { handler: (ctx: never, input: Record<string, unknown>) => Promise<unknown> }).handler({ db, user: { id: 0, role: 'admin' }, now: NOW, baseUrl: '' } as never, {
			report: 'builtin:new-contacts-by-source',
			params: { range: 'custom', from: '2026-06-01', to: '2026-06-14' },
			compare: 'off'
		}));
		const text = JSON.stringify(said);
		expect(text).toContain('same895');
		expect(text).toContain(JSON.stringify({ time_zone: LA, note }));
	});

	it('Save as list takes the people the table counts', async () => {
		await setSettings(db, { timezone: LA });
		await contact('aud895', localAt('2026-06-01', -1, LA));
		const first = await contact('aud895', localAt('2026-06-01', 1, LA));
		const last = await contact('aud895', localAt('2026-06-14', 22, LA));
		const spec = parseReportSpec({
			entity: 'contacts',
			filters: { match: 'all', rules: [{ field: 'source', op: 'is', value: 'aud895' }] },
			columns: ['email'],
			timeRange: { from: '2026-06-01', to: '2026-06-14' }
		});
		const table = await runReport(db, spec, admin, { now: NOW });
		expect([...table.recordIds!].sort()).toEqual([first, last].sort());
		expect((await loadAudience(db, spec, admin, null))!.total).toBe(2);
		const body = new FormData();
		body.set('spec', JSON.stringify(spec));
		body.set('new_list', `${PREFIX}list`);
		await audienceAction('list')({
			request: new Request('https://crm.test/reports/new?/saveList', { method: 'POST', body }),
			params: {},
			locals: { user: { id: 0, role: 'admin' } },
			platform: { env }
		} as never);
		const saved = await db.prepare(`SELECT contact_id AS id FROM list_members WHERE list_id = (SELECT id FROM lists WHERE name = ?)`).bind(`${PREFIX}list`).all<{ id: number }>();
		expect(saved.results.map((r) => r.id).sort()).toEqual([first, last].sort());
	});

	it('a range given with times is used as given, in UTC, and says so; a segments report says nothing', async () => {
		await setSettings(db, { timezone: LA });
		const base = { filters: { match: 'all', rules: [] }, timeRange: { from: '2026-06-01 09:00:00', to: '2026-06-14 12:30:00' } };
		await contact('t895', '2026-06-01 08:59:59');
		await contact('t895', '2026-06-01 09:00:00');
		const r = await runReport(db, parseReportSpec({ ...base, entity: 'contacts', columns: ['contacts'], groupBy: 'source' }), admin, { now: NOW });
		expect(r.rows).toEqual([{ source: 't895', contacts: 1 }]);
		expect(r.customDates).toMatchObject({ zone: 'UTC', note: 'This range has times, read in UTC: 1 Jun 2026 09:00 to 14 Jun 2026 12:30 UTC.' });
		const segments = await runReport(db, parseReportSpec({ entity: 'segments', filters: { match: 'all', rules: [] }, columns: ['name'], timeRange: { from: '2026-06-01', to: '2026-06-14' } }), admin, { now: NOW });
		expect(segments.customDates).toBeUndefined();
	});
});

describe('plain calendar dates', () => {
	it('invoices and payments are never moved by the time zone, with or without the old flag', async () => {
		await run(`INSERT INTO integration_secrets (provider, blob, last4, set_at) VALUES ('zoho_books', 'v1.SEALED', 'abcd', '2026-06-01 00:00:00')`);
		await run(`INSERT INTO app_state (key, value) VALUES ('zoho_books_org', '{"id":"1","name":"Org","currency_code":"USD"}')`);
		const company = await id(`INSERT INTO companies (name) VALUES (?) RETURNING id`, `${PREFIX}co`);
		await run(
			`INSERT INTO company_zoho_contacts (company_id, zoho_contact_id, contact_name, linked_at, invoices_cursor, payments_cursor, last_synced_at, mirror_from)
			 VALUES (?, 'z895', 'z', '2026-06-01 09:00:00', '2026-06-14T08:20:00.000Z', '2026-06-14T08:20:00.000Z', '2026-06-14 08:30:00', '2024-06-01')`,
			company
		);
		for (const [i, day] of ['2026-03-31', '2026-04-01', '2026-04-30', '2026-05-01'].entries()) {
			await run(`INSERT INTO zoho_invoices (invoice_id, zoho_contact_id, date, status, total, currency_code) VALUES (?, 'z895', ?, 'sent', ?, 'USD')`, `i${i}`, day, 10 ** i);
		}
		for (const zone of [LA, AUCKLAND, 'UTC']) {
			await setSettings(db, { timezone: zone });
			for (const flag of ['', '&p_localdays=1', '&p_localdays=0']) {
				const r = await builtIn('invoiced-paid-by-month', `p_range=custom&p_from=2026-04-01&p_to=2026-04-30&p_compare=off${flag}`);
				expect(r.rows, `${zone} ${flag}`).toEqual([expect.objectContaining({ month: '2026-04', covers: 'Whole month', invoiced: 110, invoices: 2 })]);
				expect(r.customDates).toMatchObject({ zone: null, fromDay: '2026-04-01', toDay: '2026-04-30' });
				expect(r.customDates!.note).not.toContain('UTC');
			}
		}
		const def = builtInByKey('invoiced-paid-by-month')!;
		const flagged = resolveParams(def, new URLSearchParams(`${RANGE}&p_localdays=1`), NOW, LA);
		expect(localDaysOn(def, flagged)).toBe(false);
		expect(paramQuery(def, flagged)).not.toContain('p_localdays');
	});
});

describe('restarted passes counted per UTC day', () => {
	it('each tally day is in exactly one of two back-to-back local ranges', async () => {
		const auto = await id(`INSERT INTO automations (name, status) VALUES (?, 'active') RETURNING id`, `${PREFIX}flow`);
		for (const [i, day] of ['2026-04-09', '2026-04-10', '2026-04-11', '2026-04-12'].entries()) {
			await run(`INSERT INTO automation_restart_daily (automation_id, day, n) VALUES (?, ?, ?)`, auto, day, 10 ** i);
		}
		// Someone in it now, so the automation has a row.
		await run(`INSERT INTO automation_enrollments (automation_id, contact_id, status, enrolled_at) VALUES (?, ?, 'active', '2026-05-20 10:00:00')`, auto, await contact('flow895', '2026-01-01 10:00:00'));
		for (const zone of [LA, AUCKLAND, KOLKATA, 'UTC']) {
			await setSettings(db, { timezone: zone });
			const restarted = async (from: string, to: string) =>
				total((await builtIn('automation-results', `p_range=custom&p_from=${from}&p_to=${to}&p_compare=off`)).rows, 'restarted');
			// 1, 10, 100 and 1000 on four days: 1111 = each counted once, none lost at a midnight.
			let days = 0;
			for (const day of ['2026-04-08', '2026-04-09', '2026-04-10', '2026-04-11', '2026-04-12', '2026-04-13']) days += await restarted(day, day);
			expect(days, zone).toBe(1111);
			expect((await restarted('2026-04-08', '2026-04-10')) + (await restarted('2026-04-11', '2026-04-13')), zone).toBe(1111);
			// Where a UTC day is mostly one local day, it counts on that day.
			if (zone !== AUCKLAND) expect(await restarted('2026-04-10', '2026-04-10'), zone).toBe(10);
		}
	});

	it('whole UTC days read the same either way, and a preset keeps its rule', async () => {
		const utc = span('2026-04-10', '2026-04-12');
		expect(middayDays(utc)).toEqual(wholeDays(utc));
		expect(middayDays({ from: null, to: null })).toEqual({ from: null, to: null });
		expect(await automationResults(db, { from: '2026-04-10 12:00:00', to: '2026-04-12 12:00:00' })).toEqual([]);
	});
});
