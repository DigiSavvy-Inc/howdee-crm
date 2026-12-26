// #789: Sales pipeline 2/4 — insights from pipeline_history, the Sales Dashboard cards, the
// Pipeline page's tier + last-contact line and its quick filters. One fixed clock (NOW).
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { env } from 'cloudflare:test';
import {
	hotNotOnBoard,
	newDeals,
	recentlyClosed,
	repliesOnOpenDeals,
	stageConversion,
	winRate
} from '../src/lib/server/pipeline-insights';
import { boardData, lastContacts } from '../src/lib/server/pipeline';
import { HOT_NO_PIPELINE_EXTRA } from '../src/lib/server/contacts-overview';
import { NO_CONTACT_DAYS, keptQuickParams, lastContactText, parseOver, parseQuick, stageDeleteConfirm } from '../src/lib/pipeline';
import { MODE_CONFIG, dashboardSections } from '../src/lib/workspace-mode';
import { load as dashboardLoad } from '../src/routes/+page.server';
import { load as pipelineLoad, actions as pipelineActions } from '../src/routes/pipeline/+page.server';
import dashPage from '../src/routes/+page.svelte?raw';
import pipelinePage from '../src/routes/pipeline/+page.svelte?raw';

const db = (env as { DB: D1Database }).DB;
const PREFIX = 'pins-789-';
const NOW = new Date('2026-06-15T12:00:00Z');
const DAY = 86_400_000;

