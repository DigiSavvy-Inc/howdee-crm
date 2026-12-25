// #871: Revenue by first touch and Revenue by last touch.
// One fixed clock: Date is faked to NOW and NOW is passed everywhere.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { builtInByKey, builtInsFor, resolveParams, runBuiltIn } from '../src/lib/server/reports/builtins';
import { runTool } from '../src/lib/server/ai/tools';
import { TOOL_RESULT_MAX } from '../src/lib/server/ai/tools/index';
import { fitCatalog, LIST_REPORTS_MAX_CHARS } from '../src/lib/server/ai/tools/reports';
import type { ToolContext } from '../src/lib/server/ai/tools/types';
import {
	CLICK_LANDING_MINUTES,
	creditBeforeSiteHistory,
	distinctLabels,
	foldAttributionRows,
	NO_TOUCH_LABEL,
	NO_WINS_TEXT,
	OTHER_SOURCES_TOUCH_LABEL,
	sourceName,
	UNKNOWN_SOURCE_LABEL,
	type AttributionRow
} from '../src/lib/server/reports/attribution';
import { DIRECT_LABEL } from '../src/lib/server/reports/outcomes';

const db = (env as { DB: D1Database }).DB;
const PREFIX = 'ra871-';
const NOW = new Date('2026-06-15T19:00:00Z');
const DAY = 86_400_000;
const admin = { role: 'admin' as const };
const member = { role: 'member' as const };
/** A custom range, so the builder's New contacts by source (SQLite's own clock for presets) reads the same window. */
const RANGE = '?p_range=custom&p_from=2026-03-01&p_to=2026-06-14';

/** UTC 'YYYY-MM-DD HH:MM:SS', `days` before NOW. */
function at(days: number): string {
	return new Date(NOW.getTime() - days * DAY).toISOString().slice(0, 19).replace('T', ' ');
}

function plus(time: string, days: number, seconds = 0): string {
	return new Date(Date.parse(`${time.replace(' ', 'T')}Z`) + days * DAY + seconds * 1000).toISOString().slice(0, 19).replace('T', ' ');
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
		db.prepare('DELETE FROM site_events'),
		db.prepare(`DELETE FROM tracking_sites WHERE name LIKE '${PREFIX}%'`),
		db.prepare('DELETE FROM form_submissions'),
		db.prepare(`DELETE FROM forms WHERE slug LIKE '${PREFIX}%'`),
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM pipeline_history'),
		db.prepare('DELETE FROM pipeline_cards'),
		db.prepare('DELETE FROM pipeline_stages'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare(`DELETE FROM automations WHERE name LIKE '${PREFIX}%'`),
		db.prepare(`DELETE FROM lists WHERE name LIKE '${PREFIX}%'`),
		db.prepare(`DELETE FROM contact_engagement WHERE contact_id IN ${mine}`),
		db.prepare(`DELETE FROM contacts WHERE email LIKE '${PREFIX}%'`)
	]);
}

async function contact(name: string, o: { source?: string | null; created?: string } = {}): Promise<number> {
	return await id(
		`INSERT INTO contacts (email, name, source, subscribed, created_at) VALUES (?, ?, ?, 1, ?) RETURNING id`,
		`${PREFIX}${name}@x.example`,
		name,
		o.source === undefined ? null : o.source,
		o.created ?? at(400)
	);
}

let listId: number;
let stage: { lead: number; won: number; lost: number };

async function campaign(subject: string, o: { list?: boolean; automationId?: number | null } = {}): Promise<number> {
	return await id(
		`INSERT INTO campaigns (subject, body_md, body_html, from_email, list_id, automation_id, status, sent_at, created_at)
		 VALUES (?, 'Body', '<p>Body</p>', 'team@ourco.example', ?, ?, 'sent', ?, ?) RETURNING id`,
		subject,
		o.list === false ? null : listId,
		o.automationId ?? null,
		at(200),
		at(400)
	);
}

async function ev(cid: number, who: number, type: string, when: string) {
	await run(`INSERT INTO events (campaign_id, contact_id, type, detail, recorded_at) VALUES (?, ?, ?, '{}', ?)`, cid, who, type, when);
}

async function form(name: string): Promise<number> {
	return await id(`INSERT INTO forms (name, slug, spec, created_at) VALUES (?, ?, '{}', '2026-01-01 00:00:00') RETURNING id`, name, `${PREFIX}${name.replace(/\s+/g, '-').toLowerCase()}`);
}

