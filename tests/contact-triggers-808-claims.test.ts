import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';

// #808: "Contact is added" and "Date arrives" claim each start before they enroll. When the
// enroll fails, the claims of that batch are released (nobody got a pass), the cursor stays, and
// the next heartbeat starts them, once. `enroll` is wrapped so one call can be made to fail.
const fail = vi.hoisted(() => ({ next: 0 }));
vi.mock('../src/lib/server/automations', async (orig) => {
	const real = await orig<typeof import('../src/lib/server/automations')>();
	return {
		...real,
		enroll: async (...args: Parameters<typeof real.enroll>) => {
			if (fail.next > 0) {
				fail.next--;
				throw new Error('enroll failed (test)');
			}
			return real.enroll(...args);
		}
	};
});

import { createFromSpec } from '../src/lib/server/automation-write';
import type { TriggerSpec } from '../src/lib/automation-spec';
import { runPolledContactTriggers } from '../src/lib/server/contact-triggers';

const db = (env as any).DB as D1Database;
const TZ = 'America/Los_Angeles';

beforeEach(async () => {
	fail.next = 0;
	vi.spyOn(console, 'error').mockImplementation(() => {});
	await db.batch([
		db.prepare('DELETE FROM trigger_once_fires'),
		db.prepare('DELETE FROM trigger_contact_queue'),
		db.prepare('DELETE FROM trigger_poll_state'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM custom_fields'),
		db.prepare('DELETE FROM contacts')
	]);
	await db.prepare(`INSERT INTO custom_fields (key, label, type) VALUES ('renewal', 'Renewal', 'date')`).run();
});

async function live(trigger: TriggerSpec): Promise<number> {
	const r = await createFromSpec(db, { name: `Claims ${trigger.type}`, trigger, steps: [{ type: 'tag', tag_action: 'add', tag_name: 'x' }] }, { kind: 'system' });
	if (!r.ok) throw new Error(JSON.stringify(r));
	await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(r.data.automation_id).run();
	await db.prepare("UPDATE automation_triggers SET created_at = '2030-01-01 00:00:00' WHERE automation_id = ?").bind(r.data.automation_id).run();
	return r.data.automation_id;
}
const n = async (sql: string, ...b: unknown[]) => (await db.prepare(sql).bind(...b).first<{ n: number }>())!.n;

describe('A failed enroll releases its claims (#808)', () => {
	it('"Contact is added": the next tick starts them, each once', async () => {
		const aid = await live({ type: 'contact_added' } as TriggerSpec);
		for (const e of ['a', 'b', 'c']) await db.prepare("INSERT INTO contacts (email, subscribed, added_via, created_at) VALUES (?, 1, 'api', '2030-01-02 00:00:00')").bind(`${e}@claims.example`).run();
		fail.next = 1;
		await runPolledContactTriggers(db, new Date('2030-01-03T00:00:00Z'), TZ);
		expect(await n('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?', aid)).toBe(0);
		expect(await n('SELECT COUNT(*) AS n FROM trigger_once_fires')).toBe(0); // released
		expect(await n('SELECT last_id AS n FROM trigger_poll_state')).toBe(0); // cursor stayed
		await runPolledContactTriggers(db, new Date('2030-01-03T00:01:00Z'), TZ);
		await runPolledContactTriggers(db, new Date('2030-01-03T00:02:00Z'), TZ);
		expect(await n('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?', aid)).toBe(3);
		expect(await n('SELECT COUNT(DISTINCT contact_id) AS n FROM automation_enrollments WHERE automation_id = ?', aid)).toBe(3);
	});

	it('"Date arrives": the next tick starts them, each once', async () => {
		const aid = await live({ type: 'date_arrives', field: 'renewal', time: '09:00' } as TriggerSpec);
		for (const e of ['a', 'b']) {
			await db.prepare(`INSERT INTO contacts (email, subscribed, meta, created_at) VALUES (?, 1, '{"renewal":"2030-01-05"}', '2029-01-01 00:00:00')`).bind(`${e}@dates.example`).run();
		}
		await runPolledContactTriggers(db, new Date('2030-01-04T18:00:00Z'), TZ);
		fail.next = 1;
		await runPolledContactTriggers(db, new Date('2030-01-05T17:01:00Z'), TZ);
		expect(await n('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?', aid)).toBe(0);
		expect(await n('SELECT COUNT(*) AS n FROM trigger_once_fires')).toBe(0);
		await runPolledContactTriggers(db, new Date('2030-01-05T17:02:00Z'), TZ);
		await runPolledContactTriggers(db, new Date('2030-01-05T17:03:00Z'), TZ);
		expect(await n('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?', aid)).toBe(2);
		expect(await n('SELECT COUNT(DISTINCT contact_id) AS n FROM automation_enrollments WHERE automation_id = ?', aid)).toBe(2);
	});
});

describe('A failing trigger backs off and warns (#808)', () => {
	const at = (iso: string) => new Date(iso);
	const state = async () =>
		(await db.prepare('SELECT fail_count, retry_at FROM trigger_poll_state LIMIT 1').first<{ fail_count: number; retry_at: string | null }>())!;

	it('retries after 1, 5, 15, then 60 minutes; warns from 5 failures; a success resets it', async () => {
		const aid = await live({ type: 'contact_added' } as TriggerSpec);
		await db.prepare("INSERT INTO contacts (email, subscribed, added_via, created_at) VALUES ('b@backoff.example', 1, 'api', '2030-01-02 00:00:00')").run();
		fail.next = 100;
		let now = at('2030-01-03T00:00:00Z');
		const waits: number[] = [];
		for (let i = 0; i < 5; i++) {
			await runPolledContactTriggers(db, now, TZ);
			const s = await state();
			expect(s.fail_count).toBe(i + 1);
			const next = new Date(s.retry_at!.replace(' ', 'T') + 'Z');
			waits.push((next.getTime() - now.getTime()) / 60_000);
			// A tick before the retry time does nothing.
			await runPolledContactTriggers(db, new Date(next.getTime() - 1000), TZ);
			expect((await state()).fail_count).toBe(i + 1);
			now = next;
		}
		expect(waits).toEqual([1, 5, 15, 60, 60]);
		const { failingTriggers, dismissFailingTriggers } = await import('../src/lib/server/contact-triggers');
		expect((await failingTriggers(db, aid)).count).toBe(1);
		await dismissFailingTriggers(db, aid);
		expect((await failingTriggers(db, aid)).count).toBe(0);
		fail.next = 0;
		await runPolledContactTriggers(db, now, TZ);
		expect(await state()).toMatchObject({ fail_count: 0, retry_at: null });
		expect(await n('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?', aid)).toBe(1);
	});

	it('a date trigger’s recheck still runs when the daily evaluation threw', async () => {
		const aid = await live({ type: 'date_arrives', field: 'renewal', time: '09:00' } as TriggerSpec);
		const due = (await db.prepare(`INSERT INTO contacts (email, subscribed, meta, created_at) VALUES ('due@dates.example', 1, '{"renewal":"2030-01-05"}', '2029-01-01 00:00:00') RETURNING id`).first<{ id: number }>())!.id;
		await runPolledContactTriggers(db, at('2030-01-04T18:00:00Z'), TZ);
		// Written today after the time: waits for the recheck.
		const late = (await db.prepare(`INSERT INTO contacts (email, subscribed, meta, created_at) VALUES ('late@dates.example', 1, '{"renewal":"2030-01-05"}', '2030-01-05 17:30:00') RETURNING id`).first<{ id: number }>())!.id;
		const tid = (await db.prepare('SELECT id FROM automation_triggers WHERE automation_id = ?').bind(aid).first<{ id: number }>())!.id;
		await db.prepare("INSERT INTO trigger_contact_queue (trigger_id, contact_id, queued_at) VALUES (?, ?, '2030-01-05 17:30:00')").bind(tid, late).run();
		fail.next = 1; // the evaluation's start fails
		await runPolledContactTriggers(db, at('2030-01-05T17:31:00Z'), TZ);
		const passOf = (cid: number) => n('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ? AND contact_id = ?', aid, cid);
		expect([await passOf(due), await passOf(late)]).toEqual([0, 1]);
		await runPolledContactTriggers(db, at('2030-01-05T17:32:00Z'), TZ); // after the 1-minute backoff
		expect([await passOf(due), await passOf(late)]).toEqual([1, 1]);
	});
});

describe('"Field changes": one trigger failing never skips another (#808)', () => {
	it('the second trigger still starts the contact', async () => {
		await db.prepare(`INSERT INTO custom_fields (key, label, type) VALUES ('plan', 'Plan', 'text')`).run();
		const a = await live({ type: 'field_changed', field: 'plan' } as TriggerSpec);
		const b = await live({ type: 'field_changed', field: 'plan' } as TriggerSpec);
		const c = (await db.prepare(`INSERT INTO contacts (email, subscribed, meta) VALUES ('iso@ourco.example', 1, '{"plan":"a"}') RETURNING id`).first<{ id: number }>())!.id;
		const { fireWatchedChange, watchSnapshot } = await import('../src/lib/server/contact-triggers');
		const before = await watchSnapshot(db, c);
		await db.prepare(`UPDATE contacts SET meta = '{"plan":"b"}' WHERE id = ?`).bind(c).run();
		fail.next = 1;
		await fireWatchedChange(db, c, before, { now: at0 });
		const passOf = (aid: number) => n('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?', aid);
		expect((await passOf(a)) + (await passOf(b))).toBe(1);
	});
});
const at0 = new Date('2030-01-10T12:00:00Z');
