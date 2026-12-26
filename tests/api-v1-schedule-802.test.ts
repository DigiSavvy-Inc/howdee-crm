import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';

// #802: schedule / unschedule a campaign and cancel an enrollment over /api/v1. Every send entry
// point is mocked so we can prove none is ever called. One fixed clock (Date only is faked).
const spies = vi.hoisted(() => ({ sendBatch: vi.fn(), suppress: vi.fn(), sendCampaignEmail: vi.fn(), fetch: vi.fn() }));
vi.mock('../src/lib/server/postmark', () => ({ sendBatch: spies.sendBatch, suppress: spies.suppress }));
vi.mock('../src/lib/server/send', () => ({ sendCampaignEmail: spies.sendCampaignEmail }));

import { generateApiKey, scopeProblem, type ApiScope } from '../src/lib/server/api-keys';
import { POST as createPOST, GET as listGET } from '../src/routes/api/v1/campaigns/+server';
import { GET as oneGET, PATCH, DELETE } from '../src/routes/api/v1/campaigns/[id]/+server';
import { POST as checksPOST } from '../src/routes/api/v1/campaigns/[id]/checks/+server';
import { POST as schedulePOST } from '../src/routes/api/v1/campaigns/[id]/schedule/+server';
import { POST as unschedulePOST } from '../src/routes/api/v1/campaigns/[id]/unschedule/+server';
import { POST as cancelPOST } from '../src/routes/api/v1/automations/[id]/enrollments/[enrollmentId]/cancel/+server';
import { GET as discovery } from '../src/routes/api/v1/+server';
import { parseScheduleBody, scheduleDraft, CREDENTIALS_UNREADABLE, DRAFT_CHANGED, HOLD_NOTICE } from '../src/lib/server/campaign-schedule-api';
import { readSource } from '../src/lib/server/scoring/engine';
import { unscheduleCampaign, NOT_A_DRAFT } from '../src/lib/server/campaign-drafts';
import { claimScheduledCampaign, processScheduledCampaigns } from '../src/lib/server/scheduled';
import { isMissingAuditTable, recentApiActions } from '../src/lib/server/api-audit';
import { cancelEnrollment } from '../src/lib/server/automation-flow';
import { tick } from '../src/lib/server/automations';
import { providerConfigured } from '../src/lib/server/mail/configured';
import { providerFor, resolveMailCredentials } from '../src/lib/server/mail';
import { FINISH_SETUP_SENDING } from '../src/lib/finish-setup';
import { actions as compose } from '../src/routes/compose/+page.server';

const db = (env as any).DB as D1Database;
const NOW = new Date('2030-03-04T12:00:00Z'); // a Monday
const inMinutes = (m: number) => new Date(NOW.getTime() + m * 60_000).toISOString();
// Sending is set up (a Postmark token in the env) unless a test passes NO_SENDING.
const SENDING_ENV = { ...(env as any), POSTMARK_TOKEN: 'test-token' };
const NO_SENDING = { ...(env as any), POSTMARK_TOKEN: '' };

const tokens = new Map<string, string>();
async function makeKey(scope: ApiScope, label = `key ${scope}`): Promise<string> {
	const k = await generateApiKey();
	await db
		.prepare(`INSERT INTO api_keys (label, token_hash, token_prefix, token_last4, scope) VALUES (?, ?, ?, ?, ?)`)
		.bind(label, k.tokenHash, k.prefix, k.last4, scope)
		.run();
	tokens.set(k.token, label);
	return k.token;
}

function ev(path: string, method: string, token: string | undefined, body?: unknown, params: Record<string, string> = {}, platformEnv: unknown = SENDING_ENV) {
	const headers: Record<string, string> = { 'content-type': 'application/json' };
	if (token) headers.authorization = `Bearer ${token}`;
	const url = new URL(`https://app.test${path}`);
	return {
		request: new Request(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
		platform: { env: platformEnv },
		url,
		params
	} as any;
}
const jsonOf = async (res: Response) => JSON.parse(await res.text());
const schedule = (id: number, token: string | undefined, body: unknown = { scheduled_at: inMinutes(60) }, platformEnv: unknown = SENDING_ENV) =>
	schedulePOST(ev(`/api/v1/campaigns/${id}/schedule`, 'POST', token, body, { id: String(id) }, platformEnv));
const unschedule = (id: number, token: string | undefined) =>
	unschedulePOST(ev(`/api/v1/campaigns/${id}/unschedule`, 'POST', token, undefined, { id: String(id) }));
const cancel = (automationId: number, enrollmentId: number, token: string | undefined) =>
	cancelPOST(
		ev(`/api/v1/automations/${automationId}/enrollments/${enrollmentId}/cancel`, 'POST', token, undefined, {
			id: String(automationId),
			enrollmentId: String(enrollmentId)
		})
	);
const row = (id: number) => db.prepare('SELECT status, scheduled_at, recipient_count, resend_at, resend_status FROM campaigns WHERE id = ?').bind(id).first<any>();
/** The real DB, but `hook` runs once, right before the first `batch` (the guarded write). */
function withBatchHook(hook: () => Promise<void>): D1Database {
	let fired = false;
	return new Proxy(db, {
		get(target, prop) {
			if (prop === 'batch') {
				return async (stmts: D1PreparedStatement[]) => {
					if (!fired) {
						fired = true;
						await hook();
					}
					return target.batch(stmts);
				};
			}
			const v = (target as any)[prop];
			return typeof v === 'function' ? v.bind(target) : v;
		}
	});
}
const auditRows = async () => (await db.prepare('SELECT * FROM api_audit_log ORDER BY id').all<any>()).results;

let listId: number;

/** A draft ready to schedule: an audience with one subscribed contact, an approved From. */
async function readyDraft(token: string, body = '# Hello\n\nNews for you.'): Promise<number> {
	const res = await createPOST(ev('/api/v1/campaigns', 'POST', token, { subject: 'March news', body }));
	expect(res.status).toBe(201);
	const id = (await jsonOf(res)).data.id as number;
	const p = await PATCH(ev(`/api/v1/campaigns/${id}`, 'PATCH', token, { list_id: listId, from_email: 'news@ourco.example', preheader: 'Peek' }, { id: String(id) }));
	expect(p.status).toBe(200);
	return id;
}

beforeEach(async () => {
	vi.clearAllMocks();
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	spies.fetch.mockResolvedValue(new Response('ok', { status: 200 }));
	globalThis.fetch = spies.fetch as any;
	await db.batch([
		db.prepare('DELETE FROM api_keys'),
		db.prepare('DELETE FROM api_audit_log'),
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM campaign_audiences'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts'),
		db.prepare("DELETE FROM app_state WHERE key IN ('approved_senders', 'presend_enforcement', 'presend_levels')")
	]);
	listId = (await db.prepare("INSERT INTO lists (name, kind) VALUES ('Newsletter', 'list') RETURNING id").first<{ id: number }>())!.id;
	const c = (await db.prepare("INSERT INTO contacts (email, first_name, subscribed) VALUES ('jane.doe@ourco.example', 'Jane', 1) RETURNING id").first<{ id: number }>())!.id;
	await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(listId, c).run();
});

