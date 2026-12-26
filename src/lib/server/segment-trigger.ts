// #413: "Added to segment" for rule-based (dynamic) segments. Nothing ever adds a contact to
// one — there are no list_members rows — so autoEnroll never fires for them. Instead the
// heartbeat polls: for every active or paused `list_added` automation whose trigger list is a
// dynamic segment, it compares the segment's current members with the stored snapshot
// (`segment_trigger_members`, migration 0103; per trigger since #805). New entrants go through enroll() (re-entry and
// #412's entry conditions apply) or, for a paused automation, into automation_pending_triggers
// (#397). Contacts who left are dropped from the snapshot, so coming back is a new entry.
//
// No snapshot yet for this segment (`segment_trigger_state`) = take a baseline and enroll
// nobody: the people already in the segment were not "added". The activate action does this
// up front and can offer to enroll them; the tick does it for any other activation path.
//
// #805: an automation may have several start triggers, so the snapshot and the baseline are kept
// per trigger (`trigger_segment_members` / `trigger_segment_state`, migration 0144).
//
// At most SEGMENT_TRIGGER_CAP entrants per tick across all automations. Entrants over the cap
// are left out of the snapshot, so the next tick sees them as new again and takes them then.
//
// #806: an entrant whose entry this automation caused itself (a step's change, or a tag-on-open /
// tag-on-click of its own email; `automation_own_changes`, written by markOwnChange) is passed to
// enroll() as an own change: a restart-mode automation neither starts nor restarts them. After an
// automation's triggers are polled, its markers written before the poll began are removed (when
// entrants were held back by the cap, only the markers of the contacts taken), so a marker lasts
// exactly until the poll that looks at that contact.
//
// #807: a marker also carries the chain of automations starting each other: an entrant whose
// entry another automation's own change caused (its marker, written in the last
// MARKER_CHAIN_MINUTES) starts this one with that automation's latest pass chain (`nextChain`:
// hops + 1 within 24 hours of the chain's start), and past TAG_CHAIN_MAX_HOPS is not started (the
// path says why, the other automation warns). An older marker is not counted for hops (it still
// serves its own automation's own-change rule above). Markers exist only for restart automations;
// any other cause is held by the daily limit in enroll(). So markers of automations without a
// segment start are read too, and removed once a whole poll has looked at them. Accepted gap: an
// entrant held back by SEGMENT_TRIGGER_CAP whose marker is removed before the poll that takes it
// starts at hops 0; the daily limit covers that case too.

import { actorChainHops, noteChainCapped, wouldStart } from './automations';
import { keepStarts, startOrKeep } from './start-safe';
import { TAG_CHAIN_MAX_HOPS } from '$lib/automation-tags';
import { parseRules, segmentMembershipSql, type SegmentRules } from './segment-query';
import { sqliteUtc } from './businessdays';
import { loadRuleHealth } from './rule-health';

export const SEGMENT_TRIGGER_CAP = 2000;
/** #806: own-change markers older than this are removed by the poll's housekeeping. */
export const OWN_CHANGE_KEEP_DAYS = 7;
/** #807: another automation's marker only gives an entrant its chain when this recent. */
export const MARKER_CHAIN_MINUTES = 10;
const IN_CHUNK = 500;

type Tracked = { id: number; trigger_id: number; status: string; list_id: number; rules: SegmentRules };

export type SegmentTriggerSummary = {
	automations: number;
	baselined: number;
	entered: number;
	enrolled: number;
	pending: number;
	left: number;
	/** Automations with entrants held back by the cap (taken next tick). */
	deferred: number;
	/** #836: triggers not polled because their segment is broken (snapshot kept); only when any. */
	broken?: number;
	/** #886: triggers that failed this tick (tried again next tick); only when any. */
	failed?: number;
};

export type SegmentTrigger = { trigger_id: number; list_id: number; name: string; rules: SegmentRules };

/** #805: the dynamic segments an automation's start triggers point at (none = no such trigger). */
export async function segmentTriggersOf(db: D1Database, automationId: number): Promise<SegmentTrigger[]> {
	const rows = await db
		.prepare(
			`SELECT t.id AS trigger_id, l.id, l.name, l.rules FROM automation_triggers t JOIN lists l ON l.id = t.trigger_list_id
			 WHERE t.automation_id = ? AND t.trigger_type = 'list_added' AND l.kind = 'segment' AND l.rules IS NOT NULL
			 ORDER BY t.position, t.id`
		)
		.bind(automationId)
		.all<{ trigger_id: number; id: number; name: string; rules: string }>();
	const out: SegmentTrigger[] = [];
	for (const r of rows.results) {
		const rules = parseRules(r.rules);
		if (rules) out.push({ trigger_id: r.trigger_id, list_id: r.id, name: r.name, rules });
	}
	return out;
}

