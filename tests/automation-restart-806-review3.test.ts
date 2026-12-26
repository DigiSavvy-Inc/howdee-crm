import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';

// #806 third review: steps read the real time when no clock is injected; the engine's claim lease
// (`claimed_until`) is cleared on every release and a restart decides the two-minute grace inside
// its own batch; "the previous email" reads real sends from the recipients record; a repeat
// pending start leaves an ordinary automation's row alone.
const spies = vi.hoisted(() => ({ sendBatch: vi.fn(), beforeStep: { fn: null as null | (() => void) } }));
vi.mock('../src/lib/server/postmark', async (orig) => ({ ...(await orig<object>()), sendBatch: spies.sendBatch }));
// The frequency cap is read once per tick, after the tick's start and before any step runs: the
// hook moves the stubbed real clock there.
vi.mock('../src/lib/server/automation-flow', async (orig) => {
	const mod = await orig<typeof import('../src/lib/server/automation-flow')>();
	return {
		...mod,
		getFrequencyCap: async (db: D1Database) => {
			spies.beforeStep.fn?.();
			return mod.getFrequencyCap(db);
		}
	};
});

import { enroll, tick } from '../src/lib/server/automations';
import { createAutomation } from '../src/lib/server/automation-write';
import { latestPassEmail, recordPendingTriggers } from '../src/lib/server/automation-flow';
import { triggersOf } from '../src/lib/server/automation-triggers';
import { sqliteUtc } from '../src/lib/server/businessdays';
import type { TriggerSpec } from '../src/lib/automation-spec';

const db = (env as any).DB as D1Database;
const cfg = { token: 'x', secret: 's', baseUrl: 'https://app.test', stream: 'broadcast' };
const actor = { kind: 'system' } as const;
const T0 = new Date('2026-12-01T12:00:00Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
let seq = 0;

beforeEach(async () => {
	vi.clearAllMocks();
	spies.beforeStep.fn = null;
	spies.sendBatch.mockImplementation(async (_t: string, msgs: unknown[]) => msgs.map((_, i) => ({ ErrorCode: 0, Message: 'OK', MessageID: `m-${Math.random()}-${i}` })));
	await db.batch([
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM automation_ignored_starts'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts'),
		db.prepare("DELETE FROM app_state WHERE key = 'timezone'")
	]);
});
afterEach(() => {
	vi.useRealTimers();
});

const one = async <T>(sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).first<T>())!;
const contact = async () => (await one<{ id: number }>('INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id', `r3-${++seq}@restart.test`)).id;
async function step(aid: number, position: number, type: string, o: Record<string, string | number | null> = {}): Promise<number> {
	const cols: Record<string, string | number | null> = {
		automation_id: aid,
		position,
		type,
		delay_before_seconds: 0,
		subject: type === 'email' ? `Mail ${position}` : '',
		body_md: type === 'email' ? 'Body' : '',
		from_email: type === 'email' ? 'alan@ourco.example' : '',
		...o
	};
	const keys = Object.keys(cols);
	return (await one<{ id: number }>(`INSERT INTO automation_steps (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')}) RETURNING id`, ...keys.map((k) => cols[k]))).id;
}
async function flow(reentry: 'multiple' | 'restart' = 'restart') {
	const list = (await one<{ id: number }>("INSERT INTO lists (name, kind) VALUES (?, 'tag') RETURNING id", `l${++seq}`)).id;
	const made = await createAutomation(db, { name: `F${seq}`, triggers: [{ type: 'list_added', list_id: list } as TriggerSpec], reentry }, actor);
	if (!made.ok) throw new Error(made.error);
	const aid = made.data.automation_id;
	const t = (await triggersOf(db, aid))[0];
	return { aid, trigger: { id: t.id, type: t.trigger_type } };
}
const activate = (aid: number) => db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();
const claimOf = (cid: number) => one<{ claimed_until: string | null; status: string }>('SELECT claimed_until, status FROM automation_enrollments WHERE contact_id = ? ORDER BY id LIMIT 1', cid);

