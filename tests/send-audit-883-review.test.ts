import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { isRedirect } from '@sveltejs/kit';

// #883, the review round: the deliverability hold on every path, Send now failures, stale tabs,
// unconfirmed emails, stopped resends and drafts scheduled meanwhile. Nothing is really sent:
// Postmark's sendBatch is mocked, and the tick's sends go through a fake MailProvider.
const spies = vi.hoisted(() => ({ sendBatch: vi.fn() }));
vi.mock('../src/lib/server/postmark', () => ({ sendBatch: spies.sendBatch, suppress: vi.fn() }));

import { actions as campaignPage, load as campaignLoad } from '../src/routes/campaign/[id]/+page.server';
import { actions as compose, load as composeLoad } from '../src/routes/compose/+page.server';
import { duplicateAsDraft, reopenAsDraft, updateDraft } from '../src/lib/server/campaign-drafts';
import { DRAFT_HELD_MESSAGE, HELD_ADMIN_ONLY, heldGroups, heldGroupsMessage } from '../src/lib/server/campaign-hold';
import { DRAFT_AUDIENCE_MISSING_MESSAGE } from '../src/lib/server/campaign-audience';
import { processBestTimeQueue } from '../src/lib/server/best-time';
import { claimScheduledCampaign, holdForAudience, processScheduledCampaigns, processScheduledResends } from '../src/lib/server/scheduled';
import { claimManualResend, RESEND_CHANGED_MESSAGE, RESEND_NOT_STOPPED_MESSAGE } from '../src/lib/server/resend-claim';
import { stuckSends } from '../src/lib/server/dashboard';
import { releaseHeldCampaign } from '../src/lib/server/deliverability-alerts';
import { DELETE as apiDelete, PATCH as apiPatch } from '../src/routes/api/v1/campaigns/[id]/+server';
import { generateApiKey } from '../src/lib/server/api-keys';
import { load as dashboardLoad } from '../src/routes/+page.server';
import { writeIfDraft } from '../src/lib/server/draft-write';
import { campaignDraftTools } from '../src/lib/server/ai/tools/write-campaigns';
import type { MailProvider } from '../src/lib/server/mail';

const db = (env as { DB: D1Database }).DB;
const FROM = 'news@ourco.example';
const HTML = '<p>Hello</p><p><a href="%%UNSUB_URL%%">Unsubscribe</a></p>';
const TEXT = 'Hello\n\nUnsubscribe: %%UNSUB_URL%%';
const envFor = (d: D1Database) => ({
	...(env as unknown as Record<string, unknown>), DB: d, POSTMARK_TOKEN: 'test', POSTMARK_STREAM: 'broadcast', SESSION_SECRET: 'secret', PUBLIC_BASE_URL: 'https://app.test'
});

async function idOf(sql: string, ...binds: unknown[]): Promise<number> {
	return (await db.prepare(sql).bind(...binds).first<{ id: number }>())!.id;
}
const contact = (email: string) => idOf('INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id', email);
const row = async (id: number) => (await db.prepare('SELECT * FROM campaigns WHERE id = ?').bind(id).first<Record<string, any>>())!;
const count = async (sql: string) => (await db.prepare(sql).first<{ n: number }>())!.n;
const audience = async (id: number) =>
	(await db.prepare('SELECT list_id, mode FROM campaign_audiences WHERE campaign_id = ? ORDER BY mode, list_id').bind(id).all<{ list_id: number; mode: string }>()).results;

async function list(name: string, emails: string[] = []): Promise<number> {
	const id = await idOf("INSERT INTO lists (name, kind) VALUES (?, 'list') RETURNING id", name);
	for (const e of emails) await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(id, await contact(e)).run();
	return id;
}
async function campaign(fields: Record<string, unknown>): Promise<number> {
	const all: Record<string, unknown> = { subject: 'Hi', body_md: 'x', body_html: HTML, body_text: TEXT, from_email: FROM, status: 'draft', ...fields };
	const cols = Object.keys(all);
	const id = await idOf(`INSERT INTO campaigns (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) RETURNING id`, ...cols.map((k) => all[k]));
	if (all.list_id) await db.prepare("INSERT INTO campaign_audiences (campaign_id, list_id, mode, position) VALUES (?, ?, 'include', 0)").bind(id, all.list_id).run();
	return id;
}

type Opts = { role?: 'admin' | 'member'; d?: D1Database };
function event(path: string, action: string, fields: Record<string, string | string[]>, params: Record<string, string> = {}, o: Opts = {}) {
	const fd = new FormData();
	for (const [k, v] of Object.entries(fields)) for (const one of Array.isArray(v) ? v : [v]) fd.append(k, one);
	if (fd.has('draft_id')) fd.append('loaded_from', String(fd.get('draft_id'))); // #907: as the page posts it
	const url = new URL(`https://app.test${path}?/${action}`);
	return { platform: { env: envFor(o.d ?? db) }, params, url, locals: { user: { id: 1, role: o.role ?? 'admin' } }, request: new Request(url, { method: 'POST', body: fd }) } as any;
}
async function run(fn: (e: any) => unknown, e: any): Promise<{ redirect?: string; result?: any }> {
	try {
		return { result: await fn(e) };
	} catch (err) {
		if (!isRedirect(err)) throw err;
		return { redirect: err.location };
	}
}
const sendFields = (listId: number, extra: Record<string, string | string[]> = {}) => ({ subject: 'Hi', from: FROM, body_md: 'Hello there', include_id: String(listId), send_anyway: '1', ...extra });
const send = (fields: Record<string, string | string[]>, o: Opts = {}) => run(compose.send!, event('/compose', 'send', fields, {}, o));
const save = (fields: Record<string, string | string[]>, o: Opts = {}) => run(compose.saveDraft!, event('/compose', 'saveDraft', fields, {}, o));
const resendNow = (id: number, resentAt: string, extra: Record<string, string> = {}) =>
	run(campaignPage.resend!, event(`/campaign/${id}`, 'resend', { subject: 'Again', resend_when: 'now', resent_at: resentAt, ...extra }, { id: String(id) }));

