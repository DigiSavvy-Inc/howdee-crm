// #833: built-in reports on forms, automations, unsubscribes and link clicks.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { CSV_BOM, CSV_NOT_COMPARABLE, reportCsv } from '../src/lib/report-view';
import { generateApiKey } from '../src/lib/server/api-keys';
import { campaignLinks } from '../src/lib/server/campaign-read';
import { clearDomainCache, SEEN_BASE_URL_KEY } from '../src/lib/server/public-url';
import { HELD_DETAIL, pruneSubmissions } from '../src/lib/server/forms';
import { referrerHost } from '../src/lib/server/reports/activity';
import {
	builtInByKey,
	builtInInfo,
	builtInVisible,
	COMPARE_NOT_OFFERED,
	resolveParams,
	runBuiltIn
} from '../src/lib/server/reports/builtins';
import { GET as runRefGET } from '../src/routes/api/v1/reports/[ref]/run/+server';

const db = (env as { DB: D1Database }).DB;
const admin = { role: 'admin' as const };
const member = { role: 'member' as const };
// The one clock reading every run here uses: current 30 days = 2026-05-16 12:00:00 → 2026-06-15 12:00:00,
// previous = 2026-04-16 11:59:59 → 2026-05-16 11:59:59.
const NOW = new Date('2026-06-15T12:00:00.000Z');

async function cleanup(): Promise<void> {
	const contacts = `(SELECT id FROM contacts WHERE email LIKE '%@r833.test')`;
	const automations = `(SELECT id FROM automations WHERE name LIKE 'r833%')`;
	const campaigns = `(SELECT id FROM campaigns WHERE subject LIKE 'r833%')`;
	// Child rows first (foreign keys).
	await db.batch([
		db.prepare(`DELETE FROM automation_branch_hits WHERE step_id IN (SELECT id FROM automation_steps WHERE automation_id IN ${automations})`),
		db.prepare(`DELETE FROM automation_enrollment_events WHERE automation_id IN ${automations}`),
		db.prepare(`DELETE FROM automation_restart_daily WHERE automation_id IN ${automations}`),
		db.prepare(`DELETE FROM automation_enrollments WHERE automation_id IN ${automations}`),
		db.prepare(`DELETE FROM automation_steps WHERE automation_id IN ${automations}`),
		db.prepare(`DELETE FROM automations WHERE name LIKE 'r833%'`),
		db.prepare(`DELETE FROM form_submissions WHERE form_id IN (SELECT id FROM forms WHERE slug LIKE 'r833-%')`),
		db.prepare(`DELETE FROM forms WHERE slug LIKE 'r833-%'`),
		db.prepare(`DELETE FROM events WHERE campaign_id IN ${campaigns}`),
		db.prepare(`DELETE FROM recipients WHERE campaign_id IN ${campaigns}`),
		db.prepare(`DELETE FROM unsubscribes WHERE email LIKE '%@r833.test'`),
		db.prepare(`DELETE FROM campaigns WHERE subject LIKE 'r833%'`),
		db.prepare(`DELETE FROM lists WHERE name LIKE 'r833%'`),
		db.prepare(`DELETE FROM contacts WHERE email LIKE '%@r833.test'`),
		db.prepare(`DELETE FROM api_keys WHERE label = 'r833'`),
		db.prepare(`DELETE FROM app_state WHERE key = 'public_base_url_seen' AND value = 'https://crm.myapp.example'`)
	]);
	clearDomainCache();
}

beforeEach(cleanup);
afterEach(async () => {
	vi.useRealTimers();
	await cleanup();
});

async function one(sql: string, ...binds: unknown[]): Promise<number> {
	const row = await db.prepare(sql).bind(...binds).first<{ id: number }>();
	return row!.id;
}

let seq = 0;
async function contact(opts: { archived?: boolean } = {}): Promise<number> {
	seq += 1;
	return one(`INSERT INTO contacts (email, subscribed, archived_at) VALUES (?, 1, ?) RETURNING id`, `p${seq}@r833.test`, opts.archived ? '2026-01-01 00:00:00' : null);
}

function params(key: string, query: string) {
	return resolveParams(builtInByKey(key)!, new URLSearchParams(query), NOW);
}

async function run(key: string, query: string, viewer: { role: 'admin' | 'member' } = admin, limit?: number) {
	return runBuiltIn(db, builtInByKey(key)!, params(key, query), viewer, NOW, limit ? { limit } : {});
}

// --- forms ---------------------------------------------------------------------------------

async function form(name: string, slug: string, opts: { retention?: number; created?: string } = {}): Promise<number> {
	return one(
		`INSERT INTO forms (name, slug, status, spec, retention_days, created_at) VALUES (?, ?, 'published', '{}', ?, ?) RETURNING id`,
		name,
		slug,
		opts.retention ?? 365,
		opts.created ?? '2026-01-01 00:00:00'
	);
}

async function seedForms() {
	// Created this year: nothing older than a year can have been deleted for them.
	const a = await form('r833 Signup', 'r833-signup');
	const b = await form('r833 Survey', 'r833-survey');
	const sub = (form: number, status: string, at: string, extra: { utm?: string; referrer?: string; held?: boolean } = {}) =>
		db
			.prepare(`INSERT INTO form_submissions (form_id, status, created_at, utm, referrer, held_at, detail) VALUES (?, ?, ?, ?, ?, ?, ?)`)
			.bind(form, status, at, extra.utm ?? null, extra.referrer ?? null, extra.held ? at : null, extra.held ? HELD_DETAIL : null)
			.run();
	const news = JSON.stringify({ utm_source: 'news', utm_campaign: 'spring' });
	// The same source in another case: one group.
	const newsUpper = JSON.stringify({ utm_source: ' News ', utm_campaign: 'Spring' });
	// This period.
	await sub(a, 'added', '2026-05-16 12:00:00'); // the window's first second: in
	await sub(a, 'added', '2026-06-01 10:00:00', { utm: news });
	await sub(a, 'updated', '2026-06-02 10:00:00', { utm: newsUpper });
	await sub(a, 'anonymous', '2026-06-03 10:00:00', { referrer: 'https://Blog.Example.net/post?x=1' });
	await sub(a, 'anonymous', '2026-06-04 10:00:00', { held: true, utm: news });
	await sub(a, 'spam', '2026-06-05 10:00:00', { utm: news });
	await sub(a, 'rejected', '2026-06-06 10:00:00');
	await sub(a, 'added', '2026-06-15 12:00:01'); // after now: out
	await sub(b, 'added', '2026-06-10 10:00:00');
	// The previous period.
	await sub(a, 'added', '2026-05-16 11:59:59'); // one second before: previous
	await sub(a, 'added', '2026-05-01 10:00:00');
	return { a, b };
}

