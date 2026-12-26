// #843: Email to won, Wins by email, Engagement by signup month and Audience growth.
// One fixed clock: Date is faked to NOW and NOW is passed everywhere.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { builtInByKey, builtInsFor, resolveParams, resolveParamsIn, runBuiltIn } from '../src/lib/server/reports/builtins';
import {
	audienceGrowth,
	DIRECT_LABEL,
	emailToWon,
	foldCreditRows,
	growthPeriods,
	localPeriod,
	OTHER_SOURCES_LABEL,
	signupCohorts,
	type WinCreditRow
} from '../src/lib/server/reports/outcomes';
import { pageColumns } from '../src/lib/server/reports/page';
import { localDayOf, localMidnightMs, tzOffsetMinutes } from '../src/lib/contacts-overview';
import { comparisonLine, comparisonWindows } from '../src/lib/report-compare';
import { generateApiKey } from '../src/lib/server/api-keys';
import { runTool } from '../src/lib/server/ai/tools';
import { GET as builtInCsvGET } from '../src/routes/reports/b/[key].csv/+server';
import { GET as runRefGET } from '../src/routes/api/v1/reports/[ref]/run/+server';

const db = (env as { DB: D1Database }).DB;
const PREFIX = 'ro843-';
const NOW = new Date('2026-06-15T19:00:00Z'); // Monday 15 June, 12:00 in Los Angeles (UTC−7)
const DAY = 86_400_000;
const admin = { role: 'admin' as const };
const member = { role: 'member' as const };

/** UTC 'YYYY-MM-DD HH:MM:SS', `days` before NOW. */
function at(days: number): string {
	return new Date(NOW.getTime() - days * DAY).toISOString().slice(0, 19).replace('T', ' ');
}

async function run(sql: string, ...binds: unknown[]) {
	await db.prepare(sql).bind(...binds).run();
}

async function id(sql: string, ...binds: unknown[]): Promise<number> {
	return (await db.prepare(sql).bind(...binds).first<{ id: number }>())!.id;
}

