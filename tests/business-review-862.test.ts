// #862: Business review. One fixed clock: Date is faked to NOW and NOW is passed everywhere.
// Each finding's figure is rebuilt by hand and checked against the linked built-in report, opened
// from the finding's own link (its `p_localdays=1` makes the report read the review's local days).
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { BUILT_IN_REPORTS, builtInByKey, builtInInfo, LOCAL_DAYS_PARAM, paramQuery, resolveParams, resolveParamsIn, runBuiltIn } from '../src/lib/server/reports/builtins';
import { campaignSendRows } from '../src/lib/server/reports/campaign-counts';
import { getAlertConfig, saveAlertConfig } from '../src/lib/server/deliverability-alerts';
import { brokenAttention } from '../src/lib/server/delete-impact';
import { NO_CLICK_LABEL, quietToday } from '../src/lib/server/reports/outcomes';
import { reportPct } from '../src/lib/report-metrics';
import {
	buildBusinessReview,
	COMPLAINT_ACT_MIN_SENDS,
	emailPeriod,
	emailPrevious,
	LEVEL_ORDER,
	MIN_AUDIENCE_MOVES,
	MIN_CLOSED_DEALS,
	MIN_FORM_SUBMISSIONS,
	MIN_PERIOD_SENDS,
	parseReviewRange,
	reviewPeriods,
	sortFindings,
	type BusinessReview,
	type ReviewFinding
} from '../src/lib/server/reports/review';
import { changeText, periodText } from '../src/lib/business-review-view';
import { load as reviewLoad } from '../src/routes/reports/review/+page.server';
import reviewPage from '../src/routes/reports/review/+page.svelte?raw';
import homePage from '../src/routes/reports/+page.svelte?raw';
import builderSource from '../src/lib/components/ReportBuilder.svelte?raw';

const db = (env as { DB: D1Database }).DB;
const PREFIX = 'br862-';
// Noon in Los Angeles, 19:00 in UTC: the same day (15 June) in both zones.
const NOW = new Date('2026-06-15T19:00:00Z');
const UTC = 'UTC';
const LA = 'America/Los_Angeles';
// The 30-day periods at NOW (the same local days in UTC and in Los Angeles).
const CUR = { from: '2026-05-16', to: '2026-06-14' };
const PREV = { from: '2026-04-16', to: '2026-05-15' };
// The email findings' dates: the periods minus their last 3 days.
const ECUR = { from: '2026-05-16', to: '2026-06-11' };
// The email findings' previous period: as many days as ECUR, just before it (what the report compares with).
const EPREV = { from: '2026-04-19', to: '2026-05-15' };
const admin = { role: 'admin' as const };
const member = { role: 'member' as const };
const HARD = '{"Type":"HardBounce"}';
const SOFT = '{"Type":"SoftBounce"}';

async function run(sql: string, ...binds: unknown[]) {
	await db.prepare(sql).bind(...binds).run();
}

async function id(sql: string, ...binds: unknown[]): Promise<number> {
	return (await db.prepare(sql).bind(...binds).first<{ id: number }>())!.id;
}

const MINE = `(SELECT id FROM contacts WHERE instr(email, '${PREFIX}') = 1)`;
const MY_COMPANIES = `(SELECT id FROM companies WHERE instr(name, '${PREFIX}') = 1)`;

