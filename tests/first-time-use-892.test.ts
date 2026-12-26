// #892: first-time use. Pages say what they are for and what to do next; no figure changes.
import { beforeAll, describe, it, expect } from 'vitest';
import { applyD1Migrations, env } from 'cloudflare:test';
import { groupKindHelp, GROUP_KIND_HELP } from '../src/lib/group-kind-help';
import { accountDay, accountTime, timeIn } from '../src/lib/account-time';
import { ANSWERED_REPORTS, reportAnswer } from '../src/lib/report-answer';
import { firstTouchGroups } from '../src/lib/report-groups';
import type { ReportSpec } from '../src/lib/report-spec';
import type { ReportResult } from '../src/lib/server/reports/engine';
import { BUILT_IN_REPORTS, builtInsFor, resolveParams, runBuiltIn } from '../src/lib/server/reports/builtins';
import { blocksForEditor, renderTemplatePreview } from '../src/lib/server/templates';
import { loadContactsOverview } from '../src/lib/server/contacts-overview';
import { parseContactsFilter } from '../src/lib/server/contacts-query';
import { statusLine } from '../src/lib/automation-editor';
import overviewSrc from '../src/lib/components/ContactsOverview.svelte?raw';
import reportResultsSrc from '../src/lib/components/ReportResults.svelte?raw';
import pickerSrc from '../src/lib/components/automations/TriggerTypePicker.svelte?raw';
import dashboardSrc from '../src/routes/+page.svelte?raw';
import layoutSrc from '../src/routes/+layout.svelte?raw';
import formsSrc from '../src/routes/forms/+page.svelte?raw';
import pagesSrc from '../src/routes/pages/+page.svelte?raw';
import companySrc from '../src/routes/companies/[id]/+page.svelte?raw';
import contactSrc from '../src/routes/contacts/[id]/+page.svelte?raw';
import campaignSrc from '../src/routes/campaign/[id]/+page.svelte?raw';
import reportsPageSrc from '../src/routes/reports/+page.svelte?raw';
import audiencePickerSrc from '../src/lib/components/AudiencePicker.svelte?raw';
import apiSrc from '../src/lib/server/reports/api.ts?raw';
import csvViewSrc from '../src/lib/report-view.ts?raw';
import settingsSrc from '../src/routes/settings/+page.svelte?raw';
import engineSrc from '../src/lib/server/reports/engine.ts?raw';

const db = (env as any).DB as D1Database;
const NOW = '2026-12-25 12:00:00';

describe('contacts overview (#892)', () => {
	it('opens as one row of tiles and remembers "show charts"', () => {
		expect(overviewSrc).toContain('const COMPACT_TILES = 4;');
		expect(overviewSrc).toContain("let open = $state(false);");
		expect(overviewSrc).toContain("localStorage.getItem(LS_KEY) === 'open'");
		expect(overviewSrc).toContain('Show charts and activity');
		expect(overviewSrc).toContain('hidden: unsubscribed or archived');
	});
});

describe('group kind sentences (#892)', () => {
	it('one plain sentence for lists, segments and tags', () => {
		for (const k of ['list', 'segment', 'tag']) expect(groupKindHelp(k).length).toBeGreaterThan(20);
		expect(groupKindHelp('nope')).toBe('');
		expect(Object.values(GROUP_KIND_HELP).join(' ')).not.toMatch(/—/);
	});
	it('the menu keeps Contacts highlighted on list, segment and tag pages', () => {
		expect(layoutSrc).toContain("if (href === '/contacts') return /^\\/(contacts|lists\\/|groups\\/)/.test(page.url.pathname);");
	});
});

describe('account time zone (#892)', () => {
	it('shows a stored UTC time in the zone', () => {
		expect(accountTime('2026-12-25 12:00:00', 'America/Los_Angeles')).toBe('2026-12-25 04:00');
		expect(accountTime('2026-12-25 12:00:00', 'UTC')).toBe('2026-12-25 12:00');
		expect(accountTime(null, 'UTC')).toBe('');
		expect(accountTime('not a date', 'UTC')).toBe('not a date');
	});
	it('contact and campaign pages no longer print UTC times', () => {
		for (const src of [contactSrc, campaignSrc]) {
			expect(src).toContain('accountTime(v, data.tz)');
			expect(src).not.toMatch(/\} UTC/);
		}
	});
});