afterEach(() => {
	vi.useRealTimers();
});

describe('scope rules (#802)', () => {
	it('scopeProblem: schedule is campaigns:schedule only; the schedule key reaches only what endpoints allow', () => {
		expect(scopeProblem('campaigns:schedule', 'campaigns:schedule')).toBeNull();
		for (const s of ['read', 'read_write', 'campaigns:draft', 'automations:draft'] as ApiScope[]) {
			expect(scopeProblem(s, 'campaigns:schedule')).toMatch(/campaigns:schedule/);
		}
		expect(scopeProblem('campaigns:schedule', 'read')).not.toBeNull();
		expect(scopeProblem('campaigns:schedule', 'read_write')).not.toBeNull();
		expect(scopeProblem('campaigns:schedule', 'campaigns:draft')).not.toBeNull();
		expect(scopeProblem('campaigns:schedule', 'read', { also: ['campaigns:schedule'] })).toBeNull();
	});

	it('each scope against each new endpoint', async () => {
		const read = await makeKey('read');
		const rw = await makeKey('read_write');
		const draft = await makeKey('campaigns:draft');
		const auto = await makeKey('automations:draft');
		const sched = await makeKey('campaigns:schedule');
		const id = await readyDraft(rw);

		// schedule: only campaigns:schedule.
		for (const k of [read, rw, draft, auto]) expect((await schedule(id, k)).status).toBe(403);
		expect((await schedule(id, undefined)).status).toBe(401);
		expect((await row(id)).status).toBe('draft');
		expect((await schedule(id, sched)).status).toBe(200);
		expect((await row(id)).status).toBe('scheduled');

		// unschedule: campaigns:schedule or read_write.
		for (const k of [read, draft, auto]) expect((await unschedule(id, k)).status).toBe(403);
		expect((await unschedule(id, rw)).status).toBe(200);
		expect((await schedule(id, sched)).status).toBe(200);
		expect((await unschedule(id, sched)).status).toBe(200);

		// cancel enrollment: read_write only.
		for (const k of [read, draft, auto, sched]) expect((await cancel(1, 1, k)).status).toBe(403);
		expect(spies.sendCampaignEmail).not.toHaveBeenCalled();
		expect(spies.sendBatch).not.toHaveBeenCalled();
	});

	it('a campaigns:schedule key: drafts, one campaign and its checks — nothing else', async () => {
		const sched = await makeKey('campaigns:schedule');
		const id = await readyDraft(sched); // POST + PATCH
		expect((await oneGET(ev(`/api/v1/campaigns/${id}`, 'GET', sched, undefined, { id: String(id) }))).status).toBe(200);
		expect((await checksPOST(ev(`/api/v1/campaigns/${id}/checks`, 'POST', sched, { check_links: false }, { id: String(id) }))).status).toBe(200);
		expect((await listGET(ev('/api/v1/campaigns', 'GET', sched))).status).toBe(403);
		expect((await DELETE(ev(`/api/v1/campaigns/${id}`, 'DELETE', sched, undefined, { id: String(id) }))).status).toBe(403);
		// A campaigns:draft key still can't read one campaign.
		const draft = await makeKey('campaigns:draft');
		expect((await oneGET(ev(`/api/v1/campaigns/${id}`, 'GET', draft, undefined, { id: String(id) }))).status).toBe(403);
	});
});

