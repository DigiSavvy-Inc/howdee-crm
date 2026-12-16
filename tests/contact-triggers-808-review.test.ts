import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';

// #808, second review: a trigger whose type or key settings change starts over; a double opt-in
// contact's first values are not a change; "Field changes" on a big import is set-based and
// bounded; tag on open uses the open time; the click settle queue is scoped to the email; the
// assistant's restore / resubscribe name "Date arrives"; a reply cut short resumes. One fixed
// clock per test (`now` passed in; rows the database dates itself are dated explicitly).

import { createFromSpec, setTriggers, updateTrigger } from '../src/lib/server/automation-write';
import type { AutomationSpec, TriggerSpec } from '../src/lib/automation-spec';
import {
	FIELD_DRAIN_PER_TICK,
	drainFieldChangeQueue,
	fairShares,
	fireWatchedChanges,
	runPolledContactTriggers,
	setTriggerLimitsForTests,
	watchSnapshots
} from '../src/lib/server/contact-triggers';
import { ingestMailEvent, processSettledClicks } from '../src/lib/server/mail-event-ingest';
import { actions as contactActions } from '../src/routes/contacts/+page.server';
import { POST as inboundPOST } from '../src/routes/api/inbound/+server';
import { TOOLS, runTool } from '../src/lib/server/ai/tools';
import type { ToolContext } from '../src/lib/server/ai/tools/types';
import { createThread } from '../src/lib/server/ai/threads';
import { modelInfo } from '../src/lib/ai-models';
import { sqliteUtc } from '../src/lib/server/businessdays';

const db = (env as any).DB as D1Database;
const actor = { kind: 'system' } as const;
const TZ = 'America/Los_Angeles';
const realFetch = globalThis.fetch;
const steps: AutomationSpec['steps'] = [{ type: 'tag', tag_action: 'add', tag_name: 'started' }];

beforeEach(async () => {
	await db.batch([
		db.prepare('DELETE FROM pending_click_events'),
		db.prepare('DELETE FROM trigger_once_fires'),
		db.prepare('DELETE FROM trigger_contact_queue'),
		db.prepare('DELETE FROM trigger_poll_state'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM replies'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('UPDATE contacts SET company_id = NULL'),
		db.prepare('DELETE FROM companies'),
		db.prepare('DELETE FROM custom_fields'),
		db.prepare('DELETE FROM contacts'),
		db.prepare("DELETE FROM app_state WHERE key = 'automation_click_settle_minutes'")
	]);
	await db.prepare(`INSERT INTO custom_fields (key, label, type) VALUES ('renewal', 'Renewal', 'date')`).run();
});
afterEach(() => {
	globalThis.fetch = realFetch;
	setTriggerLimitsForTests(null);
	vi.restoreAllMocks();
});

const one = async <T>(sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).first<T>())!;
const count = async (sql: string, ...binds: unknown[]) => (await one<{ n: number }>(sql, ...binds)).n;
const passes = (aid: number, cid?: number) =>
	count(`SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?${cid ? ' AND contact_id = ?' : ''}`, ...(cid ? [aid, cid] : [aid]));

async function live(trigger: TriggerSpec, made: string, reentry = 'once'): Promise<{ aid: number; tid: number }> {
	const r = await createFromSpec(db, { name: `Live ${trigger.type}`, reentry: reentry as 'once', trigger, steps }, actor);
	if (!r.ok) throw new Error(JSON.stringify(r));
	await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(r.data.automation_id).run();
	await db.prepare('UPDATE automation_triggers SET created_at = ? WHERE automation_id = ?').bind(made, r.data.automation_id).run();
	const tid = (await one<{ id: number }>('SELECT id FROM automation_triggers WHERE automation_id = ?', r.data.automation_id)).id;
	return { aid: r.data.automation_id, tid };
}
async function contact(email: string, created: string, meta?: object): Promise<number> {
	return (
		await one<{ id: number }>(
			'INSERT INTO contacts (email, subscribed, created_at, added_via, meta) VALUES (?, 1, ?, ?, ?) RETURNING id',
			email,
			created,
			'api',
			meta ? JSON.stringify(meta) : null
		)
	).id;
}
/** The state rows a trigger has. */
const stateRows = (tid: number) =>
	count(
		`SELECT (SELECT COUNT(*) FROM trigger_poll_state WHERE trigger_id = ?1) + (SELECT COUNT(*) FROM trigger_once_fires WHERE trigger_id = ?1)
		      + (SELECT COUNT(*) FROM trigger_contact_queue WHERE trigger_id = ?1) AS n`,
		tid
	);

