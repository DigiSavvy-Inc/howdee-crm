// #884, after the review: re-adds on every create path, the unsubscribe page and one-click,
// opt-outs that survive a delete, lifting manual suppressions, topic opt-outs in counts, and the
// notice about people added back before the rules. Nothing here sends.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { deleteContactsByIds } from '../src/lib/server/contacts';
import { bulkResubscribe, bulkUnsubscribe, LIFT_MAX_REQUESTS } from '../src/lib/server/contact-bulk';
import { hasPriorOptOut, KEPT_OPTOUT_REASON } from '../src/lib/server/prior-optout';
import { unsubscribeCounts } from '../src/lib/server/reports/activity';
import { loadTiles, recentUnsubscribes } from '../src/lib/server/dashboard';
import { recentActivity } from '../src/lib/server/activity';
import { ingestMailEvent } from '../src/lib/server/mail-event-ingest';
import { audienceCount, recipientsForAudience } from '../src/lib/server/campaign-audience';
import { listEnrollPreview } from '../src/lib/server/automation-enroll';
import { createAutomation } from '../src/lib/server/automation-write';
import { blankField, emptyForm } from '../src/lib/forms';
import { createForm, getForm, type FormRow } from '../src/lib/server/forms';
import { handleSubmission } from '../src/lib/server/form-submit';
import { guessSubscribedColumn, unpickedStatusColumn } from '../src/lib/subscribed-cell';
import { signUnsub } from '../src/lib/server/token';
import { clearMxCache } from '../src/lib/server/hygiene';
import { postmarkProvider } from '../src/lib/server/mail';
import { resendProvider } from '../src/lib/server/mail';
import { earlierOptOutCountSql, dismissEarlierOptOuts, earlierOptOutNotice, earlierOptOuts } from '../src/lib/server/earlier-optouts';
import { toolByName } from '../src/lib/server/ai/tools';
import type { ToolContext, WriteTool } from '../src/lib/server/ai/tools/types';
import { POST as upsert } from '../src/routes/api/contacts/upsert/+server';
import { POST as ingest } from '../src/routes/api/ingest/+server';
import { POST as luma } from '../src/routes/api/luma/+server';
import { PATCH as patchContact } from '../src/routes/api/v1/contacts/[id]/+server';
import { actions as contactPage } from '../src/routes/contacts/[id]/+page.server';
import { selfResubscribe } from '../src/lib/server/unsubscribe-page';
import { confirmSubscription, requestConfirmation } from '../src/lib/server/double-optin';
import { generateApiKey } from '../src/lib/server/api-keys';
import { POST as oneClick } from '../src/routes/unsubscribe/one-click/+server';
import { actions as unsubActions } from '../src/routes/unsubscribe/+page.server';
import { actions as contactsActions } from '../src/routes/contacts/+page.server';
import { load as earlierLoad } from '../src/routes/contacts/earlier-opt-outs/+page.server';

const db = (env as any).DB as D1Database;
const INGEST_KEY = 'ingest-884-review';
const SECRET = 'secret-884';

/** Postmark's suppression endpoints; any other request answers a DNS question. */
let dumps: Record<string, { EmailAddress: string; SuppressionReason: string }[]> = {};
let deletes: { stream: string; emails: string[] }[] = [];
let refuse = new Set<string>();
let deleteDown = false;

beforeEach(async () => {
	dumps = {};
	deletes = [];
	refuse = new Set();
	deleteDown = false;
	vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const m = /\/message-streams\/([^/]+)\/suppressions(\/dump|\/delete)?$/.exec(url.pathname);
		if (m?.[2] === '/dump') return new Response(JSON.stringify({ Suppressions: dumps[m[1]] ?? [] }), { status: 200 });
		if (m?.[2] === '/delete') {
			const emails = (JSON.parse(String(init?.body)).Suppressions as { EmailAddress: string }[]).map((s) => s.EmailAddress);
			deletes.push({ stream: m[1], emails });
			if (deleteDown) return new Response('down', { status: 503 });
			return new Response(JSON.stringify({ Suppressions: emails.map((EmailAddress) => ({ EmailAddress, Status: refuse.has(EmailAddress) ? 'Failed' : 'Deleted' })) }), { status: 200 });
		}
		if (m) throw new Error('nothing may be suppressed here');
		return new Response(JSON.stringify({ Answer: [{ type: url.searchParams.get('type') === 'MX' ? 15 : 1 }] }), { status: 200 });
	});
	clearMxCache();
	// Child rows before contacts (foreign keys).
	await db.batch(
		[
			'DELETE FROM subscription_confirmations',
			'DELETE FROM automation_enrollment_events',
			'DELETE FROM automation_enrollments',
			'DELETE FROM automation_pending_triggers',
			'DELETE FROM events',
			'DELETE FROM recipients',
			'DELETE FROM unsubscribes',
			'DELETE FROM campaigns',
			'DELETE FROM automation_steps',
			'DELETE FROM automation_triggers',
			'DELETE FROM automations',
			'DELETE FROM topic_optouts',
			'DELETE FROM list_members',
			'DELETE FROM form_submissions',
			'DELETE FROM rate_limits',
			'DELETE FROM forms',
			'DELETE FROM lists',
			'DELETE FROM api_keys',
			'DELETE FROM contacts',
			"DELETE FROM app_state WHERE key = 'earlier_optouts_dismissed'"
		].map((s) => db.prepare(s))
	);
});
afterEach(() => {
	vi.unstubAllGlobals();
});

