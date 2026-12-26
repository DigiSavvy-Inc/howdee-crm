// #221: compound Condition steps — a branch step's condition as a rule set. Universal
// (no server imports) so the engine, the server actions and the builder UI share the
// shape, the automation-only rule kinds and the legacy single-gate → rule-set mapping.
//
// A rule is the segment RuleBuilder's shape (`field`, `op`, `value`, `value2` — see
// segment-query.ts) plus the automation-only kinds below. Stored as JSON in
// `automation_steps.gate_rules`; NULL there = the legacy gate_* columns.

import { RULE_OPS as FORM_RULE_OPS, RULE_OP_LABELS as FORM_RULE_OP_LABELS, UNARY_OPS as FORM_UNARY_OPS, type FormRuleOp } from './form-logic';

// `invalid` (#228): set on a `list` rule whose group was deleted (`DELETED_LIST`); #836 also
// `DELETED_SCORE` and `DELETED_TAG`. Such a rule is never compiled: it matches nobody (a segment
// counts it as false, never leaves it out; a Condition step counts it false), and the builders
// show it with a "Deleted list / score / tag" chip until another one is picked.
export type ConditionRule = { field: string; op: string; value?: string; value2?: string; invalid?: string };
export type ConditionRuleSet = { match: 'all' | 'any'; rules: ConditionRule[] };

/** `invalid` marker for a `list` rule whose group was deleted (#228). */
export const DELETED_LIST = 'deleted_list';

/** True for a `list` rule marked as pointing at a deleted group (#228). */
export function isDeletedListRule(r: { field: string; invalid?: string } | null): boolean {
	return !!r && r.field === 'list' && r.invalid === DELETED_LIST; // #864: a null entry is not a rule
}

/** #836: `invalid` marker for a `score_value` / `score_band` rule whose score was deleted. Unlike a
 *  deleted list, such a rule counts as false everywhere (a segment matching all its conditions
 *  then matches nobody), so deleting a score never adds anyone to an audience. */
export const DELETED_SCORE = 'deleted_score';

/** #836: `invalid` marker for a `tag` rule whose tag was deleted. Tag rules name a tag, so a tag that
 *  was never created is not "deleted": only a delete writes this marker. Counts as false. */
export const DELETED_TAG = 'deleted_tag';

/** #836: `invalid` marker for a `pipeline_stage` "is" / "is not" rule whose stage was deleted. */
export const DELETED_STAGE = 'deleted_stage';

/** #886: `invalid` marker for a `score_band` rule whose band was removed from its score. */
export const DELETED_BAND = 'deleted_band';

/** #886: `invalid` marker for a `company_id` "is" rule whose company was deleted. */
export const DELETED_COMPANY = 'deleted_company';

/** #886 / #878: the text a stored deleted mark that is not text becomes when rules are read, so every
 *  reader treats it as the text marks are treated (false; "not" uses undecidable in automations). */
export const INVALID_NOT_TEXT = 'invalid_mark';

/** True for a tag rule marked as naming a deleted tag (#836). */
export function isDeletedTagRule(r: { field: string; invalid?: string }): boolean {
	return r.field === 'tag' && r.invalid === DELETED_TAG;
}

/** The rule kinds that name a score in `value2` (#467). */
export const SCORE_RULE_FIELDS: readonly string[] = ['score_value', 'score_band'];

/** True for a score rule marked as pointing at a deleted score (#836). */
export function isDeletedScoreRule(r: { field: string; invalid?: string } | null): boolean {
	return !!r && SCORE_RULE_FIELDS.includes(r.field) && r.invalid === DELETED_SCORE; // #864: a null entry is not a rule
}

/** The score id a `score_value` / `score_band` rule names, or null (#836). */
export function ruleScoreId(r: { field: string; value2?: unknown }): number | null {
	if (!SCORE_RULE_FIELDS.includes(r.field)) return null;
	// Never throws on a malformed stored rule (a non-string value2 names no score).
	const raw = typeof r.value2 === 'string' ? r.value2 : typeof r.value2 === 'number' ? String(r.value2) : '';
	const id = Number(raw.trim());
	return Number.isInteger(id) && id > 0 ? id : null;
}

