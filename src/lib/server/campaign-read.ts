// Campaign page reads shared with the assistant's read tools (#287): link clicks and
// captured replies for one campaign. Moved verbatim out of /campaign/[id]/+page.server.ts.

import { displayText } from '$lib/email-text';
import { CLICK_LINK_SQL } from './event-detail';
import { displayLink, UNREADABLE_LINK_LABEL, UNSUBSCRIBE_PAGE_LABEL, type DisplayLinkOptions } from '$lib/link-display';
import { stripAppValues, type StrippedLink } from '$lib/link-strip';
import { linkOptions } from './link-display';

/** `unsubscribe: true` = the collapsed "Unsubscribe page" row (#518); its `url` is that label. */
export type CampaignLink = { url: string; unique_clicks: number; total_clicks: number; unsubscribe?: boolean };
export type CampaignReply = {
	id: number;
	contact_id: number | null;
	from_email: string;
	subject: string | null;
	text: string | null;
	received_at: string;
};

/** Link-level click breakdown (#69): the clicked URL is the event payload's OriginalLink (stored in
 *  events.detail). Top 50. #833: grouped on the link without this app's values
 *  (`stripAppValues`), shown through `displayLink`; rows that show the same are merged (sets, so
 *  a person counts once). Scanner fetches stay out of the counts. */
export async function campaignLinks(db: D1Database, campaignId: number, opts?: DisplayLinkOptions): Promise<CampaignLink[]> {
	const groups = await linkGroups(db, 'ev.campaign_id = ?', [campaignId], opts ?? (await linkOptions(db)));
	const out: CampaignLink[] = groups
		.filter((g) => g.kind !== 'unsubscribe' && g.clicks > 0)
		.map((g) => ({ url: g.text, unique_clicks: g.recipients.size, total_clicks: g.clicks }))
		.sort((a, b) => b.unique_clicks - a.unique_clicks || b.total_clicks - a.total_clicks || a.url.localeCompare(b.url))
		.slice(0, 50);
	// #518: every unsubscribe link as one last row, with no URL.
	const unsub = groups.find((g) => g.kind === 'unsubscribe');
	if (unsub && unsub.clicks > 0) out.push({ url: UNSUBSCRIBE_PAGE_LABEL, unique_clicks: unsub.recipients.size, total_clicks: unsub.clicks, unsubscribe: true });
	return out;
}

export { UNSUBSCRIBE_PAGE_LABEL };

/** No position found by `instr` (larger than any link). */
const NONE = 1000000000;

/**
 * #833: one row per click-type event of the campaigns `where` picks (`type`, `campaign_id`,
 * `recipient_id`, `person`, `url`). `person` = the contact (from the event, else its recipient
 * row), else the recipient row. To keep the rows few, `url` already leaves out the site-tracking
 * parameter the send path appends (`?dsv=…`, `&dsv=…` or `&amp;dsv=…` when it is the last
 * parameter, before any `#hash`), with its separator: byte for byte what `stripAppValues` takes
 * out of such a link. Everything else is left to `stripAppValues` in JS. `where` is SQL over `ev`
 * written by the caller, never input.
 */
