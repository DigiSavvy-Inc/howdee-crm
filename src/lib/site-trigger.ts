// #154: site activity in automations — the "Visits a page" trigger (`site_visit`) and the
// `visited` Condition kind. Universal (no server imports) so the automation page shows the
// same labels / matching rules the server applies.

export type PathOp = 'contains' | 'equals' | 'wildcard';

export const PATH_OPS: { op: PathOp; label: string }[] = [
	{ op: 'contains', label: 'path contains' },
	{ op: 'equals', label: 'path equals' },
	{ op: 'wildcard', label: 'path matches (* = anything)' }
];

export const DEFAULT_COOLDOWN_HOURS = 24;
export const MAX_COOLDOWN_HOURS = 24 * 365;
export const PATTERN_MAX = 300;

export function isPathOp(op: string): op is PathOp {
	return PATH_OPS.some((o) => o.op === op);
}

/** #808: a site_visit trigger's "Count only real people", stored as `{ real_people }` in
 *  trigger_config. A trigger stored without it (made before #808) reads as off, so it keeps
 *  counting every visit as it did; new triggers are saved with it (on unless unticked). */
export function siteVisitRealPeople(json: string | null | undefined): boolean {
	if (!json) return false;
	try {
		return JSON.parse(json)?.real_people === true;
	} catch {
		return false;
	}
}

/** #808: "Visits a page" also takes `any` (every page, no path). */
export const SITE_VISIT_PATH_OPS: { op: PathOp | 'any'; label: string }[] = [{ op: 'any', label: 'any page' }, ...PATH_OPS];

// ---- #853: the site is explicit, the pattern is a path ------------------------------------

/** The editor's site select value for "Any tracked site" (stored as NULL `trigger_site_id`). */
export const SITE_ANY_VALUE = 'any';
export const ANY_SITE_LABEL = 'Any tracked site';
export const ANY_SITE_HINT = 'Any tracked site matches a visit on every tracked site.';
export const SITE_CHOICE_REQUIRED = 'Pick the site this trigger watches, or choose Any tracked site.';
export const SITE_PATH_HOST_ERROR = 'Enter the path only, such as /pricing. Pick the site in the site list.';

/**
 * A first path segment ending in one of these is a file name (`index.php/checkout`), not a host.
 * Trade-off: a few entries (pl, py, md, do, zip and similar) are also domain endings, so a
 * pattern such as `shop.pl/pricing` is accepted as a path. The check leans toward accepting a
 * path over refusing a real one.
 */
const FILE_EXTENSIONS = new Set([
	'php', 'php3', 'php4', 'php5', 'phtml', 'html', 'htm', 'xhtml', 'shtml', 'xml', 'json', 'txt', 'csv',
	'aspx', 'asp', 'ashx', 'asmx', 'axd', 'jsp', 'jspx', 'do', 'action', 'cgi', 'pl', 'py', 'rb', 'cfm',
	'pdf', 'rss', 'atom', 'js', 'mjs', 'css', 'md', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico',
	'zip', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'mp3', 'mp4', 'webm', 'woff', 'woff2', 'map'
]);

/**
 * Why a page pattern isn't a path, or null. Only a clear scheme or host is refused: a scheme
 * followed by `//` (`https://…`), `http:` / `https:` / `ftp:` (no real path starts with one), a
 * leading `//`, `www.`, `localhost`, or a dotted host at the start, alone or before a port,
 * `/`, `?` or `#` (`shop.example/pricing`, `example.com`, `example.com:443`). Leading `*` and
 * dots of a wildcard are skipped first, so `*.shop.example/pricing` is a host too. A visit's
 * stored path never holds a host, so such a pattern almost never matches what the owner meant.
 * Everything else is a path, on purpose refusing too little rather than a real path: a pattern
 * starting with `/`, a first segment ending in a file extension (`pricing.html`,
 * `index.php/checkout`, `feed.xml/`), a colon after any other word (`step:2`, `page:3/`), a
 * last label with a digit (`v1.2/docs`, `2026.12/post`), a star then a slash, `*.pdf`.
 */
