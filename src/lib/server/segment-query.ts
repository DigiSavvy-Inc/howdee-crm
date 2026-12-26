// Dynamic segments (#66): compile a rule group into a parameterized SQL fragment that
// selects matching contact ids. Whitelisted fields/ops only; every value is a bound
// parameter (never interpolated) so rules can't inject SQL.

import { normalizeCondition } from '$lib/company-metrics';
import { metricClause } from './company-metrics';
import { isTier } from '$lib/engagement-view';
import { neverOpenedClause, openedWithinClause, opensInWindowClause, tierClause } from './engagement-query';
import { pipelineClause } from './pipeline-query';
import { bouncedClause, spamClause } from './bounce-filter';
import { proxyOpenSql } from './engagement';
import { scoreBandClause, scoreValueClause } from './scoring/query';
import { formSubmittedClause } from './form-reads';
import { containsSql, notContainsSql } from './sql-match';
import { RULE_DAYS_READ_MAX, RULE_KINDS, ruleDateText, ruleDays, ruleDaysProblem } from '$lib/condition-rules';
import { retentionProblemIn } from './rule-retention';

export type SegmentRule = {
	field: string; // 'tag' | 'field' | 'subscribed' | 'source' | 'company' | 'opened' | 'clicked' | 'created' | 'visited' | 'event'
	//                #170: | 'company_id' (linked company) | 'company_metric'
	//                #114: | 'engagement_tier' | 'last_open_within_days' | 'opens_last_90d' | 'never_opened'
	//                #207: | 'pipeline_stage' (op is|not = stage id, any = on the board, none = not on it)
	//                #224: | 'list' (op in|not, value = a hand-picked group id)
	//                #279: | 'bounced' (op hard|any|none) | 'spam_complaint' (op yes|no)
	//                #448: | 'topic' (op out = opted out of that topic list, in = a member of it)
	//                #516: | 'form_submitted' (op yes|no, value = form id or blank = any, value2 = days)
	op: string;
	value?: string;
	// field:<name> rules: the custom-field key. visited/event rules (#153): the window in
	// days ("in the last N days"; blank = any time). company_metric rules (#170): the metric key.
	value2?: string;
	// #228: `DELETED_LIST` on a `list` rule whose group was deleted; #836 `DELETED_SCORE` on a score
	// rule, `DELETED_TAG` on a tag rule. A marked rule matches nobody (compileSegment) and
	// compileRule returns null for it.
	invalid?: string;
};

export type SegmentRules = {
	match: 'all' | 'any';
	rules: SegmentRule[];
};

export type CompiledSegment = { sql: string; binds: unknown[] };

/** Tag rules name the tag, so a tag never created yet is not "deleted" ("has not tag X" is then
 *  true for everyone, as before). #836: deleting a tag marks the rules naming it (`DELETED_TAG`),
 *  and a marked rule matches nobody (compileSegment). */
function tagExists(negate: boolean): string {
	const inner = `SELECT 1 FROM list_members lm JOIN lists l ON l.id = lm.list_id
		WHERE lm.contact_id = c.id AND l.kind = 'tag' AND l.name = ?`;
	return negate ? `NOT EXISTS (${inner})` : `EXISTS (${inner})`;
}

// #412: an "opened" rule ignores Apple Mail / prefetch auto-opens (proxyOpenSql — the same
// rule as classifyProxyOpen); "clicked" counts every click.
function eventInWindow(type: 'open' | 'click', negate: boolean, days: number, since?: string): { clause: string; binds: unknown[] } {
	const bound = timeBound('ev.recorded_at', days, since, true);
	const inner = `SELECT 1 FROM events ev WHERE ev.contact_id = c.id AND ev.type = '${type}'${bound.sql}${type === 'open' ? ` AND NOT ${proxyOpenSql('ev')}` : ''}`;
	return { clause: negate ? `NOT EXISTS (${inner})` : `EXISTS (${inner})`, binds: bound.binds };
}

/**
 * #809: the lower time bound of a rule about what the contact did: its "last N days" window
 * (`days`; `always` keeps a 0-day window as before), and with `since` (a rules wait's "Only count
 * what happens after the wait starts") only what came strictly after that moment.
 */
export function timeBound(col: string, days: number | null, since?: string, always = false): { sql: string; binds: unknown[] } {
	const sql: string[] = [];
	const binds: unknown[] = [];
	if (days || always) {
		sql.push(` AND ${col} >= datetime('now', ?)`);
		binds.push(`-${days ?? 0} days`);
	}
	if (since) {
		sql.push(` AND ${col} > ?`);
		binds.push(since);
	}
	return { sql: sql.join(''), binds };
}

