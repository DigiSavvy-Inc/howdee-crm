// #834: pipeline and money built-in reports, the daily pipeline value snapshot and who sees what.
// One fixed clock: Date is faked to NOW and NOW is passed everywhere.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { builtInByKey, builtInsFor, resolveParams, runBuiltIn } from '../src/lib/server/reports/builtins';
import { pivotHistory, snapshotReportHistory } from '../src/lib/server/reports/history';
import { generateApiKey } from '../src/lib/server/api-keys';
import { createReport, listBuiltInPins, setBuiltInPin } from '../src/lib/server/reports/store';
import { parseReportSpec } from '../src/lib/report-spec';
import { actions as builtInActions, load as loadBuiltIn } from '../src/routes/reports/b/[key]/+page.server';
import { load as loadHome } from '../src/routes/reports/+page.server';
import { GET as builtInCsvGET } from '../src/routes/reports/b/[key].csv/+server';
import { GET as runRefGET } from '../src/routes/api/v1/reports/[ref]/run/+server';
import { stageConversion, winRate } from '../src/lib/server/pipeline-insights';
import { loadPipelineSummary } from '../src/lib/server/pipeline-dashboard';
import { lostReasonGroup } from '../src/lib/pipeline';

const db = (env as { DB: D1Database }).DB;
const PREFIX = 'rp834-';
const NOW = new Date('2026-06-15T19:00:00Z'); // Monday 15 June, 12:00 in Los Angeles
const DAY = 86_400_000;
const admin = { role: 'admin' as const };
const member = { role: 'member' as const };

function at(daysAgo: number): string {
	return new Date(NOW.getTime() - daysAgo * DAY).toISOString().slice(0, 19).replace('T', ' ');
}

type Stages = { lead: number; qualified: number; proposal: number; won: number; lost: number };
let stage: Stages;

async function run(sql: string, ...binds: unknown[]) {
	await db.prepare(sql).bind(...binds).run();
}

async function cleanup() {
	const mine = `(SELECT id FROM contacts WHERE email LIKE '${PREFIX}%')`;
	await db.batch([
		db.prepare('DELETE FROM zoho_payments'),
		db.prepare('DELETE FROM zoho_invoices'),
		db.prepare('DELETE FROM company_zoho_contacts'),
		db.prepare(`DELETE FROM company_metrics WHERE company_id IN (SELECT id FROM companies WHERE name LIKE '${PREFIX}%')`),
		db.prepare(`DELETE FROM companies WHERE name LIKE '${PREFIX}%'`),
		db.prepare(`DELETE FROM integration_secrets WHERE provider = 'zoho_books'`),
		db.prepare(`DELETE FROM app_state WHERE key IN ('zoho_books_org', 'timezone', 'report_history_day', 'reports_pinned_builtins')`),
		db.prepare(`DELETE FROM api_keys WHERE label = 'rp834'`),
		db.prepare(`DELETE FROM reports WHERE name LIKE 'rp834-%'`),
		db.prepare('DELETE FROM pipeline_value_daily'),
		db.prepare('DELETE FROM pipeline_history'),
		db.prepare('DELETE FROM pipeline_cards'),
		db.prepare('DELETE FROM pipeline_stages'),
		db.prepare(`DELETE FROM contact_engagement WHERE contact_id IN ${mine}`),
		db.prepare(`DELETE FROM contacts WHERE email LIKE '${PREFIX}%'`),
		db.prepare(`DELETE FROM users WHERE github_login LIKE '${PREFIX}%'`)
	]);
}

async function stageRow(name: string, position: number, kind: string, probability: number | null): Promise<number> {
	const r = await db
		.prepare(`INSERT INTO pipeline_stages (name, color, position, kind, probability) VALUES (?, 'muted', ?, ?, ?) RETURNING id`)
		.bind(name, position, kind, probability)
		.first<{ id: number }>();
	return r!.id;
}

async function contact(name: string, archived = false): Promise<number> {
	const r = await db
		.prepare(`INSERT INTO contacts (email, name, archived_at) VALUES (?, ?, ?) RETURNING id`)
		.bind(`${PREFIX}${name}@x.example`, name, archived ? '2026-06-01 00:00:00' : null)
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

type CardOpts = { value?: number | null; owner?: number | null; close?: string | null; step?: string | null; due?: string | null; reason?: string | null };
async function card(contactId: number, stageId: number, o: CardOpts = {}) {
	await run(
		`INSERT INTO pipeline_cards (contact_id, stage_id, value, owner_user_id, expected_close_on, next_step, next_step_due_on, lost_reason, entered_stage_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		contactId,
		stageId,
		o.value ?? null,
		o.owner ?? null,
		o.close ?? null,
		o.step ?? null,
		o.due ?? null,
		o.reason ?? null,
		at(1)
	);
}

async function hist(contactId: number, from: number | null, to: number | null, daysAgo: number, note: string | null = null) {
	await run(
		`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, note, created_at) VALUES (?, ?, ?, 'user', ?, ?)`,
		contactId,
		from,
		to,
		note,
		at(daysAgo)
	);
}

let una: number;
let bo: number;

/**
 * Current 90 days: ann won (added 20d, won 10d), bob lost "Price: too costly" (card), dan lost with
 * the reason only in the history note and no card today, gus lost with no reason (won 120d ago,
 * lost 30d ago). Previous 90 days: eve won (20 days to close), fay lost, gus won (30 days).
 * Open today: cat Lead 2000 (Una), jay Lead 1000 (Bo), hal Proposal 4000, ivy Qualified (no
 * value), zed Lead 9999 but archived.
 */
async function seed() {
	una = await user('una', 'Una');
	bo = await user('bo', 'Bo');
	const ann = await contact('ann');
	await hist(ann, null, stage.lead, 20);
	await hist(ann, stage.lead, stage.proposal, 15);
	await hist(ann, stage.proposal, stage.won, 10);
	await card(ann, stage.won, { value: 1000, owner: una });
	const bob = await contact('bob');
	await hist(bob, null, stage.lead, 40);
	await hist(bob, stage.lead, stage.lost, 5, 'Lost reason: Price: too costly');
	await card(bob, stage.lost, { value: 500, owner: bo, reason: 'Price: too costly' });
	const cat = await contact('cat');
	await hist(cat, null, stage.lead, 30);
	await card(cat, stage.lead, { value: 2000, owner: una, close: '2026-06-20', step: 'Call', due: '2026-06-10' });
	const dan = await contact('dan');
	await hist(dan, null, stage.qualified, 50);
	await hist(dan, stage.qualified, stage.lost, 45, 'Lost reason: Timing');
	await hist(dan, stage.lost, null, 44);
	const eve = await contact('eve');
	await hist(eve, null, stage.lead, 120);
	await hist(eve, stage.lead, stage.won, 100);
	await card(eve, stage.won, { value: 300 });
	const fay = await contact('fay');
	await hist(fay, null, stage.lead, 130);
	await hist(fay, stage.lead, stage.lost, 110);
	await card(fay, stage.lost, {});
	const gus = await contact('gus');
	await hist(gus, null, stage.lead, 150);
	await hist(gus, stage.lead, stage.won, 120);
	await hist(gus, stage.won, stage.lost, 30);
	await card(gus, stage.lost, { value: 700 });
	const hal = await contact('hal');
	await card(hal, stage.proposal, { value: 4000, close: '2026-07-10', step: 'Send quote', due: '2026-06-19' });
	const ivy = await contact('ivy');
	await card(ivy, stage.qualified, { step: 'Later', due: '2026-06-23' });
	const jay = await contact('jay');
	await card(jay, stage.lead, { value: 1000, owner: bo, close: '2026-06-05', step: 'Demo', due: '2026-06-15' });
	const zed = await contact('zed', true);
	await card(zed, stage.lead, { value: 9999, close: '2026-06-20', step: 'Ghost', due: '2026-06-01' });
}

async function connectZoho(org = '{"id":"1","name":"Org","currency_code":"USD"}') {
	await db.batch([
		db.prepare(`INSERT INTO integration_secrets (provider, blob, last4, set_at) VALUES ('zoho_books', 'v1.SEALED', 'abcd', '2026-06-01 00:00:00')`),
		db.prepare(`INSERT INTO app_state (key, value) VALUES ('zoho_books_org', ?)`).bind(org)
	]);
}

/** A company linked to a Zoho customer. `synced: null` = its first full sync hasn't finished; `mirrorFrom: null` = a link from before mirror_from. */
async function company(
	name: string,
	zohoId: string,
	o: { mirrorFrom?: string | null; synced?: string | null } = {}
): Promise<number> {
	const r = await db.prepare(`INSERT INTO companies (name) VALUES (?) RETURNING id`).bind(`${PREFIX}${name}`).first<{ id: number }>();
	const synced = o.synced === undefined ? '2026-06-14 08:30:00' : o.synced;
	const cursor = synced ? '2026-06-14T08:20:00.000Z' : null;
	await run(
		`INSERT INTO company_zoho_contacts (company_id, zoho_contact_id, contact_name, linked_at, invoices_cursor, payments_cursor, last_synced_at, mirror_from)
		 VALUES (?, ?, ?, '2026-06-01 09:00:00', ?, ?, ?, ?)`,
		r!.id,
		zohoId,
		name,
		cursor,
		cursor,
		synced,
		o.mirrorFrom === undefined ? (synced ? '2024-06-01' : null) : o.mirrorFrom
	);
	return r!.id;
}

async function invoice(id: string, zohoId: string, date: string, total: number, balance: number, currency: string | null, status = 'sent') {
	await run(
		`INSERT INTO zoho_invoices (invoice_id, zoho_contact_id, invoice_number, status, date, due_date, total, balance, currency_code)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		id,
		zohoId,
		id,
		status,
		date,
		date,
		total,
		balance,
		currency
	);
}