/** #836: a rule's identity for the "this reference is gone" marker (field, op, values). */
export function deadRuleKey(r: { field: string; op: string; value?: string; value2?: string }): string {
	return JSON.stringify([r.field, r.op, r.value ?? '', r.value2 ?? '']);
}

export const MAX_CONDITION_RULES = 10;
const MAX_RULE_VALUE = 300;

/** Kinds only a Condition step offers (the segment builder doesn't). */
export const AUTOMATION_RULE_FIELDS: { field: string; label: string }[] = [
	{ field: 'list', label: 'List / segment' },
	{ field: 'email', label: 'Email address' },
	{ field: 'field_contains', label: 'Custom field text' },
	{ field: 'step_opened', label: 'Opened email step' },
	{ field: 'step_clicked', label: 'Clicked email step' },
	{ field: 'form_answer', label: 'Answer to a form question' }
];

/** #516: a `form_answer` rule's `value2` = "<form id>:<answer key>". */
export function formAnswerRef(value2: string | undefined): { formId: number; key: string } | null {
	const m = /^(\d+):(.+)$/.exec((value2 ?? '').trim());
	if (!m) return null;
	const formId = Number(m[1]);
	return formId > 0 ? { formId, key: m[2] } : null;
}

/** #516: the form-logic comparison a `form_answer` rule uses (`op`), or null. */
export function formAnswerOp(op: string): FormRuleOp | null {
	return (FORM_RULE_OPS as readonly string[]).includes(op) ? (op as FormRuleOp) : null;
}

export const AUTOMATION_RULE_OPS: Record<string, { op: string; label: string }[]> = {
	list: [{ op: 'in', label: 'contact is in' }, { op: 'not', label: 'contact is NOT in' }],
	email: [
		{ op: 'contains', label: 'contains' },
		{ op: 'not_contains', label: 'does NOT contain' },
		{ op: 'ends', label: 'ends with' }
	],
	field_contains: [{ op: 'contains', label: 'contains' }, { op: 'not', label: 'does NOT contain' }],
	// #448: a preference-page topic (value = the topic list id).
	topic: [{ op: 'out', label: 'opted out of' }, { op: 'in', label: 'opted in to' }],
	step_opened: [{ op: 'yes', label: 'yes' }, { op: 'no', label: 'no' }],
	// #467: value2 = the score id; `between` takes value = "lo:hi" (inclusive).
	score_value: [
		{ op: 'gte', label: '≥' },
		{ op: 'gt', label: '>' },
		{ op: 'lte', label: '≤' },
		{ op: 'lt', label: '<' },
		{ op: 'eq', label: '=' },
		{ op: 'between', label: 'between' }
	],
	score_band: [{ op: 'is', label: 'is' }, { op: 'not', label: 'is not' }],
	step_clicked: [{ op: 'yes', label: 'yes' }, { op: 'no', label: 'no' }],
	// #516: the form-logic comparisons (`$lib/form-logic`), against the pass's submission.
	form_answer: FORM_RULE_OPS.map((op) => ({ op, label: FORM_RULE_OP_LABELS[op] })),
	// #808: value = the window in days (blank = ever).
	replied: [{ op: 'yes', label: 'has replied' }, { op: 'no', label: 'has NOT replied' }],
	// #516: value = a form id (blank = any form), value2 = the window in days (blank = ever).
	form_submitted: [{ op: 'yes', label: 'submitted' }, { op: 'no', label: 'did NOT submit' }]
};

/** #448: the rule-kind picker's headings, in order. */
export const RULE_KIND_GROUPS = ['Subscription', 'Engagement', 'Scores', 'Groups', 'Fields', 'Forms', 'Company', 'Pipeline', 'Contact'] as const;
export type RuleKindGroup = (typeof RULE_KIND_GROUPS)[number];

