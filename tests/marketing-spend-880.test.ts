// #880: marketing spend (Reports → Marketing spend) and the Return on spend report.
// One fixed clock: Date is faked to NOW and NOW is passed everywhere.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { builtInByKey, builtInsFor, resolveParams, resolveParamsIn, runBuiltIn } from '../src/lib/server/reports/builtins';
import { generateApiKey } from '../src/lib/server/api-keys';
import { runTool } from '../src/lib/server/ai/tools';
import type { ToolContext } from '../src/lib/server/ai/tools/types';
import { buildBusinessReview } from '../src/lib/server/reports/review';
import { daysInclusive, overlapDays, parseAmount, parseCsvRows, spendShare, validateSpend } from '../src/lib/marketing-spend';
import { createSpend, DUPLICATE_SPEND_ERROR, importSpendCsv, listSpend, previewSpendCsv, updateSpend } from '../src/lib/server/marketing-spend';
import { cellBetter, changeSentence, changeTone } from '../src/lib/report-compare';
import { formatCell } from '../src/lib/report-view';
import { CUSTOM_DATES_TEXT, daysBefore, EARLIER_CONTACTS_TEXT, FUTURE_SPEND_TEXT, NO_SPEND_TEXT, SPEND_SHARE_TEXT, spendDays } from '../src/lib/server/reports/spend-report';
import { SPEND_FEW_WINS_TEXT, SPEND_NO_VALUE_TEXT, spendFinding } from '../src/lib/server/reports/spend-review';
import { actions as spendActions, load as loadSpend } from '../src/routes/reports/spend/+page.server';
import { loadHome } from '../src/lib/server/reports/page';
import { setSettings } from '../src/lib/server/settings';
import spendPage from '../src/routes/reports/spend/+page.svelte?raw';
import { actions as builtInActions, load as loadBuiltIn } from '../src/routes/reports/b/[key]/+page.server';
import { GET as builtInCsvGET } from '../src/routes/reports/b/[key].csv/+server';
import { GET as runRefGET } from '../src/routes/api/v1/reports/[ref]/run/+server';

const db = (env as { DB: D1Database }).DB;
const PREFIX = 'ms880-';
const NOW = new Date('2026-06-15T19:00:00Z');
const DAY = 86_400_000;
const admin = { role: 'admin' as const };
const member = { role: 'member' as const };
const adminUser = { id: 1, role: 'admin' as const };
const memberUser = { id: 0, role: 'member' as const };
/** A custom range of whole UTC days: its dates are the days spend is shared over. */
const LA = 'America/Los_Angeles';
const RANGE = 'p_range=custom&p_from=2026-03-01&p_to=2026-06-14';

function at(days: number): string {
	return new Date(NOW.getTime() - days * DAY).toISOString().slice(0, 19).replace('T', ' ');
}

function plus(time: string, days: number): string {
	return new Date(Date.parse(`${time.replace(' ', 'T')}Z`) + days * DAY).toISOString().slice(0, 19).replace('T', ' ');
}

async function run(sql: string, ...binds: unknown[]) {
	await db.prepare(sql).bind(...binds).run();
}

async function id(sql: string, ...binds: unknown[]): Promise<number> {
	return (await db.prepare(sql).bind(...binds).first<{ id: number }>())!.id;
}

async function cleanup() {
	// Child rows before contacts.
	await db.batch([
		db.prepare('DELETE FROM marketing_spend'),
		db.prepare(`DELETE FROM app_state WHERE key IN ('timezone', 'reports_pinned_builtins')`),
		db.prepare(`DELETE FROM api_keys WHERE label = 'ms880'`),
		db.prepare('DELETE FROM form_submissions'),
		db.prepare(`DELETE FROM forms WHERE slug LIKE '${PREFIX}%'`),
		db.prepare('DELETE FROM pipeline_history'),
		db.prepare('DELETE FROM pipeline_cards'),
		db.prepare('DELETE FROM pipeline_stages'),
		db.prepare(`DELETE FROM contacts WHERE email LIKE '${PREFIX}%'`)
	]);
}

async function contact(name: string, source: string | null, created = at(400)): Promise<number> {
	return await id(
		`INSERT INTO contacts (email, name, source, subscribed, created_at) VALUES (?, ?, ?, 1, ?) RETURNING id`,
		`${PREFIX}${name}@x.example`,
		name,
		source,
		created
	);
}

let stage: { lead: number; won: number };

async function win(who: number, when: string, value: number | null = null) {
	await run(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, NULL, ?, 'user', ?)`, who, stage.lead, plus(when, -40));
	await run(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, ?, ?, 'user', ?)`, who, stage.lead, stage.won, when);
	await run(`INSERT INTO pipeline_cards (contact_id, stage_id, value, entered_stage_at) VALUES (?, ?, ?, ?)`, who, stage.won, value, when);
}

async function spend(channel: string, from: string, to: string, amount: string, label = '') {
	const res = await createSpend(db, { start_date: from, end_date: to, channel, amount, label }, null);
	expect(res.ok, JSON.stringify(res)).toBe(true);
}

async function report(key: string, query = '', viewer: { role: 'admin' | 'member' } = admin) {
	const def = builtInByKey(key)!;
	expect(def, key).toBeTruthy();
	return await runBuiltIn(db, def, await resolveParamsIn(db, def, new URLSearchParams(query), NOW), viewer, NOW);
}

function row(result: Awaited<ReturnType<typeof report>>, channel: string) {
	return result.rows.find((r) => r.channel === channel);
}