async function payment(id: string, zohoId: string, date: string, amount: number, currency: string) {
	await run(
		`INSERT INTO zoho_payments (payment_id, zoho_contact_id, payment_number, date, amount, currency_code) VALUES (?, ?, ?, ?, ?, ?)`,
		id,
		zohoId,
		id,
		date,
		amount,
		currency
	);
}

async function seedMoney() {
	await connectZoho();
	const acme = await company('acme', 'zc-acme');
	const beta = await company('beta', 'zc-beta', { mirrorFrom: '2024-05-01', synced: '2026-06-14 07:00:00' });
	const gamma = await company('gamma', 'zc-gamma', { mirrorFrom: '2024-06-10' }); // the latest start: the history starts here
	// This 90 days (17 Mar to 15 Jun 2026).
	await invoice('inv1', 'zc-acme', '2026-05-10', 1000, 0, 'USD', 'paid');
	await invoice('inv2', 'zc-acme', '2026-06-02', 500, 500, 'USD', 'overdue');
	await invoice('inv3', 'zc-acme', '2026-06-05', 300, 300, 'EUR');
	await invoice('inv4', 'zc-acme', '2026-06-06', 999, 999, 'USD', 'draft');
	await invoice('inv6', 'zc-beta', '2026-04-01', 400, 400, 'USD');
	await invoice('inv8', 'zc-gamma', '2026-05-01', 50, 0, 'USD', 'paid');
	await payment('p1', 'zc-acme', '2026-05-20', 1000, 'USD');
	await payment('p2', 'zc-acme', '2026-06-03', 50, 'EUR');
	await payment('p4', 'zc-gamma', '2026-05-02', 50, 'USD');
	// The 3 calendar months before (17 Dec 2025 to 15 Mar 2026).
	await invoice('inv5', 'zc-acme', '2026-01-10', 200, 0, 'USD', 'paid');
	await invoice('inv7', 'zc-acme', '2026-02-10', 600, 0, 'USD', 'paid');
	await payment('p3', 'zc-acme', '2026-01-20', 200, 'USD');
	await db.batch([
		db
			.prepare(
				`INSERT INTO company_metrics (company_id, ar_outstanding, ar_overdue, billing_currency, last_payment_at, zoho_synced_at)
				 VALUES (?, 500, 500, 'USD', '2026-06-03', '2026-06-14 08:30:00')`
			)
			.bind(acme),
		db
			.prepare(`INSERT INTO company_metrics (company_id, ar_outstanding, ar_overdue, billing_currency, zoho_synced_at) VALUES (?, 400, 400, 'USD', '2026-06-13 07:00:00')`)
			.bind(beta),
		db
			.prepare(
				`INSERT INTO company_metrics (company_id, ar_outstanding, ar_overdue, billing_currency, last_payment_at, zoho_synced_at)
				 VALUES (?, 0, 0, 'USD', '2026-05-02', '2026-06-14 08:30:00')`
			)
			.bind(gamma)
	]);
	return { acme, beta, gamma };
}

async function report(key: string, query = '', viewer: { role: 'admin' | 'member' } = admin) {
	const def = builtInByKey(key)!;
	expect(def, key).toBeTruthy();
	return await runBuiltIn(db, def, resolveParams(def, new URLSearchParams(query), NOW), viewer, NOW);
}

/** A read-scope Data API key: an API key runs every report as a member. */
async function apiKey(): Promise<string> {
	const k = await generateApiKey();
	await run(`INSERT INTO api_keys (label, token_hash, token_prefix, token_last4, scope) VALUES ('rp834', ?, ?, ?, 'read')`, k.tokenHash, k.prefix, k.last4);
	return k.token;
}

async function apiRun(token: string, key: string, query = ''): Promise<{ status: number; body: any }> {
	const url = new URL(`https://crm.test/api/v1/reports/builtin:${key}/run${query}`);
	const event = { request: new Request(url, { headers: { authorization: `Bearer ${token}` } }), url, params: { ref: `builtin:${key}` }, platform: { env } } as any;
	const res = await runRefGET(event);
	return { status: res.status, body: await res.json() };
}

const memberUser = { id: 0, role: 'member' as const };

/** The CSV route as a signed-in member (or `user`): the text, or the refusal's status and message. */
async function memberCsv(key: string, query = '', user: { id: number; role: 'admin' | 'member' } = memberUser): Promise<{ status: number; text: string }> {
	const url = new URL(`https://crm.test/reports/b/${key}.csv${query}`);
	const event = { request: new Request(url), url, params: { key }, locals: { user }, platform: { env } } as any;
	try {
		const res = await builtInCsvGET(event);
		return { status: res.status, text: await res.text() };
	} catch (err) {
		const e = err as { status?: number; body?: { message?: string } };
		if (typeof e.status !== 'number') throw err;
		return { status: e.status, text: e.body?.message ?? '' };
	}
}

