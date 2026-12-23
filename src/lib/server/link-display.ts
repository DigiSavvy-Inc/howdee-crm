// #833: the server side of the link rules ($lib/link-strip for matching and storing,
// $lib/link-display for output): the app's own host names, so only this app's unsubscribe page is
// shown as "Unsubscribe page" and another site's link that merely contains /unsubscribe stays a
// link. No send, provider or engine imports.

import { domainConfig } from './public-url';
import { displayLink, displayLinkKind, displayLinksInText, type DisplayLinkOptions } from '$lib/link-display';
import { normalHost } from '$lib/link-strip';

function hostOf(origin: string | null | undefined): string | null {
	const value = String(origin ?? '').trim();
	if (!value) return null;
	try {
		return normalHost(new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`).hostname) || null;
	} catch {
		return null;
	}
}

/**
 * The PUBLIC_BASE_URL variable, remembered from the request (`hooks.server.ts` calls
 * `rememberLinkEnv` on every request), so every caller of `linkOptions` counts it without having
 * to pass the environment.
 */
let rememberedBase: string | null = null;

export function rememberLinkEnv(env: { PUBLIC_BASE_URL?: string } | null | undefined): void {
	const base = env?.PUBLIC_BASE_URL?.trim();
	if (base) rememberedBase = base;
}

/**
 * The host names this app's links are sent from: Settings → Domain, the PUBLIC_BASE_URL variable
 * (given, or remembered from the request) and the origin seen at first-run setup; lower case, no
 * trailing dot. Empty when none is known: the link rules then treat every host as the app's own.
 */
export async function appLinkHosts(db: D1Database | null | undefined, env?: { PUBLIC_BASE_URL?: string } | null): Promise<string[]> {
	const cfg = await domainConfig(db);
	const hosts = [hostOf(cfg.domain), hostOf(env?.PUBLIC_BASE_URL), hostOf(rememberedBase), hostOf(cfg.seen)];
	return [...new Set(hosts.filter((h): h is string => !!h))];
}

/**
 * #833: a stored address (a form submission's referrer or page) as it may be shown or sent: null
 * stays null, a link goes through `displayLink` (the unsubscribe page as its label), and anything
 * that isn't a readable http(s) link is left out (null).
 */
export function displayAddress(value: string | null | undefined, opts: DisplayLinkOptions): string | null {
	if (value == null || value === '') return null;
	const shown = displayLink(value, opts);
	return shown.kind === 'unreadable' ? null : shown.text;
}

/**
 * #833: a stored message (a reply, a send, a synced Gmail message) as it is returned to a Data API
 * key or the assistant: every link inside its `text`, `snippet` and `preview` goes through
 * `displayLink`, so a quoted unsubscribe link is the label "Unsubscribe page".
 */
export function messageTextForOutput<T extends { text?: string | null; snippet?: string | null; preview?: string | null }>(m: T, opts: DisplayLinkOptions): T {
	const out = { ...m };
	if (typeof m.text === 'string') out.text = displayLinksInText(m.text, opts);
	if (typeof m.snippet === 'string') out.snippet = displayLinksInText(m.snippet, opts);
	if (typeof m.preview === 'string') out.preview = displayLinksInText(m.preview, opts);
	return out;
}

/** The link rules' options for this install: the one helper every surface calls. */
export async function linkOptions(db: D1Database | null | undefined, env?: { PUBLIC_BASE_URL?: string } | null): Promise<DisplayLinkOptions> {
	return { appHosts: await appLinkHosts(db, env) };
}

// --- events.detail as the Data API returns it ---------------------------------------------

/** Fields every event type keeps. */
const COMMON_FIELDS = ['RecordType', 'MessageStream', 'Tag'];
/** Where the reader was (no IP address, no coordinates). */
const GEO_FIELDS = ['CountryISOCode', 'Country', 'RegionISOCode', 'Region', 'City'];
const CLIENT_FIELDS = ['Name', 'Family', 'Company'];

/** #833: per event type, the payload fields the Data API returns; everything else is left out. */
export const EVENT_DETAIL_FIELDS: Record<string, readonly string[]> = {
	delivery: ['DeliveredAt'],
	open: ['FirstOpen', 'ReadSeconds', 'ReceivedAt', 'Platform', 'UserAgent', 'Client', 'OS', 'Geo'],
	click: ['OriginalLink', 'ClickLocation', 'ReceivedAt', 'Platform', 'UserAgent', 'Client', 'OS', 'Geo'],
	scanner_click: ['OriginalLink', 'ClickLocation', 'ReceivedAt', 'Platform', 'UserAgent', 'Client', 'OS', 'Geo'],
	unsubscribe_click: ['OriginalLink', 'ClickLocation', 'ReceivedAt', 'Platform', 'UserAgent', 'Client', 'OS', 'Geo'],
	bounce: ['Type', 'TypeCode', 'Name', 'Description', 'Inactive', 'CanActivate', 'BouncedAt'],
	spam: ['Type', 'TypeCode', 'BouncedAt'],
	unsubscribe: ['SuppressSending', 'SuppressionReason', 'ChangedAt', 'Origin']
};

function pick(obj: unknown, fields: readonly string[]): Record<string, unknown> | undefined {
	if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
	const out: Record<string, unknown> = {};
	for (const f of fields) {
		const v = (obj as Record<string, unknown>)[f];
		if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null) out[f] = v;
	}
	return out;
}

/**
 * #833: a stored event payload as the Data API returns it: only the fields listed for its type in
 * {@link EVENT_DETAIL_FIELDS} (strings, numbers and booleans; Client and OS by name, Geo by place),
 * with `OriginalLink` shown by `displayLink` and `link_kind` beside it. Unparseable or empty → null.
 */
export function publicEventDetail(type: string, raw: string | null, opts: DisplayLinkOptions = {}): Record<string, unknown> | null {
	if (!raw) return null;
	let payload: unknown;
	try {
		payload = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
	const src = payload as Record<string, unknown>;
	const out: Record<string, unknown> = pick(src, COMMON_FIELDS) ?? {};
	for (const field of EVENT_DETAIL_FIELDS[type] ?? []) {
		if (!(field in src)) continue;
		if (field === 'OriginalLink') {
			const shown = displayLink(src.OriginalLink, opts);
			out.OriginalLink = shown.text;
			// "url" | "unsubscribe" | "hidden": whether OriginalLink is a URL or a label.
			out.link_kind = displayLinkKind(shown);
		}
		else if (field === 'Client' || field === 'OS') {
			const o = pick(src[field], CLIENT_FIELDS);
			if (o) out[field] = o;
		} else if (field === 'Geo') {
			const o = pick(src.Geo, GEO_FIELDS);
			if (o) out.Geo = o;
		} else {
			const v = src[field];
			if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null) out[field] = v;
		}
	}
	return out;
}