function post(action: string, fields: Record<string, string>, user: { id: number; role: 'admin' | 'member' } = adminUser) {
	const body = new FormData();
	for (const [k, v] of Object.entries(fields)) body.set(k, v);
	const url = new URL(`https://crm.test/reports/spend?/${action}`);
	return { request: new Request(url, { method: 'POST', body }), url, params: {}, locals: { user }, platform: { env } } as any;
}

function pageEvent(user: { id: number; role: 'admin' | 'member' }) {
	const url = new URL('https://crm.test/reports/spend');
	return { request: new Request(url), url, params: {}, locals: { user }, platform: { env }, depends: () => {} } as any;
}

async function status(p: unknown): Promise<number> {
	try {
		await p;
		return 200;
	} catch (err) {
		const e = err as { status?: number };
		if (typeof e.status !== 'number') throw err;
		return e.status;
	}
}

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	await cleanup();
	stage = {
		lead: await id(`INSERT INTO pipeline_stages (name, color, position, kind) VALUES ('Lead', 'muted', 0, 'open') RETURNING id`),
		won: await id(`INSERT INTO pipeline_stages (name, color, position, kind) VALUES ('Won', 'muted', 1, 'won') RETURNING id`)
	};
});

afterEach(() => {
	vi.useRealTimers();
});

afterAll(async () => {
	await cleanup();
});