/** Keys that carry money or deal value; none may reach a member. */
const VALUE_KEYS = ['value', 'weighted', 'weighted_excluded', 'open_value', 'value_known', 'total_value', 'weighted_value', 'outstanding', 'overdue', 'invoiced', 'paid'];
/** The money figures the seeds hold (values, weighted values and their sums); none may reach a member. */
const MONEY_FIGURES = ['9999', '4000', '3000', '7000', '2300', '2000', '1000', '500', '700', '300'];

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	await cleanup();
	stage = {
		lead: await stageRow('Lead', 0, 'open', 10),
		qualified: await stageRow('Qualified', 1, 'open', 25),
		proposal: await stageRow('Proposal', 2, 'open', 50),
		won: await stageRow('Won', 3, 'won', null),
		lost: await stageRow('Lost', 4, 'lost', null)
	};
	await run(`INSERT INTO app_state (key, value) VALUES ('timezone', 'America/Los_Angeles')`);
});

afterEach(() => {
	vi.useRealTimers();
});

afterAll(async () => {
	await cleanup();
	await run(
		`INSERT INTO pipeline_stages (name, color, position, kind) VALUES
		 ('Lead','muted',0,'open'),('Qualified','viz-3',1,'open'),('Proposal','viz-2',2,'open'),
		 ('Negotiation','viz-1',3,'open'),('Won','success',4,'won'),('Lost','danger',5,'lost')`
	);
});

describe('win rate', () => {
	it('counts each deal once by its outcome at the end of each window, and compares', async () => {
		await seed();
		const result = await report('win-rate');
		expect(result.rows).toEqual([{ scope: 'Closed in the range', won: 1, lost: 3, win_rate: 25, avg_days_to_close: 10 }]);
		// gus was won in the previous window and lost in this one: a win there, a loss here.
		expect(result.compare).toMatchObject({ mode: 'keyed', key: 'scope', nothing: false });
		expect(result.compare!.rows[0]).toEqual({
			won: { previous: 2, change: -50 },
			lost: { previous: 1, change: 200 },
			win_rate: { previous: 67, change: -42 },
			avg_days_to_close: { previous: 25, change: -60 }
		});
		expect(result.compare!.metrics.find((m) => m.key === 'avg_days_to_close')!.better).toBe('down');
		expect(result.compare!.metrics.find((m) => m.key === 'lost')!.better).toBe('down');
		// The Dashboard reads the same function for the last 90 days.
		expect(await winRate(db, NOW)).toEqual({ days: 90, won: 1, lost: 3, rate: 25, avg_days_to_close: 10 });
	});

	it('turns comparison off with p_compare=off; a member gets the same numbers', async () => {
		await seed();
		const off = await report('win-rate', 'p_compare=off');
		expect(off.compare).toBeUndefined();
		expect(off.rows).toEqual([{ scope: 'Closed in the range', won: 1, lost: 3, win_rate: 25, avg_days_to_close: 10 }]);
		const asMember = await report('win-rate', '', member);
		expect(asMember.rows).toEqual(off.rows);
	});
});

describe('stage conversion', () => {
	it('entered, moved forward, lost and still there per open stage, compared by stage id', async () => {
		await seed();
		const result = await report('stage-conversion');
		expect(result.rows).toEqual([
			{ stage: 'Lead', entered: 3, moved_on: 1, lost: 1, still_there: 1, conversion_rate: 33 },
			{ stage: 'Qualified', entered: 1, moved_on: 0, lost: 1, still_there: 0, conversion_rate: 0 },
			{ stage: 'Proposal', entered: 1, moved_on: 1, lost: 0, still_there: 0, conversion_rate: 100 }
		]);
		expect(result.rowKeys).toEqual([String(stage.lead), String(stage.qualified), String(stage.proposal)]);
		const c = result.compare!;
		expect(c.mode).toBe('keyed');
		expect(c.rows[0]).toEqual({
			entered: { previous: 3, change: 0 },
			moved_on: { previous: 2, change: -50 },
			lost: { previous: 1, change: 0 },
			conversion_rate: { previous: 67, change: -34 }
		});
		expect(c.rows[1]).toMatchObject({ entered: { previous: 0, change: 'new' }, conversion_rate: { previous: null, change: 'no_data' } });
		expect(c.notComparable.map((n) => n.key)).toEqual(['still_there']);
		// The Dashboard card's numbers are the same function over the last 90 days.
		const dash = await stageConversion(db, NOW);
		expect(dash.map((s) => [s.name, s.entered, s.moved_on, s.rate])).toEqual([
			['Lead', 3, 1, 33],
			['Qualified', 1, 0, 0],
			['Proposal', 1, 1, 100]
		]);
	});
});

