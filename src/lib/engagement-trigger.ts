// #412: the "Opens an email" / "Clicks a link in an email" triggers. Universal (no server
// imports): the config shape stored in `automations.trigger_config`, its validation, link
// matching and the one-line summary. Firing lives in `src/lib/server/engagement-trigger.ts`.
//
// The config:
//   email            'any' | { campaign_id } | { step_id }  (a spec may name one of its own
//                    email steps as { step_ref } — resolved to step_id when stored)
//   list_id          null | a list / segment / tag id: the contact must be in it when they
//                    open / click (segments resolve through their rules)
//   link             'any' | { op, value }  (clicks only)
//   exclude          up to 10 of { campaign_id } | { step_id } | { step_ref } | { link }  —
//                    how "any email but not X" stacks (link entries: clicks only)
//   ignore_proxy_opens  skip Apple Mail / prefetch auto-opens (opens only; default on)
//   once_per_email      fire at most once per email per contact (default on)
//   real_people         #808 "Count only real people" (default on; a click trigger stored
//                       without the key, from before #808, reads as off): opens = ignore_proxy_opens
//                       (kept in step with it); clicks wait out the settle time and skip a
//                       click later judged a security scanner's (docs/automation-triggers.md)

import { hasAppToken, MATCH_STRIP, stripAppValues, UNSUBSCRIBE_PAGE_LABEL } from '$lib/link-strip';

export const ENGAGEMENT_TRIGGER_KINDS = ['email_opened', 'email_clicked'] as const;
export type EngagementTriggerKind = (typeof ENGAGEMENT_TRIGGER_KINDS)[number];

export function isEngagementKind(type: unknown): type is EngagementTriggerKind {
	return type === 'email_opened' || type === 'email_clicked';
}

export const LINK_OPS = [
	{ op: 'contains', label: 'contains', verb: 'containing' },
	{ op: 'equals', label: 'equals', verb: 'exactly' },
	{ op: 'starts_with', label: 'starts with', verb: 'starting with' }
] as const;
export type LinkOp = (typeof LINK_OPS)[number]['op'];
/**
 * `review` (#833): a pattern stored before that, once this app's values are taken out of it, is
 * only a site's address. It never matches (the trigger enrolls nobody) until the owner sets it
 * again; activation reports it.
 */
export type LinkPattern = { op: LinkOp; value: string; review?: true };

export type EmailRef = 'any' | { campaign_id: number } | { step_id: number } | { step_ref: string };
export type ExcludeEntry = { campaign_id: number } | { step_id: number } | { step_ref: string } | { link: LinkPattern };

export type EngagementTriggerConfig = {
	email: EmailRef;
	list_id: number | null;
	link: 'any' | LinkPattern;
	exclude: ExcludeEntry[];
	ignore_proxy_opens: boolean;
	once_per_email: boolean;
	real_people: boolean;
};

export const MAX_TRIGGER_EXCLUDES = 10;
export const LINK_VALUE_MAX = 500;

export function defaultEngagementConfig(): EngagementTriggerConfig {
	return { email: 'any', list_id: null, link: 'any', exclude: [], ignore_proxy_opens: true, once_per_email: true, real_people: true };
}

function positiveInt(v: unknown): number | null {
	const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
	return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null;
}

function emailRef(raw: unknown, allowRefs: boolean): EmailRef | { campaign_id: number } | { step_id: number } | null {
	if (raw === 'any' || raw === undefined || raw === null) return 'any';
	if (!raw || typeof raw !== 'object') return null;
	const o = raw as Record<string, unknown>;
	if (o.campaign_id !== undefined) {
		const id = positiveInt(o.campaign_id);
		return id ? { campaign_id: id } : null;
	}
	if (o.step_id !== undefined) {
		const id = positiveInt(o.step_id);
		return id ? { step_id: id } : null;
	}
	if (allowRefs && typeof o.step_ref === 'string' && o.step_ref.trim()) return { step_ref: o.step_ref.trim() };
	return null;
}

/** #833: why a link pattern can't be saved: without the app's values it is only a site's address. */
export const BARE_ORIGIN_PATTERN_ERROR =
	'Without the value that belongs to one recipient, this link is only the site’s address and would match every click on it. Enter the page you mean.';