describe('POST /api/v1/campaigns/:id/schedule', () => {
	it('schedules a draft: record back, recipient count, audit row without the token', async () => {
		const sched = await makeKey('campaigns:schedule', 'Agent scheduler');
		const id = await readyDraft(sched);
		const res = await schedule(id, sched, { scheduled_at: '2030-03-04T13:30:00+01:00' });
		expect(res.status).toBe(200);
		const d = (await jsonOf(res)).data;
		expect(d).toMatchObject({ id, status: 'scheduled', scheduled_at: '2030-03-04 12:30:00', recipient_count: 1 });
		expect(d.compose_url).toBeNull();

		expect(d.held).toBe(false);
		expect(d.notice).toBeNull();

		const audit = await recentApiActions(db);
		expect(audit).toHaveLength(1);
		expect(audit[0]).toMatchObject({ action: 'campaign.schedule', key_label: 'Agent scheduler', campaign_id: id, scheduled_at: '2030-03-04 12:30:00', at: '2030-03-04 12:00:00' });
		expect(typeof audit[0].key_id).toBe('number');
		const raw = JSON.stringify(await auditRows());
		for (const t of tokens.keys()) expect(raw).not.toContain(t);
		expect(raw).not.toContain('dk_live_');

		expect(spies.sendCampaignEmail).not.toHaveBeenCalled();
		expect(spies.sendBatch).not.toHaveBeenCalled();
	});

	it('lead time, past, horizon and body shape are 400 and change nothing', async () => {
		const sched = await makeKey('campaigns:schedule');
		const id = await readyDraft(sched);
		const bad: [unknown, RegExp][] = [
			[{ scheduled_at: inMinutes(14) }, /at least 15 minutes/],
			[{ scheduled_at: inMinutes(-5) }, /in the past/],
			[{ scheduled_at: inMinutes(91 * 24 * 60) }, /at most 90 days/],
			[{ scheduled_at: '2030-03-04T14:00:00' }, /offset/], // no zone
			[{ scheduled_at: 'tomorrow' }, /ISO 8601/],
			[{}, /ISO 8601/],
			[{ scheduled_at: inMinutes(60), send_anyway: true }, /Unknown field "send_anyway"/],
			[[], /JSON object/]
		];
		for (const [body, msg] of bad) {
			const res = await schedule(id, sched, body);
			expect(res.status, JSON.stringify(body)).toBe(400);
			expect((await jsonOf(res)).error).toMatch(msg);
		}
		expect((await row(id)).status).toBe('draft');
		expect((await schedule(id, sched, { scheduled_at: inMinutes(15) })).status).toBe(200);
		expect(await recentApiActions(db)).toHaveLength(1);
	});

	it('parseScheduleBody uses the clock it is given', () => {
		expect(parseScheduleBody({ scheduled_at: '2030-03-04T12:15:00Z' }, NOW)).toEqual({ at: new Date('2030-03-04T12:15:00Z') });
		expect(parseScheduleBody({ scheduled_at: '2030-03-04T12:14:59Z' }, NOW)).toEqual({ error: 'scheduled_at must be at least 15 minutes from now.' });
		expect('at' in parseScheduleBody({ scheduled_at: '2030-06-02T12:00:00Z' }, NOW)).toBe(true); // exactly 90 days
		expect('error' in parseScheduleBody({ scheduled_at: '2030-06-02T12:00:01Z' }, NOW)).toBe(true);
	});

	it('a non-draft is 409; an unknown id 404', async () => {
		const sched = await makeKey('campaigns:schedule');
		for (const status of ['scheduled', 'sending', 'sent', 'canceled']) {
			const id = (await db
				.prepare("INSERT INTO campaigns (subject, body_md, body_html, from_email, status, list_id) VALUES ('x', 'b', '<p>b</p>', 'news@ourco.example', ?, ?) RETURNING id")
				.bind(status, listId)
				.first<{ id: number }>())!.id;
			const res = await schedule(id, sched);
			expect(res.status, status).toBe(409);
			expect((await row(id)).status).toBe(status);
		}
		expect((await schedule(999999, sched)).status).toBe(404);
	});

	it('missing audience / subject-less validation and a blocking pre-send check refuse with problems', async () => {
		const sched = await makeKey('campaigns:schedule');
		// No audience.
		const res0 = await createPOST(ev('/api/v1/campaigns', 'POST', sched, { subject: 'No list', body: 'Hi' }));
		const noList = (await jsonOf(res0)).data.id as number;
		await PATCH(ev(`/api/v1/campaigns/${noList}`, 'PATCH', sched, { from_email: 'news@ourco.example' }, { id: String(noList) }));
		const r1 = await schedule(noList, sched);
		expect(r1.status).toBe(409);
		expect((await jsonOf(r1)).problems).toEqual(['Choose a list or segment to send to.']);

		// A blocking check (an unknown merge tag). The API has no "Send anyway".
		const blocked = await readyDraft(sched, 'Hello {{favourite_colour_xyz}}');
		const r2 = await schedule(blocked, sched);
		expect(r2.status).toBe(409);
		const body = await jsonOf(r2);
		expect(body.error).toMatch(/blocking problem/);
		expect(body.problems.length).toBeGreaterThan(0);
		expect((await row(blocked)).status).toBe('draft');
		expect(await recentApiActions(db)).toHaveLength(0);
	});

	it('a list under a deliverability hold refuses', async () => {
		const sched = await makeKey('campaigns:schedule');
		await db
			.prepare(
				"INSERT INTO campaigns (subject, body_md, body_html, from_email, status, list_id, scheduled_at, held_at, held_reason) VALUES ('Held', 'b', '<p>b</p>', 'news@ourco.example', 'scheduled', ?, '2030-03-05 09:00:00', '2030-03-04 10:00:00', 'deliverability')"
			)
			.bind(listId)
			.run();
		const id = await readyDraft(sched);
		const res = await schedule(id, sched);
		expect(res.status).toBe(409);
		expect((await jsonOf(res)).problems[0]).toMatch(/Deliverability hold on “Newsletter”/);
		expect((await row(id)).status).toBe('draft');
	});

	it('weekdays only and an auto-resend are applied as Compose does', async () => {
		const sched = await makeKey('campaigns:schedule');
		const id = await readyDraft(sched);
		await db.prepare("UPDATE campaigns SET weekday_only = 1, resend_delay = '24h' WHERE id = ?").bind(id).run();
		// Saturday 2030-03-09 10:00 UTC → Monday, same local time.
		expect((await schedule(id, sched, { scheduled_at: '2030-03-09T10:00:00Z' })).status).toBe(200);
		const r = await row(id);
		expect(r.scheduled_at.slice(0, 10)).toBe('2030-03-11');
		expect(r.resend_status).toBe('pending');
		expect(Date.parse(`${r.resend_at.replace(' ', 'T')}Z`) - Date.parse(`${r.scheduled_at.replace(' ', 'T')}Z`)).toBe(24 * 3600_000);
	});
});

describe('PATCH on a scheduled campaign', () => {
	it('409 says to unschedule first; unschedule → edit → schedule works', async () => {
		const sched = await makeKey('campaigns:schedule');
		const id = await readyDraft(sched);
		expect((await schedule(id, sched)).status).toBe(200);
		const p = await PATCH(ev(`/api/v1/campaigns/${id}`, 'PATCH', sched, { subject: 'Edited' }, { id: String(id) }));
		expect(p.status).toBe(409);
		expect((await jsonOf(p)).error).toBe(NOT_A_DRAFT);
		expect(NOT_A_DRAFT).toMatch(/unschedule/);

		const u = await unschedule(id, sched);
		expect(u.status).toBe(200);
		expect((await jsonOf(u)).data).toMatchObject({ status: 'draft', scheduled_at: '2030-03-04 13:00:00' });
		expect((await PATCH(ev(`/api/v1/campaigns/${id}`, 'PATCH', sched, { subject: 'Edited' }, { id: String(id) }))).status).toBe(200);
		expect((await schedule(id, sched)).status).toBe(200);
		expect((await recentApiActions(db)).map((a) => a.action)).toEqual(['campaign.schedule', 'campaign.unschedule', 'campaign.schedule']);
	});
});

describe('POST /api/v1/campaigns/:id/unschedule', () => {
	it('sending, sent and draft are 409; unknown 404', async () => {
		const rw = await makeKey('read_write');
		for (const status of ['sending', 'sent', 'draft', 'canceled']) {
			const id = (await db
				.prepare("INSERT INTO campaigns (subject, body_md, body_html, from_email, status) VALUES ('x', 'b', '<p>b</p>', 'news@ourco.example', ?) RETURNING id")
				.bind(status)
				.first<{ id: number }>())!.id;
			expect((await unschedule(id, rw)).status, status).toBe(409);
			expect((await row(id)).status).toBe(status);
		}
		expect((await unschedule(999999, rw)).status).toBe(404);
		expect(await recentApiActions(db)).toHaveLength(0);
	});

	it('clears resend_status and recipient_count and keeps the time', async () => {
		const sched = await makeKey('campaigns:schedule');
		const id = await readyDraft(sched);
		await db.prepare("UPDATE campaigns SET resend_delay = '24h' WHERE id = ?").bind(id).run();
		expect((await schedule(id, sched)).status).toBe(200);
		expect(await row(id)).toMatchObject({ status: 'scheduled', recipient_count: 1, resend_status: 'pending' });
		expect((await unschedule(id, sched)).status).toBe(200);
		expect(await row(id)).toMatchObject({ status: 'draft', recipient_count: 0, resend_status: null, scheduled_at: '2030-03-04 13:00:00' });
	});

	it('loses cleanly to the tick: claimed between the read and the UPDATE → 409, untouched', async () => {
		const id = (await db
			.prepare("INSERT INTO campaigns (subject, body_md, body_html, from_email, status, scheduled_at) VALUES ('x', 'b', '<p>b</p>', 'news@ourco.example', 'scheduled', '2030-03-04 12:30:00') RETURNING id")
			.first<{ id: number }>())!.id;
		// The tick claims the row just before the batch with the UPDATE and the audit INSERT runs.
		const racing = withBatchHook(async () => {
			expect(await claimScheduledCampaign(db, id)).toBe(true);
		});
		const res = await unscheduleCampaign(racing, id, { key: { id: 1, label: 'k' }, now: NOW });
		expect(res).toEqual({ ok: false, status: 409, error: 'This campaign is no longer scheduled.' });
		expect((await row(id)).status).toBe('sending');
		expect(await recentApiActions(db)).toHaveLength(0);
	});
});

