import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';

// #887: automations: no second copy, no lost contacts, no late steps. One test per fault (each
// fails on the code before #887), plus two ticks at once for the email claim and the queue.
// Nothing is really sent: the Postmark client is mocked.
const spies = vi.hoisted(() => ({ sendBatch: vi.fn() }));
vi.mock('../src/lib/server/postmark', () => ({ sendBatch: spies.sendBatch, suppress: vi.fn() }));

import { DUE_POLLS_SQL, DUE_STEPS_SQL, enroll, pruneStepRuns, tick, POLL_SHARE } from '../src/lib/server/automations';
import { countQueries, TICK_QUERY_BUDGET } from '../src/lib/server/query-budget';
import { RESEND_NO_ID_ERROR, resendProvider } from '../src/lib/server/mail/resend';
import { toMailResult } from '../src/lib/server/mail/provider';
import { deleteStep, restoreStepSnapshot, stepSnapshot } from '../src/lib/server/automation-write';
import { processEnrollQueue } from '../src/lib/server/automation-enroll';
import { goalHit } from '../src/lib/server/automation-flow';
import { deleteStage, moveCard } from '../src/lib/server/pipeline';
import { fireEngagementTriggers } from '../src/lib/server/engagement-trigger';
import { fireSiteVisitTriggers } from '../src/lib/server/site-trigger';
import { claimEmailVisit, EMAIL_MAYBE_SENT, EMAIL_SEND_UNFINISHED, outcomeUnknown } from '../src/lib/server/automation-send-claim';
import { EMAIL_MAYBE_SENT_MOVED, EMAIL_NOT_STARTED } from '../src/lib/server/email-outcome';
import { passesWithTimeline, PROVIDER_REFUSED } from '../src/lib/server/pass-timeline-api';
import { cancelEnrollment } from '../src/lib/server/automation-flow';
import { automationLag, lagText, LAG_WARN_MINUTES } from '../src/lib/server/automation-lag';
import { actions } from '../src/routes/automations/[id]/+page.server';

