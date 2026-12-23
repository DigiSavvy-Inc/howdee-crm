// #835: saved contact views in the groups rail (docs/contacts-groups.md → Saved views). Only
// recognised filter parameters are stored (canonical form, no raw query string, no paging), private
// views are invisible to others, members can't share or change someone else's view through a
// hand-made request (the permission is also in every write), admins can change a shared view, a
// view never opens wider than it was saved (a deleted group or score matches nobody, an archived
// group still filters, and the note stays on later loads), Update view is offered only after a
// change, the per-person and shared caps, a too-large filter shows the plain message, deleting a
// user deletes their private views, and the page's query count does not grow with views or groups.
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import {
	PARAMS_MAX,
	VIEWS_PER_OWNER,
	canonicalKey,
	canonicalView,
	cleanColumns,
	createContactView,
	loadContactViews,
	railViews,
	storedView,
	viewGroupIds,
	viewEditable,
	viewVisible
} from '../src/lib/server/contact-views';
import {
	VIEW_HELP,
	filterViews,
	pickViews,
	sameColumns,
	viewColumnsChanged,
	viewGroupNote,
	viewNameKey,
	viewSaveMode,
	viewsNaming
} from '../src/lib/contact-views';
import { FILTER_TOO_BIG_MESSAGE } from '../src/lib/server/contacts-query';
import { deleteUser } from '../src/lib/server/users';
import { actions as contactsActions, load as contactsLoad } from '../src/routes/contacts/+page.server';
import { load as groupsLoad } from '../src/routes/groups/[kind]/+page.server';
import railSrc from '../src/lib/components/GroupsRail.svelte?raw';
import contactsPage from '../src/routes/contacts/+page.svelte?raw';

const db = (env as any).DB as D1Database;

type U = { id: number; github_login: string; role: 'admin' | 'member'; name: null; avatar_url: null };
let seq = 0;
async function user(role: 'admin' | 'member'): Promise<U> {
	seq++;
	const login = `v835-${role}-${seq}`;
	const row = await db.prepare(`INSERT INTO users (github_login, role) VALUES (?, ?) RETURNING id`).bind(login, role).first<{ id: number }>();
	return { id: row!.id, github_login: login, role, name: null, avatar_url: null };
}

async function group(name: string, kind: string, rules?: unknown): Promise<number> {
	const row = await db
		.prepare('INSERT INTO lists (name, kind, rules) VALUES (?, ?, ?) RETURNING id')
		.bind(name, kind, rules ? JSON.stringify(rules) : null)
		.first<{ id: number }>();
	return row!.id;
}

async function act(name: string, fields: Record<string, string>, u: unknown, database: D1Database = db): Promise<any> {
	const fd = new FormData();
	for (const [k, v] of Object.entries(fields)) fd.set(k, v);
	return (contactsActions as any)[name]({
		platform: { env: { ...(env as any), DB: database } },
		locals: { user: u },
		request: new Request(`https://app.test/contacts?/${name}`, { method: 'POST', body: fd })
	} as any);
}

function loadEvent(qs: string, u: unknown, database: D1Database = db): any {
	return {
		platform: { env: { ...(env as any), DB: database } },
		locals: { user: u },
		url: new URL(`https://app.test/contacts${qs}`),
		cookies: { get: () => undefined },
		request: new Request(`https://app.test/contacts${qs}`),
		params: {},
		depends: () => {}
	};
}

async function save(u: U, name: string, params: string, columns = '["name","tier"]'): Promise<number> {
	const out = await act('saveContactView', { name, params, columns }, u);
	expect(out.viewId).toBeTypeOf('number');
	return out.viewId as number;
}

/**
 * A database whose first read matching `pattern` comes back changed by `read` (a stale read, as if
 * the row changed between that read and the write); every later statement is the real one.
 */
function staleOnce(pattern: RegExp, read: { first?: (r: any) => any; all?: (r: any) => any }): D1Database {
	let used = false;
	return {
		prepare: (sql: string) => {
			const real = db.prepare(sql);
			if (used || !pattern.test(sql)) return real;
			used = true;
			const wrap = (b: D1PreparedStatement) => ({
				first: async () => (read.first ? read.first(await b.first()) : b.first()),
				all: async () => (read.all ? read.all(await b.all()) : b.all()),
				run: () => b.run()
			});
			return { ...wrap(real), bind: (...args: unknown[]) => wrap(real.bind(...args)) } as unknown as D1PreparedStatement;
		},
		batch: (st: D1PreparedStatement[]) => db.batch(st),
		exec: (q: string) => db.exec(q)
	} as unknown as D1Database;
}

const row = (id: number) => db.prepare('SELECT * FROM contact_views WHERE id = ?').bind(id).first<Record<string, unknown>>();

