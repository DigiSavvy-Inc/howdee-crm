// #788 (sales pipeline 1/4): deal fields on a card (expected close, next step + due, lost reason),
// stage probability + stale limit, weighted value, the one stalled rule, the attention ranking,
// the stalled_deal suggestion rule, the Data API, the assistant tools and permissions.
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { env } from 'cloudflare:test';
import migration0142 from '../migrations/0142_pipeline_deal_fields.sql?raw';
import {
	addToPipeline,
	boardData,
	cardFor,
	createStage,
	deleteStage,
	DUE_NEEDS_STEP_ERROR,
	LOST_REASON_STAGE_ERROR,
	listStages,
	moveCard,
	PROBABILITY_ERROR,
	STALE_DAYS_ERROR,
	updateCard,
	updateStage,
	type Actor
} from '../src/lib/server/pipeline';
import {
	dealsNeedingAttention,
	loadPipelineSummary,
	stalledCardSql,
	stalledDealCount
} from '../src/lib/server/pipeline-dashboard';
import { effectiveProbability, isCalendarDate, lostReasonText, STALLED_DAYS } from '../src/lib/pipeline';
import { evidenceHash, stalledDeal, type RuleContext } from '../src/lib/server/suggestions/rules';
import { collectBriefSources } from '../src/lib/server/account-brief-sources';
import { defaultSuggestionsConfig } from '../src/lib/suggestions';
import { actions as boardActions } from '../src/routes/pipeline/+page.server';
import { actions as stageActions } from '../src/routes/pipeline/stages/+page.server';
import { actions as contactActions } from '../src/routes/contacts/[id]/+page.server';
import { generateApiKey } from '../src/lib/server/api-keys';
import { GET as getContactPipeline, POST as postContactPipeline } from '../src/routes/api/v1/contacts/[id]/pipeline/+server';
import { GET as getStagesApi } from '../src/routes/api/v1/pipeline/stages/+server';
import { TOOLS, runTool } from '../src/lib/server/ai/tools';
import type { ToolContext } from '../src/lib/server/ai/tools/types';
import { createThread } from '../src/lib/server/ai/threads';

const db = (env as any).DB as D1Database;
const PREFIX = 'deal788-';
// One fixed clock for every test.
const NOW = new Date('2026-06-15T12:00:00Z');
const DAY = 86_400_000;
const user: Actor = { kind: 'user', id: 1 };
const automation: Actor = { kind: 'automation', id: 999 };