function membersSql(rules: SegmentRules): { sql: string; params: unknown[] } {
	const m = segmentMembershipSql(rules, 'c.id');
	return { sql: `SELECT c.id FROM contacts c WHERE ${m.sql}`, params: m.params };
}

/** Subscribed members right now — what the activate confirm offers to enroll. */
export async function segmentEligibleCount(db: D1Database, rules: SegmentRules): Promise<number> {
	const m = membersSql(rules);
	const row = await db
		.prepare(`SELECT COUNT(*) AS n FROM contacts WHERE subscribed = 1 AND id IN (${m.sql})`)
		.bind(...m.params)
		.first<{ n: number }>();
	return row?.n ?? 0;
}

/** Whether this trigger already has a snapshot of this segment (an earlier activation took one). */
export async function segmentBaselineExists(db: D1Database, triggerId: number, listId: number): Promise<boolean> {
	const state = await db
		.prepare('SELECT list_id FROM trigger_segment_state WHERE trigger_id = ?')
		.bind(triggerId)
		.first<{ list_id: number }>();
	return state?.list_id === listId;
}

/** Snapshot the segment's current members without enrolling anyone, unless a snapshot for
 *  this same segment already exists (then it is kept, so entrants aren't swallowed). Returns
 *  true when a fresh baseline was taken. */
export async function ensureSegmentBaseline(
	db: D1Database,
	triggerId: number,
	listId: number,
	rules: SegmentRules
): Promise<boolean> {
	if (await segmentBaselineExists(db, triggerId, listId)) return false;
	const m = membersSql(rules);
	await db.batch([
		db.prepare('DELETE FROM trigger_segment_members WHERE trigger_id = ?').bind(triggerId),
		db
			.prepare(`INSERT OR IGNORE INTO trigger_segment_members (trigger_id, contact_id) SELECT ?, id FROM (${m.sql})`)
			.bind(triggerId, ...m.params),
		db
			.prepare(
				`INSERT INTO trigger_segment_state (trigger_id, list_id, baselined_at) VALUES (?, ?, datetime('now'))
				 ON CONFLICT(trigger_id) DO UPDATE SET list_id = excluded.list_id, baselined_at = excluded.baselined_at`
			)
			.bind(triggerId, listId)
	]);
	return true;
}