async function submit(formId: number, who: number, status: string, when: string) {
	await run(`INSERT INTO form_submissions (form_id, contact_id, status, created_at) VALUES (?, ?, ?, ?)`, formId, who, status, when);
}

async function site(domain: string, origins: string[] = []): Promise<number> {
	return await id(
		`INSERT INTO tracking_sites (name, domain, origins, site_key) VALUES (?, ?, ?, ?) RETURNING id`,
		`${PREFIX}${domain}`,
		domain,
		JSON.stringify(origins),
		`dsv_${domain.replace(/\W/g, '')}`
	);
}

/** The contact's card today: in the won stage with `value` (null = empty). */
async function card(who: number, value: number | null) {
	await run(`INSERT INTO pipeline_cards (contact_id, stage_id, value, entered_stage_at) VALUES (?, ?, ?, ?)`, who, stage.won, value, at(30));
}

/** `minutes` (and `seconds`) after a stored time. */
function later(time: string, minutes: number, seconds = 0): string {
	return plus(time, 0, minutes * 60 + seconds);
}

async function visit(siteId: number, who: number, when: string, o: { referrer?: string | null; utmSource?: string } = {}) {
	await run(
		`INSERT INTO site_events (site_id, contact_id, kind, name, path, referrer_host, utm, occurred_at) VALUES (?, ?, 'pageview', 'pageview', '/', ?, ?, ?)`,
		siteId,
		who,
		o.referrer ?? null,
		o.utmSource ? JSON.stringify({ source: o.utmSource }) : null,
		when
	);
}

