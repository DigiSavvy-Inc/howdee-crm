// #457: campaign counts for the Email built-ins, recomputed from `recipients` + `events`
// instead of the engine's per-recipient-row subqueries, so a built-in can
//  - count **per contact** (a contact who got the original and the resend is one
//    recipient; an opener on either pass is one opener),
//  - limit a campaign to the recipients sent in a range (a row's send time is its own `sent_at`;
//    a row from before that column: its first delivery / bounce event, else the campaign's), and
//  - split a step's sends by A/B variant (`recipients.ab_variant`).
// Openers follow the engine's rule (#453): a click, or an open `classifyProxyOpen` doesn't
// flag — checked against the delivery of the same recipient row (the same pass).

import { hardBounceSql } from '$lib/server/bounce-filter';
import { classifyProxyOpen } from '$lib/server/engagement';
import { visibleCampaignSql } from '$lib/server/system-mail';
import { reportPct } from '$lib/report-metrics';
import { campaignUnsubSql, personKeySql } from '$lib/unsubscribe-reasons';
// #888: Unsubscribes come from the campaign's `unsubscribes` rows (the app's page, one-click,
// preferences, the provider), not from unsubscribe events: the rule and the person key are the
// SQL of unsubscribe-reasons.ts, so this count equals `campaignUnsubCountSql` on every page.

export type CampaignCounts = {
	recipients: number;
	rejected: number;
	delivered: number;
	opens: number;
	clicks: number;
	/** #888: people, each once, whatever `perContact` says. */
	unsubs: number;
	/** #888: what the unsubscribe rate divides by (`campaignPeopleSql`): people, a resend included. */
	people: number;
	bounces: number;
	/** #862: hard bounces only (`hardBounceSql`, the Deliverability rule). Not a report column. */
	hard_bounces: number;
	spam: number;
	replies: number;
};

export type CountOpts = {
	/** One identity per contact (default: per recipient row). */
	perContact?: boolean;
	/** SQLite datetime: only recipient rows sent at or after it. */
	since?: string | null;
	/** SQLite datetime: only recipient rows sent at or before it (a custom range's end). */
	until?: string | null;
	/** Also count each A/B variant on its own (key `<campaign>:<variant>`). */
	byVariant?: boolean;
};

export type CountsResult = {
	/** Key = campaign id, or `<campaign id>:<variant>` for a variant split. */
	counts: Map<string, CampaignCounts>;
	/** Campaigns with at least one recipient row on the resend pass. */
	resent: Set<number>;
	/** Variants seen per campaign, sorted. */
	variants: Map<number, string[]>;
};

type RecipientRow = {
	id: number;
	campaign_id: number;
	contact_id: number | null;
	person: string;
	/** 1 = sent inside the range (always 1 without one). */
	in_range: number;
	status: string;
	send_pass: string | null;
	ab_variant: string | null;
};

type UnsubRow = { campaign_id: number; person: string; created_at: string };

type EventRow = {
	campaign_id: number;
	recipient_id: number | null;
	contact_id: number | null;
	type: string;
	detail: string | null;
	recorded_at: string;
	hard: number;
};

const SEND_TIME = `COALESCE(r.sent_at,
	(SELECT MIN(se.recorded_at) FROM events se WHERE se.recipient_id = r.id AND se.type IN ('delivery', 'bounce')),
	cp.sent_at, cp.created_at)`;

type Sets = {
	accepted: Set<string>;
	errored: Set<string>;
	delivered: Set<string>;
	opens: Set<string>;
	clicks: Set<string>;
	unsubs: Set<string>;
	/** Person keys of the accepted recipients. */
	people: Set<string>;
	bounces: Set<string>;
	hardBounces: Set<string>;
	spam: Set<string>;
	contacts: Set<number>;
};

function emptySets(): Sets {
	return {
		accepted: new Set(),
		errored: new Set(),
		delivered: new Set(),
		opens: new Set(),
		clicks: new Set(),
		unsubs: new Set(),
		people: new Set(),
		bounces: new Set(),
		hardBounces: new Set(),
		spam: new Set(),
		contacts: new Set()
	};
}

