// #825: the Contacts page's groups rail — rule-based segments as `in=` / `notin=` filters (table,
// count, bulk "all matching" and the feed export agree), cached segment counts (refresh cap,
// stale versus fresh, never counted = null, recount on rule save), the rail's rename / archive /
// delete actions with their permission checks, the loader's query count, and the rail helpers.
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { parseRules } from '../src/lib/server/segment-query';
import {
	CONTACTS_WHERE_MAX_BINDS,
	FILTER_TOO_BIG_MESSAGE,
	FilterTooBigError,
	contactsWhere,
	guardContactsFilter,
	parseContactsFilter,
	resolveContactsFilter
} from '../src/lib/server/contacts-query';
import { contactsFilterQuery, runBulkForm } from '../src/lib/server/contact-bulk';
import { RULES_IN_GROUP, RULES_NOT_IN_GROUP, feedExportCsv, filterToRules } from '../src/lib/server/contacts-overview';
import { CONTACT_ACTIVITY_TYPES, recentActivity } from '../src/lib/server/activity';
import { GET as feedExportGET } from '../src/routes/contacts/activity/export/+server';
import {
	SEGMENT_COUNT_REFRESH_PER_LOAD,
	refreshSegmentCount,
	refreshStaleSegmentCounts,
	sqlTime
} from '../src/lib/server/segment-counts';
import { loadContactGroups } from '../src/lib/server/contact-groups';
import { invalidateGroupRules, planGroupDelete, rulesToHandPicked } from '../src/lib/server/groups-bulk';
import { createAutomation } from '../src/lib/server/automation-write';
import { actions as contactsActions } from '../src/routes/contacts/+page.server';
import { actions as listActions } from '../src/routes/lists/[id]/+page.server';
import { load as groupsKindLoad } from '../src/routes/groups/[kind]/+page.server';
import {
	NOT_COUNTED,
	RAIL_LIMIT,
	countLabel,
	RAIL_COOKIE,
	groupLinkStatus,
	groupsPageDeleteHref,
	railCollapsedFromCookie,
	railCookieLine,
	saveRailCookie,
	loadRailCollapsed,
	railSections,
	railToggle,
	saveRailCollapsed
} from '../src/lib/groups-rail';
import contactsPage from '../src/routes/contacts/+page.svelte?raw';
import overviewSrc from '../src/lib/components/ContactsOverview.svelte?raw';
import railSrc from '../src/lib/components/GroupsRail.svelte?raw';
import pickerSrc from '../src/lib/components/GroupPicker.svelte?raw';
import writeGroupsSrc from '../src/lib/server/ai/tools/write-groups.ts?raw';
import pageServerSrc from '../src/routes/contacts/+page.server.ts?raw';
import { checkSegmentRules } from '../src/lib/server/segment-query';

const db = (env as any).DB as D1Database;
// One fixed clock for every time-dependent call in this file (passed in, never read).
const NOW = new Date('2026-12-01T12:00:00Z');
const minutesAgo = (m: number) => sqlTime(new Date(NOW.getTime() - m * 60_000));