describe('lost reasons', () => {
	it('groups by the picked reason, value only for current deals and only for admins', async () => {
		expect(lostReasonGroup('Price: too costly')).toBe('Price');
		expect(lostReasonGroup('They vanished')).toBe('Written in');
		expect(lostReasonGroup(null)).toBe('No reason given');
		await seed();
		const result = await report('lost-reasons');
		expect(result.rows).toEqual([
			{ reason: 'Price', lost: 1, value: 500, value_known: 1 },
			{ reason: 'Timing', lost: 1, value: 0, value_known: 0 },
			{ reason: 'No reason given', lost: 1, value: 700, value_known: 1 }
		]);
		expect(result.compare!.rows).toEqual([
			{ lost: { previous: 0, change: 'new' } },
			{ lost: { previous: 0, change: 'new' } },
			{ lost: { previous: 1, change: 0 } }
		]);
		expect(result.compare!.notComparable.map((n) => n.key)).toEqual(['value', 'value_known']);

		const asMember = await report('lost-reasons', '', member);
		expect(asMember.columns.map((c) => c.key)).toEqual(['reason', 'lost']);
		expect(asMember.rows).toEqual([
			{ reason: 'Price', lost: 1 },
			{ reason: 'Timing', lost: 1 },
			{ reason: 'No reason given', lost: 1 }
		]);
		expect(asMember.compare!.notComparable).toEqual([]);
		expect(JSON.stringify(asMember)).not.toMatch(/"value/);
	});
});

describe('deals by owner', () => {
	it('open deals today and closes in the range under the owner on the card today', async () => {
		await seed();
		const result = await report('deals-by-owner');
		expect(result.compare).toBeUndefined();
		expect(result.rows).toEqual([
			{ owner: 'No owner', open_deals: 2, open_value: 4000, won: 0, lost: 1 },
			{ owner: 'Una', open_deals: 1, open_value: 2000, won: 1, lost: 0 },
			{ owner: 'Bo', open_deals: 1, open_value: 1000, won: 0, lost: 1 },
			// #888: no open deal with a value: blank, not 0.
			{ owner: 'No card today', open_deals: 0, open_value: null, won: 0, lost: 1 }
		]);
		const asMember = await report('deals-by-owner', '', member);
		expect(asMember.columns.map((c) => c.key)).toEqual(['owner', 'open_deals', 'won', 'lost']);
		expect(JSON.stringify(asMember)).not.toMatch(/open_value/);
	});
});

describe('next steps due', () => {
	it('overdue, today and the next 7 days; later, closed and archived left out', async () => {
		await seed();
		const result = await report('next-steps-due');
		expect(result.rows).toEqual([
			{ contact: 'cat', email: `${PREFIX}cat@x.example`, next_step: 'Call', next_step_due_on: '2026-06-10', status: 'Overdue', stage: 'Lead', owner: 'Una' },
			{ contact: 'jay', email: `${PREFIX}jay@x.example`, next_step: 'Demo', next_step_due_on: '2026-06-15', status: 'Today', stage: 'Lead', owner: 'Bo' },
			{ contact: 'hal', email: `${PREFIX}hal@x.example`, next_step: 'Send quote', next_step_due_on: '2026-06-19', status: 'Upcoming', stage: 'Proposal', owner: null }
		]);
		expect(result.links?.contact?.[0]).toMatch(/^\/contacts\/\d+#pipeline$/);
		expect(result.compare).toBeUndefined();
	});
});

describe('pipeline forecast', () => {
	it('buckets by expected close in Settings → Timezone; value for admins only', async () => {
		await seed();
		const result = await report('pipeline-forecast');
		expect(result.rows).toEqual([
			{ bucket: 'This month (to 2026-06-30, overdue included)', deals: 2, value: 3000, weighted: 300, weighted_excluded: 0 },
			{ bucket: 'Next month (to 2026-07-31)', deals: 1, value: 4000, weighted: 2000, weighted_excluded: 0 },
			{ bucket: 'Later', deals: 0, value: 0, weighted: 0, weighted_excluded: 0 },
			{ bucket: 'No expected close date', deals: 1, value: 0, weighted: 0, weighted_excluded: 1 }
		]);
		// The buckets add up to the Dashboard's open deals, open value and weighted pipeline.
		const summary = await loadPipelineSummary(db, NOW);
		expect([summary.open_count, summary.open_value, summary.weighted_value]).toEqual([4, 7000, 2300]);
		const asMember = await report('pipeline-forecast', '', member);
		expect(asMember.columns.map((c) => c.key)).toEqual(['bucket', 'deals']);
		expect(asMember.rows.map((r) => r.deals)).toEqual([2, 1, 0, 1]);
		const plain = await report('pipeline-forecast', 'p_compare=previous');
		expect(plain.compare).toBeUndefined();
		expect(plain.compareUnavailable).toBeTruthy();
	});
});

describe('daily pipeline value', () => {
	it('writes one row per open stage once a UTC day, matching the Dashboard numbers', async () => {
		await seed();
		const first = await snapshotReportHistory(db, NOW);
		expect(first).toMatchObject({ written: true, day: '2026-06-15', pipeline: 3 });
		const rows = await db
			.prepare('SELECT stage_name, open_deals, total_value, weighted_value FROM pipeline_value_daily WHERE day = ? ORDER BY stage_id')
			.bind('2026-06-15')
			.all();
		expect(rows.results).toEqual([
			{ stage_name: 'Lead', open_deals: 2, total_value: 3000, weighted_value: 300 },
			{ stage_name: 'Qualified', open_deals: 1, total_value: 0, weighted_value: 0 },
			{ stage_name: 'Proposal', open_deals: 1, total_value: 4000, weighted_value: 2000 }
		]);
		// A second run the same day changes nothing, even after a card moves.
		await run('UPDATE pipeline_cards SET value = 50000 WHERE stage_id = ?', stage.proposal);
		const again = await snapshotReportHistory(db, new Date(NOW.getTime() + 3_600_000));
		expect(again.written).toBe(false);
		const count = await db.prepare('SELECT COUNT(*) AS n, SUM(total_value) AS v FROM pipeline_value_daily').first<{ n: number; v: number }>();
		expect(count).toEqual({ n: 3, v: 7000 });
		// With the stamp gone the day is replaced, never duplicated.
		await run(`DELETE FROM app_state WHERE key = 'report_history_day'`);
		expect((await snapshotReportHistory(db, NOW)).written).toBe(true);
		const after = await db.prepare('SELECT COUNT(*) AS n, SUM(total_value) AS v FROM pipeline_value_daily').first<{ n: number; v: number }>();
		expect(after).toEqual({ n: 3, v: 53000 });
	});

	it('prunes rows older than 3 years with the other history', async () => {
		await run(`INSERT INTO pipeline_value_daily (day, stage_id, stage_name, open_deals, total_value, weighted_value) VALUES ('2023-01-01', 1, 'Old', 1, 1, 1)`);
		const res = await snapshotReportHistory(db, NOW);
		expect(res.pruned).toBeGreaterThanOrEqual(1);
		expect((await db.prepare(`SELECT COUNT(*) AS n FROM pipeline_value_daily WHERE day = '2023-01-01'`).first<{ n: number }>())!.n).toBe(0);
	});

	it('the report says when history starts, keeps a deleted stage by name, and refuses value to members', async () => {
		await seed();
		await db.batch([
			db
				.prepare(
					`INSERT INTO pipeline_value_daily (day, stage_id, stage_name, open_deals, total_value, weighted_value) VALUES
					 ('2026-06-01', ?, 'Lead', 1, 500, 50), ('2026-06-01', ?, 'Proposal', 1, 4000, 2000), ('2026-06-01', 99999, 'Old stage', 1, 100, 10)`
				)
				.bind(stage.lead, stage.proposal)
		]);
		await snapshotReportHistory(db, NOW);
		const result = await report('pipeline-value-history', 'p_measure=value&p_by=day&p_days=90');
		expect(result.note).toBe('History starts on 2026-06-01, the first day the daily snapshot ran.');
		expect(result.columns.map((c) => c.label)).toEqual(['Day', 'All open stages', 'Proposal', 'Lead', 'Old stage', 'Qualified']);
		// The 13 days with no snapshot are blank rows (a gap the line breaks at), never 0.
		const blank = { total: null, [`id_${stage.proposal}`]: null, [`id_${stage.lead}`]: null, id_99999: null, [`id_${stage.qualified}`]: null };
		expect(result.rows).toHaveLength(15);
		expect(result.rows[0]).toEqual({ period: '2026-06-01', total: 4600, [`id_${stage.proposal}`]: 4000, [`id_${stage.lead}`]: 500, id_99999: 100, [`id_${stage.qualified}`]: null });
		expect(result.rows[1]).toEqual({ period: '2026-06-02', ...blank });
		expect(result.rows[13]).toEqual({ period: '2026-06-14', ...blank });
		expect(result.rows[14]).toEqual({ period: '2026-06-15', total: 7000, [`id_${stage.proposal}`]: 4000, [`id_${stage.lead}`]: 3000, id_99999: null, [`id_${stage.qualified}`]: 0 });
		expect(result.chartSeries!.points.filter((p) => p.y != null)).toEqual([
			{ x: '2026-06-01', y: 4600 },
			{ x: '2026-06-15', y: 7000 }
		]);
		expect(result.chartSeries!.points).toHaveLength(15);
		const deals = await report('pipeline-value-history', 'p_by=day&p_days=90', member);
		expect(deals.rows.map((r) => r.total)).toEqual([3, ...Array(13).fill(null), 4]);
		await expect(report('pipeline-value-history', 'p_measure=value', member)).rejects.toThrow(/admins only/i);
		await expect(report('pipeline-value-history', 'p_measure=weighted', member)).rejects.toThrow(/admins only/i);
	});

	it('reads each week and month from its newest snapshot day only: a stage deleted midweek is not counted twice', async () => {
		// Monday: Lead holds 1000. Wednesday: Lead is deleted, its card moves to Proposal. Sunday: Proposal holds 1000.
		await db.batch([
			db
				.prepare(
					`INSERT INTO pipeline_value_daily (day, stage_id, stage_name, open_deals, total_value, weighted_value) VALUES
					 ('2026-06-01', 501, 'Lead', 1, 1000, 100), ('2026-06-01', 502, 'Proposal', 0, 0, 0),
					 ('2026-06-03', 502, 'Proposal', 1, 1000, 500), ('2026-06-07', 502, 'Proposal', 1, 1000, 500),
					 ('2026-06-15', 502, 'Proposal', 2, 2500, 1250)`
				)
		]);
		const weeks = await report('pipeline-value-history', 'p_measure=value&p_by=week&p_days=90');
		// Week of 1 June from Sunday 7 June only: 1000, not 2000; the week of 8 June has no snapshot (a blank gap).
		expect(weeks.rows).toEqual([
			{ period: '2026-06-01', total: 1000, id_502: 1000 },
			{ period: '2026-06-08', total: null, id_502: null },
			{ period: '2026-06-15', total: 2500, id_502: 2500 }
		]);
		// Lead is not a series at all: it had no row on any period's newest day.
		expect(weeks.columns.map((c) => c.key)).toEqual(['period', 'total', 'id_502']);
		const months = await report('pipeline-value-history', 'p_measure=weighted&p_by=month&p_days=90');
		expect(months.rows).toEqual([{ period: '2026-06', total: 1250, id_502: 1250 }]);
		// The default (every series keeps its own newest day) is unchanged for the other history reports.
		const points = [
			{ day: '2026-06-01', id: 1, value: 5 },
			{ day: '2026-06-03', id: 2, value: 7 }
		];
		expect(pivotHistory(points, 'week').values.get('2026-06-01')).toEqual(new Map([[1, 5], [2, 7]]));
		expect(pivotHistory(points, 'week', { sameDay: true }).values.get('2026-06-01')).toEqual(new Map([[2, 7]]));
	});

	it('a member’s copy of an admin’s value pin runs as Open deals: no error card, no value', async () => {
		await seed();
		await snapshotReportHistory(db, NOW);
		await setBuiltInPin(db, 'pipeline-value-history', { measure: 'value', by: 'day', days: '90' });
		const event = (user: { id: number; role: 'admin' | 'member' }) =>
			({ request: new Request('https://crm.test/reports'), url: new URL('https://crm.test/reports'), params: {}, locals: { user }, platform: { env } }) as any;
		const asMember = await loadHome(event(memberUser));
		const card = asMember.pinned.find((c) => c.id === 'b:pipeline-value-history')!;
		expect(card.error).toBeNull();
		expect(card.href).toBe('/reports/b/pipeline-value-history?p_measure=deals&p_by=day&p_days=90');
		expect(card.result!.rows).toEqual([{ period: '2026-06-15', total: 4, [`id_${stage.lead}`]: 2, [`id_${stage.qualified}`]: 1, [`id_${stage.proposal}`]: 1 }]);
		expect(card.result!.columns.every((c) => c.format !== 'currency')).toBe(true);
		const asAdmin = await loadHome(event({ id: 0, role: 'admin' }));
		const adminCard = asAdmin.pinned.find((c) => c.id === 'b:pipeline-value-history')!;
		expect(adminCard.href).toBe('/reports/b/pipeline-value-history?p_measure=value&p_by=day&p_days=90');
		expect(adminCard.result!.rows[0]!.total).toBe(7000);
	});

	it('when the snapshots stopped, the periods since are blank up to today, so the line does not look current', async () => {
		await db
			.prepare(
				`INSERT INTO pipeline_value_daily (day, stage_id, stage_name, open_deals, total_value, weighted_value) VALUES
				 ('2026-06-01', 502, 'Proposal', 1, 1000, 500), ('2026-06-03', 502, 'Proposal', 2, 1500, 750)`
			)
			.run();
		const days = await report('pipeline-value-history', 'p_by=day&p_days=90');
		expect(days.rows).toHaveLength(15); // 1 to 15 June
		expect(days.rows[2]).toEqual({ period: '2026-06-03', total: 2, id_502: 2 });
		expect(days.rows.slice(3).every((r) => r.total === null && r.id_502 === null)).toBe(true);
		expect(days.rows[14]!.period).toBe('2026-06-15');
		const weeks = await report('pipeline-value-history', 'p_by=week&p_days=90');
		expect(weeks.rows).toEqual([
			{ period: '2026-06-01', total: 2, id_502: 2 },
			{ period: '2026-06-08', total: null, id_502: null },
			{ period: '2026-06-15', total: null, id_502: null }
		]);
	});

	it('only an admin may pin, unpin or change the pin of Pipeline value over time; a member request is refused', async () => {
		await setBuiltInPin(db, 'pipeline-value-history', { measure: 'value', by: 'day', days: '90' });
		const post = (user: { id: number; role: 'admin' | 'member' }, fields: Record<string, string>) => {
			const body = new FormData();
			for (const [k, v] of Object.entries(fields)) body.set(k, v);
			const url = new URL('https://crm.test/reports/b/pipeline-value-history?/pin');
			return { request: new Request(url, { method: 'POST', body }), url, params: { key: 'pipeline-value-history' }, locals: { user }, platform: { env } } as any;
		};
		for (const fields of [{ p_measure: 'deals', pinned: '1' }, { p_measure: 'deals', pinned: '0' }]) {
			const refused = await builtInActions.pin(post(memberUser, fields));
			expect(refused).toMatchObject({ status: 403, data: { error: 'Only an admin can pin, unpin or change the pin of this report.' } });
		}
		expect(await listBuiltInPins(db)).toEqual([{ key: 'pipeline-value-history', params: { measure: 'value', by: 'day', days: '90' } }]);
		const page = (user: { id: number; role: 'admin' | 'member' }) =>
			loadBuiltIn({
				request: new Request('https://crm.test/reports/b/pipeline-value-history?p_measure=deals'),
				url: new URL('https://crm.test/reports/b/pipeline-value-history?p_measure=deals'),
				params: { key: 'pipeline-value-history' },
				locals: { user },
				platform: { env },
				depends: () => {}
			} as any);
		expect((await page(memberUser)).builtIn!.canPin).toBe(false);
		expect((await page({ id: 0, role: 'admin' })).builtIn!.canPin).toBe(true);
		// Other pipeline reports stay pinnable by members.
		const forecast = await loadBuiltIn({
			request: new Request('https://crm.test/reports/b/pipeline-forecast'),
			url: new URL('https://crm.test/reports/b/pipeline-forecast'),
			params: { key: 'pipeline-forecast' },
			locals: { user: memberUser },
			platform: { env },
			depends: () => {}
		} as any);
		expect(forecast.builtIn!.canPin).toBe(true);
		// An admin may change it.
		await expect(builtInActions.pin(post({ id: 0, role: 'admin' }, { p_measure: 'weighted', p_by: 'week', p_days: '365', pinned: '1' }))).rejects.toMatchObject({ status: 303 });
		expect((await listBuiltInPins(db))[0]!.params.measure).toBe('weighted');
	});

	it('a member’s home skips a pinned saved report that names admin-only columns', async () => {
		const spec = parseReportSpec({ entity: 'contacts', filters: { match: 'all', rules: [] }, columns: ['email', 'pipeline_value'] });
		const saved = await createReport(db, { name: 'rp834-secret-pin', folder: 'Contacts', pinned: true, spec }, admin);
		const event = (user: { id: number; role: 'admin' | 'member' }) =>
			({ request: new Request('https://crm.test/reports'), url: new URL('https://crm.test/reports'), params: {}, locals: { user }, platform: { env } }) as any;
		const asMember = await loadHome(event(memberUser));
		expect(asMember.pinned.some((c) => c.id === saved.id)).toBe(false);
		expect(asMember.pinned.some((c) => (c.error ?? '').startsWith('Admins only'))).toBe(false);
		const asAdmin = await loadHome(event({ id: 0, role: 'admin' }));
		expect(asAdmin.pinned.find((c) => c.id === saved.id)!.error).toBeNull();
	});

	it('says there is no history yet before the first snapshot', async () => {
		const result = await report('pipeline-value-history');
		expect(result.rows).toEqual([]);
		expect(result.note).toMatch(/No history yet/);
	});
});

describe('money reports', () => {
	it('show a plain Connect state to admins when Zoho is not connected, and list it', async () => {
		for (const key of ['invoiced-paid-by-month', 'money-owed']) {
			const result = await report(key);
			expect(result.setup, key).toEqual({ text: 'Connect Zoho Books to see this report.', href: '/settings/integrations', link: 'Settings → Integrations' });
			expect(result.rows, key).toEqual([]);
			expect(result.columns, key).toEqual([]);
			expect(result.compare, key).toBeUndefined();
		}
		expect((await builtInsFor(db, admin)).map((d) => d.key)).toEqual(expect.arrayContaining(['invoiced-paid-by-month', 'money-owed', 'revenue-per-hour']));
	});

	it('invoiced and paid by month: one currency at a time, days covered, data limits stated, compared by month', async () => {
		await seedMoney();
		const result = await report('invoiced-paid-by-month', 'p_range=90d');
		expect(result.columns.map((c) => c.label)).toEqual(['Month', 'Days covered', 'Invoiced (USD)', 'Paid (USD)', 'Invoices', 'Payments']);
		// The window is 17 March 19:00 to 15 June 19:00 UTC: an invoice dated 17 March is before it, so March starts on the 18th.
		expect(result.rows).toEqual([
			{ month: '2026-03', covers: '2026-03-18 to 2026-03-31', invoiced: 0, paid: 0, invoices: 0, payments: 0 },
			{ month: '2026-04', covers: 'Whole month', invoiced: 400, paid: 0, invoices: 1, payments: 0 },
			{ month: '2026-05', covers: 'Whole month', invoiced: 1050, paid: 1050, invoices: 2, payments: 2 },
			// June ends at the oldest customer's last sync day (14 June), not today.
			{ month: '2026-06', covers: '2026-06-01 to 2026-06-14', invoiced: 500, paid: 0, invoices: 1, payments: 0 }
		]);
		expect(result.notices).toEqual([
			`Customers linked to a company only. History starts on 2024-06-10: ${PREFIX}gamma, the most recently added customer, is mirrored from then. Unlinking a company removes its invoices from past months.`,
			'Zoho last synced 2026-06-14 08:30 UTC.'
		]);
		expect(result.note).toBe('Also in EUR: pick the currency to see them');
		expect(result.secondary!.rows).toEqual([
			{ currency: 'EUR', invoiced: 300, paid: 50, invoices: 1, payments: 1 },
			{ currency: 'USD', invoiced: 1950, paid: 1050, invoices: 4, payments: 2 }
		]);
		// Months line up by position on calendar months; a month not whole in a window is partial.
		const c = result.compare!;
		expect(c).toMatchObject({ mode: 'position', key: 'month', align: 'months', shift: 3 });
		expect(c.rows[0]!.invoiced).toEqual({ previous: 0, change: 'partial' });
		expect(c.rows[1]).toEqual({
			invoiced: { previous: 200, change: 100 },
			paid: { previous: 200, change: -100 },
			invoices: { previous: 1, change: 0 },
			payments: { previous: 1, change: -100 }
		});
		expect(c.rows[2]).toEqual({
			invoiced: { previous: 600, change: 75 },
			paid: { previous: 0, change: 'new' },
			invoices: { previous: 1, change: 100 },
			payments: { previous: 0, change: 'new' }
		});
		expect(c.rows[3]!.paid).toEqual({ previous: 0, change: 'partial' });

		const eur = await report('invoiced-paid-by-month', 'p_range=90d&p_currency=eur&p_compare=off');
		expect(eur.columns[2]!.label).toBe('Invoiced (EUR)');
		expect(eur.rows[3]).toEqual({ month: '2026-06', covers: '2026-06-01 to 2026-06-14', invoiced: 300, paid: 50, invoices: 1, payments: 1 });
		expect(eur.rows.slice(0, 3).every((r) => r.invoiced === 0 && r.paid === 0)).toBe(true);
		expect(eur.note).toBe('Also in USD: pick the currency to see them');
	});

	it('months before the history starts are no data, not 0, and comparison reaching before it is refused', async () => {
		await connectZoho();
		await company('late', 'zc-late'); // mirrored from 2024-06-01
		await invoice('old', 'zc-late', '2024-03-05', 999, 0, 'USD', 'paid'); // a stray row from before the history
		await invoice('jun', 'zc-late', '2024-06-10', 250, 250, 'USD');
		await invoice('jul', 'zc-late', '2024-07-15', 100, 100, 'USD');
		const result = await report('invoiced-paid-by-month', 'p_range=custom&p_from=2024-04-01&p_to=2024-07-31');
		expect(result.rows).toEqual([
			{ month: '2024-04', covers: 'No data: history starts on 2024-06-01', invoiced: null, paid: null, invoices: null, payments: null },
			{ month: '2024-05', covers: 'No data: history starts on 2024-06-01', invoiced: null, paid: null, invoices: null, payments: null },
			{ month: '2024-06', covers: 'Whole month', invoiced: 250, paid: 0, invoices: 1, payments: 0 },
			{ month: '2024-07', covers: 'Whole month', invoiced: 100, paid: 0, invoices: 1, payments: 0 }
		]);
		expect(result.secondary!.rows).toEqual([{ currency: 'USD', invoiced: 350, paid: 0, invoices: 2, payments: 0 }]);
		expect(result.compare).toBeUndefined();
		expect(result.compareUnavailable).toBe(
			`Not compared: History starts on 2024-06-01: ${PREFIX}late, the most recently added customer, is mirrored from then. The previous period begins before that, so its earlier months hold no data.`
		);
		expect(result.notices).toEqual([
			`Customers linked to a company only. History starts on 2024-06-01: ${PREFIX}late, the most recently added customer, is mirrored from then. Unlinking a company removes its invoices from past months.`,
			'Zoho last synced 2026-06-14 08:30 UTC.'
		]);
	});

	it('leaves out a customer whose first full sync has not finished, and a pre-0153 link counts from its last sync minus 24 months', async () => {
		await connectZoho();
		await company('done', 'zc-done', { mirrorFrom: '2024-03-01', synced: '2026-06-14 08:30:00' });
		await company('fresh', 'zc-fresh', { synced: null }); // linked, never fully synced
		await company('legacy', 'zc-legacy', { mirrorFrom: null, synced: '2026-06-10 06:00:00' }); // from 2024-06-10
		await invoice('d1', 'zc-done', '2026-05-05', 100, 0, 'USD', 'paid');
		await invoice('f1', 'zc-fresh', '2026-05-06', 777, 777, 'USD');
		await invoice('l1', 'zc-legacy', '2026-05-07', 40, 0, 'USD', 'paid');
		const result = await report('invoiced-paid-by-month', 'p_range=90d&p_compare=off');
		expect(result.rows[2]).toEqual({ month: '2026-05', covers: 'Whole month', invoiced: 140, paid: 0, invoices: 2, payments: 0 });
		// The current month stops at the oldest included sync day: legacy's, 10 June.
		expect(result.rows[3]!.covers).toBe('2026-06-01 to 2026-06-10');
		expect(result.secondary!.rows).toEqual([{ currency: 'USD', invoiced: 140, paid: 0, invoices: 2, payments: 0 }]);
		expect(result.notices).toEqual([
			`Customers linked to a company only. History starts on 2024-06-10: ${PREFIX}legacy, the most recently added customer, is mirrored from then. Unlinking a company removes its invoices from past months.`,
			'1 linked customer is not synced yet and is not included.',
			`Newest Zoho sync 2026-06-14 08:30 UTC. Oldest: 2026-06-10 06:00 UTC (${PREFIX}legacy).`
		]);
		const owed = await report('money-owed');
		expect(owed.notices).toEqual([
			`Newest Zoho sync 2026-06-14 08:30 UTC. Oldest: 2026-06-10 06:00 UTC (${PREFIX}legacy). Outstanding, Overdue and Last payment are as of each company’s latest sync: Overdue counts invoices past their due date on that sync’s day, not today.`,
			'1 linked customer is not synced yet and is not included.'
		]);
	});

	it('with no customer synced yet there is no history, no rows and no comparison', async () => {
		await connectZoho();
		await company('fresh', 'zc-fresh', { synced: null });
		await invoice('f1', 'zc-fresh', '2026-05-06', 777, 777, 'USD');
		const result = await report('invoiced-paid-by-month', 'p_range=90d');
		expect(result.rows).toEqual([]);
		expect(result.compareUnavailable).toBe('Not compared: no linked Zoho Books customer is synced yet, so there is no invoice history.');
		expect(result.notices).toEqual([
			'Customers linked to a company only, and none of them is synced yet.',
			'1 linked customer is not synced yet and is not included.',
			'Zoho has not synced yet.'
		]);
	});

	it('with no base currency both compared windows use the current window’s currency; a missing code is Unknown currency', async () => {
		await connectZoho('{"id":"1","name":"Org"}');
		await company('multi', 'zc-multi');
		await invoice('e1', 'zc-multi', '2026-05-05', 300, 0, 'EUR', 'paid');
		await invoice('u1', 'zc-multi', '2026-05-06', 200, 0, 'USD', 'paid');
		await invoice('n1', 'zc-multi', '2026-05-07', 70, 70, null);
		await invoice('u0', 'zc-multi', '2026-02-10', 800, 0, 'USD', 'paid'); // previous window, USD only
		const result = await report('invoiced-paid-by-month', 'p_range=90d');
		expect(result.columns[2]!.label).toBe('Invoiced (EUR)');
		expect(result.rows[2]).toEqual({ month: '2026-05', covers: 'Whole month', invoiced: 300, paid: 0, invoices: 1, payments: 0 });
		// February had 800 in USD and nothing in EUR: compared in EUR only, never against USD.
		expect(result.compare!.rows[2]!.invoiced).toEqual({ previous: 0, change: 'new' });
		expect(JSON.stringify(result.compare)).not.toContain('800');
		expect(result.note).toBe('Also in Unknown currency, USD: pick the currency to see them');
		expect(result.secondary!.rows).toEqual([
			{ currency: 'Unknown currency', invoiced: 70, paid: 0, invoices: 1, payments: 0 },
			{ currency: 'EUR', invoiced: 300, paid: 0, invoices: 1, payments: 0 },
			{ currency: 'USD', invoiced: 200, paid: 0, invoices: 1, payments: 0 }
		]);
	});

	it('money owed: company rows and ids, base-currency roll-up, last payment in any currency, sync stated', async () => {
		const { acme, beta } = await seedMoney();
		await invoice('inv9', 'zc-beta', '2026-05-15', 80, 80, null);
		const def = builtInByKey('money-owed')!;
		expect(def.spec({}, admin).entity).toBe('companies');
		const result = await report('money-owed');
		expect(result.rows).toEqual([
			{
				name: `${PREFIX}acme`,
				outstanding: 500,
				overdue: 500,
				oldest_unpaid: '2026-06-02',
				oldest_unpaid_days: 13,
				last_payment: '2026-06-03',
				other_currencies: 'EUR 300.00'
			},
			{
				name: `${PREFIX}beta`,
				outstanding: 400,
				overdue: 400,
				oldest_unpaid: '2026-04-01',
				oldest_unpaid_days: 75,
				last_payment: null,
				other_currencies: 'Unknown currency 80.00'
			}
		]);
		expect(result.columns.find((c) => c.key === 'last_payment')!.label).toBe('Last payment (any currency)');
		expect(result.recordIds).toEqual([acme, beta]);
		expect(result.links?.name).toEqual([`/companies/${acme}`, `/companies/${beta}`]);
		expect(result.notices).toEqual([
			'Zoho last synced 2026-06-14 08:30 UTC. Outstanding, Overdue and Last payment are as of each company’s latest sync: Overdue counts invoices past their due date on that sync’s day, not today.'
		]);
		expect(result.compare).toBeUndefined();
	});

	it('the money CSVs end with their notices after a blank row; the Connect state exports its sentence', async () => {
		const adminUser = { id: 0, role: 'admin' as const };
		const waiting = await memberCsv('money-owed', '', adminUser);
		expect(waiting.status).toBe(200);
		expect(waiting.text).toBe('\uFEFFConnect Zoho Books to see this report.\r\n');
		await seedMoney();
		const owed = (await memberCsv('money-owed', '', adminUser)).text.split('\r\n');
		expect(owed.slice(-1)).toEqual(['']); // the file's final line break
		expect(owed[owed.length - 3]).toBe('');
		expect(owed[owed.length - 2]).toBe(
			'"Zoho last synced 2026-06-14 08:30 UTC. Outstanding, Overdue and Last payment are as of each company’s latest sync: Overdue counts invoices past their due date on that sync’s day, not today."'
		);
		const byMonth = (await memberCsv('invoiced-paid-by-month', '?p_range=90d', adminUser)).text.split('\r\n');
		const blank = byMonth.indexOf('');
		expect(byMonth.slice(blank + 1, blank + 3)).toEqual([
			`"Customers linked to a company only. History starts on 2024-06-10: ${PREFIX}gamma, the most recently added customer, is mirrored from then. Unlinking a company removes its invoices from past months."`,
			'Zoho last synced 2026-06-14 08:30 UTC.'
		]);
		// The comparison's lines follow the notices.
		expect(byMonth[blank + 3]).toMatch(/^"?Compared with/);
	});

	it('revenue per hour sums the base currency only, on the run’s clock, and nothing without a base currency', async () => {
		await connectZoho();
		const co = await company('rev', 'zc-rev');
		await run(`INSERT INTO company_metrics (company_id, hours_90d) VALUES (?, 10)`, co);
		await invoice('r1', 'zc-rev', '2026-03-20', 1000, 0, 'USD', 'paid'); // 87 days before NOW
		await invoice('r2', 'zc-rev', '2026-05-01', 500, 0, 'EUR', 'paid');
		await invoice('r3', 'zc-rev', '2026-05-02', 300, 0, null, 'paid');
		await invoice('r4', 'zc-rev', '2026-03-10', 9000, 0, 'USD', 'paid'); // before the 90 days
		const usd = await report('revenue-per-hour');
		expect(usd.rows).toEqual([{ name: `${PREFIX}rev`, revenue_per_hour: 100, invoiced_90d: 1000, hours_90d: 10, invoiced_12m: null }]);
		await run(`UPDATE app_state SET value = '{"id":"1","name":"Org"}' WHERE key = 'zoho_books_org'`);
		const none = await report('revenue-per-hour');
		expect(none.rows).toEqual([{ name: `${PREFIX}rev`, revenue_per_hour: null, invoiced_90d: null, hours_90d: 10, invoiced_12m: null }]);
		expect(none.note).toBe('Zoho Books has no base currency, so no invoices are summed');
	});

	it('are admin only: a member gets the same refusal on every path whether or not Zoho is connected', async () => {
		const token = await apiKey();
		const seen = async () => {
			const out: unknown[] = [];
			for (const key of ['invoiced-paid-by-month', 'money-owed']) {
				const visible = (await builtInsFor(db, member)).map((d) => d.key);
				expect(visible, key).not.toContain(key);
				let refusal = '';
				try {
					await report(key, '', member);
				} catch (err) {
					refusal = (err as Error).message;
				}
				expect(refusal, key).toBe(`Admins only: ${builtInByKey(key)!.name}. Hours, billing and pipeline value aren't available to members.`);
				const api = await apiRun(token, key);
				expect(api.status, key).toBe(403);
				const csv = await memberCsv(key);
				expect(csv.status, key).toBe(404);
				out.push(refusal, api, csv);
			}
			return out;
		};
		const disconnected = await seen();
		await seedMoney();
		const connected = await seen();
		expect(connected).toEqual(disconnected);
		expect(JSON.stringify(connected)).not.toMatch(/Zoho|Connect|Integrations/);
	});
});

describe('members, the API and CSV', () => {
	const PIPELINE_KEYS = ['pipeline-forecast', 'win-rate', 'stage-conversion', 'lost-reasons', 'deals-by-owner', 'next-steps-due', 'pipeline-value-history'];

	/** Every "key" a JSON body names, and every money figure in it (series column ids left out). */
	function leaks(body: unknown): { keys: string[]; figures: string[] } {
		const json = JSON.stringify(body).replace(/"id_\d+"/g, '"id"');
		const keys = [...json.matchAll(/"key":"([^"]+)"/g)].map((m) => m[1]!).filter((key) => VALUE_KEYS.includes(key));
		const figures = MONEY_FIGURES.filter((n) => new RegExp(`(?<![\\d.-])${n}(?![\\d])`).test(json));
		return { keys, figures };
	}

	it('an API key (a member) gets every pipeline report with no value column, figure or not-compared entry', async () => {
		await seed();
		await snapshotReportHistory(db, NOW);
		const token = await apiKey();
		for (const key of PIPELINE_KEYS) {
			const { status, body } = await apiRun(token, key);
			expect(status, key).toBe(200);
			const data = body.data;
			expect(data.columns.map((c: { key: string }) => c.key).filter((k: string) => VALUE_KEYS.includes(k)), key).toEqual([]);
			for (const row of data.rows) expect(Object.keys(row).filter((k) => VALUE_KEYS.includes(k)), key).toEqual([]);
			expect((data.compare?.not_comparable ?? []).map((n: { key: string }) => n.key).filter((k: string) => VALUE_KEYS.includes(k)), key).toEqual([]);
			expect(leaks(body), key).toEqual({ keys: [], figures: [] });
		}
		for (const measure of ['value', 'weighted']) {
			const refused = await apiRun(token, 'pipeline-value-history', `?p_measure=${measure}`);
			expect(refused.status).toBe(403);
			expect(refused.body.error).toMatch(/^Admins only/);
			expect(leaks(refused.body)).toEqual({ keys: [], figures: [] });
		}
		// The admin's run of the same reports does hold the figures the member never sees.
		const forecast = await report('pipeline-forecast');
		expect(leaks(forecast).figures).toEqual(expect.arrayContaining(['4000', '3000', '2000']));
	});

	it('a member’s CSV of every pipeline report has no value column or figure', async () => {
		await seed();
		await snapshotReportHistory(db, NOW);
		for (const key of PIPELINE_KEYS) {
			const csv = await memberCsv(key);
			expect(csv.status, key).toBe(200);
			expect(csv.text, key).not.toMatch(/value/i);
			expect(leaks(csv.text).figures, key).toEqual([]);
		}
		const refused = await memberCsv('pipeline-value-history', '?p_measure=value');
		expect(refused.status).toBe(403);
		expect(refused.text).toMatch(/^Admins only/);
	});

	it('stage conversion, next steps and win rate: a member gets exactly these rows', async () => {
		await seed();
		const stages = await report('stage-conversion', '', member);
		expect(stages.columns.map((c) => c.key)).toEqual(['stage', 'entered', 'moved_on', 'lost', 'still_there', 'conversion_rate']);
		expect(stages.columns.find((c) => c.key === 'still_there')!.label).toBe('Still there today');
		expect(stages.rows).toEqual([
			{ stage: 'Lead', entered: 3, moved_on: 1, lost: 1, still_there: 1, conversion_rate: 33 },
			{ stage: 'Qualified', entered: 1, moved_on: 0, lost: 1, still_there: 0, conversion_rate: 0 },
			{ stage: 'Proposal', entered: 1, moved_on: 1, lost: 0, still_there: 0, conversion_rate: 100 }
		]);
		const steps = await report('next-steps-due', '', member);
		expect(steps.rows).toEqual([
			{ contact: 'cat', email: `${PREFIX}cat@x.example`, next_step: 'Call', next_step_due_on: '2026-06-10', status: 'Overdue', stage: 'Lead', owner: 'Una' },
			{ contact: 'jay', email: `${PREFIX}jay@x.example`, next_step: 'Demo', next_step_due_on: '2026-06-15', status: 'Today', stage: 'Lead', owner: 'Bo' },
			{ contact: 'hal', email: `${PREFIX}hal@x.example`, next_step: 'Send quote', next_step_due_on: '2026-06-19', status: 'Upcoming', stage: 'Proposal', owner: null }
		]);
		const wins = await report('win-rate', '', member);
		expect(wins.rows).toEqual([{ scope: 'Closed in the range', won: 1, lost: 3, win_rate: 25, avg_days_to_close: 10 }]);
		expect(wins.compare!.rows).toEqual([
			{
				won: { previous: 2, change: -50 },
				lost: { previous: 1, change: 200 },
				win_rate: { previous: 67, change: -42 },
				avg_days_to_close: { previous: 25, change: -60 }
			}
		]);
	});
});