export async function campaignCounts(db: D1Database, ids: number[], opts: CountOpts = {}): Promise<CountsResult> {
	const recipients: RecipientRow[] = [];
	// #888: everyone with a send of the campaign, in the range or not (`<campaign>:<person>`).
	const known = new Set<string>();
	const events: EventRow[] = [];
	const replies: { campaign_id: number; contact_id: number | null }[] = [];
	const unsubRows: UnsubRow[] = [];
	for (const slice of chunks(ids, 80)) {
		const m = marks(slice.length);
		const range = [opts.since ? `${SEND_TIME} >= ?` : '', opts.until ? `${SEND_TIME} <= ?` : ''].filter(Boolean).join(' AND ') || '1';
		const binds: unknown[] = [...(opts.since ? [opts.since] : []), ...(opts.until ? [opts.until] : []), ...slice];
		const [r, e, rp, us] = await db.batch([
			db
				.prepare(
					`SELECT r.id, r.campaign_id, r.contact_id, ${personKeySql('r')} AS person, (${range}) AS in_range, r.status, r.send_pass, r.ab_variant
					 FROM recipients r JOIN campaigns cp ON cp.id = r.campaign_id
					 WHERE r.campaign_id IN (${m}) AND r.status IN ('accepted', 'error')`
				)
				.bind(...binds),
			db
				.prepare(
					`SELECT e.campaign_id, e.recipient_id, e.contact_id, e.type,
					        CASE WHEN e.type = 'open' THEN e.detail END AS detail, e.recorded_at,
					        CASE WHEN e.type = 'bounce' AND ${hardBounceSql('e')} THEN 1 ELSE 0 END AS hard
					 FROM events e
					 WHERE e.campaign_id IN (${m}) AND e.type IN ('delivery', 'open', 'click', 'bounce', 'spam')`
				)
				.bind(...slice),
			// #888: an automatic reply (out of office, an auto-responder) is not a reply.
			db.prepare(`SELECT campaign_id, contact_id FROM replies WHERE campaign_id IN (${m}) AND COALESCE(auto_reply, 0) = 0`).bind(...slice),
			db
				.prepare(
					`SELECT u.campaign_id, ${personKeySql('u')} AS person, u.created_at FROM unsubscribes u
					 WHERE u.campaign_id IN (${m}) AND ${campaignUnsubSql('u')}`
				)
				.bind(...slice)
		]);
		for (const row of (r.results ?? []) as RecipientRow[]) {
			known.add(`${row.campaign_id}:${row.person}`);
			if (row.in_range) recipients.push(row);
		}
		events.push(...((e.results ?? []) as EventRow[]));
		replies.push(...((rp.results ?? []) as { campaign_id: number; contact_id: number | null }[]));
		unsubRows.push(...((us.results ?? []) as UnsubRow[]));
	}

	const byId = new Map<number, RecipientRow>();
	const byContact = new Map<string, RecipientRow>();
	const resent = new Set<number>();
	const variants = new Map<number, Set<string>>();
	for (const row of recipients) {
		byId.set(row.id, row);
		if (row.contact_id != null && !byContact.has(`${row.campaign_id}:${row.contact_id}`)) {
			byContact.set(`${row.campaign_id}:${row.contact_id}`, row);
		}
		if (row.send_pass === 'resend') resent.add(row.campaign_id);
		if (opts.byVariant && row.ab_variant) {
			const set = variants.get(row.campaign_id) ?? new Set<string>();
			set.add(row.ab_variant);
			variants.set(row.campaign_id, set);
		}
	}

	const sets = new Map<string, Sets>();
	const groupOf = (key: string): Sets => {
		let s = sets.get(key);
		if (!s) sets.set(key, (s = emptySets()));
		return s;
	};
	const groupsOf = (row: RecipientRow): Sets[] => {
		const keys = [String(row.campaign_id)];
		if (opts.byVariant && row.ab_variant) keys.push(`${row.campaign_id}:${row.ab_variant}`);
		return keys.map(groupOf);
	};
	const who = (row: RecipientRow) => (opts.perContact && row.contact_id != null ? `c${row.contact_id}` : `r${row.id}`);

	for (const row of recipients) {
		for (const s of groupsOf(row)) {
			(row.status === 'accepted' ? s.accepted : s.errored).add(who(row));
			if (row.status === 'accepted') s.people.add(row.person);
			if (row.contact_id != null) s.contacts.add(row.contact_id);
		}
	}

	// First delivery per recipient row: the proxy check compares an open with the delivery of its own pass.
	const deliveredAt = new Map<number, string>();
	for (const ev of events) {
		if (ev.type !== 'delivery' || ev.recipient_id == null) continue;
		const prev = deliveredAt.get(ev.recipient_id);
		if (prev == null || ev.recorded_at < prev) deliveredAt.set(ev.recipient_id, ev.recorded_at);
	}

	for (const ev of events) {
		const row =
			(ev.recipient_id != null ? byId.get(ev.recipient_id) : undefined) ??
			(ev.recipient_id == null && ev.contact_id != null ? byContact.get(`${ev.campaign_id}:${ev.contact_id}`) : undefined);
		if (!row) continue; // not a recipient in scope (out of range, or no row)
		const id = who(row);
		for (const s of groupsOf(row)) {
			switch (ev.type) {
				case 'delivery':
					s.delivered.add(id);
					break;
				case 'click':
					s.clicks.add(id);
					s.opens.add(id);
					break;
				case 'open':
					if (!isProxy(ev, deliveredAt.get(row.id) ?? null)) s.opens.add(id);
					break;
				case 'bounce':
					s.bounces.add(id);
					if (Number(ev.hard) === 1) s.hardBounces.add(id);
					break;
				case 'spam':
					s.spam.add(id);
					break;
			}
		}
	}

	// #888: an unsubscribe belongs to its person's sends, so a range or a variant keeps only its own
	// recipients' unsubscribes. Deleting a contact deletes their send records but keeps the
	// unsubscribe: it still counts for the campaign, in a range by the day it was recorded (the send
	// time is gone), and in no variant.
	const byPerson = new Map<string, RecipientRow>();
	for (const row of recipients) {
		const key = `${row.campaign_id}:${row.person}`;
		if (!byPerson.has(key)) byPerson.set(key, row);
	}
	for (const u of unsubRows) {
		const key = `${u.campaign_id}:${u.person}`;
		const row = byPerson.get(key);
		if (row) for (const s of groupsOf(row)) s.unsubs.add(u.person);
		else if (!known.has(key) && (!opts.since || u.created_at >= opts.since) && (!opts.until || u.created_at <= opts.until)) {
			groupOf(String(u.campaign_id)).unsubs.add(u.person);
		}
	}

	const counts = new Map<string, CampaignCounts>();
	for (const [key, s] of sets) {
		const campaignId = Number(key.split(':')[0]);
		const variant = key.includes(':') ? key.slice(key.indexOf(':') + 1) : null;
		let replyCount = 0;
		for (const reply of replies) {
			if (reply.campaign_id !== campaignId) continue;
			// Nothing narrows the campaign: every reply counts, like the engine's column. A variant
			// or a range keeps the replies of its own recipients.
			if ((!variant && !opts.since && !opts.until) || (reply.contact_id != null && s.contacts.has(reply.contact_id))) replyCount++;
		}
		counts.set(key, {
			recipients: s.accepted.size,
			rejected: [...s.errored].filter((id) => !s.accepted.has(id)).length,
			delivered: s.delivered.size,
			opens: s.opens.size,
			clicks: s.clicks.size,
			unsubs: s.unsubs.size,
			people: new Set([...s.people, ...s.unsubs]).size,
			bounces: s.bounces.size,
			hard_bounces: s.hardBounces.size,
			spam: s.spam.size,
			replies: replyCount
		});
	}
	return {
		counts,
		resent,
		variants: new Map([...variants].map(([id, set]) => [id, [...set].sort()]))
	};
}