describe('day sharing', () => {
	it('counts both ends and shares an entry across a range edge', () => {
		expect(daysInclusive('2026-03-01', '2026-03-01')).toBe(1);
		expect(daysInclusive('2026-02-28', '2026-03-01')).toBe(2);
		const entry = { start_date: '2026-02-20', end_date: '2026-03-11', amount_minor: 200000 };
		expect(overlapDays(entry, { fromDay: '2026-03-01', toDay: '2026-06-14' })).toBe(11);
		expect(spendShare(entry, { fromDay: '2026-03-01', toDay: '2026-06-14' })).toBe(110000);
		// The other side of the edge gets the rest: nothing is lost or counted twice.
		expect(spendShare(entry, { fromDay: '2026-01-01', toDay: '2026-02-28' })).toBe(90000);
		expect(spendShare(entry, { fromDay: '2026-04-01', toDay: '2026-04-30' })).toBe(0);
	});

	it('a leap day is a day of its own', () => {
		expect(daysInclusive('2028-02-28', '2028-03-01')).toBe(3);
		expect(daysInclusive('2028-02-01', '2028-02-29')).toBe(29);
		expect(spendShare({ start_date: '2028-02-01', end_date: '2028-02-29', amount_minor: 29000 }, { fromDay: '2028-02-15', toDay: '2028-03-31' })).toBe(15000);
		expect(validateSpend({ start_date: '2027-02-29', end_date: '2027-03-01', channel: 'ads', amount: '1' })).toMatchObject({ ok: false, error: expect.stringMatching(/not a date/) });
		expect(validateSpend({ start_date: '2028-02-29', end_date: '2028-02-29', channel: 'ads', amount: '1' }).ok).toBe(true);
	});

	it('days are read in the timezone and never go past today', () => {
		expect(spendDays('2026-05-16 07:00:00', '2026-06-15 06:59:59', LA, NOW)).toEqual({ fromDay: '2026-05-16', toDay: '2026-06-14' });
		// Whole or cut off at now by a comparison: the same days.
		expect(spendDays('2026-05-16 07:00:00', '2026-06-20 06:59:59', LA, NOW)).toEqual({ fromDay: '2026-05-16', toDay: '2026-06-15' });
		expect(spendDays('2026-05-16 07:00:00', '2026-06-15 19:00:00', LA, NOW)).toEqual({ fromDay: '2026-05-16', toDay: '2026-06-15' });
		expect(daysBefore('2026-06-01', 15)).toEqual({ fromDay: '2026-05-17', toDay: '2026-05-31' });
		const none = daysBefore('2026-06-01', 0);
		expect(daysInclusive(none.fromDay, none.toDay)).toBe(0);
	});

	// Local morning and evening in each zone (the evening / morning is another UTC day).
	for (const [zone, time, today] of [
		[LA, '2026-06-15T15:00:00Z', '2026-06-15'],
		[LA, '2026-06-16T04:00:00Z', '2026-06-15'],
		['Pacific/Auckland', '2026-06-15T19:00:00Z', '2026-06-16'],
		['Pacific/Auckland', '2026-06-16T07:00:00Z', '2026-06-16']
	] as const) {
		it(`flat spend shows no change: ${zone} at ${time}`, async () => {
			const now = new Date(time);
			vi.setSystemTime(now);
			await setSettings(db, { timezone: zone });
			await spend('ads', '2025-01-01', '2026-12-31', '7300');
			const def = builtInByKey('return-on-spend')!;
			const back = (n: number) => new Date(Date.parse(`${today}T00:00:00Z`) - n * DAY).toISOString().slice(0, 10);
			for (const [query, count] of [
				['p_range=30d', 31],
				['p_range=90d', 91],
				[`p_range=custom&p_from=${today}&p_to=${today}`, 1],
				[`p_range=custom&p_from=${back(1)}&p_to=${today}`, 2],
				[`p_range=custom&p_from=${back(1)}&p_to=${back(1)}`, 1],
				[`p_range=custom&p_from=${back(14)}&p_to=${today}`, 15]
			] as const) {
				const result = await runBuiltIn(db, def, await resolveParamsIn(db, def, new URLSearchParams(query), now), admin, now);
				expect(row(result, 'ads')!.spend, query).toBe(count * 10);
				expect(result.compare!.rows[0]!.spend, query).toMatchObject({ previous: count * 10, change: 0 });
			}
		});
	}

	it('a custom range counts contacts over the same local days as the spend, in both periods', async () => {
		await setSettings(db, { timezone: LA });
		await spend('ads', '2026-01-01', '2026-06-30', '1810');
		// 8 to 14 June in Los Angeles against 1 to 7 June: first and last minute of each, and just outside.
		for (const [name, when] of [
			['c1', '2026-06-08 07:00:00'],
			['c2', '2026-06-15 06:59:00'],
			['out', '2026-06-15 07:00:00'],
			['p1', '2026-06-01 07:00:00'],
			['p2', '2026-06-08 06:59:00'],
			['before', '2026-06-01 06:59:00']
		] as const)
			await contact(name, 'ads', when);
		const result = await report('return-on-spend', 'p_range=custom&p_from=2026-06-08&p_to=2026-06-14');
		expect(row(result, 'ads')).toMatchObject({ spend: 70, new_contacts: 2, cost_per_new: 35 });
		expect(result.compare!.rows[0]).toMatchObject({ spend: { previous: 70, change: 0 }, new_contacts: { previous: 2, change: 0 }, cost_per_new: { previous: 35, change: 0 } });
	});

	for (const zone of [LA, 'Pacific/Auckland']) {
		for (const to of ['2026-06-15', '2026-06-30']) {
			it(`${zone}: a custom range to ${to} counts the same days with Compare on and off, and on its pinned card`, async () => {
				await setSettings(db, { timezone: zone });
				// 10 a day for the whole of 2026 up to September: a day too many or too few shows as 10.
				await spend('ads', '2026-01-01', '2026-09-30', '2730');
				// Local today: 15 June in Los Angeles, already 16 June in Auckland.
				const last = zone !== LA && to > '2026-06-15' ? 16 : 15;
				const query = `p_range=custom&p_from=2026-06-01&p_to=${to}`;
				const on = await report('return-on-spend', `${query}&p_compare=previous`);
				const off = await report('return-on-spend', `${query}&p_compare=off`);
				expect(row(on, 'ads')!.spend).toBe(last * 10);
				expect(off.rows).toEqual(on.rows);
				expect(off.noticeLayout).toEqual(on.noticeLayout);
				expect(on.noticeLayout!.status.join(' ')).toContain(`2026-06-01 to 2026-06-${last}`);
				// As many days, ending 31 May.
				expect(on.compare!.rows[0]!.spend).toMatchObject({ previous: last * 10, change: 0 });

				await expect(
					builtInActions.pin({ ...post('pin', { pinned: '1', p_range: 'custom', p_from: '2026-06-01', p_to: to }), params: { key: 'return-on-spend' } })
				).rejects.toMatchObject({ status: 303 });
				const card = (await loadHome(pageEvent(adminUser))).pinned.find((p) => p.id === 'b:return-on-spend');
				expect(card?.result?.rows).toEqual(on.rows);
			});
		}
	}

	it('a preset’s previous period stops the day before this one starts', async () => {
		await setSettings(db, { timezone: LA });
		// All on 16 May, the day the two 30-day windows meet.
		await spend('ads', '2026-05-16', '2026-05-16', '100');
		const result = await report('return-on-spend', 'p_range=30d');
		expect(row(result, 'ads')!.spend).toBe(100);
		expect(result.compare!.rows[0]!.spend!.previous).toBeNull();
		expect(result.compare!.onlyPrevious).toEqual([]);
	});

	it('a range that starts after today counts nothing and says so', async () => {
		await spend('ads', '2026-01-01', '2026-12-31', '365');
		const result = await report('return-on-spend', 'p_range=custom&p_from=2026-07-01&p_to=2026-07-31');
		expect(result.rows).toEqual([]);
		expect(result.noticeLayout?.status).toContain(FUTURE_SPEND_TEXT);
	});

	it('the report counts an entry for its share of days and says so', async () => {
		await spend('ads', '2026-02-20', '2026-03-11', '2,000.00');
		const result = await report('return-on-spend', RANGE);
		expect(row(result, 'ads')).toMatchObject({ spend: 1100 });
		expect(result.noticeLayout?.method).toContain(SPEND_SHARE_TEXT);
		expect(result.noticeLayout?.status).toContain(EARLIER_CONTACTS_TEXT);
	});
});

