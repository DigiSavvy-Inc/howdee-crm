// #833: with no value this app mints in the link or the pattern, the click trigger's link match
// and the scoring rule "link contains" give exactly what they gave before this branch. The
// reference functions below are copied from main's logic (no link rules at all).
import { describe, it, expect } from 'vitest';
import { clickedLinkMatches, parseEngagementConfig, type LinkOp, type LinkPattern } from '../src/lib/engagement-trigger';
import { urlContains } from '../src/lib/server/scoring/engine';

/** main: src/lib/engagement-trigger.ts `linkMatches`, on the stored pattern and the raw click. */
function mainLinkMatches(url: string, p: { op: LinkOp; value: string }): boolean {
	const u = String(url ?? '').trim().toLowerCase();
	const v = p.value.trim().toLowerCase();
	if (!u || !v) return false;
	if (p.op === 'equals') return u.replace(/\/+$/, '') === v.replace(/\/+$/, '');
	if (p.op === 'starts_with') return u.startsWith(v);
	return u.includes(v);
}

/** main: scoring `ruleMatches` for `url_contains`. */
function mainUrlContains(url: string, value: string): boolean {
	return url.toLowerCase().includes(value.toLowerCase());
}

const CASES: [LinkOp, string, string][] = [
	// Ordinary marketing links.
	['equals', 'https://shop.example/item?id=42', 'https://shop.example/item?id=42'],
	['equals', 'https://shop.example/item?id=42', 'https://shop.example/item?id=43'],
	['equals', 'https://shop.example/item?id=42', 'https://shop.example/item'],
	['equals', 'https://site.example/?page_id=45', 'https://site.example/?page_id=45'],
	['equals', 'https://site.example/?page_id=45', 'https://site.example/?page_id=46'],
	['equals', 'https://site.example/?page_id=45', 'https://site.example/'],
	['equals', 'https://shop.example/p?sku=AB-12', 'https://shop.example/p?sku=AB-12'],
	['equals', 'https://shop.example/p?sku=AB-12', 'https://shop.example/p?sku=AB-13'],
	['equals', 'https://ourco.example/pricing/', 'https://ourco.example/pricing'],
	['equals', 'https://ourco.example/a?utm_source=news', 'https://ourco.example/a?utm_source=news&utm_medium=email'],
	['contains', 'id=42', 'https://shop.example/item?id=42'],
	['contains', 'id=42', 'https://shop.example/item?id=420'],
	['contains', 'id=42', 'https://shop.example/item?id=41'],
	['contains', '/pricing', 'https://ourco.example/pricing?plan=pro'],
	['contains', '/pricing', 'https://ourco.example/about'],
	['contains', 'utm_campaign=spring', 'https://ourco.example/a?utm_source=news&utm_campaign=spring'],
	['contains', '#faq', 'https://ourco.example/a#faq'],
	['contains', '#faq', 'https://ourco.example/a#team'],
	['contains', 'a=1&b=2', 'https://ourco.example/p?a=1&b=2'],
	['contains', 'a=1&b=2', 'https://ourco.example/p?a=1&c=3&b=2'],
	['starts_with', 'https://shop.example/item?id=4', 'https://shop.example/item?id=42'],
	['starts_with', 'https://shop.example/item?id=4', 'https://shop.example/other'],
	['starts_with', 'https://shop.example/', 'https://shop.example/anything?x=1'],
	['starts_with', 'https://shop.example/', 'https://other.example/'],
	['starts_with', 'https://ourco.example/blog', 'https://ourco.example/blog/whats-new-in-v2.0.1'],
	// Third-party token-route look-alikes.
	['equals', 'https://x.example/reset/a', 'https://x.example/reset/b'],
	['equals', 'https://x.example/reset/a', 'https://x.example/reset/a'],
	['equals', 'https://x.example/verify/step-2', 'https://x.example/verify/step-3'],
	['equals', 'https://x.example/t/c/topic-a', 'https://x.example/t/c/topic-b'],
	['equals', 'https://x.example/t/c/topic-a', 'https://x.example/t/c/topic-a'],
	['contains', '/confirm/abc', 'https://x.example/confirm/abc'],
	['contains', '.gif', 'https://x.example/t/o/pixel.gif'],
	['contains', '/invite/', 'https://x.example/invite/team'],
	['equals', 'https://x.example/snapshot/approve/yes', 'https://x.example/snapshot/approve/no'],
	['starts_with', 'https://x.example/reset/', 'https://x.example/reset/password'],
	['contains', 'reset/b', 'https://x.example/reset/b'],
	// Unsubscribe pages of other sites, form-looking paths of other sites.
	['contains', 'unsubscribe', 'https://vendor.example/unsubscribe?list=news'],
	['equals', 'https://vendor.example/unsubscribe?list=news', 'https://vendor.example/unsubscribe?list=news'],
	['equals', 'https://vendor.example/f/x?c=short', 'https://vendor.example/f/x?c=short'],
	['equals', 'https://vendor.example/f/x?c=short', 'https://vendor.example/f/x'],
	// Case, encodings, fragments.
	['equals', 'HTTPS://Shop.Example/Item?id=42', 'https://shop.example/item?id=42'],
	['contains', 'a%20b', 'https://ourco.example/a%20b?q=1'],
	['contains', 'q=1#frag', 'https://ourco.example/a%20b?q=1#frag'],
	['starts_with', 'https://shop.example/item?id=42&amp;color=red', 'https://shop.example/item?id=42&amp;color=red&amp;size=m'],
	['contains', 'color=red', 'https://shop.example/item?id=42&amp;color=red']
];

describe('equivalence with main when no app value is involved', () => {
	it('has enough cases', () => expect(CASES.length).toBeGreaterThanOrEqual(40));

	it.each(CASES)('trigger %s %s vs %s', (op, value, click) => {
		// The pattern as the app stores and reads it.
		const stored = parseEngagementConfig('email_clicked', JSON.stringify({ link: { op, value } })).link as LinkPattern;
		expect(stored).toEqual({ op, value });
		expect(clickedLinkMatches(click, stored)).toBe(mainLinkMatches(click, { op, value }));
	});

	// Degenerate inputs, compared on the pattern as given (an empty pattern can't be saved).
	const DEGENERATE: [LinkOp, string, string][] = [
		['contains', '/pricing', ''],
		['equals', '', 'https://ourco.example/'],
		['contains', '   ', 'https://ourco.example/'],
		['starts_with', '', 'https://ourco.example/'],
		['contains', '/', 'https://ourco.example/a'],
		['equals', '/', '/'],
		['contains', 'mailto', 'mailto:ann@corp.test'],
		['equals', 'tel:+15550100', 'tel:+15550100'],
		['contains', 'x', 'not a link'],
		['starts_with', 'ftp://files.example', 'ftp://files.example/a']
	];
	it.each(DEGENERATE)('degenerate %s %j vs %j', (op, value, click) => {
		expect(clickedLinkMatches(click, { op, value })).toBe(mainLinkMatches(click, { op, value }));
		expect(urlContains(click, value)).toBe(mainUrlContains(click, value));
	});

	it.each(CASES)('scoring contains (%s) %s in %s', (_op, value, click) => {
		expect(urlContains(click, value)).toBe(mainUrlContains(click, value));
	});
});