describe('Changing what a trigger watches starts it over (#808)', () => {
	it('"Date arrives" switched to "Contact is added": nobody created before the switch starts', async () => {
		const { aid, tid } = await live({ type: 'date_arrives', field: 'renewal' } as TriggerSpec, '2030-01-01 00:00:00');
		const before = await contact('before-switch@ourco.example', '2030-01-05 00:00:00', { renewal: '2030-01-06' });
		await runPolledContactTriggers(db, new Date('2030-01-06T18:00:00Z'), TZ); // fires the date
		expect(await passes(aid, before)).toBe(1);
		expect(await stateRows(tid)).toBeGreaterThan(0);
		await db.prepare("UPDATE automation_enrollments SET status = 'completed'").run();
		await db.prepare("UPDATE automations SET reentry = 'multiple' WHERE id = ?").bind(aid).run();

		const r = await updateTrigger(db, aid, { trigger_id: tid, trigger: { type: 'contact_added' } as TriggerSpec }, actor);
		expect(r.ok).toBe(true);
		expect(await stateRows(tid)).toBe(0); // in the same write: state gone
		const made = await one<{ created_at: string }>('SELECT created_at FROM automation_triggers WHERE id = ?', tid);
		expect(made.created_at).not.toBe('2030-01-01 00:00:00'); // re-dated to the write
		// The switch happened at this moment on the test clock.
		await db.prepare("UPDATE automation_triggers SET created_at = '2030-01-07 00:00:00' WHERE id = ?").bind(tid).run();
		const after = await contact('after-switch@ourco.example', '2030-01-07 01:00:00');
		await runPolledContactTriggers(db, new Date('2030-01-07T02:00:00Z'), TZ);
		expect([await passes(aid, before), await passes(aid, after)]).toEqual([1, 1]);
	});

	it('"Contact is added" switched to a one-time "Date arrives": no catch-up, and old claims do not block', async () => {
		const { aid, tid } = await live({ type: 'contact_added' } as TriggerSpec, '2030-01-01 00:00:00', 'multiple');
		const c = await contact('claimed@ourco.example', '2030-01-02 00:00:00', { renewal: '2030-01-08' });
		const past = await contact('past@ourco.example', '2030-01-02 00:00:00', { renewal: '2030-01-04' });
		await runPolledContactTriggers(db, new Date('2030-01-03T00:00:00Z'), TZ);
		expect(await passes(aid, c)).toBe(1); // claimed '' for this trigger
		await db.prepare("UPDATE automation_enrollments SET status = 'completed'").run();
		const r = await setTriggers(db, aid, { triggers: [{ id: tid, type: 'date_arrives', field: 'renewal', time: '09:00' } as TriggerSpec] }, actor);
		expect(r.ok).toBe(true);
		expect(await stateRows(tid)).toBe(0);
		await db.prepare("UPDATE automation_triggers SET created_at = '2030-01-07 00:00:00' WHERE id = ?").bind(tid).run();
		await runPolledContactTriggers(db, new Date('2030-01-07T18:00:00Z'), TZ);
		await runPolledContactTriggers(db, new Date('2030-01-08T17:00:00Z'), TZ);
		// `past` got its one pass from "Contact is added"; its date (before the switch) is not caught up.
		expect([await passes(aid, past), await passes(aid, c)]).toEqual([1, 2]);
	});

	it('changing only the time of day or the days keeps the state', async () => {
		const { aid, tid } = await live({ type: 'date_arrives', field: 'renewal', relation: 'before', days: 2, time: '09:00' } as TriggerSpec, '2030-01-01 00:00:00');
		await contact('kept@ourco.example', '2030-01-01 00:00:00', { renewal: '2030-01-05' });
		await runPolledContactTriggers(db, new Date('2030-01-03T18:00:00Z'), TZ);
		const rows = await stateRows(tid);
		expect(rows).toBeGreaterThan(1);
		await updateTrigger(db, aid, { trigger_id: tid, trigger: { type: 'date_arrives', field: 'renewal', relation: 'before', days: 3, time: '10:30' } as TriggerSpec }, actor);
		expect(await stateRows(tid)).toBe(rows);
		await updateTrigger(db, aid, { trigger_id: tid, trigger: { type: 'date_arrives', field: 'renewal', relation: 'after', days: 3, time: '10:30' } as TriggerSpec }, actor);
		expect(await stateRows(tid)).toBe(0);
	});
});

