import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';

// #808: a double opt-in sign-up records how the contact came in (`added_via`) when it is made,
// so "Contact is added" with a source filter starts them when they confirm. Postmark is mocked:
// nothing leaves the test.
const spies = vi.hoisted(() => ({ sendBatch: vi.fn(), suppressionsByEmail: vi.fn(), unsuppress: vi.fn() }));
vi.mock('../src/lib/server/postmark', async (orig) => ({
	...(await orig<object>()),
	sendBatch: spies.sendBatch,
	suppressionsByEmail: spies.suppressionsByEmail,
	unsuppress: spies.unsuppress
}));

import { confirmSubscription, requestConfirmation } from '../src/lib/server/double-optin';
import { createFromSpec } from '../src/lib/server/automation-write';
import { runPolledContactTriggers } from '../src/lib/server/contact-triggers';
import { sqliteUtc } from '../src/lib/server/businessdays';
import type { TriggerSpec } from '../src/lib/automation-spec';

const db = (env as any).DB as D1Database;
const doiEnv = { POSTMARK_TOKEN: 'pm-test', POSTMARK_FROM: 'alan@ourco.example', POSTMARK_STREAM: 'broadcast', SESSION_SECRET: 's' };
const TZ = 'America/Los_Angeles';
const T0 = new Date('2026-12-01T12:00:00Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);

function lastToken(): string {
	const calls = spies.sendBatch.mock.calls;
	const msgs = calls[calls.length - 1][1] as { TextBody: string }[];
	const m = /\/confirm\/([A-Za-z0-9_-]+)/.exec(msgs[0].TextBody);
	if (!m) throw new Error('no token in the email');
	return m[1];
}

beforeEach(async () => {
	vi.clearAllMocks();
	spies.sendBatch.mockImplementation(async (_t: string, msgs: unknown[]) => msgs.map((_, i) => ({ ErrorCode: 0, Message: 'OK', MessageID: `m-808-${i}-${msgs.length}` })));
	spies.suppressionsByEmail.mockResolvedValue({ map: new Map(), errors: [], read: 2 });
	spies.unsuppress.mockResolvedValue({ ok: true });
	await db.batch([
		db.prepare('DELETE FROM subscription_confirmations'),
		db.prepare('DELETE FROM trigger_once_fires'),
		db.prepare('DELETE FROM trigger_poll_state'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM custom_fields'),
		db.prepare('DELETE FROM contacts')
	]);
});

describe('Double opt-in and "Contact is added" (#808)', () => {
	it('records the source at insert; a source filter starts them when they confirm, once', async () => {
		const flow = async (added_via: string[]) => {
			const r = await createFromSpec(db, { name: `DOI ${added_via.join()}`, trigger: { type: 'contact_added', added_via } as TriggerSpec, steps: [{ type: 'tag', tag_action: 'add', tag_name: 'x' }] }, { kind: 'system' });
			if (!r.ok) throw new Error('setup');
			await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(r.data.automation_id).run();
			await db.prepare("UPDATE automation_triggers SET created_at = '2026-11-01 00:00:00' WHERE automation_id = ?").bind(r.data.automation_id).run();
			return r.data.automation_id;
		};
		const forms = await flow(['form']);
		const api = await flow(['api']);
		await requestConfirmation(db, doiEnv, { email: 'pending@ourco.example', source: 'form', intent: {} }, { baseUrl: 'https://crm.test', now: at(-30) });
		const formToken = lastToken();
		await requestConfirmation(db, doiEnv, { email: 'api-pending@ourco.example', source: 'upsert', addedVia: 'api', intent: {} }, { baseUrl: 'https://crm.test', now: at(-30) });
		await db.prepare('UPDATE contacts SET created_at = ?').bind(sqliteUtc(at(-30))).run();
		const rows = await db.prepare('SELECT email, added_via, confirm_pending FROM contacts ORDER BY id').all<{ email: string; added_via: string; confirm_pending: number }>();
		expect(rows.results).toEqual([
			{ email: 'pending@ourco.example', added_via: 'form', confirm_pending: 1 },
			{ email: 'api-pending@ourco.example', added_via: 'api', confirm_pending: 1 }
		]);
		const apiToken = lastToken();
		// The heartbeat passes them while they wait: nobody starts.
		await runPolledContactTriggers(db, T0, TZ);
		const count = async (aid: number) => (await db.prepare('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?').bind(aid).first<{ n: number }>())!.n;
		expect([await count(forms), await count(api)]).toEqual([0, 0]);
		// The API sign-up confirms: only the "the API" automation starts them.
		expect(await confirmSubscription(db, doiEnv, apiToken, { actor: 'self' }, { now: at(5) })).toMatchObject({ ok: true });
		expect([await count(forms), await count(api)]).toEqual([0, 1]);
		await runPolledContactTriggers(db, at(6), TZ);
		expect([await count(forms), await count(api)]).toEqual([0, 1]);
		expect(await confirmSubscription(db, doiEnv, formToken, { actor: 'self' }, { now: at(7) })).toMatchObject({ ok: true });
		await runPolledContactTriggers(db, at(8), TZ);
		expect([await count(forms), await count(api)]).toEqual([1, 1]);
	});

	it('a new contact’s first field values on confirming are not a "Field changes" change', async () => {
		await db.prepare(`INSERT INTO custom_fields (key, label, type) VALUES ('plan', 'Plan', 'text')`).run();
		const r = await createFromSpec(db, { name: 'Plan', trigger: { type: 'field_changed', field: 'plan' } as TriggerSpec, steps: [{ type: 'tag', tag_action: 'add', tag_name: 'x' }] }, { kind: 'system' });
		if (!r.ok) throw new Error('setup');
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(r.data.automation_id).run();
		await requestConfirmation(db, doiEnv, { email: 'fields@ourco.example', source: 'form', intent: { fields: { plan: 'gold' } } }, { baseUrl: 'https://crm.test', now: at(-30) });
		expect(await confirmSubscription(db, doiEnv, lastToken(), { actor: 'self' }, { now: at(1) })).toMatchObject({ ok: true });
		const meta = await db.prepare("SELECT meta FROM contacts WHERE email = 'fields@ourco.example'").first<{ meta: string }>();
		expect(JSON.parse(meta!.meta)).toMatchObject({ plan: 'gold' });
		expect((await db.prepare('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?').bind(r.data.automation_id).first<{ n: number }>())!.n).toBe(0);
	});
});