/** One pickable rule kind. `only` = offered by just the segment builder or just automations
 *  (Condition steps + trigger contact conditions); `step` = an email-step kind, left out of
 *  trigger contact conditions (`noStepRules`). */
export type RuleKind = { field: string; label: string; group: RuleKindGroup; only?: 'segment' | 'automation'; step?: true };

/** Every rule kind the builders offer (#448), grouped. Compiled by segment-query.ts `compileRule`
 *  (+ condition-eval.ts for `list` / `email` / step kinds in automations). */
export const RULE_KINDS: RuleKind[] = [
	{ field: 'subscribed', label: 'Subscription status', group: 'Subscription' },
	{ field: 'topic', label: 'Topic preference', group: 'Subscription' },
	{ field: 'bounced', label: 'Has bounced', group: 'Subscription' },
	{ field: 'spam_complaint', label: 'Has complained (marked as spam)', group: 'Subscription' },
	{ field: 'engagement_tier', label: 'Engagement tier', group: 'Engagement' },
	{ field: 'last_open_within_days', label: 'Opened in the last N days', group: 'Engagement' },
	{ field: 'never_opened', label: 'Never opened', group: 'Engagement' },
	{ field: 'opened', label: 'Opened any email', group: 'Engagement' },
	// #808: a captured reply (value = last N days, blank = ever).
	{ field: 'replied', label: 'Replied', group: 'Engagement' },
	{ field: 'clicked', label: 'Clicked any email', group: 'Engagement' },
	{ field: 'opens_last_90d', label: 'Opens (last 90 days)', group: 'Engagement' },
	{ field: 'step_opened', label: 'Opened email step', group: 'Engagement', only: 'automation', step: true },
	{ field: 'step_clicked', label: 'Clicked email step', group: 'Engagement', only: 'automation', step: true },
	{ field: 'visited', label: 'Visited page', group: 'Engagement' },
	{ field: 'event', label: 'Site event', group: 'Engagement' },
	// #467: a named score (value2 = score id) — its cached value, or its band label.
	{ field: 'score_value', label: 'Score value', group: 'Scores' },
	{ field: 'score_band', label: 'Score band', group: 'Scores' },
	{ field: 'tag', label: 'Tag', group: 'Groups' },
	{ field: 'list', label: 'List / group', group: 'Groups', only: 'segment' },
	{ field: 'list', label: 'List / segment', group: 'Groups', only: 'automation' },
	{ field: 'field', label: 'Custom field', group: 'Fields' },
	{ field: 'field_contains', label: 'Custom field text', group: 'Fields' },
	// #516: a form submission (any form / one form, optional window); a Condition step can also
	// read one answer — of the submission that started the pass, else the contact's latest one
	// to that form (`step: true` keeps it out of trigger contact conditions).
	{ field: 'form_submitted', label: 'Submitted form', group: 'Forms' },
	{ field: 'form_answer', label: 'Answer to a form question', group: 'Forms', only: 'automation', step: true },
	{ field: 'company_id', label: 'Company', group: 'Company' },
	{ field: 'company_metric', label: 'Company metric', group: 'Company' },
	{ field: 'company', label: 'Company name (text)', group: 'Company' },
	{ field: 'pipeline_stage', label: 'Pipeline stage', group: 'Pipeline' },
	{ field: 'created', label: 'Contact created', group: 'Contact' },
	{ field: 'source', label: 'Source', group: 'Contact' },
	{ field: 'email', label: 'Email address', group: 'Contact', only: 'automation' }
];

/** The picker's sections for one builder: the segment builder, a Condition step, or a
 *  trigger's contact conditions (`noStepRules`). Empty groups are dropped. */
export function ruleKindGroups(opts: { automation: boolean; noStepRules?: boolean }): { group: RuleKindGroup; kinds: RuleKind[] }[] {
	const mode = opts.automation ? 'automation' : 'segment';
	const kinds = RULE_KINDS.filter((k) => (!k.only || k.only === mode) && !(k.step && opts.noStepRules));
	return RULE_KIND_GROUPS.map((group) => ({ group, kinds: kinds.filter((k) => k.group === group) })).filter((g) => g.kinds.length);
}