// The caps are shrunk for these tests (the production values are checked in
// contact-triggers-808.test.ts): 40 starts in the request, 25 queued starts per tick, chunks of 10.
const SMALL = { fieldChangeInline: 40, fieldDrainPerTick: 25, startChunk: 10 };

describe('"Field changes" on a big import (#808)', () => {
	it('every contact one pass, the import’s later steps all ran, and the request is bounded', async () => {
		globalThis.fetch = (async () => new Response('{}', { status: 503 })) as typeof fetch; // no DNS lookups
		const T0 = new Date('2030-02-01T12:00:00Z');
		setTriggerLimitsForTests(SMALL); // the import route can't pass limits itself
		const { aid } = await live({ type: 'field_changed', field: 'contact:first_name' } as TriggerSpec, '2030-01-01 00:00:00');
		await db.prepare("UPDATE automations SET status = 'draft' WHERE id = ?").bind(aid).run(); // off for the baseline
		const list = (await one<{ id: number }>("INSERT INTO lists (name, kind) VALUES ('Imported 808b', 'list') RETURNING id")).id;
		const listFlow = await live({ type: 'list_added', list_id: list } as TriggerSpec, '2030-01-01 00:00:00');
		await db
			.prepare(
				`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
				 INSERT INTO contacts (email, subscribed, first_name, created_at)
				 SELECT 'q' || i || '@import.example', 1, 'Old', '2029-01-01 00:00:00' FROM n
				 UNION ALL SELECT 'r' || i || '@import.example', 1, 'Old', '2029-01-01 00:00:00' FROM n`
			)
			.run();
		// Count the statements a request makes.
		let statements = 0;
		const counted = new Proxy(db, {
			get(t, k) {
				if (k === 'prepare') return (sql: string) => (statements++, t.prepare(sql));
				if (k === 'batch') return (list: D1PreparedStatement[]) => ((statements += list.length), t.batch(list));
				const v = (t as any)[k];
				return typeof v === 'function' ? v.bind(t) : v;
			}
		});
		const runImport = async (prefix: string) => {
			const csv = ['email,first_name,company', ...Array.from({ length: 100 }, (_, i) => `${prefix}${i + 1}@import.example,New,Acme`)].join('\n');
			const fd = new FormData();
			fd.set('file', new File([csv], 'people.csv', { type: 'text/csv' }));
			fd.set('email_col', 'email');
			fd.set('first_col', 'first_name');
			fd.set('company_col', 'company');
			fd.set('list_name', 'Imported 808b');
			statements = 0;
			const out = (await contactActions.import({ platform: { env: { ...(env as object), DB: counted } }, request: new Request('https://app.test/contacts?/import', { method: 'POST', body: fd }) } as any)) as any;
			expect(out).toMatchObject({ success: true, updated: 100 });
			return statements;
		};
		const baseline = await runImport('r'); // nothing watches the first name
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();
		const watched = await runImport('q');
		// The hook's own cost: snapshots in chunks, one start per chunk (40 at most in the request),
		// the rest queued in chunks; small next to the import itself.
		expect(watched - baseline).toBeLessThan(baseline / 4);
		expect(await passes(aid)).toBe(40);
		// The later steps ran: list membership + its automation, address checks, company groups.
		expect(await count('SELECT COUNT(*) AS n FROM list_members WHERE list_id = ?', list)).toBe(200);
		expect(await passes(listFlow.aid)).toBe(200);
		expect(await count("SELECT COUNT(*) AS n FROM contacts WHERE meta LIKE '%hygiene%'")).toBe(200);
		expect(await count('SELECT COUNT(*) AS n FROM contacts WHERE company_id IS NOT NULL')).toBe(200);
		await runPolledContactTriggers(db, T0, TZ);
		expect(await passes(aid)).toBe(65); // 25 a tick
		await runPolledContactTriggers(db, new Date(T0.getTime() + 60_000), TZ);
		await runPolledContactTriggers(db, new Date(T0.getTime() + 120_000), TZ);
		await runPolledContactTriggers(db, new Date(T0.getTime() + 180_000), TZ);
		expect(await one<{ n: number; d: number }>('SELECT COUNT(*) AS n, COUNT(DISTINCT contact_id) AS d FROM automation_enrollments WHERE automation_id = ?', aid)).toEqual({ n: 100, d: 100 });
		expect(await count("SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ? AND contact_id IN (SELECT id FROM contacts WHERE email LIKE 'r%')", aid)).toBe(0);
		expect(await count('SELECT COUNT(*) AS n FROM trigger_contact_queue')).toBe(0);
	});
});

