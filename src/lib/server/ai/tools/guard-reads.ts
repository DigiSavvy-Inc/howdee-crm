// What an assistant write changes, in the terms rules read (#535), and whether one rule reads it.
// Shared by the trigger-segment guard (./trigger-guard.ts) and the send guard (./send-guard.ts,
// ./step-guard.ts, #885). Pure: no database, no engine.

import type { SegmentRule } from '../../segment-query';

/** What a write changes, in the terms segment / condition rules read. */
export type TouchedAttrs = {
	tags?: string[]; // tag names (case-insensitive)
	listIds?: number[]; // list_members of these groups, tags included (`list` / `topic in` rules)
	fields?: string[]; // custom-field keys (`field`, `field_contains`)
	company?: boolean; // a contact's company: text + linked company (its metrics) + company group
	companyName?: boolean; // a company rename: the linked contacts' text + company group (link and metrics stay)
	email?: boolean; // the address (`spam_complaint` matches unsubscribes by it, `replied` replies from it)
	newEmails?: string[]; // #885: the address(es) being written (a pending resend can match one by address)
	addressOptedOut?: boolean; // the new address was unsubscribed before, so this write unsubscribes the contact (with `subscribed`)
	tier?: boolean; // the effective engagement tier (`engagement_tier`)
	pipeline?: boolean; // the pipeline card / stage (`pipeline_stage`)
	subscribed?: boolean; // `subscribed`
	scoreIds?: number[]; // named scores whose value / band changes (`score_value`, `score_band`; #552)
	removed?: boolean; // the tags / lists are taken away, not added (no new rows, so no event-rule points)
	pointsExpire?: boolean; // #885: the points given to `scoreIds` run out by themselves later
	newCompany?: string | null; // #885: the company name being written (a "Company metric" start reads it)
	archived?: boolean; // #885: the contacts are archived or restored (they leave or rejoin every audience)
};

/** Does rule `r` read something `t` changes? An entry that is not a condition reads nothing. */
export function ruleReads(r: SegmentRule, t: TouchedAttrs): boolean {
	// #870: an entry that is not a condition (a null, a word, a number) reads nothing; it matches nobody.
	if (!r || typeof r !== 'object' || r.invalid) return false;
	const v = String(r.value ?? '').trim();
	switch (r.field) {
		case 'tag':
			return !!t.tags?.some((n) => n.toLowerCase() === v.toLowerCase());
		case 'list':
			// A company change also moves the contact between company groups.
			return !!t.listIds?.includes(Number(v)) || !!t.company || !!t.companyName;
		case 'topic':
			return r.op === 'in' && !!t.listIds?.includes(Number(v));
		case 'field':
		case 'field_contains': {
			const key = String(r.value2 ?? '').trim().toLowerCase();
			return !!t.fields?.some((f) => f.toLowerCase() === key);
		}
		case 'company':
			return !!t.company || !!t.companyName;
		case 'company_id':
		case 'company_metric':
			return !!t.company;
		case 'spam_complaint':
		case 'replied': // counts only replies from the contact's own address
		case 'email': // #885: the automation-only "email contains / ends with" rule (waits, Condition steps)
			return !!t.email;
		case 'engagement_tier':
			return !!t.tier;
		case 'pipeline_stage':
			return !!t.pipeline;
		case 'subscribed':
			return !!t.subscribed;
		case 'score_value':
		case 'score_band':
			return !!t.scoreIds?.includes(Number(String(r.value2 ?? '').trim()));
		default:
			return false;
	}
}

/** Does any rule of a stored rule list read what `t` changes? */
export function rulesRead(rules: unknown, t: TouchedAttrs): boolean {
	return Array.isArray(rules) && rules.some((r) => ruleReads(r as SegmentRule, t));
}

/** The list / segment ids a stored rule list names in `list` rules. */
export function ruleListIds(rules: unknown): number[] {
	if (!Array.isArray(rules)) return [];
	return (rules as (SegmentRule | null)[]).flatMap((r) => {
		if (!r || typeof r !== 'object' || r.field !== 'list' || r.invalid) return [];
		const id = Number(String(r.value ?? '').trim());
		return Number.isInteger(id) && id > 0 ? [id] : [];
	});
}
