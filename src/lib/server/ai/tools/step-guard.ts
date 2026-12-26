// #885: people who are in an automation right now. The engine re-reads contact data at a wait, a
// Condition step and the exit goals, so an assistant write can move someone on, send them down
// another lane or keep them in, and the next step may send. Each case is one card note.
//
// What is checked, for the contacts' active passes in active or paused automations:
//  - they are at, or can still reach, a rules / date-field wait or a Condition step that reads what
//    changes (every lane, a jump, the re-join after a lane);
//  - an exit goal that the change can keep from ending their pass (goals run before every step);
//  - they are unsubscribed or archived and the change makes them mailable again;
//  - their address changes, so later emails go to the new one.
//
// Fast: one query for the passes and their automations' steps, plus one for the rules of every
// list / segment those steps name (only when they name one). Read-only, engine-free.

import { parseExitRules, stepHasLanes, type ExitRule } from '$lib/automation-flow';
import { legacyGateToRules } from '$lib/condition-rules';
import { parseRules } from '../../segment-query';
import { ruleListIds, rulesRead, type TouchedAttrs } from './guard-reads';

type StepRow = {
	automation_id: number;
	name: string;
	exit_rules: string | null;
	id: number;
	parent_step_id: number | null;
	branch_label: string | null;
	position: number;
	type: string;
	wait_config: string | null;
	gate_kind: string | null;
	gate_name: string | null;
	gate_value: string | null;
	gate_rules: string | null;
	gate_ref_id: number | null;
	action_kind: string | null;
	target_step_id: number | null;
	n: number; // the contacts whose pass is at this step
	blocked: number; // of those, unsubscribed or archived now
};

type ListRow = { id: number; name: string; kind: string; rules: string | null };

/** Every step of each automation the contacts have an active pass in (`ids` null = anyone). */
async function passSteps(db: D1Database, ids: number[] | null): Promise<StepRow[]> {
	const stmt = db.prepare(
		`WITH p AS (
			SELECT e.automation_id, e.current_step_id, COUNT(DISTINCT e.contact_id) AS n,
			       COUNT(DISTINCT CASE WHEN c.subscribed = 0 OR c.archived_at IS NOT NULL THEN c.id END) AS blocked
			FROM automation_enrollments e JOIN contacts c ON c.id = e.contact_id
			WHERE e.status = 'active'${ids ? ' AND e.contact_id IN (SELECT value FROM json_each(?))' : ''}
			GROUP BY e.automation_id, e.current_step_id
		 )
		 SELECT s.automation_id, a.name, a.exit_rules, s.id, s.parent_step_id, s.branch_label, s.position, s.type, s.wait_config,
		        s.gate_kind, s.gate_name, s.gate_value, s.gate_rules, s.gate_ref_id, s.action_kind, s.target_step_id,
		        COALESCE(p.n, 0) AS n, COALESCE(p.blocked, 0) AS blocked
		 FROM automation_steps s JOIN automations a ON a.id = s.automation_id
		 LEFT JOIN p ON p.automation_id = s.automation_id AND p.current_step_id = s.id
		 WHERE s.automation_id IN (SELECT automation_id FROM p) AND a.status IN ('active', 'paused')
		 ORDER BY a.id, s.position, s.id`
	);
	return (await (ids ? stmt.bind(JSON.stringify(ids)) : stmt).all<StepRow>()).results;
}

/** What a step reads: a rule list, or one date field. Null = nothing about the contact. */
function stepReadsWhat(s: StepRow): { rules: unknown[] } | { field: string } | null {
	try {
		if (s.type === 'branch') {
			const own = s.gate_rules ? (JSON.parse(s.gate_rules) as { rules?: unknown } | null) : null;
			const rules = Array.isArray(own?.rules) ? own.rules : legacyGateToRules(s)?.rules;
			return rules?.length ? { rules } : null;
		}
		if (s.type !== 'wait' || !s.wait_config) return null;
		const w = JSON.parse(s.wait_config) as { mode?: unknown; rules?: { rules?: unknown } | null; field?: unknown } | null;
		if (w?.mode === 'rules') return Array.isArray(w.rules?.rules) ? { rules: w.rules.rules } : null;
		const field = w?.mode === 'field_date' ? String(w.field ?? '').trim() : '';
		return field ? { field } : null;
	} catch {
		return null; // unreadable JSON: the engine reads nothing about the contact from it either
	}
}

