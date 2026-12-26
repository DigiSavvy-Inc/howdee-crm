// #884: consent and data gaps from the 2026-12-24 audit. One test per item; each fails on the
// code before the fix.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { unsubscribeAll } from '../src/lib/server/unsubscribe';
import { ingestMailEvent } from '../src/lib/server/mail-event-ingest';
import { deleteContactsByIds } from '../src/lib/server/contacts';
import { bulkResubscribe, bulkUnsubscribe, findGroup } from '../src/lib/server/contact-bulk';
import { applyContactFields, applyContactMeta, applyMemberships } from '../src/lib/server/contact-write';
import { publicTopics } from '../src/lib/server/topics';
import { recipientsForList } from '../src/lib/server/segments';
import { autoEnroll } from '../src/lib/server/automations';
import { createAutomation } from '../src/lib/server/automation-write';
import { requestConfirmation } from '../src/lib/server/double-optin';
import { clearMxCache } from '../src/lib/server/hygiene';
import { generateApiKey } from '../src/lib/server/api-keys';
import { lumaAnswerTags } from '../src/lib/server/luma-tags';
import { checkBulkFilter } from '../src/lib/server/bulk-filter-check';
import { POST as createContactApi } from '../src/routes/api/v1/contacts/+server';
import { POST as bulkApi } from '../src/routes/api/v1/contacts/bulk/+server';
import { POST as ingest } from '../src/routes/api/ingest/+server';
import { actions as contactsActions } from '../src/routes/contacts/+page.server';

const db = (env as any).DB as D1Database;
const realFetch = globalThis.fetch;
const NOW = new Date('2026-12-24T12:00:00Z');
const INGEST_KEY = 'ingest-884-key';

beforeEach(async () => {
	// Every domain has a mail server (hygiene asks DNS over HTTPS); nothing reaches a network.
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		return new Response(JSON.stringify({ Answer: [{ type: url.searchParams.get('type') === 'MX' ? 15 : 1 }] }), { status: 200 });
	}) as typeof fetch;
	clearMxCache();
	// Child rows before contacts (foreign keys).
	await db.batch([
		db.prepare('DELETE FROM subscription_confirmations'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM unsubscribes'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM topic_optouts'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM api_keys'),
		db.prepare('DELETE FROM contacts')
	]);
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

const one = async <T>(sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).first<T>())!;
const count = async (sql: string, ...binds: unknown[]) => (await one<{ n: number }>(sql, ...binds)).n;
const subscribedOf = async (id: number) => (await one<{ subscribed: number }>('SELECT subscribed FROM contacts WHERE id = ?', id)).subscribed;

async function contact(email: string, extra: { subscribed?: number; pending?: number; meta?: string } = {}): Promise<number> {
	return (
		await one<{ id: number }>(
			'INSERT INTO contacts (email, subscribed, confirm_pending, meta) VALUES (?, ?, ?, ?) RETURNING id',
			email,
			extra.subscribed ?? 1,
			extra.pending ?? 0,
			extra.meta ?? null
		)
	).id;
}
async function group(name: string, kind: string, topic = false): Promise<number> {
	return (await one<{ id: number }>('INSERT INTO lists (name, kind, public_topic, topic_label) VALUES (?, ?, ?, ?) RETURNING id', name, kind, topic ? 1 : 0, topic ? name : null)).id;
}
async function listAutomation(listId: number): Promise<number> {
	const made = await createAutomation(db, { name: 'Welcome 884', triggers: [{ type: 'list_added', list_id: listId }], reentry: 'once' }, { kind: 'system' });
	if (!made.ok) throw new Error(made.error);
	const aid = made.data.automation_id;
	await db
		.prepare(
			`INSERT INTO automation_steps (automation_id, position, type, delay_before_seconds, subject, body_md, from_email)
			 VALUES (?, 0, 'email', 3600, 'Hi', 'Hello', 'team@ourco.example')`
		)
		.bind(aid)
		.run();
	await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();
	return aid;
}
async function apiKey(): Promise<string> {
	const k = await generateApiKey();
	await db
		.prepare('INSERT INTO api_keys (label, token_hash, token_prefix, token_last4, scope) VALUES (?, ?, ?, ?, ?)')
		.bind('t884', k.tokenHash, k.prefix, k.last4, 'read_write')
		.run();
	return k.token;
}
async function apiCall(handler: (e: any) => Response | Promise<Response>, path: string, token: string, body: unknown) {
	const url = new URL(`https://app.test${path}`);
	return handler({
		request: new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) }),
		platform: { env },
		url,
		params: {}
	});
}
/** A provider that only answers suppression questions (nothing is sent). */
function fakeProvider(entries: [string, string][], removed: string[]) {
	return {
		id: 'postmark',
		label: 'Postmark',
		maxBatch: 500,
		streams: { broadcast: 'broadcast', transactional: 'outbound' },
		capabilities: {},
		sendBatch: async () => [],
		check: async () => ({}),
		suppressions: {
			byEmail: async () => ({ map: new Map(entries.map(([e, r]) => [e, { reason: r, stream: 'broadcast' }])), errors: [], read: 1 }),
			remove: async (email: string) => {
				removed.push(email);
				return { ok: true };
			},
			removeMany: async (emails: string[]) => {
				removed.push(...emails);
				return { removed: emails, requests: 1 };
			},
			add: async () => ({ ok: true }),
			addMany: async () => ({ suppressed: 0, failed: 0 }),
			list: async function* () {},
			scopes: () => ['broadcast']
		}
	} as any;
}

