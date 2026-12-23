// #833: `displayLink` turns a stored clicked link into the form that may be SHOWN or returned:
// `stripAppValues` ($lib/link-strip: exactly what this app adds or signs) first, then masking by
// shape for output. Universal and pure; never throws. Use it only at output: matching, grouping
// and anything stored use `stripAppValues`.
//
// The rule (also in docs/reports.md → "How links are shown"):
// 1. Longer than 4,000 characters, not an http(s) URL, or unreadable: the fixed label "Link"
//    (none of its text). A user name or password in the URL is dropped.
// 2. `stripAppValues`: the app's own values; its unsubscribe page becomes "Unsubscribe page".
// 3. Path: a matrix part (`;jsessionid=…`) is dropped; a segment that looks like a value
//    (`looksLikeValue`) is shown as `[hidden]`.
// 4. Query parts, in their order:
//    - dropped when the name looks like a value, or names a person or a secret: email, e, uid,
//      contact_id, subscriber_id, user_id, member_id, customer_id, recipient_id, lead_id, mc_eid,
//      and any name containing token, sig, auth, key, secret, session, pass or hash;
//    - utm_source, utm_medium, utm_campaign, utm_term, utm_content, ref: kept when the value is at
//      most 100 characters and doesn't look like a value;
//    - any other part (a bare part without `=` included): kept when the value is at most 32
//      characters of letters, digits, space and `. _ ~ + -` and doesn't look like a value.
//      So id=42, page_id=45 and product_id=7 are kept.
// 5. The fragment is dropped when it holds `=` or `&`, or looks like a value.
//
// `looksLikeValue` (decoded text, read token by token so it stays linear): contains `@`; a UUID
// (8-4-4-4-12 hex); 16 or more hex characters in a row; 16 or more digits in a row; a run of 16
// or more letters, digits, `-` and `_` with an upper-case letter, a lower-case letter and a digit;
// a run of 20 or more with both cases; an unbroken part (no `-`, `_`) of 16 or more letters and
// digits with a digit; or two or more dot-separated parts, 16 or more characters in all, with a
// part of 8 or more characters mixing letters and digits or both cases, unless the last part is a
// file extension (1 to 5 letters).
//
// `changed` is true when anything was taken out, so a surface can choose not to link it. Links
// people build themselves with merge tags go through the same rule.

import { HIDDEN_SEGMENT, stripAppValues, UNSUBSCRIBE_PAGE_LABEL, type LinkHosts } from '$lib/link-strip';

export { HIDDEN_SEGMENT, UNSUBSCRIBE_PAGE_LABEL };
export const UNREADABLE_LINK_LABEL = 'Link';
export const MAX_LINK_LENGTH = 4000;

export type DisplayLink =
	| { kind: 'link'; text: string; changed: boolean }
	| { kind: 'unsubscribe'; text: typeof UNSUBSCRIBE_PAGE_LABEL; changed: true }
	| { kind: 'unreadable'; text: typeof UNREADABLE_LINK_LABEL; changed: true };

export type DisplayLinkOptions = LinkHosts;

export const KEPT_PARAMS: readonly string[] = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'ref'];
const PERSON_PARAMS = new Set([
	'email',
	'e',
	'uid',
	'contact_id',
	'subscriber_id',
	'user_id',
	'member_id',
	'customer_id',
	'recipient_id',
	'lead_id',
	'mc_eid'
]);
const SECRET_NAME_PARTS = /token|sig|auth|key|secret|session|pass|hash|email/;
const SHORT_PLAIN = /^[A-Za-z0-9 ._~+-]{0,32}$/;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const FILE_EXTENSION = /^[A-Za-z]{1,5}$/;

/** Percent-decoding, at most twice (a value encoded twice is read as written). */
function decoded(text: string): string {
	let out = text.replace(/\+/g, ' ');
	for (let i = 0; i < 2 && out.includes('%'); i++) {
		try {
			out = decodeURIComponent(out);
		} catch {
			break;
		}
	}
	return out;
}

function mixed(part: string): boolean {
	const letters = /[A-Za-z]/.test(part);
	const digits = /\d/.test(part);
	return (letters && digits) || (/[A-Z]/.test(part) && /[a-z]/.test(part));
}