// Site tracking (#153): a pageview whose path contains `value`, or a named custom event,
// optionally within the last N days. The path match is instr, not LIKE (#485: D1 caps LIKE
// patterns at 50 bytes, and paths run long); `%` / `_` in the text are literal.
function siteActivity(kind: 'pageview' | 'event', negate: boolean, days: number, since?: string): { sql: string; binds: unknown[] } {
	const match = kind === 'pageview' ? containsSql("COALESCE(se.path, '')") : 'se.name = ?';
	const bound = timeBound('se.occurred_at', days || null, since);
	const inner = `SELECT 1 FROM site_events se WHERE se.contact_id = c.id AND se.kind = '${kind}' AND ${match}${bound.sql}`;
	return { sql: negate ? `NOT EXISTS (${inner})` : `EXISTS (${inner})`, binds: bound.binds };
}

/**
 * #809: a rule that is true because the contact did NOT do something (opened / clicked "not",
 * replied or submitted a form "no", visited / did an event "not", never opened, at most / fewer
 * than N opens — or exactly 0 —, no open within N days). With a rules wait's "Only count what
 * happens after the wait starts" these would be true the instant the wait starts, so they are left
 * unbounded: evaluated exactly as with the switch off. Only "did X" rules get the bound.
 */
export function isAbsenceRule(r: Pick<SegmentRule, 'field' | 'op' | 'value'>): boolean {
	switch (r.field) {
		case 'opened':
		case 'clicked':
		case 'visited':
		case 'event':
		case 'last_open_within_days':
			return r.op === 'not';
		case 'replied':
		case 'form_submitted':
			return r.op === 'no';
		case 'never_opened':
			return r.op !== 'no';
		case 'opens_last_90d':
			return r.op === 'lte' || r.op === 'lt' || (r.op === 'eq' && Number(storedText(r.value).trim()) === 0);
		default:
			return false;
	}
}

/** One rule → { clause, binds } over the alias `c` (contacts). Returns null for an
 *  unrecognized/empty rule (skipped). Also used per rule by Condition steps (#221).
 *  #809: `since` = only count activity strictly after that moment (rules about what the contact
 *  did; state rules ignore it). */
export function compileRule(r: SegmentRule, opts: { since?: string } = {}): { clause: string; binds: unknown[] } | null {
	try {
		return compileOne(r, opts);
	} catch (e) {
		if (e instanceof UnreadableValue) return null; // #864
		throw e;
	}
}

/** #864: thrown inside this module (and caught) where a rule's stored value is read as text but is
 *  a number, a yes / no, a list or an object. Before #864 that read threw a TypeError. */
class UnreadableValue extends Error {}

/** #864: a stored rule value read as text, '' when missing or null (as before). */
function storedText(v: unknown): string {
	if (v === undefined || v === null) return '';
	if (typeof v !== 'string') throw new UnreadableValue();
	return v;
}

/** #864: true when compiling this stored rule reads a value that is not text, or the entry is null
 *  (both used to throw). Such a rule matches nobody, and its segment is broken (rule-health.ts).
 *  A string, number or array entry never threw (it is skipped, as before). */
export function ruleValueUnreadable(r: SegmentRule): boolean {
	if (r === null) return true;
	if (typeof r !== 'object' || r.invalid) return false;
	try {
		compileOne(r);
		return false;
	} catch (e) {
		if (e instanceof UnreadableValue) return true;
		throw e;
	}
}

/** #867: true when this stored rule is readable but compiles to nothing: an unfinished rule ("does
 *  not have tag" with no tag), an unknown kind or operator, or an entry that is not a rule object (a
 *  string, number or array). Such a rule matches nobody (compileSegment) and its segment is broken
 *  (rule-health.ts). Not for a null entry or a value that is not text (`ruleValueUnreadable`), nor
 *  for a rule carrying a marker (a dead reference). */
export function ruleUncompilable(r: SegmentRule): boolean {
	if (r === null || r === undefined) return false;
	if (typeof r !== 'object') return true;
	if (r.invalid) return false;
	try {
		return compileOne(r) === null;
	} catch (e) {
		if (e instanceof UnreadableValue) return false;
		throw e;
	}
}

