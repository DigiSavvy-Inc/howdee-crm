// #892: one plain sentence per group kind, at the top of its page and in its empty state, so a
// newcomer knows what a list, a segment and a tag are for. Words match docs/first-time-use.md.

export const GROUP_KIND_HELP: Record<string, string> = {
	list: 'A list is people you imported or added together, such as a newsletter audience.',
	segment: 'A segment is a group you build, by hand or from rules, to send to or look at.',
	tag: 'A tag is a short label on a contact, such as “customer” or “met at event”.',
	company: 'Contacts are grouped by the company on their record.'
};

/** The sentence for a group kind, or '' for an unknown one. */
export function groupKindHelp(kind: string): string {
	return GROUP_KIND_HELP[kind] ?? '';
}
