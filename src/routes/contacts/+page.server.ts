import { RULE_KINDS } from '$lib/condition-rules';
import { unsubscribedWhy } from '$lib/import-summary';
import { keptUnsubscribedPeople } from '$lib/server/kept-unsubscribed';
import { composeForGroupHref } from '$lib/email-group';
import { fail, isActionFailure, redirect, type Actions, type RequestEvent } from '@sveltejs/kit';
import { impactIsEmpty } from '$lib/delete-impact';
import { anyWatching, fireTagRemovedTriggers, fireWatchedChanges, watchSnapshots, type WatchValues } from '$lib/server/contact-triggers';
import { STANDARD_WATCH_FIELDS } from '$lib/contact-triggers';
import type { PageServerLoad } from './$types';
import Papa from 'papaparse';
import { unguardCsvCell } from '$lib/csv';
import { getDB } from '$lib/server/db';
import { loadRuleHealth } from '$lib/server/rule-health';
import { getMailProvider } from '$lib/server/mail';
import { isEmail } from '$lib/csv';
import { hygieneInvalid, type Hygiene } from '$lib/email-hygiene';
import { recordHygieneMany } from '$lib/server/hygiene';
import { existingEmails, importSubscriptionPreview, newContactSubscribed } from '$lib/server/import-subscribed';
import { priorOptOuts } from '$lib/server/prior-optout';
import { dismissEarlierOptOuts, earlierOptOutNotice } from '$lib/server/earlier-optouts';
import { parseSubscribedCell } from '$lib/subscribed-cell';
import {
	countHygiene,
	hygieneForEmails,
	parseFixes,
	parseInvalidMode,
	previewImportHygiene
} from '$lib/server/import-hygiene';
import { autoEnrollByEmails, listActiveAutomations } from '$lib/server/automations';
import { planAlsoSegment, planMainTarget, presetImportTarget, resolveTargets, samePlan, type ImportGroup } from '$lib/server/import-targets';
import { pruneEmptyCompanies, syncCompanyMembership } from '$lib/server/companies';
import { conditionLabel, encodeCondition } from '$lib/company-metrics';
import { canSeeBilling } from '$lib/server/integrations/zoho';
import {
	bulkAddToGroup,
	contactsFilterQuery,
	groupsOfIds,
	groupsOfQuery,
	resolveSelection,
	runBulkForm,
	BULK_CAP,
	type BulkFormAction
} from '$lib/server/contact-bulk';
import {
	ARCHIVABLE_KINDS,
	archiveGroups,
	DELETE_CONFIRM_MEMBERS,
	deleteGroupsConfirmed,
	groupRuleRefs,
	planGroupDelete,
	isManageableKind,
	leftoverMessage,
	renameGroup
} from '$lib/server/groups-bulk';
import { loadContactGroups } from '$lib/server/contact-groups';
import {
	canonicalView,
	createContactView,
	deleteContactView,
	filterIsAView,
	filterReferenceNotes,
	viewGroupIds,
	loadContactViews,
	railViews,
	renameContactView,
	shareContactView,
	updateContactView,
	type ViewResult
} from '$lib/server/contact-views';
import { VIEW_PARAM } from '$lib/contact-views';
import { refreshSegmentCount } from '$lib/server/segment-counts';
import {
	contactsFilterParams,
	contactsOrder,
	contactsWhere,
	defaultContactsStatus,
	isFiltered,
	isNarrowed,
	parseContactsFilter,
	resolveContactsFilter,
	guardContactsFilter,
	FilterTooBigError
} from '$lib/server/contacts-query';
import { activeContactSql } from '$lib/server/active-audience';
import { RULES_IN_GROUP, RULES_NOT_IN_GROUP, filterToRules, loadContactsOverview } from '$lib/server/contacts-overview';
import { formPicker } from '$lib/server/form-reads';
import {
	ACTIVITY_TYPE_LABELS,
	CONTACT_ACTIVITY_TYPES,
	FEED_SIZES,
	activityExtras,
	getFeedSize,
	groupActivityByContact,
	parseFeedTypes,
	recentActivity,
	setFeedSize
} from '$lib/server/activity';
import { getTimezone } from '$lib/server/settings';
import { parsePeriod, periodSince, type PeriodKey } from '$lib/contacts-overview';
import { RAIL_COOKIE, railCollapsedFromCookie } from '$lib/groups-rail';
import { defaultSpec, encodeSpec } from '$lib/report-view';
import { parseReportSpec } from '$lib/report-spec';
import { checkSegmentRules, checkSegmentRulesIn, compileSegment, type SegmentRules } from '$lib/server/segment-query';
import { stageOptions, stagesForContacts } from '$lib/server/pipeline-query';
import { topicPicker } from '$lib/server/topics';
import { scorePicker, scoresForContacts } from '$lib/server/scoring/query';
import { CAMPAIGN_WHO_LABELS } from '$lib/server/bounce-filter';
import { DELIVERY_CHIP_KINDS, contactFilterChips, pipelineChipLabel } from '$lib/contact-filter-chips';
import { FROM_REVIEW_FIELD } from '$lib/business-review-view';

const PER_OPTIONS = [25, 50, 100, 200];

function chunk<T>(arr: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
	return out;
}

/** #306: store `meta.hygiene` (+ the `hygiene:invalid` tag) on the contacts just written. */
async function recordForEmails(db: D1Database, byEmail: Map<string, Hygiene>, emails: string[]): Promise<void> {
	const rows: { id: number; hygiene: Hygiene }[] = [];
	for (const part of chunk(emails, 100)) {
		const ids = await db
			.prepare(`SELECT id, email FROM contacts WHERE email IN (${part.map(() => '?').join(',')})`)
			.bind(...part)
			.all<{ id: number; email: string }>();
		for (const c of ids.results) {
			const h = byEmail.get(c.email);
			if (h) rows.push({ id: c.id, hygiene: h });
		}
	}
	await recordHygieneMany(db, rows);
}