describe('Tag on open uses the open time (#808)', () => {
	it('a non-Apple first open 5 seconds after delivery does not tag; 5 minutes after, it does', async () => {
		const T0 = new Date('2030-03-01T12:00:00Z');
		const r = await createFromSpec(
			db,
			{ name: 'Opens', trigger: { type: 'manual' } as TriggerSpec, steps: [{ type: 'email', subject: 'Hi', body_md: 'Hello', from_email: 'a@ourco.example', tag_on_open: 'opener' } as AutomationSpec['steps'][number]] },
			actor
		);
		if (!r.ok) throw new Error('setup');
		const step = await one<{ id: number }>('SELECT id FROM automation_steps WHERE automation_id = ?', r.data.automation_id);
		const camp = (await one<{ id: number }>("INSERT INTO campaigns (subject, body_md, body_html, from_email, status, automation_id, automation_step_id) VALUES ('Hi', '', '', 'a@ourco.example', 'sent', ?, ?) RETURNING id", r.data.automation_id, step.id)).id;
		const send = async (email: string) => {
			const cid = (await one<{ id: number }>('INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id', email)).id;
			const rid = (await one<{ id: number }>("INSERT INTO recipients (campaign_id, contact_id, email, message_id, status) VALUES (?, ?, ?, ?, 'accepted') RETURNING id", camp, cid, email, `o-${email}`)).id;
			await db.prepare("INSERT INTO events (recipient_id, campaign_id, contact_id, type, detail, recorded_at) VALUES (?, ?, ?, 'delivery', '{}', ?)").bind(rid, camp, cid, sqliteUtc(T0)).run();
			return { cid, recipient: { id: rid, campaign_id: camp, contact_id: cid, email }, messageId: `o-${email}` };
		};
		const open = (s: Awaited<ReturnType<typeof send>>, at: Date) =>
			ingestMailEvent(db, {
				payload: { RecordType: 'Open', MessageID: s.messageId, FirstOpen: true, ReceivedAt: at.toISOString(), UserAgent: 'Mozilla/5.0 (Windows NT 10.0)', Recipient: s.recipient.email },
				type: 'open',
				messageId: s.messageId,
				email: s.recipient.email,
				recipient: s.recipient,
				label: 'test',
				now: at
			});
		const tagged = (cid: number) => count("SELECT COUNT(*) AS n FROM list_members m JOIN lists l ON l.id = m.list_id WHERE l.name = 'opener' AND m.contact_id = ?", cid);
		const fast = await send('fast@open.example');
		await open(fast, new Date(T0.getTime() + 5_000));
		const slow = await send('slow@open.example');
		await open(slow, new Date(T0.getTime() + 300_000));
		expect([await tagged(fast.cid), await tagged(slow.cid)]).toEqual([0, 1]);
	});
});