/** `db` whose statements matching `re` fail (while `left` allows) as a database error would. */
function failing(re: RegExp, left = Infinity): D1Database {
	return new Proxy(db, {
		get(t, k) {
			const v = (t as any)[k];
			if (k === 'prepare')
				return (sql: string) => {
					if (re.test(sql) && left-- > 0) throw new Error('D1 is not available');
					return t.prepare(sql);
				};
			return typeof v === 'function' ? v.bind(t) : v;
		}
	});
}
const trigger = (sql: string) => db.prepare(`CREATE TRIGGER t883r ${sql}`).run();
const breakRows = (when = '1 = 1') => trigger(`BEFORE INSERT ON recipients WHEN ${when} BEGIN SELECT RAISE(ABORT, 'row write failed'); END`);

type Answer = { ok: true } | { ok: false; error: string; transport?: boolean };
function fake(answer: (to: string) => Answer = () => ({ ok: true })) {
	const sent: string[] = [];
	const provider: MailProvider = {
		id: 'smtp', label: 'Fake', maxBatch: 50,
		streams: { broadcast: 'b', transactional: 't' },
		capabilities: { tracking: false, suppressions: 'none', webhooks: false, inbound: false, domainApi: false, streams: false },
		async sendBatch(messages) {
			return messages.map((m) => {
				sent.push(m.to);
				const a = answer(m.to);
				return a.ok ? { ok: true as const, messageId: `f-${sent.length}` } : { ok: false as const, error: a.error, permanent: false, ...(a.transport ? { transport: true } : {}) };
			});
		},
		async check() {
			return { ok: true, summary: 'Fake is fine.', rows: [] };
		}
	};
	return { sent, cfg: { token: 'unused', provider, secret: 's', baseUrl: 'https://app.test', stream: 'b' } };
}
const accept = async (_t: string, msgs: unknown[]) => msgs.map(() => ({ ErrorCode: 0, Message: 'OK', MessageID: `mid-${Math.random()}` }));

beforeEach(async () => {
	vi.clearAllMocks();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	spies.sendBatch.mockReset().mockImplementation(accept);
	await db.batch(
		['DROP TRIGGER IF EXISTS t883r', 'DELETE FROM events', 'DELETE FROM recipients', 'DELETE FROM topic_optouts', 'DELETE FROM campaign_audiences', 'DELETE FROM campaigns', 'DELETE FROM list_members', 'DELETE FROM lists', 'DELETE FROM contacts',
			"DELETE FROM app_state WHERE key IN ('approved_senders', 'site_tracking_links')"].map((s) => db.prepare(s))
	);
});

const HELD = { held_at: '2026-01-01 00:00:00', held_reason: 'deliverability' };

