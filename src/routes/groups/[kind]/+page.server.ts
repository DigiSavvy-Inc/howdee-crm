import { error, fail, redirect, type Actions } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { getDB } from '$lib/server/db';
import {
	ARCHIVABLE_KINDS,
	MERGEABLE_KINDS,
	archiveGroups,
	archiveProblem,
	DELETE_CONFIRM_MEMBERS,
	cleanGroupIds,
	deleteGroupsConfirmed,
	groupsGone,
	emptyGroup,
	groupRuleRefs,
	isManageableKind,
	loadArchiveChecks,
	leftoverMessage,
	mergeGroups,
	renameGroup,
	restoreGroups,
	leftOutCampaignsSql
} from '$lib/server/groups-bulk';
import { parseRules } from '$lib/server/segment-query';
import { refreshStaleSegmentCounts } from '$lib/server/segment-counts';
import { deletedParam } from '$lib/deleted-note';
import { activeContactSql } from '$lib/server/active-audience';
import { containsSql } from '$lib/server/sql-match';
import { brokenCause, loadRuleHealth } from '$lib/server/rule-health';
import { brokenCauseSummary } from '$lib/broken-segment';
import { deleteImpacts } from '$lib/server/delete-impact';
import { impactIsEmpty, type DeleteImpact } from '$lib/delete-impact';
import { loadContactViews, viewGroupIds } from '$lib/server/contact-views';
import { parseArchiveSettings } from '$lib/newsletter-archive';
import { mergeAutoPublishMessage } from '$lib/merge-auto-publish';

const KINDS: Record<string, { label: string; plural: string }> = {
	list: { label: 'List', plural: 'Lists' },
	segment: { label: 'Segment', plural: 'Segments' },
	tag: { label: 'Tag', plural: 'Tags' },
	company: { label: 'Company', plural: 'Companies' }
};

/** Typed `delete` is required past this many members (or when an automation is affected). #826: shared
 *  (groups-bulk), also with the Contacts page's groups rail (#825). */
const CONFIRM_MEMBERS = DELETE_CONFIRM_MEMBERS;

type GroupRow = {
	id: number;
	name: string;
	description: string | null;
	created_at: string;
	rules: string | null;
	count: number;
	last_used: string | null;
	campaign_count: number;
	left_out_count: number;
	archived_at: string | null;
	member_count: number | null;
};