describe('The click settle queue is scoped to the email (#808)', () => {
	async function sent(email: string, subject: string) {
		const cid = (await one<{ id: number }>('INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id', email)).id;
		const camp = (await one<{ id: number }>("INSERT INTO campaigns (subject, body_md, body_html, from_email, status) VALUES (?, '', '', 'a@ourco.example', 'sent') RETURNING id", subject)).id;
		return { cid, camp };
	}
	async function clicks(cid: number, camp: number, n: number, at: Date) {
		for (let i = 0; i < n; i++) {
			const email = (await one<{ email: string }>('SELECT email FROM contacts WHERE id = ?', cid)).email;
			const mid = `k-${camp}-${cid}-${i}`;
			const rid = (await one<{ id: number }>("INSERT INTO recipients (campaign_id, contact_id, email, message_id, status) VALUES (?, ?, ?, ?, 'accepted') RETURNING id", camp, cid, email, mid)).id;
			await ingestMailEvent(db, {
				payload: { RecordType: 'Click', MessageID: mid, ReceivedAt: at.toISOString(), OriginalLink: 'https://ourco.example/a', Recipient: email },
				type: 'click',
				messageId: mid,
				email,
				recipient: { id: rid, campaign_id: camp, contact_id: cid, email },
				label: 'test',
				now: new Date(at.getTime() + i * 3_600_000) // an hour apart: never a scanner burst
			});
		}
	}
	const queued = () => count('SELECT COUNT(*) AS n FROM pending_click_events');

	it('a trigger on email X: 50 clicks on email Y queue nothing; a click on X is queued', async () => {
		const T0 = new Date('2030-04-01T12:00:00Z');
		const x = await sent('x@click.example', 'X');
		const y = await sent('y@click.example', 'Y');
		await live({ type: 'email_clicked', email: { campaign_id: x.camp } } as TriggerSpec, '2030-01-01 00:00:00');
		await clicks(y.cid, y.camp, 50, T0);
		expect(await queued()).toBe(0);
		await clicks(x.cid, x.camp, 1, T0);
		expect(await queued()).toBe(1);
	});

	it('a campaign’s own tag on click with its step’s real-people on is queued, and tags after the settle time', async () => {
		const T0 = new Date('2030-04-02T12:00:00Z');
		const r = await createFromSpec(
			db,
			{ name: 'Step', trigger: { type: 'manual' } as TriggerSpec, steps: [{ type: 'email', subject: 'Hi', body_md: 'Hello', from_email: 'a@ourco.example' } as AutomationSpec['steps'][number]] },
			actor
		);
		if (!r.ok) throw new Error('setup');
		const step = await one<{ id: number; tag_real_people: number }>('SELECT id, tag_real_people FROM automation_steps WHERE automation_id = ?', r.data.automation_id);
		expect(step.tag_real_people).toBe(1);
		const z = await sent('z@click.example', 'Z');
		await db.prepare("UPDATE campaigns SET automation_id = ?, automation_step_id = ?, tag_on_click = 'campaign-clicker' WHERE id = ?").bind(r.data.automation_id, step.id, z.camp).run();
		await clicks(z.cid, z.camp, 1, T0);
		expect(await queued()).toBe(1);
		const tagged = () => count("SELECT COUNT(*) AS n FROM list_members m JOIN lists l ON l.id = m.list_id WHERE l.name = 'campaign-clicker' AND m.contact_id = ?", z.cid);
		expect(await tagged()).toBe(0);
		await processSettledClicks(db, new Date(T0.getTime() + 3 * 60_000));
		expect(await tagged()).toBe(1);
	});

	it('rows dropped after a day are logged with their count', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const x = await sent('old@click.example', 'Old');
		const ev = (await one<{ id: number }>("INSERT INTO events (campaign_id, contact_id, type, detail) VALUES (?, ?, 'click', '{}') RETURNING id", x.camp, x.cid)).id;
		await db.prepare("INSERT INTO pending_click_events (event_id, due_at, queued_at) VALUES (?, '2030-04-01 00:00:00', '2030-04-01 00:00:00')").bind(ev).run();
		const r = await processSettledClicks(db, new Date('2030-04-03T00:00:00Z'));
		expect(r.expired).toBe(1);
		expect(warn.mock.calls.some((c) => /1 waiting click/.test(String(c[0])))).toBe(true);
	});
});