export function linkEventsSql(where: string): string {
	const raw = CLICK_LINK_SQL('ev');
	const pos = (hay: string, needle: string) => `COALESCE(NULLIF(instr(${hay}, '${needle}'), 0), ${NONE})`;
	const l0 = `SELECT ev.type AS type, ev.campaign_id AS campaign_id, ev.recipient_id AS recipient_id,
	                   COALESCE('c' || COALESCE(ev.contact_id, rc.contact_id), 'r' || ev.recipient_id) AS person,
	                   ${raw} AS raw
	            FROM events ev LEFT JOIN recipients rc ON rc.id = ev.recipient_id
	            WHERE ${where} AND ev.type IN ('click', 'scanner_click', 'unsubscribe_click')`;
	// di = where the separator before dsv starts; tail = the text after that separator's first character.
	const l1 = `SELECT type, campaign_id, recipient_id, person, raw,
	                   min(${pos('raw', '?dsv=')}, ${pos('raw', '&dsv=')}, ${pos('raw', '&amp;dsv=')}) AS di FROM (${l0})`;
	const l2 = `SELECT type, campaign_id, recipient_id, person, raw, di,
	                   CASE WHEN di < ${NONE} THEN substr(raw, di + 1) END AS tail FROM (${l1})`;
	// Cut only when dsv is the last parameter (no "&" after it, or only after a "#").
	return `SELECT type, campaign_id, recipient_id, person,
	               CASE WHEN tail IS NOT NULL AND (${pos('tail', '&')} >= ${NONE} OR ${pos('tail', '&')} > ${pos('tail', '#')})
	                    THEN substr(raw, 1, di - 1) || CASE WHEN instr(tail, '#') > 0 THEN substr(tail, instr(tail, '#')) ELSE '' END
	                    ELSE raw END AS url
	        FROM (${l2})`;
}

/** #833: one link with its counts (sets, so a person or campaign counts once per link). */
type LinkGroup = {
	text: string;
	kind: 'link' | 'unsubscribe' | 'unreadable';
	people: Set<string>;
	recipients: Set<number>;
	campaigns: Set<number>;
	/** Clicks (scanner fetches left out). */
	clicks: number;
	scanner: number;
};

type LinkRow = { type: string; url: string | null; person: string | null; recipient_id: number | null; campaign_id: number | null; n: number };

/**
 * #833: the click-type events of the campaigns `where` picks, grouped on the link without this
 * app's values (`stripAppValues`, once per distinct stored link), then shown through
 * `displayLink`: groups that show the same are merged with set unions. This app's unsubscribe
 * page (or an `unsubscribe_click` with no link) is the one "Unsubscribe page" group, whatever the
 * event's type (a scanner fetch of it included). A click without a link is left out.
 */
async function linkGroups(db: D1Database, where: string, binds: unknown[], opts: DisplayLinkOptions): Promise<LinkGroup[]> {
	const sql = linkEventsSql(where);
	const [human, scanned] = await db.batch<LinkRow>([
		db
			.prepare(
				`SELECT l.type AS type, l.url AS url, l.person AS person, l.recipient_id AS recipient_id, l.campaign_id AS campaign_id, COUNT(*) AS n
				 FROM (${sql}) l WHERE l.type != 'scanner_click'
				 GROUP BY l.type, l.url, l.person, l.recipient_id, l.campaign_id`
			)
			.bind(...binds),
		db
			.prepare(
				`SELECT 'scanner_click' AS type, l.url AS url, NULL AS person, NULL AS recipient_id, NULL AS campaign_id, COUNT(*) AS n
				 FROM (${sql}) l WHERE l.type = 'scanner_click' GROUP BY l.url`
			)
			.bind(...binds)
	]);
	const stripped = new Map<string, StrippedLink>();
	const keyOf = (url: string): StrippedLink => {
		let hit = stripped.get(url);
		if (!hit) {
			hit = stripAppValues(url, opts);
			stripped.set(url, hit);
		}
		return hit;
	};
	const byKey = new Map<string, LinkGroup>();
	const add = (row: LinkRow) => {
		if (row.url == null && row.type !== 'unsubscribe_click') return;
		const s = row.url == null ? null : keyOf(row.url);
		const kind: LinkGroup['kind'] = s == null || s.kind === 'unsubscribe' ? 'unsubscribe' : s.kind === 'other' ? 'unreadable' : 'link';
		const key = `${kind}:${s?.text ?? ''}`;
		const g = byKey.get(key) ?? { text: s?.text ?? UNSUBSCRIBE_PAGE_LABEL, kind, people: new Set(), recipients: new Set(), campaigns: new Set(), clicks: 0, scanner: 0 };
		const n = Number(row.n) || 0;
		if (row.type === 'scanner_click') g.scanner += n;
		else {
			g.clicks += n;
			if (row.person != null) g.people.add(row.person);
			if (row.recipient_id != null) g.recipients.add(row.recipient_id);
			if (row.campaign_id != null) g.campaigns.add(row.campaign_id);
		}
		byKey.set(key, g);
	};
	for (const row of human.results ?? []) add(row);
	for (const row of scanned.results ?? []) add(row);
	// Output: shown through displayLink; groups that show the same are one row.
	const shown = new Map<string, LinkGroup>();
	for (const g of byKey.values()) {
		const d = g.kind === 'link' ? displayLink(g.text, opts) : null;
		const kind: LinkGroup['kind'] = d ? d.kind : g.kind;
		const text = d ? d.text : g.kind === 'unsubscribe' ? UNSUBSCRIBE_PAGE_LABEL : UNREADABLE_LINK_LABEL;
		const key = `${kind}:${text}`;
		const seen = shown.get(key);
		if (!seen) {
			shown.set(key, { ...g, kind, text });
			continue;
		}
		for (const p of g.people) seen.people.add(p);
		for (const r of g.recipients) seen.recipients.add(r);
		for (const c of g.campaigns) seen.campaigns.add(c);
		seen.clicks += g.clicks;
		seen.scanner += g.scanner;
	}
	return [...shown.values()];
}
/** #833: one link's counts over several campaigns (the Link clicks report). */
export type LinkClickRow = {
	url: string;
	/** Distinct people who clicked: the contact on the click or its recipient row, else the recipient row. */
	people: number;
	/** Clicks (scanner fetches left out). */
	clicks: number;
	/** `scanner_click` rows on the same link (#518), never counted as clicks. */
	scanner: number;
	/** How many of the campaigns had a click on the link. */
	campaigns: number;
	/** The collapsed "Unsubscribe page" row (#518). */
	unsubscribe?: boolean;
};

