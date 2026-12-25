// #871: revenue attribution, Revenue by first touch and Revenue by last touch. Read-only: nothing
// here sends, schedules, enrolls or writes. Every value is bound; id lists travel as one JSON value
// (`json_each`), so the 100-bound-variable limit never applies. Rules: docs/reports.md → Revenue
// attribution.
//
// The wins are exactly Win rate's Won (`closedDealsBetween`, the function behind Win rate and Wins
// by email), so each report's rows add up to Win rate's Won for the same range. Time columns are
// compared raw ('YYYY-MM-DD HH:MM:SS'); bound edges are normalised to that format first.

import { closedDealsBetween, type ClosedInWindow } from '$lib/server/pipeline-insights';
import { CREDIT_DAYS, DIRECT_LABEL } from '$lib/server/reports/outcomes';

/** Wins per statement (one JSON bind each). */
const WIN_CHUNK = 400;

/** Below this many wins the report says the sample is small. */
export const SMALL_SAMPLE_WINS = 5;

export const UNKNOWN_SOURCE_LABEL = 'Unknown';
export const NO_TOUCH_LABEL = 'No recorded touch';
export const OTHER_SOURCES_TOUCH_LABEL = 'Other sources';
export const OTHER_TOUCHES_LABEL = 'Other touches';
export const NO_WINS_TEXT = 'No deals were won in this range.';

/** Plain names for the stored sources the app itself writes; any other source is shown as stored. */
const SOURCE_NAMES: Record<string, string> = {
	form: 'Form',
	import: 'Import',
	csv: 'Import',
	api: 'API',
	manual: 'Added by hand',
	luma: 'Event (Luma)',
	assistant: 'Added by the assistant'
};

/** The plain name of a stored source ('' = Unknown). Matched exactly, like New contacts by source. */
export function sourceName(source: string): string {
	if (source === '') return UNKNOWN_SOURCE_LABEL;
	return SOURCE_NAMES[source] ?? source;
}

export type AttributionKind = 'source' | 'unknown' | 'campaign' | 'automation' | 'form' | 'visit' | 'direct' | 'none' | 'other';

export type AttributionRow = {
	key: string;
	kind: AttributionKind;
	/** Campaign, automation or form id, for the link; null otherwise. */
	id: number | null;
	label: string;
	won: number;
	/** Sum of the card values of the wins that are still the contact's current deal and have a value. */
	value: number;
	/** How many of the wins are still the contact's current deal and have a value (an empty value is left out). */
	valueKnown: number;
	/** First touch only: the stored source this row groups (null on last touch rows). */
	source: string | null;
	/** First touch only: contacts created in the range through this channel. */
	newContacts: number;
	/** First touch only: of those, how many have a deal whose final outcome in the range is a win (Win rate's Won). */
	newWon: number;
};

/** The win sorts that are never folded, in the order they end the list. */
const FIXED: readonly AttributionKind[] = ['direct', 'unknown', 'none'];

/** UTC 'YYYY-MM-DD HH:MM:SS'. */
function sqlTime(ms: number): string {
	return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

function parseUtc(value: string): number {
	const s = value.includes('T') ? value : value.replace(' ', 'T');
	return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);
}

/** A bound edge in the stored format ('YYYY-MM-DD' = its midnight). */
export function edge(value: string): string {
	const ms = parseUtc(value.length === 10 ? `${value} 00:00:00` : value);
	return Number.isFinite(ms) ? sqlTime(ms) : value;
}

function blankRow(key: string, kind: AttributionKind, id: number | null, label: string): AttributionRow {
	return { key, kind, id, label, source: null, won: 0, value: 0, valueKnown: 0, newContacts: 0, newWon: 0 };
}

function addWin(row: AttributionRow, win: ClosedInWindow): void {
	row.won++;
	// Only a current deal's card value is known, and an empty value is no value: it is left out of
	// Value, Deals with a value and the average (never added as 0).
	if (win.deal.value_known && win.deal.value != null) {
		row.valueKnown++;
		row.value += win.deal.value;
	}
}

/**
 * #871: rows that would show the same label (stored "import" and "csv" both "Import"; stored
 * "Form" and "form"; two forms, campaigns or automations with one name) get what tells them
 * apart: the stored source, then the id. The rows themselves are unchanged.
 */