describe('The assistant’s restore and resubscribe name "Date arrives" (#808)', () => {
	async function ctx(): Promise<ToolContext> {
		const login = `r808-${Date.now()}-${Math.round(Math.random() * 1e6)}`;
		const uid = (await one<{ id: number }>("INSERT INTO users (github_login, role) VALUES (?, 'member') RETURNING id", login)).id;
		const user = { id: uid, github_login: login, role: 'member', name: null, avatar_url: null, tourSeen: true, navLayout: 'top', passwordSetAt: null, mustChangePassword: false } as any;
		return { db, user, baseUrl: 'https://app.test', now: new Date('2030-05-01T12:00:00Z'), threadId: await createThread(db, uid, modelInfo('claude-sonnet-5-5')!.id, 'medium', 'test'), mxLookup: async () => 'ok' } as ToolContext;
	}
	it('restoring or resubscribing contacts with a watched date waits for Approve with the note; without a date it does not', async () => {
		await live({ type: 'date_arrives', field: 'renewal' } as TriggerSpec, '2030-01-01 00:00:00');
		const dated = (await one<{ id: number }>("INSERT INTO contacts (email, subscribed, archived_at, meta) VALUES ('dated@ourco.example', 1, '2030-01-01 00:00:00', '{\"renewal\":\"2030-06-01\"}') RETURNING id")).id;
		const plain = (await one<{ id: number }>("INSERT INTO contacts (email, subscribed, archived_at) VALUES ('plain@ourco.example', 1, '2030-01-01 00:00:00') RETURNING id")).id;
		const c = await ctx();
		const r1 = await runTool(c, 'restore_contacts', { contact_ids: [dated] }, TOOLS, 'tu_r1');
		expect(r1.pending).toBe(true);
		expect(r1.action!.scope!.notes!.some((n) => /starts on the date in “renewal”.*1 of these contacts has a date there/.test(n))).toBe(true);
		const r2 = await runTool(c, 'restore_contacts', { contact_ids: [plain] }, TOOLS, 'tu_r2');
		expect(r2.pending).toBeFalsy();
		const unsub = (await one<{ id: number }>("INSERT INTO contacts (email, subscribed, meta) VALUES ('unsub@ourco.example', 0, '{\"renewal\":\"2030-06-01\"}') RETURNING id")).id;
		const r3 = await runTool(c, 'resubscribe_contacts', { contact_ids: [unsub], consent_confirmed: true }, TOOLS, 'tu_r3');
		expect(r3.pending).toBe(true);
		expect(r3.action!.scope!.notes!.some((n) => /starts on the date in “renewal”/.test(n))).toBe(true);
		expect(await count('SELECT COUNT(*) AS n FROM automation_enrollments')).toBe(0);
	});
});

describe('A reply delivery cut short resumes (#808)', () => {
	async function inbound(payload: Record<string, unknown>) {
		const url = new URL('https://app.test/api/inbound?key=k');
		const res = await inboundPOST({ url, request: new Request(url, { method: 'POST', body: JSON.stringify(payload) }), platform: { env: { DB: db, INBOUND_KEY: 'k', POSTMARK_FROM: 'me@ourco.example' } } } as any);
		return JSON.parse(await res.text());
	}
	it('a repeat of an unfinished reply finishes the work; a repeat of a finished one is a duplicate', async () => {
		const { aid } = await live({ type: 'replied' } as TriggerSpec, '2030-01-01 00:00:00');
		const ann = (await one<{ id: number }>("INSERT INTO contacts (email, subscribed) VALUES ('ann@resume.example', 1) RETURNING id")).id;
		// The first delivery stored the row and then stopped (no trigger, no forward recorded).
		await db.prepare("INSERT INTO replies (contact_id, from_email, subject, inbound_message_id, auto_reply) VALUES (?, 'ann@resume.example', 'Re: hi', 'in-cut', 0)").bind(ann).run();
		const resumed = await inbound({ MessageID: 'in-cut', FromFull: { Email: 'ann@resume.example' }, Subject: 'Re: hi', TextBody: 'Yes', Headers: [] });
		expect(resumed.duplicate).toBeUndefined();
		expect(await passes(aid, ann)).toBe(1);
		expect(await count('SELECT COUNT(*) AS n FROM replies')).toBe(1);
		const row = await one<{ triggers_done_at: string | null; forwarded_at: string | null }>("SELECT triggers_done_at, forwarded_at FROM replies WHERE inbound_message_id = 'in-cut'");
		expect(row.triggers_done_at).toBeTruthy();
		expect(row.forwarded_at).toBeTruthy(); // nothing to forward to: done
		const again = await inbound({ MessageID: 'in-cut', FromFull: { Email: 'ann@resume.example' }, Subject: 'Re: hi', TextBody: 'Yes', Headers: [] });
		expect(again).toMatchObject({ duplicate: true });
		expect(await passes(aid, ann)).toBe(1);
	});
});