describe('B1: a deliverability hold', () => {
	it('with no hold anywhere, Send now goes out as before', async () => {
		const l = await list('All', ['a@ourco.example']);
		const draft = await campaign({ list_id: l });
		const r = await send(sendFields(l, { draft_id: String(draft) }));
		expect(r.redirect).toBe(`/campaign/${draft}`);
		expect(await row(draft)).toMatchObject({ status: 'sent', recipient_count: 1, error: null });
	});

	it('Edit keeps it: the draft is refused by Send now (Send anyway included) until an admin releases it', async () => {
		const l = await list('All', ['a@ourco.example']);
		for (const held_reason of ['deliverability', null]) {
			const id = await campaign({ status: 'scheduled', scheduled_at: '2099-01-01 00:00:00', list_id: l, ...HELD, held_reason });
			expect((await reopenAsDraft(db, id)).ok).toBe(true);
			const r = await send(sendFields(l, { draft_id: String(id) }));
			expect(r.result?.data?.error).toBe(DRAFT_HELD_MESSAGE);
			expect(spies.sendBatch).not.toHaveBeenCalled();
			expect((await row(id)).status).toBe('draft');
			expect(await releaseHeldCampaign(db, id)).toBe(true);
			expect((await send(sendFields(l, { draft_id: String(id) }))).redirect).toBe(`/campaign/${id}`);
			spies.sendBatch.mockClear();
		}
	});

	it('scheduling the held draft is allowed, and the tick never sends it', async () => {
		const l = await list('All', ['a@ourco.example']);
		const id = await campaign({ list_id: l, ...HELD });
		const r = await send(sendFields(l, { draft_id: String(id), schedule_at: '2099-01-01T00:00:00Z' }));
		expect(r.redirect).toBe(`/campaign/${id}`);
		expect(await row(id)).toMatchObject({ status: 'scheduled', held_reason: 'deliverability' });
		await db.prepare("UPDATE campaigns SET scheduled_at = '2026-01-01 00:00:00' WHERE id = ?").bind(id).run();
		const f = fake();
		await processScheduledCampaigns(db, f.cfg);
		expect(f.sent).toEqual([]);
	});

	it('Duplicate keeps it; another campaign to the list is refused, sent or scheduled', async () => {
		const l = await list('All', ['a@ourco.example']);
		const free = await list('Free', ['b@ourco.example']);
		for (const status of ['scheduled', 'draft', 'canceled']) {
			const id = await campaign({ status, list_id: l, ...HELD });
			const copy = (await duplicateAsDraft(db, id))!;
			expect(await row(copy)).toMatchObject({ status: 'draft', ...HELD });
			await db.prepare('DELETE FROM campaigns WHERE id = ?').bind(copy).run();
			const by = await heldGroups(db, [l, free], null);
			expect(by).toEqual([{ list: 'All', id, subject: 'Hi', status }]);
			// The refusal names the campaign that holds the list, a canceled one included.
			expect(heldGroupsMessage(by)).toBe(`Deliverability hold on “All” from “Hi” (#${id}, ${status}): an admin releases it in Deliverability first.`);
			expect(await heldGroups(db, [l], id)).toEqual([]);
			for (const when of [{}, { schedule_at: '2099-01-01T00:00:00Z' }] as Record<string, string>[]) {
				expect((await send(sendFields(l, when))).result?.data).toMatchObject({ error: heldGroupsMessage(by), hold: by });
			}
			await db.prepare('DELETE FROM campaigns').run();
		}
		expect(spies.sendBatch).not.toHaveBeenCalled();
		// A hold for failed checks is the original's: the copy is checked again.
		const pf = await campaign({ status: 'scheduled', list_id: free, held_at: HELD.held_at, held_reason: 'preflight' });
		expect((await row((await duplicateAsDraft(db, pf))!)).held_at).toBeNull();
		expect((await send(sendFields(free))).redirect).toMatch(/^\/campaign\//);
	});

	it('the claim itself takes only a draft that is not held, whatever the hold', async () => {
		const l = await list('All', ['a@ourco.example']);
		const id = await campaign({ list_id: l });
		// The checks let this one through (not a deliverability hold); the claim does not.
		await db.prepare("UPDATE campaigns SET held_at = '2026-01-01 00:00:00', held_reason = 'preflight' WHERE id = ?").bind(id).run();
		const r = await send(sendFields(l, { draft_id: String(id) }));
		expect(r.result?.data?.error).toBe(DRAFT_HELD_MESSAGE);
		expect(spies.sendBatch).not.toHaveBeenCalled();
	});

	it('Compose and the campaign page say so for a draft and a canceled one', async () => {
		const id = await campaign({ ...HELD });
		const url = new URL(`https://app.test/compose?draft=${id}`);
		const d: any = await composeLoad({ platform: { env: envFor(db) }, url, params: {}, locals: { user: { id: 1, role: 'admin' } }, depends: () => {} } as any);
		expect(d.draft.held_at).toBe(HELD.held_at);
		for (const status of ['draft', 'canceled']) {
			await db.prepare('UPDATE campaigns SET status = ? WHERE id = ?').bind(status, id).run();
			expect((await page(id)).deliverabilityHold).toBe(true);
		}
		expect((await page(await campaign({}))).deliverabilityHold).toBe(false);
	});
});

async function page(id: number): Promise<any> {
	const url = new URL(`https://app.test/campaign/${id}`);
	return campaignLoad({ platform: { env: envFor(db) }, url, params: { id: String(id) }, locals: { user: { id: 1, role: 'admin' } }, depends: () => {} } as any);
}

describe('S1: Send now when something fails', () => {
	it('a row that could not be recorded: the campaign says so and the owner lands on it', async () => {
		const l = await list('All', ['a@ourco.example']);
		for (const draft of [null, await campaign({ list_id: l })]) {
			await breakRows();
			const r = await send(sendFields(l, { ...(draft ? { draft_id: String(draft) } : {}), resend_delay: '24h' }));
			await db.prepare('DROP TRIGGER t883r').run();
			const id = Number(r.redirect?.split('/').pop());
			expect(r.redirect).toBe(`/campaign/${id}`);
			const c = await row(id);
			expect(c).toMatchObject({ status: 'failed', resend_status: null });
			expect(c.error).toMatch(/took 1 email, but 1 could not be recorded/);
			expect(c.error).toMatch(/auto-resend to non-openers was not set up/);
		}
		expect(spies.sendBatch).toHaveBeenCalledTimes(2);
	});

	it('the final status write fails twice: nothing leads to a second send', async () => {
		const l = await list('All', ['a@ourco.example']);
		await trigger("BEFORE UPDATE ON campaigns WHEN NEW.status IN ('sent', 'failed') BEGIN SELECT RAISE(ABORT, 'no'); END");
		const r = await send(sendFields(l));
		expect(r.redirect).toMatch(/^\/campaign\/\d+$/);
		expect((await row(Number(r.redirect!.split('/').pop()))).status).toBe('sending');
		expect(spies.sendBatch).toHaveBeenCalledTimes(1);
	});

	it('a failure before the provider was asked leaves the draft a draft, and a new campaign is removed', async () => {
		const l = await list('All', ['a@ourco.example']);
		const draft = await campaign({ list_id: l });
		await trigger("BEFORE UPDATE OF topic_list_id ON campaigns WHEN OLD.status = 'sending' BEGIN SELECT RAISE(ABORT, 'no'); END");
		for (const f of [{ draft_id: String(draft) }, {}] as Record<string, string>[]) {
			const r = await send(sendFields(l, f));
			expect(r.result?.status).toBe(500);
			expect(r.result?.data?.error).toMatch(/^Not sent/);
		}
		expect(spies.sendBatch).not.toHaveBeenCalled();
		expect((await row(draft)).status).toBe('draft');
		expect(await count('SELECT COUNT(*) AS n FROM campaigns')).toBe(1);
		await db.prepare('DROP TRIGGER t883r').run();
		expect((await send(sendFields(l, { draft_id: String(draft) }))).redirect).toBe(`/campaign/${draft}`);
	});

	it('one-to-one: an unrecorded or unconfirmed email lands on the campaign; a refusal stays on the form', async () => {
		const direct = () => run(compose.direct!, event('/compose', 'direct', { subject: 'Hi', from: FROM, body_md: 'Hello', direct_to: 'pat@ourco.example' }));
		await breakRows();
		let r = await direct();
		await db.prepare('DROP TRIGGER t883r').run();
		expect((await row(Number(r.redirect!.split('/').pop()))).error).toMatch(/could not be recorded/);
		spies.sendBatch.mockImplementation(async () => [{ ErrorCode: -1, Message: 'Postmark request failed: timed out', Transport: true }]);
		r = await direct();
		expect(await row(Number(r.redirect!.split('/').pop()))).toMatchObject({ status: 'failed', error: 'Postmark request failed: timed out. 1 may have been sent: the provider did not confirm.' });
		spies.sendBatch.mockImplementation(async () => [{ ErrorCode: 406, Message: 'Inactive recipient' }]);
		r = await direct();
		expect(r.result?.data?.error).toBe('Postmark error: Inactive recipient');
	});

	it('two simultaneous Send now on one draft: one claim, one send', async () => {
		const l = await list('All', ['a@ourco.example']);
		const draft = await campaign({ list_id: l });
		const rs = await Promise.all([send(sendFields(l, { draft_id: String(draft) })), send(sendFields(l, { draft_id: String(draft) }))]);
		expect(rs.filter((r) => r.redirect)).toHaveLength(1);
		expect(rs.find((r) => r.result)!.result.data.error).toBe('This draft was already sent or scheduled.');
		expect(spies.sendBatch).toHaveBeenCalledTimes(1);
	});
});

describe('S2: a refused save, then the next one', () => {
	it('hands back the draft id and the audience without the deleted group; posting that saves', async () => {
		const keep = await list('Keep');
		const gone = await list('Gone');
		const draft = await campaign({ list_id: keep });
		await db.prepare('DELETE FROM lists WHERE id = ?').bind(gone).run();
		const r = await save({ draft_id: String(draft), subject: 'Edited', include_id: String(keep), exclude_id: String(gone) });
		expect(r.result?.data?.error).toBe(DRAFT_AUDIENCE_MISSING_MESSAGE);
		const v = r.result!.data.values;
		expect(v).toMatchObject({ draft_id: draft, subject: 'Edited', include_ids: [keep], exclude_ids: [] });
		expect((await row(draft)).subject).toBe('Hi');
		const again = await save({ draft_id: String(v.draft_id), subject: v.subject, include_id: v.include_ids.map(String), exclude_id: v.exclude_ids.map(String) });
		expect(again.redirect).toBe(`/compose?draft=${draft}&saved=1`);
		expect((await row(draft)).subject).toBe('Edited');
		expect(await count('SELECT COUNT(*) AS n FROM campaigns')).toBe(1);
	});
});

async function sentCampaign(fields: Record<string, unknown> = {}, emails = ['a@ourco.example']) {
	const id = await campaign({ status: 'sent', sent_at: '2026-01-01 00:00:00', recipient_count: emails.length, ...fields });
	for (const e of emails) await db.prepare("INSERT INTO recipients (campaign_id, contact_id, email, status, message_id) VALUES (?, ?, ?, 'accepted', ?)").bind(id, await contact(e), e, `m-${e}`).run();
	return id;
}

describe('S3: a page opened before the last resend', () => {
	it('is refused; a page that shows the last resend can resend on purpose', async () => {
		const id = await sentCampaign();
		expect((await resendNow(id, '')).redirect).toBe(`/campaign/${id}`);
		const { resent_at } = await row(id);
		expect(resent_at).toBeTruthy();
		const stale = await resendNow(id, '');
		expect(stale.result?.data?.error).toBe(RESEND_CHANGED_MESSAGE);
		const staleLater = await resendNow(id, '', { resend_when: '24h' });
		expect(staleLater.result?.data?.error).toBe(RESEND_CHANGED_MESSAGE);
		expect(spies.sendBatch).toHaveBeenCalledTimes(1);
		expect((await row(id)).resend_status).toBeNull();
		expect((await resendNow(id, resent_at)).redirect).toBe(`/campaign/${id}`);
		expect(spies.sendBatch).toHaveBeenCalledTimes(2);
	});

	it('two simultaneous claims: one wins', async () => {
		const id = await sentCampaign();
		const rs = await Promise.all([claimManualResend(db, id, { resentAt: null }), claimManualResend(db, id, { resentAt: null })]);
		expect(rs.filter((r) => r.ok)).toHaveLength(1);
	});
});

describe('S4: emails the provider never confirmed', () => {
	const flaky = (to: string): Answer => (to.startsWith('lost') ? { ok: false, error: 'timed out', transport: true } : to.startsWith('bad') ? { ok: false, error: 'refused' } : { ok: true });
	const who = ['ok@ourco.example', 'lost@ourco.example', 'bad@ourco.example'];
	const NOTE = /2 failed( on resend)?\. First error: .*\. 1 may have been sent: the provider did not confirm\.$/;

	it('scheduled, best-time and auto-resend say how many may have been sent', async () => {
		const l = await list('All', who);
		const f = fake(flaky);
		const plain = await campaign({ status: 'scheduled', scheduled_at: '2026-01-01 00:00:00', list_id: l });
		const best = await campaign({ status: 'scheduled', scheduled_at: '2026-01-01 00:00:00', list_id: l, best_time: 1 });
		await processScheduledCampaigns(db, f.cfg);
		expect((await row(plain)).error).toMatch(NOTE);
		await db.prepare("UPDATE recipients SET send_after = datetime('now', '-1 minute') WHERE campaign_id = ?").bind(best).run();
		await processBestTimeQueue(db, f.cfg);
		expect(await row(best)).toMatchObject({ status: 'sent', recipient_count: 1 });
		expect((await row(best)).error).toMatch(NOTE);
		const lost = await db.prepare("SELECT error FROM recipients WHERE campaign_id = ? AND email LIKE 'lost%'").bind(best).first<{ error: string }>();
		expect(lost!.error).toBe('timed out. It may have been sent: the provider did not confirm.');
	});

	it('Send now and Resend now too', async () => {
		const answer = async (_t: string, msgs: any[]) =>
			msgs.map((m) => (m.To.startsWith('lost') ? { ErrorCode: -1, Message: 'timed out', Transport: true } : m.To.startsWith('bad') ? { ErrorCode: 406, Message: 'refused' } : { ErrorCode: 0, Message: 'OK', MessageID: `m${Math.random()}` }));
		const l = await list('All', who);
		spies.sendBatch.mockImplementation(answer);
		const r = await send(sendFields(l));
		expect((await row(Number(r.redirect!.split('/').pop()))).error).toMatch(NOTE);
		await db.prepare('DELETE FROM contacts WHERE id NOT IN (SELECT contact_id FROM list_members)').run();
		const id = await campaign({ status: 'sent', sent_at: '2026-01-01 00:00:00' });
		await db.prepare("INSERT INTO recipients (campaign_id, contact_id, email, status, message_id) SELECT ?, id, email, 'accepted', 'x' || id FROM contacts").bind(id).run();
		await resendNow(id, '');
		expect((await row(id)).error).toMatch(NOTE);
	});
});

describe('S5 and S6: a resend that stopped', () => {
	it('an admin marks it as finished after 30 minutes; nothing is sent and old tabs stay refused', async () => {
		const id = await sentCampaign({ resend_status: 'sending' });
		await db.prepare("UPDATE campaigns SET resend_claimed_at = datetime('now', '-1 minute') WHERE id = ?").bind(id).run();
		const finish = (role: 'admin' | 'member') => run(campaignPage.finishResend!, event(`/campaign/${id}`, 'finishResend', {}, { id: String(id) }, { role }));
		expect((await page(id)).resendStopped).toBeNull();
		expect((await finish('admin')).result?.data?.error).toBe(RESEND_NOT_STOPPED_MESSAGE);
		await db.prepare("UPDATE campaigns SET resend_claimed_at = datetime('now', '-40 minutes') WHERE id = ?").bind(id).run();
		// One row of this resend, one of an earlier one: only the first counts.
		await db.prepare("INSERT INTO recipients (campaign_id, email, status, send_pass, sent_at) VALUES (?1, 'a@ourco.example', 'accepted', 'resend', datetime('now', '-39 minutes')), (?1, 'b@ourco.example', 'accepted', 'resend', datetime('now', '-3 days'))").bind(id).run();
		expect((await page(id)).resendStopped).toEqual({ recorded: 1 });
		expect((await stuckSends(db)).find((s) => s.id === id)).toMatchObject({ kind: 'resend', accepted: 1 });
		expect((await finish('member')).result?.status).toBe(403);
		expect((await finish('admin')).result).toMatchObject({ ok: true });
		expect(spies.sendBatch).not.toHaveBeenCalled();
		const c = await row(id);
		expect(c).toMatchObject({ resend_status: 'sent', resend_recipients: 1, resent_at: c.resend_claimed_at });
		expect((await stuckSends(db)).filter((s) => s.id === id)).toEqual([]);
		expect((await resendNow(id, '')).result?.data?.error).toBe(RESEND_CHANGED_MESSAGE);
	});

	it('one left from before the start time was kept is listed without a time and can be closed', async () => {
		const id = await sentCampaign({ resend_status: 'sending' });
		expect((await stuckSends(db)).find((s) => s.id === id)).toMatchObject({ kind: 'resend', at: null });
		expect((await run(campaignPage.finishResend!, event(`/campaign/${id}`, 'finishResend', {}, { id: String(id) }))).result?.ok).toBe(true);
		expect((await row(id)).resent_at).toBeTruthy();
	});

	it('a best-time queue that failed or stopped is marked on the page, and Duplicate works', async () => {
		const l = await list('All', ['a@ourco.example']);
		const id = await campaign({ status: 'scheduled', scheduled_at: '2026-01-01 00:00:00', list_id: l, best_time: 1 });
		await breakRows();
		const f = fake();
		await processScheduledCampaigns(db, f.cfg);
		await db.prepare('DROP TRIGGER t883r').run();
		expect((await row(id)).error).toMatch(/^Not sent: the best-time queue could not be built/);
		expect((await page(id)).queueStopped).toBe(true);
		const r = await run(campaignPage.duplicate!, event(`/campaign/${id}`, 'duplicate', {}, { id: String(id) }));
		const copy = Number(r.redirect!.split('=').pop());
		expect(await row(copy)).toMatchObject({ status: 'draft', best_time_queueing_since: null });
		await processBestTimeQueue(db, f.cfg);
		expect(f.sent).toEqual([]);
	});
});

describe('S7: a campaign scheduled meanwhile is not changed by a draft save', () => {
	it('Compose, the Data API and the assistant write nothing at all', async () => {
		const a = await list('A');
		const b = await list('B');
		const id = await campaign({ status: 'scheduled', scheduled_at: '2099-01-01 00:00:00', list_id: a, topic_list_id: a });
		const r = await save({ draft_id: String(id), subject: 'New', include_id: String(b), topic_id: '0' });
		expect(r.result?.data?.error).toBe('This draft was already sent or scheduled.');
		// The draft is scheduled between the read and the write.
		const racing = new Proxy(db, {
			get(t, k) {
				const v = (t as any)[k];
				if (k === 'batch') return async (s: D1PreparedStatement[]) => {
					await t.prepare("UPDATE campaigns SET status = 'scheduled' WHERE id = ?").bind(id).run();
					return t.batch(s);
				};
				return typeof v === 'function' ? v.bind(t) : v;
			}
		});
		await db.prepare("UPDATE campaigns SET status = 'draft' WHERE id = ?").bind(id).run();
		expect(await updateDraft(racing, id, { subject: 'New', audience: { include: [b], exclude: [] } })).toMatchObject({ ok: false, status: 409 });
		await db.prepare("UPDATE campaigns SET status = 'draft' WHERE id = ?").bind(id).run();
		const tool = campaignDraftTools.find((t) => t.name === 'update_campaign_draft') as any;
		await expect(tool.apply({ db: racing, user: { id: 1, role: 'admin' }, now: new Date(), baseUrl: 'https://app.test' }, { campaign_id: id, subject: 'New', include_list_ids: [b] })).rejects.toThrow(/no longer a draft/);
		expect(await row(id)).toMatchObject({ subject: 'Hi', list_id: a, topic_list_id: a });
		expect(await audience(id)).toEqual([{ list_id: a, mode: 'include' }]);
	});

	it('a failing audience write saves nothing; a new draft is not left half written', async () => {
		const a = await list('A');
		const id = await campaign({ list_id: a });
		await trigger("BEFORE INSERT ON campaign_audiences BEGIN SELECT RAISE(ABORT, 'no'); END");
		await expect(save({ draft_id: String(id), subject: 'New', include_id: String(a) })).rejects.toThrow();
		await expect(save({ subject: 'Fresh', include_id: String(a) })).rejects.toThrow();
		expect((await row(id)).subject).toBe('Hi');
		expect(await count('SELECT COUNT(*) AS n FROM campaigns')).toBe(1);
		await expect(writeIfDraft(db, 999999, [])).resolves.toBe(false);
	});
});

describe('N: smaller ones', () => {
	it('the best-time stamp is cleared when a claimed campaign is held or sent now', async () => {
		const l = await list('All', ['a@ourco.example']);
		const id = await campaign({ status: 'scheduled', scheduled_at: '2026-01-01 00:00:00', list_id: l, best_time: 1 });
		await claimScheduledCampaign(db, id);
		expect(await holdForAudience(db, id, 'sending')).toBe(true);
		expect((await row(id)).best_time_queueing_since).toBeNull();
		const draft = await campaign({ list_id: l, best_time_queueing_since: '2026-01-01 00:00:00' });
		await send(sendFields(l, { draft_id: String(draft) }));
		expect(await row(draft)).toMatchObject({ status: 'sent', best_time_queueing_since: null });
	});

	it('auto-resend: a database error before the provider was asked leaves it waiting; the next tick sends it', async () => {
		const id = await sentCampaign({ resend_status: 'pending', resend_at: '2026-01-02 00:00:00', body_html: `${HTML}{{company.name}}` });
		const f = fake();
		await processScheduledResends(failing(/company_metrics/, 1), f.cfg);
		expect(f.sent).toEqual([]);
		expect((await row(id)).resend_status).toBe('pending');
		await processScheduledResends(db, f.cfg);
		expect(f.sent).toEqual(['a@ourco.example']);
		expect((await row(id)).resend_status).toBe('sent');
	});

	it('a resend that went out is finished, not stopped, when the campaign write fails', async () => {
		const id = await sentCampaign({ resend_status: 'pending', resend_at: '2026-01-02 00:00:00' });
		const f = fake();
		await processScheduledResends(failing(/resend_subject = \?2/, 2), f.cfg);
		expect(f.sent).toHaveLength(1);
		expect(await row(id)).toMatchObject({ resend_status: 'sent', resend_recipients: 1, recipient_count: 2, error: null });
		// One short error only: the second try records it, counted once.
		const two = await sentCampaign({ resend_status: 'pending', resend_at: '2026-01-02 00:00:00' }, ['b@ourco.example']);
		await processScheduledResends(failing(/resend_subject = \?2/, 1), f.cfg);
		expect(await row(two)).toMatchObject({ resend_status: 'sent', resend_recipients: 1, recipient_count: 2, error: null });
	});

	it('when the provider refused everything, nothing says some may have been sent', async () => {
		const id = await sentCampaign({ resend_status: 'pending', resend_at: '2026-01-02 00:00:00' });
		await breakRows();
		await processScheduledResends(db, fake(() => ({ ok: false, error: 'refused' })).cfg);
		const c = await row(id);
		expect(c.resend_status).toBe('sent');
		expect(c.error).toMatch(/^The sending provider refused every email/);
		expect(c.error).not.toMatch(/may have/);
	});

	it('a partly recorded send is not published to the archive by itself', async () => {
		const l = await list('All', ['a@ourco.example', 'b@ourco.example']);
		const id = await campaign({ status: 'scheduled', scheduled_at: '2026-01-01 00:00:00', list_id: l, archive_after_send: 1 });
		await breakRows('(SELECT COUNT(*) FROM recipients WHERE campaign_id = NEW.campaign_id) >= 1');
		const f = fake();
		f.cfg.provider.maxBatch = 1;
		await processScheduledCampaigns(db, f.cfg);
		expect(await row(id)).toMatchObject({ status: 'sent', archive_published_at: null });
	});

	it('best time: opting out of any included topic list after queueing skips the person', async () => {
		const main = await list('Main');
		const topic = await list('Topic', ['ann@ourco.example', 'bob@ourco.example', 'eve@ourco.example']);
		await db.prepare('UPDATE lists SET public_topic = 1 WHERE id = ?').bind(topic).run();
		const id = await campaign({ status: 'scheduled', scheduled_at: '2026-01-02 00:00:00', list_id: main, best_time: 1 });
		await db.prepare("INSERT INTO campaign_audiences (campaign_id, list_id, mode, position) VALUES (?, ?, 'include', 1)").bind(id, topic).run();
		const f = fake();
		await processScheduledCampaigns(db, f.cfg);
		await db.prepare("INSERT INTO topic_optouts (contact_id, list_id) SELECT id, ? FROM contacts WHERE email LIKE 'ann%'").bind(topic).run();
		// An opt-out from before the send is the audience resolver's to decide, not the drain's.
		await db.prepare("INSERT INTO topic_optouts (contact_id, list_id, created_at) SELECT id, ?, '2025-12-01 00:00:00' FROM contacts WHERE email LIKE 'eve%'").bind(topic).run();
		await db.prepare("UPDATE recipients SET send_after = datetime('now', '-1 minute') WHERE campaign_id = ?").bind(id).run();
		const out = await processBestTimeQueue(db, f.cfg);
		expect(f.sent.sort()).toEqual(['bob@ourco.example', 'eve@ourco.example']);
		expect(out.dropped).toBe(1);
	});
});

describe('a held campaign: only an admin deletes it or changes who it goes to', () => {
	async function heldDraft() {
		const l = await list('All', ['a@ourco.example']);
		const other = await list('Other', ['b@ourco.example']);
		const id = await campaign({ list_id: l, ...HELD });
		return { l, other, id };
	}
	const tool = (name: string) => campaignDraftTools.find((t) => t.name === name) as any;
	const ctx = (role: 'admin' | 'member') => ({ db, user: { id: 1, role }, now: new Date(), baseUrl: 'https://app.test' });
	const del = (id: number, role: 'admin' | 'member') => run(campaignPage.deleteDraft!, event(`/campaign/${id}`, 'deleteDraft', {}, { id: String(id) }, { role }));

	it('Compose: a member may save other edits, not another audience; an admin may', async () => {
		const { l, other, id } = await heldDraft();
		const fields = (lists: number[], subject: string) => ({ draft_id: String(id), subject, include_id: lists.map(String) });
		expect((await save(fields([l], 'Edited'), { role: 'member' })).redirect).toBeTruthy();
		for (const r of [
			await save(fields([other], 'No'), { role: 'member' }),
			await save({ ...fields([l], 'No'), exclude_id: String(other) }, { role: 'member' }),
			await send(sendFields(other, { draft_id: String(id), schedule_at: '2099-01-01T00:00:00Z' }), { role: 'member' })
		]) expect(r.result?.data).toMatchObject({ error: HELD_ADMIN_ONLY, hold: [] });
		expect((await send(sendFields(other, { draft_id: String(id) }), { role: 'member' })).result?.data?.error).toBe(DRAFT_HELD_MESSAGE);
		expect(await row(id)).toMatchObject({ subject: 'Edited', list_id: l, status: 'draft' });
		expect((await save(fields([other], 'Admin'))).redirect).toBeTruthy();
		expect(await row(id)).toMatchObject({ subject: 'Admin', list_id: other, ...HELD });
	});

	it('the campaign page: a member cannot delete it, an admin can; an ordinary draft is unaffected', async () => {
		const { l, id } = await heldDraft();
		expect((await del(id, 'member')).result).toMatchObject({ status: 403, data: { error: HELD_ADMIN_ONLY } });
		expect(await row(id)).toBeTruthy();
		expect((await del(id, 'admin')).redirect).toBe('/campaigns');
		expect((await del(await campaign({ list_id: l }), 'member')).redirect).toBe('/campaigns');
	});

	it('the Data API: PATCH of the audience and DELETE answer 409; other fields still save', async () => {
		const { l, other, id } = await heldDraft();
		const k = await generateApiKey();
		const { token } = k;
		await db.prepare("INSERT INTO api_keys (label, token_hash, token_prefix, token_last4, scope) VALUES ('k883', ?, ?, ?, 'read_write')").bind(k.tokenHash, k.prefix, k.last4).run();
		const call = async (h: any, method: string, body?: unknown) => {
			const url = new URL(`https://app.test/api/v1/campaigns/${id}`);
			return (await h({ platform: { env: envFor(db) }, params: { id: String(id) }, url, locals: {}, request: new Request(url, { method, headers: { authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}) }) })) as Response;
		};
		for (const body of [{ list_id: other }, { audience: { include: [l], exclude: [other] } }]) {
			const res = await call(apiPatch, 'PATCH', body);
			expect(res.status).toBe(409);
			expect(((await res.json()) as any).error).toBe(HELD_ADMIN_ONLY);
		}
		expect((await call(apiPatch, 'PATCH', { subject: 'Patched', list_id: l })).status).toBe(200);
		expect((await call(apiDelete, 'DELETE')).status).toBe(409);
		expect(await row(id)).toMatchObject({ subject: 'Patched', list_id: l });
		await releaseHeldCampaign(db, id);
		expect((await call(apiDelete, 'DELETE')).status).toBe(204);
	});

	it('the assistant acts with its user’s role: update, undo of an update, undo of a created draft', async () => {
		const { l, other, id } = await heldDraft();
		const input = { campaign_id: id, include_list_ids: [other] };
		await expect(tool('update_campaign_draft').plan(ctx('member'), input)).rejects.toThrow(HELD_ADMIN_ONLY);
		await expect(tool('update_campaign_draft').apply(ctx('member'), input)).rejects.toThrow(HELD_ADMIN_ONLY);
		const done = await tool('update_campaign_draft').apply(ctx('admin'), input);
		expect((await row(id)).list_id).toBe(other);
		await expect(tool('update_campaign_draft').undo(ctx('member'), done.before, done.after)).rejects.toThrow(/Only an admin/);
		expect((await row(id)).list_id).toBe(other);
		await tool('update_campaign_draft').undo(ctx('admin'), done.before, done.after);
		expect((await row(id)).list_id).toBe(l);

		const made = await tool('create_campaign_draft').apply(ctx('member'), { subject: 'Made', body_markdown: 'Hello', list_id: l });
		const madeId = made.after.campaign_id;
		await db.prepare("UPDATE campaigns SET held_at = '2026-01-01 00:00:00', held_reason = 'deliverability' WHERE id = ?").bind(madeId).run();
		await expect(tool('create_campaign_draft').undo(ctx('member'), null, made.after)).rejects.toThrow(/was kept/);
		await tool('create_campaign_draft').undo(ctx('admin'), null, made.after);
		expect(await row(madeId)).toBeNull();
	});
});

