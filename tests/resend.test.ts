import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { nonOpenerRecipients, nonOpenerCount } from '../src/lib/server/resend';

// #81: "Resend to non-openers" — nonOpenerRecipients/nonOpenerCount filtering.
const db = (env as any).DB as D1Database;

beforeEach(async () => {
	await db.batch([
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts')
	]);
});

async function makeCampaign(): Promise<number> {
	const c = await db
		.prepare(
			`INSERT INTO campaigns (subject, body_md, body_html, from_email, status, sent_at)
			 VALUES ('Hello', 'md', '<p>hi %%UNSUB_URL%%</p>', 'alan@ourco.example', 'sent', datetime('now'))
			 RETURNING id`
		)
		.first<{ id: number }>();
	return c!.id;
}

async function makeContact(email: string, subscribed = 1): Promise<number> {
	const c = await db
		.prepare('INSERT INTO contacts (email, subscribed) VALUES (?, ?) RETURNING id')
		.bind(email, subscribed)
		.first<{ id: number }>();
	return c!.id;
}

async function makeRecipient(campaignId: number, contactId: number | null, email: string, status = 'accepted'): Promise<number> {
	const r = await db
		.prepare('INSERT INTO recipients (campaign_id, contact_id, email, status, message_id) VALUES (?, ?, ?, ?, ?) RETURNING id')
		.bind(campaignId, contactId, email, status, `msg-${email}-${Math.random()}`)
		.first<{ id: number }>();
	return r!.id;
}

async function addEvent(campaignId: number, recipientId: number, contactId: number | null, type: string): Promise<void> {
	await db
		.prepare('INSERT INTO events (campaign_id, recipient_id, contact_id, type) VALUES (?, ?, ?, ?)')
		.bind(campaignId, recipientId, contactId, type)
		.run();
}

describe('nonOpenerRecipients / nonOpenerCount (#81)', () => {
	it('excludes openers, bouncers/spam, and unsubscribed contacts; includes clicked-only and untouched', async () => {
		const campaignId = await makeCampaign();

		// A: opened.
		const a = await makeContact('a@x.example.net');
		const rA = await makeRecipient(campaignId, a, 'a@x.example.net');
		await addEvent(campaignId, rA, a, 'open');

		// B: clicked only (no open) — should be included.
		const b = await makeContact('b@x.example.net');
		const rB = await makeRecipient(campaignId, b, 'b@x.example.net');
		await addEvent(campaignId, rB, b, 'click');

		// C: bounced.
		const c = await makeContact('c@x.example.net');
		const rC = await makeRecipient(campaignId, c, 'c@x.example.net');
		await addEvent(campaignId, rC, c, 'bounce');

		// D: unsubscribed since the send (contacts.subscribed = 0).
		const d = await makeContact('d@x.example.net', 0);
		await makeRecipient(campaignId, d, 'd@x.example.net');

		// E: untouched — should be included.
		const e = await makeContact('e@x.example.net');
		await makeRecipient(campaignId, e, 'e@x.example.net');

		const recipients = await nonOpenerRecipients(db, campaignId);
		const emails = recipients.map((r) => r.email).sort();
		expect(emails).toEqual(['b@x.example.net', 'e@x.example.net']);

		// Tags/meta fields present on the SendableRecipient shape (may be null, but the
		// keys must exist — this is what feeds conditional content at send time).
		for (const r of recipients) {
			expect(r).toHaveProperty('tags');
			expect(r).toHaveProperty('meta');
			expect(r).toHaveProperty('id');
		}

		const count = await nonOpenerCount(db, campaignId);
		expect(count).toBe(2);
	});

	it('drops rows with no contact record (no fallback email match), and dedupes by email', async () => {
		const campaignId = await makeCampaign();

		// A recipient row whose email matches no contact at all — can't verify consent.
		await makeRecipient(campaignId, null, 'stranger@x.example.net');

		// A recipient row with NULL contact_id but a matching contact by email — should
		// still resolve via the email fallback and be included.
		const matched = await makeContact('matched@x.example.net');
		await makeRecipient(campaignId, null, 'matched@x.example.net');

		// Two recipient rows for the same contact_id (e.g. a duplicate accepted row) —
		// the result should still contain that contact only once.
		const dup = await makeContact('dup@x.example.net');
		await makeRecipient(campaignId, dup, 'dup@x.example.net');
		await makeRecipient(campaignId, dup, 'dup@x.example.net');

		const recipients = await nonOpenerRecipients(db, campaignId);
		const emails = recipients.map((r) => r.email).sort();
		expect(emails).toEqual(['dup@x.example.net', 'matched@x.example.net']);
		expect(recipients.find((r) => r.id === matched)).toBeTruthy();
	});

	it('a non-"accepted" original recipient row (e.g. a delivery error) is not resend-eligible', async () => {
		const campaignId = await makeCampaign();
		const f = await makeContact('f@x.example.net');
		await makeRecipient(campaignId, f, 'f@x.example.net', 'error');

		expect(await nonOpenerRecipients(db, campaignId)).toEqual([]);
		expect(await nonOpenerCount(db, campaignId)).toBe(0);
	});

	it('a resend (new recipients rows on the SAME campaign) still excludes openers and keeps still-unopened contacts eligible', async () => {
		const campaignId = await makeCampaign();

		const opener = await makeContact('op@x.example.net');
		const rOpener = await makeRecipient(campaignId, opener, 'op@x.example.net');
		await addEvent(campaignId, rOpener, opener, 'open');

		const laggard = await makeContact('lag@x.example.net');
		await makeRecipient(campaignId, laggard, 'lag@x.example.net');

		// Sanity: before any resend, only the laggard is targetable.
		expect((await nonOpenerRecipients(db, campaignId)).map((r) => r.email)).toEqual(['lag@x.example.net']);

		// Simulate what the ?/resend action does: sendCampaignEmail inserts a fresh
		// `recipients` row per recipient on the SAME campaign id (new message_id, status
		// 'accepted') — it does NOT create a new campaign row.
		await makeRecipient(campaignId, laggard, 'lag@x.example.net');

		// The opener is still excluded (their open event still matches this campaign);
		// the laggard — who still hasn't opened either send — remains eligible, which is
		// exactly what would let a second resend target them again.
		const after = await nonOpenerRecipients(db, campaignId);
		expect(after.map((r) => r.email)).toEqual(['lag@x.example.net']);
		expect(await nonOpenerCount(db, campaignId)).toBe(1);

		// Still only ONE campaign row exists — the resend reused it.
		const campaignCount = await db.prepare('SELECT COUNT(*) AS n FROM campaigns').first<{ n: number }>();
		expect(campaignCount!.n).toBe(1);
	});
});