function sqlTime(ms: number): string {
	return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

const SIX = `INSERT INTO pipeline_stages (name, color, position, kind, probability) VALUES
 ('Lead','muted',0,'open',10),('Qualified','viz-3',1,'open',25),('Proposal','viz-2',2,'open',50),
 ('Negotiation','viz-1',3,'open',75),('Won','success',4,'won',NULL),('Lost','danger',5,'lost',NULL)`;

async function clearAll() {
	await db.batch([
		db.prepare('DELETE FROM pipeline_history'),
		db.prepare('DELETE FROM pipeline_cards'),
		db.prepare('DELETE FROM pipeline_stages'),
		db.prepare('DELETE FROM api_keys WHERE label = ?').bind(`${PREFIX}key`),
		db.prepare('DELETE FROM contacts WHERE email LIKE ?').bind(`${PREFIX}%`),
		db.prepare('DELETE FROM companies WHERE name LIKE ?').bind(`${PREFIX}%`),
		db.prepare('DELETE FROM users WHERE github_login LIKE ?').bind(`${PREFIX}%`)
	]);
}
beforeEach(async () => {
	await clearAll();
	await db.prepare(SIX).run();
});
afterAll(async () => {
	await clearAll();
	await db.prepare(SIX).run();
});

async function contact(name: string): Promise<number> {
	const row = await db
		.prepare('INSERT INTO contacts (email, name) VALUES (?, ?) RETURNING id')
		.bind(`${PREFIX}${name}@deals.example`, name)
		.first<{ id: number }>();
	return row!.id;
}
async function stageId(name: string): Promise<number> {
	return (await listStages(db)).find((s) => s.name === name)!.id;
}
async function card(contactId: number) {
	return db
		.prepare('SELECT stage_id, value, expected_close_on, next_step, next_step_due_on, lost_reason FROM pipeline_cards WHERE contact_id = ?')
		.bind(contactId)
		.first<Record<string, unknown>>();
}
async function lastNote(contactId: number): Promise<string | null> {
	const r = await db
		.prepare('SELECT note FROM pipeline_history WHERE contact_id = ? ORDER BY id DESC LIMIT 1')
		.bind(contactId)
		.first<{ note: string | null }>();
	return r?.note ?? null;
}
/** A card placed directly, `ageMs` in its stage before NOW. */
async function deal(name: string, stage: number, value: number | null, ageMs: number): Promise<number> {
	const id = await contact(name);
	await db
		.prepare('INSERT INTO pipeline_cards (contact_id, stage_id, value, entered_stage_at) VALUES (?, ?, ?, ?)')
		.bind(id, stage, value, sqlTime(NOW.getTime() - ageMs))
		.run();
	return id;
}

describe('migration 0142', () => {
	it('adds the columns and the two indexes', async () => {
		const cols = async (t: string) =>
			(await db.prepare(`SELECT name FROM pragma_table_info('${t}')`).all<{ name: string }>()).results.map((r) => r.name);
		expect(await cols('pipeline_cards')).toEqual(expect.arrayContaining(['expected_close_on', 'next_step', 'next_step_due_on', 'lost_reason']));
		expect(await cols('pipeline_stages')).toEqual(expect.arrayContaining(['probability', 'stale_days']));
		const idx = (await db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'pipeline_cards'`).all<{ name: string }>()).results.map((r) => r.name);
		expect(idx).toEqual(expect.arrayContaining(['idx_pipeline_cards_close', 'idx_pipeline_cards_next_due']));
	});

	it('backfills only open stages named exactly Lead / Qualified / Proposal / Negotiation, any case', async () => {
		const update = migration0142.match(/UPDATE pipeline_stages[\s\S]*?;/)![0];
		await db.prepare('DELETE FROM pipeline_stages').run();
		await db
			.prepare(
				`INSERT INTO pipeline_stages (name, position, kind) VALUES
				 ('LEAD',0,'open'),('qualified',1,'open'),('Proposal',2,'open'),('Negotiation',3,'open'),
				 ('Lead ',4,'open'),('Discovery',5,'open'),('Proposal',6,'won'),('Lead',7,'lost')`
			)
			.run();
		await db.prepare(update).run();
		const rows = (await db.prepare('SELECT name, kind, probability, stale_days FROM pipeline_stages ORDER BY position').all<any>()).results;
		expect(rows.map((r: any) => r.probability)).toEqual([10, 25, 50, 75, null, null, null, null]);
		expect(rows.every((r: any) => r.stale_days === null)).toBe(true);
	});
});

describe('helpers', () => {
	it('isCalendarDate, lostReasonText, effectiveProbability', () => {
		expect(isCalendarDate('2026-02-28')).toBe(true);
		expect(isCalendarDate('2028-02-29')).toBe(true);
		for (const bad of ['2026-02-29', '2026-02-30', '2026-13-01', '2026-1-5', '2026-06-15T00:00:00Z', '', 'soon']) {
			expect(isCalendarDate(bad)).toBe(false);
		}
		expect(lostReasonText('Price', ' too high ')).toBe('Price: too high');
		expect(lostReasonText('Price', '')).toBe('Price');
		expect(lostReasonText('', 'went quiet')).toBe('went quiet');
		expect(lostReasonText('Bogus', '')).toBeNull();
		expect(lostReasonText('', '  ')).toBeNull();
		expect(effectiveProbability('won', 5)).toBe(100);
		expect(effectiveProbability('lost', 90)).toBe(0);
		expect(effectiveProbability('open', null)).toBeNull();
		expect(effectiveProbability('open', 40)).toBe(40);
	});
});

describe('card fields', () => {
	it('validates dates as real calendar dates and text lengths', async () => {
		const a = await contact('ada');
		await addToPipeline(db, a, await stageId('Lead'), user);
		expect(await updateCard(db, a, { expected_close_on: '2026-02-30' })).toMatchObject({ ok: false, error: expect.stringMatching(/Expected close/) });
		expect(await updateCard(db, a, { next_step: 'x', next_step_due_on: '31/03/2026' })).toMatchObject({ ok: false, error: expect.stringMatching(/Next step due/) });
		expect(await updateCard(db, a, { next_step: 'x'.repeat(201) })).toMatchObject({ ok: false, error: expect.stringMatching(/200/) });
		expect(await updateCard(db, a, { next_step: 'x'.repeat(200), expected_close_on: '2026-07-31' })).toEqual({ ok: true });
		expect(await card(a)).toMatchObject({ next_step: 'x'.repeat(200), expected_close_on: '2026-07-31' });
		// Invalid input on add stores nothing.
		const b = await contact('bob');
		expect(await addToPipeline(db, b, await stageId('Lead'), user, { expected_close_on: '2026-04-31' })).toMatchObject({ ok: false });
		expect(await card(b)).toBeNull();
	});

	it('a due date needs a next step; clearing the step clears its due date', async () => {
		const a = await contact('ada');
		const lead = await stageId('Lead');
		expect(await addToPipeline(db, a, lead, user, { next_step_due_on: '2026-07-01' })).toEqual({ ok: false, error: DUE_NEEDS_STEP_ERROR });
		expect(await addToPipeline(db, a, lead, user, { next_step: 'Call', next_step_due_on: '2026-07-01' })).toMatchObject({ ok: true, created: true });
		expect(await card(a)).toMatchObject({ next_step: 'Call', next_step_due_on: '2026-07-01' });
		// Key-present: an edit that leaves the fields out keeps them.
		await updateCard(db, a, { value: 100 });
		expect(await card(a)).toMatchObject({ value: 100, next_step: 'Call', next_step_due_on: '2026-07-01' });
		// A due date alone is fine while the card has a step.
		expect(await updateCard(db, a, { next_step_due_on: '2026-07-02' })).toEqual({ ok: true });
		expect(await updateCard(db, a, { next_step: '' })).toEqual({ ok: true });
		expect(await card(a)).toMatchObject({ next_step: null, next_step_due_on: null });
		expect(await updateCard(db, a, { next_step_due_on: '2026-07-03' })).toEqual({ ok: false, error: DUE_NEEDS_STEP_ERROR });
	});

	it('an explicit empty next step clears the due date that came with it', async () => {
		const a = await contact('ada');
		await addToPipeline(db, a, await stageId('Lead'), user, { next_step: 'Call', next_step_due_on: '2026-07-01' });
		// Both fields given, the step cleared: the date goes too, whatever was sent.
		expect(await updateCard(db, a, { next_step: null, next_step_due_on: '2026-07-05' })).toEqual({ ok: true });
		expect(await card(a)).toMatchObject({ next_step: null, next_step_due_on: null });
		await updateCard(db, a, { next_step: 'Call', next_step_due_on: '2026-07-01' });
		expect(await updateCard(db, a, { next_step: '   ', next_step_due_on: '2026-07-05' })).toEqual({ ok: true });
		expect(await card(a)).toMatchObject({ next_step: null, next_step_due_on: null });
		// No step stored and none given: a due date is still refused.
		expect(await updateCard(db, a, { value: 5, next_step_due_on: '2026-07-05' })).toEqual({ ok: false, error: DUE_NEEDS_STEP_ERROR });
		expect((await card(a))!.value).toBeNull();
	});

	it('addToPipeline on an existing card refuses before the move: no history, card unmoved', async () => {
		const a = await contact('ada');
		const lead = await stageId('Lead');
		await addToPipeline(db, a, lead, user);
		const rows = async () => (await db.prepare('SELECT COUNT(*) AS n FROM pipeline_history WHERE contact_id = ?').bind(a).first<{ n: number }>())!.n;
		const before = await rows();
		expect(await addToPipeline(db, a, await stageId('Proposal'), user, { next_step_due_on: '2026-07-01' })).toEqual({ ok: false, error: DUE_NEEDS_STEP_ERROR });
		expect(await addToPipeline(db, a, await stageId('Proposal'), user, { lost_reason: 'Price' })).toEqual({ ok: false, error: LOST_REASON_STAGE_ERROR });
		expect(await addToPipeline(db, a, await stageId('Proposal'), user, { owner: 987654 })).toEqual({ ok: false, error: 'Owner not found.' });
		expect((await card(a))!.stage_id).toBe(lead);
		expect(await rows()).toBe(before);
		// With a step stored, a due date alone travels with the move.
		await updateCard(db, a, { next_step: 'Call' });
		expect(await addToPipeline(db, a, await stageId('Proposal'), user, { next_step_due_on: '2026-07-01' })).toMatchObject({ ok: true, created: false });
		expect(await card(a)).toMatchObject({ stage_id: await stageId('Proposal'), next_step: 'Call', next_step_due_on: '2026-07-01' });
	});

	it('lost reason: stored on a move into lost, appended to history, cleared on leaving lost', async () => {
		const a = await contact('ada');
		const lead = await stageId('Lead');
		const lost = await stageId('Lost');
		await addToPipeline(db, a, lead, user);
		expect(await updateCard(db, a, { lost_reason: 'Price' })).toEqual({ ok: false, error: LOST_REASON_STAGE_ERROR });

		expect(await moveCard(db, a, lost, user, { note: 'Spoke to them', lostReason: 'Price: too high' })).toMatchObject({ ok: true });
		expect((await card(a))!.lost_reason).toBe('Price: too high');
		expect(await lastNote(a)).toBe('Spoke to them\nLost reason: Price: too high');
		expect((await cardFor(db, a)).card!.lost_reason).toBe('Price: too high');

		await moveCard(db, a, lead, user);
		expect((await card(a))!.lost_reason).toBeNull();

		// The operator's note is kept exactly as given; only the reason line is added.
		await moveCard(db, a, lead, user);
		await moveCard(db, a, lost, user, { note: '  ', lostReason: null });
		expect(await lastNote(a)).toBe('  ');
		await moveCard(db, a, lead, user);
		await moveCard(db, a, lost, user, { note: ' as typed ', lostReason: 'Timing' });
		expect(await lastNote(a)).toBe(' as typed \nLost reason: Timing');
		await moveCard(db, a, lead, user);

		// An automation move into lost stores no reason.
		await moveCard(db, a, lost, automation);
		expect((await card(a))!.lost_reason).toBeNull();
		expect(await lastNote(a)).toBeNull();
		// Editable while lost; too long refused.
		expect(await updateCard(db, a, { lost_reason: 'Timing' })).toEqual({ ok: true });
		expect(await moveCard(db, a, lead, user, { lostReason: 'x'.repeat(201) })).toMatchObject({ ok: false });
	});

	it('deleting a lost stage clears the reason unless the cards land in another lost stage', async () => {
		const lost = await stageId('Lost');
		const lost2 = (await createStage(db, { name: 'Lost too', kind: 'lost' })) as { id: number };
		const a = await contact('ada');
		const b = await contact('bob');
		await addToPipeline(db, a, lost, user, { lost_reason: 'Price' });
		await addToPipeline(db, b, lost2.id, user, { lost_reason: 'Timing' });
		expect(await deleteStage(db, lost2.id, lost)).toMatchObject({ ok: true, moved: 1 });
		expect(await card(b)).toMatchObject({ stage_id: lost, lost_reason: 'Timing' });
		expect(await deleteStage(db, lost, await stageId('Lead'))).toMatchObject({ ok: true, moved: 2 });
		expect(await card(a)).toMatchObject({ stage_id: await stageId('Lead'), lost_reason: null });
		expect(await card(b)).toMatchObject({ stage_id: await stageId('Lead'), lost_reason: null });
	});

	it('turning a lost stage open or won clears its cards\' reasons', async () => {
		const lost = await stageId('Lost');
		const a = await contact('ada');
		await addToPipeline(db, a, lost, user, { lost_reason: 'Price' });
		expect(await updateStage(db, lost, { name: 'Lost' })).toEqual({ ok: true }); // still lost: kept
		expect((await card(a))!.lost_reason).toBe('Price');
		expect(await updateStage(db, lost, { kind: 'won' })).toEqual({ ok: true });
		expect((await card(a))!.lost_reason).toBeNull();
		await updateStage(db, lost, { kind: 'lost' });
		await updateCard(db, a, { lost_reason: 'Timing' });
		expect(await updateStage(db, lost, { kind: 'open' })).toEqual({ ok: true });
		expect((await card(a))!.lost_reason).toBeNull();
	});
});

describe('stages', () => {
	it('probability 0–100 and stale_days 1–365, validated; blank clears', async () => {
		const r = await createStage(db, { name: 'Discovery', probability: '15', stale_days: '14' });
		expect(r.ok).toBe(true);
		const id = (r as { id: number }).id;
		expect((await listStages(db)).find((s) => s.id === id)).toMatchObject({ probability: 15, stale_days: 14 });
		expect(await updateStage(db, id, { probability: 101 })).toEqual({ ok: false, error: PROBABILITY_ERROR });
		expect(await updateStage(db, id, { probability: '1.5' })).toEqual({ ok: false, error: PROBABILITY_ERROR });
		expect(await updateStage(db, id, { stale_days: 0 })).toEqual({ ok: false, error: STALE_DAYS_ERROR });
		expect(await updateStage(db, id, { stale_days: '366' })).toEqual({ ok: false, error: STALE_DAYS_ERROR });
		// Name-only update keeps them.
		await updateStage(db, id, { name: 'Discovery call' });
		expect((await listStages(db)).find((s) => s.id === id)).toMatchObject({ probability: 15, stale_days: 14 });
		await updateStage(db, id, { probability: '', stale_days: '' });
		expect((await listStages(db)).find((s) => s.id === id)).toMatchObject({ probability: null, stale_days: null });
	});
});

describe('weighted value', () => {
	it('rounds per card, won = 100 %, lost = 0 %, and counts what it left out', async () => {
		const lead = await stageId('Lead'); // 10 %
		const qual = await stageId('Qualified'); // 25 %
		const prop = await stageId('Proposal'); // 50 %
		const bare = (await createStage(db, { name: 'No odds' })) as { id: number };
		await updateStage(db, prop, { probability: 15 });
		await deal('a', qual, 333, DAY); // 83.25 → 83
		await deal('b', qual, 2, DAY); // 0.5 → 1
		await deal('c', prop, 10, DAY); // 1.5 → 2
		await deal('d', lead, null, DAY); // no value → excluded
		await deal('e', bare.id, 500, DAY); // no probability → excluded
		await deal('f', await stageId('Won'), 700, DAY); // won: not an open card
		await deal('g', await stageId('Lost'), 900, DAY);
		const s = await loadPipelineSummary(db, NOW);
		expect(s).toMatchObject({ open_count: 5, open_value: 845, weighted_value: 86, weighted_excluded: 2 });

		const board = await boardData(db);
		const byName = new Map(board.stages.flatMap((st) => st.cards).map((c) => [c.name, c.weighted]));
		expect(Object.fromEntries(byName)).toEqual({ a: 83, b: 1, c: 2, d: null, e: null, f: 700, g: 0 });
	});
});

describe('stalled', () => {
	it('uses the stage limit when set, else 30 days; the limit itself is not stalled', async () => {
		expect(STALLED_DAYS).toBe(30);
		expect(stalledCardSql('x', 'y', '?')).toContain('COALESCE(y.stale_days, 30)');
		const fast = (await createStage(db, { name: 'Fast', stale_days: 7 })) as { id: number };
		const lead = await stageId('Lead');
		await deal('fast-exact', fast.id, null, 7 * DAY); // exactly 7 days: not stalled
		await deal('fast-over', fast.id, null, 7 * DAY + 1000); // a second past: stalled
		await deal('lead-exact', lead, null, 30 * DAY); // default limit, exactly: not stalled
		await deal('lead-over', lead, null, 30 * DAY + 1000);
		await deal('lead-young', lead, null, 20 * DAY);
		await deal('won-old', await stageId('Won'), null, 400 * DAY);
		expect(await stalledDealCount(db, NOW)).toBe(2);
		expect((await loadPipelineSummary(db, NOW)).stalled_count).toBe(2);
	});

	it('deals needing attention rank by days in stage ÷ the stage limit', async () => {
		const quick = (await createStage(db, { name: 'Quick', stale_days: 10 })) as { id: number };
		const slow = (await createStage(db, { name: 'Slow', stale_days: 90 })) as { id: number };
		const lead = await stageId('Lead'); // default 30
		await deal('slow40', slow.id, 1, 40 * DAY); // 0.44
		await deal('quick8', quick.id, 1, 8 * DAY); // 0.8
		await deal('lead20', lead, 1, 20 * DAY); // 0.67
		const rows = await dealsNeedingAttention(db, NOW);
		expect(rows.map((r) => r.name)).toEqual(['quick8', 'lead20', 'slow40']);
		expect(rows.map((r) => r.limit)).toEqual([10, 30, 90]);
		expect(rows[0]).toMatchObject({ days: 8 });
	});

	it('the stalled_deal suggestion rule uses the stage limit, else its own days', async () => {
		const fast = (await createStage(db, { name: 'Fast', stale_days: 5 })) as { id: number };
		const lead = await stageId('Lead');
		const quick = await deal('fast6', fast.id, null, 6 * DAY); // stage limit 5 → stalled
		await deal('lead20', lead, null, 20 * DAY); // rule's 21 days → not yet
		const old = await deal('lead22', lead, null, 22 * DAY);
		const cfg = defaultSuggestionsConfig();
		cfg.enabled = true;
		expect(cfg.rules.stalled_deal.days).toBe(21);
		const ctx: RuleContext = { db, cfg, now: NOW, threads: async () => [] };
		const out = await stalledDeal(ctx);
		const cardIds = async (ids: number[]) =>
			Promise.all(ids.map(async (c) => (await db.prepare('SELECT id FROM pipeline_cards WHERE contact_id = ?').bind(c).first<{ id: number }>())!.id));
		expect(out.map((c) => c.subject_id).sort()).toEqual((await cardIds([quick, old])).sort());
	});

	it('stalled_deal at the 30-day boundary, with stale_days NULL and with a stage limit', async () => {
		const lead = await stageId('Lead'); // stale_days NULL
		const ten = (await createStage(db, { name: 'Ten', stale_days: 10 })) as { id: number };
		await deal('lead-exact', lead, null, 30 * DAY); // exactly the rule's 30 days: not stalled
		await deal('lead-over', lead, null, 30 * DAY + 1000);
		await deal('ten-exact', ten.id, null, 10 * DAY); // exactly the stage's 10: not stalled
		await deal('ten-over', ten.id, null, 10 * DAY + 1000);
		await deal('ten-29', ten.id, null, 29 * DAY + 1000); // past the stage limit, under the rule's days
		const cfg = defaultSuggestionsConfig();
		cfg.enabled = true;
		cfg.rules.stalled_deal.days = 30;
		const out = await stalledDeal({ db, cfg, now: NOW, threads: async () => [] });
		const labels = out.map((c) => c.subject_label).sort();
		expect(labels).toEqual(['lead-over', 'ten-29', 'ten-over']);
	});

	it('stalled_deal evidence hash for an unchanged card is what it was before #788 (no churn)', async () => {
		// A fixed stage id so the evidence (and its hash) is the same on every run.
		await db.prepare(`INSERT INTO pipeline_stages (id, name, color, position, kind) VALUES (7880, 'Steady', 'muted', 9, 'open')`).run();
		await deal('steady', 7880, 100, 40 * DAY);
		const cfg = defaultSuggestionsConfig();
		cfg.enabled = true;
		const out = await stalledDeal({ db, cfg, now: NOW, threads: async () => [] });
		expect(out).toHaveLength(1);
		expect(out[0].evidence.map((e) => [e.type, e.ref])).toEqual([['deal', 'deal:7880:2026-05-06 12:00:00']]);
		// Computed with origin/main's stalled_deal evidence and evidenceHash for this same card:
		// if the evidence or the hash changes, open suggestions would be churned.
		expect(await evidenceHash(out[0].evidence)).toBe('a342f370b0a3b09b7eeed9b2def751c24f7d96666459525a32e05a4abd723514');
	});

	it("the account brief's stale deals follow the stage limit (stalledCardSql)", async () => {
		const co = (await db.prepare('INSERT INTO companies (name) VALUES (?) RETURNING id').bind(`${PREFIX}co`).first<{ id: number }>())!.id;
		const five = (await createStage(db, { name: 'Five', stale_days: 5 })) as { id: number };
		const lead = await stageId('Lead');
		const a = await deal('brief-fast', five.id, null, 6 * DAY); // past the stage's 5 days
		const b = await deal('brief-lead', lead, null, 20 * DAY); // under the default 30
		const c = await deal('brief-old', lead, null, 30 * DAY + 1000); // a second past 30
		await db.prepare('UPDATE contacts SET company_id = ? WHERE id IN (?, ?, ?)').bind(co, a, b, c).run();
		const brief = await collectBriefSources(db, co, { billing: false, now: NOW });
		expect(brief!.input.open_items.stale_deals).toBe(2);
		const stale = Object.fromEntries(brief!.input.pipeline!.cards.map((x) => [x.contact.split(' ')[0], x.stale]));
		expect(stale).toMatchObject({ 'brief-fast': true, 'brief-lead': false, 'brief-old': true });
	});
});

// ── forms, permissions ──────────────────────────────────────────────────────────────────────

function ev(path: string, role: 'admin' | 'member', form: Record<string, string> = {}, params: Record<string, string> = {}) {
	const url = new URL(`https://app.test${path}`);
	const body = new FormData();
	for (const [k, v] of Object.entries(form)) body.set(k, v);
	return {
		request: new Request(url, { method: 'POST', body }),
		platform: { env },
		url,
		params,
		locals: { user: { id: 1, github_login: 'ourco-admin', name: null, avatar_url: null, role, tourSeen: true, navLayout: 'top' } },
		cookies: { get: () => undefined, set: () => {} }
	} as any;
}

describe('forms and permissions', () => {
	it('a member edits the deal fields and marks lost with a reason; the stage editor is admin-only', async () => {
		const a = await contact('ada');
		await addToPipeline(db, a, await stageId('Lead'), user);
		const edit = await (boardActions.edit as any)(
			ev('/pipeline', 'member', { contact_id: String(a), expected_close_on: '2026-08-31', next_step: 'Send proposal', next_step_due_on: '2026-06-20' })
		);
		expect(edit).toEqual({ pipelineOk: 'Saved.' });
		expect(await card(a)).toMatchObject({ expected_close_on: '2026-08-31', next_step: 'Send proposal', next_step_due_on: '2026-06-20' });
		const bad = await (boardActions.edit as any)(ev('/pipeline', 'member', { contact_id: String(a), expected_close_on: '2026-02-30' }));
		expect(bad.status).toBe(400);

		const mark = await (boardActions.mark as any)(
			ev('/pipeline', 'member', { contact_id: String(a), kind: 'lost', lost_preset: 'Chose a competitor', lost_detail: 'Went with a bigger agency' })
		);
		expect(mark).toEqual({ pipelineOk: 'Moved.' });
		expect((await card(a))!.lost_reason).toBe('Chose a competitor: Went with a bigger agency');
		expect(await lastNote(a)).toBe('Lost reason: Chose a competitor: Went with a bigger agency');

		// A drag into lost can be confirmed with no reason.
		const b = await contact('bob');
		await addToPipeline(db, b, await stageId('Lead'), user);
		await (boardActions.move as any)(ev('/pipeline', 'member', { contact_id: String(b), stage_id: String(await stageId('Lost')), lost_preset: '', lost_detail: '' }));
		expect(await card(b)).toMatchObject({ stage_id: await stageId('Lost'), lost_reason: null });

		const lead = await stageId('Lead');
		await expect((stageActions.update as any)(ev('/pipeline/stages', 'member', { id: String(lead), probability: '40' }))).rejects.toMatchObject({ status: 403 });
		const ok = await (stageActions.update as any)(ev('/pipeline/stages', 'admin', { id: String(lead), probability: '40', stale_days: '21' }));
		expect(ok).toEqual({ ok: 'Saved.' });
		expect((await listStages(db)).find((s) => s.id === lead)).toMatchObject({ probability: 40, stale_days: 21 });
		const no = await (stageActions.update as any)(ev('/pipeline/stages', 'admin', { id: String(lead), stale_days: '400' }));
		expect(no.status).toBe(400);
	});

	it('the add form with an unknown owner on a contact not on the board: 400, nothing written', async () => {
		const a = await contact('ada');
		const r = await (boardActions.add as any)(
			ev('/pipeline', 'member', { contact_id: String(a), stage_id: String(await stageId('Lead')), owner: '987654' })
		);
		expect(r.status).toBe(400);
		expect(r.data).toEqual({ pipelineError: 'Owner not found.' });
		expect(await card(a)).toBeNull();
		const h = await db.prepare('SELECT COUNT(*) AS n FROM pipeline_history WHERE contact_id = ?').bind(a).first<{ n: number }>();
		expect(h!.n).toBe(0);
	});

		it('a member is refused on stage create', async () => {
		const n = (await listStages(db)).length;
		await expect((stageActions.create as any)(ev('/pipeline/stages', 'member', { name: 'Sneaky', kind: 'open', probability: '50' }))).rejects.toMatchObject({ status: 403 });
		expect(await listStages(db)).toHaveLength(n);
	});

	it('the Edit forms post both fields: an empty step clears the kept due date (board and contact page)', async () => {
		const a = await contact('ada');
		await addToPipeline(db, a, await stageId('Lead'), user, { next_step: 'Call', next_step_due_on: '2026-07-01' });
		const r = await (boardActions.edit as any)(ev('/pipeline', 'member', { contact_id: String(a), next_step: '', next_step_due_on: '2026-07-01' }));
		expect(r).toEqual({ pipelineOk: 'Saved.' });
		expect(await card(a)).toMatchObject({ next_step: null, next_step_due_on: null });

		await updateCard(db, a, { next_step: 'Call', next_step_due_on: '2026-07-01' });
		const r2 = await (contactActions.pipelineEdit as any)(
			ev(`/contacts/${a}`, 'member', { next_step: '', next_step_due_on: '2026-07-01' }, { id: String(a) })
		);
		expect(r2).toEqual({ pipelineOk: 'Saved.' });
		expect(await card(a)).toMatchObject({ next_step: null, next_step_due_on: null });
		// A date with no step stored or given is still refused.
		const r3 = await (boardActions.edit as any)(ev('/pipeline', 'member', { contact_id: String(a), next_step_due_on: '2026-07-01' }));
		expect(r3.status).toBe(400);
	});

	it('the contact page edits the deal and marks lost through the shared helper', async () => {
		const a = await contact('ada');
		await addToPipeline(db, a, await stageId('Proposal'), user);
		const r = await (contactActions.pipelineEdit as any)(
			ev(`/contacts/${a}`, 'member', { value: '4000', next_step: 'Follow up', next_step_due_on: '2026-06-18' }, { id: String(a) })
		);
		expect(r).toEqual({ pipelineOk: 'Saved.' });
		expect(await card(a)).toMatchObject({ value: 4000, next_step: 'Follow up', next_step_due_on: '2026-06-18' });
		await (contactActions.pipelineMark as any)(ev(`/contacts/${a}`, 'member', { kind: 'lost', lost_preset: 'Timing' }, { id: String(a) }));
		expect((await card(a))!.lost_reason).toBe('Timing');
	});
});

// ── Data API ────────────────────────────────────────────────────────────────────────────────

describe('Data API', () => {
	async function key(): Promise<{ token: string }> {
		const k = await generateApiKey();
		await db
			.prepare(`INSERT INTO api_keys (label, token_hash, token_prefix, token_last4, scope) VALUES (?, ?, ?, ?, 'read_write')`)
			.bind(`${PREFIX}key`, k.tokenHash, k.prefix, k.last4)
			.run();
		return { token: k.token };
	}
	function apiEv(path: string, method: string, token: string, body: unknown, params: Record<string, string>) {
		const url = new URL(`https://app.test${path}`);
		return {
			request: new Request(url, {
				method,
				headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
				body: body === undefined ? undefined : JSON.stringify(body)
			}),
			platform: { env },
			url,
			params
		} as any;
	}
	const jsonOf = async (res: Response) => JSON.parse(await res.text());

	it('accepts and returns the fields with the same validation; callers that omit them are unchanged', async () => {
		const { token } = await key();
		const a = await contact('ada');
		const p = { id: String(a) };
		const path = `/api/v1/contacts/${a}/pipeline`;
		let res = await postContactPipeline(apiEv(path, 'POST', token, { stage_name: 'Qualified', value: 1000, next_step: 'Demo', next_step_due_on: '2026-06-20', expected_close_on: '2026-09-30' }, p));
		expect(res.status).toBe(201);
		let body = await jsonOf(res);
		expect(body.data.card).toMatchObject({ value: 1000, weighted: 250, next_step: 'Demo', next_step_due_on: '2026-06-20', expected_close_on: '2026-09-30', lost_reason: null });

		res = await postContactPipeline(apiEv(path, 'POST', token, { expected_close_on: '2026-09-31' }, p));
		expect(res.status).toBe(400);
		res = await postContactPipeline(apiEv(path, 'POST', token, { lost_reason: 'Price' }, p));
		expect(res.status).toBe(400);
		// Omitting the fields leaves them alone.
		res = await postContactPipeline(apiEv(path, 'POST', token, { value: 1200 }, p));
		expect((await jsonOf(res)).data.card).toMatchObject({ value: 1200, next_step: 'Demo', expected_close_on: '2026-09-30' });

		res = await postContactPipeline(apiEv(path, 'POST', token, { stage_name: 'Lost', lost_reason: 'No response' }, p));
		expect(res.status).toBe(200);
		body = await jsonOf(res);
		expect(body.data.card).toMatchObject({ stage_name: 'Lost', lost_reason: 'No response', weighted: 0 });
		expect(body.data.history[0].note).toBe('Lost reason: No response');

		const got = await jsonOf(await getContactPipeline(apiEv(path, 'GET', token, undefined, p)));
		expect(got.data.card.lost_reason).toBe('No response');
		const stages = await jsonOf(await getStagesApi(apiEv('/api/v1/pipeline/stages', 'GET', token, undefined, {})));
		expect(stages.data.find((s: any) => s.name === 'Proposal')).toMatchObject({ probability: 50, stale_days: null });
	});

	it('next_step null clears the due date sent with it; a refused move changes nothing; blank lost_reason = none', async () => {
		const { token } = await key();
		const a = await contact('ada');
		const p = { id: String(a) };
		const path = `/api/v1/contacts/${a}/pipeline`;
		await postContactPipeline(apiEv(path, 'POST', token, { stage_name: 'Qualified', next_step: 'Demo', next_step_due_on: '2026-06-20' }, p));
		let res = await postContactPipeline(apiEv(path, 'POST', token, { next_step: null, next_step_due_on: '2026-06-21' }, p));
		expect(res.status).toBe(200);
		expect((await jsonOf(res)).data.card).toMatchObject({ next_step: null, next_step_due_on: null });

		// A due date with no step, sent with a stage change: 400 and the card stays put.
		const rows = async () => (await db.prepare('SELECT COUNT(*) AS n FROM pipeline_history WHERE contact_id = ?').bind(a).first<{ n: number }>())!.n;
		const before = await rows();
		res = await postContactPipeline(apiEv(path, 'POST', token, { stage_name: 'Proposal', next_step_due_on: '2026-06-21' }, p));
		expect(res.status).toBe(400);
		expect((await card(a))!.stage_id).toBe(await stageId('Qualified'));
		expect(await rows()).toBe(before);

		res = await postContactPipeline(apiEv(path, 'POST', token, { stage_name: 'Lost', lost_reason: '   ' }, p));
		expect(res.status).toBe(200);
		expect((await jsonOf(res)).data.card).toMatchObject({ stage_name: 'Lost', lost_reason: null });
	});

	it('a read-scope key is refused on the pipeline POST', async () => {
		const k = await generateApiKey();
		await db
			.prepare(`INSERT INTO api_keys (label, token_hash, token_prefix, token_last4, scope) VALUES (?, ?, ?, ?, 'read')`)
			.bind(`${PREFIX}key`, k.tokenHash, k.prefix, k.last4)
			.run();
		const a = await contact('ada');
		const res = await postContactPipeline(apiEv(`/api/v1/contacts/${a}/pipeline`, 'POST', k.token, { stage_name: 'Lead', next_step: 'Call' }, { id: String(a) }));
		expect(res.status).toBe(403);
		expect(await card(a)).toBeNull();
	});
});

// ── assistant ───────────────────────────────────────────────────────────────────────────────

describe('assistant tools', () => {
	let seq = 0;
	async function ctx(): Promise<ToolContext> {
		const threadId = await createThread(db, 1, 'claude-sonnet-5-5', 'medium', 'deal fields test');
		const sessionUser = { id: 1, github_login: 'ourco-admin', role: 'admin', name: null, avatar_url: null, tourSeen: true, navLayout: 'top', passwordSetAt: null, mustChangePassword: false } as any;
		return { db, user: sessionUser, baseUrl: 'https://app.test', now: NOW, threadId };
	}
	const call = (c: ToolContext, name: string, input: Record<string, unknown>) => runTool(c, name, input, TOOLS, `tu_788_${++seq}`);

	it('add / update / move accept the fields; reads return them', async () => {
		const c = await ctx();
		const a = await contact('ada');
		expect((await call(c, 'add_pipeline_card', { contact_id: a, stage: 'Lead', next_step: 'Intro call', next_step_due_on: '2026-06-17' })).ok).toBe(true);
		expect(await card(a)).toMatchObject({ next_step: 'Intro call', next_step_due_on: '2026-06-17' });
		expect((await call(c, 'update_pipeline_card', { contact_id: a, expected_close_on: '2026-02-30' })).ok).toBe(false);
		const upd = await call(c, 'update_pipeline_card', { contact_id: a, expected_close_on: '2026-10-01', next_step: null });
		expect(upd.ok).toBe(true);
		expect(await card(a)).toMatchObject({ expected_close_on: '2026-10-01', next_step: null, next_step_due_on: null });
		expect((await call(c, 'move_pipeline_card', { contact_id: a, stage: 'Proposal', lost_reason: 'Price' })).ok).toBe(false);
		expect((await call(c, 'move_pipeline_card', { contact_id: a, stage: 'Lost', lost_reason: 'Price' })).ok).toBe(true);
		expect((await card(a))!.lost_reason).toBe('Price');
		const read = await call(c, 'get_pipeline_card', { contact_id: a });
		expect(read.ok).toBe(true);
		// A read tool's result comes back as a JSON string in .content.
		expect(JSON.parse(read.content).card).toMatchObject({ lost_reason: 'Price', expected_close_on: '2026-10-01', weighted: null }); // no value → no weighted value
	});

	it('add / update plans refuse what apply would refuse', async () => {
		const c = await ctx();
		const tool = (name: string) => TOOLS.find((t) => t.name === name) as any;
		const a = await contact('ada');
		await expect(tool('add_pipeline_card').plan(c, { contact_id: a, stage: 'Lead', next_step_due_on: '2026-06-17' })).rejects.toThrow(DUE_NEEDS_STEP_ERROR);
		await expect(tool('add_pipeline_card').plan(c, { contact_id: a, stage: 'Lead', lost_reason: 'Price' })).rejects.toThrow(LOST_REASON_STAGE_ERROR);
		await expect(tool('add_pipeline_card').plan(c, { contact_id: a, stage: 'Lost', lost_reason: 'Price' })).resolves.toMatchObject({ count: 1 });
		await addToPipeline(db, a, await stageId('Lead'), user);
		await expect(tool('update_pipeline_card').plan(c, { contact_id: a, next_step_due_on: '2026-06-17' })).rejects.toThrow(DUE_NEEDS_STEP_ERROR);
		await expect(tool('update_pipeline_card').plan(c, { contact_id: a, lost_reason: 'Price' })).rejects.toThrow(LOST_REASON_STAGE_ERROR);
		// Clearing the step with a date is fine (the date is cleared too).
		await expect(tool('update_pipeline_card').plan(c, { contact_id: a, next_step: null, next_step_due_on: '2026-06-17' })).resolves.toMatchObject({ count: 1 });
		// Refused at plan time: no action row is stored.
		const n = async () => (await db.prepare("SELECT COUNT(*) AS n FROM ai_actions WHERE tool = 'update_pipeline_card'").first<{ n: number }>())!.n;
		const before = await n();
		expect((await call(c, 'update_pipeline_card', { contact_id: a, lost_reason: 'Price' })).ok).toBe(false);
		expect(await n()).toBe(before);
	});
});