export const load: PageServerLoad = async (event) => {
	const db = getDB(event);

	// #825: every group in a fixed number of queries (contact-groups.ts); rules segments show a
	// cached count. #472: archived lists / segments are left out of the rail, the sidebar, filters,
	// bulk "add to" and the import target, except a group the current In / Not in names.
	const keepGroups = [Number(event.url.searchParams.get('in')), Number(event.url.searchParams.get('notin'))];
	const viewer = event.locals?.user ?? null;
	// #835: the saved views this user may see (one query whatever the number of views).
	const [{ list: lists, segment: segments, tag: tags, company: companies }, activeAutomations, viewRows] = await Promise.all([
		loadContactGroups(db, { keep: keepGroups }),
		listActiveAutomations(db),
		loadContactViews(db, viewer)
	]);
	// #835: a view link carries its stored filter exactly (never widened); notes about a deleted
	// or archived group it names come from the filter itself, below.
	const currentView = canonicalView(event.url.searchParams);
	const views = railViews(viewRows, { user: viewer, current: currentView });
	const openedView = views.find((v) => v.id === Number(event.url.searchParams.get(VIEW_PARAM))) ?? null;

	const totals = await db
		.prepare(
			// #705: `total` = the active audience (what the default view shows).
			`SELECT COALESCE(SUM(${activeContactSql()}), 0) AS total,
			        COALESCE(SUM(CASE WHEN archived_at IS NULL THEN subscribed ELSE 0 END), 0) AS subscribed,
			        COALESCE(SUM(archived_at IS NOT NULL), 0) AS archived
			 FROM contacts`
		)
		.first<{ total: number; subscribed: number; archived: number }>();

	const { sort, dir, orderExpr } = contactsOrder(event.url.searchParams);

	// Pagination + Filters popover (#94) — live search ?q= (#91) composes via contactsWhere.
	let per = Number(event.url.searchParams.get('per')) || 50;
	if (!PER_OPTIONS.includes(per)) per = 50;
	let page = Math.floor(Number(event.url.searchParams.get('page')) || 1);
	if (page < 1) page = 1;

	// #825: a filter whose WHERE would bind more than D1 allows (two big rule segments) matches
	// nobody and the page says why (`filterError`), instead of a 500.
	// #836: one rule-health snapshot when the filter names a group: it decides `notInDead` and the
	// broken-segment notes below (one source for "broken").
	const parsedFilter = parseContactsFilter(event.url.searchParams);
	const ruleHealth = parsedFilter.inGroup || parsedFilter.notInGroup ? await loadRuleHealth(db) : null;
	const filter = guardContactsFilter(await resolveContactsFilter(db, parsedFilter, ruleHealth ?? undefined));
	const { where, params } = contactsWhere(filter);
	const narrowed = isNarrowed(filter);

	const matchRow = await db
		.prepare(`SELECT COUNT(*) AS n FROM contacts ${where}`)
		.bind(...params)
		.first<{ n: number }>();
	const matched = matchRow?.n ?? 0;
	const pageCount = Math.max(1, Math.ceil(matched / per));
	if (page > pageCount) page = pageCount;
	const offset = (page - 1) * per;

	// #705: in the default view (status `active`, not the Archived view) say how many contacts
	// the same filter would find among the unsubscribed and the archived, with links to them.
	let hidden: { unsubscribed: number; archived: number; unsubscribedHref: string; archivedHref: string } | null = null;
	if (filter.status === defaultContactsStatus(filter.archived) && !filter.archived) {
		const unsubF = { ...filter, status: 'unsubscribed' as const };
		const archF = { ...filter, status: 'all' as const, archived: 'archived' as const };
		const [u, a] = await db.batch<{ n: number }>(
			[unsubF, archF].map((f) => {
				const w = contactsWhere(f);
				return db.prepare(`SELECT COUNT(*) AS n FROM contacts ${w.where}`).bind(...w.params);
			})
		);
		const href = (f: typeof filter) => {
			const q = new URLSearchParams(contactsFilterParams(f)).toString();
			return q ? `/contacts?${q}` : '/contacts';
		};
		hidden = {
			unsubscribed: u.results[0]?.n ?? 0,
			archived: a.results[0]?.n ?? 0,
			unsubscribedHref: href(unsubF),
			archivedHref: href(archF)
		};
	}

	const contacts = await db
		.prepare(
			`SELECT id, email, name, first_name, last_name, company, company_id, subscribed, confirm_pending, source, created_at, archived_at,
			        COALESCE((SELECT ce.tier FROM contact_engagement ce WHERE ce.contact_id = contacts.id), 'new') AS tier,
			        (SELECT ce.score FROM contact_engagement ce WHERE ce.contact_id = contacts.id) AS score
			 FROM contacts ${where} ORDER BY ${orderExpr} LIMIT ? OFFSET ?`
		)
		.bind(...params, per, offset)
		.all<{
			id: number;
			email: string;
			name: string | null;
			first_name: string | null;
			last_name: string | null;
			company: string | null;
			company_id: number | null;
			subscribed: number;
			confirm_pending: number;
			source: string | null;
			created_at: string;
			archived_at: string | null;
			tier: string;
			score: number | null;
		}>();

	// Group pickers for the Filters popover's "In group" / "Not in group" selects. #825: rule-based
	// segments are filters too (contactsWhere matches their rules), marked "(rules)".
	const groupOptions = {
		lists: lists.map((l) => ({ id: l.id, name: l.name })),
		segments: segments.map((s) => ({ id: s.id, name: s.dynamic ? `${s.name} (rules)` : s.name })),
		tags: tags.map((t) => ({ id: t.id, name: t.name })),
		companies: companies.map((c) => ({ id: c.id, name: c.name }))
	};

	// ?company_id= (#166) — name for the active-filter chip.
	const companyFilter = filter.companyId
		? await db
				.prepare('SELECT id, name FROM companies WHERE id = ?')
				.bind(filter.companyId)
				.first<{ id: number; name: string }>()
		: null;

	// #170: Company section of the Filters popover — the companies table (not the derived
	// kind='company' groups) for the picker, plus labels for the active metric chips.
	const companyPicker = await db
		.prepare('SELECT id, name FROM companies ORDER BY name COLLATE NOCASE LIMIT 500')
		.all<{ id: number; name: string }>();
	// #445: billing metrics are named only for viewers who may see billing.
	const billing = await canSeeBilling(db, event.locals?.user ?? null);
	const metricChips = filter.metrics.map((m) => ({ code: encodeCondition(m), label: conditionLabel(m, { billing }) }));

	// #207: Pipeline stage filter options + chip label, and the optional Stage column —
	// fetched for the visible rows only.
	const stagePicker = await stageOptions(db);
	// #448 / #467: topic opt-out options and named scores (Filters panel, chips, Score column,
	// the bulk "Adjust score" for admins).
	const topicOptions = await topicPicker(db);
	const scorePicks = await scorePicker(db);
	// #516: the "Submitted form" filter's picker + chip name.
	const formOptions = (await formPicker(db)).map((f) => ({ id: f.id, name: f.status === 'archived' ? `${f.name} (archived)` : f.name }));
	let campaignLabel = '';
	let campaignFound = false;
	if (filter.campaign) {
		const camp = await db
			.prepare('SELECT subject FROM campaigns WHERE id = ?')
			.bind(filter.campaign)
			.first<{ subject: string | null }>();
		campaignFound = !!camp;
		const name = camp ? `“${camp.subject || '(no subject)'}”` : `campaign #${filter.campaign} (deleted)`;
		campaignLabel = `Contacts who ${CAMPAIGN_WHO_LABELS[filter.campaignWho || 'sent']} ${name}`;
	}
	// #583: one removable chip per active filter (contact-filter-chips.ts).
	const filterChips = contactFilterChips(filter, {
		groups: [
			...lists.map((g) => ({ ...g, kind: 'list' })),
			...segments.map((g) => ({ ...g, kind: 'segment' })),
			...tags.map((g) => ({ ...g, kind: 'tag' })),
			...companies.map((g) => ({ ...g, kind: 'company' }))
		],
		company: companyFilter,
		stages: stagePicker,
		topics: topicOptions,
		scores: scorePicks,
		forms: formOptions,
		campaignLabel,
		billing
	});
	const pipelineChip = pipelineChipLabel(filter.pipeline, stagePicker);

	// #835: a filter naming something deleted or archived says so, on every load while it is on
	// screen. Read from what the page already loaded; only a score the picker doesn't list (paused
	// or deleted) costs one lookup.
	const namedScores = [filter.score?.scoreId, filter.band?.scoreId].filter((n): n is number => n !== undefined);
	let scoreIds = scorePicks.map((s) => s.id);
	if (namedScores.some((id) => !scoreIds.includes(id))) {
		const found = await db
			.prepare('SELECT id FROM score_defs WHERE id IN (SELECT value FROM json_each(?))')
			.bind(JSON.stringify(namedScores))
			.all<{ id: number }>();
		scoreIds = [...scoreIds, ...found.results.map((r) => r.id)];
	}
	const viewNotes = filterReferenceNotes(
		filter,
		{
			groups: [...lists, ...segments, ...tags, ...companies],
			brokenSegmentIds: ruleHealth ? [...ruleHealth.brokenSegments] : [],
			companyFound: !!companyFilter,
			stageIds: stagePicker.map((s) => s.id),
			topicIds: topicOptions.map((t) => t.id),
			formIds: formOptions.map((f) => f.id),
			scoreIds,
			campaignFound
		},
		filterIsAView(viewRows, currentView)
	);
	const deliveryChips = filterChips.filter((c) => DELIVERY_CHIP_KINDS.has(c.kind));

	const scoresByContact = Object.fromEntries(
		await scoresForContacts(
			db,
			contacts.results.map((c) => c.id)
		)
	);
	const stageByContact = await stagesForContacts(
		db,
		contacts.results.map((c) => c.id)
	);

	// #214: "Remove from list" / "Remove tag" pickers only offer groups the selection is in —
	// per visible row for checked rows, aggregated over the filter for "all matching".
	const pageGroups = await groupsOfIds(
		db,
		contacts.results.map((c) => c.id)
	);
	const matchGroups =
		matched > contacts.results.length
			? await groupsOfQuery(db, { sql: `SELECT id FROM contacts ${where}`, binds: params })
			: [];

	// #423: the Overview section + its filter-aware activity feed. Same filter as the table.
	const period = parsePeriod(event.url.searchParams.get('period'));
	const feedOpts = parseFeedOptions(event.url.searchParams);
	const [overview, feed] = await Promise.all([
		loadContactsOverview(db, filter, { period, tz: await getTimezone(db) }),
		loadFeed(db, where, params, feedOpts, period)
	]);

	// Params the Overview owns — carried by every table link so paging keeps them.
	const overviewParams: Record<string, string> = {};
	for (const k of ['period', 'feed_types', 'feed_period', 'feed_group']) {
		const v = event.url.searchParams.get(k);
		if (v) overviewParams[k] = v;
	}

	return {
		// #825: a wider page so the right column keeps about the old width beside the groups rail.
		wideLayout: true as const,
		// #825: the rail's folded state, from its cookie, so the page renders in its final layout.
		railCollapsed: railCollapsedFromCookie(event.cookies.get(RAIL_COOKIE)),
		overview,
		feed,
		filterError: filter.blocked ?? null,
		overviewActions: overviewActions(filter, period),
		overviewParams,
		scopeLabel: scopeLabel(filter, {
			groups: [...lists, ...segments, ...tags, ...companies],
			company: companyFilter?.name ?? null,
			pipeline: pipelineChip,
			delivery: deliveryChips.map((c) => c.label),
			metrics: metricChips.map((m) => m.label)
		}),
		lists,
		segments,
		tags,
		companies,
		// #822: /contacts?import=<id> opens the import modal on that list / hand-picked segment.
		importPreset: await presetImportTarget(db, event.url.searchParams.get('import')),
		companyPicker: companyPicker.results,
		metricChips,
		billing,
		stagePicker,
		topicOptions,
		scorePicks,
		formOptions,
		scoresByContact,
		adjustScores: event.locals?.user?.role === 'admin' ? scorePicks : [],
		// #825: the groups rail's Archive item is admin-only (the action re-checks).
		isAdmin: viewer?.role === 'admin',
		// #884: subscribed people who opted out before an earlier delete (admins, until dismissed).
		earlierOptOuts: viewer?.role === 'admin' ? await earlierOptOutNotice(db) : null,
		// #835: saved views (the rail's Views section), the one matching the page, the one the link
		// opened, whether anything a view stores is set, and the notes for a filter that names
		// something deleted or archived.
		views,
		activeViewId: views.find((v) => v.active)?.id ?? null,
		openedViewId: openedView?.id ?? null,
		viewable: Object.keys(currentView.filter).length > 0,
		// The groups each view names, for the rail's archive / delete confirm (no query).
		viewGroups: viewGroupIds(viewRows),
		viewNotes,
		filterChips,
		campaignLabel,
		stageByContact,
		pageGroups,
		matchGroups,
		bulkCap: BULK_CAP,
		contacts: contacts.results,
		totals: totals ?? { total: 0, subscribed: 0, archived: 0 },
		hidden,
		sort,
		dir: dir === 'ASC' ? 'asc' : 'desc',
		q: filter.q,
		matchCount: narrowed ? matched : null,
		filter,
		filterParams: contactsFilterParams(filter),
		filtered: isFiltered(filter),
		narrowed,
		matched,
		page,
		per,
		pageCount,
		perOptions: PER_OPTIONS,
		groupOptions,
		companyFilter,
		activeAutomations
	};
};