async function cleanup() {
	await db.batch([
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM replies'),
		db.prepare('DELETE FROM unsubscribes'),
		db.prepare('DELETE FROM form_submissions'),
		db.prepare(`DELETE FROM forms WHERE instr(slug, '${PREFIX}') = 1`),
		db.prepare(`DELETE FROM automation_enrollments WHERE contact_id IN ${MINE}`),
		db.prepare(`DELETE FROM automations WHERE instr(name, '${PREFIX}') = 1`),
		db.prepare('DELETE FROM pipeline_history'),
		db.prepare('DELETE FROM pipeline_cards'),
		db.prepare('DELETE FROM pipeline_stages'),
		db.prepare(`DELETE FROM engagement_tier_changes WHERE contact_id IN ${MINE}`),
		db.prepare(`DELETE FROM contact_engagement WHERE contact_id IN ${MINE}`),
		db.prepare('DELETE FROM campaign_audiences'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare(`DELETE FROM list_members WHERE contact_id IN ${MINE}`),
		db.prepare(`DELETE FROM lists WHERE instr(name, '${PREFIX}') = 1`),
		db.prepare('DELETE FROM zoho_invoices'),
		db.prepare(`DELETE FROM company_metrics WHERE company_id IN ${MY_COMPANIES}`),
		db.prepare(`DELETE FROM company_zoho_contacts WHERE company_id IN ${MY_COMPANIES}`),
		db.prepare(`DELETE FROM companies WHERE instr(name, '${PREFIX}') = 1`),
		db.prepare(`DELETE FROM integration_secrets WHERE provider = 'zoho_books'`),
		db.prepare(`DELETE FROM app_state WHERE key IN ('timezone', 'engagement_tier_history', 'zoho_books_org', 'deliverability_alerts_config')`),
		db.prepare(`DELETE FROM contacts WHERE instr(email, '${PREFIX}') = 1`)
	]);
}

let listId: number;

async function setZone(zone: string) {
	await run(`INSERT INTO app_state (key, value) VALUES ('timezone', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, zone);
}

async function fresh(zone = UTC) {
	await cleanup();
	listId = await id(`INSERT INTO lists (name) VALUES (?) RETURNING id`, `${PREFIX}news`);
	await setZone(zone);
}

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	await fresh();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

afterAll(async () => {
	await cleanup();
});

/** `n` subscribed contacts `<PREFIX><tag>-<i>@x.example` created at `created`. */
async function people(tag: string, n: number, created = '2025-01-01 00:00:00'): Promise<void> {
	await run(
		`WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?1)
		 INSERT INTO contacts (email, subscribed, created_at) SELECT ?2 || i || '@x.example', 1, ?3 FROM k`,
		n,
		`${PREFIX}${tag}-`,
		created
	);
}

async function contact(tag: string, created = '2025-01-01 00:00:00'): Promise<number> {
	return await id(`INSERT INTO contacts (email, subscribed, created_at) VALUES (?, 1, ?) RETURNING id`, `${PREFIX}${tag}@x.example`, created);
}

type Blast = { clicks?: number; hard?: number; soft?: number; spam?: number; unsubs?: number };

/** A broadcast sent at `sentAt` (UTC) to `n` new contacts, the first recipients clicking, bouncing … */
async function blast(subject: string, tag: string, n: number, sentAt: string, o: Blast = {}): Promise<number> {
	const cid = await id(
		`INSERT INTO campaigns (subject, body_md, body_html, from_email, list_id, status, sent_at, created_at)
		 VALUES (?, 'Body', '<p>Body</p>', 'team@ourco.example', ?, 'sent', ?, ?) RETURNING id`,
		subject,
		listId,
		sentAt,
		sentAt
	);
	await people(tag, n);
	await run(
		`INSERT INTO recipients (campaign_id, contact_id, email, status)
		 SELECT ?1, id, email, 'accepted' FROM contacts WHERE instr(email, ?2) = 1 ORDER BY id`,
		cid,
		`${PREFIX}${tag}-`
	);
	let offset = 0;
	for (const [type, count, detail] of [
		['click', o.clicks ?? 0, '{}'],
		['bounce', o.hard ?? 0, HARD],
		['bounce', o.soft ?? 0, SOFT],
		['spam', o.spam ?? 0, '{}'],
		['unsubscribe', o.unsubs ?? 0, '{}']
	] as const) {
		if (!count) continue;
		await run(
			`INSERT INTO events (campaign_id, recipient_id, contact_id, type, detail, recorded_at)
			 SELECT campaign_id, id, contact_id, ?2, ?6, ?3 FROM recipients WHERE campaign_id = ?1 ORDER BY id LIMIT ?4 OFFSET ?5`,
			cid,
			type,
			sentAt,
			count,
			offset,
			detail
		);
		// #888: a campaign's Unsubscribes are its unsubscribes rows (what the app records), not events.
		if (type === 'unsubscribe') {
			await run(
				`INSERT INTO unsubscribes (contact_id, campaign_id, email, reason, created_at)
				 SELECT contact_id, campaign_id, email, 'one-click', ?2 FROM recipients WHERE campaign_id = ?1 ORDER BY id LIMIT ?3 OFFSET ?4`,
				cid,
				sentAt,
				count,
				offset
			);
		}
		offset += count;
	}
	return cid;
}

/** The built-in a finding links to, opened from its href (as the page does); `utc` drops `p_localdays`. */
async function linked(href: string, opts: { utc?: boolean; viewer?: { role: 'admin' | 'member' } } = {}) {
	const url = new URL(href, 'http://app.test');
	if (opts.utc) url.searchParams.delete('p_localdays');
	url.searchParams.set('p_compare', 'off');
	const def = builtInByKey(url.pathname.split('/').pop()!)!;
	const params = await resolveParamsIn(db, def, url.searchParams, NOW);
	return { params, result: await runBuiltIn(db, def, params, opts.viewer ?? admin, NOW, { limit: 5000 }) };
}

/** The built-in on custom dates (days in Settings → Timezone, #895; `local` adds the old flag), no comparison. */
async function report(key: string, p: { from: string; to: string }, extra: Record<string, string> = {}, local = false) {
	const def = builtInByKey(key)!;
	const q = new URLSearchParams({ p_range: 'custom', p_from: p.from, p_to: p.to, p_compare: 'off' });
	if (local) q.set('p_localdays', '1');
	for (const [k, v] of Object.entries(extra)) q.set(`p_${k}`, v);
	return await runBuiltIn(db, def, await resolveParamsIn(db, def, q, NOW), admin, NOW, { limit: 5000 });
}

function total(rows: Record<string, unknown>[], key: string): number {
	return rows.reduce((n, row) => n + (Number(row[key]) || 0), 0);
}

async function review(viewer: { role: 'admin' | 'member' } = admin, range: '7d' | '30d' | '90d' = '30d', zone = UTC, on: D1Database = db): Promise<BusinessReview> {
	return await buildBusinessReview(on, { now: NOW, zone, range, user: viewer });
}

function find(r: BusinessReview, key: string): ReviewFinding | undefined {
	return r.findings.find((f) => f.key === key);
}

function skipText(r: BusinessReview, key: string): string | undefined {
	return r.skipped.find((s) => s.key === key)?.text;
}

/** A D1 wrapper counting prepared statements, and refusing SQL that matches `fail`. */
function wrapped(fail?: RegExp, failBind?: string): { db: D1Database; count: () => number } {
	let n = 0;
	const proxy = new Proxy(db, {
		get(target, key) {
			if (key === 'prepare') {
				return (sql: string) => {
					n++;
					if (fail && fail.test(sql)) throw new Error('boom: disk on fire');
					const stmt = target.prepare(sql);
					if (!failBind) return stmt;
					// A read bound to `failBind` fails when it runs.
					return new Proxy(stmt, {
						get(st, k) {
							if (k === 'bind') {
								return (...args: unknown[]) => {
									if (args.includes(failBind)) throw new Error('boom: disk on fire');
									return st.bind(...args);
								};
							}
							const v = (st as unknown as Record<string | symbol, unknown>)[k];
							return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(st) : v;
						}
					});
				};
			}
			const value = (target as unknown as Record<string | symbol, unknown>)[key];
			return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
		}
	});
	return { db: proxy, count: () => n };
}

describe('periods', () => {
	it('are whole local days ending yesterday, the previous one just before', () => {
		const p = reviewPeriods(NOW, UTC, '30d');
		expect(p.current).toMatchObject({ fromDay: CUR.from, toDay: CUR.to, from: '2026-05-16 00:00:00', to: '2026-06-14 23:59:59', days: 30 });
		expect(p.previous).toMatchObject({ fromDay: PREV.from, toDay: PREV.to, from: '2026-04-16 00:00:00', to: '2026-05-15 23:59:59' });
		const week = reviewPeriods(NOW, UTC, '7d');
		expect([week.current.fromDay, week.current.toDay, week.previous.fromDay, week.previous.toDay]).toEqual(['2026-06-08', '2026-06-14', '2026-06-01', '2026-06-07']);
	});

	it('stay whole local days across a clock change', () => {
		// Los Angeles moves to summer time on 8 March 2026: that day is 23 hours long.
		const now = new Date('2026-03-20T19:00:00Z'); // noon on 20 March, local
		const p = reviewPeriods(now, LA, '30d');
		expect(p.current.fromDay).toBe('2026-02-18');
		expect(p.current.toDay).toBe('2026-03-19');
		expect(p.current.from).toBe('2026-02-18 08:00:00'); // local midnight in winter time (UTC−8)
		expect(p.current.to).toBe('2026-03-20 06:59:59'); // one second before local midnight in summer time (UTC−7)
		expect(p.previous.toDay).toBe('2026-02-17');
		expect(p.previous.to).toBe('2026-02-18 07:59:59');
		expect(p.previous.fromDay).toBe('2026-01-19');
		// Autumn: 1 November 2026 is 25 hours long.
		const fall = reviewPeriods(new Date('2026-11-05T20:00:00Z'), LA, '7d');
		expect([fall.current.fromDay, fall.current.toDay]).toEqual(['2026-10-29', '2026-11-04']);
		expect(fall.current.from).toBe('2026-10-29 07:00:00');
		expect(fall.current.to).toBe('2026-11-05 07:59:59');
	});

	it('email findings leave out the last 3 days of each period (a 7-day range leaves 4)', () => {
		const p = reviewPeriods(NOW, UTC, '30d');
		expect(emailPeriod(p.current, UTC)).toMatchObject({ fromDay: ECUR.from, toDay: ECUR.to, days: 27, to: '2026-06-11 23:59:59' });
		expect(emailPrevious(emailPeriod(p.current, UTC), UTC)).toMatchObject({ fromDay: EPREV.from, toDay: EPREV.to, days: 27 });
		const week = reviewPeriods(NOW, UTC, '7d');
		expect(emailPeriod(week.current, UTC)).toMatchObject({ fromDay: '2026-06-08', toDay: '2026-06-11', days: 4 });
	});

	it('a range from the URL defaults to 30 days', () => {
		expect(parseReviewRange('7d')).toBe('7d');
		expect(parseReviewRange('90d')).toBe('90d');
		expect(parseReviewRange('12m')).toBe('30d');
		expect(parseReviewRange(null)).toBe('30d');
	});

	it('the page states both periods', () => {
		expect(periodText({ fromDay: CUR.from, toDay: CUR.to })).toBe('16 May to 14 June 2026');
		expect(periodText({ fromDay: '2025-12-20', toDay: '2026-01-18' })).toBe('20 December 2025 to 18 January 2026');
	});
});

describe('ordering', () => {
	const f = (key: string, level: ReviewFinding['level']): ReviewFinding => ({
		key,
		level,
		headline: key,
		detail: '',
		figure: 0,
		previous: null,
		change: null,
		format: 'count',
		changeUnit: null,
		today: false,
		report: { href: '/', label: 'x' },
		adminOnly: false
	});

	it('act first, then watch, good, info; stable within a level', () => {
		const sorted = sortFindings([f('a', 'info'), f('b', 'good'), f('c', 'act'), f('d', 'watch'), f('e', 'act'), f('g', 'info'), f('h', 'good')]);
		expect(sorted.map((x) => x.key)).toEqual(['c', 'e', 'd', 'b', 'h', 'a', 'g']);
	});
});

describe('the local-days link parameter', () => {
	const AFFECTED = ['campaign-performance', 'unsubscribe-reasons', 'form-results', 'automation-results', 'win-rate', 'wins-by-email'];

	it('is never added to a link that lacks it, and custom dates are local days either way (#895)', () => {
		for (const key of AFFECTED) {
			const def = builtInByKey(key)!;
			const plain = resolveParams(def, new URLSearchParams({ p_range: 'custom', p_from: CUR.from, p_to: CUR.to }), NOW);
			expect(plain[LOCAL_DAYS_PARAM], key).toBeUndefined();
			expect(paramQuery(def, plain), key).not.toContain('p_localdays');
			// #895: local days are the default for a custom range; the flag is only kept when given.
			expect(builtInInfo(def, plain).localDays, key).toBe(true);
			const local = resolveParams(def, new URLSearchParams({ p_range: 'custom', p_from: CUR.from, p_to: CUR.to, p_localdays: '1' }), NOW, LA);
			expect(local[LOCAL_DAYS_PARAM], key).toBe('1');
			expect(paramQuery(def, local), key).toContain('p_localdays=1');
			// The report page states the dates it shows and that they are local days.
			expect(builtInInfo(def, local).localDays, key).toBe(true);
		}
		// #895: the page states the time zone of every custom range (customDates.note).
		expect(builderSource).toContain('data.result.customDates.note');
	});

	it('a report of local periods (compareZone) ignores it', () => {
		for (const key of ['audience-growth', 'score-band-changes']) {
			const def = builtInByKey(key)!;
			const params = resolveParams(def, new URLSearchParams({ p_range: 'custom', p_from: CUR.from, p_to: CUR.to, p_localdays: '1' }), NOW, LA);
			expect(params[LOCAL_DAYS_PARAM], key).toBeUndefined();
			expect(paramQuery(def, params), key).not.toContain('p_localdays');
		}
	});
});

// B1: in a zone that isn't UTC the review's figure equals the linked report's, for each of the six
// reports, with an event near the local day edge; #895: the same link without `p_localdays` now reads the
// same local days (it used to read UTC days).
describe('equal to the linked report in America/Los_Angeles', () => {
	// 18:00 local on the period's last day (01:00 UTC the next day), and 23:00 local the day before the period starts.
	const LATE = '2026-06-15 01:00:00';
	const EARLY = '2026-05-16 06:00:00';

	beforeEach(async () => {
		await fresh(LA);
	});

	it('Campaign performance: best campaign and click rate', async () => {
		await blast('Edge late', 'cl', 150, '2026-06-12 01:00:00', { clicks: 30 }); // 18:00 on 11 June, local: the email period's last day
		await blast('Middle', 'cm', 150, '2026-06-01 10:00:00', { clicks: 15 });
		await blast('Edge early', 'ce', 150, EARLY, { clicks: 60 });
		const r = await review(admin, '30d', LA);
		const best = find(r, 'best_campaign')!;
		expect(best.headline).toContain('Edge late');
		expect(best.report.href).toBe(`/reports/b/campaign-performance?p_range=custom&p_from=${ECUR.from}&p_to=${ECUR.to}&p_localdays=1`);
		const local = (await linked(best.report.href)).result;
		expect(local.rows.map((row) => row.subject).sort()).toEqual(['Edge late', 'Middle']);
		expect(best.figure).toBe(Math.max(...local.rows.map((row) => Number(row.click_rate))));
		// By hand: 45 clickers of 300.
		expect(find(r, 'click_rate')!.figure).toBe(15);
		expect(total(local.rows, 'recipients')).toBe(300);
		// #895: without p_localdays the dates are local days too.
		const utc = (await linked(best.report.href, { utc: true })).result;
		expect(utc.rows.map((row) => row.subject).sort()).toEqual(['Edge late', 'Middle']);
	});

	it('Unsubscribe reasons: the top reason', async () => {
		const unsub = async (tag: string, at: string) => {
			const cid = await contact(tag);
			await run(`INSERT INTO unsubscribes (contact_id, email, reason, created_at) VALUES (?, ?, 'Too many emails', ?)`, cid, `${PREFIX}${tag}@x.example`, at);
		};
		for (let i = 0; i < 5; i++) await unsub(`u${i}`, '2026-06-01 10:00:00');
		await unsub('ulate', LATE);
		await unsub('uearly1', EARLY);
		await unsub('uearly2', EARLY);
		const r = await review(admin, '30d', LA);
		const f = find(r, 'unsub_reason')!;
		const top = (rows: Record<string, unknown>[]) => Math.max(...rows.map((row) => Number(row.unsubs) || 0));
		expect(f.figure).toBe(6);
		expect(f.figure).toBe(top((await linked(f.report.href)).result.rows));
		expect(top((await linked(f.report.href, { utc: true })).result.rows)).toBe(6);
	});

	it('Form results: submissions', async () => {
		const form = await id(
			`INSERT INTO forms (name, slug, status, spec, retention_days, created_at) VALUES ('Signup', ?, 'published', '{}', 365, '2026-01-01 00:00:00') RETURNING id`,
			`${PREFIX}signup`
		);
		const sub = (at: string) => run(`INSERT INTO form_submissions (form_id, status, created_at) VALUES (?, 'added', ?)`, form, at);
		for (let i = 0; i < 10; i++) await sub('2026-06-01 10:00:00');
		await sub(LATE);
		await sub(EARLY);
		await sub(EARLY);
		const r = await review(admin, '30d', LA);
		const f = find(r, 'form_submissions')!;
		expect(f.figure).toBe(11);
		expect(f.figure).toBe(total((await linked(f.report.href)).result.rows, 'submissions'));
		expect(total((await linked(f.report.href, { utc: true })).result.rows, 'submissions')).toBe(11);
	});

	it('Automation results: failed passes', async () => {
		const auto = await id(`INSERT INTO automations (name, status) VALUES (?, 'active') RETURNING id`, `${PREFIX}Welcome`);
		const pass = async (tag: string, at: string) =>
			run(`INSERT INTO automation_enrollments (automation_id, contact_id, status, enrolled_at, ended_at) VALUES (?, ?, 'failed', ?, ?)`, auto, await contact(tag), at, at);
		await pass('f1', '2026-06-01 10:00:00');
		await pass('f2', LATE);
		await pass('f3', EARLY);
		await pass('f4', EARLY);
		const r = await review(admin, '30d', LA);
		const f = find(r, 'automation_failed')!;
		expect(f.figure).toBe(2);
		expect(f.figure).toBe(total((await linked(f.report.href)).result.rows, 'failed'));
		expect(total((await linked(f.report.href, { utc: true })).result.rows, 'failed')).toBe(2);
	});

	async function stages() {
		const lead = await id(`INSERT INTO pipeline_stages (name, color, position, kind) VALUES ('Lead', 'muted', 0, 'open') RETURNING id`);
		const won = await id(`INSERT INTO pipeline_stages (name, color, position, kind) VALUES ('Won', 'muted', 1, 'won') RETURNING id`);
		const lost = await id(`INSERT INTO pipeline_stages (name, color, position, kind) VALUES ('Lost', 'muted', 2, 'lost') RETURNING id`);
		return { lead, won, lost };
	}
	async function deal(tag: string, lead: number, outcome: number, at: string): Promise<number> {
		const cid = await contact(tag);
		await run(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, NULL, ?, 'user', '2026-03-01 10:00:00')`, cid, lead);
		await run(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, ?, ?, 'user', ?)`, cid, lead, outcome, at);
		return cid;
	}

	it('Win rate and Wins by email: deals won and wins after a click', async () => {
		const s = await stages();
		for (const t of ['w1', 'w2', 'w3', 'w4']) await deal(t, s.lead, s.won, '2026-06-05 10:00:00');
		await deal('l1', s.lead, s.lost, '2026-06-05 10:00:00');
		const late = await deal('wlate', s.lead, s.won, LATE);
		for (const t of ['le1', 'le2']) await deal(t, s.lead, s.lost, EARLY);
		// The late winner clicked a broadcast five days before the win.
		const cid = await id(
			`INSERT INTO campaigns (subject, body_md, body_html, from_email, list_id, status, sent_at, created_at) VALUES ('Offer', 'b', '<p>b</p>', 'team@ourco.example', ?, 'sent', '2026-06-09 10:00:00', '2026-06-09 10:00:00') RETURNING id`,
			listId
		);
		const rid = await id(`INSERT INTO recipients (campaign_id, contact_id, email, status) VALUES (?, ?, ?, 'accepted') RETURNING id`, cid, late, `${PREFIX}wlate@x.example`);
		await run(`INSERT INTO events (campaign_id, recipient_id, contact_id, type, detail, recorded_at) VALUES (?, ?, ?, 'click', '{}', '2026-06-10 10:00:00')`, cid, rid, late);
		const r = await review(admin, '30d', LA);
		const won = find(r, 'deals_won')!;
		expect(won.figure).toBe(5);
		expect(won.figure).toBe((await linked(won.report.href)).result.rows[0]!.won);
		expect((await linked(won.report.href, { utc: true })).result.rows[0]!.won).toBe(5);
		const email = find(r, 'wins_email')!;
		const fromEmail = (rows: Record<string, unknown>[]) => total(rows.filter((row) => row.source !== NO_CLICK_LABEL), 'won_deals');
		expect(email.figure).toBe(1);
		expect(email.figure).toBe(fromEmail((await linked(email.report.href)).result.rows));
		expect(fromEmail((await linked(email.report.href, { utc: true })).result.rows)).toBe(1);
	});
});

describe('email findings', () => {
	it('click rate, hard bounces, complaints and unsubscribes, from Campaign performance’s own counts', async () => {
		await blast('Spring sale', 'c1', 250, '2026-06-01 10:00:00', { clicks: 10, hard: 6, soft: 20, spam: 1, unsubs: 2 });
		await blast('June news', 'c2', 150, '2026-06-05 10:00:00', { clicks: 30 });
		await blast('April news', 'c0', 300, '2026-05-01 10:00:00', { clicks: 60, hard: 3 });
		const r = await review();
		const cur = await report('campaign-performance', ECUR, {}, true);
		expect(total(cur.rows, 'recipients')).toBe(400);
		expect(total(cur.rows, 'spam')).toBe(1);
		// By hand: 40 clickers of 400 = 10%; before 60 of 300 = 20%.
		expect(find(r, 'click_rate')).toMatchObject({ figure: 10, previous: 20, change: -10, level: 'watch' });
		// Hard bounces only: 6 of 400 = 1.5% (the 20 soft ones aren't counted); before 3 of 300 = 1%.
		expect(find(r, 'bounce_rate')).toMatchObject({ figure: 1.5, previous: 1, level: 'good' });
		expect(find(r, 'bounce_rate')!.headline).toBe('Campaign hard bounces: 6 hard bounces of 400 sent, 1.5%, under the 2% warning level.');
		expect(find(r, 'bounce_rate')!.report.label).toBe('Campaign performance, all bounces');
		expect(find(r, 'bounce_rate')!.note).toContain('Campaign performance’s Bounce rate also counts soft bounces');
		// 1 complaint of 400 = 0.25%: over 0.1%, but one complaint is only worth watching.
		expect(find(r, 'complaint_rate')).toMatchObject({ figure: 1, level: 'watch' });
		expect(find(r, 'complaint_rate')!.headline).toBe('Campaign spam complaints: 1 complaint of 400 sent, a 0.25% rate, at or over the 0.1% critical level.');
		// 2 of 400 = 0.5% unsubscribes.
		expect(find(r, 'unsub_rate')).toMatchObject({ figure: 0.5, level: 'watch' });
		const rates = Object.fromEntries(cur.rows.map((row) => [row.subject, row.click_rate]));
		expect(find(r, 'best_campaign')).toMatchObject({ figure: rates['June news'], level: 'good' });
		expect(find(r, 'best_campaign')!.headline).toContain('June news');
		expect(find(r, 'weakest_campaign')).toMatchObject({ figure: rates['Spring sale'], level: 'info' });
		expect(find(r, 'best_campaign')!.action!.href).toMatch(/^\/campaign\/\d+$/);
		expect(find(r, 'click_rate')!.report.href).toBe(`/reports/b/campaign-performance?p_range=custom&p_from=${ECUR.from}&p_to=${ECUR.to}&p_localdays=1`);
		expect(find(r, 'click_rate')!.note).toBe('Covers campaigns sent 16 May to 11 June 2026, against 19 April to 15 May 2026, leaving out the last 3 days so recent sends have time to collect clicks.');
		expect(find(r, 'bounce_rate')!.action!.href).toBe('/deliverability');
	});

	it('leaves out the last 3 days; with no campaign before them, one line says so for every email finding', async () => {
		await blast('Too recent', 'c1', 300, '2026-06-13 10:00:00', { clicks: 30 });
		const r = await review();
		for (const key of ['click_rate', 'best_campaign', 'bounce_rate', 'complaint_rate', 'unsub_rate']) expect(find(r, key)).toBeUndefined();
		const email = r.skipped.filter((s) => s.text.startsWith('Email findings'));
		expect(email).toEqual([
			{
				key: 'email',
				text: 'Email findings (click rate, best and weakest campaign, hard bounces, complaints, unsubscribes): no campaign was sent 16 May to 11 June 2026, the dates the email findings cover (leaving out the last 3 days so recent sends have time to collect clicks).'
			}
		]);
		// No reason is listed twice.
		expect(new Set(r.skipped.map((s) => s.text)).size).toBe(r.skipped.length);
	});


	it('emits nothing just under the minimum sends, and a skipped line with the numbers', async () => {
		await blast('Small', 'c1', MIN_PERIOD_SENDS - 1, '2026-06-01 10:00:00', { clicks: 5 });
		const r = await review();
		for (const key of ['click_rate', 'bounce_rate', 'complaint_rate', 'unsub_rate']) expect(find(r, key)).toBeUndefined();
		expect(skipText(r, 'email_rates')).toBe(
			'Email rates (click rate, hard bounces, complaints, unsubscribes): not enough sends to judge: 199 to campaigns sent 16 May to 11 June 2026 (leaving out the last 3 days so recent sends have time to collect clicks), 200 needed.'
		);
		expect(r.skipped.filter((s) => s.text.includes('not enough sends'))).toHaveLength(1);
	});

	it('emits at the minimum sends; the change needs the minimum in the previous period too', async () => {
		await blast('Enough', 'c1', MIN_PERIOD_SENDS, '2026-06-01 10:00:00', { clicks: 10 });
		await blast('Before', 'c0', MIN_PERIOD_SENDS - 1, '2026-05-01 10:00:00', { clicks: 50 });
		const r = await review();
		expect(find(r, 'click_rate')).toMatchObject({ figure: 5, previous: null, change: null, level: 'info' });
		expect(find(r, 'click_rate')!.note).toContain('There was too little in the period before to compare.');
	});

	it('click rate: down 0.5 points is worth watching, down 0.4 is not', async () => {
		await blast('Now', 'c1', 200, '2026-06-01 10:00:00', { clicks: 10 }); // 5%
		await blast('Then', 'c0', 200, '2026-05-01 10:00:00', { clicks: 11 }); // 5.5%
		expect(find(await review(), 'click_rate')).toMatchObject({ change: -0.5, level: 'watch' });
		await fresh();
		await blast('Now', 'c1', 250, '2026-06-01 10:00:00', { clicks: 12 }); // 4.8%
		await blast('Then', 'c0', 250, '2026-05-01 10:00:00', { clicks: 13 }); // 5.2%
		expect(find(await review(), 'click_rate')).toMatchObject({ change: -0.4, level: 'info' });
	});

	it('hard bounce rate: the Deliverability levels, 2% worth watching and 5% needs action; soft bounces never count', async () => {
		await blast('Soft', 'c1', 200, '2026-06-01 10:00:00', { soft: 40 });
		expect(find(await review(), 'bounce_rate')).toMatchObject({ figure: 0, level: 'good' });
		await fresh();
		await blast('Under', 'c1', 200, '2026-06-01 10:00:00', { hard: 3 });
		expect(find(await review(), 'bounce_rate')).toMatchObject({ figure: 1.5, level: 'good' });
		await fresh();
		await blast('Watch', 'c1', 200, '2026-06-01 10:00:00', { hard: 4 });
		expect(find(await review(), 'bounce_rate')).toMatchObject({ figure: 2, level: 'watch' });
		await fresh();
		await blast('Just under act', 'c1', 200, '2026-06-01 10:00:00', { hard: 9 });
		expect(find(await review(), 'bounce_rate')).toMatchObject({ figure: 4.5, level: 'watch' });
		await fresh();
		await blast('Act', 'c1', 200, '2026-06-01 10:00:00', { hard: 10 });
		expect(find(await review(), 'bounce_rate')).toMatchObject({ figure: 5, level: 'act' });
	});

	it('the level is decided on the rate as shown: 1.96% shows as 2% and is worth watching', async () => {
		await blast('Edge', 'c1', 2500, '2026-06-01 10:00:00', { hard: 49 });
		const f = find(await review(), 'bounce_rate')!;
		expect(f).toMatchObject({ figure: 2, level: 'watch' });
		expect(f.headline).toBe('Campaign hard bounces: 49 hard bounces of 2,500 sent, 2%, at or over the 2% warning level.');
		expect(f.note).toContain('Campaign performance’s Bounce rate also counts soft bounces');
	});

	it('complaints: action needs 2 complaints and 1,000 sends; else at or over 0.1% is worth watching', async () => {
		await blast('Two of a thousand', 'c1', COMPLAINT_ACT_MIN_SENDS, '2026-06-01 10:00:00', { spam: 2 });
		expect(find(await review(), 'complaint_rate')).toMatchObject({ figure: 2, level: 'act' });
		await fresh();
		await blast('One of a thousand', 'c1', 1000, '2026-06-01 10:00:00', { spam: 1 });
		expect(find(await review(), 'complaint_rate')).toMatchObject({ figure: 1, level: 'watch' });
		await fresh();
		await blast('Two of five hundred', 'c1', 500, '2026-06-01 10:00:00', { spam: 2 });
		expect(find(await review(), 'complaint_rate')).toMatchObject({ figure: 2, level: 'watch' });
		await fresh();
		await blast('None', 'c1', 1000, '2026-06-01 10:00:00');
		expect(find(await review(), 'complaint_rate')).toMatchObject({ figure: 0, level: 'good' });
	});

	it('unsubscribe rate: at or over 0.5% is worth watching, judged on the rate as shown', async () => {
		await blast('High', 'c1', 201, '2026-06-01 10:00:00', { unsubs: 1 }); // 0.4975% shows as 0.5%
		const f = find(await review(), 'unsub_rate')!;
		expect(f).toMatchObject({ figure: 0.5, level: 'watch' });
		expect(f.headline).toBe('Your unsubscribe rate was 0.5%, at or over 0.5%.');
		await fresh();
		await blast('Low', 'c1', 250, '2026-06-01 10:00:00', { unsubs: 1 }); // 0.4%
		expect(find(await review(), 'unsub_rate')).toMatchObject({ figure: 0.4, level: 'info' });
	});

	it('unsubscribe rate: up 0.2 points or more is worth watching', async () => {
		await blast('Now', 'c1', 250, '2026-06-01 10:00:00', { unsubs: 1 }); // 0.4%
		await blast('Then', 'c0', 250, '2026-05-01 10:00:00'); // 0%
		const f = find(await review(), 'unsub_rate')!;
		expect(f).toMatchObject({ figure: 0.4, previous: 0, change: 0.4, level: 'watch' });
		expect(f.headline).toBe('Your unsubscribe rate rose to 0.4%, from 0%.');
		await fresh();
		await blast('Now', 'c1', 250, '2026-06-01 10:00:00', { unsubs: 1 });
		await blast('Then', 'c0', 250, '2026-05-01 10:00:00', { unsubs: 1 });
		expect(find(await review(), 'unsub_rate')).toMatchObject({ change: 0, level: 'info' });
	});

	it('needs two campaigns over the minimum to name a best and a weakest', async () => {
		await blast('Only', 'c1', 250, '2026-06-01 10:00:00', { clicks: 10 });
		await blast('Tiny', 'c2', 99, '2026-06-02 10:00:00', { clicks: 50 });
		const r = await review();
		expect(find(r, 'best_campaign')).toBeUndefined();
		expect(skipText(r, 'best_campaign')).toBe('Not enough campaigns to compare: 1 sent to at least 100 people 16 May to 11 June 2026, 2 needed.');
	});

	it('a tie for best is said as a tie, naming the campaign sent to more people', async () => {
		await blast('Big ten', 'c1', 200, '2026-06-01 10:00:00', { clicks: 20 }); // 10%
		await blast('Small ten', 'c2', 150, '2026-06-02 10:00:00', { clicks: 15 }); // 10%
		await blast('Five', 'c3', 200, '2026-06-03 10:00:00', { clicks: 10 }); // 5%
		const r = await review();
		expect(find(r, 'best_campaign')!.headline).toBe('“Big ten” tied for your best click rate: 10% of 200 people.');
		expect(find(r, 'best_campaign')!.detail).toBe('It had the highest click rate. Look at what was different about it.');
		expect(find(r, 'weakest_campaign')!.headline).toBe('“Five” had your lowest click rate: 5% of 200 people.');
	});
});

describe('audience findings', () => {
	async function added(n: number, tag: string) {
		await people(tag, n, '2026-06-02 09:00:00');
	}
	async function lost(n: number, tag: string) {
		await people(tag, n);
		await run(
			`INSERT INTO unsubscribes (contact_id, email, reason, created_at)
			 SELECT id, email, 'Too many emails', '2026-06-03 09:00:00' FROM contacts WHERE instr(email, ?1) = 1`,
			`${PREFIX}${tag}-`
		);
		await run(`UPDATE contacts SET subscribed = 0 WHERE instr(email, ?1) = 1`, `${PREFIX}${tag}-`);
	}

	it('net change equals Audience growth by day, added up; a small net loss is worth watching, named as removals', async () => {
		await added(3, 'a');
		await lost(8, 'l');
		const r = await review();
		const g = await report('audience-growth', CUR, { by: 'day' });
		const a = total(g.rows, 'added');
		const l = total(g.rows, 'lost_total');
		expect([a, l]).toEqual([3, 8]);
		const f = find(r, 'audience')!;
		expect(f).toMatchObject({ figure: a - l, previous: null, change: null, level: 'watch' });
		expect(f.headline).toBe('Removals outnumbered new subscribers: 8 removals, 3 added.');
		expect(f.detail).toContain('a person can be counted on more than one day');
		expect(f.note).toBe('There was too little in the period before to compare.');
		expect(f.report.href).toBe(`/reports/b/audience-growth?p_by=day&p_range=custom&p_from=${CUR.from}&p_to=${CUR.to}`);
	});

	it('a net loss of 2% or more of the subscribers at the start, and 10 or more people, needs action', async () => {
		await lost(12, 'l');
		const q = await quietToday(db);
		// Start = today's subscribers + 12: under 600 of them, 12 is 2% or more.
		expect(q.subscribed).toBeLessThan(588);
		expect(find(await review(), 'audience')).toMatchObject({ figure: -12, level: 'act' });
		await people('base', 1000);
		expect(find(await review(), 'audience')).toMatchObject({ figure: -12, level: 'watch' });
	});

	it('more added than lost is going well; the previous period is compared only over the minimum', async () => {
		await added(8, 'a');
		await lost(2, 'l');
		await people('pa', MIN_AUDIENCE_MOVES, '2026-05-02 09:00:00');
		const f = find(await review(), 'audience')!;
		expect(f).toMatchObject({ figure: 6, previous: 10, change: -4, level: 'good' });
		expect(f.headline).toBe('New subscribers outnumbered removals by 6: 8 added, 2 removals.');
	});

	it('just under the minimum emits nothing, at it emits', async () => {
		await added(5, 'a');
		await lost(MIN_AUDIENCE_MOVES - 6, 'l');
		let r = await review();
		expect(find(r, 'audience')).toBeUndefined();
		expect(skipText(r, 'audience')).toBe('Not enough change to judge your audience: 9 additions and removals in this period, counted day by day, 10 needed.');
		await added(1, 'b');
		r = await review();
		expect(find(r, 'audience')).toMatchObject({ figure: 6 - 4, level: 'good' });
	});

	it('today’s cool or cold share equals quietToday', async () => {
		await people('s', 60);
		const ids = (await db.prepare(`SELECT id FROM contacts WHERE instr(email, ?) = 1 ORDER BY id LIMIT 15`).bind(`${PREFIX}s-`).all<{ id: number }>()).results;
		for (const row of ids) await run(`INSERT INTO contact_engagement (contact_id, tier, score) VALUES (?, 'cold', 0)`, row.id);
		const q = await quietToday(db);
		const f = find(await review(), 'quiet_today')!;
		expect(f).toMatchObject({ figure: reportPct(q.quiet, q.subscribed), today: true, level: 'info' });
		expect(f.headline).toContain(`${q.quiet} of ${q.subscribed}`);
		expect(f.action).toEqual({ href: '/contacts?status=subscribed&tier=cool%2Ccold', label: 'See cool and cold subscribers' });
	});
});

describe('went quiet', () => {
	const state = (o: Partial<{ start: string; day: string; gaps: unknown[] }> = {}) =>
		JSON.stringify({ baseline: '2026-01-01', start: o.start ?? '2026-01-02', day: o.day ?? CUR.to, gaps: o.gaps ?? [], zone: UTC });

	async function move(tag: string, day: string, from: string, to: string) {
		const cid = await contact(tag);
		await run(
			`INSERT INTO engagement_tier_changes (contact_id, day, from_tier, to_tier, from_subscribed, to_subscribed) VALUES (?, ?, ?, ?, 1, 1)`,
			cid,
			day,
			from,
			to
		);
	}

	it('no record yet: no figure, a skipped line', async () => {
		const r = await review();
		expect(find(r, 'went_quiet')).toBeUndefined();
		expect(skipText(r, 'went_quiet')).toContain('has not started');
	});

	it('a record that starts after the previous period begins: no figure', async () => {
		await run(`INSERT INTO app_state (key, value) VALUES ('engagement_tier_history', ?)`, state({ start: '2026-05-01' }));
		const r = await review();
		expect(find(r, 'went_quiet')).toBeUndefined();
		expect(skipText(r, 'went_quiet')).toContain('starts on 2026-05-01');
	});

	it('a gap inside the periods: no figure', async () => {
		await run(`INSERT INTO app_state (key, value) VALUES ('engagement_tier_history', ?)`, state({ gaps: [['2026-06-01', '2026-06-02', { causes: ['missed'] }]] }));
		const r = await review();
		expect(find(r, 'went_quiet')).toBeUndefined();
		expect(skipText(r, 'went_quiet')).toContain('gap from 2026-06-01 to 2026-06-02');
	});

	it('yesterday not recorded yet: no figure', async () => {
		await run(`INSERT INTO app_state (key, value) VALUES ('engagement_tier_history', ?)`, state({ day: '2026-06-13' }));
		const r = await review();
		expect(find(r, 'went_quiet')).toBeUndefined();
		expect(skipText(r, 'went_quiet')).toContain('has not recorded 2026-06-14');
	});

	it('equals Audience growth by day, added up; a gap of 5 is worth watching, 4 is not', async () => {
		await run(`INSERT INTO app_state (key, value) VALUES ('engagement_tier_history', ?)`, state());
		for (let i = 0; i < 8; i++) await move(`q${i}`, `2026-06-0${i + 1}`, 'warm', 'cold');
		for (let i = 0; i < 3; i++) await move(`b${i}`, '2026-06-10', 'cold', 'hot');
		for (let i = 0; i < 3; i++) await move(`p${i}`, '2026-05-01', 'hot', 'cool');
		const r = await review();
		const g = await report('audience-growth', CUR, { by: 'day' });
		expect(total(g.rows, 'went_quiet')).toBe(8);
		expect(total(g.rows, 'came_back')).toBe(3);
		// 3 moves in the period before: under the minimum, so not compared.
		expect(find(r, 'went_quiet')).toMatchObject({ figure: 8, previous: null, change: null, level: 'watch' });
		expect(find(r, 'went_quiet')!.note).toBe('There was too little in the period before to compare.');
		await run(`DELETE FROM engagement_tier_changes WHERE contact_id = (SELECT id FROM contacts WHERE email = ?)`, `${PREFIX}q7@x.example`);
		expect(find(await review(), 'went_quiet')).toMatchObject({ figure: 7, level: 'info' });
	});

	it('more came back than went quiet is going well, in plain words', async () => {
		await run(`INSERT INTO app_state (key, value) VALUES ('engagement_tier_history', ?)`, state());
		for (let i = 0; i < 4; i++) await move(`q${i}`, '2026-06-02', 'warm', 'cold');
		for (let i = 0; i < 6; i++) await move(`b${i}`, '2026-06-10', 'cold', 'hot');
		const f = find(await review(), 'went_quiet')!;
		expect(f.level).toBe('good');
		expect(f.detail).toBe('More people came back than drifted away.');
	});
});

describe('form findings', () => {
	async function form(name: string): Promise<number> {
		return await id(
			`INSERT INTO forms (name, slug, status, spec, retention_days, created_at) VALUES (?, ?, 'published', '{}', 365, '2026-01-01 00:00:00') RETURNING id`,
			name,
			`${PREFIX}${name.toLowerCase()}`
		);
	}
	async function subs(formId: number, n: number, at: string, held = false) {
		await run(
			`WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?1)
			 INSERT INTO form_submissions (form_id, status, created_at, held_at, detail) SELECT ?2, ?3, ?4, ?5, ?6 FROM k`,
			n,
			formId,
			held ? 'anonymous' : 'added',
			at,
			held ? at : null,
			held ? 'held: daily send limit' : null
		);
	}

	it('submissions and held equal Form results added up', async () => {
		const a = await form('Signup');
		const b = await form('Contact');
		await subs(a, 10, '2026-06-01 10:00:00');
		await subs(a, 2, '2026-06-02 10:00:00', true);
		await subs(b, 3, '2026-06-03 10:00:00');
		await subs(a, 30, '2026-05-01 10:00:00');
		const r = await review();
		const cur = await report('form-results', CUR);
		const prev = await report('form-results', PREV);
		expect(find(r, 'form_submissions')).toMatchObject({ figure: total(cur.rows, 'submissions'), previous: total(prev.rows, 'submissions'), level: 'watch' });
		expect(find(r, 'form_submissions')!.figure).toBe(15);
		expect(find(r, 'form_submissions')!.detail).toContain('“Signup” got the most: 12.');
		expect(find(r, 'form_held')).toMatchObject({ figure: total(cur.rows, 'held'), level: 'act', today: true });
		expect(find(r, 'form_held')!.figure).toBe(2);
	});

	it('just under the minimum emits nothing, at it emits; never "up from none"', async () => {
		const a = await form('Signup');
		await subs(a, MIN_FORM_SUBMISSIONS - 1, '2026-06-01 10:00:00');
		let r = await review();
		expect(find(r, 'form_submissions')).toBeUndefined();
		expect(skipText(r, 'form_submissions')).toBe('Not enough accepted form submissions to judge: 9 in this period, 10 needed.');
		await subs(a, 1, '2026-06-01 10:00:00');
		r = await review();
		expect(find(r, 'form_submissions')).toMatchObject({ figure: 10, previous: null, change: null, level: 'info' });
		expect(find(r, 'form_submissions')!.note).toBe('There was too little in the period before to compare.');
	});

	it('levels: down 25% is worth watching, up 25% is going well, 20% either way is not', async () => {
		const cases: [number, number, ReviewFinding['level']][] = [
			[15, 20, 'watch'],
			[16, 20, 'info'],
			[25, 20, 'good'],
			[24, 20, 'info'],
			[30, 9, 'info']
		];
		for (const [now, before, level] of cases) {
			await fresh();
			const a = await form('Signup');
			await subs(a, now, '2026-06-01 10:00:00');
			await subs(a, before, '2026-05-01 10:00:00');
			const f = find(await review(), 'form_submissions')!;
			expect(f.level, `${now} against ${before}`).toBe(level);
			expect(f.previous, `${now} against ${before}`).toBe(before >= MIN_FORM_SUBMISSIONS ? before : null);
		}
	});
});

describe('automation findings', () => {
	it('failed passes equal Automation results added up', async () => {
		const auto = await id(`INSERT INTO automations (name, status) VALUES (?, 'active') RETURNING id`, `${PREFIX}Welcome`);
		const pass = async (tag: string, endedAt: string) =>
			run(
				`INSERT INTO automation_enrollments (automation_id, contact_id, status, enrolled_at, ended_at) VALUES (?, ?, 'failed', ?, ?)`,
				auto,
				await contact(tag),
				endedAt,
				endedAt
			);
		await pass('f1', '2026-06-01 10:00:00');
		await pass('f2', '2026-06-02 10:00:00');
		await pass('f0', '2026-05-01 10:00:00');
		const r = await review();
		const cur = await report('automation-results', CUR);
		expect(find(r, 'automation_failed')).toMatchObject({ figure: total(cur.rows, 'failed'), previous: 1, level: 'watch' });
		expect(find(r, 'automation_failed')!.figure).toBe(2);
	});

	it('Needs attention counts exactly what the Dashboard lists, held campaigns included', async () => {
		await run(
			`INSERT INTO lists (name, kind, rules) VALUES (?, 'segment', ?)`,
			`${PREFIX}broken`,
			JSON.stringify({ match: 'all', rules: [{ field: 'list', op: 'in', value: '987654' }] })
		);
		await run(
			`INSERT INTO campaigns (subject, body_md, body_html, from_email, list_id, status, held_at, held_reason, created_at)
			 VALUES ('Held one', 'b', '<p>b</p>', 'team@ourco.example', ?, 'scheduled', '2026-06-14 10:00:00', 'audience', '2026-06-14 10:00:00')`,
			listId
		);
		const ba = await brokenAttention(db);
		const n = ba.segments.length + ba.campaigns.length + ba.automations.length;
		expect(ba.campaigns.length).toBe(1);
		const f = find(await review(), 'needs_attention')!;
		expect(f).toMatchObject({ figure: n, level: 'act', today: true });
		expect(f.headline).toBe(`${n} things are under Needs attention on the Dashboard today: 1 campaign and ${ba.segments.length === 1 ? '1 segment' : `${ba.segments.length} segments`}.`);
		expect(f.action!.href).toMatch(/^\/campaign\/\d+$/);
	});

	it('a capped list says "at least"', async () => {
		for (let i = 0; i < 11; i++) {
			await run(
				`INSERT INTO lists (name, kind, rules) VALUES (?, 'segment', ?)`,
				`${PREFIX}broken-${i}`,
				JSON.stringify({ match: 'all', rules: [{ field: 'list', op: 'in', value: '987654' }] })
			);
		}
		const ba = await brokenAttention(db);
		expect(ba.segments.length).toBe(10);
		const f = find(await review(), 'needs_attention')!;
		expect(f.figure).toBe(10 + ba.campaigns.length + ba.automations.length);
		expect(f.headline.startsWith('At least ')).toBe(true);
		expect(f.headline).toContain('or more.');
	});
});

describe('pipeline findings', () => {
	async function stageRow(name: string, position: number, kind: string): Promise<number> {
		return await id(`INSERT INTO pipeline_stages (name, color, position, kind) VALUES (?, 'muted', ?, ?) RETURNING id`, name, position, kind);
	}
	async function hist(contactId: number, from: number | null, to: number | null, createdAt: string) {
		await run(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, ?, ?, 'user', ?)`, contactId, from, to, createdAt);
	}
	async function deals(prefix: string, lead: number, outcome: number, n: number, at: string) {
		for (let i = 0; i < n; i++) {
			const cid = await contact(`${prefix}${i}`);
			await hist(cid, null, lead, '2026-03-01 10:00:00');
			await hist(cid, lead, outcome, at);
		}
	}

	it('deals won and wins from email equal Win rate and Wins by email', async () => {
		const lead = await stageRow('Lead', 0, 'open');
		const won = await stageRow('Won', 1, 'won');
		const lost = await stageRow('Lost', 2, 'lost');
		const clicker = await contact('w1');
		await hist(clicker, null, lead, '2026-03-01 10:00:00');
		await hist(clicker, lead, won, '2026-06-10 10:00:00');
		await deals('ww', lead, won, 3, '2026-06-05 10:00:00');
		await deals('l', lead, lost, 2, '2026-06-05 10:00:00');
		await deals('pw', lead, won, 2, '2026-05-01 10:00:00');
		await deals('pl', lead, lost, 4, '2026-05-01 10:00:00');
		const cid = await id(
			`INSERT INTO campaigns (subject, body_md, body_html, from_email, list_id, status, sent_at, created_at) VALUES ('Offer', 'b', '<p>b</p>', 'team@ourco.example', ?, 'sent', '2026-06-04 10:00:00', '2026-06-04 10:00:00') RETURNING id`,
			listId
		);
		const rid = await id(`INSERT INTO recipients (campaign_id, contact_id, email, status) VALUES (?, ?, ?, 'accepted') RETURNING id`, cid, clicker, `${PREFIX}w1@x.example`);
		await run(`INSERT INTO events (campaign_id, recipient_id, contact_id, type, detail, recorded_at) VALUES (?, ?, ?, 'click', '{}', '2026-06-05 10:00:00')`, cid, rid, clicker);
		const r = await review();
		const rate = (await report('win-rate', CUR)).rows[0]!;
		const prevRate = (await report('win-rate', PREV)).rows[0]!;
		expect([rate.won, rate.lost, rate.win_rate]).toEqual([4, 2, 67]);
		expect(find(r, 'deals_won')).toMatchObject({ figure: rate.won, previous: prevRate.won, level: 'good' });
		expect(find(r, 'deals_won')!.headline).toContain(`${rate.win_rate}% win rate (it was ${prevRate.win_rate}%)`);
		const credit = await report('wins-by-email', CUR);
		const email = credit.rows.filter((row) => row.source !== NO_CLICK_LABEL);
		expect(find(r, 'wins_email')).toMatchObject({ figure: total(email, 'won_deals'), level: 'good' });
		expect(find(r, 'wins_email')!.figure).toBe(1);
		// 2 wins in the period before: under the minimum of 3, so not compared.
		expect(find(r, 'wins_email')).toMatchObject({ previous: null, change: null });
	});

	it('win rate: 10 points down is worth watching, 10 up is going well, 5 is not; a small period before is not compared', async () => {
		const cases: [number, number, ReviewFinding['level'], number | null][] = [
			[3, 2, 'watch', 3], // 60% before, 50% now
			[2, 3, 'good', 2], // 40% before
			[6, 5, 'info', 6], // 55% before
			[2, 2, 'info', null] // 4 closed before: under the minimum
		];
		for (const [pw, pl, level, previous] of cases) {
			await fresh();
			const lead = await stageRow('Lead', 0, 'open');
			const won = await stageRow('Won', 1, 'won');
			const lost = await stageRow('Lost', 2, 'lost');
			await deals('cw', lead, won, 5, '2026-06-05 10:00:00');
			await deals('cl', lead, lost, 5, '2026-06-05 10:00:00');
			await deals('pw', lead, won, pw, '2026-05-01 10:00:00');
			await deals('pl', lead, lost, pl, '2026-05-01 10:00:00');
			const f = find(await review(), 'deals_won')!;
			expect(f.level, `${pw} won, ${pl} lost before`).toBe(level);
			expect(f.previous, `${pw} won, ${pl} lost before`).toBe(previous);
		}
	});

	it('just under the minimum closed deals emits nothing', async () => {
		const lead = await stageRow('Lead', 0, 'open');
		const won = await stageRow('Won', 1, 'won');
		await deals('d', lead, won, MIN_CLOSED_DEALS - 1, '2026-06-05 10:00:00');
		const r = await review();
		expect(find(r, 'deals_won')).toBeUndefined();
		expect(skipText(r, 'deals_won')).toBe('Not enough deals closed to judge your win rate: 4 in this period, 5 needed.');
	});
});

