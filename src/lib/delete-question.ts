// #905: the question a delete asks before it is posted. Universal (the pages build it at the click,
// through $lib/confirmed); each names what is deleted and what stops working. Spec:
// docs/first-time-use.md → Deleting asks first.

/** What uses a template: drafts and scheduled campaigns that started from it, the newsletter archive. */
export type TemplateUse = { drafts: number; scheduled: number; archive: boolean; /** #907: a raw HTML template: it is the whole email. */ html?: boolean };

const quoted = (name: string, fallback: string) => `“${name.trim() || fallback}”`;

export function templateDeleteQuestion(name: string, use?: TemplateUse | null): string {
	const lines = [`Delete the template ${quoted(name, 'Untitled')}? This can't be undone.`];
	// A draft's design is put together when it is sent, so without the template it goes out plain; a
	// scheduled campaign's email was put together, design included, when it was scheduled.
	const d = use?.drafts ?? 0;
	if (d > 0 && use?.html) lines.push(`${d} ${d === 1 ? 'draft uses it. It is' : 'drafts use it. They are'} left without ${d === 1 ? 'its' : 'their'} content: this template is the whole email.`);
	else if (d > 0) lines.push(`${d} ${d === 1 ? 'draft uses it. It keeps its text but loses' : 'drafts use it. They keep their text but lose'} this design.`);
	const s = use?.scheduled ?? 0;
	if (s > 0) {
		lines.push(
			`${s} scheduled ${s === 1 ? 'campaign uses it. It still goes out with this design, unless you take it' : 'campaigns use it. They still go out with this design, unless you take them'} back to draft.${use?.html ? ' A campaign taken back to draft has no content left.' : ''}`
		);
	}
	if (use?.archive) lines.push('The newsletter archive uses it: it goes back to the built-in design.');
	return lines.join('\n\n');
}

export function pageDeleteQuestion(title: string, slug: string, published: boolean): string {
	const lines = [`Delete the page ${quoted(title, 'Untitled')}? This can't be undone.`];
	if (published) {
		lines.push(`It is published: its address /p/${slug} stops working. Any link to it, in an email already sent or on a website, will show a not found page.`);
	}
	return lines.join('\n\n');
}

/** `active` = the contacts in it now (they leave it). */
export function automationDeleteQuestion(name: string, active = 0): string {
	const lines = [`Delete the automation ${quoted(name, 'Untitled')}? Its steps and enrollment history go with it. This can't be undone.`];
	if (active > 0) lines.push(`${active.toLocaleString('en-US')} ${active === 1 ? 'contact is in it now and leaves it' : 'contacts are in it now and leave it'}.`);
	return lines.join('\n\n');
}

/** Revoking a webhook key: its address stops answering, for good. */
export function webhookRevokeQuestion(label: string): string {
	return `Revoke the webhook ${quoted(label, 'Unnamed')}? Forms and tools that post to its address stop working. This can't be undone.`;
}

/** A revoked Data API or webhook key: already stopped working; deleting removes it from the list. */
export function revokedKeyDeleteQuestion(label: string): string {
	return `Delete the revoked key ${quoted(label, 'Unnamed')} for good? It already stopped working when it was revoked. This can't be undone.`;
}

export function pipelineRemoveQuestion(name: string): string {
	return `Remove ${name.trim() || 'this contact'} from the pipeline? The card's value, note and next step are removed. The history is kept.`;
}

/** A secret saved in the app (never shown again): `after` = what the app does without it. */
export function storedSecretQuestion(what: string, after: string): string {
	return `Remove the ${what} saved in the app? It can't be shown again, so you would have to paste it again. ${after}`;
}

export function contactFieldRemoveQuestion(label: string): string {
	return `Remove ${quoted(label, 'this field')} from this contact? Its value is deleted. This can't be undone.`;
}