/** Heartbeat: poll every tracked automation's segment, enroll (or record) new entrants. */
export async function processSegmentTriggers(db: D1Database, now: Date = new Date()): Promise<SegmentTriggerSummary> {
	const pollStart = sqliteUtc(now);
	const summary: SegmentTriggerSummary = { automations: 0, baselined: 0, entered: 0, enrolled: 0, pending: 0, left: 0, deferred: 0 };
	const rows = await db
		.prepare(
			`SELECT a.id, t.id AS trigger_id, a.status, l.id AS list_id, l.rules
			 FROM automation_triggers t JOIN automations a ON a.id = t.automation_id JOIN lists l ON l.id = t.trigger_list_id
			 WHERE a.status IN ('active', 'paused') AND t.trigger_type = 'list_added' AND l.kind = 'segment' AND l.rules IS NOT NULL
			 ORDER BY a.id, t.position, t.id`
		)
		.all<{ id: number; trigger_id: number; status: string; list_id: number; rules: string }>();
	const tracked: Tracked[] = [];
	for (const r of rows.results) {
		const rules = parseRules(r.rules);
		if (rules) tracked.push({ id: r.id, trigger_id: r.trigger_id, status: r.status, list_id: r.list_id, rules });
	}

	// Snapshots of triggers no longer tracked (trigger changed or removed, set back to draft) go,
	// so a later switch back starts from a fresh baseline instead of a stale one.
	const keep = JSON.stringify(tracked.map((t) => t.trigger_id));
	await db.batch([
		db.prepare('DELETE FROM trigger_segment_members WHERE trigger_id NOT IN (SELECT value FROM json_each(?))').bind(keep),
		db.prepare('DELETE FROM trigger_segment_state WHERE trigger_id NOT IN (SELECT value FROM json_each(?))').bind(keep),
		// #806: a marker older than OWN_CHANGE_KEEP_DAYS (a contact a capped poll never took) is
		// housekeeping. #807: markers of automations without a segment start are kept for this poll
		// (they carry the chain to other automations) and removed after it.
		db.prepare('DELETE FROM automation_own_changes WHERE at < ?').bind(sqliteUtc(new Date(now.getTime() - OWN_CHANGE_KEEP_DAYS * 86_400_000)))
	]);
	// #806: per automation, whether entrants were held back, and who was taken.
	const polled = new Map<number, { deferred: boolean; taken: number[] }>();

	// #836: a broken segment (a deleted list, tag or score in its rules, or a segment it names that
	// has one) is not polled: its snapshot is kept as it was (nobody leaves it), no baseline is
	// taken from it, and nobody enters. Once it is repaired, the people already in the snapshot
	// are not new.
	const health = tracked.length ? await loadRuleHealth(db) : null;

	let budget = SEGMENT_TRIGGER_CAP;
	for (const t of tracked) {
		summary.automations++;
		const mark = polled.get(t.id) ?? { deferred: false, taken: [] };
		polled.set(t.id, mark);
		if (health?.brokenSegments.has(t.list_id)) {
			summary.broken = (summary.broken ?? 0) + 1;
			continue;
		}
		// #886: each automation on its own. `settled` = the entrants dealt with (started, kept as a
		// pending start, or held by the chain limit): only they become "seen". When something fails, the
		// others are new again next tick, and the next automation goes on.
		let take: number[] = [];
		const own: number[] = [];
		const settled = new Set<number>();
		let failed = false;
		try {
			if (await ensureSegmentBaseline(db, t.trigger_id, t.list_id, t.rules)) {
				summary.baselined++;
				continue;
			}
			const m = membersSql(t.rules);
			const left = await db
				.prepare(`DELETE FROM trigger_segment_members WHERE trigger_id = ? AND contact_id NOT IN (${m.sql})`)
				.bind(t.trigger_id, ...m.params)
				.run();
			summary.left += left.meta.changes ?? 0;

			// One past the budget, to know whether anyone was held back.
			const entrants = (
				await db
					.prepare(
						`SELECT id FROM (${m.sql}) WHERE id NOT IN (SELECT contact_id FROM trigger_segment_members WHERE trigger_id = ?)
						 ORDER BY id LIMIT ?`
					)
					.bind(...m.params, t.trigger_id, Math.max(0, budget) + 1)
					.all<{ id: number }>()
			).results.map((r) => r.id);
			take = entrants.slice(0, Math.max(0, budget));
			if (entrants.length > take.length) {
				summary.deferred++;
				mark.deferred = true;
			}
			if (take.length === 0) continue;
			budget -= take.length;
			summary.entered += take.length;

			// #806: whose entry this automation caused itself (its own-change markers).
			for (let i = 0; i < take.length; i += IN_CHUNK) {
				const rows = await db
					.prepare('SELECT contact_id FROM automation_own_changes WHERE automation_id = ? AND contact_id IN (SELECT value FROM json_each(?))')
					.bind(t.id, JSON.stringify(take.slice(i, i + IN_CHUNK)))
					.all<{ contact_id: number }>();
				own.push(...rows.results.map((r) => r.contact_id));
			}
			if (t.status === 'paused') {
				if (await keepStarts(db, t.id, take, 'segment_entered', t.trigger_id, { ownChangeIds: own })) {
					summary.pending += take.length;
					for (const c of take) settled.add(c);
				}
			} else {
				// #807: by chain length; past the limit, not started.
				const chainOf = await markerChains(db, t.id, take, now);
				const groups = new Map<string, { hops: number; startedAt: string | null; ids: number[] }>();
				for (const c of take) {
					const h = chainOf.get(c);
					if (h && h.hops > TAG_CHAIN_MAX_HOPS) {
						settled.add(c);
						if (await wouldStart(db, t.id, c)) await noteChainCapped(db, h.actor, c, now);
						continue;
					}
					const key = `${h?.hops ?? 0}|${h?.startedAt ?? ''}`;
					const g = groups.get(key) ?? { hops: h?.hops ?? 0, startedAt: h?.startedAt ?? null, ids: [] };
					g.ids.push(c);
					groups.set(key, g);
				}
				for (const g of groups.values()) {
					const r = await startOrKeep(
						db,
						t.id,
						g.ids,
						{ now, trigger: { id: t.trigger_id, type: 'list_added' }, ownChangeIds: own, chainHops: g.hops, chainStartedAt: g.startedAt },
						'segment_entered'
					);
					summary.enrolled += r.enrolled;
					summary.pending += r.kept;
					// Neither started nor kept: left out of the snapshot, so the next tick takes them again.
					const again = new Set(r.unsaved);
					for (const c of g.ids) if (!again.has(c)) settled.add(c);
				}
			}
		} catch (e) {
			failed = true;
			console.error(`segment trigger: automation ${t.id} failed:`, e instanceof Error ? e.message : e);
		}
		const seen = take.filter((c) => settled.has(c));
		mark.taken.push(...seen);
		// Everyone settled is now "seen", whether enroll() took them or not (unsubscribed,
		// entry conditions, re-entry) — same as a list add that enrolls nobody.
		for (let i = 0; i < seen.length; i += IN_CHUNK) {
			const part = JSON.stringify(seen.slice(i, i + IN_CHUNK));
			const write = () =>
				db.prepare(`INSERT OR IGNORE INTO trigger_segment_members (trigger_id, contact_id) SELECT ?, value FROM json_each(?)`).bind(t.trigger_id, part).run();
			try {
				await write().catch(write);
			} catch (e) {
				failed = true;
				console.error(`segment trigger: the snapshot of automation ${t.id} was not saved:`, e instanceof Error ? e.message : e);
			}
		}
		if (failed || seen.length < take.length) {
			summary.failed = (summary.failed ?? 0) + 1;
			mark.deferred = true; // its own-change markers stay for the entrants the next tick looks at
		}
	}
	// #807: markers of automations without a segment start were read by every poll above. (#886: kept
	// for the next tick when one of the polls failed.)
	if (!summary.failed)
		await db
			.prepare('DELETE FROM automation_own_changes WHERE at <= ? AND automation_id NOT IN (SELECT value FROM json_each(?))')
			.bind(pollStart, JSON.stringify([...polled.keys()]))
			.run();
	// #806: the poll has looked at these contacts; their own-change markers are used up.
	for (const [automationId, mark] of polled) {
		if (!mark.deferred) {
			await db.prepare('DELETE FROM automation_own_changes WHERE automation_id = ? AND at <= ?').bind(automationId, pollStart).run();
			continue;
		}
		for (let i = 0; i < mark.taken.length; i += IN_CHUNK) {
			await db
				.prepare('DELETE FROM automation_own_changes WHERE automation_id = ? AND at <= ? AND contact_id IN (SELECT value FROM json_each(?))')
				.bind(automationId, pollStart, JSON.stringify(mark.taken.slice(i, i + IN_CHUNK)))
				.run();
		}
	}
	return summary;
}