beforeEach(async () => {
	await db.batch([
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM trigger_segment_members'),
		db.prepare('DELETE FROM trigger_segment_state'),
		db.prepare('DELETE FROM automation_labels'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM replies'),
		db.prepare('DELETE FROM campaign_audiences'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts')
	]);
});

const one = async <T>(sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).first<T>())!;

async function contact(email: string, opts: { source?: string; subscribed?: number; archived?: boolean } = {}): Promise<number> {
	return (
		await one<{ id: number }>(
			'INSERT INTO contacts (email, source, subscribed, archived_at) VALUES (?, ?, ?, ?) RETURNING id',
			email,
			opts.source ?? null,
			opts.subscribed ?? 1,
			opts.archived ? '2026-11-01 00:00:00' : null
		)
	).id;
}

async function group(name: string, kind: string, extra: { rules?: unknown; publicTopic?: boolean } = {}): Promise<number> {
	return (
		await one<{ id: number }>(
			'INSERT INTO lists (name, kind, rules, public_topic) VALUES (?, ?, ?, ?) RETURNING id',
			name,
			kind,
			extra.rules ? JSON.stringify(extra.rules) : null,
			extra.publicTopic ? 1 : 0
		)
	).id;
}

async function member(listId: number, contactId: number) {
	await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(listId, contactId).run();
}

const sourceIs = (v: string) => ({ match: 'all', rules: [{ field: 'source', op: 'is', value: v }] });

async function tableIds(qs: string): Promise<number[]> {
	const f = await resolveContactsFilter(db, parseContactsFilter(new URLSearchParams(qs)));
	const { where, params } = contactsWhere(f);
	return (await db.prepare(`SELECT id FROM contacts ${where} ORDER BY id`).bind(...params).all<{ id: number }>()).results.map((r) => r.id);
}

async function tableCount(qs: string): Promise<number> {
	const f = await resolveContactsFilter(db, parseContactsFilter(new URLSearchParams(qs)));
	const { where, params } = contactsWhere(f);
	return (await one<{ n: number }>(`SELECT COUNT(*) AS n FROM contacts ${where}`, ...params)).n;
}

async function bulkIds(qs: string): Promise<number[]> {
	const q = await contactsFilterQuery(db, new URLSearchParams(qs));
	return (await db.prepare(`${q.sql} ORDER BY id`).bind(...q.binds).all<{ id: number }>()).results.map((r) => r.id);
}

describe('in= / notin= with a rule-based segment (#825)', () => {
	it('the table, its count, bulk "all matching" and the feed export agree', async () => {
		const a = await contact('a@event.example.net', { source: 'event-825' });
		const b = await contact('b@event.example.net', { source: 'event-825', subscribed: 0 });
		const c = await contact('c@other.example.net', { source: 'web' });
		await contact('d@event.example.net', { source: 'event-825', archived: true });
		const seg = await group('Event people', 'segment', { rules: sourceIs('event-825') });

		// Default view (active audience): the subscribed member only.
		expect(await tableIds(`in=${seg}`)).toEqual([a]);
		expect(await tableCount(`in=${seg}`)).toBe(1);
		expect(await bulkIds(`in=${seg}`)).toEqual([a]);
		// status=all adds the unsubscribed member; archived contacts are never members.
		expect(await tableIds(`in=${seg}&status=all`)).toEqual([a, b]);
		expect(await bulkIds(`in=${seg}&status=all`)).toEqual([a, b]);
		expect(await tableIds(`in=${seg}&archived=1`)).toEqual([]);
		// notin: everyone active outside the segment.
		expect(await tableIds(`notin=${seg}`)).toEqual([c]);
		expect(await tableCount(`notin=${seg}`)).toBe(1);
		expect(await bulkIds(`notin=${seg}`)).toEqual([c]);
		expect(await tableIds(`notin=${seg}&status=all`)).toEqual([c]);

		// The feed export is scoped by the same filter.
		for (const [id, from] of [
			[a, 'a@event.example.net'],
			[c, 'c@other.example.net']
		] as const) {
			await db
				.prepare(`INSERT INTO replies (contact_id, from_email, subject, text, received_at) VALUES (?, ?, 'Hi', 'Hello', '2026-11-20 10:00:00')`)
				.bind(id, from)
				.run();
		}
		const inSeg = await feedExportCsv(db, new URLSearchParams(`in=${seg}&feed_types=reply`), { now: NOW });
		expect(inSeg.rows).toBe(1);
		expect(inSeg.csv).toContain('a@event.example.net');
		expect(inSeg.csv).not.toContain('c@other.example.net');
		const outSeg = await feedExportCsv(db, new URLSearchParams(`notin=${seg}&feed_types=reply`), { now: NOW });
		expect(outSeg.rows).toBe(1);
		expect(outSeg.csv).toContain('c@other.example.net');
	});

	it('hand-picked groups still match on their rows; both filters combine', async () => {
		const a = await contact('a@event.example.net', { source: 'event-825' });
		const c = await contact('c@other.example.net', { source: 'web' });
		const list = await group('Newsletter', 'list');
		await member(list, a);
		await member(list, c);
		const seg = await group('Event people', 'segment', { rules: sourceIs('event-825') });
		expect(await tableIds(`in=${list}`)).toEqual([a, c]);
		expect(await tableIds(`in=${list}&notin=${seg}`)).toEqual([c]);
		expect(await tableIds(`in=${seg}&notin=${list}`)).toEqual([]);
	});

	it('resolving is idempotent and a hand-picked segment carries no rules', async () => {
		const seg = await group('Picked', 'segment');
		const rules = await group('Ruled', 'segment', { rules: sourceIs('x') });
		const f = await resolveContactsFilter(db, parseContactsFilter(new URLSearchParams(`in=${seg}&notin=${rules}`)));
		expect(f.inRules).toBeNull();
		expect(f.notInRules?.rules[0].value).toBe('x');
		expect(await resolveContactsFilter(db, f)).toBe(f);
	});
});

describe('cached segment counts (#825)', () => {
	it('a load recounts at most the cap, never counted first, then the oldest', async () => {
		await contact('a@event.example.net', { source: 'event-825' });
		const ids: number[] = [];
		for (let i = 0; i < 5; i++) ids.push(await group(`Seg ${i}`, 'segment', { rules: sourceIs('event-825') }));

		const first = await refreshStaleSegmentCounts(db, { now: NOW });
		expect(first.size).toBe(SEGMENT_COUNT_REFRESH_PER_LOAD);
		expect([...first.values()].every((v) => v.count === 1 && v.at === sqlTime(NOW))).toBe(true);
		const second = await refreshStaleSegmentCounts(db, { now: NOW });
		expect(second.size).toBe(5 - SEGMENT_COUNT_REFRESH_PER_LOAD);
		// All fresh now: nothing to do.
		expect((await refreshStaleSegmentCounts(db, { now: NOW })).size).toBe(0);

		// Stale versus fresh: 11 minutes old is stale, 9 minutes old is not.
		await db.prepare('UPDATE lists SET member_count_at = ? WHERE id = ?').bind(minutesAgo(11), ids[0]).run();
		await db.prepare('UPDATE lists SET member_count_at = ? WHERE id = ?').bind(minutesAgo(9), ids[1]).run();
		expect([...(await refreshStaleSegmentCounts(db, { now: NOW })).keys()]).toEqual([ids[0]]);

		// Order: never counted, then the oldest.
		await db.prepare('UPDATE lists SET member_count_at = ? WHERE id = ?').bind(minutesAgo(30), ids[2]).run();
		await db.prepare('UPDATE lists SET member_count_at = ? WHERE id = ?').bind(minutesAgo(20), ids[3]).run();
		await db.prepare('UPDATE lists SET member_count = NULL, member_count_at = NULL WHERE id = ?').bind(ids[4]).run();
		expect([...(await refreshStaleSegmentCounts(db, { now: NOW, limit: 2 })).keys()]).toEqual([ids[4], ids[2]]);
	});

	it('a segment never counted shows null (a dash), not 0; hand-picked counts are exact', async () => {
		const a = await contact('a@event.example.net', { source: 'event-825' });
		const list = await group('Newsletter', 'list');
		await member(list, a);
		for (let i = 0; i < SEGMENT_COUNT_REFRESH_PER_LOAD + 1; i++) await group(`Seg ${i}`, 'segment', { rules: sourceIs('event-825') });
		const g = await loadContactGroups(db, { now: NOW });
		const counts = g.segment.map((s) => s.count);
		expect(counts.filter((n) => n === 1)).toHaveLength(SEGMENT_COUNT_REFRESH_PER_LOAD);
		expect(counts.filter((n) => n === null)).toHaveLength(1);
		expect(g.segment.every((s) => s.dynamic)).toBe(true);
		expect(g.list.find((l) => l.id === list)?.count).toBe(1);
		expect(countLabel(null)).toBe(NOT_COUNTED);
		expect(countLabel(1234)).toBe('1,234');
	});

	it('saving rules recounts the segment at once', async () => {
		await contact('a@event.example.net', { source: 'event-825' });
		await contact('b@event.example.net', { source: 'event-825' });
		const seg = await group('Event people', 'segment', { rules: sourceIs('nobody') });
		expect(await refreshSegmentCount(db, seg, NOW)).toBe(0);
		const fd = new FormData();
		fd.set('rules', JSON.stringify(sourceIs('event-825')));
		await listActions.saveRules({
			platform: { env },
			params: { id: String(seg) },
			request: new Request(`https://app.test/lists/${seg}?/saveRules`, { method: 'POST', body: fd })
		} as any);
		expect((await one<{ member_count: number }>('SELECT member_count FROM lists WHERE id = ?', seg)).member_count).toBe(2);
		// A hand-picked group is not cached.
		const list = await group('Newsletter', 'list');
		expect(await refreshSegmentCount(db, list, NOW)).toBeNull();
	});
});

describe('the groups loader makes a fixed number of queries (#825)', () => {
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

	async function seed(n: number, tag: string) {
		for (let i = 0; i < n; i++) {
			await group(`List ${tag} ${i}`, 'list');
			await group(`Tag ${tag} ${i}`, 'tag');
			await group(`Seg ${tag} ${i}`, 'segment', { rules: sourceIs('event-825') });
		}
	}

	it('the same count with 4 or 44 of each kind', async () => {
		await contact('a@event.example.net', { source: 'event-825' });
		await seed(4, 'a');
		const small = counting(db);
		await loadContactGroups(small.db, { now: NOW });
		await seed(40, 'b');
		await db.prepare(`UPDATE lists SET member_count = NULL, member_count_at = NULL WHERE kind = 'segment'`).run();
		const big = counting(db);
		const g = await loadContactGroups(big.db, { now: NOW });
		expect(g.list).toHaveLength(44);
		expect(g.tag).toHaveLength(44);
		expect(g.segment).toHaveLength(44);
		expect(big.queries()).toBe(small.queries());
	});
});

describe('rail actions on /contacts (#825)', () => {
	const admin = { id: 1, github_login: 'adm', role: 'admin', name: null, avatar_url: null } as any;
	const memberUser = { id: 2, github_login: 'mem', role: 'member', name: null, avatar_url: null } as any;

	async function act(name: 'renameGroup' | 'archiveGroup' | 'deleteGroup', fields: Record<string, string>, user: unknown): Promise<any> {
		const fd = new FormData();
		for (const [k, v] of Object.entries(fields)) fd.set(k, v);
		return (contactsActions as any)[name]({
			platform: { env },
			locals: { user },
			request: new Request(`https://app.test/contacts?/${name}`, { method: 'POST', body: fd })
		} as any);
	}

	it('rename: members and admins; a taken name is refused', async () => {
		const list = await group('Newsletter', 'list');
		await group('Customers', 'list');
		const ok = await act('renameGroup', { id: String(list), name: 'Weekly news' }, memberUser);
		expect(ok.groupMessage).toMatch(/Weekly news/);
		expect((await one<{ name: string }>('SELECT name FROM lists WHERE id = ?', list)).name).toBe('Weekly news');
		const clash = await act('renameGroup', { id: String(list), name: 'customers' }, admin);
		expect(clash.status).toBe(400);
		expect(clash.data.groupError).toMatch(/already exists/);
	});

	it('archive: admins only, lists and segments only, with the Groups pages checks', async () => {
		const list = await group('Newsletter', 'list');
		const refused = await act('archiveGroup', { id: String(list) }, memberUser);
		expect(refused.status).toBe(403);
		const none = await act('archiveGroup', { id: String(list) }, null);
		expect(none.status).toBe(403);
		expect((await one<{ a: string | null }>('SELECT archived_at AS a FROM lists WHERE id = ?', list)).a).toBeNull();

		const ok = await act('archiveGroup', { id: String(list) }, admin);
		expect(ok.groupMessage).toMatch(/Archived/);
		expect((await one<{ a: string | null }>('SELECT archived_at AS a FROM lists WHERE id = ?', list)).a).not.toBeNull();

		const tag = await group('hot', 'tag');
		expect((await act('archiveGroup', { id: String(tag) }, admin)).status).toBe(400);
		const topic = await group('Topic list', 'list', { publicTopic: true });
		const t = await act('archiveGroup', { id: String(topic) }, admin);
		expect(t.status).toBe(400);
		expect(t.data.groupError).toMatch(/topic/);
	});

	it('delete: only without a typed confirmation; otherwise the Groups page', async () => {
		const small = await group('Small', 'tag');
		await member(small, await contact('a@x.example.net'));
		const ok = await act('deleteGroup', { id: String(small) }, memberUser);
		expect(ok.groupMessage).toMatch(/Deleted/);
		expect(await db.prepare('SELECT id FROM lists WHERE id = ?').bind(small).first()).toBeNull();

		const triggering = await group('Starts something', 'list');
		await createAutomation(db, { name: 'Welcome', triggers: [{ type: 'list_added', list_id: triggering }], reentry: 'once' }, { kind: 'system' } as const);
		const refused = await act('deleteGroup', { id: String(triggering) }, admin);
		expect(refused.status).toBe(400);
		expect(refused.data.groupHref).toBe(groupsPageDeleteHref('list', 'Starts something'));
		expect(await db.prepare('SELECT id FROM lists WHERE id = ?').bind(triggering).first()).not.toBeNull();

		// The loader flags them the same way.
		const g = await loadContactGroups(db, { now: NOW });
		expect(g.list.find((l) => l.id === triggering)?.quickDelete).toBe(false);
		expect((await planGroupDelete(db, [triggering], 'list')).needsTyped).toBe(true);
		expect((await planGroupDelete(db, [small], 'tag')).needsTyped).toBe(false);
	});
});

describe('rail helpers + wiring (#825)', () => {
	const many = Array.from({ length: RAIL_LIMIT + 3 }, (_, i) => ({ id: i + 1, name: `L${i + 1}`, count: i }));
	const groups = {
		list: many,
		segment: [
			{ id: 50, name: 'Hot leads', count: null, dynamic: true },
			{ id: 51, name: 'Old', count: 9, archived: true }
		],
		tag: [{ id: 60, name: 'hot', count: 2 }]
	};

	it('largest first, capped until expanded; archived left out; search shows every match', () => {
		const secs = railSections(groups);
		expect(secs.map((s) => s.kind)).toEqual(['list', 'segment', 'tag']);
		expect(secs[0].items).toHaveLength(RAIL_LIMIT);
		expect(secs[0].items[0].count).toBe(RAIL_LIMIT + 2);
		expect(secs[0].more).toBe(true);
		expect(secs[0].manageHref).toBe('/groups/list');
		expect(secs[1].items.map((g) => g.id)).toEqual([50]);
		expect(railSections(groups, '', ['list'])[0].items).toHaveLength(RAIL_LIMIT + 3);
		const hot = railSections(groups, 'HOT');
		expect(hot.map((s) => [s.kind, s.items.map((g) => g.id)])).toEqual([
			['segment', [50]],
			['tag', [60]]
		]);
		expect(railSections(groups, 'zzz')).toEqual([]);
	});

	it('a row toggles the filter; the collapse choice survives storage that throws', () => {
		expect(railToggle(5, null)).toBe(5);
		expect(railToggle(5, 7)).toBe(5);
		expect(railToggle(5, 5)).toBeNull();
		const store = new Map<string, string>();
		const mem = {
			getItem: (k: string) => store.get(k) ?? null,
			setItem: (k: string, v: string) => void store.set(k, v),
			removeItem: (k: string) => void store.delete(k)
		};
		saveRailCollapsed(mem, true);
		expect(loadRailCollapsed(mem)).toBe(true);
		saveRailCollapsed(mem, false);
		expect(loadRailCollapsed(mem)).toBe(false);
		const broken = {
			getItem: () => {
				throw new Error('blocked');
			},
			setItem: () => {
				throw new Error('blocked');
			},
			removeItem: () => {
				throw new Error('blocked');
			}
		};
		expect(loadRailCollapsed(broken)).toBe(false);
		expect(() => saveRailCollapsed(broken, true)).not.toThrow();
		expect(loadRailCollapsed(null)).toBe(false);
	});

	it('the page renders the rail and a Groups button; rule segments are picker rows', () => {
		expect(contactsPage).toContain('<GroupsRail');
		expect(contactsPage).toContain('class="groups-btn');
		expect(contactsPage).toContain('railToggle(id, data.filter.inGroup)');
		expect(railSrc).toContain('?/renameGroup');
		expect(railSrc).toContain('?/archiveGroup');
		expect(railSrc).toContain('?/deleteGroup');
		expect(railSrc).toContain('<SegmentKindChip kind="dynamic"');
		expect(pickerSrc).not.toContain('Live segment: opens its page');
	});
});

describe('review fixes (#825)', () => {
	const admin = { id: 1, github_login: 'adm', role: 'admin', name: null, avatar_url: null } as any;

	async function act(name: string, fields: Record<string, string>): Promise<any> {
		const fd = new FormData();
		for (const [k, v] of Object.entries(fields)) fd.set(k, v);
		return (contactsActions as any)[name]({
			platform: { env },
			locals: { user: admin },
			request: new Request(`https://app.test/contacts?/${name}`, { method: 'POST', body: fd })
		} as any);
	}

	async function savedMembers(name: string): Promise<number[]> {
		const g = await one<{ id: number; rules: string | null }>(`SELECT id, rules FROM lists WHERE name = ? AND kind = 'segment'`, name);
		expect(g.rules).toBeNull(); // a hand-picked snapshot, not a `list` rule that misses a rules segment
		const rows = await db.prepare('SELECT contact_id AS id FROM list_members WHERE list_id = ? ORDER BY contact_id').bind(g.id).all<{ id: number }>();
		return rows.results.map((r) => r.id);
	}

	it('Save as segment with in= / notin= a rules segment saves exactly the table rows', async () => {
		const a = await contact('a@event.example.net', { source: 'event-825' });
		const b = await contact('b@event.example.net', { source: 'event-825' });
		const c = await contact('c@other.example.net', { source: 'web' });
		const d = await contact('d@other.example.net', { source: 'web' });
		const vip = await group('VIP', 'list');
		for (const id of [a, c]) await member(vip, id);
		const seg = await group('Event people', 'segment', { rules: sourceIs('event-825') });

		expect(await tableIds(`in=${seg}&added_from=2000-01-01`)).toEqual([a, b]);
		const r1 = await act('saveView', { new_segment: 'Saved in', live: '1', in: String(seg), added_from: '2000-01-01' });
		expect(r1.bulkSuccess).toBeTruthy();
		expect(await savedMembers('Saved in')).toEqual(await tableIds(`in=${seg}&added_from=2000-01-01`));
		expect(await savedMembers('Saved in')).toEqual([a, b]);

		const notinQs = `notin=${seg}&in=${vip}`;
		expect(await tableIds(notinQs)).toEqual([c]);
		const r2 = await act('saveView', { new_segment: 'Saved notin', live: '1', notin: String(seg), in: String(vip) });
		expect(r2.bulkSuccess).toBeTruthy();
		expect(await savedMembers('Saved notin')).toEqual(await tableIds(notinQs));
		expect(d).toBeGreaterThan(0);

		// The resolved filter names why it can't be a live rule; an unresolved one would not know.
		const resolved = await resolveContactsFilter(db, parseContactsFilter(new URLSearchParams(`in=${seg}&notin=${vip}`)));
		const { rules, unmapped } = filterToRules(resolved);
		expect(unmapped).toEqual([RULES_IN_GROUP]);
		expect(rules).toEqual([{ field: 'list', op: 'not', value: String(vip) }]);
		const both = await resolveContactsFilter(db, parseContactsFilter(new URLSearchParams(`notin=${seg}`)));
		expect(filterToRules(both).unmapped).toEqual([RULES_NOT_IN_GROUP]);
	});

	it('quick delete is off when rules or conditions use the group or a campaign was sent to it', async () => {
		const used = await group('Used by rules', 'list');
		await group('Uses it', 'segment', { rules: { match: 'all', rules: [{ field: 'list', op: 'in', value: String(used) }] } });
		const sent = await group('Sent to', 'list');
		await db.prepare(`INSERT INTO campaigns (subject, body_md, body_html, from_email, list_id, status) VALUES ('Hi', 'Hi', '<p>Hi</p>', 'me@app.example', ?, 'sent')`).bind(sent).run();
		const free = await group('Free', 'tag');
		const g = await loadContactGroups(db, { now: NOW });
		expect(g.list.find((l) => l.id === used)?.quickDelete).toBe(false);
		expect(g.list.find((l) => l.id === sent)?.quickDelete).toBe(false);
		expect(g.tag.find((l) => l.id === free)?.quickDelete).toBe(true);

		const refused = await act('deleteGroup', { id: String(used) });
		expect(refused.status).toBe(400);
		expect(refused.data.groupError).toMatch(/segment rules or automation conditions/);
		expect(refused.data.groupHref).toBe(groupsPageDeleteHref('list', 'Used by rules'));
		expect(await db.prepare('SELECT id FROM lists WHERE id = ?').bind(used).first()).not.toBeNull();
		const ok = await act('deleteGroup', { id: String(free) });
		expect(ok.groupMessage).toBe('Deleted 1 tag and removed 0 memberships (contacts kept).');
	});

	it('a rules segment that asks about subscription links with status=all', async () => {
		const seg = await group('Unsubscribed people', 'segment', { rules: { match: 'all', rules: [{ field: 'subscribed', op: 'no' }] } });
		const plain = await group('Event people', 'segment', { rules: sourceIs('event-825') });
		const g = await loadContactGroups(db, { now: NOW });
		expect(g.segment.find((s) => s.id === seg)?.asksSubscription).toBe(true);
		expect(g.segment.find((s) => s.id === plain)?.asksSubscription).toBeUndefined();
		expect(groupLinkStatus(true, 'active')).toBe('all');
		expect(groupLinkStatus(true, 'subscribed')).toBeUndefined();
		expect(groupLinkStatus(true, 'pending')).toBeUndefined();
		// Leaving never takes away an All (the person may have picked it).
		expect(groupLinkStatus(false, 'all')).toBeUndefined();
		expect(groupLinkStatus(false, 'active')).toBeUndefined();
		expect(contactsPage).toContain('groupFilterHref(railToggle(id, data.filter.inGroup))');
	});

	it('a filter that binds too many values matches nobody with a message, never a 500', async () => {
		await contact('a@event.example.net', { source: 'event-825' });
		// Stored directly (the editor caps a segment at 30 conditions): 2 × 50 rules, one value each.
		const many = { match: 'any', rules: Array.from({ length: 50 }, (_, i) => ({ field: 'source', op: 'contains', value: `s${i}` })) };
		const a = await group('Big A', 'segment', { rules: many });
		const b = await group('Big B', 'segment', { rules: many });
		const over = `in=${a}&notin=${b}`;
		const g = await resolveContactsFilter(db, parseContactsFilter(new URLSearchParams(over)));
		expect(() => contactsWhere(g)).toThrow(FilterTooBigError);
		expect(() => contactsWhere(g)).toThrow(FILTER_TOO_BIG_MESSAGE);
		const guarded = guardContactsFilter(g);
		expect(guarded.blocked).toBe(FILTER_TOO_BIG_MESSAGE);
		expect(contactsWhere(guarded)).toEqual({ where: 'WHERE 0', params: [] });
		// One big segment alone still works.
		expect(contactsWhere(guardContactsFilter(await resolveContactsFilter(db, parseContactsFilter(new URLSearchParams(`in=${a}`))))).params.length).toBeLessThanOrEqual(
			CONTACTS_WHERE_MAX_BINDS
		);

		const fd = new FormData();
		for (const [k, v] of new URLSearchParams(over)) fd.set(k, v);
		fd.set('all', '1');
		fd.set('tag', 'never');
		const out = await runBulkForm(db, fd, 'add_tag', { query: () => contactsFilterQuery(db, fd) });
		expect(out).toEqual({ ok: false, status: 400, error: FILTER_TOO_BIG_MESSAGE });
	});

	it('the stale recount never throws: a failing database gives an empty map', async () => {
		const broken = {
			prepare: () => {
				throw new Error('D1 is down');
			},
			batch: () => Promise.reject(new Error('D1 is down'))
		} as unknown as D1Database;
		const out = await refreshStaleSegmentCounts(broken, { now: NOW });
		expect(out.size).toBe(0);
	});

	it('rule rewrites and turning hand-picked clear or stale the cached count', async () => {
		await contact('a@event.example.net', { source: 'event-825' });
		const list = await group('Gone soon', 'list');
		const seg = await group('Uses list', 'segment', {
			rules: { match: 'all', rules: [sourceIs('event-825').rules[0], { field: 'list', op: 'not', value: String(list) }] }
		});
		expect(await refreshSegmentCount(db, seg, NOW)).toBe(1);
		await invalidateGroupRules(db, [list]);
		const row = await one<{ member_count: number | null; member_count_at: string | null }>('SELECT member_count, member_count_at FROM lists WHERE id = ?', seg);
		expect(row.member_count_at).toBeNull();
		expect(row.member_count).toBe(1); // still shown until recounted, and first in line for it
		expect([...(await refreshStaleSegmentCounts(db, { now: NOW })).keys()]).toEqual([seg]);

		// #836: a segment with a marked (deleted) rule is broken: turning it hand-picked is refused (it
		// would keep nobody and stop being broken). Removing the marked rule is the way out.
		await expect(rulesToHandPicked(db, seg)).rejects.toThrow(/condition 2 uses something that was deleted/);
		expect(parseRules((await one<{ rules: string }>('SELECT rules FROM lists WHERE id = ?', seg)).rules)?.rules).toHaveLength(2);
		await db.prepare('UPDATE lists SET rules = ? WHERE id = ?').bind(JSON.stringify(sourceIs('event-825')), seg).run();
		expect(await rulesToHandPicked(db, seg)).toBe(1);
		const after = await one<{ member_count: number | null; member_count_at: string | null }>('SELECT member_count, member_count_at FROM lists WHERE id = ?', seg);
		expect(after).toEqual({ member_count: null, member_count_at: null });
	});

	it('/groups/segment?archived=1 recounts archived segments', async () => {
		await contact('a@event.example.net', { source: 'event-825' });
		const seg = await group('Old event', 'segment', { rules: sourceIs('event-825') });
		await db.prepare(`UPDATE lists SET archived_at = '2026-11-01 00:00:00' WHERE id = ?`).bind(seg).run();
		const event = (qs: string) =>
			({
				params: { kind: 'segment' },
				url: new URL(`https://app.test/groups/segment${qs}`),
				platform: { env },
				locals: { user: admin },
				depends: () => {}
			}) as any;
		const active = (await groupsKindLoad(event(''))) as any;
		expect(active.groups.find((g: { id: number }) => g.id === seg)).toBeUndefined();
		expect((await one<{ n: number | null }>('SELECT member_count AS n FROM lists WHERE id = ?', seg)).n).toBeNull();
		const archived = (await groupsKindLoad(event('?archived=1'))) as any;
		expect(archived.groups.find((g: { id: number }) => g.id === seg)?.count).toBe(1);
	});

	it('the drawer traps focus and the row menu is plain buttons', () => {
		expect(railSrc).toContain('trapTab');
		expect(railSrc).toContain('onfocusin={onWindowFocusIn}');
		expect(railSrc).not.toContain('role="menu"');
		expect(railSrc).not.toContain('menuitem');
		expect(railSrc).toContain('aria-controls="rail-menu-{g.id}"');
	});
});

describe('second review (#825)', () => {
	const admin = { id: 1, github_login: 'adm', role: 'admin', name: null, avatar_url: null } as any;
	const rulesOf = (n: number) => ({ match: 'any', rules: Array.from({ length: n }, (_, i) => ({ field: 'source', op: 'contains', value: `s${i}` })) });
	// Real segments stay within the editor's 30 conditions: In group has 30 "visited in the last N
	// days" rules (2 values each, 60 in all); Not in group has 30 rules, `v` of them two-value
	// (visited) and the rest one-value (source): 90 + v values from the two segments.
	const visited = (i: number) => ({ field: 'visited', op: 'contains', value: `/p${i}`, value2: '30' });
	const visited30 = { match: 'any', rules: Array.from({ length: 30 }, (_, i) => visited(i)) };
	const mixed30 = (v: number) => ({
		match: 'any',
		rules: Array.from({ length: 30 }, (_, i) => (i < v ? visited(100 + i) : { field: 'source', op: 'contains', value: `s${i}` }))
	});
	const filterWith = (v: number) => ({
		...parseContactsFilter(new URLSearchParams('in=1&notin=2')),
		inRules: visited30 as any,
		notInRules: mixed30(v) as any
	});

	// Also covers expression depth: 30 OR'd conditions nested in the feed's queries (balancedJoin).
	it('a scope of 93 to 98 values reads the whole feed within the bind limit', async () => {
		const a = await contact('a@feed.example.net', { source: 's1' });
		await db.prepare(`INSERT INTO replies (contact_id, from_email, subject, text, received_at) VALUES (?, 'a@feed.example.net', 'Hi', 'Hello', '2026-11-20 10:00:00')`).bind(a).run();
		const seen: number[] = [];
		for (let v = 0; v <= 30; v++) {
			const g = guardContactsFilter(filterWith(v));
			if (g.blocked) break;
			const { where, params } = contactsWhere(g);
			if (params.length < 93) continue;
			seen.push(params.length);
			const items = await recentActivity(db, {
				limit: 50,
				types: CONTACT_ACTIVITY_TYPES,
				scope: { where, binds: params },
				since: '2026-01-01 00:00:00'
			});
			// a matches nobody's rules here (no site visits), so the scope is empty: no error is the point.
			expect(items.every((i) => i.contact_id !== a)).toBe(true);
		}
		expect(seen).toEqual([93, 94, 95, 96, 97, 98]);
	});

	it('the feed CSV export refuses a filter past the bind limit in plain words', async () => {
		const many = rulesOf(50);
		const x = await group('Big A', 'segment', { rules: many });
		const y = await group('Big B', 'segment', { rules: many });
		const qs = `in=${x}&notin=${y}&feed_types=reply`;
		const out = await feedExportCsv(db, new URLSearchParams(qs), { now: NOW });
		expect(out).toEqual({ csv: '', rows: 0, error: FILTER_TOO_BIG_MESSAGE });
		const res = await feedExportGET({ platform: { env }, url: new URL(`https://app.test/contacts/activity/export?${qs}`) } as any);
		expect(res.status).toBe(400);
		expect(await res.text()).toBe(FILTER_TOO_BIG_MESSAGE);
	});

	it('segments whose count keeps failing wait their turn; the others still get counted', async () => {
		await contact('a@event.example.net', { source: 'event-825' });
		const bad: number[] = [];
		for (let i = 0; i < 3; i++) bad.push(await group(`Bad ${i}`, 'segment', { rules: sourceIs(`boom-${i}`) }));
		const good: number[] = [];
		for (let i = 0; i < 3; i++) good.push(await group(`Good ${i}`, 'segment', { rules: sourceIs('event-825') }));
		// A database whose count fails for the "boom" segments only.
		const flaky = {
			prepare: (sql: string) => {
				const st = db.prepare(sql);
				return {
					bind: (...binds: unknown[]) => {
						const bound = st.bind(...binds);
						if (sql.startsWith('SELECT COUNT(*) AS n FROM contacts c') && binds.some((b) => String(b).startsWith('boom'))) {
							return { first: () => Promise.reject(new Error('count failed')) };
						}
						return bound;
					}
				};
			},
			batch: (stmts: D1PreparedStatement[]) => db.batch(stmts)
		} as unknown as D1Database;

		const first = await refreshStaleSegmentCounts(flaky, { now: NOW });
		expect([...first.keys()]).toEqual([]); // the three oldest ids are the bad ones; all failed
		for (const id of bad) {
			const r = await one<{ member_count: number | null; member_count_at: string | null }>('SELECT member_count, member_count_at FROM lists WHERE id = ?', id);
			expect(r).toEqual({ member_count: null, member_count_at: sqlTime(NOW) }); // stamped, shown as a dash
		}
		// Next load: the failed ones wait (tried just now), so the good ones are counted.
		const second = await refreshStaleSegmentCounts(flaky, { now: NOW });
		expect([...second.keys()].sort((p, q) => p - q)).toEqual(good);
		const g = await loadContactGroups(db, { now: NOW });
		expect(g.segment.filter((s) => bad.includes(s.id)).every((s) => s.count === null)).toBe(true);
	});

	it('the old unguarded segment delete is gone', () => {
		expect((contactsActions as any).deleteSegment).toBeUndefined();
		expect(contactsPage).not.toContain('segError');
	});

	it('Save as segment live stores rules that pass the editor check', async () => {
		const fd = new FormData();
		fd.set('new_segment', 'Live view');
		fd.set('live', '1');
		fd.set('source', 'event-825');
		fd.set('tier', 'hot');
		const r: any = await (contactsActions as any).saveView({
			platform: { env },
			locals: { user: admin },
			request: new Request('https://app.test/contacts?/saveView', { method: 'POST', body: fd })
		});
		expect(r.bulkSuccess).toMatch(/Saved dynamic segment/);
		const stored = await one<{ rules: string }>(`SELECT rules FROM lists WHERE name = 'Live view'`);
		const checked = checkSegmentRules(stored.rules);
		expect(checked.ok).toBe(true);
		if (checked.ok) expect(stored.rules).toBe(checked.json);
		expect(pageServerSrc).toContain('const checked = await checkSegmentRulesIn(db, ');
	});

	it('the assistant segment tools mark the cached count stale before recounting', () => {
		expect(writeGroupsSrc.match(/UPDATE lists SET rules = \?, member_count_at = NULL WHERE id = \?/g)?.length).toBe(3);
		expect(writeGroupsSrc).not.toMatch(/UPDATE lists SET rules = \? WHERE/);
	});
});

describe('page layout (#825 browser QA)', () => {
	const at = (needle: string) => {
		const i = contactsPage.indexOf(needle);
		expect(i, needle).toBeGreaterThan(-1);
		return i;
	};

	it('the rail is the first item of the layout, before the Overview and the table', () => {
		const head = at('<div class="pagehead">');
		const layout = at('<div class="contacts-layout"');
		const rail = at('<GroupsRail');
		const col = at('<div class="contacts-col">');
		const overview = at('<ContactsOverview');
		const table = at('<section class="card contacts-main">');
		expect(head).toBeLessThan(layout);
		expect(layout).toBeLessThan(rail);
		expect(rail).toBeLessThan(col);
		expect(col).toBeLessThan(overview);
		expect(overview).toBeLessThan(table);
	});

	it('the Groups button sits in the header actions beside Import CSV, not in the table toolbar', () => {
		const actions = contactsPage.slice(at('<span class="head-actions">'), at('<div class="contacts-layout"'));
		expect(actions).toContain('>Import CSV</button>');
		expect(actions).toContain('class="groups-btn secondary"');
		expect(actions).toContain('bind:this={groupsButton}');
		expect(actions).toContain('aria-controls="contacts-groups-rail"');
		const toolbar = contactsPage.slice(at('<div class="contacts-tools">'), at('<ContactFilters'));
		expect(toolbar).not.toContain('groups-btn');
		expect(toolbar).toContain('<GroupPicker');
		expect(contactsPage).not.toContain('GroupsMenu');
		expect(contactsPage).toContain('onDrawerClosed={() => groupsButton?.focus()}');
	});

	it('wide page, folded state from a cookie, rows keep the scroll position', () => {
		expect(pageServerSrc).toContain('wideLayout: true as const');
		expect(pageServerSrc).toContain('railCollapsedFromCookie(event.cookies.get(RAIL_COOKIE))');
		expect(railCollapsedFromCookie('collapsed')).toBe(true);
		expect(railCollapsedFromCookie('open')).toBe(false);
		expect(railCollapsedFromCookie(undefined)).toBe(false);
		expect(railCookieLine(true)).toBe(`${RAIL_COOKIE}=collapsed; Path=/contacts; Max-Age=31536000; SameSite=Lax`);
		const doc = { cookie: '' };
		saveRailCookie(doc, true);
		expect(doc.cookie).toContain('contacts_rail=collapsed');
		const blocked = {
			get cookie() {
				return '';
			},
			set cookie(_v: string) {
				throw new Error('blocked');
			}
		};
		expect(() => saveRailCookie(blocked, false)).not.toThrow();
		// This SvelteKit replaced data-sveltekit-noscroll (it warns) with data-sveltekit-reset="false".
		expect(railSrc).toContain('data-sveltekit-reset="false"');
		expect(railSrc).not.toContain('sveltekit-noscroll');
		expect(railSrc).not.toContain('sveltekit-keepfocus');
		expect(railSrc).toContain('Show groups');
	});
});

describe('one place for groups; Overview cards fit (#825 visual QA)', () => {
	it('the Overview has no Groups card and no group props', () => {
		expect(overviewSrc).not.toContain('<h3>Groups</h3>');
		expect(overviewSrc).not.toContain('groupCounts');
		expect(overviewSrc).not.toContain('mini-add');
		expect(contactsPage).not.toContain('groupCounts');
	});

	it('Engagement mix spans two columns of a container-sized grid', () => {
		expect(overviewSrc).toContain('<section class="card sub ov-wide">\n\t\t\t\t<h3>Engagement mix</h3>');
		expect(overviewSrc).toContain('container-type: inline-size;');
		expect(overviewSrc).toMatch(/@container \(min-width: 600px\)[\s\S]*grid-column: span 2;/);
		expect(overviewSrc).toMatch(/@container \(min-width: 920px\)[\s\S]*repeat\(3, minmax\(0, 1fr\)\)/);
		expect(overviewSrc).toContain('grid-auto-flow: row dense;');
	});

	it('the stacked phone header keeps space below its buttons', () => {
		expect(contactsPage).toMatch(/\.pagehead \{ flex-direction: column;[^}]*margin-bottom: var\(--space-l\);/);
	});
});
