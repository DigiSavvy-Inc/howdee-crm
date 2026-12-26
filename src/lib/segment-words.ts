// #891: a rule-based segment's page says what its rules are, in words, without opening the editor:
// "Everyone who matches all of: has tag “vip”; opened an email in the last 30 days". Universal (the
// page renders it; tests read it). Wording per rule comes from the automation Condition step's
// `ruleText`, so a rule reads the same in both places; scores are named here.
import { ruleText, type RuleNames } from './automation-action-labels';
import type { ConditionRule } from './condition-rules';

export type SegmentWordsNames = RuleNames & { score?: (id: number) => string | null | undefined };

const SCORE_OPS: Record<string, string> = { gt: 'above', gte: 'at least', lt: 'below', lte: 'at most', eq: 'exactly' };

function scoreName(names: SegmentWordsNames, v2: string | undefined): string {
	const id = Number(v2);
	return (Number.isInteger(id) && id > 0 ? names.score?.(id) : null) ?? 'a score';
}

/** One rule in words. Anything that is not a rule reads "a condition that could not be read". */
export function segmentRuleWords(raw: unknown, names: SegmentWordsNames = {}): string {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'a condition that could not be read';
	const r = raw as ConditionRule;
	if (typeof r.field !== 'string' || typeof r.op !== 'string') return 'a condition that could not be read';
	if ((r.field === 'score_value' || r.field === 'score_band') && !r.invalid) {
		const v = String(r.value ?? '').trim();
		const score = `“${scoreName(names, r.value2)}”`;
		if (r.field === 'score_band') return `${score} band ${r.op === 'not' ? 'is not' : 'is'} “${v}”`;
		if (r.op === 'between') return `${score} is between ${v.replace(':', ' and ')}`;
		return `${score} is ${SCORE_OPS[r.op] ?? r.op} ${v}`;
	}
	return ruleText(r, names);
}

/**
 * The whole rule set as a lead-in plus one line per rule, or null when there are no rules
 * (a hand-picked segment).
 */
export function segmentRulesWords(set: { match?: string; rules?: unknown[] } | null | undefined, names: SegmentWordsNames = {}): { intro: string; lines: string[] } | null {
	const rules = Array.isArray(set?.rules) ? set!.rules : [];
	if (!rules.length) return null;
	const intro = rules.length === 1 ? 'Everyone who matches:' : set?.match === 'any' ? 'Everyone who matches any of:' : 'Everyone who matches all of:';
	return { intro, lines: rules.map((r) => segmentRuleWords(r, names)) };
}