function at(daysAgo: number, extraSeconds = 0): string {
	return new Date(NOW.getTime() - daysAgo * DAY - extraSeconds * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

let stage: { lead: number; qualified: number; proposal: number; won: number; lost: number };

async function cleanup() {
	const mine = `(SELECT id FROM contacts WHERE email LIKE '${PREFIX}%')`;
	await db.batch([
		db.prepare('DELETE FROM pipeline_history'),
		db.prepare('DELETE FROM pipeline_cards'),
		db.prepare('DELETE FROM pipeline_stages'),
		db.prepare(`DELETE FROM replies WHERE contact_id IN ${mine}`),
		db.prepare(`DELETE FROM recipients WHERE contact_id IN ${mine}`),
		db.prepare(`DELETE FROM campaigns WHERE subject LIKE '${PREFIX}%'`),
		db.prepare(`DELETE FROM mail_message_contacts WHERE contact_id IN ${mine}`),
		db.prepare(`DELETE FROM mail_messages WHERE gmail_id LIKE '${PREFIX}%'`),
		db.prepare(`DELETE FROM mail_threads WHERE gmail_thread_id LIKE '${PREFIX}%'`),
		db.prepare(`DELETE FROM contact_engagement WHERE contact_id IN ${mine}`),
		db.prepare(`DELETE FROM contacts WHERE email LIKE '${PREFIX}%'`)
	]);
}

async function reset() {
	await cleanup();
	const ins = (name: string, position: number, kind: string) =>
		db
			.prepare(`INSERT INTO pipeline_stages (name, color, position, kind) VALUES (?, 'muted', ?, ?) RETURNING id`)
			.bind(name, position, kind)
			.first<{ id: number }>()
			.then((r) => r!.id);
	stage = {
		lead: await ins('Lead', 0, 'open'),
		qualified: await ins('Qualified', 1, 'open'),
		proposal: await ins('Proposal', 2, 'open'),
		won: await ins('Won', 3, 'won'),
		lost: await ins('Lost', 4, 'lost')
	};
}
beforeEach(reset);
afterAll(async () => {
	await cleanup();
	await db
		.prepare(
			`INSERT INTO pipeline_stages (name, color, position, kind) VALUES
			 ('Lead','muted',0,'open'),('Qualified','viz-3',1,'open'),('Proposal','viz-2',2,'open'),
			 ('Negotiation','viz-1',3,'open'),('Won','success',4,'won'),('Lost','danger',5,'lost')`
		)
		.run();
});

async function contact(name: string, opts: { archived?: boolean; tier?: string; score?: number } = {}): Promise<number> {
	const c = await db
		.prepare(`INSERT INTO contacts (email, name, archived_at) VALUES (?, ?, ?) RETURNING id`)
		.bind(`${PREFIX}${name}@x.example`, name, opts.archived ? '2026-06-01 00:00:00' : null)
		.first<{ id: number }>();
	if (opts.tier) {
		await db
			.prepare('INSERT INTO contact_engagement (contact_id, tier, score) VALUES (?, ?, ?)')
			.bind(c!.id, opts.tier, opts.score ?? 0)
			.run();
	}
	return c!.id;
}

async function card(contactId: number, stageId: number, value: number | null = null, owner: number | null = null) {
	await db
		.prepare(`INSERT INTO pipeline_cards (contact_id, stage_id, value, owner_user_id, entered_stage_at) VALUES (?, ?, ?, ?, ?)`)
		.bind(contactId, stageId, value, owner, at(1))
		.run();
}

async function hist(contactId: number, from: number | null, to: number | null, daysAgo: number, extraSeconds = 0, actor = 'user') {
	await db
		.prepare(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, ?, ?, ?, ?)`)
		.bind(contactId, from, to, actor, at(daysAgo, extraSeconds))
		.run();
}

async function extraStage(name: string, position: number, kind: string): Promise<number> {
	const r = await db
		.prepare(`INSERT INTO pipeline_stages (name, color, position, kind) VALUES (?, 'muted', ?, ?) RETURNING id`)
		.bind(name, position, kind)
		.first<{ id: number }>();
	return r!.id;
}

/** The reviewer's seed: A won, reopened, won again; B won then lost; C won then moved to a second
 *  won stage; E lost then back to an open stage (still open). History rows in id order. */
async function seedFinalOutcomes() {
	const won2 = await extraStage('Won 2', 5, 'won');
	const a = await contact('a');
	await hist(a, null, stage.lead, 40);
	await hist(a, stage.lead, stage.won, 30);
	await hist(a, stage.won, stage.proposal, 20);
	await hist(a, stage.proposal, stage.won, 10);
	const b = await contact('b');
	await hist(b, null, stage.lead, 40);
	await hist(b, stage.lead, stage.won, 25);
	await hist(b, stage.won, stage.lost, 5);
	const c = await contact('c');
	await hist(c, null, stage.lead, 30);
	await hist(c, stage.lead, stage.won, 20);
	await hist(c, stage.won, won2, 3);
	const e = await contact('e');
	await hist(e, null, stage.lead, 30);
	await hist(e, stage.lead, stage.lost, 15);
	await hist(e, stage.lost, stage.lead, 8);
	return { a, b, c, e, won2 };
}

async function reply(contactId: number, daysAgo: number) {
	await db
		.prepare(`INSERT INTO replies (contact_id, from_email, subject, text, received_at) VALUES (?, 'them@x.example', ?, 'Hi', ?)`)
		.bind(contactId, `${PREFIX}question ${contactId}`, at(daysAgo))
		.run();
}

async function sent(contactId: number, daysAgo: number) {
	const cp = await db
		.prepare(`INSERT INTO campaigns (subject, body_md, body_html, from_email, status, sent_at) VALUES (?, 'm', 'h', 'me@ourco.example', 'sent', ?) RETURNING id`)
		.bind(`${PREFIX}send ${contactId} ${daysAgo}`, at(daysAgo))
		.first<{ id: number }>();
	await db
		.prepare(`INSERT INTO recipients (campaign_id, contact_id, email, message_id, status) VALUES (?, ?, 'them@x.example', ?, 'accepted')`)
		.bind(cp!.id, contactId, `${PREFIX}m-${contactId}-${daysAgo}`)
		.run();
}

async function gmail(contactId: number, direction: 'in' | 'out', daysAgo: number) {
	let acct = (await db.prepare('SELECT id FROM mail_accounts LIMIT 1').first<{ id: number }>())?.id;
	if (!acct) {
		acct = (await db.prepare(`INSERT INTO mail_accounts (email, refresh_blob) VALUES ('box@ourco.example', 'x') RETURNING id`).first<{ id: number }>())!.id;
	}
	const tag = `${PREFIX}${contactId}-${direction}-${daysAgo}`;
	const th = await db.prepare(`INSERT INTO mail_threads (account_id, gmail_thread_id) VALUES (?, ?) RETURNING id`).bind(acct, tag).first<{ id: number }>();
	const m = await db
		.prepare(
			`INSERT INTO mail_messages (account_id, thread_id, gmail_id, gmail_thread_id, direction, from_email, subject, participants, sent_at)
			 VALUES (?, ?, ?, ?, ?, 'someone@x.example', 'Hello', '[]', ?) RETURNING id`
		)
		.bind(acct, th!.id, tag, tag, direction, at(daysAgo))
		.first<{ id: number }>();
	await db.prepare('INSERT INTO mail_message_contacts (message_id, contact_id) VALUES (?, ?)').bind(m!.id, contactId).run();
}

describe('winRate', () => {
	it('no closed deals gives a null rate', async () => {
		const a = await contact('open');
		await hist(a, null, stage.lead, 5);
		expect(await winRate(db, NOW)).toEqual({ days: 90, won: 0, lost: 0, rate: null, avg_days_to_close: null });
	});

	it('counts wins and losses in the window, days to close from the latest add, archived included (#888)', async () => {
		const ann = await contact('ann');
		await hist(ann, null, stage.lead, 20);
		await hist(ann, stage.lead, stage.won, 10); // 10 days
		const bob = await contact('bob');
		await hist(bob, null, stage.lead, 40);
		await hist(bob, stage.lead, stage.lost, 5);
		const cat = await contact('cat'); // removed, then re-added: counts from the latest add
		await hist(cat, null, stage.lead, 200);
		await hist(cat, stage.lead, null, 150);
		await hist(cat, null, stage.qualified, 30);
		await hist(cat, stage.qualified, stage.won, 1); // 29 days
		const edge = await contact('edge'); // exactly at the window start: in
		await hist(edge, null, stage.lead, 100);
		await hist(edge, stage.lead, stage.won, 90); // 10 days
		const old = await contact('old'); // a second before the window: out
		await hist(old, null, stage.lead, 120);
		await db
			.prepare(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, ?, ?, 'user', ?)`)
			.bind(old, stage.lead, stage.won, new Date(NOW.getTime() - 90 * DAY - 1000).toISOString().slice(0, 19).replace('T', ' '))
			.run();
		const arch = await contact('arch', { archived: true });
		await hist(arch, null, stage.lead, 10);
		await hist(arch, stage.lead, stage.won, 2);

		const w = await winRate(db, NOW);
		// #888: a closed deal is history, so the archived contact's win (8 days to close) counts.
		expect(w).toEqual({ days: 90, won: 4, lost: 1, rate: 80, avg_days_to_close: 14.3 });
		// A shorter window only sees the newer closes.
		expect(await winRate(db, NOW, 7)).toMatchObject({ won: 2, lost: 1, rate: 67, avg_days_to_close: 18.5 });
	});
});

