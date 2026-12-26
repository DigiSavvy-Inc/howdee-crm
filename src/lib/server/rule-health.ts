// #836: dead references and broken segments, the one place that decides them.
//
// A rule reference is DEAD when it names a score, a pipeline stage or a group (list, segment,
// topic) by id that no longer exists, or the rule already carries a deleted marker
// (`DELETED_LIST`, `DELETED_SCORE`, `DELETED_TAG`, `DELETED_STAGE`). Tag rules name a tag, and a
// tag never created yet is not deleted: a tag rule is dead only once a tag delete has marked it.
// #839: an "opened / clicked step X" rule is dead once no email step X exists ("did not" is the
// negative use), and inside a segment's rules a `list` rule naming a segment built from rules is
// dead too (it reads stored members, and such a segment has none; automation rules follow it).
// A segment is BROKEN when one of its rules is dead, cannot be read (#864) or compiles to nothing
// (#867: an unfinished rule, an unknown kind, an entry that is not a rule), or one of its `list` rules names a broken
// segment (followed through any number of segments; a cycle is not by itself broken and never
// loops: brokenness spreads from the directly broken segments to the segments that name them).
//
// Automation rules (entry rules, Condition steps, rules waits, exit goals) read them two ways:
//  - a POSITIVE reference to something deleted ("is in list X", "has tag X", "score above N")
//    is simply false: nobody is in a list that no longer exists. Determinate, as before.
//  - a NEGATIVE reference to something deleted ("is not in list X", "does not have tag X",
//    "score is not in band", "stage is not S") and ANY reference to a broken segment is UNKNOWN:
//    it is false for matching, and the engine pauses the automation the first time a pass meets it.
//
// What the rest of the app does with it:
//  - the compilers make a dead rule match nobody (never left out of its group, never wrapped in
//    NOT to match everyone), and any use of a broken segment in automation rules match nobody;
//  - a campaign whose include or exclude groups hold a dead or broken group is not sent: refused
//    when scheduled or sent, held at its scheduled time (`AUDIENCE_DEAD_MESSAGE`);
//  - automations that use one are paused on delete, and at run time on an UNKNOWN reference;
//  - a broken segment's trigger is not polled, and its snapshot is kept.
// A snapshot (`loadRuleHealth`, 4 reads) is complete: callers load one per request or tick and
// pass it down. Reads only. Nothing here sends, schedules, activates or enrolls.

import { DELETED_BAND, ruleScoreId, UNREADABLE_RULE } from '$lib/condition-rules';
import { parseBands } from '$lib/scoring';
import type { BrokenCause, DeadKind } from '$lib/broken-segment';
import { parseRules, ruleUncompilable, ruleValueUnreadable, type SegmentRule } from './segment-query';

/** The owner-facing message on a campaign held or refused for its audience. */
export const AUDIENCE_DEAD_MESSAGE = 'Not sent: the audience uses a deleted list or score. Fix the audience and send again.';

/** On a scheduled campaign held at its send time for its audience. Nothing releases it by itself:
 *  the owner fixes the audience and schedules it again. */
export const AUDIENCE_HELD_MESSAGE = 'Held, not sent. Fix the audience, then open the campaign and schedule it again.';

/** #870: refusal when a list or segment picked for a hand enroll is missing or broken (the check
 *  that holds a campaign to it, `brokenGroup`). */
export const ENROLL_GROUP_BROKEN_MESSAGE =
	'Not enrolled: this segment uses a deleted list, tag or score, or a condition that could not be read or is not finished. Fix the segment, then enroll again.';

/** `last_error` on a pass whose automation was paused at a Condition or rules wait step that
 *  can't be decided (a "not" rule on something deleted, or a broken segment). */
export const CONDITION_DEAD_REF = 'Paused: a condition uses a deleted list, tag, score, stage or email step, or a segment that does. Fix it, then resume the automation.';

/** Same, for an exit goal on a broken segment. */
export const GOAL_DEAD_REF = 'Paused: an exit goal uses a segment with a deleted list, tag or score. Fix it, then resume the automation.';

/** Same, for contact conditions checked at a start. */
export const ENTRY_DEAD_REF = 'Paused: the contact conditions use a deleted list, tag, score or stage, or a segment that does. Fix them, then resume the automation.';

/** Label put on an automation paused because something it uses was deleted (also by a delete). */
export const DEAD_REF_LABEL = 'uses deleted list';

/** #867: `last_error` on a pass whose automation was paused at a Condition or rules wait step
 *  holding a stored entry that is not a condition (see `ruleUnknown`). */