// ── Third review ──────────────────────────────────────────────────────────────────────────────

describe('Queued "Field changes" starts are re-checked when drained (#808)', () => {
	async function bigChange(to: Partial<TriggerSpec> = {}) {
		await db.prepare(`INSERT INTO custom_fields (key, label, type) VALUES ('plan', 'Plan', 'text')`).run();
		const flow = await live({ type: 'field_changed', field: 'plan', to: 'gold', ...to } as TriggerSpec, '2030-01-01 00:00:00');
		await db
			.prepare(
				`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
				 INSERT INTO contacts (email, subscribed, meta, created_at) SELECT 'f' || i || '@bulk.example', 1, '{"plan":"silver"}', '2029-01-01 00:00:00' FROM n`
			)
			.run();
		const ids = (await db.prepare("SELECT id FROM contacts WHERE email LIKE 'f%@bulk.example'").all<{ id: number }>()).results.map((r) => r.id);
		const before = await watchSnapshots(db, ids);
		await db.prepare(`UPDATE contacts SET meta = '{"plan":"gold"}' WHERE email LIKE 'f%@bulk.example'`).run();
		await fireWatchedChanges(db, before, { now: new Date('2030-02-01T12:00:00Z'), limits: SMALL });
		expect(await passes(flow.aid)).toBe(40);
		expect(await count('SELECT COUNT(*) AS n FROM trigger_contact_queue WHERE trigger_id = ?', flow.tid)).toBe(60);
		return flow;
	}
	const drainAt = (min: number) => drainFieldChangeQueue(db, new Date(new Date('2030-02-01T12:00:00Z').getTime() + min * 60_000), SMALL);

	it('values reverted before the drain: only the first 40 started', async () => {
		const { aid } = await bigChange();
		await db.prepare(`UPDATE contacts SET meta = '{"plan":"silver"}' WHERE email LIKE 'f%@bulk.example'`).run();
		const r1 = await drainAt(1);
		const r2 = await drainAt(2);
		const r3 = await drainAt(3);
		expect(r1.skipped + r2.skipped + r3.skipped).toBe(60);
		expect(await passes(aid)).toBe(40);
		expect(await count('SELECT COUNT(*) AS n FROM trigger_contact_queue')).toBe(0);
	});

	it('"changes to" edited before the drain: the queue is emptied, nothing more starts', async () => {
		const { aid, tid } = await bigChange();
		const r = await updateTrigger(db, aid, { trigger_id: tid, trigger: { type: 'field_changed', field: 'plan', to: 'platinum' } as TriggerSpec }, actor);
		expect(r.ok).toBe(true);
		expect(await count('SELECT COUNT(*) AS n FROM trigger_contact_queue')).toBe(0);
		await drainAt(1);
		expect(await passes(aid)).toBe(40);
	});

	it('values still matching: the rest start once each; a paused automation keeps its rows', async () => {
		const { aid } = await bigChange();
		await db.prepare("UPDATE automations SET status = 'paused' WHERE id = ?").bind(aid).run();
		await drainAt(1);
		expect(await count('SELECT COUNT(*) AS n FROM trigger_contact_queue')).toBe(60);
		expect(await count('SELECT COUNT(*) AS n FROM automation_pending_triggers')).toBe(0);
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();
		expect((await drainAt(2)).enrolled).toBe(25);
		await drainAt(3);
		await drainAt(4);
		await drainAt(5);
		expect(await one<{ n: number; d: number }>('SELECT COUNT(*) AS n, COUNT(DISTINCT contact_id) AS d FROM automation_enrollments WHERE automation_id = ?', aid)).toEqual({ n: 100, d: 100 });
		const hops = await one<{ h: number }>('SELECT MAX(chain_hops) AS h FROM automation_enrollments WHERE automation_id = ?', aid);
		expect(hops.h ?? 0).toBe(0);
	});

	it('the drain shares its per-tick bound fairly', () => {
		expect([...fairShares(new Map([[1, 5000], [2, 10], [3, 3000]]), 2000)].sort((a, b) => a[0] - b[0])).toEqual([
			[1, 995],
			[2, 10],
			[3, 995]
		]);
		expect(FIELD_DRAIN_PER_TICK).toBe(2000);
	});
});