async function hist(who: number, from: number | null, to: number | null, when: string) {
	await run(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, ?, ?, 'user', ?)`, who, from, to, when);
}

/** A deal added 40 days before `when` and won at `when`. */
async function win(who: number, when: string) {
	await hist(who, null, stage.lead, plus(when, -40));
	await hist(who, stage.lead, stage.won, when);
}

async function stageRow(name: string, position: number, kind: string): Promise<number> {
	return await id(`INSERT INTO pipeline_stages (name, color, position, kind) VALUES (?, 'muted', ?, ?) RETURNING id`, name, position, kind);
}

async function report(key: string, query = '', viewer: { role: 'admin' | 'member' } = admin) {
	const def = builtInByKey(key)!;
	expect(def, key).toBeTruthy();
	return await runBuiltIn(db, def, resolveParams(def, new URLSearchParams(query), NOW), viewer, NOW);
}

function sum(result: Awaited<ReturnType<typeof report>>): number {
	return result.rows.reduce((n, r) => n + Number(r.won_deals), 0);
}

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	await cleanup();
	listId = await id(`INSERT INTO lists (name) VALUES (?) RETURNING id`, `${PREFIX}news`);
	stage = { lead: await stageRow('Lead', 0, 'open'), won: await stageRow('Won', 1, 'won'), lost: await stageRow('Lost', 2, 'lost') };
});

afterEach(() => {
	vi.useRealTimers();
});

afterAll(async () => {
	await cleanup();
});

describe('Revenue by first touch', () => {
	/**
	 * a: source form, created by Spring sign-up. b: import. c: no source. d: a source the app doesn't
	 * name. e: source form, no submission. g: import, arrived in range and won. f: import, arrived in
	 * range, no deal. l: lost (no row). All wins 30 days ago.
	 */
	async function seed() {
		const spring = await form('Spring sign-up');
		const ids: Record<string, number> = {};
		ids.a = await contact('a', { source: 'form' });
		await submit(spring, ids.a, 'added', at(400));
		ids.b = await contact('b', { source: 'import' });
		ids.c = await contact('c', { source: null });
		ids.d = await contact('d', { source: 'webinar-2026' });
		ids.e = await contact('e', { source: 'form' });
		ids.f = await contact('f', { source: 'import', created: at(10) });
		ids.g = await contact('g', { source: 'import', created: at(50) });
		ids.l = await contact('l', { source: 'import' });
		for (const name of ['a', 'b', 'c', 'd', 'e', 'g']) await win(ids[name]!, at(30));
		await hist(ids.l, null, stage.lead, at(60));
		await hist(ids.l, stage.lead, stage.lost, at(30));
		await run(`INSERT INTO pipeline_cards (contact_id, stage_id, value, entered_stage_at) VALUES (?, ?, 800, ?)`, ids.b, stage.won, at(30));
		await run(`INSERT INTO pipeline_cards (contact_id, stage_id, value, entered_stage_at) VALUES (?, ?, 200, ?)`, ids.g, stage.won, at(30));
		return { spring, ids };
	}

	it('credits each win to the stored source, with plain names and the form that created the contact; the rows add up to Win rate’s Won', async () => {
		const { spring } = await seed();
		const result = await report('revenue-by-first-touch', RANGE);
		expect(result.rows.map((r) => [r.channel, r.won_deals, r.share])).toEqual([
			['Import', 2, 33.3],
			['Form', 1, 16.7],
			['Form: Spring sign-up', 1, 16.7],
			['webinar-2026', 1, 16.7],
			[UNKNOWN_SOURCE_LABEL, 1, 16.7]
		]);
		expect(result.links?.channel[2]).toBe(`/forms/${spring}`);
		const won = (await report('win-rate', RANGE)).rows[0]!.won;
		expect(won).toBe(6);
		expect(sum(result)).toBe(won);
		expect(sum(await report('revenue-by-first-touch'))).toBe((await report('win-rate')).rows[0]!.won);
	});

	it('new contacts per channel agree with New contacts by source, and the won ones are only those who arrived in the range', async () => {
		await seed();
		const result = await report('revenue-by-first-touch', RANGE);
		const imp = result.rows.find((r) => r.channel === 'Import')!;
		expect(imp).toMatchObject({ new_contacts: 2, new_won: 1, new_rate: 50 });
		const bySource = await report('new-contacts-by-source', RANGE);
		expect(bySource.rows.find((r) => r.source === 'import')?.contacts).toBe(2);
		const formRow = result.rows.find((r) => r.channel === 'Form')!;
		expect(formRow).toMatchObject({ new_contacts: 0, new_won: 0, new_rate: null });
		expect(result.columns.find((c) => c.key === 'new_won')!.definition).toMatch(/not the period’s wins/);
	});

	it('a channel with new contacts and no wins still has a row', async () => {
		await contact('n1', { source: 'luma', created: at(5) });
		await contact('n2', { source: 'luma', created: at(6) });
		const w = await contact('w', { source: 'api' });
		await win(w, at(20));
		const result = await report('revenue-by-first-touch', RANGE);
		expect(result.rows.map((r) => [r.channel, r.won_deals, r.new_contacts])).toEqual([
			['API', 1, 0],
			['Event (Luma)', 0, 2]
		]);
	});

	it('a deleted form falls back to the plain source', async () => {
		const { spring } = await seed();
		await run('DELETE FROM form_submissions WHERE form_id = ?', spring);
		await run('DELETE FROM forms WHERE id = ?', spring);
		const result = await report('revenue-by-first-touch', RANGE);
		expect(result.rows.find((r) => r.channel === 'Form')!.won_deals).toBe(2);
		expect(result.rows.some((r) => String(r.channel).startsWith('Form:'))).toBe(false);
		expect(sum(result)).toBe(6);
	});

	it('admins see value and the average deal value; members see no money anywhere', async () => {
		await seed();
		const result = await report('revenue-by-first-touch', RANGE);
		expect(result.rows[0]).toMatchObject({ value: 1000, value_known: 2, avg_value: 500 });
		expect(result.rows[1]).toMatchObject({ value: 0, value_known: 0, avg_value: null });
		const page = await report('revenue-by-first-touch', RANGE, member);
		expect(page.columns.map((c) => c.key)).toEqual(['channel', 'won_deals', 'share', 'new_contacts', 'new_won', 'new_rate']);
		expect(JSON.stringify(page)).not.toMatch(/"value|avg_value|1000|800/);
		expect(page.notices?.join(' ')).not.toMatch(/Value/);
	});

	it('compares won deals, the share and the new-contact columns, never the value columns', async () => {
		await seed();
		const result = await report('revenue-by-first-touch', `${RANGE}&p_compare=previous`);
		expect(result.compare?.metrics.map((m) => m.key)).toEqual(['won_deals', 'share', 'new_contacts', 'new_won', 'new_rate']);
		expect(result.compare?.notComparable.map((n) => n.key)).toEqual(['value', 'value_known', 'avg_value']);
	});

	it('more channels than the row limit: the smallest are added together and the rows still add up', async () => {
		const win30 = at(30);
		const contacts = await db.batch(
			Array.from({ length: 103 }, (_, i) =>
				db
					.prepare(`INSERT INTO contacts (email, name, source, created_at) VALUES (?, ?, ?, ?) RETURNING id`)
					.bind(`${PREFIX}many${i}@x.example`, `many${i}`, `src-${String(i).padStart(3, '0')}`, at(400))
			)
		);
		const cids = contacts.map((r) => (r.results as { id: number }[])[0]!.id);
		await db.batch(
			cids.flatMap((who) => [
				db.prepare(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, NULL, ?, 'user', ?)`).bind(who, stage.lead, at(70)),
				db.prepare(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, ?, ?, 'user', ?)`).bind(who, stage.lead, stage.won, win30)
			])
		);
		const unknown = await contact('u', { source: '' });
		await win(unknown, win30);
		const result = await report('revenue-by-first-touch', RANGE);
		expect(result.rows.length).toBe(100);
		const other = result.rows.find((r) => r.channel === OTHER_SOURCES_TOUCH_LABEL)!;
		expect(other.won_deals).toBe(5);
		expect(result.rows[result.rows.length - 1]).toMatchObject({ channel: UNKNOWN_SOURCE_LABEL, won_deals: 1 });
		expect(sum(result)).toBe(104);
		expect(sum(result)).toBe((await report('win-rate', RANGE)).rows[0]!.won);
		expect(result.noticeLayout?.status).toContain(`More channels have rows than fit in 100 rows: the ones with the fewest are added together in “${OTHER_SOURCES_TOUCH_LABEL}”.`);
		const compared = await report('revenue-by-first-touch', `${RANGE}&p_compare=previous`);
		expect(compared.compare?.notes).toContain(`The previous period’s “${OTHER_SOURCES_TOUCH_LABEL}” holds the rows not kept this period`);
		// Nothing folded: no such note.
		const small = await report('revenue-by-first-touch', `${RANGE}&p_limit=200&p_compare=previous`);
		if (!small.rows.some((r) => r.channel === OTHER_SOURCES_TOUCH_LABEL)) expect(small.compare?.notes.join(' ') ?? '').not.toMatch(/holds the rows not kept/);
	});

	it('value counts and averages only the wins that have a value: 1,000, 2,000 and empty show 2 deals and 1,500', async () => {
		const a = await contact('va', { source: 'import' });
		const b = await contact('vb', { source: 'import' });
		const c = await contact('vc', { source: 'import' });
		const e = await contact('ve', { source: 'api' });
		for (const who of [a, b, c, e]) await win(who, at(30));
		await card(a, 1000);
		await card(b, 2000);
		await card(c, null);
		await card(e, null);
		const result = await report('revenue-by-first-touch', RANGE);
		expect(result.rows.find((r) => r.channel === 'Import')).toMatchObject({ won_deals: 3, value: 3000, value_known: 2, avg_value: 1500 });
		// No win with a value: the average is blank, not 0.
		expect(result.rows.find((r) => r.channel === 'API')).toMatchObject({ won_deals: 1, value: 0, value_known: 0, avg_value: null });
		expect(result.columns.find((c) => c.key === 'value_known')!.definition).toMatch(/empty is not counted/);
		expect(result.noticeLayout?.method.join(' ')).toMatch(/never counted as 0/);
		const last = await report('revenue-by-last-touch', RANGE);
		expect(last.rows.find((r) => r.touch === NO_TOUCH_LABEL)).toMatchObject({ won_deals: 4, value: 3000, value_known: 2, avg_value: 1500 });
		const page = await report('revenue-by-first-touch', RANGE, member);
		expect(JSON.stringify(page)).not.toMatch(/"value|avg_value|3000|1500/);
	});

	it('Of them, won a deal uses the Won deals rule at the end of the range: a deal won and then lost is not counted', async () => {
		const kept = await contact('kept', { source: 'import', created: at(60) });
		await win(kept, at(30));
		const flipped = await contact('flipped', { source: 'import', created: at(60) });
		await win(flipped, at(30));
		await hist(flipped, stage.won, stage.lost, at(20));
		const result = await report('revenue-by-first-touch', RANGE);
		expect(result.rows.find((r) => r.channel === 'Import')).toMatchObject({ won_deals: 1, new_contacts: 2, new_won: 1, new_rate: 50 });
		expect(sum(result)).toBe((await report('win-rate', RANGE)).rows[0]!.won);
		// Lost after the end of the range: as the deal stood at the end, it was won.
		const late = await contact('late', { source: 'luma', created: at(60) });
		await win(late, at(30));
		await hist(late, stage.won, stage.lost, at(0.5));
		const r2 = await report('revenue-by-first-touch', RANGE);
		expect(r2.rows.find((r) => r.channel === 'Event (Luma)')).toMatchObject({ won_deals: 1, new_contacts: 1, new_won: 1 });
		expect(r2.columns.find((c) => c.key === 'new_won')!.definition).toMatch(/won and then lost is not counted/);
	});

	it('rows that would read the same show the stored source; the groups stay New contacts by source’s', async () => {
		for (const [name, source] of [
			['li', 'import'],
			['lc', 'csv'],
			['lF', 'Form'],
			['lf', 'form']
		] as const) {
			const who = await contact(name, { source, created: at(50) });
			await win(who, at(30));
		}
		const result = await report('revenue-by-first-touch', RANGE);
		const labels = result.rows.map((r) => r.channel).sort();
		expect(labels).toEqual(['Form (source: Form)', 'Form (source: form)', 'Import (source: csv)', 'Import (source: import)']);
		// The bars are drawn from the rows by this label, so each bar reads differently too.
		const bars = result.chartSeries?.points.map((p) => p.x) ?? [];
		expect(bars.sort()).toEqual(labels);
		const bySource = await report('new-contacts-by-source', RANGE);
		for (const source of ['import', 'csv', 'Form', 'form']) expect(bySource.rows.find((r) => r.source === source)?.contacts).toBe(1);
	});

	it('a pruned form submission falls back to the plain Form row', async () => {
		const spring = await form('Spring sign-up');
		const a = await contact('pa', { source: 'form' });
		await submit(spring, a, 'added', at(400));
		await win(a, at(30));
		expect((await report('revenue-by-first-touch', RANGE)).rows.map((r) => r.channel)).toEqual(['Form: Spring sign-up']);
		await run('DELETE FROM form_submissions WHERE form_id = ?', spring);
		const after = await report('revenue-by-first-touch', RANGE);
		expect(after.rows.map((r) => r.channel)).toEqual(['Form']);
		expect(after.noticeLayout?.method.join(' ')).toMatch(/own retention/);
	});
});

describe('Revenue by last touch', () => {
	async function seed() {
		const auto = await id(`INSERT INTO automations (name) VALUES (?) RETURNING id`, `${PREFIX}Welcome`);
		const c1 = await campaign('Spring news');
		const step = await campaign('Welcome 1', { list: false, automationId: auto });
		const spring = await form('Spring sign-up');
		const ours = await site('ourco.example');
		const w = at(30);
		const ids: Record<string, number> = {};
		for (const name of ['p', 'q', 'r', 's', 't', 'u', 'v', 'x']) ids[name] = await contact(name, { source: 'import' });
		// p: a click, then a form, then a visit from a newsletter link: the visit is last.
		await ev(c1, ids.p!, 'click', plus(w, -20));
		await submit(spring, ids.p!, 'updated', plus(w, -10));
		await visit(ours, ids.p!, plus(w, -5), { referrer: 'mail.example.net', utmSource: 'Newsletter-X' });
		// q: a click, then an open (opens never count).
		await ev(c1, ids.q!, 'click', plus(w, -3));
		await ev(c1, ids.q!, 'open', plus(w, -1));
		// r: a click 90 days and a second before the win: outside the window.
		await ev(c1, ids.r!, 'click', plus(w, -90, -1));
		// s: a visit from inside the site, and a spam submission: neither is a touch.
		await visit(ours, ids.s!, plus(w, -2), { referrer: 'www.ourco.example' });
		await submit(spring, ids.s!, 'spam', plus(w, -2));
		// t: a click and a form in the same second: the click.
		await ev(c1, ids.t!, 'click', plus(w, -2));
		await submit(spring, ids.t!, 'added', plus(w, -2));
		// u: an automation email click.
		await ev(step, ids.u!, 'click', plus(w, -6));
		// v: a form that updated them.
		await submit(spring, ids.v!, 'updated', plus(w, -4));
		// x: a visit from an outside site.
		await visit(ours, ids.x!, plus(w, -7), { referrer: 'Search.Example.net' });
		for (const name of Object.keys(ids)) await win(ids[name]!, w);
		return { c1, auto, spring, ids };
	}

	it('credits the last counted touch within 90 days; the rows add up to Win rate’s Won', async () => {
		const { c1, auto, spring } = await seed();
		const result = await report('revenue-by-last-touch');
		expect(result.rows.map((r) => [r.touch, r.won_deals])).toEqual([
			['Email: Spring news', 2],
			[`Automation: ${PREFIX}Welcome`, 1],
			['Form: Spring sign-up', 1],
			['Site visit: newsletter-x', 1],
			['Site visit: search.example.net', 1],
			[NO_TOUCH_LABEL, 2]
		]);
		expect(result.links?.touch).toEqual([`/campaign/${c1}`, `/automations/${auto}`, `/forms/${spring}`, null, null, null]);
		const won = (await report('win-rate')).rows[0]!.won;
		expect(won).toBe(8);
		expect(sum(result)).toBe(won);
	});

	it('a click exactly 90 days before the win counts; one in the same second as the win does not', async () => {
		const c1 = await campaign('Edge news');
		const w = at(30);
		const e90 = await contact('e90');
		await ev(c1, e90, 'click', plus(w, -90));
		const same = await contact('same');
		await ev(c1, same, 'click', w);
		await win(e90, w);
		await win(same, w);
		const result = await report('revenue-by-last-touch');
		expect(result.rows.map((r) => [r.touch, r.won_deals])).toEqual([
			['Email: Edge news', 1],
			[NO_TOUCH_LABEL, 1]
		]);
	});

	it('one-to-one emails share one row; a deleted campaign or form gives the credit to the touch before it', async () => {
		const c1 = await campaign('Older news');
		const c2 = await campaign('Newer news');
		const direct = await campaign('Quick question', { list: false });
		const spring = await form('Spring sign-up');
		const w = at(30);
		const a = await contact('a');
		await ev(c1, a, 'click', plus(w, -20));
		await ev(c2, a, 'click', plus(w, -10));
		const b = await contact('b');
		await ev(direct, b, 'click', plus(w, -20));
		await submit(spring, b, 'added', plus(w, -5));
		await win(a, w);
		await win(b, w);
		expect((await report('revenue-by-last-touch')).rows.map((r) => r.touch)).toEqual(['Email: Newer news', 'Form: Spring sign-up']);
		await run('DELETE FROM events WHERE campaign_id = ?', c2);
		await run('DELETE FROM campaigns WHERE id = ?', c2);
		await run('DELETE FROM form_submissions WHERE form_id = ?', spring);
		await run('DELETE FROM forms WHERE id = ?', spring);
		const after = await report('revenue-by-last-touch');
		expect(after.rows.map((r) => [r.touch, r.won_deals])).toEqual([
			['Email: Older news', 1],
			[DIRECT_LABEL, 1]
		]);
	});

	it('members see no money; admins see value, its count and the average', async () => {
		const { ids } = await seed();
		await run(`INSERT INTO pipeline_cards (contact_id, stage_id, value, entered_stage_at) VALUES (?, ?, 900, ?)`, ids.q!, stage.won, at(30));
		const result = await report('revenue-by-last-touch');
		expect(result.columns.map((c) => c.key)).toEqual(['touch', 'won_deals', 'share', 'value', 'value_known', 'avg_value']);
		expect(result.rows[0]).toMatchObject({ value: 900, value_known: 1, avg_value: 900 });
		const page = await report('revenue-by-last-touch', '', member);
		expect(page.columns.map((c) => c.key)).toEqual(['touch', 'won_deals', 'share']);
		expect(JSON.stringify(page)).not.toMatch(/"value|avg_value|900/);
	});

	it('no wins: a sentence instead of an empty table; a few wins: a small-sample note', async () => {
		const none = await report('revenue-by-last-touch');
		expect(none.rows).toEqual([]);
		expect(none.emptyText).toBe(NO_WINS_TEXT);
		expect(none.noticeLayout?.status).toEqual([NO_WINS_TEXT]);
		const first = await report('revenue-by-first-touch');
		expect(first.emptyText).toBe(NO_WINS_TEXT);

		const a = await contact('a');
		const b = await contact('b');
		await win(a, at(10));
		await win(b, at(12));
		const few = await report('revenue-by-last-touch');
		expect(few.emptyText).toBeUndefined();
		expect(few.noticeLayout?.status).toContain('Only 2 won deals in this range: too few to tell channels apart.');
		expect(few.noticeLayout?.method.join(' ')).toMatch(/Opens never count/);
	});

	it(`a site visit within ${CLICK_LANDING_MINUTES} minutes after a counted click is that click; later or without a click it counts`, async () => {
		const c1 = await campaign('Landing news');
		const ours = await site('ourco.example');
		const w = at(30);
		const soon = await contact('soon');
		const click1 = plus(w, -5);
		await ev(c1, soon, 'click', click1);
		await visit(ours, soon, later(click1, 0, 2), { referrer: 'mail.example.net', utmSource: 'newsletter' });
		const late = await contact('late31');
		const click2 = plus(w, -5);
		await ev(c1, late, 'click', click2);
		await visit(ours, late, later(click2, 31), { referrer: 'search.example.net' });
		const alone = await contact('alone');
		await visit(ours, alone, plus(w, -5), { referrer: 'social.example.net' });
		for (const who of [soon, late, alone]) await win(who, w);
		const result = await report('revenue-by-last-touch');
		expect(result.rows.map((r) => [r.touch, r.won_deals])).toEqual([
			['Email: Landing news', 1],
			['Site visit: search.example.net', 1],
			['Site visit: social.example.net', 1]
		]);
		expect(result.noticeLayout?.method.join(' ')).toMatch(/within 30 minutes after a counted email click/);
	});

	it('a referrer in the site’s allowed origins is the site itself, not an outside referrer', async () => {
		const ours = await site('ourco.example', ['https://shop.partner.example', 'https://app.ourco-cdn.example:8443']);
		const w = at(30);
		const own = await contact('own');
		await visit(ours, own, plus(w, -3), { referrer: 'shop.partner.example' });
		const port = await contact('port');
		await visit(ours, port, plus(w, -3), { referrer: 'app.ourco-cdn.example' });
		const outside = await contact('outside');
		await visit(ours, outside, plus(w, -3), { referrer: 'other.partner.example' });
		for (const who of [own, port, outside]) await win(who, w);
		const result = await report('revenue-by-last-touch');
		expect(result.rows.map((r) => [r.touch, r.won_deals])).toEqual([
			['Site visit: other.partner.example', 1],
			[NO_TOUCH_LABEL, 2]
		]);
	});

	it('two campaigns with one subject are two rows that read differently', async () => {
		const c1 = await campaign('Same subject');
		const c2 = await campaign('Same subject');
		const w = at(30);
		const a = await contact('sa');
		await ev(c1, a, 'click', plus(w, -3));
		const b = await contact('sb');
		await ev(c2, b, 'click', plus(w, -3));
		await win(a, w);
		await win(b, w);
		const labels = (await report('revenue-by-last-touch')).rows.map((r) => r.touch).sort();
		expect(labels).toEqual([`Email: Same subject (#${c1})`, `Email: Same subject (#${c2})`].sort());
	});

	it('compares won deals and the share only', async () => {
		await seed();
		const result = await report('revenue-by-last-touch', '?p_compare=previous');
		expect(result.compare?.metrics.map((m) => m.key)).toEqual(['won_deals', 'share']);
		expect(result.compare?.notComparable.map((n) => n.key)).toEqual(['value', 'value_known', 'avg_value']);
	});
});