describe('POST /api/v1/automations/:id/enrollments/:enrollmentId/cancel', () => {
	async function automation(name: string): Promise<number> {
		return (await db.prepare("INSERT INTO automations (name, status) VALUES (?, 'active') RETURNING id").bind(name).first<{ id: number }>())!.id;
	}
	async function enrollment(automationId: number, status: string): Promise<{ id: number; contact: number }> {
		const contact = (await db.prepare('INSERT INTO contacts (email) VALUES (?) RETURNING id').bind(`p${Math.random().toString(36).slice(2, 8)}@ourco.example`).first<{ id: number }>())!.id;
		const id = (await db
			.prepare("INSERT INTO automation_enrollments (automation_id, contact_id, status, next_run_at) VALUES (?, ?, ?, datetime('now')) RETURNING id")
			.bind(automationId, contact, status)
			.first<{ id: number }>())!.id;
		return { id, contact };
	}

	it('cancels an active pass, audited; finished → 409; another automation → 404', async () => {
		const rw = await makeKey('read_write', 'Ops script');
		const a = await automation('Welcome');
		const b = await automation('Other');
		const live = await enrollment(a, 'active');
		const res = await cancel(a, live.id, rw);
		expect(res.status).toBe(200);
		expect((await jsonOf(res)).data).toEqual({ enrollment_id: live.id, automation_id: a, contact_id: live.contact, status: 'cancelled' });
		const e = await db.prepare('SELECT status, next_run_at, ended_at FROM automation_enrollments WHERE id = ?').bind(live.id).first<any>();
		expect(e.status).toBe('cancelled');
		expect(e.next_run_at).toBeNull();
		expect(e.ended_at).not.toBeNull();
		expect((await recentApiActions(db))[0]).toMatchObject({ action: 'enrollment.cancel', key_label: 'Ops script', automation_id: a, enrollment_id: live.id, contact_id: live.contact });

		expect((await cancel(a, live.id, rw)).status).toBe(409); // already cancelled
		const done = await enrollment(a, 'completed');
		expect((await cancel(a, done.id, rw)).status).toBe(409);
		expect((await db.prepare('SELECT status FROM automation_enrollments WHERE id = ?').bind(done.id).first<any>()).status).toBe('completed');
		const other = await enrollment(b, 'active');
		expect((await cancel(a, other.id, rw)).status).toBe(404);
		expect((await db.prepare('SELECT status FROM automation_enrollments WHERE id = ?').bind(other.id).first<any>()).status).toBe('active');
		expect((await cancel(a, 999999, rw)).status).toBe(404);
		expect(await recentApiActions(db)).toHaveLength(1);
	});
});