function compileOne(r: SegmentRule, opts: { since?: string } = {}): { clause: string; binds: unknown[] } | null {
	if (r.invalid) return null; // #228 / #836: a marked rule (deleted list or score) has no clause; it counts as false
	// #809: "did not" rules stay unbounded (isAbsenceRule).
	const since = opts.since && !isAbsenceRule(r) ? opts.since : undefined;
	const v = storedText(r.value).trim();
	const days = Math.max(0, Math.floor(Number(v) || 0));

	switch (r.field) {
		case 'tag':
			if (!v) return null;
			return { clause: tagExists(r.op === 'not'), binds: [v] };

		// #224: in / not in a hand-picked group (list, hand-picked segment, tag, company) by id —
		// what "Exclude these / Require this" on /lists/[id] appends. Stored rows only: a
		// dynamic segment id never matches (#839: saving one is refused, `ruleSegmentProblem`).
		// Condition steps compile their own `list` kind.
		case 'list': {
			if (r.op !== 'in' && r.op !== 'not') return null;
			const id = Number(v);
			if (!Number.isInteger(id) || id <= 0) return null;
			const inner = 'SELECT 1 FROM list_members lm WHERE lm.list_id = ? AND lm.contact_id = c.id';
			// #836: "not in X" needs X to exist: a deleted group can't say who was outside it.
			// #839: and X must have stored members: a segment built from rules has none (any rows it
			// kept from before it had rules are stale), so "in" or "not in" it matches nobody here.
			const usable = 'EXISTS (SELECT 1 FROM lists dl WHERE dl.id = ? AND dl.rules IS NULL)';
			if (r.op === 'not') return { clause: `${usable} AND NOT EXISTS (${inner})`, binds: [id, id] };
			return { clause: `${usable} AND EXISTS (${inner})`, binds: [id, id] };
		}

		case 'subscribed':
			return { clause: 'c.subscribed = ?', binds: [r.op === 'no' ? 0 : 1] };

		// #448: a preference-page topic (a public_topic list, by id). `out` = unticked it there
		// (topic_optouts); `in` = a member of the list (opting out drops the membership).
		case 'topic': {
			if (r.op !== 'out' && r.op !== 'in') return null;
			const id = Number(v);
			if (!Number.isInteger(id) || id <= 0) return null;
			const inner =
				r.op === 'out'
					? 'SELECT 1 FROM topic_optouts tpo WHERE tpo.list_id = ? AND tpo.contact_id = c.id'
					: 'SELECT 1 FROM list_members lm WHERE lm.list_id = ? AND lm.contact_id = c.id';
			return { clause: `EXISTS (${inner})`, binds: [id] };
		}

		// #808: has / hasn't replied to our emails (a captured reply; value = last N days, blank = ever).
		// Like the "Contact replies" trigger: only a reply from the contact's own address that is
		// not an automatic reply (auto_reply is NULL for replies stored before #808).
		case 'replied': {
			if (r.op !== 'yes' && r.op !== 'no') return null;
			const n = v ? Number(v) : null;
			if (n !== null && !(Number.isInteger(n) && n > 0)) return null;
			const bound = timeBound('rp.received_at', n ? Math.min(n, 3650) : null, since);
			const inner = `SELECT 1 FROM replies rp WHERE rp.contact_id = c.id AND lower(trim(rp.from_email)) = lower(trim(c.email)) AND COALESCE(rp.auto_reply, 0) = 0${bound.sql}`;
			return { clause: `${r.op === 'no' ? 'NOT ' : ''}EXISTS (${inner})`, binds: bound.binds };
		}

		// #516: submitted a form (value = form id, blank = any form; value2 = last N days, blank = ever).
		case 'form_submitted': {
			if (r.op !== 'yes' && r.op !== 'no') return null;
			const formId = v ? Number(v) : null;
			if (formId !== null && !(Number.isInteger(formId) && formId > 0)) return null;
			const w = storedText(r.value2).trim();
			const days = w ? Number(w) : null;
			if (days !== null && !(Number.isInteger(days) && days > 0)) return null;
			return formSubmittedClause('c.id', formId, days ? Math.min(days, 3650) : null, r.op === 'no', since);
		}

		case 'source':
			if (!v) return null;
			if (r.op === 'contains') return { clause: containsSql("COALESCE(c.source, '')"), binds: [v] }; // #485
			return { clause: 'LOWER(COALESCE(c.source, \'\')) = ?', binds: [v.toLowerCase()] };

		case 'company':
			if (r.op === 'exists') return { clause: "COALESCE(c.company, '') != ''", binds: [] };
			if (!v) return null;
			return { clause: 'LOWER(COALESCE(c.company, \'\')) = ?', binds: [v.toLowerCase()] };

		// #170: the linked companies row (contacts.company_id), not the free-text company.
		case 'company_id': {
			if (r.op === 'exists') return { clause: 'c.company_id IS NOT NULL', binds: [] };
			if (r.op === 'missing') return { clause: 'c.company_id IS NULL', binds: [] };
			const id = Number(v);
			if (!Number.isInteger(id) || id <= 0) return null;
			return { clause: 'c.company_id = ?', binds: [id] };
		}

		case 'company_metric': {
			const cond = normalizeCondition(storedText(r.value2).trim(), r.op, v);
			return cond ? metricClause(cond, 'c.company_id') : null;
		}

		// Engagement (#114) — shared with the /contacts filters (engagement-query.ts).
		case 'engagement_tier':
			return isTier(v) ? tierClause(v, 'c.id', r.op === 'not') : null;

		case 'last_open_within_days':
			// #886: past the longest count the database can work out, "NOT within" was true for everybody.
			if (days <= 0 || days > RULE_DAYS_READ_MAX) return null;
			return openedWithinClause(days, 'c.id', r.op === 'not', since);

		case 'opens_last_90d': {
			const n = Number(v);
			if (v === '' || !Number.isFinite(n) || n < 0) return null;
			return opensInWindowClause(r.op, Math.floor(n), 90, 'c.id', since);
		}

		case 'never_opened':
			return neverOpenedClause('c.id', r.op === 'no', since);

		// Scores (#467) — shared with the /contacts score / band filters (scoreValueClause).
		case 'score_value': {
			const scoreId = Number(storedText(r.value2).trim());
			if (r.op === 'between') {
				const [lo, hi] = v.split(':').map((x) => x.trim());
				if (!lo || !hi) return null;
				return scoreValueClause(scoreId, 'between', Number(lo), 'c.id', Number(hi));
			}
			return v === '' ? null : scoreValueClause(scoreId, r.op, Number(v), 'c.id');
		}

		case 'score_band':
			return scoreBandClause(Number(storedText(r.value2).trim()), v, 'c.id', r.op === 'not');

		// Pipeline (#207). `not` = not in that stage, INCLUDING contacts not on the board.
		case 'pipeline_stage': {
			if (r.op === 'any') return pipelineClause('any', 'c.id');
			if (r.op === 'none') return pipelineClause('none', 'c.id');
			if (r.op !== 'is' && r.op !== 'not') return null;
			const id = Number(v);
			if (!Number.isInteger(id) || id <= 0) return null;
			if (r.op === 'not') {
				// #836: "stage is not S" needs S to exist: a deleted stage can't say who is outside it.
				const c = pipelineClause(id, 'c.id', true);
				return { clause: `EXISTS (SELECT 1 FROM pipeline_stages ds WHERE ds.id = ?) AND (${c.clause})`, binds: [id, ...c.binds] };
			}
			return pipelineClause(id, 'c.id', false);
		}

		// Deliverability (#279) — shared with the /contacts bounce/spam filters (bounce-filter.ts).
		case 'bounced':
			if (r.op === 'hard' || r.op === 'any') return bouncedClause(r.op, 'c.id');
			if (r.op === 'none') return bouncedClause('any', 'c.id', true);
			return null;

		case 'spam_complaint':
			return spamClause('c.id', r.op === 'no');

		// #886: the day count must be a number, 1 or more ("2.5" reads as 2, as before). A blank, 0 or text
		// was read as 0 days ("in the last 0 days" = nobody, "NOT in the last 0 days" = everyone). Now it is not
		// finished (null): it matches nobody and its segment is broken (#867).
		case 'opened':
		case 'clicked': {
			const n = ruleDays(v);
			return n === null ? null : eventInWindow(r.field === 'opened' ? 'open' : 'click', r.op === 'not', n, since);
		}

		case 'created':
			if (r.op === 'within') {
				const n = ruleDays(v);
				return n === null ? null : { clause: "c.created_at >= datetime('now', ?)", binds: [`-${n} days`] };
			}
			if (r.op !== 'before' && r.op !== 'after') return null;
			// #886: a real date (a value like "soon" compared as text and matched nearly everyone or nobody).
			{
				const at = ruleDateText(v);
				return at === null ? null : { clause: `c.created_at ${r.op === 'before' ? '<' : '>'} ?`, binds: [at] };
			}

		case 'visited':
		case 'event': {
			if (!v) return null;
			const n = Math.floor(Number(storedText(r.value2).trim()) || 0);
			if (n > RULE_DAYS_READ_MAX) return null; // #886: as last_open_within_days
			const act = siteActivity(r.field === 'visited' ? 'pageview' : 'event', r.op === 'not', n > 0 ? n : 0, since);
			return { clause: act.sql, binds: [v, ...act.binds] };
		}

		// Substring of a custom field, case-insensitive (the legacy field-contains gate; #448: in
		// segments too). A missing field reads as '' — so "does not contain" passes. Malformed meta = ''.
		case 'field_contains': {
			const name = storedText(r.value2).trim();
			if (!name || !v || (r.op !== 'contains' && r.op !== 'not')) return null;
			const text = `LOWER(COALESCE(CASE WHEN json_valid(c.meta) THEN CAST(json_extract(c.meta, ?) AS TEXT) END, ''))`;
			const path = `$."${name.replaceAll('"', '')}"`;
			// #485: instr, not LIKE (no 50-byte D1 pattern cap). `text` is never NULL.
			return {
				clause: r.op === 'not' ? notContainsSql(text) : containsSql(text),
				binds: [path, v]
			};
		}

		case 'field': {
			const name = storedText(r.value2).trim();
			if (!name) return null;
			const path = `$."${name.replaceAll('"', '')}"`;
			// #886: custom fields that can't be read (not JSON) used to fail the whole query. Such a contact
			// matches neither "exists" nor "is empty" (nobody can say).
			const meta = "json_extract(CASE WHEN json_valid(c.meta) THEN c.meta END, ?)";
			if (r.op === 'exists') return { clause: `${meta} IS NOT NULL`, binds: [path] };
			if (r.op === 'missing') return { clause: `(c.meta IS NULL OR json_valid(c.meta)) AND ${meta} IS NULL`, binds: [path] };
			if (!v) return null;
			const opSql = { eq: '=', ne: '!=', gt: '>', gte: '>=', lt: '<', lte: '<=' }[r.op];
			if (!opSql) return null;
			// Numeric compare when the value is numeric; else string compare on the text form.
			const numeric = v !== '' && Number.isFinite(Number(v));
			// #886: a Yes / No custom field compares the way it is shown (custom-fields.ts `displayValue`):
			// yes, true, 1 and on (any case) are Yes; no, false, 0 and off are No.
			// One stored value, read once per contact (`je.value`, so the key is bound once): the field's
			// text, NULL when missing or null (as json_extract read it). Malformed meta has no fields.
			const key = name.replaceAll('"', '');
			const t = 'CAST(je.value AS TEXT)';
			// #886: a number compare only reads a stored value that is a number. CAST read "n/a" as 0 and
			// "100 Main St" as 100; such a value now matches no number comparison.
			const plain = numeric ? `(${isNumberSql(t)} AND CAST(je.value AS REAL) ${opSql} ?)` : `${t} ${opSql} ?`;
			const yn = r.op === 'eq' || r.op === 'ne' ? yesNoWord(v) : null;
			const isYesNo = "EXISTS (SELECT 1 FROM custom_fields cf WHERE cf.key = je.key AND cf.type = 'yes_no')";
			// Fixed words, written into the SQL: a rule binds the key and the value only (D1 allows 100
			// bound values per statement, and a segment may hold 30 conditions).
			const cond = yn ? `CASE WHEN ${isYesNo} THEN LOWER(TRIM(${t})) ${r.op === 'eq' ? 'IN' : 'NOT IN'} ${yn === 'yes' ? YES_SQL : NO_SQL} ELSE ${plain} END` : plain;
			return {
				clause: `EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(c.meta) THEN c.meta ELSE '{}' END) je WHERE je.key = ? AND je.value IS NOT NULL AND ${cond})`,
				binds: [key, numeric ? Number(v) : v]
			};
		}

		default:
			return null;
	}
}