describe('amounts and refusals', () => {
	it('every refusal says why', () => {
		expect(parseAmount('1,250.50')).toEqual({ minor: 125050 });
		expect(parseAmount('0.99')).toEqual({ minor: 99 });
		expect(parseAmount('-5')).toEqual({ error: 'The amount can’t be below zero.' });
		expect(parseAmount('$1,200')).toEqual({ error: expect.stringMatching(/Leave out the currency sign/) });
		expect(parseAmount('1200€')).toEqual({ error: expect.stringMatching(/Leave out the currency sign/) });
		expect(parseAmount('1.234')).toEqual({ error: 'Use at most two decimal places.' });
		expect(parseAmount('ten')).toMatchObject({ error: expect.stringMatching(/as a number/) });
		expect(validateSpend({ start_date: '2026-03-10', end_date: '2026-03-01', channel: 'ads', amount: '5' })).toMatchObject({ ok: false, error: expect.stringMatching(/To is before From/) });
		expect(validateSpend({ start_date: '2026-03-01', end_date: '2026-03-01', channel: ' ', amount: '5' })).toMatchObject({ ok: false, error: expect.stringMatching(/channel/) });
	});

	it('the same entry submitted twice at once is saved once; the other is refused', async () => {
		const fields = { start_date: '2026-03-01', end_date: '2026-03-31', channel: 'ads', amount: '100' };
		const both = await Promise.all([createSpend(db, fields, null), createSpend(db, fields, null)]);
		expect(both.filter((r) => r.ok)).toHaveLength(1);
		expect(both.find((r) => !r.ok)).toEqual({ ok: false, status: 409, error: DUPLICATE_SPEND_ERROR });
		expect(DUPLICATE_SPEND_ERROR).toMatch(/separate cost, give it a different label/);
		expect(await listSpend(db)).toHaveLength(1);
		// The database itself refuses it, whatever wrote the row.
		await expect(run(`INSERT INTO marketing_spend (start_date, end_date, channel, amount_minor, label) VALUES ('2026-03-01', '2026-03-31', 'ads', 10000, '')`)).rejects.toThrow(/UNIQUE/);
		expect((await createSpend(db, { ...fields, label: 'Second campaign' }, null)).ok).toBe(true);
	});

	it('an edit that would equal another entry gets the same refusal; saving an entry unchanged is fine', async () => {
		await spend('ads', '2026-03-01', '2026-03-31', '100');
		await spend('ads', '2026-03-01', '2026-03-31', '200');
		const [second, first] = await listSpend(db);
		const fields = { start_date: '2026-03-01', end_date: '2026-03-31', channel: 'ads', amount: '100' };
		expect(await updateSpend(db, second!.id, fields, null)).toEqual({ ok: false, status: 409, error: DUPLICATE_SPEND_ERROR });
		expect(await updateSpend(db, first!.id, { ...fields, note: 'checked' }, null)).toEqual({ ok: true, id: first!.id });
		expect(await updateSpend(db, 999_999, { ...fields, amount: '5' }, null)).toMatchObject({ ok: false, status: 404 });
	});

	it('a picked source is kept exactly as stored; a typed one is tidied', async () => {
		const stored = 'Trade  show ';
		await contact('t1', stored);
		await spendActions.add(post('add', { start_date: '2026-04-01', end_date: '2026-04-01', channel: stored, amount: '10' }));
		await spendActions.add(post('add', { start_date: '2026-04-02', end_date: '2026-04-02', channel: '__other', channel_other: ' new   show ', amount: '10' }));
		expect((await listSpend(db)).map((e) => e.channel)).toEqual(['new show', stored]);
		const preview = await previewSpendCsv(db, `from,to,channel,amount\n2026-05-01,2026-05-01,Trade  show ,5\n2026-05-02,2026-05-02,trade show,5`);
		if ('error' in preview) throw new Error(preview.error);
		expect(preview.rows.map((r) => r.entry?.channel)).toEqual([stored, stored]);
	});

	it('saving an entry with an untouched note keeps its line breaks', async () => {
		const fields = { start_date: '2026-03-01', end_date: '2026-03-31', channel: 'ads', amount: '100' };
		await createSpend(db, { ...fields, note: 'First line\nSecond line' }, null);
		const [entry] = await listSpend(db);
		// A browser sends a textarea's line breaks as CRLF.
		await spendActions.edit(post('edit', { ...fields, id: String(entry!.id), amount: '120', note: entry!.note!.replace(/\n/g, '\r\n') }));
		expect((await listSpend(db))[0]).toMatchObject({ amount_minor: 12000, note: 'First line\nSecond line' });
		expect(spendPage).toMatch(/<textarea id="\{id\}-note" name="note"/);
	});

	it('a delete of an entry that is gone says why, for that entry', async () => {
		expect(await spendActions.delete(post('delete', { id: '999999' }))).toMatchObject({ status: 404, data: { op: 'delete', id: 999999, error: 'That entry no longer exists.' } });
	});

	it('the page never resets a form, mounts Edit afresh each time and turns the submit buttons off while saving', () => {
		expect(spendPage).toContain('update({ reset: false, navigate: false })');
		expect(spendPage).toContain('{#key opened}');
		const submits = spendPage.match(/<button type="submit"[^>]*>/g) ?? [];
		expect(submits).toHaveLength(5);
		for (const b of submits) expect(b).toContain('disabled={busy !== null}');
	});

	it('an exact duplicate entered by hand is refused with the reason', async () => {
		await spend('ads', '2026-03-01', '2026-03-31', '100');
		const res = await spendActions.add(post('add', { start_date: '2026-03-01', end_date: '2026-03-31', channel: 'ads', amount: '100.00' }));
		expect(res).toMatchObject({ status: 409, data: { error: expect.stringMatching(/already entered/) } });
		const other = await spendActions.add(post('add', { start_date: '2026-03-01', end_date: '2026-03-31', channel: '__other', channel_other: 'podcast', amount: '100' }));
		expect(other).toMatchObject({ ok: 'Entry added.' });
	});
});

