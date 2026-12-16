// #811: the test recipient allowlist, `MAIL_RECIPIENT_ALLOWLIST` (client- and server-safe; the
// send-side wrapper is src/lib/server/mail/allowlist.ts). Spec: docs/automation-testing.md.
//
// Off only when the variable is unset or the empty string. Any other value is a list of addresses
// and domains separated by commas, semicolons or spaces; a value with no entry left once those
// separators are removed (for example ",,") is a list that allows nobody, never "off".

export type RecipientAllowlist = { emails: Set<string>; domains: Set<string> };

/** Message id prefix of a send the allowlist held back (recorded as sent, never delivered). */
export const HELD_MESSAGE_PREFIX = 'test-held-';

/** app_state key set once the install has recorded a held send (the campaign page's count runs
 *  only then, or while an allowlist is active). */
export const HELD_SENDS_KEY = 'mail_held_for_testing';

/** The timeline line for an automation email the allowlist held back. */
export const HELD_TIMELINE_TEXT = 'Not really sent: outside the test allowlist. Recorded as sent for testing.';

export function isHeldMessageId(id: string | null | undefined): boolean {
	return typeof id === 'string' && id.startsWith(HELD_MESSAGE_PREFIX);
}

/** The list, or null when off. An entry with a local part and an `@` is an address; any other
 *  entry (with or without a leading `@`) is a domain, matched exactly (not its subdomains). */
export function parseRecipientAllowlist(raw: unknown): RecipientAllowlist | null {
	if (raw === undefined || raw === null || raw === '') return null;
	const emails = new Set<string>();
	const domains = new Set<string>();
	// Set to something that isn't text: fail closed (allow nobody).
	if (typeof raw !== 'string') return { emails, domains };
	for (const part of raw.split(/[\s,;]+/)) {
		const v = part.trim().toLowerCase();
		if (!v) continue;
		const at = v.lastIndexOf('@');
		if (at > 0) emails.add(v);
		else {
			const d = v.replace(/^@/, '').replace(/\.$/, '');
			if (d) domains.add(d);
		}
	}
	return { emails, domains };
}

/** The list has at least one entry. */
export function allowlistHasEntries(list: RecipientAllowlist | null): list is RecipientAllowlist {
	return !!list && list.emails.size + list.domains.size > 0;
}

/** Its entries as shown to a tester: addresses, then domains as `@domain`. */
export function allowlistEntries(list: RecipientAllowlist | null): string[] {
	if (!list) return [];
	return [...[...list.emails].sort(), ...[...list.domains].sort().map((d) => `@${d}`)];
}

export function recipientAllowed(list: RecipientAllowlist, address: string): boolean {
	const a = address.trim().toLowerCase();
	if (list.emails.has(a)) return true;
	const at = a.lastIndexOf('@');
	return at > 0 && list.domains.has(a.slice(at + 1));
}

/** What a test send reports when the allowlist held it (never "sent"). */
export const HELD_TEST_SEND_TEXT =
	'Held, not sent: MAIL_RECIPIENT_ALLOWLIST limits email on this install to a test list, and this address is not on it.';

export const ALLOWLIST_BANNER = 'Email is limited to a test list. Other email is held, not sent.';
export const ALLOWLIST_EMPTY_TEXT = 'The test list is set but empty, so all email is held.';
export const ALLOWLIST_UNREADABLE_TEXT = 'Email is limited to a test list, but the app could not read the test list setting, so all email is held.';

/** The allowlist as admins are told about it: off, a list, set but empty, or unreadable (all
 *  three of the last fail closed: other or all email is held). */
export type AllowlistStatus =
	| { state: 'off' }
	| { state: 'list'; entries: string[] }
	| { state: 'empty' }
	| { state: 'unreadable' };

export function allowlistStatus(env: unknown): AllowlistStatus {
	let raw: unknown;
	try {
		raw = (env as Record<string, unknown> | null | undefined)?.MAIL_RECIPIENT_ALLOWLIST;
	} catch {
		return { state: 'unreadable' };
	}
	const list = parseRecipientAllowlist(raw);
	if (!list) return { state: 'off' };
	if (typeof raw !== 'string') return { state: 'unreadable' };
	return allowlistHasEntries(list) ? { state: 'list', entries: allowlistEntries(list) } : { state: 'empty' };
}

/** One line for the banner, the dashboard notice and the Setup row (null when off). */
export function allowlistNotice(s: AllowlistStatus): string | null {
	if (s.state === 'off') return null;
	if (s.state === 'list') return `${ALLOWLIST_BANNER} Delivered only to: ${s.entries.join(', ')} (MAIL_RECIPIENT_ALLOWLIST).`;
	if (s.state === 'empty') return `${ALLOWLIST_EMPTY_TEXT} (MAIL_RECIPIENT_ALLOWLIST)`;
	return `${ALLOWLIST_UNREADABLE_TEXT} (MAIL_RECIPIENT_ALLOWLIST)`;
}
