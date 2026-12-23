// #215: bulk management of lists / segments / tags on /groups/[kind] — delete, merge,
// rename, empty. Contacts are never deleted. Every statement binds ≤ 40 ids (D1 caps a
// query at 100 vars).
//
// What references a group, and what each action does with it:
//  - `list_members`                 → delete / empty drop the rows; merge copies them.
//  - `automation_triggers.trigger_list_id` (#805; was `automations.trigger_list_id`) → FK.
//                                     Delete nulls it and pauses the active ones
//                                     (label "trigger deleted"); merge repoints it.
//  - `automation_steps.gate_ref_id` → list-member branch (no FK). Merge repoints; delete
//                                     turns it into a one-rule set marked invalid (#228).
//  - `campaigns.list_id`            → FK with no ON DELETE, and `list_id IS NULL` means a
//                                     1:1 send in the send log. A group a campaign was sent
//                                     to is never deleted (skipped); merge repoints it.
//  - `campaign_audiences` (#332)    → counted with campaigns (delete skips the group); merge
//                                     repoints it.
//  - Condition rule sets (`automation_steps.gate_rules`, #221) and dynamic segment rules
//    (#224) → merge repoints `list` rules; delete marks them `invalid` (#228; #836: a marked
//    rule matches nobody in a segment and counts false in a condition, the builders show
//    "Deleted list"). #836: tag rules naming a deleted tag get `DELETED_TAG`, and entry rules and
//    rules waits are marked too. Everything that depends on a deleted group (traced through
//    segments, delete-impact.ts) is paused first.
//    Tag names are rewritten (below).
//  - tag NAMES (segment `tag` rules, tag / gate / tag-on-open|click steps, campaign
//    tag-on-open|click, webhook key default tags, #812 exit goals' tag name and id) and list NAMES (webhook key default
//    list, the Luma list setting) → merge and rename rewrite them to the new name.

import { addLabel } from './automation-labels';
import { legacyMirror } from './automation-triggers';
import { DELETED_LIST, DELETED_SCORE, DELETED_STAGE, DELETED_TAG, parseGateRules, ruleScoreId, type ConditionRule } from '$lib/condition-rules';
import { compileSegment, parseRules, type SegmentRules } from './segment-query';
import { segmentAudienceSql } from './active-audience';
import { segmentRulesCount } from './segment-counts';
import { snapshot } from './snapshot';
import { cleanTagNames, legacyTagColumns, stepTagChanges } from '$lib/automation-tags';
import { parseExitRules } from '$lib/automation-flow';
import { deleteImpact } from './delete-impact';
import { emptyImpact, impactNeedsTyped, TYPED_DELETE_ERROR, type DeleteImpact } from '$lib/delete-impact';
import { DEAD_REF_LABEL, loadRuleHealth, type Gone, type RuleRef } from './rule-health';

/** The snapshot feature's release tag (#608: via the feature seam; null when not installed). */
const APPROVED_TAG = snapshot.protectedTag;

export const GROUP_CHUNK = 40;
export const MANAGEABLE_KINDS = ['list', 'segment', 'tag'] as const;
export type ManageableKind = (typeof MANAGEABLE_KINDS)[number];
/** Kinds that can be merged. Segments can't: two rule sets don't combine into one. */
export const MERGEABLE_KINDS: readonly string[] = ['list', 'tag'];
export const MAX_GROUP_NAME = 60;
/** Label put on an automation whose trigger group was deleted. */
export const TRIGGER_DELETED_LABEL = 'trigger deleted';
/** #812: label put on an automation whose exit goal's tag was deleted. */
export const GOAL_TAG_DELETED_LABEL = 'goal tag deleted';

export function isManageableKind(k: string): k is ManageableKind {
	return (MANAGEABLE_KINDS as readonly string[]).includes(k);
}

function chunk<T>(arr: T[], size = GROUP_CHUNK): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
	return out;
}

function ph(n: number): string {
	return Array.from({ length: n }, () => '?').join(', ');
}

/** Positive integer ids, deduped, in input order. */
export function cleanGroupIds(ids: unknown[]): number[] {
	const out = new Set<number>();
	for (const v of ids) {
		const n = Number(v);
		if (Number.isInteger(n) && n > 0) out.add(n);
	}
	return [...out];
}

export type GroupInfo = {
	id: number;
	name: string;
	kind: string;
	rules: string | null;
	members: number; // list_members rows (a dynamic segment has none)
	campaigns: number; // campaigns sent/scheduled to it
	dynamic: boolean;
	/** #836: draft / scheduled / sending campaigns and automations whose email topic it is (names). */
	topicUses: string | null;
};

export type TriggerAutomation = { id: number; name: string; status: string; trigger_list_id: number };

/** The groups among `ids` (unknown ids don't come back), in id order. */
export async function loadGroups(db: D1Database, rawIds: unknown[]): Promise<GroupInfo[]> {
	const out: GroupInfo[] = [];
	for (const part of chunk(cleanGroupIds(rawIds))) {
		const res = await db
			.prepare(
				`SELECT l.id, l.name, l.kind, l.rules,
				        (SELECT COUNT(*) FROM list_members lm WHERE lm.list_id = l.id) AS members,
				        (SELECT COUNT(*) FROM campaigns c WHERE c.list_id = l.id
				           OR EXISTS (SELECT 1 FROM campaign_audiences ca WHERE ca.campaign_id = c.id AND ca.list_id = l.id)) AS campaigns,
				        (SELECT GROUP_CONCAT(n, ', ') FROM (
				           SELECT '“' || COALESCE(NULLIF(c.subject, ''), 'no subject') || '”' AS n FROM campaigns c
				            WHERE c.topic_list_id = l.id AND c.status IN ('draft', 'scheduled', 'sending')
				           UNION ALL
				           SELECT a.name AS n FROM automations a WHERE a.topic_list_id = l.id
				           LIMIT 5)) AS topicUses
				 FROM lists l WHERE l.id IN (${ph(part.length)})`
			)
			.bind(...part)
			.all<Omit<GroupInfo, 'dynamic'>>();
		for (const r of res.results) {
			out.push({ ...r, dynamic: r.kind === 'segment' && parseRules(r.rules) !== null });
		}
	}
	return out.sort((a, b) => a.id - b.id);
}

/** Automations with a `list_added` trigger on one of `ids` (any status). #805: one row per
 *  (automation, list) — an automation with triggers on two of them is listed twice. */
export async function triggeringAutomations(db: D1Database, ids: number[]): Promise<TriggerAutomation[]> {
	const out: TriggerAutomation[] = [];
	for (const part of chunk(ids)) {
		const res = await db
			.prepare(
				`SELECT DISTINCT a.id, a.name, a.status, t.trigger_list_id FROM automation_triggers t JOIN automations a ON a.id = t.automation_id
				 WHERE t.trigger_list_id IN (${ph(part.length)}) ORDER BY a.name COLLATE NOCASE, a.id`
			)
			.bind(...part)
			.all<TriggerAutomation>();
		out.push(...res.results);
	}
	return out;
}

export type Skipped = { id: number; name: string; reason: string };

export type DeleteResult = {
	deleted: number;
	membersRemoved: number;
	automationsPaused: { id: number; name: string }[];
	skipped: Skipped[];
	rulesInvalidated: { segmentRules: number; conditions: number };
	/** #836: set when the delete itself failed after automations were paused (nothing deleted). */
	failed?: string;
};

/** Why a group can't be deleted, or null. */
export function deleteProblem(g: Pick<GroupInfo, 'kind' | 'campaigns'> & { topicUses?: string | null }): string | null {
	if (!isManageableKind(g.kind)) return 'derived from contacts';
	if (g.campaigns > 0) return `sent to by ${g.campaigns} campaign${g.campaigns === 1 ? '' : 's'}`;
	// #836: deleting a topic drops its opt-outs, so a later send on that topic would reach people
	// who unticked it.
	if (g.topicUses) return `it is the email topic of ${g.topicUses}; pick another topic there first`;
	return null;
}

/**
 * #805: groups about to be deleted, as start triggers: every trigger on one of them (first or
 * not) loses its list (the automation keeps the trigger, so the activation check names what to
 * fix); each such automation that was active is paused, every one gets the "trigger deleted"
 * label, and the copy of the first trigger in the old columns follows. Returns the paused ones.
 * Used by every group delete (deleteGroups: the Groups pages, a group's own page, the Contacts rail).
 */
