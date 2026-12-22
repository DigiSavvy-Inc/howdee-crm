// #822: import a CSV into a segment (existing or new), "also add to segment", refused targets,
// the legacy bare list_name, enrolment only for new segment members, createGroup's id, and where
// the Contacts page creates and manages groups (#825: the groups rail replaced the header menu).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { createAutomation } from '../src/lib/server/automation-write';
import { enroll } from '../src/lib/server/automations';
import { triggersOf } from '../src/lib/server/automation-triggers';
import { planAlsoSegment, planMainTarget, resolveTargets } from '../src/lib/server/import-targets';
import { clearMxCache } from '../src/lib/server/hygiene';
import { actions } from '../src/routes/contacts/+page.server';
import contactsPage from '../src/routes/contacts/+page.svelte?raw';
import railSrc from '../src/lib/components/GroupsRail.svelte?raw';
import { RAIL_KINDS, railSections } from '../src/lib/groups-rail';
import overviewSrc from '../src/lib/components/ContactsOverview.svelte?raw';
import listPage from '../src/routes/lists/[id]/+page.svelte?raw';

const db = (env as any).DB as D1Database;
const actor = { kind: 'system' } as const;
const realFetch = globalThis.fetch;

beforeEach(async () => {
	// Every domain has a mail server (the import's hygiene check asks DNS over HTTPS).
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		return new Response(JSON.stringify({ Answer: [{ type: url.searchParams.get('type') === 'MX' ? 15 : 1 }] }), { status: 200 });
	}) as typeof fetch;
	clearMxCache();
	await db.batch([
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM trigger_segment_members'),
		db.prepare('DELETE FROM trigger_segment_state'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM events'),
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
afterEach(() => {
	globalThis.fetch = realFetch;
});

const one = async <T>(sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).first<T>())!;
const count = async (sql: string, ...binds: unknown[]) => (await one<{ n: number }>(sql, ...binds)).n;

async function group(name: string, kind: string, extra: { rules?: unknown; archived?: boolean } = {}): Promise<number> {
	return (
		await one<{ id: number }>(
			`INSERT INTO lists (name, kind, rules, archived_at) VALUES (?, ?, ?, ?) RETURNING id`,
			name,
			kind,
			extra.rules ? JSON.stringify(extra.rules) : null,
			extra.archived ? '2026-11-01 00:00:00' : null
		)
	).id;
}

async function runImport(fields: Record<string, string>, emails: string[]) {
	const fd = new FormData();
	fd.set('file', new File([['email', ...emails].join('\n')], 'people.csv', { type: 'text/csv' }));
	fd.set('email_col', 'email');
	for (const [k, v] of Object.entries(fields)) fd.set(k, v);
	return (await actions.import({
		platform: { env },
		request: new Request('https://app.test/contacts?/import', { method: 'POST', body: fd })
	} as any)) as any;
}

const members = (listId: number) => count('SELECT COUNT(*) AS n FROM list_members WHERE list_id = ?', listId);

describe('import into a segment (#822)', () => {
	it('imports into an existing hand-picked segment by id', async () => {
		const seg = await group('VIP customers', 'segment');
		const res = await runImport({ target_id: String(seg) }, ['a@seg822.test', 'b@seg822.test']);
		expect(res.success).toBe(true);
		expect(res.target).toEqual({ id: seg, name: 'VIP customers', kind: 'segment', joined: 2, already: 0 });
		expect(res.also).toBeNull();
		expect(await members(seg)).toBe(2);
		expect(await count("SELECT COUNT(*) AS n FROM lists WHERE kind = 'list'")).toBe(0);
	});

	it('creates a new hand-picked segment by name', async () => {
		const res = await runImport({ target_kind: 'segment', list_name: 'Conference 2026' }, ['c@seg822.test']);
		expect(res.success).toBe(true);
		const seg = await one<{ id: number; kind: string; rules: string | null }>("SELECT id, kind, rules FROM lists WHERE name = 'Conference 2026'");
		expect(seg.kind).toBe('segment');
		expect(seg.rules).toBeNull();
		expect(res.target.id).toBe(seg.id);
		expect(await members(seg.id)).toBe(1);
	});

	it('imports into a list and also adds to a segment, counting who was already there', async () => {
		const list = await group('Newsletter', 'list');
		const seg = await group('Conference 2026', 'segment');
		const prior = (await one<{ id: number }>("INSERT INTO contacts (email, subscribed) VALUES ('d@seg822.test', 1) RETURNING id")).id;
		await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(seg, prior).run();
		const res = await runImport({ target_id: String(list), also_segment_id: String(seg) }, ['d@seg822.test', 'e@seg822.test']);
		expect(res.target).toMatchObject({ id: list, kind: 'list', joined: 2, already: 0 });
		expect(res.also).toEqual({ id: seg, name: 'Conference 2026', kind: 'segment', joined: 1, already: 1 });
		expect(await members(list)).toBe(2);
		expect(await members(seg)).toBe(2);
	});

	it('a new also-segment is created hand-picked', async () => {
		const res = await runImport({ target_kind: 'list', list_name: 'Leads', also_segment_id: '__new__', also_segment_name: 'Fair 2026' }, ['f@seg822.test']);
		expect(res.success).toBe(true);
		const seg = await one<{ id: number; kind: string; rules: string | null }>("SELECT id, kind, rules FROM lists WHERE name = 'Fair 2026'");
		expect(seg).toMatchObject({ kind: 'segment', rules: null });
		expect(await members(seg.id)).toBe(1);
	});

	it('the legacy bare list_name still makes and fills a list', async () => {
		const res = await runImport({ list_name: 'Old style' }, ['g@seg822.test']);
		expect(res.success).toBe(true);
		expect(res.listName).toBe('Old style');
		const list = await one<{ id: number; kind: string }>("SELECT id, kind FROM lists WHERE name = 'Old style'");
		expect(list.kind).toBe('list');
		expect(await members(list.id)).toBe(1);
	});

	describe('refused targets write nothing', () => {
		const cases: [string, () => Promise<Record<string, string>>][] = [
			['a rules segment', async () => ({ target_id: String(await group('Rules seg', 'segment', { rules: { match: 'all', rules: [] } })) })],
			['a tag', async () => ({ target_id: String(await group('hot', 'tag')) })],
			['a company', async () => ({ target_id: String(await group('Acme', 'company')) })],
			['an archived list', async () => ({ target_id: String(await group('Old list', 'list', { archived: true })) })],
			['an unknown id', async () => ({ target_id: '987654' })],
			['a rules segment as the also-segment', async () => ({
				target_kind: 'list',
				list_name: 'Fresh',
				also_segment_id: String(await group('Rules seg 2', 'segment', { rules: { match: 'all', rules: [] } }))
			})],
			['a new segment named like a rules segment', async () => {
				await group('Taken', 'segment', { rules: { match: 'all', rules: [] } });
				return { target_kind: 'segment', list_name: 'Taken' };
			}],
			['a list as the also-segment', async () => ({
				target_kind: 'list',
				list_name: 'Fresh',
				also_segment_id: String(await group('A list', 'list'))
			})],
			['a tag as the also-segment', async () => ({
				target_kind: 'list',
				list_name: 'Fresh',
				also_segment_id: String(await group('a-tag', 'tag'))
			})],
			['an archived segment', async () => ({ target_id: String(await group('Old seg', 'segment', { archived: true })) })],
			['a new list named like an archived list', async () => {
				await group('Retired', 'list', { archived: true });
				return { target_kind: 'list', list_name: 'retired' };
			}]
		];
		for (const [label, fields] of cases) {
			it(label, async () => {
				const res = await runImport(await fields(), ['h@seg822.test']);
				expect(res.status).toBe(400);
				expect(typeof res.data.error).toBe('string');
				expect(await count("SELECT COUNT(*) AS n FROM contacts WHERE email = 'h@seg822.test'")).toBe(0);
				expect(await count('SELECT COUNT(*) AS n FROM list_members')).toBe(0);
				expect(await count("SELECT COUNT(*) AS n FROM lists WHERE name = 'Fresh'")).toBe(0);
			});
		}
	});

	it('enrolls a new segment member once and starts nothing for one already there', async () => {
		const seg = await group('Onboarding', 'segment');
		const made = await createAutomation(db, { name: 'Welcome', triggers: [{ type: 'list_added', list_id: seg }], reentry: 'once' }, actor);
		if (!made.ok) throw new Error(made.error);
		const aid = made.data.automation_id;
		await db
			.prepare(
				`INSERT INTO automation_steps (automation_id, position, type, delay_before_seconds, subject, body_md, from_email)
				 VALUES (?, 0, 'email', 86400, 'Hello', 'Body', 'alan@ourco.example')`
			)
			.bind(aid)
			.run();
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();
		const prior = (await one<{ id: number }>("INSERT INTO contacts (email, subscribed) VALUES ('old@seg822.test', 1) RETURNING id")).id;
		await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(seg, prior).run();

		const res = await runImport({ target_id: String(seg) }, ['old@seg822.test', 'new@seg822.test']);
		expect(res.target).toMatchObject({ joined: 1, already: 1 });
		expect(await count('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ? AND contact_id = ?', aid, prior)).toBe(0);
		const fresh = (await one<{ id: number }>("SELECT id FROM contacts WHERE email = 'new@seg822.test'")).id;
		expect(await count('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ? AND contact_id = ?', aid, fresh)).toBe(1);

		// Importing the same file again starts nothing new.
		await runImport({ target_id: String(seg) }, ['old@seg822.test', 'new@seg822.test']);
		expect(await count('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?', aid)).toBe(1);
	});
});

/** An active automation with these start triggers and one email step a day in. */
async function activeFlow(name: string, listIds: number[], reentry: 'once' | 'multiple' | 'restart', extra: Record<string, unknown> = {}) {
	const made = await createAutomation(
		db,
		{ name, triggers: listIds.map((list_id) => ({ type: 'list_added' as const, list_id })), reentry, ...extra } as any,
		actor
	);
	if (!made.ok) throw new Error(made.error);
	const aid = made.data.automation_id;
	await db
		.prepare(
			`INSERT INTO automation_steps (automation_id, position, type, delay_before_seconds, subject, body_md, from_email)
			 VALUES (?, 0, 'email', 86400, 'Hello', 'Body', 'alan@ourco.example')`
		)
		.bind(aid)
		.run();
	await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();
	return aid;
}
const passesOf = async (aid: number, email: string) =>
	(
		await db
			.prepare(
				`SELECT e.id, e.status, e.completed_reason, e.enrolled_at FROM automation_enrollments e
				 JOIN contacts c ON c.id = e.contact_id WHERE e.automation_id = ? AND c.email = ? ORDER BY e.id`
			)
			.bind(aid, email)
			.all<{ id: number; status: string; completed_reason: string | null; enrolled_at: string }>()
	).results;

describe('an import into a list and a segment (#822)', () => {
	it('an automation triggered by both the list and the also-segment leaves a new contact one active pass', async () => {
		const list = await group('Leads', 'list');
		const seg = await group('Fair 2026', 'segment');
		const aid = await activeFlow('Both', [list, seg], 'multiple');
		const res = await runImport({ target_id: String(list), also_segment_id: String(seg) }, ['both@seg822.test']);
		expect(res.success).toBe(true);
		const p = await passesOf(aid, 'both@seg822.test');
		expect(p).toHaveLength(1);
		expect(p[0].status).toBe('active');
	});

	it('separate automations on the list and the segment each start once', async () => {
		const list = await group('Leads', 'list');
		const seg = await group('Fair 2026', 'segment');
		const onList = await activeFlow('On list', [list], 'multiple');
		const onSeg = await activeFlow('On segment', [seg], 'multiple');
		await runImport({ target_id: String(list), also_segment_id: String(seg) }, ['two@seg822.test']);
		expect(await passesOf(onList, 'two@seg822.test')).toHaveLength(1);
		expect(await passesOf(onSeg, 'two@seg822.test')).toHaveLength(1);
	});

	it('a contact already in the list but new to the segment restarts a restart-mode pass watching both', async () => {
		const list = await group('Leads', 'list');
		const seg = await group('Fair 2026', 'segment');
		const aid = await activeFlow('Both restart', [list, seg], 'restart', { restart_window_seconds: 60, resend_guard_days: 0 });
		const x = (await one<{ id: number }>("INSERT INTO contacts (email, subscribed) VALUES ('x@seg822.test', 1) RETURNING id")).id;
		await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(list, x).run();
		const trig = (await triggersOf(db, aid)).find((t) => t.trigger_list_id === list)!;
		await enroll(db, aid, [x], { trigger: { id: trig.id, type: 'list_added' } });
		await db.prepare("UPDATE automation_enrollments SET enrolled_at = datetime(enrolled_at, '-1 day') WHERE automation_id = ?").bind(aid).run();

		const res = await runImport({ target_id: String(list), also_segment_id: String(seg) }, ['x@seg822.test']);
		expect(res.target).toMatchObject({ joined: 0, already: 1 });
		expect(res.also).toMatchObject({ joined: 1, already: 0 });
		const p = await passesOf(aid, 'x@seg822.test');
		expect(p).toHaveLength(2);
		expect(p[0]).toMatchObject({ status: 'cancelled', completed_reason: 'restarted' });
		expect(p[1].status).toBe('active');
	});

	it('the same shape while paused records one pending row that may restart', async () => {
		const list = await group('Leads', 'list');
		const seg = await group('Fair 2026', 'segment');
		const aid = await activeFlow('Both paused', [list, seg], 'restart', { restart_window_seconds: 60, resend_guard_days: 0 });
		await db.prepare("UPDATE automations SET status = 'paused' WHERE id = ?").bind(aid).run();
		const x = (await one<{ id: number }>("INSERT INTO contacts (email, subscribed) VALUES ('xp@seg822.test', 1) RETURNING id")).id;
		await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(list, x).run();

		await runImport({ target_id: String(list), also_segment_id: String(seg) }, ['xp@seg822.test']);
		const rows = (
			await db.prepare('SELECT can_restart FROM automation_pending_triggers WHERE automation_id = ? AND contact_id = ?').bind(aid, x).all<{ can_restart: number }>()
		).results;
		expect(rows).toEqual([{ can_restart: 1 }]);
	});

	it('re-importing the same file never restarts a restart-mode pass', async () => {
		const seg = await group('Onboarding', 'segment');
		const aid = await activeFlow('Restarting', [seg], 'restart', { restart_window_seconds: 60, resend_guard_days: 0 });
		await runImport({ target_id: String(seg) }, ['again@seg822.test']);
		const first = await passesOf(aid, 'again@seg822.test');
		expect(first).toHaveLength(1);
		// Move the pass a day back, well past the restart window, so a fresh start would restart it.
		await db.prepare("UPDATE automation_enrollments SET enrolled_at = datetime(enrolled_at, '-1 day') WHERE id = ?").bind(first[0].id).run();
		const aged = await passesOf(aid, 'again@seg822.test');

		const res = await runImport({ target_id: String(seg) }, ['again@seg822.test']);
		expect(res.target).toMatchObject({ joined: 0, already: 1 });
		expect(await passesOf(aid, 'again@seg822.test')).toEqual(aged);
		expect(aged[0]).toMatchObject({ status: 'active', completed_reason: null });

		// Control: a real start trigger now would restart it, so the check above is not vacuous.
		const trig = (await triggersOf(db, aid))[0];
		const cid = (await one<{ id: number }>("SELECT id FROM contacts WHERE email = 'again@seg822.test'")).id;
		const r = await enroll(db, aid, [cid], { trigger: { id: trig.id, type: 'list_added' } });
		expect(r.restarted).toBe(1);
	});
});

describe('final checks before any group is created (#822)', () => {
	it('an also-segment refused at the last step leaves no new main group behind', async () => {
		const fd = new FormData();
		fd.set('target_kind', 'list');
		fd.set('list_name', 'Brand new list');
		fd.set('also_segment_id', '__new__');
		fd.set('also_segment_name', 'Late arrival');
		const main = await planMainTarget(db, fd);
		const also = await planAlsoSegment(db, fd);
		if (!main.ok || !also?.ok) throw new Error('plans should pass');
		// A rules segment of that name appears after planning.
		await group('Late arrival', 'segment', { rules: { match: 'all', rules: [] } });
		const res = await resolveTargets(db, main.plan, also.plan);
		expect(res).toEqual({ ok: false, error: 'A rule-based segment named “Late arrival” already exists. Pick another name.' });
		expect(await count("SELECT COUNT(*) AS n FROM lists WHERE name = 'Brand new list'")).toBe(0);
	});

	it('says why a new name is taken: a rule-based segment, or an archived group', async () => {
		await group('Taken', 'segment', { rules: { match: 'all', rules: [] } });
		await group('Retired', 'list', { archived: true });
		const a = await runImport({ target_kind: 'segment', list_name: 'taken' }, ['m@seg822.test']);
		expect(a.data.error).toBe('A rule-based segment named “Taken” already exists. Pick another name.');
		const b = await runImport({ target_kind: 'list', list_name: 'Retired' }, ['m@seg822.test']);
		expect(b.data.error).toBe('“Retired” is archived. Restore it or pick another name.');
	});
});

describe('names match like the bulk bar (#822)', () => {
	it('a new segment or also-segment named in another case reuses the existing one', async () => {
		const seg = await group('VIP customers', 'segment');
		const res = await runImport({ target_kind: 'segment', list_name: 'vip customers' }, ['ci@seg822.test']);
		expect(res.target).toMatchObject({ id: seg, name: 'VIP customers' });
		const res2 = await runImport({ target_kind: 'list', list_name: 'Leads', also_segment_id: '__new__', also_segment_name: 'VIP CUSTOMERS' }, ['ci2@seg822.test']);
		expect(res2.also).toMatchObject({ id: seg });
		expect(await count("SELECT COUNT(*) AS n FROM lists WHERE kind = 'segment'")).toBe(1);
		expect(await members(seg)).toBe(2);
	});

	it('the legacy bare list_name stays an exact match', async () => {
		const list = await group('Newsletter', 'list');
		const res = await runImport({ list_name: 'newsletter' }, ['legacy@seg822.test']);
		expect(res.target.id).not.toBe(list);
		expect(await count("SELECT COUNT(*) AS n FROM lists WHERE kind = 'list'")).toBe(2);
	});
});

describe('createGroup returns the new group (#822)', () => {
	it('returns id, name and kind', async () => {
		const fd = new FormData();
		fd.set('kind', 'segment');
		fd.set('name', 'VIP customers');
		const res = (await actions.createGroup({
			platform: { env },
			request: new Request('https://app.test/contacts?/createGroup', { method: 'POST', body: fd })
		} as any)) as any;
		const row = await one<{ id: number }>("SELECT id FROM lists WHERE name = 'VIP customers' AND kind = 'segment'");
		expect(res.groupCreated).toEqual({ id: row.id, name: 'VIP customers', kind: 'segment' });
	});
});

describe('Contacts page markup (#822)', () => {
	it('the groups rail offers the six entries of the old header menu (#825)', () => {
		// New list / segment / tag: each section's "+" opens the page's create modal.
		expect(contactsPage).not.toContain('GroupsMenu');
		expect(contactsPage).toContain('onCreate={openCreate}');
		expect(railSrc).toContain('onCreate(s.kind)');
		expect(railSrc).toContain('aria-label="New {SINGULAR[s.kind]}"');
		// Manage all: one per kind, to /groups/<kind>.
		expect(railSrc).toContain('href={s.manageHref}>Manage all</a>');
		const empty = { list: [], segment: [], tag: [] };
		expect(railSections(empty).map((s) => s.manageHref)).toEqual(['/groups/list', '/groups/segment', '/groups/tag']);
		expect(RAIL_KINDS.map((k) => k.kind)).toEqual(['list', 'segment', 'tag']);
	});

	it('the import picker posts ids and offers new lists and segments', () => {
		expect(contactsPage).toContain('bulkTargetOptions(');
		expect(contactsPage).toContain('name="target_id"');
		expect(contactsPage).toContain('name="target_kind"');
		expect(contactsPage).toContain('name="also_segment_id"');
		expect(contactsPage).toContain("label: 'New segment…'");
		expect(contactsPage).not.toContain('＋ New list');
		expect(contactsPage).not.toContain('hand-picked subsets —');
	});

	it('group pages link to the import; the Overview has no Groups card (#825: the rail has it)', () => {
		expect(overviewSrc).not.toContain('<h3>Groups</h3>');
		expect(listPage).toContain('href="/contacts?import={g.id}"');
	});
});
