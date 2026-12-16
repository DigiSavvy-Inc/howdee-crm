// Is an inbound message an automatic reply (out of office, an auto-responder, a bounce notice)
// rather than the person replying? Used by the "Contact replies" start trigger and the Replied
// condition rule (/api/inbound stores the answer on the reply). No imports.

type Header = { Name?: unknown; Value?: unknown };

/** RFC 3834 headers plus the common vendor ones, then the From and Subject patterns. */
export function isAutoReply(headers: unknown, subject: string, fromEmail: string): boolean {
	const list: Header[] = Array.isArray(headers) ? headers : [];
	const get = (name: string): string | null => {
		const hit = list.find((h) => String(h?.Name ?? '').toLowerCase() === name);
		return hit ? String(hit.Value ?? '').trim().toLowerCase() : null;
	};
	const submitted = get('auto-submitted');
	if (submitted !== null && submitted !== 'no') return true;
	if (get('x-autoreply') !== null || get('x-autorespond') !== null || get('x-autoresponder') !== null) return true;
	// Exchange / Outlook out-of-office replies carry this.
	if (get('x-auto-response-suppress') !== null) return true;
	const precedence = get('precedence');
	if (precedence && /^(auto_reply|bulk|junk|list)$/.test(precedence)) return true;
	if (/^(mailer-daemon|postmaster|no-?reply|do-?not-?reply)@/i.test(fromEmail.trim())) return true;
	return /^\s*(auto(matic)?[\s_-]*(reply|response|antwort)|autoreply|out of (the )?office|ooo\b|abwesenheit|absence|undeliverable|delivery status notification)/i.test(
		subject
	);
}