// ---------------------------------------------------------------------------
// #423: the Overview's feed and quick actions
// ---------------------------------------------------------------------------

type FeedOptions = { types: string[]; period: boolean; group: boolean };

function parseFeedOptions(src: URLSearchParams): FeedOptions {
	return {
		types: parseFeedTypes(src.get('feed_types')),
		period: src.get('feed_period') === '1',
		group: src.get('feed_group') === '1'
	};
}

/** The scoped feed: the table's filter (archived only when the filter asks), the picked types, the period. */
async function loadFeed(db: D1Database, where: string, params: unknown[], opts: FeedOptions, period: PeriodKey) {
	const size = await getFeedSize(db);
	const types = (opts.types.length ? opts.types : CONTACT_ACTIVITY_TYPES) as typeof CONTACT_ACTIVITY_TYPES;
	// Group-by-contact reads deeper so each contact can show its last 3 events.
	const items = await recentActivity(db, {
		limit: opts.group ? Math.min(size * 6, 500) : size,
		types,
		scope: { where, binds: params },
		since: opts.period ? periodSince(period, new Date()) : undefined
	});
	const groups = opts.group ? groupActivityByContact(items, 3, size) : null;
	const shown = groups ? groups.flatMap((g) => g.items) : items;
	return {
		items: groups ? [] : items,
		groups,
		extras: await activityExtras(db, shown),
		size,
		sizes: FEED_SIZES,
		types: opts.types,
		period: opts.period,
		group: opts.group,
		typeOptions: CONTACT_ACTIVITY_TYPES.map((t) => ({ key: t, label: ACTIVITY_TYPE_LABELS[t] }))
	};
}

/** The "Overview for: …" chip — the active filter in words (null = unfiltered). */
function scopeLabel(
	f: ReturnType<typeof parseContactsFilter>,
	named: { groups: { id: number; name: string }[]; company: string | null; pipeline: string | null; delivery: string[]; metrics: string[] }
): string | null {
	const group = (id: number) => named.groups.find((g) => g.id === id)?.name ?? `#${id}`;
	const parts: string[] = [];
	if (f.q) parts.push(`“${f.q}”`);
	if (f.status !== defaultContactsStatus(f.archived)) parts.push(f.status === 'all' ? 'incl. unsubscribed' : f.status);
	if (f.source) parts.push(`source ${f.source}`);
	if (f.company) parts.push(`company ${f.company}`);
	if (named.company) parts.push(`company ${named.company}`);
	if (f.addedFrom || f.addedTo) parts.push(`added ${f.addedFrom || '…'} – ${f.addedTo || 'today'}`);
	if (f.inGroup) parts.push(`in ${group(f.inGroup)}`);
	if (f.notInGroup) parts.push(`not in ${group(f.notInGroup)}`);
	if (f.visited) parts.push(`visited ${f.visited}`);
	if (f.site !== 'all') parts.push(f.site === 'any' ? 'has site activity' : 'no site activity');
	if (f.hasCompany) parts.push(f.hasCompany === 'yes' ? 'has a company' : 'no company');
	if (f.tier) parts.push(`tier ${f.tier}`);
	else if (f.tiers?.length) parts.push(`tier ${f.tiers.join(' or ')}`);
	if (f.openedDays) parts.push(`opened in ${f.openedDays}d`);
	if (f.neverOpened) parts.push('never opened');
	if (f.openedN && f.openedOf) parts.push(`opened ${f.openedN} of last ${f.openedOf}`);
	if (named.pipeline) parts.push(named.pipeline);
	parts.push(...named.delivery, ...named.metrics);
	if (f.unsubFrom) parts.push(`unsubscribed since ${f.unsubFrom}`);
	if (f.cooledDays) parts.push(`going cold (${f.cooledDays}d)`);
	if (f.awaiting) parts.push(f.awaitingDays ? `awaiting reply > ${f.awaitingDays}d` : 'awaiting reply');
	if (f.noList) parts.push('in no list');
	if (f.archived) parts.push(f.archived === 'archived' ? 'archived' : 'incl. archived');
	return parts.length ? parts.join(' · ') : null;
}

