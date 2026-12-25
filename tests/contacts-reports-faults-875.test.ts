// #875: four small faults found while reviewing #871 and #872.
// 1. A typed segment name is always a name (never a group id), and digits-only names are refused.
// 2. Every form on the Contacts page refreshes in place, so the filter, list and count stay.
// 3. Wins by email's "Deals with a value" counts only wins whose current card has a value.
// 4. The assistant's report list keeps the id and name of every report when it has to shorten.
// Review follow-ups: a tag name typed or picked for Remove tag / Add tag is always a name (bulk bar,
// Data API, report audience), Lost reasons counts only deals with a value, and long report names.
// One fixed clock: Date is faked to NOW and NOW is passed everywhere.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { actions as contactsActions } from '../src/routes/contacts/+page.server';
import { resolveSelection, runBulk, runBulkForm } from '../src/lib/server/contact-bulk';
import { winsByEmail } from '../src/lib/server/reports/outcomes';
import { builtInByKey, resolveParams, runBuiltIn } from '../src/lib/server/reports/builtins';
import { fitCatalog, LIST_REPORTS_MAX_CHARS, LIST_REPORTS_NAME_MAX, NAME_SHORTENED_MARKER } from '../src/lib/server/ai/tools/reports';
import { POST as bulkApi } from '../src/routes/api/v1/contacts/bulk/+server';
import { generateApiKey } from '../src/lib/server/api-keys';
import { syncLegacyTrigger } from './legacy-trigger';
import contactsPage from '../src/routes/contacts/+page.svelte?raw';
import overviewSource from '../src/lib/components/ContactsOverview.svelte?raw';
import bulkBarSource from '../src/lib/components/ContactBulkBar.svelte?raw';
import railSource from '../src/lib/components/GroupsRail.svelte?raw';

const db = (env as { DB: D1Database }).DB;
const PREFIX = 'crf875-';
const NOW = new Date('2026-06-15T19:00:00Z');
const DAY = 86_400_000;
/** A group id high enough that no other row in this file's database uses it. */
const HIGH_ID = 987654;

function at(days: number): string {
	return new Date(NOW.getTime() - days * DAY).toISOString().slice(0, 19).replace('T', ' ');
}

async function run(sql: string, ...binds: unknown[]) {
	await db.prepare(sql).bind(...binds).run();
}

async function id(sql: string, ...binds: unknown[]): Promise<number> {
	return (await db.prepare(sql).bind(...binds).first<{ id: number }>())!.id;
}

async function count(sql: string, ...binds: unknown[]): Promise<number> {
	return (await db.prepare(sql).bind(...binds).first<{ n: number }>())?.n ?? 0;
}

const MINE = `(SELECT id FROM contacts WHERE instr(email, '${PREFIX}') = 1)`;
const MY_LISTS = `(SELECT id FROM lists WHERE instr(lower(name), '${PREFIX}') = 1 OR id = ${HIGH_ID} OR name = '${HIGH_ID}')`;
const MY_AUTOS = `(SELECT id FROM automations WHERE instr(name, '${PREFIX}') = 1)`;

