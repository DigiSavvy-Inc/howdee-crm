import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';

// #812: exit goals that name a tag are kept by the tag's id: a rename, merge or deletion of the
// tag never ends anyone by surprise, a typo is refused, a deleted tag leaves the goal inert (and
// the automation paused, labelled and warned about), a spec round trip keeps the goal. Taking the
// tag off a contact brings their pass forward so "Tag is removed" ends it at the next heartbeat.
// The Replies goal counts only a real reply from the contact's own address. One fixed clock.
const spies = vi.hoisted(() => ({ sendBatch: vi.fn() }));
vi.mock('../src/lib/server/postmark', async (orig) => ({ ...(await orig<object>()), sendBatch: spies.sendBatch }));

import { tick } from '../src/lib/server/automations';
import { createFromSpec, readSpec, replaceSpec, setExitRules, type Actor } from '../src/lib/server/automation-write';
import { activationProblems } from '../src/lib/server/automation-bulk';
import { deleteGroups, mergeGroups, renameGroup, GOAL_TAG_DELETED_LABEL } from '../src/lib/server/groups-bulk';
import { removeTagAndFire } from '../src/lib/server/contact-triggers';
import { goalHit } from '../src/lib/server/automation-flow';

const db = (env as any).DB as D1Database;
const actor: Actor = { kind: 'system' };
const FROM = 'alan@ourco.example';
const cfg = { token: 'x', secret: 's', baseUrl: 'https://app.test', stream: 'broadcast', envFrom: FROM };
const NOW = Date.parse('2030-06-03T10:00:00Z');
const at = (min: number) => new Date(NOW + min * 60_000);
const sql = (min: number) => at(min).toISOString().slice(0, 19).replace('T', ' ');

