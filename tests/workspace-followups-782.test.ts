// #782: workspace modes follow-ups. The Email / CRM Pipeline tile reads `loadPipelineSummary`
// (archived contacts left out, one clock), the Sales "Pipeline by stage" bars go by value (count
// when every value is 0), the Pipeline header says what it counts in Sales mode, and `vite dev`
// aliases `stream` to a stub only while serving.
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { env } from 'cloudflare:test';
import { loadPipelineTile } from '../src/lib/server/dashboard';
import { loadPipelineSummary } from '../src/lib/server/pipeline-dashboard';
import { stageBars } from '../src/lib/pipeline';
import dashboardPage from '../src/routes/+page.svelte?raw';
import pipelinePage from '../src/routes/pipeline/+page.svelte?raw';
import viteConfig from '../vite.config.ts?raw';

const db = (env as { DB: D1Database }).DB;
const PREFIX = 'wsfix-782-';
// One fixed clock for every test.
const NOW = new Date('2026-06-15T12:00:00Z');
const DAY = 86_400_000;

function sqlTime(ms: number): string {
	return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

let stage: { lead: number; won: number; lost: number };

async function clear() {
	await db.batch([
		db.prepare('DELETE FROM pipeline_history'),
		db.prepare('DELETE FROM pipeline_cards'),
		db.prepare('DELETE FROM pipeline_stages'),
		db.prepare(`DELETE FROM contacts WHERE email LIKE ?`).bind(`${PREFIX}%`)
	]);
}

beforeEach(async () => {
	await clear();
	const ins = (name: string, color: string, position: number, kind: string) =>
		db
			.prepare(`INSERT INTO pipeline_stages (name, color, position, kind) VALUES (?, ?, ?, ?) RETURNING id`)
			.bind(name, color, position, kind)
			.first<{ id: number }>()
			.then((r) => r!.id);
	stage = {
		lead: await ins('Lead', 'muted', 0, 'open'),
		won: await ins('Won', 'success', 1, 'won'),
		lost: await ins('Lost', 'danger', 2, 'lost')
	};
});

// Put the migration's six stages back for other test files.
afterAll(async () => {
	await clear();
	await db
		.prepare(
			`INSERT INTO pipeline_stages (name, color, position, kind) VALUES
			 ('Lead','muted',0,'open'),('Qualified','viz-3',1,'open'),('Proposal','viz-2',2,'open'),
			 ('Negotiation','viz-1',3,'open'),('Won','success',4,'won'),('Lost','danger',5,'lost')`
		)
		.run();
});

async function deal(name: string, stageId: number, value: number | null, enteredAt: string, archived = false): Promise<void> {
	const c = await db
		.prepare(`INSERT INTO contacts (email, name, archived_at) VALUES (?, ?, ?) RETURNING id`)
		.bind(`${PREFIX}${name}@x.example`, name, archived ? '2026-06-01 00:00:00' : null)
		.first<{ id: number }>();
	await db
		.prepare(`INSERT INTO pipeline_cards (contact_id, stage_id, value, entered_stage_at) VALUES (?, ?, ?, ?)`)
		.bind(c!.id, stageId, value, enteredAt)
		.run();
	// #888: Won this month reads the pipeline history (Win rate's rule), so each card gets its moves.
	const move = (from: number | null, to: number, at: string) =>
		db
			.prepare(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, ?, ?, 'user', ?)`)
			.bind(c!.id, from, to, at)
			.run();
	if (stageId === stage.lead) await move(null, stageId, enteredAt);
	else {
		await move(null, stage.lead, '2026-01-01 09:00:00');
		await move(stage.lead, stageId, enteredAt);
	}
}

describe('Pipeline tile = loadPipelineSummary (#782)', () => {
	it('leaves archived contacts out and takes the month from the clock it is given', async () => {
		const recent = sqlTime(NOW.getTime() - 2 * DAY);
		await deal('ann', stage.lead, 100, recent);
		await deal('arch', stage.lead, 900, recent, true); // archived: not counted
		await deal('won-june', stage.won, 300, '2026-06-02 09:00:00');
		await deal('won-may', stage.won, 50, '2026-05-30 09:00:00'); // last month
		await deal('won-arch', stage.won, 70, '2026-06-03 09:00:00', true); // #888: a closed deal is history, archived or not
		await deal('lost', stage.lost, 10, recent);

		const tile = await loadPipelineTile(db, NOW);
		expect(tile).toEqual({ open_count: 1, open_value: 100, won_month_count: 2, won_month_value: 370 });

		const summary = await loadPipelineSummary(db, NOW);
		expect(tile).toEqual({
			open_count: summary.open_count,
			open_value: summary.open_value,
			won_month_count: summary.won_month_count,
			won_month_value: summary.won_month_value
		});

		// A clock in May counts the May win instead (#888: the June wins hadn't happened by then).
		const may = await loadPipelineTile(db, new Date('2026-05-31T12:00:00Z'));
		expect(may.won_month_count).toBe(1);
	});
});

describe('stageBars (#782)', () => {
	it('goes by value when any stage has one', () => {
		const r = stageBars([
			{ count: 1, total: 500 },
			{ count: 1, total: 1000 },
			{ count: 3, total: 0 }
		]);
		expect(r.basis).toBe('value');
		expect(r.widths).toEqual([50, 100, 0]);
	});

	it('falls back to count when every value is 0', () => {
		const r = stageBars([
			{ count: 1, total: 0 },
			{ count: 4, total: 0 },
			{ count: 0, total: 0 }
		]);
		expect(r.basis).toBe('count');
		expect(r.widths).toEqual([25, 100, 0]);
	});

	it('no deals at all: every bar is empty', () => {
		expect(stageBars([{ count: 0, total: 0 }])).toEqual({ basis: 'count', widths: [0] });
		expect(stageBars([])).toEqual({ basis: 'count', widths: [] });
	});
});

describe('pages and config (#782)', () => {
	it('the Sales card uses stageBars and says which basis', () => {
		expect(dashboardPage).toContain('stageBars(stages)');
		expect(dashboardPage).toContain('Bars show open value per stage.');
		expect(dashboardPage).not.toContain('maxCount');
	});

	it('the Pipeline header names what it counts next to the Sales strip, unchanged otherwise', () => {
		expect(pipelinePage).toContain('on the board, all stages');
		expect(pipelinePage).toContain('{:else}{allCards.length} · {formatValue(totalValue)}{/if}');
	});

	it('vite.config.ts aliases stream only while serving', () => {
		expect(viteConfig).toContain("command === 'serve'");
		expect(viteConfig).toContain('dev-stream-stub.mjs');
	});
});