async function cleanup() {
	// Child rows before contacts and lists (foreign keys).
	await db.batch([
		db.prepare(`DELETE FROM automation_enrollment_events WHERE enrollment_id IN (SELECT id FROM automation_enrollments WHERE automation_id IN ${MY_AUTOS})`),
		db.prepare(`DELETE FROM automation_enrollments WHERE automation_id IN ${MY_AUTOS}`),
		db.prepare(`DELETE FROM automation_triggers WHERE automation_id IN ${MY_AUTOS}`),
		db.prepare(`DELETE FROM automation_steps WHERE automation_id IN ${MY_AUTOS}`),
		db.prepare(`DELETE FROM automations WHERE instr(name, '${PREFIX}') = 1`),
		db.prepare(`DELETE FROM list_members WHERE list_id IN ${MY_LISTS}`),
		db.prepare(`DELETE FROM list_members WHERE contact_id IN ${MINE}`),
		db.prepare(`DELETE FROM lists WHERE id IN ${MY_LISTS}`),
		db.prepare(`DELETE FROM events WHERE contact_id IN ${MINE}`),
		db.prepare(`DELETE FROM pipeline_history WHERE contact_id IN ${MINE}`),
		db.prepare(`DELETE FROM pipeline_cards WHERE contact_id IN ${MINE}`),
		db.prepare(`DELETE FROM pipeline_stages WHERE instr(name, '${PREFIX}') = 1`),
		db.prepare(`DELETE FROM contact_engagement WHERE contact_id IN ${MINE}`),
		db.prepare(`DELETE FROM contacts WHERE instr(email, '${PREFIX}') = 1`),
		db.prepare(`DELETE FROM api_keys WHERE label = '${PREFIX}key'`)
	]);
}

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	await cleanup();
});
afterEach(() => {
	vi.useRealTimers();
});
afterAll(async () => {
	await cleanup();
});

// --- 1. a typed name is a name ---

describe('a segment name typed on the Contacts page is always a name', () => {
	const admin = { id: 1, github_login: 'adm', role: 'admin', name: null, avatar_url: null };
	const SAVE = `${PREFIX}save-`;

	/** The group whose id is HIGH_ID, with one member and an active automation that starts on add. */
	async function groupWithHighId(): Promise<{ auto: number }> {
		await run(`INSERT INTO lists (id, name, kind) VALUES (?, ?, 'segment')`, HIGH_ID, `${PREFIX}Group with a high id`);
		const old = await id(`INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id`, `${SAVE}old@x.example`);
		await run(`INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)`, HIGH_ID, old);
		const auto = await id(
			`INSERT INTO automations (name, status, trigger_type, trigger_list_id) VALUES (?, 'active', 'list_added', ?) RETURNING id`,
			`${PREFIX}starts on add`,
			HIGH_ID
		);
		await syncLegacyTrigger(db, auto);
		await run(
			`INSERT INTO automation_steps (automation_id, position, delay_before_seconds, type, subject, body_md, from_email)
			 VALUES (?, 0, 3600, 'email', 'Holding', 'body', 'sender@app.example')`,
			auto
		);
		for (const who of ['a', 'b']) await run(`INSERT INTO contacts (email, subscribed) VALUES (?, 1)`, `${SAVE}${who}@x.example`);
		return { auto };
	}

	async function save(fields: Record<string, string>): Promise<any> {
		const fd = new FormData();
		for (const [k, v] of Object.entries({ q: SAVE, live: '0', ...fields })) fd.set(k, v);
		return (contactsActions as any).saveView({
			platform: { env },
			locals: { user: admin },
			request: new Request('https://app.test/contacts?/saveView', { method: 'POST', body: fd })
		});
	}

	it('Save as segment refuses a digits-only name on an ordinary save: nobody is added or enrolled', async () => {
		const { auto } = await groupWithHighId();
		const lists = await count(`SELECT COUNT(*) AS n FROM lists`);
		for (const typed of [String(HIGH_ID), ` ${HIGH_ID} `, `0${HIGH_ID}`]) {
			for (const live of ['0', '1']) {
				const r = await save({ new_segment: typed, live });
				expect(r.status).toBe(400);
				expect(r.data.bulkError).toBe('Use a name with letters in it, not only digits.');
				expect(r.data.viewSaved).toBe(true);
			}
		}
		expect(await count(`SELECT COUNT(*) AS n FROM lists`)).toBe(lists);
		expect(await count(`SELECT COUNT(*) AS n FROM list_members WHERE list_id = ?`, HIGH_ID)).toBe(1);
		expect(await count(`SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?`, auto)).toBe(0);
	});

	it('a name with letters still saves a snapshot, as before', async () => {
		await groupWithHighId();
		const name = `${PREFIX}Seg ${HIGH_ID}`;
		const r = await save({ new_segment: name });
		expect(r.bulkSuccess).toBeTruthy();
		const made = await db.prepare(`SELECT id, kind FROM lists WHERE name = ?`).bind(name).first<{ id: number; kind: string }>();
		expect(made?.kind).toBe('segment');
		expect(made!.id).not.toBe(HIGH_ID);
		expect(await count(`SELECT COUNT(*) AS n FROM list_members WHERE list_id = ?`, HIGH_ID)).toBe(1);
	});

	it('the bulk bar looks up a typed new segment or list name as a name, never as an id', async () => {
		const { auto } = await groupWithHighId();
		const query = { sql: `SELECT id FROM contacts WHERE instr(email, ?) = 1 AND instr(email, 'old@') = 0`, binds: [SAVE] };
		for (const [action, field] of [
			['add_segment', 'new_segment'],
			['add_list', 'new_list']
		] as const) {
			const fd = new FormData();
			fd.set('all', '1');
			fd.set(field, String(HIGH_ID));
			const out = await runBulkForm(db, fd, action, { query: () => query });
			expect(out.ok).toBe(true);
		}
		// Nobody joined the group whose id is that number, and its automation started for nobody.
		expect(await count(`SELECT COUNT(*) AS n FROM list_members WHERE list_id = ?`, HIGH_ID)).toBe(1);
		expect(await count(`SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?`, auto)).toBe(0);
		// The typed text became a group of that name.
		const named = await db.prepare(`SELECT kind FROM lists WHERE name = ? ORDER BY kind`).bind(String(HIGH_ID)).all<{ kind: string }>();
		expect(named.results.map((r) => r.kind)).toEqual(['list', 'segment']);
	});

	it('an id picked from a list (not typed) still resolves by id through runBulk', async () => {
		await groupWithHighId();
		const sel = await resolveSelection(db, { query: { sql: `SELECT id FROM contacts WHERE instr(email, ?) = 1`, binds: [`${SAVE}a@`] } });
		expect(sel.ok).toBe(true);
		if (!sel.ok) return;
		const byId = await runBulk(db, sel, { action: 'add_segment', group: HIGH_ID });
		expect(byId.ok).toBe(true);
		expect(await count(`SELECT COUNT(*) AS n FROM list_members WHERE list_id = ?`, HIGH_ID)).toBe(2);
	});
});