/** #867: the field of the stand-in for a stored entry that is not a readable rule (run-time readers
 *  only, `keepUnreadable`). No compiler knows it, so it is false wherever it is read. */
export const UNREADABLE_RULE = 'unreadable_entry';

function str(v: unknown): string | undefined {
	if (v === undefined || v === null) return undefined;
	if (typeof v !== 'string' && typeof v !== 'number') return undefined;
	return String(v).slice(0, MAX_RULE_VALUE);
}

/** Untrusted input (form JSON, stored column) → a clean rule set, or null when it isn't
 *  one (not an object, no rules array, or zero rules). Extra keys are dropped. */
export function normalizeRuleSet(raw: unknown, opts: { keepUnreadable?: boolean; stored?: boolean } = {}): ConditionRuleSet | null {
	if (!raw || typeof raw !== 'object') return null;
	const v = raw as { match?: unknown; rules?: unknown };
	if (!Array.isArray(v.rules) || v.rules.length === 0) return null;
	const rules: ConditionRule[] = [];
	// #867: the run-time readers keep an entry that is not a readable rule as one that never compiles
	// (so it is false), instead of dropping it: dropped, an `all` set lost a condition, and a set of
	// only such entries had none left (contact conditions then let everyone in).
	const unreadable = () => {
		if (opts.keepUnreadable) rules.push({ field: UNREADABLE_RULE, op: '' });
	};
	// #886: every reader of STORED rules (`keepUnreadable`, `stored`) keeps reading the first
	// `MAX_CONDITION_RULES` entries, as before. The save paths read them all and, when there are too
	// many, keep an entry they could not read as the stand-in too, so the count `ruleSetProblem`
	// refuses is the count posted: more than 10 is refused, never cut to 10.
	const stored = opts.keepUnreadable || opts.stored;
	const tooMany = !stored && v.rules.length > MAX_CONDITION_RULES;
	const entries = stored ? v.rules.slice(0, MAX_CONDITION_RULES) : v.rules;
	for (const r of entries) {
		if (!r || typeof r !== 'object') {
			if (tooMany) rules.push({ field: UNREADABLE_RULE, op: '' });
			else unreadable();
			continue;
		}
		const o = r as Record<string, unknown>;
		const field = str(o.field);
		const op = str(o.op);
		if (!field || op === undefined) {
			if (tooMany) rules.push({ field: UNREADABLE_RULE, op: '' });
			else unreadable();
			continue;
		}
		const rule: ConditionRule = { field, op };
		const value = str(o.value);
		const value2 = str(o.value2);
		if (value !== undefined) rule.value = value;
		if (value2 !== undefined) rule.value2 = value2;
		// #836 marks, and #886 / #878: any other mark is kept too. A text mark as it is; a mark that is
		// not text becomes `INVALID_NOT_TEXT`. Dropped, a marked "does not have tag X" for a deleted X
		// would have matched everyone.
		if (typeof o.invalid === 'string' && o.invalid) rule.invalid = o.invalid.slice(0, 40);
		else if (o.invalid) rule.invalid = INVALID_NOT_TEXT;
		rules.push(rule);
	}
	if (rules.length === 0) return null;
	return { match: v.match === 'any' ? 'any' : 'all', rules };
}

/** #867: true when a stored rule set holds an entry that is not a readable rule (the default
 *  `normalizeRuleSet` drops it; `keepUnreadable` keeps it as the `UNREADABLE_RULE` stand-in). */
export function ruleSetHasUnreadable(raw: unknown): boolean {
	return !!normalizeRuleSet(raw, { keepUnreadable: true })?.rules.some((r) => r.field === UNREADABLE_RULE);
}

/** `automation_steps.gate_rules` → rule set, or null (legacy single gate / malformed).
 *  `keepUnreadable` (#867): the run-time readers' option, see `normalizeRuleSet`. */