const one = async <T>(sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).first<T>())!;
const count = async (sql: string, ...binds: unknown[]) => (await one<{ n: number }>(sql, ...binds)).n;
const row = (email: string) => db.prepare('SELECT id, subscribed, confirm_pending FROM contacts WHERE email = ?').bind(email).first<{ id: number; subscribed: number; confirm_pending: number }>();
const sel = (ids: number[]) => ({ ok: true as const, ids, all: false, missing: 0 });
async function contact(email: string, subscribed = 1, extra: { pending?: number; created?: string; meta?: string } = {}): Promise<number> {
	return (
		await one<{ id: number }>(
			"INSERT INTO contacts (email, subscribed, confirm_pending, created_at, meta) VALUES (?, ?, ?, COALESCE(?, datetime('now')), ?) RETURNING id",
			email,
			subscribed,
			extra.pending ?? 0,
			extra.created ?? null,
			extra.meta ?? null
		)
	).id;
}
/** Opted out, then deleted. */
async function gone(email: string): Promise<void> {
	const id = await contact(email);
	await bulkUnsubscribe(db, sel([id]));
	await deleteContactsByIds(db, [id]);
}
const list = async (name: string, topic = false) =>
	(await one<{ id: number }>("INSERT INTO lists (name, kind, public_topic, topic_label) VALUES (?, 'list', ?, ?) RETURNING id", name, topic ? 1 : 0, topic ? name : null)).id;
const join = (listId: number, id: number) => db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(listId, id).run();