describe('helpers and library', () => {
	it('folding keeps a given set of rows and never drops a win', () => {
		const row = (key: string, kind: AttributionRow['kind'], won: number): AttributionRow => ({
			key,
			kind,
			id: null,
			label: key,
			source: null,
			won,
			value: won * 10,
			valueKnown: won,
			newContacts: won,
			newWon: 0
		});
		const rows = [row('s:a', 'source', 5), row('s:b', 'source', 1), row('s:c', 'source', 3), row('none', 'none', 4), row('s:', 'unknown', 2)];
		const capped = foldAttributionRows(rows, 4, 'Other');
		expect(capped.map((r) => [r.key, r.won])).toEqual([
			['s:a', 5],
			['other', 4],
			['s:', 2],
			['none', 4]
		]);
		expect(capped.reduce((n, r) => n + r.won, 0)).toBe(15);
		const kept = foldAttributionRows(rows, 100, 'Other', new Set(['s:c']));
		expect(kept.map((r) => [r.key, r.won])).toEqual([
			['s:c', 3],
			['other', 6],
			['s:', 2],
			['none', 4]
		]);
	});

	it('distinctLabels adds the stored source, then the id, only where two labels collide', () => {
		const row = (key: string, label: string, source: string | null, rowId: number | null): AttributionRow => ({
			key,
			kind: rowId == null ? 'source' : 'form',
			id: rowId,
			label,
			source,
			won: 1,
			value: 0,
			valueKnown: 0,
			newContacts: 0,
			newWon: 0
		});
		const out = distinctLabels([
			row('s:import', 'Import', 'import', null),
			row('s:csv', 'Import', 'csv', null),
			row('s:form|f:1', 'Form: Contact', 'form', 1),
			row('s:form|f:2', 'Form: Contact', 'form', 2),
			row('s:api', 'API', 'api', null)
		]);
		expect(out.map((r) => r.label)).toEqual(['Import (source: import)', 'Import (source: csv)', 'Form: Contact (#1)', 'Form: Contact (#2)', 'API']);
	});

	it('list_reports stays valid JSON under the tool result cap, for members and admins', async () => {
		expect(LIST_REPORTS_MAX_CHARS).toBeLessThan(TOOL_RESULT_MAX);
		for (const role of ['member', 'admin'] as const) {
			const ctx = {
				db,
				user: { id: 1, github_login: `${PREFIX}${role}`, name: null, avatar_url: null, role, tourSeen: true, navLayout: 'top', passwordSetAt: null, mustChangePassword: false },
				baseUrl: 'https://app.test',
				now: NOW
			} as unknown as ToolContext;
			const r = await runTool(ctx, 'list_reports', {});
			expect(r.ok).toBe(true);
			expect(r.content.length).toBeLessThanOrEqual(TOOL_RESULT_MAX);
			const data = JSON.parse(r.content);
			const ids = data.reports.map((x: { id: string }) => x.id);
			expect(ids).toContain('builtin:revenue-by-first-touch');
			expect(ids).toContain('builtin:revenue-by-last-touch');
			expect(data.total).toBe(data.reports.length);
		}
	});

	it('fitCatalog shortens descriptions, then lists as many as fit, never cutting the JSON', () => {
		const long = 'word '.repeat(200);
		const some = Array.from({ length: 60 }, (_, i) => ({ id: `r${i}`, description: long }));
		const shortened = fitCatalog(some, null) as { reports: { description?: string }[]; note: string };
		expect(JSON.stringify(shortened).length).toBeLessThanOrEqual(LIST_REPORTS_MAX_CHARS);
		expect(shortened.reports).toHaveLength(60);
		expect(shortened.reports[0]!.description!.length).toBeLessThan(long.length);
		expect(shortened.note).toMatch(/shortened/);
		const many = Array.from({ length: 2000 }, (_, i) => ({ id: `report-number-${i}`, name: `A saved report ${i}`, description: long }));
		const sliced = fitCatalog(many, null) as { total: number; reports: unknown[]; note: string };
		expect(JSON.stringify(sliced).length).toBeLessThanOrEqual(LIST_REPORTS_MAX_CHARS);
		expect(sliced.total).toBe(2000);
		expect(sliced.reports.length).toBeLessThan(2000);
		expect(sliced.note).toMatch(/pass "folder"/);
		const small = [{ id: 'a', description: 'Short.' }];
		expect(fitCatalog(small, null)).toEqual({ total: 1, reports: small });
	});

	it('plain source names are matched exactly; other text is shown as stored', () => {
		expect(['form', 'import', 'csv', 'api', 'manual', 'luma', '', 'Form', 'webinar'].map(sourceName)).toEqual([
			'Form',
			'Import',
			'Import',
			'API',
			'Added by hand',
			'Event (Luma)',
			UNKNOWN_SOURCE_LABEL,
			'Form',
			'webinar'
		]);
	});

	it('says when credit windows reach past the site visit history', () => {
		expect(creditBeforeSiteHistory(at(30), NOW, 180)).toBe(false);
		expect(creditBeforeSiteHistory(at(100), NOW, 180)).toBe(true);
	});

	it('both reports are in the Pipeline folder for members, each with a question', async () => {
		const visible = await builtInsFor(db, member);
		const folders = Object.fromEntries(visible.map((d) => [d.key, d.folder]));
		expect(folders).toMatchObject({ 'revenue-by-first-touch': 'Pipeline', 'revenue-by-last-touch': 'Pipeline' });
		for (const key of ['revenue-by-first-touch', 'revenue-by-last-touch']) expect(builtInByKey(key)!.question.endsWith('?')).toBe(true);
	});
});
