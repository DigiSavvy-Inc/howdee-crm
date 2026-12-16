// #807: can automations start each other in a loop through tag changes? Automation A has a tag step
// (with "Let this change start other automations" on) that adds a tag B starts on, and B adds a tag
// A starts on. #808: also a tag step that removes a tag a "Tag is removed" automation starts on.
// #810: also an Update a field step that writes a field a "Field changes" automation watches.
// Read-only; used by the editor and the activation check, which only warn: the engine
// stops any chain after TAG_CHAIN_MAX_HOPS anyway.

import { TAG_CHAIN_MAX_HOPS, stepTagChanges } from '$lib/automation-tags';
import { parseUpdateField } from '$lib/automation-actions';
import { parseFieldChanged } from '$lib/contact-triggers';

/**
 * The shortest loop through `automationId` (its own name first and last, e.g. ["A", "B", "A"]), or
 * null. Other automations count while active or paused (a paused one records starts for its
 * resume); `automationId` counts whatever its status.
 */
export async function tagLoopFor(db: D1Database, automationId: number): Promise<string[] | null> {
	const [steps, triggers, names, fieldSteps, fieldTriggers] = await db.batch([
		db.prepare(
			`SELECT s.automation_id, s.tag_changes, s.tag_action, s.tag_name FROM automation_steps s
			 JOIN automations a ON a.id = s.automation_id
			 WHERE s.type = 'tag' AND s.tag_fires_triggers = 1 AND (a.status IN ('active', 'paused') OR a.id = ?)`
		).bind(automationId),
		db.prepare(
			`SELECT t.automation_id, t.trigger_type, LOWER(l.name) AS tag FROM automation_triggers t
			 JOIN lists l ON l.id = t.trigger_list_id AND l.kind = 'tag'
			 JOIN automations a ON a.id = t.automation_id
			 WHERE t.trigger_type IN ('list_added', 'tag_removed') AND (a.status IN ('active', 'paused') OR a.id = ?)`
		).bind(automationId),
		db.prepare(`SELECT id, name FROM automations WHERE status IN ('active', 'paused') OR id = ?`).bind(automationId),
		db.prepare(
			`SELECT s.automation_id, s.action_config FROM automation_steps s
			 JOIN automations a ON a.id = s.automation_id
			 WHERE s.type = 'action' AND s.action_kind = 'update_field' AND (a.status IN ('active', 'paused') OR a.id = ?)`
		).bind(automationId),
		db.prepare(
			`SELECT t.automation_id, t.trigger_config FROM automation_triggers t
			 JOIN automations a ON a.id = t.automation_id
			 WHERE t.trigger_type = 'field_changed' AND (a.status IN ('active', 'paused') OR a.id = ?)`
		).bind(automationId)
	]);

	// Who starts on each tag being added, and on each tag being removed (#808).
	const startsOn = new Map<string, Set<number>>();
	const startsOnRemoved = new Map<string, Set<number>>();
	for (const t of triggers.results as { automation_id: number; trigger_type: string; tag: string }[]) {
		const map = t.trigger_type === 'tag_removed' ? startsOnRemoved : startsOn;
		const set = map.get(t.tag) ?? new Set<number>();
		set.add(t.automation_id);
		map.set(t.tag, set);
	}
	// X → Y when a tag step of X adds a tag Y starts on, or removes a tag Y starts on the removal
	// of (never X → X: a step never starts its own).
	const edges = new Map<number, Set<number>>();
	const link = (x: number, ys: Iterable<number>) => {
		for (const y of ys) {
			if (y === x) continue;
			const out = edges.get(x) ?? new Set<number>();
			out.add(y);
			edges.set(x, out);
		}
	};
	for (const s of steps.results as { automation_id: number; tag_changes: string | null; tag_action: string | null; tag_name: string | null }[]) {
		const changes = stepTagChanges(s);
		for (const name of changes.add) link(s.automation_id, startsOn.get(name.toLowerCase()) ?? []);
		for (const name of changes.remove) link(s.automation_id, startsOnRemoved.get(name.toLowerCase()) ?? []);
	}

	// #810: X → Y when an Update a field step of X writes the field a "Field changes" start of Y watches.
	const startsOnField = new Map<string, Set<number>>();
	for (const t of fieldTriggers.results as { automation_id: number; trigger_config: string | null }[]) {
		const f = parseFieldChanged(t.trigger_config)?.field;
		if (!f) continue;
		const set = startsOnField.get(f) ?? new Set<number>();
		set.add(t.automation_id);
		startsOnField.set(f, set);
	}
	for (const s of fieldSteps.results as { automation_id: number; action_config: string | null }[]) {
		const f = parseUpdateField(s.action_config)?.field;
		if (f) link(s.automation_id, startsOnField.get(f) ?? []);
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
	return `These automations can start each other in a loop through tag or field changes: ${loop.map((n) => `“${n}”`).join(' → ')}. A change can pass through at most ${TAG_CHAIN_MAX_HOPS} automations within 24 hours, but check this is what you want.`;
}