describe('final outcomes (win rate and recently closed)', () => {
	it('counts each deal once by its final outcome', async () => {
		await seedFinalOutcomes();
		const w = await winRate(db, NOW);
		expect(w).toMatchObject({ won: 2, lost: 1, rate: 67 });
		// A: latest add 40d before its counted win 10d ago = 30 days; C: 30 → 20 = 10 days.
		expect(w.avg_days_to_close).toBe(20);
	});

	it('recentlyClosed: one row per deal, in its final kind, newest first', async () => {
		const { a, b, c, won2 } = await seedFinalOutcomes();
		const r = await recentlyClosed(db, NOW);
		expect(r.won.map((x) => [x.contact_id, x.at])).toEqual([
			[a, at(10)],
			[c, at(20)]
		]);
		expect(r.won.find((x) => x.contact_id === c)?.stage_name).toBe('Won');
		expect(r.lost.map((x) => [x.contact_id, x.at])).toEqual([[b, at(5)]]);
		// The single ranked query returns the same rows as the old per-kind queries did.
		expect(r.won.map((x) => x.stage_name)).toEqual(['Won', 'Won']);
		expect(r.lost.map((x) => x.stage_name)).toEqual(['Lost']);
		expect((await recentlyClosed(db, NOW, 1)).won.map((x) => x.contact_id)).toEqual([a]);
		void won2;
	});

	it('re-added to Lead and still open: the earlier win stands, the open deal is not counted', async () => {
		const a = await contact('a');
		await hist(a, null, stage.lead, 30);
		await hist(a, stage.lead, stage.won, 20);
		await hist(a, stage.won, null, 15);
		await hist(a, null, stage.lead, 10);
		expect(await winRate(db, NOW)).toMatchObject({ won: 1, lost: 0, rate: 100, avg_days_to_close: 10 });
		const r = await recentlyClosed(db, NOW);
		expect(r.won.map((x) => [x.contact_id, x.at])).toEqual([[a, at(20)]]);
		expect(r.lost).toEqual([]);
	});

	it('re-added and moved Lead to Proposal: the earlier win stands', async () => {
		const a = await contact('a');
		await hist(a, null, stage.lead, 30);
		await hist(a, stage.lead, stage.won, 20);
		await hist(a, stage.won, null, 15);
		await hist(a, null, stage.lead, 10);
		await hist(a, stage.lead, stage.proposal, 5);
		expect(await winRate(db, NOW)).toMatchObject({ won: 1, lost: 0 });
		expect((await recentlyClosed(db, NOW)).won.map((x) => x.contact_id)).toEqual([a]);
	});

	it('won, removed, re-added, then lost: two deals, one win and one loss', async () => {
		const a = await contact('a');
		await card(a, stage.lost, 50);
		await hist(a, null, stage.lead, 30);
		await hist(a, stage.lead, stage.won, 20); // 10 days
		await hist(a, stage.won, null, 15);
		await hist(a, null, stage.lead, 10);
		await hist(a, stage.lead, stage.lost, 4);
		expect(await winRate(db, NOW)).toEqual({ days: 90, won: 1, lost: 1, rate: 50, avg_days_to_close: 10 });
		const r = await recentlyClosed(db, NOW);
		expect(r.won.map((x) => [x.contact_id, x.at])).toEqual([[a, at(20)]]);
		expect(r.lost.map((x) => [x.contact_id, x.at])).toEqual([[a, at(4)]]);
		// Only the current deal (the loss) shows the card's value; the past win's was never kept.
		expect(r.won[0]).toMatchObject({ value: null, value_known: false });
		expect(r.lost[0]).toMatchObject({ value: 50, value_known: true });
	});

	it("a repeat customer's past win shows no value", async () => {
		const a = await contact('a');
		await card(a, stage.won, 900);
		await hist(a, null, stage.lead, 30);
		await hist(a, stage.lead, stage.won, 20);
		await hist(a, stage.won, null, 15);
		await hist(a, null, stage.lead, 10);
		await hist(a, stage.lead, stage.won, 2);
		const r = await recentlyClosed(db, NOW);
		expect(r.won.map((x) => [x.at, x.value, x.value_known])).toEqual([
			[at(2), 900, true],
			[at(20), null, false]
		]);
		expect(dashPage).toContain("'value not recorded'");
	});

	it('a close whose card is gone shows no value', async () => {
		const a = await contact('a');
		await hist(a, null, stage.lead, 30);
		await hist(a, stage.lead, stage.won, 20);
		await hist(a, stage.won, null, 15);
		expect((await recentlyClosed(db, NOW)).won.map((x) => [x.value, x.value_known])).toEqual([[null, false]]);
	});

	it('a stage-deletion row after a win does not undo it', async () => {
		const a = await contact('a');
		await hist(a, null, stage.lead, 30);
		await hist(a, stage.lead, stage.won, 20);
		await hist(a, stage.lead, stage.lead, 5, 0, 'system'); // from = to, an open stage
		expect(await winRate(db, NOW)).toMatchObject({ won: 1, lost: 0, rate: 100 });
	});

	it('a future-dated close is ignored', async () => {
		const a = await contact('a');
		await hist(a, null, stage.lead, 30);
		await hist(a, stage.lead, stage.won, 20);
		const b = await contact('b');
		await hist(b, null, stage.lead, 30);
		await hist(b, stage.lead, stage.won, -1); // tomorrow
		const c = await contact('c');
		await hist(c, null, stage.lead, 30);
		await hist(c, stage.lead, stage.won, 10);
		await hist(c, stage.won, stage.lost, -1); // a future move does not undo the win either
		expect(await winRate(db, NOW)).toMatchObject({ won: 2, lost: 0 });
		expect((await recentlyClosed(db, NOW)).won.map((x) => x.contact_id)).toEqual([c, a]);
	});

	it('a repeat customer appears once per closed deal', async () => {
		const a = await contact('a');
		await hist(a, null, stage.lead, 30);
		await hist(a, stage.lead, stage.won, 20);
		await hist(a, stage.won, null, 15);
		await hist(a, null, stage.lead, 10);
		await hist(a, stage.lead, stage.won, 2);
		expect(await winRate(db, NOW)).toMatchObject({ won: 2, lost: 0, avg_days_to_close: 9 });
		expect((await recentlyClosed(db, NOW)).won.map((x) => [x.contact_id, x.at])).toEqual([
			[a, at(2)],
			[a, at(20)]
		]);
	});

	it('a removal does not undo a close', async () => {
		const a = await contact('a');
		await hist(a, null, stage.lead, 20);
		await hist(a, stage.lead, stage.won, 10);
		await hist(a, stage.won, null, 5);
		expect(await winRate(db, NOW)).toMatchObject({ won: 1, lost: 0, avg_days_to_close: 10 });
	});

	it('a win straight from an add is left out of the average days, not counted as 0', async () => {
		const a = await contact('a');
		await hist(a, null, stage.lead, 12);
		await hist(a, stage.lead, stage.won, 2); // 10 days
		const b = await contact('b');
		await hist(b, null, stage.lead, 300); // an older stint: must not be used
		await hist(b, stage.lead, null, 200);
		await hist(b, null, stage.won, 1); // added straight into Won
		const w = await winRate(db, NOW);
		expect(w).toMatchObject({ won: 2, lost: 0, rate: 100, avg_days_to_close: 10 });
	});
});