describe('what a failed submit says', () => {
	it('an undo that changed nothing says Open the campaign', async () => {
		const l = await list('All', ['a@ourco.example']);
		const draft = await campaign({ list_id: l });
		await trigger("BEFORE UPDATE OF topic_list_id ON campaigns WHEN OLD.status = 'sending' BEGIN SELECT RAISE(ABORT, 'no'); END");
		// The undo finds nothing to change (its guard no longer matches): the row stays 'sending'.
		const stuck = new Proxy(db, {
			get(t, k) {
				const v = (t as any)[k];
				if (k === 'prepare') return (sql: string) => t.prepare(/SET status = 'draft', sent_at = NULL/.test(sql) ? sql.replace("status = 'sending'", "status = 'never'") : sql);
				return typeof v === 'function' ? v.bind(t) : v;
			}
		});
		const r = await send(sendFields(l, { draft_id: String(draft) }), { d: stuck });
		expect(r.result?.status).toBe(500);
		expect(r.result?.data).toMatchObject({ openCampaign: draft });
		expect(r.result?.data?.error).toMatch(/Open the campaign\.$/);
		expect(r.result?.data?.error).not.toMatch(/Try again/);
		expect(spies.sendBatch).not.toHaveBeenCalled();
	});

	it('a deleted draft says it was deleted, on save, schedule and Send now', async () => {
		const l = await list('All', ['a@ourco.example']);
		const id = String(await campaign({ list_id: l }));
		await db.prepare('DELETE FROM campaigns').run();
		for (const r of [
			await save({ draft_id: id, subject: 'Mine', include_id: String(l) }),
			await send(sendFields(l, { draft_id: id })),
			await send(sendFields(l, { draft_id: id, schedule_at: '2099-01-01T00:00:00Z' }))
		]) expect(r.result?.data?.error).toMatch(/^This draft was deleted/);
		expect(spies.sendBatch).not.toHaveBeenCalled();
	});
});

