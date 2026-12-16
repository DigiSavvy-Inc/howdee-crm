// #807: can automations start each other in a loop through tag changes? Automation A has a tag step
// (with "Let this change start other automations" on) that adds a tag B starts on, and B adds a tag
// A starts on. Read-only; used by the editor and the activation check, which only warn: the engine
// stops any chain after TAG_CHAIN_MAX_HOPS anyway.

import { TAG_CHAIN_MAX_HOPS, stepTagChanges } from '$lib/automation-tags';

/**
 * The shortest loop through `automationId` (its own name first and last, e.g. ["A", "B", "A"]), or
 * null. Other automations count while active or paused (a paused one records starts for its
 * resume); `automationId` counts whatever its status.
 */
export async function tagLoopFor(db: D1Database, automationId: number): Promise<string[] | null> {
	const [steps, triggers, names] = await db.batch([
		db.prepare(
			`SELECT s.automation_id, s.tag_changes, s.tag_action, s.tag_name FROM automation_steps s
			 JOIN automations a ON a.id = s.automation_id
			 WHERE s.type = 'tag' AND s.tag_fires_triggers = 1 AND (a.status IN ('active', 'paused') OR a.id = ?)`
		).bind(automationId),
		db.prepare(
			`SELECT t.automation_id, LOWER(l.name) AS tag FROM automation_triggers t
			 JOIN lists l ON l.id = t.trigger_list_id AND l.kind = 'tag'
			 JOIN automations a ON a.id = t.automation_id
			 WHERE t.trigger_type = 'list_added' AND (a.status IN ('active', 'paused') OR a.id = ?)`
		).bind(automationId),
		db.prepare(`SELECT id, name FROM automations WHERE status IN ('active', 'paused') OR id = ?`).bind(automationId)
	]);

	// Who starts on each tag.
	const startsOn = new Map<string, Set<number>>();
	for (const t of triggers.results as { automation_id: number; tag: string }[]) {
		const set = startsOn.get(t.tag) ?? new Set<number>();
		set.add(t.automation_id);
		startsOn.set(t.tag, set);
	}
	// X → Y when a tag step of X adds a tag Y starts on (never X → X: a step never starts its own).
	const edges = new Map<number, Set<number>>();
	for (const s of steps.results as { automation_id: number; tag_changes: string | null; tag_action: string | null; tag_name: string | null }[]) {
		for (const name of stepTagChanges(s).add) {
			for (const y of startsOn.get(name.toLowerCase()) ?? []) {
				if (y === s.automation_id) continue;
				const out = edges.get(s.automation_id) ?? new Set<number>();
				out.add(y);
				edges.set(s.automation_id, out);
			}
		}
	}

	// Breadth-first from automationId until an edge leads back to it.
	const parent = new Map<number, number>();
	const queue = [automationId];
	const seen = new Set([automationId]);
	while (queue.length) {
		const x = queue.shift()!;
		for (const y of edges.get(x) ?? []) {
			if (y === automationId) {
				const path = [x];
				while (path[0] !== automationId) path.unshift(parent.get(path[0])!);
				const nameOf = new Map((names.results as { id: number; name: string }[]).map((r) => [r.id, r.name]));
				return [...path, automationId].map((id) => nameOf.get(id) ?? `#${id}`);
			}
			if (seen.has(y)) continue;
			seen.add(y);
			parent.set(y, x);
			queue.push(y);
		}
	}
	return null;
}

/** The warning text for a loop. */
export function tagLoopWarning(loop: string[]): string {
	return `These automations can start each other in a loop through tag changes: ${loop.map((n) => `“${n}”`).join(' → ')}. A change can pass through at most ${TAG_CHAIN_MAX_HOPS} automations within 24 hours, but check this is what you want.`;
}