/** #886: the words a Yes / No custom field shows as Yes and as No (custom-fields.ts `displayValue`). */
const YES_WORDS = ['yes', 'true', '1', 'on'];
const NO_WORDS = ['no', 'false', '0', 'off'];

/** #886: which side of a Yes / No field a rule value names, or null. */
function yesNoWord(v: string): 'yes' | 'no' | null {
	const t = v.trim().toLowerCase();
	return YES_WORDS.includes(t) ? 'yes' : NO_WORDS.includes(t) ? 'no' : null;
}

const YES_SQL = `(${YES_WORDS.map((w) => `'${w}'`).join(', ')})`;
const NO_SQL = `(${NO_WORDS.map((w) => `'${w}'`).join(', ')})`;

/**
 * #886: SQL true when the text `t` is a number as a whole: "42", " 42 ", "-3.5", "+7", ".5", "1e3".
 * "n/a", "100 Main St", "1-2" and "" are not. SQLite compares text with a REAL value by first
 * turning the text into a number, only when all of it is one; text that isn't stays text, and text
 * sorts after every number, infinity included.
 */
function isNumberSql(t: string): string {
	return `${t} <= CAST(9e999 AS REAL)`;
}

/**
 * #825: `a OR b OR c …` parses as a left-deep tree, one level per condition, and SQLite (D1)
 * refuses an expression more than 100 levels deep, which a 20-condition segment nested in the
 * Contacts feed's queries reached. Joining in halves gives the same result at a depth of
 * log2(n). Binds stay in the order of `parts`.
 */
