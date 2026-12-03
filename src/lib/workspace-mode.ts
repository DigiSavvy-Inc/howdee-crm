// #774: per-user workspace modes — Email, CRM, Sales. A mode is a lens: it changes order and
// emphasis on signed-in screens, never what exists, what data says, who may do what, or what
// an API / the assistant returns. Email is the default and equals the app as it was before.
// Client- AND server-safe: the layout, Settings, the tour and hooks.server.ts share it.
// Spec: docs/workspace-modes.md. Pages read ordered key lists from MODE_CONFIG instead of
// branching on the mode with scattered `if`s.

import type { IconName } from '$lib/icons/glyphs';

export type WorkspaceMode = 'email' | 'crm' | 'sales';

export const WORKSPACE_MODES: readonly WorkspaceMode[] = ['email', 'crm', 'sales'];
export const DEFAULT_WORKSPACE_MODE: WorkspaceMode = 'email';
/** localStorage key mirroring the saved mode (read pre-paint in app.html). */
export const MODE_STORAGE_KEY = 'mode';

export function isWorkspaceMode(v: unknown): v is WorkspaceMode {
	return v === 'email' || v === 'crm' || v === 'sales';
}

/** Coerce anything (a DB value, a form field) to a valid mode; unknown → the default. */
export function parseWorkspaceMode(v: unknown): WorkspaceMode {
	return isWorkspaceMode(v) ? v : DEFAULT_WORKSPACE_MODE;
}

/**
 * Stamp `data-mode` on the document's `<html>` tag (same pass as `data-nav`). Leaves the HTML
 * untouched when there's no `<html` tag (a later streamed chunk).
 */
export function withWorkspaceModeAttr(html: string, mode: WorkspaceMode): string {
	return html.replace(/<html(\s|>)/i, `<html data-mode="${parseWorkspaceMode(mode)}"$1`);
}

/**
 * The primary nav in its pre-#774 order (= Email mode). Creative is a separate group that is
 * always rendered last, so it isn't in this list. Companies is a child of Contacts (`sub`).
 */
export const PRIMARY_NAV_HREFS = [
	'/',
	'/campaigns',
	'/contacts',
	'/companies',
	'/pipeline',
	'/automations',
	'/conversations',
	'/deliverability',
	'/reports'
] as const;
export type PrimaryNavHref = (typeof PRIMARY_NAV_HREFS)[number];

export type ModeConfig = {
	label: string;
	icon: IconName;
	/** One sentence on what the mode emphasises (Settings, Help). */
	summary: string;
	/** Primary nav hrefs in this mode's order; Creative follows them. */
	navOrder: readonly PrimaryNavHref[];
	/** The mode's main action (later issues place it on screens). */
	mainAction: { label: string; href: string };
	// Per-screen orders (dashboard, contacts, …) are added by later issues (#774 2–4/4).
};

export const MODE_CONFIG: Record<WorkspaceMode, ModeConfig> = {
	email: {
		label: 'Email',
		icon: 'mode-email',
		summary: 'Campaigns and automations first: the app as it has always looked.',
		navOrder: PRIMARY_NAV_HREFS,
		mainAction: { label: 'Start a campaign', href: '/compose' }
	},
	crm: {
		label: 'CRM',
		icon: 'mode-crm',
		summary: 'Contacts, companies and conversations first.',
		navOrder: [
			'/',
			'/contacts',
			'/companies',
			'/conversations',
			'/pipeline',
			'/campaigns',
			'/automations',
			'/reports',
			'/deliverability'
		],
		mainAction: { label: 'Add contacts', href: '/contacts' }
	},
	sales: {
		label: 'Sales',
		icon: 'mode-sales',
		summary: 'The pipeline and the people in your deals first.',
		navOrder: [
			'/',
			'/pipeline',
			'/contacts',
			'/companies',
			'/conversations',
			'/campaigns',
			'/automations',
			'/reports',
			'/deliverability'
		],
		mainAction: { label: 'Add to pipeline', href: '/pipeline' }
	}
};

/**
 * Sort `items` by a mode-ordered list of keys. Items whose key isn't in the list keep their
 * relative order after the listed ones, so nothing is ever dropped.
 */
export function orderByKeys<T>(items: readonly T[], keyOf: (item: T) => string, order: readonly string[]): T[] {
	const rank = new Map(order.map((k, i) => [k, i]));
	return items
		.map((item, i) => ({ item, i, r: rank.get(keyOf(item)) ?? order.length + i }))
		.sort((a, b) => a.r - b.r || a.i - b.i)
		.map((x) => x.item);
}

/** The primary nav items in `mode`'s order (same items, labels and hrefs). */
export function navForMode<T extends { href: string }>(items: readonly T[], mode: WorkspaceMode): T[] {
	return orderByKeys(items, (it) => it.href, MODE_CONFIG[parseWorkspaceMode(mode)].navOrder);
}

/** Next mode for an arrow key in the switch (wraps). */
export function stepMode(current: WorkspaceMode, dir: 1 | -1): WorkspaceMode {
	const i = WORKSPACE_MODES.indexOf(parseWorkspaceMode(current));
	return WORKSPACE_MODES[(i + dir + WORKSPACE_MODES.length) % WORKSPACE_MODES.length];
}