// --- 1b. a tag name is a name ---

describe('a tag name for Remove tag or Add tag is always a name, never a tag id', () => {
	const TAGS = `${PREFIX}tag-`;
	const NAME = String(HIGH_ID);

	/** The tag whose id is HIGH_ID (one member, a "Tag is removed" and a "Tag is added" automation),
	 *  and the tag NAMED that number (two members, its own "Tag is removed" automation). */
	async function tags(): Promise<{ named: number; members: number[]; other: number; removedOther: number; addedOther: number; removedNamed: number }> {
		await run(`INSERT INTO lists (id, name, kind) VALUES (?, ?, 'tag')`, HIGH_ID, `${PREFIX}Tag with a high id`);
		const named = await id(`INSERT INTO lists (name, kind) VALUES (?, 'tag') RETURNING id`, NAME);
		const members: number[] = [];
		for (const who of ['a', 'b']) {
			const c = await id(`INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id`, `${TAGS}${who}@x.example`);
			members.push(c);
			// Both contacts carry both tags, so a wrong lookup would really take the other tag off.
			await run(`INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)`, named, c);
			await run(`INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)`, HIGH_ID, c);
		}
		const other = await id(`INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id`, `${TAGS}other@x.example`);
		await run(`INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)`, HIGH_ID, other);
		const auto = async (label: string, type: string, listId: number) => {
			const a = await id(
				`INSERT INTO automations (name, status, trigger_type, trigger_list_id, reentry) VALUES (?, 'active', ?, ?, 'multiple') RETURNING id`,
				`${PREFIX}${label}`,
				type,
				listId
			);
			await syncLegacyTrigger(db, a);
			await run(
				`INSERT INTO automation_steps (automation_id, position, delay_before_seconds, type, subject, body_md, from_email)
				 VALUES (?, 0, 3600, 'email', 'Holding', 'body', 'sender@app.example')`,
				a
			);
			return a;
		};
		return {
			named,
			members,
			other,
			removedOther: await auto('other tag removed', 'tag_removed', HIGH_ID),
			addedOther: await auto('other tag added', 'list_added', HIGH_ID),
			removedNamed: await auto('named tag removed', 'tag_removed', named)
		};
	}

	const passes = (automation: number) => count(`SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?`, automation);
	const members = (listId: number) => count(`SELECT COUNT(*) AS n FROM list_members WHERE list_id = ?`, listId);

	async function apiCall(body: unknown): Promise<{ status: number; body: any }> {
		const k = await generateApiKey();
		await run(`INSERT INTO api_keys (label, token_hash, token_prefix, token_last4, scope) VALUES (?, ?, ?, ?, 'read_write')`, `${PREFIX}key`, k.tokenHash, k.prefix, k.last4);
		const url = new URL('https://app.test/api/v1/contacts/bulk');
		const res = await bulkApi({
			request: new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${k.token}` }, body: JSON.stringify(body) }),
			platform: { env },
			url,
			params: {}
		} as any);
		return { status: res.status, body: JSON.parse(await res.text()) };
	}

	it('the Data API remove_tag with a digits-only name removes the tag with that name only', async () => {
		const t = await tags();
		const r = await apiCall({ action: 'remove_tag', tag: NAME, ids: t.members });
		expect(r.status).toBe(200);
		expect(r.body.data).toMatchObject({ affected: 2 });
		expect(await members(t.named)).toBe(0);
		// The tag whose id is that number keeps every member, and its "Tag is removed" starts nobody.
		expect(await members(HIGH_ID)).toBe(3);
		expect(await passes(t.removedOther)).toBe(0);
		// The tag that was really removed fires its own trigger.
		expect(await passes(t.removedNamed)).toBe(2);
	});

	it('the bulk bar Remove tag posts the name and removes the tag with that name only', async () => {
		const t = await tags();
		const fd = new FormData();
		for (const c of t.members) fd.append('contact_ids', String(c));
		fd.set('tag', NAME);
		const out = await runBulkForm(db, fd, 'remove_tag', { query: () => ({ sql: 'SELECT 0', binds: [] }) });
		expect(out.ok).toBe(true);
		if (!out.ok) return;
		expect(out.removedTag?.id).toBe(t.named);
		expect(await members(t.named)).toBe(0);
		expect(await members(HIGH_ID)).toBe(3);
	});

	it('a name that matches no tag removes nothing, even when a tag has that number as its id', async () => {
		const t = await tags();
		// No tag is named that number any more (renamed, as its automation still points at it).
		await run(`UPDATE lists SET name = ? WHERE id = ?`, `${PREFIX}renamed`, t.named);
		const sel = await resolveSelection(db, { ids: t.members });
		expect(sel.ok).toBe(true);
		if (!sel.ok) return;
		const out = await runBulk(db, sel, { action: 'remove_tag', tag: ` ${NAME} ` });
		expect(out.ok).toBe(false);
		if (out.ok) return;
		expect(out.status).toBe(404);
		expect(await members(HIGH_ID)).toBe(3);
		expect((await apiCall({ action: 'remove_tag', tag: NAME, ids: t.members })).status).toBe(404);
		expect(await members(HIGH_ID)).toBe(3);
		expect(await passes(t.removedOther)).toBe(0);
	});

	it('a tag id passed as a number still removes that tag', async () => {
		const t = await tags();
		const sel = await resolveSelection(db, { ids: [t.other] });
		expect(sel.ok).toBe(true);
		if (!sel.ok) return;
		const out = await runBulk(db, sel, { action: 'remove_tag', tag: HIGH_ID });
		expect(out.ok).toBe(true);
		expect(await members(HIGH_ID)).toBe(2);
	});

	it('Add tag with a digits-only name uses the tag with that name, or creates it, never the tag with that id', async () => {
		const t = await tags();
		const fresh = await id(`INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id`, `${TAGS}fresh@x.example`);
		const r = await apiCall({ action: 'add_tag', tag: NAME, ids: [fresh] });
		expect(r.status).toBe(200);
		expect(r.body.data).toMatchObject({ affected: 1 });
		expect(await count(`SELECT COUNT(*) AS n FROM list_members WHERE list_id = ? AND contact_id = ?`, t.named, fresh)).toBe(1);
		expect(await members(HIGH_ID)).toBe(3);
		expect(await passes(t.addedOther)).toBe(0);
		// With no tag of that name yet, the name is created as a new tag.
		await run(`UPDATE lists SET name = ? WHERE id = ?`, `${PREFIX}renamed`, t.named);
		const sel = await resolveSelection(db, { ids: [fresh] });
		expect(sel.ok).toBe(true);
		if (!sel.ok) return;
		const out = await runBulk(db, sel, { action: 'add_tag', tag: NAME });
		expect(out.ok).toBe(true);
		const made = await db.prepare(`SELECT id FROM lists WHERE name = ? AND kind = 'tag'`).bind(NAME).first<{ id: number }>();
		expect(made).toBeTruthy();
		expect(made!.id).not.toBe(HIGH_ID);
		expect(await count(`SELECT COUNT(*) AS n FROM list_members WHERE list_id = ? AND contact_id = ?`, made!.id, fresh)).toBe(1);
		expect(await members(HIGH_ID)).toBe(3);
		expect(await passes(t.addedOther)).toBe(0);
	});
});

// --- 2. forms keep the filter ---

describe('every form on the Contacts page refreshes in place', () => {
	it('the bulk bar, import, add contacts, activity size, save as segment and the rail use navigate: false', () => {
		expect(bulkBarSource).toContain('await update({ reset: false, navigate: false });');
		expect(bulkBarSource).not.toMatch(/await update\(\{ reset: false \}\)/);
		expect(contactsPage).not.toMatch(/await update\(\);/);
		expect(contactsPage.match(/navigate: false/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
		expect(overviewSource).not.toMatch(/await update\(\{ reset: false \}\)/);
		expect(overviewSource.match(/navigate: false/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
		// Every enhanced form's update in these files stays on the page.
		for (const [name, src] of Object.entries({ contactsPage, overviewSource, bulkBarSource, railSource })) {
			const updates = src.match(/await update\([^)]*\)/g) ?? [];
			expect(updates.length, name).toBeGreaterThan(0);
			for (const u of updates) expect(u, name).toContain('navigate: false');
		}
	});
});

// --- 3. Deals with a value ---

describe('Wins by email counts only wins whose card has a value under Deals with a value', () => {
	it('an empty card value is left out of Value and Deals with a value, never added as 0', async () => {
		const lead = await id(`INSERT INTO pipeline_stages (name, color, position, kind) VALUES (?, 'muted', 1, 'open') RETURNING id`, `${PREFIX}Lead`);
		const won = await id(`INSERT INTO pipeline_stages (name, color, position, kind) VALUES (?, 'muted', 2, 'won') RETURNING id`, `${PREFIX}Won`);
		const values = [1000, 2000, null];
		for (const [i, value] of values.entries()) {
			const who = await id(`INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id`, `${PREFIX}w${i}@x.example`);
			await run(`INSERT INTO pipeline_cards (contact_id, stage_id, value, entered_stage_at) VALUES (?, ?, ?, ?)`, who, won, value, at(10));
			await run(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, NULL, ?, 'user', ?)`, who, lead, at(50));
			await run(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, ?, ?, 'user', ?)`, who, lead, won, at(10));
		}
		const credit = await winsByEmail(db, at(30), at(0));
		const mine = credit.rows.reduce((n, r) => n + r.won, 0);
		expect(mine).toBe(credit.total);
		const valueKnown = credit.rows.reduce((n, r) => n + r.valueKnown, 0);
		const value = credit.rows.reduce((n, r) => n + r.value, 0);
		// Every won deal in this file's database is one of the three above.
		expect(credit.total).toBe(3);
		expect(valueKnown).toBe(2);
		expect(value).toBe(3000);
	});
});

describe('Lost reasons counts only deals whose card has a value under Deals with a value', () => {
	it('an empty card value is left out of Value and Deals with a value, never added as 0', async () => {
		const lead = await id(`INSERT INTO pipeline_stages (name, color, position, kind) VALUES (?, 'muted', 1, 'open') RETURNING id`, `${PREFIX}Lead`);
		const lostStage = await id(`INSERT INTO pipeline_stages (name, color, position, kind) VALUES (?, 'muted', 3, 'lost') RETURNING id`, `${PREFIX}Lost`);
		for (const [i, value] of [1000, null].entries()) {
			const who = await id(`INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id`, `${PREFIX}l${i}@x.example`);
			await run(
				`INSERT INTO pipeline_cards (contact_id, stage_id, value, lost_reason, entered_stage_at) VALUES (?, ?, ?, 'Price', ?)`,
				who,
				lostStage,
				value,
				at(10)
			);
			await run(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, NULL, ?, 'user', ?)`, who, lead, at(50));
			await run(`INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind, created_at) VALUES (?, ?, ?, 'user', ?)`, who, lead, lostStage, at(10));
		}
		const def = builtInByKey('lost-reasons')!;
		const result = await runBuiltIn(db, def, resolveParams(def, new URLSearchParams(''), NOW), { role: 'admin' } as any, NOW);
		const price = result.rows.find((r) => r.reason === 'Price');
		expect(price).toEqual({ reason: 'Price', lost: 2, value: 1000, value_known: 1 });
		const known = result.columns.find((c) => c.key === 'value_known');
		expect(known?.definition).toMatch(/have a value on the card/);
	});
});