export function balancedJoin(parts: string[], joiner: string): string {
	if (parts.length <= 2) return parts.join(joiner);
	const mid = Math.ceil(parts.length / 2);
	return `(${balancedJoin(parts.slice(0, mid), joiner)})${joiner}(${balancedJoin(parts.slice(mid), joiner)})`;
}

/**
 * Compile a rule group to a SQL fragment selecting matching contact ids. The returned
 * `sql` is a full `SELECT c.id FROM contacts c WHERE …` (or selects all when the group is
 * empty), always excluding archived contacts (#280). Callers either run it directly or
 * embed `c.id IN (sql)`. #836: a rule marked as naming a deleted list or score (`invalid`) is
 * never left out: it counts as false (`0=1`), so an `all` group holding one matches nobody and an
 * `any` group keeps its other rules. (Before #836 a deleted list rule was left out of its group.)
 * #867: the same for a rule that compiles to nothing (`ruleUncompilable`). Only a group with no
 * rules at all selects everyone (`1=1`), as before.
 */
export function compileSegment(rules: SegmentRules | null | undefined, opts: { includeArchived?: boolean } = {}): CompiledSegment {
	const parts: string[] = [];
	const binds: unknown[] = [];
	for (const r of rules?.rules ?? []) {
		// #864: a null entry used to throw (nothing counted or sent); it matches nobody, never everybody.
		if (r === null || r.invalid) {
			parts.push('(0=1)');
			continue;
		}
		let c: ReturnType<typeof compileOne>;
		try {
			c = compileOne(r);
		} catch (e) {
			// #864: a value that is not text used to throw (no count, no send): it matches nobody.
			if (!(e instanceof UnreadableValue)) throw e;
			parts.push('(0=1)');
			continue;
		}
		if (c) {
			parts.push(`(${c.clause})`);
			binds.push(...c.binds);
		} else {
			// #867: a rule that does not compile (an unfinished one, an unknown kind, an entry that is
			// not a rule) used to be left out, so an `all` group of only such rules became `1=1` and
			// matched everybody. It matches nobody, like a marked rule, and its segment is broken.
			parts.push('(0=1)');
		}
	}
	const joiner = rules?.match === 'any' ? ' OR ' : ' AND ';
	const where = parts.length ? balancedJoin(parts, joiner) : '1=1';
	// #280: archived contacts are never in a dynamic segment (sends, counts, enroll,
	// branch conditions all resolve through here).
	// `includeArchived` (#535's restore guard only): who would match once restored.
	return { sql: `SELECT c.id FROM contacts c WHERE ${opts.includeArchived ? '' : 'c.archived_at IS NULL AND '}(${where})`, binds };
}