/** The named lists, and every list a named segment's own rules name, in one query (a cycle ends:
 *  UNION drops repeats). */
async function loadLists(db: D1Database, ids: number[]): Promise<Map<number, ListRow>> {
	if (!ids.length) return new Map();
	const rows = await db
		.prepare(
			`WITH RECURSIVE need(id) AS (
				SELECT CAST(value AS INTEGER) FROM json_each(?)
				UNION
				SELECT CAST(CASE WHEN r.type = 'object' THEN json_extract(r.value, '$.value') END AS INTEGER)
				FROM need JOIN lists l ON l.id = need.id
				JOIN json_each(CASE WHEN json_valid(l.rules) THEN l.rules ELSE '{}' END, '$.rules') r
				WHERE CASE WHEN r.type = 'object' THEN json_extract(r.value, '$.field') END = 'list'
			 )
			 SELECT id, name, kind, rules FROM lists WHERE id IN (SELECT id FROM need)`
		)
		.bind(JSON.stringify([...new Set(ids)]))
		.all<ListRow>();
	return new Map(rows.results.map((r) => [r.id, r]));
}

/** The rule-based segments among `lists` whose own rules read what changes, directly or through a
 *  segment they name. Archived contacts are in no such segment, so archive / restore moves every one. */
function segmentsRead(lists: Map<number, ListRow>, t: TouchedAttrs): Set<number> {
	const segs = [...lists.values()].flatMap((l) => {
		const rules = l.kind === 'segment' ? parseRules(l.rules)?.rules : null;
		return rules ? [{ id: l.id, rules }] : [];
	});
	const read = new Set(segs.filter((s) => t.archived || rulesRead(s.rules, t)).map((s) => s.id));
	for (let grew = true; grew; ) {
		grew = false;
		for (const s of segs) {
			if (read.has(s.id) || !ruleListIds(s.rules).some((id) => read.has(id))) continue;
			read.add(s.id);
			grew = true;
		}
	}
	return read;
}

/** The steps a contact at `s` can go to next (the engine's nextStep / enterLane / goto_step). */
function nextSteps(s: StepRow, steps: StepRow[], byId: Map<number, StepRow>): StepRow[] {
	const lane = (parent: number | null, label: string | null, after = -Infinity) =>
		steps.find((x) => x.parent_step_id === parent && x.branch_label === label && x.position > after);
	const following = (from: StepRow): StepRow | undefined => {
		let at: StepRow | undefined = from;
		for (let depth = 0; at && depth <= 20; depth++) {
			const sibling = lane(at.parent_step_id, at.branch_label, at.position);
			if (sibling) return sibling;
			at = at.parent_step_id === null ? undefined : byId.get(at.parent_step_id);
		}
		return undefined;
	};
	if (s.type === 'end') return [];
	const next = following(s);
	const out = stepHasLanes(s) ? [lane(s.id, 'yes') ?? next, lane(s.id, 'no') ?? next] : [next];
	if (s.type === 'action' && s.action_kind === 'goto_step' && s.target_step_id) out.push(byId.get(s.target_step_id));
	return out.filter((x): x is StepRow => !!x);
}

/** Can a contact at `from` still reach a step that `hit`s, `from` included? A jump back ends the walk. */
function reaches(from: StepRow, steps: StepRow[], byId: Map<number, StepRow>, hit: (s: StepRow) => boolean): boolean {
	const seen = new Set([from.id]);
	const todo = [from];
	for (let s = todo.pop(); s; s = todo.pop()) {
		if (hit(s)) return true;
		for (const n of nextSteps(s, steps, byId)) {
			if (seen.has(n.id)) continue;
			seen.add(n.id);
			todo.push(n);
		}
	}
	return false;
}

/** Can this change keep the goal from ending the pass? A change that only makes a goal true ends
 *  the pass, which sends nothing. A stage goal reads history, which a write never takes back. */