// --- 4. the assistant's report list ---

describe('list_reports keeps the id and name of every report when it has to shorten', () => {
	const long = 'word '.repeat(60);
	const params = Array.from({ length: 6 }, (_, i) => ({ key: `param_${i}`, default: 'x', options: ['a', 'b', 'c', 'd'] }));
	function catalog(builtins: number, saved: number) {
		return [
			...Array.from({ length: builtins }, (_, i) => ({
				id: `builtin:report-${i}`,
				kind: 'builtin',
				name: `Built-in report ${i}`,
				folder: 'Email',
				description: long,
				params,
				url: `https://app.test/reports/b/report-${i}`
			})),
			...Array.from({ length: saved }, (_, i) => ({
				id: String(1000 + i),
				kind: 'saved',
				name: `Saved report ${i}`,
				folder: 'Contacts',
				description: long,
				url: `https://app.test/reports/${1000 + i}`
			}))
		];
	}

	it('drops params and links before any report, so saved reports are still listed', () => {
		const all = catalog(120, 30);
		expect(JSON.stringify({ total: all.length, reports: all }).length).toBeGreaterThan(LIST_REPORTS_MAX_CHARS);
		const out = fitCatalog(all, null) as { total: number; reports: Record<string, unknown>[]; note: string };
		expect(JSON.stringify(out).length).toBeLessThanOrEqual(LIST_REPORTS_MAX_CHARS);
		expect(out.reports).toHaveLength(all.length);
		expect(out.reports.map((r) => r.id)).toEqual(all.map((r) => r.id));
		for (const r of out.reports) expect(typeof r.name).toBe('string');
		expect(out.reports.some((r) => 'params' in r || 'url' in r)).toBe(false);
		expect(out.note).toMatch(/Every report is listed/);
		expect(out.note).toMatch(/pass "folder"/);
	});

	it('falls back to id and name only, still every report', () => {
		const all = catalog(150, 120);
		const out = fitCatalog(all, null) as { total: number; reports: Record<string, unknown>[]; note: string };
		expect(JSON.stringify(out).length).toBeLessThanOrEqual(LIST_REPORTS_MAX_CHARS);
		expect(out.reports.map((r) => r.id)).toEqual(all.map((r) => r.id));
		expect(Object.keys(out.reports[0]!).sort()).toEqual(['id', 'kind', 'name']);
	});

	it('with a folder given, the note never asks for a folder', () => {
		for (const size of [[120, 30], [150, 120], [600, 600]] as const) {
			const out = fitCatalog(catalog(size[0], size[1]), 'Email') as { note: string };
			expect(out.note).not.toMatch(/folder"/);
		}
	});

	it('only when even ids and names do not fit are some left out, saved reports first, with a note', () => {
		const all = catalog(600, 600);
		const out = fitCatalog(all, null) as { total: number; reports: Record<string, unknown>[]; note: string };
		expect(JSON.stringify(out).length).toBeLessThanOrEqual(LIST_REPORTS_MAX_CHARS);
		expect(out.total).toBe(1200);
		expect(out.reports.length).toBeLessThan(1200);
		expect(out.reports[0]!.kind).toBe('saved');
		expect(out.note).toMatch(/may still exist/);
		expect(out.note).toContain(`${1200 - out.reports.length} more did not fit`);
	});

	it('when descriptions are removed entirely the note says left out, not shortened', () => {
		// Sized so params and links go and descriptions of 100 do not fit, but id, name, kind and folder do.
		const rows = Array.from({ length: 230 }, (_, i) => ({
			id: `builtin:report-${i}`,
			kind: 'builtin',
			name: `Built-in report ${i}`,
			folder: 'Email',
			description: 'd'.repeat(100),
			url: `https://app.test/reports/b/report-${i}`
		}));
		const out = fitCatalog(rows, null) as { reports: Record<string, unknown>[]; note: string };
		expect(JSON.stringify(out).length).toBeLessThanOrEqual(LIST_REPORTS_MAX_CHARS);
		expect(out.reports).toHaveLength(rows.length);
		expect(out.reports.some((r) => 'description' in r)).toBe(false);
		expect('folder' in out.reports[0]!).toBe(true);
		expect(out.note).toMatch(/descriptions left out/);
		expect(out.note).not.toMatch(/shortened/);
	});

	it('very long report names are shortened with a marker, keep their id, and never empty the list', () => {
		const huge = 'Q'.repeat(30_000);
		const sets: { id: string; kind: string; name: string; description?: string }[][] = [
			[{ id: '1', kind: 'saved', name: huge }],
			[...catalog(5, 5), { id: '77', kind: 'saved', name: huge, description: long }],
			Array.from({ length: 400 }, (_, i) => ({ id: String(5000 + i), kind: 'saved', name: `${'n'.repeat(500)} ${i}` }))
		];
		for (const all of sets) {
			const out = fitCatalog(all, null) as { total: number; reports: Record<string, unknown>[]; note: string };
			expect(JSON.stringify(out).length).toBeLessThanOrEqual(LIST_REPORTS_MAX_CHARS);
			expect(out.total).toBe(all.length);
			expect(out.reports.length).toBeGreaterThan(0);
			const ids = new Set(all.map((r) => r.id));
			for (const r of out.reports) {
				expect(ids.has(r.id as string)).toBe(true);
				expect((r.name as string).length).toBeLessThanOrEqual(LIST_REPORTS_NAME_MAX);
			}
			const shortened = out.reports.filter((r) => (r.name as string).endsWith(NAME_SHORTENED_MARKER));
			expect(shortened.length).toBeGreaterThan(0);
			expect(out.note).toContain('the id is exact');
		}
		// A short name is never touched.
		const plain = fitCatalog(catalog(120, 30), null) as { reports: Record<string, unknown>[]; note: string };
		expect(plain.reports.some((r) => String(r.name).includes(NAME_SHORTENED_MARKER))).toBe(false);
		expect(plain.note).not.toContain('the id is exact');
	});
});