/** Whether a value (a parameter value or name, a path segment, a fragment) looks like a personal or signed value. */
export function looksLikeValue(raw: string): boolean {
	const v = decoded(raw).slice(0, MAX_LINK_LENGTH);
	if (v.includes('@')) return true;
	if (UUID.test(v)) return true;
	// Tokens of base64url characters; every check below is a single pass over one token.
	for (const run of v.split(/[^A-Za-z0-9_-]+/)) {
		if (run.length < 16) continue;
		if (/[0-9a-fA-F]{16}/.test(run) || /\d{16}/.test(run)) return true;
		const upper = /[A-Z]/.test(run);
		const lower = /[a-z]/.test(run);
		if (upper && lower && /\d/.test(run)) return true;
		if (run.length >= 20 && upper && lower) return true;
		if (run.split(/[-_]/).some((part) => part.length >= 16 && /\d/.test(part))) return true;
	}
	for (const chunk of v.split(/[^A-Za-z0-9_.-]+/)) {
		if (chunk.length < 16 || !chunk.includes('.')) continue;
		const parts = chunk.split('.');
		if (parts.length < 2 || parts.some((p) => p === '')) continue;
		if (FILE_EXTENSION.test(parts[parts.length - 1]!)) continue;
		// A version number (`…-v2.0.1`, `2.10.4`): every part after the first is digits.
		if (parts.slice(1).every((p) => /^\d+$/.test(p))) continue;
		if (parts.some((p) => p.length >= 8 && mixed(p))) return true;
	}
	return false;
}

function dropName(name: string): boolean {
	// The name decoded (twice at most); a name hiding `=` is read up to it.
	const n = decoded(name).toLowerCase().split('=')[0]!;
	if (n !== name.toLowerCase() && (PERSON_PARAMS.has(n) || SECRET_NAME_PARTS.test(n))) return true;
	return PERSON_PARAMS.has(n) || SECRET_NAME_PARTS.test(n) || looksLikeValue(name);
}

function keepPart(name: string, value: string): boolean {
	const v = decoded(value);
	if (KEPT_PARAMS.includes(name.toLowerCase())) return v.length <= 100 && !looksLikeValue(value);
	return SHORT_PLAIN.test(v) && !looksLikeValue(value);
}

/** The shown form of a stored clicked link. Never throws. */
export function displayLink(raw: unknown, opts: DisplayLinkOptions = {}): DisplayLink {
	const unreadable: DisplayLink = { kind: 'unreadable', text: UNREADABLE_LINK_LABEL, changed: true };
	try {
		if (typeof raw !== 'string' || raw.length > MAX_LINK_LENGTH) return unreadable;
		const stripped = stripAppValues(raw, opts);
		if (stripped.kind === 'unsubscribe') return { kind: 'unsubscribe', text: UNSUBSCRIBE_PAGE_LABEL, changed: true };
		if (stripped.kind === 'other') return unreadable;
		let changed = stripped.changed;
		let u: URL;
		try {
			u = new URL(stripped.text.trim().replace(/&amp;/gi, '&'));
		} catch {
			return unreadable;
		}
		if (u.protocol !== 'http:' && u.protocol !== 'https:') return unreadable;
		if (u.username || u.password) changed = true;

		const segments = u.pathname.split('/').filter((s) => s !== '');
		const shown = segments.map((segment) => {
			let s = segment;
			const matrix = s.indexOf(';');
			if (matrix >= 0) {
				s = s.slice(0, matrix);
				changed = true;
			}
			if (s !== HIDDEN_SEGMENT && looksLikeValue(s)) {
				changed = true;
				return HIDDEN_SEGMENT;
			}
			return s;
		});
		const trailing = segments.length > 0 && u.pathname.endsWith('/') ? '/' : '';
		const path = `/${shown.join('/')}${trailing}`;

		const kept: string[] = [];
		for (const part of u.search.replace(/^\?/, '').split('&')) {
			if (!part) continue;
			const at = part.indexOf('=');
			const name = decoded(at >= 0 ? part.slice(0, at) : part);
			const value = at >= 0 ? part.slice(at + 1) : part;
			if (dropName(name) || !keepPart(at >= 0 ? name : '', value)) {
				changed = true;
				continue;
			}
			kept.push(part);
		}
		let hash = u.hash;
		if (hash && (/[=&]/.test(hash) || looksLikeValue(hash.slice(1)))) {
			hash = '';
			changed = true;
		}
		const text = `${u.protocol}//${u.host}${path}${kept.length ? `?${kept.join('&')}` : ''}${hash}`;
		return { kind: 'link', text, changed };
	} catch {
		return unreadable;
	}
}

/** `displayLink(raw).text`: the string to show. */
export function displayLinkText(raw: unknown, opts: DisplayLinkOptions = {}): string {
	return displayLink(raw, opts).text;
}

/** The URL a surface may hyperlink: the shown link when nothing was taken out of it, else null. */
export function displayLinkHref(raw: unknown, opts: DisplayLinkOptions = {}): string | null {
	const shown = displayLink(raw, opts);
	return shown.kind === 'link' && !shown.changed ? shown.text : null;
}