describe('review fixes (#802)', () => {
	const draftRow = (id: number) =>
		db.prepare('SELECT status, subject, tag_on_open, tag_on_click, topic_list_id, archive_after_send FROM campaigns WHERE id = ?').bind(id).first<any>();

	it('refused with 409 when sending is not set up; nothing stored, nothing audited', async () => {
		const sched = await makeKey('campaigns:schedule');
		const id = await readyDraft(sched);
		const res = await schedule(id, sched, { scheduled_at: inMinutes(60) }, NO_SENDING);
		expect(res.status).toBe(409);
		const body = await jsonOf(res);
		expect(body.error).toBe(FINISH_SETUP_SENDING);
		expect(body.problems).toEqual([FINISH_SETUP_SENDING]);
		expect(await row(id)).toMatchObject({ status: 'draft', recipient_count: 0 });
		expect(await auditRows()).toEqual([]);
		// Set up → the same draft schedules.
		expect((await schedule(id, sched)).status).toBe(200);
	});

	it('the mail-free "configured" read agrees with providerFor', async () => {
		for (const e of [SENDING_ENV, NO_SENDING]) {
			const creds = await resolveMailCredentials(db, e);
			expect(providerConfigured(creds)).toBe(!!providerFor(e, creds));
			const resend = { ...creds, provider: 'resend' as const };
			for (const apiKey of ['', 'rk-test']) {
				const c = { ...resend, resend: { ...creds.resend, apiKey } };
				expect(providerConfigured(c)).toBe(!!providerFor(e, c));
			}
		}
	});

	it('the scheduler picks up an API-scheduled row when due, and not before', async () => {
		spies.sendCampaignEmail.mockResolvedValue({ accepted: 1, failed: 0, skipped: 0, firstError: null, results: [] });
		const sched = await makeKey('campaigns:schedule');
		const id = await readyDraft(sched);
		expect((await schedule(id, sched)).status).toBe(200);
		const cfg = { token: 'test-token', secret: 's', baseUrl: 'https://app.test', stream: 'broadcast' };
		// Not due yet (the database clock is earlier than 2030): untouched.
		expect(await processScheduledCampaigns(db, cfg)).toEqual({ fired: 0, failed: 0 });
		expect((await row(id)).status).toBe('scheduled');
		expect(spies.sendCampaignEmail).not.toHaveBeenCalled();
		// Due: the same row is claimed and sent through the normal path.
		await db.prepare("UPDATE campaigns SET scheduled_at = datetime('now', '-1 minute') WHERE id = ?").bind(id).run();
		expect(await processScheduledCampaigns(db, cfg)).toEqual({ fired: 1, failed: 0 });
		expect((await row(id)).status).toBe('sent');
		expect(spies.sendCampaignEmail).toHaveBeenCalledTimes(1);
		expect(spies.sendCampaignEmail.mock.calls[0][1]).toMatchObject({ campaignId: id, subject: 'March news' });
	});

	it('two schedules at once: one wins, the other is 409; one audit row', async () => {
		const sched = await makeKey('campaigns:schedule');
		const id = await readyDraft(sched);
		const [a, b] = await Promise.all([schedule(id, sched), schedule(id, sched, { scheduled_at: inMinutes(120) })]);
		expect([a.status, b.status].sort()).toEqual([200, 409]);
		expect((await row(id)).status).toBe('scheduled');
		expect(await auditRows()).toHaveLength(1);
	});

	it('a PATCH that lands while the checks run is kept: 409 "changed", nothing scheduled', async () => {
		const sched = await makeKey('campaigns:schedule');
		const id = await readyDraft(sched);
		const racing = withBatchHook(async () => {
			const p = await PATCH(ev(`/api/v1/campaigns/${id}`, 'PATCH', sched, { subject: 'Edited meanwhile' }, { id: String(id) }));
			expect(p.status).toBe(200);
		});
		const res = await scheduleDraft(racing, id, new Date(inMinutes(60)), { env: SENDING_ENV, key: { id: 1, label: 'k' }, now: NOW });
		expect(res).toEqual({ ok: false, status: 409, error: DRAFT_CHANGED });
		expect(await draftRow(id)).toMatchObject({ status: 'draft', subject: 'Edited meanwhile' });
		expect(await auditRows()).toEqual([]);

		// An audience-only edit (another table) is caught too.
		const other = (await db.prepare("INSERT INTO lists (name, kind) VALUES ('Second', 'list') RETURNING id").first<{ id: number }>())!.id;
		const racing2 = withBatchHook(async () => {
			const p = await PATCH(ev(`/api/v1/campaigns/${id}`, 'PATCH', sched, { audience: { include: [listId], exclude: [other] } }, { id: String(id) }));
			expect(p.status).toBe(200);
		});
		const res2 = await scheduleDraft(racing2, id, new Date(inMinutes(60)), { env: SENDING_ENV, key: { id: 1, label: 'k' }, now: NOW });
		expect(res2).toMatchObject({ ok: false, status: 409, error: DRAFT_CHANGED });
		expect((await row(id)).status).toBe('draft');

		// Unchanged since the read → scheduled.
		expect(await scheduleDraft(db, id, new Date(inMinutes(60)), { env: SENDING_ENV, key: { id: 1, label: 'k' }, now: NOW })).toEqual({ ok: true, hold: null });
		expect(await draftRow(id)).toMatchObject({ status: 'scheduled', subject: 'Edited meanwhile' });
		expect(await auditRows()).toHaveLength(1);
	});

	it('a draft deleted while the checks run is 404', async () => {
		const sched = await makeKey('campaigns:schedule');
		const id = await readyDraft(sched);
		const racing = withBatchHook(async () => {
			await db.batch([db.prepare('DELETE FROM campaign_audiences WHERE campaign_id = ?').bind(id), db.prepare('DELETE FROM campaigns WHERE id = ?').bind(id)]);
		});
		const res = await scheduleDraft(racing, id, new Date(inMinutes(60)), { env: SENDING_ENV, key: { id: 1, label: 'k' }, now: NOW });
		expect(res).toEqual({ ok: false, status: 404, error: 'No campaign with that id.' });
		expect(await auditRows()).toEqual([]);
	});

	it('tags, topic and the archive flag carry over on the API path', async () => {
		const sched = await makeKey('campaigns:schedule');
		const id = await readyDraft(sched);
		await db
			.prepare("UPDATE campaigns SET tag_on_open = 'opened-march', tag_on_click = 'clicked-march', topic_list_id = 0, archive_after_send = 1 WHERE id = ?")
			.bind(id)
			.run();
		expect((await schedule(id, sched)).status).toBe(200);
		expect(await draftRow(id)).toMatchObject({ status: 'scheduled', tag_on_open: 'opened-march', tag_on_click: 'clicked-march', topic_list_id: 0, archive_after_send: 1 });
	});

	it("a member's Save draft never turns the archive flag on or off; an admin's does", async () => {
		const sched = await makeKey('campaigns:schedule');
		const id = await readyDraft(sched);
		const save = async (role: 'admin' | 'member', archive: boolean) => {
			const fd = new FormData();
			for (const [k, v] of [
				['draft_id', String(id)],
				['loaded_from', String(id)], // #907: as the page posts it
				['subject', 'March news'],
				['from', 'news@ourco.example'],
				['body_md', 'News for you.'],
				['include_id', String(listId)]
			]) {
				fd.append(k, v);
			}
			if (archive) fd.append('archive_after_send', '1');
			const url = new URL('https://app.test/compose?/saveDraft');
			const e = { platform: { env: SENDING_ENV }, url, params: {}, locals: { user: { id: 1, login: 'pat', role } }, request: new Request(url, { method: 'POST', body: fd }) } as any;
			try {
				await compose.saveDraft!(e);
			} catch (r: any) {
				expect(r.status).toBe(303); // redirect back into compose
			}
			return (await draftRow(id)).archive_after_send;
		};
		expect(await save('admin', true)).toBe(1);
		expect(await save('member', false)).toBe(1); // a member's save keeps the admin's choice
		expect(await save('admin', false)).toBe(0);
		expect(await save('member', true)).toBe(0); // and can't turn it on
		expect(await save('admin', true)).toBe(1);
		// The API honours the stored (admin's) choice.
		expect((await schedule(id, sched)).status).toBe(200);
		expect((await draftRow(id)).archive_after_send).toBe(1);
	});

	it('an unknown stored auto-resend choice is refused, not written back', async () => {
		const sched = await makeKey('campaigns:schedule');
		const id = await readyDraft(sched);
		await db.prepare("UPDATE campaigns SET resend_delay = 'weekly' WHERE id = ?").bind(id).run();
		const res = await schedule(id, sched);
		expect(res.status).toBe(409);
		expect((await jsonOf(res)).problems).toEqual(['Invalid auto-resend option.']);
		expect(await db.prepare('SELECT status, resend_delay, resend_status FROM campaigns WHERE id = ?').bind(id).first()).toEqual({
			status: 'draft',
			resend_delay: 'weekly',
			resend_status: null
		});
	});

	it('a draft still carrying a deliverability hold schedules with held: true and a notice', async () => {
		const sched = await makeKey('campaigns:schedule');
		const id = await readyDraft(sched);
		await db.prepare("UPDATE campaigns SET held_at = '2030-03-04 10:00:00', held_reason = 'deliverability' WHERE id = ?").bind(id).run();
		const res = await schedule(id, sched);
		expect(res.status).toBe(200);
		const d = (await jsonOf(res)).data;
		expect(d).toMatchObject({ status: 'scheduled', held: true, notice: HOLD_NOTICE });
		expect(HOLD_NOTICE).toMatch(/will not go out until an admin releases the hold/);
	});

	it('discovery: a campaigns:schedule key gets its endpoints; schedule reflects the scope', async () => {
		const sched = await makeKey('campaigns:schedule');
		const res = await discovery(ev('/api/v1', 'GET', sched));
		expect(res.status).toBe(200);
		const body = await jsonOf(res);
		expect(body.scope).toBe('campaigns:schedule');
		expect(body.endpoints).toEqual(expect.arrayContaining(['POST /api/v1/campaigns/:id/schedule', 'POST /api/v1/campaigns/:id/unschedule', 'GET /api/v1/campaigns/:id']));
		expect(body.resources.campaigns).toMatchObject({ schedule: true, unschedule: true, send: false });
		expect(Object.keys(body.resources)).toEqual(['campaigns']);
		for (const scope of ['read', 'read_write'] as ApiScope[]) {
			const b = await jsonOf(await discovery(ev('/api/v1', 'GET', await makeKey(scope))));
			expect(b.resources.campaigns.schedule).toBe(false);
			expect(b.resources.campaigns.unschedule).toBe(scope === 'read_write');
		}
	});
});

