// #777: workspace modes 4/4 — Pipeline summary (Sales only), Companies default sort + tile
// order, Conversations default tab, search group order, the tour's welcome sentence. Email mode
// keeps every screen as before; an explicit URL parameter always wins over a mode default.
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { COMPANY_TILE_KEYS, MODE_CONFIG, modeOfUser, type WorkspaceMode } from '../src/lib/workspace-mode';
import { companyDefaultSort, companyTileOrder, defaultSortFor } from '../src/lib/company-overview';
import { convFilterFor, listHref, threadHref } from '../src/lib/conversation-view';
import { SEARCH_GROUPS, searchGroupsFor } from '../src/lib/site-search';
import { STEPS, tourStepsFor, tourWelcomeSentence } from '../src/lib/tour-steps';
import { loadPipelineSummary, salesDashboardFor, STALLED_DAYS } from '../src/lib/server/pipeline-dashboard';
import { load as companiesLoad } from '../src/routes/companies/+page.server';
import { load as conversationsLoad } from '../src/routes/conversations/+page.server';
import { load as pipelineLoad } from '../src/routes/pipeline/+page.server';

const db = (env as any).DB as D1Database;
const PREFIX = 'mode777-';

const userIn = (mode: WorkspaceMode) => ({ id: 1, github_login: 'jdoe', role: 'admin', workspaceMode: mode });

describe('MODE_CONFIG defaults', () => {
	it('Email keeps every screen as before', () => {
		const e = MODE_CONFIG.email;
		expect(e.pipelineSummary).toBe(false);
		expect(e.companiesSort).toBeNull();
		expect(e.companiesTiles).toEqual(COMPANY_TILE_KEYS);
		expect(e.conversationsFilter).toBe('all');
		expect(e.searchGroups).toEqual(SEARCH_GROUPS.map((g) => g.key));
	});

	it('modeOfUser reads the session user, defaulting to Email', () => {
		expect(modeOfUser(null)).toBe('email');
		expect(modeOfUser({})).toBe('email');
		expect(modeOfUser({ workspaceMode: 'bogus' })).toBe('email');
		expect(modeOfUser({ workspaceMode: 'sales' })).toBe('sales');
	});
});

describe('Companies', () => {
	it('default sort: Email = the filter default; CRM and Sales = last touch', () => {
		for (const f of ['all', 'active', 'quiet', 'issues', 'overdue', 'unlinked'] as const) {
			expect(companyDefaultSort(f, 'email')).toBe(defaultSortFor(f));
			expect(companyDefaultSort(f, 'crm')).toBe('last_touch');
			expect(companyDefaultSort(f, 'sales')).toBe('last_touch');
		}
		expect(companyDefaultSort('all')).toBe('name');
	});

	it('tile order per mode (nothing dropped)', () => {
		expect(companyTileOrder('email')).toEqual(['companies', 'active', 'quiet', 'issues', 'outstanding', 'invoiced']);
		expect(companyTileOrder('crm')).toEqual(['companies', 'active', 'quiet', 'issues', 'outstanding', 'invoiced']);
		expect(companyTileOrder('sales')).toEqual(['quiet', 'active', 'companies', 'issues', 'outstanding', 'invoiced']);
	});

	const ev = (qs: string, mode: WorkspaceMode | null) =>
		({
			url: new URL(`https://crm.test/companies${qs}`),
			platform: { env: env as any },
			locals: { user: mode ? userIn(mode) : null }
		}) as any;

	it('the loader applies the mode default only without ?sort=', async () => {
		expect(((await companiesLoad(ev('', 'email'))) as any).sort).toBe('name');
		expect(((await companiesLoad(ev('', null))) as any).sort).toBe('name');
		const crm = (await companiesLoad(ev('', 'crm'))) as any;
		expect(crm.sort).toBe('last_touch');
		expect(crm.dir).toBe('desc');
		expect(crm.mode).toBe('crm');
		expect(((await companiesLoad(ev('', 'sales'))) as any).sort).toBe('last_touch');
		// An explicit parameter wins.
		const named = (await companiesLoad(ev('?sort=name', 'sales'))) as any;
		expect(named.sort).toBe('name');
		expect(named.dir).toBe('asc');
		expect(((await companiesLoad(ev('?sort=hours_30d', 'crm'))) as any).sort).toBe('hours_30d');
	});
});