describe('form results', () => {
	it('counts each form by what happened, with exact range bounds and the previous period', async () => {
		const { a, b } = await seedForms();
		const result = await run('form-results', 'p_range=30d');
		expect(result.columns.map((c) => c.key)).toEqual(['form', 'submissions', 'new_contacts', 'updated', 'no_contact', 'held', 'spam']);
		const ia = result.rowKeys!.indexOf(String(a));
		expect(result.rows[ia]).toEqual({ form: 'r833 Signup', submissions: 7, new_contacts: 2, updated: 1, no_contact: 1, held: 1, spam: 2 });
		expect(result.rows[result.rowKeys!.indexOf(String(b))]).toMatchObject({ submissions: 1, new_contacts: 1 });
		expect(result.links!.form[ia]).toBe(`/forms/${a}?tab=submissions`);

		expect(result.columns.map((c) => c.label)).toEqual(['Form', 'Submissions', 'Created a contact', 'Updated a contact', 'No contact', 'Held now', 'Spam or rejected']);

		expect(result.compare).toMatchObject({ mode: 'keyed', key: 'form' });
		expect(result.compare!.metrics.map((m) => m.key)).toEqual(['submissions', 'new_contacts', 'updated', 'no_contact', 'spam']);
		// Held is today's state (a release moves it): never compared, and says why.
		expect(result.compare!.notComparable).toEqual([
			{
				key: 'held',
				label: 'Held now',
				reason: 'Held is how things stand today: releasing a held submission moves it to Created a contact or Updated a contact, so the earlier period can’t be rebuilt.'
			}
		]);
		expect(result.compare!.notes).toEqual(['Created a contact and Updated a contact include held submissions released since, in both periods']);
		expect(result.compare!.rows[ia]!.submissions).toEqual({ previous: 2, change: 250 });
		expect(result.compare!.rows[ia]!.new_contacts).toEqual({ previous: 2, change: 0 });
		expect(result.compare!.rows[ia]!.held).toBeUndefined();
		// Spam is worse when it rises.
		expect(result.compare!.metrics.find((m) => m.key === 'spam')!.better).toBe('down');
		expect(result.warnings).toBeUndefined();
	});

	it('a report cut by its row limit reads the previous period for exactly the groups shown', async () => {
		const { a } = await seedForms();
		const result = await run('form-results', 'p_range=30d', admin, 1);
		expect(result.rowKeys).toEqual([String(a)]);
		expect(result.truncated).toBe(true);
		expect(result.compare!.rows[0]!.submissions).toEqual({ previous: 2, change: 250 });
		expect(result.compare!.incomplete).toBe(false);
	});

	it('members see the same, and the CSV adds previous and change columns', async () => {
		await seedForms();
		expect(await builtInVisible(db, builtInByKey('form-results')!, member)).toBe(true);
		const asAdmin = await run('form-results', 'p_range=30d');
		const asMember = await run('form-results', 'p_range=30d', member);
		expect(asMember.rows).toEqual(asAdmin.rows);
		const lines = reportCsv(asAdmin.columns, asAdmin.rows, { compare: asAdmin.compare }).replace(CSV_BOM, '').split('\r\n');
		expect(lines[0]).toContain('Form,Submissions,Created a contact,Updated a contact,No contact,Held now,Spam or rejected,"Submissions, previous period","Submissions, change (%)"');
		expect(lines[0]!.endsWith('"Held now, change"')).toBe(true);
		expect(lines.some((line) => line.startsWith('r833 Signup,7,2,1,1,1,2,2,250,') && line.endsWith(`,${CSV_NOT_COMPARABLE}`))).toBe(true);
	});

	it('nothing is compared when the earlier period reaches past what a form keeps, and this period warns when it does', async () => {
		const short = await form('r833 Short', 'r833-short', { retention: 30 });
		const young = await form('r833 Young', 'r833-young', { retention: 30, created: '2026-06-01 00:00:00' });
		const sub = (id: number, at: string) => db.prepare(`INSERT INTO form_submissions (form_id, status, created_at) VALUES (?, 'added', ?)`).bind(id, at).run();
		await sub(short, '2026-06-01 10:00:00');
		await sub(young, '2026-06-02 10:00:00');
		const reason = 'Form submissions are kept for 30 days, so the earlier period is incomplete.';

		// Last 30 days: the previous window (from 16 April) starts before now minus 30 days (16 May 12:00).
		const result = await run('form-results', 'p_range=30d');
		expect(result.compare!.metrics).toEqual([]);
		expect(result.compare!.nothing).toBe(true);
		expect(result.compare!.notComparable.map((item) => [item.key, item.reason])).toEqual([
			['submissions', reason],
			['new_contacts', reason],
			['updated', reason],
			['no_contact', reason],
			['held', reason],
			['spam', reason]
		]);
		// This window starts exactly at the cut-off: complete, no warning.
		expect(result.warnings).toBeUndefined();
		const sources = await run('form-sources', 'p_range=30d');
		expect(sources.compare!.notComparable.map((item) => item.reason)).toEqual([reason, reason]);

		// Last 90 days starts before the cut-off: this period warns, for the form that existed then only.
		const quarter = await run('form-results', 'p_range=90d');
		expect(quarter.warnings).toEqual(['r833 Short keeps submissions for 30 days, so this period is incomplete.']);
		const csv = reportCsv(quarter.columns, quarter.rows, { compare: quarter.compare, warnings: quarter.warnings }).replace(CSV_BOM, '');
		expect(csv).toContain('\r\n\r\n"Warning: r833 Short keeps submissions for 30 days, so this period is incomplete."\r\n');
		// The same warning without comparison.
		expect((await run('form-results', 'p_range=90d&p_compare=off')).warnings).toEqual(quarter.warnings);
	});

	it('a form with no submission left in the range still warns, and a raised retention is still seen', async () => {
		// Kept 30 days: every old submission is gone, so nothing of it is in either window.
		await form('r833 Emptied', 'r833-emptied', { retention: 30 });
		const quarter = await run('form-results', 'p_range=90d&p_compare=off');
		expect(quarter.warnings).toEqual(['r833 Emptied keeps submissions for 30 days, so this period is incomplete.']);

		// Kept 30 days until recently, now 365: the prune had already deleted up to 1 May.
		await db.prepare(`DELETE FROM forms WHERE slug = 'r833-emptied'`).run();
		const raised = await form('r833 Raised', 'r833-raised', { retention: 365, created: '2025-01-01 00:00:00' });
		await db.prepare(`UPDATE forms SET pruned_before = '2026-05-01 00:00:00' WHERE id = ?`).bind(raised).run();
		await db.prepare(`INSERT INTO form_submissions (form_id, status, created_at) VALUES (?, 'added', '2026-06-01 10:00:00')`).bind(raised).run();
		expect((await run('form-results', 'p_range=90d&p_compare=off')).warnings).toEqual([
			'r833 Raised has deleted its submissions from before 2026-05-01, so this period is incomplete.'
		]);
		const month = await run('form-results', 'p_range=30d');
		expect(month.compare!.nothing).toBe(true);
		expect(month.compare!.notComparable[0]!.reason).toBe('Form submissions from before 2026-05-01 have been deleted, so the earlier period is incomplete.');
		// Last 7 days starts after it: compared, no warning.
		const week = await run('form-results', 'p_range=7d');
		expect(week.compare!.metrics.length).toBe(5);
		expect(week.warnings).toBeUndefined();
	});

	it('the prune records how far it has deleted, in the same batch, and never moves it back', async () => {
		const id = await form('r833 Pruned', 'r833-pruned', { retention: 30 });
		await db.prepare(`INSERT INTO form_submissions (form_id, status, created_at) VALUES (?, 'added', '2026-04-01 10:00:00')`).bind(id).run();
		await pruneSubmissions(db, 365, NOW);
		const row = async () => db.prepare(`SELECT pruned_before AS p, (SELECT COUNT(*) FROM form_submissions WHERE form_id = ?1) AS n FROM forms WHERE id = ?1`).bind(id).first<{ p: string; n: number }>();
		expect(await row()).toEqual({ p: '2026-05-16 12:00:00', n: 0 });
		// Retention raised: the recorded point stays.
		await db.prepare(`UPDATE forms SET retention_days = 365 WHERE id = ?`).bind(id).run();
		await pruneSubmissions(db, 365, NOW);
		expect((await row())!.p).toBe('2026-05-16 12:00:00');
	});

	it('a form keeping the default 365 days: Last 12 months is not compared with the 12 months before', async () => {
		const old = await form('r833 Old', 'r833-old', { created: '2024-01-01 00:00:00' });
		await db.prepare(`INSERT INTO form_submissions (form_id, status, created_at) VALUES (?, 'added', '2026-06-01 10:00:00')`).bind(old).run();
		const year = await run('form-results', 'p_range=12m');
		expect(year.compare!.nothing).toBe(true);
		expect(year.compare!.notComparable[0]!.reason).toBe('Form submissions are kept for 365 days, so the earlier period is incomplete.');
		expect(year.warnings).toBeUndefined();
		// Last 30 days is still compared.
		expect((await run('form-results', 'p_range=30d')).compare!.metrics.length).toBe(5);
	});
});