export function distinctLabels(rows: AttributionRow[]): AttributionRow[] {
	const byLabel = new Map<string, AttributionRow[]>();
	for (const r of rows) byLabel.set(r.label, [...(byLabel.get(r.label) ?? []), r]);
	for (const group of byLabel.values()) {
		if (group.length < 2) continue;
		const sources = new Set(group.map((r) => r.source));
		const ids = new Set(group.map((r) => r.id));
		for (const r of group) {
			const parts: string[] = [];
			if (sources.size > 1 && r.source != null) parts.push(`source: ${r.source === '' ? 'none' : r.source}`);
			if (ids.size > 1 && r.id != null) parts.push(`#${r.id}`);
			if (parts.length) r.label = `${r.label} (${parts.join(', ')})`;
		}
	}
	return rows;
}

function sortRows(rows: AttributionRow[]): AttributionRow[] {
	return rows.sort((a, b) => b.won - a.won || b.newContacts - a.newContacts || a.label.localeCompare(b.label) || a.key.localeCompare(b.key));
}

/**
 * At most `cap` rows that still add up to every win: the foldable rows by won deals (then new
 * contacts, then label), the ones past the room left added into one `otherLabel` row, then
 * One-to-one email, Unknown and No recorded touch (never folded). With `keep` (the keys a compared
 * run's current period kept) exactly those are kept and the rest folded.
 */
export function foldAttributionRows(rows: AttributionRow[], cap: number, otherLabel: string, keep: ReadonlySet<string> | null = null): AttributionRow[] {
	const foldable = sortRows(rows.filter((r) => !FIXED.includes(r.kind)));
	const fixed = FIXED.flatMap((kind) => rows.filter((r) => r.kind === kind));
	const room = Math.max(1, cap - fixed.length);
	if (!keep && foldable.length <= room) return [...foldable, ...fixed];
	const kept = keep ? foldable.filter((r) => keep.has(r.key)) : foldable.slice(0, room - 1);
	const rest = keep ? foldable.filter((r) => !keep.has(r.key)) : foldable.slice(room - 1);
	if (!rest.length) return [...kept, ...fixed];
	const other = blankRow('other', 'other', null, otherLabel);
	for (const r of rest) {
		other.won += r.won;
		other.value += r.value;
		other.valueKnown += r.valueKnown;
		other.newContacts += r.newContacts;
		other.newWon += r.newWon;
	}
	return [...kept, other, ...fixed];
}

async function formNames(db: D1Database, ids: number[]): Promise<Map<number, string>> {
	const out = new Map<number, string>();
	if (!ids.length) return out;
	const res = await db
		.prepare(`SELECT id, name FROM forms WHERE id IN (SELECT value FROM json_each(?))`)
		.bind(JSON.stringify(ids))
		.all<{ id: number; name: string }>();
	for (const r of res.results ?? []) out.set(r.id, r.name);
	return out;
}

/** The hosted form whose submission created the contact (their earliest `added` one), if it still exists. */
const FIRST_FORM_SQL = `(SELECT fs.form_id FROM form_submissions fs JOIN forms f ON f.id = fs.form_id
	 WHERE fs.contact_id = c.id AND fs.status = 'added' ORDER BY fs.created_at, fs.id LIMIT 1)`;

function channelKey(source: string, formId: number | null): string {
	return formId == null ? `s:${source}` : `s:${source}|f:${formId}`;
}