describe('Return on spend', () => {
	/** import: 2 old contacts who won (900 + empty) and 3 new ones; form: one from Spring sign-up who won 600; luma: 2 new contacts. */
	async function seed() {
		const spring = await id(`INSERT INTO forms (name, slug, spec, created_at) VALUES ('Spring sign-up', ?, '{}', '2026-01-01 00:00:00') RETURNING id`, `${PREFIX}spring`);
		const a = await contact('a', 'import');
		const b = await contact('b', 'import');
		for (const n of ['n1', 'n2', 'n3']) await contact(n, 'import', at(20));
		const f = await contact('f', 'form');
		await run(`INSERT INTO form_submissions (form_id, contact_id, status, created_at) VALUES (?, ?, 'added', ?)`, spring, f, at(400));
		const g = await contact('g', 'form');
		await contact('l1', 'luma', at(5));
		await contact('l2', 'luma', at(6));
		await win(a, at(30), 900);
		await win(b, at(30), null);
		await win(f, at(30), 600);
		await win(g, at(30), null);
	}

	it('per channel: spend, costs and return; totals equal Revenue by first touch', async () => {
		await seed();
		await spend('import', '2026-03-01', '2026-06-14', '300');
		const result = await report('return-on-spend', RANGE);
		expect(row(result, 'Import')).toMatchObject({ spend: 300, new_contacts: 3, cost_per_new: 100, won_deals: 2, cost_per_won: 150, value_won: 900, return: 3 });
		const first = await report('revenue-by-first-touch', RANGE);
		const total = (r: typeof result, key: string) => r.rows.reduce((n, x) => n + Number(x[key] ?? 0), 0);
		expect(total(result, 'won_deals')).toBe(total(first, 'won_deals'));
		expect(total(result, 'new_contacts')).toBe(total(first, 'new_contacts'));
		expect(total(result, 'value_won')).toBe(total(first, 'value'));
		// The form split of first touch is added back under its source.
		const formRows = first.rows.filter((r) => String(r.channel).startsWith('Form'));
		expect(formRows.length).toBe(2);
		expect(row(result, 'Form')).toMatchObject({ won_deals: formRows.reduce((n, r) => n + Number(r.won_deals), 0), value_won: 600 });
		expect(total(result, 'won_deals')).toBe((await report('win-rate', RANGE)).rows[0]!.won);
	});

	it('a cost or return with nothing to divide by is blank, never 0; channels with results and no spend have blank costs', async () => {
		await seed();
		await spend('luma', '2026-03-01', '2026-03-31', '0');
		const result = await report('return-on-spend', RANGE);
		// Spend of 0 is a real 0: the cost per new contact is 0, the return has nothing to divide by.
		expect(row(result, 'Event (Luma)')).toMatchObject({ spend: 0, new_contacts: 2, cost_per_new: 0, won_deals: 0, cost_per_won: null, value_won: null, return: null });
		// No spend entered: Spend and every cost blank.
		expect(row(result, 'Import')).toMatchObject({ spend: null, cost_per_new: null, cost_per_won: null, return: null, value_won: 900 });
		// Wins with no value: Value won blank, not 0.
		await spend('form', '2026-04-01', '2026-04-30', '50');
		expect(row(await report('return-on-spend', RANGE), 'Form')).toMatchObject({ spend: 50, cost_per_new: null, cost_per_won: 25, value_won: 600, return: 12 });
	});

	it('a channel no contact has yet still shows its spend', async () => {
		await spend('podcast', '2026-04-01', '2026-04-30', '1,500');
		const result = await report('return-on-spend', RANGE);
		expect(result.rows).toEqual([
			{ channel: 'podcast', spend: 1500, new_contacts: 0, cost_per_new: null, won_deals: 0, cost_per_won: null, value_won: null, return: null }
		]);
		expect(result.rowKeys).toEqual(['s:podcast']);
	});

	it('no spend: says so, and rows with results still show', async () => {
		await seed();
		const result = await report('return-on-spend', RANGE);
		expect(result.noticeLayout?.status).toContain(NO_SPEND_TEXT);
		expect(result.rows.every((r) => r.spend === null)).toBe(true);
		expect(result.rows.length).toBeGreaterThan(0);
	});

	it('compares spend, new contacts, won deals and the costs; never value or return', async () => {
		await seed();
		await spend('import', '2025-11-01', '2026-06-14', '1000');
		const result = await report('return-on-spend', `${RANGE}&p_compare=previous`);
		expect(result.compare?.metrics.map((m) => m.key)).toEqual(['spend', 'new_contacts', 'cost_per_new', 'won_deals', 'cost_per_won']);
		expect(result.compare?.notComparable.map((n) => n.key)).toEqual(['value_won', 'return']);
	});

	it('Spend has no good direction, lower costs are better, and money shows two decimals', async () => {
		await contact('new', 'ads', at(5));
		await spend('ads', '2026-06-01', '2026-06-14', '1250.5');
		await spend('ads', '2026-05-18', '2026-05-31', '100');
		const r = await report('return-on-spend', 'p_range=custom&p_from=2026-06-01&p_to=2026-06-14');
		const metric = (key: string) => r.compare!.metrics.find((m) => m.key === key)!;
		const cell = r.compare!.rows[0]!;
		expect(typeof cell.spend!.change).toBe('number');
		expect(changeTone(cell.spend!.change, cellBetter(metric('spend'), cell.spend))).toBeNull();
		expect(changeSentence(metric('spend'), cell.spend!)).not.toMatch(/better|worse/);
		expect(changeTone(10, cellBetter(metric('cost_per_new'), cell.cost_per_new))).toBe('worse');
		expect(changeTone(10, cellBetter(metric('new_contacts'), cell.new_contacts))).toBe('better');
		expect(r.columns.filter((c) => c.cents).map((c) => c.key)).toEqual(['spend', 'cost_per_new', 'cost_per_won', 'value_won']);
		expect(formatCell(1250.5, 'currency', undefined, true)).toBe('1,250.50');
		expect(formatCell(1250, 'currency')).toBe('1,250');
		expect(r.noticeLayout!.method).toContain(CUSTOM_DATES_TEXT);
	});

	it('the page answers beside each form or row, and tells screen readers', () => {
		expect(spendPage).toContain('<p class="sr" role="status">{said}</p>');
		expect(spendPage).toContain("querySelector('[data-answer]')?.scrollIntoView");
		for (const op of ['add', 'edit', 'delete', 'csv']) expect(spendPage).toMatch(new RegExp(`r\\?\\.op === '${op}' && r\\.ok`));
	});

	it('a channel absent from one period: costs are blank there, never 0; counts are 0', async () => {
		// Current: 1 to 14 June. Previous: 18 to 31 May.
		const query = 'p_range=custom&p_from=2026-06-01&p_to=2026-06-14&p_compare=previous';
		await contact('new', 'now-only', at(5));
		await spend('now-only', '2026-06-01', '2026-06-10', '100');
		await contact('old', 'then-only', at(20));
		await spend('then-only', '2026-05-20', '2026-05-25', '60');
		const compare = (await report('return-on-spend', query)).compare!;
		expect(compare.rows).toHaveLength(1);
		expect(compare.rows[0]).toMatchObject({
			spend: { previous: null, change: 'no_data' },
			cost_per_new: { previous: null, change: 'no_data' },
			cost_per_won: { previous: null, change: 'no_data' },
			new_contacts: { previous: 0, change: 'new' }
		});
		expect(compare.onlyPrevious).toHaveLength(1);
		expect(compare.onlyPrevious[0]).toMatchObject({
			label: 'then-only',
			current: { spend: null, cost_per_new: null, cost_per_won: null, new_contacts: 0, won_deals: 0 },
			cells: { cost_per_new: { previous: 60, change: null }, new_contacts: { previous: 1, change: -100 } }
		});
		const def = builtInByKey('return-on-spend')!;
		const result = await runBuiltIn(db, def, resolveParams(def, new URLSearchParams(query), NOW), admin, NOW);
		expect(result.columns.filter((c) => c.blankWhenAbsent).map((c) => c.key)).toEqual(['spend', 'cost_per_new', 'cost_per_won', 'return']);
	});

	it('the best return is praised only above 1; at or below it is worth watching', () => {
		const finding = (value: number | null, ret: number | null) =>
			spendFinding(
				{ columns: [], total: 1, truncated: false, rows: [{ channel: 'webinar', spend: 1000, new_contacts: 5, won_deals: 5, value_won: value, return: ret }] },
				'/reports/b/return-on-spend'
			);
		expect(finding(1010, 1.01)).toMatchObject({ key: 'spend_best_return', level: 'good' });
		expect(finding(1000, 1)).toMatchObject({ key: 'spend_low_return', level: 'watch' });
		expect(finding(500, 0.5)).toMatchObject({
			level: 'watch',
			headline: 'No channel with at least 5 won deals returned more than its spend. The best, webinar, returned 0.5 times its spend: 500.00 won on 1,000.00 spent.'
		});
		expect(finding(null, null)).toEqual({ skip: SPEND_NO_VALUE_TEXT });
	});

	it('the Business review names a channel that spent and brought no new contacts, and only for an admin', async () => {
		await spend('podcast', '2026-06-01', '2026-06-10', '900');
		const r = await buildBusinessReview(db, { now: NOW, zone: 'UTC', range: '30d', user: admin });
		const f = r.findings.find((x) => x.key === 'spend_no_contacts');
		expect(f).toMatchObject({ level: 'watch', headline: 'You spent 900.00 on podcast in this period and it brought no new contacts.', adminOnly: true });
		expect(f!.report.href).toContain('/reports/b/return-on-spend');
		expect(f!.actions?.[0]).toMatchObject({ href: '/reports/spend' });
		const m = await buildBusinessReview(db, { now: NOW, zone: 'UTC', range: '30d', user: member });
		expect(m.findings.some((x) => x.key.startsWith('spend'))).toBe(false);
		expect(JSON.stringify(m)).not.toMatch(/return-on-spend|podcast/);
	});

	it('the Business review names the best return with at least 5 wins; few wins is a line; no spend is nothing', async () => {
		const none = await buildBusinessReview(db, { now: NOW, zone: 'UTC', range: '30d', user: admin });
		expect(none.findings.some((x) => x.key.startsWith('spend'))).toBe(false);
		expect(none.skipped.some((x) => x.key === 'spend')).toBe(false);
		const ids: number[] = [];
		for (let i = 0; i < 5; i++) ids.push(await contact(`w${i}`, 'webinar', at(20)));
		await spend('webinar', '2026-06-01', '2026-06-10', '1000');
		for (const who of ids.slice(0, 4)) await win(who, at(10), 1000);
		const few = await buildBusinessReview(db, { now: NOW, zone: 'UTC', range: '30d', user: admin });
		expect(few.skipped).toContainEqual({ key: 'spend', text: SPEND_FEW_WINS_TEXT });
		await win(ids[4]!, at(10), 1000);
		const r = await buildBusinessReview(db, { now: NOW, zone: 'UTC', range: '30d', user: admin });
		expect(r.findings.find((x) => x.key === 'spend_best_return')).toMatchObject({
			level: 'good',
			headline: 'webinar returned 5 times its spend: 5,000.00 won on 1,000.00 spent.'
		});
	});
});