describe('stageConversion', () => {
	it('a stage deletion row (from = to) is not an entry nor a move on', async () => {
		const a = await contact('a');
		await hist(a, null, stage.lead, 200); // before the window
		await hist(a, stage.qualified, stage.qualified, 10, 0, 'system');
		await hist(a, stage.proposal, stage.proposal, 5, 0, 'system');
		const rows = await stageConversion(db, NOW);
		expect(rows.map((r) => [r.name, r.entered, r.moved_on])).toEqual([
			['Lead', 0, 0],
			['Qualified', 0, 0],
			['Proposal', 0, 0]
		]);
	});

	it('entered Lead, removed, re-added straight into Proposal: not moved on from Lead', async () => {
		const a = await contact('a');
		await hist(a, null, stage.lead, 20);
		await hist(a, stage.lead, null, 15);
		await hist(a, null, stage.proposal, 10);
		const rows = await stageConversion(db, NOW);
		expect(rows.find((r) => r.name === 'Lead')).toMatchObject({ entered: 1, moved_on: 0, rate: 0 });
		expect(rows.find((r) => r.name === 'Proposal')).toMatchObject({ entered: 1, moved_on: 0 });
	});

	it('window edge: a move exactly at the start counts, a second earlier does not', async () => {
		const a = await contact('a');
		await hist(a, null, stage.qualified, 90);
		const b = await contact('b');
		await hist(b, null, stage.proposal, 90, 1);
		const rows = await stageConversion(db, NOW);
		expect(rows.find((r) => r.name === 'Qualified')?.entered).toBe(1);
		expect(rows.find((r) => r.name === 'Proposal')?.entered).toBe(0);
	});

	it('per open stage: entered in the window and moved further (skipped stages count, lost does not)', async () => {
		const ann = await contact('ann');
		await hist(ann, null, stage.lead, 20);
		await hist(ann, stage.lead, stage.proposal, 15); // skips Qualified
		await hist(ann, stage.proposal, stage.won, 10);
		const bob = await contact('bob');
		await hist(bob, null, stage.lead, 40);
		await hist(bob, stage.lead, stage.lost, 5);
		const arch = await contact('arch', { archived: true });
		await hist(arch, null, stage.lead, 5);
		await hist(arch, stage.lead, stage.qualified, 4);
		const old = await contact('old');
		await hist(old, null, stage.lead, 100); // before the window
		await hist(old, stage.lead, stage.qualified, 95);

		const rows = await stageConversion(db, NOW);
		expect(rows.map((r) => [r.name, r.entered, r.moved_on, r.rate])).toEqual([
			// #888: a contact archived later stays in these figures (arch: Lead, then Qualified).
			['Lead', 3, 2, 67],
			['Qualified', 1, 0, 0],
			['Proposal', 1, 1, 100]
		]);
	});
});