function goalHolds(g: ExitRule, t: TouchedAttrs, lists: Map<number, ListRow>, read: Set<number>): boolean {
	if (g.kind === 'tag' || g.kind === 'no_tag') {
		const name = (g.tag_id ? lists.get(g.tag_id)?.name : undefined) ?? g.tag;
		return !!t.tags?.some((x) => x.toLowerCase() === name.toLowerCase()) && (g.kind === 'tag') === !!t.removed;
	}
	if (g.kind !== 'segment') return false;
	// A company change takes the contact out of its old company group.
	if (lists.get(g.list_id)?.kind === 'company' && (t.company || t.companyName)) return true;
	const dynamic = lists.get(g.list_id)?.kind === 'segment' && !!parseRules(lists.get(g.list_id)?.rules);
	// A rule-based segment can go either way, so it asks; a hand-picked group only when they leave it.
	return dynamic ? read.has(g.list_id) || !!t.listIds?.includes(g.list_id) : !!t.removed && !!t.listIds?.includes(g.list_id);
}

/**
 * Card notes for `ids`' active passes (null = everyone's, for a segment whose rules change).
 * One note per automation and reason.
 */
export async function activePassNotes(db: D1Database, ids: number[] | null, t: TouchedAttrs): Promise<string[]> {
	if (ids && !ids.length) return [];
	const rows = await passSteps(db, ids);
	if (!rows.length) return [];
	const byId = new Map(rows.map((s) => [s.id, s]));
	const reads = new Map(rows.map((s) => [s.id, stepReadsWhat(s)]));
	const goals = new Map(rows.map((s) => [s.automation_id, s.exit_rules]));
	const named = [...reads.values()].flatMap((r) => (r && 'rules' in r ? ruleListIds(r.rules) : []));
	const parsedGoals = new Map([...goals].map(([id, raw]) => [id, parseExitRules(raw)]));
	for (const g of [...parsedGoals.values()].flat()) {
		if (g.kind === 'segment') named.push(g.list_id);
		else if ((g.kind === 'tag' || g.kind === 'no_tag') && g.tag_id && t.tags?.length) named.push(g.tag_id);
	}
	const lists = await loadLists(db, named);
	const read = segmentsRead(lists, t);
	const stepReads = (s: StepRow): boolean => {
		const r = reads.get(s.id);
		if (!r) return false;
		if ('field' in r) return !!t.fields?.some((f) => f.toLowerCase() === r.field.toLowerCase());
		return rulesRead(r.rules, t) || ruleListIds(r.rules).some((id) => read.has(id));
	};

	const notes: string[] = [];
	for (const [automationId, exits] of parsedGoals) {
		const steps = rows.filter((s) => s.automation_id === automationId);
		const name = steps[0].name;
		const total = steps.reduce((n, s) => n + s.n, 0);
		const blocked = steps.reduce((n, s) => n + s.blocked, 0);
		const who = (n: number) =>
			ids ? `${n.toLocaleString('en-US')} of these contacts ${n === 1 ? 'is' : 'are'}` : `${n.toLocaleString('en-US')} contact${n === 1 ? ' is' : 's are'}`;
		const add = (n: number, text: string) => {
			if (n) notes.push(`Automation “${name}”: ${who(n)} ${text}`);
		};
		let waiting = 0;
		let field: string | undefined;
		let deciding = 0;
		for (const s of steps) {
			if (!s.n) continue;
			if (s.type === 'wait' && stepReads(s)) {
				waiting += s.n;
				const r = reads.get(s.id);
				if (r && 'field' in r) field = r.field;
			} else if (reaches(s, steps, byId, stepReads)) deciding += s.n;
		}
		add(
			waiting,
			`waiting at a step that ${field ? `waits for the date in “${field}”` : 'waits until conditions are met'}. This change can move them on to the next step, which may send an email.`
		);
		add(deciding, 'in it, with a step still to come that checks what this changes. This change can decide which emails they get.');
		if (exits.some((g) => goalHolds(g, t, lists, read))) {
			add(total, 'in it, and it ends early for people who meet a goal that reads what this changes. This change can keep them in it, so they may get its next emails.');
		}
		if ((t.subscribed && !t.addressOptedOut) || t.archived) add(blocked, 'still in it but can’t get its emails now. If this change lets them get email again, its next emails can go to them.');
		if (t.email && !t.addressOptedOut) add(total, 'in it. Its next emails go to the new address.');
	}
	return notes;
}