beforeEach(async () => {
	await db.batch([
		db.prepare('DELETE FROM contact_views'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts')
	]);
});

describe('what a view stores (#835)', () => {
	it('only recognised parameters, in canonical form; paging and unknown parameters are dropped', async () => {
		const me = await user('member');
		const list = await group('Webinar', 'list');
		const id = await save(
			me,
			'Webinar hot',
			`?tier=hot&junk=1&page=3&per=100&period=90d&feed_group=1&status=active&sort=email&dir=asc&in=${list}&utm_source=x&source=webinar`,
			'["name","evil","name","tier"]'
		);
		const r = (await row(id))!;
		expect(JSON.parse(String(r.filter))).toEqual({ in: String(list), source: 'webinar', tier: 'hot' });
		// Keys sorted, defaults (status=active) left out, no raw query string anywhere.
		expect(r.filter).toBe(JSON.stringify({ in: String(list), source: 'webinar', tier: 'hot' }));
		expect(String(r.filter)).not.toContain('junk');
		expect(String(r.filter)).not.toContain('page');
		expect(r.sort).toBe('email');
		expect(r.dir).toBe('asc');
		expect(JSON.parse(String(r.columns))).toEqual(['name', 'tier']);
		expect(r.shared).toBe(0);
		expect(r.owner_user_id).toBe(me.id);
	});

	it('company metric conditions in another order are the same view', () => {
		const a = canonicalView(new URLSearchParams('cm=hours_30d:gt:5,open_issues:gt:1'));
		const b = canonicalView(new URLSearchParams('cm=open_issues:gt:1,hours_30d:gt:5'));
		expect(canonicalKey(a)).toBe(canonicalKey(b));
	});

	it('no ticked column is no column list; an Archived-only view can be saved', async () => {
		expect(cleanColumns('[]')).toBeNull();
		expect(cleanColumns('["evil"]')).toBeNull();
		const me = await user('member');
		const id = await save(me, 'Archived', '?archived=1', '[]');
		const r = (await row(id))!;
		expect(r.columns).toBeNull();
		expect(JSON.parse(String(r.filter))).toEqual({ archived: '1' });
		// The page offers saving it (the Archived view alone is something a view stores).
		const page = (await contactsLoad(loadEvent('?archived=1&status=all', me))) as any;
		expect(page.viewable).toBe(true);
		const plain = (await contactsLoad(loadEvent('', me))) as any;
		expect(plain.viewable).toBe(false);
	});

	it('refuses an address that is too long instead of cutting it', async () => {
		const me = await user('member');
		const long = `?tier=hot&q=${'a'.repeat(PARAMS_MAX)}`;
		const out = await act('saveContactView', { name: 'Long', params: long }, me);
		expect(out.status).toBe(400);
		expect(out.data.viewError).toMatch(/too long to save/);
		const id = await save(me, 'Short', '?tier=hot');
		const up = await act('updateContactView', { id: String(id), params: long }, me);
		expect(up.status).toBe(400);
		expect(JSON.parse(String((await row(id))!.filter))).toEqual({ tier: 'hot' });
	});

	it('refuses a second view with the same name for the same person, in any case', async () => {
		const me = await user('member');
		const other = await user('member');
		await save(me, 'Hot leads', '?tier=hot');
		const dup = await act('saveContactView', { name: 'HOT LEADS', params: '?tier=warm' }, me);
		expect(dup.status).toBe(400);
		expect(dup.data.viewError).toMatch(/already have a view with that name/);
		// Someone else may use the name.
		await save(other, 'Hot leads', '?tier=hot');
		const second = await save(me, 'Warm', '?tier=warm');
		const ren = await act('renameContactView', { id: String(second), name: 'hot leads' }, me);
		expect(ren.status).toBe(400);
		expect((await row(second))!.name).toBe('Warm');
	});

	it('caps views per person', async () => {
		const me = await user('member');
		const stmts = Array.from({ length: VIEWS_PER_OWNER }, (_, i) =>
			db.prepare(`INSERT INTO contact_views (owner_user_id, name, filter) VALUES (?, ?, '{"tier":"hot"}')`).bind(me.id, `V ${i}`)
		);
		await db.batch(stmts);
		const out = await act('saveContactView', { name: 'One more', params: '?tier=hot' }, me);
		expect(out.status).toBe(400);
		expect(out.data.viewError).toBe(`You have ${VIEWS_PER_OWNER} views, the most one person can keep. Delete one first.`);
		expect((await db.prepare('SELECT COUNT(*) AS n FROM contact_views WHERE owner_user_id = ?').bind(me.id).first<{ n: number }>())!.n).toBe(
			VIEWS_PER_OWNER
		);
		// Another person is not affected.
		await save(await user('member'), 'Mine', '?tier=hot');
	});

	it('a sort that is not a table column falls back to the default; columns must be known', () => {
		const c = canonicalView(new URLSearchParams('tier=hot&sort=password_hash&dir=sideways'));
		expect(c).toEqual({ filter: { tier: 'hot' }, sort: 'created_at', dir: 'desc' });
		expect(cleanColumns('not json')).toBeNull();
		expect(cleanColumns('{"a":1}')).toBeNull();
		expect(cleanColumns('["stage","x","stage"]')).toEqual(['stage']);
		// The same view in another parameter order is the same canonical view.
		const a = canonicalView(new URLSearchParams('tier=hot&source=w'));
		const b = canonicalView(new URLSearchParams('source=w&tier=hot&page=2'));
		expect(canonicalKey(a)).toBe(canonicalKey(b));
		// A stored filter is read back through the parser: junk in the row is ignored.
		expect(storedView({ filter: '{"tier":"hot","evil":"1","in":"x"}', sort: 'email', dir: 'asc' })).toEqual({
			filter: { tier: 'hot' },
			sort: 'email',
			dir: 'asc'
		});
	});

	it('refuses an empty name, a too long name and a view with no filter', async () => {
		const me = await user('member');
		expect((await act('saveContactView', { name: '  ', params: '?tier=hot' }, me)).data.viewError).toMatch(/Name the view/);
		expect((await act('saveContactView', { name: 'x'.repeat(61), params: '?tier=hot' }, me)).status).toBe(400);
		const empty = await act('saveContactView', { name: 'All', params: '?page=2&per=100' }, me);
		expect(empty.status).toBe(400);
		expect(empty.data.viewError).toMatch(/Set a filter/);
		expect((await act('saveContactView', { name: 'X', params: '?tier=hot' }, null)).status).toBe(401);
		expect((await db.prepare('SELECT COUNT(*) AS n FROM contact_views').first<{ n: number }>())!.n).toBe(0);
	});
});

describe('who sees and changes a view (#835)', () => {
	it('a private view is invisible to everyone else, admins included, even by a hand-made request', async () => {
		const owner = await user('member');
		const other = await user('member');
		const admin = await user('admin');
		const id = await save(owner, 'Mine', '?tier=hot');
		expect((await loadContactViews(db, owner)).map((v) => v.id)).toEqual([id]);
		expect(await loadContactViews(db, other)).toEqual([]);
		expect(await loadContactViews(db, admin)).toEqual([]);
		for (const u of [other, admin]) {
			for (const [name, fields] of [
				['renameContactView', { id: String(id), name: 'Taken' }],
				['updateContactView', { id: String(id), params: '?tier=cold' }],
				['deleteContactView', { id: String(id) }],
				['shareContactView', { id: String(id), shared: '1' }]
			] as const) {
				const out = await act(name, fields, u);
				expect(out.status).toBe(404);
				expect(out.data.viewError).toBe('View not found.');
			}
		}
		const r = (await row(id))!;
		expect(r.name).toBe('Mine');
		expect(r.shared).toBe(0);
		expect(JSON.parse(String(r.filter))).toEqual({ tier: 'hot' });
	});

	it('a member cannot share, edit or delete someone else\u2019s shared view; a member cannot share their own', async () => {
		const admin = await user('admin');
		const mem = await user('member');
		const id = await save(admin, 'Team hot', '?tier=hot');
		expect((await act('shareContactView', { id: String(id), shared: '1' }, admin)).viewMessage).toMatch(/shared with the team/);
		const seen = await loadContactViews(db, mem);
		expect(seen.map((v) => v.id)).toEqual([id]);
		expect(viewVisible(seen[0], mem)).toBe(true);
		expect(viewEditable(seen[0], mem)).toBe(false);
		expect((await act('renameContactView', { id: String(id), name: 'Mine now' }, mem)).status).toBe(403);
		expect((await act('updateContactView', { id: String(id), params: '?tier=cold' }, mem)).status).toBe(403);
		expect((await act('deleteContactView', { id: String(id) }, mem)).status).toBe(403);
		expect((await act('shareContactView', { id: String(id), shared: '0' }, mem)).status).toBe(403);
		const r = (await row(id))!;
		expect(r.name).toBe('Team hot');
		expect(r.shared).toBe(1);
		expect(JSON.parse(String(r.filter))).toEqual({ tier: 'hot' });

		const own = await save(mem, 'Own', '?tier=warm');
		expect((await act('shareContactView', { id: String(own), shared: '1' }, mem)).status).toBe(403);
		expect((await row(own))!.shared).toBe(0);
		// The owner can still change their own private view.
		expect((await act('renameContactView', { id: String(own), name: 'Own renamed' }, mem)).viewMessage).toMatch(/Own renamed/);
	});

	it('an admin can change and delete a shared view another admin made', async () => {
		const a1 = await user('admin');
		const a2 = await user('admin');
		const id = await save(a1, 'Shared', '?tier=hot');
		await act('shareContactView', { id: String(id), shared: '1' }, a1);
		expect((await act('renameContactView', { id: String(id), name: 'Shared, renamed' }, a2)).viewMessage).toBeDefined();
		expect((await act('updateContactView', { id: String(id), params: '?tier=cold&sort=email', columns: '["name"]' }, a2)).viewMessage).toBeDefined();
		const r = (await row(id))!;
		expect(r.name).toBe('Shared, renamed');
		expect(JSON.parse(String(r.filter))).toEqual({ tier: 'cold' });
		expect(r.sort).toBe('email');
		expect(JSON.parse(String(r.columns))).toEqual(['name']);
		expect((await act('deleteContactView', { id: String(id) }, a2)).viewMessage).toMatch(/Deleted view/);
		expect(await row(id)).toBeNull();
	});

	it('the permission is in the write itself: a stale read that says "yours" changes nothing', async () => {
		const owner = await user('member');
		const thief = await user('member');
		const id = await save(owner, 'Owned', '?tier=hot');
		// A hand-made request through a database whose read of the row is stale: it claims the row
		// belongs to the requester, as if it changed hands between the read and the write.
		const stale = () => staleOnce(/^SELECT id, owner_user_id/, { first: (r) => (r ? { ...r, owner_user_id: thief.id } : null) });
		for (const [name, fields] of [
			['renameContactView', { id: String(id), name: 'Taken' }],
			['updateContactView', { id: String(id), params: '?tier=cold' }],
			['deleteContactView', { id: String(id) }]
		] as const) {
			const out = await act(name, fields, thief, stale());
			expect(out.status).toBe(404);
			expect(out.data.viewError).toBe('View not found.');
		}
		const r = (await row(id))!;
		expect(r.name).toBe('Owned');
		expect(JSON.parse(String(r.filter))).toEqual({ tier: 'hot' });
	});

	it('a share that loses the shared-cap race says the cap, not "not found"', async () => {
		const admin = await user('admin');
		await db.batch(
			Array.from({ length: 100 }, (_, i) =>
				db.prepare(`INSERT INTO contact_views (owner_user_id, name, filter, shared) VALUES (NULL, ?, '{"tier":"hot"}', 1)`).bind(`S ${i}`)
			)
		);
		const own = await save(admin, 'Late', '?tier=warm');
		// The cap check before the write reads 0 shared views (another admin shared in between).
		const racing = staleOnce(/SELECT COUNT\(\*\) AS n FROM contact_views WHERE shared = 1/, { first: () => ({ n: 0 }) });
		const out = await act('shareContactView', { id: String(own), shared: '1' }, admin, racing);
		expect(out.status).toBe(400);
		expect(out.data.viewError).toMatch(/already has 100 shared views/);
		expect((await row(own))!.shared).toBe(0);
	});

	it('a save or rename that loses a name race says the name is taken; the rename check is in the UPDATE', async () => {
		const me = await user('member');
		await save(me, 'Hot', '?tier=hot');
		// The check before the insert saw none of my views (a second save landed in between).
		const racingSave = staleOnce(/SELECT id, name FROM contact_views WHERE owner_user_id IS/, { all: () => ({ results: [] }) });
		const out = await act('saveContactView', { name: 'hot', params: '?tier=warm' }, me, racingSave);
		expect(out.status).toBe(400);
		expect(out.data.viewError).toBe('You already have a view with that name. Pick another name.');
		const other = await save(me, 'Warm', '?tier=warm');
		const racingRename = staleOnce(/SELECT id, name FROM contact_views WHERE owner_user_id IS/, { all: () => ({ results: [] }) });
		const ren = await act('renameContactView', { id: String(other), name: 'HOT' }, me, racingRename);
		expect(ren.status).toBe(400);
		expect(ren.data.viewError).toBe('You already have a view with that name. Pick another name.');
		expect((await row(other))!.name).toBe('Warm');
	});

	it('at the cap with a taken name, the cap is the reason (another name would not help)', async () => {
		const me = await user('member');
		await db.batch(
			Array.from({ length: VIEWS_PER_OWNER }, (_, i) =>
				db.prepare(`INSERT INTO contact_views (owner_user_id, name, filter) VALUES (?, ?, '{"tier":"hot"}')`).bind(me.id, `V ${i}`)
			)
		);
		const out = await act('saveContactView', { name: 'V 1', params: '?tier=hot' }, me);
		expect(out.data.viewError).toMatch(/the most one person can keep/);
	});

	it('an admin renaming someone else\u2019s shared view to a name its owner has is told the owner has it', async () => {
		const owner = await user('admin');
		const admin = await user('admin');
		await save(owner, 'Taken', '?tier=hot');
		const shared = await save(owner, 'Shared one', '?tier=warm');
		await act('shareContactView', { id: String(shared), shared: '1' }, owner);
		const out = await act('renameContactView', { id: String(shared), name: 'taken' }, admin);
		expect(out.status).toBe(400);
		expect(out.data.viewError).toBe('The owner already has a view with that name. Pick another name.');
	});

	it('names compare trimmed, spaces collapsed, in any case, accented letters included', async () => {
		expect(viewNameKey('  Hot   leads ')).toBe(viewNameKey('hot leads'));
		expect(viewNameKey('Été')).toBe(viewNameKey('été'));
		const me = await user('member');
		const id = await save(me, '  Été   leads ', '?tier=hot');
		expect((await row(id))!.name).toBe('Été leads');
		const dup = await act('saveContactView', { name: 'été LEADS', params: '?tier=warm' }, me);
		expect(dup.status).toBe(400);
		expect(dup.data.viewError).toMatch(/already have a view with that name/);
		const other = await save(me, 'Other', '?tier=warm');
		const ren = await act('renameContactView', { id: String(other), name: 'ÉTÉ leads' }, me);
		expect(ren.status).toBe(400);
	});

	it('caps the views shared with the team', async () => {
		const admin = await user('admin');
		const stmts = Array.from({ length: 100 }, (_, i) =>
			db.prepare(`INSERT INTO contact_views (owner_user_id, name, filter, shared) VALUES (NULL, ?, '{"tier":"hot"}', 1)`).bind(`S ${i}`)
		);
		await db.batch(stmts);
		const own = await save(admin, 'One more', '?tier=warm');
		const out = await act('shareContactView', { id: String(own), shared: '1' }, admin);
		expect(out.status).toBe(400);
		expect(out.data.viewError).toMatch(/already has 100 shared views/);
		expect((await row(own))!.shared).toBe(0);
	});

	it('deleting a user deletes their private views and keeps their shared ones', async () => {
		const gone = await user('admin');
		const priv = await save(gone, 'Private', '?tier=hot');
		const shared = await save(gone, 'Shared', '?tier=warm');
		await act('shareContactView', { id: String(shared), shared: '1' }, gone);
		await deleteUser(db, gone.id);
		expect(await row(priv)).toBeNull();
		const kept = (await row(shared))!;
		expect(kept.owner_user_id).toBeNull();
		// Nobody owns it now: an admin may still change it, and it can't be made private.
		const admin = await user('admin');
		expect((await act('shareContactView', { id: String(shared), shared: '0' }, admin)).status).toBe(400);
		expect((await act('renameContactView', { id: String(shared), name: 'Kept' }, admin)).viewMessage).toBeDefined();
	});
});

describe('opening a view (#835)', () => {
	it('a view on a deleted group keeps the filter and matches nobody; the note stays on later loads', async () => {
		const me = await user('member');
		await db.prepare(`INSERT INTO contacts (email) VALUES ('a@event.example.net'), ('b@event.example.net')`).run();
		const gone = await group('Old list', 'list');
		await db.prepare(`INSERT INTO list_members (list_id, contact_id) SELECT ?, id FROM contacts WHERE email = 'a@event.example.net'`).bind(gone).run();
		const id = await save(me, 'Only old', `?in=${gone}`);
		await db.prepare('DELETE FROM list_members WHERE list_id = ?').bind(gone).run();
		await db.prepare('DELETE FROM lists WHERE id = ?').bind(gone).run();

		const listed = (await contactsLoad(loadEvent('', me))) as any;
		const v = listed.views.find((x: { id: number }) => x.id === id);
		expect(v.href).toContain(`in=${gone}`);
		expect(v.href).toContain(`view=${id}`);

		const note = 'This view filters by a group that was deleted, so it shows nobody. Change the filter or delete the view.';
		const opened = (await contactsLoad(loadEvent(v.href.replace('/contacts', ''), me))) as any;
		expect(opened.matched).toBe(0);
		expect(opened.contacts).toEqual([]);
		expect(opened.viewNotes).toEqual([note]);
		expect(opened.activeViewId).toBe(id);
		// The view= parameter is stripped on the page; the next load (a sort, a page) keeps the note.
		const later = (await contactsLoad(loadEvent(`?in=${gone}&page=2`, me))) as any;
		expect(later.matched).toBe(0);
		expect(later.viewNotes).toEqual([note]);
		// Not changed by the user: no Update view.
		expect(viewSaveMode({ narrowed: opened.viewable, activeId: opened.activeViewId, opened: id })).toBe('none');
	});

	it('a view on an archived group still filters by it and says the group is archived', async () => {
		const me = await user('member');
		await db.prepare(`INSERT INTO contacts (email) VALUES ('a@event.example.net'), ('b@event.example.net')`).run();
		const arch = await group('Old segment', 'list');
		await db.prepare(`INSERT INTO list_members (list_id, contact_id) SELECT ?, id FROM contacts WHERE email = 'a@event.example.net'`).bind(arch).run();
		const id = await save(me, 'Archived one', `?in=${arch}&status=all`);
		await db.prepare(`UPDATE lists SET archived_at = datetime('now') WHERE id = ?`).bind(arch).run();
		const listed = (await contactsLoad(loadEvent('', me))) as any;
		const href = listed.views.find((x: { id: number }) => x.id === id).href as string;
		expect(href).toContain(`in=${arch}`);
		const opened = (await contactsLoad(loadEvent(href.replace('/contacts', ''), me))) as any;
		expect(opened.matched).toBe(1);
		expect(opened.contacts.map((c: { email: string }) => c.email)).toEqual(['a@event.example.net']);
		expect(opened.viewNotes).toEqual(['This view filters by a group that is archived (In group). The filter still works.']);
		const later = (await contactsLoad(loadEvent(`?in=${arch}&status=all&sort=email`, me))) as any;
		expect(later.viewNotes).toEqual(['This view filters by a group that is archived (In group). The filter still works.']);
		expect(later.matched).toBe(1);
	});

	it('a view with In group X and a status filter shows no Update view when X is gone', async () => {
		const me = await user('member');
		const gone = await group('Gone', 'tag');
		const id = await save(me, 'Subscribed in X', `?status=subscribed&in=${gone}`);
		await db.prepare('DELETE FROM lists WHERE id = ?').bind(gone).run();
		const listed = (await contactsLoad(loadEvent('', me))) as any;
		const href = listed.views.find((x: { id: number }) => x.id === id).href as string;
		const opened = (await contactsLoad(loadEvent(href.replace('/contacts', ''), me))) as any;
		expect(opened.activeViewId).toBe(id);
		expect(viewSaveMode({ narrowed: opened.viewable, activeId: opened.activeViewId, opened: opened.openedViewId })).toBe('none');
		// Only a change the user makes offers it.
		const changed = (await contactsLoad(loadEvent(`?status=all&in=${gone}`, me))) as any;
		expect(changed.activeViewId).toBeNull();
		expect(viewSaveMode({ narrowed: changed.viewable, activeId: changed.activeViewId, opened: id })).toBe('update');
		expect(changed.viewNotes).toEqual(['This filter names a group that was deleted, so it shows nobody. Change the filter.']);
	});

	it('a deleted Not in group shows nobody (#836, never wider) and says so; the filter is kept', async () => {
		const me = await user('member');
		await db.prepare(`INSERT INTO contacts (email) VALUES ('a@event.example.net')`).run();
		const gone = await group('Gone', 'tag');
		const id = await save(me, 'Not gone', `?notin=${gone}`);
		await db.prepare('DELETE FROM lists WHERE id = ?').bind(gone).run();
		const opened = (await contactsLoad(loadEvent(`?notin=${gone}&view=${id}`, me))) as any;
		expect(opened.activeViewId).toBe(id);
		expect(opened.matched).toBe(0);
		expect(opened.viewNotes).toEqual(['This view leaves out a group that was deleted (Not in group), so it shows nobody. Change the filter or delete the view.']);
	});

	/** #836: a rule-based segment that still exists but is broken (its rule names a deleted list). */
	async function brokenSegment(name: string, match: 'all' | 'any', extra: unknown[] = []): Promise<number> {
		const gone = await group(`${name} source`, 'list');
		await db.prepare('DELETE FROM lists WHERE id = ?').bind(gone).run();
		return group(name, 'segment', { match, rules: [{ field: 'list', op: 'in', value: String(gone) }, ...extra] });
	}

	it('#836: Not in a broken segment shows nobody and says why; archived and broken never claims the filter works', async () => {
		const me = await user('member');
		await db.prepare(`INSERT INTO contacts (email) VALUES ('a@event.example.net'), ('b@event.example.net')`).run();
		const seg = await brokenSegment('Broken seg', 'all');
		const id = await save(me, 'Not broken', `?notin=${seg}`);
		const opened = (await contactsLoad(loadEvent(`?notin=${seg}&view=${id}`, me))) as any;
		expect(opened.activeViewId).toBe(id);
		expect(opened.matched).toBe(0);
		expect(opened.viewNotes).toEqual(["This view leaves out a segment whose rule is broken (Not in group), so it shows nobody. Fix the segment's rule or change the filter."]);
		// Not a saved view: the same note, about the filter.
		const plain = (await contactsLoad(loadEvent(`?notin=${seg}&status=all`, me))) as any;
		expect(plain.matched).toBe(0);
		expect(plain.viewNotes).toEqual(["This filter leaves out a segment whose rule is broken (Not in group), so it shows nobody. Fix the segment's rule or change the filter."]);
		// Archived as well: still nobody, and no "The filter still works."
		await db.prepare(`UPDATE lists SET archived_at = datetime('now') WHERE id = ?`).bind(seg).run();
		const arch = (await contactsLoad(loadEvent(`?notin=${seg}&view=${id}`, me))) as any;
		expect(arch.matched).toBe(0);
		expect(arch.viewNotes).toEqual([
			"This view leaves out a segment that is archived and whose rule is broken (Not in group), so it shows nobody. Fix the segment's rule or change the filter."
		]);
		expect(arch.viewNotes.join(' ')).not.toContain('still works');
	});

	it('#836: In a broken segment matches what the segment matches now (its broken rule matches nobody), with a true note', async () => {
		const me = await user('member');
		await db.prepare(`INSERT INTO contacts (email) VALUES ('a@event.example.net'), ('b@event.example.net')`).run();
		const note = "This view filters by a segment whose rule is broken (In group), so it may not show the contacts it should. Fix the segment's rule or change the filter.";
		// "All" rules with the broken rule: nobody.
		const all = await brokenSegment('Broken all', 'all');
		const allView = await save(me, 'In broken all', `?in=${all}`);
		const a = (await contactsLoad(loadEvent(`?in=${all}&view=${allView}`, me))) as any;
		expect(a.matched).toBe(0);
		expect(a.viewNotes).toEqual([note]);
		// "Any" rules: the broken rule matches nobody, the segment's other rule still matches (as on
		// the segment's own page), so the note says it may not show who it should, not "nobody".
		const any = await brokenSegment('Broken any', 'any', [{ field: 'source', op: 'contains', value: 'webinar' }]);
		await db.prepare(`UPDATE contacts SET source = 'webinar' WHERE email = 'a@event.example.net'`).run();
		const anyView = await save(me, 'In broken any', `?in=${any}`);
		const b = (await contactsLoad(loadEvent(`?in=${any}&view=${anyView}`, me))) as any;
		expect(b.matched).toBe(1);
		expect(b.contacts.map((c: { email: string }) => c.email)).toEqual(['a@event.example.net']);
		expect(b.viewNotes).toEqual([note]);
		// Archived and broken: never "The filter still works."
		await db.prepare(`UPDATE lists SET archived_at = datetime('now') WHERE id = ?`).bind(any).run();
		const c = (await contactsLoad(loadEvent(`?in=${any}&view=${anyView}`, me))) as any;
		expect(c.viewNotes).toEqual([
			"This view filters by a segment that is archived and whose rule is broken (In group), so it may not show the contacts it should. Fix the segment's rule or change the filter."
		]);
	});

	it('a deleted score definition fails closed: matches nobody, with a note', async () => {
		const me = await user('member');
		await db.prepare(`INSERT INTO contacts (email) VALUES ('a@event.example.net'), ('b@event.example.net')`).run();
		const sd = (await db
			.prepare(`INSERT INTO score_defs (name, slug) VALUES ('Temp 835', 'temp-835') RETURNING id`)
			.first<{ id: number }>())!.id;
		const id = await save(me, 'Low temp', `?score=${sd}:lt:10`);
		const before = (await contactsLoad(loadEvent(`?score=${sd}:lt:10`, me))) as any;
		expect(before.matched).toBe(2); // no score row reads as 0
		expect(before.viewNotes).toEqual([]);
		await db.prepare('DELETE FROM score_defs WHERE id = ?').bind(sd).run();
		const after = (await contactsLoad(loadEvent(`?score=${sd}:lt:10&view=${id}`, me))) as any;
		expect(after.matched).toBe(0);
		expect(after.viewNotes).toEqual(['This view filters by a score that was deleted, so it shows nobody. Change the filter or delete the view.']);
	});

	it('every other id a view can name: a deleted one never widens and gets a note', async () => {
		const me = await user('member');
		await db.prepare(`INSERT INTO contacts (email) VALUES ('a@event.example.net')`).run();
		const big = 999_999_001;
		for (const [qs, what] of [
			[`company_id=${big}`, 'a company'],
			[`pipeline=${big}`, 'a pipeline stage'],
			[`form=${big}`, 'a form'],
			[`campaign=${big}`, 'a campaign'],
			[`band=${big}:Hot`, 'a score']
		] as const) {
			const data = (await contactsLoad(loadEvent(`?${qs}`, me))) as any;
			expect(data.matched).toBe(0);
			expect(data.viewNotes).toEqual([`This filter names ${what} that was deleted, so it shows nobody. Change the filter.`]);
		}
		const topic = (await contactsLoad(loadEvent(`?topic_out=${big}`, me))) as any;
		expect(topic.matched).toBe(0);
		expect(topic.viewNotes[0]).toMatch(/no longer on the preference page/);
	});

	it('the row is active while the page matches the view (paging and view= ignored)', async () => {
		const me = await user('member');
		const id = await save(me, 'Hot', '?tier=hot&sort=email&dir=asc');
		const on = (await contactsLoad(loadEvent('?dir=asc&tier=hot&sort=email&page=2&per=100', me))) as any;
		expect(on.activeViewId).toBe(id);
		expect(on.views[0].active).toBe(true);
		const off = (await contactsLoad(loadEvent('?tier=hot', me))) as any;
		expect(off.activeViewId).toBeNull();
		expect(viewSaveMode({ narrowed: true, activeId: null, opened: id })).toBe('update');
		expect(viewSaveMode({ narrowed: true, activeId: null, opened: null })).toBe('new');
		expect(viewSaveMode({ narrowed: true, activeId: id, opened: id })).toBe('none');
		expect(viewSaveMode({ narrowed: false, activeId: null, opened: id })).toBe('none');
		// Columns changed on the page after opening the view: Update view.
		expect(viewSaveMode({ narrowed: true, activeId: id, opened: id, columnsChanged: true })).toBe('update');
		expect(sameColumns(['name', 'tier'], ['tier', 'name'])).toBe(true);
		expect(sameColumns(['name'], ['name', 'tier'])).toBe(false);
	});

	it('a view whose filter is too large for one query shows the plain message, not an error page', async () => {
		const me = await user('member');
		await db.prepare(`INSERT INTO contacts (email, source) VALUES ('a@event.example.net', 'event-835')`).run();
		const many = { match: 'any', rules: Array.from({ length: 50 }, (_, i) => ({ field: 'source', op: 'contains', value: `s${i}` })) };
		const a = await group('Big A', 'segment', many);
		const b = await group('Big B', 'segment', many);
		const id = await save(me, 'Too big', `?in=${a}&notin=${b}`);
		const view = (await loadContactViews(db, me)).find((r) => r.id === id)!;
		const href = railViews([view], { user: me, current: canonicalView(new URLSearchParams()) })[0].href;
		const data = (await contactsLoad(loadEvent(href.replace('/contacts', ''), me))) as any;
		expect(data.filterError).toBe(FILTER_TOO_BIG_MESSAGE);
		expect(data.matched).toBe(0);
	});

	it('two views with the same filters: the opened one is highlighted and is the one Update writes', async () => {
		const me = await user('member');
		const a = await save(me, 'A', '?tier=hot', '["name"]');
		const b = await save(me, 'B', '?tier=hot', '["name","tier"]');
		// Open B by its link: both match, B is the opened and highlighted view.
		const opened = (await contactsLoad(loadEvent(`?tier=hot&view=${b}`, me))) as any;
		expect(opened.views.filter((v: { active: boolean }) => v.active).map((v: { id: number }) => v.id)).toEqual([a, b]);
		const first = pickViews(opened.views, { fromLink: opened.openedViewId, previous: null });
		expect(first).toEqual({ openedId: b, activeId: b });
		// A later load (view= stripped, a sort): still B.
		const later = (await contactsLoad(loadEvent('?tier=hot', me))) as any;
		expect(pickViews(later.views, { fromLink: null, previous: b })).toEqual({ openedId: b, activeId: b });
		// Change a filter: nothing matches, B stays the Update target.
		const changed = (await contactsLoad(loadEvent('?tier=warm', me))) as any;
		const p = pickViews(changed.views, { fromLink: null, previous: b });
		expect(p).toEqual({ openedId: b, activeId: null });
		expect(viewSaveMode({ narrowed: changed.viewable, activeId: p.activeId, opened: p.openedId })).toBe('update');
		await act('updateContactView', { id: String(p.openedId), params: '?tier=warm', columns: '["name","tier"]' }, me);
		expect(JSON.parse(String((await row(b))!.filter))).toEqual({ tier: 'warm' });
		expect(JSON.parse(String((await row(a))!.filter))).toEqual({ tier: 'hot' });
		// Nothing opened yet: the first match is highlighted.
		expect(pickViews(opened.views, { fromLink: null, previous: null }).activeId).toBe(a);
	});

	it('columns count as changed only for the view this page applied (not after a mode switch)', () => {
		const v = { id: 7, columns: ['name', 'tier'] };
		expect(viewColumnsChanged(v, 7, ['name'])).toBe(true);
		expect(viewColumnsChanged(v, 7, ['tier', 'name'])).toBe(false);
		// The mode switch clears the applied id: another mode's columns are not a change.
		expect(viewColumnsChanged(v, null, ['name'])).toBe(false);
		expect(viewColumnsChanged({ id: 7, columns: null }, 7, ['name'])).toBe(false);
		expect(contactsPage).toMatch(/visibleCols = loadCols\(m\);\s+appliedViewId = null;/);
	});

	it('saving or changing a view keeps the filtered page (no navigation to the action address)', () => {
		expect(railSrc.match(/update\(\{ navigate: false/g)?.length).toBe(5);
		expect(railSrc).toContain('viewEnhance({ done: () => (viewNaming = false), open: true, focus: focusViewLink })');
		expect(railSrc).toContain('viewEnhance({ open: true, focus: focusViewLink })');
		expect(railSrc).toContain('id="view-link-{v.id}"');
		expect(railSrc).toContain('class:cur={v.id === activeViewId}');
	});

	it('deleting or archiving a group says how many saved views use it, In and Not in counted apart', async () => {
		expect(viewGroupNote({ in: 0, notin: 0 }, 'delete')).toBeNull();
		expect(viewGroupNote({ in: 1, notin: 0 }, 'delete')).toBe('1 saved view filters by this group and will show nobody.');
		expect(viewGroupNote({ in: 2, notin: 0 }, 'delete')).toBe('2 saved views filter by this group and will show nobody.');
		expect(viewGroupNote({ in: 0, notin: 1 }, 'delete')).toBe('1 saved view leaves this group out and will leave nobody out.');
		expect(viewGroupNote({ in: 2, notin: 3 }, 'delete')).toBe(
			'2 saved views filter by this group and will show nobody. 3 saved views leave this group out and will leave nobody out.'
		);
		expect(viewGroupNote({ in: 1, notin: 1 }, 'archive')).toBe('2 saved views filter by this group. They will keep working and show a note.');
		expect(viewGroupNote({ in: 3, notin: 0 }, 'delete', true)).toBe('3 saved views filter by these groups and will show nobody.');
		const me = await user('member');
		const other = await user('member');
		const t = await group('Tagged', 'tag');
		const u = await group('Other tag', 'tag');
		await save(me, 'In t', `?in=${t}`);
		await save(me, 'Not in t', `?notin=${t}&tier=hot`);
		await save(me, 'In u', `?in=${u}`);
		await save(me, 'In u not in t', `?in=${u}&notin=${t}`);
		await save(other, 'Private in t', `?in=${t}`); // not visible to me: not counted
		const refs = viewGroupIds(await loadContactViews(db, me));
		expect(viewsNaming(refs, [t])).toEqual({ in: 1, notin: 2 });
		// A view naming both counts once, as In group (it shows nobody).
		expect(viewsNaming(refs, [t, u])).toEqual({ in: 3, notin: 1 });
		// /contacts passes the same per-view groups to the rail (from the rows it loaded).
		const page = (await contactsLoad(loadEvent('', me))) as any;
		expect(viewsNaming(page.viewGroups, [t])).toEqual({ in: 1, notin: 2 });
		const g = (await groupsLoad({ ...loadEvent('', me), params: { kind: 'tag' }, url: new URL('https://app.test/groups/tag') })) as any;
		expect(viewsNaming(g.viewGroups, [t])).toEqual({ in: 1, notin: 2 });
		expect(railSrc).toContain('viewGroupNote(viewsNaming(viewGroups, [confirm.group.id]), confirm.op)');
	});

	it('rail group actions refresh in place; a filter on the group just deleted or archived shows its note', async () => {
		// Rename, archive / delete and create (contacts page) keep the filtered page; Build with
		// rules is a redirect, which update() still follows.
		expect(railSrc).toMatch(/renaming = null;\s+await update\(\{ navigate: false \}\);\s+await tick\(\);\s+root\?\.querySelector<HTMLButtonElement>\(`#rail-more-\$\{g\.id\}`\)\?\.focus\(\);/);
		expect(railSrc).toMatch(/confirmOpen = false;\s+await update\(\{ navigate: false \}\);\s+await tick\(\);\s+searchInput\?\.focus\(\);/);
		expect(railSrc).toContain('id="rail-link-{g.id}"');
		expect(railSrc).not.toMatch(/await update\(\);/);
		expect(contactsPage).toMatch(/action="\?\/createGroup"[\s\S]{0,400}await update\(\{ navigate: false \}\);[\s\S]{0,300}rail-link-\$\{id\}/);

		const me = await user('admin');
		await db.prepare(`INSERT INTO contacts (email) VALUES ('a@event.example.net')`).run();
		const doomed = await group('Doomed', 'tag');
		await db.prepare(`INSERT INTO list_members (list_id, contact_id) SELECT ?, id FROM contacts`).bind(doomed).run();
		expect((await act('deleteGroup', { id: String(doomed) }, me)).groupMessage).toBeDefined();
		// The in-place refresh re-runs the load with the same address.
		const after = (await contactsLoad(loadEvent(`?in=${doomed}&sort=email`, me))) as any;
		expect(after.matched).toBe(0);
		expect(after.viewNotes).toEqual(['This filter names a group that was deleted, so it shows nobody. Change the filter.']);

		const shelved = await group('Shelved', 'list');
		await db.prepare(`INSERT INTO list_members (list_id, contact_id) SELECT ?, id FROM contacts`).bind(shelved).run();
		expect((await act('archiveGroup', { id: String(shelved) }, me)).groupMessage).toMatch(/Archived/);
		const archived = (await contactsLoad(loadEvent(`?in=${shelved}`, me))) as any;
		expect(archived.matched).toBe(1);
		expect(archived.viewNotes).toEqual(['This filter names a group that is archived (In group). The filter still works.']);
	});

	it('the rail search filters views; the empty section shows one line of help', () => {
		const views = [{ name: 'Hot webinar' }, { name: 'Cold leads' }];
		expect(filterViews(views, 'WEB')).toEqual([{ name: 'Hot webinar' }]);
		expect(filterViews(views, ' ')).toEqual(views);
		expect(VIEW_HELP).toBe('A view remembers your filters. A segment is a group you can send to.');
		expect(railSrc).toContain('{VIEW_HELP}');
		expect(railSrc).toContain('Save this view');
		expect(railSrc).toContain('Update view');
		expect(railSrc).toContain('Save as new');
		expect(railSrc).toContain('Share with the team');
		expect(railSrc).toContain('Make private');
		expect(railSrc).toContain('filterViews(views, query)');
		// The Views section comes before Lists, and its links keep the scroll position.
		expect(railSrc.indexOf('aria-label="Views"')).toBeLessThan(railSrc.indexOf('{#each sections as s'));
		expect(railSrc).toMatch(/href=\{v\.href\}\s+data-sveltekit-reset="false"/);
		expect(railSrc).not.toContain('role="menu"');
		// Opening a view applies its columns under this mode's column key.
		expect(contactsPage).toContain('contactColumnsStorageKey(colsMode)');
		expect(contactsPage).toContain('goto(next, { shallow: true, replace: true, state: {} })');
	});
});

describe('the Contacts page query count does not grow with views or groups (#835)', () => {
	function counting(real: D1Database): { db: D1Database; queries: () => number } {
		let n = 0;
		const proxy = {
			prepare: (sql: string) => {
				n++;
				return real.prepare(sql);
			},
			batch: (stmts: D1PreparedStatement[]) => real.batch(stmts),
			exec: (sql: string) => real.exec(sql)
		};
		return { db: proxy as unknown as D1Database, queries: () => n };
	}

	async function seed(me: U, n: number, tag: string) {
		for (let i = 0; i < n; i++) {
			const list = await group(`List ${tag} ${i}`, 'list');
			await group(`Tag ${tag} ${i}`, 'tag');
			await save(me, `View ${tag} ${i}`, `?in=${list}&tier=hot`);
		}
	}

	it('the same number of queries with 2 or 30 views and groups', async () => {
		const me = await user('member');
		await db.prepare(`INSERT INTO contacts (email) VALUES ('a@event.example.net')`).run();
		await seed(me, 2, 'a');
		const small = counting(db);
		const first = (await contactsLoad(loadEvent('?tier=hot', me, small.db))) as any;
		expect(first.views).toHaveLength(2);
		await seed(me, 28, 'b');
		const big = counting(db);
		const second = (await contactsLoad(loadEvent('?tier=hot', me, big.db))) as any;
		expect(second.views).toHaveLength(30);
		expect(big.queries()).toBe(small.queries());
	});
});
