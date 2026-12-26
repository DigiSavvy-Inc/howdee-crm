// #886: how far back the records behind a "did not" rule go, in words. Universal (the rule editor
// shows it beside the rule; the server's save check words its refusal the same way).

/** Days of records per form id, the shortest of all forms ("any form", null = no forms), and
 *  site activity. */
export type RuleRetention = { forms: Record<string, number>; anyForm: number | null; site: number };

export function formRetentionNote(days: number): string {
	return `Form submissions only go back ${days} days.`;
}

export function siteRetentionNote(days: number): string {
	return `Site visits and events only go back ${days} days.`;
}

/** The note beside a rule in the editor, or null when the rule reads no deleted-by-age records. */
export function ruleRetentionNote(r: { field: string; op: string; value?: string }, retention: RuleRetention | null | undefined): string | null {
	if (!retention) return null;
	if (r.field === 'form_submitted' && r.op === 'no') {
		const v = (r.value ?? '').trim();
		const days = v ? (retention.forms[v] ?? null) : retention.anyForm;
		return days === null ? null : `${formRetentionNote(days)} Blank means the last ${days} days.`;
	}
	if ((r.field === 'event' || r.field === 'visited') && r.op === 'not') {
		return `${siteRetentionNote(retention.site)} Blank means the last ${retention.site} days.`;
	}
	return null;
}