export function sitePathProblem(pattern: string | null | undefined): string | null {
	const p = String(pattern ?? '').trim();
	if (!p) return null;
	if (p.startsWith('//')) return SITE_PATH_HOST_ERROR;
	const h = p.replace(/^[*.]+/, '');
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(h) || /^(https?|ftp):/i.test(h) || /^www\./i.test(h)) return SITE_PATH_HOST_ERROR;
	if (/^localhost(?::\d+)?(?:[/?#]|$)/i.test(h)) return SITE_PATH_HOST_ERROR;
	const host = /^((?:[a-z0-9-]+\.)+([a-z][a-z0-9-]*[a-z]))(?::\d+)?(?:[/?#]|$)/i.exec(h);
	if (host && !FILE_EXTENSIONS.has(host[2].toLowerCase())) return SITE_PATH_HOST_ERROR;
	return null;
}

/**
 * The site select's starting value: a stored site_visit trigger keeps its choice (NULL = Any
 * tracked site); a new one gets the only tracking site, else nothing, so with two or more sites
 * the person must pick one (or Any tracked site) on purpose.
 */
export function initialSiteChoice(
	stored: { trigger_type: string | null; trigger_site_id: number | null } | null,
	sites: { id: number }[]
): string {
	if (stored?.trigger_type === 'site_visit') return stored.trigger_site_id === null ? SITE_ANY_VALUE : String(stored.trigger_site_id);
	return sites.length === 1 ? String(sites[0].id) : '';
}

/** The posted site select value → site id, null (any tracked site), or 'missing' (nothing picked). */
export function parseSiteChoice(raw: string): number | null | 'missing' {
	const v = raw.trim();
	if (v === SITE_ANY_VALUE) return null;
	if (!v) return 'missing';
	return Number(v);
}

/** `/pricing/` and `/pricing` are the same page for `equals`/`wildcard`; root stays `/`. */
function trimSlash(p: string): string {
	return p.length > 1 ? p.replace(/\/+$/, '') || '/' : p;
}

/**
 * Does a stored pageview path match the trigger pattern? Case-insensitive. `contains` is a
 * substring test; `equals` compares whole paths (trailing slash ignored); `wildcard` is
 * regex-lite — `*` matches any run of characters (including `/`), everything else is literal,
 * anchored at both ends (`/blog/*` matches `/blog/a/b`, not `/blog`).
 */
export function pathMatches(path: string | null, op: string, pattern: string): boolean {
	const p = (path ?? '/').toLowerCase();
	const pat = pattern.trim().toLowerCase();
	if (!pat) return false;
	if (op === 'contains') return p.includes(pat);
	if (op === 'equals') return trimSlash(p) === trimSlash(pat);
	if (op === 'wildcard') {
		const re = trimSlash(pat)
			.split('*')
			.map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
			.join('.*');
		return new RegExp(`^${re}$`).test(trimSlash(p));
	}
	return false;
}

/** "Visits a page whose path contains “/pricing” on example.com (cooldown 24 h)". */
export function siteTriggerLabel(
	op: string | null,
	pattern: string | null,
	siteName: string | null,
	cooldownHours: number | null
): string {
	const verb = op === 'equals' ? 'is' : op === 'wildcard' ? 'matches' : 'contains';
	const site = siteName ? ` on ${siteName}` : ' on any site';
	const cd = cooldownHours ?? DEFAULT_COOLDOWN_HOURS;
	if (op === 'any') return `Visits any page${site} (cooldown ${cd} h)`;
	return `Visits a page whose path ${verb} “${pattern ?? ''}”${site} (cooldown ${cd} h)`;
}

// ---- Condition kind `visited` -------------------------------------------------------------
// gate_name = the path text (contains) or event name (exact); gate_value = `page:<days>` or
// `event:<days>` (0 = ever).

export type VisitedMode = 'page' | 'event';
export type VisitedCondition = { mode: VisitedMode; match: string; days: number };

export function normalizeVisited(mode: string, match: string, days: unknown): VisitedCondition | null {
	if (mode !== 'page' && mode !== 'event') return null;
	const m = match.trim().slice(0, PATTERN_MAX);
	if (!m) return null;
	const n = Math.floor(Number(typeof days === 'string' ? days.trim() || '0' : (days ?? 0)));
	if (!Number.isFinite(n) || n < 0) return null;
	return { mode, match: m, days: Math.min(n, 3650) };
}

export function decodeVisited(gateName: string | null, gateValue: string | null): VisitedCondition | null {
	const [mode, days] = (gateValue ?? '').split(':');
	return normalizeVisited(mode ?? '', gateName ?? '', days ?? '0');
}

/** "Visited a page containing “/pricing” in the last 7 days" / "Did event «booked_call» ever". */
export function visitedLabel(c: VisitedCondition): string {
	const when = c.days > 0 ? ` in the last ${c.days} day${c.days === 1 ? '' : 's'}` : '';
	return c.mode === 'event' ? `Did event «${c.match}»${when}` : `Visited a page containing “${c.match}”${when}`;
}
