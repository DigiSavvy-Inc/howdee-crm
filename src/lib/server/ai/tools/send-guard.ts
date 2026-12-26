// #885: the assistant never sends, but three things read data later and can make mail go out or
// start an automation after one of its writes. Each check here turns into a card note, and a write
// with any note waits for the user's Approve (docs/assistant-safety.md):
//
//  1. Scheduled / sending campaigns find their people when they send (campaign_audiences, else
//     campaigns.list_id). A write to a group the audience names, or to what a rule segment in it
//     reads, changes who is mailed. Archive / restore / (un)subscribe change it for every group the
//     contacts are in.
//  2. A pending "resend to people who have not opened" picks its people when it runs, from the
//     campaign's accepted recipients who are subscribed and not archived.
//  3. Scoring condition rules (not quiet, unlike event points, #552) can change a score that a
//     "Score changes" start reads.
//
// People who are in an automation right now (waits, Condition steps, goals): ./step-guard.ts.
//
// Fast: a fixed number of queries per call (never one per contact), id lists bound as one JSON
// array. Read-only, engine-free (tests/ai-no-send.test.ts).

import { compileSegment, parseRules, type SegmentRule, type SegmentRules } from '../../segment-query';
import { getTimezone } from '../../settings';
import { rulesRead, type TouchedAttrs } from './guard-reads';

export type FedScore = { id: number; name: string };

const IDS = '(SELECT value FROM json_each(?))';

/** Names quoted and joined: “A”, “B”. */
function quoted(names: string[]): string {
	return [...new Set(names)].map((n) => `“${n}”`).join(', ');
}

// ---- 3. scoring condition rules ----

/** Active scores whose active condition rules read what `t` changes (#885). A condition rule may
 *  gain or lose a contact either way, so a removal counts too. Condition rules skip archived
 *  contacts, so archiving or restoring one moves every condition rule. */
export async function conditionFedScores(db: D1Database, t: TouchedAttrs): Promise<FedScore[]> {
	const rows = await db
		.prepare(
			`SELECT r.score_id AS id, d.name, r.rules FROM score_rules r JOIN score_defs d ON d.id = r.score_id
			 WHERE d.status = 'active' AND r.active = 1 AND r.kind = 'condition'`
		)
		.all<FedScore & { rules: string | null }>();
	const out = new Map<number, string>();
	for (const r of rows.results) {
		const set = parseRules(r.rules);
		if (set && (t.archived || rulesRead(set.rules, t))) out.set(r.id, r.name);
	}
	return [...out].map(([id, name]) => ({ id, name }));
}

/** Of `ids`, the active scores that move by themselves later: the score fades (half-life), or the
 *  points given now run out (`expire`). That later change is the engine's own, so it is not quiet
 *  (scoring/engine.ts sweepExpired, decayTick) and can start a "Score changes" automation. */
export async function movingScores(db: D1Database, ids: number[], expire: boolean): Promise<FedScore[]> {
	if (!ids.length) return [];
	const rows = await db
		.prepare(`SELECT id, name FROM score_defs WHERE status = 'active' AND id IN ${IDS}${expire ? '' : " AND decay_mode = 'half_life'"}`)
		.bind(JSON.stringify(ids))
		.all<FedScore>();
	return rows.results;
}

/** One note per live "Score changes" start on one of `scores` (#885). `later`: the change comes when
 *  points run out or fade, not now. */
export async function scoreTriggerNotes(db: D1Database, scores: FedScore[], later = false): Promise<string[]> {
	if (!scores.length) return [];
	const rows = await db
		.prepare(
			`SELECT a.name, a.status, CAST(json_extract(t.trigger_config, '$.score_id') AS INTEGER) AS score_id
			 FROM automation_triggers t JOIN automations a ON a.id = t.automation_id
			 WHERE a.status IN ('active', 'paused') AND t.trigger_type = 'score_changed' AND json_valid(t.trigger_config)
			   AND CAST(json_extract(t.trigger_config, '$.score_id') AS INTEGER) IN ${IDS}
			 ORDER BY a.id, t.position, t.id`
		)
		.bind(JSON.stringify(scores.map((s) => s.id)))
		.all<{ name: string; status: string; score_id: number }>();
	return rows.results.map((r) => {
		const score = scores.find((s) => s.id === r.score_id)?.name ?? 'a score';
		if (later) {
			return `${r.status === 'paused' ? 'Paused' : 'Active'} automation “${r.name}” starts when the score “${score}” changes. Points in it run out or fade over time, so this can change the score later, not now, and ${r.status === 'paused' ? 'these contacts are then held as pending starts' : 'start these contacts then'}.`;
		}
		return r.status === 'paused'
			? `Paused automation “${r.name}” starts when the score “${score}” changes. A scoring rule reads what this changes, so the score can change and these contacts are held as pending starts.`
			: `Active automation “${r.name}” starts when the score “${score}” changes. A scoring rule reads what this changes, so the score can change and start these contacts.`;
	});
}

