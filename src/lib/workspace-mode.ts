// #774: per-user workspace modes — Email, CRM, Sales. A mode is a lens: it changes order and
// emphasis on signed-in screens, never what exists, what data says, who may do what, or what
// an API / the assistant returns. Email is the default and equals the app as it was before.
// Client- AND server-safe: the layout, Settings, the tour and hooks.server.ts share it.
// Spec: docs/workspace-modes.md. Pages read ordered key lists from MODE_CONFIG instead of
// branching on the mode with scattered `if`s.

import type { IconName } from '$lib/icons/glyphs';
import type { CompanySortKey } from '$lib/company-overview';
import type { ConvFilter } from '$lib/server/conversations';
import type { SearchGroupKey } from '$lib/site-search';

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
	/** #775: the Dashboard's header buttons, tiles and section layout in this mode's order. */
	dashboard: DashboardOrder;
	/** #776: /contacts columns shown when the person hasn't picked their own for this mode. */
	contactColumns: readonly ContactColumnKey[];
	/** #776: the /contacts Overview tiles (`ContactsOverview`), by tile key. */
	contactsTiles: readonly ContactsTileKey[];
	/** #776: the /contacts Filters panel sections (`FILTER_SECTIONS` keys). */
	contactFilterSections: readonly ContactFilterSectionKey[];
	/** #776: the contact page's cards below the header. */
	contactCards: readonly ContactCardKey[];
	/** #777: the Pipeline page shows its summary strip (Open deals, Open value, Won, Stalled). */
	pipelineSummary: boolean;
	/** #777: /companies sort when the URL has no `sort`; null = the filter's own default (as before). */
	companiesSort: CompanySortKey | null;
	/** #777: /companies overview tile keys in order; unlisted tiles follow in their usual order. */
	companiesTiles: readonly CompanyTileKey[];
	/** #777: the Conversations tab when the URL has no `filter`. */
	conversationsFilter: ConvFilter;
	/** #777: search palette result groups in order. */
	searchGroups: readonly SearchGroupKey[];
	/** #777: the welcome tour step's sentence on what this mode puts first. */
	tourWelcome: string;
};

// ── Dashboard (#775) ────────────────────────────────────────────────────────────────────────

/** Header buttons. The first one in a mode's list is its main action, the only primary button. */
export const DASHBOARD_ACTIONS = {
	compose: { label: 'Start a campaign', href: '/compose' },
	contacts: { label: 'Add contacts', href: '/contacts' },
	automation: { label: 'New automation', href: '/automations?new=1' },
	pipeline: { label: 'Add to pipeline', href: '/pipeline' }
} as const;
export type DashboardActionKey = keyof typeof DASHBOARD_ACTIONS;

/** Overview tiles. `pipeline` is the single Pipeline tile; Sales splits it into the next three. */
export const DASHBOARD_TILES = [
	'subscribers',
	'sent_7d',
	'opens_7d',
	'awaiting_reply',
	'automations',
	'pipeline',
	'going_quiet',
	'open_deals',
	'open_value',
	'won_month',
	'stalled_deals',
	// #790: the Sales Weighted pipeline tile (loadPipelineSummary's weighted_value), beside Open value.
	'weighted_value'
] as const;
export type DashboardTileKey = (typeof DASHBOARD_TILES)[number];
/** The tiles the Sales mode shows instead of the one `pipeline` tile (same data, split up). */
export const PIPELINE_SPLIT_TILES: readonly DashboardTileKey[] = ['open_deals', 'open_value', 'won_month'];

/** Dashboard cards. `pipeline_stages`, `deals_attention` and the six #789 insight cards after
 *  them (`win_rate` … `recently_closed`) are Sales-only additions. */
export const DASHBOARD_SECTIONS = [
	'engagement_tiers',
	'when_engage',
	'going_cold',
	'last_campaign',
	'activity',
	'accounts',
	'deliverability',
	'recent_campaigns',
	'upcoming',
	'unsubscribes',
	'pipeline_stages',
	'deals_attention',
	'win_rate',
	'stage_conversion',
	'hot_not_on_board',
	'replies_open_deals',
	'new_deals',
	'recently_closed',
	// #790: Closing this month and Next steps due (Sales only).
	'closing_month',
	'next_steps_due'
] as const;
export type DashboardSectionKey = (typeof DASHBOARD_SECTIONS)[number];

/**
 * One block of the Dashboard below the tiles: a `row` of cards (auto-fit columns) or the `grid`
 * (full-width cards, then the main column next to a side column; one column at ≤ 900px).
 */
