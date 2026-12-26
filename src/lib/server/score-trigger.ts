// #467: the "Score changes" (`score_changed`) automation trigger. The scoring engine's cache
// step (scoring/engine.ts `computePairs`) appends a `score_change_events` row whenever a
// watched score's value or band changes; the heartbeat drains them here right after
// `runScoringJob` (and the inline recomputes of the contact page / API / assistant / bulk
// adjust are picked up on the next tick). The engine can't call `enroll()` itself — it sits in
// the assistant / MCP import graph, which must never reach the automation engine.
//
// Matching (`scoreChangeMatches`) only fires on a real transition (crossing a value, entering
// a band, a change), never on every tick. Entry rules, re-entry and the one-active-pass rule
// apply through `enroll()`; paused automations record pending triggers (#397).
// #552: rows marked `quiet` (the assistant caused the change) are drained and dropped.
// #807: a change another automation's step caused (`actor_automation_id`, recorded for restart
// automations) starts this one with that automation's latest pass chain (`nextChain`: hops + 1
// within 24 hours of the chain's start); past TAG_CHAIN_MAX_HOPS it does not start. Other causes are held by the daily limit in enroll().

import { parseScoreTriggerConfig, scoreChangeMatches, type ScoreChange } from '$lib/score-trigger';
import { actorChainHops, noteChainCapped, wouldStart } from './automations';
import { keepStarts, startOrKeep } from './start-safe';
import { TAG_CHAIN_MAX_HOPS } from '$lib/automation-tags';
import { logEvent } from './automation-flow';
import { liveTriggersOfType } from './automation-triggers';

export const DRAIN_BATCH = 1000;

/** `quiet` = changes the assistant caused (#552), drained without matching. */
export type ScoreTriggerSummary = { events: number; matched: number; enrolled: number; pending: number; quiet?: number };

/** #806: `actor_automation_id` = the automation whose own step caused the change (its own
 *  "Score changes" start is not fired by it). */
type EventRow = ScoreChange & { id: number; contact_id: number; actor_automation_id?: number | null };

type LiveTrigger = Awaited<ReturnType<typeof liveTriggersOfType>>[number];

/** Match a batch of changes against every active / paused score_changed automation. #886: each
 *  automation on its own: one that fails keeps its starts as pending starts, the others go on. */