describe('strict time parsing (#802)', () => {
	const err = (v: unknown, now = NOW) => {
		const r = parseScheduleBody({ scheduled_at: v }, now);
		return 'error' in r ? r.error : null;
	};

	it('upper-case T and Z, or a ±HH:MM offset', () => {
		expect(err('2030-03-04t13:00:00Z')).toMatch(/upper-case T/);
		expect(err('2030-03-04T13:00:00z')).toMatch(/upper-case T/);
		expect(err('2030-03-04 13:00:00Z')).toMatch(/upper-case T/);
		expect(err('2030-03-04T13:00:00+0100')).toMatch(/upper-case T/);
		expect(err('2030-03-04T13:00:00')).toMatch(/offset/);
		expect(err('2030-03-04T13:00:00Z')).toBeNull();
		expect(err('2030-03-04T14:00:00+01:00')).toBeNull();
		expect(err('2030-03-04T06:00:00-07:00')).toBeNull();
		expect(err('2030-03-04T14:00:00+24:00')).toMatch(/not a real date/);
	});

	it('impossible dates and hours that new Date() would roll over are refused', () => {
		for (const v of ['2030-02-30T10:00:00Z', '2030-04-31T10:00:00Z', '2030-03-04T24:00:00Z', '2030-03-04T13:60:00Z', '2030-03-04T13:00:60Z', '2030-13-01T10:00:00Z', '2030-03-00T10:00:00Z']) {
			expect(err(v), v).toMatch(/not a real date and time/);
		}
		expect(err('2032-02-29T10:00:00Z', new Date('2032-02-20T00:00:00Z'))).toBeNull(); // a real leap day
	});

	it('the 15 minute minimum applies to the time as stored (whole seconds)', () => {
		const nowMs = new Date('2030-03-04T12:00:00.400Z');
		// 15 min + 0.6 s ahead before truncation, but stored as 12:15:00 → 0.4 s short.
		expect(err('2030-03-04T12:15:00.999Z', nowMs)).toMatch(/at least 15 minutes/);
		expect(err('2030-03-04T12:15:01Z', nowMs)).toBeNull();
		expect(parseScheduleBody({ scheduled_at: '2030-03-04T12:15:00.999Z' }, NOW)).toEqual({ at: new Date('2030-03-04T12:15:00Z') });
	});

	it('the 90 day maximum applies after "Weekdays only" moves the time', async () => {
		const sched = await makeKey('campaigns:schedule');
		const id = await readyDraft(sched);
		// Saturday 2030-06-01 (89 days out) is fine on its own…
		expect(err('2030-06-01T12:00:00Z')).toBeNull();
		await db.prepare('UPDATE campaigns SET weekday_only = 1 WHERE id = ?').bind(id).run();
		// …but "Weekdays only" moves it to Monday 2030-06-03, past 90 days.
		const res = await schedule(id, sched, { scheduled_at: '2030-06-01T12:00:00Z' });
		expect(res.status).toBe(400);
		expect((await jsonOf(res)).error).toMatch(/Weekdays only.*more than 90 days/);
		expect((await row(id)).status).toBe('draft');
		expect(await auditRows()).toEqual([]);
		// Without the flag the same time schedules.
		await db.prepare('UPDATE campaigns SET weekday_only = 0 WHERE id = ?').bind(id).run();
		expect((await schedule(id, sched, { scheduled_at: '2030-06-01T12:00:00Z' })).status).toBe(200);
	});
});

describe('audit log (#802)', () => {
	it('one row per accepted action, none for refused ones, never the token', async () => {
		const sched = await makeKey('campaigns:schedule', 'Scheduler key');
		const rw = await makeKey('read_write', 'Ops key');
		const id = await readyDraft(sched);
		expect((await schedule(id, sched, { scheduled_at: inMinutes(5) })).status).toBe(400); // refused
		expect((await schedule(id, rw)).status).toBe(403); // refused
		expect((await unschedule(id, sched)).status).toBe(409); // a draft: refused
		expect(await auditRows()).toEqual([]);
		expect((await schedule(id, sched)).status).toBe(200);
		expect((await schedule(id, sched)).status).toBe(409); // already scheduled: refused
		expect((await unschedule(id, rw)).status).toBe(200);
		const rows = await auditRows();
		expect(rows.map((r: any) => [r.action, r.key_label, r.target_type, r.target_id])).toEqual([
			['campaign.schedule', 'Scheduler key', 'campaign', id],
			['campaign.unschedule', 'Ops key', 'campaign', id]
		]);
		expect(rows.every((r: any) => r.created_at === '2030-03-04 12:00:00')).toBe(true);
		const raw = JSON.stringify(rows);
		for (const t of tokens.keys()) expect(raw).not.toContain(t);
	});

	it('two concurrent actions are both recorded', async () => {
		const sched = await makeKey('campaigns:schedule');
		const a = await readyDraft(sched);
		const b = await readyDraft(sched);
		expect((await schedule(b, sched)).status).toBe(200);
		const [r1, r2] = await Promise.all([schedule(a, sched), unschedule(b, sched)]);
		expect([r1.status, r2.status]).toEqual([200, 200]);
		const rows = await auditRows();
		expect(rows).toHaveLength(3);
		expect(rows.map((r: any) => `${r.action}:${r.target_id}`).sort()).toEqual([`campaign.schedule:${a}`, `campaign.schedule:${b}`, `campaign.unschedule:${b}`].sort());
	});

	it('250 unschedule / schedule cycles never push out the first entry', { timeout: 300_000 }, async () => {
		const sched = await makeKey('campaigns:schedule');
		const id = await readyDraft(sched);
		expect((await schedule(id, sched)).status).toBe(200);
		const first = (await auditRows())[0];
		for (let i = 0; i < 250; i++) {
			expect((await unschedule(id, sched)).status).toBe(200);
			expect((await schedule(id, sched)).status).toBe(200);
		}
		const rows = await auditRows();
		expect(rows).toHaveLength(501);
		expect(rows[0]).toEqual(first);
		expect(await recentApiActions(db)).toHaveLength(20);
	});

	it('an enrollment cancel is audited in the same write; a refused cancel is not', async () => {
		const rw = await makeKey('read_write', 'Ops key');
		const aid = (await db.prepare("INSERT INTO automations (name, status) VALUES ('Flow', 'active') RETURNING id").first<{ id: number }>())!.id;
		const cid = (await db.prepare("INSERT INTO contacts (email) VALUES ('sam@ourco.example') RETURNING id").first<{ id: number }>())!.id;
		const eid = (await db.prepare("INSERT INTO automation_enrollments (automation_id, contact_id, status) VALUES (?, ?, 'completed') RETURNING id").bind(aid, cid).first<{ id: number }>())!.id;
		expect((await cancel(aid, eid, rw)).status).toBe(409);
		expect(await auditRows()).toEqual([]);
		await db.prepare("UPDATE automation_enrollments SET status = 'active' WHERE id = ?").bind(eid).run();
		expect((await cancel(aid, eid, rw)).status).toBe(200);
		const rows = await auditRows();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ action: 'enrollment.cancel', target_type: 'enrollment', target_id: eid, key_label: 'Ops key' });
		expect(JSON.parse(rows[0].detail)).toEqual({ automation_id: aid, contact_id: cid });
	});
});