/**
 * #833: per-link clicks for a set of campaigns, grouped like the campaign page (`linkGroups`). The
 * ids go in as one JSON array (no bound-variable cap). The unsubscribe page, clicked or fetched by
 * a scanner, is one row at the end with no URL.
 */
export async function linkClickCounts(db: D1Database, campaignIds: number[], opts?: DisplayLinkOptions): Promise<LinkClickRow[]> {
	if (!campaignIds.length) return [];
	const groups = await linkGroups(db, 'ev.campaign_id IN (SELECT value FROM json_each(?))', [JSON.stringify(campaignIds)], opts ?? (await linkOptions(db)));
	const row = (g: LinkGroup): LinkClickRow => ({ url: g.text, people: g.people.size, clicks: g.clicks, scanner: g.scanner, campaigns: g.campaigns.size });
	const out = groups
		.filter((g) => g.kind !== 'unsubscribe')
		.map(row)
		.sort((a, b) => b.people - a.people || b.clicks - a.clicks || b.scanner - a.scanner || a.url.localeCompare(b.url));
	const unsub = groups.find((g) => g.kind === 'unsubscribe');
	if (unsub) out.push({ ...row(unsub), unsubscribe: true });
	return out;
}

/** #518: link fetches by security scanners on this campaign (`scanner_click` rows), hidden from the counts. */
export async function campaignScannerFetches(db: D1Database, campaignId: number): Promise<number> {
	const row = await db
		.prepare(`SELECT COUNT(*) AS n FROM events WHERE campaign_id = ? AND type = 'scanner_click'`)
		.bind(campaignId)
		.first<{ n: number }>();
	return row?.n ?? 0;
}

/** Replies captured for this campaign (inbound), newest first. */
export async function campaignReplies(db: D1Database, campaignId: number): Promise<CampaignReply[]> {
	const replies = await db
		.prepare(
			`SELECT r.id, r.contact_id, r.from_email, r.subject, r.text, r.received_at
			 FROM replies r WHERE r.campaign_id = ? ORDER BY r.received_at DESC`
		)
		.bind(campaignId)
		.all<CampaignReply>();
	// #380: rows stored before the ingest fix may hold HTML as text.
	return replies.results.map((r) => ({ ...r, text: displayText(r.text) || null }));
}