describe('form submissions by source', () => {
	it('groups accepted submissions by UTM value or referrer host; held, spam and rejected are left out', async () => {
		await seedForms();
		const bySource = await run('form-sources', 'p_by=utm_source&p_range=30d');
		expect(bySource.columns[0]).toMatchObject({ key: 'source', label: 'UTM source' });
		// "news" and " News " are one group, shown in lower case.
		expect(bySource.rows).toEqual([
			{ source: 'No UTM source', submissions: 3, new_contacts: 2 },
			{ source: 'news', submissions: 2, new_contacts: 1 }
		]);
		const byCampaign = await run('form-sources', 'p_by=utm_campaign&p_range=30d');
		expect(byCampaign.rows).toContainEqual({ source: 'spring', submissions: 2, new_contacts: 1 });
		expect(bySource.rowKeys).toEqual(['', 'news']);
		expect(bySource.compare!.rows[0]!.submissions).toEqual({ previous: 2, change: 50 });
		// news had nothing before: a real 0, so the change reads New.
		expect(bySource.compare!.rows[1]!.submissions).toEqual({ previous: 0, change: 'new' });

		const byReferrer = await run('form-sources', 'p_by=referrer_host&p_range=30d');
		expect(byReferrer.rows).toEqual([
			{ source: 'No referrer', submissions: 4, new_contacts: 3 },
			{ source: 'blog.example.net', submissions: 1, new_contacts: 0 }
		]);
		expect(referrerHost('not a url')).toBe('');
		expect(referrerHost('javascript:alert(1)')).toBe('');
	});
});

// --- automations ---------------------------------------------------------------------------

