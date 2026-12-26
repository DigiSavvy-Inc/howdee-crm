// #888, review fixes: one unsubscribe count and rate on every page, open figures that are still
// being worked out, the human open rule, archived contacts in Stage conversion, unfinished periods.
// Hand-counted data. Docs: docs/reports.md → Every number means what its label says.
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { applyCounts, campaignCounts } from '../src/lib/server/reports/campaign-counts';
import { lastCampaign, loadTiles } from '../src/lib/server/dashboard';
import { parseSendLogFilter, sendLogRows } from '../src/lib/server/sendlog-query';
import { sendLogRates } from '../src/lib/sendlog-columns';
import { engagementBreakdown } from '../src/lib/server/campaign-engagement';
import { runReport } from '../src/lib/server/reports/engine';
import { withCurrentPeriod } from '../src/lib/server/reports/current-period';
import { humanPendingCount } from '../src/lib/server/reports/human-pending';
import { parseReportSpec } from '../src/lib/report-spec';
import { computeEngagement, TO_COMPUTE_SQL } from '../src/lib/server/engagement';
import { builtInByKey, resolveParams, runBuiltIn } from '../src/lib/server/reports/builtins';
import { stageConversionBetween } from '../src/lib/server/pipeline-insights';
import { loadPipelineSummary } from '../src/lib/server/pipeline-dashboard';
import { automationStepStats } from '../src/lib/server/automation-read';
import { deleteContactsByIds } from '../src/lib/server/contacts';
import { deliverabilityRates } from '../src/lib/server/deliverability';
import { insightTools } from '../src/lib/server/ai/tools/insights';
import { campaignUnsubSql, NOT_BY_EMAIL_REASONS } from '../src/lib/unsubscribe-reasons';
import { OPERATOR_UNSUB_REASON, UNSUBSCRIBE_REASONS } from '../src/lib/unsubscribe-page';
import { BULK_UNSUB_REASON } from '../src/lib/server/contact-bulk';
import { API_UNSUB_REASON } from '../src/lib/server/contact-write';
import { KEPT_OPTOUT_REASON } from '../src/lib/server/prior-optout';
import { chartView, shortLabel } from '../src/lib/report-view';
import { markSoFar } from '../src/lib/trend-chart';
import { formatValue } from '../src/lib/pipeline';
import { load as campaignPage } from '../src/routes/campaign/[id]/+page.server';
import { load as automationPage } from '../src/routes/automations/[id]/+page.server';

const db = (env as { DB: D1Database }).DB;
const P = 'rf888r-';
const NOW = new Date('2026-06-15T12:00:00Z');
const admin = { role: 'admin' as const };
const NO_FILTERS = { match: 'all' as const, rules: [] };
const ALL = 'p_range=all&p_compare=off';