describe('admins only', () => {
	it('members are refused on the page, the report, the CSV, the API and the assistant', async () => {
		await spend('podcast', '2026-04-01', '2026-04-30', '1500');
		// The spend page and its actions.
		expect(await status(loadSpend(pageEvent(memberUser)))).toBe(403);
		expect(await status(spendActions.add(post('add', { start_date: '2026-03-01', end_date: '2026-03-02', channel: 'ads', amount: '1' }, memberUser)))).toBe(403);
		expect(await status(spendActions.preview(post('preview', { csv: 'from,to,channel,amount' }, memberUser)))).toBe(403);
		const [entry] = await listSpend(db);
		const changed = { id: String(entry!.id), start_date: '2026-04-01', end_date: '2026-04-30', channel: 'podcast', amount: '1' };
		expect(await status(spendActions.edit(post('edit', changed, memberUser)))).toBe(403);
		expect(await status(spendActions.delete(post('delete', { id: String(entry!.id) }, memberUser)))).toBe(403);
		const csv1 = 'from,to,channel,amount\n2026-03-01,2026-03-02,ads,1';
		const seen = await previewSpendCsv(db, csv1);
		if ('error' in seen) throw new Error(seen.error);
		expect(await status(spendActions.import(post('import', { csv: csv1, expected: seen.addHash, confirm: '1' }, memberUser)))).toBe(403);
		expect(await listSpend(db)).toEqual([entry]);
		// The report: no library row, the page and the CSV 404, a run says Admins only.
		expect((await builtInsFor(db, member)).map((d) => d.key)).not.toContain('return-on-spend');
		await expect(report('return-on-spend', RANGE, member)).rejects.toThrow(/Admins only/);
		const pageUrl = new URL(`https://crm.test/reports/b/return-on-spend`);
		const page = { request: new Request(pageUrl), url: pageUrl, params: { key: 'return-on-spend' }, locals: { user: memberUser }, platform: { env }, depends: () => {} } as any;
		expect(await status(loadBuiltIn(page))).toBe(404);
		const csvUrl = new URL(`https://crm.test/reports/b/return-on-spend.csv?${RANGE}`);
		const csv = (user: { id: number; role: 'admin' | 'member' }) =>
			builtInCsvGET({ request: new Request(csvUrl), url: csvUrl, params: { key: 'return-on-spend' }, locals: { user }, platform: { env } } as any);
		expect(await status(csv(memberUser))).toBe(404);
		expect(await (await csv(adminUser)).text()).toMatch(/podcast/);
		// The API runs every key as a member.
		const k = await generateApiKey();
		await run(`INSERT INTO api_keys (label, token_hash, token_prefix, token_last4, scope) VALUES ('ms880', ?, ?, ?, 'read')`, k.tokenHash, k.prefix, k.last4);
		const apiUrl = new URL(`https://crm.test/api/v1/reports/builtin:return-on-spend/run?${RANGE}`);
		const res = await runRefGET({ request: new Request(apiUrl, { headers: { authorization: `Bearer ${k.token}` } }), url: apiUrl, params: { ref: 'builtin:return-on-spend' }, platform: { env } } as any);
		expect(res.status).toBe(403);
		expect(JSON.stringify(await res.json())).not.toMatch(/1500|podcast/);
		// The assistant: not listed for a member and refused; an admin reads it. No tool writes spend.
		const ctx = (role: 'admin' | 'member') =>
			({
				db,
				user: { id: role === 'admin' ? 1 : 0, github_login: `${PREFIX}${role}`, name: null, avatar_url: null, role, tourSeen: true, navLayout: 'top', passwordSetAt: null, mustChangePassword: false },
				baseUrl: 'https://app.test',
				now: NOW
			}) as unknown as ToolContext;
		const listed = await runTool(ctx('member'), 'list_reports', {});
		expect(listed.content).not.toContain('builtin:return-on-spend');
		const refused = await runTool(ctx('member'), 'get_report_results', { report: 'builtin:return-on-spend' });
		expect(refused).toMatchObject({ ok: false, content: expect.stringMatching(/Admins only/) });
		const read = await runTool(ctx('admin'), 'get_report_results', { report: 'builtin:return-on-spend', params: { range: 'custom', from: '2026-03-01', to: '2026-06-14' } });
		expect(read.ok).toBe(true);
		expect(read.content).toMatch(/podcast/);
		const { TOOLS } = await import('../src/lib/server/ai/tools/index');
		expect(TOOLS.map((t) => t.name).filter((n) => /spend/.test(n))).toEqual([]);
	});

	it('an admin loads the page with the sources by their plain names', async () => {
		await contact('s1', 'luma');
		await spend('podcast', '2026-04-01', '2026-04-30', '1500');
		const data = (await loadSpend(pageEvent(adminUser))) as { entries: { channel: string; channelLabel: string }[]; channels: { value: string; label: string }[] };
		expect(data.channels).toContainEqual(expect.objectContaining({ value: 'luma', label: 'Event (Luma)' }));
		expect(data.channels).toContainEqual(expect.objectContaining({ value: 'podcast', contacts: 0 }));
		expect(data.entries[0]).toMatchObject({ channel: 'podcast', channelLabel: 'podcast' });
	});
});

