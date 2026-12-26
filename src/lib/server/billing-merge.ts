// #885: exact billing figures from Zoho Books ({{company.ar_outstanding}} and the rest of the
// billing group, #445) are for people who may see billing (`canSeeBilling`). A preview or a test
// send for anyone else gets those tags blank, and says so. The real send is not changed.

// Pure: callers decide who may see billing (canSeeBilling in ./integrations/zoho.ts).

import { COMPANY_MERGE_KEYS, isBillingMetric } from '$lib/company-metrics';

/** Shown beside a preview / test whose billing tags were left blank. */
export const BILLING_TAGS_BLANKED_NOTE = 'Billing figures are left blank because you can’t see billing.';

/** The `{{company.*}}` keys that print billing figures. */
export const BILLING_MERGE_KEYS: readonly string[] = COMPANY_MERGE_KEYS.filter((k) => isBillingMetric(k));

/** Does this text use a billing merge tag (raw or percent-encoded braces)? */
export function usesBillingTags(...texts: (string | null | undefined)[]): boolean {
	const re = new RegExp(`(?:\\{\\{|%7B%7B)\\s*company\\.(?:${BILLING_MERGE_KEYS.join('|')})\\b`, 'i');
	return texts.some((t) => !!t && re.test(t));
}

/** A copy of `fields` with every billing value blank (null stays null). */
export function blankBillingFields<T extends Record<string, string> | null | undefined>(fields: T): T {
	if (!fields) return fields;
	const out: Record<string, string> = { ...fields };
	for (const k of BILLING_MERGE_KEYS) if (k in out) out[k] = '';
	return out as T;
}