const db = (env as any).DB as D1Database;
const cfg = { token: 'x', secret: 's', baseUrl: 'https://app.test', stream: 'broadcast' };
const user = { kind: 'user' as const, id: null };
const QUEUE_KEY = 'automation_enroll_queue';
const HUMAN = { UserAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/120', Client: { Name: 'Chrome' } };

const ok = async (_t: string, msgs: unknown[]) => msgs.map((_, i) => ({ ErrorCode: 0, Message: 'OK', MessageID: `m-${i}-${msgs.length}` }));

beforeEach(async () => {
	vi.clearAllMocks();
	spies.sendBatch.mockImplementation(ok);
	// Child rows first (foreign keys), contacts last.
	await db.batch([
		db.prepare('DELETE FROM trigger_engagement_fires'),
		db.prepare('DELETE FROM trigger_site_fires'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM automation_step_runs'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automation_status_history'),
		db.prepare('DELETE FROM automation_labels'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM pipeline_history'),
		db.prepare('DELETE FROM pipeline_cards'),
		db.prepare("DELETE FROM pipeline_stages WHERE name LIKE 'T887 %'"),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts'),
		db.prepare('DELETE FROM app_state WHERE key = ?').bind(QUEUE_KEY)
	]);
});

async function automation(o: { status?: string; reentry?: string; name?: string } = {}): Promise<number> {
	return (await db
		.prepare('INSERT INTO automations (name, status, reentry, trigger_type) VALUES (?, ?, ?, ?) RETURNING id')
		.bind(o.name ?? 'Flow', o.status ?? 'active', o.reentry ?? 'once', 'manual')
		.first<{ id: number }>())!.id;
}

async function trigger(aid: number, type: string, cols: Record<string, string | number | null> = {}): Promise<number> {
	const all: Record<string, string | number | null> = { automation_id: aid, position: 0, trigger_type: type, ...cols };
	const keys = Object.keys(all);
	return (await db
		.prepare(`INSERT INTO automation_triggers (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')}) RETURNING id`)
		.bind(...keys.map((k) => all[k]))
		.first<{ id: number }>())!.id;
}

async function step(aid: number, position: number, type: string, o: Record<string, string | number | null> = {}): Promise<number> {
	const cols: Record<string, string | number | null> = {
		automation_id: aid,
		position,
		type,
		delay_before_seconds: 0,
		subject: type === 'email' ? 'Hello' : '',
		body_md: type === 'email' ? 'Body' : '',
		from_email: type === 'email' ? 'alan@ourco.example' : '',
		...o
	};
	const keys = Object.keys(cols);
	return (await db
		.prepare(`INSERT INTO automation_steps (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')}) RETURNING id`)
		.bind(...keys.map((k) => cols[k]))
		.first<{ id: number }>())!.id;
}

async function contact(email: string): Promise<number> {
	return (await db.prepare('INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id').bind(email).first<{ id: number }>())!.id;
}

/** An active pass at `stepId`, due now (or as `due` says). */
async function passAt(aid: number, cid: number, stepId: number, due = "datetime('now', '-1 seconds')", waitStarted: string | null = null): Promise<number> {
	return (await db
		.prepare(
			`INSERT INTO automation_enrollments (automation_id, contact_id, current_step_id, status, next_run_at, enrolled_at, wait_started_at)
			 VALUES (?, ?, ?, 'active', ${due}, datetime('now', '-1 days'), ?) RETURNING id`
		)
		.bind(aid, cid, stepId, waitStarted)
		.first<{ id: number }>())!.id;
}

const pass = (id: number) =>
	db
		.prepare(`SELECT status, current_step_id, last_error, attempts, next_run_at > datetime('now', '+1 days') AS later FROM automation_enrollments WHERE id = ?`)
		.bind(id)
		.first<{ status: string; current_step_id: number | null; last_error: string | null; attempts: number; later: number }>();

const makeDue = (id: number) => db.prepare("UPDATE automation_enrollments SET next_run_at = datetime('now', '-1 seconds') WHERE id = ? AND status = 'active'").bind(id).run();
const sends = () => spies.sendBatch.mock.calls.length;

/** The real DB, but `on` runs once, right before the first run / first / all of a statement whose
 *  SQL matches `match` (it may throw, to make that statement fail). */
function hooked(match: RegExp, on: (target: D1Database) => Promise<void> | void, when: 'before' | 'after' = 'before'): D1Database {
	let fired = false;
	const wrap = (s: D1PreparedStatement): D1PreparedStatement =>
		new Proxy(s, {
			get(t, p) {
				if (p === 'bind') return (...a: unknown[]) => wrap(t.bind(...a));
				if (p === 'run' || p === 'first' || p === 'all') {
					return async (...a: unknown[]) => {
						if (fired) return (t as any)[p](...a);
						fired = true;
						if (when === 'before') await on(db);
						const r = await (t as any)[p](...a);
						if (when === 'after') await on(db);
						return r;
					};
				}
				const v = (t as any)[p];
				return typeof v === 'function' ? v.bind(t) : v;
			}
		});
	return new Proxy(db, {
		get(target, prop) {
			if (prop === 'prepare') {
				return (sql: string) => {
					const stmt = target.prepare(sql);
					return fired || !match.test(sql) ? stmt : wrap(stmt);
				};
			}
			const v = (target as any)[prop];
			return typeof v === 'function' ? v.bind(target) : v;
		}
	});
}

function formEvent(aid: number, fields: Record<string, string>) {
	const fd = new FormData();
	for (const [k, v] of Object.entries(fields)) fd.append(k, v);
	return {
		platform: { env: { ...(env as any), POSTMARK_FROM: 'alan@ourco.example' } },
		params: { id: String(aid) },
		locals: {},
		request: new Request('https://app.test/automations/x', { method: 'POST', body: fd })
	} as any;
}

describe('an email step is never sent twice when the outcome is unknown', () => {
	it('a timeout stops the pass with a reason and is never sent again', async () => {
		spies.sendBatch.mockImplementation(async (_t: string, msgs: unknown[]) => msgs.map(() => ({ ErrorCode: -1, Message: 'Postmark request timed out', Transport: true })));
		const A = await automation();
		const s = await step(A, 0, 'email');
		const e = await passAt(A, await contact('slow@ourco.example'), s);
		await tick(db, cfg);
		expect(await pass(e)).toMatchObject({ status: 'failed', last_error: EMAIL_MAYBE_SENT });
		spies.sendBatch.mockImplementation(ok);
		await makeDue(e);
		await tick(db, cfg);
		expect(sends()).toBe(1);
	});

	it('the provider took it but saving that failed: stopped, never sent again', async () => {
		let armed = false;
		let thrown = false;
		spies.sendBatch.mockImplementation(async (t: string, msgs: unknown[]) => {
			armed = true;
			return ok(t, msgs);
		});
		const failingWrite = new Proxy(db, {
			get(target, prop) {
				if (prop === 'batch') {
					return async (stmts: D1PreparedStatement[]) => {
						if (armed && !thrown) {
							thrown = true;
							throw new Error('D1 write failed');
						}
						return target.batch(stmts);
					};
				}
				const v = (target as any)[prop];
				return typeof v === 'function' ? v.bind(target) : v;
			}
		});
		const A = await automation();
		const s = await step(A, 0, 'email');
		const e = await passAt(A, await contact('lost-row@ourco.example'), s);
		await tick(failingWrite, cfg);
		expect(thrown).toBe(true);
		expect(await pass(e)).toMatchObject({ status: 'failed', last_error: EMAIL_MAYBE_SENT });
		await makeDue(e);
		await tick(db, cfg);
		expect(sends()).toBe(1);
	});

	it('an earlier try left its claim unfinished: stopped, nothing sent', async () => {
		const A = await automation();
		const s = await step(A, 0, 'email');
		const e = await passAt(A, await contact('crashed@ourco.example'), s);
		await db
			.prepare("INSERT INTO automation_step_runs (enrollment_id, step_id, visit, automation_id, kind, done) VALUES (?, ?, 0, ?, 'email', 0)")
			.bind(e, s, A)
			.run();
		await tick(db, cfg);
		expect(sends()).toBe(0);
		expect(await pass(e)).toMatchObject({ status: 'failed', last_error: EMAIL_SEND_UNFINISHED });
	});

	it('a clear refusal still retries, and two ticks at once send one email', async () => {
		spies.sendBatch.mockImplementation(async (_t: string, msgs: unknown[]) => msgs.map(() => ({ ErrorCode: 1000, Message: 'Try later' })));
		const A = await automation();
		const s = await step(A, 0, 'email');
		const e = await passAt(A, await contact('refused@ourco.example'), s);
		await tick(db, cfg);
		expect(await pass(e)).toMatchObject({ status: 'active', attempts: 1 });
		spies.sendBatch.mockImplementation(async (t: string, msgs: unknown[]) => {
			await new Promise((r) => setTimeout(r, 20));
			return ok(t, msgs);
		});
		await makeDue(e);
		await Promise.all([tick(db, cfg), tick(db, cfg)]);
		expect(sends()).toBe(2); // the refused try + one real send
		expect((await pass(e))!.status).toBe('completed');
	});
});

describe('what counts as sent, not sent and unknown', () => {
	const answer = (r: Record<string, unknown>) => spies.sendBatch.mockImplementation(async (_t: string, msgs: unknown[]) => msgs.map(() => r));
	async function one(email: string) {
		const A = await automation();
		const s = await step(A, 0, 'email');
		return { A, s, e: await passAt(A, await contact(email), s) };
	}
	const claims = async () => (await db.prepare('SELECT done FROM automation_step_runs').all<{ done: number }>()).results.map((r) => r.done);

	it('reads each kind of answer', () => {
		for (const code of [500, 502, 503, 599]) expect(outcomeUnknown({ ErrorCode: code, Message: 'x' })).toBe(true);
		expect(outcomeUnknown({ ErrorCode: -1, Message: RESEND_NO_ID_ERROR })).toBe(true);
		expect(outcomeUnknown({ ErrorCode: 401, Message: 'x', MaybeSent: true })).toBe(true);
		expect(outcomeUnknown(null)).toBe(true);
		for (const code of [401, 405, 422, 429, 300, 406, 1000]) expect(outcomeUnknown({ ErrorCode: code, Message: 'x' })).toBe(false);
		expect(outcomeUnknown({ ErrorCode: -1, Message: 'Postmark request failed: Too many subrequests.', Transport: true })).toBe(false);
	});

	it('a server error stops the pass; a rate limit retries', async () => {
		answer({ ErrorCode: 503, Message: 'Postmark error 503' });
		const a = await one('five@ourco.example');
		await tick(db, cfg);
		expect(await pass(a.e)).toMatchObject({ status: 'failed', last_error: EMAIL_MAYBE_SENT });
		answer({ ErrorCode: 429, Message: 'Slow down' });
		const b = await one('four@ourco.example');
		await tick(db, cfg);
		expect(await pass(b.e)).toMatchObject({ status: 'active', attempts: 1 });
		expect(await claims()).toEqual([2]);
	});

	it('Resend: a 5xx or a dropped try, then a refusal of the retry, is still unknown; a plain refusal is not', async () => {
		const resend = (answers: (Response | Error)[]) =>
			resendProvider({
				apiKey: 'k',
				broadcast: 'broadcast',
				transactional: 'outbound',
				sleep: async () => {},
				fetch: (async () => {
					const r = answers.shift()!;
					if (r instanceof Error) throw r;
					return r;
				}) as unknown as typeof fetch
			});
		const res = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
		const msg = { from: 'a@ourco.example', to: 'b@ourco.example', subject: 's', html: 'h', text: 't', stream: 'broadcast' as const };
		const ask = async (answers: (Response | Error)[]) => outcomeUnknown(toMailResult((await resend(answers).sendBatch([msg]))[0]));
		const denied = () => res(403, { name: 'invalid_api_key', message: 'no' });
		const slow = () => res(429, { name: 'rate_limit_exceeded', message: 'slow' });
		expect(await ask([res(500, {}), denied()])).toBe(true);
		expect(await ask([new Error('Network connection lost.'), denied()])).toBe(true);
		expect(await ask([res(500, {}), slow(), slow()])).toBe(true);
		expect(await ask([res(200, { data: [{}] })])).toBe(true);
		expect(await ask([denied()])).toBe(false);
		expect(await ask([slow(), slow(), slow()])).toBe(false);
		expect(await ask([new Error('Too many subrequests.'), new Error('Too many subrequests.'), new Error('Too many subrequests.')])).toBe(false);
	});

	it('two claims of the same visit at once: one wins', async () => {
		const { A, s, e } = await one('race@ourco.example');
		const p = { enrollmentId: e, stepId: s, visit: 0, automationId: A, at: '2026-12-24 12:00:00' };
		const got = await Promise.all([claimEmailVisit(db, p), claimEmailVisit(db, p)]);
		expect(got.sort()).toEqual(['claimed', 'unfinished']);
		expect(await claimEmailVisit(db, { ...p, stepId: s + 1000 })).toBe('gone');
	});

	it('a claim taken between the read and the call: the provider is not called', async () => {
		const { A, s, e } = await one('taken@ourco.example');
		const raced = hooked(/INSERT OR IGNORE INTO automation_step_runs/, async (real) => {
			await real.prepare("INSERT INTO automation_step_runs (enrollment_id, step_id, visit, automation_id, kind, done) VALUES (?, ?, 0, ?, 'email', 0)").bind(e, s, A).run();
		});
		await tick(raced, cfg);
		expect(sends()).toBe(0);
		expect(await pass(e)).toMatchObject({ status: 'failed', last_error: EMAIL_SEND_UNFINISHED });
		expect(await db.prepare('SELECT 1 FROM recipients').first()).toBeNull();
	});

	it('an error before the call leaves no claim and retries; so does a claim that could not be written', async () => {
		for (const at of [/FROM tracking_sites/, /AS campaign_id, topic_list_id FROM automations/, /INSERT OR IGNORE INTO automation_step_runs/]) {
			spies.sendBatch.mockClear();
			const { e } = await one(`before${String(at).length}@ourco.example`);
			const broken = hooked(at, () => {
				throw new Error('D1 read failed');
			});
			await tick(broken, cfg);
			const p = await pass(e);
			// (The link lookup is best-effort in the send path: that one still sends.)
			if (String(at).includes('tracking_sites')) {
				expect(p!.status).toBe('completed');
				continue;
			}
			expect(p).toMatchObject({ status: 'active', attempts: 1 });
			if (String(at).includes('automation_step_runs')) expect(p!.last_error).toBe(EMAIL_NOT_STARTED); // the provider is not blamed
			expect(sends()).toBe(0);
			await makeDue(e);
			await tick(db, cfg);
			expect(sends()).toBe(1);
			expect((await pass(e))!.status).toBe('completed');
		}
	});

	it('the send path threw before the call: no claim, retried', async () => {
		const { e } = await one('thrown@ourco.example');
		// A secret that can't be used makes the unsubscribe link (built before the call) throw.
		await tick(db, { ...cfg, secret: { toString: () => { throw new Error('bad secret'); } } as unknown as string });
		expect(sends()).toBe(0);
		expect(await claims()).toEqual([]);
		expect(await pass(e)).toMatchObject({ status: 'active', attempts: 1 });
		await makeDue(e);
		await tick(db, cfg);
		expect(sends()).toBe(1);
	});

	/** The real DB; the first batch after the provider call throws, before or after it is written. */
	function saveFails(written: boolean): D1Database {
		let thrown = false;
		return new Proxy(db, {
			get(target, prop) {
				if (prop === 'batch') {
					return async (stmts: D1PreparedStatement[]) => {
						if (!sends() || thrown) return target.batch(stmts);
						thrown = true;
						if (written) await target.batch(stmts);
						throw new Error('D1 write failed');
					};
				}
				const v = (target as any)[prop];
				return typeof v === 'function' ? v.bind(target) : v;
			}
		});
	}

	it('it threw after the accepted row was saved: carries on as sent, once', async () => {
		const { e } = await one('saved@ourco.example');
		const r = await tick(saveFails(true), cfg);
		expect(r.sent).toBe(1);
		expect((await pass(e))!.status).toBe('completed');
		expect(await claims()).toEqual([1]);
		expect(await db.prepare('SELECT recipient_count AS n FROM campaigns').first()).toEqual({ n: 1 });
	});

	it('a refused address whose result could not be saved is a refusal, not "may have been sent"', async () => {
		answer({ ErrorCode: 406, Message: 'Inactive recipient' });
		const { e } = await one('inactive@ourco.example');
		await tick(saveFails(false), cfg);
		expect(await pass(e)).toMatchObject({ status: 'failed', last_error: 'Inactive recipient' });
		expect(await claims()).toEqual([]);
	});

	it('a refused address fails at once, with the claim given back', async () => {
		answer({ ErrorCode: 300, Message: 'Invalid email' });
		const { e } = await one('bad@ourco.example');
		await tick(db, cfg);
		expect(await pass(e)).toMatchObject({ status: 'failed', last_error: 'Invalid email' });
		expect(await claims()).toEqual([]);
	});

	it('an outage stops one pass; the other emails of the tick wait, untouched', async () => {
		answer({ ErrorCode: -1, Message: 'Postmark request failed: timed out', Transport: true });
		const A = await automation();
		const s = await step(A, 0, 'email');
		const es: number[] = [];
		for (let i = 0; i < 5; i++) es.push(await passAt(A, await contact(`out${i}@ourco.example`), s, `datetime('now', '-${60 - i} minutes')`));
		const dues = async () => (await db.prepare('SELECT id, next_run_at FROM automation_enrollments ORDER BY id').all<{ id: number; next_run_at: string | null }>()).results;
		const before = await dues();
		const r = await tick(db, cfg);
		// They keep their place, so they still show as late.
		expect((await dues()).slice(1)).toEqual(before.slice(1));
		expect((await automationLag(db)).late).toBe(4);
		expect(sends()).toBe(1);
		expect(r).toMatchObject({ failed: 1, held: 4 });
		const after = await Promise.all(es.map(pass));
		expect(after.filter((p) => p!.status === 'active' && p!.attempts === 0)).toHaveLength(4);
		spies.sendBatch.mockImplementation(ok);
		await tick(db, cfg);
		expect(sends()).toBe(5);
		expect((await Promise.all(es.map(pass))).filter((p) => p!.status === 'completed')).toHaveLength(4);
	});

	it('one bad step holds only its own emails; a second one holds every email, and other steps go on', async () => {
		const A = await automation();
		const steps = [await step(A, 0, 'email', { subject: 'S0' }), await step(A, 1, 'email', { subject: 'S1' }), await step(A, 2, 'email', { subject: 'S2' })];
		const tag = await step(A, 3, 'tag', { tag_action: 'add', tag_name: 'on' });
		const bad = (subjects: string[]) =>
			spies.sendBatch.mockImplementation(async (t: string, msgs: { Subject: string }[]) =>
				subjects.includes(msgs[0].Subject) ? [{ ErrorCode: -1, Message: 'timed out', Transport: true }] : ok(t, msgs)
			);
		const at = async (name: string, s: number, ago: number) => passAt(A, await contact(`${name}@ourco.example`), s, `datetime('now', '-${ago} seconds')`);
		bad(['S0']);
		const a1 = await at('a1', steps[0], 60);
		const a2 = await at('a2', steps[0], 50);
		const b1 = await at('b1', steps[1], 40);
		await tick(db, cfg);
		expect((await pass(a1))!.status).toBe('failed');
		expect(await pass(a2)).toMatchObject({ status: 'active', current_step_id: steps[0] });
		expect((await pass(b1))!.current_step_id).toBe(steps[2]); // the other step's email went out

		await db.prepare("UPDATE automation_enrollments SET status = 'cancelled', next_run_at = NULL").run();
		spies.sendBatch.mockClear();
		bad(['S0', 'S1']);
		const c = [await at('c0', steps[0], 60), await at('c1', steps[1], 50), await at('c2', steps[2], 40), await at('c3', tag, 30)];
		await tick(db, cfg, { batchSize: 3 }); // c3 is past the batch: it takes the slot c2 freed
		expect(sends()).toBe(2);
		expect((await Promise.all(c.map(pass))).map((p) => p!.status)).toEqual(['failed', 'failed', 'active', 'completed']);
	});

	it('several bad contacts ahead of healthy ones: one stops per heartbeat, then the rest go out', async () => {
		spies.sendBatch.mockImplementation(async (t: string, msgs: { To: string }[]) =>
			msgs[0].To.startsWith('bad') ? [{ ErrorCode: -1, Message: 'timed out', Transport: true }] : ok(t, msgs)
		);
		const A = await automation();
		const s = await step(A, 0, 'email');
		const B = await automation();
		const other = await step(B, 0, 'email');
		const bads: number[] = [];
		const good: number[] = [];
		for (let i = 0; i < 3; i++) bads.push(await passAt(A, await contact(`bad${i}@ourco.example`), s, `datetime('now', '-${90 - i} seconds')`));
		for (let i = 0; i < 2; i++) good.push(await passAt(A, await contact(`good${i}@ourco.example`), s, `datetime('now', '-${50 - i} seconds')`));
		const elsewhere = await passAt(B, await contact('elsewhere@ourco.example'), other);
		const statuses = async (ids: number[]) => (await Promise.all(ids.map(pass))).map((p) => p!.status);
		await tick(db, cfg, { batchSize: 2 });
		expect(await statuses(bads)).toEqual(['failed', 'active', 'active']);
		expect(await statuses([elsewhere])).toEqual(['completed']); // not stuck behind the held ones
		await tick(db, cfg, { batchSize: 2 });
		expect(await statuses(bads)).toEqual(['failed', 'failed', 'active']);
		await tick(db, cfg, { batchSize: 2 });
		expect(await statuses(bads)).toEqual(['failed', 'failed', 'failed']);
		await tick(db, cfg, { batchSize: 2 });
		expect(await statuses(good)).toEqual(['completed', 'completed']);
		expect(sends()).toBe(6); // each contact was tried once
	});

	it('a cancel during a send with no clear outcome leaves a line that it may have been sent', async () => {
		const { A, e } = await one('cancelled@ourco.example');
		spies.sendBatch.mockImplementation(async (_t: string, msgs: unknown[]) => {
			expect((await cancelEnrollment(db, A, e)).ok).toBe(true);
			return msgs.map(() => ({ ErrorCode: -1, Message: 'timed out', Transport: true }));
		});
		await tick(db, cfg);
		expect((await pass(e))!.status).toBe('cancelled');
		expect(await db.prepare("SELECT detail FROM automation_enrollment_events WHERE enrollment_id = ? AND kind = 'note'").bind(e).first()).toEqual({ detail: EMAIL_MAYBE_SENT_MOVED });
	});

	it('the API says it may have been sent, never that the provider refused it', async () => {
		answer({ ErrorCode: 500, Message: 'secret provider text' });
		const { e } = await one('api@ourco.example');
		await tick(db, cfg);
		const cid = (await db.prepare('SELECT contact_id AS c FROM automation_enrollments WHERE id = ?').bind(e).first<{ c: number }>())!.c;
		const [p] = (await passesWithTimeline(db, cid, null)).data;
		expect(p.last_error).toBe(EMAIL_MAYBE_SENT);
		expect(p.timeline.find((t) => t.kind === 'failed')!.text).toContain('may have been sent');
		await db.prepare('UPDATE automation_enrollments SET last_error = ? WHERE id = ?').bind(EMAIL_SEND_UNFINISHED, e).run();
		expect((await passesWithTimeline(db, cid, null)).data[0].last_error).toBe(EMAIL_SEND_UNFINISHED);
		expect(JSON.stringify(await passesWithTimeline(db, cid, null))).not.toContain(PROVIDER_REFUSED);
	});

	it('saving the answer failed and reading it back failed too: may have been sent', async () => {
		const { e } = await one('noread@ourco.example');
		const both = saveFails(false);
		const noRead = new Proxy(both, {
			get(target, prop) {
				if (prop === 'prepare')
					return (sql: string) => {
						if (/SELECT 1 AS ok FROM recipients/.test(sql)) return { bind: () => ({ first: async () => { throw new Error('D1 read failed'); } }) };
						return target.prepare(sql);
					};
				return (target as any)[prop];
			}
		});
		await tick(noRead, cfg);
		expect(sends()).toBe(1);
		expect(await pass(e)).toMatchObject({ status: 'failed', last_error: EMAIL_MAYBE_SENT });
	});

	it('an unfinished claim behind another error text counts as may have been sent, also days later', async () => {
		for (const done of [0, 2]) {
			const { A, s, e } = await one(`hidden${done}@ourco.example`);
			await db.batch([
				db.prepare("INSERT INTO automation_step_runs (enrollment_id, step_id, visit, automation_id, kind, ran_at, done) VALUES (?, ?, 0, ?, 'email', datetime('now', '-9 days'), ?)").bind(e, s, A, done),
				db.prepare("UPDATE automation_enrollments SET status = 'failed', next_run_at = NULL, last_error = 'Error: D1 write failed' WHERE id = ?").bind(e)
			]);
			await pruneStepRuns(db);
			expect(await actions.retryAllFailed(formEvent(A, {}))).toEqual({ retried: 0, stillFailed: 0, stillMaybeSent: 1 });
			expect(await actions.retryEnrollment(formEvent(A, { enrollment_id: String(e) }))).toMatchObject({ status: 409 });
			expect((await pass(e))!.status).toBe('failed');
			expect(await actions.retryEnrollment(formEvent(A, { enrollment_id: String(e), maybe_sent: '1' }))).toEqual({ ok: true });
			await db.prepare("UPDATE automation_enrollments SET status = 'cancelled' WHERE id = ?").bind(e).run();
		}
	});

	it('the runtime takes no more requests: nothing was sent, all wait for the next heartbeat', async () => {
		answer({ ErrorCode: -1, Message: 'Postmark request failed: Too many subrequests.', Transport: true });
		const { e } = await one('limit@ourco.example');
		expect(await tick(db, cfg)).toMatchObject({ held: 1, failed: 0 });
		expect(await pass(e)).toMatchObject({ status: 'active', attempts: 0 });
		expect(await claims()).toEqual([]);
		spies.sendBatch.mockImplementation(ok);
		await tick(db, cfg);
		expect((await pass(e))!.status).toBe('completed');
	});

	it('a step deleted while its email had no clear outcome: the pass goes on where the delete put it', async () => {
		const A = await automation();
		const s = await step(A, 0, 'email');
		const next = await step(A, 1, 'tag', { tag_action: 'add', tag_name: 'n' });
		const e = await passAt(A, await contact('midsend@ourco.example'), s);
		spies.sendBatch.mockImplementation(async (_t: string, msgs: unknown[]) => {
			expect((await deleteStep(db, A, { step_id: s }, user)).ok).toBe(true);
			const c = await db.prepare('SELECT claimed_until FROM automation_enrollments WHERE id = ?').bind(e).first<{ claimed_until: string | null }>();
			expect(c!.claimed_until).toBeNull();
			return msgs.map(() => ({ ErrorCode: -1, Message: 'timed out', Transport: true }));
		});
		await tick(db, cfg);
		expect(await pass(e)).toMatchObject({ status: 'active', current_step_id: next });
		expect(await db.prepare("SELECT detail FROM automation_enrollment_events WHERE enrollment_id = ? AND kind = 'note'").bind(e).first()).toEqual({ detail: EMAIL_MAYBE_SENT_MOVED });
	});

	it('Retry sends again; "Retry all failed" leaves out what may have been sent', async () => {
		answer({ ErrorCode: 500, Message: 'Postmark error 500' });
		const { A, s, e } = await one('maybe@ourco.example');
		await tick(db, cfg);
		answer({ ErrorCode: 300, Message: 'Invalid email' });
		const plain = await passAt(A, await contact('plain@ourco.example'), s);
		await tick(db, cfg);
		spies.sendBatch.mockClear();
		spies.sendBatch.mockImplementation(ok);

		expect(await actions.retryAllFailed(formEvent(A, {}))).toEqual({ retried: 1, stillFailed: 0, stillMaybeSent: 1 });
		await tick(db, cfg);
		expect(sends()).toBe(1);
		expect((await pass(plain))!.status).toBe('completed');
		expect((await pass(e))!.status).toBe('failed');

		expect(await actions.retryAllFailed(formEvent(A, { maybe_sent: '1' }))).toEqual({ retried: 1, stillFailed: 0 });
		await tick(db, cfg);
		expect(sends()).toBe(2);
		expect(await pass(e)).toMatchObject({ status: 'completed', last_error: null });
	});

	it('Retry of one pass sends again', async () => {
		answer({ ErrorCode: -1, Message: 'timed out', Transport: true });
		const { A, e } = await one('single@ourco.example');
		await tick(db, cfg);
		spies.sendBatch.mockImplementation(ok);
		expect(await actions.retryEnrollment(formEvent(A, { enrollment_id: String(e) }))).toMatchObject({ status: 409 });
		expect(await actions.retryEnrollment(formEvent(A, { enrollment_id: String(e), maybe_sent: '1' }))).toEqual({ ok: true });
		await tick(db, cfg);
		expect(sends()).toBe(2);
		expect((await pass(e))!.status).toBe('completed');
	});

	it('a go-to loop sends the email again on its second visit', async () => {
		const A = await automation();
		const s = await step(A, 0, 'email');
		const go = await step(A, 1, 'action', { action_kind: 'goto_step' });
		await db.prepare('UPDATE automation_steps SET target_step_id = ? WHERE id = ?').bind(s, go).run();
		const e = await passAt(A, await contact('loop@ourco.example'), s);
		for (let i = 0; i < 3; i++) {
			await tick(db, cfg); // email, go-to, email
			await makeDue(e);
		}
		expect(sends()).toBe(2);
		expect((await db.prepare('SELECT visit, done FROM automation_step_runs ORDER BY visit').all()).results).toEqual([
			{ visit: 0, done: 1 },
			{ visit: 1, done: 1 }
		]);
	});
});

describe('the query limit of one run', () => {
	async function many(n: number) {
		const A = await automation();
		const s = await step(A, 0, 'email');
		await step(A, 1, 'tag', { tag_action: 'add', tag_name: 'n', delay_before_seconds: 86400 });
		for (let i = 0; i < n; i++) await passAt(A, await contact(`q${i}@ourco.example`), s);
		return { A, s };
	}

	it('50 emails fit in one tick, under the limit', async () => {
		await many(50);
		const counted = countQueries(db);
		const r = await tick(counted.db, cfg);
		expect(r.sent).toBe(50);
		expect(counted.used()).toBeLessThan(TICK_QUERY_BUDGET);
	});

	it('it stops before a pass it may not finish; the rest stay due and nobody is stopped', async () => {
		const { s } = await many(6);
		const counted = countQueries(db);
		const r = await tick(counted.db, { ...cfg, queryBudget: 80 });
		expect(r.sent).toBeGreaterThan(0);
		expect(r.sent).toBeLessThan(6);
		expect(r).toMatchObject({ failed: 0, retried: 0, held: 0 });
		expect(counted.used()).toBeLessThanOrEqual(82);
		const left = await db.prepare("SELECT COUNT(*) AS n FROM automation_enrollments WHERE current_step_id = ? AND status = 'active' AND claimed_until IS NULL AND next_run_at <= datetime('now')").bind(s).first<{ n: number }>();
		expect(left!.n).toBe(6 - r.sent);
		await tick(db, cfg);
		expect(sends()).toBe(6);
	});
});

describe('deleting an email step a start names', () => {
	it('is refused and names the automation; undo re-points the start', async () => {
		const A = await automation({ name: 'Newsletter' });
		const s = await step(A, 0, 'email');
		await step(A, 1, 'tag', { tag_action: 'add', tag_name: 'done' });
		const B = await automation({ name: 'Welcome series', status: 'paused' });
		await step(B, 0, 'tag', { tag_action: 'add', tag_name: 'x' });
		const t = await trigger(B, 'email_opened', { trigger_config: JSON.stringify({ email: { step_id: s }, once_per_email: true }) });

		const r = await deleteStep(db, A, { step_id: s }, user);
		expect(r.ok).toBe(false);
		if (!r.ok) {
			expect(r.status).toBe(409);
			expect(r.error).toContain('“Welcome series”');
		}
		expect(await db.prepare('SELECT id FROM automation_steps WHERE id = ?').bind(s).first()).not.toBeNull();

		// Undo after a delete: the snapshot keeps the start, the restore points it at the new step.
		const snap = (await stepSnapshot(db, A, s))!;
		await db.prepare('DELETE FROM automation_steps WHERE id = ?').bind(s).run();
		const back = await restoreStepSnapshot(db, A, snap, user);
		expect(back.ok).toBe(true);
		const newId = back.ok ? back.data.step_id : 0;
		const cfgRow = await db.prepare('SELECT trigger_config FROM automation_triggers WHERE id = ?').bind(t).first<{ trigger_config: string }>();
		expect(JSON.parse(cfgRow!.trigger_config).email).toEqual({ step_id: newId });
	});
});

describe('deleting an email step a start only leaves out', () => {
	it('says the start leaves it out', async () => {
		const A = await automation();
		const s = await step(A, 0, 'email');
		const B = await automation({ name: 'Welcome series' });
		await trigger(B, 'email_opened', { trigger_config: JSON.stringify({ email: 'any', exclude: [{ step_id: s }] }) });
		const r = await deleteStep(db, A, { step_id: s }, user);
		expect(r).toMatchObject({ ok: false, status: 409, error: 'A start of “Welcome series” leaves this email out (“is not”). Change that start first, then delete this step.' });
	});
});

describe('starts enrolled after a pause count like live ones', () => {
	it('a start kept because the entry conditions can’t be decided records the email', async () => {
		const P = await automation({ reentry: 'multiple' });
		await step(P, 0, 'tag', { tag_action: 'add', tag_name: 'x' });
		await db.prepare('UPDATE automations SET entry_rules = ? WHERE id = ?').bind(JSON.stringify({ match: 'all', rules: [{ field: 'list', op: 'not', value: '999999' }] }), P).run();
		const t = await trigger(P, 'email_opened');
		await enroll(db, P, [await contact('undecided@ourco.example')], { trigger: { id: t, type: 'email_opened' }, campaignId: 77 });
		expect(await db.prepare('SELECT campaign_id FROM automation_pending_triggers WHERE automation_id = ?').bind(P).first()).toEqual({ campaign_id: 77 });
	});

	it('once per email: the email that started them does not start them again', async () => {
		const P = await automation({ status: 'paused', reentry: 'multiple' });
		await step(P, 0, 'tag', { tag_action: 'add', tag_name: 'opened' });
		const t = await trigger(P, 'email_opened', { trigger_config: JSON.stringify({ email: 'any', once_per_email: true, ignore_proxy_opens: true }) });
		const c = await contact('opener@ourco.example');
		const m = (await db
			.prepare("INSERT INTO campaigns (subject, body_md, body_html, body_text, from_email, status) VALUES ('News', 'm', 'h', 't', 'f@ourco.example', 'sent') RETURNING id")
			.first<{ id: number }>())!.id;
		const open = () => fireEngagementTriggers(db, { type: 'open', campaignId: m, contactId: c, recipientId: null, detail: HUMAN });

		expect((await open()).pending).toBe(1);
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(P).run();
		const done = (await actions.enrollPending(formEvent(P, { confirm: '1' }))) as { enrolled: number };
		expect(done.enrolled).toBe(1);
		expect(await db.prepare('SELECT 1 AS ok FROM trigger_engagement_fires WHERE trigger_id = ? AND contact_id = ? AND campaign_id = ?').bind(t, c, m).first()).not.toBeNull();

		await db.prepare("UPDATE automation_enrollments SET status = 'completed', next_run_at = NULL WHERE automation_id = ?").bind(P).run();
		expect((await open()).enrolled).toBe(0);
	});

	it('visit cooldown: it starts when they are enrolled from the pending list', async () => {
		const P = await automation({ status: 'paused', reentry: 'multiple' });
		await step(P, 0, 'tag', { tag_action: 'add', tag_name: 'visited' });
		const t = await trigger(P, 'site_visit', { trigger_path_op: 'contains', trigger_path: '/pricing', trigger_cooldown_hours: 24 });
		const c = await contact('visitor@ourco.example');
		await fireSiteVisitTriggers(db, { siteId: 1, contactId: c, path: '/pricing' });
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(P).run();
		await actions.enrollPending(formEvent(P, { confirm: '1' }));
		expect(await db.prepare('SELECT 1 AS ok FROM trigger_site_fires WHERE trigger_id = ? AND contact_id = ?').bind(t, c).first()).not.toBeNull();
		await db.prepare("UPDATE automation_enrollments SET status = 'completed', next_run_at = NULL WHERE automation_id = ?").bind(P).run();
		expect((await fireSiteVisitTriggers(db, { siteId: 1, contactId: c, path: '/pricing' })).enrolled).toBe(0);
	});
});

describe('waiting contacts do not slow everyone else', () => {
	const EVENT_WAIT = JSON.stringify({ mode: 'event', event: 'replied', timeout_seconds: 30 * 86400 });
	const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');

	it('due steps, and waits whose time came, run before re-checked waits; those keep their own share', async () => {
		const A = await automation();
		const poll = await step(A, 0, 'wait', { wait_config: EVENT_WAIT });
		const delay = await step(A, 1, 'wait', { wait_config: JSON.stringify({ mode: 'delay', seconds: 86400 }) });
		const tagStep = await step(A, 2, 'tag', { tag_action: 'add', tag_name: 'due' });
		// Waiting contacts whose re-check is older than anything else due.
		const waiters: number[] = [];
		for (let i = 0; i < 12; i++) waiters.push(await passAt(A, await contact(`waiter${i}@ourco.example`), poll, "datetime('now', '-3 hours')", ago(5)));
		const finished = await passAt(A, await contact('finished@ourco.example'), delay, "datetime('now', '-2 seconds')", ago(30));
		const due = await passAt(A, await contact('due@ourco.example'), tagStep, "datetime('now', '-1 seconds')");
		const summary = await tick(db, cfg, { batchSize: 2 });
		expect((await pass(finished))!.current_step_id).toBe(tagStep); // the finished wait moved on in this tick
		expect((await pass(due))!.status).toBe('completed');
		expect(summary.processed).toBe(2 + POLL_SHARE);
		expect(summary.waiting).toBe(POLL_SHARE);
		void waiters;
	});

	it('a wait past its time limit and a skipped wait are due steps; an unreadable config breaks nothing', async () => {
		const A = await automation();
		const poll = await step(A, 0, 'wait', { wait_config: EVENT_WAIT });
		const bad = await step(A, 1, 'wait', { wait_config: '{not json' });
		await step(A, 2, 'tag', { tag_action: 'add', tag_name: 'after', delay_before_seconds: 86400 });
		const over = await passAt(A, await contact('over@ourco.example'), poll, undefined, ago(48));
		await db.prepare('UPDATE automation_enrollments SET wait_length_seconds = 3600 WHERE id = ?').bind(over).run();
		const skipped = await passAt(A, await contact('skipped@ourco.example'), poll, undefined, ago(1));
		await db.prepare("UPDATE automation_enrollments SET wait_skip_by = '@ann' WHERE id = ?").bind(skipped).run();
		const broken = await passAt(A, await contact('broken@ourco.example'), bad, undefined, ago(1));
		const waiting = await passAt(A, await contact('still@ourco.example'), poll, undefined, ago(1));
		// A date field wait always runs as due: its date may have come.
		const dated = await step(A, 3, 'wait', { wait_config: JSON.stringify({ mode: 'field_date', field: 'renewal', offset_days: 0, time: '09:00', if_passed: 'continue' }) });
		const date = await passAt(A, await contact('date@ourco.example'), dated, undefined, ago(1));
		const ids = async (sql: string) => (await db.prepare(sql).bind(ago(0), 50).all<{ id: number }>()).results.map((r) => r.id).sort((x, y) => x - y);
		expect(await ids(DUE_STEPS_SQL)).toEqual([over, skipped, broken, date].sort((x, y) => x - y));
		expect(await ids(DUE_POLLS_SQL)).toEqual([waiting]);
	});

	it('both reads stay on the due index', async () => {
		for (const sql of [DUE_STEPS_SQL, DUE_POLLS_SQL]) {
			const plan = (await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(ago(0), 50).all<{ detail: string }>()).results.map((r) => r.detail);
			expect(plan.join('\n')).toMatch(/SEARCH e USING INDEX idx_enrollments_due \(status=\? AND next_run_at/);
			expect(plan.join('\n')).not.toMatch(/SCAN (e|s)\b|TEMP B-TREE/);
		}
	});

	it('no lag notice right after a resume', async () => {
		const NOW = new Date('2026-12-24T12:00:00Z');
		const A = await automation();
		const s = await step(A, 0, 'tag', { tag_action: 'add', tag_name: 'x' });
		await passAt(A, await contact('resumed@ourco.example'), s, "'2026-12-20 10:00:00'");
		const resumed = (at: string) => db.prepare("INSERT INTO automation_status_history (automation_id, from_status, to_status, at) VALUES (?, 'paused', 'active', ?)").bind(A, at).run();
		await resumed('2026-12-24 11:55:00');
		expect((await automationLag(db, NOW)).late).toBe(0);
		expect(await automationLag(db, new Date('2026-12-24T12:15:00Z'))).toEqual({ late: 1, oldestMinutes: 20 });
	});

	it('the Dashboard warns when the oldest due step is over 15 minutes late (paused ones left out)', async () => {
		const NOW = new Date('2026-12-24T12:00:00Z');
		const A = await automation();
		const P = await automation({ status: 'paused' });
		const sa = await step(A, 0, 'tag', { tag_action: 'add', tag_name: 'x' });
		const sp = await step(P, 0, 'tag', { tag_action: 'add', tag_name: 'x' });
		await passAt(A, await contact('late@ourco.example'), sa, "'2026-12-24 11:38:00'");
		await passAt(A, await contact('ontime@ourco.example'), sa, "'2026-12-24 11:55:00'");
		await passAt(P, await contact('paused@ourco.example'), sp, "'2026-12-24 10:00:00'");
		const lag = await automationLag(db, NOW);
		expect(lag).toEqual({ late: 1, oldestMinutes: 22 });
		expect(lag.oldestMinutes! > LAG_WARN_MINUTES).toBe(true);
		expect(lagText(lag)).toBe('1 automation step is running late. The oldest was due 22 minutes ago.');
	});
});

describe('a queued bulk enroll is not lost', () => {
	async function listOf(n: number, prefix: string): Promise<number> {
		const l = (await db.prepare("INSERT INTO lists (name, kind) VALUES (?, 'list') RETURNING id").bind(`${prefix} list`).first<{ id: number }>())!.id;
		for (let i = 0; i < n; i++) {
			const c = await contact(`${prefix}${i}@ourco.example`);
			await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(l, c).run();
		}
		return l;
	}

	it('a job added while another drains is kept', async () => {
		const A = await automation();
		await step(A, 0, 'tag', { tag_action: 'add', tag_name: 'a' });
		const B = await automation();
		await step(B, 0, 'tag', { tag_action: 'add', tag_name: 'b' });
		const L = await listOf(3, 'q');
		const j1 = { automation_id: A, list_id: L, after_id: 0 };
		const j2 = { automation_id: B, list_id: L, after_id: 0 };
		await db.prepare('INSERT INTO app_state (key, value) VALUES (?, ?)').bind(QUEUE_KEY, JSON.stringify([j1])).run();
		// While the drain works, another enroll queues its rest.
		const meanwhile = hooked(/SELECT name, status, reentry FROM automations/, async (real) => {
			await real.prepare('UPDATE app_state SET value = ? WHERE key = ?').bind(JSON.stringify([j1, j2]), QUEUE_KEY).run();
		});
		const r = await processEnrollQueue(meanwhile);
		expect(r).toMatchObject({ jobs: 1, enrolled: 3, remaining: 0 });
		const left = await db.prepare('SELECT value FROM app_state WHERE key = ?').bind(QUEUE_KEY).first<{ value: string }>();
		expect(JSON.parse(left!.value)).toEqual([j2]);
	});

	it('two drains at once enroll everyone once and leave nothing behind', async () => {
		const A = await automation();
		await step(A, 0, 'tag', { tag_action: 'add', tag_name: 'a' });
		const L = await listOf(4, 'twice');
		await db.prepare('INSERT INTO app_state (key, value) VALUES (?, ?)').bind(QUEUE_KEY, JSON.stringify([{ automation_id: A, list_id: L, after_id: 0 }])).run();
		await Promise.all([processEnrollQueue(db), processEnrollQueue(db)]);
		const n = await db.prepare('SELECT COUNT(*) AS n, COUNT(DISTINCT contact_id) AS d FROM automation_enrollments WHERE automation_id = ?').bind(A).first<{ n: number; d: number }>();
		expect(n).toEqual({ n: 4, d: 4 });
		expect(await db.prepare('SELECT value FROM app_state WHERE key = ?').bind(QUEUE_KEY).first()).toBeNull();
	});
});

describe('deleting a pipeline stage does not meet a stage goal', () => {
	it('the delete and the rewritten moves do not count; a real move does', async () => {
		const stage = async (name: string) =>
			(await db.prepare("INSERT INTO pipeline_stages (name, color, position, kind) VALUES (?, 'viz-1', 90, 'open') RETURNING id").bind(name).first<{ id: number }>())!.id;
		const X = await stage('T887 Old');
		const Y = await stage('T887 New');
		const lead = await stage('T887 Lead');
		const c = await contact('deal@ourco.example');
		await db.prepare("INSERT INTO pipeline_cards (contact_id, stage_id, entered_stage_at) VALUES (?, ?, datetime('now'))").bind(c, X).run();
		// A real move into X after the pass began.
		await db.prepare("INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind) VALUES (?, ?, ?, 'user')").bind(c, lead, X).run();
		const pass = { contact_id: c, enrolled_at: '2000-01-01 00:00:00' };
		const goal = [{ kind: 'stage' as const, stage_id: Y }];

		const del = await deleteStage(db, X, Y);
		expect(del.ok).toBe(true);
		expect(await goalHit(db, goal, pass)).toBeNull();

		await db.prepare("INSERT INTO pipeline_history (contact_id, from_stage_id, to_stage_id, actor_kind) VALUES (?, ?, ?, 'user')").bind(c, lead, Y).run();
		expect(await goalHit(db, goal, pass)).toBe('stage');
	});

	it('a real move out of a stage deleted later still counts', async () => {
		const stage = async (name: string) =>
			(await db.prepare("INSERT INTO pipeline_stages (name, color, position, kind) VALUES (?, 'viz-1', 90, 'open') RETURNING id").bind(name).first<{ id: number }>())!.id;
		const X = await stage('T887 From');
		const Y = await stage('T887 Goal');
		const c = await contact('moved@ourco.example');
		await db.prepare("INSERT INTO pipeline_cards (contact_id, stage_id, entered_stage_at) VALUES (?, ?, datetime('now'))").bind(c, X).run();
		expect((await moveCard(db, c, Y, { kind: 'user', id: null })).ok).toBe(true);
		expect((await deleteStage(db, X, Y)).ok).toBe(true);
		expect(await goalHit(db, [{ kind: 'stage', stage_id: Y }], { contact_id: c, enrolled_at: '2000-01-01 00:00:00' })).toBe('stage');
	});
});

describe('deleting a step while a contact is at it', () => {
	it('the engine leaves them where the delete put them', async () => {
		const A = await automation();
		const first = await step(A, 0, 'tag', { tag_action: 'add', tag_name: 'one' });
		const second = await step(A, 1, 'tag', { tag_action: 'add', tag_name: 'two' });
		await step(A, 2, 'tag', { tag_action: 'add', tag_name: 'three' });
		const e = await passAt(A, await contact('mid@ourco.example'), first);
		// The builder deletes the step right after the engine loaded it.
		const mid = hooked(
			/FROM automation_steps WHERE id = \? AND automation_id = \?/,
			async (real) => {
				const r = await deleteStep(real, A, { step_id: first }, user);
				expect(r.ok).toBe(true);
			},
			'after'
		);
		await tick(mid, cfg);
		expect(await pass(e)).toMatchObject({ status: 'active', current_step_id: second });
	});
});

describe('an error just after a jump', () => {
	it('keeps the wait of the step they jumped to', async () => {
		const A = await automation();
		const go = await step(A, 0, 'action', { action_kind: 'goto_step' });
		await step(A, 1, 'tag', { tag_action: 'add', tag_name: 'skipped' });
		const target = await step(A, 2, 'tag', { tag_action: 'add', tag_name: 'later', delay_before_seconds: 3 * 86400 });
		await db.prepare('UPDATE automation_steps SET target_step_id = ? WHERE id = ?').bind(target, go).run();
		const e = await passAt(A, await contact('jumper@ourco.example'), go);
		const broken = hooked(/INSERT INTO automation_branch_hits/, () => {
			throw new Error('D1 write failed');
		});
		await tick(broken, cfg);
		expect(await pass(e)).toMatchObject({ status: 'active', current_step_id: target, attempts: 0, later: 1 });
	});
});