async function post(handler: (e: any) => any, path: string, body: unknown): Promise<any> {
	const url = `https://crm.test${path}`;
	const res: Response = await handler({
		request: new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${INGEST_KEY}` }, body: JSON.stringify(body) }),
		url: new URL(url),
		platform: { env: { DB: db, INGEST_KEY, SESSION_SECRET: SECRET } }
	});
	return JSON.parse(await res.text());
}
const formPost = (path: string, fields: Record<string, string>, extra: object = {}) => {
	const fd = new FormData();
	for (const [k, v] of Object.entries(fields)) fd.set(k, v);
	return { request: new Request(`https://crm.test${path}`, { method: 'POST', body: fd }), platform: { env: { DB: db, SESSION_SECRET: SECRET } }, ...extra } as any;
};
const createTool = () => toolByName('create_contact') as WriteTool;
const toolCtx = () => ({ db, baseUrl: 'https://crm.test', now: new Date(), mxLookup: async () => 'ok', user: { id: 1, github_login: 'op', role: 'admin' } }) as unknown as ToolContext;
const pm = () => postmarkProvider({ token: 't', broadcast: 'broadcast', transactional: 'outbound' });

describe('added again after opting out', () => {
	it('upsert creates them unsubscribed, and sending subscribed: true again does not turn them on', async () => {
		await gone('up@ourco.example');
		const body = { email: 'up@ourco.example', subscribed: true, first_name: 'Una' };
		expect(await post(upsert, '/api/contacts/upsert', body)).toMatchObject({ status: 'added', kept_unsubscribed: true });
		expect((await row('up@ourco.example'))!.subscribed).toBe(0);
		expect(await post(upsert, '/api/contacts/upsert', { ...body, first_name: 'Uma' })).toMatchObject({ status: 'updated', kept_unsubscribed: true });
		expect((await row('up@ourco.example'))!.subscribed).toBe(0);
		expect((await one<{ first_name: string }>("SELECT first_name FROM contacts WHERE email = 'up@ourco.example'")).first_name).toBe('Uma');
		// A recorded resubscribe works, and the next upsert changes nothing about it.
		await bulkResubscribe(db, sel([(await row('up@ourco.example'))!.id]));
		expect((await post(upsert, '/api/contacts/upsert', body)).kept_unsubscribed).toBeUndefined();
		expect((await row('up@ourco.example'))!.subscribed).toBe(1);
		expect(await hasPriorOptOut(db, 'up@ourco.example')).toBe(false);
	});

	it('a manual add, the form webhook and the assistant keep them unsubscribed', async () => {
		await gone('hand@ourco.example');
		await gone('hook@ourco.example');
		await gone('bot@ourco.example');
		const added: any = await contactsActions.addManual(formPost('/contacts?/addManual', { emails: 'hand@ourco.example\nnew@ourco.example' }));
		expect(added.keptUnsubscribed).toBe(1);
		expect((await row('hand@ourco.example'))!.subscribed).toBe(0);
		expect((await row('new@ourco.example'))!.subscribed).toBe(1);
		expect(await post(ingest, '/api/ingest', { email: 'hook@ourco.example', list: 'Hook' })).toMatchObject({ ok: true, kept_unsubscribed: true });
		expect((await row('hook@ourco.example'))!.subscribed).toBe(0);
		const out = await createTool().apply(toolCtx(), { email: 'bot@ourco.example' });
		expect(out.result).toMatchObject({ kept_unsubscribed: true });
		expect((await row('bot@ourco.example'))!.subscribed).toBe(0);
	});
});

describe('the unsubscribe page and one-click', () => {
	it('unsubscribe the contact after its address changed, and record a second opt-out after a resubscribe', async () => {
		const id = await contact('page-old@ourco.example');
		const token = await signUnsub(SECRET, { c: null, k: id, e: 'page-old@ourco.example' });
		await db.prepare("UPDATE contacts SET email = 'page-new@ourco.example' WHERE id = ?").bind(id).run();
		const res: any = await unsubActions.unsubscribeAll(formPost('/unsubscribe?/unsubscribeAll', { token }));
		expect(res).toMatchObject({ success: true });
		expect((await row('page-new@ourco.example'))!.subscribed).toBe(0);

		const b = await contact('click@ourco.example');
		const url = `https://crm.test/unsubscribe/one-click?t=${encodeURIComponent(await signUnsub(SECRET, { c: null, k: b, e: 'click@ourco.example' }))}`;
		const click = () => oneClick({ request: new Request(url, { method: 'POST' }), url: new URL(url), platform: { env: { DB: db, SESSION_SECRET: SECRET } } } as any);
		const open = () => count("SELECT COUNT(*) AS n FROM unsubscribes WHERE email = 'click@ourco.example' AND resubscribed_at IS NULL");
		expect((await click()).status).toBe(200);
		expect((await click()).status).toBe(200); // a provider's retry
		expect(await open()).toBe(1);
		await bulkResubscribe(db, sel([b]));
		expect(await open()).toBe(0);
		expect((await click()).status).toBe(200);
		expect((await row('click@ourco.example'))!.subscribed).toBe(0);
		expect(await open()).toBe(1);
	});
});

describe('S1: a hosted form without double opt-in', () => {
	async function form(): Promise<FormRow> {
		const id = await createForm(db, 'Plain form', null);
		const spec = emptyForm('Plain form');
		spec.fields.push({ ...blankField('consent', 'Yes, email me'), key: 'consent', required: false });
		spec.settings.double_optin = false;
		await db.prepare("UPDATE forms SET spec = ?, status = 'published' WHERE id = ?").bind(JSON.stringify(spec), id).run();
		return (await getForm(db, id))!;
	}
	const ctx = (n: number) => ({ origin: 'https://crm.test', crmOrigins: ['https://crm.test'], ip: `10.88.4.${n}`, baseUrl: 'https://crm.test', mxLookup: async () => 'ok' as const });

	it('creates an opted-out address unsubscribed without consent, and asks for a confirmation with it', async () => {
		const f = await form();
		await gone('no@ourco.example');
		await gone('yes@ourco.example');
		const r = await handleSubmission(db, { SESSION_SECRET: SECRET }, f, { answers: { email: 'no@ourco.example' } }, ctx(1));
		expect(r.ok).toBe(true);
		expect(await row('no@ourco.example')).toMatchObject({ subscribed: 0, confirm_pending: 0 });
		expect((await one<{ detail: string }>('SELECT detail FROM form_submissions WHERE id = ?', r.submissionId)).detail).toContain('kept unsubscribed: was unsubscribed before');
		// No provider is set up here, so no email leaves; the person still waits on a confirmation.
		await handleSubmission(db, { SESSION_SECRET: SECRET }, f, { answers: { email: 'yes@ourco.example', consent: 'on' } }, ctx(2));
		expect(await row('yes@ourco.example')).toMatchObject({ subscribed: 0, confirm_pending: 1 });
		// Someone new is subscribed at once, as before.
		await handleSubmission(db, { SESSION_SECRET: SECRET }, f, { answers: { email: 'fresh@ourco.example' } }, ctx(3));
		expect(await row('fresh@ourco.example')).toMatchObject({ subscribed: 1 });
	});
});

describe('S2: an opt-out survives a delete', () => {
	it('without a record, and at the current address; never for a pending or a subscribed contact', async () => {
		const bare = await contact('bare@ourco.example', 0);
		const moved = await contact('moved-old@ourco.example');
		await bulkUnsubscribe(db, sel([moved]));
		await db.prepare("UPDATE contacts SET email = 'moved-new@ourco.example' WHERE id = ?").bind(moved).run();
		const pending = await contact('pending@ourco.example', 0, { pending: 1 });
		const fine = await contact('fine@ourco.example');
		// Pending, but opted out under an older address: that opt-out is kept at the current one.
		const back = await contact('back-old@ourco.example');
		await bulkUnsubscribe(db, sel([back]));
		await db.prepare("UPDATE contacts SET email = 'back-new@ourco.example', confirm_pending = 1 WHERE id = ?").bind(back).run();
		await deleteContactsByIds(db, [bare, moved, pending, fine, back]);
		for (const e of ['bare', 'moved-old', 'moved-new', 'back-new']) expect(await hasPriorOptOut(db, `${e}@ourco.example`), e).toBe(true);
		for (const e of ['pending', 'fine']) expect(await hasPriorOptOut(db, `${e}@ourco.example`), e).toBe(false);
		// One record each: a contact with an open record at its address gets no second one.
		await gone('once@ourco.example');
		expect(await count("SELECT COUNT(*) AS n FROM unsubscribes WHERE email = 'once@ourco.example'")).toBe(1);
	});

	it('the kept record is in no unsubscribe number', async () => {
		await deleteContactsByIds(db, [await contact('quiet@ourco.example', 0)]);
		expect(await count('SELECT COUNT(*) AS n FROM unsubscribes WHERE reason = ?', KEPT_OPTOUT_REASON)).toBe(1);
		for (const by of ['reason', 'campaign'] as const) {
			const r = await unsubscribeCounts(db, { from: null, to: null } as any, by);
			expect(r.total.unsubs).toBe(0);
			expect(r.rows).toEqual([]);
		}
		expect((await loadTiles(db, [])).unsubscribes_30d).toBe(0);
		expect(await recentUnsubscribes(db)).toEqual([]);
		await bulkUnsubscribe(db, sel([await contact('real@ourco.example')])); // a real one is in the feed
		const feed = JSON.stringify(await recentActivity(db, { types: ['unsubscribe'] }));
		expect(feed).toContain('real@ourco.example');
		expect(feed).not.toContain('quiet@ourco.example');
	});

	it('an opt-out from before an earlier delete still holds when the re-added contact is deleted', async () => {
		await gone('twice@ourco.example');
		await db.prepare("UPDATE unsubscribes SET created_at = '2026-01-01 00:00:00' WHERE email = 'twice@ourco.example'").run();
		await deleteContactsByIds(db, [await contact('twice@ourco.example')]); // subscribed, nothing recorded
		expect(await hasPriorOptOut(db, 'twice@ourco.example')).toBe(true);
	});
});

describe("S3: an operator's resubscribe lifts manual suppressions", () => {
	it('on every stream, 50 per request, never a bounce, and reads the status of each address', async () => {
		const ids: number[] = [];
		dumps = { broadcast: [], outbound: [] };
		for (let i = 0; i < 60; i++) {
			ids.push(await contact(`m${i}@ourco.example`, 0));
			dumps.broadcast.push({ EmailAddress: `m${i}@ourco.example`, SuppressionReason: 'ManualSuppression' });
		}
		dumps.outbound.push({ EmailAddress: 'm0@ourco.example', SuppressionReason: 'ManualSuppression' });
		const hard = await contact('hard@ourco.example', 0);
		dumps.broadcast.push({ EmailAddress: 'hard@ourco.example', SuppressionReason: 'ManualSuppression' });
		dumps.outbound.push({ EmailAddress: 'hard@ourco.example', SuppressionReason: 'SpamComplaint' });
		refuse.add('m1@ourco.example');
		const out: any = await bulkResubscribe(db, sel([...ids, hard]), { postmark: pm() });
		expect(deletes.map((d) => [d.stream, d.emails.length])).toEqual([['broadcast', 50], ['broadcast', 10], ['outbound', 1]]);
		expect(deletes.flatMap((d) => d.emails)).not.toContain('hard@ourco.example');
		expect((await row('hard@ourco.example'))!.subscribed).toBe(0);
		expect(out.message).toContain('59 manual suppressions lifted in Postmark');
		expect(out.message).toContain('1 still suppressed in Postmark');

		// Someone who is subscribed already: a suppression may be a new opt-out, so it stays.
		refuse.clear();
		deletes = [];
		dumps = { broadcast: [{ EmailAddress: 'm1@ourco.example', SuppressionReason: 'ManualSuppression' }] };
		const again: any = await bulkResubscribe(db, sel([ids[1]]), { postmark: pm() });
		expect(deletes).toEqual([]);
		expect(again.message).toBe('Resubscribed 0 · 1 already subscribed');
		await bulkResubscribe(db, { ...sel([ids[1]]), all: true }, { postmark: pm() });
		expect(deletes).toEqual([]);
	});

	it('is bounded, stops when the provider is down, and the people are still resubscribed', async () => {
		const many = Array.from({ length: 400 }, (_, i) => `b${i}@ourco.example`);
		const capped = await pm().suppressions!.removeMany(many, 'broadcast', 2);
		expect(capped.requests).toBe(2);
		expect(capped.removed).toHaveLength(100);
		expect(LIFT_MAX_REQUESTS).toBeLessThanOrEqual(100);
		deletes = [];
		deleteDown = true;
		expect(await pm().suppressions!.removeMany(many, 'broadcast')).toEqual({ removed: [], requests: 3 });
		const id = await contact('down@ourco.example', 0);
		dumps = { broadcast: [{ EmailAddress: 'down@ourco.example', SuppressionReason: 'ManualSuppression' }] };
		const out: any = await bulkResubscribe(db, sel([id]), { postmark: pm() });
		expect(out.message).toContain('1 still suppressed in Postmark');
		expect((await row('down@ourco.example'))!.subscribed).toBe(1);
	});

	it('names Resend, whose list the app does not read', async () => {
		const id = await contact('rs@ourco.example', 0);
		const out: any = await bulkResubscribe(db, sel([id]), { postmark: resendProvider({ apiKey: 'k' } as any) });
		expect(out.message).toBe('Resubscribed 1 · Resend keeps its own suppression list, which was not checked or changed');
	});
});

describe('migration 0161', () => {
	const NOTE = 'Resubscribed via the unsubscribe page 2026-02-01 10:00 UTC';
	const ins = (contactId: number | null, email: string, detail: string | null = null) =>
		db.prepare("INSERT INTO unsubscribes (contact_id, email, detail, created_at) VALUES (?, ?, ?, '2026-01-01 00:00:00')").bind(contactId, email, detail).run();
	async function migrate(): Promise<void> {
		const m = ((env as any).TEST_MIGRATIONS as { name: string; queries: string[] }[]).find((x) => x.name.startsWith('0161'))!;
		const updates = m.queries.filter((x) => /^\s*(--.*\n\s*)*UPDATE/.test(x));
		expect(updates).toHaveLength(2);
		for (const q of updates) await db.prepare(q).run();
	}
	const open = async (email: string) =>
		(await db.prepare('SELECT resubscribed_at IS NULL AS o FROM unsubscribes WHERE email = ? ORDER BY id').bind(email).all<{ o: number }>()).results.map((r) => r.o);

	it('a page resubscribe of the same contact counts, up to the noted record; addresses are lowercased', async () => {
		const id = await contact('same@ourco.example');
		await ins(id, ' Same@Ourco.example');
		await ins(id, 'same@ourco.example', NOTE);
		await ins(id, 'same@ourco.example');
		const out = await contact('out@ourco.example', 0);
		await ins(out, 'out@ourco.example', NOTE); // unsubscribed now
		await migrate();
		expect(await open('same@ourco.example')).toEqual([0, 0, 1]);
		expect(await open('out@ourco.example')).toEqual([1]);
	});

	it('a deleted contact who was imported again is not marked', async () => {
		await ins(null, 'imported@ourco.example');
		await contact('imported@ourco.example');
		await migrate();
		expect(await open('imported@ourco.example')).toEqual([1]);
	});

	it('nor one who came back, opted out again without a record, was deleted and imported again', async () => {
		await ins(null, 'again@ourco.example', NOTE);
		await contact('again@ourco.example');
		await migrate();
		expect(await open('again@ourco.example')).toEqual([1]);
	});

	it('a confirmed double opt-in of the current contact counts, an older one does not', async () => {
		for (const [email, at] of [['after@ourco.example', '2026-01-02 00:00:00'], ['before@ourco.example', '2025-12-01 00:00:00']]) {
			const id = await contact(email);
			await ins(id, email);
			await db
				.prepare("INSERT INTO subscription_confirmations (contact_id, email, token_hash, expires_at, confirmed_at) VALUES (?, ?, ?, '2027-01-01 00:00:00', ?)")
				.bind(id, email, `h-${email}`, at)
				.run();
		}
		await migrate();
		expect(await open('after@ourco.example')).toEqual([0]);
		expect(await open('before@ourco.example')).toEqual([1]);
	});
});

describe('second review', () => {
	const admin = { locals: { user: { id: 7, role: 'admin' } } };
	it('Luma and CSV re-adds stay unsubscribed', async () => {
		await gone('luma@ourco.example');
		await gone('csv@ourco.example');
		const LUMA = 'whsec_884';
		const body = JSON.stringify({ type: 'guest.registered', data: { email: 'luma@ourco.example', name: 'Lu Ma', approval_status: 'approved' } });
		const t = String(Math.floor(Date.now() / 1000));
		const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(LUMA), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
		const sig = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${body}`)))].map((b) => b.toString(16).padStart(2, '0')).join('');
		const url = 'https://crm.test/api/luma';
		const res = await luma({
			request: new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', 'webhook-signature': `t=${t},v1=${sig}` }, body }),
			url: new URL(url),
			platform: { env: { DB: db, LUMA_WEBHOOK_SECRET: LUMA, DEFAULT_LIST_NAME: 'News' } }
		} as any);
		expect(await res.json()).toMatchObject({ kept_unsubscribed: true });
		expect((await row('luma@ourco.example'))!.subscribed).toBe(0);

		const fd = new FormData();
		fd.set('file', new File(['email,subscribed\ncsv@ourco.example,yes\ncsv-new@ourco.example,yes'], 'again.csv', { type: 'text/csv' }));
		fd.set('email_col', 'email');
		fd.set('subscribed_col', 'subscribed');
		fd.set('list_name', 'Again');
		const out: any = await contactsActions.import({ request: new Request('https://crm.test/contacts?/import', { method: 'POST', body: fd }), platform: { env: { DB: db } } } as any);
		expect(out.subscription.keptUnsubscribed).toBe(1);
		expect((await row('csv@ourco.example'))!.subscribed).toBe(0);
		expect((await row('csv-new@ourco.example'))!.subscribed).toBe(1);
	});

	it('a page resubscribe before the delete lets them be added again', async () => {
		const id = await contact('page@ourco.example');
		await bulkUnsubscribe(db, sel([id]));
		const r = await selfResubscribe(db, null, { c: null, k: id, e: 'page@ourco.example' }, { resubscribe: true } as any);
		expect(r.ok).toBe(true);
		await deleteContactsByIds(db, [id]);
		expect((await post(upsert, '/api/contacts/upsert', { email: 'page@ourco.example' })).kept_unsubscribed).toBeUndefined();
		expect((await row('page@ourco.example'))!.subscribed).toBe(1);
	});

	it('a full double opt-in confirm after a delete subscribes them and ends the opt-out', async () => {
		await gone('doi@ourco.example');
		let text = '';
		const deliver = (async (_db: unknown, o: { textTemplate: string }) => ((text = o.textTemplate), { accepted: 1, firstError: null, results: [] })) as any;
		const doiEnv = { POSTMARK_TOKEN: 'pm-test', POSTMARK_FROM: 'team@ourco.example', POSTMARK_STREAM: 'broadcast', SESSION_SECRET: SECRET } as any;
		await requestConfirmation(db, doiEnv, { email: 'doi@ourco.example', intent: {}, source: 'form' }, { baseUrl: 'https://crm.test', deliver });
		expect(await row('doi@ourco.example')).toMatchObject({ subscribed: 0, confirm_pending: 1 });
		const token = /\/confirm\/([A-Za-z0-9_-]+)/.exec(text)![1];
		expect((await confirmSubscription(db, doiEnv, token)).ok).toBe(true);
		expect(await row('doi@ourco.example')).toMatchObject({ subscribed: 1, confirm_pending: 0 });
		expect(await hasPriorOptOut(db, 'doi@ourco.example')).toBe(false);
	});

	it("deleting a subscribed contact leaves an opt-out that isn't its own", async () => {
		const id = await contact('mine@ourco.example', 1, { created: '2026-01-01 00:00:00' });
		await db.prepare("INSERT INTO unsubscribes (contact_id, email, created_at) VALUES (NULL, 'mine@ourco.example', '2026-02-01 00:00:00')").run();
		await deleteContactsByIds(db, [id]);
		expect(await hasPriorOptOut(db, 'mine@ourco.example')).toBe(true);
	});

	it('changing an address to an opted-out one unsubscribes the contact and says so, on every path', async () => {
		const k = await generateApiKey();
		await db.prepare("INSERT INTO api_keys (label, token_hash, token_prefix, token_last4, scope) VALUES ('r884', ?, ?, ?, 'read_write')").bind(k.tokenHash, k.prefix, k.last4).run();
		for (const p of ['page', 'patch', 'upsert', 'bot']) await gone(`taken-${p}@ourco.example`);

		const a = await contact('a-page@ourco.example');
		const saved: any = await contactPage.updateDetails({ ...formPost('/contacts/1?/updateDetails', { email: 'taken-page@ourco.example' }, admin), params: { id: String(a) } });
		expect(saved.detailNote).toContain('unsubscribed before');
		expect((await row('taken-page@ourco.example'))!.subscribed).toBe(0);
		const same: any = await contactPage.updateDetails({ ...formPost('/contacts/1?/updateDetails', { email: 'taken-page@ourco.example', name: 'A' }, admin), params: { id: String(a) } });
		expect(same.detailNote).toBeNull();

		const b = await contact('a-patch@ourco.example');
		const url = `https://crm.test/api/v1/contacts/${b}`;
		const patch = (body: unknown) =>
			patchContact({ request: new Request(url, { method: 'PATCH', headers: { 'content-type': 'application/json', authorization: `Bearer ${k.token}` }, body: JSON.stringify(body) }), url: new URL(url), params: { id: String(b) }, platform: { env: { DB: db } } } as any);
		expect(await (await patch({ email: 'taken-patch@ourco.example', subscribed: true })).json()).toMatchObject({ kept_unsubscribed: true, data: { subscribed: false } });
		await patch({ subscribed: true }); // a write of its own is a recorded resubscribe
		expect((await row('taken-patch@ourco.example'))!.subscribed).toBe(1);

		await contact('a-upsert@ourco.example');
		expect(await post(upsert, '/api/contacts/upsert', { email: 'a-upsert@ourco.example', new_email: 'taken-upsert@ourco.example' })).toMatchObject({ kept_unsubscribed: true });
		expect((await row('taken-upsert@ourco.example'))!.subscribed).toBe(0);

		const d = await contact('a-bot@ourco.example', 1);
		const out = await (toolByName('update_contact') as WriteTool).apply(toolCtx(), { contact_id: d, email: 'taken-bot@ourco.example' });
		expect(out.result).toMatchObject({ kept_unsubscribed: true });
		expect((await row('taken-bot@ourco.example'))!.subscribed).toBe(0);

		// An address nobody opted out of changes nothing.
		const e = await contact('a-free@ourco.example');
		await contactPage.updateDetails({ ...formPost('/contacts/1?/updateDetails', { email: 'free@ourco.example' }, admin), params: { id: String(e) } });
		expect((await row('free@ourco.example'))!.subscribed).toBe(1);
	});

	it("undoing the assistant's unsubscribe ends only its own record and lifts nothing", async () => {
		await db.prepare("INSERT INTO unsubscribes (contact_id, email, reason, created_at) VALUES (NULL, 'undo@ourco.example', 'older', '2026-01-01 00:00:00')").run();
		const id = await contact('undo@ourco.example');
		const tool = toolByName('unsubscribe_contacts') as WriteTool;
		const done = await tool.apply(toolCtx(), { contact_ids: [id] });
		dumps = { broadcast: [{ EmailAddress: 'undo@ourco.example', SuppressionReason: 'ManualSuppression' }] };
		await tool.undo!({ ...toolCtx(), postmark: { token: 't', stream: 'broadcast', txStream: 'outbound' } } as any, done.before, done.after);
		expect((await row('undo@ourco.example'))!.subscribed).toBe(1);
		expect(deletes).toEqual([]);
		const open = (await db.prepare("SELECT reason FROM unsubscribes WHERE email = 'undo@ourco.example' AND resubscribed_at IS NULL").all<{ reason: string }>()).results;
		expect(open).toEqual([{ reason: 'older' }]);
	});
});

describe('S4: a column named status', () => {
	it('is picked only when every filled cell is a clear yes or no', () => {
		const h = ['email', 'Status'];
		expect(guessSubscribedColumn(h, [{ Status: 'subscribed' }, { Status: '' }, { Status: 'No' }])).toBe('Status');
		expect(guessSubscribedColumn(h, [{ Status: 'subscribed' }, { Status: 'shipped' }])).toBeNull();
		expect(guessSubscribedColumn(h, [{ Status: '' }])).toBeNull();
		expect(guessSubscribedColumn(['email', 'subscribed', 'status'], [])).toBe('subscribed');
		expect(unpickedStatusColumn(h, '')).toBe('Status');
		expect(unpickedStatusColumn(h, 'Status')).toBeNull();
	});
});

describe('S5: a superseded record is not "already recorded"', () => {
	it('a complaint after a resubscribe is recorded again, for both contacts it is about', async () => {
		const a = await contact('shared@ourco.example');
		const camp = (await one<{ id: number }>("INSERT INTO campaigns (subject, body_md, body_html, from_email, status) VALUES ('s', 'm', 'h', 'f@ourco.example', 'sent') RETURNING id")).id;
		const rec = (await one<{ id: number }>("INSERT INTO recipients (campaign_id, contact_id, email, status, message_id) VALUES (?, ?, 'shared@ourco.example', 'accepted', 'm-r') RETURNING id", camp, a)).id;
		await db.prepare("UPDATE contacts SET email = 'moved@ourco.example' WHERE id = ?").bind(a).run();
		const b = await contact('shared@ourco.example');
		const complain = (n: number) =>
			ingestMailEvent(db, {
				payload: { RecordType: 'SpamComplaint', MessageID: 'm-r', Email: 'shared@ourco.example', ID: n },
				type: 'spam',
				messageId: 'm-r',
				email: 'shared@ourco.example',
				recipient: { id: rec, campaign_id: camp, contact_id: a, email: 'shared@ourco.example' },
				label: 'test'
			});
		const open = () => count("SELECT COUNT(*) AS n FROM unsubscribes WHERE email = 'shared@ourco.example' AND resubscribed_at IS NULL");
		await complain(1);
		expect([(await row('moved@ourco.example'))!.subscribed, (await row('shared@ourco.example'))!.subscribed]).toEqual([0, 0]);
		expect(await open()).toBe(1);
		await bulkResubscribe(db, sel([a, b]));
		expect(await open()).toBe(0);
		await complain(2);
		expect(await open()).toBe(1);
	});
});

describe('S6: topic opt-outs in counts and list enrolment', () => {
	it('the audience count equals who is mailed, and enrolling the list skips them', async () => {
		const topic = await list('News', true);
		const other = await list('Other');
		const [a, b, c] = [await contact('t-a@ourco.example'), await contact('t-b@ourco.example'), await contact('t-c@ourco.example')];
		for (const id of [a, b, c]) await join(topic, id);
		await join(other, b);
		for (const id of [a, b]) await db.prepare('INSERT INTO topic_optouts (contact_id, list_id) VALUES (?, ?)').bind(id, topic).run();
		for (const audience of [{ include: [topic], exclude: [] }, { include: [topic, other], exclude: [] }]) {
			expect(await audienceCount(db, audience)).toBe((await recipientsForAudience(db, audience)).length);
		}
		expect(await audienceCount(db, { include: [topic], exclude: [] })).toBe(1);
		const made = await createAutomation(db, { name: 'Enrol 884', triggers: [], reentry: 'once' }, { kind: 'system' });
		if (!made.ok) throw new Error(made.error);
		const aid = made.data.automation_id;
		await db.prepare("INSERT INTO automation_steps (automation_id, position, type, delay_before_seconds, subject, body_md, from_email) VALUES (?, 0, 'email', 3600, 'Hi', 'Hello', 'team@ourco.example')").bind(aid).run();
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();
		expect(await listEnrollPreview(db, aid, topic)).toMatchObject({ ok: true, members: 3, eligible: 1, will_enroll: 1 });
	});
});

describe('S8: custom fields that did not fit are named', () => {
	it('in the form webhook log and the assistant result', async () => {
		await contact('full@ourco.example', 1, { meta: JSON.stringify({ notes: 'a'.repeat(7950) }) });
		await post(ingest, '/api/ingest', { email: 'full@ourco.example', list: 'Hook', budget: 'b'.repeat(300) });
		const log = await one<{ detail: string }>("SELECT detail FROM webhook_events WHERE email = 'full@ourco.example' ORDER BY id DESC LIMIT 1");
		expect(log.detail).toContain('custom fields not saved');
		expect(log.detail).toContain('budget');
		const out = await (toolByName('update_contact') as WriteTool).apply(toolCtx(), { contact_id: (await row('full@ourco.example'))!.id, custom_fields: { plan: 'p'.repeat(300) } });
		expect(out.result).toMatchObject({ fields_not_saved: ['plan'] });
	});
});

describe('the notice about people added back before the rules', () => {
	const old = (email: string) => db.prepare("INSERT INTO unsubscribes (contact_id, email, reason, created_at) VALUES (NULL, ?, 'Too many emails', '2026-01-01 00:00:00')").bind(email).run();
	const admin = { locals: { user: { id: 7, role: 'admin' } } };

	it('counts and lists them, leaves out everyone else, and changes nobody', async () => {
		for (const e of ['back', 'agreed', 'still-out', 'nobody']) await old(`${e}@ourco.example`);
		const back = await contact('back@ourco.example');
		await contact('still-out@ourco.example', 0);
		await contact('never@ourco.example');
		const agreed = await contact('agreed@ourco.example');
		// Opted out and came back within one contact's life: not from before a delete.
		const live = await contact('live@ourco.example');
		await bulkUnsubscribe(db, sel([live]));
		await db.prepare('UPDATE contacts SET subscribed = 1 WHERE id = ?').bind(live).run();
		expect(await earlierOptOutNotice(db)).toEqual({ count: 2, atLeast: false });
		expect(await earlierOptOutNotice(db, 2)).toMatchObject({ atLeast: true });
		await bulkResubscribe(db, sel([agreed])); // subscribed already: this records that they agreed
		expect(await earlierOptOutNotice(db)).toEqual({ count: 1, atLeast: false });
		const page: any = await earlierLoad({ ...admin, platform: { env: { DB: db } } } as any);
		expect(page.rows).toMatchObject([{ id: back, email: 'back@ourco.example', reason: 'Too many emails', opted_out_at: '2026-01-01 00:00:00' }]);
		expect((await row('back@ourco.example'))!.subscribed).toBe(1);
	});

	it('is for admins, and a dismissal hides it but keeps the list', async () => {
		await old('back@ourco.example');
		await contact('back@ourco.example');
		const member = { locals: { user: { id: 8, role: 'member' } } };
		expect(await contactsActions.dismissEarlierOptOuts(formPost('/contacts?/dismissEarlierOptOuts', {}, member))).toMatchObject({ status: 403 });
		await expect(earlierLoad({ ...member, platform: { env: { DB: db } } } as any)).rejects.toMatchObject({ status: 403 });
		expect(await earlierOptOutNotice(db)).toEqual({ count: 1, atLeast: false });
		await contactsActions.dismissEarlierOptOuts(formPost('/contacts?/dismissEarlierOptOuts', {}, admin));
		expect(await earlierOptOutNotice(db)).toBeNull();
		expect((await earlierOptOuts(db)).rows).toHaveLength(1);
		await dismissEarlierOptOuts(db, 7); // twice is fine
	});

	it('reads only the small index and looks each contact up by address', async () => {
		const plan = (await db.prepare(`EXPLAIN QUERY PLAN ${earlierOptOutCountSql()}`).all<{ detail: string }>()).results.map((r) => r.detail).join('\n');
		expect(plan).toContain('idx_unsubscribes_open_kept');
		expect(plan).toMatch(/SEARCH c USING/);
		expect(plan).not.toMatch(/SCAN c\b/);
	});
});
