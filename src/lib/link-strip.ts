// #833: `stripAppValues` takes out of a clicked link exactly what this app itself adds to links or
// signs, and nothing else. Universal and pure; never throws. Used for MATCHING and for anything
// STORED: click trigger patterns (on save and on read) and clicks compared with them, the scoring
// rule `url_contains`, the grouping key of link reports and the campaign page, the trigger's
// timeline line, form submission addresses. What is shown is `displayLink` ($lib/link-display),
// which calls this first.
//
// The rule (also in docs/reports.md → "How links are shown"):
// - `dsv` (the site-tracking parameter the send path appends): removed, on every host.
// - `c` on a form link (`/f/<slug>`): removed on the app's own hosts, and on any host when its
//   value has the shape of this app's link token (`<base36>.<base36>.<22 base64url>`).
// - The unsubscribe page (`/unsubscribe`, `/unsubscribe/one-click`): the whole link becomes the
//   label "Unsubscribe page" on the app's own hosts, and on any host when its `t` has the shape of
//   this app's unsubscribe token (`eyJ…` base64url, a dot, a base64url signature). Another site's
//   unsubscribe link is left as it is.
// - The value segment of the app's token routes becomes `[hidden]` on the app's own hosts, and on
//   any host only when it has the exact shape of the token that route takes (from the code that
//   mints it): /confirm/, /invite/, /reset/, /verify/ = 32 random bytes in base64url (43
//   characters); /snapshot/approve/ = `eyJ…` base64url, a dot, a 43-character signature; /t/o/ =
//   a 22-character id, a dot, a 22-character signature; /t/c/ = a 22-character id, a dot, a
//   base64url destination, a dot, a 22-character signature. A word, slug or number there is never
//   touched.
// A link with none of these comes back byte for byte (the app stores clicked links as received).
// `dsv` and `c` with the exact shape of the app's link token are removed from any position, with
// their own separator; with any other value only as the first or the last query part (where the
// app writes them). `&` and `&amp;` both count as separators.
// Anything that isn't an http(s) link comes back unchanged with `kind: 'other'`.

export const UNSUBSCRIBE_PAGE_LABEL = 'Unsubscribe page';
export const HIDDEN_SEGMENT = '[hidden]';

export type StrippedLink =
	| { kind: 'link'; text: string; changed: boolean }
	| { kind: 'unsubscribe'; text: typeof UNSUBSCRIBE_PAGE_LABEL; changed: true }
	| { kind: 'other'; text: string; changed: false };

export type LinkHosts = {
	/** The app's own host names. Absent or empty = every host counts as the app's own. */
	appHosts?: readonly string[] | null;
	/**
	 * No host counts as the app's own: only values with the shape of the app's tokens are taken
	 * out (and `dsv`, and token routes). Deterministic without a host list, so a stored trigger
	 * pattern and a click are always stripped alike.
	 */
	shapeOnly?: boolean;
	/**
	 * Take out an app value only as the first or the last query part, even one with the exact
	 * token shape (the scoring rule: removing a part from the middle would join its neighbours).
	 */
	endsOnly?: boolean;
};

/** The options matching uses: the same on save, on read and for every click. */
export const MATCH_STRIP: LinkHosts = { shapeOnly: true };

const RANDOM_43 = /^[A-Za-z0-9_-]{43}$/;

/**
 * Routes of this app whose next path segment is a per-recipient or signed value, each with the
 * shape of that value (see account-tokens.ts / double-optin.ts `newToken`, snapshot/approve-token.ts,
 * crm-tracking.ts `signOpenToken` / `signClickToken`).
 */
export const TOKEN_ROUTES: readonly { path: readonly string[]; shape: RegExp }[] = [
	{ path: ['confirm'], shape: RANDOM_43 },
	{ path: ['invite'], shape: RANDOM_43 },
	{ path: ['reset'], shape: RANDOM_43 },
	{ path: ['verify'], shape: RANDOM_43 },
	{ path: ['snapshot', 'approve'], shape: /^eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{43}$/ },
	{ path: ['t', 'o'], shape: /^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}$/ },
	{ path: ['t', 'c'], shape: /^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}$/ }
];

/** The shape of the app's link token (`dsv`, a form link's `c`): see track-token.ts. */
const LINK_TOKEN = /^[0-9a-z]{1,13}\.[0-9a-z]{1,13}\.[A-Za-z0-9_-]{22}$/;
/** The shape of the app's unsubscribe token: see token.ts `signUnsub`. */
const UNSUB_TOKEN = /^eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{43}$/;

/** Host names in lower case without a trailing dot. */
export function normalHost(host: string): string {
	return host.trim().toLowerCase().replace(/\.+$/, '');
}

function decoded(text: string): string {
	try {
		return decodeURIComponent(text.replace(/\+/g, ' '));
	} catch {
		return text;
	}
}

function unsubscribePath(segments: string[]): boolean {
	const s = segments.map((x) => x.toLowerCase());
	if (s[s.length - 1] === 'unsubscribe') return true;
	return s.length >= 2 && s[s.length - 2] === 'unsubscribe' && s[s.length - 1] === 'one-click';
}

type QueryPart = { sep: string; part: string };