async function cleanup() {
	const mine = `(SELECT id FROM contacts WHERE email LIKE '${PREFIX}%')`;
	await db.batch([
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM replies'),
		db.prepare('DELETE FROM form_submissions'),
		db.prepare(`DELETE FROM forms WHERE slug LIKE '${PREFIX}%'`),
		db.prepare('DELETE FROM unsubscribes'),
		db.prepare('DELETE FROM pipeline_history'),
		db.prepare('DELETE FROM pipeline_cards'),
		db.prepare('DELETE FROM pipeline_stages'),
		db.prepare('DELETE FROM engagement_tier_daily'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare(`DELETE FROM automations WHERE name LIKE '${PREFIX}%'`),
		db.prepare(`DELETE FROM lists WHERE name LIKE '${PREFIX}%'`),
		db.prepare(`DELETE FROM api_keys WHERE label = 'ro843'`),
		db.prepare(`DELETE FROM app_state WHERE key = 'timezone'`),
		db.prepare(`DELETE FROM contact_engagement WHERE contact_id IN ${mine}`),
		db.prepare(`DELETE FROM contacts WHERE email LIKE '${PREFIX}%'`)
	]);
}

type ContactOpts = { created?: string; subscribed?: 0 | 1; archived?: boolean; pending?: boolean };
async function contact(name: string, o: ContactOpts = {}): Promise<number> {
	return await id(
		`INSERT INTO contacts (email, name, subscribed, archived_at, confirm_pending, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
		`${PREFIX}${name}@x.example`,
		name,
		o.subscribed ?? 1,
		o.archived ? at(1) : null,
		o.pending ? 1 : 0,
		o.created ?? at(400)
	);
}

let listId: number;

type CampaignOpts = { list?: boolean; automationId?: number | null; systemKind?: string | null; sentAt?: string | null };
async function campaign(subject: string, o: CampaignOpts = {}): Promise<number> {
	return await id(
		`INSERT INTO campaigns (subject, body_md, body_html, from_email, list_id, automation_id, system_kind, status, sent_at, created_at)
		 VALUES (?, 'Body', '<p>Body</p>', 'team@ourco.example', ?, ?, ?, 'sent', ?, ?) RETURNING id`,
		subject,
		o.list === false ? null : listId,
		o.automationId ?? null,
		o.systemKind ?? null,
		o.sentAt === undefined ? at(60) : o.sentAt,
		at(400)
	);
}

async function send(campaignId: number, contactId: number, sentAt: string | null): Promise<number> {
	return await id(
		`INSERT INTO recipients (campaign_id, contact_id, email, status, sent_at) VALUES (?, ?, 'x@x.example', 'accepted', ?) RETURNING id`,
		campaignId,
		contactId,
		sentAt
	);
}

async function ev(rid: number | null, campaignId: number | null, contactId: number, type: string, recordedAt: string, detail = '{}') {
	await run(
		`INSERT INTO events (campaign_id, recipient_id, contact_id, type, detail, recorded_at) VALUES (?, ?, ?, ?, ?, ?)`,
		campaignId,
		rid,
		contactId,
		type,
		detail,
		recordedAt
	);
}

async function hist(contactId: number, from: number | null, to: number | null, createdAt: string) {
	await run(
		`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, ?, ?, 'user', ?)`,
		contactId,
		from,
		to,
		createdAt
	);
}

type Stages = { lead: number; won: number; lost: number };
let stage: Stages;

async function stageRow(name: string, position: number, kind: string): Promise<number> {
	return await id(`INSERT INTO pipeline_stages (name, color, position, kind) VALUES (?, 'muted', ?, ?) RETURNING id`, name, position, kind);
}

async function report(key: string, query = '', viewer: { role: 'admin' | 'member' } = admin) {
	const def = builtInByKey(key)!;
	expect(def, key).toBeTruthy();
	return await runBuiltIn(db, def, resolveParams(def, new URLSearchParams(query), NOW), viewer, NOW);
}

function plus(time: string, days: number, seconds = 0): string {
	return new Date(Date.parse(`${time.replace(' ', 'T')}Z`) + days * DAY + seconds * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	await cleanup();
	listId = await id(`INSERT INTO lists (name) VALUES (?) RETURNING id`, `${PREFIX}news`);
	stage = { lead: await stageRow('Lead', 0, 'open'), won: await stageRow('Won', 1, 'won'), lost: await stageRow('Lost', 2, 'lost') };
	await run(`INSERT INTO app_state (key, value) VALUES ('timezone', 'America/Los_Angeles')`);
});

afterEach(() => {
	vi.useRealTimers();
});

afterAll(async () => {
	await cleanup();
});

describe('Email to won', () => {
	/**
	 * One broadcast sent 60 days ago. a: sent only. b: delivered. c: delivered + an automatic open.
	 * d: delivered + a human open. e: clicked, deal added 10 days later, won 20 days after the click.
	 * f: clicked, deal added 40 days later (too late). g: clicked, no delivery event (the click proves it). j: clicked, deal
	 * added 5 days later, won 35 days after the click (too late). h: everything, but archived.
	 * i: a one-to-one send with everything (not counted).
	 */
	async function seed() {
		const c1 = await campaign('Spring news');
		const direct = await campaign('Hello', { list: false });
		const sentAt = at(60);
		const click = at(59);
		const people: Record<string, number> = {};
		for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'j']) people[name] = await contact(name, { archived: name === 'h' });
		people.i = await contact('i');
		const rid: Record<string, number> = {};
		for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'j']) rid[name] = await send(c1, people[name]!, sentAt);
		rid.i = await send(direct, people.i!, sentAt);
		for (const name of ['b', 'c', 'd', 'e', 'f', 'h', 'i', 'j']) await ev(rid[name]!, name === 'i' ? direct : c1, people[name]!, 'delivery', sentAt);
		await ev(rid.c!, c1, people.c!, 'open', click, '{"UserAgent":"Apple Mail (Macintosh)"}');
		await ev(rid.d!, c1, people.d!, 'open', click);
		for (const name of ['e', 'f', 'g', 'h', 'i', 'j']) await ev(rid[name]!, name === 'i' ? direct : c1, people[name]!, 'click', click);
		await hist(people.e!, null, stage.lead, plus(click, 10));
		await hist(people.e!, stage.lead, stage.won, plus(click, 20));
		await hist(people.f!, null, stage.lead, plus(click, 40));
		await hist(people.j!, null, stage.lead, plus(click, 5));
		await hist(people.j!, stage.lead, stage.won, plus(click, 35));
		await hist(people.h!, null, stage.won, plus(click, 2));
		await hist(people.i!, null, stage.won, plus(click, 2));
		return { c1, people, click };
	}

	it('counts people at each step, each a subset of the one before, with its share', async () => {
		await seed();
		const result = await report('email-to-won');
		expect(result.columns.map((c) => c.key)).toEqual(['step', 'people', 'step_rate']);
		expect(result.rows.map((r) => [r.step, r.people])).toEqual([
			['Sent', 8],
			['Delivered', 7],
			['Opened', 5],
			['Clicked', 4],
			['Deal opened', 2],
			['Deal won', 1]
		]);
		const people = result.rows.map((r) => Number(r.people));
		for (let i = 1; i < people.length; i++) expect(people[i]).toBeLessThanOrEqual(people[i - 1]!);
		expect(result.rows.map((r) => r.step_rate)).toEqual([null, 87.5, 71.4, 80, 50, 50]);
		expect(result.rowKeys).toEqual(['sent', 'delivered', 'opened', 'clicked', 'deal_opened', 'deal_won']);
		expect(result.notices?.[0]).toMatch(/within 30 days after their first click/);
		// Every deal window closed long ago, but the range ends now: its sends can still be opened and clicked.
		expect(result.warnings).toEqual([
			'Some sends are less than 30 days old and can still be opened and clicked: Opened, Clicked, Deal opened and Deal won can still grow.'
		]);
		expect(result.compare?.notes).toContain(
			'This period is still open (some sends are less than 30 days old and can still be opened and clicked), so its Opened, Clicked, Deal opened and Deal won can still grow against the previous period'
		);
		expect(result.compare?.rows.map((cells) => cells.people?.previous)).toEqual([0, 0, 0, 0, 0, 0]);
	});

	it('a range that ended over 30 days ago with every deal window closed gets no open note', async () => {
		await seed();
		const result = await report('email-to-won', '?p_range=custom&p_from=2026-03-01&p_to=2026-05-01');
		expect(result.rows[0]!.people).toBe(8);
		expect(result.warnings ?? []).toEqual([]);
		expect(result.compare?.notes ?? []).not.toContain(expect.stringMatching(/still open/));
	});

	it('offers no All time range (its bounds would silently be the last 30 days)', async () => {
		for (const key of ['email-to-won', 'audience-growth', 'wins-by-email']) {
			const def = builtInByKey(key)!;
			const range = def.params!.find((p) => p.key === 'range')!;
			expect(range.options!.map((o) => o.value), key).not.toContain('all');
			expect(resolveParams(def, new URLSearchParams('?p_range=all'), NOW).range, key).not.toBe('all');
		}
		expect(builtInByKey('signup-cohorts')!.params ?? []).toEqual([]);
	});

	it('old sends without their own send time: a broadcast uses its sent time; an automation email needs a delivery or bounce, never a creation date', async () => {
		const auto = await id(`INSERT INTO automations (name) VALUES (?) RETURNING id`, `${PREFIX}Old flow`);
		const broadcast = await campaign('Old broadcast', { sentAt: at(20) });
		const step = await campaign('Old step', { list: false, automationId: auto, sentAt: at(20) });
		const a = await contact('oa');
		const b = await contact('ob');
		const c = await contact('oc');
		await send(broadcast, a, null);
		const rb = await send(step, b, null);
		await ev(rb, step, b, 'delivery', at(10));
		await send(step, c, null); // no delivery or bounce: left out, whatever the campaign row says
		const f = await emailToWon(db, { from: at(30), to: at(0) });
		expect(f.people.sent).toBe(2);
		expect(f.people.delivered).toBe(1);
		// The step's first delivery is the send time: outside an earlier range.
		expect((await emailToWon(db, { from: at(30), to: at(15) })).people.sent).toBe(1);
	});

	it('a deal won exactly 30 days after the first click counts; one second later does not', async () => {
		const c1 = await campaign('Won edge');
		const click = at(70);
		const k = await contact('wk');
		const l = await contact('wl');
		for (const who of [k, l]) {
			const rid = await send(c1, who, at(71));
			await ev(rid, c1, who, 'delivery', at(71));
			await ev(rid, c1, who, 'click', click);
			await hist(who, null, stage.lead, plus(click, 5));
		}
		await hist(k, stage.lead, stage.won, plus(click, 30));
		await hist(l, stage.lead, stage.won, plus(click, 30, 1));
		const f = await emailToWon(db, { from: at(90), to: at(0) });
		expect(f.people).toMatchObject({ clicked: 2, deal_opened: 2, deal_won: 1 });
	});

	it('a deal added exactly 30 days after the first click counts; one second later does not', async () => {
		const c1 = await campaign('Edge');
		const click = at(70);
		const k = await contact('k');
		const l = await contact('l');
		for (const who of [k, l]) {
			const rid = await send(c1, who, at(71));
			await ev(rid, c1, who, 'delivery', at(71));
			await ev(rid, c1, who, 'click', click);
		}
		await hist(k, null, stage.won, plus(click, 30));
		await hist(l, null, stage.won, plus(click, 30, 1));
		const f = await emailToWon(db, { from: at(90), to: at(0) });
		expect(f.people).toMatchObject({ clicked: 2, deal_opened: 1, deal_won: 1 });
	});

	it('says until when deals can still arrive while a window is open, on the report and next to the change', async () => {
		const c1 = await campaign('Recent');
		const who = await contact('m');
		const rid = await send(c1, who, at(11));
		await ev(rid, c1, who, 'delivery', at(11));
		await ev(rid, c1, who, 'click', at(10)); // 5 June 19:00 UTC + 30 days = 5 July, Los Angeles
		const result = await report('email-to-won');
		expect(result.warnings).toEqual([
			'Some sends are less than 30 days old and can still be opened and clicked, and deals can still arrive until 2026-07-05: Opened, Clicked, Deal opened and Deal won can still grow.'
		]);
		expect(result.compare?.notes).toContain(
			'This period is still open (some sends are less than 30 days old and can still be opened and clicked, and deals can still arrive until 2026-07-05), so its Opened, Clicked, Deal opened and Deal won can still grow against the previous period'
		);
	});

	it('one campaign narrows every step to its sends', async () => {
		const { c1 } = await seed();
		const other = await campaign('Other');
		const who = await contact('n');
		await send(other, who, at(30));
		expect((await report('email-to-won')).rows[0]!.people).toBe(9);
		const one = await report('email-to-won', `?p_campaign=${c1}`);
		expect(one.rows[0]!.people).toBe(8);
		expect(one.notices).toContain('Only the sends of “Spring news”.');
	});

	it('is empty with no sends', async () => {
		const result = await report('email-to-won');
		expect(result.rows.map((r) => r.people)).toEqual([0, 0, 0, 0, 0, 0]);
		expect(result.rows.map((r) => r.step_rate)).toEqual([null, null, null, null, null, null]);
	});
});

describe('Wins by email', () => {
	/**
	 * p: clicked a broadcast 20 days before a win (value 500, still its deal). q: clicked an
	 * automation email 10 days before a win. r: clicked 100 days before a win (too old). s: opened
	 * only. t: two wins in history (one 200 days ago, one in range). u: lost. v: clicked a day after
	 * the win (after it: no credit).
	 */
	async function seed() {
		const auto = await id(`INSERT INTO automations (name) VALUES (?) RETURNING id`, `${PREFIX}Welcome`);
		const c1 = await campaign('Spring news');
		const step = await campaign('Welcome 1', { list: false, automationId: auto });
		const win = at(30);
		const ids: Record<string, number> = {};
		for (const name of ['p', 'q', 'r', 's', 't', 'u', 'v']) ids[name] = await contact(name);
		const clickOn = async (who: number, cid: number, when: string, type = 'click') => {
			const rid = await send(cid, who, plus(when, -1));
			await ev(rid, cid, who, type, when);
		};
		await clickOn(ids.p!, c1, plus(win, -20));
		await clickOn(ids.q!, step, plus(win, -10));
		await clickOn(ids.r!, c1, plus(win, -100));
		await clickOn(ids.s!, c1, plus(win, -5), 'open');
		await clickOn(ids.t!, c1, plus(win, -3));
		await clickOn(ids.v!, c1, plus(win, 1));
		for (const name of ['p', 'q', 'r', 's', 'v']) {
			await hist(ids[name]!, null, stage.lead, plus(win, -40));
			await hist(ids[name]!, stage.lead, stage.won, win);
		}
		await run(`INSERT INTO pipeline_cards (contact_id, stage_id, value, entered_stage_at) VALUES (?, ?, 500, ?)`, ids.p!, stage.won, win);
		// t won once long ago, was added again and won again in the range.
		await hist(ids.t!, null, stage.lead, at(230));
		await hist(ids.t!, stage.lead, stage.won, at(200));
		await hist(ids.t!, null, stage.lead, plus(win, -10));
		await hist(ids.t!, stage.lead, stage.won, win);
		await hist(ids.u!, null, stage.lead, plus(win, -40));
		await hist(ids.u!, stage.lead, stage.lost, win);
		return { c1, auto };
	}

	it('credits each win to the last click before it, within 90 days; the rows add up to Win rate’s Won', async () => {
		const { c1, auto } = await seed();
		const result = await report('wins-by-email');
		expect(result.rows.map((r) => [r.source, r.won_deals, r.share])).toEqual([
			['Spring news', 2, 33.3],
			[`Automation: ${PREFIX}Welcome`, 1, 16.7],
			['No email click before the win', 3, 50]
		]);
		expect(result.links?.source).toEqual([`/campaign/${c1}`, `/automations/${auto}`, null]);
		const won = (await report('win-rate')).rows[0]!.won;
		expect(result.rows.reduce((n, r) => n + Number(r.won_deals), 0)).toBe(won);
		expect(won).toBe(6);
		// The 12-month range takes t's older win too: still equal to Win rate's.
		const year = await report('wins-by-email', '?p_range=12m');
		expect(year.rows.reduce((n, r) => n + Number(r.won_deals), 0)).toBe((await report('win-rate', '?p_range=12m')).rows[0]!.won);
	});

	it('admins see the value of current deals and how many; it is never compared', async () => {
		await seed();
		const result = await report('wins-by-email');
		expect(result.columns.map((c) => c.key)).toEqual(['source', 'won_deals', 'share', 'value', 'value_known']);
		expect(result.rows[0]).toMatchObject({ value: 500, value_known: 1 });
		expect(result.compare?.notComparable.map((n) => n.key)).toEqual(['value', 'value_known']);
		expect(result.compare?.metrics.map((m) => m.key)).toEqual(['won_deals', 'share']);
	});

	it('members never get value: not by page run, CSV, Data API or assistant tool', async () => {
		await seed();
		const page = await report('wins-by-email', '', member);
		expect(page.columns.map((c) => c.key)).toEqual(['source', 'won_deals', 'share']);
		expect(JSON.stringify(page)).not.toMatch(/"value|500/);

		const url = new URL('https://crm.test/reports/b/wins-by-email.csv');
		const csvEvent = { request: new Request(url), url, params: { key: 'wins-by-email' }, locals: { user: { id: 0, role: 'member' } }, platform: { env } } as any;
		const csv = await (await builtInCsvGET(csvEvent)).text();
		expect(csv).not.toMatch(/value|500/i);
		expect(csv).toMatch(/Won deals/);

		const k = await generateApiKey();
		await run(`INSERT INTO api_keys (label, token_hash, token_prefix, token_last4, scope) VALUES ('ro843', ?, ?, ?, 'read')`, k.tokenHash, k.prefix, k.last4);
		const apiUrl = new URL('https://crm.test/api/v1/reports/builtin:wins-by-email/run');
		const apiEvent = {
			request: new Request(apiUrl, { headers: { authorization: `Bearer ${k.token}` } }),
			url: apiUrl,
			params: { ref: 'builtin:wins-by-email' },
			platform: { env }
		} as any;
		const api = await runRefGET(apiEvent);
		expect(api.status).toBe(200);
		expect(await api.text()).not.toMatch(/"value|500/);

		const ctx = { db, user: { id: 0, github_login: `${PREFIX}member`, role: 'member' }, baseUrl: 'https://app.test', now: NOW } as any;
		const tool = await runTool(ctx, 'get_report_results', { report: 'builtin:wins-by-email' });
		expect(tool.ok).toBe(true);
		expect(tool.content).toMatch(/Spring news/);
		expect(tool.content).not.toMatch(/"value|500/);
	});

	it('is empty with no wins', async () => {
		const result = await report('wins-by-email');
		expect(result.rows).toEqual([]);
	});
	/** One contact, added 40 days before a win at(30), with the given clicks before it. */
	async function winner(name: string, clicks: { cid: number; at: string; type?: string }[]): Promise<number> {
		const who = await contact(name);
		for (const c of clicks) {
			const rid = await send(c.cid, who, plus(c.at, -1));
			await ev(rid, c.cid, who, c.type ?? 'click', c.at);
		}
		await hist(who, null, stage.lead, at(70));
		await hist(who, stage.lead, stage.won, at(30));
		return who;
	}

	function credited(result: Awaited<ReturnType<typeof report>>): [unknown, unknown][] {
		return result.rows.map((r) => [r.source, r.won_deals]);
	}

	it('a click exactly 90 days before the win gets the credit, one second more does not; a click in the same second as the win does not', async () => {
		const c1 = await campaign('Edge news');
		const win = at(30);
		await winner('e90', [{ cid: c1, at: plus(win, -90) }]);
		await winner('e91', [{ cid: c1, at: plus(win, -90, -1) }]);
		await winner('same', [{ cid: c1, at: win }]);
		expect(credited(await report('wins-by-email'))).toEqual([
			['Edge news', 1],
			['No email click before the win', 2]
		]);
	});

	it('scanner clicks, unsubscribe-link clicks and system mail never earn credit, and never hide an earlier real click', async () => {
		const c1 = await campaign('Real news');
		const system = await campaign('Sign-in link', { list: false, systemKind: 'account' });
		const win = at(30);
		await winner('sc', [{ cid: c1, at: plus(win, -5), type: 'scanner_click' }]);
		await winner('uc', [{ cid: c1, at: plus(win, -5), type: 'unsubscribe_click' }]);
		await winner('sy', [{ cid: system, at: plus(win, -5) }]);
		await winner('mix', [
			{ cid: c1, at: plus(win, -20) },
			{ cid: system, at: plus(win, -2) },
			{ cid: c1, at: plus(win, -1), type: 'scanner_click' }
		]);
		expect(credited(await report('wins-by-email'))).toEqual([
			['Real news', 1],
			['No email click before the win', 3]
		]);
	});

	it('one-to-one emails, conversation replies and review mail share one "One-to-one email" row with no link', async () => {
		const c1 = await campaign('Spring news');
		const directA = await campaign('Quick question', { list: false });
		const directB = await campaign('Re: your call', { list: false });
		const win = at(30);
		await winner('da', [{ cid: directA, at: plus(win, -3) }]);
		await winner('db', [{ cid: directB, at: plus(win, -4) }]);
		await winner('bc', [{ cid: c1, at: plus(win, -4) }]);
		const result = await report('wins-by-email');
		expect(credited(result)).toEqual([
			['Spring news', 1],
			[DIRECT_LABEL, 2]
		]);
		expect(result.links?.source).toEqual([`/campaign/${c1}`, null]);
	});

	it('more credited sources than the row limit: the fewest are folded into one row, and the rows still add up to Win rate’s Won', async () => {
		const win = at(30);
		const contacts = await db.batch(
			Array.from({ length: 103 }, (_, i) =>
				db
					.prepare(`INSERT INTO contacts (email, name, created_at) VALUES (?, ?, ?) RETURNING id`)
					.bind(`${PREFIX}many${i}@x.example`, `many${i}`, at(400))
			)
		);
		const campaigns = await db.batch(
			Array.from({ length: 103 }, (_, i) =>
				db
					.prepare(
						`INSERT INTO campaigns (subject, body_md, body_html, from_email, list_id, status, sent_at, created_at)
						 VALUES (?, 'Body', '<p>Body</p>', 'team@ourco.example', ?, 'sent', ?, ?) RETURNING id`
					)
					.bind(`Issue ${String(i).padStart(3, '0')}`, listId, at(60), at(400))
			)
		);
		const cids = contacts.map((r) => (r.results as { id: number }[])[0]!.id);
		const mids = campaigns.map((r) => (r.results as { id: number }[])[0]!.id);
		const writes: D1PreparedStatement[] = [];
		cids.forEach((who, i) => {
			writes.push(
				db
					.prepare(`INSERT INTO events (campaign_id, contact_id, type, detail, recorded_at) VALUES (?, ?, 'click', '{}', ?)`)
					.bind(mids[i]!, who, plus(win, -5)),
				db
					.prepare(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, NULL, ?, 'user', ?)`)
					.bind(who, stage.lead, at(70)),
				db
					.prepare(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, ?, ?, 'user', ?)`)
					.bind(who, stage.lead, stage.won, win)
			);
		});
		await db.batch(writes);
		// Issue 000 gets a second win, so it sorts first; one win has no click.
		await winner('extra', [{ cid: mids[0]!, at: plus(win, -2) }]);
		await winner('noclick', []);

		const result = await report('wins-by-email');
		expect(result.rows.length).toBe(100);
		expect(result.rows[0]).toMatchObject({ source: 'Issue 000', won_deals: 2 });
		const other = result.rows.find((r) => r.source === OTHER_SOURCES_LABEL)!;
		expect(other.won_deals).toBe(5);
		expect(result.rows[result.rows.length - 1]).toMatchObject({ source: 'No email click before the win', won_deals: 1 });
		const won = (await report('win-rate')).rows[0]!.won;
		expect(won).toBe(105);
		expect(result.rows.reduce((n, r) => n + Number(r.won_deals), 0)).toBe(won);
		expect(result.notices).toContain(
			`More campaigns and automations earned wins than fit in 100 rows: the ones with the fewest are added together in “${OTHER_SOURCES_LABEL}”.`
		);
		expect(result.links?.source[result.rows.indexOf(other)]).toBeNull();
	});

	it('folding keeps a given set of sources and never drops a win', () => {
		const row = (key: string, kind: WinCreditRow['kind'], won: number): WinCreditRow => ({ key, kind, id: null, label: key, won, value: won * 10, valueKnown: won });
		const rows = [row('c:1', 'campaign', 5), row('c:2', 'campaign', 1), row('a:3', 'automation', 3), row('direct', 'direct', 2), row('none', 'none', 4)];
		const sum = (list: WinCreditRow[]) => list.reduce((n, r) => n + r.won, 0);
		const capped = foldCreditRows(rows, 4);
		expect(capped.map((r) => [r.key, r.won])).toEqual([
			['c:1', 5],
			['other', 4],
			['direct', 2],
			['none', 4]
		]);
		expect(sum(capped)).toBe(15);
		expect(capped.find((r) => r.key === 'other')).toMatchObject({ value: 40, valueKnown: 4 });
		const kept = foldCreditRows(rows, 100, new Set(['a:3']));
		expect(kept.map((r) => [r.key, r.won])).toEqual([
			['a:3', 3],
			['other', 6],
			['direct', 2],
			['none', 4]
		]);
		expect(foldCreditRows(rows, 100).map((r) => r.key)).toEqual(['c:1', 'a:3', 'c:2', 'direct', 'none']);
	});
});

describe('Engagement by signup month', () => {
	it('shares per month since signup, blank before history and for months not reached; midnight in Settings → Timezone', async () => {
		// History starts with W's delivery event in February.
		const w = await contact('w', { created: '2026-01-10 12:00:00' });
		await ev(null, null, w, 'delivery', '2026-02-10 12:00:00');
		// 1 April 06:30 UTC is 31 March 23:30 in Los Angeles: a March contact.
		const x = await contact('x', { created: '2026-04-01 06:30:00' });
		const y = await contact('y', { created: '2026-03-15 12:00:00' });
		const z = await contact('z', { created: '2026-03-20 12:00:00', subscribed: 0 });
		await ev(null, null, x, 'click', '2026-04-10 12:00:00');
		await ev(null, null, x, 'scanner_click', '2026-05-10 12:00:00');
		await run(`INSERT INTO replies (contact_id, from_email, received_at) VALUES (?, 'y@x.example', '2026-03-20 12:00:00')`, y);
		await run(`INSERT INTO replies (contact_id, from_email, received_at, auto_reply) VALUES (?, 'y@x.example', '2026-04-05 12:00:00', 1)`, y);
		const form = await id(
			`INSERT INTO forms (name, slug, spec, created_at) VALUES ('Signup', ?, '{}', '2026-01-01 00:00:00') RETURNING id`,
			`${PREFIX}signup`
		);
		// The sign-up submission itself (the same second) doesn't count; a later update does.
		await run(`INSERT INTO form_submissions (form_id, contact_id, status, created_at) VALUES (?, ?, 'added', '2026-03-20 12:00:00')`, form, z);
		await run(`INSERT INTO form_submissions (form_id, contact_id, status, created_at) VALUES (?, ?, 'updated', '2026-05-02 12:00:00')`, form, z);
		await run(`INSERT INTO form_submissions (form_id, contact_id, status, created_at) VALUES (?, ?, 'spam', '2026-04-02 12:00:00')`, form, y);

		const result = await report('signup-cohorts');
		expect(result.rows.map((r) => r.cohort)).toEqual([
			'2025-07', '2025-08', '2025-09', '2025-10', '2025-11', '2025-12', '2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06'
		]);
		const march = result.rows.find((r) => r.cohort === '2026-03')!;
		expect(march).toMatchObject({ added: 3, m0: 33, m1: 33, m2: 33, m3: 0, m4: null, still_subscribed: 67 });
		expect(march.m0_people).toBe(1);
		const january = result.rows.find((r) => r.cohort === '2026-01')!;
		expect(january).toMatchObject({ added: 1, m0: null, m1: 0, m5: 0, m6: null });
		expect(result.rows.find((r) => r.cohort === '2026-04')).toMatchObject({ added: 0, m0: null });
		expect(result.notices).toEqual(['Counts contacts that still exist: a deleted contact is in no month.', 'Activity history starts on 2026-02-10: months before it are blank, never 0.']);
		expect(result.compare).toBeUndefined();

		// The page shows percentages only; the counts are in the export.
		const page = pageColumns(result);
		expect(page.columns.some((c) => c.key.endsWith('_people'))).toBe(false);
		expect(Object.keys(page.rows[0]!)).not.toContain('m0_people');
		const url = new URL('https://crm.test/reports/b/signup-cohorts.csv');
		const event = { request: new Request(url), url, params: { key: 'signup-cohorts' }, locals: { user: { id: 0, role: 'member' } }, platform: { env } } as any;
		const csv = await (await builtInCsvGET(event)).text();
		expect(csv).toMatch(/Month 0 \(people\)/);
	});

	it('with no activity at all every month is blank and the report says so', async () => {
		await contact('solo', { created: '2026-05-05 12:00:00' });
		const result = await report('signup-cohorts');
		const may = result.rows.find((r) => r.cohort === '2026-05')!;
		expect(may).toMatchObject({ added: 1, m0: null, m1: null, still_subscribed: 100 });
		expect(result.notices?.[1]).toBe('No click, reply or form submission is recorded yet, so every month is blank.');
	});
});

describe('Audience growth', () => {
	async function seed() {
		await contact('ga', { created: '2026-06-02 10:00:00' });
		const gb = await contact('gb', { created: '2026-06-03 10:00:00', subscribed: 0 });
		await contact('gc', { created: '2026-06-04 10:00:00', subscribed: 0 }); // imported unsubscribed
		await contact('gd', { created: '2026-06-05 10:00:00', subscribed: 0, pending: true });
		const ge = await contact('ge', { subscribed: 0 });
		const gf = await contact('gf', { subscribed: 0 });
		const gg = await contact('gg', { subscribed: 0 });
		const gh = await contact('gh', { subscribed: 0 });
		const gi = await contact('gi', { subscribed: 0 });
		const unsub = (who: number, reason: string, when: string) =>
			run(`INSERT INTO unsubscribes (contact_id, email, reason, created_at) VALUES (?, 'u@x.example', ?, ?)`, who, reason, when);
		await unsub(gb, 'Too many emails', '2026-06-10 12:00:00');
		await ev(null, null, ge, 'bounce', '2026-06-09 12:00:00', '{"Type":"HardBounce"}');
		await unsub(ge, 'HardBounce', '2026-06-09 12:00:01');
		await ev(null, null, gf, 'spam', '2026-06-11 12:00:00');
		await unsub(gf, 'Marked as spam', '2026-06-11 12:00:01');
		await unsub(gg, 'postmark:Unknown', '2026-06-12 12:00:00');
		await unsub(gh, 'one-click', '2026-06-10 12:00:00');
		await ev(null, null, gh, 'spam', '2026-06-11 12:00:00');
		// 8 June 06:30 UTC is Sunday 7 June 23:30 in Los Angeles: the week of 1 June.
		await unsub(gi, 'one-click', '2026-06-08 06:30:00');
		// A deleted contact leaves a row with no contact: never counted.
		await run(`INSERT INTO unsubscribes (contact_id, email, reason, created_at) VALUES (NULL, 'gone@x.example', 'one-click', '2026-06-10 12:00:00')`);
		// The previous period (the 28 days before): the week of 4 May lines up with the week of 1 June.
		const pa = await contact('pa', { created: '2026-05-05 10:00:00' });
		await contact('pb', { created: '2026-05-06 10:00:00' });
		await contact('pc', { created: '2026-05-07 10:00:00' });
		await unsub(pa, 'one-click', '2026-05-08 12:00:00');
	}

	it('added, lost by cause and net per week in Settings → Timezone; no quiet column', async () => {
		await seed();
		const result = await report('audience-growth', '?p_range=30d');
		expect(result.columns.map((c) => c.key)).toEqual(['week', 'added', 'lost_unsub', 'lost_bounce', 'lost_spam', 'lost_other', 'lost_total', 'net']);
		expect(result.rows.map((r) => r.week)).toEqual(['2026-05-11', '2026-05-18', '2026-05-25', '2026-06-01', '2026-06-08', '2026-06-15']);
		expect(result.rows.find((r) => r.week === '2026-06-01')).toEqual({
			week: '2026-06-01',
			added: 2,
			lost_unsub: 1,
			lost_bounce: 0,
			lost_spam: 0,
			lost_other: 0,
			lost_total: 1,
			net: 1
		});
		expect(result.rows.find((r) => r.week === '2026-06-08')).toEqual({
			week: '2026-06-08',
			added: 0,
			lost_unsub: 2,
			lost_bounce: 1,
			lost_spam: 2,
			lost_other: 1,
			lost_total: 5,
			net: -5
		});
		expect(result.rows.find((r) => r.week === '2026-05-18')).toMatchObject({ added: 0, lost_total: 0, net: 0 });
		expect(result.notices?.[0]).toBe('Deleted contacts leave no record and are in none of the columns.');
	});

	it('cool or cold today is one live line over subscribed, active contacts, never a column or a comparison', async () => {
		const tier = (who: number, t: string) => run(`INSERT INTO contact_engagement (contact_id, tier) VALUES (?, ?)`, who, t);
		await tier(await contact('qa'), 'cool');
		await tier(await contact('qb'), 'cold');
		await tier(await contact('qc'), 'hot');
		await contact('qd'); // no engagement row yet: subscribed, not quiet
		await tier(await contact('qe', { subscribed: 0 }), 'cold'); // unsubscribed: not on the list
		await tier(await contact('qf', { archived: true }), 'cold'); // archived: not on the list
		await tier(await contact('qg', { subscribed: 0, pending: true }), 'cool'); // pending opt-in: not subscribed
		const result = await report('audience-growth', '?p_range=30d');
		expect(result.notices).toContain(
			'Cool or cold today: 2 of 4 subscribed contacts. Today only, never compared: who went quiet in each period is not recorded.'
		);
		expect(result.columns.some((c) => c.key === 'quiet')).toBe(false);
		expect(JSON.stringify(result.compare)).not.toMatch(/quiet/i);
	});

	it('compares added and lost with the previous period’s values; Net is a signed value and is not compared as a percent', async () => {
		await seed();
		const result = await report('audience-growth', '?p_range=30d');
		expect(result.compare?.mode).toBe('position');
		expect(result.compare?.metrics.map((m) => m.key)).toEqual(['added', 'lost_unsub', 'lost_bounce', 'lost_spam', 'lost_other', 'lost_total']);
		expect(result.compare?.notComparable.map((n) => n.key)).toEqual(['net']);
		expect(result.compare?.notComparable[0]!.reason).toMatch(/signed difference/);
		expect(result.compare?.metrics.find((m) => m.key === 'lost_total')?.better).toBe('down');
		const at = (week: string) => result.compare!.rows[result.rows.findIndex((r) => r.week === week)]!;
		// The week of 1 June against the week of 4 May: 3 added and 1 lost then.
		expect(at('2026-06-01').added).toEqual({ previous: 3, change: -33.3 });
		expect(at('2026-06-01').lost_unsub).toEqual({ previous: 1, change: 0 });
		expect(at('2026-06-01').lost_total).toEqual({ previous: 1, change: 0 });
		expect(at('2026-06-08').lost_total?.previous).toBe(0);
		// The first and last weeks are cut by the window in Los Angeles time.
		expect(at('2026-05-11').added?.change).toBe('partial');
		expect(at('2026-06-15').added?.change).toBe('partial');
	});

	it('days and months, and every period from the first to the last', async () => {
		await seed();
		const byDay = await report('audience-growth', '?p_range=7d&p_by=day&p_compare=off');
		expect(byDay.rows.map((r) => r.day)).toEqual(['2026-06-08', '2026-06-09', '2026-06-10', '2026-06-11', '2026-06-12', '2026-06-13', '2026-06-14', '2026-06-15']);
		expect(byDay.rows.find((r) => r.day === '2026-06-10')).toMatchObject({ lost_unsub: 2, lost_total: 2 });
		expect(byDay.rows.find((r) => r.day === '2026-06-08')).toMatchObject({ lost_total: 0 });
		expect(growthPeriods('2026-05-30', '2026-07-02', 'month')).toEqual(['2026-05', '2026-06', '2026-07']);
	});

	it('is all zero with no data', async () => {
		const result = await report('audience-growth', '?p_range=30d&p_compare=off');
		expect(result.rows.every((r) => r.added === 0 && r.lost_total === 0 && r.net === 0)).toBe(true);
	});
});

describe('daylight saving: clock in winter, data in summer (America/Los_Angeles)', () => {
	// The pinned `now` passed in is a winter instant (UTC−8); the data is from summer (UTC−7).
	// Today's offset applied to all history would put 00:30 on 1 July into 30 June.
	const WINTER = new Date('2026-12-15T20:00:00Z');
	const TZ = 'America/Los_Angeles';

	it('a contact added 00:30 local on 1 July is a July contact, by day, week, month and cohort', async () => {
		const july = await contact('dst', { created: '2026-07-01 07:30:00' }); // 1 July 00:30 PDT
		await run(`INSERT INTO unsubscribes (contact_id, email, reason, created_at) VALUES (?, 'u@x.example', 'one-click', '2026-08-01 07:15:00')`, july);
		await ev(null, null, july, 'click', '2026-08-01 07:20:00'); // 1 August 00:20 PDT: Month 1
		const w = { from: '2026-06-20 07:00:00', to: '2026-08-10 07:00:00' };
		const months = await audienceGrowth(db, w, 'month', TZ);
		expect(months.map((r) => [r.period, r.added, r.lost_total])).toEqual([
			['2026-06', 0, 0],
			['2026-07', 1, 0],
			['2026-08', 0, 1]
		]);
		const days = await audienceGrowth(db, w, 'day', TZ);
		expect(days.find((r) => r.period === '2026-07-01')?.added).toBe(1);
		expect(days.find((r) => r.period === '2026-06-30')?.added).toBe(0);
		expect(days.find((r) => r.period === '2026-08-01')?.lost_total).toBe(1);
		expect(days.find((r) => r.period === '2026-07-31')?.lost_total).toBe(0);
		const weeks = await audienceGrowth(db, w, 'week', TZ);
		// Wednesday 1 July: the week of Monday 29 June.
		expect(weeks.find((r) => r.period === '2026-06-29')?.added).toBe(1);

		const cohorts = await signupCohorts(db, WINTER, TZ);
		const row = cohorts.rows.find((r) => r.cohort === '2026-07')!;
		expect(row.added).toBe(1);
		// Month 0 (July) is before the history starts: blank. August is Month 1.
		expect(row.active.slice(0, 3)).toEqual([null, 1, 0]);
		expect(cohorts.rows.find((r) => r.cohort === '2026-06')?.added).toBe(0);
		// The history starts with that click, as a local date.
		expect(cohorts.historyDay).toBe('2026-08-01');
	});
});

describe('second review', () => {
	const utc = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

	it('Audience growth reads a custom range as local days: 1 to 30 April by month is the whole local April, no stub month', async () => {
		await contact('m1', { created: '2026-03-01 08:30:00' }); // 1 March 00:30 PST: previous period
		await contact('m2', { created: '2026-04-01 06:30:00' }); // 31 March 23:30 PDT: previous period
		await contact('a1', { created: '2026-04-01 07:30:00' }); // 1 April 00:30 PDT
		await contact('a2', { created: '2026-05-01 06:30:00' }); // 30 April 23:30 PDT
		await contact('a3', { created: '2026-05-01 07:30:00' }); // 1 May 00:30 PDT: outside
		const q = '?p_range=custom&p_from=2026-04-01&p_to=2026-04-30&p_by=month';
		const plain = await report('audience-growth', `${q}&p_compare=off`);
		expect(plain.rows.map((r) => [r.month, r.added])).toEqual([['2026-04', 2]]);
		const compared = await report('audience-growth', q);
		expect(compared.rows.map((r) => [r.month, r.added])).toEqual([['2026-04', 2]]);
		expect(compared.compare?.current).toEqual({ from: '2026-04-01 07:00:00', to: '2026-05-01 06:59:59' });
		expect(compared.compare?.previous).toEqual({ from: '2026-03-01 08:00:00', to: '2026-04-01 06:59:59' });
		expect(compared.compare?.rows[0]!.added).toEqual({ previous: 2, change: 0 });
		expect(comparisonLine(compared.compare!)).toBe('Compared with 1 to 31 Mar 2026. This period: 1 to 30 Apr 2026.');
		const to = builtInByKey('audience-growth')!.params!.find((p) => p.key === 'to')!;
		expect(to.help).toBe('Dates in Settings → Timezone, at most 2 years apart.');
		// #895: Email to won and Wins by email read local days too (Engagement by signup month has no range).
		for (const key of ['email-to-won', 'wins-by-email']) {
			expect(builtInByKey(key)!.params!.find((p) => p.key === 'to')!.help, key).toBe('Dates in Settings → Timezone, at most 2 years apart.');
		}
	});

	it('Wins by email resolves exactly the window Win rate resolves, for a preset and for custom dates', async () => {
		for (const q of ['?p_range=90d', '?p_range=12m', '?p_range=custom&p_from=2026-03-01&p_to=2026-04-30', '?p_range=custom&p_from=2026-05-01']) {
			const wins = await report('wins-by-email', `${q}&p_compare=previous`);
			const rate = await report('win-rate', `${q}&p_compare=previous`);
			expect(wins.compare?.current, q).toBeTruthy();
			expect(wins.compare?.current, q).toEqual(rate.compare?.current);
			expect(wins.compare?.previous, q).toEqual(rate.compare?.previous);
		}
	});

	it('local midnight where daylight saving starts at midnight (America/Santiago, 6 September 2026)', () => {
		const ms = localMidnightMs('2026-09-06', 'America/Santiago');
		expect(utc(ms)).toBe('2026-09-06 04:00:00'); // 01:00 local, the first moment of the day
		expect(localDayOf(ms, 'America/Santiago')).toBe('2026-09-06');
		expect(localDayOf(ms - 1000, 'America/Santiago')).toBe('2026-09-05');
		expect(utc(localMidnightMs('2026-09-07', 'America/Santiago'))).toBe('2026-09-07 03:00:00');
		expect(utc(localMidnightMs('2026-06-01', 'Asia/Kolkata'))).toBe('2026-05-31 18:30:00');
	});

	it('rows at 23:30 local the evening before both Los Angeles changes, and 00:15 in Kolkata, land on their own local day', async () => {
		const spring = await contact('ls', { created: '2026-03-08 07:30:00' }); // 7 March 23:30 PST
		const fall = await contact('lf', { created: '2026-11-01 06:30:00' }); // 31 October 23:30 PDT
		await contact('lg', { created: '2026-11-02 07:30:00' }); // 1 November 23:30 PST
		await run(`INSERT INTO unsubscribes (contact_id, email, reason, created_at) VALUES (?, 'u@x.example', 'one-click', '2026-03-09 06:30:00')`, spring); // 8 March 23:30 PDT
		await run(`INSERT INTO unsubscribes (contact_id, email, reason, created_at) VALUES (?, 'u@x.example', 'one-click', '2026-10-31 06:30:00')`, fall); // 30 October 23:30 PDT
		const days = await audienceGrowth(db, { from: '2026-03-06 08:00:00', to: '2026-11-03 08:00:00' }, 'day', 'America/Los_Angeles');
		const day = (d: string) => days.find((r) => r.period === d)!;
		expect([day('2026-03-07').added, day('2026-03-08').added]).toEqual([1, 0]);
		expect([day('2026-03-08').lost_total, day('2026-03-09').lost_total]).toEqual([1, 0]);
		expect([day('2026-10-31').added, day('2026-11-01').added, day('2026-11-02').added]).toEqual([1, 1, 0]);
		expect([day('2026-10-30').lost_total, day('2026-10-31').lost_total]).toEqual([1, 0]);

		await contact('ki', { created: '2026-05-31 18:45:00' }); // 1 June 00:15 IST
		const kolkata = await audienceGrowth(db, { from: '2026-05-30 00:00:00', to: '2026-06-02 00:00:00' }, 'day', 'Asia/Kolkata');
		expect(kolkata.map((r) => [r.period, r.added])).toEqual([
			['2026-05-30', 0],
			['2026-05-31', 0],
			['2026-06-01', 1],
			['2026-06-02', 0]
		]);
	});

	it('period edges across both Los Angeles changes have no gaps or overlaps', () => {
		const tz = 'America/Los_Angeles';
		for (const bucket of ['day', 'week', 'month'] as const) {
			const periods = growthPeriods('2026-03-01', '2026-11-30', bucket).map((key) => localPeriod(key, bucket, tz));
			for (let i = 1; i < periods.length; i++) expect(periods[i]!.s, `${bucket} ${periods[i]!.key}`).toBe(periods[i - 1]!.e);
			for (const p of periods) expect(p.s < p.e).toBe(true);
		}
		const hours = (day: string) => {
			const p = localPeriod(day, 'day', tz);
			return (Date.parse(`${p.e.replace(' ', 'T')}Z`) - Date.parse(`${p.s.replace(' ', 'T')}Z`)) / 3_600_000;
		};
		expect([hours('2026-03-07'), hours('2026-03-08'), hours('2026-11-01'), hours('2026-11-02')]).toEqual([24, 23, 25, 24]);
	});

	it('Email to won never shows a system email’s subject for the campaign filter', async () => {
		const system = await campaign('Your sign-in link', { list: false, systemKind: 'account' });
		const who = await contact('sk');
		const rid = await send(system, who, at(10));
		await ev(rid, system, who, 'delivery', at(10));
		const result = await report('email-to-won', `?p_campaign=${system}`, member);
		expect(result.rows[0]!.people).toBe(0);
		expect(result.notices).toContain(`Campaign #${system} not found: no sends.`);
		expect(JSON.stringify(result)).not.toMatch(/sign-in link/i);
	});

	it('Email to won says Deal won counts reaching won, not the final outcome Win rate counts', async () => {
		const result = await report('email-to-won');
		expect(result.notices).toContain(
			'Deal won counts reaching a won stage within that window, even if the deal was lost later; Win rate counts each deal by its final outcome, so the two can differ for the same deal.'
		);
	});

	it('an old broadcast send without its own sent time is dated by its best-time slot, then the campaign', async () => {
		const c1 = await campaign('Best time', { sentAt: at(40) });
		const who = await contact('bt');
		const rid = await send(c1, who, null);
		await run(`UPDATE recipients SET send_after = ? WHERE id = ?`, at(10), rid);
		expect((await emailToWon(db, { from: at(20), to: at(0) })).people.sent).toBe(1);
		expect((await emailToWon(db, { from: at(50), to: at(30) })).people.sent).toBe(0);
		// Without a best-time slot: the campaign's sent time.
		await run(`UPDATE recipients SET send_after = NULL WHERE id = ?`, rid);
		expect((await emailToWon(db, { from: at(20), to: at(0) })).people.sent).toBe(0);
		expect((await emailToWon(db, { from: at(50), to: at(30) })).people.sent).toBe(1);
	});

	it('Audience growth states the known limit of Lost', async () => {
		const result = await report('audience-growth', '?p_range=30d&p_compare=off');
		expect(result.notices).toContain(
			'Whether a contact was still subscribed when a bounce, complaint or unsubscribe was recorded is not kept, so Lost can count someone who had already left, and a bounce whose event and suppression row fall on either side of a period edge counts in both periods.'
		);
	});
});

