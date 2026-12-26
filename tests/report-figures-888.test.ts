// #888: every report and Dashboard number means what its label says. Small hand-counted data per
// rule; each assertion fails on the code before #888. One test reads the same figure (a campaign's
// Unsubscribes) on every page that shows it. Docs: docs/reports.md → Every number means what its
// label says.
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { campaignCounts } from '../src/lib/server/reports/campaign-counts';
import { lastCampaign, loadTiles, recentCampaigns } from '../src/lib/server/dashboard';
import { parseSendLogFilter, sendLogRows } from '../src/lib/server/sendlog-query';
import { engagementBreakdown } from '../src/lib/server/campaign-engagement';
import { runReport } from '../src/lib/server/reports/engine';
import { parseReportSpec } from '../src/lib/report-spec';
import { computeEngagement, humanOpenFigures } from '../src/lib/server/engagement';
import { builtInByKey, resolveParams, runBuiltIn } from '../src/lib/server/reports/builtins';
import { winRateBetween } from '../src/lib/server/pipeline-insights';
import { loadPipelineSummary } from '../src/lib/server/pipeline-dashboard';
import { localMonthStartUtc } from '../src/lib/server/won-this-month';
import { automationStepStats } from '../src/lib/server/automation-read';
import { fromPreviousStats } from '../src/lib/server/automation-from-previous';
import { campaignUnsubCountSql, unsubChoiceSql } from '../src/lib/unsubscribe-reasons';

const db = (env as { DB: D1Database }).DB;
const P = 'rf888-';
const NOW = new Date('2026-06-15T12:00:00Z');
const admin = { role: 'admin' as const };
const NO_FILTERS = { match: 'all' as const, rules: [] };

const REAL_OPEN = JSON.stringify({ UserAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0', Client: { Name: 'Chrome', Family: 'Chrome' } });
const PROXY_OPEN = JSON.stringify({ UserAgent: 'Mozilla/5.0 (Macintosh) Mail/16.0', Client: { Name: 'Apple Mail', Family: 'Apple Mail' } });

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
async function unsub(campaignId: number, contactId: number, reason: string, detail: string | null = null) {
	const email = (await one<{ email: string }>('SELECT email FROM contacts WHERE id = ?', contactId)).email;
	await run('INSERT INTO unsubscribes (contact_id, campaign_id, email, reason, detail) VALUES (?, ?, ?, ?, ?)', contactId, campaignId, email, reason, detail);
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
		db.prepare('DELETE FROM pipeline_history'),
		db.prepare('DELETE FROM pipeline_cards'),
		db.prepare('DELETE FROM pipeline_stages'),
		db.prepare('DELETE FROM site_events'),
		db.prepare('DELETE FROM tracking_sites'),
		db.prepare('DELETE FROM list_size_daily'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contact_engagement'),
		db.prepare('DELETE FROM contacts')
	]);
});