describe('who sees what', () => {
	async function connectZoho() {
		await db.batch([
			db.prepare(`INSERT INTO integration_secrets (provider, blob, last4, set_at) VALUES ('zoho_books', 'v1.SEALED', 'abcd', '2026-06-01 00:00:00')`),
			db.prepare(`INSERT INTO app_state (key, value) VALUES ('zoho_books_org', ?)`).bind('{"id":"1","name":"Org","currency_code":"USD"}')
		]);
		const co = await id(`INSERT INTO companies (name) VALUES (?) RETURNING id`, `${PREFIX}acme`);
		await run(
			`INSERT INTO company_zoho_contacts (company_id, zoho_contact_id, contact_name, linked_at, last_synced_at) VALUES (?, 'zc-acme', 'acme', '2026-06-01 09:00:00', '2026-06-14 08:30:00')`,
			co
		);
		await run(
			`INSERT INTO company_metrics (company_id, ar_outstanding, ar_overdue, billing_currency, zoho_synced_at) VALUES (?, 500, 200, 'USD', '2026-06-14 08:30:00')`,
			co
		);
	}

	it('an admin without Zoho Books gets a skipped line for money owed', async () => {
		const r = await review(admin);
		expect(find(r, 'money_owed')).toBeUndefined();
		expect(skipText(r, 'money_owed')).toContain('Zoho Books');
	});

	it('with Zoho connected an admin gets money owed, as of the last Zoho sync, not "today"', async () => {
		await connectZoho();
		const f = find(await review(admin), 'money_owed')!;
		expect(f).toMatchObject({ level: 'act', adminOnly: true, today: false, figure: 200, currency: 'USD' });
		expect(f.headline).toBe('USD 200.00 is overdue as of the last Zoho sync, out of USD 500.00 owed by 1 company.');
	});

	it('a member gets neither the finding, nor a skipped line, nor page data about it', async () => {
		await connectZoho();
		const r = await review(member);
		expect(r.findings.some((f) => f.adminOnly)).toBe(false);
		expect(r.skipped.some((s) => s.key === 'money_owed')).toBe(false);
		expect(JSON.stringify(r)).not.toMatch(/money|owed|zoho|invoice|overdue|USD/i);
		const page = await reviewLoad({
			locals: { user: { role: 'member' } },
			platform: { env: { DB: db } },
			url: new URL('http://app.test/reports/review')
		} as never);
		expect(JSON.stringify(page)).not.toMatch(/money|owed|zoho|invoice|overdue|USD/i);
	});
});