beforeEach(async () => {
	vi.clearAllMocks();
	spies.sendBatch.mockImplementation(async (_t: string, msgs: { To: string }[]) => msgs.map((m, i) => ({ ErrorCode: 0, Message: 'OK', MessageID: `pm-${i}-${m.To}`, To: m.To })));
	await db.batch([
		db.prepare('DELETE FROM replies'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_labels'),
		db.prepare('DELETE FROM automation_status_history'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts')
	]);
});

const one = async <T>(q: string, ...b: unknown[]) => (await db.prepare(q).bind(...b).first<T>())!;
const tagId = async (name: string) => (await one<{ id: number }>("INSERT INTO lists (name, kind) VALUES (?, 'tag') RETURNING id", name)).id;

/** An active automation: a 2 day wait then an email, ending when the contact loses the tag. */
async function flow(tag: string): Promise<{ aid: number; wait: number }> {
	const made = await createFromSpec(
		db,
		{
			name: 'Booking',
			triggers: [],
			exit_rules: [{ kind: 'no_tag', tag }],
			steps: [
				{ type: 'wait', ref: 'w', wait: { mode: 'delay', seconds: 2 * 86400 } },
				{ type: 'email', subject: 'Reminder', body_md: 'Hi {{first_name}},\n\nSee you soon.' }
			]
		},
		actor,
		{ defaultFrom: FROM }
	);
	if (!made.ok) throw new Error(made.error);
	const aid = made.data.automation_id;
	await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();
	return { aid, wait: made.data.step_ids.w };
}
/** A contact holding the tag, waiting in the flow's first step. */
async function waiting(aid: number, wait: number, tag: number, email: string): Promise<number> {
	const cid = (await one<{ id: number }>('INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id', email)).id;
	await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(tag, cid).run();
	await db
		.prepare("INSERT INTO automation_enrollments (automation_id, contact_id, current_step_id, status, enrolled_at, next_run_at) VALUES (?, ?, ?, 'active', ?, ?)")
		.bind(aid, cid, wait, sql(0), sql(0))
		.run();
	await tick(db, cfg, { now: at(0) }); // starts the wait, parks until day 2
	return cid;
}
const statusOf = async (aid: number, cid: number) => one<{ status: string; completed_reason: string | null }>('SELECT status, completed_reason FROM automation_enrollments WHERE automation_id = ? AND contact_id = ?', aid, cid);

describe('tag goals by id', () => {
	it('a goal is stored with the tag’s id; a typo is refused; the builder may create a tag on purpose', async () => {
		const id = await tagId('Call booked');
		const { aid } = await flow('call BOOKED');
		expect(JSON.parse((await one<{ exit_rules: string }>('SELECT exit_rules FROM automations WHERE id = ?', aid)).exit_rules)).toEqual([{ kind: 'no_tag', tag: 'Call booked', tag_id: id }]);
		const typo = await setExitRules(db, aid, { rules: [{ kind: 'no_tag', tag: 'Call bookd' }] }, actor);
		expect(typo).toMatchObject({ ok: false, error: expect.stringContaining('There is no tag “Call bookd”') });
		expect(await createFromSpec(db, { name: 'x', triggers: [], exit_rules: [{ kind: 'tag', tag: 'Nope' }], steps: [{ type: 'end' }] }, actor)).toMatchObject({ ok: false });
		const made = await setExitRules(db, aid, { rules: [{ kind: 'tag', tag: 'Brand new', create: true }], createTags: true }, actor);
		expect(made).toMatchObject({ ok: true });
		expect((await one<{ n: number }>("SELECT COUNT(*) AS n FROM lists WHERE kind = 'tag' AND name = 'Brand new'")).n).toBe(1);
	});

	it('a spec round trip keeps the goal', async () => {
		const id = await tagId('Call booked');
		const { aid } = await flow('Call booked');
		const spec = await readSpec(db, aid);
		expect(spec.ok && spec.data.exit_rules).toEqual([{ kind: 'no_tag', tag: 'Call booked', tag_id: id }]);
		if (!spec.ok) return;
		const copy = await createFromSpec(db, { ...spec.data, name: 'Copy' }, actor, { defaultFrom: FROM });
		expect(copy.ok).toBe(true);
		if (!copy.ok) return;
		expect((await readSpec(db, copy.data.automation_id)).ok && (await readSpec(db, copy.data.automation_id) as { data: { exit_rules: unknown } }).data.exit_rules).toEqual([
			{ kind: 'no_tag', tag: 'Call booked', tag_id: id }
		]);
		// A replace that leaves the key out keeps it.
		await db.prepare("UPDATE automations SET status = 'draft' WHERE id = ?").bind(copy.data.automation_id).run();
		const { exit_rules: _drop, ...without } = spec.data;
		void _drop;
		expect(await replaceSpec(db, copy.data.automation_id, { ...without, name: 'Copy' }, actor, { defaultFrom: FROM })).toMatchObject({ ok: true });
		expect(JSON.parse((await one<{ exit_rules: string }>('SELECT exit_rules FROM automations WHERE id = ?', copy.data.automation_id)).exit_rules)[0].tag_id).toBe(id);
	});

	it('renaming the tag with contacts waiting ends nobody; the goal follows the new name', async () => {
		const id = await tagId('Call booked');
		const { aid, wait } = await flow('Call booked');
		const cid = await waiting(aid, wait, id, 'rename812@example.test');
		expect(await renameGroup(db, id, 'Booked call', 'tag')).toMatchObject({ ok: true });
		await tick(db, cfg, { now: at(60) });
		await tick(db, cfg, { now: at(3 * 1440) });
		await tick(db, cfg, { now: at(3 * 1440 + 1) });
		expect(await statusOf(aid, cid)).toEqual({ status: 'completed', completed_reason: null });
		expect(spies.sendBatch).toHaveBeenCalledTimes(1);
		expect(JSON.parse((await one<{ exit_rules: string }>('SELECT exit_rules FROM automations WHERE id = ?', aid)).exit_rules)).toEqual([{ kind: 'no_tag', tag: 'Booked call', tag_id: id }]);
	});

	it('merging the tag into another ends nobody who now has the merged tag; the goal points at it', async () => {
		const from = await tagId('Call booked');
		const into = await tagId('Booking');
		const { aid, wait } = await flow('Call booked');
		const cid = await waiting(aid, wait, from, 'merge812@example.test');
		expect(await mergeGroups(db, { intoId: into }, [from], 'tag')).toMatchObject({ ok: true });
		await tick(db, cfg, { now: at(60) });
		expect(await statusOf(aid, cid)).toEqual({ status: 'active', completed_reason: null });
		expect(JSON.parse((await one<{ exit_rules: string }>('SELECT exit_rules FROM automations WHERE id = ?', aid)).exit_rules)).toEqual([{ kind: 'no_tag', tag: 'Booking', tag_id: into }]);
	});

	it('deleting the tag leaves the goal inert: nobody is ended; the automation is paused, labelled, warned about and refused at activation', async () => {
		const id = await tagId('Call booked');
		const { aid, wait } = await flow('Call booked');
		const cid = await waiting(aid, wait, id, 'delete812@example.test');
		const r = await deleteGroups(db, [id], 'tag');
		expect(r.automationsPaused.map((a) => a.id)).toEqual([aid]);
		expect((await one<{ status: string }>('SELECT status FROM automations WHERE id = ?', aid)).status).toBe('paused');
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_labels WHERE automation_id = ? AND label = ?', aid, GOAL_TAG_DELETED_LABEL)).n).toBe(1);
		expect(await goalHit(db, [{ kind: 'no_tag', tag: 'Call booked', tag_id: id }], { contact_id: cid, enrolled_at: sql(0) })).toBeNull();
		expect((await activationProblems(db, aid)).map((p) => p.message)).toContain(
			'Exit goal: the tag “Call booked” was deleted, so the goal can never be met. Pick another tag in Exit goals, or remove the goal.'
		);
		// Back on: the pass is not ended by the goal.
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();
		await tick(db, cfg, { now: at(60) });
		expect(await statusOf(aid, cid)).toEqual({ status: 'active', completed_reason: null });
	});

	it('a goal stored before #812 (name only) is resolved by name and keeps working; “Tag is added” too', async () => {
		const id = await tagId('VIP');
		const cid = (await one<{ id: number }>("INSERT INTO contacts (email, subscribed) VALUES ('old812@example.test', 1) RETURNING id")).id;
		const e = { contact_id: cid, enrolled_at: sql(0) };
		expect(await goalHit(db, [{ kind: 'tag', tag: 'vip' }], e)).toBeNull();
		expect(await goalHit(db, [{ kind: 'no_tag', tag: 'vip' }], e)).toBe('no_tag');
		await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(id, cid).run();
		expect(await goalHit(db, [{ kind: 'tag', tag: 'vip' }], e)).toBe('tag');
		expect(await goalHit(db, [{ kind: 'no_tag', tag: 'vip' }], e)).toBeNull();
	});
});

describe('cancelling by taking the tag off', () => {
	it('wakes the pass: it ends at the next heartbeat and no email goes out', async () => {
		const id = await tagId('Call booked');
		const { aid, wait } = await flow('Call booked');
		const cid = await waiting(aid, wait, id, 'cancel812@example.test');
		const parked = (await one<{ next_run_at: string }>('SELECT next_run_at FROM automation_enrollments WHERE contact_id = ?', cid)).next_run_at;
		expect(parked > sql(60)).toBe(true);
		expect(await removeTagAndFire(db, 'call booked', cid, { now: at(30) })).toBe(true);
		expect((await one<{ next_run_at: string }>('SELECT next_run_at FROM automation_enrollments WHERE contact_id = ?', cid)).next_run_at).toBe(sql(30));
		await tick(db, cfg, { now: at(31) });
		expect(await statusOf(aid, cid)).toEqual({ status: 'completed', completed_reason: 'goal:no_tag' });
		await tick(db, cfg, { now: at(3 * 1440) });
		expect(spies.sendBatch).not.toHaveBeenCalled();
	});

	it('a contact enrolled without the tag is ended at once', async () => {
		await tagId('Call booked');
		const { aid, wait } = await flow('Call booked');
		const cid = (await one<{ id: number }>("INSERT INTO contacts (email, subscribed) VALUES ('notag812@example.test', 1) RETURNING id")).id;
		await db.prepare("INSERT INTO automation_enrollments (automation_id, contact_id, current_step_id, status, enrolled_at, next_run_at) VALUES (?, ?, ?, 'active', ?, ?)").bind(aid, cid, wait, sql(0), sql(0)).run();
		await tick(db, cfg, { now: at(0) });
		expect(await statusOf(aid, cid)).toEqual({ status: 'completed', completed_reason: 'goal:no_tag' });
	});
});

describe('the Replies goal', () => {
	it('an automatic reply, a reply from another address, an old address or a plus alias do not end the pass; a real reply does', async () => {
		const made = await createFromSpec(db, { name: 'Replies', triggers: [], exit_rules: [{ kind: 'reply' }], steps: [{ type: 'wait', wait: { mode: 'delay', seconds: 86400 } }] }, actor);
		if (!made.ok) throw new Error(made.error);
		const cid = (await one<{ id: number }>("INSERT INTO contacts (email, subscribed) VALUES ('new812@example.test', 1) RETURNING id")).id;
		const e = { contact_id: cid, enrolled_at: sql(0) };
		const reply = (from: string, auto = 0) =>
			db.prepare('INSERT INTO replies (contact_id, from_email, subject, text, auto_reply, received_at) VALUES (?, ?, ?, ?, ?, ?)').bind(cid, from, 'Re', 'x', auto, sql(10)).run();
		await reply('new812@example.test', 1);
		await reply('someone812@example.test');
		await reply('old812@example.test'); // their address before it changed
		await reply('new812+news@example.test'); // a plus alias
		expect(await goalHit(db, [{ kind: 'reply' }], e)).toBeNull();
		await reply('NEW812@example.test ');
		expect(await goalHit(db, [{ kind: 'reply' }], e)).toBe('reply');
	});
});