/** #886: whether the report parser takes this condition on its own. */
function reportTakes(rule: { field: string; op: string; value?: string; value2?: string }): boolean {
	try {
		parseReportSpec({ ...defaultSpec('contacts'), filters: { match: 'all', rules: [rule] } });
		return true;
	} catch {
		return false;
	}
}

/** #886: the filters a report can't use, in words (`filterToRules` → `unmapped`). */
const UNMAPPED_WORDS: Record<string, string> = {
	search: 'search',
	status: 'status "pending"',
	company: 'company name',
	site: 'site activity',
	opened_n: 'opened some of the last emails',
	campaign: 'a campaign',
	hygiene: 'address check',
	archived: 'archived',
	unsub_from: 'unsubscribed since',
	cooled_days: 'going cold',
	awaiting: 'awaiting reply',
	no_list: 'in no list'
};

/** "Save this view as a segment" (live when the filter maps to rules) + "Create report from this". */
function overviewActions(filter: ReturnType<typeof parseContactsFilter>, period: PeriodKey) {
	const { rules, unmapped } = filterToRules(filter);
	// #825: a report's filters are rules; a rule-based segment as In / Not in group can't be one
	// (the report would count a different set than the table), so it is refused instead.
	if (unmapped.includes(RULES_IN_GROUP) || unmapped.includes(RULES_NOT_IN_GROUP)) {
		return {
			live: false,
			unmapped,
			reportHref: null,
			reportBlocked: "A report can't filter by a rule-based segment in In group or Not in group. Remove that filter to create a report."
		};
	}
	// Live only when the rules pass the editor's check (`saveView` runs it again).
	const live = rules.length > 0 && unmapped.length === 0 && checkSegmentRules(JSON.stringify({ match: 'all', rules })).ok;
	// #886: a report can't filter by a score (its spec refuses score rules). Opening the builder
	// without the filters would show everyone the other filters leave out, so it is refused instead.
	if (rules.some((r) => r.field === 'score_value' || r.field === 'score_band')) {
		return { live, unmapped, reportHref: null, reportBlocked: "A report can't filter by a score or a score band. Remove that filter to create a report." };
	}
	// #886: a filter that can't become a condition (search, company name, …) would be left out of the
	// report, which would then show more people than the table: refused too.
	if (unmapped.length) {
		return { live, unmapped, reportHref: null, reportBlocked: `A report can't use these filters: ${unmapped.map((k) => UNMAPPED_WORDS[k] ?? k).join(', ')}. Remove them to create a report.` };
	}
	let reportHref: string | null = null;
	try {
		const spec = parseReportSpec({ ...defaultSpec('contacts'), filters: { match: 'all', rules }, timeRange: { preset: period } });
		reportHref = `/reports/new?spec=${encodeSpec(spec)}`;
	} catch {
		// #886: a rule the report parser refuses: never the builder without the filters (it would
		// show more people than the table).
		const named = [...new Set(rules.filter((r) => !reportTakes(r)).map((r) => (r.field === 'form_submitted' ? 'form' : (RULE_KINDS.find((k) => k.field === r.field)?.label ?? r.field))))];
		return { live, unmapped, reportHref: null, reportBlocked: named.length ? `A report can't use these filters: ${named.join(', ')}. Remove them to create a report.` : "A report can't use one of these filters. Remove it to create a report." };
	}
	return { live, unmapped, reportHref, reportBlocked: null };
}

/** #872: the refusal when a review's save names an existing group. */
function reviewNameTaken(name: string): string {
	return `A group named “${name}” already exists. Pick a different name: this save only creates a new segment.`;
}

/**
 * #872: a snapshot saved from a Business review next step. Create-only: the new segment row is
 * inserted under exactly `name` (one statement, refused if any group has the name, ignoring case,
 * so a race can't join one), then the table's contacts are added to that row by its id. It is the
 * same bare row an ordinary new snapshot segment gets (`ensureGroup`), and members are added the
 * same way (`bulkAddToGroup`); a brand new segment has no automations yet.
 */
async function reviewSnapshot(db: D1Database, data: FormData, name: string) {
	let query;
	try {
		query = await contactsFilterQuery(db, data);
	} catch (e) {
		if (e instanceof FilterTooBigError) return fail(400, { bulkError: e.message, viewSaved: true });
		throw e;
	}
	const sel = await resolveSelection(db, { query });
	if (!sel.ok) return fail(400, { bulkError: sel.error, viewSaved: true });
	const group = await db
		.prepare(
			`INSERT INTO lists (name, kind) SELECT ?1, 'segment'
			 WHERE NOT EXISTS (SELECT 1 FROM lists WHERE name = ?1 COLLATE NOCASE)
			 RETURNING id, name, kind, rules`
		)
		.bind(name)
		.first<{ id: number; name: string; kind: string; rules: string | null }>();
	if (!group) return fail(400, { bulkError: reviewNameTaken(name), viewSaved: true });
	const out = await bulkAddToGroup(db, sel, group);
	if (!out.ok) return fail(out.status, { bulkError: out.error, viewSaved: true });
	return { bulkSuccess: out.message, affected: out.affected, skipped: out.skipped, bulkHref: null, viewSaved: true };
}

/** #835: a saved-view action's result as the page's form data. */
function viewOutcome(r: ViewResult) {
	return r.ok ? { viewMessage: r.message, viewId: r.id } : fail(r.status, { viewError: r.error });
}

async function bulk(event: RequestEvent, action: BulkFormAction) {
	return bulkForm(event, await event.request.formData(), action);
}

async function bulkForm(event: RequestEvent, data: FormData, action: BulkFormAction) {
	const db = getDB(event);
	const out = await runBulkForm(db, data, action, {
		query: () => contactsFilterQuery(db, data),
		// #870: "all matching" with `in` naming a segment resolves through its rules; an enroll
		// through a broken one is refused (checked rows are not).
		ruleGroups: () => [parseContactsFilter(data).inGroup],
		postmark: await getMailProvider(db, event.platform?.env),
		actor: event.locals?.user?.github_login
	});
	if (!out.ok) return fail(out.status, { bulkError: out.error });
	// #808: a tag really taken off → "Tag is removed" start triggers.
	if (out.removedTag) await fireTagRemovedTriggers(db, out.removedTag.id, out.removedTag.contactIds);
	return { bulkSuccess: out.message, affected: out.affected, skipped: out.skipped, bulkHref: out.href ?? null };
}