/**
 * A dynamic segment's membership as a predicate on a contacts id (#224) —
 * `<idExpr> IN (SELECT c.id …)` — so it can be AND'd to the `/contacts` filter
 * (`contactsWhere`, which runs over `contacts` with no alias).
 */
export function segmentMembershipSql(
	rules: SegmentRules | null | undefined,
	idExpr = 'contacts.id'
): { sql: string; params: unknown[] } {
	const c = compileSegment(rules);
	return { sql: `${idExpr} IN (${c.sql})`, params: c.binds };
}

/** #826: the most conditions a segment's rules may hold (each binds up to 3 values; D1 allows 100 per statement). */
export const SEGMENT_RULES_MAX = 30;
/** #826: the longest rules JSON that is stored (refused above it, never cut short). */
export const SEGMENT_RULES_MAX_CHARS = 8000;
/** #826: the longest posted rules text `checkSegmentRules` reads at all (before cleaning). */
export const SEGMENT_RULES_MAX_RAW = SEGMENT_RULES_MAX_CHARS * 4;

/** `unreadable` (#870): the refusal is for a condition that could not be read (the live count says it
 *  can't count yet instead of failing). */
export type SegmentRulesCheck = { ok: true; rules: SegmentRules; json: string } | { ok: false; error: string; unreadable?: true; allDeleted?: true };

/** #867: a condition's kind in words, for a refusal that names it. */
function ruleKindLabel(field: string): string {
	return RULE_KINDS.find((k) => k.field === field)?.label ?? (field ? `unknown kind “${field.slice(0, 40)}”` : 'no kind chosen');
}

const UNREADABLE_RULES = 'The rules could not be read. Reload the page and try again.';

function ruleText(v: unknown): string | undefined | null {
	if (v === undefined || v === null) return undefined;
	if (typeof v === 'string') return v;
	if (typeof v === 'number' && Number.isFinite(v)) return String(v);
	return null;
}

/**
 * #826: check posted rules JSON the way the segment will use it — every condition (except one
 * marked as using a deleted list, #228) must compile with `compileRule`. Returns the cleaned
 * rules and the JSON to store, or a message. Shared by `?/saveRules` and the live count.
 */
/** #839: why a segment's `is in / is not in` condition can't name a segment built from rules. */
export function rulesSegmentInRule(n: number, name: string): string {
	return `Condition ${n} names «${name}», a segment built from rules. Inside a segment, "is in" and "is not in" can use a list, a tag, a company or a hand-picked segment. Copy that segment's conditions here instead, or turn it into a hand-picked segment first.`;
}

/** #839: the ids of the `list` rules (not marked as deleted) in a rule list. */
function namedListIds(rules: readonly unknown[]): number[] {
	const out = new Set<number>();
	for (const r of rules) {
		if (!r || typeof r !== 'object') continue;
		const o = r as { field?: unknown; value?: unknown; invalid?: unknown };
		if (o.field !== 'list' || o.invalid) continue;
		const id = Number(String(o.value ?? '').trim());
		if (Number.isInteger(id) && id > 0) out.add(id);
	}
	return [...out];
}

/** #839: of these group ids, the segments built from rules, by id → name (one read). */
export async function ruleSegmentNames(db: D1Database, ids: readonly number[]): Promise<Map<number, string>> {
	const out = new Map<number, string>();
	if (!ids.length) return out;
	const rows = await db
		.prepare("SELECT id, name FROM lists WHERE kind = 'segment' AND rules IS NOT NULL AND id IN (SELECT value FROM json_each(?))")
		.bind(JSON.stringify(ids))
		.all<{ id: number; name: string }>();
	for (const r of rows.results) out.set(r.id, r.name);
	return out;
}

/**
 * #839: the first condition of a segment's (or a scoring condition's) rules that names a segment
 * built from rules, worded, or null. Inside segment rules `is in / is not in` reads stored members,
 * and such a segment has none, so "is not in X" would match everyone. Rules marked as using a
 * deleted list are skipped (they already match nobody).
 */
