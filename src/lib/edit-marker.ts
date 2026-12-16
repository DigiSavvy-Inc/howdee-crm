// #812: the one marker for an instruction to the author inside starter copy (the automation
// templates' emails): `[[EDIT ME: what to write here]]`. It is looked for in the rendered text. An email that still holds one is never
// sent: the automation activation check and the engine refuse such an email step, and the
// campaign pre-send checks block it. Universal: no imports.

export const EDIT_MARKER_TEXT = '[[EDIT ME: …]]';

// Any whitespace (\s includes a non-breaking space) and any letter case.
const MARKER = /\[\s*\[\s*edit\s+me\s*:[^\]]*\]\s*\]/i;

/** HTML → the text a reader sees: tags dropped (so bold or a link inside the marker can't hide
 *  it), entities decoded, whitespace runs kept as single spaces. */
export function htmlText(html: string | null | undefined): string {
	return String(html ?? '')
		.replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ')
		.replace(/<[^>]*>/g, '')
		.replace(/&nbsp;|&#160;|&#xa0;/gi, '\u00a0')
		.replace(/&lt;/gi, '<')
		.replace(/&gt;/gi, '>')
		.replace(/&quot;/gi, '"')
		.replace(/&#39;|&apos;/gi, "'")
		.replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
		.replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
		.replace(/&amp;/gi, '&');
}

/** The first marker in any of the texts, or null. */
export function findEditMarker(...texts: (string | null | undefined)[]): string | null {
	for (const t of texts) {
		const m = MARKER.exec(String(t ?? ''));
		if (m) return m[0].length > 80 ? `${m[0].slice(0, 77)}…]]` : m[0];
	}
	return null;
}

/** The engine's hold reason (`last_error`) for a contact at an email step that still holds one,
 *  and the failure after a day of it. */
export const EDIT_MARKER_HOLD = 'An email still has an EDIT ME note';
export const EDIT_MARKER_FAILED = 'An email still had an EDIT ME note after 24 hours';

/** The refusal for an email that still holds a marker. */
export function editMarkerProblem(found: string): string {
	return `It still has starter text to replace: ${found}. Write your own text there and save the step.`;
}
