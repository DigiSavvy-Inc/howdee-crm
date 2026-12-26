// #836: why a segment has a Broken rule, in words. Universal (no server imports): the server works
// out the cause (`brokenCause` in $lib/server/rule-health), and the segment page note, the Segments
// page badge tooltip and the Dashboard's Needs attention row all word it here, the same way.

export type DeadKind = 'list' | 'tag' | 'score' | 'stage' | 'band' | 'company'; // #886: band, company

export type BrokenCause = {
	/** Kinds of deleted things this segment's OWN rules use (empty = none). */
	own: DeadKind[];
	/** Segments this one names that have a broken rule (empty = none). */
	via: { id: number; name: string }[];
	/** #839: segments built from rules that this one's "is in / is not in" names (empty = none).
	 *  Inside a segment that reads stored members, and such a segment has none. */
	ruleBased?: { id: number; name: string }[];
	/** #864: one of its own rules holds a value that is not text (it matches nobody). */
	unreadable?: boolean;
	/** #867: one of its own rules is not finished, or isn't a rule at all (it matches nobody). */
	uncompilable?: boolean;
	/** The segment matches all its conditions (then an own dead rule empties it). */
	matchAll: boolean;
};

const KIND_WORD: Record<DeadKind, string> = { list: 'list', tag: 'tag', score: 'score', stage: 'pipeline stage', band: 'score band', company: 'company' };

function orList(words: string[]): string {
	if (words.length <= 1) return words[0] ?? '';
	return `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}`;
}

const HELD = 'Campaigns that send to it or exclude it are held, and automations that use it are paused';

/** The own-rule sentence: "A rule here uses a deleted list, so this segment matches nobody. …". */
export function ownCauseText(c: BrokenCause): string | null {
	const effect = c.matchAll ? 'so this segment matches nobody' : 'so that rule matches nobody';
	// #864
	const odd = c.unreadable ? `A rule here has a value that could not be read, ${effect}. ${HELD}, until you set that rule again or remove it.` : '';
	// #867
	const unfinished = c.uncompilable ? `A condition here is not finished, ${effect}. ${HELD}, until you finish that condition or remove it.` : '';
	const extra = [odd, unfinished].filter(Boolean).join(' ');
	if (!c.own.length) return extra || null;
	const what = orList(c.own.map((k) => KIND_WORD[k]));
	return [`A rule here uses a deleted ${what}, ${effect}. ${HELD}, until you pick another or remove the rule.`, extra].filter(Boolean).join(' ');
}

/** The other-segment sentence, split around the segment's name so the page can link it. */
export function viaCauseParts(seg: { id: number; name: string }): { before: string; name: string; id: number; after: string } {
	return {
		before: 'This segment uses ',
		name: `«${seg.name}»`,
		id: seg.id,
		after: `, which has a broken rule. ${HELD}, until that segment is fixed or you remove the rule that uses it.`
	};
}

/** #839: the sentence for a condition naming a segment built from rules, split around its name. */
export function ruleBasedCauseParts(seg: { id: number; name: string }): { before: string; name: string; id: number; after: string } {
	return {
		before: 'A rule here names ',
		name: `«${seg.name}»`,
		id: seg.id,
		after: `, a segment built from rules. Inside a segment "is in" and "is not in" read stored members, and a segment built from rules has none, so that rule matches nobody. ${HELD}, until you copy its conditions here or pick a list, a tag or a hand-picked segment.`
	};
}

/** One plain line naming every cause (badge tooltip, Dashboard row). */
export function brokenCauseSummary(c: BrokenCause): string {
	const parts: string[] = [];
	const ruleBased = c.ruleBased ?? [];
	if (ruleBased.length) {
		parts.push(`It names ${orList(ruleBased.map((s) => `«${s.name}»`))}, ${ruleBased.length === 1 ? 'a segment' : 'segments'} built from rules.`);
	}
	if (c.own.length) {
		parts.push(`A rule here uses a deleted ${orList(c.own.map((k) => KIND_WORD[k]))}${c.matchAll ? ', so it matches nobody' : ''}.`);
	}
	if (c.unreadable) parts.push(`A rule here has a value that could not be read${c.matchAll ? ', so it matches nobody' : ''}.`); // #864
	if (c.uncompilable) parts.push(`A condition here is not finished${c.matchAll ? ', so it matches nobody' : ''}.`); // #867
	if (c.via.length) parts.push(`It uses ${orList(c.via.map((s) => `«${s.name}»`))}, which ${c.via.length === 1 ? 'has' : 'have'} a broken rule.`);
	return parts.join(' ');
}