export async function ruleSegmentProblem(db: D1Database, rules: readonly unknown[]): Promise<string | null> {
	const named = await ruleSegmentNames(db, namedListIds(rules));
	return named.size ? namedRuleSegmentProblem(rules, named) : null;
}

function namedRuleSegmentProblem(rules: readonly unknown[], named: ReadonlyMap<number, string>): string | null {
	for (let i = 0; i < rules.length; i++) {
		const r = rules[i];
		if (!r || typeof r !== 'object') continue;
		const o = r as { field?: unknown; value?: unknown; invalid?: unknown };
		if (o.field !== 'list' || o.invalid) continue;
		const name = named.get(Number(String(o.value ?? '').trim()));
		if (name !== undefined) return rulesSegmentInRule(i + 1, name);
	}
	return null;
}

/**
 * #839: a hand-picked segment that other segments' rules (or scoring conditions) name by "is in /
 * is not in" can't be given rules: those conditions read its stored members, which it would no
 * longer have, so they would stop matching anyone. Returns the refusal naming them, or null (also
 * null when the segment already has rules: nothing changes for those conditions).
 */
export async function handPickedNamedProblem(db: D1Database, self: { id: number; name: string }): Promise<string | null> {
	const row = await db.prepare('SELECT kind, rules FROM lists WHERE id = ?').bind(self.id).first<{ kind: string; rules: string | null }>();
	if (!row || row.kind !== 'segment' || parseRules(row.rules)) return null;
	const [segs, conds, reports, forms] = await db.batch([
		db.prepare("SELECT id, name, rules FROM lists WHERE kind = 'segment' AND rules IS NOT NULL AND id != ? ORDER BY name COLLATE NOCASE, id").bind(self.id),
		db.prepare("SELECT r.rules, d.name FROM score_rules r JOIN score_defs d ON d.id = r.score_id WHERE r.kind = 'condition' AND r.rules IS NOT NULL ORDER BY d.name COLLATE NOCASE, r.id"),
		// Saved reports' contact filters compile like a segment's rules.
		db.prepare('SELECT name, spec FROM reports ORDER BY name COLLATE NOCASE, id'),
		// A form's "is in list" condition reads the contact's stored memberships.
		db.prepare('SELECT name, spec FROM forms ORDER BY name COLLATE NOCASE, id')
	]);
	const names = (rules: unknown) => Array.isArray(rules) && namedListIds(rules).includes(self.id);
	const json = (raw: string): Record<string, unknown> | null => {
		try {
			const v = JSON.parse(raw) as unknown;
			return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
		} catch {
			return null;
		}
	};
	const where: string[] = [];
	const add = (label: string) => {
		if (!where.includes(label)) where.push(label);
	};
	for (const s of segs.results as { id: number; name: string; rules: string }[]) if (names(parseRules(s.rules)?.rules)) add(`the segment «${s.name}»`);
	for (const c of conds.results as { rules: string; name: string }[]) {
		const set = json(c.rules);
		if (set && names(set.rules)) add(`a scoring condition of «${c.name}»`);
	}
	for (const r of reports.results as { name: string; spec: string }[]) {
		const filters = json(r.spec)?.filters;
		if (filters && typeof filters === 'object' && names((filters as { rules?: unknown }).rules)) add(`the report «${r.name}»`);
	}
	for (const f of forms.results as { name: string; spec: string }[]) {
		const spec = json(f.spec);
		const sets: unknown[] = [];
		for (const o of Array.isArray(spec?.outcomes) ? spec.outcomes : []) if (o && typeof o === 'object') sets.push((o as { when?: unknown }).when);
		const hit = sets.some((set) => {
			const rules = set && typeof set === 'object' ? (set as { rules?: unknown }).rules : null;
			return (
				Array.isArray(rules) &&
				rules.some((r) => {
					const o = r && typeof r === 'object' ? (r as { field?: unknown; value?: unknown }) : null;
					if (!o || (o.field !== 'contact.in_list' && o.field !== 'contact:in_list')) return false;
					const vals = Array.isArray(o.value) ? o.value : String(o.value ?? '').split(',');
					return vals.some((v) => Number(String(v).trim()) === self.id);
				})
			);
		});
		if (hit) add(`the form «${f.name}»`);
	}
	if (!where.length) return null;
	const shown = where.slice(0, 5).join(', ') + (where.length > 5 ? ` and ${where.length - 5} more` : '');
	return `«${self.name}» can't be given rules while ${shown} ${where.length === 1 ? 'names' : 'name'} it in an "is in" or "is not in" condition: those read its hand-picked members, so they would stop matching anyone. Change those conditions first.`;
}

/** #839: `checkSegmentRules` with the database: also refuses a condition naming a segment built
 *  from rules (`ruleSegmentProblem`). Every place that stores segment rules uses this. `self` = the
 *  segment being saved: once saved it is built from rules, so it can't name itself either. */
