// #836: what depends on a score, list, segment or tag (for the delete dialogs and the delete
// itself), and which automations use a dead reference or a broken segment right now (the
// activation check, Needs attention). One scan of each table; reads only.
//
// "Depends on X" is traced through segments: a segment naming X depends on it, and so does every
// segment naming that segment (any depth, cycles stop). An automation depends on X when its start
// trigger, contact conditions, a Condition step, a rules wait or an exit goal names X or such a
// segment; draft and scheduled campaigns when an included or excluded group is X or such a segment.

import { ruleScoreId, parseGateRules, ruleSetHasUnreadable, UNREADABLE_RULE } from '$lib/condition-rules';
import { parseExitRules } from '$lib/automation-flow';
import { pausesOnImpact, type DeleteImpact, type ImpactAutomation, type ImpactCampaign, type ImpactPart } from '$lib/delete-impact';
import { parseRules } from './segment-query';
import { listBuiltInPins } from './reports/store';
import { builtInByKey } from './reports/builtins';
import { brokenCause, loadRuleHealth, ruleCompanyId, ruleGroupId, rulesHaveUnreadable, ruleStageId, ruleTagName, type Gone, type RuleRef, type RuleHealth } from './rule-health';
import { brokenCauseSummary } from '$lib/broken-segment';