export const CONDITION_UNREADABLE = 'Paused: a condition could not be read. Open the step, check its conditions and save it, then resume the automation.';

/** #867: same, for contact conditions checked at a start. */
export const ENTRY_UNREADABLE = 'Paused: the contact conditions hold a condition that could not be read. Open them, check them and save, then resume the automation.';

/** #867: label put on an automation paused for that reason. */
export const UNREADABLE_LABEL = 'condition not readable';

/** #867: true when a run-time rule list holds the stand-in for an entry that is not a condition. */
export function rulesHaveUnreadable(rules: readonly RuleRef[]): boolean {
	return rules.some((r) => !!r && typeof r === 'object' && r.field === UNREADABLE_RULE);
}

/** `held_reason` of a campaign held for a dead or broken audience. */
export const AUDIENCE_HOLD_REASON = 'audience';

/** Thrown by the audience resolvers instead of returning a narrower or wider set. */
export class DeadAudienceError extends Error {
	constructor() {
		super(AUDIENCE_DEAD_MESSAGE);
		this.name = 'DeadAudienceError';
	}
}

/** Any rule shape (segment rule or Condition rule). */
export type RuleRef = { field: string; op?: string; value?: string; value2?: string; invalid?: string };

/** `segment`: a segment's stored rules. `condition`: automation rules (entry, Condition, waits). */
export type RuleCtx = 'segment' | 'condition';

/** What a delete is about to remove: used to see what WOULD break, before anything is written. */
export type Gone = { groupIds?: number[]; scoreIds?: number[]; tagNames?: string[]; stageIds?: number[]; companyIds?: number[] };

/** #870: a stored rule carrying a deleted mark (`invalid`) that is not text. Every compiler reads any
 *  truthy mark as "matches nobody", but `deadRule` only knows text marks. */
export function invalidNotText(r: unknown): boolean {
	if (!r || typeof r !== 'object') return false;
	const inv = (r as { invalid?: unknown }).invalid;
	return !!inv && typeof inv !== 'string';
}

function positiveId(v: unknown): number | null {
	const n = Number(String(v ?? '').trim());
	return Number.isInteger(n) && n > 0 ? n : null;
}

/** The group id a rule names by id (`list`, `topic`), or null. */
export function ruleGroupId(r: RuleRef): number | null {
	return r.field === 'list' || r.field === 'topic' ? positiveId(r.value) : null;
}

/** The tag name a rule names, or null. */
export function ruleTagName(r: RuleRef): string | null {
	if (r.field !== 'tag') return null;
	const v = typeof r.value === 'string' ? r.value.trim() : ''; // #864: a value that is not text used to throw
	return v || null;
}

/** The pipeline stage id a `pipeline_stage` "is" / "is not" rule names, or null. */
export function ruleStageId(r: RuleRef): number | null {
	return r.field === 'pipeline_stage' && (r.op === 'is' || r.op === 'not') ? positiveId(r.value) : null;
}

/** #886: the company id a `company_id` "is" rule names, or null. */
export function ruleCompanyId(r: RuleRef): number | null {
	return r.field === 'company_id' && r.op === 'is' ? positiveId(r.value) : null;
}

/** #886: the band label (lower case) a `score_band` rule names, or null. */
function bandLabelOf(r: RuleRef): string | null {
	if (r.field !== 'score_band' || typeof r.value !== 'string') return null;
	const v = r.value.trim().toLowerCase();
	return v || null;
}

/** #839: the email step id an "opened / clicked step" rule names, or null. */
export function ruleStepId(r: RuleRef): number | null {
	return r.field === 'step_opened' || r.field === 'step_clicked' ? positiveId(r.value) : null;
}

/** The score id a rule names, or null; never throws on a malformed stored rule. */
function scoreIdOf(r: RuleRef): number | null {
	return ruleScoreId({ field: String(r.field ?? ''), value2: r.value2 === undefined || r.value2 === null ? undefined : String(r.value2) });
}

/** True when a rule names something by reference (so its health needs the database). */
export function ruleHasRef(r: RuleRef): boolean {
	// #867: the run-time stand-in for a stored entry that is not a rule is undecidable (see ruleUnknown).
	return r.field === UNREADABLE_RULE || !!r.invalid || ruleGroupId(r) !== null || ruleStageId(r) !== null || scoreIdOf(r) !== null || ruleStepId(r) !== null || ruleCompanyId(r) !== null;
}