export async function releaseTriggerGroups(db: D1Database, ids: number[]): Promise<{ id: number; name: string }[]> {
	const goalPaused = await releaseGoalTags(db, ids);
	const autos = await triggeringAutomations(db, ids);
	const autoIds = [...new Set(autos.map((a) => a.id))];
	const paused = autoIds
		.map((id) => autos.find((a) => a.id === id)!)
		.filter((a) => a.status === 'active')
		.map((a) => ({ id: a.id, name: a.name }));
	for (const part of chunk(ids)) {
		await db.prepare(`UPDATE automation_triggers SET trigger_list_id = NULL WHERE trigger_list_id IN (${ph(part.length)})`).bind(...part).run();
	}
	for (const part of chunk(autoIds)) {
		await db
			.prepare(
				`UPDATE automations
				 SET status = CASE WHEN status = 'active' THEN 'paused' ELSE status END
				 WHERE id IN (${ph(part.length)})`
			)
			.bind(...part)
			.run();
	}
	for (const id of autoIds) await legacyMirror(db, id).run();
	for (const id of autoIds) {
		// Best-effort note; an automation already at its label cap just doesn't get it.
		await addLabel(db, id, TRIGGER_DELETED_LABEL);
	}
	return [...paused, ...goalPaused.filter((g) => !paused.some((p) => p.id === g.id))];
}

/**
 * #812: tags about to be deleted that an exit goal names ("Tag is added" / "Tag is removed"): the
 * goal stays (inert: a deleted tag is never matched, so nobody is ended by it), each such
 * automation that was active is paused, and every one gets the "goal tag deleted" label; the
 * builder warns and the activation check names the tag. Returns the paused ones.
 */
async function releaseGoalTags(db: D1Database, ids: number[]): Promise<{ id: number; name: string }[]> {
	if (!ids.length) return [];
	const tags = new Map<number, string>();
	for (const part of chunk(ids)) {
		const rows = await db.prepare(`SELECT id, name FROM lists WHERE kind = 'tag' AND id IN (${ph(part.length)})`).bind(...part).all<{ id: number; name: string }>();
		for (const r of rows.results) tags.set(r.id, r.name.trim().toLowerCase());
	}
	if (!tags.size) return [];
	const names = new Set(tags.values());
	const autos = await db
		.prepare('SELECT id, name, status, exit_rules FROM automations WHERE exit_rules IS NOT NULL')
		.all<{ id: number; name: string; status: string; exit_rules: string }>();
	const hit = autos.results.filter((a) =>
		parseExitRules(a.exit_rules).some(
			(r) => (r.kind === 'tag' || r.kind === 'no_tag') && (r.tag_id ? tags.has(r.tag_id) : names.has(r.tag.trim().toLowerCase()))
		)
	);
	const paused = hit.filter((a) => a.status === 'active').map((a) => ({ id: a.id, name: a.name }));
	for (const a of hit) {
		if (a.status === 'active') await db.prepare("UPDATE automations SET status = 'paused' WHERE id = ? AND status = 'active'").bind(a.id).run();
		await addLabel(db, a.id, GOAL_TAG_DELETED_LABEL);
	}
	return paused;
}

/** #836: label put on an automation that used a deleted list, segment or tag (or a segment that does). */
export const GROUP_DELETED_LABEL = DEAD_REF_LABEL;

/** #836: what a delete of these groups removes, for the impact check. */
export function groupsGone(groups: Pick<GroupInfo, 'id' | 'kind' | 'name'>[]): Gone {
	return { groupIds: groups.map((g) => g.id), tagNames: groups.filter((g) => g.kind === 'tag').map((g) => g.name) };
}

/** #836: pause the active automations among `autos` and label all of them. Returns the paused ones. */
export async function pauseDependents(db: D1Database, autos: { id: number; name: string; status: string; parts: string[] }[], label: string): Promise<{ id: number; name: string }[]> {
	const toPause = autos.filter((a) => a.status === 'active' && a.parts.some((p) => p !== 'adjust'));
	let paused: { id: number; name: string }[] = [];
	if (toPause.length) {
		const res = await db
			.prepare(`UPDATE automations SET status = 'paused' WHERE status = 'active' AND id IN (SELECT value FROM json_each(?)) RETURNING id, name`)
			.bind(JSON.stringify(toPause.map((a) => a.id)))
			.all<{ id: number; name: string }>();
		paused = res.results;
	}
	for (const a of autos) {
		// Best-effort note; an automation already at its label cap just doesn't get it.
		await addLabel(db, a.id, label);
	}
	return paused;
}

/**
 * Delete groups. Memberships go, the group row goes (a segment's rules with it); contacts
 * are never touched. Automations triggering from a deleted group lose the trigger: the
 * active ones are paused (and returned), every one gets the "trigger deleted" label.
 * A company group, or one a campaign was sent to, is skipped with a reason. Segment and
 * Condition rules pointing at a deleted group are marked invalid (#228).
 *
 * #836: every automation that uses a deleted group, or a segment that uses one (rule-health.ts),
 * anywhere (trigger, contact conditions, Condition and wait rules, exit goals) is paused and
 * labelled FIRST. Then the rule marks, the stale counts of the affected segments and the delete
 * itself run in one batch (all or none). So a failure can leave automations paused with nothing
 * deleted (over-restricted, reported in `failed`), never a group gone with its rules unmarked.
 */