export type DashboardBlock =
	| { kind: 'row'; sections: readonly DashboardSectionKey[] }
	| { kind: 'grid'; wide: readonly DashboardSectionKey[]; main: DashboardSectionKey; side: readonly DashboardSectionKey[] };

export type DashboardOrder = {
	actions: readonly DashboardActionKey[];
	tiles: readonly DashboardTileKey[];
	layout: readonly DashboardBlock[];
};

/** Every section of a layout in document order. */
export function dashboardSections(layout: readonly DashboardBlock[]): DashboardSectionKey[] {
	return layout.flatMap((b) => (b.kind === 'row' ? [...b.sections] : [...b.wide, b.main, ...b.side]));
}

const EMAIL_DASHBOARD: DashboardOrder = {
	// Email equals the Dashboard from before workspace modes (three buttons, same order).
	actions: ['compose', 'contacts', 'automation'],
	tiles: ['subscribers', 'sent_7d', 'opens_7d', 'awaiting_reply', 'automations', 'pipeline', 'going_quiet'],
	layout: [
		{ kind: 'row', sections: ['engagement_tiers', 'when_engage', 'going_cold'] },
		{
			kind: 'grid',
			wide: ['last_campaign'],
			main: 'activity',
			side: ['accounts', 'deliverability', 'recent_campaigns', 'upcoming', 'unsubscribes']
		}
	]
};

const CRM_DASHBOARD: DashboardOrder = {
	actions: ['contacts', 'compose', 'automation', 'pipeline'],
	tiles: ['subscribers', 'awaiting_reply', 'going_quiet', 'pipeline', 'automations', 'sent_7d', 'opens_7d'],
	layout: [
		{ kind: 'grid', wide: [], main: 'activity', side: ['accounts', 'unsubscribes'] },
		{ kind: 'row', sections: ['going_cold', 'engagement_tiers', 'when_engage'] },
		{ kind: 'row', sections: ['last_campaign', 'deliverability', 'recent_campaigns', 'upcoming'] }
	]
};

const SALES_DASHBOARD: DashboardOrder = {
	actions: ['pipeline', 'compose', 'contacts', 'automation'],
	// Opens 7d and Automations active come last so nothing from Email mode is missing.
	tiles: [
		'open_deals',
		'open_value',
		'weighted_value',
		'won_month',
		'stalled_deals',
		'awaiting_reply',
		'going_quiet',
		'subscribers',
		'sent_7d',
		'opens_7d',
		'automations'
	],
	layout: [
		// #789: the six insight cards follow Deals needing attention.
		{
			kind: 'row',
			sections: [
				'pipeline_stages',
				'deals_attention',
				'win_rate',
				'stage_conversion',
				'hot_not_on_board',
				'replies_open_deals',
				'new_deals',
				'recently_closed',
				'closing_month',
				'next_steps_due',
				'accounts'
			]
		},
		{ kind: 'grid', wide: [], main: 'activity', side: ['going_cold'] },
		{
			kind: 'row',
			sections: ['last_campaign', 'recent_campaigns', 'upcoming', 'deliverability', 'engagement_tiers', 'when_engage', 'unsubscribes']
		}
	]
};

/** #776: every /contacts column the picker offers, in table order (Email is always shown). */
export const CONTACT_COLUMN_KEYS = ['name', 'company', 'subscribed', 'source', 'created_at', 'tier', 'stage', 'score'] as const;
export type ContactColumnKey = (typeof CONTACT_COLUMN_KEYS)[number];

/** #776: the Overview tiles in their pre-#776 order (= Email). Keys from `contacts-overview.ts`. */
export const CONTACTS_TILE_KEYS = [
	'contacts',
	'subscribed',
	'new',
	'unsubscribed',
	'never_opened',
	'going_cold',
	'awaiting',
	'in_pipeline',
	'hot_no_pipeline'
] as const;
export type ContactsTileKey = (typeof CONTACTS_TILE_KEYS)[number];

/** #776: the Filters panel sections in their pre-#776 order (= Email, `FILTER_SECTIONS`). */
export const CONTACT_FILTER_SECTION_KEYS = ['people', 'engagement', 'deliverability', 'website', 'pipeline'] as const;
export type ContactFilterSectionKey = (typeof CONTACT_FILTER_SECTION_KEYS)[number];

/**
 * #776: the contact page's cards below the header, in their pre-#776 order (= Email). `details` is
 * the Edit details form (shown only while editing), `groups` the memberships chips + tags row,
 * `fields` Custom fields, `summary` the Email summary tiles.
 */