/** A NEGATIVE use: true for people OUTSIDE the thing it names ("not in", "does not have", "not in
 *  band", "stage is not"). Once that thing is gone, nobody can say who is outside it. */
export function ruleIsNegative(r: RuleRef): boolean {
	if (!r || typeof r !== 'object') return false;
	switch (r.field) {
		case 'list':
		case 'tag':
		case 'score_band':
		case 'pipeline_stage':
			return r.op === 'not';
		// #839: "did not open / did not click step X": once X is gone its mail is detached, so it would
		// read as true for everyone.
		case 'step_opened':
		case 'step_clicked':
			return r.op === 'no';
		// "Opted out of topic X": read as false once X is gone, it would send to people who unticked it.
		case 'topic':
			return r.op === 'out';
		default:
			return false;
	}
}

/** A snapshot of what exists, built by `loadRuleHealth`. Synchronous to query. */
export type RuleHealth = {
	/** True when the rule's reference is dead (see the file comment), whatever its polarity.
	 *  `ctx` (default 'segment', #839): in a segment's (or scoring condition's) rules a `list` rule
	 *  naming a rule-based segment is dead too (it reads stored members, and such a segment has
	 *  none); in automation rules ('condition') it follows that segment's rules, so it isn't. */
	deadRule(r: RuleRef, ctx?: RuleCtx): boolean;
	/** #839: in segment rules, the rule-based segment a `list` rule names, or null. */
	namedRuleSegment(r: RuleRef): number | null;
	/** An automation rule that can't be decided: a negative dead reference, or any reference to a
	 *  broken segment. (A positive dead reference is false, not unknown.) */
	ruleUnknown(r: RuleRef): boolean;
	/** Some rule of the set is unknown (see `ruleUnknown`). */
	ruleSetUnknown(rules: readonly RuleRef[]): boolean;
	/** True when the group is missing, or is a broken segment. */
	brokenGroup(id: number): boolean;
	/** True when the group id does not exist. */
	missingGroup(id: number): boolean;
	/** True when the score id does not exist. */
	scoreMissing(id: number): boolean;
	/** True when the pipeline stage id does not exist. */
	stageMissing(id: number): boolean;
	/** #839: true when no email step has this id. */
	stepMissing(id: number): boolean;
	/** #886: true when no company has this id. */
	companyMissing(id: number): boolean;
	/** A rule set has a dead rule, or names (by a `list` rule) a broken segment. */
	ruleSetDead(rules: readonly RuleRef[], ctx?: RuleCtx): boolean;
	/** Every broken rule-based segment. */
	brokenSegments: ReadonlySet<number>;
	/** Rule-based segments by id (name, rules, match). */
	segments: ReadonlyMap<number, { id: number; name: string; rules: RuleRef[]; match: 'all' | 'any' }>;
};

/**
 * One complete snapshot: every group id, every rule-based segment (the segment graph whole, so
 * brokenness is exact), every score id and every pipeline stage id. Four reads, whatever the
 * rules asked about, so one snapshot serves a whole request or tick. `gone` pretends those are
 * already deleted (to see what a delete WOULD break).
 */