describe('cancel sticks against the engine (#802)', () => {
	const cfg = { token: 'test-token', secret: 's', baseUrl: 'https://app.test', stream: 'broadcast' };

	async function flow(steps: { type: string; extra?: Record<string, unknown> }[]) {
		const aid = (await db.prepare("INSERT INTO automations (name, status, trigger_type) VALUES ('Flow', 'active', 'manual') RETURNING id").first<{ id: number }>())!.id;
		const ids: number[] = [];
		for (const [i, s] of steps.entries()) {
			const cols: Record<string, unknown> = { automation_id: aid, position: i, type: s.type, delay_before_seconds: 0, subject: '', body_md: '', from_email: '', ...s.extra };
			const keys = Object.keys(cols);
			ids.push((await db.prepare(`INSERT INTO automation_steps (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')}) RETURNING id`).bind(...keys.map((k) => cols[k])).first<{ id: number }>())!.id);
		}
		const cid = (await db.prepare("INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id").bind(`flow${aid}@ourco.example`).first<{ id: number }>())!.id;
		const eid = (await db
			.prepare("INSERT INTO automation_enrollments (automation_id, contact_id, status, current_step_id, next_run_at) VALUES (?, ?, 'active', ?, datetime('now', '-1 minute')) RETURNING id")
			.bind(aid, cid, ids[0])
			.first<{ id: number }>())!.id;
		return { aid, eid, steps: ids };
	}

	// #806: the claim also sets its lease (`claimed_until`), so the statement text changed.
	const CLAIM = /claimed_until = datetime\(MAX\(datetime\('now'\), \?\), \?\)\s+WHERE id = \? AND current_step_id = \? AND status = 'active'/;

	/** The real DB, but a cancel of `eid` lands right after (or before) the first write whose SQL
	 *  matches `match` — by default the engine's claim, so the cancel arrives mid-step. */
	function cancelAround(aid: number, eid: number, match: RegExp = CLAIM, when: 'after' | 'before' = 'after'): D1Database {
		let fired = false;
		const doCancel = async (target: D1Database) => {
			fired = true;
			expect((await cancelEnrollment(target, aid, eid)).ok).toBe(true);
		};
		return new Proxy(db, {
			get(target, prop) {
				if (prop === 'prepare') {
					return (sql: string) => {
						const stmt = target.prepare(sql);
						if (fired || !match.test(sql)) return stmt;
						return {
							bind: (...args: unknown[]) => {
								const bound = stmt.bind(...args);
								return {
									run: async () => {
										if (when === 'before') await doCancel(target);
										const r = await bound.run();
										if (when === 'after') {
											expect(r.meta.changes).toBe(1); // the engine holds the claim…
											await doCancel(target); // …and the cancel lands
										}
										return r;
									}
								};
							}
						};
					};
				}
				const v = (target as any)[prop];
				return typeof v === 'function' ? v.bind(target) : v;
			}
		});
	}
	const cancelAfterClaim = (aid: number, eid: number) => cancelAround(aid, eid);
	const eventKinds = async (eid: number) =>
		(await db.prepare('SELECT kind FROM automation_enrollment_events WHERE enrollment_id = ? ORDER BY id').bind(eid).all<{ kind: string }>()).results.map((r) => r.kind);
	/** What the scoring engine would read for this pass: an automation_completed row earns points. */
	const scoringTypes = async (eid: number) => {
		const rows = await readSource(db, 'automation_enrollment_events', 0, 10_000, NOW);
		const ids = (await db.prepare('SELECT id FROM automation_enrollment_events WHERE enrollment_id = ?').bind(eid).all<{ id: number }>()).results.map((r) => r.id);
		return rows.filter((r) => ids.includes(r.id)).flatMap((r) => r.types);
	};

	const enrollment = (eid: number) => db.prepare('SELECT status, current_step_id, next_run_at FROM automation_enrollments WHERE id = ?').bind(eid).first<any>();

	it('claim, cancel, step finishes: still cancelled, no next step scheduled, nothing sent', async () => {
		const { aid, eid, steps } = await flow([
			{ type: 'tag', extra: { tag_action: 'add', tag_name: 'mid-step' } },
			{ type: 'email', extra: { subject: 'Next', body_md: 'Body', from_email: 'news@ourco.example' } }
		]);
		const summary = await tick(cancelAfterClaim(aid, eid), cfg);
		expect(summary.processed).toBe(1);
		expect(summary.advanced).toBe(0);
		expect(await enrollment(eid)).toEqual({ status: 'cancelled', current_step_id: steps[0], next_run_at: null });
		// A later tick has nothing to do: the email step never runs.
		await tick(db, cfg);
		expect(await enrollment(eid)).toEqual({ status: 'cancelled', current_step_id: steps[0], next_run_at: null });
		expect(spies.sendCampaignEmail).not.toHaveBeenCalled();
		expect(spies.sendBatch).not.toHaveBeenCalled();
	});

	it('cancelled on the last step: never overwritten to completed', async () => {
		const { aid, eid } = await flow([{ type: 'tag', extra: { tag_action: 'add', tag_name: 'last-step' } }]);
		const summary = await tick(cancelAfterClaim(aid, eid), cfg);
		expect(summary.completed).toBe(0);
		expect((await enrollment(eid)).status).toBe('cancelled');
		const events = await db.prepare("SELECT kind FROM automation_enrollment_events WHERE enrollment_id = ? AND kind = 'completed'").bind(eid).all();
		expect(events.results).toEqual([]);
	});

	it('without a cancel the same flow still advances and completes', async () => {
		const { eid, steps } = await flow([{ type: 'tag', extra: { tag_action: 'add', tag_name: 'plain' } }, { type: 'tag', extra: { tag_action: 'add', tag_name: 'plain-2' } }]);
		await tick(db, cfg);
		expect(await enrollment(eid)).toMatchObject({ status: 'active', current_step_id: steps[1] });
		await tick(db, cfg);
		expect((await enrollment(eid)).status).toBe('completed');
	});

	it('End step: a cancel mid-step writes no completed event and earns no points', async () => {
		const { aid, eid } = await flow([{ type: 'end' }]);
		const summary = await tick(cancelAfterClaim(aid, eid), cfg);
		expect(summary.completed).toBe(0);
		expect(summary.lost).toBe(1);
		expect((await enrollment(eid)).status).toBe('cancelled');
		expect(await eventKinds(eid)).not.toContain('completed');
		expect(await scoringTypes(eid)).toEqual([]);
	});

	it('hard failure after a cancel: no failed event, still cancelled', async () => {
		spies.sendCampaignEmail.mockResolvedValue({ accepted: 0, failed: 1, results: [{ ErrorCode: 406, Message: 'Inactive recipient' }] });
		const { aid, eid } = await flow([{ type: 'email', extra: { subject: 'Hi', body_md: 'Body', from_email: 'news@ourco.example' } }]);
		const summary = await tick(cancelAfterClaim(aid, eid), cfg);
		expect(summary.failed).toBe(0);
		expect((await enrollment(eid)).status).toBe('cancelled');
		expect(await eventKinds(eid)).not.toContain('failed');
	});

	it('transient failure after a cancel: no retry armed, no failed event (also when attempts run out)', async () => {
		spies.sendCampaignEmail.mockResolvedValue({ accepted: 0, failed: 1, results: [{ ErrorCode: 1000, Message: 'Try later' }] });
		for (const attempts of [0, 4]) {
			const { aid, eid } = await flow([{ type: 'email', extra: { subject: 'Hi', body_md: 'Body', from_email: 'news@ourco.example' } }]);
			await db.prepare('UPDATE automation_enrollments SET attempts = ? WHERE id = ?').bind(attempts, eid).run();
			const summary = await tick(cancelAfterClaim(aid, eid), cfg);
			expect(summary.retried + summary.failed, `attempts ${attempts}`).toBe(0);
			const row = await db.prepare('SELECT status, attempts, next_run_at FROM automation_enrollments WHERE id = ?').bind(eid).first<any>();
			expect(row).toEqual({ status: 'cancelled', attempts, next_run_at: null });
			expect(await eventKinds(eid)).not.toContain('failed');
			await db.prepare('DELETE FROM automation_enrollments WHERE id = ?').bind(eid).run();
		}
	});

	it('go-to step after a cancel: no jump, no jump logged, still cancelled', async () => {
		const { aid, eid, steps } = await flow([{ type: 'action', extra: { action_kind: 'goto_step' } }, { type: 'tag', extra: { tag_action: 'add', tag_name: 'target' } }]);
		await db.prepare('UPDATE automation_steps SET target_step_id = ? WHERE id = ?').bind(steps[1], steps[0]).run();
		const summary = await tick(cancelAfterClaim(aid, eid), cfg);
		expect(summary.actions.jumped).toBe(0);
		expect(summary.lost).toBe(1);
		const row = await db.prepare('SELECT status, current_step_id, jump_count FROM automation_enrollments WHERE id = ?').bind(eid).first<any>();
		expect(row).toEqual({ status: 'cancelled', current_step_id: steps[0], jump_count: 0 });
		expect(await db.prepare('SELECT label FROM automation_branch_hits WHERE enrollment_id = ?').bind(eid).all()).toMatchObject({ results: [] });
		expect(await eventKinds(eid)).not.toContain('reached');
	});

	it('go-to step without a cancel still jumps', async () => {
		const { eid, steps } = await flow([{ type: 'action', extra: { action_kind: 'goto_step' } }, { type: 'tag', extra: { tag_action: 'add', tag_name: 'target' } }]);
		await db.prepare('UPDATE automation_steps SET target_step_id = ? WHERE id = ?').bind(steps[1], steps[0]).run();
		const summary = await tick(db, cfg);
		expect(summary.actions.jumped).toBe(1);
		expect(await db.prepare('SELECT status, current_step_id, jump_count FROM automation_enrollments WHERE id = ?').bind(eid).first()).toEqual({
			status: 'active',
			current_step_id: steps[1],
			jump_count: 1
		});
	});

	it('NULL step pointer: closed out as completed, but a cancel that lands first wins', async () => {
		const { aid, eid } = await flow([{ type: 'tag', extra: { tag_action: 'add', tag_name: 'x' } }]);
		await db.prepare('UPDATE automation_enrollments SET current_step_id = NULL WHERE id = ?').bind(eid).run();
		// #806: every release write also clears the lease (`claimed_until = NULL`).
		const CLOSE = /SET claimed_until = NULL, status='completed', next_run_at=NULL, ended_at=datetime\('now'\) WHERE id=\? AND status = 'active'/;
		const summary = await tick(cancelAround(aid, eid, CLOSE, 'before'), cfg);
		expect(summary.completed).toBe(0);
		expect((await enrollment(eid)).status).toBe('cancelled');
		expect(await eventKinds(eid)).not.toContain('completed');
		// Without a cancel the close-out still completes the pass.
		const other = await flow([{ type: 'tag', extra: { tag_action: 'add', tag_name: 'y' } }]);
		await db.prepare('UPDATE automation_enrollments SET current_step_id = NULL WHERE id = ?').bind(other.eid).run();
		expect((await tick(db, cfg)).completed).toBe(1);
		expect((await enrollment(other.eid)).status).toBe('completed');
		expect(await eventKinds(other.eid)).toContain('completed');
	});
});