describe('#884 consent and data gaps', () => {
	it('1. an unsubscribe link and a late spam complaint reach the contact after its address changed', async () => {
		const id = await contact('old-1@ourco.example');
		await db.prepare("UPDATE contacts SET email = 'new-1@ourco.example' WHERE id = ?").bind(id).run();
		const done = await unsubscribeAll(db, null, { c: null, k: id, e: 'old-1@ourco.example' }, null, null);
		expect(done.unsubscribed).toBe(true);
		expect(await subscribedOf(id)).toBe(0);

		const id2 = await contact('old-2@ourco.example');
		const camp = (await one<{ id: number }>("INSERT INTO campaigns (subject, body_md, body_html, from_email, status) VALUES ('s', 'm', 'h', 'f@ourco.example', 'sent') RETURNING id")).id;
		const rec = (await one<{ id: number }>("INSERT INTO recipients (campaign_id, contact_id, email, status, message_id) VALUES (?, ?, 'old-2@ourco.example', 'accepted', 'm-884') RETURNING id", camp, id2)).id;
		await db.prepare("UPDATE contacts SET email = 'new-2@ourco.example' WHERE id = ?").bind(id2).run();
		await ingestMailEvent(db, {
			payload: { RecordType: 'SpamComplaint', MessageID: 'm-884', Email: 'old-2@ourco.example', ID: 884 },
			type: 'spam',
			messageId: 'm-884',
			email: 'old-2@ourco.example',
			recipient: { id: rec, campaign_id: camp, contact_id: id2, email: 'old-2@ourco.example' },
			label: 'test'
		});
		expect(await subscribedOf(id2)).toBe(0);
	});

	it('2. someone who opted out, was deleted and is added again stays opted out (API), and the API writes an audit row', async () => {
		const id = await contact('back@ourco.example');
		await bulkUnsubscribe(db, { ok: true, ids: [id], all: false, missing: 0 });
		await deleteContactsByIds(db, [id]);
		const token = await apiKey();
		const res = await apiCall(createContactApi, '/api/v1/contacts', token, { email: 'back@ourco.example', subscribed: true });
		expect(res.status).toBe(201);
		const body = JSON.parse(await res.text());
		expect(body.kept_unsubscribed).toBe(true);
		expect((await one<{ subscribed: number }>("SELECT subscribed FROM contacts WHERE email = 'back@ourco.example'")).subscribed).toBe(0);

		// Resubscribed before the delete: added again subscribed.
		const r = await contact('again@ourco.example');
		await bulkUnsubscribe(db, { ok: true, ids: [r], all: false, missing: 0 });
		await db.prepare('UPDATE contacts SET subscribed = 1 WHERE id = ?').bind(r).run();
		await deleteContactsByIds(db, [r]);
		const res2 = await apiCall(createContactApi, '/api/v1/contacts', token, { email: 'again@ourco.example' });
		expect(JSON.parse(await res2.text()).kept_unsubscribed).toBeUndefined();

		// The API setting subscribed to false leaves an unsubscribe record.
		const p = await contact('patch@ourco.example');
		await applyContactFields(db, p, { subscribed: false }, { currentEmail: 'patch@ourco.example' });
		expect(await count("SELECT COUNT(*) AS n FROM unsubscribes WHERE contact_id = ? AND reason = 'api'", p)).toBe(1);
	});

	it('3. CSV import honours a subscribed column for new contacts and never turns an opted-out one back on', async () => {
		const existing = await contact('csv-old@ourco.example', { subscribed: 0 });
		const csv = ['email,subscribed', 'csv-yes@ourco.example,1', 'csv-no@ourco.example,0', 'csv-blank@ourco.example,', 'csv-old@ourco.example,1'].join('\n');
		const fd = new FormData();
		fd.set('file', new File([csv], 'export.csv', { type: 'text/csv' }));
		fd.set('email_col', 'email');
		fd.set('subscribed_col', 'subscribed');
		fd.set('list_name', 'Imported 884');
		const preview = (await contactsActions.importPreview({ platform: { env }, request: new Request('https://app.test/contacts?/importPreview', { method: 'POST', body: fd }) } as any)) as any;
		expect(preview.preview.subscription).toMatchObject({ subscribed: 2, unsubscribed: 1, unclear: 1, mapped: true });
		await contactsActions.import({ platform: { env }, request: new Request('https://app.test/contacts?/import', { method: 'POST', body: fd }) } as any);
		const sub = async (e: string) => (await one<{ subscribed: number }>('SELECT subscribed FROM contacts WHERE email = ?', e)).subscribed;
		expect(await sub('csv-yes@ourco.example')).toBe(1);
		expect(await sub('csv-no@ourco.example')).toBe(0);
		expect(await sub('csv-blank@ourco.example')).toBe(0);
		expect(await subscribedOf(existing)).toBe(0);
	});

	it('4. the Data API bulk action refuses a filter it does not fully understand', async () => {
		const token = await apiKey();
		await contact('f1@ourco.example');
		await contact('f2@ourco.example');
		const call = (body: unknown) => apiCall(bulkApi, '/api/v1/contacts/bulk', token, body);
		expect((await call({ action: 'add_tag', tag: 'x', filter: { tag: 'vip' } })).status).toBe(400); // unknown key
		expect((await call({ action: 'add_tag', tag: 'x', filter: { company_id: [4] } })).status).toBe(400); // list value
		expect((await call({ action: 'add_tag', tag: 'x', filter: { tier: 'lukewarm' } })).status).toBe(400); // refused value
		expect((await call({ action: 'add_tag', tag: 'x', filter: {} })).status).toBe(400); // narrows nothing
		expect(await count('SELECT COUNT(*) AS n FROM list_members')).toBe(0);
		const all = await call({ action: 'add_tag', tag: 'x', filter: {}, all_contacts: true });
		expect(all.status).toBe(200);
		expect(checkBulkFilter({ status: 'subscribed', company_id: 4 }).ok).toBe(true);
	});

	it('5. a topic opt-out is not lost when someone is put back on the list', async () => {
		const topic = await group('Product news', 'list', true);
		const c = await contact('topic@ourco.example');
		await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(topic, c).run();
		await db.prepare('INSERT INTO topic_optouts (contact_id, list_id) VALUES (?, ?)').bind(c, topic).run();
		const shown = await publicTopics(db, c);
		expect(shown.find((t) => t.id === topic)?.subscribed).toBe(false);
		expect((await recipientsForList(db, topic)).map((r) => r.id)).not.toContain(c);
		const aid = await listAutomation(topic);
		await autoEnroll(db, topic, [c], { added: [c] });
		expect(await count('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?', aid)).toBe(0);
	});

	it('6. remove_tags ignores case', async () => {
		const c = await contact('tags@ourco.example');
		const tag = await group('VIP', 'tag');
		await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(tag, c).run();
		await applyMemberships(db, c, { remove_tags: ['vip'] });
		expect(await count('SELECT COUNT(*) AS n FROM list_members WHERE list_id = ? AND contact_id = ?', tag, c)).toBe(0);
	});

	it('7. a list name made of digits is read as a name first', async () => {
		const first = await group('First 884', 'list');
		const named = await group(String(first), 'list');
		expect((await findGroup(db, String(first), ['list'], { nameFirst: true }))?.id).toBe(named);
		expect((await findGroup(db, first, ['list'], { nameFirst: true }))?.id).toBe(first); // a number is an id
		// Through the Data API: the list named with digits gets the contact.
		const token = await apiKey();
		const c = await contact('digits@ourco.example');
		const res = await apiCall(bulkApi, '/api/v1/contacts/bulk', token, { action: 'add_list', list: String(first), ids: [c] });
		expect(res.status).toBe(200);
		expect(await count('SELECT COUNT(*) AS n FROM list_members WHERE list_id = ? AND contact_id = ?', named, c)).toBe(1);
	});

	it('8. saving custom fields never deletes stored ones', async () => {
		const big = 'a'.repeat(7700); // an incoming value is cut to 500, so this leaves no room for it
		const c = await contact('meta@ourco.example', { meta: JSON.stringify({ notes: big }) });
		const out = await applyContactMeta(db, c, { extra: 'b'.repeat(2000) });
		expect(out.dropped).toEqual(['extra']);
		const meta = JSON.parse((await one<{ meta: string }>('SELECT meta FROM contacts WHERE id = ?', c)).meta);
		expect(meta.notes).toBe(big);
		expect(meta.extra).toBeUndefined();
	});

	it("9. an operator's resubscribe lifts the manual suppression, never a bounce", async () => {
		const manual = await contact('manual@ourco.example', { subscribed: 0 });
		const bounced = await contact('bounced@ourco.example', { subscribed: 0 });
		const removed: string[] = [];
		const provider = fakeProvider([['manual@ourco.example', 'ManualSuppression'], ['bounced@ourco.example', 'HardBounce']], removed);
		await bulkResubscribe(db, { ok: true, ids: [manual, bounced], all: false, missing: 0 }, { postmark: provider });
		expect(removed).toEqual(['manual@ourco.example']);
		expect(await subscribedOf(manual)).toBe(1);
		expect(await subscribedOf(bounced)).toBe(0);
	});

	it('10. a second double opt-in sign-up remembers the earlier unsubscribe', async () => {
		const opts = { now: NOW, baseUrl: 'https://crm.test', deliver: (async () => ({ accepted: 1, firstError: null, results: [] })) as any };
		const doiEnv = { POSTMARK_TOKEN: 'pm-test', POSTMARK_FROM: 'team@ourco.example', POSTMARK_STREAM: 'broadcast', SESSION_SECRET: 's' } as any;
		const intentOf = async (contactId: number) =>
			JSON.parse((await one<{ intent: string }>('SELECT intent FROM subscription_confirmations WHERE contact_id = ? ORDER BY id DESC LIMIT 1', contactId)).intent);

		// Pending already (the first link expired) and unsubscribed before.
		const c = await contact('doi@ourco.example', { subscribed: 0, pending: 1 });
		await db.prepare("INSERT INTO unsubscribes (contact_id, email, reason) VALUES (?, 'doi@ourco.example', 'one-click')").bind(c).run();
		await requestConfirmation(db, doiEnv, { email: 'doi@ourco.example', intent: {}, source: 'form' }, opts);
		expect((await intentOf(c)).resubscribe).toBe(true);

		// Deleted after opting out, then signs up again.
		await db.prepare("INSERT INTO unsubscribes (contact_id, email, reason) VALUES (NULL, 'gone@ourco.example', 'one-click')").run();
		const res = await requestConfirmation(db, doiEnv, { email: 'gone@ourco.example', intent: {}, source: 'form' }, opts);
		expect((await intentOf(res.contactId!)).resubscribe).toBe(true);
	});

	it('11. pending confirmation is cleared by an unsubscribe and a resubscribe', async () => {
		const a = await contact('pend-a@ourco.example', { subscribed: 0, pending: 1 });
		const b = await contact('pend-b@ourco.example', { subscribed: 0, pending: 1 });
		for (const id of [a, b]) {
			await db
				.prepare("INSERT INTO subscription_confirmations (contact_id, email, token_hash, source, intent, created_at, expires_at) VALUES (?, ?, ?, 'form', '{}', '2026-12-24 10:00:00', '2026-12-26 10:00:00')")
				.bind(id, `pend-${id}@ourco.example`, `hash-${id}`)
				.run();
		}
		await bulkUnsubscribe(db, { ok: true, ids: [a], all: false, missing: 0 });
		await bulkResubscribe(db, { ok: true, ids: [b], all: false, missing: 0 });
		expect(await count('SELECT COUNT(*) AS n FROM contacts WHERE confirm_pending = 1')).toBe(0);
		expect(await count('SELECT COUNT(*) AS n FROM subscription_confirmations WHERE cancelled_at IS NULL')).toBe(0);
	});

	it("12. a tag from the form webhook starts that tag's automations whatever its capitals", async () => {
		const tag = await group('vip', 'tag');
		const aid = await listAutomation(tag);
		const url = 'https://crm.test/api/ingest';
		const res = await ingest({
			request: new Request(url, {
				method: 'POST',
				headers: { 'content-type': 'application/json', authorization: `Bearer ${INGEST_KEY}` },
				body: JSON.stringify({ email: 'caps@ourco.example', list: 'Ingest 884', tags: ['VIP'] })
			}),
			url: new URL(url),
			platform: { env: { ...(env as object), INGEST_KEY, SESSION_SECRET: 's' } }
		} as any);
		expect(res.status).toBe(200);
		expect(await count('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?', aid)).toBe(1);
	});

	it('13. a Luma answer cannot become another tag or a protected one', () => {
		const tags = lumaAnswerTags([{ answer: 'vip, hygiene:invalid' }, { answer: 'AI' }]);
		expect(tags).toEqual(['Luma answer: vip', 'Luma answer: AI']);
	});
});