export async function checkSegmentRulesIn(db: D1Database, raw: string, self?: { id: number; name: string }): Promise<SegmentRulesCheck> {
	const first = checkSegmentRules(raw);
	if (!first.ok) return first;
	if (self) {
		const named = await handPickedNamedProblem(db, self);
		if (named) return { ok: false, error: named };
	}
	const named = await ruleSegmentNames(db, namedListIds(first.rules.rules));
	if (self) named.set(self.id, self.name);
	const checked = named.size ? checkSegmentRules(raw, { ruleSegments: named }) : first;
	if (!checked.ok) return checked;
	// #886: a "did not" window longer than the records behind it go back.
	const old = await retentionProblemIn(db, checked.rules.rules);
	return old ? { ok: false, error: old } : checked;
}

export function checkSegmentRules(raw: string, opts: { ruleSegments?: ReadonlyMap<number, string> } = {}): SegmentRulesCheck {
	if (raw.length > SEGMENT_RULES_MAX_RAW) {
		return { ok: false, error: `These rules are too long to save (at most ${SEGMENT_RULES_MAX_CHARS.toLocaleString('en-US')} characters). Remove some conditions.` };
	}
	let v: unknown;
	try {
		v = JSON.parse(raw);
	} catch {
		return { ok: false, error: UNREADABLE_RULES };
	}
	if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: UNREADABLE_RULES };
	const obj = v as { match?: unknown; rules?: unknown };
	if (!Array.isArray(obj.rules)) return { ok: false, error: UNREADABLE_RULES };
	if (obj.rules.length === 0) {
		return { ok: false, error: 'Add at least one condition. To stop using rules, choose Turn into a hand-picked segment.' };
	}
	if (obj.rules.length > SEGMENT_RULES_MAX) {
		return { ok: false, error: `Too many conditions (${obj.rules.length}; at most ${SEGMENT_RULES_MAX}).` };
	}
	const rules: SegmentRule[] = [];
	let working = 0;
	for (let i = 0; i < obj.rules.length; i++) {
		const r = obj.rules[i] as Record<string, unknown> | null;
		const n = i + 1;
		if (!r || typeof r !== 'object' || typeof r.field !== 'string' || typeof r.op !== 'string') {
			return { ok: false, error: `Condition ${n} could not be read.`, unreadable: true };
		}
		const value = ruleText(r.value);
		const value2 = ruleText(r.value2);
		if (value === null || value2 === null) return { ok: false, error: `Condition ${n} could not be read.`, unreadable: true };
		// #870: a deleted mark that is not text (stored, it matches nobody); never saved as a live rule.
		if (r.invalid && typeof r.invalid !== 'string') return { ok: false, error: `Condition ${n} could not be read.`, unreadable: true };
		const rule: SegmentRule = { field: r.field, op: r.op };
		if (value !== undefined) rule.value = value;
		if (value2 !== undefined) rule.value2 = value2;
		if (typeof r.invalid === 'string' && r.invalid) {
			// #228: kept as it is (ignored when compiled) until another list is picked.
			rule.invalid = r.invalid;
		} else if (!compileRule(rule)) {
			// #867: name the rule, so the owner can find it.
			return { ok: false, error: `Condition ${n} is not finished (${ruleKindLabel(rule.field)}). Fill in every box, or remove it.` };
		} else if (ruleDaysProblem(rule)) {
			// #886: read when already stored, but not saved again.
			return { ok: false, error: `Condition ${n} (${ruleKindLabel(rule.field)}): use ${ruleDaysProblem(rule)}.` };
		} else {
			working++;
		}
		rules.push(rule);
	}
	if (!working) return { ok: false, error: 'Every condition uses something that was deleted. Pick another one or add a condition.', allDeleted: true };
	if (opts.ruleSegments?.size) {
		const problem = namedRuleSegmentProblem(rules, opts.ruleSegments);
		if (problem) return { ok: false, error: problem };
	}
	const out: SegmentRules = { match: obj.match === 'any' ? 'any' : 'all', rules };
	const json = JSON.stringify(out);
	if (json.length > SEGMENT_RULES_MAX_CHARS) {
		return {
			ok: false,
			error: `These rules are too long to save (${json.length.toLocaleString('en-US')} characters, at most ${SEGMENT_RULES_MAX_CHARS.toLocaleString('en-US')}). Remove some conditions or shorten their values.`
		};
	}
	return { ok: true, rules: out, json };
}

/** Parse stored rules JSON defensively. Returns null for non-dynamic segments (no rules stored).
 *  #886: stored rules that can't be read (not JSON, or not a rule set) used to read as null too, so
 *  the segment was treated as hand-picked and sent to whatever members it had stored. Now they read
 *  as one entry that can't be read (`null`, #864): the segment matches nobody and is broken. */
export function parseRules(json: string | null | undefined): SegmentRules | null {
	if (!json) return null;
	try {
		const v = JSON.parse(json);
		if (v && typeof v === 'object' && Array.isArray(v.rules)) {
			return { match: v.match === 'any' ? 'any' : 'all', rules: v.rules };
		}
	} catch {
		/* malformed: below */
	}
	return { match: 'all', rules: [null as unknown as SegmentRule] };
}