async function pass(automation: number, values: { enrolled: string; status: string; ended?: string; reason?: string }): Promise<number> {
	const who = await contact();
	return one(
		`INSERT INTO automation_enrollments (automation_id, contact_id, status, enrolled_at, ended_at, completed_reason) VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
		automation,
		who,
		values.status,
		values.enrolled,
		values.ended ?? null,
		values.reason ?? null
	);
}

describe('automation results', () => {
	it('counts starts and endings in the range; In it now is today’s value and never compared', async () => {
		const auto = await one(`INSERT INTO automations (name, status) VALUES ('r833 Flow', 'active') RETURNING id`);
		await pass(auto, { enrolled: '2026-06-01 10:00:00', status: 'completed', ended: '2026-06-05 10:00:00' });
		await pass(auto, { enrolled: '2026-06-01 10:00:00', status: 'completed', ended: '2026-06-06 10:00:00', reason: 'goal:reply' });
		await pass(auto, { enrolled: '2026-04-20 10:00:00', status: 'cancelled', ended: '2026-06-07 10:00:00' });
		await pass(auto, { enrolled: '2026-06-02 10:00:00', status: 'cancelled', ended: '2026-06-03 10:00:00', reason: 'restarted' });
		await pass(auto, { enrolled: '2026-06-02 10:00:00', status: 'failed', ended: '2026-06-08 10:00:00' });
		await pass(auto, { enrolled: '2026-06-03 10:00:00', status: 'active' });
		await pass(auto, { enrolled: '2026-05-01 10:00:00', status: 'completed', ended: '2026-05-02 10:00:00' });
		// Restarted passes the heartbeat pruned, tallied by day. Only days wholly inside a window count:
		// 16 May is cut by both windows (this one starts at 12:00, the previous ends at 11:59:59) and
		// 15 June by this one (it ends at 12:00), so neither is counted anywhere.
		for (const [day, count] of [
			['2026-06-10', 2],
			['2026-05-16', 7],
			['2026-06-15', 9],
			['2026-05-01', 4]
		] as const) {
			await db.prepare(`INSERT INTO automation_restart_daily (automation_id, day, n) VALUES (?, ?, ?)`).bind(auto, day, count).run();
		}
		// Long ago: outside both windows, read by neither.
		await pass(auto, { enrolled: '2025-01-01 10:00:00', status: 'completed', ended: '2025-01-02 10:00:00' });

		const result = await run('automation-results', 'p_range=30d');
		const i = result.rowKeys!.indexOf(String(auto));
		expect(result.rows[i]).toEqual({
			automation: 'r833 Flow',
			started: 5,
			finished: 1,
			goal: 1,
			left_early: 5,
			cancelled: 1,
			restarted: 3,
			failed: 1,
			in_now: 1
		});
		expect(result.columns.some((c) => c.key === 'date_passed')).toBe(false);
		expect(result.links!.in_now[i]).toBe(`/automations/${auto}?insp_status=active#inspector`);
		expect(result.links!.automation[i]).toBe(`/automations/${auto}`);

		const compare = result.compare!;
		expect(compare.metrics.map((m) => m.key)).toEqual(['started', 'finished', 'goal', 'left_early', 'cancelled', 'restarted', 'failed']);
		expect(compare.notComparable).toEqual([expect.objectContaining({ key: 'in_now' })]);
		expect(compare.rows[i]!.in_now).toBeUndefined();
		expect(result.columns.find((c) => c.key === 'started')!.label).toBe('Starts');
		expect(compare.rows[i]!.started).toEqual({ previous: 2, change: 150 });
		// The previous period's 4 pruned restarts (1 May, a whole day in it) are its only leavers.
		expect(compare.rows[i]!.restarted).toEqual({ previous: 4, change: -25 });
		expect(compare.rows[i]!.left_early).toEqual({ previous: 4, change: 25 });
		expect(compare.notes).toEqual([]);
		expect(compare.metrics.find((m) => m.key === 'left_early')!.better).toBe('down');
		expect(compare.metrics.find((m) => m.key === 'restarted')!.better).toBeNull();

		const csv = reportCsv(result.columns, result.rows, { compare }).replace(CSV_BOM, '').split('\r\n');
		expect(csv[0]!.endsWith('"In it now, change"')).toBe(true);
		expect(csv[1]!.endsWith(`,${CSV_NOT_COMPARABLE}`)).toBe(true);
	});
});

describe('restart automations', () => {
	it('starts, restarts and left early read n/a past the 30-day prune; other automations compare as usual', async () => {
		const plain = await one(`INSERT INTO automations (name, status) VALUES ('r833 Plain', 'active') RETURNING id`);
		const life = await one(`INSERT INTO automations (name, status, reentry) VALUES ('r833 Lifecycle', 'active', 'restart') RETURNING id`);
		for (const auto of [plain, life]) {
			await pass(auto, { enrolled: '2026-06-01 10:00:00', status: 'completed', ended: '2026-06-02 10:00:00' });
			await pass(auto, { enrolled: '2026-05-01 10:00:00', status: 'completed', ended: '2026-05-02 10:00:00' });
		}
		const result = await run('automation-results', 'p_range=30d');
		const ip = result.rowKeys!.indexOf(String(plain));
		const il = result.rowKeys!.indexOf(String(life));
		expect(result.rows[il]).toMatchObject({ started: 1, finished: 1 });
		const compare = result.compare!;
		expect(compare.rows[ip]!.started).toEqual({ previous: 1, change: 0 });
		for (const key of ['started', 'restarted', 'left_early']) expect(compare.rows[il]![key], key).toEqual({ previous: null, change: null });
		expect(compare.rows[il]!.finished).toEqual({ previous: 1, change: 0 });
		expect(compare.notes).toEqual([
			'Starts, Restarted and Left early read n/a for automations that restart passes (r833 Lifecycle): the passes a restart ended are deleted after 30 days, so the earlier period is incomplete'
		]);
		// This window starts at the cut-off: no warning. Last 90 days starts before it.
		expect(result.warnings).toBeUndefined();
		const quarter = await run('automation-results', 'p_range=90d&p_compare=off');
		// This period's starts and restarts are partly deleted too: blank, not a short count.
		expect(quarter.rows[quarter.rowKeys!.indexOf(String(life))]).toMatchObject({ started: null, restarted: null, left_early: null, finished: 2 });
		expect(quarter.rows[quarter.rowKeys!.indexOf(String(plain))]).toMatchObject({ started: 2, finished: 2 });
		expect(quarter.warnings).toEqual([
			'r833 Lifecycle restarts passes, and the passes a restart ended are deleted after 30 days, so Starts, Restarted and Left early are left blank for it in this period.'
		]);
		// Last 7 days: both windows are after the cut-off, everything compared.
		const week = await run('automation-results', 'p_range=7d');
		expect(week.compare!.notes).toEqual([]);
	});

	it('rows only in the previous period are matched by automation id, not by name', async () => {
		const twinRestart = await one(`INSERT INTO automations (name, status, reentry) VALUES ('r833 Twin', 'active', 'restart') RETURNING id`);
		const twinPlain = await one(`INSERT INTO automations (name, status) VALUES ('r833 Twin', 'active') RETURNING id`);
		for (const auto of [twinRestart, twinPlain]) await pass(auto, { enrolled: '2026-05-01 10:00:00', status: 'completed', ended: '2026-05-02 10:00:00' });
		const result = await run('automation-results', 'p_range=30d');
		const only = result.compare!.onlyPrevious;
		expect(only.map((item) => item.rowKey).sort()).toEqual([String(twinRestart), String(twinPlain)].sort());
		const restartRow = only.find((item) => item.rowKey === String(twinRestart))!;
		const plainRow = only.find((item) => item.rowKey === String(twinPlain))!;
		expect(restartRow.cells.started).toEqual({ previous: null, change: null });
		expect(plainRow.cells.started).toEqual({ previous: 1, change: -100 });
	});
});