describe('the whole review', () => {
	it('is sorted by level, and every finding links a built-in report on its dates', async () => {
		await blast('Spring sale', 'c1', 250, '2026-06-01 10:00:00', { clicks: 10, hard: 6, spam: 1, unsubs: 2 });
		await blast('June news', 'c2', 150, '2026-06-05 10:00:00', { clicks: 30 });
		await blast('April news', 'c0', 300, '2026-05-01 10:00:00', { clicks: 60 });
		const r = await review();
		const order = r.findings.map((f) => LEVEL_ORDER[f.level]);
		expect(order).toEqual([...order].sort((a, b) => a - b));
		expect(r.range).toMatchObject({ key: '30d', fromDay: CUR.from, toDay: CUR.to });
		expect(r.previous).toMatchObject({ fromDay: PREV.from, toDay: PREV.to });
		expect(r.unreadable).toBe(0);
		for (const f of r.findings) {
			if (!f.report.href.startsWith('/reports/b/')) continue;
			const dates = f.report.href.includes('campaign-performance') ? ECUR : CUR;
			expect(f.report.href, f.key).toContain(`p_from=${dates.from}&p_to=${dates.to}`);
		}
		expect(changeText(find(r, 'click_rate')!)).toBe('−10 pts');
	});

	it('the 90-day range: periods, the email dates and the links', async () => {
		await blast('March', 'c1', 250, '2026-03-20 10:00:00', { clicks: 25 });
		const r = await review(admin, '90d');
		expect(r.range).toMatchObject({ key: '90d', fromDay: '2026-03-17', toDay: '2026-06-14', days: 90 });
		expect(r.previous).toMatchObject({ fromDay: '2025-12-17', toDay: '2026-03-16' });
		const f = find(r, 'click_rate')!;
		expect(f.figure).toBe(10);
		expect(f.report.href).toBe('/reports/b/campaign-performance?p_range=custom&p_from=2026-03-17&p_to=2026-06-11&p_localdays=1');
		const local = (await linked(f.report.href)).result;
		expect(total(local.rows, 'recipients')).toBe(250);
	});

	it('a report that fails is said plainly in the skipped list; the error itself only goes to the log', async () => {
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const broken = wrapped(/form_submissions/);
		const r = await review(admin, '30d', UTC, broken.db);
		expect(r.unreadable).toBeGreaterThan(0);
		expect(skipText(r, 'form_held')).toBe('This report could not be read: Form results.');
		// Held and submissions share that reason: it is listed once.
		expect(r.skipped.filter((s) => s.text === 'This report could not be read: Form results.')).toHaveLength(1);
		expect(r.skipped.some((s) => s.text.includes('boom'))).toBe(false);
		expect(logged).toHaveBeenCalled();
	});

	it('statements per page load (30 and 90 days)', async () => {
		await blast('Now', 'c1', 250, '2026-06-01 10:00:00', { clicks: 10 });
		await blast('Then', 'c0', 250, '2026-05-01 10:00:00', { clicks: 10 });
		await blast('March', 'c2', 250, '2026-03-20 10:00:00', { clicks: 10 });
		const month = wrapped();
		await review(admin, '30d', UTC, month.db);
		const quarter = wrapped();
		await review(admin, '90d', UTC, quarter.db);
		await run(`INSERT INTO marketing_spend (start_date, end_date, channel, amount_minor, label) VALUES ('2026-05-01', '2026-06-14', 'ads', 10000, '')`);
		const withSpend = wrapped();
		await review(admin, '30d', UTC, withSpend.db);
		await run(`DELETE FROM marketing_spend`);
		// Measured at 47 (30 days), 42 (90 days) and 50 (30 days, an admin with marketing spend) with
		// these sends: a guard against a read creeping in per row.
		expect(month.count()).toBeLessThanOrEqual(48);
		expect(quarter.count()).toBeLessThanOrEqual(48);
		expect(withSpend.count()).toBeLessThanOrEqual(51);
	});

	it('the page groups by level with text labels, folds the skipped list, and Reports links it first', () => {
		expect(reviewPage).toContain('Not shown, and why');
		expect(reviewPage).toContain('Nothing needs action for this period.');
		expect(reviewPage).toContain('Some reports could not be read');
		expect(reviewPage).toContain('class="level"');
		const link = homePage.indexOf('href="/reports/review"');
		expect(link).toBeGreaterThan(-1);
		expect(link).toBeLessThan(homePage.indexOf('{#if data.pinned.length}'));
	});
});

