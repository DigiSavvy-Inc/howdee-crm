import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { isRedirect } from '@sveltejs/kit';

// #883: ten gaps the send audit found. Nothing is really sent: scheduled, best-time and resend
// sends go through a fake MailProvider (the shape tests/mail-provider-700.test.ts uses), and the
// campaign page's Resend now goes through a mocked Postmark sendBatch.
const spies = vi.hoisted(() => ({ sendBatch: vi.fn() }));
vi.mock('../src/lib/server/postmark', () => ({ sendBatch: spies.sendBatch, suppress: vi.fn() }));

import { actions as campaignPage } from '../src/routes/campaign/[id]/+page.server';
import { actions as compose } from '../src/routes/compose/+page.server';
import { duplicateAsDraft } from '../src/lib/server/campaign-drafts';
import { processBestTimeQueue } from '../src/lib/server/best-time';
import {
	AUDIENCE_TOO_MANY_MESSAGE,
	DRAFT_AUDIENCE_MISSING_MESSAGE,
	audienceTooBig,
	normalizeAudience
} from '../src/lib/server/campaign-audience';
import { storeScheduled, type PreparedBroadcast } from '../src/lib/server/campaign-schedule';
import { claimScheduledCampaign, processScheduledCampaigns, processScheduledResends } from '../src/lib/server/scheduled';
import { stuckSends } from '../src/lib/server/dashboard';
import { recheckHeld, RECHECK_AUDIENCE_DEAD_MESSAGE } from '../src/lib/server/preflight';
import { RESEND_RUNNING_MESSAGE } from '../src/lib/server/resend-claim';
import { DELETED_LIST } from '../src/lib/condition-rules';
import type { MailProvider, OutboundMessage } from '../src/lib/server/mail';

const db = (env as { DB: D1Database }).DB;
const platformEnv = {
	...(env as unknown as Record<string, unknown>),
	POSTMARK_TOKEN: 'test',
	POSTMARK_STREAM: 'broadcast',
	SESSION_SECRET: 'secret',
	PUBLIC_BASE_URL: 'https://app.test'
};
const FROM = 'news@ourco.example';
const HTML = '<p>Hello</p><p><a href="%%UNSUB_URL%%">Unsubscribe</a></p>';
const TEXT = 'Hello\n\nUnsubscribe: %%UNSUB_URL%%';
const BOOM = 'boom@ourco.example';

/** The fake provider of #700: accepts everything; `onSend` runs before it answers. */
function fakeProvider(opts: { maxBatch?: number; onSend?: (m: OutboundMessage[]) => Promise<void> } = {}) {
	const sent: OutboundMessage[] = [];
	let calls = 0;
	const provider: MailProvider = {
		id: 'smtp',
		label: 'Fake',
		maxBatch: opts.maxBatch ?? 50,
		streams: { broadcast: 'fake-broadcast', transactional: 'fake-tx' },
		capabilities: { tracking: false, suppressions: 'none', webhooks: false, inbound: false, domainApi: false, streams: false },
		async sendBatch(messages) {
			calls++;
			const start = sent.length;
			sent.push(...messages);
			if (opts.onSend) await opts.onSend(messages);
			return messages.map((_, i) => ({ ok: true, messageId: `fake-${start + i}` }));
		},
		async check() {
			return { ok: true, summary: 'Fake is fine.', rows: [] };
		}
	};
	return { provider, sent, calls: () => calls };
}

const cfgFor = (provider: MailProvider) => ({ token: 'unused', provider, secret: 's', baseUrl: 'https://app.test', stream: 'fake-broadcast' });

async function idOf(sql: string, ...binds: unknown[]): Promise<number> {
	return (await db.prepare(sql).bind(...binds).first<{ id: number }>())!.id;
}
const contact = (email: string) => idOf('INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id', email);
const list = (name: string, kind = 'list') => idOf('INSERT INTO lists (name, kind) VALUES (?, ?) RETURNING id', name, kind);
const join = (listId: number, contactId: number) => db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(listId, contactId).run();
const row = (id: number) => db.prepare('SELECT * FROM campaigns WHERE id = ?').bind(id).first<Record<string, any>>();