/** Counts + every campaign rate onto a report row (only the keys the row already has are kept by the caller). */
export function applyCounts(row: Record<string, unknown>, c: CampaignCounts): void {
	Object.assign(row, c);
	row.open_rate = reportPct(c.opens, c.recipients);
	row.click_rate = reportPct(c.clicks, c.recipients);
	row.ctor = reportPct(c.clicks, c.opens);
	row.unsub_rate = reportPct(c.unsubs, c.people, true); // #888: people, not emails
	row.bounce_rate = reportPct(c.bounces, c.recipients, true);
	row.complaint_rate = reportPct(c.spam, c.recipients, true);
}

function isProxy(ev: EventRow, deliveredAt: string | null): boolean {
	let detail: unknown = {};
	if (ev.detail) {
		try {
			detail = JSON.parse(ev.detail);
		} catch {
			detail = {};
		}
	}
	return classifyProxyOpen(detail, deliveredAt, ev.recorded_at);
}

function marks(n: number): string {
	return Array.from({ length: n }, () => '?').join(', ');
}

function chunks<T>(items: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
	return out;
}

/**
 * #862: accepted recipient rows of the broadcasts Campaign performance lists (sent, not automation, with a
 * list, not system mail) sent in each window (UTC 'YYYY-MM-DD HH:MM:SS', both included), in one statement
 * that reads no events. A cheap upper bound on the per-contact Sent figure: the Business review checks it
 * before loading every event of every campaign.
 */
export async function campaignSendRows(db: D1Database, windows: { from: string; to: string }[]): Promise<number[]> {
	if (!windows.length) return [];
	const sums = windows.map((_, i) => `COALESCE(SUM(CASE WHEN at >= ?${i * 2 + 1} AND at <= ?${i * 2 + 2} THEN 1 ELSE 0 END), 0) AS w${i}`);
	const row = await db
		.prepare(
			`SELECT ${sums.join(', ')} FROM (
			   SELECT COALESCE(cp.sent_at, cp.created_at) AS at FROM recipients r JOIN campaigns cp ON cp.id = r.campaign_id
			   WHERE ${visibleCampaignSql('cp')} AND cp.status = 'sent' AND cp.list_id IS NOT NULL
			     AND cp.automation_step_id IS NULL AND cp.automation_id IS NULL AND r.status = 'accepted'
			     AND COALESCE(cp.sent_at, cp.created_at) >= ?${windows.length * 2 + 1} AND COALESCE(cp.sent_at, cp.created_at) <= ?${windows.length * 2 + 2})`
		)
		.bind(
			...windows.flatMap((w) => [w.from, w.to]),
			windows.reduce((min, w) => (w.from < min ? w.from : min), windows[0]!.from),
			windows.reduce((max, w) => (w.to > max ? w.to : max), windows[0]!.to)
		)
		.first<Record<string, number>>();
	return windows.map((_, i) => Number(row?.[`w${i}`]) || 0);
}
