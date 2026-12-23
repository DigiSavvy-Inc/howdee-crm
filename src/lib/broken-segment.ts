// #836: why a segment has a Broken rule, in words. Universal (no server imports): the server works
// out the cause (`brokenCause` in $lib/server/rule-health), and the segment page note, the Segments
// page badge tooltip and the Dashboard's Needs attention row all word it here, the same way.

export type DeadKind = 'list' | 'tag' | 'score' | 'stage';

export type BrokenCause = {
	/** Kinds of deleted things this segment's OWN rules use (empty = none). */
	own: DeadKind[];
	/** Segments this one names that have a broken rule (empty = none). */
	via: { id: number; name: string }[];
	/** The segment matches all its conditions (then an own dead rule empties it). */
	matchAll: boolean;
};

const KIND_WORD: Record<DeadKind, string> = { list: 'list', tag: 'tag', score: 'score', stage: 'pipeline stage' };

function orList(words: string[]): string {
	if (words.length <= 1) return words[0] ?? '';
	return `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}`;
}

const HELD = 'Campaigns that send to it or exclude it are held, and automations that use it are paused';

/** The own-rule sentence: "A rule here uses a deleted list, so this segment matches nobody. …". */
export function ownCauseText(c: BrokenCause): string | null {
	if (!c.own.length) return null;
	const what = orList(c.own.map((k) => KIND_WORD[k]));
	const effect = c.matchAll ? 'so this segment matches nobody' : 'so that rule matches nobody';
	return `A rule here uses a deleted ${what}, ${effect}. ${HELD}, until you pick another or remove the rule.`;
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

/** One plain line naming every cause (badge tooltip, Dashboard row). */
export function brokenCauseSummary(c: BrokenCause): string {
	const parts: string[] = [];
	if (c.own.length) {
		parts.push(`A rule here uses a deleted ${orList(c.own.map((k) => KIND_WORD[k]))}${c.matchAll ? ', so it matches nobody' : ''}.`);
	}
	if (c.via.length) parts.push(`It uses ${orList(c.via.map((s) => `«${s.name}»`))}, which ${c.via.length === 1 ? 'has' : 'have'} a broken rule.`);
	return parts.join(' ');
}
