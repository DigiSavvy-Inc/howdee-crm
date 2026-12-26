// #891: a form submission whose contact was kept unsubscribed says so in the row, as text, not only
// in the badge's hover title (touch screens have no hover). The note comes from the submission's
// stored `detail` ("kept unsubscribed: no consent", joined with "; " to other notes).

const PLAIN: Record<string, string> = {
	'no consent': 'Kept unsubscribed: no consent was given on the form.',
	'was unsubscribed before, no consent': 'Kept unsubscribed: they unsubscribed before and gave no consent.',
	'suppressed in Postmark': 'Kept unsubscribed: the sending provider blocks this address (bounce or spam report).'
};

/** The visible line for a submission's detail, or null when it wasn't kept unsubscribed. */
export function keptUnsubscribedNote(detail: string | null | undefined): string | null {
	for (const part of String(detail ?? '').split(';')) {
		const m = /^\s*kept unsubscribed:\s*(.+?)\s*$/i.exec(part);
		if (m) return PLAIN[m[1].toLowerCase()] ?? `Kept unsubscribed: ${m[1]}.`;
	}
	return null;
}