export function parseGateRules(json: string | null | undefined, opts: { keepUnreadable?: boolean } = {}): ConditionRuleSet | null {
	if (!json) return null;
	try {
		return normalizeRuleSet(JSON.parse(json), { ...opts, stored: true });
	} catch {
		return null;
	}
}

type LegacyGate = {
	gate_kind: string | null;
	gate_name: string | null;
	gate_value: string | null;
	gate_ref_id: number | null;
};

/** A legacy single gate as a one-rule set, for the editor (#221). Null for an A/B split
 *  or a kind with no rule equivalent. */
export function legacyGateToRules(s: LegacyGate): ConditionRuleSet | null {
	const name = (s.gate_name ?? '').trim();
	const value = s.gate_value ?? '';
	const ref = s.gate_ref_id ? String(s.gate_ref_id) : '';
	const one = (rule: ConditionRule): ConditionRuleSet => ({ match: 'all', rules: [rule] });
	switch (s.gate_kind) {
		case 'tag':
			return one({ field: 'tag', op: 'has', value: name });
		case 'no-tag':
			return one({ field: 'tag', op: 'not', value: name });
		case 'field-exists':
			return one({ field: 'field', op: 'exists', value2: name });
		case 'field-not-exists':
			return one({ field: 'field', op: 'missing', value2: name });
		case 'field-eq':
			return one({ field: 'field', op: 'eq', value2: name, value });
		case 'field-contains':
			return one({ field: 'field_contains', op: 'contains', value2: name, value });
		case 'field-not-contains':
			return one({ field: 'field_contains', op: 'not', value2: name, value });
		case 'list-member':
			return one({ field: 'list', op: 'in', value: ref });
		case 'opened':
			return one({ field: 'step_opened', op: 'yes', value: ref });
		case 'clicked':
			return one({ field: 'step_clicked', op: 'yes', value: ref });
		case 'company-metric': {
			// gate_name = metric, gate_value = 'op:value'
			const [op, v] = value.split(':');
			return one({ field: 'company_metric', op: op ?? '', value: v ?? '', value2: name });
		}
		case 'visited': {
			// gate_name = path text / event name, gate_value = 'page|event:<days>' (0 = ever)
			const [mode, days] = value.split(':');
			const n = Math.floor(Number(days) || 0);
			return one({ field: mode === 'event' ? 'event' : 'visited', op: 'in', value: name, value2: n > 0 ? String(n) : '' });
		}
		case 'pipeline-stage':
			if (value === 'any' || value === 'none') return one({ field: 'pipeline_stage', op: value });
			return one({ field: 'pipeline_stage', op: 'is', value: ref });
		default:
			return null;
	}
}

/** #886: the longest day count a rule can be SAVED with (100 years). */
export const RULE_DAYS_MAX = 36_500;
/** #886: the longest stored day count that is still read. Further back the database can't work out a
 *  date, and "NOT in the last N days" was then true for everybody. */
export const RULE_DAYS_READ_MAX = 2_400_000;

/** #886: a STORED rule's day count, or null when it is unfinished ("", "0", "soon") or past
 *  `RULE_DAYS_READ_MAX`. Read as before: any way of writing the number ("30", "30.0", "+30", "3e1"),
 *  and a fraction as its whole days ("2.5" = 2). */
export function ruleDays(v: string): number | null {
	const n = v.trim() === '' ? NaN : Math.floor(Number(v));
	return n > 0 && n <= RULE_DAYS_READ_MAX ? n : null;
}

/** #886: a day count that can be SAVED: a whole number, 1 or more. */
export function isWholeDays(v: string): boolean {
	return ruleDays(v) !== null && Number.isInteger(Number(v));
}

/** #886: a day count that can be read but is too long to save. */
export function daysTooLong(v: string): boolean {
	return v.trim() !== '' && Number(v) > RULE_DAYS_MAX;
}
const TOO_LONG = `at most ${RULE_DAYS_MAX.toLocaleString('en-US')} days`;