// Second review (#862).
describe('the email cards against the linked report, comparison on (the page default)', () => {
	beforeEach(async () => {
		await fresh(LA);
	});

	it('the previous window, previous figure and change equal the report’s summary line', async () => {
		await blast('Edge late', 'cl', 150, '2026-06-12 01:00:00', { clicks: 30 });
		await blast('Middle', 'cm', 150, '2026-06-01 10:00:00', { clicks: 15, unsubs: 1 });
		await blast('Before', 'cb', 300, '2026-05-01 10:00:00', { clicks: 60 });
		// In the page's previous period (16 April to 15 May) but not in the email one (19 April to 15 May).
		await blast('Old window', 'co', 300, '2026-04-17 17:00:00');
		const r = await review(admin, '30d', LA);
		const p = reviewPeriods(NOW, LA, '30d');
		const prev = emailPrevious(emailPeriod(p.current, LA), LA);
		expect([prev.fromDay, prev.toDay]).toEqual([EPREV.from, EPREV.to]);
		const click = find(r, 'click_rate')!;
		expect(click).toMatchObject({ figure: 15, previous: 20, change: -5, level: 'watch' });
		const url = new URL(click.report.href, 'http://app.test');
		const def = builtInByKey('campaign-performance')!;
		const result = await runBuiltIn(db, def, await resolveParamsIn(db, def, url.searchParams, NOW), admin, NOW);
		expect(result.compare!.previous).toEqual({ from: prev.from, to: prev.to });
		const line = (key: string) => result.compare!.summary.find((m) => m.key === key)!;
		expect([line('click_rate').current, line('click_rate').previous, line('click_rate').change]).toEqual([click.figure, click.previous, click.change]);
		const unsub = find(r, 'unsub_rate')!;
		expect([line('unsub_rate').current, line('unsub_rate').previous, line('unsub_rate').change]).toEqual([unsub.figure, unsub.previous, unsub.change]);
		expect(click.note).toBe('Covers campaigns sent 16 May to 11 June 2026, against 19 April to 15 May 2026, leaving out the last 3 days so recent sends have time to collect clicks.');
	});

	it('a rounding edge: the card pools the rows’ rates exactly as the summary line does', async () => {
		// 1 of 200 (0.5%) and 9 of 211 (4.3% as shown): 10 of 411 is 2.4%, the summary line pools to 2.5%.
		await blast('Small', 'ca', 200, '2026-06-01 10:00:00', { clicks: 1 });
		await blast('Other', 'cb', 211, '2026-06-02 10:00:00', { clicks: 9 });
		const click = find(await review(admin, '30d', LA), 'click_rate')!;
		expect(click.figure).toBe(2.5);
		const url = new URL(click.report.href, 'http://app.test');
		const def = builtInByKey('campaign-performance')!;
		const result = await runBuiltIn(db, def, await resolveParamsIn(db, def, url.searchParams, NOW), admin, NOW);
		expect(result.compare!.summary.find((m) => m.key === 'click_rate')!.current).toBe(click.figure);
	});
});