describe('opted out of a topic the email went to (#883)', () => {
	it('leaves out an opt-out of any included topic since the send, and the count agrees', async () => {
		const id = await makeCampaign();
		await db.prepare("UPDATE campaigns SET sent_at = '2026-01-02 00:00:00' WHERE id = ?").bind(id).run();
		const list = async (name: string, topic: number) => (await db.prepare("INSERT INTO lists (name, kind, public_topic) VALUES (?, 'list', ?) RETURNING id").bind(name, topic).first<{ id: number }>())!.id;
		const main = await list('Main', 0);
		const second = await list('Second topic', 1);
		const other = await list('Not in this send', 1);
		await db.prepare("INSERT INTO campaign_audiences (campaign_id, list_id, mode, position) VALUES (?1, ?2, 'include', 0), (?1, ?3, 'include', 1)").bind(id, main, second).run();
		const out: Record<string, [number, string] | null> = { stay: null, left: [second, '2026-01-03 00:00:00'], before: [second, '2025-12-01 00:00:00'], elsewhere: [other, '2026-01-03 00:00:00'] };
		for (const [name, o] of Object.entries(out)) {
			const c = await makeContact(`${name}@x.example.net`);
			await makeRecipient(id, c, `${name}@x.example.net`);
			if (o) await db.prepare('INSERT INTO topic_optouts (contact_id, list_id, created_at) VALUES (?, ?, ?)').bind(c, ...o).run();
		}
		const who = async () => (await nonOpenerRecipients(db, id)).map((r) => r.email.split('@')[0]);
		// "before" was decided by the send itself (they were in through another group).
		expect(await who()).toEqual(['stay', 'before', 'elsewhere']);
		expect(await nonOpenerCount(db, id)).toBe(3);
		// A scheduled send counts from its scheduled time.
		await db.prepare("UPDATE campaigns SET scheduled_at = '2026-01-04 00:00:00' WHERE id = ?").bind(id).run();
		expect(await nonOpenerCount(db, id)).toBe(4);
		// The email's own topic: any opt-out, and the count follows too.
		await db.prepare('UPDATE campaigns SET topic_list_id = ? WHERE id = ?').bind(other, id).run();
		expect(await who()).toEqual(['stay', 'left', 'before']);
		expect(await nonOpenerCount(db, id)).toBe(3);
	});
});
