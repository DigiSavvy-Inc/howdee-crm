// #884: tags made from what a Luma registrant typed. A registration answer is free text, so it is
// never used as a tag name as it stands (it could match another tag and start that tag's
// automations, the gap #742 closed for the form webhook). It becomes `Luma answer: <answer>`,
// which no other tag path makes, and a tag the app manages itself is refused. Pure: no imports.

export const LUMA_ANSWER_PREFIX = 'Luma answer: ';

/** Tags the app manages itself; never made from a registrant's text (any capitals). */
const PROTECTED_EXACT = ['hygiene:invalid', 'unverified-domain'];
const PROTECTED_PREFIXES = ['excluded: ', 'snapshot:'];

/** True for a tag name a registrant's answer may never become. `extra` = another protected
 *  tag (the snapshot feature's, when it is on). */
export function isProtectedTagName(name: string, extra: string | null = null): boolean {
	const n = name.trim().toLowerCase();
	if (!n) return true;
	if (PROTECTED_EXACT.includes(n) || (extra && n === extra.toLowerCase())) return true;
	return PROTECTED_PREFIXES.some((p) => n.startsWith(p));
}

/** The tag names for a registrant's answers (multi-selects split on commas), at most `max`, each
 *  at most 60 characters with the prefix. Protected names are left out. */
export function lumaAnswerTags(answers: { answer: string }[], max = 10, extra: string | null = null): string[] {
	const out: string[] = [];
	for (const a of answers) {
		for (const piece of String(a.answer ?? '').split(',')) {
			const t = piece.trim();
			if (!t) continue;
			const name = `${LUMA_ANSWER_PREFIX}${t}`.slice(0, 60).trim();
			if (isProtectedTagName(name, extra) || isProtectedTagName(t, extra)) continue;
			if (out.length < max && !out.some((o) => o.toLowerCase() === name.toLowerCase())) out.push(name);
		}
	}
	return out;
}