describe('automation draft line (#892)', () => {
	const base = { status: 'draft', since: null, waiting: 0, nextRunAt: null, now: NOW };
	it('says what is missing, and nothing once steps and a trigger exist', () => {
		expect(statusLine(base).meaning).toBe('Nothing runs yet. Add steps and a trigger, then activate.');
		expect(statusLine({ ...base, stepCount: 2, triggerCount: 1 }).meaning).not.toContain('Add steps');
		expect(statusLine({ ...base, stepCount: 2, triggerCount: 0 }).meaning).toContain('Add a trigger');
		expect(statusLine({ ...base, stepCount: 0, triggerCount: 1 }).meaning).toBe('Nothing runs yet. Add steps, then activate.');
	});
	it('choosing a trigger brings its settings into view', () => {
		expect(pickerSrc).toContain('scrollIntoView');
		expect(pickerSrc).toContain('onclick={() => pick(i, false, true)}');
	});
});

describe('plain words on everyday pages (#892)', () => {
	it('no config names or status codes', () => {
		expect(dashboardSrc).not.toContain('triggers.crons');
		expect(dashboardSrc).not.toContain('CRON_KEY');
		for (const src of [formsSrc, pagesSrc]) expect(src).not.toContain('drafts 404');
		for (const src of [companySrc, contactSrc]) expect(src).not.toContain('No Timing project attached');
	});
	it('the Dashboard setup notice gives no count that could differ from Settings → Setup', () => {
		expect(dashboardSrc).not.toContain('{data.setupAttention} required');
		expect(dashboardSrc).toContain("Setup isn't finished");
	});
});

describe('reports (#892)', () => {
	it('comparison columns are behind one switch, off by default', () => {
		expect(reportResultsSrc).toContain('let showCompare = $state(false);');
		expect(reportResultsSrc).toContain('const tableCmp = $derived(showCompare ? perRow : null);');
		expect(reportResultsSrc).toContain('Show the comparison');
	});
	it('the library keeps its search and folder on Back', () => {
		expect(reportsPageSrc).toContain("snapshot({");
		expect(reportsPageSrc).toContain('capture: () => ({ query, folder })');
	});
	it('pipeline stages come in funnel order', () => {
		expect(engineSrc).toContain("ORDER BY MIN(ps.position) ASC, g ASC");
	});
	it('compose marks broken segments', () => {
		expect(audiencePickerSrc).toContain('broken: fix its rules first');
	});
});

describe('new installs (#892, migration 0167)', () => {
	it('a fresh database gets lead score bands with their own words', async () => {
		const row = await db.prepare("SELECT bands FROM score_defs WHERE slug = 'lead-score'").first<{ bands: string }>();
		const labels = (JSON.parse(row!.bands) as { label: string }[]).map((b) => b.label);
		expect(labels).toEqual(['Sales-ready', 'Interested', 'Aware']);
		for (const word of ['Hot', 'Warm', 'Cool', 'Cold']) expect(labels).not.toContain(word);
	});
	it('and a plain starter template', async () => {
		const row = await db.prepare("SELECT kind, blocks FROM templates WHERE name = 'Simple letter'").first<{ kind: string; blocks: string }>();
		expect(row?.kind).toBe('builder');
		const types = (JSON.parse(row!.blocks) as { type: string }[]).map((b) => b.type);
		expect(types).toEqual(['paragraph', 'content', 'paragraph']);
	});
});