const REAL_OPEN = JSON.stringify({ UserAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0', Client: { Name: 'Chrome', Family: 'Chrome' } });
const PROXY_OPEN = JSON.stringify({ UserAgent: 'Mozilla/5.0 (Macintosh) Mail/16.0', Client: { Name: 'Apple Mail', Family: 'Apple Mail' } });

async function report(key: string, query = '') {
	const def = builtInByKey(key)!;
	return await runBuiltIn(db, def, resolveParams(def, new URLSearchParams(query)), admin, NOW);
}
function pageEvent(path: string, id: number) {
	const url = new URL(`https://app.example${path}`);
	return { request: new Request(url), url, params: { id: String(id) }, locals: { user: { id: 1, role: 'admin' } }, platform: { env: { ...(env as object), SESSION_SECRET: 'test-secret' } } } as never;
}
const emails = (res: { rows: Record<string, unknown>[] }) => res.rows.map((r) => String(r.email).replace(P, '').replace('@figures.test', '')).sort();

async function one<T>(sql: string, ...binds: unknown[]): Promise<T> {
	return (await db.prepare(sql).bind(...binds).first<T>())!;
}
async function run(sql: string, ...binds: unknown[]): Promise<void> {
	await db.prepare(sql).bind(...binds).run();
}
async function contact(name: string, archived = false): Promise<number> {
	return (
		await one<{ id: number }>(
			`INSERT INTO contacts (email, subscribed, archived_at) VALUES (?, 1, ?) RETURNING id`,
			`${P}${name}@figures.test`,
			archived ? '2026-06-10 00:00:00' : null
		)
	).id;
}
async function list(name: string): Promise<number> {
	return (await one<{ id: number }>(`INSERT INTO lists (name, kind) VALUES (?, 'list') RETURNING id`, `${P}${name}`)).id;
}
async function campaign(subject: string, o: { listId?: number | null; sentAt?: string; automationId?: number | null; stepId?: number | null; systemKind?: string | null } = {}): Promise<number> {
	return (
		await one<{ id: number }>(
			`INSERT INTO campaigns (subject, body_md, body_html, body_text, from_email, status, sent_at, recipient_count, list_id, automation_id, automation_step_id, system_kind)
			 VALUES (?, 'md', '<p>x</p>', 'x', 'team@ourco.example', 'sent', ?, 0, ?, ?, ?, ?) RETURNING id`,
			`${P}${subject}`,
			o.sentAt ?? '2026-06-10 10:00:00',
			o.listId ?? null,
			o.automationId ?? null,
			o.stepId ?? null,
			o.systemKind ?? null
		)
	).id;
}
async function recipient(campaignId: number, contactId: number, o: { pass?: string | null; status?: string; sentAt?: string | null } = {}): Promise<number> {
	const email = (await one<{ email: string }>('SELECT email FROM contacts WHERE id = ?', contactId)).email;
	return (
		await one<{ id: number }>(
			`INSERT INTO recipients (campaign_id, contact_id, email, status, send_pass, sent_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
			campaignId,
			contactId,
			email,
			o.status ?? 'accepted',
			o.pass ?? null,
			o.sentAt ?? null
		)
	).id;
}
async function event(campaignId: number, recipientId: number, contactId: number, type: string, at = '2026-06-10 11:00:00', detail: string | null = null) {
	await run(
		'INSERT INTO events (campaign_id, recipient_id, contact_id, type, detail, recorded_at) VALUES (?, ?, ?, ?, ?, ?)',
		campaignId,
		recipientId,
		contactId,
		type,
		detail,
		at
	);
}
async function unsub(campaignId: number | null, contactId: number, reason: string | null, at?: string) {
	const email = (await one<{ email: string }>('SELECT email FROM contacts WHERE id = ?', contactId)).email;
	await run(
		"INSERT INTO unsubscribes (contact_id, campaign_id, email, reason, created_at) VALUES (?, ?, ?, ?, COALESCE(?, datetime('now')))",
		contactId,
		campaignId,
		email,
		reason,
		at ?? null
	);
}

beforeEach(async () => {
	// Children before contacts (foreign keys).
	await db.batch([
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM replies'),
		db.prepare('DELETE FROM unsubscribes'),
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM campaign_audiences'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM marketing_spend'),
		db.prepare('DELETE FROM pipeline_history'),
		db.prepare('DELETE FROM pipeline_cards'),
		db.prepare('DELETE FROM pipeline_stages'),
		db.prepare('DELETE FROM site_events'),
		db.prepare('DELETE FROM tracking_sites'),
		db.prepare('DELETE FROM list_size_daily'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contact_engagement'),
		db.prepare('DELETE FROM contacts'),
		db.prepare('DELETE FROM companies')
	]);
});

describe('a campaign’s Unsubscribes and unsubscribe rate are the same on every page', () => {
	/**
	 * Eight people. 3 left because of it: a (page and provider, sent twice), b (deleted since), c (an
	 * old and a new address). Not: d hard bounce, e through the API, f by hand (no campaign).
	 * g, h stayed. Rate = 3 / 8 = 37.5 %. Emails still on record: 9 (a 2, c 2, d to h 5).
	 */
	async function seed(o: { listId?: number | null; automationId?: number | null; stepId?: number | null } = {}) {
		const cp = await campaign('Spring', { listId: o.listId === undefined ? await list('news') : o.listId, automationId: o.automationId, stepId: o.stepId });
		const ids: Record<string, number> = {};
		for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) {
			ids[name] = await contact(name);
			await recipient(cp, ids[name]!, { sentAt: '2026-06-10 10:00:00' });
		}
		await recipient(cp, ids.a!, { pass: 'resend', sentAt: '2026-06-12 10:00:00' });
		await unsub(cp, ids.a!, 'Too many emails');
		await unsub(cp, ids.a!, 'Unsubscribed via email client');
		await unsub(cp, ids.b!, 'one-click');
		await unsub(cp, ids.c!, 'preferences');
		await run('UPDATE contacts SET email = ? WHERE id = ?', `${P}c-new@figures.test`, ids.c!);
		await recipient(cp, ids.c!, { pass: 'resend', sentAt: '2026-06-12 10:00:00' });
		await unsub(cp, ids.c!, null);
		await unsub(cp, ids.d!, 'HardBounce');
		await unsub(cp, ids.e!, 'api');
		await unsub(null, ids.f!, 'operator (bulk)');
		await deleteContactsByIds(db, [ids.b!]);
		return { cp, ids };
	}

	it('counts 3 people and 37.5 % everywhere', async () => {
		const { cp } = await seed();
		const spec = (extra: object) =>
			parseReportSpec({ entity: 'campaigns', filters: NO_FILTERS, columns: ['recipients', 'unsubs', 'unsub_rate'], limit: 10, chart: 'table', ...extra });
		const rowOf = (c: Parameters<typeof applyCounts>[1]) => {
			const row: Record<string, unknown> = {};
			applyCounts(row, c);
			return { n: row.unsubs, rate: row.unsub_rate };
		};
		const perEmail = (await campaignCounts(db, [cp])).counts.get(String(cp))!;
		expect(perEmail.recipients).toBe(9);
		const last = (await lastCampaign(db, 'UTC'))!;
		const log = (await sendLogRows(db, parseSendLogFilter(new URLSearchParams()), { sort: 'unsub_rate', dir: 'desc', limit: 10, offset: 0 }))[0]!;
		const logByDate = (await sendLogRows(db, parseSendLogFilter(new URLSearchParams()), { sort: 'date', dir: 'desc', limit: 10, offset: 0 }))[0]!;
		expect(logByDate).toEqual(log);
		const builder = (await runReport(db, spec({}), admin)).rows[0]!;
		const byMonth = (await runReport(db, spec({ groupBy: 'month' }), admin)).rows[0]!;
		const performance = await report('campaign-performance', ALL);
		const page = (await campaignPage(pageEvent(`/campaign/${cp}?who=unsubs`, cp))) as unknown as {
			stats: { unsubs: number };
			whoRows: { email: string }[];
			reasons: { reason: string; count: number }[];
		};
		const reasons = await report('unsubscribe-reasons', `${ALL}&p_by=campaign`);
		const deliverabilityTool = insightTools.find((t) => t.name === 'get_deliverability') as unknown as { handler: (ctx: unknown, input: object) => Promise<{ unsubs: number }> };
		const tool = await deliverabilityTool.handler({ db, baseUrl: '' }, {});

		const both = { n: 3, rate: 37.5 };
		expect({
			perEmail: rowOf(perEmail),
			perPerson: rowOf((await campaignCounts(db, [cp], { perContact: true })).counts.get(String(cp))!),
			dashboard: { n: last.unsubs, rate: last.unsub_rate },
			sendLog: { n: log.unsubs, rate: sendLogRates(log).unsub_rate },
			builder: { n: builder.unsubs, rate: builder.unsub_rate },
			byMonth: { n: byMonth.unsubs, rate: byMonth.unsub_rate }
		}).toEqual({ perEmail: both, perPerson: both, dashboard: both, sendLog: both, builder: both, byMonth: both });
		expect(performance.rows[0]!.unsub_rate).toBe(37.5);
		// The summary line and the Business review pool the same counts.
		expect(performance.rateTotals).toEqual({ unsub_rate: { num: 3, den: 8 } });
		expect((await runReport(db, spec({}), admin)).rateTotals).toEqual({ unsub_rate: { num: 3, den: 8 } });
		expect((await engagementBreakdown(db, cp)).unsubscribed).toBe(3);
		expect(page.stats.unsubs).toBe(3);
		expect(page.whoRows).toHaveLength(3);
		expect(reasons.rows.find((r) => String(r.group).includes('Spring'))!.unsubs).toBe(3);
		expect((await deliverabilityRates(db)).unsubs).toBe(3);
		expect(tool.unsubs).toBe(3);
		// Why people unsubscribed: people per listed reason; a and c gave two each. No bounce, no "api".
		expect(Object.fromEntries(page.reasons.map((r) => [r.reason, r.count]))).toEqual({
			'Too many emails': 1,
			'Unsubscribed via email client': 1,
			'one-click': 1,
			preferences: 1,
			'No reason given': 1
		});
	});

	it('an automation step shows the same count and rate, in the tab and in its report', async () => {
		const f = await flow();
		await seed({ listId: null, automationId: f.aid, stepId: f.s1 });
		expect((await automationStepStats(db, f.aid)).find((r) => r.step_id === f.s1)!.unsubs).toBe(3);
		const res = await report('automation-email-performance', ALL);
		expect(res.rows[0]!.unsub_rate).toBe(37.5);
	});

	it('bounces, complaints, suppressions, operators, the API and kept records never count; any other reason does, with a campaign', async () => {
		const cp = await campaign('Reasons', { listId: await list('r') });
		expect([...NOT_BY_EMAIL_REASONS].sort()).toEqual([API_UNSUB_REASON, BULK_UNSUB_REASON, KEPT_OPTOUT_REASON, OPERATOR_UNSUB_REASON].map((r) => r.toLowerCase()).sort());
		const cases: [string | null, boolean][] = [
			...UNSUBSCRIBE_REASONS.map((r): [string, boolean] => [r, true]),
			[null, true],
			['', true],
			['one-click', true],
			['preferences', true],
			['Unsubscribed via email client', true],
			['ManualSuppression', true],
			['wording this app never used', true],
			['HardBounce', false],
			['Marked as spam', false],
			['SpamComplaint', false],
			['postmark:HardBounce', false],
			['postmark:Unknown', false],
			[BULK_UNSUB_REASON, false],
			[OPERATOR_UNSUB_REASON, false],
			['assistant (@ann)', false],
			[API_UNSUB_REASON, false],
			[KEPT_OPTOUT_REASON, false]
		];
		let i = 0;
		for (const [reason, counts] of cases) {
			const id = await contact(`r${i++}`);
			await unsub(cp, id, reason);
			await unsub(null, id, reason);
			const n = await one<{ n: number }>(`SELECT COUNT(*) AS n FROM unsubscribes u WHERE u.contact_id = ? AND ${campaignUnsubSql('u')}`, id);
			expect([reason, n.n]).toEqual([reason, counts ? 1 : 0]);
		}
	});

	it('in a range: its own sends, and a deleted person by the day they unsubscribed', async () => {
		const cp = await campaign('Step', { automationId: null, sentAt: '2026-05-01 10:00:00' });
		const inside = await contact('in');
		const before = await contact('before');
		const goneIn = await contact('gone-in');
		const goneBefore = await contact('gone-before');
		await recipient(cp, inside, { sentAt: '2026-06-05 10:00:00' });
		await recipient(cp, before, { sentAt: '2026-05-05 10:00:00' });
		await recipient(cp, goneIn, { sentAt: '2026-06-05 10:00:00' });
		await recipient(cp, goneBefore, { sentAt: '2026-05-05 10:00:00' });
		await unsub(cp, inside, 'one-click', '2026-06-06 10:00:00');
		await unsub(cp, before, 'one-click', '2026-06-06 10:00:00'); // sent before the range
		await unsub(cp, goneIn, 'one-click', '2026-06-06 10:00:00');
		await unsub(cp, goneBefore, 'one-click', '2026-05-06 10:00:00');
		await deleteContactsByIds(db, [goneIn, goneBefore]);
		const { counts } = await campaignCounts(db, [cp], { since: '2026-06-01 00:00:00', until: '2026-06-30 23:59:59' });
		expect(counts.get(String(cp))).toMatchObject({ recipients: 1, unsubs: 2, people: 2 });
		expect((await campaignCounts(db, [cp])).counts.get(String(cp))).toMatchObject({ recipients: 2, unsubs: 4, people: 4 });
	});

	it('an email’s own send time comes before its delivery time', async () => {
		const cp = await campaign('Late', { sentAt: '2026-05-01 10:00:00' });
		const x = await contact('late');
		const r = await recipient(cp, x, { sentAt: '2026-05-31 23:59:00' });
		await event(cp, r, x, 'delivery', '2026-06-01 00:01:00');
		const range = async (since: string, until: string) => (await campaignCounts(db, [cp], { since, until })).counts.get(String(cp))?.recipients ?? 0;
		expect(await range('2026-05-01 00:00:00', '2026-05-31 23:59:59')).toBe(1);
		expect(await range('2026-06-01 00:00:00', '2026-06-30 23:59:59')).toBe(0);
	});

	it('the Subscribers tile says left, and counts everyone who left', async () => {
		await seed();
		// a, b, c (two addresses), d, e, f.
		expect((await loadTiles(db, [])).unsubscribes_30d).toBe(6);
		const pages = import.meta.glob('../src/routes/+page.svelte', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
		expect(Object.values(pages)[0]).toContain('{data.tiles.unsubscribes_30d} left<');
	});
});

describe('open figures still being worked out', () => {
	/** quiet: 3 campaigns, no open. opener: 3 campaigns, 3 real opens. direct: 3 one-to-one emails only. */
	async function seed() {
		const l = await list('w');
		const quiet = await contact('quiet');
		const opener = await contact('opener');
		const direct = await contact('direct');
		const company = (await one<{ id: number }>(`INSERT INTO companies (name) VALUES (?) RETURNING id`, `${P}co`)).id;
		await run('UPDATE contacts SET company_id = ?', company);
		for (const s of ['1', '2', '3']) {
			const cp = await campaign(`W${s}`, { listId: l });
			await recipient(cp, quiet);
			const r = await recipient(cp, opener);
			await event(cp, r, opener, 'open', '2026-06-12 10:00:00', REAL_OPEN);
			const d = await campaign(`D${s}`);
			await recipient(d, direct);
		}
		await computeEngagement(db, { contactIds: [quiet, opener, direct], now: NOW });
		// As the previous Worker leaves a row after the migration: computed, not dirty, new columns blank.
		await run(
			`UPDATE contact_engagement SET dirty = 0, marketing_sent = NULL, human_open_campaigns = NULL, human_click_campaigns = NULL,
			   human_open_rate = NULL, human_click_rate = NULL, last_human_open_at = NULL WHERE contact_id IN (?, ?)`,
			quiet,
			opener
		);
		return { quiet, opener, direct };
	}

	it('are never read as "does not open", and the report says how many are left', async () => {
		await seed();
		expect(await humanPendingCount(db)).toBe(2);
		for (const key of ['below-open-rate', 'clients-not-opening']) {
			const res = await report(key);
			expect(emails(res)).toEqual([]);
			expect(res.warnings?.join(' ')).toContain('still being worked out for 2 contacts');
		}
		const list = await runReport(
			db,
			parseReportSpec({ entity: 'contacts', filters: NO_FILTERS, columns: ['email', 'unique_opens', 'open_rate', 'last_open', 'days_since_engagement'], limit: 10, chart: 'table' }),
			admin
		);
		expect(list.rows.find((r) => String(r.email).includes('opener'))).toMatchObject({ unique_opens: null, open_rate: null, last_open: null, days_since_engagement: null });
	});

	it('are filled in by the next compute though the row is not dirty; one-to-one only is never listed', async () => {
		await seed();
		expect(await computeEngagement(db, { limit: 1, now: NOW })).toEqual({ computed: 1, remaining: 1 });
		expect(await computeEngagement(db, { limit: 10, now: NOW })).toEqual({ computed: 1, remaining: 0 });
		for (const key of ['below-open-rate', 'clients-not-opening']) {
			const res = await report(key);
			expect(emails(res)).toEqual(['quiet']);
			expect(res.warnings).toBeUndefined();
		}
	});

	it('the pick uses both indexes', async () => {
		const plan = await db.prepare(`EXPLAIN QUERY PLAN SELECT contact_id FROM contact_engagement WHERE ${TO_COMPUTE_SQL} LIMIT 5`).all<{ detail: string }>();
		const text = plan.results.map((r) => r.detail).join(' | ');
		expect(text).toContain('idx_contact_engagement_dirty');
		expect(text).toContain('idx_contact_engagement_marketing_sent');
		expect(text).not.toContain('SCAN');
	});

	it('an open of a resend is judged by the resend’s own delivery; tiers and scores keep their rule', async () => {
		const x = await contact('resent');
		const cp = await campaign('Resent', { listId: await list('rs') });
		const first = await recipient(cp, x);
		const second = await recipient(cp, x, { pass: 'resend' });
		await event(cp, first, x, 'delivery', '2026-06-01 10:00:00');
		await event(cp, second, x, 'delivery', '2026-06-03 10:00:00');
		// 20 seconds after the resend arrived: a prefetch, though two days after the original.
		await event(cp, second, x, 'open', '2026-06-03 10:00:20', JSON.stringify({ FirstOpen: true, UserAgent: 'Mozilla/5.0' }));
		await computeEngagement(db, { contactIds: [x], now: NOW });
		const ce = await one<Record<string, unknown>>('SELECT * FROM contact_engagement WHERE contact_id = ?', x);
		expect(ce).toMatchObject({ marketing_sent: 1, human_open_campaigns: 0, last_human_open_at: null });
		expect(ce).toMatchObject({ open_count: 1, proxy_open_count: 0 }); // the scoring side, unchanged
	});

	it('Visiting but not opening: an automatic open is no open, a click is', async () => {
		const site = (await one<{ id: number }>(`INSERT INTO tracking_sites (name, domain, site_key) VALUES ('Site', 'figures.test', 'sk_rf888r') RETURNING id`)).id;
		const l = await list('v');
		const cp = await campaign('V', { listId: l });
		const stamp = (await one<{ at: string }>(`SELECT datetime('now', '-2 days') AS at`)).at;
		for (const [name, type, detail] of [
			['auto', 'open', PROXY_OPEN],
			['real', 'open', REAL_OPEN],
			['click', 'click', null],
			['none', null, null]
		] as const) {
			const id = await contact(name);
			const r = await recipient(cp, id);
			if (type) await event(cp, r, id, type, stamp, detail);
			await run(`INSERT INTO site_events (site_id, contact_id, kind, name, path, occurred_at) VALUES (?, ?, 'pageview', 'pageview', '/', ?)`, site, id, stamp);
		}
		await contact('never-sent');
		await computeEngagement(db, { now: NOW });
		expect(emails(await report('visiting-not-opening'))).toEqual(['auto', 'none']);
	});
});

describe('pipeline', () => {
	async function stage(name: string, position: number, kind: string) {
		return (await one<{ id: number }>(`INSERT INTO pipeline_stages (name, color, position, kind) VALUES (?, 'muted', ?, ?) RETURNING id`, name, position, kind)).id;
	}
	async function move(contactId: number, from: number | null, to: number, at: string) {
		await run(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, ?, ?, 'user', ?)`, contactId, from, to, at);
	}

	it('Stage conversion does not change when contacts are archived, except still there today', async () => {
		const lead = await stage('Lead', 0, 'open');
		const won = await stage('Won', 1, 'won');
		const lostStage = await stage('Lost', 2, 'lost');
		const [w, l, s] = [await contact('w'), await contact('l'), await contact('s')];
		for (const id of [w, l, s]) await move(id, null, lead, '2026-06-01 10:00:00');
		await move(w, lead, won, '2026-06-02 10:00:00');
		await move(l, lead, lostStage, '2026-06-02 10:00:00');
		await run('INSERT INTO pipeline_cards (contact_id, stage_id, entered_stage_at) VALUES (?, ?, \'2026-06-01 10:00:00\')', s, lead);
		const read = async () => (await stageConversionBetween(db, '2026-06-01 00:00:00', '2026-06-15 12:00:00'))[0]!;
		expect(await read()).toMatchObject({ entered: 3, moved_on: 1, lost: 1, still_there: 1, rate: 33 });
		await run(`UPDATE contacts SET archived_at = '2026-06-10 00:00:00'`);
		expect(await read()).toMatchObject({ entered: 3, moved_on: 1, lost: 1, still_there: 0, rate: 33 });
	});

	it('Win rate, Sales cycle and Return on spend count the same wins, an archived contact’s included', async () => {
		const lead = await stage('Lead', 0, 'open');
		const won = await stage('Won', 1, 'won');
		const [kept, archived] = [await contact('kept'), await contact('archived')];
		for (const id of [kept, archived]) {
			await move(id, null, lead, '2026-06-01 10:00:00');
			await move(id, lead, won, '2026-06-05 10:00:00');
			await run(`INSERT INTO pipeline_cards (contact_id, stage_id, value, entered_stage_at) VALUES (?, ?, 100, '2026-06-05 10:00:00')`, id, won);
		}
		await run(`UPDATE contacts SET source = 'ads'`);
		await run(`UPDATE contacts SET archived_at = '2026-06-10 00:00:00' WHERE id = ?`, archived);
		await run(`INSERT INTO marketing_spend (start_date, end_date, channel, amount_minor, label) VALUES ('2026-06-01', '2026-06-14', 'ads', 10000, '')`);
		const range = 'p_range=custom&p_from=2026-06-01&p_to=2026-06-14&p_compare=off';
		const winRate = (await report('win-rate', range)).rows[0]!;
		const cycle = (await report('sales-cycle', range)).rows[0]!;
		const spend = await report('return-on-spend', range);
		expect({ winRate: winRate.won, cycle: cycle.won_deals, spend: spend.rows.map((r) => [r.won_deals, r.value_won]) }).toEqual({ winRate: 2, cycle: 2, spend: [[2, 200]] });
	});

	it('Deals by owner: Open value is blank for an owner whose open deals have no value', async () => {
		const lead = await stage('Lead', 0, 'open');
		const a = await contact('a');
		await run(`INSERT INTO pipeline_cards (contact_id, stage_id, entered_stage_at) VALUES (?, ?, '2026-06-01 10:00:00')`, a, lead);
		expect((await report('deals-by-owner')).rows[0]).toMatchObject({ open_deals: 1, open_value: null });
		await run('UPDATE pipeline_cards SET value = 250');
		expect((await report('deals-by-owner')).rows[0]).toMatchObject({ open_deals: 1, open_value: 250 });
	});

	it('Open value is a dash until an open deal has a value', async () => {
		const lead = await stage('Lead', 0, 'open');
		const a = await contact('a');
		await run('INSERT INTO pipeline_cards (contact_id, stage_id, entered_stage_at) VALUES (?, ?, \'2026-06-01 10:00:00\')', a, lead);
		expect(await loadPipelineSummary(db, NOW)).toMatchObject({ open_count: 1, open_value: null });
		expect(formatValue(null)).toBe('—');
		await run('UPDATE pipeline_cards SET value = 0');
		expect((await loadPipelineSummary(db, NOW)).open_value).toBe(0);
	});

	it('Pipeline movement’s Value leaves out a deleted stage’s hand-over, as Moves does', async () => {
		const lead = await stage('Lead', 0, 'open');
		const [real, handed] = [await contact('real'), await contact('handed')];
		await move(real, null, lead, '2026-06-05 10:00:00');
		await move(handed, null, lead, '2026-05-01 10:00:00');
		await move(handed, lead, lead, '2026-06-05 10:00:00'); // the system row
		await run('INSERT INTO pipeline_cards (contact_id, stage_id, value, entered_stage_at) VALUES (?, ?, 100, \'2026-06-05 10:00:00\'), (?, ?, 900, \'2026-06-05 10:00:00\')', real, lead, handed, lead);
		const res = await report('pipeline-movement', 'p_range=custom&p_from=2026-06-01&p_to=2026-06-14&p_compare=off');
		expect(res.rows).toEqual([{ stage: 'Lead', kind: 'open', moves: 1, contacts: 1, value: 100 }]);
	});
});

describe('labels', () => {
	it('the week or month still running is marked (so far), a finished one is not', async () => {
		const a = await contact('old');
		const b = await contact('new');
		await run('UPDATE contacts SET created_at = ? WHERE id = ?', '2026-06-03 10:00:00', a);
		await run('UPDATE contacts SET created_at = ? WHERE id = ?', '2026-06-15 10:00:00', b);
		const def = builtInByKey('new-contacts-by-week')!;
		const res = await runBuiltIn(db, def, resolveParams(def, new URLSearchParams('p_compare=off')), admin, NOW);
		expect(res.currentPeriod).toBe('2026-06-15');
		// The stored value stays the date; the chart's label is marked.
		expect(res.rows.map((r) => r.week)).toEqual(['2026-06-01', '2026-06-15']);
		expect(chartView(res, { chart: 'line' })!.labels).toEqual(['2026-06-01', '2026-06-15 (so far)']);
		expect(shortLabel('2026-06-15 (so far)')).toBe('06/15 (so far)');
		const later = await runBuiltIn(db, def, resolveParams(def, new URLSearchParams('p_compare=off')), admin, new Date('2026-06-22T12:00:00Z'));
		expect(later.currentPeriod).toBeUndefined();
		const builder = await runReport(
			db,
			parseReportSpec({ entity: 'contacts', filters: NO_FILTERS, columns: ['contacts'], groupBy: 'month', limit: 10, chart: 'line' }),
			admin,
			{ now: NOW }
		);
		expect(builder.currentPeriod).toBe('2026-06');
	});

	it('follows the report’s own calendar, and a day’s finished snapshot is not running', () => {
		const result = (key: string, label: string, value: string) => ({ columns: [{ key, label, format: 'text' as const, definition: '', windowed: false }], rows: [{ [key]: value }], total: 1, truncated: false });
		// 1 July 03:00 UTC is still June in Los Angeles.
		const at = new Date('2026-07-01T03:00:00Z');
		expect(withCurrentPeriod(result('month', 'Month', '2026-06') as never, at, 'America/Los_Angeles').currentPeriod).toBe('2026-06');
		expect(withCurrentPeriod(result('month', 'Month', '2026-06') as never, at).currentPeriod).toBeUndefined();
		expect(withCurrentPeriod(result('period', 'Day', '2026-07-01') as never, at).currentPeriod).toBeUndefined();
		expect(markSoFar([{ label: 'May' }, { label: 'June' }])).toEqual([{ label: 'May' }, { label: 'June (so far)' }]);
	});

	it('Tier mix says who it includes', () => {
		expect(builtInByKey('tier-mix')!.description).toContain('unsubscribed and archived people included');
	});
});

/** An active automation with two email steps. */
async function flow() {
	const aid = (await one<{ id: number }>(`INSERT INTO automations (name, status, trigger_type) VALUES (?, 'active', 'manual') RETURNING id`, `${P}flow`)).id;
	const step = async (position: number) =>
		(
			await one<{ id: number }>(
				`INSERT INTO automation_steps (automation_id, position, type, delay_before_seconds, subject, body_md, from_email)
				 VALUES (?, ?, 'email', 0, 'Hello', 'Body', 'team@ourco.example') RETURNING id`,
				aid,
				position
			)
		).id;
	return { aid, s1: await step(0), s2: await step(1) };
}

describe('automation page', () => {
	it('the canvas keeps all-time counts; only the Performance tab follows the picked range', async () => {
		const f = await flow();
		const cp = await campaign('Step', { automationId: f.aid, stepId: f.s1, sentAt: '2026-04-01 10:00:00' });
		const [a, b] = [await contact('in'), await contact('out')];
		await recipient(cp, a, { sentAt: '2026-06-10 10:00:00' });
		await recipient(cp, b, { sentAt: '2026-05-01 10:00:00' });
		type Data = { stepStats: { step_id: number; sent: number }[]; perfStats: { step_id: number; sent: number }[]; funnel: { fromPrevious: object } };
		const load = async (q: string) => (await automationPage(pageEvent(`/automations/${f.aid}${q}`, f.aid))) as unknown as Data;
		const sent = (rows: Data['stepStats']) => rows.find((r) => r.step_id === f.s1)!.sent;
		const range = '?perf_from=2026-06-01&perf_to=2026-06-30';
		// Nobody has been in it: the tab isn't shown, so nothing is loaded for it.
		const empty = await load(range);
		expect(empty.perfStats).toEqual(empty.stepStats);
		expect(empty.funnel.fromPrevious).toEqual({});
		await run(`INSERT INTO automation_enrollments (automation_id, contact_id, status) VALUES (?, ?, 'active')`, f.aid, a);
		const ranged = await load(range);
		expect([sent(ranged.stepStats), sent(ranged.perfStats)]).toEqual([2, 1]);
		const all = await load('');
		expect([sent(all.stepStats), sent(all.perfStats)]).toEqual([2, 2]);
	});
});