describe('Conversations', () => {
	it('default tab: no ?filter= → the mode default; an explicit filter wins', () => {
		expect(convFilterFor(null, MODE_CONFIG.email.conversationsFilter)).toBe('all');
		expect(convFilterFor(null, MODE_CONFIG.crm.conversationsFilter)).toBe('awaiting');
		expect(convFilterFor(null, MODE_CONFIG.sales.conversationsFilter)).toBe('awaiting');
		expect(convFilterFor('bogus', 'awaiting')).toBe('awaiting');
		expect(convFilterFor('all', 'awaiting')).toBe('all');
		expect(convFilterFor('replied', 'awaiting')).toBe('replied');
	});

	it('list links omit only the default tab, so All is one click away', () => {
		expect(listHref({ filter: 'all' })).toBe('/conversations');
		expect(listHref({ filter: 'all', defaultFilter: 'awaiting' })).toBe('/conversations?filter=all');
		expect(listHref({ filter: 'awaiting', defaultFilter: 'awaiting' })).toBe('/conversations');
		expect(listHref({ filter: 'awaiting', defaultFilter: 'all' })).toBe('/conversations?filter=awaiting');
		// Thread links ignore the mode default (the thread page reads a missing filter as All).
		expect(threadHref('k1', { filter: 'awaiting', defaultFilter: 'awaiting' })).toBe('/conversations/k1?filter=awaiting');
		expect(threadHref('k1', { filter: 'all', defaultFilter: 'awaiting' })).toBe('/conversations/k1');
	});

	const ev = (qs: string, mode: WorkspaceMode) =>
		({
			url: new URL(`https://crm.test/conversations${qs}`),
			platform: { env: { DB: db } },
			locals: { user: userIn(mode) }
		}) as any;

	it('the loader opens on the mode default tab', async () => {
		const email = (await conversationsLoad(ev('', 'email'))) as any;
		expect(email.filter).toBe('all');
		expect(email.defaultFilter).toBe('all');
		const crm = (await conversationsLoad(ev('', 'crm'))) as any;
		expect(crm.filter).toBe('awaiting');
		expect(crm.defaultFilter).toBe('awaiting');
		expect(((await conversationsLoad(ev('', 'sales'))) as any).filter).toBe('awaiting');
		expect(((await conversationsLoad(ev('?filter=all', 'crm'))) as any).filter).toBe('all');
		expect(((await conversationsLoad(ev('?filter=sent', 'sales'))) as any).filter).toBe('sent');
	});
});

describe('Search palette', () => {
	it('group order per mode', () => {
		const keys = (m: WorkspaceMode) => searchGroupsFor(m).map((g) => g.key);
		expect(searchGroupsFor('email')).toEqual(SEARCH_GROUPS);
		expect(searchGroupsFor(null)).toEqual(SEARCH_GROUPS);
		expect(keys('crm')).toEqual(['contacts', 'companies', 'campaigns', 'automations']);
		expect(keys('sales')).toEqual(['contacts', 'companies', 'automations', 'campaigns']);
	});
});

describe('Tour', () => {
	it('each mode has its own welcome sentence naming the switch; steps are unchanged', () => {
		const sentences = (['email', 'crm', 'sales'] as const).map((m) => tourWelcomeSentence(m));
		expect(new Set(sentences).size).toBe(3);
		for (const s of sentences) expect(s).toContain('upper right');
		expect(tourWelcomeSentence('crm')).toContain('CRM mode');
		expect(tourWelcomeSentence('sales')).toContain('pipeline');
		expect(tourStepsFor('email')).toEqual(STEPS);
	});
});