export async function loadRuleHealth(db: D1Database, opts: { gone?: Gone } = {}): Promise<RuleHealth> {
	const goneGroups = new Set(opts.gone?.groupIds ?? []);
	const goneScores = new Set(opts.gone?.scoreIds ?? []);
	const goneStages = new Set(opts.gone?.stageIds ?? []);
	const goneCompanies = new Set(opts.gone?.companyIds ?? []);
	const [groupRows, segRows, scoreRows, stageRows, stepRows, companyRows] = await db.batch([
		db.prepare('SELECT id FROM lists'),
		db.prepare("SELECT id, name, rules FROM lists WHERE kind = 'segment' AND rules IS NOT NULL"),
		// #886: with their bands, for "band is / is not X" rules naming a band that was removed.
		db.prepare('SELECT id, bands FROM score_defs'),
		db.prepare('SELECT id FROM pipeline_stages'),
		// #839: email steps, for "opened / clicked step X" rules naming a step that is gone.
		db.prepare("SELECT id FROM automation_steps WHERE type = 'email'"),
		// #886: companies, for "company is X" rules naming a company that was deleted.
		db.prepare('SELECT id FROM companies')
	]);
	const groups = new Set<number>();
	for (const r of groupRows.results as { id: number }[]) if (!goneGroups.has(r.id)) groups.add(r.id);
	const segments = new Map<number, { id: number; name: string; rules: RuleRef[]; match: 'all' | 'any' }>();
	for (const s of segRows.results as { id: number; name: string; rules: string }[]) {
		const parsed = parseRules(s.rules);
		if (parsed && !goneGroups.has(s.id)) segments.set(s.id, { id: s.id, name: s.name, rules: parsed.rules as RuleRef[], match: parsed.match });
	}
	const scores = new Set<number>();
	const bands = new Map<number, Set<string>>();
	for (const r of scoreRows.results as { id: number; bands: string | null }[]) {
		if (goneScores.has(r.id)) continue;
		scores.add(r.id);
		bands.set(r.id, new Set(parseBands(r.bands).map((b) => b.label.trim().toLowerCase())));
	}
	const companies = new Set<number>();
	for (const r of companyRows.results as { id: number }[]) if (!goneCompanies.has(r.id)) companies.add(r.id);
	const stages = new Set<number>();
	for (const r of stageRows.results as { id: number }[]) if (!goneStages.has(r.id)) stages.add(r.id);
	const emailSteps = new Set<number>();
	for (const r of stepRows.results as { id: number }[]) emailSteps.add(r.id);

	const missingGroup = (id: number) => !groups.has(id);
	// #839: a segment rule "is in / is not in X" with X built from rules (it has no stored members).
	const namedRuleSegment = (r: RuleRef): number | null => {
		const g = r && typeof r === 'object' && r.field === 'list' ? positiveId(r.value) : null;
		return g !== null && segments.has(g) ? g : null;
	};
	const deadRule = (r: RuleRef, ctx: RuleCtx = 'segment'): boolean => {
		if (!r || typeof r !== 'object') return false;
		// DELETED_LIST / _SCORE / _TAG / _STAGE / _BAND / _COMPANY. #886 / #878: any mark, text or not
		// (every compiler reads a truthy mark as "matches nobody").
		if (r.invalid) return true;
		const g = ruleGroupId(r);
		if (g !== null) return missingGroup(g) || (ctx === 'segment' && namedRuleSegment(r) !== null);
		const st = ruleStageId(r);
		if (st !== null) return !stages.has(st);
		const sc = scoreIdOf(r);
		if (sc !== null) {
			if (!scores.has(sc)) return true;
			// #886: a band that is no longer on its score.
			const band = bandLabelOf(r);
			return band !== null && !(bands.get(sc)?.has(band) ?? false);
		}
		const co = ruleCompanyId(r);
		if (co !== null) return !companies.has(co);
		const step = ruleStepId(r);
		if (step !== null) return !emailSteps.has(step);
		return false;
	};

	// Directly broken segments, then spread to every segment that names one (reverse edges).
	const broken = new Set<number>();
	const namedBy = new Map<number, number[]>();
	for (const s of segments.values()) {
		// #864: so is one whose value is not text (compiling it used to throw).
		// #867: and one whose rule compiles to nothing (it used to be left out, widening the segment).
		// #870: and one carrying a deleted mark that is not text (it compiles to nobody, never read as dead).
		if (s.rules.some((r) => deadRule(r, 'segment') || invalidNotText(r) || ruleValueUnreadable(r as SegmentRule) || ruleUncompilable(r as SegmentRule))) broken.add(s.id);
		for (const r of s.rules) {
			const g = r && r.field === 'list' ? positiveId(r.value) : null;
			if (g === null) continue;
			const list = namedBy.get(g) ?? [];
			list.push(s.id);
			namedBy.set(g, list);
		}
	}
	const queue = [...broken];
	while (queue.length) {
		const id = queue.pop()!;
		for (const parent of namedBy.get(id) ?? []) {
			if (broken.has(parent)) continue;
			broken.add(parent);
			queue.push(parent);
		}
	}

	const namesBroken = (r: RuleRef) => {
		const g = r && r.field === 'list' ? positiveId(r.value) : null;
		return g !== null && broken.has(g);
	};
	// Automation rules: a rule-based segment named there follows its own rules ('condition').
	// #867: so is the stand-in for a stored entry that is not a rule (`keepUnreadable` reads only):
	// main dropped it, so neither lane, nor "met", nor "let in" can be trusted. The engine pauses.
	const ruleUnknown = (r: RuleRef) =>
		!!r && typeof r === 'object' && (r.field === UNREADABLE_RULE || (deadRule(r, 'condition') && ruleIsNegative(r)) || namesBroken(r));
	return {
		deadRule,
		namedRuleSegment,
		ruleUnknown,
		ruleSetUnknown: (rules) => rules.some(ruleUnknown),
		missingGroup,
		scoreMissing: (id) => !scores.has(id),
		stageMissing: (id) => !stages.has(id),
		stepMissing: (id) => !emailSteps.has(id),
		companyMissing: (id) => !companies.has(id),
		brokenGroup: (id) => missingGroup(id) || broken.has(id),
		brokenSegments: broken,
		segments,
		ruleSetDead: (rules) => rules.some((r) => deadRule(r) || namesBroken(r))
	};
}