/** What kind of thing a shown link is, for an API consumer: a URL, the unsubscribe label, or hidden. */
export function displayLinkKind(shown: DisplayLink): 'url' | 'unsubscribe' | 'hidden' {
	return shown.kind === 'link' ? 'url' : shown.kind === 'unsubscribe' ? 'unsubscribe' : 'hidden';
}

/**
 * Loose runs with the shape of a value this app signs (outside a recognised link too). Every
 * pattern starts at a boundary (a lookbehind), so each is tried once per run: linear on any input.
 */
const APP_VALUE_RUNS = [
	/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g,
	/(?<![A-Za-z0-9_.-])[0-9a-z]{1,13}\.[0-9a-z]{1,13}\.[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/g,
	/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/g,
	/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g
];

/** A link in text: starts at a boundary, runs to the first space or quote. */
const TEXT_LINK = /(?<![A-Za-z0-9])https?:\/\/[^\s"“”<>]+/gi;

/** The most text `displayLinksInText` reads; the rest is replaced by {@link TEXT_CUT_MARKER}. */
export const TEXT_MAX = 50_000;
export const TEXT_CUT_MARKER = '[text cut]';

/**
 * Every http(s) URL inside a piece of text replaced by its shown form (stored notes, replies),
 * however long (over the link cap it is the label "Link"); then any loose run with the shape of a
 * value this app signs is shown as `[hidden]` (so a link wrapped onto the next line, whose value
 * part sits on its own line, is masked there too). Only the characters of a link or of such a run
 * change: every other character, line breaks included, comes back as it was. Lines are never
 * joined. At most {@link TEXT_MAX} characters are read; anything past them is replaced by
 * {@link TEXT_CUT_MARKER}, never returned as it was.
 */
export function displayLinksInText(text: string | null, opts: DisplayLinkOptions = {}): string | null {
	if (text == null) return text;
	const cut = text.length > TEXT_MAX;
	let out = (cut ? text.slice(0, TEXT_MAX) : text).replace(TEXT_LINK, (url) => displayLinkText(url, opts));
	for (const re of APP_VALUE_RUNS) out = out.replace(re, HIDDEN_SEGMENT);
	return cut ? `${out} ${TEXT_CUT_MARKER}` : out;
}

/**
 * #833: an excerpt of at most `max` characters with its links shown through `displayLink`: only a
 * bounded window is read (`max` plus the longest link, cut back to a space so no link is split
 * there), cleaned whole, then cut. For previews and excerpts of long text. Text with no space in
 * the window is cut by {@link excerptWithoutSpaces}.
 */
export function excerptLinksShown(text: string | null | undefined, max: number, opts: DisplayLinkOptions = {}): string | null {
	if (text == null) return null;
	let window = text.slice(0, max + MAX_LINK_LENGTH);
	if (text.length > window.length) {
		// The window ends inside a run of text that goes on: drop that unfinished run (a link or a
		// value cut there would be cleaned in truncated form).
		const space = Math.max(window.lastIndexOf(' '), window.lastIndexOf('\n'), window.lastIndexOf('\t'), window.lastIndexOf('\r'));
		if (space < 0) return excerptWithoutSpaces(window, max, opts);
		window = window.slice(0, space);
	}
	return (displayLinksInText(window, opts) ?? '').slice(0, max);
}

/** Characters a hidden value can be made of (see APP_VALUE_RUNS). */
const VALUE_TAIL = /[A-Za-z0-9_.-]+$/;

/**
 * #833: the excerpt of a window that has no space to cut back to (the text goes on past it). The
 * window is cleaned first and the cleaned text is cut, with what may be unfinished left out: a
 * link that runs to the window's end is dropped (one that starts the window is longer than the
 * link cap and is shown as the label), else the last run of value characters is dropped. When
 * that run is the whole cleaned text, the excerpt is empty: it may be part of a value, and an
 * empty preview is better than showing any of one.
 */
function excerptWithoutSpaces(window: string, max: number, opts: DisplayLinkOptions): string {
	let linkAtEnd = -1;
	for (const m of window.matchAll(TEXT_LINK)) if ((m.index ?? 0) + m[0].length === window.length) linkAtEnd = m.index ?? 0;
	if (linkAtEnd > 0) return (displayLinksInText(window.slice(0, linkAtEnd), opts) ?? '').slice(0, max);
	let shown = displayLinksInText(window, opts) ?? '';
	if (linkAtEnd < 0) {
		const run = VALUE_TAIL.exec(shown);
		if (run) shown = shown.slice(0, run.index);
	}
	return shown.slice(0, max);
}