describe('CSV', () => {
	const FILE = [
		'From,To,Channel,Amount,Label',
		'2026-03-01,2026-03-31,ads,"1,250.00",March ads',
		'2026-03-01,2026-03-31,ads,1250,March ads',
		'2026-04-01,2026-04-30,Event (Luma),300,',
		'2026-05-01,2026-05-31,ads,-5,'
	].join('\n');

	async function addHash(text: string): Promise<string> {
		const preview = await previewSpendCsv(db, text);
		if ('error' in preview) throw new Error(preview.error);
		return preview.addHash;
	}

	it('the confirm step refuses other rows than the preview showed, even as many', async () => {
		const file = 'from,to,channel,amount\n2026-03-01,2026-03-01,ads,1\n2026-03-02,2026-03-02,ads,2';
		await spend('ads', '2026-03-01', '2026-03-01', '1');
		const hash = await addHash(file);
		// One row will be added; meanwhile the other entry goes and that row's own entry arrives: still one.
		await run('DELETE FROM marketing_spend');
		await spend('ads', '2026-03-02', '2026-03-02', '2');
		expect(await importSpendCsv(db, file, hash, null)).toMatchObject({ ok: false, error: expect.stringMatching(/changed since the preview/), preview: { add: 1 } });
		expect(await listSpend(db)).toHaveLength(1);
		expect(await importSpendCsv(db, file, await addHash(file), null)).toMatchObject({ ok: true, added: 1 });
	});

	it('the text that was read comes back, from a file and with a problem too, and the page puts it in the box', async () => {
		const sent = post('preview', {});
		const body = new FormData();
		body.set('csv', 'old text');
		body.set('file', new File(['from,to,channel,amount\n2026-03-01,2026-03-01,"ads,1'], 'spend.csv', { type: 'text/csv' }));
		const res = await spendActions.preview({ ...sent, request: new Request(sent.url, { method: 'POST', body }) });
		expect(res).toMatchObject({ status: 400, data: { csv: 'from,to,channel,amount\n2026-03-01,2026-03-01,"ads,1' } });
		expect(spendPage).toContain('csvText = result.data.csv');
		expect(spendPage).toContain('{#key fileRound}<input id="csv-file"');
	});

	it('reads quotes and blank lines, with the line each row starts on', () => {
		expect(parseCsvRows('a,"b, c"\r\n\r\n"say ""hi""",d\n')).toEqual({
			rows: [
				{ line: 1, cells: ['a', 'b, c'] },
				{ line: 3, cells: ['say "hi"', 'd'] }
			],
			openQuote: null
		});
		// A cell over two lines, old Mac line ends.
		expect(parseCsvRows('a\r\r"x\ry"\rz').rows.map((r) => r.line)).toEqual([1, 3, 5]);
	});

	it('the preview shows the file’s own line numbers, and a file that ends inside quotes is refused', async () => {
		const preview = await previewSpendCsv(db, 'from,to,channel,amount,note\n\n2026-03-01,2026-03-01,ads,1,"two\nlines"\n\n2026-03-02,2026-03-02,ads,1,');
		if ('error' in preview) throw new Error(preview.error);
		expect(preview.rows.map((r) => r.line)).toEqual([3, 6]);
		const open = await spendActions.preview(post('preview', { csv: 'from,to,channel,amount\n2026-03-01,2026-03-01,"ads,1\n2026-03-02,2026-03-02,ads,1' }));
		expect(open).toMatchObject({ status: 400, data: { op: 'csv', error: expect.stringMatching(/ends inside quotes that start on line 2/) } });
	});

	it('the same file confirmed twice at once is saved once, and each answer gives its real count', async () => {
		const hash = await addHash(FILE);
		const both = await Promise.all([importSpendCsv(db, FILE, hash, null), importSpendCsv(db, FILE, hash, null)]);
		expect(both.reduce((n, r) => n + (r.ok ? r.added : 0), 0)).toBe(2);
		expect(await listSpend(db)).toHaveLength(2);
	});

	it('the preview says what each row will do and saves nothing; loading the file twice is noticed', async () => {
		await contact('s1', 'luma');
		const preview = await previewSpendCsv(db, FILE);
		if ('error' in preview) throw new Error(preview.error);
		expect(preview.rows.map((r) => r.status)).toEqual(['add', 'repeat', 'add', 'error']);
		expect(preview.rows[2]!.entry).toMatchObject({ channel: 'luma', amount_minor: 30000 });
		expect(preview.rows[0]!.reason).toMatch(/No contact has this source yet/);
		expect(preview.rows[3]!.reason).toBe('The amount can’t be below zero.');
		expect(preview).toMatchObject({ add: 2, repeat: 1, problems: 1, duplicate: 0, loadedBefore: false });
		expect((await db.prepare('SELECT COUNT(*) AS n FROM marketing_spend').first<{ n: number }>())!.n).toBe(0);

		const added = await spendActions.import(post('import', { csv: FILE, expected: preview.addHash, confirm: '1' }));
		expect(added).toMatchObject({ ok: 'Added 2 entries.' });
		expect((await db.prepare('SELECT COUNT(*) AS n FROM marketing_spend').first<{ n: number }>())!.n).toBe(2);

		const again = await spendActions.preview(post('preview', { csv: FILE }));
		expect(again).toMatchObject({ preview: { add: 0, duplicate: 3, problems: 1, loadedBefore: true } });
		const twice = await importSpendCsv(db, FILE, preview.addHash, null);
		expect(twice).toMatchObject({ ok: false, error: expect.stringMatching(/changed since the preview/) });
		expect((await db.prepare('SELECT COUNT(*) AS n FROM marketing_spend').first<{ n: number }>())!.n).toBe(2);
	});

	it('nothing is added without the confirm step, and a bad header says what is missing', async () => {
		expect(await spendActions.import(post('import', { csv: FILE, expected: '2' }))).toMatchObject({ status: 400, data: { error: expect.stringMatching(/Preview the file first/) } });
		expect(await previewSpendCsv(db, 'date,channel\n2026-03-01,ads')).toEqual({ error: 'The first line must name the columns. Missing: from, to, amount.' });
		expect((await db.prepare('SELECT COUNT(*) AS n FROM marketing_spend').first<{ n: number }>())!.n).toBe(0);
	});
});