/** True when an automation rule set can't be decided (see `ruleUnknown`). No read when none of
 *  its rules names anything; otherwise `health` (or one fresh snapshot). */
export async function ruleSetUnknownRef(db: D1Database, rules: readonly RuleRef[], health?: RuleHealth): Promise<boolean> {
	if (!rules.some((r) => r && typeof r === 'object' && ruleHasRef(r))) return false;
	return (health ?? (await loadRuleHealth(db))).ruleSetUnknown(rules);
}

/** True when the group is missing or a broken segment. */
export async function groupIsBroken(db: D1Database, id: number, health?: RuleHealth): Promise<boolean> {
	return (health ?? (await loadRuleHealth(db))).brokenGroup(id);
}

/** The audience problem of a campaign, or null: any included or excluded group that is missing
 *  or a broken segment. */
export async function audienceProblem(db: D1Database, audience: { include: number[]; exclude: number[] }, health?: RuleHealth): Promise<string | null> {
	const ids = [...audience.include, ...audience.exclude];
	if (!ids.length) return null;
	const h = health ?? (await loadRuleHealth(db));
	return ids.some((id) => h.brokenGroup(id)) ? AUDIENCE_DEAD_MESSAGE : null;
}

/** #836: why segment `id` is broken (its own dead rules by kind, and the broken segments it names),
 *  or null when it isn't. Worded by `$lib/broken-segment`. */
export function brokenCause(health: RuleHealth, id: number): BrokenCause | null {
	if (!health.brokenSegments.has(id)) return null;
	const seg = health.segments.get(id);
	if (!seg) return null;
	const own = new Set<DeadKind>();
	const via = new Map<number, { id: number; name: string }>();
	const ruleBased = new Map<number, { id: number; name: string }>();
	let unreadable = false;
	let uncompilable = false;
	for (const r of seg.rules) {
		if (r === null) unreadable = true; // #864: a null entry matches nobody
		if (r !== null && r !== undefined && typeof r !== 'object') uncompilable = true; // #867: a string or number entry
		if (!r || typeof r !== 'object') continue;
		if (invalidNotText(r)) {
			unreadable = true; // #870: a deleted mark that is not text matches nobody
			continue;
		}
		// #839: names a segment built from rules (wrong inside a segment). One that is itself broken is
		// worded as before (`via`, below), so the owner fixes that one first.
		const named = !r.invalid ? health.namedRuleSegment(r) : null;
		if (named !== null) {
			const entry = { id: named, name: health.segments.get(named)?.name ?? `segment #${named}` };
			if (health.brokenSegments.has(named)) via.set(named, entry);
			else ruleBased.set(named, entry);
			continue;
		}
		if (health.deadRule(r)) {
			// #886: a band removed from a score that still exists reads as a deleted band.
			const bandGone = r.field === 'score_band' && (r.invalid === DELETED_BAND || (!r.invalid && !health.scoreMissing(scoreIdOf(r) ?? 0)));
			own.add(
				r.field === 'tag'
					? 'tag'
					: r.field === 'pipeline_stage'
						? 'stage'
						: bandGone
							? 'band'
							: r.field === 'score_value' || r.field === 'score_band'
								? 'score'
								: r.field === 'company_id'
									? 'company'
									: 'list'
			);
			continue;
		}
		if (ruleValueUnreadable(r as SegmentRule)) {
			unreadable = true; // #864
			continue;
		}
		if (ruleUncompilable(r as SegmentRule)) {
			uncompilable = true; // #867
			continue;
		}
		const g = r.field === 'list' ? positiveId(r.value) : null;
		if (g !== null && health.brokenSegments.has(g)) via.set(g, { id: g, name: health.segments.get(g)?.name ?? `segment #${g}` });
	}
	const order: DeadKind[] = ['list', 'tag', 'score', 'band', 'stage', 'company'];
	return { own: order.filter((k) => own.has(k)), via: [...via.values()], ruleBased: [...ruleBased.values()], ...(unreadable ? { unreadable } : {}), ...(uncompilable ? { uncompilable } : {}), matchAll: seg.match !== 'any' };
}