describe('load guards', () => {
	it('a period with more campaigns than the report’s row limit is skipped, as the report shows no summary', async () => {
		const many = async (n: number, sentAt: string) =>
			run(
				`WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?1)
				 INSERT INTO campaigns (subject, body_md, body_html, from_email, list_id, status, sent_at, created_at)
				 SELECT 'Bulk ' || i, 'b', '<p>b</p>', 'team@ourco.example', ?2, 'sent', ?3, ?3 FROM k`,
				n,
				listId,
				sentAt
			);
		await many(101, '2026-06-01 10:00:00');
		const r = await review();
		expect(skipText(r, 'email')).toBe(
			'Email findings (click rate, best and weakest campaign, hard bounces, complaints, unsubscribes): too many campaigns in this period to add up here. Open Campaign performance.'
		);
	});

	it('a cut previous period says there were too many campaigns before, not too little', async () => {
		await blast('Now', 'c1', 250, '2026-06-01 10:00:00', { clicks: 10 });
		await run(
			`WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 101)
			 INSERT INTO campaigns (subject, body_md, body_html, from_email, list_id, status, sent_at, created_at)
			 SELECT 'Old ' || i, 'b', '<p>b</p>', 'team@ourco.example', ?1, 'sent', '2026-05-01 10:00:00', '2026-05-01 10:00:00' FROM k`,
			listId
		);
		// The click rate card is left out then (see the confirmation pass); the counts cards say why there is no "before".
		const f = find(await review(), 'bounce_rate')!;
		expect(f).toMatchObject({ previous: null, change: null });
		expect(f.note).toContain('There were too many campaigns in the period before to add up here.');
	});

	it('the cheap send count reads the same sends as Campaign performance, before any event is loaded', async () => {
		await blast('Now', 'c1', 250, '2026-06-01 10:00:00');
		await blast('Then', 'c0', 120, '2026-05-01 10:00:00');
		const p = reviewPeriods(NOW, UTC, '30d');
		const ec = emailPeriod(p.current, UTC);
		const ep = emailPrevious(ec, UTC);
		expect(await campaignSendRows(db, [ec, ep])).toEqual([
			total((await report('campaign-performance', ECUR, {}, true)).rows, 'recipients'),
			total((await report('campaign-performance', EPREV, {}, true)).rows, 'recipients')
		]);
	});
});