describe('follow-up review (#802)', () => {
	it('recentApiActions: a missing api_audit_log table is an empty list; other errors throw', async () => {
		const failing = (msg: string) =>
			({
				prepare: () => ({
					bind: () => ({
						all: async () => {
							throw new Error(msg, { cause: new Error(msg) });
						}
					})
				})
			}) as unknown as D1Database;
		expect(await recentApiActions(failing('D1_ERROR: no such table: api_audit_log: SQLITE_ERROR'))).toEqual([]);
		await expect(recentApiActions(failing('D1_ERROR: no such table: api_keys: SQLITE_ERROR'))).rejects.toThrow(/api_keys/);
		await expect(recentApiActions(failing('D1_ERROR: database is locked'))).rejects.toThrow(/locked/);
		expect(isMissingAuditTable(new Error('wrapped', { cause: new Error('no such table: api_audit_log') }))).toBe(true);
	});

	it('an unreadable saved sending token: 409 with a plain message, nothing stored', async () => {
		const sched = await makeKey('campaigns:schedule');
		const id = await readyDraft(sched);
		await db
			.prepare("INSERT INTO integration_secrets (provider, blob, last4, set_at) VALUES ('mail_postmark', 'v1.not-a-sealed-value', 'abcd', '2030-03-04 11:00:00')")
			.run();
		try {
			const res = await schedule(id, sched, { scheduled_at: inMinutes(60) }, { ...(env as any), POSTMARK_TOKEN: 'test-token', MAIL_TOKEN_KEY: '' });
			expect(res.status).toBe(409);
			const body = await jsonOf(res);
			expect(body.error).toBe(CREDENTIALS_UNREADABLE);
			expect(CREDENTIALS_UNREADABLE).toBe("The saved sending credentials can't be read. An admin needs to save them again in Settings → Sending.");
			expect(await row(id)).toMatchObject({ status: 'draft', recipient_count: 0 });
			expect(await auditRows()).toEqual([]);
		} finally {
			await db.prepare("DELETE FROM integration_secrets WHERE provider = 'mail_postmark'").run();
		}
		expect((await schedule(id, sched)).status).toBe(200);
	});
});