/** #886: the rules whose day count (or date) decides who matches, unfinished: a missing, malformed or
 *  far too long day count, or no real date. A scoring condition holding one is frozen. */
export function ruleDaysUnfinished(r: { field: string; op?: string; value?: unknown; value2?: unknown }): boolean {
	const text = (x: unknown) => (typeof x === 'string' ? x : typeof x === 'number' ? String(x) : '');
	switch (r.field) {
		case 'opened':
		case 'clicked':
			return ruleDays(text(r.value)) === null;
		case 'last_open_within_days':
			return ruleDays(text(r.value)) === null;
		case 'created':
			return r.op === 'within' ? ruleDays(text(r.value)) === null : ruleDateText(text(r.value)) === null;
		case 'visited':
		case 'event':
			return Number(text(r.value2)) > RULE_DAYS_READ_MAX;
		default:
			return false;
	}
}

const two = (s: string) => s.padStart(2, '0');

/**
 * #886: a STORED rule's date as the text it is compared with (`contacts.created_at` = "YYYY-MM-DD
 * HH:MM:SS", UTC), or null when it is not a real day of the calendar ("soon", "2026-02-30").
 *  - A year or a month ("2026", "2026-01") compares as text, as before (not saved again: `isRuleDate`).
 *  - "2026-01-15", "2026-01-15 09:30" and "2026-01-15 09:30:00" compare exactly as before (unchanged).
 *  - Forms the old text comparison read wrongly are read as the moment they name: a "T" between date
 *    and time, a time zone ("Z", "+02:00"), and single-digit parts ("2026-1-5"). No time zone = UTC.
 */
export function ruleDateText(v: string): string | null {
	const t = v.trim();
	if (/^\d{4}(-(0[1-9]|1[0-2]))?$/.test(t)) return t;
	const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,9}))?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i.exec(t);
	if (!m) return null;
	const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
	const day = new Date(Date.UTC(y, mo - 1, d));
	if (y < 100 || day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return null;
	if (m[4] === undefined) return `${m[1]}-${two(m[2])}-${two(m[3])}`;
	const [h, mi, s] = [Number(m[4]), Number(m[5]), Number(m[6] ?? 0)];
	if (h > 23 || mi > 59 || s > 59) return null;
	if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(t)) return t;
	let offset = 0;
	if (m[8] && m[8].toUpperCase() !== 'Z') {
		const digits = m[8].slice(1).replace(':', '');
		const [oh, om] = [Number(digits.slice(0, 2)), Number(digits.slice(2) || 0)];
		if (oh > 14 || om > 59) return null;
		offset = (m[8][0] === '-' ? -1 : 1) * (oh * 60 + om);
	}
	const at = new Date(Date.UTC(y, mo - 1, d, h, mi, s) - offset * 60_000).toISOString().slice(0, 19).replace('T', ' ');
	const frac = (m[7] ?? '').replace(/0+$/, '');
	return frac ? `${at}.${frac}` : at;
}

/** #886: a date that can be SAVED: a full one. */
export function isRuleDate(v: string): boolean {
	return ruleDateText(v) !== null && v.trim().length > 7;
}

const WHOLE_DAYS = 'a whole number of days, 1 or more';
const FULL_DATE = 'a full date (YYYY-MM-DD)';

/** #886: what a rule's day count or date still needs before it can be saved, or null. A stored one
 *  that is read all the same ("2.5", "2026", more than `RULE_DAYS_MAX` days) is refused here too. */
export function ruleDaysProblem(r: { field: string; op?: string; value?: string; value2?: string }): string | null {
	if (r.field === 'opened' || r.field === 'clicked' || (r.field === 'created' && r.op === 'within')) {
		if (!isWholeDays(r.value ?? '')) return WHOLE_DAYS;
	} else if (r.field === 'created' && !isRuleDate(r.value ?? '')) return FULL_DATE;
	return ruleDaysTooLong(r);
}