describe('automation step drop-off', () => {
	it('lists steps in canvas order with arrivals and path decisions in the range', async () => {
		const auto = await one(`INSERT INTO automations (name, status) VALUES ('r833 Drop', 'active') RETURNING id`);
		const step = (position: number, type: string, extra: { parent?: number; label?: string; gate?: string } = {}) =>
			one(
				`INSERT INTO automation_steps (automation_id, position, delay_before_seconds, subject, body_md, from_email, type, parent_step_id, branch_label, gate_kind, gate_name, tag_action, tag_name)
				 VALUES (?, ?, 0, ?, 'x', 'news@ourco.example', ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
				auto,
				position,
				'Welcome',
				type,
				extra.parent ?? null,
				extra.label ?? null,
				extra.gate ? 'tag' : null,
				extra.gate ?? null,
				type === 'tag' ? 'add' : null,
				type === 'tag' ? 'engaged' : null
			);
		const s1 = await step(0, 'email');
		const s2 = await step(1, 'branch', { gate: 'vip' });
		const s3 = await step(0, 'tag', { parent: s2, label: 'yes' });
		const e1 = await pass(auto, { enrolled: '2026-06-01 10:00:00', status: 'completed', ended: '2026-06-03 10:00:00' });
		const e2 = await pass(auto, { enrolled: '2026-06-01 10:00:00', status: 'completed', ended: '2026-06-03 10:00:00' });
		const e3 = await pass(auto, { enrolled: '2026-05-01 10:00:00', status: 'completed', ended: '2026-05-01 11:00:00' });
		const event = (enrollment: number, stepId: number, kind: string, at: string) =>
			db
				.prepare(`INSERT INTO automation_enrollment_events (enrollment_id, automation_id, contact_id, step_id, kind, at) VALUES (?, ?, 0, ?, ?, ?)`)
				.bind(enrollment, auto, stepId, kind, at)
				.run();
		await event(e1, s1, 'enrolled', '2026-06-01 10:00:00');
		await event(e1, s2, 'reached', '2026-06-02 10:00:00');
		await event(e1, s3, 'reached', '2026-06-03 10:00:00');
		await event(e2, s1, 'enrolled', '2026-06-01 10:00:00');
		await event(e2, s2, 'reached', '2026-06-02 10:00:00');
		await event(e3, s1, 'enrolled', '2026-05-01 10:00:00');
		const hit = (enrollment: number, label: string, at: string) =>
			db.prepare(`INSERT INTO automation_branch_hits (step_id, enrollment_id, label, decided_at) VALUES (?, ?, ?, ?)`).bind(s2, enrollment, label, at).run();
		await hit(e1, 'yes', '2026-06-02 10:00:00');
		await hit(e2, 'no', '2026-06-02 10:00:00');
		await hit(e3, 'no', '2026-05-01 10:30:00');

		const result = await run('automation-dropoff', `p_automation=${auto}&p_range=30d`);
		expect(result.rowKeys).toEqual([String(s1), String(s2), String(s3)]);
		expect(result.rows.map((row) => String(row.step).slice(0, 3))).toEqual(['1. ', '2. ', '3. ']);
		expect(result.rows[1]!.step).toBe('2. Condition: has tag “vip”?');
		expect(result.rows.map((row) => [row.reached, row.went_yes, row.went_no, row.paths])).toEqual([
			[2, null, null, null],
			[2, 1, 1, 'Yes · No'],
			[1, null, null, null]
		]);
		expect(result.note).toBe('r833 Drop · 2 starts in the range');
		expect(result.links!.step[1]).toBe(`/automations/${auto}#step-node-${s2}`);
		expect(result.compare!.rows[0]!.reached).toEqual({ previous: 1, change: 100 });
		expect(result.compare!.rows[1]!.went_no).toEqual({ previous: 1, change: 0 });
		expect(result.compare!.notComparable).toEqual([]);
		// The column help says a pass keeps its latest decision, and why the paths can exceed Reached.
		expect(result.columns.find((c) => c.key === 'went_no')!.definition).toContain('First path plus Second path can be more than Reached');

		// A Go to step: the paths are not compared. Restart mode: nothing is, past the prune.
		await db
			.prepare(
				`INSERT INTO automation_steps (automation_id, position, delay_before_seconds, subject, body_md, from_email, type, action_kind, target_step_id)
				 VALUES (?, 2, 0, '', 'x', 'news@ourco.example', 'action', 'goto_step', ?)`
			)
			.bind(auto, s1)
			.run();
		const looped = await run('automation-dropoff', `p_automation=${auto}&p_range=30d`);
		expect(looped.compare!.metrics.map((m) => m.key)).toEqual(['reached']);
		expect(looped.compare!.notComparable.map((item) => item.key)).toEqual(['went_yes', 'went_no']);
		expect(looped.compare!.notComparable[0]!.reason).toContain('Go to step');
		await db.prepare(`UPDATE automations SET reentry = 'restart' WHERE id = ?`).bind(auto).run();
		const restart = await run('automation-dropoff', `p_automation=${auto}&p_range=30d`);
		expect(restart.compare!.metrics).toEqual([]);
		expect(restart.compare!.notComparable.map((item) => item.reason)).toEqual([
			'This automation restarts passes, and the passes a restart ended are deleted after 30 days with their steps and paths, so the earlier period is incomplete.',
			'This automation restarts passes, and the passes a restart ended are deleted after 30 days with their steps and paths, so the earlier period is incomplete.',
			'This automation restarts passes, and the passes a restart ended are deleted after 30 days with their steps and paths, so the earlier period is incomplete.'
		]);
		expect(restart.warnings).toBeUndefined();
		expect((await run('automation-dropoff', `p_automation=${auto}&p_range=90d`)).warnings).toEqual([
			'This automation restarts passes, and the passes a restart ended are deleted after 30 days with their steps and paths, so Reached and the path counts are incomplete for this period.'
		]);
	});
});

// --- unsubscribes and link clicks ----------------------------------------------------------

async function seedCampaigns() {
	const list = await one(`INSERT INTO lists (name, kind) VALUES ('r833 list', 'list') RETURNING id`);
	const campaign = (subject: string, sentAt: string, system: string | null = null) =>
		one(
			`INSERT INTO campaigns (subject, body_md, body_html, list_id, from_email, status, sent_at, system_kind) VALUES (?, 'x', 'x', ?, 'news@ourco.example', 'sent', ?, ?) RETURNING id`,
			subject,
			list,
			sentAt,
			system
		);
	return {
		c1: await campaign('r833 June', '2026-06-01 09:00:00'),
		c2: await campaign('r833 April', '2026-04-01 09:00:00'),
		sys: await campaign('r833 system: confirm your address', '2026-06-01 09:00:00', 'confirmation')
	};
}

describe('unsubscribe reasons', () => {
	it('counts people once per address, by reason or by campaign; bounces and spam complaints are apart, and more is worse', async () => {
		const { c1, sys } = await seedCampaigns();
		const unsub = (email: string, reason: string | null, campaign: number | null, at: string) =>
			db.prepare(`INSERT INTO unsubscribes (email, reason, campaign_id, created_at) VALUES (?, ?, ?, ?)`).bind(email, reason, campaign, at).run();
		await unsub('a@r833.test', 'Too many emails', c1, '2026-06-01 10:00:00');
		await unsub('A@r833.test', 'Too many emails', c1, '2026-06-02 10:00:00');
		await unsub('b@r833.test', null, null, '2026-06-03 10:00:00');
		await unsub('c@r833.test', 'Too many emails', null, '2026-05-01 10:00:00');
		// Removals, not unsubscribes: the webhook's and the suppression sync's records.
		await unsub('d@r833.test', 'HardBounce', c1, '2026-06-04 10:00:00');
		await unsub('e@r833.test', 'Marked as spam', c1, '2026-06-04 10:00:00');
		await unsub('f@r833.test', 'postmark:SpamComplaint', null, '2026-06-04 10:00:00');
		await unsub('g@r833.test', 'postmark:HardBounce', null, '2026-06-04 10:00:00');
		// Postmark's own unsubscribe is a real one; a suppression of unknown kind is neither.
		await unsub('j@r833.test', 'postmark:Unknown', null, '2026-06-05 10:00:00');
		await unsub('h@r833.test', 'postmark:ManualSuppression', null, '2026-06-05 10:00:00');
		// An unsubscribe from system mail: its subject is never shown.
		await unsub('i@r833.test', 'Too many emails', sys, '2026-06-05 10:00:00');

		const byReason = await run('unsubscribe-reasons', 'p_range=30d');
		expect(byReason.columns.map((c) => c.label)).toEqual(['Reason', 'People who unsubscribed', 'Bounced, spam or other removal']);
		expect(byReason.rows).toEqual([
			{ group: 'Too many emails', unsubs: 2, bounced_spam: 0 },
			{ group: 'No reason given', unsubs: 1, bounced_spam: 0 },
			{ group: 'postmark:ManualSuppression', unsubs: 1, bounced_spam: 0 },
			{ group: 'Hard bounce (not an unsubscribe)', unsubs: 0, bounced_spam: 2 },
			{ group: 'Spam complaint (not an unsubscribe)', unsubs: 0, bounced_spam: 2 },
			{ group: 'Other Postmark suppression (not an unsubscribe)', unsubs: 0, bounced_spam: 1 }
		]);
		expect(byReason.note).toBe('4 people unsubscribed · 5 removed by a bounce, spam complaint or other suppression, not counted as unsubscribes');
		expect(byReason.compare!.rows[0]!.unsubs).toEqual({ previous: 1, change: 100 });
		expect(byReason.compare!.rows[1]!.unsubs).toEqual({ previous: 0, change: 'new' });
		expect(byReason.compare!.metrics.map((m) => [m.key, m.better])).toEqual([
			['unsubs', 'down'],
			['bounced_spam', 'down']
		]);

		const byCampaign = await run('unsubscribe-reasons', 'p_by=campaign&p_range=30d');
		expect(byCampaign.columns[0]!.label).toBe('Campaign');
		expect(byCampaign.rows).toEqual([
			{ group: 'No campaign, or system mail', unsubs: 3, bounced_spam: 3 },
			{ group: 'r833 June', unsubs: 1, bounced_spam: 2 }
		]);
		expect(byCampaign.links!.group).toEqual([null, `/campaign/${c1}`]);
		expect(JSON.stringify(byCampaign)).not.toContain('confirm your address');
	});
});

describe('link clicks', () => {
	it('counts real clicks per link; scanner fetches are their own column and never clicks', async () => {
		const { c1, c2 } = await seedCampaigns();
		const x1 = await contact();
		const x2 = await contact();
		const x3 = await contact();
		const recipient = (campaign: number, who: number) =>
			one(`INSERT INTO recipients (campaign_id, contact_id, email, status) VALUES (?, ?, 'r@r833.test', 'accepted') RETURNING id`, campaign, who);
		const r1 = await recipient(c1, x1);
		const r2 = await recipient(c1, x2);
		const r3 = await recipient(c2, x3);
		const click = (campaign: number, rec: number, who: number, type: string, url: string) =>
			db
				.prepare(`INSERT INTO events (campaign_id, recipient_id, contact_id, type, detail, recorded_at) VALUES (?, ?, ?, ?, ?, '2026-06-02 10:00:00')`)
				.bind(campaign, rec, who, type, JSON.stringify({ RecordType: 'Click', OriginalLink: url }))
				.run();
		const a = 'https://ourco.example/a';
		const b = 'https://ourco.example/b';
		await click(c1, r1, x1, 'click', a);
		await click(c1, r1, x1, 'click', a);
		await click(c1, r2, x2, 'click', a);
		await click(c1, r1, x1, 'click', b);
		for (let i = 0; i < 3; i++) await click(c1, r2, x2, 'scanner_click', a);
		await click(c1, r2, x2, 'unsubscribe_click', 'https://crm.myapp.example/unsubscribe?t=abc');
		await click(c2, r3, x3, 'click', a);

		const result = await run('link-clicks', 'p_range=30d');
		expect(result.columns.map((c) => c.key)).toEqual(['link', 'people', 'clicks', 'scanner_clicks', 'campaigns']);
		expect(result.rows).toEqual([
			{ link: a, people: 2, clicks: 3, scanner_clicks: 3, campaigns: 1 },
			{ link: b, people: 1, clicks: 1, scanner_clicks: 0, campaigns: 1 },
			{ link: 'Unsubscribe page', people: 1, clicks: 1, scanner_clicks: 0, campaigns: 1 }
		]);
		expect(result.note).toBe('1 campaign sent in the range');
		expect(result.compare).toBeUndefined();

		// One campaign: the range is ignored.
		const april = await run('link-clicks', `p_campaign=${c2}&p_range=7d`);
		expect(april.rows).toEqual([{ link: a, people: 1, clicks: 1, scanner_clicks: 0 }]);
		expect(april.note).toBe('Campaign: r833 April');

		// No comparison is offered; asking for one says so.
		expect(builtInInfo(builtInByKey('link-clicks')!, params('link-clicks', '')).compare).toBeNull();
		const asked = await run('link-clicks', 'p_range=30d&p_compare=previous');
		expect(asked.compareUnavailable).toBe(COMPARE_NOT_OFFERED);

		// The campaign page reads the link the same way.
		expect(await campaignLinks(db, c1)).toEqual([
			{ url: a, unique_clicks: 2, total_clicks: 3 },
			{ url: b, unique_clicks: 1, total_clicks: 1 },
			{ url: 'Unsubscribe page', unique_clicks: 1, total_clicks: 1, unsubscribe: true }
		]);
	});
});

// --- tokens in links ---------------------------------------------------------------------

/** A token-like string built from short parts (no long base64-like run in this file). */
function fakeToken(seed: string): string {
	return ['k' + seed, 'mx' + seed, ['Zq', seed, 'Pw', seed].join('_')].join('.');
}

async function clickSetup() {
	// The app's own host (the origin seen at setup), so its unsubscribe page is recognised.
	await db.prepare(`INSERT OR REPLACE INTO app_state (key, value) VALUES (?, 'https://crm.myapp.example')`).bind(SEEN_BASE_URL_KEY).run();
	clearDomainCache();
	const { c1 } = await seedCampaigns();
	const people = [];
	for (let i = 0; i < 3; i++) {
		const who = await contact();
		const rec = await one(`INSERT INTO recipients (campaign_id, contact_id, email, status) VALUES (?, ?, 'r@r833.test', 'accepted') RETURNING id`, c1, who);
		people.push({ who, rec });
	}
	const click = (rec: number, who: number | null, type: string, url: string) =>
		db
			.prepare(`INSERT INTO events (campaign_id, recipient_id, contact_id, type, detail, recorded_at) VALUES (?, ?, ?, ?, ?, '2026-06-02 10:00:00')`)
			.bind(c1, rec, who, type, JSON.stringify({ RecordType: 'Click', OriginalLink: url }))
			.run();
	return { c1, people, click };
}

/** Every place the report's rows go: the result, its CSV, and the API's JSON. */
async function everyOutput(query: string): Promise<string> {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	const result = await run('link-clicks', query);
	const csv = reportCsv(result.columns, result.rows, { compare: result.compare, warnings: result.warnings });
	const k = await generateApiKey();
	await db
		.prepare(`INSERT INTO api_keys (label, token_hash, token_prefix, token_last4, scope) VALUES ('r833', ?, ?, ?, 'read')`)
		.bind(k.tokenHash, k.prefix, k.last4)
		.run();
	const url = new URL(`https://app.test/api/v1/reports/builtin:link-clicks/run?${query}`);
	const res = await runRefGET({
		request: new Request(url, { headers: { authorization: `Bearer ${k.token}` } }),
		platform: { env },
		url,
		params: { ref: 'builtin:link-clicks' }
	} as any);
	expect(res.status).toBe(200);
	return [JSON.stringify(result), csv, await res.text()].join('\n');
}

describe('link clicks never output a per-recipient token', () => {
	it('a scanner fetch of an unsubscribe link folds into the one Unsubscribe page row, with no token', async () => {
		const { c1, people, click } = await clickSetup();
		const tokens = people.map((_, i) => fakeToken(`u${i}`));
		// What the webhook stores, then what reclassifyScannerClicks leaves: the unsubscribe
		// link fetched by a scanner, stored as scanner_click with the link (and token) still on it.
		for (const [i, p] of people.entries()) {
			await click(p.rec, p.who, 'unsubscribe_click', `https://crm.myapp.example/unsubscribe?t=${encodeURIComponent(tokens[i]!)}`);
			await db.prepare(`UPDATE events SET type = 'scanner_click' WHERE recipient_id = ? AND type = 'unsubscribe_click'`).bind(p.rec).run();
		}
		await click(people[0]!.rec, people[0]!.who, 'scanner_click', `https://crm.myapp.example/unsubscribe/one-click?t=${tokens[0]}`);
		// One person really opened the unsubscribe page.
		await click(people[1]!.rec, people[1]!.who, 'unsubscribe_click', `https://crm.myapp.example/unsubscribe?t=${tokens[1]}`);
		await click(people[2]!.rec, people[2]!.who, 'click', 'https://ourco.example/a');

		const result = await run('link-clicks', `p_campaign=${c1}`);
		expect(result.rows).toEqual([
			{ link: 'https://ourco.example/a', people: 1, clicks: 1, scanner_clicks: 0 },
			{ link: 'Unsubscribe page', people: 1, clicks: 1, scanner_clicks: 4 }
		]);
		const out = await everyOutput(`p_campaign=${c1}`);
		for (const token of tokens) {
			expect(out).not.toContain(token);
			expect(out).not.toContain(encodeURIComponent(token));
		}
		expect(out).not.toContain('unsubscribe?t=');
		// The campaign page's table reads the same way.
		expect(await campaignLinks(db, c1)).toEqual([
			{ url: 'https://ourco.example/a', unique_clicks: 1, total_clicks: 1 },
			{ url: 'Unsubscribe page', unique_clicks: 1, total_clicks: 1, unsubscribe: true }
		]);
	});

	it('the same link with three dsv values is one row, People 3, and no dsv value is output', async () => {
		const { c1, people, click } = await clickSetup();
		const tokens = people.map((_, i) => fakeToken(`d${i}`));
		const site = 'https://ourco.example/pricing';
		// decorateLinks: ?dsv= on a plain link, &dsv= after a query (and the HTML-escaped &amp;dsv=), before a #hash.
		await click(people[0]!.rec, people[0]!.who, 'click', `${site}?dsv=${tokens[0]}`);
		await click(people[0]!.rec, people[0]!.who, 'click', `${site}?dsv=${tokens[0]}`);
		await click(people[1]!.rec, people[1]!.who, 'click', `${site}?dsv=${tokens[1]}`);
		await click(people[2]!.rec, null, 'click', `${site}?dsv=${tokens[2]}`); // no contact on the event: its recipient's
		await click(people[2]!.rec, people[2]!.who, 'scanner_click', `${site}?dsv=${tokens[2]}`);
		await click(people[0]!.rec, people[0]!.who, 'click', `${site}?plan=pro&dsv=${tokens[0]}#faq`);
		await click(people[1]!.rec, people[1]!.who, 'click', `${site}?plan=pro&amp;dsv=${tokens[1]}#faq`);
		// A prefilled form link carries the contact's token as ?c=.
		await click(people[0]!.rec, people[0]!.who, 'click', `https://crm.myapp.example/f/signup?c=${tokens[0]}`);
		await click(people[1]!.rec, people[1]!.who, 'click', `https://crm.myapp.example/f/signup?c=${tokens[1]}`);

		const result = await run('link-clicks', `p_campaign=${c1}`);
		expect(result.rows).toEqual([
			{ link: site, people: 3, clicks: 4, scanner_clicks: 1 },
			{ link: 'https://crm.myapp.example/f/signup', people: 2, clicks: 2, scanner_clicks: 0 },
			{ link: `${site}?plan=pro#faq`, people: 2, clicks: 2, scanner_clicks: 0 }
		]);
		const out = await everyOutput(`p_campaign=${c1}`);
		for (const token of tokens) expect(out).not.toContain(token);
		expect(out).not.toContain('dsv=');

		// The campaign page: one row per link, counted by recipient, no token.
		const links = await campaignLinks(db, c1);
		expect(links).toEqual([
			{ url: site, unique_clicks: 3, total_clicks: 4 },
			{ url: 'https://crm.myapp.example/f/signup', unique_clicks: 2, total_clicks: 2 },
			{ url: `${site}?plan=pro#faq`, unique_clicks: 2, total_clicks: 2 }
		]);
		for (const token of tokens) expect(JSON.stringify(links)).not.toContain(token);
	});

	it('one campaign: only the kinds the picker offers; any other reads not found, never every campaign', async () => {
		const { sys } = await seedCampaigns();
		const other = (sql: string) => one(sql);
		const draft = await other(`INSERT INTO campaigns (subject, body_md, body_html, from_email, status) VALUES ('r833 draft', 'x', 'x', 'news@ourco.example', 'draft') RETURNING id`);
		const direct = await other(`INSERT INTO campaigns (subject, body_md, body_html, from_email, status, sent_at) VALUES ('r833 one to one', 'x', 'x', 'news@ourco.example', 'sent', '2026-06-01 09:00:00') RETURNING id`);
		for (const id of [sys, draft, direct]) {
			const result = await run('link-clicks', `p_campaign=${id}`);
			expect(result.rows).toEqual([]);
			expect(result.note).toBe(`Campaign #${id} not found`);
		}
	});
});

// --- API ------------------------------------------------------------------------------------

describe('API', () => {
	it('a read key runs the new built-ins as a member', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(NOW);
		await seedForms();
		const k = await generateApiKey();
		await db
			.prepare(`INSERT INTO api_keys (label, token_hash, token_prefix, token_last4, scope) VALUES ('r833', ?, ?, ?, 'read')`)
			.bind(k.tokenHash, k.prefix, k.last4)
			.run();
		const url = new URL('https://app.test/api/v1/reports/builtin:form-results/run?p_range=30d');
		const res = await runRefGET({
			request: new Request(url, { headers: { authorization: `Bearer ${k.token}` } }),
			platform: { env },
			url,
			params: { ref: 'builtin:form-results' }
		} as any);
		expect(res.status).toBe(200);
		const body = await res.json<any>();
		expect(body.data.rows.find((row: any) => row.form === 'r833 Signup')).toMatchObject({ submissions: 7, new_contacts: 2 });
		expect(body.data.compare.mode).toBe('keyed');
	});
});