export const load: PageServerLoad = async (event) => {
	const kind = String(event.params.kind);
	const meta = KINDS[kind];
	if (!meta) throw error(404, 'Unknown group type');

	const q = (event.url.searchParams.get('q') ?? '').trim();
	const sortParam = event.url.searchParams.get('sort');
	const sort = sortParam === 'name' || sortParam === 'created' ? sortParam : 'members';
	// #472: Active (default) | Archived view (?archived=1); only lists and segments are archived.
	const archivable = ARCHIVABLE_KINDS.includes(kind);
	const archived = archivable && event.url.searchParams.get('archived') === '1';

	const db = getDB(event);
	// #825: rules segments show their cached count; this load recounts a few stale ones first.
	// The Archived view lets its own (archived) segments be recounted too.
	let fresh = new Map<number, { count: number }>();
	let segHealth: Awaited<ReturnType<typeof loadRuleHealth>> | null = null;
	if (kind === 'segment') {
		const keep = archived
			? (await db.prepare(`SELECT id FROM lists WHERE kind = 'segment' AND archived_at IS NOT NULL`).all<{ id: number }>()).results.map((r) => r.id)
			: [];
		// #839: broken segments are counted afresh (a cached count may be from before they broke).
		segHealth = await loadRuleHealth(db);
		fresh = await refreshStaleSegmentCounts(db, { keep, broken: segHealth.brokenSegments });
	}
	const rows = await db
		.prepare(
			`SELECT l.id, l.name, l.description, l.created_at, l.rules, l.archived_at, l.member_count,
			        (SELECT COUNT(*) FROM list_members lm JOIN contacts ct ON ct.id = lm.contact_id
			           WHERE lm.list_id = l.id AND ${activeContactSql('ct')}) AS count,
			        (SELECT MAX(COALESCE(c.sent_at, c.scheduled_at, c.created_at)) FROM campaigns c WHERE c.list_id = l.id) AS last_used,
			        (SELECT COUNT(*) FROM campaigns c WHERE c.list_id = l.id
			           OR EXISTS (SELECT 1 FROM campaign_audiences ca WHERE ca.campaign_id = c.id AND ca.list_id = l.id)) AS campaign_count,
			        ${leftOutCampaignsSql('l')} AS left_out_count
			 FROM lists l
			 WHERE l.kind = ? AND (l.archived_at IS NULL) = ? AND (? = '' OR ${containsSql('l.name')})`
		)
		.bind(kind, archived ? 0 : 1, q, q) // #485: instr, no LIKE pattern cap
		.all<GroupRow>();

	// #836: rules segments with a deleted list, tag or score in their rules, or naming a segment
	// that has one ("Broken rule"); `?broken=1` shows only those.
	const health = segHealth;
	const brokenOnly = kind === 'segment' && event.url.searchParams.get('broken') === '1';
	const groups = [];
	for (const r of rows.results) {
		const dynamic = kind === 'segment' && parseRules(r.rules) !== null;
		const broken = !!health?.brokenSegments.has(r.id);
		const why = health && broken ? brokenCause(health, r.id) : null;
		if (brokenOnly && !broken) continue;
		groups.push({
			broken,
			brokenWhy: why ? brokenCauseSummary(why) : null,
			id: r.id,
			name: r.name,
			description: r.description,
			created_at: r.created_at,
			last_used: r.last_used,
			campaign_count: r.campaign_count,
			left_out_count: r.left_out_count,
			archived_at: r.archived_at,
			dynamic,
			// A rules segment never counted yet is null (the page shows a dash).
			count: dynamic ? (fresh.get(r.id)?.count ?? (broken ? null : r.member_count)) : r.count
		});
	}
	const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
	groups.sort((a, b) =>
		sort === 'name'
			? collator.compare(a.name, b.name)
			: sort === 'created'
				? b.created_at.localeCompare(a.created_at) || collator.compare(a.name, b.name)
				: (b.count ?? -1) - (a.count ?? -1) || collator.compare(a.name, b.name)
	);

	// Automations whose list_added trigger is one of these groups (for the count column and
	// the delete modal's warning). #805: any of an automation's start triggers.
	const autos = await db
		.prepare(
			`SELECT DISTINCT a.id, a.name, a.status, t.trigger_list_id FROM automation_triggers t
			 JOIN automations a ON a.id = t.automation_id
			 JOIN lists l ON l.id = t.trigger_list_id AND l.kind = ?
			 ORDER BY a.name COLLATE NOCASE, a.id`
		)
		.bind(kind)
		.all<{ id: number; name: string; status: string; trigger_list_id: number }>();

	// #836: what depends on each group (traced through segments), for the delete modal. Only
	// groups something depends on are sent.
	const impacts: Record<number, DeleteImpact> = {};
	if (isManageableKind(kind) && groups.length) {
		const list = await deleteImpacts(
			db,
			groups.map((g) => groupsGone([{ id: g.id, kind, name: g.name }]))
		);
		groups.forEach((g, i) => {
			if (!impactIsEmpty(list[i])) impacts[g.id] = list[i];
		});
	}

	// #228: segment rules / Condition steps that use these groups by id (delete modal).
	const ruleRefs = isManageableKind(kind) ? await groupRuleRefs(db, groups.map((g) => g.id)) : [];

	// #835: per saved view the user can see, the group ids it filters by (archive / delete modals).
	const viewGroups = viewGroupIds(await loadContactViews(db, event.locals?.user ?? null));

	// #472: why a group can't be archived (shown per row in the archive modal).
	const archiveBlocks: Record<number, string> = {};
	if (archivable && !archived) {
		for (const c of await loadArchiveChecks(db, groups.map((g) => g.id))) {
			const problem = archiveProblem(c);
			if (problem) archiveBlocks[c.id] = problem;
		}
	}

	return {
		kind,
		label: meta.label,
		plural: meta.plural,
		groups,
		automations: autos.results,
		ruleRefs,
		impacts,
		brokenOnly,
		brokenCount: health?.brokenSegments.size ?? 0,
		viewGroups,
		q,
		sort,
		archived,
		archivable,
		archiveBlocks,
		isAdmin: isAdmin(event),
		manageable: isManageableKind(kind),
		mergeable: MERGEABLE_KINDS.includes(kind),
		// #852: the newsletter archive's Auto-publish ids (one app_state read), for the merge modal's line.
		autoPublishIds: MERGEABLE_KINDS.includes(kind) ? await autoPublishIds(db) : [],
		confirmMembers: CONFIRM_MEMBERS,
		// #826: a group deleted from its own page lands here with its name.
		deleted: deletedParam(event.url)
	};
};