function splitQuery(query: string): QueryPart[] {
	const out: QueryPart[] = [];
	const re = /&amp;|&/gi;
	let last = 0;
	let sep = '';
	for (const m of query.matchAll(re)) {
		out.push({ sep, part: query.slice(last, m.index) });
		sep = m[0];
		last = m.index! + m[0].length;
	}
	out.push({ sep, part: query.slice(last) });
	return out;
}

function paramName(part: string): string {
	const at = part.indexOf('=');
	return decoded(at >= 0 ? part.slice(0, at) : part).trim().toLowerCase();
}

function paramValue(part: string): string {
	const at = part.indexOf('=');
	return at >= 0 ? decoded(part.slice(at + 1)) : '';
}

/** A link without what this app adds to it or signs. Never throws. */
export function stripAppValues(raw: unknown, opts: LinkHosts = {}): StrippedLink {
	if (typeof raw !== 'string') return { kind: 'other', text: '', changed: false };
	try {
		if (!/^https?:\/\//i.test(raw.trim())) return { kind: 'other', text: raw, changed: false };
		let u: URL;
		try {
			u = new URL(raw.trim().replace(/&amp;/gi, '&'));
		} catch {
			return { kind: 'other', text: raw, changed: false };
		}
		const host = normalHost(u.hostname);
		const hosts = (opts.appHosts ?? []).map(normalHost).filter(Boolean);
		const ours = !opts.shapeOnly && (hosts.length === 0 || hosts.includes(host));
		const segments = u.pathname.split('/').filter((s) => s !== '');

		if (unsubscribePath(segments)) {
			const t = u.searchParams.get('t');
			if (ours || (t != null && UNSUB_TOKEN.test(t))) return { kind: 'unsubscribe', text: UNSUBSCRIBE_PAGE_LABEL, changed: true };
		}

		// Edit the stored text itself, so a link with nothing to take out is returned as it was.
		const hashAt = raw.indexOf('#');
		const queryAt = raw.indexOf('?');
		const q = queryAt >= 0 && (hashAt < 0 || queryAt < hashAt) ? queryAt : -1;
		const baseEnd = q >= 0 ? q : hashAt >= 0 ? hashAt : raw.length;
		let base = raw.slice(0, baseEnd);
		const query = q >= 0 ? raw.slice(q + 1, hashAt >= 0 ? hashAt : raw.length) : null;
		const hash = hashAt >= 0 ? raw.slice(hashAt) : '';
		let changed = false;

		const authority = base.indexOf('://') + 3;
		const pathAt = base.indexOf('/', authority);
		if (pathAt >= 0) {
			const parts = base.slice(pathAt).split('/');
			// parts[0] is '' (the leading slash).
			const names = parts.slice(1).map((p) => decoded(p).toLowerCase());
			for (const route of TOKEN_ROUTES) {
				const i = route.path.length;
				if (
					names.length > i &&
					names[i] !== '' &&
					route.path.every((part, j) => names[j] === part) &&
					parts[i + 1] !== HIDDEN_SEGMENT &&
					(ours || route.shape.test(decoded(parts[i + 1]!)))
				) {
					parts[i + 1] = HIDDEN_SEGMENT;
					changed = true;
				}
			}
			if (changed) base = base.slice(0, pathAt) + parts.join('/');
		}

		let queryOut = query;
		if (query != null) {
			const formLink = segments.length === 2 && segments[0]!.toLowerCase() === 'f';
			const all = splitQuery(query);
			// A value with the exact shape of the app's link token goes from any position (with its own
			// separator, so its neighbours are joined as `?x=1&utm_source=news`). Any other value only
			// as the first or the last part, where the app writes these (dsv is appended last, a form
			// link's c is its first).
			const kept = all.filter(({ part }, i) => {
				const name = paramName(part);
				const shaped = LINK_TOKEN.test(paramValue(part));
				const end = i === 0 || i === all.length - 1;
				if (!end && (opts.endsOnly || !shaped)) return true;
				if (name === 'dsv') return false;
				if (formLink && name === 'c' && (ours || shaped)) return false;
				return true;
			});
			if (kept.length !== all.length) {
				changed = true;
				queryOut = kept.map((k, i) => (i === 0 ? k.part : k.sep + k.part)).join('');
			}
		}
		if (!changed) return { kind: 'link', text: raw, changed: false };
		const text = `${base}${queryOut != null && queryOut !== '' ? `?${queryOut}` : ''}${hash}`;
		return { kind: 'link', text, changed: true };
	} catch {
		return { kind: 'other', text: raw, changed: false };
	}
}

/** `stripAppValues(raw).text`: the form to compare, group on or store. */
export function strippedLinkText(raw: unknown, opts: LinkHosts = {}): string {
	return stripAppValues(raw, opts).text;
}

/** #833: whether a text holds a value with the exact shape of one this app signs or mints. */
export function hasAppToken(text: string): boolean {
	return [
		/(?<![A-Za-z0-9_.-])[0-9a-z]{1,13}\.[0-9a-z]{1,13}\.[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/,
		/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/,
		/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/,
		/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/
	].some((re) => re.test(text.slice(0, 4000)));
}
