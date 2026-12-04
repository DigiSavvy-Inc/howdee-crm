// #775: workspace modes 2/4 — the Dashboard per mode. Key lists per mode (Email = the page from
// before, CRM and Sales = permutations plus the documented additions) and the Sales-only reads.
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { env } from 'cloudflare:test';
import {
	DASHBOARD_ACTIONS,
	DASHBOARD_SECTIONS,
	DASHBOARD_TILES,
	MODE_CONFIG,
	PIPELINE_SPLIT_TILES,
	WORKSPACE_MODES,
	dashboardSections,
	type DashboardSectionKey,
	type DashboardTileKey
} from '../src/lib/workspace-mode';
import {
	ATTENTION_LIMIT,
	STALLED_DAYS,
	dealsNeedingAttention,
	pipelineStageSummary,
	salesDashboardFor,
	stalledDealCount
} from '../src/lib/server/pipeline-dashboard';
import { load as dashboardLoad } from '../src/routes/+page.server';
import page from '../src/routes/+page.svelte?raw';

const db = (env as { DB: D1Database }).DB;
const PREFIX = 'wsdash-775-';
// One fixed clock for every test.
const NOW = new Date('2026-06-15T12:00:00Z');
const DAY = 86_400_000;

function sqlTime(ms: number): string {
	return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

// The Dashboard as it was before #775 (Email mode must equal it).
const BEFORE_TILES: DashboardTileKey[] = ['subscribers', 'sent_7d', 'opens_7d', 'awaiting_reply', 'automations', 'pipeline', 'going_quiet'];
const BEFORE_SECTIONS: DashboardSectionKey[] = [
	'engagement_tiers',
	'when_engage',
	'going_cold',
	'last_campaign',
	'activity',
	'accounts',
	'deliverability',
	'recent_campaigns',
	'upcoming',
	'unsubscribes'
];

describe('Dashboard key lists per mode', () => {
	it('Email equals the Dashboard from before workspace modes', () => {
		const d = MODE_CONFIG.email.dashboard;
		expect([...d.actions]).toEqual(['compose', 'contacts', 'automation']);
		expect([...d.tiles]).toEqual(BEFORE_TILES);
		expect(dashboardSections(d.layout)).toEqual(BEFORE_SECTIONS);
		expect(d.layout).toEqual([
			{ kind: 'row', sections: ['engagement_tiers', 'when_engage', 'going_cold'] },
			{
				kind: 'grid',
				wide: ['last_campaign'],
				main: 'activity',
				side: ['accounts', 'deliverability', 'recent_campaigns', 'upcoming', 'unsubscribes']
			}
		]);
	});

	it("each mode's first header button is its main action; every mode keeps the Email buttons", () => {
		for (const mode of WORKSPACE_MODES) {
			const { actions } = MODE_CONFIG[mode].dashboard;
			const first = DASHBOARD_ACTIONS[actions[0]];
			expect(first.label).toBe(MODE_CONFIG[mode].mainAction.label);
			expect(first.href).toBe(MODE_CONFIG[mode].mainAction.href);
			expect(new Set(actions).size).toBe(actions.length);
			for (const a of MODE_CONFIG.email.dashboard.actions) expect(actions).toContain(a);
		}
		expect(MODE_CONFIG.crm.dashboard.actions).toContain('pipeline');
		expect(MODE_CONFIG.sales.dashboard.actions[0]).toBe('pipeline');
	});

	it('CRM tiles and sections are permutations of Email', () => {
		const d = MODE_CONFIG.crm.dashboard;
		expect([...d.tiles].sort()).toEqual([...BEFORE_TILES].sort());
		expect([...d.tiles]).toEqual(['subscribers', 'awaiting_reply', 'going_quiet', 'pipeline', 'automations', 'sent_7d', 'opens_7d']);
		expect(dashboardSections(d.layout).sort()).toEqual([...BEFORE_SECTIONS].sort());
		expect(dashboardSections(d.layout)).toEqual([
			'activity',
			'accounts',
			'unsubscribes',
			'going_cold',
			'engagement_tiers',
			'when_engage',
			'last_campaign',
			'deliverability',
			'recent_campaigns',
			'upcoming'
		]);
	});

	it('Sales = Email plus the documented additions (Pipeline split, Stalled deals, two cards)', () => {
		const d = MODE_CONFIG.sales.dashboard;
		// #790 added the Weighted pipeline tile beside Open value.
		const expectedTiles = [...BEFORE_TILES.filter((t) => t !== 'pipeline'), ...PIPELINE_SPLIT_TILES, 'stalled_deals', 'weighted_value'];
		expect([...d.tiles].sort()).toEqual(expectedTiles.sort());
		expect(d.tiles.slice(0, 5)).toEqual(['open_deals', 'open_value', 'weighted_value', 'won_month', 'stalled_deals']);
		// #789 added six insight cards right after Deals needing attention; #790 two more after them.
		const insights = ['win_rate', 'stage_conversion', 'hot_not_on_board', 'replies_open_deals', 'new_deals', 'recently_closed'];
		const forecast = ['closing_month', 'next_steps_due'];
		expect(dashboardSections(d.layout).sort()).toEqual([...BEFORE_SECTIONS, 'pipeline_stages', 'deals_attention', ...insights, ...forecast].sort());
		expect(dashboardSections(d.layout).slice(0, 13)).toEqual(['pipeline_stages', 'deals_attention', ...insights, ...forecast, 'accounts', 'activity', 'going_cold']);
	});

	it('no mode repeats a key, and every key is known', () => {
		for (const mode of WORKSPACE_MODES) {
			const d = MODE_CONFIG[mode].dashboard;
			const sections = dashboardSections(d.layout);
			expect(new Set(d.tiles).size).toBe(d.tiles.length);
			expect(new Set(sections).size).toBe(sections.length);
			for (const t of d.tiles) expect(DASHBOARD_TILES).toContain(t);
			for (const s of sections) expect(DASHBOARD_SECTIONS).toContain(s);
		}
	});

	it('the page renders from the lists and keeps the 900px one-column rule', () => {
		expect(page).toContain('dash.actions');
		expect(page).toContain('dash.tiles');
		expect(page).toContain('dash.layout');
		expect(page).toMatch(/@media \(max-width: 900px\)\s*\{\s*\.grid\s*\{\s*grid-template-columns: minmax\(0, 1fr\);/);
		expect(page).not.toContain('{@html');
		// One snippet per card.
		for (const name of ['engagementTiers', 'whenEngage', 'goingCold', 'lastCampaign', 'activity', 'accounts', 'deliverability', 'recentCampaigns', 'upcoming', 'unsubscribes', 'pipelineStages', 'dealsAttention']) {
			expect(page).toContain(`{#snippet ${name}()}`);
		}
	});
});

// ── Sales loaders on D1 ─────────────────────────────────────────────────────────────────────

let stage: { lead: number; proposal: number; won: number; lost: number };

async function reset() {
	await db.batch([
		db.prepare('DELETE FROM pipeline_history'),
		db.prepare('DELETE FROM pipeline_cards'),
		db.prepare('DELETE FROM pipeline_stages'),
		db.prepare(`DELETE FROM contacts WHERE email LIKE ?`).bind(`${PREFIX}%`)
	]);
	const ins = (name: string, color: string, position: number, kind: string) =>
		db
			.prepare(`INSERT INTO pipeline_stages (name, color, position, kind) VALUES (?, ?, ?, ?) RETURNING id`)
			.bind(name, color, position, kind)
			.first<{ id: number }>()
			.then((r) => r!.id);
	stage = {
		lead: await ins('Lead', 'muted', 0, 'open'),
		proposal: await ins('Proposal', 'viz-2', 1, 'open'),
		won: await ins('Won', 'success', 2, 'won'),
		lost: await ins('Lost', 'danger', 3, 'lost')
	};
}
beforeEach(reset);
// Put the migration's six stages back for other test files.
afterAll(async () => {
	await db.batch([
		db.prepare('DELETE FROM pipeline_history'),
		db.prepare('DELETE FROM pipeline_cards'),
		db.prepare('DELETE FROM pipeline_stages'),
		db.prepare(`DELETE FROM contacts WHERE email LIKE ?`).bind(`${PREFIX}%`),
		db.prepare(
			`INSERT INTO pipeline_stages (name, color, position, kind) VALUES
			 ('Lead','muted',0,'open'),('Qualified','viz-3',1,'open'),('Proposal','viz-2',2,'open'),
			 ('Negotiation','viz-1',3,'open'),('Won','success',4,'won'),('Lost','danger',5,'lost')`
		)
	]);
});

async function deal(name: string, stageId: number, value: number | null, ageMs: number, archived = false): Promise<number> {
	const c = await db
		.prepare(`INSERT INTO contacts (email, name, archived_at) VALUES (?, ?, ?) RETURNING id`)
		.bind(`${PREFIX}${name}@x.example`, name, archived ? '2026-06-01 00:00:00' : null)
		.first<{ id: number }>();
	await db
		.prepare(`INSERT INTO pipeline_cards (contact_id, stage_id, value, entered_stage_at) VALUES (?, ?, ?, ?)`)
		.bind(c!.id, stageId, value, sqlTime(NOW.getTime() - ageMs))
		.run();
	return c!.id;
}

describe('Sales loaders', () => {
	it('pipelineStageSummary: open stages only, archived contacts left out', async () => {
		await deal('ann', stage.lead, 100, 2 * DAY);
		await deal('bob', stage.lead, null, 3 * DAY);
		await deal('cat', stage.lead, 500, 4 * DAY, true); // archived
		await deal('dan', stage.won, 900, 1 * DAY);
		await deal('eve', stage.lost, 50, 1 * DAY);
		const rows = await pipelineStageSummary(db);
		expect(rows.map((r) => r.name)).toEqual(['Lead', 'Proposal']);
		expect(rows[0]).toMatchObject({ id: stage.lead, color: 'muted', count: 2, total: 100 });
		expect(rows[1]).toMatchObject({ id: stage.proposal, count: 0, total: 0 });
	});

	it('dealsNeedingAttention: oldest in stage first, at most 5, no won / lost / archived', async () => {
		const ids: number[] = [];
		for (let i = 0; i < 6; i++) ids.push(await deal(`d${i}`, i % 2 ? stage.proposal : stage.lead, i * 10, (10 + i) * DAY));
		await deal('archived', stage.lead, 1, 100 * DAY, true);
		await deal('won', stage.won, 1, 200 * DAY);
		await deal('lost', stage.lost, 1, 300 * DAY);
		const rows = await dealsNeedingAttention(db, NOW);
		expect(rows).toHaveLength(ATTENTION_LIMIT);
		expect(rows.map((r) => r.contact_id)).toEqual([ids[5], ids[4], ids[3], ids[2], ids[1]]);
		expect(rows[0]).toMatchObject({ stage_name: 'Proposal', stage_color: 'viz-2', value: 50, days: 15, name: 'd5' });
	});

	it('stalledDealCount: more than 30 days, open stages, active contacts', async () => {
		expect(STALLED_DAYS).toBe(30);
		await deal('exact', stage.lead, null, 30 * DAY); // exactly 30 days: not stalled
		await deal('older', stage.lead, null, 30 * DAY + 1000); // a second past: stalled
		await deal('young', stage.proposal, null, 29 * DAY);
		await deal('old2', stage.proposal, null, 90 * DAY);
		await deal('archived', stage.lead, null, 90 * DAY, true);
		await deal('won', stage.won, null, 90 * DAY);
		await deal('lost', stage.lost, null, 90 * DAY);
		expect(await stalledDealCount(db, NOW)).toBe(2);
	});

	it('salesDashboardFor reads nothing outside Sales mode', async () => {
		const throwing = {
			prepare() {
				throw new Error('must not read');
			}
		} as unknown as D1Database;
		for (const mode of ['email', 'crm', null, undefined, 'bogus']) {
			expect(await salesDashboardFor(throwing, mode, NOW)).toBeNull();
		}
		await deal('ann', stage.lead, 10, 40 * DAY);
		const sales = await salesDashboardFor(db, 'sales', NOW);
		expect(sales?.stalled).toBe(1);
		expect(sales?.attention.map((d) => d.name)).toEqual(['ann']);
		expect(sales?.stages.map((s) => s.count)).toEqual([1, 0]);
	});
});

describe('Dashboard load', () => {
	// Same shape as the loader events in pipeline.test.ts: the test D1 rides in on
	// `platform.env` (from cloudflare:test), so getDB(event) finds it.
	function ev(workspaceMode?: string) {
		const url = new URL('https://app.test/');
		return {
			request: new Request(url),
			platform: { env },
			url,
			params: {},
			locals: {
				user: { id: 1, github_login: 'jdoe', name: null, avatar_url: null, role: 'member', tourSeen: true, navLayout: 'top', workspaceMode }
			},
			cookies: { get: () => undefined, set: () => {} },
			depends: () => {}
		} as any;
	}

	it('returns the mode and the Sales data only in Sales mode', async () => {
		await deal('ann', stage.lead, 10, 40 * DAY);
		const email = (await dashboardLoad(ev())) as { mode: string; sales: unknown };
		expect(email.mode).toBe('email');
		expect(email.sales).toBeNull();
		const crm = (await dashboardLoad(ev('crm'))) as { mode: string; sales: unknown };
		expect(crm.mode).toBe('crm');
		expect(crm.sales).toBeNull();
		const sales = (await dashboardLoad(ev('sales'))) as {
			mode: string;
			sales: { stalled: number; attention: { name: string }[]; stages: { name: string; count: number }[] } | null;
		};
		expect(sales.mode).toBe('sales');
		expect(sales.sales?.stalled).toBe(1);
		expect(sales.sales?.attention.map((d) => d.name)).toEqual(['ann']);
		expect(sales.sales?.stages.map((s) => [s.name, s.count])).toEqual([
			['Lead', 1],
			['Proposal', 0]
		]);
	});
});