async function campaign(fields: Record<string, unknown>): Promise<number> {
	const all: Record<string, unknown> = { subject: 'Hi', body_md: 'x', body_html: HTML, body_text: TEXT, from_email: FROM, status: 'draft', ...fields };
	const cols = Object.keys(all);
	return idOf(`INSERT INTO campaigns (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) RETURNING id`, ...cols.map((k) => all[k]));
}

function actionEvent(path: string, action: string, fields: Record<string, string | string[]>, params: Record<string, string> = {}) {
	const fd = new FormData();
	for (const [k, v] of Object.entries(fields)) for (const one of Array.isArray(v) ? v : [v]) fd.append(k, one);
	const url = new URL(`https://app.test${path}?/${action}`);
	return { platform: { env: platformEnv }, params, url, locals: { user: { id: 1, role: 'admin' } }, request: new Request(url, { method: 'POST', body: fd }) } as any;
}

async function run(fn: (e: any) => unknown, e: any): Promise<{ redirect?: string; result?: any }> {
	try {
		return { result: await fn(e) };
	} catch (err) {
		if (!isRedirect(err)) throw err;
		return { redirect: err.location };
	}
}

beforeEach(async () => {
	vi.clearAllMocks();
	spies.sendBatch.mockImplementation(async (_t: string, msgs: unknown[]) => msgs.map((_, i) => ({ ErrorCode: 0, Message: 'OK', MessageID: `mid-${i}-${Math.random()}` })));
	await db.batch([
		db.prepare('DROP TRIGGER IF EXISTS t883_boom'),
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM topic_optouts'),
		db.prepare('DELETE FROM campaign_audiences'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts'),
		db.prepare("DELETE FROM app_state WHERE key IN ('approved_senders', 'site_tracking_links')")
	]);
});
afterEach(async () => {
	await db.prepare('DROP TRIGGER IF EXISTS t883_boom').run();
});

/** A recipients row matching `when` can't be written (the row write fails like a D1 error). */
const breakRows = (when: string) =>
	db.prepare(`CREATE TRIGGER t883_boom BEFORE INSERT ON recipients WHEN ${when} BEGIN SELECT RAISE(ABORT, 'row write failed'); END`).run();

describe('1. duplicating keeps the topic', () => {
	it('copies topic_list_id, the audience and list_id', async () => {
		const topic = await list('Topic');
		const other = await list('Other');
		const id = await campaign({ status: 'sent', list_id: topic, topic_list_id: topic });
		await db.prepare("INSERT INTO campaign_audiences (campaign_id, list_id, mode, position) VALUES (?, ?, 'include', 0), (?, ?, 'exclude', 0)").bind(id, topic, id, other).run();
		const copy = (await duplicateAsDraft(db, id))!;
		const c = await row(copy);
		expect(c).toMatchObject({ status: 'draft', topic_list_id: topic, list_id: topic });
		const aud = await db.prepare('SELECT list_id, mode FROM campaign_audiences WHERE campaign_id = ? ORDER BY mode').bind(copy).all();
		expect(aud.results).toEqual([{ list_id: other, mode: 'exclude' }, { list_id: topic, mode: 'include' }]);
	});
});

describe('2. best-time sends respect a topic opt-out made after queueing', () => {
	it('drops the opted-out contact at drain time', async () => {
		const topic = await list('Topic');
		const ann = await contact('ann@ourco.example');
		const id = await campaign({ status: 'sending', best_time: 1, list_id: topic, topic_list_id: topic });
		await db.prepare("INSERT INTO recipients (campaign_id, contact_id, email, status, send_after) VALUES (?, ?, 'ann@ourco.example', 'queued', datetime('now', '-1 minute'))").bind(id, ann).run();
		await db.prepare('INSERT INTO topic_optouts (contact_id, list_id) VALUES (?, ?)').bind(ann, topic).run();
		const fake = fakeProvider();
		const out = await processBestTimeQueue(db, cfgFor(fake.provider));
		expect(fake.calls()).toBe(0);
		expect(out.dropped).toBe(1);
	});
});

describe('3. more than 20 groups is refused, not cut', () => {
	it('normalizeAudience keeps every group and audienceTooBig refuses', () => {
		const many = Array.from({ length: 25 }, (_, i) => i + 1);
		const a = normalizeAudience({ include: [], exclude: many });
		expect(a.exclude).toHaveLength(25);
		expect(audienceTooBig(a)).toBe(AUDIENCE_TOO_MANY_MESSAGE);
	});

	it('Save draft with 21 left-out groups is refused and saves nothing', async () => {
		const ids: string[] = [];
		for (let i = 0; i < 22; i++) ids.push(String(await list(`L${i}`)));
		const r = await run(compose.saveDraft!, actionEvent('/compose', 'saveDraft', { subject: 'Big', include_id: ids[0], exclude_id: ids.slice(1) }));
		expect(r.result?.status).toBe(400);
		expect(r.result?.data?.error).toBe(AUDIENCE_TOO_MANY_MESSAGE);
		expect((await db.prepare('SELECT COUNT(*) AS n FROM campaigns').first<{ n: number }>())!.n).toBe(0);
	});
});

describe('4. Save draft does not drop a deleted group quietly', () => {
	it('refuses, names the problem and hands back the rest of the form', async () => {
		const keep = await list('Keep');
		const gone = await list('Gone');
		await db.prepare('DELETE FROM lists WHERE id = ?').bind(gone).run();
		const r = await run(compose.saveDraft!, actionEvent('/compose', 'saveDraft', { subject: 'Mine', preheader: 'Pre', include_id: String(keep), exclude_id: String(gone) }));
		expect(r.result?.status).toBe(400);
		expect(r.result?.data?.error).toBe(DRAFT_AUDIENCE_MISSING_MESSAGE);
		expect(r.result?.data?.values).toMatchObject({ subject: 'Mine', preheader: 'Pre', include_ids: [keep], exclude_ids: [] });
		expect((await db.prepare('SELECT COUNT(*) AS n FROM campaigns').first<{ n: number }>())!.n).toBe(0);
	});
});

describe('5. scheduling writes status, audience and topic together', () => {
	it('a failing audience write leaves the draft a draft', async () => {
		const keep = await list('Keep');
		const draft = await campaign({ status: 'draft', list_id: keep });
		const prepared = { ok: true, recipients: [], htmlTemplate: HTML, textTemplate: TEXT, bodyMd: 'x', bodyBlocks: null } as unknown as PreparedBroadcast;
		const content = {
			subject: 'Hi', from: FROM, body: { md: 'x' }, preheader: '', templateId: 0, bestTime: false, topic: null,
			scheduledAt: '2099-01-01 00:00:00',
			audience: { include: [keep], exclude: [987654] } // no such list: the exclusion row can't be written
		} as any;
		const extras = { tagOnOpen: null, tagOnClick: null, resendAt: null, resendSubject: null, resendDelay: null, weekdayOnly: false, archiveAfterSend: null };
		await expect(storeScheduled(db, draft, content, prepared, extras)).rejects.toThrow();
		expect((await row(draft))!.status).toBe('draft');
		// A new row is never left behind scheduled either.
		await expect(storeScheduled(db, null, content, prepared, extras)).rejects.toThrow();
		expect((await db.prepare("SELECT COUNT(*) AS n FROM campaigns WHERE status = 'scheduled'").first<{ n: number }>())!.n).toBe(0);
	});
});

describe('6. Resend now cannot send twice', () => {
	async function sentWithNonOpener(resendStatus: string | null) {
		const ann = await contact('ann@ourco.example');
		const id = await campaign({ status: 'sent', sent_at: '2026-01-01 00:00:00', recipient_count: 1, resend_status: resendStatus, resend_at: resendStatus ? '2099-01-01 00:00:00' : null });
		await db.prepare("INSERT INTO recipients (campaign_id, contact_id, email, status, message_id) VALUES (?, ?, 'ann@ourco.example', 'accepted', 'm-ann')").bind(id, ann).run();
		return id;
	}

	it('refuses while a resend is running and sends nothing', async () => {
		const id = await sentWithNonOpener('sending');
		const r = await run(campaignPage.resend!, actionEvent(`/campaign/${id}`, 'resend', { subject: 'Again', resend_when: 'now' }, { id: String(id) }));
		expect(r.result?.status).toBe(409);
		expect(r.result?.data?.error).toBe(RESEND_RUNNING_MESSAGE);
		expect(spies.sendBatch).not.toHaveBeenCalled();
	});

	it('uses up a pending scheduled resend, so the tick does not send it again', async () => {
		const id = await sentWithNonOpener('pending');
		const r = await run(campaignPage.resend!, actionEvent(`/campaign/${id}`, 'resend', { subject: 'Again', resend_when: 'now' }, { id: String(id) }));
		expect(r.redirect).toBe(`/campaign/${id}`);
		expect(spies.sendBatch).toHaveBeenCalledTimes(1);
		expect((await row(id))!.resend_status).toBe('sent');
	});
});

describe('7. a failed row write after the provider accepted never sends again', () => {
	it('auto-resend: stays claimed (never pending) and the next tick sends nothing', async () => {
		const boom = await contact(BOOM);
		const id = await campaign({ status: 'sent', sent_at: '2026-01-01 00:00:00', recipient_count: 1, resend_status: 'pending', resend_at: '2026-01-02 00:00:00' });
		await db.prepare("INSERT INTO recipients (campaign_id, contact_id, email, status, message_id) VALUES (?, ?, ?, 'accepted', 'm-boom')").bind(id, boom, BOOM).run();
		await breakRows(`NEW.email = '${BOOM}' AND NEW.send_pass = 'resend'`);
		const fake = fakeProvider();
		await processScheduledResends(db, cfgFor(fake.provider));
		await processScheduledResends(db, cfgFor(fake.provider));
		expect(fake.calls()).toBe(1);
		const c = (await row(id))!;
		expect(c.resend_status).toBe('sending');
		expect(c.error).toMatch(/stopped part-way/);
	});

	it('scheduled send: the status follows what was recorded, and says only part went out', async () => {
		const l = await list('All');
		await join(l, await contact('ok@ourco.example'));
		await join(l, await contact(BOOM));
		const id = await campaign({ status: 'scheduled', scheduled_at: '2026-01-01 00:00:00', list_id: l });
		// The second row written (whichever contact it is) fails; the first is recorded.
		await breakRows('(SELECT COUNT(*) FROM recipients WHERE campaign_id = NEW.campaign_id) >= 1');
		const fake = fakeProvider({ maxBatch: 1 });
		await processScheduledCampaigns(db, cfgFor(fake.provider));
		const c = (await row(id))!;
		expect(fake.calls()).toBe(2);
		expect(c).toMatchObject({ status: 'sent', recipient_count: 1 });
		expect(c.error).toMatch(/^Only part of this campaign went out/);
	});

	it('a contact deleted during the send does not fail the record', async () => {
		const l = await list('All');
		await join(l, await contact('a@ourco.example'));
		const b = await contact('b@ourco.example');
		await join(l, b);
		const id = await campaign({ status: 'scheduled', scheduled_at: '2026-01-01 00:00:00', list_id: l });
		const fake = fakeProvider({
			onSend: async () => {
				await db.prepare('DELETE FROM contacts WHERE id = ?').bind(b).run();
			}
		});
		await processScheduledCampaigns(db, cfgFor(fake.provider));
		expect(await row(id)).toMatchObject({ status: 'sent', recipient_count: 2, error: null });
		const rows = await db.prepare("SELECT email, contact_id FROM recipients WHERE campaign_id = ? AND status = 'accepted' ORDER BY email").bind(id).all();
		expect(rows.results).toEqual([
			{ email: 'a@ourco.example', contact_id: expect.any(Number) },
			{ email: 'b@ourco.example', contact_id: null }
		]);
	});
});

describe('8. a best-time campaign is not finished before its queue is built', () => {
	it('a claimed campaign whose queue is not complete is neither drained nor closed, then flagged', async () => {
		const l = await list('All');
		const ann = await contact('ann@ourco.example');
		await join(l, ann);
		const id = await campaign({ status: 'scheduled', scheduled_at: '2026-01-01 00:00:00', list_id: l, best_time: 1 });
		expect(await claimScheduledCampaign(db, id)).toBe(true);
		// An overlapping tick while the queue is being built: one row written so far.
		await db.prepare("INSERT INTO recipients (campaign_id, contact_id, email, status, send_after) VALUES (?, ?, 'ann@ourco.example', 'queued', datetime('now', '-1 minute'))").bind(id, ann).run();
		const fake = fakeProvider();
		await processBestTimeQueue(db, cfgFor(fake.provider));
		expect(fake.calls()).toBe(0);
		expect((await row(id))!.status).toBe('sending');

		await db.prepare("UPDATE campaigns SET best_time_queueing_since = datetime('now', '-1 hour') WHERE id = ?").bind(id).run();
		const stuck = await stuckSends(db);
		expect(stuck.filter((s) => s.id === id).map((s) => s.kind)).toEqual(['queue']);
	});

	it('a queue built to the end drains as before', async () => {
		const l = await list('All');
		await join(l, await contact('ann@ourco.example'));
		const id = await campaign({ status: 'scheduled', scheduled_at: '2026-01-01 00:00:00', list_id: l, best_time: 1 });
		const fake = fakeProvider();
		await processScheduledCampaigns(db, cfgFor(fake.provider));
		expect((await row(id))!.best_time_queueing_since).toBeNull();
		await db.prepare("UPDATE recipients SET send_after = datetime('now', '-1 minute') WHERE campaign_id = ?").bind(id).run();
		await processBestTimeQueue(db, cfgFor(fake.provider));
		expect(fake.calls()).toBe(1);
		expect((await row(id))!.status).toBe('sent');
	});
});

describe('9. a resend that died part-way is flagged on the Dashboard', () => {
	it('lists it with the resend emails recorded; the tick does not pick it up', async () => {
		const ann = await contact('ann@ourco.example');
		const id = await campaign({ status: 'sent', sent_at: '2026-01-01 00:00:00', resend_status: 'sending', resend_at: '2026-01-02 00:00:00' });
		await db.prepare("UPDATE campaigns SET resend_claimed_at = datetime('now', '-1 hour') WHERE id = ?").bind(id).run();
		await db.prepare("INSERT INTO recipients (campaign_id, contact_id, email, status, message_id, send_pass, sent_at) VALUES (?, ?, 'ann@ourco.example', 'accepted', 'm-r', 'resend', datetime('now', '-1 hour'))").bind(id, ann).run();
		const stuck = (await stuckSends(db)).filter((s) => s.id === id);
		expect(stuck.map((s) => [s.kind, s.accepted])).toEqual([['resend', 1]]);
		const fake = fakeProvider();
		await processScheduledResends(db, cfgFor(fake.provider));
		expect(fake.calls()).toBe(0);
	});
});

describe('10. Re-check on a held send with a broken audience', () => {
	it('answers with the hold reason instead of throwing', async () => {
		const seg = await idOf(
			"INSERT INTO lists (name, kind, rules) VALUES ('Broken', 'segment', ?) RETURNING id",
			JSON.stringify({ match: 'all', rules: [{ field: 'list', op: 'in', value: '424242', invalid: DELETED_LIST }] })
		);
		const id = await campaign({ status: 'scheduled', scheduled_at: '2099-01-01 00:00:00', list_id: seg, held_reason: 'preflight', held_at: '2026-01-01 00:00:00' });
		await db.prepare("INSERT INTO campaign_audiences (campaign_id, list_id, mode, position) VALUES (?, ?, 'include', 0)").bind(id, seg).run();
		const res = await recheckHeld(db, id);
		expect(res).toEqual({ ok: false, error: RECHECK_AUDIENCE_DEAD_MESSAGE });
		expect((await row(id))!.held_reason).toBe('preflight');
	});
});
