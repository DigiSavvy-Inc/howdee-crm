import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';

// #805: Enroll pending enrolls one group per start trigger. If a later group fails, the groups
// that did enroll leave the pending list, so a retry never offers them again. The failure is
// forced by making the real enrollContactsInAutomation refuse its second call.

const fail = vi.hoisted(() => ({ onCall: 0, calls: 0 }));
vi.mock('../src/lib/server/automations', async (importOriginal) => {
	const real = await importOriginal<typeof import('../src/lib/server/automations')>();
	return {
		...real,
		enrollContactsInAutomation: async (...args: Parameters<typeof real.enrollContactsInAutomation>) => {
			fail.calls++;
			if (fail.calls === fail.onCall) return { ok: false as const, error: 'Refused for the test.' };
			return real.enrollContactsInAutomation(...args);
		}
	};
});

import { recordPendingTriggers } from '../src/lib/server/automation-flow';
import { createAutomation } from '../src/lib/server/automation-write';
import { triggersOf } from '../src/lib/server/automation-triggers';
import { actions } from '../src/routes/automations/[id]/+page.server';

const db = (env as any).DB as D1Database;
const one = async <T>(sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).first<T>())!;

beforeEach(async () => {
	fail.calls = 0;
	fail.onCall = 0;
	await db.batch([
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts')
	]);
});

function ev(aid: number) {
	const fd = new FormData();
	fd.append('confirm', '1');
	return {
		platform: { env },
		params: { id: String(aid) },
		locals: { user: { id: 1, role: 'admin' } },
		request: new Request('https://app.test/automations/x', { method: 'POST', body: fd })
	} as any;
}

describe('enroll pending (#805)', () => {
	it('clears the groups that did enroll when a later one fails', async () => {
		const a = (await one<{ id: number }>("INSERT INTO lists (name, kind) VALUES ('A', 'list') RETURNING id")).id;
		const b = (await one<{ id: number }>("INSERT INTO lists (name, kind) VALUES ('B', 'list') RETURNING id")).id;
		const made = await createAutomation(db, { name: 'Flow', triggers: [{ type: 'list_added', list_id: a }, { type: 'list_added', list_id: b }] }, { kind: 'user', id: 1 });
		if (!made.ok) throw new Error(made.error);
		const aid = made.data.automation_id;
		await db
			.prepare("INSERT INTO automation_steps (automation_id, position, type, tag_action, tag_name, subject, body_md, from_email, delay_before_seconds) VALUES (?, 0, 'tag', 'add', 'x', '', '', '', 3600)")
			.bind(aid)
			.run();
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();
		const [ta, tb] = await triggersOf(db, aid);
		const c1 = (await one<{ id: number }>("INSERT INTO contacts (email, subscribed) VALUES ('first@ourco.example', 1) RETURNING id")).id;
		const c2 = (await one<{ id: number }>("INSERT INTO contacts (email, subscribed) VALUES ('second@ourco.example', 1) RETURNING id")).id;
		await recordPendingTriggers(db, aid, [c1], 'list_added', ta.id);
		await recordPendingTriggers(db, aid, [c2], 'list_added', tb.id);

		fail.onCall = 2;
		const r: any = await actions.enrollPending(ev(aid));
		expect(r.status).toBe(400);
		const left = (await db.prepare('SELECT contact_id FROM automation_pending_triggers WHERE automation_id = ?').bind(aid).all()).results;
		expect(left).toEqual([{ contact_id: c2 }]);
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_enrollments WHERE contact_id = ?', c1)).n).toBe(1);

		// The retry only offers the group that is still waiting.
		fail.calls = 0;
		fail.onCall = 0;
		const again: any = await actions.enrollPending(ev(aid));
		expect(again.enrolled).toBe(1);
		expect((await db.prepare('SELECT COUNT(*) AS n FROM automation_pending_triggers').first<{ n: number }>())!.n).toBe(0);
	});
});