// ---- 1. scheduled and sending campaigns ----

type LiveGroup = { list_id: number; mode: 'include' | 'exclude'; kind: string; name: string; rules: SegmentRules | null };
export type LiveCampaign = { id: number; subject: string; status: string; scheduled_at: string | null; held_at: string | null; started_at: string | null; draining: boolean; groups: LiveGroup[] };

/** Every broadcast that is scheduled or sending, with the groups its audience names. `started_at` =
 *  when a sending one began; `draining` = a best-time send whose complete queue still has people. */
export async function liveCampaigns(db: D1Database): Promise<LiveCampaign[]> {
	const rows = await db
		.prepare(
			`SELECT c.id, c.subject, c.status, c.scheduled_at, c.held_at,
			        COALESCE(c.best_time_queueing_since, c.sent_at, c.scheduled_at, c.created_at) AS started_at,
			        (c.status = 'sending' AND c.best_time_queueing_since IS NULL
			         AND EXISTS (SELECT 1 FROM recipients q WHERE q.campaign_id = c.id AND q.status IN ('queued', 'sending'))) AS draining,
			        l.id AS list_id, COALESCE(a.mode, 'include') AS mode, l.kind, l.name, l.rules
			 FROM campaigns c
			 LEFT JOIN campaign_audiences a ON a.campaign_id = c.id
			 JOIN lists l ON l.id = COALESCE(a.list_id, c.list_id)
			 WHERE c.status IN ('scheduled', 'sending') AND c.automation_id IS NULL AND c.automation_step_id IS NULL
			 ORDER BY COALESCE(c.scheduled_at, c.created_at), c.id, a.position`
		)
		.all<{ id: number; subject: string; status: string; scheduled_at: string | null; held_at: string | null; started_at: string | null; draining: number; list_id: number; mode: string; kind: string; name: string; rules: string | null }>();
	const out = new Map<number, LiveCampaign>();
	for (const r of rows.results) {
		let c = out.get(r.id);
		if (!c) out.set(r.id, (c = { id: r.id, subject: r.subject, status: r.status, scheduled_at: r.scheduled_at, held_at: r.held_at, started_at: r.started_at, draining: !!r.draining, groups: [] }));
		c.groups.push({ list_id: r.list_id, mode: r.mode === 'exclude' ? 'exclude' : 'include', kind: r.kind, name: r.name, rules: r.kind === 'segment' ? parseRules(r.rules) : null });
	}
	return [...out.values()];
}

/** A stored UTC 'YYYY-MM-DD HH:MM:SS' as a Date, or null. */
function utcDate(at: string | null): Date | null {
	if (!at) return null;
	const d = new Date(`${at.trim().replace(' ', 'T')}${/[zZ]|[+-]\d\d:?\d\d$/.test(at) ? '' : 'Z'}`);
	return Number.isNaN(d.getTime()) ? null : d;
}