export const CONTACT_CARD_KEYS = [
	'company',
	'details',
	'groups',
	'fields',
	'summary',
	'automations',
	'pipeline',
	'unsubscribed',
	'engagement',
	'scores',
	'ratings',
	'forms',
	'site',
	'activity',
	'conversations'
] as const;
export type ContactCardKey = (typeof CONTACT_CARD_KEYS)[number];

/** #776: localStorage key for a mode's saved /contacts columns (Email keeps the original key). */
export function contactColumnsStorageKey(mode: WorkspaceMode): string {
	const m = parseWorkspaceMode(mode);
	return m === 'email' ? 'contacts.columns' : `contacts.columns.${m}`;
}

/** The /companies overview tiles (#436), in their pre-#777 order (= Email). */
export const COMPANY_TILE_KEYS = ['companies', 'active', 'quiet', 'issues', 'outstanding', 'invoiced'] as const;
export type CompanyTileKey = (typeof COMPANY_TILE_KEYS)[number];

const SWITCH_SENTENCE = 'Switch modes with the control at the upper right.';

export const MODE_CONFIG: Record<WorkspaceMode, ModeConfig> = {
	email: {
		label: 'Email',
		icon: 'mode-email',
		summary: 'Campaigns and automations first: the app as it has always looked.',
		navOrder: PRIMARY_NAV_HREFS,
		mainAction: { label: 'Start a campaign', href: '/compose' },
		dashboard: EMAIL_DASHBOARD,
		contactColumns: ['name', 'company', 'subscribed', 'source', 'created_at'],
		contactsTiles: CONTACTS_TILE_KEYS,
		contactFilterSections: CONTACT_FILTER_SECTION_KEYS,
		contactCards: CONTACT_CARD_KEYS,
		pipelineSummary: false,
		companiesSort: null,
		companiesTiles: COMPANY_TILE_KEYS,
		conversationsFilter: 'all',
		searchGroups: ['contacts', 'companies', 'campaigns', 'automations'],
		tourWelcome: `You're in Email mode, which puts campaigns and automations first. ${SWITCH_SENTENCE}`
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
		mainAction: { label: 'Add contacts', href: '/contacts' },
		dashboard: CRM_DASHBOARD,
		contactColumns: ['name', 'company', 'tier', 'subscribed', 'created_at'],
		contactsTiles: [
			'contacts',
			'subscribed',
			'new',
			'awaiting',
			'going_cold',
			'never_opened',
			'unsubscribed',
			'in_pipeline',
			'hot_no_pipeline'
		],
		contactFilterSections: ['people', 'pipeline', 'engagement', 'website', 'deliverability'],
		contactCards: [
			'details',
			'company',
			'groups',
			'fields',
			'conversations',
			'activity',
			'pipeline',
			'engagement',
			'scores',
			'ratings',
			'forms',
			'summary',
			'automations',
			'site',
			'unsubscribed'
		],
		pipelineSummary: false,
		companiesSort: 'last_touch',
		companiesTiles: ['companies', 'active', 'quiet'],
		conversationsFilter: 'awaiting',
		searchGroups: ['contacts', 'companies', 'campaigns', 'automations'],
		tourWelcome: `You're in CRM mode, which puts contacts, companies and conversations first. ${SWITCH_SENTENCE}`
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
		mainAction: { label: 'Add to pipeline', href: '/pipeline' },
		dashboard: SALES_DASHBOARD,
		contactColumns: ['name', 'company', 'stage', 'score', 'tier'],
		contactsTiles: [
			'contacts',
			'in_pipeline',
			'hot_no_pipeline',
			'awaiting',
			'going_cold',
			'subscribed',
			'new',
			'never_opened',
			'unsubscribed'
		],
		contactFilterSections: ['pipeline', 'engagement', 'people', 'website', 'deliverability'],
		contactCards: [
			'details',
			'pipeline',
			'company',
			'conversations',
			'scores',
			'engagement',
			'activity',
			'site',
			'groups',
			'fields',
			'forms',
			'ratings',
			'summary',
			'automations',
			'unsubscribed'
		],
		pipelineSummary: true,
		companiesSort: 'last_touch',
		companiesTiles: ['quiet', 'active', 'companies'],
		conversationsFilter: 'awaiting',
		searchGroups: ['contacts', 'companies', 'automations', 'campaigns'],
		tourWelcome: `You're in Sales mode, which puts the pipeline and the people in your deals first. ${SWITCH_SENTENCE}`
	}
};

/** #777: the mode of a signed-in user (or none / a missing column) — unknown → Email. */
export function modeOfUser(user: { workspaceMode?: unknown } | null | undefined): WorkspaceMode {
	return parseWorkspaceMode(user?.workspaceMode);
}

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