function parseJson(raw: string | null | undefined): unknown {
	if (!raw) return null;
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

function positiveInt(v: unknown): number | null {
	const n = Number(v);
	return Number.isInteger(n) && n > 0 ? n : null;
}

function rulesOf(raw: unknown): RuleRef[] | null {
	const rules = raw && typeof raw === 'object' ? (raw as { rules?: unknown }).rules : null;
	return Array.isArray(rules) ? (rules.filter((r) => r && typeof r === 'object' && typeof (r as RuleRef).field === 'string') as RuleRef[]) : null;
}

/** #867: the engine reads contact conditions, Condition rule sets and rules waits with
 *  `keepUnreadable`, so an entry that is not a condition is undecidable there (it pauses). These
 *  reads add the same stand-in, so Needs attention lists that part. No delete ever hits it. */
function withUnreadable(rules: RuleRef[] | null, raw: unknown): RuleRef[] | null {
	if (!ruleSetHasUnreadable(raw)) return rules;
	return [...(rules ?? []), { field: UNREADABLE_RULE, op: '' }];
}

/** #864: contact conditions, rules waits and scoring conditions are read at run time through
 *  `normalizeRuleSet`, which reads a finite number as its text; these reads see it the same way. */
function numbersAsText(rules: RuleRef[] | null): RuleRef[] | null {
	const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
	return (
		rules?.map((r) => (num(r.value) || num(r.value2) ? { ...r, ...(num(r.value) ? { value: String(r.value) } : {}), ...(num(r.value2) ? { value2: String(r.value2) } : {}) } : r)) ?? null
	);
}

/** One place an automation names something. */
type Use =
	| { part: ImpactPart; rules: RuleRef[] }
	| { part: ImpactPart; groupId: number }
	| { part: ImpactPart; scoreId: number }
	| { part: ImpactPart; stageId: number }
	| { part: 'condition_step'; tagGate: string; negative: boolean }
	/** #839: a legacy single "opened / clicked step X" Condition, by the email step's id. */
	| { part: 'condition_step'; stepId: number }
	| { part: 'goal'; tagId: number | null; tagName: string };

type AutoUses = { id: number; name: string; status: string; uses: Use[] };

/** Every reference of every automation (or of `onlyId`). */
async function automationUses(db: D1Database, onlyId?: number): Promise<AutoUses[]> {
	const where = onlyId ? ' WHERE id = ?' : '';
	const autos = await db
		.prepare(`SELECT id, name, status, entry_rules, exit_rules FROM automations${where} ORDER BY name COLLATE NOCASE, id`)
		.bind(...(onlyId ? [onlyId] : []))
		.all<{ id: number; name: string; status: string; entry_rules: string | null; exit_rules: string | null }>();
	const byId = new Map<number, AutoUses>();
	for (const a of autos.results) {
		const uses: Use[] = [];
		const entryRaw = parseJson(a.entry_rules);
		const entry = withUnreadable(numbersAsText(rulesOf(entryRaw)), entryRaw);
		if (entry?.length) uses.push({ part: 'conditions', rules: entry });
		for (const g of parseExitRules(a.exit_rules)) {
			if (g.kind === 'segment') uses.push({ part: 'goal', groupId: g.list_id });
			else if (g.kind === 'tag' || g.kind === 'no_tag') uses.push({ part: 'goal', tagId: g.tag_id ?? null, tagName: g.tag });
			else if (g.kind === 'stage') uses.push({ part: 'goal', stageId: g.stage_id });
		}
		byId.set(a.id, { id: a.id, name: a.name, status: a.status, uses });
	}
	if (!byId.size) return [];
	const scope = onlyId ? ' AND automation_id = ?' : '';
	const binds = onlyId ? [onlyId] : [];
	const triggers = await db
		.prepare(`SELECT automation_id, trigger_type, trigger_list_id, trigger_stage_id, trigger_config FROM automation_triggers WHERE 1 = 1${scope}`)
		.bind(...binds)
		.all<{ automation_id: number; trigger_type: string; trigger_list_id: number | null; trigger_stage_id: number | null; trigger_config: string | null }>();
	for (const t of triggers.results) {
		const a = byId.get(t.automation_id);
		if (!a) continue;
		if (t.trigger_list_id) a.uses.push({ part: 'trigger', groupId: t.trigger_list_id });
		if (t.trigger_stage_id) a.uses.push({ part: 'trigger', stageId: t.trigger_stage_id });
		const cfg = parseJson(t.trigger_config);
		if (cfg && typeof cfg === 'object') {
			const c = cfg as { list_id?: unknown; score_id?: unknown };
			const list = positiveInt(c.list_id);
			if (list) a.uses.push({ part: 'trigger', groupId: list });
			const score = t.trigger_type === 'score_changed' ? positiveInt(c.score_id) : null;
			if (score) a.uses.push({ part: 'trigger', scoreId: score });
		}
	}
	const steps = await db
		.prepare(
			`SELECT automation_id, gate_rules, gate_kind, gate_name, gate_ref_id, wait_config, action_kind, action_config FROM automation_steps
			 WHERE (gate_rules IS NOT NULL OR gate_kind IN ('list-member', 'pipeline-stage', 'tag', 'no-tag', 'opened', 'clicked') OR wait_config IS NOT NULL OR action_kind = 'adjust_score')${scope}`
		)
		.bind(...binds)
		.all<{ automation_id: number; gate_rules: string | null; gate_kind: string | null; gate_name: string | null; gate_ref_id: number | null; wait_config: string | null; action_kind: string | null; action_config: string | null }>();
	for (const st of steps.results) {
		const a = byId.get(st.automation_id);
		if (!a) continue;
		const gateRaw = st.gate_rules ? parseJson(st.gate_rules) : null;
		const gate = parseGateRules(st.gate_rules);
		const gateRules = withUnreadable((gate?.rules as RuleRef[] | undefined) ?? null, gateRaw);
		if (gateRules) a.uses.push({ part: 'condition_step', rules: gateRules });
		else if (st.gate_kind === 'list-member' && st.gate_ref_id) a.uses.push({ part: 'condition_step', groupId: st.gate_ref_id });
		else if (st.gate_kind === 'pipeline-stage' && st.gate_ref_id) a.uses.push({ part: 'condition_step', stageId: st.gate_ref_id });
		else if ((st.gate_kind === 'opened' || st.gate_kind === 'clicked') && st.gate_ref_id) a.uses.push({ part: 'condition_step', stepId: st.gate_ref_id });
		// A legacy single tag gate ("has tag" / "has no tag"), the tag by name in gate_name.
		else if ((st.gate_kind === 'tag' || st.gate_kind === 'no-tag') && st.gate_name?.trim()) {
			a.uses.push({ part: 'condition_step', tagGate: st.gate_name.trim(), negative: st.gate_kind === 'no-tag' });
		}
		const waitCfg = parseJson(st.wait_config);
		const waitRaw = waitCfg && typeof waitCfg === 'object' && (waitCfg as { mode?: unknown }).mode === 'rules' ? (waitCfg as { rules?: unknown }).rules : null;
		const wait = waitCfg && typeof waitCfg === 'object' ? withUnreadable(numbersAsText(rulesOf((waitCfg as { rules?: unknown }).rules)), waitRaw) : null;
		if (wait?.length) a.uses.push({ part: 'wait', rules: wait });
		if (st.action_kind === 'adjust_score') {
			const cfg = parseJson(st.action_config);
			const id = cfg && typeof cfg === 'object' ? positiveInt((cfg as { score_id?: unknown }).score_id) : null;
			if (id) a.uses.push({ part: 'adjust', scoreId: id });
		}
	}
	return [...byId.values()];
}

function sortedParts(parts: Set<ImpactPart>): ImpactPart[] {
	const order: ImpactPart[] = ['trigger', 'conditions', 'condition_step', 'wait', 'goal', 'adjust'];
	return order.filter((p) => parts.has(p));
}

type World = {
	segs: { id: number; name: string; rules: RuleRef[] }[];
	autos: AutoUses[];
	audiences: { id: number; subject: string; status: string; list_id: number; mode: string }[];
	reports: { id: number; name: string; rules: RuleRef[] }[];
	pins: { key: string; scoreId: number }[];
	scoreConds: { scoreId: number; scoreName: string; rules: RuleRef[] }[];
	tags: { id: number; name: string }[];
	/** #886: forms' contact rules ("contact has tag", "is in list"), by form. */
	forms: { id: number; name: string; tags: string[]; lists: number[] }[];
};

async function loadWorld(db: D1Database, withPins: boolean): Promise<World> {
	const segRows = await db
		.prepare("SELECT id, name, rules FROM lists WHERE kind = 'segment' AND rules IS NOT NULL ORDER BY name COLLATE NOCASE, id")
		.all<{ id: number; name: string; rules: string }>();
	const segs = segRows.results.map((s) => ({ id: s.id, name: s.name, rules: (parseRules(s.rules)?.rules ?? []) as RuleRef[] }));
	const audiences = await db
		.prepare(
			`SELECT c.id, c.subject, c.status, ca.list_id, ca.mode FROM campaigns c JOIN campaign_audiences ca ON ca.campaign_id = c.id
			 WHERE c.status IN ('draft', 'scheduled')
			 UNION ALL
			 SELECT c.id, c.subject, c.status, c.list_id, 'include' AS mode FROM campaigns c
			 WHERE c.status IN ('draft', 'scheduled') AND c.list_id IS NOT NULL
			   AND NOT EXISTS (SELECT 1 FROM campaign_audiences ca WHERE ca.campaign_id = c.id)`
		)
		.all<World['audiences'][number]>();
	const reportRows = await db.prepare('SELECT id, name, spec FROM reports WHERE built_in_key IS NULL ORDER BY name COLLATE NOCASE, id').all<{ id: number; name: string; spec: string }>();
	const reports: World['reports'] = [];
	for (const r of reportRows.results) {
		const spec = parseJson(r.spec);
		const rules = spec && typeof spec === 'object' ? rulesOf((spec as { filters?: unknown }).filters) : null;
		if (rules?.length) reports.push({ id: r.id, name: r.name, rules });
	}
	const pins: World['pins'] = [];
	if (withPins) {
		const all = await listBuiltInPins(db);
		if (all.some((p) => p.params.score)) {
			const defs = await db.prepare('SELECT id, slug FROM score_defs').all<{ id: number; slug: string }>();
			const bySlug = new Map(defs.results.map((d) => [d.slug, d.id]));
			for (const p of all) {
				const id = p.params.score ? bySlug.get(p.params.score) : undefined;
				if (id) pins.push({ key: p.key, scoreId: id });
			}
		}
	}
	const condRows = await db
		.prepare("SELECT r.score_id, d.name, r.rules FROM score_rules r JOIN score_defs d ON d.id = r.score_id WHERE r.kind = 'condition' AND r.rules IS NOT NULL")
		.all<{ score_id: number; name: string; rules: string }>();
	const scoreConds: World['scoreConds'] = [];
	for (const c of condRows.results) {
		const rules = numbersAsText(rulesOf(parseJson(c.rules)));
		if (rules?.length) scoreConds.push({ scoreId: c.score_id, scoreName: c.name, rules });
	}
	const tags = (await db.prepare("SELECT id, name FROM lists WHERE kind = 'tag'").all<{ id: number; name: string }>()).results;
	return { segs, autos: await automationUses(db), audiences: audiences.results, reports, pins, scoreConds, tags, forms: await formContactRules(db) };
}

const FORM_TAG_FIELDS = new Set(['contact.has_tag', 'contact:has_tag', 'contact:tags']);
const FORM_LIST_FIELDS = new Set(['contact.in_list', 'contact:in_list']);

/** #886: every form's contact rules (outcome, question and page-jump rule sets) naming a tag or a list. */
async function formContactRules(db: D1Database): Promise<World['forms']> {
	const out: World['forms'] = [];
	let rows: { id: number; name: string; spec: string }[] = [];
	try {
		rows = (await db.prepare('SELECT id, name, spec FROM forms ORDER BY name COLLATE NOCASE, id').all<{ id: number; name: string; spec: string }>()).results;
	} catch {
		return out; // before the forms tables exist
	}
	for (const f of rows) {
		const spec = parseJson(f.spec) as Record<string, unknown> | null;
		if (!spec || typeof spec !== 'object') continue;
		const sets: unknown[] = [];
		for (const o of Array.isArray(spec.outcomes) ? spec.outcomes : []) if (o && typeof o === 'object') sets.push((o as { when?: unknown }).when);
		for (const x of Array.isArray(spec.fields) ? spec.fields : []) if (x && typeof x === 'object') sets.push((x as { show_when?: unknown }).show_when);
		for (const p of Array.isArray(spec.pages) ? spec.pages : []) {
			const next = p && typeof p === 'object' ? (p as { next?: unknown }).next : null;
			for (const j of Array.isArray(next) ? next : []) if (j && typeof j === 'object') sets.push((j as { when?: unknown }).when);
		}
		const tags: string[] = [];
		const lists: number[] = [];
		for (const set of sets) {
			const rules = set && typeof set === 'object' ? (set as { rules?: unknown }).rules : null;
			for (const r of Array.isArray(rules) ? rules : []) {
				if (!r || typeof r !== 'object') continue;
				const o = r as { field?: unknown; op?: unknown; value?: unknown; invalid?: unknown };
				if (o.invalid || typeof o.field !== 'string') continue;
				const vals = Array.isArray(o.value) ? o.value.map(String) : typeof o.value === 'string' ? (o.op === 'in' ? o.value.split(',') : [o.value]) : typeof o.value === 'number' ? [String(o.value)] : [];
				if (FORM_TAG_FIELDS.has(o.field)) tags.push(...vals.map((v) => v.trim().toLowerCase()).filter(Boolean));
				if (FORM_LIST_FIELDS.has(o.field)) for (const v of vals) if (positiveInt(v.trim())) lists.push(Number(v.trim()));
			}
		}
		if (tags.length || lists.length) out.push({ id: f.id, name: f.name, tags, lists });
	}
	return out;
}

function impactIn(w: World, target: Gone): DeleteImpact {
	const gGroups = new Set(target.groupIds ?? []);
	const gScores = new Set(target.scoreIds ?? []);
	const gStages = new Set(target.stageIds ?? []);
	const gCompanies = new Set(target.companyIds ?? []); // #886
	// Tags are named by name. Segment and scoring rules compare exactly; automation rules, legacy
	// gates and goals ignore case, so for them a name another surviving tag still answers (same name
	// in another case) is not affected by this delete.
	const gTagsExact = new Set((target.tagNames ?? []).map((t) => t.trim()));
	const survivors = new Set(w.tags.filter((t) => !gGroups.has(t.id)).map((t) => t.name.trim().toLowerCase()));
	const gTags = new Set([...gTagsExact].map((t) => t.toLowerCase()).filter((t) => !survivors.has(t)));
	let ctx: 'segment' | 'condition' = 'segment';
	const direct = (r: RuleRef): boolean => {
		if (!r || r.invalid) return false;
		const g = ruleGroupId(r);
		if (g !== null && gGroups.has(g)) return true;
		const t = ruleTagName(r);
		if (t !== null && (ctx === 'segment' ? gTagsExact.has(t) : gTags.has(t.toLowerCase()))) return true;
		const st = ruleStageId(r);
		if (st !== null && gStages.has(st)) return true;
		const co = ruleCompanyId(r);
		if (co !== null && gCompanies.has(co)) return true;
		const sc = ruleScoreId({ field: r.field, value2: r.value2 });
		return sc !== null && gScores.has(sc);
	};
	// Segments naming the target, then every segment naming one of those (to a fixed point).
	const dep = new Set<number>(gGroups);
	// #864: a value that is not text used to throw; it names nothing.
	const namesDep = (r: RuleRef) => !r.invalid && r.field === 'list' && typeof (r.value ?? '') === 'string' && dep.has(positiveInt((r.value ?? '').trim()) ?? 0);
	const hitsRules = (rules: RuleRef[]) => rules.some((r) => r && (direct(r) || namesDep(r)));
	let grew = true;
	while (grew) {
		grew = false;
		for (const sg of w.segs) {
			if (!dep.has(sg.id) && hitsRules(sg.rules)) {
				dep.add(sg.id);
				grew = true;
			}
		}
	}
	const impact: DeleteImpact = {
		segments: w.segs.filter((sg) => dep.has(sg.id) && !gGroups.has(sg.id)).map((sg) => ({ id: sg.id, name: sg.name })),
		automations: [],
		campaigns: [],
		reports: [],
		scores: []
	};
	ctx = 'condition';
	for (const a of w.autos) {
		const parts = new Set<ImpactPart>();
		for (const u of a.uses) {
			if ('rules' in u) {
				if (hitsRules(u.rules)) parts.add(u.part);
			} else if ('groupId' in u) {
				if (dep.has(u.groupId)) parts.add(u.part);
			} else if ('scoreId' in u) {
				if (gScores.has(u.scoreId)) parts.add(u.part);
			} else if ('stageId' in u) {
				if (gStages.has(u.stageId)) parts.add(u.part);
			} else if ('tagGate' in u) {
				if (gTags.has(u.tagGate.toLowerCase())) parts.add(u.part);
			} else if ('stepId' in u) {
				// An email step is not a group, score, stage or tag: no delete here touches it.
			} else if ((u.tagId && gGroups.has(u.tagId)) || (!u.tagId && gTags.has(u.tagName.trim().toLowerCase()))) {
				parts.add('goal');
			}
		}
		if (parts.size) impact.automations.push({ id: a.id, name: a.name, status: a.status, parts: sortedParts(parts) });
	}
	ctx = 'segment';
	const seen = new Map<number, ImpactCampaign>();
	for (const r of w.audiences) {
		if (!dep.has(r.list_id)) continue;
		const prev = seen.get(r.id);
		// One row per campaign; an exclusion is the one worth naming.
		if (!prev || r.mode === 'exclude') seen.set(r.id, { id: r.id, subject: r.subject, status: r.status, mode: r.mode === 'exclude' ? 'exclude' : 'include' });
	}
	impact.campaigns = [...seen.values()].sort((x, y) => x.id - y.id);
	for (const r of w.reports) if (hitsRules(r.rules)) impact.reports.push({ id: r.id, key: null, name: r.name });
	// #886: forms whose contact rules name a deleted tag (ignoring case) or a deleted group.
	const forms = w.forms.filter((f) => f.tags.some((t) => gTags.has(t)) || f.lists.some((id) => gGroups.has(id))).map((f) => ({ id: f.id, name: f.name }));
	if (forms.length) impact.forms = forms;
	for (const p of w.pins) if (gScores.has(p.scoreId)) impact.reports.push({ id: null, key: p.key, name: builtInByKey(p.key)?.name ?? p.key });
	// Scores with a condition that uses it (frozen), and who reads each such score.
	const frozen = new Map<number, string>();
	for (const c of w.scoreConds) if (!gScores.has(c.scoreId) && hitsRules(c.rules)) frozen.set(c.scoreId, c.scoreName);
	for (const [id, name] of frozen) {
		const readers = impactIn({ ...w, scoreConds: [] }, { scoreIds: [id] });
		impact.scores.push({ id, name, readers: [...readers.segments.map((x) => x.name), ...readers.automations.map((x) => x.name)] });
	}
	return impact;
}

/**
 * What deleting each target would affect (nothing is written): segments (traced through
 * segments), automations with the part that uses it, draft and scheduled campaigns (as audience or
 * exclusion), saved reports, pinned built-in score reports. The tables are read once for all.
 */
export async function deleteImpacts(db: D1Database, targets: Gone[]): Promise<DeleteImpact[]> {
	if (!targets.length) return [];
	const w = await loadWorld(db, targets.some((t) => t.scoreIds?.length));
	return targets.map((t) => impactIn(w, t));
}

/** What deleting `target` would affect (see `deleteImpacts`). */
export async function deleteImpact(db: D1Database, target: Gone): Promise<DeleteImpact> {
	return (await deleteImpacts(db, [target]))[0];
}

/** The automations the delete pauses (active, used outside an Adjust score step). */
export function impactPauses(impact: DeleteImpact): ImpactAutomation[] {
	return impact.automations.filter(pausesOnImpact);
}

/** Problems, in words, of one automation's references right now, for the activation check: only
 *  what can't be decided (a "not" rule on something deleted, or a broken segment). A positive rule
 *  on something deleted is simply false and is not one; Condition and wait steps are named per
 *  step by the step check (conditionRulesProblem); a trigger whose group is gone by the trigger
 *  check. Empty = none. */
export async function automationDeadRefProblems(db: D1Database, automationId: number, health?: RuleHealth): Promise<string[]> {
	const [a] = await automationUses(db, automationId);
	if (!a) return [];
	const h = health ?? (await loadRuleHealth(db));
	const own: AutoUses = { ...a, uses: a.uses.filter((u) => u.part !== 'condition_step' && u.part !== 'wait') };
	// #867: contact conditions holding an entry that is not a condition are named as such.
	const unreadable = own.uses.some((u) => u.part === 'conditions' && 'rules' in u && rulesHaveUnreadable(u.rules));
	const strip = (u: Use): Use => ('rules' in u ? { ...u, rules: u.rules.filter((r) => r.field !== UNREADABLE_RULE) } : u);
	const out = unknownParts(h, { ...own, uses: own.uses.map(strip) }).map((p) => DEAD_PART_TEXT[p]);
	if (unreadable) out.push(ENTRY_UNREADABLE_PART);
	// An exit goal whose target no longer exists can never be met: that removes the automation's
	// stop condition, so it blocks activation (a deleted goal TAG is named by deletedGoalTags).
	const goalText = missingGoalText(h, a);
	if (goalText && !out.includes(DEAD_PART_TEXT.goal)) out.push(goalText);
	return out;
}

/** #836: the message for an exit goal on a list, segment or stage that no longer exists, or null. */
function missingGoalText(h: RuleHealth, a: AutoUses): string | null {
	for (const u of a.uses) {
		if (u.part !== 'goal') continue;
		if ('groupId' in u && h.missingGroup(u.groupId)) {
			return 'An exit goal names a list or segment that no longer exists, so it can never be met. Pick another one in Exit goals, or remove the goal.';
		}
		if ('stageId' in u && h.stageMissing(u.stageId)) {
			return 'An exit goal names a pipeline stage that no longer exists, so it can never be met. Pick another stage in Exit goals, or remove the goal.';
		}
	}
	return null;
}

const DEAD_PART_TEXT: Record<ImpactPart, string> = {
	trigger: 'Its start trigger is a segment that uses a deleted list, tag or score. Fix the segment or pick another one.',
	conditions: 'Its contact conditions use a "not" rule on a deleted list, tag, score or stage, or a segment that does. Fix or remove that rule.',
	condition_step: 'A Condition step uses a "not" rule on a deleted list, tag, score, stage or email step, or a segment that does. Fix or remove that rule.',
	wait: 'A wait step uses a "not" rule on a deleted list, tag, score or stage, or a segment that does. Fix or remove that rule.',
	goal: 'An exit goal is a segment that uses a deleted list, tag or score. Fix the segment or remove the goal.',
	adjust: ''
};

const ENTRY_UNREADABLE_PART = 'Its contact conditions hold a condition that could not be read. Open them, check them and save.';

/** Where an automation's rules can't be decided (see rule-health.ts `ruleUnknown`). */
function unknownParts(health: RuleHealth, a: AutoUses): ImpactPart[] {
	const parts = new Set<ImpactPart>();
	for (const u of a.uses) {
		if (u.part === 'adjust') continue;
		if ('rules' in u) {
			if (health.ruleSetUnknown(u.rules)) parts.add(u.part);
		} else if ('groupId' in u) {
			// A deleted group is simply not matched (a trigger that never starts, a goal never met);
			// a segment that still exists but is broken can't be decided.
			if (!health.missingGroup(u.groupId) && health.brokenGroup(u.groupId)) parts.add(u.part);
		} else if ('stepId' in u) {
			// #839: a legacy opened / clicked Condition on an email step that is gone can't be decided
			// either way (its NO lane is "did not open"): the engine pauses at it.
			if (health.stepMissing(u.stepId)) parts.add(u.part);
		}
	}
	return sortedParts(parts);
}

/** Every automation (any status) whose rules can't be decided, and where. For Needs attention. */
export async function automationsWithDeadRefs(db: D1Database, health?: RuleHealth): Promise<ImpactAutomation[]> {
	const autos = await automationUses(db);
	const h = health ?? (await loadRuleHealth(db));
	const out: ImpactAutomation[] = [];
	for (const a of autos) {
		const parts = unknownParts(h, a);
		if (missingGoalText(h, a) && !parts.includes('goal')) parts.push('goal');
		if (parts.length) out.push({ id: a.id, name: a.name, status: a.status, parts });
	}
	return out;
}

export type BrokenAttention = {
	/** Rule-based segments with a Broken rule, `why` = the cause in words ($lib/broken-segment). */
	segments: { id: number; name: string; why: string }[];
	/** Campaigns held for their audience, and draft / scheduled ones whose audience is broken. */
	campaigns: { id: number; subject: string; status: string; held: boolean }[];
	/** Automations (any status) that use a deleted list, tag or score, or a broken segment. */
	automations: ImpactAutomation[];
};

/** #836: the Dashboard's Needs attention notice lists at most this many of each kind (#862 reads the same). */
export const ATTENTION_LIMIT = 10;

/**
 * #836: what the owner must fix, derived at read time (no migration): broken segments, campaigns
 * held or about to be held for their audience, automations that use a dead reference. For the
 * Dashboard's Needs attention notice. At most `limit` of each.
 */
export async function brokenAttention(db: D1Database, limit = ATTENTION_LIMIT, given?: RuleHealth): Promise<BrokenAttention> {
	const health = given ?? (await loadRuleHealth(db));
	const segments = [...health.brokenSegments]
		.map((id) => health.segments.get(id))
		.filter((s): s is NonNullable<typeof s> => !!s)
		.map((s) => {
			const cause = brokenCause(health, s.id);
			return { id: s.id, name: s.name, why: cause ? brokenCauseSummary(cause) : '' };
		})
		.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id - b.id);
	const rows = await db
		.prepare(
			`SELECT c.id, c.subject, c.status, CASE WHEN c.held_at IS NOT NULL AND c.held_reason = 'audience' THEN 1 ELSE 0 END AS held, ca.list_id
			 FROM campaigns c LEFT JOIN campaign_audiences ca ON ca.campaign_id = c.id
			 WHERE c.status IN ('draft', 'scheduled')
			 UNION ALL
			 SELECT c.id, c.subject, c.status, 0 AS held, c.list_id FROM campaigns c
			 WHERE c.status IN ('draft', 'scheduled') AND c.list_id IS NOT NULL
			   AND NOT EXISTS (SELECT 1 FROM campaign_audiences ca WHERE ca.campaign_id = c.id)`
		)
		.all<{ id: number; subject: string; status: string; held: number; list_id: number | null }>();
	const groups = health;
	const camps = new Map<number, BrokenAttention['campaigns'][number]>();
	for (const r of rows.results) {
		const bad = r.held === 1 || (r.list_id !== null && groups.brokenGroup(r.list_id));
		if (!bad) continue;
		const prev = camps.get(r.id);
		camps.set(r.id, { id: r.id, subject: r.subject, status: r.status, held: (prev?.held ?? false) || r.held === 1 });
	}
	const automations = await automationsWithDeadRefs(db, health);
	return { segments: segments.slice(0, limit), campaigns: [...camps.values()].slice(0, limit), automations: automations.slice(0, limit) };
}