describe('migration 0167 on an install with data (#892)', () => {
	const SEEDED = '[{"label":"Sales-ready","min":50},{"label":"Warm","min":20},{"label":"Cool","min":1}]';
	const fresh = (env as any).MIGRATE_DB as D1Database;
	const all = (env as any).TEST_MIGRATIONS as { name: string; queries: string[] }[];
	const mine = all.find((m) => m.name.startsWith('0167'))!;
	const run0167 = async () => {
		for (const q of mine.queries) await fresh.prepare(q).run();
	};
	const state = async () => ({
		bands: (await fresh.prepare(`SELECT bands FROM score_defs WHERE slug = 'lead-score'`).first<{ bands: string }>())!.bands,
		templates: (await fresh.prepare(`SELECT COUNT(*) AS n FROM templates WHERE name = 'Simple letter'`).first<{ n: number }>())!.n
	});

	beforeAll(async () => {
		await applyD1Migrations(fresh, all.filter((m) => m.name < '0167') as any);
	});

	it('changes nothing when a contact or a campaign exists, and never edited bands', async () => {
		expect(await state()).toEqual({ bands: SEEDED, templates: 0 });
		await fresh.prepare(`INSERT INTO contacts (email) VALUES ('m892@x.example')`).run();
		await run0167();
		expect(await state()).toEqual({ bands: SEEDED, templates: 0 });
		await fresh.prepare(`DELETE FROM contacts`).run();
		await fresh.prepare(`INSERT INTO campaigns (subject, body_md, body_html, from_email) VALUES ('S', 'b', 'b', 'team@ourco.example')`).run();
		await run0167();
		expect(await state()).toEqual({ bands: SEEDED, templates: 0 });
		await fresh.prepare(`DELETE FROM campaigns`).run();
		// Bands someone already changed stay as they are, on an empty install too.
		const own = '[{"label":"Mine","min":10}]';
		await fresh.prepare(`UPDATE score_defs SET bands = ? WHERE slug = 'lead-score'`).bind(own).run();
		await run0167();
		expect(await state()).toEqual({ bands: own, templates: 1 });
		// Twice adds no second template.
		await run0167();
		expect((await state()).templates).toBe(1);
	});

	it('the starter template opens in the editor and renders as an email, with nothing left to replace', async () => {
		const t = (await db.prepare(`SELECT * FROM templates WHERE name = 'Simple letter'`).first<any>())!;
		const blocks = blocksForEditor(t.blocks, { allowContent: true });
		expect(blocks.map((b) => b.type)).toEqual(['paragraph', 'content', 'paragraph']);
		const html = await renderTemplatePreview(db, t);
		expect(html).toContain('Thanks for reading.');
		expect(html).toContain('Hi ');
		// Unbranded: no logo or image, no button, no link of its own, no colour or canvas set.
		expect(blocks.some((b) => ['image', 'logo', 'button', 'social'].includes(b.type))).toBe(false);
		expect(t.blocks).not.toMatch(/https?:|"href"|"link"|"src"|colou?r|background|#[0-9a-f]{3,8}\b/i);
		expect(t.canvas ?? null).toBeNull();
	});
});

// --- reports: the sentence at the top, and one line per source ---------------------------------

type Col = [key: string, format: string, label?: string];
function result(columns: Col[], rows: Record<string, unknown>[], more: Partial<ReportResult> = {}): ReportResult {
	return { columns: columns.map(([key, format, label]) => ({ key, label: label ?? key, format, definition: '' })) as any, rows, total: rows.length, truncated: false, ...more };
}
const SPEC = { entity: 'contacts', columns: ['contacts'], filters: { match: 'all', rules: [] }, limit: 100 } as unknown as ReportSpec;

describe('the sentence at the top (#892)', () => {
	const stages = (rows: [string, number | null][], more: Partial<ReportResult> = {}) =>
		result([['pipeline_stage', 'text'], ['cards', 'count', 'Cards']], rows.map(([pipeline_stage, cards]) => ({ pipeline_stage, cards })), more);

	it('names the leading row with the value the table shows', () => {
		expect(reportAnswer('pipeline-by-stage', SPEC, stages([['Lead', 2], ['Won', 9]]))).toBe('“Won” has the most deals: 9.');
	});
	it('says ties, and needs a value above zero', () => {
		expect(reportAnswer('pipeline-by-stage', SPEC, stages([['Lead', 3], ['Won', 3]]))).toBe('“Lead” and “Won” are level on the most deals: 3 each.');
		expect(reportAnswer('pipeline-by-stage', SPEC, stages([['A', 3], ['B', 3], ['C', 3]]))).toBe('3 rows are level on the most deals: 3 each.');
		expect(reportAnswer('pipeline-by-stage', SPEC, stages([['Lead', 0], ['Won', null]]))).toBeNull();
		expect(reportAnswer('pipeline-by-stage', SPEC, stages([]))).toBeNull();
	});
	it('claims no leader it can’t know: an unnamed row, or a cut list not in that order', () => {
		expect(reportAnswer('pipeline-by-stage', SPEC, stages([['', 9], ['Won', 1]]))).toBeNull();
		expect(reportAnswer('pipeline-by-stage', SPEC, stages([['Lead', 1], ['Won', 9]], { truncated: true, total: 40 }))).toBeNull();
		expect(reportAnswer('pipeline-by-stage', SPEC, stages([['Won', 9], ['Lead', 1]], { truncated: true, total: 40 }))).toBe('“Won” has the most deals: 9.');
	});
	it('stays silent on a setup state, a report that explains it is empty, and one with no honest sentence', () => {
		const rows = stages([['Won', 9]]);
		expect(reportAnswer('pipeline-by-stage', SPEC, { ...rows, setup: { text: 'x', href: '/', link: 'y' } })).toBeNull();
		expect(reportAnswer('pipeline-by-stage', SPEC, { ...rows, rows: [], total: 0, emptyText: 'Nothing.' })).toBeNull();
		expect(reportAnswer('list-growth', SPEC, rows)).toBeNull();
	});
	it('win rate: nothing closed is said as such, never as 0%', () => {
		const cols: Col[] = [['scope', 'text'], ['won', 'count'], ['lost', 'count'], ['win_rate', 'pct']];
		expect(reportAnswer('win-rate', SPEC, result(cols, [{ scope: 'x', won: 4, lost: 6, win_rate: 40 }]))).toBe('4 won and 6 lost: a 40% win rate.');
		expect(reportAnswer('win-rate', SPEC, result(cols, [{ scope: 'x', won: 0, lost: 0, win_rate: null }]))).toBe('No deals were closed in this range.');
	});
	it('a list says how many, unless the app could not read them all', () => {
		const cols: Col[] = [['email', 'text']];
		expect(reportAnswer('never-opened', SPEC, result(cols, [{ email: 'a@x.example' }], { total: 230, truncated: true }))).toBe('230 contacts sent at least 3 emails never opened or clicked one.');
		expect(reportAnswer('never-opened', SPEC, result(cols, [{ email: 'a@x.example' }], { truncated: true }))).toBeNull();
		expect(reportAnswer('never-opened', SPEC, result(cols, []))).toBe('No contacts match.');
	});
	it('a grouped builder report names the top row of its sorted column; by week, a list and a rate have none', () => {
		const r = result([['source', 'text'], ['contacts', 'count', 'Contacts'], ['open_rate', 'pct', 'Open rate']], [{ source: 'form', contacts: 3, open_rate: 90 }, { source: 'api', contacts: 7, open_rate: 1 }]);
		expect(reportAnswer(null, { ...SPEC, groupBy: 'source' } as any, r)).toBe('“api” has the highest “Contacts”: 7.');
		expect(reportAnswer(null, SPEC, r)).toBeNull();
		expect(reportAnswer(null, { ...SPEC, groupBy: 'week' } as any, r)).toBeNull();
		expect(reportAnswer(null, { ...SPEC, groupBy: 'source' } as any, { ...r, columns: r.columns.filter((c) => c.key !== 'contacts') })).toBeNull();
	});
	it('every entry is a built-in, and the ones without a sentence are the ones the docs list', () => {
		const keys = BUILT_IN_REPORTS.map((d) => d.key);
		expect(ANSWERED_REPORTS.filter((k) => !keys.includes(k))).toEqual([]);
		expect(keys.filter((k) => !ANSWERED_REPORTS.includes(k)).sort()).toEqual(
			['automation-dropoff', 'client-github-trend', 'client-hours-trend', 'list-growth', 'pipeline-value-history', 'signup-cohorts']
		);
	});
	it('every built-in runs through it for an admin and a member, and a member’s sentence needs no money column', async () => {
		const now = new Date('2026-12-20T12:00:00Z');
		for (const role of ['admin', 'member'] as const) {
			for (const def of await builtInsFor(db, { role })) {
				const r = await runBuiltIn(db, def, resolveParams(def, new URLSearchParams(), now), { role }, now);
				const text = reportAnswer(def.key, def.spec(resolveParams(def, new URLSearchParams(), now), { role }), r);
				expect(text === null || (/\.$/.test(text) && !/undefined|null|NaN|—/.test(text)), `${def.key}: ${text}`).toBe(true);
				if (role === 'member') {
					expect(r.columns.filter((c) => c.format === 'currency').map((c) => `${def.key}.${c.key}`)).toEqual([]);
					// Any money in the rows is dropped before the sentence sees them: same words without it.
					const money = { ...r, rows: r.rows.map((row) => ({ ...row, value: 987654, outstanding: 987654 })) };
					expect(reportAnswer(def.key, SPEC, money) ?? '').not.toContain('987');
				}
			}
		}
	});
	it('is written on the page only', () => {
		expect(reportResultsSrc).toContain('{#if answer}<p class="answer">{answer}</p>{/if}');
		for (const src of [apiSrc, csvViewSrc, engineSrc]) expect(src).not.toContain('reportAnswer');
	});
});

describe('Revenue by first touch: one line per source (#892)', () => {
	const cols = (money: boolean): Col[] => [
		['channel', 'text'], ['won_deals', 'count'], ['share', 'pct'],
		...(money ? ([['value', 'currency'], ['value_known', 'count'], ['avg_value', 'currency']] as Col[]) : []),
		['new_contacts', 'count'], ['new_won', 'count'], ['new_rate', 'pct']
	];
	const line = (channel: string, won: number, share: number, value: number, known: number, added: number, addedWon: number, money: boolean) => ({
		channel, won_deals: won, share,
		...(money ? { value, value_known: known, avg_value: known ? value / known : null } : {}),
		new_contacts: added, new_won: addedWon, new_rate: added ? Math.round((addedWon / added) * 1000) / 10 : null
	});
	const make = (money = true) =>
		result(cols(money), [
			line('Import (source: import)', 3, 30, 1000, 1, 4, 1, money),
			line('Form: Spring', 2, 20, 900, 2, 5, 1, money),
			line('Form', 2, 20, 0, 0, 0, 0, money),
			line('Import (source: csv)', 1, 10, 500, 1, 6, 0, money),
			line('webinar', 1, 10, 0, 0, 0, 0, money),
			line('Unknown', 1, 10, 50, 1, 2, 0, money)
		], { rowKeys: ['s:import', 's:form|f:3', 's:form', 's:csv', 's:webinar', 's:'] });
	const KEY = 'revenue-by-first-touch';

	it('adds rows of one source together, keeps the totals, and works rates out from the sums', () => {
		const r = make();
		const before = JSON.stringify(r);
		const groups = firstTouchGroups(KEY, r)!;
		expect(groups.map((g) => [g.source, g.rows])).toEqual([['Import', [0, 3]], ['Form', [1, 2]], ['webinar', [4]], ['Unknown', [5]]]);
		expect(groups[0]!.row).toEqual({ channel: 'Import', won_deals: 4, share: 40, value: 1500, value_known: 2, avg_value: 750, new_contacts: 10, new_won: 1, new_rate: 10 });
		expect(groups[1]!.row.new_rate).toBe(20);
		for (const key of ['won_deals', 'value', 'value_known', 'new_contacts', 'new_won']) {
			const add = (rows: Record<string, unknown>[]) => rows.reduce((n, row) => n + Number(row[key]), 0);
			expect(add(groups.map((g) => g.row)), key).toBe(add(r.rows));
		}
		// The result itself (what the CSV, the API and the assistant read) is untouched.
		expect(JSON.stringify(r)).toBe(before);
		expect(reportAnswer(KEY, SPEC, r)).toBe('“Import” and “Form” are level on the most won deals: 4 each.');
	});
	it('a member’s lines hold no money field', () => {
		for (const g of firstTouchGroups(KEY, make(false))!) expect(Object.keys(g.row).filter((k) => /value/.test(k))).toEqual([]);
	});
	it('shows the rows as they are when some are folded into Other sources, and on any other report', () => {
		const r = make();
		r.rowKeys![5] = 'other';
		expect(firstTouchGroups(KEY, r)).toBeNull();
		expect(firstTouchGroups('revenue-by-last-touch', make())).toBeNull();
		expect(firstTouchGroups(null, make())).toBeNull();
	});
	it('compares a line with everything the source had before, rows only in the previous period included', () => {
		const m = (key: string, unit: 'percent' | 'points') => ({ key, label: key, format: unit === 'points' ? 'pct' : 'count', better: 'up', unit });
		const cell = (previous: number | null) => ({ previous, change: null });
		const r = make();
		r.compare = {
			mode: 'keyed', key: 'channel', incomplete: false,
			metrics: [m('won_deals', 'percent'), m('share', 'points')],
			rows: [1, 1, 0, 0, 0, 0].map((n) => ({ won_deals: cell(n), share: cell(n * 25) })),
			onlyPrevious: [
				{ label: 'Form: Old', rowKey: 's:form|f:9', current: {}, fields: {}, cells: { won_deals: cell(1), share: cell(25) } },
				{ label: 'API', rowKey: 's:api', current: {}, fields: {}, cells: { won_deals: cell(1), share: cell(25) } }
			]
		} as any;
		const [imported, form] = firstTouchGroups(KEY, r)!;
		expect(imported!.cells!.won_deals).toEqual({ previous: 1, change: 300 });
		expect(form!.previous).toEqual([0]);
		expect(form!.cells!.won_deals).toEqual({ previous: 2, change: 100 });
		expect(form!.cells!.share).toEqual({ previous: 50, change: -10 });
		// Not known for one part = not known for the line, never a short count.
		r.compare!.incomplete = true;
		expect(firstTouchGroups(KEY, r)![1]!.cells!.won_deals!.previous).toBeNull();
		// With the comparison hidden it plays no part.
		expect(firstTouchGroups(KEY, r, false)!.every((g) => g.cells === null && g.previous.length === 0)).toBe(true);
	});
});

describe('what the review of the first pass fixed (#892)', () => {
	it('New in period and the Growth chart each say the window they count', async () => {
		const o = await loadContactsOverview(db, parseContactsFilter(new URLSearchParams()), { period: '30d', tz: 'America/Los_Angeles', now: new Date('2026-12-25T12:00:00Z') });
		expect(o.tiles.find((t) => t.key === 'new')!.sub).toBe('added in the last 30 days, since 2026-11-26 (UTC)');
		expect(o.growth[0]!.start).toBe('2026-11-23');
		expect(overviewSrc).toContain('Added since {overview.growth[0].start}, by {overview.growthUnit}.');
	});
	it('a day on the contact page is the day in the account’s zone; the stored value is not touched', () => {
		expect(accountDay('2026-12-25 03:00:00', 'America/Los_Angeles')).toBe('2026-12-24');
		expect(accountDay('2026-12-25 03:00:00')).toBe('2026-12-25');
		expect(accountDay(null, 'UTC')).toBe('');
		expect(timeIn('2026-12-25 03:00:00', 'America/Los_Angeles')).toBe('2026-12-24 19:00');
		expect(timeIn('2026-12-25 03:00:00')).toBe('2026-12-25 03:00:00 UTC');
		// Nothing a form posts goes through the display helper.
		for (const src of [contactSrc, campaignSrc]) expect(src).not.toMatch(/(?:value|bind:value|min)=\{?[^>]{0,20}when\(/);
	});
	it('the chosen trigger’s settings scroll to the top, past hidden inputs, clear of the Save bar', () => {
		expect(pickerSrc).toContain('next.getClientRects().length === 0');
		expect(pickerSrc).toContain("block: 'start'");
	});
	it('pipeline stages come in board order from the engine', async () => {
		const def = BUILT_IN_REPORTS.find((d) => d.key === 'pipeline-by-stage')!;
		const stages = (await db.prepare(`SELECT id, name FROM pipeline_stages ORDER BY position`).all<{ id: number; name: string }>()).results;
		const people: number[] = [];
		for (const [i, s] of [...stages].reverse().entries()) {
			const c = await db.prepare(`INSERT INTO contacts (email) VALUES (?) RETURNING id`).bind(`f892-${i}@x.example`).first<{ id: number }>();
			people.push(c!.id);
			await db.prepare(`INSERT INTO pipeline_cards (contact_id, stage_id, entered_stage_at) VALUES (?, ?, ?)`).bind(c!.id, s.id, NOW).run();
		}
		const r = await runBuiltIn(db, def, resolveParams(def), { role: 'member' });
		expect(r.rows.map((row) => row.pipeline_stage)).toEqual(stages.map((s) => s.name));
		const ids = JSON.stringify(people);
		await db.prepare(`DELETE FROM pipeline_cards WHERE contact_id IN (SELECT value FROM json_each(?))`).bind(ids).run();
		await db.prepare(`DELETE FROM contacts WHERE id IN (SELECT value FROM json_each(?))`).bind(ids).run();
	});
	it('everyday pages name no secret or setting key', () => {
		expect(settingsSrc).not.toMatch(/INBOUND_KEY|POSTMARK_INBOUND_ADDRESS|INBOUND_FORWARD_FROM/);
		expect(dashboardSrc).not.toMatch(/heartbeat appears|Last tick was|check the heartbeat/);
	});
});