describe('Deliverability alert settings decide the bounce and complaint levels', () => {
	async function settings(o: { hardWarn: number; hardCrit: number; complaintWarn: number; complaintCrit: number }) {
		await saveAlertConfig(db, { ...(await getAlertConfig(db)), ...o });
	}

	it('the saved warning line gives watch, the critical line act', async () => {
		await settings({ hardWarn: 0.01, hardCrit: 0.03, complaintWarn: 0.002, complaintCrit: 0.004 });
		await blast('Warn', 'c1', 1000, '2026-06-01 10:00:00', { hard: 15, spam: 1 }); // 1.5% hard, 0.1% complaints
		let r = await review();
		expect(find(r, 'bounce_rate')).toMatchObject({ figure: 1.5, level: 'watch' });
		expect(find(r, 'bounce_rate')!.headline).toContain('at or over the 1% warning level');
		expect(find(r, 'complaint_rate')).toMatchObject({ figure: 1, level: 'good' });
		await fresh();
		await settings({ hardWarn: 0.01, hardCrit: 0.03, complaintWarn: 0.002, complaintCrit: 0.004 });
		await blast('Crit', 'c1', 1000, '2026-06-01 10:00:00', { hard: 30, spam: 4 });
		r = await review();
		expect(find(r, 'bounce_rate')).toMatchObject({ figure: 3, level: 'act' });
		expect(find(r, 'complaint_rate')).toMatchObject({ figure: 4, level: 'act' });
		await fresh();
		await settings({ hardWarn: 0.01, hardCrit: 0.03, complaintWarn: 0.002, complaintCrit: 0.004 });
		await blast('Between', 'c1', 1000, '2026-06-01 10:00:00', { spam: 3 });
		expect(find(await review(), 'complaint_rate')).toMatchObject({ figure: 3, level: 'watch' });
	});

	it('the defaults: complaints at 0.05% are worth watching; a small sample never needs action', async () => {
		await blast('Half', 'c1', 2000, '2026-06-01 10:00:00', { spam: 1 }); // 0.05%
		expect(find(await review(), 'complaint_rate')).toMatchObject({ figure: 1, level: 'watch' });
		await fresh();
		await settings({ hardWarn: 0.02, hardCrit: 0.05, complaintWarn: 0.0005, complaintCrit: 0.001 });
		await blast('Small', 'c1', 900, '2026-06-01 10:00:00', { spam: 5 }); // 0.56%, under 1,000 sends
		expect(find(await review(), 'complaint_rate')).toMatchObject({ level: 'watch' });
	});
});

