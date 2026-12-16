import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';

// #807: a tag step adds and removes several tags in one write, and (with its switch on) a tag it
// really adds starts other automations: never its own, chains capped at 5 hops, per-contact cap
// per tick. One fixed clock: every tick takes `now`.
const spies = vi.hoisted(() => ({ sendBatch: vi.fn() }));
vi.mock('../src/lib/server/postmark', async (orig) => ({ ...(await orig<object>()), sendBatch: spies.sendBatch }));

import { applyTagAction, enroll, tick } from '../src/lib/server/automations';
import { createFromSpec, duplicateAutomation, readSpec, updateStep, validateSpec } from '../src/lib/server/automation-write';
import { tagLoopFor } from '../src/lib/server/automation-tag-loops';
import { simulateContact } from '../src/lib/server/automation-simulate';
import {
	TAG_CHAIN_MAX_HOPS,
	chainStoppedText,
	fieldsTagChanges,
	stepTagChanges,
	tagChangesProblem,
	tagChangesText
} from '../src/lib/automation-tags';
import type { AutomationSpec } from '../src/lib/automation-spec';

const db = (env as any).DB as D1Database;
const cfg = { token: 'x', secret: 's', baseUrl: 'https://app.test', stream: 'broadcast' };
const actor = { kind: 'system' } as const;
const T0 = new Date('2026-12-01T12:00:00Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);

beforeEach(async () => {
	vi.clearAllMocks();
	await db.batch([
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM automation_enrollments'),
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

async function contact(email: string): Promise<number> {
	return (await one<{ id: number }>('INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id', email)).id;
}
async function tag(name: string): Promise<number> {
	return (await one<{ id: number }>(`INSERT INTO lists (name, kind) VALUES (?, 'tag') RETURNING id`, name)).id;
}
async function give(contactId: number, tagId: number): Promise<void> {
	await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(tagId, contactId).run();
}
async function tagsOf(contactId: number): Promise<string[]> {
	const r = await db
		.prepare("SELECT l.name FROM list_members m JOIN lists l ON l.id = m.list_id AND l.kind = 'tag' WHERE m.contact_id = ? ORDER BY l.name")
		.bind(contactId)
		.all<{ name: string }>();
	return r.results.map((x) => x.name);
}
/** An active automation from a spec. */
async function automation(spec: AutomationSpec): Promise<number> {
	const r = await createFromSpec(db, spec, actor);
	if (!r.ok) throw new Error(JSON.stringify(r));
	await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(r.data.automation_id).run();
	return r.data.automation_id;
}
async function passes(automationId: number, contactId: number) {
	return (
		await db
			.prepare('SELECT id, status, chain_hops FROM automation_enrollments WHERE automation_id = ? AND contact_id = ? ORDER BY id')
			.bind(automationId, contactId)
			.all<{ id: number; status: string; chain_hops: number }>()
	).results;
}
async function details(automationId: number): Promise<string[]> {
	const r = await db
		.prepare(
			`SELECT ev.detail FROM automation_enrollment_events ev JOIN automation_enrollments e ON e.id = ev.enrollment_id
			 WHERE e.automation_id = ? AND ev.kind = 'tag' ORDER BY ev.id`
		)
		.bind(automationId)
		.all<{ detail: string }>();
	return r.results.map((x) => x.detail);
}

describe('tag changes vocabulary', () => {
	it('reads legacy one-tag steps as one change and checks the lists', () => {
		expect(stepTagChanges({ tag_action: 'remove', tag_name: ' Stale ' })).toEqual({ add: [], remove: ['Stale'] });
		expect(stepTagChanges({ tag_changes: '{"add":["A","a","B"],"remove":["C"]}', tag_action: 'add', tag_name: 'A' })).toEqual({ add: ['A', 'B'], remove: ['C'] });
		expect(fieldsTagChanges({ tag_action: 'add', tag_name: 'x' })).toEqual({ add: ['x'], remove: [] });
		expect(fieldsTagChanges({ tag_add: ['x'], tag_name: 'ignored' })).toEqual({ add: ['x'], remove: [] });
		expect(tagChangesProblem({ add: [], remove: [] })).toBe('Choose a tag for this step.');
		expect(tagChangesProblem({ add: ['A'], remove: ['a'] })).toMatch(/both added and removed/);
		expect(tagChangesProblem({ add: Array.from({ length: 11 }, (_, i) => `t${i}`), remove: [] })).toMatch(/at most 10/);
		expect(tagChangesText({ add: ['Engaged'], remove: ['Stale', 'Disengaged'] })).toBe('Add tag “Engaged” · Remove tags “Stale”, “Disengaged”');
	});
});

describe('several tags in one step', () => {
	it('adds and removes together in one batch and reports only real changes', async () => {
		const c = await contact('multi@ourco.example');
		await give(c, await tag('Stale'));
		await give(c, await tag('Engaged')); // already there: not a change
		// Count batches: the 2 removes and 2 adds go in ONE batch (one transaction), so the contact
		// never holds a removed tag together with an added one.
		const batches: number[] = [];
		const watched = {
			prepare: (sql: string) => db.prepare(sql),
			batch: (stmts: D1PreparedStatement[]) => (batches.push(stmts.length), db.batch(stmts))
		} as unknown as D1Database;
		const applied = await applyTagAction(watched, { tag_changes: JSON.stringify({ add: ['Engaged', 'VIP'], remove: ['Stale', 'Disengaged'] }), tag_action: 'add', tag_name: 'Engaged' }, c);
		expect(batches).toEqual([4]);
		expect(applied.added.map((t) => t.name)).toEqual(['VIP']);
		expect(applied.removed.map((t) => t.name)).toEqual(['Stale']);
		expect(await tagsOf(c)).toEqual(['Engaged', 'VIP']);
	});

	it('runs a multi-tag step in the engine and logs only what changed', async () => {
		const c = await contact('engine@ourco.example');
		await give(c, await tag('Stale'));
		const a = await automation({ name: 'Lifecycle', triggers: [], steps: [{ type: 'tag', tag_add: ['Engaged'], tag_remove: ['Stale', 'Disengaged'] }] });
		await enroll(db, a, [c], { source: { kind: 'manual' } });
		await tick(db, cfg, { now: at(1) });
		expect(await tagsOf(c)).toEqual(['Engaged']);
		expect(await details(a)).toEqual(['Added tag “Engaged” · Removed tag “Stale”']);
		// A second pass changes nothing and says so.
		await db.prepare("UPDATE automations SET reentry = 'multiple' WHERE id = ?").bind(a).run();
		await enroll(db, a, [c], { source: { kind: 'manual' } });
		await tick(db, cfg, { now: at(2) });
		expect((await details(a))[1]).toBe('No tag changed (they already matched)');
	});

	it('accepts old one-tag specs and reads one change back in the one-tag form', async () => {
		const a = await automation({ name: 'Old spec', triggers: [], steps: [{ type: 'tag', tag_action: 'remove', tag_name: 'cold' }] });
		const row = await one<{ tag_changes: string; tag_fires_triggers: number; tag_action: string; tag_name: string }>(
			'SELECT tag_changes, tag_fires_triggers, tag_action, tag_name FROM automation_steps WHERE automation_id = ?',
			a
		);
		expect(JSON.parse(row.tag_changes)).toEqual({ add: [], remove: ['cold'] });
		expect(row).toMatchObject({ tag_fires_triggers: 1, tag_action: 'remove', tag_name: 'cold' });
		const spec = await readSpec(db, a);
		expect(spec.ok && spec.data.steps[0]).toEqual({ type: 'tag', wait_seconds: 0, weekday_only: false, tag_action: 'remove', tag_name: 'cold' });
	});

	it('round-trips several changes and the switch through the spec, and refuses bad lists', async () => {
		const spec: AutomationSpec = { name: 'Multi', triggers: [], steps: [{ type: 'tag', tag_add: ['a', 'b'], tag_remove: ['c'], tag_fires_triggers: false }] };
		const a = await automation(spec);
		const back = await readSpec(db, a);
		expect(back.ok && back.data.steps[0]).toMatchObject({ type: 'tag', tag_add: ['a', 'b'], tag_remove: ['c'], tag_fires_triggers: false });
		const bad = await validateSpec(db, { name: 'Bad', triggers: [], steps: [{ type: 'tag', tag_add: ['x'], tag_remove: ['X'] }] });
		expect(bad[0].message).toMatch(/both added and removed/);
		// An edit that leaves the switch out keeps it.
		const stepId = (await one<{ id: number }>('SELECT id FROM automation_steps WHERE automation_id = ?', a)).id;
		expect((await updateStep(db, a, { step_id: stepId, fields: { tag_add: ['z'] } }, actor)).ok).toBe(true);
		expect((await one<{ f: number }>('SELECT tag_fires_triggers AS f FROM automation_steps WHERE id = ?', stepId)).f).toBe(0);
	});

	it('Duplicate copies the changes and the switch', async () => {
		const a = await automation({ name: 'Src', triggers: [], steps: [{ type: 'tag', tag_add: ['a', 'b'], tag_remove: ['c'] }] });
		const d = await duplicateAutomation(db, a, actor);
		expect(d.ok).toBe(true);
		const row = await one<{ tag_changes: string; tag_fires_triggers: number }>(
			'SELECT tag_changes, tag_fires_triggers FROM automation_steps WHERE automation_id = ?',
			d.ok ? d.data.automation_id : 0
		);
		expect(JSON.parse(row.tag_changes)).toEqual({ add: ['a', 'b'], remove: ['c'] });
		expect(row.tag_fires_triggers).toBe(1);
	});
});

describe('tag changes start other automations', () => {
	it('starts another automation on a real add, never on a re-add, never itself', async () => {
		const x = await tag('X');
		const fresh = await contact('fresh@ourco.example');
		const had = await contact('had@ourco.example');
		await give(had, x);
		// B starts on X. A starts on X too and its own step adds X (self-start must not happen). A
		// restarts, with the shortest restart limit and passes begun two hours ago: without the guard
		// its own add would restart it (end this pass, begin a new one).
		const b = await automation({ name: 'B', triggers: [{ type: 'list_added', list_id: x }], steps: [{ type: 'end' }] });
		const a = await automation({ name: 'A', reentry: 'restart', triggers: [{ type: 'list_added', list_id: x }], steps: [{ type: 'tag', tag_add: ['X'] }, { type: 'end' }] });
		await db.prepare('UPDATE automations SET restart_window_seconds = 60 WHERE id = ?').bind(a).run();
		await enroll(db, a, [fresh, had], { now: at(-120), source: { kind: 'manual' } });
		await tick(db, cfg, { now: at(1) });
		expect((await passes(b, fresh)).map((p) => p.chain_hops)).toEqual([1]);
		expect(await passes(b, had)).toEqual([]); // already had X: no change, no start
		expect((await passes(a, fresh)).map((p) => p.status)).toEqual(['active']); // never its own start or restart
	});

	it('keeps steps from before #807 switched off', async () => {
		const x = await tag('X');
		const c = await contact('legacy@ourco.example');
		const b = await automation({ name: 'B', triggers: [{ type: 'list_added', list_id: x }], steps: [{ type: 'end' }] });
		const a = await automation({ name: 'A', triggers: [], steps: [{ type: 'end' }] });
		// A step row written the old way (no tag_changes, the column default for the switch).
		await db
			.prepare("INSERT INTO automation_steps (automation_id, position, type, tag_action, tag_name, subject, body_md, from_email) VALUES (?, 0, 'tag', 'add', 'X', '', '', '')")
			.bind(a)
			.run();
		await db.prepare("DELETE FROM automation_steps WHERE automation_id = ? AND type = 'end'").bind(a).run();
		expect((await one<{ f: number }>('SELECT tag_fires_triggers AS f FROM automation_steps WHERE automation_id = ?', a)).f).toBe(0);
		await enroll(db, a, [c], { source: { kind: 'manual' } });
		await tick(db, cfg, { now: at(1) });
		expect(await tagsOf(c)).toEqual(['X']);
		expect(await passes(b, c)).toEqual([]);
		const spec = await readSpec(db, a);
		expect(spec.ok && spec.data.steps[0]).toMatchObject({ tag_action: 'add', tag_name: 'X', tag_fires_triggers: false });
	});

	it('stops a two-automation loop after 5 hops, says why and warns', async () => {
		const x = await tag('X');
		const y = await tag('Y');
		const c = await contact('loop@ourco.example');
		const a = await automation({
			name: 'Ping',
			reentry: 'multiple',
			triggers: [{ type: 'list_added', list_id: x }],
			steps: [{ type: 'tag', tag_add: ['Y'], tag_remove: ['X'] }]
		});
		const b = await automation({
			name: 'Pong',
			reentry: 'multiple',
			triggers: [{ type: 'list_added', list_id: y }],
			steps: [{ type: 'tag', tag_add: ['X'], tag_remove: ['Y'] }]
		});
		expect(await tagLoopFor(db, a)).toEqual(['Ping', 'Pong', 'Ping']);
		await enroll(db, a, [c], { source: { kind: 'manual' } });
		for (let i = 1; i <= 8; i++) await tick(db, cfg, { now: at(i) });
		const hops = [...(await passes(a, c)), ...(await passes(b, c))].map((p) => p.chain_hops).sort();
		expect(hops).toEqual([0, 1, 2, 3, 4, 5]);
		expect(Math.max(...hops)).toBe(TAG_CHAIN_MAX_HOPS);
		// Pong's pass at hop 5 added X but starting Ping would be hop 6: stopped, logged, counted.
		expect(await details(b)).toContain(chainStoppedText('hops'));
		expect((await one<{ n: number }>('SELECT chain_capped_count AS n FROM automations WHERE id = ?', b)).n).toBe(1);
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_enrollments WHERE status = ?', 'active')).n).toBe(0);
	});

	it('caps starts per contact per tick', async () => {
		const c = await contact('cap@ourco.example');
		const names = ['t1', 't2', 't3', 't4', 't5', 't6'];
		for (const n of names) {
			const id = await tag(n);
			await automation({ name: `On ${n}`, triggers: [{ type: 'list_added', list_id: id }], steps: [{ type: 'end' }] });
		}
		const a = await automation({ name: 'Fan out', triggers: [], steps: [{ type: 'tag', tag_add: names }] });
		await enroll(db, a, [c], { source: { kind: 'manual' } });
		await tick(db, cfg, { now: at(1) });
		const started = await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_enrollments WHERE contact_id = ? AND automation_id != ?', c, a);
		expect(started.n).toBe(5);
		expect(await details(a)).toContain(chainStoppedText('tick'));
	});

	it('Simulate names the tags that would change and what they would start', async () => {
		const x = await tag('X');
		const c = await contact('sim@ourco.example');
		await automation({ name: 'Starts on X', triggers: [{ type: 'list_added', list_id: x }], steps: [{ type: 'end' }] });
		const a = await automation({ name: 'Sim', triggers: [], steps: [{ type: 'tag', tag_add: ['X'], tag_remove: ['Gone'] }] });
		const r = (await simulateContact(db, a, c))!;
		expect(r.path[0].decision).toBe('Adds “X” · starts “Starts on X”');
		expect(await passes(a, c)).toEqual([]); // read-only
	});
});
