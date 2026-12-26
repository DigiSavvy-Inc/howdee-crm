// #891: "Email this group". From a list, segment or tag page (and after "Saved live segment", and
// from Business review findings that link to a segment) it opens Compose with that group chosen as
// the audience, as an unsaved draft. It only opens a page: nothing is saved, scheduled or sent until
// the person does it in Compose. A group Compose can't send to says why instead of leading there.
// Universal: pages and tests read it.

export type EmailGroupInput = {
	id: number;
	kind: string;
	archived?: boolean;
	/** For a segment whose rules use something deleted: the page's reason (else null / undefined). */
	broken?: string | null;
};

export type EmailGroupAction = { href: string; label: string } | { blocked: string };

export const EMAIL_GROUP_LABEL = 'Email this group';
export const EMAIL_GROUP_ARCHIVED = 'Archived groups can’t be emailed. Restore it first.';
export const EMAIL_GROUP_BROKEN = 'Can’t be emailed until its rules are fixed:';

/** Compose's address for a new campaign to `id` (Compose reads `include_id`; a tag gets its note there). */
export function composeForGroupHref(id: number): string {
	return `/compose?include_id=${id}`;
}

/** The button for a group, or the reason there is none. Companies are not emailed from here. */
export function emailGroupAction(g: EmailGroupInput): EmailGroupAction | null {
	if (!Number.isInteger(g.id) || g.id <= 0) return null;
	if (g.kind !== 'list' && g.kind !== 'segment' && g.kind !== 'tag') return null;
	if (g.archived) return { blocked: EMAIL_GROUP_ARCHIVED };
	if (g.broken) return { blocked: `${EMAIL_GROUP_BROKEN} ${g.broken}` };
	return { href: composeForGroupHref(g.id), label: EMAIL_GROUP_LABEL };
}

/** #891: on a Business review step that opens a segment under Needs attention (always broken). */
export const EMAIL_GROUP_NEEDS_FIX = 'This segment can’t be emailed until its rules are fixed: open it to see what to change.';
