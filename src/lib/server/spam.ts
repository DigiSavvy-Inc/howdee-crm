// Basic spam/quality checks for inbound signups.

import { isDisposableDomain, type MxStatus } from '$lib/email-hygiene';

export function isDisposable(domain: string): boolean {
	return isDisposableDomain(domain);
}

/**
 * Confirm a domain can plausibly receive email (has MX, or an A / AAAA record as the
 * RFC 5321 fallback) via Cloudflare DNS-over-HTTPS. Fail-open: returns true on
 * any network/parse error so a real signup is never dropped over a flaky lookup.
 */
export async function domainCanReceiveMail(domain: string): Promise<boolean> {
	return (await domainMailStatus(domain)) !== 'none'; // 'unknown' (the lookup failed) -> accept
}

/** DNS questions one domain can take: MX, then A, then AAAA. */
export const MAIL_LOOKUPS_MAX = 3;

/**
 * Tri-state lookup for address hygiene (#306): 'ok' (MX, or an address record as the fallback:
 * A, or AAAA for a domain with only an IPv6 address, #891), 'none' (definitively none of them),
 * 'unknown' (a lookup itself failed). `lookups` = the DNS questions it took, for the caps.
 */
export async function domainMailLookup(domain: string): Promise<{ status: MxStatus; lookups: number }> {
	let lookups = 0;
	try {
		for (const [type, code] of [['MX', 15], ['A', 1], ['AAAA', 28]] as const) {
			lookups++;
			const found = await dohHasType(domain, type, code);
			if (found === null) return { status: 'unknown', lookups };
			if (found) return { status: 'ok', lookups };
		}
		return { status: 'none', lookups };
	} catch {
		return { status: 'unknown', lookups };
	}
}

export async function domainMailStatus(domain: string): Promise<MxStatus> {
	return (await domainMailLookup(domain)).status;
}

async function dohHasType(name: string, type: string, code: number): Promise<boolean | null> {
	const answers = await dohQuery(name, type);
	if (answers === null) return null;
	return answers.some((a) => a.type === code);
}

export type DohAnswer = { name?: string; type: number; data: string };

/**
 * One Cloudflare DNS-over-HTTPS lookup. Returns the Answer records ([] for NXDOMAIN / no
 * records), or null when the lookup itself failed (network, non-2xx, SERVFAIL…). Also used
 * by the domain-auth checks (#304).
 */
export async function dohQuery(name: string, type: string): Promise<DohAnswer[] | null> {
	try {
		const res = await fetch(
			`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`,
			{ headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(5000) }
		);
		if (!res.ok) return null;
		const j = (await res.json()) as { Status?: number; Answer?: DohAnswer[] };
		// 0 = NOERROR, 3 = NXDOMAIN (a definite "nothing there"); anything else is a failed lookup.
		if (typeof j.Status === 'number' && j.Status !== 0 && j.Status !== 3) return null;
		return Array.isArray(j.Answer) ? j.Answer : [];
	} catch {
		return null;
	}
}