/** #807: per entrant, the longest chain another automation's recent own-change marker brings with
 *  it (that automation's latest pass, through nextChain) and that automation. */
async function markerChains(
	db: D1Database,
	automationId: number,
	contactIds: number[],
	now: Date
): Promise<Map<number, { hops: number; startedAt: string | null; actor: number }>> {
	const out = new Map<number, { hops: number; startedAt: string | null; actor: number }>();
	const byActor = new Map<number, number[]>();
	const since = sqliteUtc(new Date(now.getTime() - MARKER_CHAIN_MINUTES * 60_000));
	for (let i = 0; i < contactIds.length; i += IN_CHUNK) {
		const rows = await db
			.prepare('SELECT automation_id, contact_id FROM automation_own_changes WHERE automation_id != ? AND at >= ? AND contact_id IN (SELECT value FROM json_each(?))')
			.bind(automationId, since, JSON.stringify(contactIds.slice(i, i + IN_CHUNK)))
			.all<{ automation_id: number; contact_id: number }>();
		for (const r of rows.results) byActor.set(r.automation_id, [...(byActor.get(r.automation_id) ?? []), r.contact_id]);
	}
	for (const [actor, ids] of byActor) {
		for (const [c, chain] of await actorChainHops(db, actor, ids, now)) {
			if (chain.hops > (out.get(c)?.hops ?? 0)) out.set(c, { ...chain, actor });
		}
	}
	return out;
}