export const actions: Actions = {
	// Explicitly create an empty list/segment/tag (#51). Kind-validated — companies are
	// derived from contacts.company and can't be hand-created (kind-leak rule, checklist §4).
	createGroup: async (event) => {
		const db = getDB(event);
		const data = await event.request.formData();
		const kind = String(data.get('kind') ?? '');
		const name = String(data.get('name') ?? '').trim();
		if (kind !== 'list' && kind !== 'segment' && kind !== 'tag') {
			return fail(400, { groupError: 'Invalid group type.' });
		}
		if (!name) return fail(400, { groupError: 'Enter a name.' });
		if (name.length > 60) return fail(400, { groupError: 'Name is too long (60 chars max).' });

		const existing = await db
			.prepare('SELECT id FROM lists WHERE name = ? AND kind = ?')
			.bind(name, kind)
			.first<{ id: number }>();
		if (existing) return fail(400, { groupError: `A ${kind} named “${name}” already exists.` });

		const description = String(data.get('description') ?? '').trim().slice(0, 500) || null;
		const origin = String(data.get('origin') ?? '').trim().slice(0, 500) || null;
		const created = await db
			.prepare('INSERT INTO lists (name, kind, description, origin) VALUES (?, ?, ?, ?) RETURNING id')
			.bind(name, kind, description, origin)
			.first<{ id: number }>();
		// #826: "Build with rules" lands on the new segment with the rule editor open.
		if (kind === 'segment' && data.get('build') === 'rules') redirect(303, `/lists/${created!.id}?rules=open`);
		// #822: the banner links the new group and offers an import into it.
		return { groupOk: true, groupCreated: { id: created!.id, name, kind: kind as 'list' | 'segment' | 'tag' } };
	},

	// #306: the import modal's Hygiene preview — the file's email column only, nothing written.
	importPreview: async (event) => {
		const data = await event.request.formData();
		const file = data.get('file');
		const emailCol = String(data.get('email_col') ?? '');
		if (!(file instanceof File) || file.size === 0 || !emailCol) {
			return fail(400, { previewError: 'Choose a CSV file and its email column.' });
		}
		const parsed = Papa.parse<Record<string, string>>(await file.text(), { header: true, skipEmptyLines: true, transform: unguardCsvCell });
		const emails = parsed.data.map((r) => String(r[emailCol] ?? ''));
		// #884: what the Subscribed column says, and how many new addresses opted out before.
		const subscription = await importSubscriptionPreview(getDB(event), parsed.data, emailCol, String(data.get('subscribed_col') ?? ''));
		return { preview: { ...(await previewImportHygiene(emails)), subscription } };
	},

	import: async (event) => {
		const db = getDB(event);
		const data = await event.request.formData();

		const file = data.get('file');
		const emailCol = String(data.get('email_col') ?? '');
		const nameCol = String(data.get('name_col') ?? '');
		const firstCol = String(data.get('first_col') ?? '');
		const lastCol = String(data.get('last_col') ?? '');
		const companyCol = String(data.get('company_col') ?? '');
		// #884: an optional Subscribed column (new contacts only; never turns anyone back on).
		const subscribedCol = String(data.get('subscribed_col') ?? '');
		const splitName = !!data.get('split_name'); // derive first/last from the name column

		if (!(file instanceof File) || file.size === 0) {
			return fail(400, { error: 'Please choose a CSV file.' });
		}
		if (!emailCol) {
			return fail(400, { error: 'Select which column holds the email address.' });
		}
		// #822: the targets (a list or a hand-picked segment, plus an optional second segment),
		// checked before anything is written. A refused target fails the whole import.
		const mainPlan = await planMainTarget(db, data);
		if (!mainPlan.ok) return fail(400, { error: mainPlan.error });
		let alsoPlan = await planAlsoSegment(db, data);
		if (alsoPlan && !alsoPlan.ok) return fail(400, { error: alsoPlan.error });
		if (alsoPlan?.ok && samePlan(mainPlan.plan, alsoPlan.plan)) alsoPlan = null;
		// #306: accepted typo fixes, and what to do with no-MX / disposable rows.
		const fixes = parseFixes(data.get('fixes'));
		const invalidMode = parseInvalidMode(data.get('invalid_mode'));

		const text = await file.text();
		const parsed = Papa.parse<Record<string, string>>(text, {
			header: true,
			skipEmptyLines: true,
			transform: unguardCsvCell
		});
		if (parsed.errors.length && parsed.data.length === 0) {
			return fail(400, { error: `Could not parse CSV: ${parsed.errors[0].message}` });
		}

		const seen = new Set<string>();
		let invalid = 0;
		let duplicates = 0;
		type Row = { email: string; name: string; first: string; last: string; company: string; subscribedCell: string | null };
		let rows: Row[] = [];

		let fixed = 0;
		for (const r of parsed.data) {
			let email = String(r[emailCol] ?? '')
				.trim()
				.toLowerCase();
			const fix = fixes.get(email);
			if (fix) {
				email = fix;
				fixed++;
			}
			if (!isEmail(email)) {
				invalid++;
				continue;
			}
			if (seen.has(email)) {
				duplicates++;
				continue;
			}
			seen.add(email);
			const name = nameCol ? String(r[nameCol] ?? '').trim() : '';
			let first = firstCol ? String(r[firstCol] ?? '').trim() : '';
			let last = lastCol ? String(r[lastCol] ?? '').trim() : '';
			// Split a single full-name column into first/last when asked (and not already mapped).
			if (splitName && name && !first && !last) {
				const parts = name.split(/\s+/).filter(Boolean);
				first = parts[0] ?? '';
				last = parts.slice(1).join(' ');
			}
			const company = companyCol ? String(r[companyCol] ?? '').trim() : '';
			rows.push({ email, name, first, last, company, subscribedCell: subscribedCol ? String(r[subscribedCol] ?? '') : null });
		}

		// #306: hygiene per address. Invalid (no MX / disposable) rows are skipped, or imported
		// as unsubscribed (new contacts only) and tagged `hygiene:invalid` — the importer's choice.
		const { byEmail, unchecked } = await hygieneForEmails(rows.map((r) => r.email));
		const hygiene = { ...countHygiene(byEmail.values(), unchecked), fixed, skipped: 0, mode: invalidMode };
		if (invalidMode === 'skip') {
			const before = rows.length;
			rows = rows.filter((r) => !hygieneInvalid(byEmail.get(r.email)!));
			hygiene.skipped = before - rows.length;
		}

		if (rows.length === 0) {
			return fail(400, { error: hygiene.skipped ? 'Every address failed the hygiene check — nothing imported.' : 'No valid email addresses found in that file.' });
		}

		// Resolve (or create) the targets (#822).
		const resolved = await resolveTargets(db, mainPlan.plan, alsoPlan?.ok ? alsoPlan.plan : null);
		if (!resolved.ok) return fail(400, { error: resolved.error });
		const { target, also } = resolved;
		const targets = also ? [target, also] : [target];
		const listName = target.name;

		// `subscribed` applies to new contacts only — an existing one keeps its status.
		const upsert = db.prepare(
			`INSERT INTO contacts (email, name, first_name, last_name, company, source, subscribed, added_via)
			 VALUES (?, ?, ?, ?, ?, ?, ?, 'import')
			 ON CONFLICT(email) DO UPDATE SET
			   name = COALESCE(NULLIF(excluded.name, ''), contacts.name),
			   first_name = COALESCE(NULLIF(excluded.first_name, ''), contacts.first_name),
			   last_name = COALESCE(NULLIF(excluded.last_name, ''), contacts.last_name),
			   company = COALESCE(NULLIF(excluded.company, ''), contacts.company)`
		);
		const link = db.prepare(
			`INSERT OR IGNORE INTO list_members (list_id, contact_id)
			 SELECT ?, id FROM contacts WHERE email = ? RETURNING contact_id`
		);
		// #806: per target, the contacts whose membership row is new (and their emails).
		const joined = targets.map(() => ({ ids: [] as number[], emails: [] as string[] }));

		// Count how many of these emails already exist (before the upsert) → updated vs new.
		let updated = 0;
		// #808: "Field changes" on the name / company columns an import may overwrite: the
		// existing contacts' values before, only when a live trigger watches one of them.
		// A failure here never stops the import: it only means no "Field changes" starts.
		const watched = await anyWatching(db, STANDARD_WATCH_FIELDS.filter((f) => f.column).map((f) => f.key)).catch((e) => {
			console.error('field change watch (import) failed:', e instanceof Error ? e.message : e);
			return false;
		});
		const before = new Map<number, WatchValues>();
		for (const part of chunk(rows.map((r) => r.email), 100)) {
			const placeholders = part.map(() => '?').join(',');
			const res = await db
				.prepare(`SELECT id FROM contacts WHERE email IN (${placeholders})`)
				.bind(...part)
				.all<{ id: number }>();
			updated += res.results.length;
			if (watched) {
				try {
					for (const [id, v] of await watchSnapshots(db, res.results.map((r) => r.id))) before.set(id, v);
				} catch (e) {
					console.error('field change snapshot (import) failed:', e instanceof Error ? e.message : e);
				}
			}
		}
		const added = rows.length - updated;
		// #884: a new address that opted out before (and was deleted) stays unsubscribed; a mapped
		// Subscribed column must clearly say subscribed. Existing contacts keep their status.
		const existingSet = await existingEmails(db, rows.map((r) => r.email));
		const prior = await priorOptOuts(db, rows.map((r) => r.email).filter((e) => !existingSet.has(e)));
		const subscribedFor = (r: Row) => newContactSubscribed(r.subscribedCell, prior.has(r.email), hygieneInvalid(byEmail.get(r.email)!));
		const newRows = rows.filter((r) => !existingSet.has(r.email));
		const subscription = {
			keptUnsubscribed: newRows.filter((r) => prior.has(r.email)).length,
			unsubscribedByColumn: subscribedCol ? newRows.filter((r) => !prior.has(r.email) && parseSubscribedCell(r.subscribedCell) !== 'yes').length : 0
		};
		// #891: the result's first line: how many new contacts came in unsubscribed, and why.
		const unsubscribed = unsubscribedWhy(
			newRows.map((r) => ({
				invalid: hygieneInvalid(byEmail.get(r.email)!),
				prior: prior.has(r.email),
				columnNo: !!subscribedCol && parseSubscribedCell(r.subscribedCell) !== 'yes'
			}))
		);

		const source = file.name.slice(0, 120);
		for (const part of chunk(rows, 50)) {
			await db.batch(
				part.map((r) =>
					upsert.bind(r.email, r.name, r.first, r.last, r.company, source, subscribedFor(r))
				)
			);
			for (let t = 0; t < targets.length; t++) {
				const res = await db.batch(part.map((r) => link.bind(targets[t].id, r.email)));
				res.forEach((r, i) => {
					for (const x of (r.results ?? []) as { contact_id: number }[]) {
						joined[t].ids.push(x.contact_id);
						joined[t].emails.push(part[i].email);
					}
				});
			}
		}

		// Best-effort inside (never throws); at most FIELD_CHANGE_INLINE_MAX starts per trigger here,
		// the rest wait for the heartbeat.
		if (before.size) await fireWatchedChanges(db, before);

		// Hygiene before auto-enroll, so a new invalid contact is already unsubscribed (enroll skips it).
		try {
			await recordForEmails(db, byEmail, rows.map((r) => r.email));
		} catch (e) {
			console.error('hygiene (import) failed:', e);
		}

		// Auto-enroll into any active list_added automation on each target (best-effort). A list
		// passes every row, as before; a segment only the contacts who just joined it (#822), so a
		// re-import never starts anything for people already in the segment.
		for (let t = 0; t < targets.length; t++) {
			const emails = targets[t].kind === 'list' ? rows.map((r) => r.email) : joined[t].emails;
			try {
				// A second call for the also-segment is safe: one automation triggered by both groups
				// can't start a contact twice (one active pass per automation, one pending row per
				// contact, a restart inside the restart window is ignored), and a contact this group
				// really added can still restart a pass the first call left alone.
				await autoEnrollByEmails(db, targets[t].id, emails, { added: joined[t].ids });
			} catch (e) {
				console.error('auto-enroll (import) failed:', e);
			}
		}

		// Sync company-group membership (#47) for imported rows that carried a company.
		if (companyCol) {
			const withCompany = rows.filter((r) => r.company);
			if (withCompany.length) {
				const byEmail = new Map(withCompany.map((r) => [r.email, r.company]));
				for (const part of chunk([...byEmail.keys()], 100)) {
					const placeholders = part.map(() => '?').join(',');
					const ids = await db
						.prepare(`SELECT id, email FROM contacts WHERE email IN (${placeholders})`)
						.bind(...part)
						.all<{ id: number; email: string }>();
					for (const c of ids.results) {
						try {
							await syncCompanyMembership(db, c.id, byEmail.get(c.email) ?? null, { prune: false });
						} catch (e) {
							console.error('company sync (import) failed:', e);
						}
					}
				}
				// #836: empty company groups are pruned once for the whole import.
				try {
					await pruneEmptyCompanies(db);
				} catch (e) {
					console.error('company prune (import) failed:', e);
				}
			}
		}

		const summary = (g: ImportGroup, t: number) => ({
			id: g.id,
			name: g.name,
			kind: g.kind,
			joined: joined[t].ids.length,
			already: rows.length - joined[t].ids.length
		});
		return {
			success: true,
			imported: rows.length,
			added,
			updated,
			invalid,
			duplicates,
			listName,
			target: summary(target, 0),
			also: also ? summary(also, 1) : null,
			hygiene,
			subscription,
			unsubscribed
		};
	},

	addManual: async (event) => {
		const db = getDB(event);
		const data = await event.request.formData();
		const raw = String(data.get('emails') ?? '');
		const listName = String(data.get('list_name') ?? '').trim();
		const source = String(data.get('source') ?? '').trim() || 'manual';

		const seen = new Set<string>();
		let invalid = 0;
		let duplicates = 0;
		type Row = { email: string; name: string; first: string; last: string };
		const rows: Row[] = [];

		// Accept one per line: "email", "email, Name", or "Name <email>".
		for (const lineRaw of raw.split(/\r?\n/)) {
			const line = lineRaw.trim();
			if (!line) continue;
			let email = '';
			let name = '';
			const angle = line.match(/^(.*?)<([^>]+)>$/);
			if (angle) {
				name = angle[1].trim().replace(/^["']|["']$/g, '');
				email = angle[2].trim();
			} else if (line.includes(',')) {
				const [a, b] = line.split(',');
				if (isEmail(a.trim())) {
					email = a.trim();
					name = (b ?? '').trim();
				} else if (isEmail((b ?? '').trim())) {
					email = b.trim();
					name = a.trim();
				} else {
					email = a.trim();
				}
			} else {
				email = line;
			}
			email = email.toLowerCase();
			if (!isEmail(email)) {
				invalid++;
				continue;
			}
			if (seen.has(email)) {
				duplicates++;
				continue;
			}
			seen.add(email);
			const parts = name.split(/\s+/).filter(Boolean);
			rows.push({ email, name, first: parts[0] ?? '', last: parts.slice(1).join(' ') });
		}

		if (rows.length === 0) {
			return fail(400, { manualError: 'Enter at least one valid email address.' });
		}

		let listId: number | null = null;
		if (listName) {
			let list = await db
				.prepare("SELECT id FROM lists WHERE name = ? AND kind = 'list'")
				.bind(listName)
				.first<{ id: number }>();
			if (!list) {
				list = (await db
					.prepare("INSERT INTO lists (name, kind) VALUES (?, 'list') RETURNING id")
					.bind(listName)
					.first<{ id: number }>())!;
			}
			listId = list.id;
		}

		// #884: a new address that opted out before (and was deleted) is added unsubscribed.
		const manualExisting = await existingEmails(db, rows.map((r) => r.email));
		const manualPrior = await priorOptOuts(db, rows.map((r) => r.email).filter((e) => !manualExisting.has(e)));
		// #891: checked before the write, so a new address with no mail server (or a throwaway one) is
		// added unsubscribed, as an import does by default.
		const { byEmail, unchecked } = await hygieneForEmails(rows.map((r) => r.email));
		const manualInvalid = (email: string) => {
			const h = byEmail.get(email);
			return !!h && hygieneInvalid(h);
		};
		const upsert = db.prepare(
			`INSERT INTO contacts (email, name, first_name, last_name, source, added_via, subscribed)
			 VALUES (?, ?, ?, ?, ?, 'manual', ?)
			 ON CONFLICT(email) DO UPDATE SET
			   name = COALESCE(NULLIF(excluded.name, ''), contacts.name),
			   first_name = COALESCE(NULLIF(excluded.first_name, ''), contacts.first_name),
			   last_name = COALESCE(NULLIF(excluded.last_name, ''), contacts.last_name)`
		);
		const link = db.prepare(
			`INSERT OR IGNORE INTO list_members (list_id, contact_id)
			 SELECT ?, id FROM contacts WHERE email = ? RETURNING contact_id`
		);
		const joined: number[] = []; // #806: contacts whose membership row is new
		// #808: "Field changes" on the name columns this may overwrite (existing contacts only).
		const before = new Map<number, WatchValues>();
		try {
			if (await anyWatching(db, ['contact:name', 'contact:first_name', 'contact:last_name'])) {
				for (const part of chunk(rows.map((r) => r.email), 100)) {
					const ids = await db.prepare(`SELECT id FROM contacts WHERE email IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(part)).all<{ id: number }>();
					for (const [id, v] of await watchSnapshots(db, ids.results.map((r) => r.id))) before.set(id, v);
				}
			}
		} catch (e) {
			console.error('field change snapshot (manual add) failed:', e instanceof Error ? e.message : e);
			before.clear();
		}
		for (const part of chunk(rows, 50)) {
			await db.batch(part.map((r) => upsert.bind(r.email, r.name, r.first, r.last, source, manualPrior.has(r.email) || manualInvalid(r.email) ? 0 : 1)));
			if (listId) {
				const res = await db.batch(part.map((r) => link.bind(listId, r.email)));
				for (const r of res) joined.push(...((r.results ?? []) as { contact_id: number }[]).map((x) => x.contact_id));
			}
		}

		if (before.size) await fireWatchedChanges(db, before);

		// #306: hygiene — stored and tagged, never a reject; typo suggestions go in the banner.
		try {
			await recordForEmails(db, byEmail, rows.map((r) => r.email));
		} catch (e) {
			console.error('hygiene (manual add) failed:', e);
		}
		const hygiene = {
			...countHygiene(byEmail.values(), unchecked),
			suggestions: [...byEmail.values()]
				.filter((h) => h.suggestion)
				.slice(0, 10)
				.map((h) => ({ email: h.email, suggestion: h.suggestion! }))
		};

		if (listId) {
			try {
				await autoEnrollByEmails(db, listId, rows.map((r) => r.email), { added: joined });
			} catch (e) {
				console.error('auto-enroll (manual add) failed:', e);
			}
		}

		// #891: why new contacts came in unsubscribed, and links to everyone here who is unsubscribed
		// (an existing contact keeps their status), since Contacts hides unsubscribed people.
		const unsubscribed = unsubscribedWhy(
			rows.filter((r) => !manualExisting.has(r.email)).map((r) => ({ invalid: manualInvalid(r.email), prior: manualPrior.has(r.email), columnNo: false }))
		);
		const keptPeople = await keptUnsubscribedPeople(db, rows.map((r) => r.email));

		return {
			manualSuccess: true,
			added: rows.length,
			invalid,
			duplicates,
			listName: listName || null,
			hygiene,
			keptUnsubscribed: manualPrior.size,
			unsubscribed,
			keptPeople,
			stayedUnsubscribed: Math.max(0, keptPeople.people.length + keptPeople.more - unsubscribed.total)
		};
	},

	// Bulk bar (#214): every action takes the checked rows or `all=1` + the current filter,
	// and reports through the same banner. Shared logic in $lib/server/contact-bulk.
	addToList: (event) => bulk(event, 'add_list'),
	removeFromList: (event) => bulk(event, 'remove_list'),
	addToSegment: (event) => bulk(event, 'add_segment'),
	// Tag = list with kind='tag'; fires list_added autos. `snapshot:approved` is refused (#110).
	bulkTag: (event) => bulk(event, 'add_tag'),
	removeTag: (event) => bulk(event, 'remove_tag'),
	// Enroll hand-picked contacts into an active automation (#97).
	addToAutomation: (event) => bulk(event, 'enroll'),
	// Permanent delete with the shared cascade rules (deleteContactsByIds): events/recipients
	// cleared, replies + unsubscribes kept with contact_id nulled. "All matching" needs a typed
	// `delete` confirmation.
	deleteContacts: (event) => bulk(event, 'delete'),
	// #280: archive (active view) / restore (archived view) — `archived` rides the filter params.
	archiveContacts: (event) => bulk(event, 'archive'),
	restoreContacts: (event) => bulk(event, 'restore'),
	// #279: unsubscribe (reason `operator (bulk)`, active passes cancelled, optional Postmark
	// suppression) / resubscribe (#884: manual suppressions are lifted; bounces and complaints stay).
	bulkUnsubscribe: (event) => bulk(event, 'unsubscribe'),
	bulkResubscribe: (event) => bulk(event, 'resubscribe'),
	// #460: set / clear the engagement tier override on the selection.
	bulkSetTier: (event) => bulk(event, 'set_tier'),
	// #884: hide the "opted out before" notice. Changes no contact.
	dismissEarlierOptOuts: async (event) => {
		const user = event.locals?.user ?? null;
		if (user?.role !== 'admin') return fail(403, { groupError: 'Only admins can dismiss this notice.' });
		await dismissEarlierOptOuts(getDB(event), user.id);
		return { earlierDismissed: true as const };
	},
	// #467: ± points on a score for the selection (admin only — like the contact page's Adjust).
	bulkAdjustScore: async (event) => {
		if (event.locals?.user?.role !== 'admin') return fail(403, { bulkError: 'Only admins can adjust scores.' });
		return bulk(event, 'adjust_score');
	},

	// #423: the Overview feed's size — the same app_state setting as the dashboard's feed.
	feedSize: async (event) => {
		const data = await event.request.formData();
		const ok = await setFeedSize(getDB(event), Number(data.get('size')));
		if (!ok) return fail(400, { bulkError: 'Pick 25, 50 or 100.' });
		return { ok: true };
	},

	// #423: "Save this view as a segment". A filter that maps fully to rules becomes a live
	// (dynamic) segment; anything else is a hand-picked snapshot through the bulk add path.
	saveView: async (event) => {
		const db = getDB(event);
		const data = await event.request.formData();
		const name = String(data.get('new_segment') ?? '').trim();
		if (!name) return fail(400, { bulkError: 'Name the segment.', viewSaved: true });
		if (name.length > 60) return fail(400, { bulkError: 'Name is too long (60 chars max).', viewSaved: true });
		// #872 / #875: a name of digits only is refused for every save, so it can never be read as a
		// group id (the snapshot path also looks the typed name up as a name only, `byName`).
		if (/^\d+$/.test(name)) return fail(400, { bulkError: 'Use a name with letters in it, not only digits.', viewSaved: true });
		// #872: a save opened from a Business review next step never joins an existing group (which
		// would add people to it and start its automations): any list, segment or tag with this name,
		// ignoring case, refuses it before anything is read or written. Other saves are unchanged.
		const fromReview = data.get(FROM_REVIEW_FIELD) === '1';
		if (fromReview) {
			const clash = await db.prepare(`SELECT id FROM lists WHERE name = ? COLLATE NOCASE LIMIT 1`).bind(name).first();
			if (clash) return fail(400, { bulkError: reviewNameTaken(name), viewSaved: true });
		}
		// #825: resolved first, so a rule-based segment in `in` / `notin` is seen as one (unmapped:
		// saved as a snapshot of the table's own query, never as a `list` rule that misses it).
		const filter = await resolveContactsFilter(db, parseContactsFilter(data));
		const { rules, unmapped } = filterToRules(filter);
		if (data.get('live') === '1' && rules.length && !unmapped.length) {
			const taken = await db.prepare(`SELECT id FROM lists WHERE name = ? AND kind = 'segment'`).bind(name).first();
			if (taken) return fail(400, { bulkError: `A segment named “${name}” already exists.`, viewSaved: true });
			// #825: the same check as saving rules in the editor (never store rules it would refuse).
			// #839: with the database, so a rule-based segment named by a condition is refused too.
			const checked = await checkSegmentRulesIn(db, JSON.stringify({ match: 'all', rules } satisfies SegmentRules));
			if (!checked.ok) return fail(400, { bulkError: `${checked.error} Save this view as a snapshot instead.`, viewSaved: true });
			const set = checked.rules;
			const row = await db
				.prepare(`INSERT INTO lists (name, kind, rules, description) VALUES (?, 'segment', ?, ?) RETURNING id`)
				.bind(name, checked.json, 'Saved from the contacts overview')
				.first<{ id: number }>();
			if (!row) return fail(500, { bulkError: 'The segment was not saved.', viewSaved: true });
			await refreshSegmentCount(db, row.id); // #825: the rail shows its count at once
			const compiled = compileSegment(set);
			const count = await db.prepare(`SELECT COUNT(*) AS n FROM (${compiled.sql})`).bind(...compiled.binds).first<{ n: number }>();
			return {
				bulkSuccess: `Saved dynamic segment “${name}” · ${(count?.n ?? 0).toLocaleString('en-US')} contacts now`,
				affected: count?.n ?? 0,
				skipped: 0,
				bulkHref: `/lists/${row.id}`,
				// #891: "Email this group" right after the save (opens Compose; nothing is sent).
				emailHref: composeForGroupHref(row.id),
				viewSaved: true
			};
		}
		data.set('all', '1');
		// #872: from the review, the snapshot only ever creates a new segment (never the bulk path's
		// name-or-id lookup, which could land on an existing group and start its automations).
		if (fromReview) {
			// The review's link always carries a filter: a marked save with none would take every
			// contact, so it is refused rather than saved.
			if (!isNarrowed(filter)) return fail(400, { bulkError: 'This save has lost its filter, so it would take every contact. Go back to the Business review and open the link again.', viewSaved: true });
			return reviewSnapshot(db, data, name);
		}
		const out = await bulkForm(event, data, 'add_segment');
		return isActionFailure(out) ? fail(out.status, { bulkError: (out.data as unknown as { bulkError: string }).bulkError, viewSaved: true }) : { ...out, viewSaved: true };
	},

	// #835: saved views. Every action checks the user on the server (contact-views.ts): a private
	// view of someone else is "View not found.", a shared one only its owner or an admin changes,
	// and only admins share or make private. Nothing here sends, schedules or enrolls.
	saveContactView: async (event) => {
		const data = await event.request.formData();
		return viewOutcome(
			await createContactView(getDB(event), event.locals?.user ?? null, {
				name: data.get('name'),
				params: data.get('params'),
				columns: data.get('columns')
			})
		);
	},
	updateContactView: async (event) => {
		const data = await event.request.formData();
		return viewOutcome(
			await updateContactView(getDB(event), event.locals?.user ?? null, {
				id: data.get('id'),
				params: data.get('params'),
				columns: data.get('columns')
			})
		);
	},
	renameContactView: async (event) => {
		const data = await event.request.formData();
		return viewOutcome(await renameContactView(getDB(event), event.locals?.user ?? null, { id: data.get('id'), name: data.get('name') }));
	},
	shareContactView: async (event) => {
		const data = await event.request.formData();
		return viewOutcome(
			await shareContactView(getDB(event), event.locals?.user ?? null, { id: data.get('id'), shared: data.get('shared') === '1' })
		);
	},
	deleteContactView: async (event) => {
		const data = await event.request.formData();
		return viewOutcome(await deleteContactView(getDB(event), event.locals?.user ?? null, { id: data.get('id') }));
	},

	// #825: the groups rail's row menu. The same server logic as /groups/[kind] (groups-bulk.ts).
	// Rename: members and admins alike, as on the Groups pages.
	renameGroup: async (event) => {
		const db = getDB(event);
		const data = await event.request.formData();
		const id = Number(data.get('id'));
		if (!Number.isInteger(id) || id <= 0) return fail(400, { groupError: 'Missing group.', groupId: 0 });
		const r = await renameGroup(db, id, String(data.get('name') ?? ''));
		if (!r.ok) return fail(400, { groupError: r.error, groupId: id });
		return { groupMessage: `Renamed to “${r.name}”.`, groupLeftover: leftoverMessage(r.leftover), groupId: id };
	},

	// Archive: admins only, lists and segments only, with the Groups pages' checks (archiveProblem).
	archiveGroup: async (event) => {
		if ((event.locals?.user ?? null)?.role !== 'admin') return fail(403, { groupError: 'Only admins can archive.', groupId: 0 });
		const db = getDB(event);
		const data = await event.request.formData();
		const id = Number(data.get('id'));
		if (!Number.isInteger(id) || id <= 0) return fail(400, { groupError: 'Missing group.', groupId: 0 });
		const kind = (await db.prepare('SELECT kind FROM lists WHERE id = ?').bind(id).first<{ kind: string }>())?.kind;
		if (!kind || !ARCHIVABLE_KINDS.includes(kind)) return fail(400, { groupError: 'Only lists and segments can be archived.', groupId: id });
		const r = await archiveGroups(db, [id], kind);
		if (!r.changed.length) {
			const why = r.skipped[0];
			return fail(400, { groupError: why ? `“${why.name}” can't be archived: ${why.reason}.` : 'Nothing was archived.', groupId: id });
		}
		return { groupMessage: `Archived “${r.changed[0].name}”. It is hidden from pickers; members and history are kept.`, groupId: id };
	},

	// Delete in place only for a small group nothing else uses (`quickDelete` in contact-groups.ts):
	// the Groups pages would not ask for a typed confirmation (planGroupDelete), no segment rule or
	// automation condition uses it and no campaign was sent to it. Otherwise the rail links to
	// /groups/<kind>, where the full warning lives. The delete and its banner are #826's shared ones.
	deleteGroup: async (event) => {
		const db = getDB(event);
		const data = await event.request.formData();
		const id = Number(data.get('id'));
		if (!Number.isInteger(id) || id <= 0) return fail(400, { groupError: 'Missing group.', groupId: 0 });
		const g = await db.prepare('SELECT kind, name FROM lists WHERE id = ?').bind(id).first<{ kind: string; name: string }>();
		if (!g) return { groupMessage: 'That group was already deleted.', groupId: id };
		if (!isManageableKind(g.kind)) return fail(400, { groupError: 'Companies come from contacts and cannot be deleted here.', groupId: id });
		const plan = await planGroupDelete(db, [id], g.kind);
		const refs = await groupRuleRefs(db, [id]);
		const campaigns = plan.groups[0]?.campaigns ?? 0;
		const why = [
			plan.members > DELETE_CONFIRM_MEMBERS ? `has more than ${DELETE_CONFIRM_MEMBERS} members` : '',
			plan.automations.length ? 'starts an automation' : '',
			refs.length ? 'is used by segment rules or automation conditions' : '',
			// #836: anything that depends on it, traced through segments.
			!refs.length && !impactIsEmpty(plan.impact) ? 'is used by segments, automations, campaigns or reports' : '',
			campaigns ? 'was sent a campaign' : ''
		].filter(Boolean);
		if (why.length) {
			const page = g.kind === 'list' ? 'Lists' : g.kind === 'segment' ? 'Segments' : 'Tags';
			return fail(400, {
				groupError: `“${g.name}” ${why.join(' and ')}. Delete it on the ${page} page, where the full warning is shown.`,
				groupId: id,
				groupHref: `/groups/${g.kind}?q=${encodeURIComponent(g.name)}`
			});
		}
		const r = await deleteGroupsConfirmed(db, [id], g.kind, '');
		if (!r.ok) return fail(400, { groupError: r.error, groupId: id });
		if (!r.result.deleted) return fail(400, { groupError: r.message, groupId: id });
		return { groupMessage: r.message, groupId: id };
	}
};