/** #852: the newsletter archive's Auto-publish ids, read as the archive reads them (one row). */
async function autoPublishIds(db: D1Database): Promise<number[]> {
	const row = await db.prepare("SELECT value FROM app_state WHERE key = 'archive_auto_groups'").first<{ value: string | null }>();
	return parseArchiveSettings(new Map([['archive_auto_groups', row?.value ?? null]])).autoGroups;
}

function plural(n: number, word: string): string {
	return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function skippedText(skipped: { name: string; reason: string }[]): string {
	return skipped.length ? ` Skipped: ${skipped.map((s) => `${s.name} (${s.reason})`).join('; ')}.` : '';
}

/** #472: archive / restore are admin-only. */
function isAdmin(event: { locals: App.Locals }): boolean {
	return (event.locals?.user ?? null)?.role === 'admin';
}

async function idsFrom(event: { request: Request }): Promise<{ data: FormData; ids: number[] }> {
	const data = await event.request.formData();
	return { data, ids: cleanGroupIds(data.getAll('id')) };
}

// Members and admins manage groups alike — same rule as before #215 (only user
// management is admin-gated).
export const actions: Actions = {
	// Create an empty group of this page's kind (#51). Companies are derived from
	// contacts.company — not hand-creatable.
	create: async (event) => {
		const db = getDB(event);
		const kind = String(event.params.kind);
		if (kind !== 'list' && kind !== 'segment' && kind !== 'tag') {
			return fail(400, { error: 'This group type cannot be created by hand.' });
		}
		const data = await event.request.formData();
		const name = String(data.get('name') ?? '').trim();
		if (!name) return fail(400, { error: 'Enter a name.' });
		if (name.length > 60) return fail(400, { error: 'Name is too long (60 chars max).' });
		const existing = await db
			.prepare('SELECT id FROM lists WHERE name = ? AND kind = ?')
			.bind(name, kind)
			.first<{ id: number }>();
		if (existing) return fail(400, { error: `A ${kind} named “${name}” already exists.` });
		const description = String(data.get('description') ?? '').trim().slice(0, 500) || null;
		const origin = String(data.get('origin') ?? '').trim().slice(0, 500) || null;
		const created = await db
			.prepare('INSERT INTO lists (name, kind, description, origin) VALUES (?, ?, ?, ?) RETURNING id')
			.bind(name, kind, description, origin)
			.first<{ id: number }>();
		// #891: a new segment opens at once, with its rule editor when it is built by rules.
		if (kind === 'segment' && created) {
			redirect(303, data.get('build') === 'hand' ? `/lists/${created.id}` : `/lists/${created.id}?rules=open`);
		}
		return { ok: true };
	},

	// #215: delete one or many groups. Typed `delete` is required when the selection holds
	// more than CONFIRM_MEMBERS members or any automation triggers from it — re-checked here.
	delete: async (event) => {
		const db = getDB(event);
		const kind = String(event.params.kind);
		if (!isManageableKind(kind)) return fail(400, { bulkError: 'That group type cannot be deleted here.' });
		const { data, ids } = await idsFrom(event);
		if (ids.length === 0) return fail(400, { bulkError: `Select at least one ${kind}.` });
		// #826: the plan, the typed-confirm rule and the banner are shared with a group's own page.
		const r = await deleteGroupsConfirmed(db, ids, kind, String(data.get('confirm') ?? ''));
		if (!r.ok) return fail(400, { bulkError: r.error });
		return { bulkMessage: r.message };
	},

	// #472: archive lists / segments (admin-only). Refused ones come back with the reason;
	// members, history and rules are untouched.
	archive: async (event) => {
		if (!isAdmin(event)) return fail(403, { bulkError: 'Only admins can archive.' });
		const db = getDB(event);
		const kind = String(event.params.kind);
		if (!ARCHIVABLE_KINDS.includes(kind)) return fail(400, { bulkError: 'Only lists and segments can be archived.' });
		const { ids } = await idsFrom(event);
		if (ids.length === 0) return fail(400, { bulkError: `Select at least one ${kind}.` });
		const r = await archiveGroups(db, ids, kind);
		return {
			bulkMessage: `Archived ${plural(r.changed.length, kind)} — hidden from pickers; members and history kept.` + skippedText(r.skipped)
		};
	},

	// #472: restore archived lists / segments exactly as they were (admin-only).
	restore: async (event) => {
		if (!isAdmin(event)) return fail(403, { bulkError: 'Only admins can restore.' });
		const db = getDB(event);
		const kind = String(event.params.kind);
		if (!ARCHIVABLE_KINDS.includes(kind)) return fail(400, { bulkError: 'Only lists and segments can be restored.' });
		const { ids } = await idsFrom(event);
		if (ids.length === 0) return fail(400, { bulkError: `Select at least one ${kind}.` });
		const r = await restoreGroups(db, ids, kind);
		return { bulkMessage: `Restored ${plural(r.changed.length, kind)}.` + skippedText(r.skipped) };
	},

	// #215: remove every member, keep the group.
	empty: async (event) => {
		const db = getDB(event);
		const kind = String(event.params.kind);
		if (!isManageableKind(kind)) return fail(400, { bulkError: 'That group type cannot be emptied here.' });
		const { ids } = await idsFrom(event);
		if (ids.length === 0) return fail(400, { bulkError: `Select at least one ${kind}.` });
		const r = await emptyGroup(db, ids, kind);
		return {
			bulkMessage:
				`Emptied ${plural(r.emptied, kind)} — removed ${plural(r.membersRemoved, 'membership')} (contacts kept).` +
				skippedText(r.skipped)
		};
	},

	// #215: rename one group (unique per kind, case-insensitive; #110 snapshot guard).
	rename: async (event) => {
		const db = getDB(event);
		const kind = String(event.params.kind);
		const data = await event.request.formData();
		const id = Number(data.get('id'));
		if (!Number.isInteger(id) || id <= 0) return fail(400, { renameError: 'Missing group.', renameId: 0 });
		const r = await renameGroup(db, id, String(data.get('name') ?? ''), kind);
		if (!r.ok) return fail(400, { renameError: r.error, renameId: id });
		return { bulkMessage: `Renamed to “${r.name}”.`, bulkLeftover: leftoverMessage(r.leftover) };
	},

	// #215: merge tags (or lists) into a kept one or a new name.
	merge: async (event) => {
		const db = getDB(event);
		const kind = String(event.params.kind);
		const { data, ids } = await idsFrom(event);
		const into = Number(data.get('into'));
		const newName = String(data.get('new_name') ?? '').trim();
		const target = newName ? { newName } : { intoId: into };
		const r = await mergeGroups(db, target, ids, kind);
		if (!r.ok) return fail(400, { mergeError: r.error });
		const repointed = r.automations + r.branches + r.refs.segments + r.refs.steps + r.refs.campaigns + r.refs.webhookKeys + r.refs.settings + r.refs.forms + r.refs.reports + r.refs.views;
		return {
			bulkMessage:
				`Merged ${r.merged.map((m) => m.name).join(', ')} into “${r.into.name}”${r.into.created ? ' (new)' : ''}: ` +
				`${plural(r.membersAdded, 'contact')} added, ${plural(r.duplicates, 'duplicate')} dropped, ` +
				`${plural(repointed, 'reference')} repointed.` +
				(mergeAutoPublishMessage(r.into.name, r.autoPublish) ? ` ${mergeAutoPublishMessage(r.into.name, r.autoPublish)}` : ''),
			bulkLeftover: leftoverMessage(r.leftover)
		};
	}
};