/** #833: a link that is only a site's address (scheme optional), or nothing. */
function bareOrigin(text: string): boolean {
	const t = text.trim();
	if (!t) return true;
	try {
		const u = new URL(/^https?:\/\//i.test(t) ? t : `https://${t}`);
		return (u.pathname === '/' || u.pathname === '') && !u.search && !u.hash;
	} catch {
		return false;
	}
}

/** #833: the same refusal when what was taken out doesn't have the shape of a recipient's value. */
export const PLAIN_BARE_ORIGIN_ERROR =
	'Without its tracking value, this link is only the site’s address and would match every click on it. Enter the page you mean.';

/** #833: why a pattern on the unsubscribe page can't be saved. */
export const UNSUBSCRIBE_PATTERN_ERROR = 'An unsubscribe link never starts this trigger. Enter the page you mean.';

/** #833: the problem activation reports for a stored pattern that needs review. */
export const PATTERN_REVIEW_PROBLEM =
	'A link condition was stored with a value that belongs to one recipient and, without it, is only a site’s address. Set the link again before this trigger enrolls anyone.';

/** #833: the note the trigger editor shows for a link condition held for review (its field starts empty). */
export const PATTERN_HELD_NOTE =
	'This link needs to be set again. It was saved with a value that belongs to one recipient, and without it the link is just the site’s home address.';

/** #833: the note the trigger editor shows when the app's values were taken out of a typed link. */
export const PATTERN_STRIPPED_NOTE =
	'This link carried a value that belongs to one recipient. The trigger now matches everyone who clicks the link.';

/**
 * `stored` = a config read back from the database: a pattern that strips to a bare origin is kept
 * marked `review` instead of being refused (refusing would read as "any link").
 */
function linkPattern(raw: unknown, stored = false): LinkPattern | string {
	if (!raw || typeof raw !== 'object') return 'A link condition needs an operator and a value.';
	const o = raw as Record<string, unknown>;
	const op = String(o.op ?? '');
	if (!LINK_OPS.some((l) => l.op === op)) return `Link operator must be one of ${LINK_OPS.map((l) => l.op).join(', ')}.`;
	const value = typeof o.value === 'string' ? o.value.trim() : '';
	if (!value) return 'Type the link (or part of it) to match.';
	if (value.length > LINK_VALUE_MAX) return `A link pattern can be at most ${LINK_VALUE_MAX} characters.`;
	const stripped = patternValue(value);
	// An unsubscribe link never fires this trigger (those clicks are not clicks), so a pattern on it
	// can only be a mistake.
	if (stripped.trim().toLowerCase() === UNSUBSCRIBE_PAGE_LABEL.toLowerCase()) {
		if (!stored) return UNSUBSCRIBE_PATTERN_ERROR;
		return { op: op as LinkOp, value: stripped, review: true };
	}
	if (o.review === true || (stripped !== value && bareOrigin(stripped))) {
		if (!stored) return o.review === true || hasAppToken(value) ? BARE_ORIGIN_PATTERN_ERROR : PLAIN_BARE_ORIGIN_ERROR;
		return { op: op as LinkOp, value: stripped, review: true };
	}
	return { op: op as LinkOp, value: stripped };
}

/**
 * #833: a pattern that is a whole link loses exactly the values this app adds to links or signs
 * (`stripAppValues` in its host-free mode, the same for every click): stored that way, and a
 * config stored before is read that way. A pattern and a click carrying no app-minted value are
 * compared exactly as before (both come back unchanged); the one change is that a link copied
 * from one person's click matches everyone who clicked that link.
 */
export function patternValue(value: string): string {
	if (/^https?:\/\//i.test(value)) return stripAppValues(value, MATCH_STRIP).text;
	// A link typed without its scheme (`site.example/a?dsv=…`): the same rule, read as https.
	if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/|\?|#|$)/i.test(value)) {
		const out = stripAppValues(`https://${value}`, MATCH_STRIP);
		if (out.kind === 'unsubscribe') return out.text;
		if (out.kind === 'link' && out.changed && out.text.startsWith('https://')) return out.text.slice('https://'.length);
	}
	return value;
}

/** #833: whether any link condition of a click trigger needs review (the trigger then enrolls nobody). */
export function linkNeedsReview(cfg: EngagementTriggerConfig): boolean {
	return (cfg.link !== 'any' && !!cfg.link.review) || cfg.exclude.some((x) => 'link' in x && !!x.link.review);
}

/**
 * #833: does a clicked link match a trigger's link pattern? Both sides lose exactly the values
 * this app adds or signs (`stripAppValues`), so every person who clicked the same link matches,
 * and nothing else is widened. A pattern that needs review never matches.
 */
export function clickedLinkMatches(url: string | null | undefined, p: LinkPattern): boolean {
	if (url == null || url === '' || p.review) return false;
	return linkMatches(stripAppValues(url, MATCH_STRIP).text, { op: p.op, value: patternValue(p.value) });
}

/**
 * Untrusted input → a clean config, or the first problem. Shape only — that a campaign /
 * step / list exists is checked by the write layer. `allowRefs` (whole-flow specs) lets an
 * `email` / `exclude` entry name one of the spec's own steps by `step_ref`.
 */
export function normalizeEngagementConfig(
	kind: EngagementTriggerKind,
	raw: Record<string, unknown> | null | undefined,
	opts: { allowRefs?: boolean; stored?: boolean } = {}
): { ok: true; config: EngagementTriggerConfig } | { ok: false; error: string } {
	const src = raw && typeof raw === 'object' ? raw : {};
	const stored = !!opts.stored;
	const cfg = defaultEngagementConfig();
	const allowRefs = !!opts.allowRefs;

	const email = emailRef(src.email, allowRefs);
	if (!email) return { ok: false, error: 'Choose “any email”, a campaign or an email step for the trigger.' };
	cfg.email = email;

	if (src.list_id !== undefined && src.list_id !== null && src.list_id !== '') {
		const id = positiveInt(src.list_id);
		if (!id) return { ok: false, error: 'That list is not valid.' };
		cfg.list_id = id;
	}

	if (src.link !== undefined && src.link !== null && src.link !== 'any') {
		if (kind !== 'email_clicked') return { ok: false, error: 'A link only applies to the “clicks a link” trigger.' };
		const p = linkPattern(src.link, stored);
		if (typeof p === 'string') return { ok: false, error: p };
		cfg.link = p;
	}

	if (src.exclude !== undefined && src.exclude !== null) {
		if (!Array.isArray(src.exclude)) return { ok: false, error: 'Exclusions must be a list.' };
		if (src.exclude.length > MAX_TRIGGER_EXCLUDES) return { ok: false, error: `At most ${MAX_TRIGGER_EXCLUDES} trigger conditions.` };
		for (const [i, e] of src.exclude.entries()) {
			const n = i + 1;
			if (e && typeof e === 'object' && 'link' in e) {
				if (kind !== 'email_clicked') return { ok: false, error: `Condition ${n}: a link only applies to the “clicks a link” trigger.` };
				const p = linkPattern((e as { link: unknown }).link, stored);
				if (typeof p === 'string') return { ok: false, error: `Condition ${n}: ${p}` };
				cfg.exclude.push({ link: p });
				continue;
			}
			const ref = emailRef(e, allowRefs);
			if (!ref || ref === 'any') return { ok: false, error: `Condition ${n}: choose a campaign or an email step.` };
			cfg.exclude.push(ref);
		}
	}

	if (src.ignore_proxy_opens !== undefined) cfg.ignore_proxy_opens = src.ignore_proxy_opens !== false && src.ignore_proxy_opens !== 'false' && src.ignore_proxy_opens !== 0;
	if (src.once_per_email !== undefined) cfg.once_per_email = src.once_per_email !== false && src.once_per_email !== 'false' && src.once_per_email !== 0;
	// #808: one option for opens, clicks and visits. On opens it is the auto-open switch.
	if (src.real_people !== undefined) {
		cfg.real_people = src.real_people !== false && src.real_people !== 'false' && src.real_people !== 0;
		if (kind === 'email_opened') cfg.ignore_proxy_opens = cfg.real_people;
	}
	if (kind === 'email_opened') cfg.real_people = cfg.ignore_proxy_opens;
	return { ok: true, config: cfg };
}

/** `automations.trigger_config` → config (defaults for junk / NULL). */
export function parseEngagementConfig(
	kind: EngagementTriggerKind,
	json: string | null | undefined,
	opts: { allowRefs?: boolean } = {}
): EngagementTriggerConfig {
	// #808: a click trigger stored before #808 has no `real_people` key and keeps firing at once
	// (off); new ones are saved with it (on unless unticked). A new trigger in the editor starts
	// from defaultEngagementConfig() (on).
	const stored = (c: EngagementTriggerConfig, raw: unknown): EngagementTriggerConfig =>
		kind === 'email_clicked' && !(raw && typeof raw === 'object' && 'real_people' in raw) ? { ...c, real_people: false } : c;
	if (!json) return stored(defaultEngagementConfig(), null);
	try {
		const raw = JSON.parse(json);
		const r = normalizeEngagementConfig(kind, raw, { ...opts, stored: true });
		return stored(r.ok ? r.config : defaultEngagementConfig(), r.ok ? raw : null);
	} catch {
		return stored(defaultEngagementConfig(), null);
	}
}

/**
 * #833: a stored trigger config as it may be output (pages, the assistant, MCP): an open / click
 * config is the parsed config (its link patterns without this app's values, `review` kept), so
 * a config stored before with one person's link never reaches output as stored. Other kinds as
 * stored.
 */
export function triggerConfigForOutput(type: string | null | undefined, json: string | null | undefined): string | null {
	if (json == null) return null;
	if (!isEngagementKind(type)) return json;
	return JSON.stringify(parseEngagementConfig(type, json, { allowRefs: true }));
}

/** Does a clicked URL match the pattern? Case-insensitive; `equals` ignores a trailing slash. */
export function linkMatches(url: string | null | undefined, p: LinkPattern): boolean {
	const u = String(url ?? '').trim().toLowerCase();
	const v = p.value.trim().toLowerCase();
	if (!u || !v) return false;
	if (p.op === 'equals') return u.replace(/\/+$/, '') === v.replace(/\/+$/, '');
	if (p.op === 'starts_with') return u.startsWith(v);
	return u.includes(v);
}

export function linkVerb(op: string): string {
	return LINK_OPS.find((l) => l.op === op)?.verb ?? 'containing';
}

/** Names the summary needs: an email (campaign subject / step title) and a list. */
export type EngagementNames = {
	campaign: (id: number) => string | null;
	step: (id: number) => string | null;
	list: (id: number) => { name: string; kind: string } | null;
};

function emailName(ref: EmailRef | ExcludeEntry, names: EngagementNames): string {
	if (ref === 'any') return 'any email';
	if ('campaign_id' in ref) {
		const n = names.campaign(ref.campaign_id);
		return n !== null ? `“${n}”` : '(deleted email)';
	}
	if ('step_id' in ref) {
		const n = names.step(ref.step_id);
		return n !== null ? `“${n}”` : '(deleted email step)';
	}
	if ('step_ref' in ref) return `step “${ref.step_ref}”`;
	return 'any email';
}

/** "When opens any email except “Spring promo”", "When clicks a link containing “/pricing”
 *  in “Onboarding #2” (list “Clients”)". */
export function engagementTriggerText(kind: EngagementTriggerKind, cfg: EngagementTriggerConfig, names: EngagementNames): string {
	const email = emailName(cfg.email, names);
	const review = (p: LinkPattern) => (p.review ? ' (needs review)' : '');
	const except = cfg.exclude.map((e) => ('link' in e ? `links ${linkVerb(e.link.op)} “${e.link.value}”${review(e.link)}` : emailName(e, names)));
	const exceptText = except.length ? ` except ${except.join(', ')}` : '';
	let listText = '';
	if (cfg.list_id) {
		const l = names.list(cfg.list_id);
		listText = l ? ` (${l.kind} “${l.name}”)` : ' (deleted list)';
	}
	if (kind === 'email_opened') {
		const proxy = cfg.ignore_proxy_opens ? '' : ' · incl. auto-opens';
		return `When opens ${email}${exceptText}${listText}${proxy}`;
	}
	const link = cfg.link === 'any' ? 'any link' : `a link ${linkVerb(cfg.link.op)} “${cfg.link.value}”${review(cfg.link)}`;
	const real = cfg.real_people ? ' · real people only' : '';
	return `When clicks ${link} in ${email}${exceptText}${listText}${real}`;
}

/** Campaign / step ids a config names (for loading their titles). */
export function configEmailIds(cfg: EngagementTriggerConfig): { campaigns: number[]; steps: number[] } {
	const campaigns: number[] = [];
	const steps: number[] = [];
	for (const r of [cfg.email, ...cfg.exclude]) {
		if (r === 'any' || 'link' in r) continue;
		if ('campaign_id' in r) campaigns.push(r.campaign_id);
		if ('step_id' in r) steps.push(r.step_id);
	}
	return { campaigns, steps };
}

/** #808: how long a real click waits before click triggers and tag on click with "Count only
 *  real people" act on it (Settings → Automations; 0 = no wait). */
export const CLICK_SETTLE_DEFAULT_MINUTES = 2;
/** The shortest wait other than none: a scanner burst is recognised within up to 120 seconds
 *  (Settings → Engagement), so a 1-minute wait could act before it is. */
export const CLICK_SETTLE_MIN_MINUTES = 2;
export const CLICK_SETTLE_MAX_MINUTES = 30;

/** Settings form value → minutes, or null unless it is 0 (no wait) or 2 to 30 whole minutes. */
export function cleanSettleMinutes(v: unknown): number | null {
	const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
	if (typeof n !== 'number' || !Number.isInteger(n)) return null;
	return n === 0 || (n >= CLICK_SETTLE_MIN_MINUTES && n <= CLICK_SETTLE_MAX_MINUTES) ? n : null;
}