describe('Resetting a trigger clears what it held while paused (#808)', () => {
	it('the pending starts of a trigger whose type changes are deleted with the rest', async () => {
		const { aid, tid } = await live({ type: 'contact_added' } as TriggerSpec, '2030-01-01 00:00:00');
		await db.prepare("UPDATE automations SET status = 'paused' WHERE id = ?").bind(aid).run();
		await contact('held@ourco.example', '2030-01-02 00:00:00');
		await runPolledContactTriggers(db, new Date('2030-01-03T00:00:00Z'), TZ);
		expect(await count('SELECT COUNT(*) AS n FROM automation_pending_triggers WHERE trigger_id = ?', tid)).toBe(1);
		await updateTrigger(db, aid, { trigger_id: tid, trigger: { type: 'date_arrives', field: 'renewal' } as TriggerSpec }, actor);
		expect(await count('SELECT COUNT(*) AS n FROM automation_pending_triggers WHERE trigger_id = ?', tid)).toBe(0);
	});
});

describe('A reply redelivered while the first request still runs (#808)', () => {
	async function inbound(payload: Record<string, unknown>) {
		const url = new URL('https://app.test/api/inbound?key=k');
		const res = await inboundPOST({ url, request: new Request(url, { method: 'POST', body: JSON.stringify(payload) }), platform: { env: { DB: db, INBOUND_KEY: 'k', POSTMARK_FROM: 'me@ourco.example' } } } as any);
		return JSON.parse(await res.text());
	}
	const payload = { MessageID: 'in-lease', FromFull: { Email: 'ann@lease.example' }, Subject: 'Re: hi', TextBody: 'Yes', Headers: [] };
	it('a live lease: the redelivery does nothing; an expired lease is taken over', async () => {
		const { aid } = await live({ type: 'replied' } as TriggerSpec, '2030-01-01 00:00:00');
		const ann = (await one<{ id: number }>("INSERT INTO contacts (email, subscribed) VALUES ('ann@lease.example', 1) RETURNING id")).id;
		// The first request stored the row and is still working (its lease runs for two minutes).
		await db
			.prepare("INSERT INTO replies (contact_id, from_email, subject, inbound_message_id, auto_reply, processing_until) VALUES (?, 'ann@lease.example', 'Re: hi', 'in-lease', 0, datetime('now', '+2 minutes'))")
			.bind(ann)
			.run();
		expect(await inbound(payload)).toMatchObject({ in_progress: true });
		expect(await passes(aid, ann)).toBe(0);
		// The first request died: its lease ran out.
		await db.prepare("UPDATE replies SET processing_until = datetime('now', '-1 minutes') WHERE inbound_message_id = 'in-lease'").run();
		const took = await inbound(payload);
		expect(took.in_progress).toBeUndefined();
		expect(await passes(aid, ann)).toBe(1);
		const row = await one<{ triggers_done_at: string | null; processing_until: string | null }>("SELECT triggers_done_at, processing_until FROM replies WHERE inbound_message_id = 'in-lease'");
		expect(row.triggers_done_at).toBeTruthy();
		expect(row.processing_until).toBeNull();
		expect(await inbound(payload)).toMatchObject({ duplicate: true });
	});
});
