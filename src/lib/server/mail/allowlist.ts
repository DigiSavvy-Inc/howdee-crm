// #811: the test recipient allowlist at the one place every send passes. When the install sets
// MAIL_RECIPIENT_ALLOWLIST, every provider adapter's `sendBatch` checks each message before the
// provider is called. A message is delivered only when every recipient is on the list: its To, its
// Bcc, any Cc, and it carries no To, Cc or Bcc header of its own (adapters pass `headers` through,
// so a recipient there could slip past the check: such a message is always held). Any other
// message is HELD: never handed to the provider, but answered as accepted with a message id that
// starts `test-held-`, so the send path records it like a sent email (recipient row accepted,
// `sent_at` stamped) and an automation carries on as if it went out. A held message is never a
// bounce and never suppresses anyone. Unset or empty = nothing changes; a value with no entries
// (only separators) allows nobody. Spec: docs/automation-testing.md.
//
// The adapters have no env parameter, so the list is read from `cloudflare:workers` (the Worker's
// bindings, the same object `platform.env` is built from; inside the internal tick's `withEnv` it is
// that env).
import { env as workerEnv } from 'cloudflare:workers';
import type { MailProvider, OutboundMessage, SendResult } from './provider';
import { HELD_MESSAGE_PREFIX, parseRecipientAllowlist, recipientAllowed, type RecipientAllowlist } from '$lib/recipient-allowlist';

export { parseRecipientAllowlist, recipientAllowed, type RecipientAllowlist };

/** The `message` of a held result. */
export const HELD_RESULT_MESSAGE = 'Held: outside the test allowlist';

/** #887: the provider was called but gave no result for a message: it may have been sent. */
export const NO_RESULT_ERROR = 'No result from the provider';

const RECIPIENT_HEADERS = new Set(['to', 'cc', 'bcc']);

/** Bare, lowercased addresses in a header value: `"Ann" <ann@x.test>, bob@y.test` → both. */
export function addressesIn(value: string | null | undefined): string[] {
	if (!value) return [];
	const out: string[] = [];
	for (const piece of value.split(',')) {
		const angle = /<([^>]*)>/.exec(piece);
		const addr = (angle ? angle[1] : piece).trim().toLowerCase();
		if (addr) out.push(addr);
	}
	return out;
}

/** The message may be delivered: it has a recipient, every To / Cc / Bcc is on the list, and no
 *  header names a recipient of its own. */
export function messageAllowed(list: RecipientAllowlist, m: Pick<OutboundMessage, 'to' | 'bcc' | 'headers'> & { cc?: string }): boolean {
	if ((m.headers ?? []).some((h) => RECIPIENT_HEADERS.has(String(h?.name ?? '').trim().toLowerCase()))) return false;
	const all = [...addressesIn(m.to), ...addressesIn(m.cc), ...addressesIn(m.bcc)];
	return all.length > 0 && all.every((a) => recipientAllowed(list, a));
}

/** The install's list (null = off). A value that can't be read fails closed (allows nobody). */
export function activeRecipientAllowlist(): RecipientAllowlist | null {
	let raw: unknown;
	try {
		raw = (workerEnv as unknown as Record<string, unknown> | undefined)?.MAIL_RECIPIENT_ALLOWLIST;
	} catch {
		return { emails: new Set(), domains: new Set() };
	}
	return parseRecipientAllowlist(raw);
}

/** A held message's result: accepted, with a clearly marked id. */
export function heldResult(): SendResult {
	return { ok: true, messageId: `${HELD_MESSAGE_PREFIX}${crypto.randomUUID()}`, message: HELD_RESULT_MESSAGE };
}

/**
 * Wrap an adapter's `sendBatch`: messages not allowed get a held result and never reach the
 * provider; the rest go in one call, results put back in order. With no list the provider's own
 * `sendBatch` runs unchanged. Every adapter factory returns its provider through this.
 */
export function withRecipientAllowlist(provider: MailProvider): MailProvider {
	const send = provider.sendBatch.bind(provider);
	provider.sendBatch = async (messages: OutboundMessage[]): Promise<SendResult[]> => {
		const list = activeRecipientAllowlist();
		if (!list) return send(messages);
		const results: SendResult[] = new Array(messages.length);
		const allowedIdx: number[] = [];
		messages.forEach((m, i) => {
			if (messageAllowed(list, m)) allowedIdx.push(i);
			else results[i] = heldResult();
		});
		if (allowedIdx.length) {
			const sent = (await send(allowedIdx.map((i) => messages[i]))) ?? [];
			allowedIdx.forEach((idx, j) => {
				results[idx] = sent[j] ?? { ok: false, error: NO_RESULT_ERROR, permanent: false };
			});
		}
		return results;
	};
	return provider;
}