/** A day count past `RULE_DAYS_MAX`. */
function ruleDaysTooLong(r: { field: string; op?: string; value?: string; value2?: string }): string | null {
	const days = r.field === 'opened' || r.field === 'clicked' || r.field === 'last_open_within_days' || (r.field === 'created' && r.op === 'within') ? r.value : r.field === 'visited' || r.field === 'event' ? r.value2 : undefined;
	return typeof days === 'string' && daysTooLong(days) ? TOO_LONG : null;
}

/** Fields a rule must fill before it can be saved (a structural check the builder runs
 *  inline; the server also compiles each rule). Null = complete. */
export function ruleIncomplete(r: ConditionRule): string | null {
	const v = (r.value ?? '').trim();
	const v2 = (r.value2 ?? '').trim();
	switch (r.field) {
		case 'subscribed':
		case 'never_opened':
		case 'bounced':
		case 'spam_complaint':
			return null;
		case 'form_submitted':
			return v2 && !(Number.isInteger(Number(v2)) && Number(v2) > 0) ? 'a whole number of days' : null;
		case 'replied':
			return v && !(Number.isInteger(Number(v)) && Number(v) > 0) ? 'a whole number of days' : null;
		case 'form_answer': {
			if (!formAnswerRef(r.value2)) return 'a form and a question';
			const op = formAnswerOp(r.op);
			if (!op) return 'a comparison';
			return FORM_UNARY_OPS.includes(op) || v ? null : 'a value';
		}
		case 'field':
			if (!v2) return 'a field name';
			return r.op === 'exists' || r.op === 'missing' || v ? null : 'a value';
		case 'field_contains':
			if (!v2) return 'a field name';
			return v ? null : 'the text to look for';
		case 'company':
			return r.op === 'exists' || v ? null : 'a company name';
		case 'company_id':
			return r.op === 'is' && !v ? 'a company' : null;
		case 'pipeline_stage':
			return (r.op === 'is' || r.op === 'not') && !v ? 'a stage' : null;
		case 'engagement_tier':
			return v ? null : 'a tier';
		case 'list':
			return v ? null : 'a list or segment';
		case 'topic':
			return v ? null : 'a topic';
		case 'step_opened':
		case 'step_clicked':
			return v ? null : 'an email step';
		case 'score_value': {
			if (!v2) return 'a score';
			if (r.op === 'between') {
				const [lo, hi] = v.split(':');
				return lo?.trim() && hi?.trim() && Number.isFinite(Number(lo)) && Number.isFinite(Number(hi)) ? null : 'two numbers';
			}
			return v && Number.isFinite(Number(v)) ? null : 'a number';
		}
		case 'score_band':
			if (!v2) return 'a score';
			return v ? null : 'a band';
		// #886: missing or unreadable (blank and 0 used to read as 0 days). `ruleDaysProblem` is stricter.
		case 'opened':
		case 'clicked':
			return ruleDays(v) === null ? WHOLE_DAYS : null;
		case 'created':
			if (r.op === 'within') return ruleDays(v) === null ? WHOLE_DAYS : null;
			return ruleDateText(v) === null ? FULL_DATE : null;
		case 'last_open_within_days':
		case 'opens_last_90d':
			return v ? null : 'a number';
		default:
			return v ? null : 'a value';
	}
}

/** First problem with a rule set for the editor, or null. `stored` (#886) = rules already saved, being
 *  checked before an automation is turned on: a day count or date that still works is no problem. */
export function ruleSetProblem(set: ConditionRuleSet | null, opts: { stored?: boolean } = {}): string | null {
	if (!set || set.rules.length === 0) return 'Add at least one rule.';
	if (set.rules.length > MAX_CONDITION_RULES) return `At most ${MAX_CONDITION_RULES} rules per condition.`;
	for (const [i, r] of set.rules.entries()) {
		const missing = ruleIncomplete(r);
		if (missing) return `Rule ${i + 1} needs ${missing}.`;
		const days = opts.stored ? null : ruleDaysProblem(r);
		if (days) return `Rule ${i + 1}: use ${days}.`;
	}
	return null;
}