describe('hotNotOnBoard', () => {
	it('reuses the Contacts Overview definition: hot, no card, active; top by score', async () => {
		expect(HOT_NO_PIPELINE_EXTRA).toEqual({ tier: 'hot', pipeline: 'none' });
		const before = (await hotNotOnBoard(db, NOW)).count;
		const h1 = await contact('h1', { tier: 'hot', score: 80 });
		const h2 = await contact('h2', { tier: 'hot', score: 90 });
		const onBoard = await contact('h3', { tier: 'hot', score: 99 });
		await card(onBoard, stage.lead);
		await contact('h4', { tier: 'hot', score: 95, archived: true });
		await contact('w', { tier: 'warm', score: 50 });
		const h = await hotNotOnBoard(db, NOW);
		expect(h.count).toBe(before + 2);
		expect(h.top.filter((c) => c.contact_id === h1 || c.contact_id === h2).map((c) => c.contact_id)).toEqual([h2, h1]);
		expect(h.top.find((c) => c.contact_id === h2)).toMatchObject({ tier: 'hot', score: 90 });
		expect(h.stage).toEqual({ id: stage.lead, name: 'Lead' });
		expect(h.href).toContain('tier=hot');
		expect(h.href).toContain('pipeline=none');
	});
});

describe('repliesOnOpenDeals', () => {
	it('open deals awaiting our reply, by value then the longest wait', async () => {
		const a = await contact('a');
		await card(a, stage.lead, 100);
		await reply(a, 3);
		const b = await contact('b');
		await card(b, stage.proposal, 500);
		await reply(b, 1);
		const c = await contact('c');
		await card(c, stage.lead, 100);
		await reply(c, 6);
		const won = await contact('won');
		await card(won, stage.won, 900);
		await reply(won, 2);
		const noCard = await contact('nocard');
		await reply(noCard, 2);
		const arch = await contact('arch', { archived: true });
		await card(arch, stage.lead, 1000);
		await reply(arch, 2);

		const r = await repliesOnOpenDeals(db, NOW);
		expect(r.count).toBe(3);
		expect(r.top.map((x) => x.contact_id)).toEqual([b, c, a]);
		expect(r.top[1]).toMatchObject({ value: 100, stage_name: 'Lead', days: 6 });
		expect(r.top[1].conv_key).toMatch(new RegExp(`^c${c}-`));
	});
});

describe('newDeals', () => {
	it('window edges: exactly 7 / 14 days ago counts, a second earlier does not', async () => {
		const a = await contact('a');
		await hist(a, null, stage.lead, 7); // start of the current week
		const b = await contact('b');
		await hist(b, null, stage.lead, 7, 1); // a second before it: previous week
		const c = await contact('c');
		await hist(c, null, stage.lead, 14); // start of the previous week
		const d = await contact('d');
		await hist(d, null, stage.lead, 14, 1); // a second before it: neither
		expect(await newDeals(db, NOW)).toEqual({ days: 7, current: { count: 1, value: 0 }, previous: { count: 2, value: 0 } });
	});

	it('a contact re-added across both periods counts once in each', async () => {
		const a = await contact('a');
		await hist(a, null, stage.lead, 10);
		await hist(a, stage.lead, null, 9);
		await hist(a, null, stage.qualified, 3);
		await hist(a, stage.qualified, null, 2);
		await hist(a, null, stage.lead, 1);
		await card(a, stage.lead, 70);
		expect(await newDeals(db, NOW)).toEqual({ days: 7, current: { count: 1, value: 70 }, previous: { count: 1, value: 70 } });
	});

	it('adds in the last 7 days vs the 7 before, with the current card value', async () => {
		const a = await contact('a');
		await hist(a, null, stage.lead, 1);
		await card(a, stage.lead, 100);
		const b = await contact('b');
		await hist(b, null, stage.lead, 6);
		await card(b, stage.lead, 50);
		const c = await contact('c');
		await hist(c, null, stage.lead, 8);
		await card(c, stage.lead, 30);
		const d = await contact('d'); // added, then removed: counted, no value
		await hist(d, null, stage.lead, 13);
		await hist(d, stage.lead, null, 12);
		const e = await contact('e'); // too old
		await hist(e, null, stage.lead, 15);
		const f = await contact('f', { archived: true });
		await hist(f, null, stage.lead, 2);
		const g = await contact('g'); // a move, not an add
		await hist(g, stage.lead, stage.proposal, 2);
		expect(await newDeals(db, NOW)).toEqual({ days: 7, current: { count: 2, value: 150 }, previous: { count: 2, value: 30 } });
	});
});

describe('recentlyClosed', () => {
	it('the last wins and losses, newest first, archived contacts included (#888), nothing after now', async () => {
		const a = await contact('a');
		await card(a, stage.won, 700);
		await hist(a, null, stage.lead, 5);
		await hist(a, stage.lead, stage.won, 3);
		const b = await contact('b');
		await card(b, stage.won, 200);
		await hist(b, null, stage.lead, 5);
		await hist(b, stage.lead, stage.won, 1);
		const c = await contact('c');
		await card(c, stage.lost, 40);
		await hist(c, null, stage.lead, 5);
		await hist(c, stage.lead, stage.lost, 2);
		const arch = await contact('arch', { archived: true });
		await hist(arch, stage.lead, stage.won, 1);
		const later = await contact('later');
		await hist(later, stage.lead, stage.won, -1);
		const r = await recentlyClosed(db, NOW);
		// arch ties b on time but was recorded later; it has no card, so no value.
		expect(r.won.map((x) => [x.contact_id, x.value])).toEqual([
			[arch, null],
			[b, 200],
			[a, 700]
		]);
		expect(r.lost.map((x) => [x.contact_id, x.stage_name])).toEqual([[c, 'Lost']]);
	});
});