describe('Pipeline summary', () => {
	async function stageOf(kind: 'open' | 'won' | 'lost'): Promise<number> {
		const row = await db.prepare('SELECT id FROM pipeline_stages WHERE kind = ? ORDER BY position LIMIT 1').bind(kind).first<{ id: number }>();
		return row!.id;
	}
	async function card(name: string, stageId: number, entered: string, value: number | null = null, archived = false) {
		const c = await db
			.prepare('INSERT INTO contacts (email, archived_at) VALUES (?, ?) RETURNING id')
			.bind(`${PREFIX}${name}@example.test`, archived ? '2029-12-01 00:00:00' : null)
			.first<{ id: number }>();
		await db
			.prepare('INSERT INTO pipeline_cards (contact_id, stage_id, value, entered_stage_at) VALUES (?, ?, ?, ?)')
			.bind(c!.id, stageId, value, entered)
			.run();
		// #888: Won this month reads the pipeline history (Win rate's rule): add the card's moves.
		const open = await stageOf('open');
		const move = (from: number | null, to: number, at: string) =>
			db
				.prepare(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, ?, ?, 'user', ?)`)
				.bind(c!.id, from, to, at)
				.run();
		if (stageId === open) await move(null, stageId, entered);
		else {
			await move(null, open, '2029-01-01 00:00:00');
			await move(open, stageId, entered);
		}
	}

	beforeEach(async () => {
		await db.batch([
			db.prepare('DELETE FROM pipeline_history'),
			db.prepare('DELETE FROM pipeline_cards'),
			db.prepare('DELETE FROM contacts WHERE email LIKE ?').bind(`${PREFIX}%`)
		]);
	});

	it('counts open cards more than 30 days in their stage as stalled', async () => {
		const now = new Date('2030-01-31T12:00:00Z');
		const open = await stageOf('open');
		await card('fresh', open, '2030-01-30 00:00:00', 100);
		await card('edge', open, '2030-01-01 13:00:00', 50); // 29.96 days
		await card('old', open, '2029-11-01 00:00:00', 200);
		await card('won-old', await stageOf('won'), '2029-01-01 00:00:00', 900);
		await card('lost-old', await stageOf('lost'), '2029-01-01 00:00:00');
		const s = await loadPipelineSummary(db, now);
		expect(STALLED_DAYS).toBe(30);
		expect(s.stalled_count).toBe(1);
		expect(s.open_count).toBe(3);
		expect(s.open_value).toBe(350);
	});

	it('one source with the Sales Dashboard: open deals of active contacts, won = the month in Settings → Timezone', async () => {
		const now = new Date('2030-03-01T00:30:00Z');
		// #888: Won this month uses the local month; UTC here so the first second of March is March.
		await db.prepare(`INSERT OR REPLACE INTO app_state (key, value) VALUES ('timezone', 'UTC')`).run();
		const open = await stageOf('open');
		const won = await stageOf('won');
		await card('open', open, '2030-02-27 00:00:00', 100);
		await card('stalled', open, '2030-01-01 00:00:00', 20);
		await card('arch-open', open, '2029-01-01 00:00:00', 70, true); // archived: not open, not stalled
		await card('won-this', won, '2030-03-01 00:00:00', 300); // first second of the UTC month
		await card('won-last', won, '2030-02-28 23:59:59', 400); // last month
		await card('arch-won', won, '2030-03-01 00:10:00', 900, true); // archived: a closed deal still counts (#888)
		const s = await loadPipelineSummary(db, now);
		const sales = await salesDashboardFor(db, 'sales', now);
		await db.prepare(`DELETE FROM app_state WHERE key = 'timezone'`).run();
		// #788 added weighted_value / weighted_excluded (tests/pipeline-deal-fields-788.test.ts).
		expect(s).toMatchObject({ open_count: 2, open_value: 120, won_month_count: 2, won_month_value: 1200, stalled_count: 1 });
		expect(sales?.summary).toEqual(s);
		expect(sales?.stalled).toBe(s.stalled_count);
	});

	const ev = (mode: WorkspaceMode) =>
		({
			url: new URL('https://crm.test/pipeline'),
			platform: { env },
			params: {},
			locals: { user: userIn(mode) },
			cookies: { get: () => undefined, set: () => {} }
		}) as any;

	it('the strip is loaded only in Sales mode', async () => {
		expect(((await pipelineLoad(ev('email'))) as any).summary).toBeNull();
		expect(((await pipelineLoad(ev('crm'))) as any).summary).toBeNull();
		const sales = (await pipelineLoad(ev('sales'))) as any;
		expect(sales.summary).toMatchObject({ open_count: 0, stalled_count: 0 });
	});
});