export async function deleteGroups(db: D1Database, rawIds: unknown[], kind?: string): Promise<DeleteResult> {
	const groups = await loadGroups(db, rawIds);
	const skipped: Skipped[] = [];
	const ok: GroupInfo[] = [];
	for (const g of groups) {
		const problem = kind && g.kind !== kind ? `not a ${kind}` : deleteProblem(g);
		if (problem) skipped.push({ id: g.id, name: g.name, reason: problem });
		else ok.push(g);
	}
	const ids = ok.map((g) => g.id);
	const result: DeleteResult = {
		deleted: 0,
		membersRemoved: 0,
		automationsPaused: [],
		skipped,
		rulesInvalidated: { segmentRules: 0, conditions: 0 }
	};
	if (ids.length === 0) return result;

	// 1. Pause first: what depends on the groups stops before anything is removed.
	const impact = await deleteImpact(db, groupsGone(ok));
	// An automation whose only use is a start trigger on a deleted group is paused and labelled
	// "trigger deleted" by releaseTriggerGroups below; every other dependent is handled here.
	const direct = new Set((await triggeringAutomations(db, ids)).map((a) => a.id));
	const depPaused = await pauseDependents(
		db,
		impact.automations.filter((a) => !(direct.has(a.id) && a.parts.every((p) => p === 'trigger'))),
		GROUP_DELETED_LABEL
	);
	const trigPaused = await releaseTriggerGroups(db, ids);
	result.automationsPaused = [...depPaused, ...trigPaused.filter((t) => !depPaused.some((d) => d.id === t.id))];

	// 2. Marks + stale counts + delete, in one batch.
	const marks = await groupRuleMarks(db, ids, ok.filter((g) => g.kind === 'tag').map((g) => g.name));
	const stale = impact.segments.map((sg) => sg.id).filter((id) => !marks.segmentIds.includes(id));
	const stmts: D1PreparedStatement[] = [...marks.stmts];
	if (stale.length) stmts.push(db.prepare('UPDATE lists SET member_count_at = NULL WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(stale))); // #825
	const counters: { members: number; lists: number }[] = [];
	for (const part of chunk(ids)) {
		const bind = ph(part.length);
		counters.push({ members: stmts.length, lists: stmts.length + 1 });
		stmts.push(db.prepare(`DELETE FROM list_members WHERE list_id IN (${bind})`).bind(...part));
		stmts.push(db.prepare(`DELETE FROM lists WHERE id IN (${bind})`).bind(...part));
	}
	try {
		const res = await db.batch(stmts);
		for (const c of counters) {
			result.membersRemoved += res[c.members].meta.changes ?? 0;
			result.deleted += res[c.lists].meta.changes ?? 0;
		}
		result.rulesInvalidated = { segmentRules: marks.segmentRules, conditions: marks.conditions };
	} catch (e) {
		console.error('group delete failed:', e instanceof Error ? e.message : String(e));
		result.failed = 'The delete did not go through: nothing was deleted. Automations that use it were paused; resume them once you have checked them.';
	}
	return result;
}

/** Typed `delete` is required past this many members (or when an automation is affected).
 *  Shared by /groups/[kind], a group's own page and the Contacts page's groups rail (#825). */
export const DELETE_CONFIRM_MEMBERS = 100;

export type DeletePlan = {
	groups: GroupInfo[];
	/** Stored members of the groups of this kind (a rules segment has none). */
	members: number;
	automations: TriggerAutomation[];
	/** #836: everything that depends on the groups (traced through segments). */
	impact: DeleteImpact;
	/** Typed `delete` is needed: more than DELETE_CONFIRM_MEMBERS members, an automation starts from
	 *  one, or (#836) an active automation or a scheduled campaign depends on one. */
	needsTyped: boolean;
};

/** #826: what deleting `ids` (of `kind`) would touch, and whether a typed `delete` is needed.
 *  The one rule both `/groups/[kind]` and a group's own page use. */
export async function planGroupDelete(db: D1Database, rawIds: unknown[], kind: string): Promise<DeletePlan> {
	const groups = (await loadGroups(db, rawIds)).filter((g) => g.kind === kind);
	const members = groups.reduce((n, g) => n + g.members, 0);
	const automations = await triggeringAutomations(db, groups.map((g) => g.id));
	const deletable = groups.filter((g) => !deleteProblem(g));
	const impact = deletable.length ? await deleteImpact(db, groupsGone(deletable)) : emptyImpact();
	return {
		groups,
		members,
		automations,
		impact,
		needsTyped: members > DELETE_CONFIRM_MEMBERS || automations.length > 0 || impactNeedsTyped(impact)
	};
}

function plural(n: number, word: string): string {
	return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** #826: the banner for a delete (shared by `/groups/[kind]` and a group's own page). */
export function deleteGroupsMessage(r: DeleteResult, kind: string): string {
	if (r.failed) {
		let msg = r.failed;
		if (r.automationsPaused.length) msg += ` Paused: ${r.automationsPaused.map((a) => a.name).join(', ')}.`;
		return msg;
	}
	let msg = `Deleted ${plural(r.deleted, kind)} and removed ${plural(r.membersRemoved, 'membership')} (contacts kept).`;
	const inv = r.rulesInvalidated;
	if (inv.segmentRules || inv.conditions) {
		const parts = [];
		if (inv.segmentRules) parts.push(plural(inv.segmentRules, 'segment rule'));
		if (inv.conditions) parts.push(plural(inv.conditions, 'condition'));
		msg += ` Marked ${parts.join(' and ')} as using a deleted list.`;
	}
	if (r.automationsPaused.length) {
		msg += ` Paused ${r.automationsPaused.map((a) => a.name).join(', ')}: they used it.`;
	}
	if (r.skipped.length) msg += ` Skipped: ${r.skipped.map((s) => `${s.name} (${s.reason})`).join('; ')}.`;
	return msg;
}

export type ConfirmedDelete = { ok: true; result: DeleteResult; message: string } | { ok: false; error: string };

/** #826: delete with the confirmation rule re-checked on the server (`confirm` = what was typed).
 *  #836: the check reads the database at delete time (never the page's data). */
export async function deleteGroupsConfirmed(db: D1Database, rawIds: unknown[], kind: string, confirm: string): Promise<ConfirmedDelete> {
	if (!isManageableKind(kind)) return { ok: false, error: 'That group type cannot be deleted here.' };
	if (cleanGroupIds(rawIds).length === 0) return { ok: false, error: `Select at least one ${kind}.` };
	const plan = await planGroupDelete(db, rawIds, kind);
	if (plan.needsTyped && confirm.trim().toLowerCase() !== 'delete') return { ok: false, error: TYPED_DELETE_ERROR };
	// All the ids go to deleteGroups, so one of another kind is reported "Skipped: X (not a <kind>)".
	const result = await deleteGroups(db, rawIds, kind);
	return { ok: true, result, message: deleteGroupsMessage(result, kind) };
}

// #472: archive / restore lists and segments. `lists.archived_at` (NULL = active) hides a group
// from pickers and the Groups pages; nothing else changes — members, rules, campaign history,
// triggers and rule references stay exactly as they were, so restoring is a plain un-hide.

/** Kinds that can be archived. Tags and companies are out of scope. */
export const ARCHIVABLE_KINDS: readonly string[] = ['list', 'segment'];

export type ArchiveCheck = {
	id: number;
	name: string;
	kind: string;
	public_topic: number;
	archived_at: string | null;
	liveCampaigns: number; // scheduled or sending campaigns whose audience includes it
	activeAutomations: number; // active automations triggering from it
};

/** Why a group can't be archived, or null. Sent campaigns and paused / draft automations are fine. */
export function archiveProblem(g: Pick<ArchiveCheck, 'kind' | 'public_topic' | 'archived_at' | 'liveCampaigns' | 'activeAutomations'>): string | null {
	if (!ARCHIVABLE_KINDS.includes(g.kind)) return 'only lists and segments can be archived';
	if (g.archived_at) return 'already archived';
	if (g.public_topic) return 'it is a public topic — turn the topic off first';
	if (g.liveCampaigns > 0) {
		return `audience of ${g.liveCampaigns} scheduled or sending campaign${g.liveCampaigns === 1 ? '' : 's'}`;
	}
	if (g.activeAutomations > 0) {
		return `triggers ${g.activeAutomations} active automation${g.activeAutomations === 1 ? '' : 's'}`;
	}
	return null;
}

/** What `archiveProblem` needs for the groups among `ids`, in id order. */
export async function loadArchiveChecks(db: D1Database, rawIds: unknown[]): Promise<ArchiveCheck[]> {
	const ids = cleanGroupIds(rawIds);
	const out: ArchiveCheck[] = [];
	for (const part of chunk(ids)) {
		const res = await db
			.prepare(
				`SELECT l.id, l.name, l.kind, COALESCE(l.public_topic, 0) AS public_topic, l.archived_at,
				        (SELECT COUNT(*) FROM campaigns c WHERE c.status IN ('scheduled', 'sending')
				           AND (c.list_id = l.id
				             OR EXISTS (SELECT 1 FROM campaign_audiences ca WHERE ca.campaign_id = c.id AND ca.list_id = l.id))) AS liveCampaigns
				 FROM lists l WHERE l.id IN (${ph(part.length)})`
			)
			.bind(...part)
			.all<Omit<ArchiveCheck, 'activeAutomations'>>();
		for (const r of res.results) out.push({ ...r, activeAutomations: 0 });
	}
	const autos = await triggeringAutomations(
		db,
		out.map((g) => g.id)
	);
	for (const g of out) g.activeAutomations = autos.filter((a) => a.trigger_list_id === g.id && a.status === 'active').length;
	return out.sort((a, b) => a.id - b.id);
}

export type ArchiveResult = { changed: { id: number; name: string }[]; skipped: Skipped[] };

/** Archive lists / segments. Refused ones (`archiveProblem`) come back in `skipped`. */
export async function archiveGroups(db: D1Database, rawIds: unknown[], kind?: string): Promise<ArchiveResult> {
	const result: ArchiveResult = { changed: [], skipped: [] };
	const ok: ArchiveCheck[] = [];
	for (const g of await loadArchiveChecks(db, rawIds)) {
		const problem = kind && g.kind !== kind ? `not a ${kind}` : archiveProblem(g);
		if (problem) result.skipped.push({ id: g.id, name: g.name, reason: problem });
		else ok.push(g);
	}
	for (const part of chunk(ok.map((g) => g.id))) {
		const res = await db
			.prepare(`UPDATE lists SET archived_at = datetime('now') WHERE archived_at IS NULL AND id IN (${ph(part.length)}) RETURNING id`)
			.bind(...part)
			.all<{ id: number }>();
		const done = new Set(res.results.map((r) => r.id));
		for (const g of ok) if (done.has(g.id)) result.changed.push({ id: g.id, name: g.name });
	}
	return result;
}

/** Restore archived lists / segments — exactly as they were. */
export async function restoreGroups(db: D1Database, rawIds: unknown[], kind?: string): Promise<ArchiveResult> {
	const result: ArchiveResult = { changed: [], skipped: [] };
	const ok: ArchiveCheck[] = [];
	for (const g of await loadArchiveChecks(db, rawIds)) {
		const problem =
			kind && g.kind !== kind
				? `not a ${kind}`
				: !ARCHIVABLE_KINDS.includes(g.kind)
					? 'only lists and segments can be archived'
					: !g.archived_at
						? 'not archived'
						: null;
		if (problem) result.skipped.push({ id: g.id, name: g.name, reason: problem });
		else ok.push(g);
	}
	for (const part of chunk(ok.map((g) => g.id))) {
		const res = await db
			.prepare(`UPDATE lists SET archived_at = NULL WHERE archived_at IS NOT NULL AND id IN (${ph(part.length)}) RETURNING id`)
			.bind(...part)
			.all<{ id: number }>();
		const done = new Set(res.results.map((r) => r.id));
		for (const g of ok) if (done.has(g.id)) result.changed.push({ id: g.id, name: g.name });
	}
	return result;
}

/** One rule (segment) or Condition step that references a group by id (#228). */
export type GroupRuleRef = {
	groupId: number;
	kind: 'segment' | 'condition';
	id: number; // segment id, or the Condition step's id
	name: string; // segment name, or the automation's name
	automationId: number | null;
};

function listRuleIds(rules: { field: string; value?: string; invalid?: string }[], ids: Set<number>): number[] {
	return rules.filter((r) => r.field === 'list' && !r.invalid && ids.has(Number((r.value ?? '').trim()))).map((r) => Number((r.value ?? '').trim()));
}

/**
 * Where groups are used by id in rules (#228): dynamic segment `list` rules (one entry per
 * rule) and Condition steps — rule-set `list` rules or a legacy list-member gate (one entry
 * per step and group). `name` is the segment's / the automation's name.
 */
export async function groupRuleRefs(db: D1Database, rawIds: number[]): Promise<GroupRuleRef[]> {
	const ids = new Set(rawIds);
	const out: GroupRuleRef[] = [];
	if (ids.size === 0) return out;
	const segs = await db
		.prepare("SELECT id, name, rules FROM lists WHERE kind = 'segment' AND rules IS NOT NULL ORDER BY name COLLATE NOCASE")
		.all<{ id: number; name: string; rules: string }>();
	for (const s of segs.results) {
		for (const groupId of listRuleIds(parseRules(s.rules)?.rules ?? [], ids)) out.push({ groupId, kind: 'segment', id: s.id, name: s.name, automationId: null });
	}
	const steps = await db
		.prepare(
			`SELECT s.id, s.automation_id, s.gate_rules, s.gate_kind, s.gate_ref_id, a.name FROM automation_steps s
			 JOIN automations a ON a.id = s.automation_id
			 WHERE s.gate_rules IS NOT NULL OR s.gate_kind = 'list-member'
			 ORDER BY a.name COLLATE NOCASE, s.id`
		)
		.all<{ id: number; automation_id: number; gate_rules: string | null; gate_kind: string | null; gate_ref_id: number | null; name: string }>();
	for (const st of steps.results) {
		const set = parseGateRules(st.gate_rules);
		const hit = set
			? new Set(listRuleIds(set.rules, ids))
			: new Set(st.gate_kind === 'list-member' && st.gate_ref_id && ids.has(st.gate_ref_id) ? [st.gate_ref_id] : []);
		for (const groupId of hit) out.push({ groupId, kind: 'condition', id: st.id, name: st.name, automationId: st.automation_id });
	}
	return out;
}

/** Rule-marking writes, built but not run, so a delete can run them in its own batch (#836). */
export type RuleMarks = { stmts: D1PreparedStatement[]; segmentRules: number; conditions: number; segmentIds: number[] };

/**
 * The one rule invalidation (#228, shared by #836): every rule that `hits` in a dynamic segment's
 * rules or a Condition step's rule set gets `invalid: marker`. A changed segment's cached count is
 * marked stale (#825). Returns the writes (not run) and how many segment rules / condition steps
 * they change. Idempotent as long as `hits` skips rules already marked.
 */
export async function ruleMarkStatements(
	db: D1Database,
	// `ctx`: 'segment' for segment and scoring rules (tag names compared exactly, as compileRule
	// does), 'condition' for automation rules (compared ignoring case, as compileConditionRule does).
	hitsIn: (r: { field: string; value?: string; value2?: string; invalid?: string }, ctx: 'segment' | 'condition') => boolean,
	marker: string | ((r: { field: string }) => string)
): Promise<RuleMarks> {
	const markOf = typeof marker === 'string' ? () => marker : marker;
	let hits = (r: { field: string; value?: string; value2?: string; invalid?: string }) => hitsIn(r, 'segment');
	const out: RuleMarks = { stmts: [], segmentRules: 0, conditions: 0, segmentIds: [] };
	const segs = await db
		.prepare("SELECT id, rules FROM lists WHERE kind = 'segment' AND rules IS NOT NULL")
		.all<{ id: number; rules: string }>();
	for (const s of segs.results) {
		const rules = parseRules(s.rules);
		if (!rules) continue;
		const n = rules.rules.filter(hits).length;
		if (!n) continue;
		const next: SegmentRules = { match: rules.match, rules: rules.rules.map((r) => (hits(r) ? { ...r, invalid: markOf(r) } : r)) };
		out.stmts.push(db.prepare('UPDATE lists SET rules = ?, member_count_at = NULL WHERE id = ?').bind(JSON.stringify(next), s.id)); // #825: cached count stale
		out.segmentRules += n;
		out.segmentIds.push(s.id);
	}
	// Scoring conditions compile like segments.
	const scoreConds = await db.prepare("SELECT id, rules FROM score_rules WHERE kind = 'condition' AND rules IS NOT NULL").all<{ id: number; rules: string }>();
	for (const sr of scoreConds.results) {
		// Rewritten as stored (never normalised: nothing else in the rule set changes).
		let set: { rules?: unknown } | null = null;
		try {
			set = JSON.parse(sr.rules) as { rules?: unknown };
		} catch {
			continue;
		}
		if (!set || typeof set !== 'object' || !Array.isArray(set.rules)) continue;
		const list = set.rules as { field: string; value?: string; value2?: string; invalid?: string }[];
		if (!list.some((r) => r && typeof r === 'object' && hits(r))) continue;
		const next = { ...set, rules: list.map((r) => (r && typeof r === 'object' && hits(r) ? { ...r, invalid: markOf(r) } : r)) };
		out.stmts.push(db.prepare('UPDATE score_rules SET rules = ? WHERE id = ?').bind(JSON.stringify(next), sr.id));
		out.conditions++;
	}
	hits = (r) => hitsIn(r, 'condition');
	const steps = await db
		.prepare('SELECT id, gate_rules FROM automation_steps WHERE gate_rules IS NOT NULL')
		.all<{ id: number; gate_rules: string }>();
	for (const row of steps.results) {
		const set = parseGateRules(row.gate_rules);
		if (!set || !set.rules.some(hits)) continue;
		const rules = set.rules.map((r) => (hits(r) ? { ...r, invalid: markOf(r) } : r));
		out.stmts.push(db.prepare('UPDATE automation_steps SET gate_rules = ? WHERE id = ?').bind(JSON.stringify({ ...set, rules }), row.id));
		out.conditions++;
	}
	// #836: an automation's contact conditions and "until conditions are met" waits get the same
	// marking (each counts as one condition).
	const entries = await db.prepare('SELECT id, entry_rules FROM automations WHERE entry_rules IS NOT NULL').all<{ id: number; entry_rules: string }>();
	for (const a of entries.results) {
		const set = parseGateRules(a.entry_rules);
		if (!set || !set.rules.some(hits)) continue;
		const rules = set.rules.map((r) => (hits(r) ? { ...r, invalid: markOf(r) } : r));
		out.stmts.push(db.prepare('UPDATE automations SET entry_rules = ? WHERE id = ?').bind(JSON.stringify({ ...set, rules }), a.id));
		out.conditions++;
	}
	const waits = await db.prepare('SELECT id, wait_config FROM automation_steps WHERE wait_config IS NOT NULL').all<{ id: number; wait_config: string }>();
	for (const w of waits.results) {
		let cfg: { rules?: unknown } | null = null;
		try {
			cfg = JSON.parse(w.wait_config) as { rules?: unknown };
		} catch {
			continue;
		}
		const set = cfg && typeof cfg === 'object' && cfg.rules && typeof cfg.rules === 'object' ? (cfg.rules as { match?: unknown; rules?: unknown }) : null;
		if (!set || !Array.isArray(set.rules)) continue;
		const list = set.rules as { field: string; value?: string; value2?: string; invalid?: string }[];
		if (!list.some((r) => r && typeof r === 'object' && hits(r))) continue;
		const next = { ...cfg, rules: { ...set, rules: list.map((r) => (r && typeof r === 'object' && hits(r) ? { ...r, invalid: markOf(r) } : r)) } };
		out.stmts.push(db.prepare('UPDATE automation_steps SET wait_config = ? WHERE id = ?').bind(JSON.stringify(next), w.id));
		out.conditions++;
	}
	return out;
}

/** Run rule marks in one batch (all or none). */
async function runMarks(db: D1Database, marks: RuleMarks): Promise<{ segmentRules: number; conditions: number }> {
	if (marks.stmts.length) await db.batch(marks.stmts);
	return { segmentRules: marks.segmentRules, conditions: marks.conditions };
}

/** Mark rules invalid now (see `ruleMarkStatements`). */
export async function markRulesInvalid(
	db: D1Database,
	hits: (r: { field: string; value?: string; value2?: string; invalid?: string }) => boolean,
	marker: string
): Promise<{ segmentRules: number; conditions: number }> {
	return runMarks(db, await ruleMarkStatements(db, hits, marker));
}

/** #836: the score rules (`score_value` / `score_band`) naming one of `scoreIds` and not yet marked. */
function scoreRuleHits(scoreIds: Set<number>) {
	return (r: { field: string; value2?: string; invalid?: string }) => {
		if (r.invalid) return false;
		const id = ruleScoreId(r);
		return id !== null && scoreIds.has(id);
	};
}

/** #836: the writes marking every segment rule and Condition step rule that names one of the
 *  deleted scores `scoreIds` with `invalid: DELETED_SCORE` (the rule editor shows "Deleted score";
 *  compiled, it counts as false). Same code path as a deleted list. */
export async function scoreRuleMarks(db: D1Database, rawIds: number[]): Promise<RuleMarks> {
	const ids = new Set(rawIds.filter((n) => Number.isInteger(n) && n > 0));
	if (ids.size === 0) return { stmts: [], segmentRules: 0, conditions: 0, segmentIds: [] };
	return ruleMarkStatements(db, scoreRuleHits(ids), DELETED_SCORE);
}

/** #836: the writes marking every `pipeline_stage` "is" / "is not" rule naming one of `stageIds`
 *  with `invalid: DELETED_STAGE` (same code path as a deleted list). */
export async function stageRuleMarks(db: D1Database, rawIds: number[]): Promise<RuleMarks> {
	const ids = new Set(rawIds.filter((n) => Number.isInteger(n) && n > 0));
	if (ids.size === 0) return { stmts: [], segmentRules: 0, conditions: 0, segmentIds: [] };
	return ruleMarkStatements(
		db,
		(r) => !r.invalid && r.field === 'pipeline_stage' && ((r as { op?: string }).op === 'is' || (r as { op?: string }).op === 'not') && ids.has(Number((r.value ?? '').trim())),
		DELETED_STAGE
	);
}

/** #836: mark the rules naming the deleted scores now (see `scoreRuleMarks`). Idempotent. */
export async function invalidateScoreRules(db: D1Database, rawIds: number[]): Promise<{ segmentRules: number; conditions: number }> {
	return runMarks(db, await scoreRuleMarks(db, rawIds));
}

/**
 * #836: a segment page's rules naming a score that no longer exists (deleted before #836, or
 * some other way) get the same marking as a delete. Returns true when something was marked.
 */
export async function healDanglingScoreRules(db: D1Database, rules: SegmentRules | null): Promise<boolean> {
	const ids = [
		...new Set(
			(rules?.rules ?? [])
				.filter((r) => !r.invalid)
				.map((r) => ruleScoreId(r))
				.filter((n): n is number => n !== null)
		)
	];
	if (ids.length === 0) return false;
	const found = await db
		.prepare('SELECT id FROM score_defs WHERE id IN (SELECT value FROM json_each(?))')
		.bind(JSON.stringify(ids))
		.all<{ id: number }>();
	const have = new Set(found.results.map((r) => r.id));
	const missing = ids.filter((id) => !have.has(id));
	if (missing.length === 0) return false;
	await invalidateScoreRules(db, missing);
	return true;
}

/**
 * The writes marking every rule that points at the groups `ids` as invalid (#228): dynamic segment
 * `list` rules and Condition rule-set `list` rules get `invalid: DELETED_LIST`; a legacy
 * list-member gate becomes a one-rule set carrying that mark (so it is held, never routed).
 */
export async function groupRuleMarks(db: D1Database, rawIds: number[], tagNames: string[] = []): Promise<RuleMarks> {
	const ids = new Set(rawIds);
	if (ids.size === 0) return { stmts: [], segmentRules: 0, conditions: 0, segmentIds: [] };
	// #836: `tag` rules naming a deleted tag get `DELETED_TAG` in the same pass, matched the way
	// each place matches tags: exactly in segments and scoring, ignoring case in automation rules.
	const exact = new Set(tagNames.map((t) => t.trim()).filter(Boolean));
	// Ignoring case, a name another surviving tag still answers is left alone (two tags can differ
	// only by case): those rules and gates still have something to match.
	const surviving = exact.size
		? new Set(
				(
					await db
						.prepare("SELECT name FROM lists WHERE kind = 'tag' AND id NOT IN (SELECT value FROM json_each(?))")
						.bind(JSON.stringify([...ids]))
						.all<{ name: string }>()
				).results.map((r) => r.name.trim().toLowerCase())
			)
		: new Set<string>();
	const lower = new Set([...exact].map((t) => t.toLowerCase()).filter((t) => !surviving.has(t)));
	const tagHit = (v: string, ctx: 'segment' | 'condition') => (ctx === 'segment' ? exact.has(v.trim()) : lower.has(v.trim().toLowerCase()));
	const out = await ruleMarkStatements(
		db,
		(r, ctx) =>
			!r.invalid &&
			// #836: `topic` rules name the topic list by id too.
			(((r.field === 'list' || r.field === 'topic') && ids.has(Number((r.value ?? '').trim()))) || (r.field === 'tag' && tagHit(r.value ?? '', ctx))),
		(r) => (r.field === 'tag' ? DELETED_TAG : DELETED_LIST)
	);
	// #836: a legacy single tag gate on a deleted tag becomes a one-rule set carrying the mark ("has no
	// tag" = a "not" rule: the automation pauses at it; "has tag": false, as on main).
	if (lower.size) {
		const gates = await db
			.prepare("SELECT id, gate_kind, gate_name FROM automation_steps WHERE gate_kind IN ('tag', 'no-tag') AND gate_rules IS NULL AND gate_name IS NOT NULL")
			.all<{ id: number; gate_kind: string; gate_name: string }>();
		for (const st of gates.results) {
			if (!lower.has(st.gate_name.trim().toLowerCase())) continue;
			const set = { match: 'all', rules: [{ field: 'tag', op: st.gate_kind === 'no-tag' ? 'not' : 'has', value: st.gate_name.trim(), invalid: DELETED_TAG }] };
			out.stmts.push(
				db
					.prepare(
						`UPDATE automation_steps
						 SET gate_rules = ?, gate_kind = NULL, gate_name = NULL, gate_value = NULL, gate_ref_id = NULL, split_pct = NULL
						 WHERE id = ?`
					)
					.bind(JSON.stringify(set), st.id)
			);
			out.conditions++;
		}
	}
	for (const part of chunk([...ids])) {
		const legacy = await db
			.prepare(`SELECT id, gate_ref_id FROM automation_steps WHERE gate_kind = 'list-member' AND gate_rules IS NULL AND gate_ref_id IN (${ph(part.length)})`)
			.bind(...part)
			.all<{ id: number; gate_ref_id: number }>();
		for (const st of legacy.results) {
			const set = { match: 'all', rules: [{ field: 'list', op: 'in', value: String(st.gate_ref_id), invalid: DELETED_LIST }] };
			out.stmts.push(
				db
					.prepare(
						`UPDATE automation_steps
						 SET gate_rules = ?, gate_kind = NULL, gate_name = NULL, gate_value = NULL, gate_ref_id = NULL, split_pct = NULL
						 WHERE id = ?`
					)
					.bind(JSON.stringify(set), st.id)
			);
			out.conditions++;
		}
	}
	return out;
}

/** Mark the rules pointing at the groups `ids` now (see `groupRuleMarks`). Idempotent. Returns how
 *  many segment rules / condition steps changed. */
export async function invalidateGroupRules(db: D1Database, rawIds: number[]): Promise<{ segmentRules: number; conditions: number }> {
	return runMarks(db, await groupRuleMarks(db, rawIds));
}

/**
 * Rules whose group vanished some other way (or before #228) are healed when a segment
 * page loads: any `list` rule in `rules` pointing at a missing group gets the same marking
 * as a delete. Returns true when something was marked (the caller re-reads the rules).
 */
export async function healDanglingListRules(db: D1Database, rules: SegmentRules | null): Promise<boolean> {
	const ids = [
		...new Set(
			(rules?.rules ?? [])
				.filter((r) => r.field === 'list' && !r.invalid)
				.map((r) => Number((r.value ?? '').trim()))
				.filter((n) => Number.isInteger(n) && n > 0)
		)
	];
	if (ids.length === 0) return false;
	const found = new Set<number>();
	for (const part of chunk(ids)) {
		const res = await db.prepare(`SELECT id FROM lists WHERE id IN (${ph(part.length)})`).bind(...part).all<{ id: number }>();
		for (const r of res.results) found.add(r.id);
	}
	const missing = ids.filter((id) => !found.has(id));
	if (missing.length === 0) return false;
	await invalidateGroupRules(db, missing);
	return true;
}

export type EmptyResult = { emptied: number; membersRemoved: number; skipped: Skipped[] };

/** Remove every member of the groups, keeping the groups. Dynamic segments (no member
 *  rows — membership is their rules) and company groups are skipped. */
export async function emptyGroup(db: D1Database, rawIds: unknown[], kind?: string): Promise<EmptyResult> {
	const groups = await loadGroups(db, rawIds);
	const result: EmptyResult = { emptied: 0, membersRemoved: 0, skipped: [] };
	const ids: number[] = [];
	for (const g of groups) {
		if (kind && g.kind !== kind) result.skipped.push({ id: g.id, name: g.name, reason: `not a ${kind}` });
		else if (!isManageableKind(g.kind)) result.skipped.push({ id: g.id, name: g.name, reason: 'derived from contacts' });
		else if (g.dynamic) result.skipped.push({ id: g.id, name: g.name, reason: 'dynamic segment (rules decide its members)' });
		else ids.push(g.id);
	}
	for (const part of chunk(ids)) {
		const res = await db.prepare(`DELETE FROM list_members WHERE list_id IN (${ph(part.length)})`).bind(...part).run();
		result.membersRemoved += res.meta.changes ?? 0;
	}
	result.emptied = ids.length;
	return result;
}

/** A usable group name, or an error message. */
export function groupNameProblem(name: string): string | null {
	if (!name) return 'Enter a name.';
	if (name.length > MAX_GROUP_NAME) return `Name is too long (${MAX_GROUP_NAME} chars max).`;
	return null;
}

/** The release tag is matched by name; nothing may become it by rename or merge (#110). */
function isApprovedTag(name: string): boolean {
	return APPROVED_TAG !== null && name.trim().toLowerCase() === APPROVED_TAG;
}

async function findByName(db: D1Database, kind: string, name: string, exceptId = 0) {
	return db
		.prepare('SELECT id, name FROM lists WHERE kind = ? AND name = ? COLLATE NOCASE AND id != ? LIMIT 1')
		.bind(kind, name, exceptId)
		.first<{ id: number; name: string }>();
}

/** Rewrite rules inside Condition rule sets (#221); `fn` returns the new rule or null for
 *  "unchanged". Returns how many steps changed. */
async function rewriteGateRules(db: D1Database, fn: (r: ConditionRule) => ConditionRule | null): Promise<number> {
	const rows = await db
		.prepare('SELECT id, gate_rules FROM automation_steps WHERE gate_rules IS NOT NULL')
		.all<{ id: number; gate_rules: string }>();
	let changed = 0;
	for (const row of rows.results) {
		const set = parseGateRules(row.gate_rules);
		if (!set) continue;
		let hit = false;
		const rules = set.rules.map((r) => {
			const next = fn(r);
			if (next) hit = true;
			return next ?? r;
		});
		if (!hit) continue;
		await db.prepare('UPDATE automation_steps SET gate_rules = ? WHERE id = ?').bind(JSON.stringify({ ...set, rules }), row.id).run();
		changed++;
	}
	return changed;
}

export type RefCounts = { segments: number; steps: number; campaigns: number; webhookKeys: number; settings: number };

function emptyRefs(): RefCounts {
	return { segments: 0, steps: 0, campaigns: 0, webhookKeys: 0, settings: 0 };
}

/** Rewrite every by-name reference to the tags `fromNames` (case-insensitive) to `toName`. */
export async function rewriteTagRefs(db: D1Database, fromNames: string[], toName: string): Promise<RefCounts> {
	const refs = emptyRefs();
	const from = new Set(fromNames.map((n) => n.trim().toLowerCase()));
	if (from.size === 0) return refs;

	// Dynamic segment `tag` rules.
	const segs = await db
		.prepare("SELECT id, rules FROM lists WHERE kind = 'segment' AND rules IS NOT NULL")
		.all<{ id: number; rules: string }>();
	for (const s of segs.results) {
		const rules = parseRules(s.rules);
		if (!rules) continue;
		let changed = false;
		const next: SegmentRules = {
			match: rules.match,
			rules: rules.rules.map((r) => {
				if (r.field === 'tag' && from.has((r.value ?? '').trim().toLowerCase())) {
					changed = true;
					return { ...r, value: toName };
				}
				return r;
			})
		};
		if (changed) {
			await db.prepare('UPDATE lists SET rules = ?, member_count_at = NULL WHERE id = ?').bind(JSON.stringify(next), s.id).run(); // #825: cached count stale
			refs.segments++;
		}
	}

	// Tag steps, tag/no-tag conditions, engagement auto-tags; campaign auto-tags.
	for (const part of chunk([...from])) {
		const inList = `(${ph(part.length)})`;
		const res = await db.batch([
			db.prepare(`UPDATE automation_steps SET tag_name = ? WHERE LOWER(TRIM(tag_name)) IN ${inList}`).bind(toName, ...part),
			db
				.prepare(
					`UPDATE automation_steps SET gate_name = ?
					 WHERE gate_kind IN ('tag', 'no-tag') AND LOWER(TRIM(gate_name)) IN ${inList}`
				)
				.bind(toName, ...part),
			db.prepare(`UPDATE automation_steps SET tag_on_open = ? WHERE LOWER(TRIM(tag_on_open)) IN ${inList}`).bind(toName, ...part),
			db.prepare(`UPDATE automation_steps SET tag_on_click = ? WHERE LOWER(TRIM(tag_on_click)) IN ${inList}`).bind(toName, ...part),
			db.prepare(`UPDATE campaigns SET tag_on_open = ? WHERE LOWER(TRIM(tag_on_open)) IN ${inList}`).bind(toName, ...part),
			db.prepare(`UPDATE campaigns SET tag_on_click = ? WHERE LOWER(TRIM(tag_on_click)) IN ${inList}`).bind(toName, ...part)
		]);
		refs.steps += res.slice(0, 4).reduce((n, r) => n + (r.meta.changes ?? 0), 0);
		refs.campaigns += res.slice(4).reduce((n, r) => n + (r.meta.changes ?? 0), 0);
	}

	// #807: the names inside multi-tag steps' `tag_changes`. A tag that lands in both lists (add
	// Engaged, remove Hot, then Engaged merged into Hot) stays in Add and leaves Remove: the step
	// still gives the contact that tag, and never deletes and re-adds it.
	const multi = await db
		.prepare("SELECT id, tag_changes FROM automation_steps WHERE type = 'tag' AND tag_changes IS NOT NULL")
		.all<{ id: number; tag_changes: string }>();
	for (const st of multi.results) {
		const c = stepTagChanges(st);
		const swap = (names: string[]) => cleanTagNames(names.map((n) => (from.has(n.trim().toLowerCase()) ? toName : n)));
		const add = swap(c.add);
		const adding = new Set(add.map((n) => n.toLowerCase()));
		const next = { add, remove: swap(c.remove).filter((n) => !adding.has(n.toLowerCase())) };
		if (JSON.stringify(next) === JSON.stringify(c)) continue;
		const mirror = legacyTagColumns(next);
		await db
			.prepare('UPDATE automation_steps SET tag_changes = ?, tag_action = ?, tag_name = ? WHERE id = ?')
			.bind(JSON.stringify(next), mirror.tag_action, mirror.tag_name, st.id)
			.run();
		// A step whose tag_name mirror (its first change) was rewritten above is already counted.
		if (!from.has(legacyTagColumns(c).tag_name.trim().toLowerCase())) refs.steps++;
	}

	// Condition rule sets' tag rules (#221).
	refs.steps += await rewriteGateRules(db, (r) =>
		r.field === 'tag' && from.has((r.value ?? '').trim().toLowerCase()) ? { ...r, value: toName } : null
	);

	// #812: exit goals naming the tag ("Tag is added" / "Tag is removed"): the new name, and the id
	// of the tag it now is (a merge's target; a rename keeps its id).
	const into = await db.prepare("SELECT id FROM lists WHERE kind = 'tag' AND name = ? COLLATE NOCASE ORDER BY id LIMIT 1").bind(toName).first<{ id: number }>();
	const goals = await db.prepare('SELECT id, exit_rules FROM automations WHERE exit_rules IS NOT NULL').all<{ id: number; exit_rules: string }>();
	for (const a of goals.results) {
		let changed = false;
		const rules = parseExitRules(a.exit_rules).map((r) => {
			if ((r.kind === 'tag' || r.kind === 'no_tag') && from.has(r.tag.trim().toLowerCase())) {
				changed = true;
				return { ...r, tag: toName, ...(into ? { tag_id: into.id } : {}) };
			}
			return r;
		});
		if (!changed) continue;
		await db.prepare('UPDATE automations SET exit_rules = ? WHERE id = ?').bind(JSON.stringify(rules), a.id).run();
		refs.steps++;
	}

	// Webhook keys' comma-separated default tags (same normalisation as /settings/webhooks).
	const keys = await db
		.prepare('SELECT id, default_tags FROM webhook_keys WHERE default_tags IS NOT NULL')
		.all<{ id: number; default_tags: string }>();
	for (const k of keys.results) {
		const tags = k.default_tags.split(',').map((t) => t.trim()).filter(Boolean);
		if (!tags.some((t) => from.has(t.toLowerCase()))) continue;
		const seen = new Set<string>();
		const next: string[] = [];
		for (const t of tags.map((t) => (from.has(t.toLowerCase()) ? toName : t))) {
			if (seen.has(t.toLowerCase())) continue;
			seen.add(t.toLowerCase());
			next.push(t);
		}
		await db.prepare('UPDATE webhook_keys SET default_tags = ? WHERE id = ?').bind(next.join(', ') || null, k.id).run();
		refs.webhookKeys++;
	}
	return refs;
}

/** Rewrite by-name references to the lists `fromNames`: webhook key default list and the
 *  Luma list setting. (Ingest's built-in fallback list name is code, not data.) */
export async function rewriteListRefs(db: D1Database, fromNames: string[], toName: string): Promise<RefCounts> {
	const refs = emptyRefs();
	const from = [...new Set(fromNames.map((n) => n.trim().toLowerCase()))];
	for (const part of chunk(from)) {
		const inList = `(${ph(part.length)})`;
		const [keys, setting] = await db.batch([
			db.prepare(`UPDATE webhook_keys SET default_list = ? WHERE LOWER(TRIM(default_list)) IN ${inList}`).bind(toName, ...part),
			db.prepare(`UPDATE app_state SET value = ? WHERE key = 'luma_list' AND LOWER(TRIM(value)) IN ${inList}`).bind(toName, ...part)
		]);
		refs.webhookKeys += keys.meta.changes ?? 0;
		refs.settings += setting.meta.changes ?? 0;
	}
	return refs;
}

export type RenameResult = { ok: true; name: string; refs: RefCounts } | { ok: false; error: string };

/** Rename a list / segment / tag. Unique per kind (case-insensitive); nothing may be renamed
 *  to `snapshot:approved` unless it already is (#110). Name references follow the rename. */
export async function renameGroup(db: D1Database, id: number, rawName: string, kind?: string): Promise<RenameResult> {
	const name = rawName.trim();
	const problem = groupNameProblem(name);
	if (problem) return { ok: false, error: problem };
	const g = await db.prepare('SELECT id, name, kind FROM lists WHERE id = ?').bind(id).first<{ id: number; name: string; kind: string }>();
	if (!g || (kind && g.kind !== kind)) return { ok: false, error: 'That group no longer exists.' };
	if (!isManageableKind(g.kind)) return { ok: false, error: 'Companies are renamed from the company page.' };
	if (isApprovedTag(name) && !isApprovedTag(g.name)) {
		return { ok: false, error: `Nothing can be renamed to “${APPROVED_TAG}” — it is a protected tag.` };
	}
	const clash = await findByName(db, g.kind, name, g.id);
	if (clash) return { ok: false, error: `A ${g.kind} named “${clash.name}” already exists.` };
	if (name === g.name) return { ok: true, name, refs: emptyRefs() };

	await db.prepare('UPDATE lists SET name = ? WHERE id = ?').bind(name, g.id).run();
	const refs =
		g.kind === 'tag'
			? await rewriteTagRefs(db, [g.name], name)
			: g.kind === 'list'
				? await rewriteListRefs(db, [g.name], name)
				: emptyRefs();
	return { ok: true, name, refs };
}

export type MergeTarget = { intoId: number } | { newName: string };

export type MergeResult =
	| {
			ok: true;
			into: { id: number; name: string; created: boolean };
			merged: { id: number; name: string }[];
			membersAdded: number; // contacts newly added to the survivor
			duplicates: number; // memberships that were already on the survivor (or repeated)
			automations: number; // triggers repointed
			branches: number; // list-member conditions repointed
			campaigns: number; // campaign rows repointed
			refs: RefCounts;
	  }
	| { ok: false; error: string };

/**
 * Merge groups of one kind (tags or lists) into a survivor: an existing group (`intoId`) or
 * a name (an existing group of that name, else a new one). Members of the others are added
 * to the survivor (INSERT OR IGNORE, keeping their original added_at), everything that
 * points at them — triggers, list-member branches, campaign rows, by-name references — is
 * repointed, then they're deleted. Idempotent: merging again finds nothing left to move.
 *
 * Members moved by a merge do NOT fire `list_added` automations: they already were in an
 * equivalent group, and the automations triggering from it are repointed rather than lost.
 */
export async function mergeGroups(db: D1Database, target: MergeTarget, rawFromIds: unknown[], kind: string): Promise<MergeResult> {
	if (!MERGEABLE_KINDS.includes(kind)) return { ok: false, error: 'Only tags and lists can be merged.' };

	let into: { id: number; name: string; created: boolean } | null = null;
	if ('intoId' in target) {
		const row = await db
			.prepare('SELECT id, name FROM lists WHERE id = ? AND kind = ?')
			.bind(target.intoId, kind)
			.first<{ id: number; name: string }>();
		if (!row) return { ok: false, error: `Pick the ${kind} to keep.` };
		into = { ...row, created: false };
	} else {
		const name = target.newName.trim();
		const problem = groupNameProblem(name);
		if (problem) return { ok: false, error: problem };
		const row = await findByName(db, kind, name);
		if (row) into = { ...row, created: false };
		else into = { id: 0, name, created: true };
	}
	if (isApprovedTag(into.name)) {
		return { ok: false, error: `Tags can't be merged into “${APPROVED_TAG}” — it is a protected tag.` };
	}

	const sources = (await loadGroups(db, rawFromIds)).filter((g) => g.id !== into.id);
	if (sources.some((g) => g.kind !== kind)) return { ok: false, error: `Only ${kind}s can be merged here.` };
	if (sources.some((g) => isApprovedTag(g.name))) {
		return { ok: false, error: `“${APPROVED_TAG}” can't be merged away — it is a protected tag.` };
	}
	if (sources.length === 0) return { ok: false, error: `Select at least one other ${kind} to merge.` };

	// #836: a campaign that sends to one of these groups and excludes another would lose its
	// exclusion (the merged group can't be both): refused, with the campaigns named.
	const involved = [...sources.map((g) => g.id), ...(into.created ? [] : [into.id])];
	const mixed = await db
		.prepare(
			`SELECT c.id, c.subject FROM campaigns c WHERE c.id IN (
			   SELECT ca.campaign_id FROM campaign_audiences ca WHERE ca.list_id IN (SELECT value FROM json_each(?))
			   GROUP BY ca.campaign_id HAVING COUNT(DISTINCT ca.mode) > 1) ORDER BY c.id LIMIT 5`
		)
		.bind(JSON.stringify(involved))
		.all<{ id: number; subject: string }>();
	if (mixed.results.length) {
		const list = mixed.results.map((c) => `“${c.subject || 'no subject'}”`).join(', ');
		return {
			ok: false,
			error: `These can't be merged: ${list} sends to one of them and excludes another, and the merged ${kind} can't be both. Change that campaign's audience first.`
		};
	}

	if (into.created) {
		const row = await db
			.prepare('INSERT INTO lists (name, kind) VALUES (?, ?) RETURNING id')
			.bind(into.name, kind)
			.first<{ id: number }>();
		into.id = row!.id;
	}

	const ids = sources.map((g) => g.id);
	const totalMembers = sources.reduce((n, g) => n + g.members, 0);
	let membersAdded = 0;
	const automationIds = new Set<number>(); // #805: automations, not trigger rows
	let branches = 0;
	let campaigns = 0;
	for (const part of chunk(ids)) {
		const bind = ph(part.length);
		const hit = await db
			.prepare(`SELECT DISTINCT automation_id FROM automation_triggers WHERE trigger_list_id IN (${bind})`)
			.bind(...part)
			.all<{ automation_id: number }>();
		for (const r of hit.results) automationIds.add(r.automation_id);
		const res = await db.batch([
			db
				.prepare(
					`INSERT OR IGNORE INTO list_members (list_id, contact_id, added_at)
					 SELECT ?, contact_id, MIN(added_at) FROM list_members WHERE list_id IN (${bind}) GROUP BY contact_id`
				)
				.bind(into.id, ...part),
			// #805: every start trigger on a merged group, then the copy in the old column.
			db.prepare(`UPDATE automation_triggers SET trigger_list_id = ? WHERE trigger_list_id IN (${bind})`).bind(into.id, ...part),
			db.prepare(`UPDATE automations SET trigger_list_id = ? WHERE trigger_list_id IN (${bind})`).bind(into.id, ...part),
			db
				.prepare(`UPDATE automation_steps SET gate_ref_id = ? WHERE gate_kind = 'list-member' AND gate_ref_id IN (${bind})`)
				.bind(into.id, ...part),
			db.prepare(`UPDATE campaigns SET list_id = ? WHERE list_id IN (${bind})`).bind(into.id, ...part),
			db.prepare(`DELETE FROM list_members WHERE list_id IN (${bind})`).bind(...part),
			// #332: multi-group audiences follow (a duplicate of the target is dropped).
			db.prepare(`UPDATE OR IGNORE campaign_audiences SET list_id = ? WHERE list_id IN (${bind})`).bind(into.id, ...part),
			db.prepare(`DELETE FROM campaign_audiences WHERE list_id IN (${bind})`).bind(...part),
			db.prepare(`DELETE FROM lists WHERE id IN (${bind})`).bind(...part)
		]);
		membersAdded += res[0].meta.changes ?? 0;
		branches += res[3].meta.changes ?? 0;
		campaigns += res[4].meta.changes ?? 0;
	}

	// Condition rule sets' list rules (#221) follow the merge like gate_ref_id above.
	const merged = new Set(ids.map(String));
	const intoId = String(into.id);
	branches += await rewriteGateRules(db, (r) =>
		r.field === 'list' && merged.has((r.value ?? '').trim()) ? { ...r, value: intoId } : null
	);

	const names = sources.map((g) => g.name);
	const refs = kind === 'tag' ? await rewriteTagRefs(db, names, into.name) : await rewriteListRefs(db, names, into.name);

	// Dynamic segment `list` rules (#224) follow the merge too.
	const segs = await db
		.prepare("SELECT id, rules FROM lists WHERE kind = 'segment' AND rules IS NOT NULL")
		.all<{ id: number; rules: string }>();
	for (const s of segs.results) {
		const rules = parseRules(s.rules);
		if (!rules?.rules.some((r) => r.field === 'list' && merged.has((r.value ?? '').trim()))) continue;
		const next: SegmentRules = {
			match: rules.match,
			rules: rules.rules.map((r) => (r.field === 'list' && merged.has((r.value ?? '').trim()) ? { ...r, value: intoId } : r))
		};
		await db.prepare('UPDATE lists SET rules = ?, member_count_at = NULL WHERE id = ?').bind(JSON.stringify(next), s.id).run(); // #825: cached count stale
		refs.segments++;
	}

	return {
		ok: true,
		into,
		merged: sources.map((g) => ({ id: g.id, name: g.name })),
		membersAdded,
		duplicates: totalMembers - membersAdded,
		automations: automationIds.size,
		branches,
		campaigns,
		refs
	};
}

/** A rules segment's member count — the active audience (#705: unsubscribed members not counted).
 *  #825: one copy of the count, `segmentRulesCount` (segment-counts.ts, also behind the cache). */
export async function dynamicMemberCount(db: D1Database, rules: string | null): Promise<number> {
	const parsed = parseRules(rules);
	if (!parsed) return 0;
	return segmentRulesCount(db, parsed);
}

/** #826: how many people the rules match, counted like a saved segment's member count (the
 *  `/lists/[id]` header and the Segments page): the live count while editing rules.
 *  #825: the one count, defined in segment-counts.ts (also behind the cached count). */
export { segmentRulesCount };

/**
 * #826: turn a rule-based segment into a hand-picked one. The people who match now (the member
 * count's rule) become its stored members — any rows it kept from before it had rules are
 * replaced — and the rules are removed, in one batch. Nobody is enrolled. Returns the new member
 * count, or null when the group isn't a rule-based segment.
 */
export class BrokenSegmentError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'BrokenSegmentError';
	}
}

/** #836: why a rule-based segment can't be turned hand-picked, or null. A broken segment (a rule on
 *  a deleted list, tag, score or stage, or naming a segment that has one) would keep nobody and
 *  stop being broken, which would silently empty an exclusion and release a held campaign. */
export async function handPickedProblem(db: D1Database, id: number): Promise<string | null> {
	const g = await db.prepare('SELECT rules FROM lists WHERE id = ?').bind(id).first<{ rules: string | null }>();
	const parsed = parseRules(g?.rules ?? null);
	if (!parsed) return null;
	const health = await loadRuleHealth(db);
	if (!health.brokenSegments.has(id)) return null;
	const n = parsed.rules.findIndex((r) => health.deadRule(r as RuleRef));
	const which =
		n >= 0
			? `condition ${n + 1} uses something that was deleted`
			: 'one of its conditions names a segment that uses something that was deleted';
	return `This segment can't be turned into a hand-picked one yet: ${which}. Remove or fix that condition first, then try again.`;
}

export async function rulesToHandPicked(db: D1Database, id: number): Promise<number | null> {
	const g = await db.prepare('SELECT kind, rules FROM lists WHERE id = ?').bind(id).first<{ kind: string; rules: string | null }>();
	const parsed = g?.kind === 'segment' ? parseRules(g.rules) : null;
	if (!g || !parsed) return null;
	const problem = await handPickedProblem(db, id);
	if (problem) throw new BrokenSegmentError(problem);
	const c = compileSegment(parsed);
	const [, inserted] = await db.batch([
		db.prepare('DELETE FROM list_members WHERE list_id = ?').bind(id),
		db
			.prepare(
				`INSERT OR IGNORE INTO list_members (list_id, contact_id)
				 SELECT ?, c.id FROM contacts c WHERE c.id IN (${c.sql}) AND ${segmentAudienceSql(parsed, 'c')}`
			)
			.bind(id, ...c.binds),
		// #825: no rules, no cached rules count (a hand-picked count comes from its member rows).
		db.prepare('UPDATE lists SET rules = NULL, member_count = NULL, member_count_at = NULL WHERE id = ?').bind(id)
	]);
	return inserted.meta.changes ?? 0;
}