describe('item 1: a step reads the real time when no clock is injected', () => {
	it('a window wait whose window closed during the tick parks the pass', async () => {
		const { aid, trigger } = await flow('multiple');
		const wait = await step(aid, 0, 'wait', { wait_config: JSON.stringify({ mode: 'window', start: '09:00', end: '17:00', days: 'weekdays' }) });
		await step(aid, 1, 'tag', { tag_action: 'add', tag_name: 'after' });
		await activate(aid);
		const c = await contact();
		await enroll(db, aid, [c], { trigger });
		await db.prepare("INSERT INTO app_state (key, value) VALUES ('timezone', 'UTC')").run();

		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-12-07T16:59:50Z')); // Monday, the window still open at the tick's start
		spies.beforeStep.fn = () => vi.setSystemTime(new Date('2026-12-07T17:00:30Z')); // closed when the step runs
		await tick(db, cfg); // production style: no `now`
		vi.useRealTimers();

		const p = await one<{ current_step_id: number; next_run_at: string; status: string }>(
			'SELECT current_step_id, next_run_at, status FROM automation_enrollments WHERE contact_id = ?',
			c
		);
		expect(p).toEqual({ current_step_id: wait, next_run_at: '2026-12-08 09:00:00', status: 'active' });
	});
});

describe('item 2: the claim lease', () => {
	async function run(setup: (aid: number) => Promise<void>, before?: () => void) {
		const { aid, trigger } = await flow('multiple');
		await setup(aid);
		await activate(aid);
		const c = await contact();
		await enroll(db, aid, [c], { trigger });
		before?.();
		await tick(db, cfg).catch(() => {});
		return claimOf(c);
	}

	it('is cleared on every release path', async () => {
		// advance (a tag step), complete (an End step), a wait that parks, a hold, a hard failure,
		// a retry and a send that throws.
		expect((await run((aid) => step(aid, 0, 'tag', { tag_action: 'add', tag_name: 'x' }).then(() => step(aid, 1, 'tag', { tag_action: 'add', tag_name: 'y', delay_before_seconds: 3600 }).then(() => {}))))).toMatchObject({ claimed_until: null, status: 'active' });
		expect(await run((aid) => step(aid, 0, 'end').then(() => {}))).toMatchObject({ claimed_until: null, status: 'completed' });
		expect(await run((aid) => step(aid, 0, 'wait', { wait_config: JSON.stringify({ mode: 'delay', seconds: 86400 }) }).then(() => {}))).toMatchObject({ claimed_until: null, status: 'active' });
		expect(await run((aid) => step(aid, 0, 'email', { ready: 0 }).then(() => {}))).toMatchObject({ claimed_until: null, status: 'active' });
		expect(
			await run(
				(aid) => step(aid, 0, 'email').then(() => {}),
				() => spies.sendBatch.mockImplementationOnce(async (_t: string, msgs: unknown[]) => msgs.map(() => ({ ErrorCode: 300, Message: 'Invalid email' })))
			)
		).toMatchObject({ claimed_until: null, status: 'failed' });
		expect(
			await run(
				(aid) => step(aid, 0, 'email').then(() => {}),
				() => spies.sendBatch.mockImplementationOnce(async (_t: string, msgs: unknown[]) => msgs.map(() => ({ ErrorCode: 429, Message: 'Slow down' })))
			)
		).toMatchObject({ claimed_until: null, status: 'active' });
		expect(
			await run(
				(aid) => step(aid, 0, 'email').then(() => {}),
				() =>
					spies.sendBatch.mockImplementationOnce(async () => {
						throw new Error('network down');
					})
			)
			// #887: a dropped connection doesn't say whether the email went out: stopped, never resent.
		).toMatchObject({ claimed_until: null, status: 'failed' });
	});

	it('a restart racing a claim gets the two-minute grace exactly when the pass is claimed', async () => {
		const { aid, trigger } = await flow('restart');
		await step(aid, 0, 'email');
		await step(aid, 1, 'wait', { wait_config: JSON.stringify({ mode: 'delay', seconds: 86400 }) });
		await activate(aid);
		const a = await contact();
		const b = await contact();
		await enroll(db, aid, [a, b], { trigger, now: T0 });

		// Restart first, then the claim: the old pass was not claimed, so no grace.
		await enroll(db, aid, [a], { trigger, now: at(120) });
		const freshA = await one<{ next_run_at: string; claimed_until: string | null }>("SELECT next_run_at, claimed_until FROM automation_enrollments WHERE contact_id = ? AND status = 'active'", a);
		expect(freshA).toEqual({ next_run_at: sqliteUtc(at(120)), claimed_until: null });

		// The claim first (b's send is in flight), then the restart: the grace.
		spies.sendBatch.mockImplementation(async (_t: string, msgs: unknown[]) => {
			// While b's pass is held by the engine (its email in flight), the restart lands.
			const held = await one<{ n: number }>("SELECT COUNT(*) AS n FROM automation_enrollments WHERE contact_id = ? AND status = 'active' AND claimed_until IS NOT NULL", b);
			if (held.n === 1) await enroll(db, aid, [b], { trigger, now: at(120) });
			return msgs.map((_, i) => ({ ErrorCode: 0, Message: 'OK', MessageID: `g-${i}-${Math.random()}` }));
		});
		await tick(db, cfg, { now: at(119) });
		const freshB = await one<{ next_run_at: string }>("SELECT next_run_at FROM automation_enrollments WHERE contact_id = ? AND status = 'active'", b);
		expect(freshB.next_run_at).toBe(sqliteUtc(at(122)));
		// The restart's cancel leaves the old row's lease alone.
		expect(await one("SELECT claimed_until IS NOT NULL AS held FROM automation_enrollments WHERE contact_id = ? AND completed_reason = 'restarted'", b)).toEqual({ held: 1 });
	});
});