export async function fireScoreTriggers(db: D1Database, events: EventRow[], now: Date = new Date(), given?: LiveTrigger[]): Promise<ScoreTriggerSummary> {
	const summary: ScoreTriggerSummary = { events: events.length, matched: 0, enrolled: 0, pending: 0 };
	if (!events.length) return summary;
	// #805: one row per "Score changes" trigger (an automation may have several).
	// #807: the chain each acting automation brings, read once per (automation, contact) per drain.
	const chains = new Map<string, { hops: number; startedAt: string | null }>();
	const chainOf = async (actor: number, contactId: number) => {
		const key = `${actor}:${contactId}`;
		if (!chains.has(key)) chains.set(key, (await actorChainHops(db, actor, [contactId], now)).get(contactId) ?? { hops: 0, startedAt: null });
		return chains.get(key)!;
	};
	const autos = { results: (given ?? (await liveTriggersOfType(db, 'score_changed'))).map((t) => ({ id: t.automation_id, status: t.status, trigger_config: t.trigger_config, trigger_id: t.id })) };
	for (const a of autos.results) {
		const cfg = parseScoreTriggerConfig(a.trigger_config);
		const hits = events.filter((e) => scoreChangeMatches(cfg, e));
		const ids = [...new Set(hits.map((e) => e.contact_id))];
		if (!ids.length) continue;
		// #806: contacts whose every matching change this automation made itself.
		const ownChangeIds = ids.filter((c) => hits.every((e) => e.contact_id !== c || e.actor_automation_id === a.id));
		const source = `score:${cfg.score_id}`;
		summary.matched += ids.length;
		if (a.status === 'paused') {
			if (await keepStarts(db, a.id, ids, source, a.trigger_id, { ownChangeIds })) summary.pending += ids.length;
			continue;
		}
		const settled = new Set<number>(); // #886: started, kept or held by the chain limit
		try {
			// #807: by chain length (another automation's change carries its chain); past the limit, none.
			const groups = new Map<string, { hops: number; startedAt: string | null; ids: number[] }>();
			for (const c of ids) {
				let chain = { hops: 0, startedAt: null as string | null };
				let actor: number | null = null;
				for (const ev of hits) {
					if (ev.contact_id !== c || !ev.actor_automation_id || ev.actor_automation_id === a.id) continue;
					const h = await chainOf(ev.actor_automation_id, c);
					if (h.hops > chain.hops) [chain, actor] = [h, ev.actor_automation_id];
				}
				if (actor !== null && chain.hops > TAG_CHAIN_MAX_HOPS) {
					settled.add(c);
					if (await wouldStart(db, a.id, c)) await noteChainCapped(db, actor, c, now);
					continue;
				}
				const key = `${chain.hops}|${chain.startedAt ?? ''}`;
				const g = groups.get(key) ?? { ...chain, ids: [] };
				g.ids.push(c);
				groups.set(key, g);
			}
			const created: number[] = [];
			for (const g of groups.values()) {
				const r = await startOrKeep(db, a.id, g.ids, { now, trigger: { id: a.trigger_id, type: 'score_changed' }, ownChangeIds, chainHops: g.hops, chainStartedAt: g.startedAt }, source);
				for (const c of g.ids) settled.add(c);
				summary.enrolled += r.enrolled;
				summary.pending += r.kept;
				created.push(...r.created);
			}
			if (!created.length) continue;
			const passes = await db
				.prepare('SELECT id, contact_id FROM automation_enrollments WHERE id IN (SELECT value FROM json_each(?))')
				.bind(JSON.stringify(created))
				.all<{ id: number; contact_id: number }>();
			for (const p of passes.results) {
				const ev = events.find((e) => e.contact_id === p.contact_id && scoreChangeMatches(cfg, e));
				const detail = ev ? `${ev.old_value} → ${ev.new_value}${ev.new_band ? ` (${ev.new_band})` : ''}` : null;
				await logEvent(db, { id: p.id, automation_id: a.id, contact_id: p.contact_id }, null, 'trigger:score_changed', detail);
			}
		} catch (e) {
			console.error(`score trigger: automation ${a.id} failed:`, e instanceof Error ? e.message : e);
			const rest = ids.filter((c) => !settled.has(c));
			if (rest.length && (await keepStarts(db, a.id, rest, source, a.trigger_id, { ownChangeIds }))) summary.pending += rest.length;
		}
	}
	return summary;
}

/** The tick step: read ≤ DRAIN_BATCH recorded changes (oldest first), fire, delete them. */
export async function processScoreTriggers(db: D1Database, now: Date = new Date()): Promise<ScoreTriggerSummary> {
	// #886: the changes and the triggers' settings are read at one moment, so a band renamed in between
	// can't make a change match the wrong band.
	const [res, cfgs] = await db.batch([
		db
			.prepare(
				`SELECT id, contact_id, score_id, old_value, new_value, old_band, new_band, quiet, actor_automation_id FROM score_change_events ORDER BY id LIMIT ?`
			)
			.bind(DRAIN_BATCH),
		db.prepare("SELECT id, trigger_config FROM automation_triggers WHERE trigger_type = 'score_changed'")
	]);
	const rows = res.results as (EventRow & { quiet: number })[];
	if (!rows.length) return { events: 0, matched: 0, enrolled: 0, pending: 0, quiet: 0 };
	const configs = new Map((cfgs.results as { id: number; trigger_config: string | null }[]).map((t) => [t.id, t.trigger_config]));
	// Read before the delete: when this fails, the changes are still there for the next tick.
	const live = (await liveTriggersOfType(db, 'score_changed')).map((t) => (configs.has(t.id) ? { ...t, trigger_config: configs.get(t.id) ?? null } : t));
	// Delete first: a failing automation must not replay the same changes forever.
	await db.prepare('DELETE FROM score_change_events WHERE id <= ?').bind(rows[rows.length - 1].id).run();
	// #552: a change the assistant caused never enrolls (nor records a pending trigger).
	const events = rows.filter((r) => !r.quiet);
	return { ...(await fireScoreTriggers(db, events, now, live)), events: rows.length, quiet: rows.length - events.length };
}