function channelRow(source: string, formId: number | null, forms: Map<number, string>): AttributionRow {
	const key = channelKey(source, formId);
	const row =
		formId == null
			? source === ''
				? blankRow(key, 'unknown', null, UNKNOWN_SOURCE_LABEL)
				: blankRow(key, 'source', null, sourceName(source))
			: blankRow(key, 'form', formId, source === 'form' ? `Form: ${forms.get(formId) ?? `#${formId}`}` : `${sourceName(source)} (form: ${forms.get(formId) ?? `#${formId}`})`);
	row.source = source;
	return row;
}

/**
 * #871: Revenue by first touch. Every win of the range (Win rate's Won) credited to the contact's
 * stored source (split by the hosted form that created them), plus, per channel, the contacts
 * created in the range (every contact that still exists) and how many of them won a deal by the
 * end of the range.
 */
export async function firstTouchCredit(db: D1Database, from: string, to: string): Promise<{ total: number; rows: AttributionRow[] }> {
	const lo = edge(from);
	const hi = edge(to);
	const wins = (await closedDealsBetween(db, from, to)).filter((c) => c.kind === 'won');
	const channel = new Map<number, { source: string; form_id: number | null }>();
	const contactIds = [...new Set(wins.map((w) => w.deal.contact_id))];
	for (let start = 0; start < contactIds.length; start += WIN_CHUNK) {
		const res = await db
			.prepare(
				`SELECT c.id AS id, COALESCE(c.source, '') AS source, ${FIRST_FORM_SQL} AS form_id
				 FROM contacts c WHERE c.id IN (SELECT value FROM json_each(?))`
			)
			.bind(JSON.stringify(contactIds.slice(start, start + WIN_CHUNK)))
			.all<{ id: number; source: string; form_id: number | null }>();
		for (const r of res.results ?? []) channel.set(Number(r.id), { source: r.source, form_id: r.form_id == null ? null : Number(r.form_id) });
	}
	// "Of them, won a deal": a contact who arrived in the range and has one of the range's wins (the
	// list above: final outcome at the end of the range, the Won deals rule) dated at or after they
	// arrived. A deal won and then lost by the end of the range is no win there, so not here either.
	const wonAt = new Map<number, string>();
	for (const w of wins) {
		const old = wonAt.get(w.deal.contact_id);
		if (old == null || w.deal.at > old) wonAt.set(w.deal.contact_id, w.deal.at);
	}
	const arrived = await db
		.prepare(
			`SELECT source, form_id, COUNT(*) AS n, SUM(won) AS won FROM (
			   SELECT COALESCE(c.source, '') AS source, ${FIRST_FORM_SQL} AS form_id,
			          EXISTS (SELECT 1 FROM json_each(?3) w
			                   WHERE json_extract(w.value, '$.c') = c.id AND json_extract(w.value, '$.at') >= c.created_at) AS won
			   FROM contacts c WHERE c.created_at >= ?1 AND c.created_at <= ?2
			 ) GROUP BY source, form_id`
		)
		.bind(lo, hi, JSON.stringify([...wonAt].map(([c, at]) => ({ c, at }))))
		.all<{ source: string; form_id: number | null; n: number; won: number }>();
	const formIds = new Set<number>();
	for (const c of channel.values()) if (c.form_id != null) formIds.add(c.form_id);
	for (const r of arrived.results ?? []) if (r.form_id != null) formIds.add(Number(r.form_id));
	const forms = await formNames(db, [...formIds]);
	const rows = new Map<string, AttributionRow>();
	const rowFor = (source: string, formId: number | null) => {
		const key = channelKey(source, formId);
		let row = rows.get(key);
		if (!row) {
			row = channelRow(source, formId, forms);
			rows.set(key, row);
		}
		return row;
	};
	for (const win of wins) {
		const c = channel.get(win.deal.contact_id) ?? { source: '', form_id: null };
		addWin(rowFor(c.source, c.form_id), win);
	}
	for (const r of arrived.results ?? []) {
		const row = rowFor(r.source, r.form_id == null ? null : Number(r.form_id));
		row.newContacts += Number(r.n);
		row.newWon += Number(r.won ?? 0);
	}
	return { total: wins.length, rows: foldAttributionRows(distinctLabels([...rows.values()]), Infinity, OTHER_SOURCES_TOUCH_LABEL) };
}

/**
 * A page view's known traffic source, lower case: its UTM source, else a referrer host that is not
 * the tracking site itself (its own domain, a subdomain of it, or a host in its allowed origins
 * list); NULL when neither. `se` = site_events, `ts` = tracking_sites, `?2` = the sites' own
 * origin hosts as JSON `[{ s: site id, h: host }]` (see `ownHosts`).
 */
const VISIT_SOURCE_SQL = `CASE
	WHEN json_valid(se.utm) AND TRIM(COALESCE(json_extract(se.utm, '$.source'), '')) <> '' THEN lower(TRIM(json_extract(se.utm, '$.source')))
	WHEN TRIM(COALESCE(se.referrer_host, '')) <> ''
	     AND lower(se.referrer_host) <> lower(ts.domain)
	     AND substr(lower(se.referrer_host), -(length(ts.domain) + 1)) <> '.' || lower(ts.domain)
	     AND NOT EXISTS (SELECT 1 FROM json_each(?2) oh
	                     WHERE json_extract(oh.value, '$.s') = se.site_id AND json_extract(oh.value, '$.h') = lower(TRIM(se.referrer_host)))
	  THEN lower(TRIM(se.referrer_host))
	END`;

/**
 * #871: a site visit this soon after a counted email click by the same contact is that click
 * landing (the page view arrives a second or two after it), not a touch of its own: the click keeps
 * the credit. A visit with no counted click in the minutes before it still counts.
 */
export const CLICK_LANDING_MINUTES = 30;

/** Every tracking site's allowed origin hosts, lower case, as `[{ s: site id, h: host }]`. */
async function ownHosts(db: D1Database): Promise<{ s: number; h: string }[]> {
	const res = await db.prepare(`SELECT id, origins FROM tracking_sites`).all<{ id: number; origins: string | null }>();
	const out: { s: number; h: string }[] = [];
	for (const site of res.results ?? []) {
		let list: unknown = [];
		try {
			list = JSON.parse(site.origins || '[]');
		} catch {
			list = [];
		}
		if (!Array.isArray(list)) continue;
		for (const origin of list) {
			if (typeof origin !== 'string' || !origin.trim()) continue;
			const raw = origin.trim();
			try {
				const host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase();
				if (host) out.push({ s: Number(site.id), h: host });
			} catch {
				// not a usable origin: nothing to add
			}
		}
	}
	return out;
}

/** The JSON win list's fields, the credit window's start and the win (strictly before). */
const W = {
	c: `json_extract(w.value, '$.c')`,
	at: `json_extract(w.value, '$.at')`,
	i: `json_extract(w.value, '$.i')`
};
const IN_WINDOW = (col: string) => `${col} < ${W.at} AND ${col} >= datetime(${W.at}, '-${CREDIT_DAYS} days')`;

/** A counted email click (Wins by email's: a real click on non-system mail) by contact `${contact}`, as `e`/`cp`. */
const COUNTED_CLICK = (contact: string) =>
	`events e JOIN campaigns cp ON cp.id = e.campaign_id WHERE e.contact_id = ${contact} AND e.type = 'click' AND cp.system_kind IS NULL`;

type Touch = { t: string; kind: 'click' | 'form' | 'visit'; ref: number | string };
/** Same second: the email click, then the form, then the visit. */
const TOUCH_ORDER = { click: 0, form: 1, visit: 2 } as const;

/**
 * #871: Revenue by last touch. Every win of the range (Win rate's Won) credited to the contact's
 * last counted touch strictly before the win, within {@link CREDIT_DAYS} days: a real email click
 * (as in Wins by email), a hosted form submission that added or updated them, or a page view with
 * a known traffic source. Opens never count.
 */
export async function lastTouchCredit(db: D1Database, from: string, to: string): Promise<{ total: number; rows: AttributionRow[] }> {
	const wins = (await closedDealsBetween(db, from, to)).filter((c) => c.kind === 'won');
	const hosts = JSON.stringify(await ownHosts(db));
	const best = new Map<number, Touch>();
	const offer = (i: number, touch: Touch) => {
		const old = best.get(i);
		if (!old || touch.t > old.t || (touch.t === old.t && TOUCH_ORDER[touch.kind] < TOUCH_ORDER[old.kind])) best.set(i, touch);
	};
	for (let start = 0; start < wins.length; start += WIN_CHUNK) {
		const part = JSON.stringify(wins.slice(start, start + WIN_CHUNK).map((win, k) => ({ i: start + k, c: win.deal.contact_id, at: edge(win.deal.at) })));
		const [clicks, forms, visits] = await db.batch([
			db
				.prepare(
					`SELECT x.i AS i, e.recorded_at AS t, e.campaign_id AS ref FROM (
					   SELECT ${W.i} AS i,
					          (SELECT e.id FROM ${COUNTED_CLICK(W.c)} AND ${IN_WINDOW('e.recorded_at')}
					            ORDER BY e.recorded_at DESC, e.id DESC LIMIT 1) AS eid
					   FROM json_each(?) w) x JOIN events e ON e.id = x.eid`
				)
				.bind(part),
			db
				.prepare(
					`SELECT x.i AS i, fs.created_at AS t, fs.form_id AS ref FROM (
					   SELECT ${W.i} AS i,
					          (SELECT fs.id FROM form_submissions fs JOIN forms f ON f.id = fs.form_id
					            WHERE fs.contact_id = ${W.c} AND fs.status IN ('added', 'updated') AND fs.held_at IS NULL AND ${IN_WINDOW('fs.created_at')}
					            ORDER BY fs.created_at DESC, fs.id DESC LIMIT 1) AS sid
					   FROM json_each(?) w) x JOIN form_submissions fs ON fs.id = x.sid`
				)
				.bind(part),
			db
				.prepare(
					`SELECT x.i AS i, se.occurred_at AS t, ${VISIT_SOURCE_SQL} AS ref FROM (
					   SELECT ${W.i} AS i,
					          (SELECT se.id FROM site_events se JOIN tracking_sites ts ON ts.id = se.site_id
					            WHERE se.contact_id = ${W.c} AND se.kind = 'pageview' AND ${IN_WINDOW('se.occurred_at')} AND (${VISIT_SOURCE_SQL}) IS NOT NULL
					              AND NOT EXISTS (SELECT 1 FROM ${COUNTED_CLICK(W.c)} AND ${IN_WINDOW('e.recorded_at')}
					                                AND e.recorded_at <= se.occurred_at
					                                AND e.recorded_at >= datetime(se.occurred_at, '-${CLICK_LANDING_MINUTES} minutes'))
					            ORDER BY se.occurred_at DESC, se.id DESC LIMIT 1) AS vid
					   FROM json_each(?1) w) x
					 JOIN site_events se ON se.id = x.vid JOIN tracking_sites ts ON ts.id = se.site_id`
				)
				.bind(part, hosts)
		]);
		for (const r of (clicks.results ?? []) as { i: number; t: string; ref: number }[]) offer(Number(r.i), { t: r.t, kind: 'click', ref: Number(r.ref) });
		for (const r of (forms.results ?? []) as { i: number; t: string; ref: number }[]) offer(Number(r.i), { t: r.t, kind: 'form', ref: Number(r.ref) });
		for (const r of (visits.results ?? []) as { i: number; t: string; ref: string }[]) offer(Number(r.i), { t: r.t, kind: 'visit', ref: String(r.ref) });
	}
	const campaignIds = [...new Set([...best.values()].filter((t) => t.kind === 'click').map((t) => t.ref as number))];
	const campaigns = new Map<number, { subject: string; automation_id: number | null; direct: boolean }>();
	if (campaignIds.length) {
		const res = await db
			.prepare(
				`SELECT id, subject, automation_id,
				        (list_id IS NULL AND automation_id IS NULL AND automation_step_id IS NULL) AS direct
				 FROM campaigns WHERE id IN (SELECT value FROM json_each(?))`
			)
			.bind(JSON.stringify(campaignIds))
			.all<{ id: number; subject: string; automation_id: number | null; direct: number }>();
		for (const r of res.results ?? []) campaigns.set(r.id, { subject: r.subject, automation_id: r.automation_id, direct: !!r.direct });
	}
	const automationIds = [...new Set([...campaigns.values()].map((c) => c.automation_id).filter((id): id is number => id != null))];
	const automations = new Map<number, string>();
	if (automationIds.length) {
		const res = await db
			.prepare(`SELECT id, name FROM automations WHERE id IN (SELECT value FROM json_each(?))`)
			.bind(JSON.stringify(automationIds))
			.all<{ id: number; name: string }>();
		for (const r of res.results ?? []) automations.set(r.id, r.name);
	}
	const formIds = [...new Set([...best.values()].filter((t) => t.kind === 'form').map((t) => t.ref as number))];
	const forms = await formNames(db, formIds);
	const rows = new Map<string, AttributionRow>();
	wins.forEach((win, i) => {
		const touch = best.get(i) ?? null;
		let row: AttributionRow;
		if (!touch) row = blankRow('none', 'none', null, NO_TOUCH_LABEL);
		else if (touch.kind === 'form') {
			const id = touch.ref as number;
			row = blankRow(`f:${id}`, 'form', id, `Form: ${forms.get(id) ?? `#${id}`}`);
		} else if (touch.kind === 'visit') row = blankRow(`v:${touch.ref}`, 'visit', null, `Site visit: ${touch.ref}`);
		else {
			const campaignId = touch.ref as number;
			const campaign = campaigns.get(campaignId) ?? null;
			if (campaign?.automation_id != null) {
				const id = campaign.automation_id;
				row = blankRow(`a:${id}`, 'automation', id, `Automation: ${automations.get(id) ?? `#${id}`}`);
			} else if (campaign?.direct) row = blankRow('direct', 'direct', null, DIRECT_LABEL);
			else row = blankRow(`c:${campaignId}`, 'campaign', campaignId, `Email: ${campaign?.subject || `Campaign #${campaignId}`}`);
		}
		const out = rows.get(row.key) ?? row;
		addWin(out, win);
		rows.set(out.key, out);
	});
	return { total: wins.length, rows: foldAttributionRows(distinctLabels([...rows.values()]), Infinity, OTHER_TOUCHES_LABEL) };
}

/**
 * #871: whether some credit windows of wins from `from` on reach back past the site visit history
 * (`retentionDays`, the nightly prune), so a visit may be missing.
 */
export function creditBeforeSiteHistory(from: string, now: Date, retentionDays: number): boolean {
	const start = parseUtc(edge(from)) - CREDIT_DAYS * 86_400_000;
	return start < now.getTime() - retentionDays * 86_400_000;
}