describe('a campaign’s Unsubscribes: the people who unsubscribed because of it, once each', () => {
	async function seed() {
		const l = await list('news');
		const cp = await campaign('Spring', { listId: l });
		const a = await contact('a');
		const b = await contact('b');
		const c = await contact('c');
		const ra = await recipient(cp, a);
		const rb = await recipient(cp, b);
		const rc = await recipient(cp, c);
		// a: the app's own page AND the provider recorded it: one person.
		await unsub(cp, a, 'Too many emails');
		await unsub(cp, a, 'Unsubscribed via email client', 'via Postmark');
		// b: a hard bounce, with the provider's SubscriptionChange event: not an unsubscribe.
		await unsub(cp, b, 'HardBounce', 'via Postmark');
		await event(cp, rb, b, 'unsubscribe');
		// c: only an unsubscribe event, no unsubscribe recorded for the campaign (the old count read it).
		await event(cp, rc, c, 'unsubscribe');
		void ra;
		return cp;
	}

	it('counts 1 on every page that shows it', async () => {
		const cp = await seed();
		const fromCounts = (await campaignCounts(db, [cp])).counts.get(String(cp))!.unsubs;
		const perPerson = (await campaignCounts(db, [cp], { perContact: true })).counts.get(String(cp))!.unsubs;
		const dashboard = (await lastCampaign(db, 'UTC'))!.unsubs;
		const sendLog = (await sendLogRows(db, parseSendLogFilter(new URLSearchParams()), { sort: 'date', dir: 'desc', limit: 10, offset: 0 }))[0]!.unsubs;
		const bar = (await engagementBreakdown(db, cp)).unsubscribed;
		const report = (
			await runReport(db, parseReportSpec({ entity: 'campaigns', filters: NO_FILTERS, columns: ['subject', 'unsubs'], limit: 10, chart: 'table' }), admin)
		).rows[0]!.unsubs;
		const page = (await one<{ n: number }>(`SELECT ${campaignUnsubCountSql('?1')} AS n`, cp)).n;
		expect({ fromCounts, perPerson, dashboard, sendLog, bar, report, page }).toEqual({
			fromCounts: 1,
			perPerson: 1,
			dashboard: 1,
			sendLog: 1,
			bar: 1,
			report: 1,
			page: 1
		});
	});

	it('bounces, spam complaints and other suppressions are not unsubscribes', async () => {
		const cp = await campaign('Reasons', { listId: await list('r') });
		for (const [name, reason] of [
			['h', 'HardBounce'],
			['s', 'Marked as spam'],
			['k', 'postmark:SpamComplaint'],
			['o', 'postmark:Unknown'],
			['m', 'ManualSuppression'],
			['u', 'one-click']
		] as const) {
			const id = await contact(name);
			await recipient(cp, id);
			await unsub(cp, id, reason);
		}
		const n = await one<{ n: number }>(`SELECT COUNT(*) AS n FROM unsubscribes u WHERE ${unsubChoiceSql('u')}`);
		expect(n.n).toBe(2); // ManualSuppression and one-click
		expect((await campaignCounts(db, [cp])).counts.get(String(cp))!.unsubs).toBe(2);
	});
});

describe('a contact’s open rate and last open in reports', () => {
	it('human opens over broadcasts and automation emails; a resend is the same campaign', async () => {
		const x = await contact('x');
		const l = await list('x');
		const c1 = await campaign('One', { listId: l });
		const c2 = await campaign('Two', { listId: l });
		const direct = await campaign('Direct');
		const account = await campaign('Account', { systemKind: 'account' });
		const r1 = await recipient(c1, x);
		await recipient(c1, x, { pass: 'resend' });
		const r2 = await recipient(c2, x);
		const rd = await recipient(direct, x);
		await recipient(account, x);
		await event(c1, r1, x, 'open', '2026-06-01 10:00:00', REAL_OPEN);
		await event(c2, r2, x, 'open', '2026-06-05 10:00:00', PROXY_OPEN); // automatic: never counts
		await event(direct, rd, x, 'open', '2026-06-03 10:00:00', REAL_OPEN); // one-to-one: not a campaign
		await computeEngagement(db, { contactIds: [x], now: NOW });
		const ce = await one<Record<string, number | string | null>>('SELECT * FROM contact_engagement WHERE contact_id = ?', x);
		// 2 campaigns (c1 with its resend, c2); opened by a human: c1.
		expect(ce.marketing_sent).toBe(2);
		expect(ce.human_open_campaigns).toBe(1);
		expect(ce.human_open_rate).toBe(0.5);
		// The latest human open is the direct email's; the later automatic open is left out.
		expect(ce.last_human_open_at).toBe('2026-06-03 10:00:00');
		// The rollup's own columns (tiers and scores read these) are unchanged: 3 opened campaigns of 5 sends.
		expect(ce.open_rate).toBe(0.6);

		const res = await runReport(
			db,
			parseReportSpec({ entity: 'contacts', filters: NO_FILTERS, columns: ['email', 'unique_opens', 'open_rate', 'last_open'], limit: 10, chart: 'table' }),
			admin
		);
		expect(res.rows[0]).toMatchObject({ unique_opens: 1, open_rate: 50 });
		expect(String(res.rows[0]!.last_open)).toContain('2026-06-03');
	});

	it('the rate never passes 100 % and is blank with nothing sent', () => {
		expect(humanOpenFigures(new Set([1, 2]), new Set([1, 2, 3]), new Set([3]))).toEqual({ sent: 2, opened: 2, clicked: 0, openRate: 1, clickRate: 0 });
		expect(humanOpenFigures(new Set(), new Set([1]), new Set()).openRate).toBeNull();
	});

	it('days since engagement is filled when only a click exists', async () => {
		const y = await contact('y');
		const cp = await campaign('Click', { listId: await list('y') });
		const r = await recipient(cp, y);
		await event(cp, r, y, 'click', '2026-06-01 10:00:00');
		await computeEngagement(db, { contactIds: [y], now: NOW });
		const res = await runReport(
			db,
			parseReportSpec({ entity: 'contacts', filters: NO_FILTERS, columns: ['email', 'days_since_engagement'], limit: 10, chart: 'table' }),
			admin
		);
		expect(typeof res.rows[0]!.days_since_engagement).toBe('number');
	});

	it('Never opened leaves out people who clicked', async () => {
		const quiet = await contact('quiet');
		const clicker = await contact('clicker');
		const l = await list('n');
		for (const s of ['n1', 'n2', 'n3']) {
			const cp = await campaign(s, { listId: l });
			await recipient(cp, quiet);
			const rc = await recipient(cp, clicker);
			if (s === 'n1') await event(cp, rc, clicker, 'click');
		}
		await computeEngagement(db, { contactIds: [quiet, clicker], now: NOW });
		const def = builtInByKey('never-opened')!;
		const res = await runBuiltIn(db, def, resolveParams(def, new URLSearchParams()), admin, NOW);
		expect(res.rows.map((r) => r.email)).toEqual([`${P}quiet@figures.test`]);
	});
});