describe('together with the automation engine (#887)', () => {
	it('a campaign counts a refusal after an unclear try, and a request the runtime stopped', async () => {
		const l = await list('All', ['a@ourco.example', 'b@ourco.example', 'c@ourco.example']);
		spies.sendBatch.mockImplementation(async () => [
			{ ErrorCode: 403, Message: 'no', MaybeSent: true },
			{ ErrorCode: -1, Message: 'Postmark request failed: Too many subrequests.', Transport: true },
			{ ErrorCode: 429, Message: 'slow down' }
		]);
		const r = await send(sendFields(l));
		const c = await row(Number(r.redirect!.split('/').pop()));
		expect(c.status).toBe('failed');
		expect(c.error).toMatch(/^3 failed\. First error: no\. 2 may have been sent: the provider did not confirm\.$/);
	});

	it('the Dashboard shows interrupted sends, a stopped resend and late automations at once', async () => {
		await db.batch([
			db.prepare('DELETE FROM automation_enrollments'),
			db.prepare('DELETE FROM automations'),
			db.prepare("INSERT INTO app_state (key, value, updated_at) VALUES ('last_tick', '1', datetime('now')) ON CONFLICT(key) DO UPDATE SET updated_at = datetime('now')")
		]);
		const sending = await campaign({ status: 'sending', sent_at: '2026-01-01 00:00:00' });
		const resend = await sentCampaign({ resend_status: 'sending' });
		const a = await idOf("INSERT INTO automations (name, status) VALUES ('Late', 'active') RETURNING id");
		await db
			.prepare("INSERT INTO automation_enrollments (automation_id, contact_id, status, next_run_at) VALUES (?, (SELECT MIN(id) FROM contacts), 'active', datetime('now', '-40 minutes'))")
			.bind(a)
			.run();
		const d: any = await dashboardLoad({ url: new URL('https://app.test/'), locals: { user: null }, platform: { env: { DB: db } }, cookies: { get: () => undefined } } as any);
		expect(d.stuck.map((s: any) => [s.kind, s.id])).toEqual(expect.arrayContaining([['sending', sending], ['resend', resend]]));
		expect(d.automationLag).toMatch(/^1 automation step is running late/);
		expect(d.health.heartbeatStale).toBe(false);
		await db.batch([db.prepare('DELETE FROM automation_enrollments'), db.prepare('DELETE FROM automations')]);
	});
});