/** "Dec 28, 2026, 9:00 AM" in Settings → Timezone; a stored time is UTC 'YYYY-MM-DD HH:MM:SS'. */
export function sendTimeText(at: string | null, tz: string): string {
	const d = utcDate(at);
	if (!d) return at ?? '';
	try {
		return d.toLocaleString('en-US', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' });
	} catch {
		return d.toLocaleString('en-US', { timeZone: 'UTC', dateStyle: 'medium', timeStyle: 'short' }) + ' UTC';
	}
}

/** Is a stored time over (so it is due, not coming)? */
const isPast = (at: string | null, now: Date) => (utcDate(at)?.getTime() ?? Infinity) <= now.getTime();

/** #883: minutes after which a campaign still 'sending' may have stopped (the Dashboard's rule). */
const SENDING_MINUTES = 30;
const longSending = (c: LiveCampaign, now: Date) => c.status === 'sending' && isPast(c.started_at, new Date(now.getTime() - SENDING_MINUTES * 60_000));

/** The campaign and when it sends. A held campaign has no send time, and a time that is over is
 *  never shown as if it were coming. */
function campaignHead(c: LiveCampaign, tz: string, now: Date): string {
	if (longSending(c, now)) {
		return c.draining
			? `Campaign “${c.subject}” is still going out, to each contact at their best time.`
			: `Campaign “${c.subject}” started sending more than ${SENDING_MINUTES} minutes ago and has not finished. It may have stopped: see the Dashboard.`;
	}
	if (c.status === 'sending') return `Campaign “${c.subject}” is sending now.`;
	if (c.held_at) return `Scheduled campaign “${c.subject}” is on hold. It sends when someone releases it.`;
	if (isPast(c.scheduled_at, now)) return `Scheduled campaign “${c.subject}” is due to send now.`;
	return `Scheduled campaign “${c.subject}” sends ${sendTimeText(c.scheduled_at, tz) || 'when it is sent'}.`;
}

function campaignNote(c: LiveCampaign, tz: string, now: Date, names: string[], newAddress = false): string {
	const head = campaignHead(c, tz, now);
	// Its people were picked when it started, and a stopped send does not go on by itself.
	if (longSending(c, now) && !c.draining) return `${head} Its audience uses ${quoted(names)}. If it is still going, this change may still reach it.`;
	if (newAddress) return `${head} Its audience uses ${quoted(names)}, which this contact is in, so its email can go to the new address.`;
	return `${head} Its audience uses ${quoted(names)}, which this change touches, so the people it reaches may change.`;
}

/**
 * Notes for campaigns with a pending resend to people who have not opened, when one of `ids` (or an
 * address in `emails`) got the first one. Who gets the resend is worked out when it runs, so an
 * archive, a restore, an (un)subscribe or a new address changes it.
 */
export async function pendingResendNotes(db: D1Database, ids: number[], emails: string[], now: Date): Promise<string[]> {
	if (!ids.length && !emails.length) return [];
	const rows = await db
		.prepare(
			`SELECT c.subject, c.resend_at FROM campaigns c
			 WHERE c.resend_status = 'pending' AND c.resend_at IS NOT NULL AND c.status NOT IN ('draft', 'failed', 'canceled')
			   AND EXISTS (
			     SELECT 1 FROM recipients r WHERE r.campaign_id = c.id AND r.status = 'accepted'
			       AND (r.contact_id IN (SELECT value FROM json_each(?1))
			         OR (r.contact_id IS NULL AND (lower(r.email) IN (SELECT lower(value) FROM json_each(?2))
			           OR r.email IN (SELECT email FROM contacts WHERE id IN (SELECT value FROM json_each(?1)))))))
			 ORDER BY c.resend_at, c.id`
		)
		.bind(JSON.stringify(ids), JSON.stringify(emails))
		.all<{ subject: string; resend_at: string }>();
	if (!rows.results.length) return [];
	const tz = await getTimezone(db);
	return rows.results.map((r) => {
		const when = isPast(r.resend_at, now) ? 'is due to be sent again now' : `is sent again ${sendTimeText(r.resend_at, tz)}`;
		return `Campaign “${r.subject}” ${when} to people who have not opened it. This change touches someone who got the first one, so who gets it again, or at which address, may change.`;
	});
}

/** The ids of these tags: a `list` rule, a score rule or an audience can name a tag by id. */
export async function tagIds(db: D1Database, names: string[]): Promise<number[]> {
	if (!names.length) return [];
	const rows = await db
		.prepare(`SELECT id FROM lists WHERE kind = 'tag' AND lower(name) IN (SELECT lower(value) FROM json_each(?))`)
		.bind(JSON.stringify(names))
		.all<{ id: number }>();
	return rows.results.map((r) => r.id);
}

/** Of `groups` (included ones), those that hold at least one of `ids` (hand-picked: a membership
 *  row; rule segments: matching the rules, archived contacts counted when `includeArchived`). */
async function groupsHolding(db: D1Database, groups: LiveGroup[], ids: number[], includeArchived: boolean): Promise<Set<number>> {
	const out = new Set<number>();
	if (!ids.length || !groups.length) return out;
	const json = JSON.stringify(ids);
	const picked = [...new Set(groups.filter((g) => !g.rules).map((g) => g.list_id))];
	if (picked.length) {
		const rows = await db
			.prepare(`SELECT DISTINCT list_id FROM list_members WHERE list_id IN ${IDS} AND contact_id IN ${IDS}`)
			.bind(JSON.stringify(picked), json)
			.all<{ list_id: number }>();
		for (const r of rows.results) out.add(r.list_id);
	}
	const seen = new Set<number>();
	for (const g of groups) {
		if (!g.rules || seen.has(g.list_id)) continue;
		seen.add(g.list_id);
		const c = compileSegment(g.rules, { includeArchived });
		const hit = await db
			.prepare(`SELECT 1 AS x FROM contacts WHERE id IN ${IDS} AND id IN (${c.sql}) LIMIT 1`)
			.bind(json, ...c.binds)
			.first<{ x: number }>();
		if (hit) out.add(g.list_id);
	}
	return out;
}

/**
 * Notes for every pending resend and scheduled / sending campaign this contact write can change:
 * a group the audience names is written (tag / list / company group), a rule segment in it reads
 * what changes, or (subscription, archive or address change) the contacts are in one of its
 * included groups.
 */
export async function campaignAudienceNotes(db: D1Database, ids: number[], t: TouchedAttrs, now: Date = new Date()): Promise<string[]> {
	const reach = !!t.subscribed || !!t.archived || !!t.email;
	const resends = reach ? await pendingResendNotes(db, ids, t.newEmails ?? [], now) : [];
	const campaigns = await liveCampaigns(db);
	if (!campaigns.length) return resends;
	const written = new Set<number>(t.listIds ?? []); // tags too: the callers add their ids
	const holding = reach
		? await groupsHolding(
				db,
				campaigns.flatMap((c) => c.groups.filter((g) => g.mode === 'include')),
				ids,
				!!t.archived
			)
		: new Set<number>();
	const tz = await getTimezone(db);
	const notes: string[] = [];
	for (const c of campaigns) {
		const changed = c.groups.filter(
			(g) => written.has(g.list_id) || (g.kind === 'company' && (!!t.company || !!t.companyName)) || (!!g.rules && rulesRead(g.rules.rules, t))
		);
		const inIt = c.groups.filter((g) => g.mode === 'include' && holding.has(g.list_id));
		const hit = c.groups.filter((g) => changed.includes(g) || inIt.includes(g));
		if (hit.length) notes.push(campaignNote(c, tz, now, hit.map((g) => g.name), !!t.email && !changed.length && !t.subscribed && !t.archived));
	}
	return [...notes, ...resends];
}

/** What a brand-new contact is given (create_contact), and when a rule rules it out. */
export type NewContactGiven = { tags: string[]; listIds: number[]; company: boolean; email?: string };

/** Notes for create_contact: a campaign whose audience names a group the new contact joins, or a
 *  rule segment it may match (`misses` = a rule this contact certainly can't match). */
export async function newContactCampaignNotes(db: D1Database, given: NewContactGiven, misses: (r: SegmentRule) => boolean, now: Date = new Date()): Promise<string[]> {
	const resends = given.email ? await pendingResendNotes(db, [], [given.email], now) : [];
	const campaigns = await liveCampaigns(db);
	if (!campaigns.length) return resends;
	const joins = new Set<number>(given.listIds); // tags too: the caller adds their ids
	const tz = await getTimezone(db);
	const notes: string[] = [];
	for (const c of campaigns) {
		const hit = c.groups.filter((g) => {
			if (joins.has(g.list_id) || (g.kind === 'company' && given.company)) return true;
			if (!g.rules) return false;
			const live = g.rules.rules.filter((r) => !!r && typeof r === 'object' && !r.invalid);
			if (!live.length) return false;
			const out = live.filter(misses).length;
			return g.rules.match === 'any' ? out < live.length : out === 0;
		});
		if (hit.length) notes.push(campaignNote(c, tz, now, hit.map((g) => g.name)));
	}
	return [...notes, ...resends];
}

/** Notes for a segment whose rules change (update_segment_rules and its Undo): every live campaign
 *  whose audience uses it, or uses a segment whose `list` rule names it. */
export async function segmentCampaignNotes(db: D1Database, listId: number, now: Date = new Date()): Promise<string[]> {
	const campaigns = await liveCampaigns(db);
	if (!campaigns.length) return [];
	const tz = await getTimezone(db);
	const notes: string[] = [];
	for (const c of campaigns) {
		const hit = c.groups.filter((g) => g.list_id === listId || (!!g.rules && rulesRead(g.rules.rules, { listIds: [listId] })));
		if (hit.length) notes.push(campaignNote(c, tz, now, hit.map((g) => g.name)));
	}
	return notes;
}