describe('Dashboard', () => {
	function ev(workspaceMode?: string) {
		const url = new URL('https://app.test/');
		return {
			request: new Request(url),
			platform: { env },
			url,
			params: {},
			locals: { user: { id: 1, github_login: 'jdoe', name: null, avatar_url: null, role: 'member', tourSeen: true, navLayout: 'top', workspaceMode } },
			cookies: { get: () => undefined, set: () => {} },
			depends: () => {}
		} as any;
	}

	it('loads the insights in Sales mode only', async () => {
		const a = await contact('a');
		await hist(a, null, stage.lead, 2);
		await hist(a, stage.lead, stage.won, 1);
		for (const mode of [undefined, 'crm']) {
			const d = (await dashboardLoad(ev(mode))) as { insights: unknown };
			expect(d.insights).toBeNull();
		}
		// The load reads its own clock (`new Date()`); pin it to the NOW the history was seeded
		// against, so the 90-day window is the same one. Only Date is faked, restored after.
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(NOW);
		try {
			const s = (await dashboardLoad(ev('sales'))) as { insights: { winRate: { won: number }; newDeals: { current: { count: number } } } | null };
			expect(s.insights?.winRate.won).toBe(1);
			expect(s.insights?.newDeals.current.count).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it('Sales mode threads the conversations once for the awaiting tile and Replies on open deals', async () => {
		const marker = 'conversation_hidden_sends'; // only listedThreads' sends query reads it
		let n = 0;
		const counted = new Proxy(db, {
			get(t, k) {
				if (k === 'prepare') {
					return (sql: string) => {
						if (sql.includes(marker)) n++;
						return t.prepare(sql);
					};
				}
				const v = Reflect.get(t, k);
				return typeof v === 'function' ? v.bind(t) : v;
			}
		});
		const countedEnv = new Proxy(env as object, { get: (t, k) => (k === 'DB' ? counted : Reflect.get(t, k)) });
		const evWith = (mode?: string) => ({ ...ev(mode), platform: { env: countedEnv } });
		const a = await contact('a');
		await card(a, stage.lead, 100);
		await reply(a, 2);
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(NOW);
		try {
			n = 0;
			await dashboardLoad(evWith('email'));
			const emailReads = n;
			n = 0;
			const s = (await dashboardLoad(evWith('sales'))) as { tiles: { awaiting_reply: number }; insights: { replies: { count: number } } };
			expect(n).toBe(emailReads);
			expect(n).toBe(1);
			expect(s.insights.replies.count).toBe(1);
			expect(s.tiles.awaiting_reply).toBeGreaterThanOrEqual(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it('Add to pipeline on a contact already on the board changes nothing', async () => {
		const a = await contact('a', { tier: 'hot', score: 90 });
		await card(a, stage.proposal, 300);
		const before = await db.prepare('SELECT COUNT(*) AS n FROM pipeline_history WHERE contact_id = ?').bind(a).first<{ n: number }>();
		const fd = new FormData();
		fd.set('contact_id', String(a));
		fd.set('stage_id', String(stage.lead));
		fd.set('only_new', '1');
		const url = new URL('https://app.test/pipeline?/add');
		const res = await pipelineActions.add!({
			request: new Request(url, { method: 'POST', body: fd }),
			platform: { env },
			url,
			params: {},
			locals: { user: { id: 1, github_login: 'jdoe', name: null, avatar_url: null, role: 'member', tourSeen: true, navLayout: 'top' } },
			cookies: { get: () => undefined, set: () => {} }
		} as any);
		expect(res).toEqual({ pipelineOk: 'Already on the board.', pipelineAlready: true });
		const row = await db.prepare('SELECT stage_id, value FROM pipeline_cards WHERE contact_id = ?').bind(a).first<{ stage_id: number; value: number }>();
		expect(row).toEqual({ stage_id: stage.proposal, value: 300 });
		const after = await db.prepare('SELECT COUNT(*) AS n FROM pipeline_history WHERE contact_id = ?').bind(a).first<{ n: number }>();
		expect(after?.n).toBe(before?.n);
		expect(dashPage).toContain('name="only_new" value="1"');
	});

	it('without only_new the shared add still moves an existing card (other callers unchanged)', async () => {
		const a = await contact('a');
		await card(a, stage.proposal, 300);
		const fd = new FormData();
		fd.set('contact_id', String(a));
		fd.set('stage_id', String(stage.lead));
		const url = new URL('https://app.test/pipeline?/add');
		const res = await pipelineActions.add!({
			request: new Request(url, { method: 'POST', body: fd }),
			platform: { env },
			url,
			params: {},
			locals: { user: { id: 1, github_login: 'jdoe', name: null, avatar_url: null, role: 'member', tourSeen: true, navLayout: 'top' } },
			cookies: { get: () => undefined, set: () => {} }
		} as any);
		expect(res).toEqual({ pipelineOk: 'Already in the pipeline — moved.' });
		const row = await db.prepare('SELECT stage_id FROM pipeline_cards WHERE contact_id = ?').bind(a).first<{ stage_id: number }>();
		expect(row?.stage_id).toBe(stage.lead);
	});

	it('the six cards sit after Deals needing attention in Sales only, one snippet each', () => {
		const keys = ['win_rate', 'stage_conversion', 'hot_not_on_board', 'replies_open_deals', 'new_deals', 'recently_closed'];
		const sales = dashboardSections(MODE_CONFIG.sales.dashboard.layout);
		const i = sales.indexOf('deals_attention');
		expect(sales.slice(i + 1, i + 7)).toEqual(keys);
		for (const mode of ['email', 'crm'] as const) {
			for (const k of keys) expect(dashboardSections(MODE_CONFIG[mode].dashboard.layout)).not.toContain(k);
		}
		for (const name of ['winRateCard', 'stageConversionCard', 'hotNotOnBoardCard', 'repliesOpenDealsCard', 'newDealsCard', 'recentlyClosedCard']) {
			expect(dashPage).toContain(`{#snippet ${name}()}`);
		}
		expect(dashPage).toContain('action="/pipeline?/add"');
		expect(dashPage).not.toContain('{@html');
	});
});

describe('last contact', () => {
	it('picks the newest source and words it', async () => {
		const x = await contact('x');
		await sent(x, 5);
		await reply(x, 2);
		const y = await contact('y');
		await reply(y, 3);
		await gmail(y, 'out', 1);
		const z = await contact('z');
		await sent(z, 21);
		const g = await contact('g');
		await sent(g, 9);
		await gmail(g, 'in', 4);
		const none = await contact('none');
		const m = await lastContacts(db, [x, y, z, g, none]);
		const text = (id: number) => lastContactText(m.get(id)?.at, m.get(id)?.dir, NOW);
		expect(text(x)).toBe('Replied 2d ago');
		expect(text(y)).toBe('Emailed 1d ago');
		expect(text(z)).toBe('No contact in 21d');
		expect(text(g)).toBe('Replied 4d ago');
		expect(text(none)).toBe('No contact yet');
		expect(m.has(none)).toBe(false);
	});

	it('system mail (account emails) is not contact', async () => {
		const x = await contact('x');
		await sent(x, 10);
		const cp = await db
			.prepare(`INSERT INTO campaigns (subject, body_md, body_html, from_email, status, sent_at, system_kind) VALUES (?, 'm', 'h', 'me@ourco.example', 'sent', ?, 'account') RETURNING id`)
			.bind(`${PREFIX}reset ${x}`, at(1))
			.first<{ id: number }>();
		await db
			.prepare(`INSERT INTO recipients (campaign_id, contact_id, email, message_id, status) VALUES (?, ?, 'them@x.example', ?, 'accepted')`)
			.bind(cp!.id, x, `${PREFIX}sys-${x}`)
			.run();
		const m = await lastContacts(db, [x]);
		expect(m.get(x)).toEqual({ at: at(10), dir: 'out' });
	});

	it('the pipeline load returns its clock for the last-contact line', async () => {
		const x = await contact('x');
		await card(x, stage.lead, 10);
		await reply(x, 3);
		const url = new URL('https://app.test/pipeline');
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(NOW);
		try {
			const d = (await pipelineLoad({
				request: new Request(url),
				platform: { env },
				url,
				params: {},
				locals: {},
				cookies: { get: () => undefined, set: () => {} },
				depends: () => {}
			} as any)) as { now: string; board: { stages: { cards: { contact_id: number; last_contact_at: string | null; last_contact_dir: 'in' | 'out' | null }[] }[] } };
			expect(d.now).toBe(NOW.toISOString());
			// The card's line, worded against the load's clock, is fixed by the server's data alone.
			const k = d.board.stages.flatMap((s) => s.cards).find((c) => c.contact_id === x)!;
			expect(lastContactText(k.last_contact_at, k.last_contact_dir, new Date(d.now))).toBe('Replied 3d ago');
		} finally {
			vi.useRealTimers();
		}
		expect(pipelinePage).toContain('new Date(data.now)');
	});

	it('the 14-day wording', () => {
		expect(NO_CONTACT_DAYS).toBe(14);
		expect(lastContactText(at(14), 'out', NOW)).toBe('Emailed 14d ago');
		expect(lastContactText(at(15), 'in', NOW)).toBe('No contact in 15d');
		expect(lastContactText(at(0), 'in', NOW)).toBe('Replied today');
	});

	it('boardData carries tier and last contact per card', async () => {
		const x = await contact('x', { tier: 'warm', score: 40 });
		await card(x, stage.lead, 10);
		await reply(x, 2);
		const board = await boardData(db);
		const c = board.stages.flatMap((s) => s.cards).find((k) => k.contact_id === x)!;
		expect(c.tier).toBe('warm');
		expect(c.last_contact_at).toBe(at(2));
		expect(c.last_contact_dir).toBe('in');
		expect(pipelinePage).toContain('<TierBadge');
		expect(pipelinePage).toContain('lastContactText(');
	});
});

describe('quick filters', () => {
	function ev(search: string) {
		const url = new URL(`https://app.test/pipeline${search}`);
		return {
			request: new Request(url),
			platform: { env },
			url,
			params: {},
			locals: { user: { id: 1, github_login: 'jdoe', name: null, avatar_url: null, role: 'member', tourSeen: true, navLayout: 'top' } },
			cookies: { get: () => undefined, set: () => {} },
			depends: () => {}
		} as any;
	}
	async function names(search: string): Promise<string[]> {
		const d = (await pipelineLoad(ev(search))) as { board: { stages: { cards: { name: string }[] }[] } };
		return d.board.stages.flatMap((s) => s.cards.map((c) => c.name)).sort();
	}

	it('parses the chips', () => {
		expect(parseQuick('mine')).toBe('mine');
		expect(parseQuick('bogus')).toBe('all');
		expect(parseQuick(null)).toBe('all');
		expect(parseOver('1,000')).toBe(1000);
		expect(parseOver('-5')).toBeNull();
		expect(parseOver('abc')).toBeNull();
	});

	it('combine with owner and search', async () => {
		await card(await contact('Pat'), stage.lead, 2000, 1);
		await card(await contact('Sam'), stage.lead, 500, 1);
		await card(await contact('Lee'), stage.proposal, 5000, null);
		await card(await contact('Kim'), stage.proposal, null, null);
		expect(await names('')).toEqual(['Kim', 'Lee', 'Pat', 'Sam']);
		expect(await names('?quick=mine')).toEqual(['Pat', 'Sam']);
		expect(await names('?quick=mine&over=1000')).toEqual(['Pat', 'Sam']); // over only counts with quick=over
		expect(await names('?quick=over&over=1000')).toEqual(['Lee', 'Pat']);
		expect(await names('?quick=over&over=1000&q=Pat')).toEqual(['Pat']);
		expect(await names('?quick=over&over=1000&owner=none')).toEqual(['Lee']);
		expect(await names('?quick=mine&owner=none')).toEqual([]);
		expect(await names('?quick=mine&q=Sam')).toEqual(['Sam']);
		const d = (await pipelineLoad(ev('?quick=over&over=1000'))) as { filter: { quick: string; over: string } };
		expect(d.filter).toMatchObject({ quick: 'over', over: '1000' });
		const mineOver = (await pipelineLoad(ev('?quick=mine&over=1000'))) as { filter: { quick: string; over: string } };
		expect(mineOver.filter).toMatchObject({ quick: 'mine', over: '' });
	});

	it('an amount that is not a whole number filters nothing and leaves All on', async () => {
		await card(await contact('Pat'), stage.lead, 2000, 1);
		await card(await contact('Kim'), stage.proposal, null, null);
		for (const bad of ['abc', '1000.5']) {
			expect(await names(`?quick=over&over=${bad}`)).toEqual(['Kim', 'Pat']);
			const d = (await pipelineLoad(ev(`?quick=over&over=${bad}`))) as { filter: { quick: string; over: string } };
			expect(d.filter).toMatchObject({ quick: 'all', over: '' });
		}
	});

	it('Mine with nobody signed in filters nothing and leaves All on', async () => {
		await card(await contact('Pat'), stage.lead, 2000, 1);
		await card(await contact('Kim'), stage.proposal, null, null);
		const url = new URL('https://app.test/pipeline?quick=mine');
		const d = (await pipelineLoad({
			request: new Request(url),
			platform: { env },
			url,
			params: {},
			locals: {},
			cookies: { get: () => undefined, set: () => {} },
			depends: () => {}
		} as any)) as { me: number | null; filter: { quick: string }; board: { stages: { cards: { name: string }[] }[] } };
		expect(d.me).toBeNull();
		expect(d.filter.quick).toBe('all');
		expect(d.board.stages.flatMap((s) => s.cards.map((c) => c.name)).sort()).toEqual(['Kim', 'Pat']);
	});

	it('kept params get unique keys even when a name repeats', () => {
		const kept = keptQuickParams(new URLSearchParams('tag=a&quick=over&tag=b&over=5&q=x'));
		expect(kept).toEqual([
			{ key: '0:tag', name: 'tag', value: 'a' },
			{ key: '1:tag', name: 'tag', value: 'b' },
			{ key: '2:q', name: 'q', value: 'x' }
		]);
		expect(new Set(kept.map((p) => p.key)).size).toBe(kept.length);
	});

	it('the amount box value comes from the URL, so the All link clears it', () => {
		// The page sets the box to parseOver(url.searchParams.get('over')) on every navigation.
		const all = new URL('https://app.test/pipeline?q=Pat'); // the All chip drops quick and over
		expect(parseOver(all.searchParams.get('over'))).toBeNull();
		expect(parseOver(new URL('https://app.test/pipeline?quick=over&over=2500').searchParams.get('over'))).toBe(2500);
		expect(pipelinePage).toContain("parseOver(page.url.searchParams.get('over'))");
	});

	it('a non-whole amount gets the "Whole amounts only" hint and still filters nothing', async () => {
		await card(await contact('Pat'), stage.lead, 2000, 1);
		for (const [q, invalid] of [['?quick=over&over=1000.5', true], ['?quick=over&over=abc', true], ['?quick=over&over=1000', false], ['', false]] as const) {
			const d = (await pipelineLoad(ev(q))) as { filter: { overInvalid: boolean } };
			expect(d.filter.overInvalid).toBe(invalid);
		}
		expect(await names('?quick=over&over=1000.5')).toEqual(['Pat']);
		expect(pipelinePage).toContain('Whole amounts only');
	});

	it('the stage delete confirmation warns for won and lost stages only', () => {
		expect(stageDeleteConfirm('Lead', 'open')).toBe('Delete the “Lead” stage?');
		expect(stageDeleteConfirm('Won', 'won')).toContain('an open stage drops them from Win rate, a lost stage turns them into losses');
		expect(stageDeleteConfirm('Lost', 'lost')).toContain('a won stage turns them into wins');
	});
});