describe('item 3: latestPassEmail', () => {
	it('reads real sends from the recipients record even when their "sent" line is missing', async () => {
		const { aid, trigger } = await flow('restart');
		await step(aid, 0, 'email', { delay_before_seconds: 86400 });
		await activate(aid);
		const c = await contact();
		const pass = (await enroll(db, aid, [c], { trigger, now: T0 })).created[0];
		const camp = (await one<{ id: number }>("INSERT INTO campaigns (subject, body_md, body_html, from_email, status) VALUES ('x', 'x', 'x', 'alan@ourco.example', 'sent') RETURNING id")).id;
		const older = (await one<{ id: number }>("INSERT INTO recipients (campaign_id, contact_id, email, status, sent_at) VALUES (?, ?, 'r3@restart.test', 'accepted', ?) RETURNING id", camp, c, sqliteUtc(at(-600)))).id;
		const mine = (await one<{ id: number }>("INSERT INTO recipients (campaign_id, contact_id, email, status, sent_at, enrollment_id) VALUES (?, ?, 'r3@restart.test', 'accepted', ?, ?) RETURNING id", camp, c, sqliteUtc(at(30)), pass)).id;
		// A skip line at +10 min stands in for the older send; the real send at +30 min has no "sent" line.
		await db
			.prepare("INSERT INTO automation_enrollment_events (enrollment_id, automation_id, contact_id, kind, detail, recipient_id, at) VALUES (?, ?, ?, 'skipped', 'Skipped', ?, ?)")
			.bind(pass, aid, c, older, sqliteUtc(at(10)))
			.run();
		expect(await latestPassEmail(db, pass)).toBe(mine);
		// A skip after that send wins.
		await db
			.prepare("INSERT INTO automation_enrollment_events (enrollment_id, automation_id, contact_id, kind, detail, recipient_id, at) VALUES (?, ?, ?, 'skipped', 'Skipped', ?, ?)")
			.bind(pass, aid, c, older, sqliteUtc(at(40)))
			.run();
		expect(await latestPassEmail(db, pass)).toBe(older);
	});
});

describe('item 4: a repeat pending start', () => {
	const row = (aid: number, cid: number) =>
		one<object>('SELECT source, trigger_id, at, can_restart, actor_automation_id FROM automation_pending_triggers WHERE automation_id = ? AND contact_id = ?', aid, cid);

	it('changes nothing for an ordinary automation and keeps the recorded time for a restart one', async () => {
		const multi = await flow('multiple');
		const c = await contact();
		await recordPendingTriggers(db, multi.aid, [c], 'list_added', multi.trigger.id, { restartable: [], actorAutomationId: multi.aid });
		const before = await row(multi.aid, c);
		await recordPendingTriggers(db, multi.aid, [c], 'segment_entered', null, { restartable: [c] });
		expect(await row(multi.aid, c)).toEqual(before);

		const r = await flow('restart');
		await recordPendingTriggers(db, r.aid, [c], 'list_added', r.trigger.id, { restartable: [], actorAutomationId: r.aid });
		const first = (await row(r.aid, c)) as { at: string };
		await recordPendingTriggers(db, r.aid, [c], 'segment_entered', null, { restartable: [c] });
		expect(await row(r.aid, c)).toEqual({ source: 'list_added', trigger_id: r.trigger.id, at: first.at, can_restart: 1, actor_automation_id: null });
	});
});