describe('the local-days parameter name', () => {
	it('no built-in declares a param that would collide with it', () => {
		for (const def of BUILT_IN_REPORTS) {
			expect((def.params ?? []).some((param) => param.key === LOCAL_DAYS_PARAM), def.key).toBe(false);
		}
	});

	it('a preset range never carries it into CSV or pin links', () => {
		const def = builtInByKey('campaign-performance')!;
		const params = resolveParams(def, new URLSearchParams({ p_range: '30d', p_localdays: '1' }), NOW, LA);
		expect(paramQuery(def, params)).not.toContain('p_localdays');
		expect(builtInInfo(def, params).localDays).toBe(false);
	});
});

// Confirmation pass (#862).
describe('confirmation pass', () => {
	const bulk = (n: number, sentAt: string) =>
		run(
			`WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?1)
			 INSERT INTO campaigns (subject, body_md, body_html, from_email, list_id, status, sent_at, created_at)
			 SELECT 'Old ' || i, 'b', '<p>b</p>', 'team@ourco.example', ?2, 'sent', ?3, ?3 FROM k`,
			n,
			listId,
			sentAt
		);

	it('a previous period cut at 100 rows: no click or unsubscribe rate card (the report shows no summary), the counts cards stay', async () => {
		await blast('Now', 'c1', 250, '2026-06-01 10:00:00', { clicks: 8, spam: 1 });
		await bulk(101, '2026-05-01 10:00:00');
		const r = await review();
		for (const key of ['click_rate', 'unsub_rate']) expect(find(r, key), key).toBeUndefined();
		expect(skipText(r, 'click_rate')).toBe(
			'Click rate and unsubscribe rate aren’t shown: the days before (19 April to 15 May 2026) had more than 100 campaigns, so Campaign performance shows no summary line to match. Open Campaign performance.'
		);
		expect(find(r, 'complaint_rate')).toMatchObject({ figure: 1, previous: null });
		// The linked report, comparison on: its summary has no click rate line either.
		const href = find(r, 'complaint_rate')!.report.href;
		const def = builtInByKey('campaign-performance')!;
		const result = await runBuiltIn(db, def, await resolveParamsIn(db, def, new URL(href, 'http://app.test').searchParams, NOW), admin, NOW);
		expect(result.compare!.summary.some((m) => m.key === 'click_rate')).toBe(false);
	});

	it('the complaint card’s figure is the counts the report shows, with the rate as supporting text', async () => {
		await blast('Now', 'c1', 1000, '2026-06-01 10:00:00', { spam: 3 });
		await blast('Then', 'c0', 1000, '2026-05-01 10:00:00', { spam: 2 });
		const f = find(await review(), 'complaint_rate')!;
		expect(f).toMatchObject({ figure: 3, figureText: '3 complaints of 1,000 sent', previous: 2, change: 50, format: 'count' });
		expect(f.report.label).toBe('Campaign performance, complaint counts');
		expect(f.headline).toContain('a 0.3% rate');
		expect(f.note).toContain('The complaint rate was 0.2% before.');
		const def = builtInByKey('campaign-performance')!;
		const result = await runBuiltIn(db, def, await resolveParamsIn(db, def, new URL(f.report.href, 'http://app.test').searchParams, NOW), admin, NOW);
		const spam = result.compare!.summary.find((m) => m.key === 'spam')!;
		expect([spam.current, spam.previous, spam.change]).toEqual([f.figure, f.previous, f.change]);
	});

	it('alert settings that can’t be read fall back to the defaults and are logged, never a failed page', async () => {
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		await blast('Now', 'c1', 200, '2026-06-01 10:00:00', { hard: 4 });
		const broken = wrapped(undefined, 'deliverability_alerts_config');
		const r = await review(admin, '30d', UTC, broken.db);
		expect(find(r, 'bounce_rate')).toMatchObject({ figure: 2, level: 'watch' });
		expect(logged).toHaveBeenCalled();
	});

	it('a pin made from a local-days link keeps the flag; a pin without it is unchanged', async () => {
		const { pinBuiltInAction } = await import('../src/lib/server/reports/page');
		const { listBuiltInPins, setBuiltInPin } = await import('../src/lib/server/reports/store');
		const def = builtInByKey('form-results')!;
		const pin = async (fields: Record<string, string>) => {
			const body = new FormData();
			for (const [k, v] of Object.entries(fields)) body.set(k, v);
			try {
				await pinBuiltInAction({
					locals: { user: { role: 'admin' } },
					platform: { env: { DB: db } },
					params: { key: def.key },
					request: new Request('http://app.test/reports/b/form-results?/pin', { method: 'POST', body })
				} as never);
			} catch (err) {
				return (err as { location?: string }).location ?? '';
			}
			return '';
		};
		const base = { p_range: 'custom', p_from: CUR.from, p_to: CUR.to, pinned: '1' };
		const local = await pin({ ...base, p_localdays: '1' });
		expect(local).toContain('p_localdays=1');
		let stored = (await listBuiltInPins(db)).find((p) => p.key === def.key)!;
		expect(stored.params).toMatchObject({ range: 'custom', from: CUR.from, to: CUR.to, localdays: '1' });
		// The view it was pinned from is "pinned here".
		const fromPin = await resolveParamsIn(db, def, { get: (n: string) => (n.startsWith('p_') ? (stored.params[n.slice(2)] ?? null) : null) }, NOW);
		const view = await resolveParamsIn(db, def, new URL(local, 'http://app.test').searchParams, NOW);
		expect(paramQuery(def, fromPin)).toBe(paramQuery(def, view));
		// Without the flag: no flag on the pin (#895: the dates read local days either way).
		const plain = await pin(base);
		expect(plain).not.toContain('p_localdays');
		stored = (await listBuiltInPins(db)).find((p) => p.key === def.key)!;
		expect(stored.params).toEqual({ range: 'custom', from: CUR.from, to: CUR.to });
		await setBuiltInPin(db, def.key, null);
	});

	it('over the send bound now: the period before is not loaded either', async () => {
		await blast('Now', 'c1', 250, '2026-06-01 10:00:00');
		await blast('Then', 'c0', 250, '2026-05-01 10:00:00');
		const seen: string[] = [];
		// The cheap send count says 300,000 now and 250 before; every other read is real.
		const big = new Proxy(db, {
			get(target, key) {
				if (key === 'prepare') {
					return (sql: string) => {
						seen.push(sql);
						if (/AS w0/.test(sql)) {
							const fake = { bind: () => fake, first: async () => ({ w0: 300_000, w1: 250 }) };
							return fake as unknown as D1PreparedStatement;
						}
						return target.prepare(sql);
					};
				}
				const value = (target as unknown as Record<string | symbol, unknown>)[key];
				return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
			}
		});
		const r = await review(admin, '30d', UTC, big);
		expect(skipText(r, 'email')).toBe(
			'Email findings (click rate, best and weakest campaign, hard bounces, complaints, unsubscribes): too many campaign sends in this period to add up here: more than 200,000 sends, counting resends, to campaigns sent 16 May to 11 June 2026. Open Campaign performance.'
		);
		// Neither period's campaign events were loaded.
		expect(seen.some((sql) => /FROM events e\s+WHERE e\.campaign_id IN/.test(sql))).toBe(false);
	});
});