describe('pipeline: closed deals are history, open deals leave archived contacts out', () => {
	async function stages() {
		const ins = async (name: string, position: number, kind: string) =>
			(await one<{ id: number }>(`INSERT INTO pipeline_stages (name, color, position, kind) VALUES (?, 'muted', ?, ?) RETURNING id`, name, position, kind)).id;
		return { lead: await ins('Lead', 0, 'open'), won1: await ins('Won', 1, 'won'), won2: await ins('Won big', 2, 'won') };
	}
	async function move(contactId: number, from: number | null, to: number, at: string) {
		await run(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, ?, ?, 'user', ?)`, contactId, from, to, at);
	}

	it('Win rate and Won this month count an archived contact’s win; a won to won move is no new win', async () => {
		const s = await stages();
		const archived = await contact('arch', true);
		await move(archived, null, s.lead, '2026-05-01 10:00:00');
		await move(archived, s.lead, s.won1, '2026-06-05 10:00:00');
		await run(`INSERT INTO pipeline_cards (contact_id, stage_id, value, entered_stage_at) VALUES (?, ?, 500, '2026-06-05 10:00:00')`, archived, s.won1);
		// Won in May, moved to another won stage in June: not a June win.
		const may = await contact('may');
		await move(may, null, s.lead, '2026-05-01 10:00:00');
		await move(may, s.lead, s.won1, '2026-05-20 10:00:00');
		await move(may, s.won1, s.won2, '2026-06-03 10:00:00');
		await run(`INSERT INTO pipeline_cards (contact_id, stage_id, value, entered_stage_at) VALUES (?, ?, 300, '2026-06-03 10:00:00')`, may, s.won2);

		expect((await winRateBetween(db, '2026-06-01 00:00:00', '2026-06-15 12:00:00')).won).toBe(1);
		const summary = await loadPipelineSummary(db, NOW);
		expect({ count: summary.won_month_count, value: summary.won_month_value }).toEqual({ count: 1, value: 500 });

		// Pipeline by stage: today's cards, the archived contact's card left out.
		const def = builtInByKey('pipeline-by-stage')!;
		const res = await runBuiltIn(db, def, resolveParams(def, new URLSearchParams()), admin, NOW);
		expect(res.rows.reduce((n, r) => n + Number(r.cards ?? 0), 0)).toBe(1);
	});

	it('the local month starts at local midnight', () => {
		expect(localMonthStartUtc(NOW, 'America/Los_Angeles')).toBe('2026-06-01 07:00:00');
		expect(localMonthStartUtc(NOW, 'UTC')).toBe('2026-06-01 00:00:00');
	});
});

describe('automation Performance: the range applies to every column', () => {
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

	it('Sent counts the step’s emails sent in the range', async () => {
		const f = await flow();
		const cp = await campaign('Step', { automationId: f.aid, stepId: f.s1, sentAt: '2026-04-01 10:00:00' });
		const a = await contact('in');
		const b = await contact('out');
		const ra = await recipient(cp, a);
		const rb = await recipient(cp, b);
		await event(cp, ra, a, 'delivery', '2026-06-10 10:00:00');
		await event(cp, rb, b, 'delivery', '2026-05-01 10:00:00');
		const stats = await automationStepStats(db, f.aid, { from: '2026-06-01', to: '2026-06-30' });
		expect(stats.find((r) => r.step_id === f.s1)!.sent).toBe(1);
		const all = await automationStepStats(db, f.aid);
		expect(all.find((r) => r.step_id === f.s1)!.sent).toBe(2);
	});

	it('From previous follows the same passes', async () => {
		const f = await flow();
		const pass = async (name: string) => {
			const cid = await contact(name);
			return (await one<{ id: number }>(`INSERT INTO automation_enrollments (automation_id, contact_id, status) VALUES (?, ?, 'active') RETURNING id`, f.aid, cid)).id;
		};
		const reached = async (enrollment: number, step: number, at: string) =>
			run(
				`INSERT INTO automation_enrollment_events (enrollment_id, automation_id, contact_id, step_id, kind, at)
				 SELECT id, automation_id, contact_id, ?, 'reached', ? FROM automation_enrollments WHERE id = ?`,
				step,
				at,
				enrollment
			);
		const e1 = await pass('e1');
		const e2 = await pass('e2');
		const e3 = await pass('e3');
		await reached(e1, f.s1, '2026-06-02 10:00:00');
		await reached(e1, f.s2, '2026-06-03 10:00:00');
		await reached(e2, f.s1, '2026-05-01 10:00:00'); // before the range
		await reached(e2, f.s2, '2026-06-04 10:00:00');
		await reached(e3, f.s1, '2026-06-05 10:00:00');
		const out = await fromPreviousStats(db, f.aid, new Map([[f.s2, f.s1]]), { from: '2026-06-01', to: '2026-06-30' });
		// Of e1 and e3 (reached step 1 in the range), e1 went on: 1 of 2, not 2 of 2.
		expect(out[String(f.s2)]).toEqual({ base: 2, went: 1 });
	});
});

describe('Dashboard', () => {
	it('Last campaign and Recent campaigns are campaigns, not one-to-one emails; replies leave out automatic ones', async () => {
		const broadcast = await campaign('Broadcast', { listId: await list('d'), sentAt: '2026-06-01 10:00:00' });
		await campaign('One to one', { sentAt: '2026-06-02 10:00:00' });
		const a = await contact('reply');
		await recipient(broadcast, a);
		await run('INSERT INTO replies (contact_id, campaign_id, from_email, subject, received_at) VALUES (?, ?, ?, ?, ?)', a, broadcast, 'r@figures.test', 'Re', '2026-06-02 10:00:00');
		await run(
			'INSERT INTO replies (contact_id, campaign_id, from_email, subject, received_at, auto_reply) VALUES (?, ?, ?, ?, ?, 1)',
			a,
			broadcast,
			'r@figures.test',
			'Out of office',
			'2026-06-02 11:00:00'
		);
		const last = (await lastCampaign(db, 'UTC'))!;
		expect(last.id).toBe(broadcast);
		expect(last.replies).toBe(1);
		expect((await recentCampaigns(db)).map((c) => c.id)).toEqual([broadcast]);
	});

	it('Sent in 7 days counts each email by its own send time', async () => {
		const aid = (await one<{ id: number }>(`INSERT INTO automations (name, status, trigger_type) VALUES (?, 'active', 'manual') RETURNING id`, `${P}drip`)).id;
		const cp = await campaign('Drip step', { automationId: aid, sentAt: '2000-01-01 00:00:00' });
		const a = await contact('drip');
		const rid = await recipient(cp, a);
		// Sent yesterday by the database clock (the tile compares with datetime('now')).
		await run(`UPDATE recipients SET sent_at = datetime('now', '-1 day') WHERE id = ?`, rid);
		expect((await loadTiles(db, [])).sent_7d).toBe(1);
	});
});

describe('other reports', () => {
	it('List and segment growth has no total over groups that share members', async () => {
		const l = await list('g');
		await run('INSERT INTO list_size_daily (day, list_id, members, subscribed) VALUES (?, ?, 4, 3)', '2026-06-10', l);
		const def = builtInByKey('list-growth')!;
		const res = await runBuiltIn(db, def, resolveParams(def, new URLSearchParams('p_by=month')), admin, NOW);
		expect(res.columns.map((c) => c.key)).not.toContain('total');
		expect(res.rows).toEqual([{ period: '2026-06', [`id_${l}`]: 4 }]);
	});

	it('Traffic sources sets your own site apart', async () => {
		const site = (
			await one<{ id: number }>(
				`INSERT INTO tracking_sites (name, domain, origins, site_key) VALUES ('Site', 'figures.test', '["https://shop.elsewhere.test"]', 'sk_rf888') RETURNING id`
			)
		).id;
		const v = await contact('visitor');
		for (const ref of ['www.figures.test', 'figures.test', 'shop.elsewhere.test', 'search.test']) {
			await run(
				`INSERT INTO site_events (site_id, contact_id, kind, name, path, referrer_host, occurred_at) VALUES (?, ?, 'pageview', 'pageview', '/', ?, '2026-06-10 10:00:00')`,
				site,
				v,
				ref
			);
		}
		const def = builtInByKey('traffic-sources')!;
		const res = await runBuiltIn(db, def, resolveParams(def, new URLSearchParams('p_range=custom&p_from=2026-06-01&p_to=2026-06-14&p_compare=off')), admin, NOW);
		const views = Object.fromEntries(res.rows.map((r) => [String(r.referrer_host), Number(r.views)]));
		expect(views).toEqual({ 'Your own site': 3, 'search.test': 1 });
	});

	it('Automation email performance leaves Rejected blank for a range', async () => {
		const aid = (await one<{ id: number }>(`INSERT INTO automations (name, status, trigger_type) VALUES (?, 'active', 'manual') RETURNING id`, `${P}rej`)).id;
		const sid = (
			await one<{ id: number }>(
				`INSERT INTO automation_steps (automation_id, position, type, delay_before_seconds, subject, body_md, from_email) VALUES (?, 0, 'email', 0, 'S', 'B', 'team@ourco.example') RETURNING id`,
				aid
			)
		).id;
		const cp = await campaign('Rejected', { automationId: aid, stepId: sid, sentAt: '2026-06-02 10:00:00' });
		const ok = await contact('ok');
		const bad = await contact('bad');
		const r = await recipient(cp, ok);
		await recipient(cp, bad, { status: 'error' });
		await event(cp, r, ok, 'delivery', '2026-06-02 10:00:00');
		const def = builtInByKey('automation-email-performance')!;
		const ranged = await runBuiltIn(db, def, resolveParams(def, new URLSearchParams('p_range=custom&p_from=2026-06-01&p_to=2026-06-14')), admin, NOW);
		expect(ranged.rows[0]!.rejected).toBeNull();
		const all = await runBuiltIn(db, def, resolveParams(def, new URLSearchParams('p_range=all')), admin, NOW);
		expect(all.rows[0]!.rejected).toBe(1);
	});
});