describe('third review', () => {
	const LA = 'America/Los_Angeles';
	const utc = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
	const ms = (t: string) => Date.parse(`${t.replace(' ', 'T')}Z`);
	/** A stored UTC time as its Los Angeles wall-clock time (ms read as UTC). */
	const wallMs = (t: string) => ms(t) + tzOffsetMinutes(LA, new Date(ms(t))) * 60_000;

	// Each case passes its own fixed instant as `now`; the file's one clock mock is untouched.
	for (const [label, when] of [
		['spring forward (8 March)', new Date('2026-03-15T16:00:00Z')],
		['fall back (1 November)', new Date('2026-11-08T17:00:00Z')]
	] as const) {
		it(`Audience growth per day over 7 days across the ${label}: the previous window ends the second before this one starts`, async () => {
			const def = builtInByKey('audience-growth')!;
			const result = await runBuiltIn(db, def, resolveParams(def, new URLSearchParams('?p_range=7d&p_by=day'), when, LA), admin, when);
			const cmp = result.compare!;
			expect(ms(cmp.previous.to) + 1000).toBe(ms(cmp.current.from));
			// Equal in local time (the wall clock), not in UTC seconds: one of the two holds the change.
			expect(wallMs(cmp.previous.to) - wallMs(cmp.previous.from)).toBe(wallMs(cmp.current.to) - wallMs(cmp.current.from));
			expect(comparisonLine(cmp)).toMatch(/^Compared with the 7 days before: /);
		});
	}

	it('the 7-day windows by hand: equal local lengths, touching, across both changes', () => {
		const spring = comparisonWindows({ preset: '7d' }, new Date('2026-03-15T16:00:00Z'), { zone: LA })!;
		expect(spring.previous).toEqual({ from: '2026-03-01 16:59:59', to: '2026-03-08 15:59:59' }); // 08:59:59 PST to 08:59:59 PDT
		const fall = comparisonWindows({ preset: '7d' }, new Date('2026-11-08T17:00:00Z'), { zone: LA })!;
		expect(fall.previous).toEqual({ from: '2026-10-25 15:59:59', to: '2026-11-01 16:59:59' }); // 08:59:59 PDT to 08:59:59 PST
		expect(fall.current.from).toBe('2026-11-01 17:00:00');
	});

	it('Audience growth per day, 1 to 30 April against the 30 days before: each previous day starts at local midnight across 8 March', async () => {
		const result = await report('audience-growth', '?p_range=custom&p_from=2026-04-01&p_to=2026-04-30&p_by=day');
		const cmp = result.compare!;
		expect(cmp.current).toEqual({ from: '2026-04-01 07:00:00', to: '2026-05-01 06:59:59' });
		expect(cmp.previous).toEqual({ from: '2026-03-02 08:00:00', to: '2026-04-01 06:59:59' }); // 2 March 00:00 PST to 31 March 23:59:59 PDT
		expect(result.rows.length).toBe(30);
		expect(cmp.rows.every((cells) => cells.added?.change !== 'partial')).toBe(true);
		expect(comparisonLine(cmp)).toBe('Compared with 2 to 31 Mar 2026. This period: 1 to 30 Apr 2026.');
		// The previous pass itself: 30 local days, 2 March to 31 March.
		const previous = await audienceGrowth(db, cmp.previous, 'day', LA);
		expect(previous.length).toBe(30);
		expect([previous[0]!.period, previous[29]!.period]).toEqual(['2026-03-02', '2026-03-31']);
		// Matched by position: 1 April with 2 March, 30 April with 31 March.
		await contact('mar2', { created: '2026-03-02 08:30:00' }); // 2 March 00:30 PST
		await contact('mar31', { created: '2026-04-01 06:30:00' }); // 31 March 23:30 PDT
		await contact('mar1', { created: '2026-03-02 07:30:00' }); // 1 March 23:30 PST: outside
		const again = await report('audience-growth', '?p_range=custom&p_from=2026-04-01&p_to=2026-04-30&p_by=day');
		const prevOf = (day: string) => again.compare!.rows[again.rows.findIndex((r) => r.day === day)]!.added?.previous;
		expect([prevOf('2026-04-01'), prevOf('2026-04-02'), prevOf('2026-04-30')]).toEqual([1, 0, 1]);
	});

	it('local wall times off midnight are read back at their own offset, the skipped hour as the instant after it, the repeated hour as its first time', () => {
		// 30 days by week: the previous window is 28 local days earlier.
		const plain = comparisonWindows({ preset: '30d' }, new Date('2026-03-15T16:00:00Z'), { groupBy: 'week', zone: LA })!;
		expect(plain.previous).toEqual({ from: '2026-01-16 16:00:00', to: '2026-02-15 17:00:00' }); // 08:00 and 09:00 PST
		// 02:30 on 8 March does not exist in Los Angeles: 03:30 PDT.
		const gap = comparisonWindows({ preset: '30d' }, new Date('2026-04-05T09:30:00Z'), { groupBy: 'week', zone: LA })!;
		expect(gap.previous.to).toBe('2026-03-08 10:30:00');
		// 01:30 on 1 November happens twice: the first time, 01:30 PDT.
		const twice = comparisonWindows({ preset: '30d' }, new Date('2026-11-29T09:30:00Z'), { groupBy: 'week', zone: LA })!;
		expect(twice.previous.to).toBe('2026-11-01 08:30:00');
	});

	it('local midnight on Lord Howe Island (a 30-minute change) and for days that are not dates', () => {
		// Only Santiago (above) and Lord Howe exercise the candidate logic in localMidnightMs: Los
		// Angeles changes at 02:00, so its midnight was already right before the candidates.
		expect(utc(localMidnightMs('2026-10-04', 'Australia/Lord_Howe'))).toBe('2026-10-03 13:30:00');
		expect(utc(localMidnightMs('2026-04-05', 'Australia/Lord_Howe'))).toBe('2026-04-04 13:00:00');
		expect(localMidnightMs('not-a-day', LA)).toBeNaN();
		expect(localMidnightMs('2026-13-45', LA)).toBeNaN();
		expect(localDayOf(Number.NaN, LA)).toBe('');
		// A zone that doesn't exist keeps falling back to UTC, every time.
		expect(utc(localMidnightMs('2026-06-01', 'Not/AZone'))).toBe('2026-06-01 00:00:00');
		expect(utc(localMidnightMs('2026-06-02', 'Not/AZone'))).toBe('2026-06-02 00:00:00');
	});

	it('a custom range with no "to" ends on the local today, in Audience growth and (#895) elsewhere', async () => {
		// 16 June 03:00 UTC is still 15 June in Los Angeles (Settings → Timezone in this file).
		const late = new Date('2026-06-16T03:00:00Z');
		const query = new URLSearchParams('?p_range=custom&p_from=2026-06-01');
		const growth = await resolveParamsIn(db, builtInByKey('audience-growth')!, query, late);
		expect([growth.from, growth.to]).toEqual(['2026-06-01', '2026-06-15']);
		const wins = await resolveParamsIn(db, builtInByKey('wins-by-email')!, query, late);
		expect(wins.to).toBe('2026-06-15');
		const kolkata = resolveParams(builtInByKey('audience-growth')!, query, new Date('2026-06-15T23:30:00Z'), 'Asia/Kolkata');
		expect(kolkata.to).toBe('2026-06-16');
	});
});

describe('library', () => {
	it('each report is listed for members in its folder, with a question', async () => {
		const visible = await builtInsFor(db, member);
		const folders = Object.fromEntries(visible.map((d) => [d.key, d.folder]));
		expect(folders).toMatchObject({
			'email-to-won': 'Email',
			'wins-by-email': 'Pipeline',
			'signup-cohorts': 'Contacts',
			'audience-growth': 'Contacts'
		});
		for (const key of ['email-to-won', 'wins-by-email', 'signup-cohorts', 'audience-growth']) {
			expect(builtInByKey(key)!.question.endsWith('?')).toBe(true);
		}
	});
});
