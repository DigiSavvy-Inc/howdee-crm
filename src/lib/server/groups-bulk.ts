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
//  - #839: a rename or merge is ONE batch: the rename (or the merge's moves and deletes) and every
//    rewrite (`groupRewriteStatements`: every rule store, forms, reports, saved views, steps, goals,
//    webhook keys), each tag name matched the way its reader matches it.

import { MAX_LABELS_PER_AUTOMATION, normalizeLabel } from './automation-labels';
import { legacyMirror } from './automation-triggers';
import { DELETED_LIST, DELETED_SCORE, DELETED_STAGE, DELETED_TAG, parseGateRules, ruleScoreId } from '$lib/condition-rules';
import { compileSegment, parseRules, ruleUncompilable, ruleValueUnreadable, type SegmentRule, type SegmentRules } from './segment-query';
import { segmentAudienceSql } from './active-audience';
import { markDependentCountsStale, segmentRulesCount } from './segment-counts';
import { snapshot } from './snapshot';
import { cleanTagNames, legacyTagColumns, stepTagChanges } from '$lib/automation-tags';
import { parseExitRules } from '$lib/automation-flow';
import { deleteImpact } from './delete-impact';
import { campaignUseText, emptyImpact, impactNeedsTyped, TYPED_DELETE_ERROR, type DeleteImpact } from '$lib/delete-impact';
import { DEAD_REF_LABEL, invalidNotText, loadRuleHealth, ruleIsNegative, type Gone, type RuleRef } from './rule-health';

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
	campaigns: number; // campaigns whose audience names it (included or left out)
	leftOut: number; // of those, the ones that only leave it out
	dynamic: boolean;
	/** #836: draft / scheduled / sending campaigns and automations whose email topic it is (names). */
	topicUses: string | null;
};

export type TriggerAutomation = { id: number; name: string; status: string; trigger_list_id: number };

/** SQL: how many campaigns only leave group `l` out of their audience (they don't send to it).
 *  #891: starts from the group's own `campaign_audiences` rows (indexed by list_id) instead of
 *  scanning every campaign per group. One row per (campaign, group) (the primary key), so an
 *  exclude row means no include row for that pair: the same numbers as before. */
export const leftOutCampaignsSql = (l: string) =>
	`(SELECT COUNT(*) FROM campaign_audiences la JOIN campaigns lc ON lc.id = la.campaign_id
	    WHERE la.list_id = ${l}.id AND la.mode = 'exclude' AND lc.list_id IS NOT ${l}.id)`;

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
				        ${leftOutCampaignsSql('l')} AS leftOut,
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
	/** #836: set when the delete did not go through (#839: nothing deleted, marked or paused). */
	failed?: string;
};

/** Why a group can't be deleted, or null. */
export function deleteProblem(g: Pick<GroupInfo, 'kind' | 'campaigns'> & { leftOut?: number; topicUses?: string | null }): string | null {
	if (!isManageableKind(g.kind)) return 'derived from contacts';
	if (g.campaigns > 0) return campaignUseText(g.campaigns, g.leftOut);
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
	const r = await releaseTriggerStatements(db, ids);
	return r.stmts.length ? r.paused(await db.batch(r.stmts), 0) : [];
}

/** Built, not run (#839): pausing automations and labelling them, so a delete can send it in the
 *  same batch as everything else and nothing is paused when the delete does not go through. */
export type PauseWrites = {
	stmts: D1PreparedStatement[];
	/** What the batch actually paused, read from its results (`offset` = where `stmts` start in it). */
	paused: (results: D1Result[], offset: number) => { id: number; name: string }[];
};

/**
 * #839: pause, inside the batch, every one of `ids` that is active when the batch runs (whatever its
 * status was when read), RETURNING what it paused. Every one of `ids` that still exists then gets the
 * label (best-effort, as `addLabel`: one already at its label cap doesn't get it; a vanished
 * automation is simply not matched, so it can't fail the batch). `at` = the index of the update.
 */
function pauseByStatus(db: D1Database, ids: number[], raw: string, labelIds: number[] = ids): { stmts: D1PreparedStatement[]; at: number } | null {
	const unique = [...new Set(ids)];
	const labelled = [...new Set(labelIds)];
	if (!unique.length && !labelled.length) return null;
	const stmts: D1PreparedStatement[] = [
		db.prepare("UPDATE automations SET status = 'paused' WHERE status = 'active' AND id IN (SELECT value FROM json_each(?)) RETURNING id, name").bind(JSON.stringify(unique))
	];
	const label = normalizeLabel(raw);
	if (label && labelled.length) {
		stmts.push(
			db
				.prepare(
					`INSERT OR IGNORE INTO automation_labels (automation_id, label)
					 SELECT a.id, ? FROM automations a
					 WHERE a.id IN (SELECT value FROM json_each(?))
					   AND (SELECT COUNT(*) FROM automation_labels al WHERE al.automation_id = a.id) < ?`
				)
				.bind(label, JSON.stringify(labelled), MAX_LABELS_PER_AUTOMATION)
		);
	}
	return { stmts, at: 0 };
}

/** Several `PauseWrites` as one (paused ones listed once). */
function joinPauses(parts: PauseWrites[]): PauseWrites {
	const stmts: D1PreparedStatement[] = [];
	const readers: ((r: D1Result[], o: number) => { id: number; name: string }[])[] = [];
	for (const p of parts) {
		const base = stmts.length;
		stmts.push(...p.stmts);
		readers.push((r, o) => p.paused(r, o + base));
	}
	return {
		stmts,
		paused: (r, o) => {
			const out: { id: number; name: string }[] = [];
			for (const read of readers) for (const a of read(r, o)) if (!out.some((x) => x.id === a.id)) out.push(a);
			return out;
		}
	};
}

function pauseWrites(db: D1Database, ids: number[], label: string, labelIds: number[] = ids): PauseWrites {
	const p = pauseByStatus(db, ids, label, labelIds);
	if (!p) return { stmts: [], paused: () => [] };
	return { stmts: p.stmts, paused: (r, o) => ((r[o + p.at]?.results ?? []) as { id: number; name: string }[]).map((x) => ({ id: x.id, name: x.name })) };
}

/** The writes behind `releaseTriggerGroups`, not run. */
export async function releaseTriggerStatements(db: D1Database, ids: number[]): Promise<PauseWrites> {
	const goal = await releaseGoalTagStatements(db, ids);
	const autos = await triggeringAutomations(db, ids);
	const autoIds = [...new Set(autos.map((a) => a.id))];
	const release: D1PreparedStatement[] = [];
	if (ids.length) release.push(db.prepare('UPDATE automation_triggers SET trigger_list_id = NULL WHERE trigger_list_id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids)));
	const pause = pauseWrites(db, autoIds, TRIGGER_DELETED_LABEL);
	const mirror = autoIds.map((id) => legacyMirror(db, id));
	return joinPauses([goal, { stmts: release, paused: () => [] }, pause, { stmts: mirror, paused: () => [] }]);
}

/** #812: automations whose exit goal is one of the tags being deleted: paused and labelled. Not run. */
async function releaseGoalTagStatements(db: D1Database, ids: number[]): Promise<PauseWrites> {
	const none: PauseWrites = { stmts: [], paused: () => [] };
	if (!ids.length) return none;
	const rows = await db
		.prepare("SELECT id, name FROM lists WHERE kind = 'tag' AND id IN (SELECT value FROM json_each(?))")
		.bind(JSON.stringify(ids))
		.all<{ id: number; name: string }>();
	const tags = new Map<number, string>(rows.results.map((r) => [r.id, r.name.trim().toLowerCase()]));
	if (!tags.size) return none;
	const names = new Set(tags.values());
	const autos = await db
		.prepare('SELECT id, name, status, exit_rules FROM automations WHERE exit_rules IS NOT NULL')
		.all<{ id: number; name: string; status: string; exit_rules: string }>();
	const hit = autos.results.filter((a) =>
		parseExitRules(a.exit_rules).some(
			(r) => (r.kind === 'tag' || r.kind === 'no_tag') && (r.tag_id ? tags.has(r.tag_id) : names.has(r.tag.trim().toLowerCase()))
		)
	);
	return pauseWrites(db, hit.map((a) => a.id), GOAL_TAG_DELETED_LABEL);
}

export const GROUP_DELETED_LABEL = DEAD_REF_LABEL;

/** #836: what a delete of these groups removes, for the impact check. */
export function groupsGone(groups: Pick<GroupInfo, 'id' | 'kind' | 'name'>[]): Gone {
	return { groupIds: groups.map((g) => g.id), tagNames: groups.filter((g) => g.kind === 'tag').map((g) => g.name) };
}

/** #836: pause the active automations among `autos` and label all of them. Returns the paused ones. */
export async function pauseDependents(db: D1Database, autos: { id: number; name: string; status: string; parts: string[] }[], label: string): Promise<{ id: number; name: string }[]> {
	const r = pauseStatements(db, autos, label);
	return r.stmts.length ? r.paused(await db.batch(r.stmts), 0) : [];
}

/** #839: the writes behind `pauseDependents`, not run (a delete sends them in its own batch). */
export function pauseStatements(db: D1Database, autos: { id: number; name: string; status: string; parts: string[] }[], label: string): PauseWrites {
	// #839: every impacted automation, whatever its status when read; the batch pauses the active ones.
	// Every one that uses it (an Adjust score step only included) gets the label, as before.
	return pauseWrites(db, autos.filter((a) => a.parts.some((p) => p !== 'adjust')).map((a) => a.id), label, autos.map((a) => a.id));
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

	// #839: pause, labels, trigger release, marks, stale counts and the delete: ONE batch, so nothing
	// is paused or marked when the delete does not go through. An item edited after the read makes the
	// batch fail (guardedWrites): built again from what is stored and tried once more.
	for (let attempt = 1; ; attempt++) {
		const impact = await deleteImpact(db, groupsGone(ok));
		// An automation whose only use is a start trigger on a deleted group is paused and labelled
		// "trigger deleted" by the trigger release; every other dependent is handled here.
		const direct = new Set((await triggeringAutomations(db, ids)).map((a) => a.id));
		const dep = pauseStatements(
			db,
			impact.automations.filter((a) => !(direct.has(a.id) && a.parts.every((p) => p === 'trigger'))),
			GROUP_DELETED_LABEL
		);
		const trig = await releaseTriggerStatements(db, ids);
		const marks = await groupRuleMarks(db, ids, ok.filter((g) => g.kind === 'tag').map((g) => g.name), { forms: true });
		const stale = impact.segments.map((sg) => sg.id).filter((id) => !marks.segmentIds.includes(id));
		const pauses = joinPauses([dep, trig]);
		const stmts: D1PreparedStatement[] = [...pauses.stmts, ...marks.stmts];
		if (stale.length) stmts.push(db.prepare('UPDATE lists SET member_count_at = NULL WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(stale))); // #825
		const idsJson = JSON.stringify(ids);
		const at = stmts.length;
		stmts.push(db.prepare('DELETE FROM list_members WHERE list_id IN (SELECT value FROM json_each(?))').bind(idsJson));
		stmts.push(db.prepare('DELETE FROM lists WHERE id IN (SELECT value FROM json_each(?))').bind(idsJson));
		try {
			const res = await db.batch(stmts);
			result.membersRemoved = res[at].meta.changes ?? 0;
			result.deleted = res[at + 1].meta.changes ?? 0;
			result.automationsPaused = pauses.paused(res, 0);
			result.rulesInvalidated = { segmentRules: marks.segmentRules, conditions: marks.conditions };
			return result;
		} catch (e) {
			const changed = await changedMeanwhile(db, marks.planned ?? []);
			if (changed.length && attempt < 2) continue;
			console.error('group delete failed:', e instanceof Error ? e.message : String(e));
			result.failed = changed.length
				? `The delete did not go through: ${changed.slice(0, 5).join(', ')} ${changed.length === 1 ? 'was' : 'were'} changed by someone else at the same moment. Nothing was deleted or paused. Try again.`
				: 'The delete did not go through: nothing was deleted, and no automation was paused.';
			return result;
		}
	}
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

/** #864: a stored rule value as text ('' when missing or null), or null when it is something else
 *  (a number, a yes / no, a list, an object), which these readers used to throw on. */
function valueText(v: unknown): string | null {
	if (v === undefined || v === null) return '';
	return typeof v === 'string' ? v : null;
}

/** #864: the id a stored value names, read as before; NaN (names nothing) when it is not text. */
function textId(v: unknown): number {
	const t = valueText(v);
	return t === null ? NaN : Number(t.trim());
}

function listRuleIds(rules: { field: string; value?: string; invalid?: string }[], ids: Set<number>): number[] {
	// #864: a null entry or a value that is not text used to throw; it names nothing.
	return rules.filter((r) => r && r.field === 'list' && !r.invalid && ids.has(textId(r.value))).map((r) => textId(r.value));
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
export type RuleMarks = {
	stmts: D1PreparedStatement[];
	segmentRules: number;
	conditions: number;
	segmentIds: number[];
	/** The rows the writes change, guarded (a row saved meanwhile fails the batch). #851: in
	 *  `groupRuleMarks`, legacy gates too (`old: { gate_rules: null }`). */
	planned?: PlannedRow[];
};

/** Any stored rule shape (segment rule or Condition rule). */
export type StoredRule = { field: string; op?: string; value?: string; value2?: string; invalid?: string };

/** #839: what `ruleRewriteStatements` would change. `conditions` = scoring conditions + automation
 *  rows (Condition steps, contact conditions, rules waits); `scoring` and `automation` split it. */
export type RuleRewrites = RuleMarks & { scoring: number; automation: number; reports: number; forms: number; views: number; planned: PlannedRow[] };

/** How a rule's reader compares tag names: `segment` exactly (segments, scoring conditions, report
 *  filters: compileRule), `condition` ignoring case (automation rules: compileConditionRule),
 *  `form` ignoring case (a form's outcome rules: evaluateRule). */
export type StoreCtx = 'segment' | 'condition' | 'form';

/** One stored rule set, as the walker saw it: `where` names it for a message. */
export type RuleSetSeen = { where: string; rules: readonly StoredRule[]; ctx: StoreCtx; key: string };

/** #851: the one key of a stored rule set (or other planned write): `table.column:id`. `where` is
 *  display text and is not unique (two automations can share a name). */
export const placeKey = (table: string, col: string, id: number) => `${table}.${col}:${id}`;
/** The key of a planned row (its guarded column). */
export const plannedKey = (p: PlannedRow) => placeKey(p.table, Object.keys(p.old)[0] ?? '', p.id);

/** #839: the extra stores a tag / group rename or merge also walks (never a delete's marking). */
export type WalkExtras = {
	/** A form outcome action (`add_tag`, `add_to_list`, …): the new action, or null for unchanged. */
	formAction?: (a: Record<string, unknown>) => Record<string, unknown> | null;
	/** A saved report's entity filter (campaigns `audience` names a group by id). */
	reportEntity?: (f: StoredRule) => StoredRule | null;
	/** A saved contact view's group id (In group, Not in group, topic opted out): the new id or null. */
	viewGroup?: (id: number) => number | null;
	/** #886: a form question's mapping (`fields[].map`: a tag, a list, a topic): the new map, or null. */
	formMap?: (m: Record<string, unknown>) => Record<string, unknown> | null;
};

/** #839: one planned row write: the new text of each column, and the stored text it was computed
 *  from (`old`, the columns the write is guarded on). */
export type GuardedRow = { set: Record<string, string | null>; old: Record<string, string | null> };

/** #839: a row a rename / merge / delete plans to rewrite, kept so a refused batch can say which
 *  item was edited in the meantime. */
export type PlannedRow = { table: string; id: number; old: Record<string, string | null>; where: string };

/** At most this many characters of JSON in one bound value (D1 caps a value well above this). */
export const GUARD_CHUNK_CHARS = 200_000;

/**
 * #839: the writes for many rows of one table, never more than `GUARD_CHUNK_CHARS` of JSON in one
 * bound value (one value per statement, so far under 100 bound variables). Per chunk: an UPDATE that
 * only touches a row whose guarded columns still hold the text it was computed from, then a check
 * that every row of the chunk now holds its new text, which otherwise makes the statement (and with
 * it the whole batch) fail. So an item saved between the read and the batch is never overwritten,
 * and the rename or merge it belongs to does not happen either.
 */
export function guardedWrites(db: D1Database, table: string, rows: Map<number, GuardedRow>, extra = ''): D1PreparedStatement[] {
	const out: D1PreparedStatement[] = [];
	let part: [number, GuardedRow][] = [];
	let size = 0;
	const flush = () => {
		if (!part.length) return;
		const setCols = [...new Set(part.flatMap(([, r]) => Object.keys(r.set)))];
		const oldCols = [...new Set(part.flatMap(([, r]) => Object.keys(r.old)))];
		const json = JSON.stringify(Object.fromEntries(part.map(([id, r]) => [String(id), r])));
		const at = (side: 'set' | 'old', c: string) => `json_extract(?1, '$."' || id || '".${side}."${c}"')`;
		const ids = 'id IN (SELECT CAST(key AS INTEGER) FROM json_each(?1))';
		const was = oldCols.map((c) => `${c} IS ${at('old', c)}`).join(' AND ') || '1 = 1';
		const now = setCols.map((c) => `${c} IS ${at('set', c)}`).join(' AND ');
		out.push(
			db.prepare(`UPDATE ${table} SET ${setCols.map((c) => `${c} = ${at('set', c)}`).join(', ')}${extra} WHERE ${ids} AND ${was}`).bind(json),
			// json() of text that isn't JSON is an error: the batch stops and nothing in it is kept.
			db
				.prepare(`SELECT CASE WHEN (SELECT COUNT(*) FROM ${table} WHERE ${ids} AND ${now}) = (SELECT COUNT(*) FROM json_each(?1)) THEN 1 ELSE json('changed meanwhile') END AS ok`)
				.bind(json)
		);
		part = [];
		size = 0;
	};
	for (const entry of rows) {
		const n = JSON.stringify(entry[1]).length + 20;
		if (size + n > GUARD_CHUNK_CHARS) flush();
		part.push(entry);
		size += n;
	}
	flush();
	return out;
}

/** #839: of the planned rows, the ones whose guarded columns no longer hold the text they were
 *  computed from (edited or deleted meanwhile), by their `where`. */
export async function changedMeanwhile(db: D1Database, planned: readonly PlannedRow[]): Promise<string[]> {
	const out: string[] = [];
	const byTable = new Map<string, PlannedRow[]>();
	for (const p of planned) byTable.set(p.table, [...(byTable.get(p.table) ?? []), p]);
	for (const [table, rows] of byTable) {
		const cols = [...new Set(rows.flatMap((r) => Object.keys(r.old)))];
		if (!cols.length) continue;
		const now = await db
			.prepare(`SELECT id, ${cols.join(', ')} FROM ${table} WHERE id IN (SELECT value FROM json_each(?))`)
			.bind(JSON.stringify(rows.map((r) => r.id)))
			.all<Record<string, string | null> & { id: number }>();
		const found = new Map(now.results.map((r) => [r.id, r]));
		for (const r of rows) {
			const cur = found.get(r.id);
			if (!cur || Object.entries(r.old).some(([c, v]) => (cur[c] ?? null) !== v)) if (!out.includes(r.where)) out.push(r.where);
		}
	}
	return out;
}

function parseObject(raw: string | null | undefined): Record<string, unknown> | null {
	if (!raw) return null;
	try {
		const v = JSON.parse(raw) as unknown;
		return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

/**
 * #839: the one walker over every stored rule set, shared by the marking of deleted things (#228,
 * #836) and the tag / group rename and merge rewrite: dynamic segments' rules, scoring conditions,
 * Condition step rule sets, automations' contact conditions and "until conditions are met" waits.
 * With `opts.all` (rename and merge only) also saved reports' filters, forms' rules and actions and
 * saved contact views. `rewriteIn` returns the new rule, or null to leave it unchanged; `inspect`
 * sees every rule set as stored. Returns the writes (not run): one statement per store, so the count
 * does not grow with the data. A changed segment's cached count is marked stale (#825). Each set is
 * rewritten as stored (never normalised).
 */
export async function ruleRewriteStatements(
	db: D1Database,
	rewriteIn: (r: StoredRule, ctx: StoreCtx) => StoredRule | null,
	opts: {
		all?: boolean;
		extras?: WalkExtras;
		inspect?: (seen: RuleSetSeen) => void;
		/** #851: never plan a write for these rule sets (by `placeKey`), asked after `inspect` saw them. */
		skip?: (key: string) => boolean;
		/** #851: rewrite only these rule sets (by `placeKey`); every set is still inspected. */
		only?: (key: string) => boolean;
		/** #886: also walk forms' rule sets without `all` (a delete marks forms' outcome rules). */
		forms?: boolean;
	} = {}
): Promise<RuleRewrites> {
	const out: RuleRewrites = { stmts: [], segmentRules: 0, conditions: 0, segmentIds: [], scoring: 0, automation: 0, reports: 0, forms: 0, views: 0, planned: [] };
	// One planned rewrite of one column (guarded on the text it was read as). #851: false (nothing
	// planned) for a row `skip` names, asked after `inspect` saw that row's rule sets.
	const put = (rows: Map<number, GuardedRow>, table: string, col: string, id: number, next: string, old: string, where: string): boolean => {
		if (opts.skip?.(placeKey(table, col, id))) return false;
		rows.set(id, { set: { [col]: next }, old: { [col]: old } });
		out.planned.push({ table, id, old: { [col]: old }, where });
		return true;
	};
	const isRule = (r: unknown): r is StoredRule => !!r && typeof r === 'object' && typeof (r as StoredRule).field === 'string';
	// One rule list: the new list and how many rules changed (non-objects are kept as they are).
	// #864: scoring conditions and rules waits are read at run time through `normalizeRuleSet`, which
	// reads a finite number as its text; `asText` gives the walker that same reading (a rule it
	// rewrites or marks is then written with text). Anything else is seen as stored.
	const asText = (r: StoredRule): StoredRule => {
		const o = r as Record<string, unknown>;
		const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
		if (!num(o.value) && !num(o.value2)) return r;
		return { ...r, ...(num(o.value) ? { value: String(o.value) } : {}), ...(num(o.value2) ? { value2: String(o.value2) } : {}) } as StoredRule;
	};
	const apply = (list: readonly unknown[], ctx: StoreCtx, where: string, key: string, numbersAsText = false): { rules: unknown[]; n: number } => {
		const view = (r: StoredRule) => (numbersAsText ? asText(r) : r);
		opts.inspect?.({ where, rules: list.filter(isRule).map(view), ctx, key });
		if (opts.only && !opts.only(key)) return { rules: [...list], n: 0 };
		let n = 0;
		const rules = list.map((r) => {
			if (!isRule(r)) return r;
			const seen = view(r);
			const got = rewriteIn(seen, ctx);
			if (!got) return r;
			// #864: a field the rewrite left alone keeps its stored form (a number stays a number).
			const next = seen === r ? got : (Object.fromEntries(Object.entries(got).map(([k, v]) => [k, v === (seen as Record<string, unknown>)[k] ? (r as Record<string, unknown>)[k] : v])) as StoredRule);
			n++;
			return next;
		});
		return { rules, n };
	};
	const ruleList = (set: unknown): unknown[] | null => {
		const rules = set && typeof set === 'object' ? (set as { rules?: unknown }).rules : null;
		return Array.isArray(rules) ? rules : null;
	};

	const walkForms = async () => {
		// Forms: every rule set in the spec (outcome rules can read the contact's tags and lists;
		// question and page rules are walked too) and the outcome actions.
		const formRows = new Map<number, GuardedRow>();
		const forms = await db.prepare('SELECT id, name, spec FROM forms').all<{ id: number; name: string; spec: string }>();
		for (const f of forms.results) {
			const spec = parseObject(f.spec);
			if (!spec) continue;
			let n = 0;
			const where = `the form «${f.name}»`;
			const set = (raw: unknown): unknown => {
				const list = ruleList(raw);
				if (!list) return raw;
				const r = apply(list, 'form', where, placeKey('forms', 'spec', f.id));
				if (!r.n) return raw;
				n += r.n;
				return { ...(raw as Record<string, unknown>), rules: r.rules };
			};
			const next: Record<string, unknown> = { ...spec };
			if (Array.isArray(spec.outcomes)) {
				next.outcomes = spec.outcomes.map((o) => {
					if (!o || typeof o !== 'object') return o;
					const oc = o as Record<string, unknown>;
					const fa = opts.extras?.formAction;
					const actions = Array.isArray(oc.actions)
						? oc.actions.map((a) => {
								const g = fa && a && typeof a === 'object' ? fa(a as Record<string, unknown>) : null;
								if (!g) return a;
								n++;
								return g;
							})
						: oc.actions;
					return { ...oc, when: set(oc.when), actions };
				});
			}
			if (Array.isArray(spec.fields)) {
				const fm = opts.extras?.formMap;
				next.fields = spec.fields.map((x) => {
					if (!x || typeof x !== 'object') return x;
					let f = x as Record<string, unknown>;
					if (f.show_when) f = { ...f, show_when: set(f.show_when) };
					// #886: what a question adds the contact to (Maps to: a tag, a list, a topic).
					const m = fm && f.map && typeof f.map === 'object' ? fm(f.map as Record<string, unknown>) : null;
					if (m) {
						n++;
						f = { ...f, map: m };
					}
					return f;
				});
			}
			if (Array.isArray(spec.pages)) {
				next.pages = spec.pages.map((p) => {
					if (!p || typeof p !== 'object' || !Array.isArray((p as Record<string, unknown>).next)) return p;
					const pg = p as Record<string, unknown>;
					return { ...pg, next: (pg.next as unknown[]).map((j) => (j && typeof j === 'object' ? { ...(j as Record<string, unknown>), when: set((j as Record<string, unknown>).when) } : j)) };
				});
			}
			if (!n) continue;
			if (put(formRows, 'forms', 'spec', f.id, JSON.stringify(next), f.spec, where)) out.forms++;
		}
		if (formRows.size) out.stmts.push(...guardedWrites(db, 'forms', formRows));
	};

	const segRows = new Map<number, GuardedRow>();
	const segs = await db
		.prepare("SELECT id, name, rules FROM lists WHERE kind = 'segment' AND rules IS NOT NULL")
		.all<{ id: number; name: string; rules: string }>();
	for (const s of segs.results) {
		const rules = parseRules(s.rules);
		if (!rules) continue;
		const where = `segment «${s.name}»`;
		const r = apply(rules.rules, 'segment', where, placeKey('lists', 'rules', s.id));
		if (!r.n) continue;
		if (!put(segRows, 'lists', 'rules', s.id, JSON.stringify({ match: rules.match, rules: r.rules }), s.rules, where)) continue;
		out.segmentRules += r.n;
		out.segmentIds.push(s.id);
	}
	if (segRows.size) out.stmts.push(...guardedWrites(db, 'lists', segRows, ', member_count_at = NULL')); // #825: cached count stale

	// Scoring conditions compile like segments.
	const scoreRows = new Map<number, GuardedRow>();
	const scoreConds = await db
		.prepare("SELECT r.id, r.rules, d.name FROM score_rules r LEFT JOIN score_defs d ON d.id = r.score_id WHERE r.kind = 'condition' AND r.rules IS NOT NULL")
		.all<{ id: number; rules: string; name: string | null }>();
	for (const sr of scoreConds.results) {
		const set = parseObject(sr.rules);
		const list = ruleList(set);
		if (!set || !list) continue;
		const where = `a scoring condition of «${sr.name ?? 'a score'}»`;
		const r = apply(list, 'segment', where, placeKey('score_rules', 'rules', sr.id), true);
		if (!r.n) continue;
		if (put(scoreRows, 'score_rules', 'rules', sr.id, JSON.stringify({ ...set, rules: r.rules }), sr.rules, where)) out.scoring++;
	}
	if (scoreRows.size) out.stmts.push(...guardedWrites(db, 'score_rules', scoreRows));

	const gateRows = new Map<number, GuardedRow>();
	const steps = await db
		.prepare('SELECT s.id, s.gate_rules, a.name FROM automation_steps s JOIN automations a ON a.id = s.automation_id WHERE s.gate_rules IS NOT NULL')
		.all<{ id: number; gate_rules: string; name: string }>();
	for (const row of steps.results) {
		const set = parseGateRules(row.gate_rules);
		if (!set) continue;
		const where = `a Condition step of «${row.name}»`;
		const r = apply(set.rules, 'condition', where, placeKey('automation_steps', 'gate_rules', row.id));
		if (!r.n) continue;
		if (put(gateRows, 'automation_steps', 'gate_rules', row.id, JSON.stringify({ ...set, rules: r.rules }), row.gate_rules, where)) out.automation++;
	}
	if (gateRows.size) out.stmts.push(...guardedWrites(db, 'automation_steps', gateRows));

	// #836: an automation's contact conditions and "until conditions are met" waits (each counts as
	// one condition).
	const entryRows = new Map<number, GuardedRow>();
	const entries = await db.prepare('SELECT id, name, entry_rules FROM automations WHERE entry_rules IS NOT NULL').all<{ id: number; name: string; entry_rules: string }>();
	for (const a of entries.results) {
		const set = parseGateRules(a.entry_rules);
		if (!set) continue;
		const where = `the contact conditions of «${a.name}»`;
		const r = apply(set.rules, 'condition', where, placeKey('automations', 'entry_rules', a.id));
		if (!r.n) continue;
		if (put(entryRows, 'automations', 'entry_rules', a.id, JSON.stringify({ ...set, rules: r.rules }), a.entry_rules, where)) out.automation++;
	}
	if (entryRows.size) out.stmts.push(...guardedWrites(db, 'automations', entryRows));

	const waitRows = new Map<number, GuardedRow>();
	const waits = await db
		.prepare('SELECT s.id, s.wait_config, a.name FROM automation_steps s JOIN automations a ON a.id = s.automation_id WHERE s.wait_config IS NOT NULL')
		.all<{ id: number; wait_config: string; name: string }>();
	for (const w of waits.results) {
		const cfg = parseObject(w.wait_config);
		const set = cfg && cfg.rules && typeof cfg.rules === 'object' ? (cfg.rules as Record<string, unknown>) : null;
		const list = ruleList(set);
		if (!cfg || !set || !list) continue;
		const where = `a wait step of «${w.name}»`;
		const r = apply(list, 'condition', where, placeKey('automation_steps', 'wait_config', w.id), true);
		if (!r.n) continue;
		if (put(waitRows, 'automation_steps', 'wait_config', w.id, JSON.stringify({ ...cfg, rules: { ...set, rules: r.rules } }), w.wait_config, where)) out.automation++;
	}
	if (waitRows.size) out.stmts.push(...guardedWrites(db, 'automation_steps', waitRows));

	if (opts.all) {
		// Saved reports: the contact filters (compiled like a segment) and the entity filters.
		const reportRows = new Map<number, GuardedRow>();
		const reports = await db.prepare('SELECT id, name, spec FROM reports').all<{ id: number; name: string; spec: string }>();
		for (const rp of reports.results) {
			const spec = parseObject(rp.spec);
			if (!spec) continue;
			let changed = false;
			const filters = spec.filters && typeof spec.filters === 'object' ? (spec.filters as Record<string, unknown>) : null;
			const list = ruleList(filters);
			let next: Record<string, unknown> = spec;
			if (filters && list) {
				const r = apply(list, 'segment', `the report «${rp.name}»`, placeKey('reports', 'spec', rp.id));
				if (r.n) {
					next = { ...next, filters: { ...filters, rules: r.rules } };
					changed = true;
				}
			}
			const ef = opts.extras?.reportEntity;
			if (ef && Array.isArray(spec.entityFilters)) {
				let n = 0;
				const entityFilters = spec.entityFilters.map((f) => {
					const g = isRule(f) ? ef(f) : null;
					if (!g) return f;
					n++;
					return g;
				});
				if (n) {
					next = { ...next, entityFilters };
					changed = true;
				}
			}
			if (!changed) continue;
			if (put(reportRows, 'reports', 'spec', rp.id, JSON.stringify(next), rp.spec, `the report «${rp.name}»`)) out.reports++;
		}
		if (reportRows.size) out.stmts.push(...guardedWrites(db, 'reports', reportRows));

		await walkForms();

		// Saved contact views name groups by id (In group, Not in group, topic opted out). Seen as rules
		// so a merge can tell when one view names two of the groups.
		const vg = opts.extras?.viewGroup;
		const viewRows = new Map<number, GuardedRow>();
		const views = await db.prepare('SELECT id, name, filter FROM contact_views').all<{ id: number; name: string; filter: string }>();
		const VIEW_KEYS: [string, StoredRule['field'], string][] = [
			['in', 'list', 'in'],
			['notin', 'list', 'not'],
			['topic_out', 'topic', 'out']
		];
		for (const v of views.results) {
			const filter = parseObject(v.filter);
			if (!filter) continue;
			const named: StoredRule[] = [];
			for (const [key, field, op] of VIEW_KEYS) if (typeof filter[key] === 'string' || typeof filter[key] === 'number') named.push({ field, op, value: String(filter[key]) });
			opts.inspect?.({ where: `the saved view «${v.name}»`, rules: named, ctx: 'segment', key: placeKey('contact_views', 'filter', v.id) });
			if (!vg) continue;
			let n = 0;
			const next = { ...filter };
			for (const [key] of VIEW_KEYS) {
				const id = Number(String(filter[key] ?? '').trim());
				if (!Number.isInteger(id) || id <= 0) continue;
				const to = vg(id);
				if (to === null) continue;
				next[key] = String(to);
				n++;
			}
			if (!n) continue;
			if (put(viewRows, 'contact_views', 'filter', v.id, JSON.stringify(next), v.filter, `the saved view «${v.name}»`)) out.views++;
		}
		if (viewRows.size) out.stmts.push(...guardedWrites(db, 'contact_views', viewRows));
	}
	// #886: a delete walks forms too (`forms`, without `all`), so a form condition naming a deleted tag
	// or list is marked. With `all` they are walked in their usual place (between reports and views).
	if (opts.forms && !opts.all) await walkForms();
	out.conditions = out.scoring + out.automation;
	return out;
}

/**
 * The one rule invalidation (#228, shared by #836): every rule that `hits` in a stored rule set
 * (see `ruleRewriteStatements`) gets `invalid: marker`. Returns the writes (not run) and how many
 * segment rules / condition sets they change. Idempotent as long as `hits` skips rules already marked.
 */
export async function ruleMarkStatements(
	db: D1Database,
	hitsIn: (r: StoredRule, ctx: StoreCtx) => boolean,
	marker: string | ((r: { field: string }) => string),
	opts: { skip?: (key: string) => boolean; only?: (key: string) => boolean; forms?: boolean } = {}
): Promise<RuleMarks> {
	const markOf = typeof marker === 'string' ? () => marker : marker;
	const r = await ruleRewriteStatements(db, (rule, ctx) => (hitsIn(rule, ctx) ? { ...rule, invalid: markOf(rule) } : null), opts);
	return { stmts: r.stmts, segmentRules: r.segmentRules, conditions: r.conditions, segmentIds: r.segmentIds, planned: r.planned };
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
		(r) => !r.invalid && r.field === 'pipeline_stage' && ((r as { op?: string }).op === 'is' || (r as { op?: string }).op === 'not') && ids.has(textId(r.value)),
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
				.filter((r) => r && !r.invalid) // #864: a null entry names no score (left as stored)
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
export async function groupRuleMarks(db: D1Database, rawIds: number[], tagNames: string[] = [], opts: { skip?: (key: string) => boolean; forms?: boolean } = {}): Promise<RuleMarks> {
	const ids = new Set(rawIds);
	// #851: a rename's leftovers mark tag names only (nothing is deleted).
	if (ids.size === 0 && !tagNames.some((t) => t.trim())) return { stmts: [], segmentRules: 0, conditions: 0, segmentIds: [] };
	// #836: `tag` rules naming a deleted tag get `DELETED_TAG` in the same pass, matched the way
	// each place matches tags: exactly in segments and scoring, ignoring case in automation rules.
	const named = new Set(tagNames.map((t) => t.trim()).filter(Boolean));
	// Ignoring case, a name another surviving tag still answers is left alone (two tags can differ
	// only by case): those rules and gates still have something to match. #851: so is an exact name
	// a surviving tag has (a "has A" segment for a real tag A, created meanwhile).
	const survivors = named.size
		? (
				await db
					.prepare("SELECT name FROM lists WHERE kind = 'tag' AND id NOT IN (SELECT value FROM json_each(?))")
					.bind(JSON.stringify([...ids]))
					.all<{ name: string }>()
			).results.map((r) => r.name.trim())
		: [];
	const surviving = new Set(survivors.map((n) => n.toLowerCase()));
	const survivingExact = new Set(survivors);
	const exact = new Set([...named].filter((t) => !survivingExact.has(t)));
	const lower = new Set([...named].map((t) => t.toLowerCase()).filter((t) => !surviving.has(t)));
	// #864: a value that is not text used to throw; it names no tag (the rule is left as stored).
	const tagHit = (raw: unknown, ctx: StoreCtx) => {
		const v = valueText(raw);
		return v !== null && (ctx === 'segment' ? exact.has(v.trim()) : lower.has(v.trim().toLowerCase()));
	};
	const out = await ruleMarkStatements(
		db,
		(r, ctx) => {
			if (r.invalid) return false;
			// #886: a form's "contact has tag" / "is in list" (names ignoring case, ids; an `in` list by any value).
			if (ctx === 'form') {
				if (FORM_TAG_FIELDS.has(r.field)) return formRuleValues(r).some((v) => lower.has(v.trim().toLowerCase()));
				if (FORM_LIST_FIELDS.has(r.field)) return formRuleValues(r).some((v) => ids.has(textId(v)));
				return false;
			}
			// #836: `topic` rules name the topic list by id too.
			return ((r.field === 'list' || r.field === 'topic') && ids.has(textId(r.value))) || (r.field === 'tag' && tagHit(r.value, ctx));
		},
		(r) => (r.field === 'tag' || FORM_TAG_FIELDS.has(r.field) ? DELETED_TAG : DELETED_LIST),
		{ skip: opts.skip, forms: opts.forms }
	);
	const planned = out.planned ?? [];
	// #851: a legacy gate becomes a marked one-rule set, only while it is still a legacy gate (never
	// over a rule set saved meanwhile). A check then fails the batch unless the row holds that set, and
	// the row is planned (no rule set) so the caller's `changedMeanwhile` sees it and rebuilds: an
	// edit made at that moment is marked on the retry, never left unmarked.
	const legacyMark = (id: number, set: object, where: string) => {
		const json = JSON.stringify(set);
		out.stmts.push(
			db
				.prepare(
					`UPDATE automation_steps
					 SET gate_rules = ?, gate_kind = NULL, gate_name = NULL, gate_value = NULL, gate_ref_id = NULL, split_pct = NULL
					 WHERE id = ? AND gate_rules IS NULL`
				)
				.bind(json, id),
			db.prepare("SELECT CASE WHEN (SELECT gate_rules FROM automation_steps WHERE id = ?) IS ? THEN 1 ELSE json('changed meanwhile') END AS ok").bind(id, json)
		);
		planned.push({ table: 'automation_steps', id, old: { gate_rules: null }, where });
		out.conditions++;
	};
	// #836: a legacy single tag gate on a deleted tag becomes a one-rule set carrying the mark ("has no
	// tag" = a "not" rule: the automation pauses at it; "has tag": false, as on main).
	if (lower.size) {
		const gates = await db
			.prepare(
				`SELECT s.id, s.gate_kind, s.gate_name, a.name FROM automation_steps s JOIN automations a ON a.id = s.automation_id
				 WHERE s.gate_kind IN ('tag', 'no-tag') AND s.gate_rules IS NULL AND s.gate_name IS NOT NULL`
			)
			.all<{ id: number; gate_kind: string; gate_name: string; name: string }>();
		for (const st of gates.results) {
			if (!lower.has(st.gate_name.trim().toLowerCase())) continue;
			legacyMark(st.id, { match: 'all', rules: [{ field: 'tag', op: st.gate_kind === 'no-tag' ? 'not' : 'has', value: st.gate_name.trim(), invalid: DELETED_TAG }] }, `a Condition step of «${st.name}»`);
		}
	}
	for (const part of chunk([...ids])) {
		const legacy = await db
			.prepare(
				`SELECT s.id, s.gate_ref_id, a.name FROM automation_steps s JOIN automations a ON a.id = s.automation_id
				 WHERE s.gate_kind = 'list-member' AND s.gate_rules IS NULL AND s.gate_ref_id IN (${ph(part.length)})`
			)
			.bind(...part)
			.all<{ id: number; gate_ref_id: number; name: string }>();
		for (const st of legacy.results) {
			legacyMark(st.id, { match: 'all', rules: [{ field: 'list', op: 'in', value: String(st.gate_ref_id), invalid: DELETED_LIST }] }, `a Condition step of «${st.name}»`);
		}
	}
	return { ...out, planned };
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
				.filter((r) => r && r.field === 'list' && !r.invalid) // #864: a null entry used to throw
				.map((r) => textId(r.value))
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

export type RefCounts = { segments: number; steps: number; campaigns: number; webhookKeys: number; settings: number; forms: number; reports: number; views: number };

function emptyRefs(): RefCounts {
	return { segments: 0, steps: 0, campaigns: 0, webhookKeys: 0, settings: 0, forms: 0, reports: 0, views: 0 };
}

/** What a rename or merge rewrites (#839). */
export type GroupRewrite = {
	/** Tags renamed or merged away and the tag they become (`toId`: a rename keeps its id). */
	tags?: { from: { id: number; name: string }[]; toName: string; toId: number };
	/** Group ids merged away and the group they were merged into (merge only). */
	ids?: { from: number[]; to: number };
	/** List names renamed or merged away: the webhook key default list and the Luma list setting
	 *  name a list. (Ingest's built-in fallback list name is code, not data.) */
	listNames?: { from: string[]; toName: string };
	/** Merge only: refuse when one rule set names two of these groups (`checkGroups`, by id; tags
	 *  also by `checkTagNames`). */
	check?: { groupIds: number[]; tagNames: string[] };
};

/** #851: one rule set that names two of the merged groups. */
export type BothRow = { key: string; where: string; negative: boolean };

/** The built writes (not run), the counts they will report, and the rule sets a merge must refuse
 *  (#851: never among the planned writes). `probe` (null when there are none): one read whose `hit`
 *  is 1 when a by-name bulk update would change a row. */
export type BuiltRewrite = {
	stmts: D1PreparedStatement[];
	tally: (results: D1Result[], offset: number) => RefCounts;
	namesBoth: string[];
	/** #851: the same rule sets by `placeKey` (`negative`: one of its rules says "does not have" /
	 *  "is not in" or the like, see `ruleIsNegative`). */
	bothRows: BothRow[];
	planned: PlannedRow[];
	probe: D1PreparedStatement | null;
};

const FORM_TAG_FIELDS = new Set(['contact.has_tag', 'contact:has_tag', 'contact:tags']);
const FORM_LIST_FIELDS = new Set(['contact.in_list', 'contact:in_list']);

/** A form rule's value(s) mapped by `f` (null = unchanged); null when nothing changed. */
function mapFormRule(r: StoredRule, f: (v: string) => string | null): StoredRule | null {
	const raw = (r as { value?: unknown }).value;
	if (Array.isArray(raw)) {
		let n = 0;
		const value = raw.map((v) => {
			const g = f(String(v));
			if (g === null) return v;
			n++;
			return g;
		});
		return n ? ({ ...r, value } as unknown as StoredRule) : null;
	}
	if (typeof raw !== 'string') return null;
	if (r.op === 'in') {
		let n = 0;
		const parts = raw.split(',').map((v) => {
			const g = f(v);
			if (g === null) return v;
			n++;
			return g;
		});
		return n ? { ...r, value: parts.join(',') } : null;
	}
	const g = f(raw);
	return g === null ? null : { ...r, value: g };
}

/** The values a form rule names (an `in` list split on commas). */
function formRuleValues(r: StoredRule): string[] {
	const raw = (r as { value?: unknown }).value;
	if (Array.isArray(raw)) return raw.map(String);
	if (typeof raw !== 'string') return [];
	return r.op === 'in' ? raw.split(',') : [raw];
}

export const positiveIdOf = (v: unknown): number | null => {
	const n = Number(String(v ?? '').trim());
	return Number.isInteger(n) && n > 0 ? n : null;
};

/** #870: the id a stored rule value names, read only from text or a finite number (a list, an
 *  object or a yes / no names nothing, as every run-time reader reads it). */
export const storedIdOf = (v: unknown): number | null =>
	typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)) ? positiveIdOf(v) : null;

/**
 * #839: every write a tag / list rename or merge needs, built but not run, so the caller sends them
 * with the rename (or the merge's moves and deletes) in ONE batch: all or nothing. A rule's tag name
 * is matched the way its reader matches it (exactly in segments, scoring conditions and report
 * filters; ignoring case in automation rules, forms, steps and webhook keys), so a rule that matched
 * nobody before still matches nobody after. One statement per store: the count does not grow with
 * the data.
 */
export async function groupRewriteStatements(db: D1Database, spec: GroupRewrite): Promise<BuiltRewrite> {
	const stmts: D1PreparedStatement[] = [];
	const tags = spec.tags ?? null;
	const ids = spec.ids ?? null;
	const exact = new Set((tags?.from ?? []).map((t) => t.name.trim()));
	const lower = new Set([...exact].map((n) => n.toLowerCase()));
	const lowerList = [...lower];
	const idFrom = new Set(ids?.from ?? []);
	// #864: a value that is not text used to throw; it names no tag (the rule is left as stored).
	const tagHit = (raw: unknown, ctx: StoreCtx) => {
		const v = valueText(raw);
		return v !== null && (ctx === 'segment' ? exact.has(v.trim()) : lower.has(v.trim().toLowerCase()));
	};
	const toId = ids ? String(ids.to) : '';

	// Merge: a rule set naming two of the groups would change meaning ("has A or does not have B"
	// becomes everyone once A and B are one tag).
	const checkIds = new Set(spec.check?.groupIds ?? []);
	const checkExact = new Set((spec.check?.tagNames ?? []).map((n) => n.trim()));
	const checkLower = new Set([...checkExact].map((n) => n.toLowerCase()));
	const namesBoth: string[] = [];
	const both = new Map<string, BothRow>();
	const namedBoth = (key: string, where: string, negative: boolean) => {
		const prev = both.get(key);
		both.set(key, { key, where, negative: negative || !!prev?.negative });
		if (!namesBoth.includes(where)) namesBoth.push(where);
	};
	const inspect = spec.check
		? (seen: RuleSetSeen) => {
				const keys = new Set<string>();
				for (const r of seen.rules) {
					if (r.invalid) continue;
					if (seen.ctx === 'form') {
						if (FORM_TAG_FIELDS.has(r.field)) for (const v of formRuleValues(r)) if (checkLower.has(v.trim().toLowerCase())) keys.add(`n:${v.trim().toLowerCase()}`);
						if (FORM_LIST_FIELDS.has(r.field)) for (const v of formRuleValues(r)) if (checkIds.has(Number(v.trim()))) keys.add(`i:${v.trim()}`);
						continue;
					}
					const tv = r.field === 'tag' ? valueText(r.value) : null; // #864: a value that is not text used to throw
					if (tv !== null) {
						const v = tv.trim();
						if (seen.ctx === 'segment' ? checkExact.has(v) : checkLower.has(v.toLowerCase())) keys.add(`n:${seen.ctx === 'segment' ? v : v.toLowerCase()}`);
					}
					if (r.field === 'list' || r.field === 'topic') {
						// #870: read as the rewrite reads it (`storedIdOf`): a list of ids names nothing, so a set
						// left naming one gone group that way is not "two of the groups" after the merge.
						const id = storedIdOf(r.value);
						if (id !== null && checkIds.has(id)) keys.add(`i:${id}`);
					}
				}
				if (keys.size >= 2) namedBoth(seen.key, seen.where, seen.rules.some((r) => !r.invalid && ruleIsNegative(r)));
			}
		: undefined;

	const rw = await ruleRewriteStatements(
		db,
		(r, ctx) => {
			if (r.invalid) return null;
			if (ctx === 'form') {
				// #851: a value already holding the new name is no change (a case-only rename).
				if (tags && FORM_TAG_FIELDS.has(r.field)) return mapFormRule(r, (v) => (v !== tags.toName && lower.has(v.trim().toLowerCase()) ? tags.toName : null));
				if (ids && FORM_LIST_FIELDS.has(r.field)) return mapFormRule(r, (v) => (idFrom.has(Number(v.trim())) ? toId : null));
				return null;
			}
			if (tags && r.field === 'tag' && r.value !== tags.toName && tagHit(r.value, ctx)) return { ...r, value: tags.toName };
			// #870: only an id stored as text or a number. A list of ids (`[12]`) names nothing when the rule
			// runs; turned into the survivor's id it would suddenly name a real list.
			if (ids && (r.field === 'list' || r.field === 'topic') && idFrom.has(storedIdOf(r.value) ?? 0)) return { ...r, value: toId };
			return null;
		},
		{
			all: true,
			inspect,
			// #851: a rule set naming two of the groups is never rewritten (a merge refuses it; the
			// catch-up pass marks it instead).
			skip: spec.check ? (key) => both.has(key) : undefined,
			extras: {
				formAction: (a) => {
					if (tags && (a.type === 'add_tag' || a.type === 'remove_tag') && typeof a.tag === 'string' && a.tag !== tags.toName && lower.has(a.tag.trim().toLowerCase())) return { ...a, tag: tags.toName };
					if (ids && (a.type === 'add_to_list' || a.type === 'add_topic') && idFrom.has(positiveIdOf(a.list_id) ?? 0)) return { ...a, list_id: ids.to };
					return null;
				},
				reportEntity: (f) => (ids && f.field === 'audience' && idFrom.has(positiveIdOf(f.value) ?? 0) ? { ...f, value: toId } : null),
				viewGroup: (id) => (ids && idFrom.has(id) ? ids.to : null),
				// #886: a form question that adds a tag (by name, ignoring case) or a list / topic (by id).
				formMap: (m) => {
					if (tags && m.to === 'tag' && typeof m.name === 'string' && m.name !== tags.toName && lower.has(m.name.trim().toLowerCase())) return { ...m, name: tags.toName };
					if (ids && (m.to === 'list' || m.to === 'topic') && idFrom.has(positiveIdOf(m.list_id) ?? 0)) return { ...m, list_id: ids.to };
					return null;
				}
			}
		}
	);
	stmts.push(...rw.stmts);
	const planned: PlannedRow[] = [...rw.planned];
	const plan = (rows: Map<number, GuardedRow>, table: string, id: number, set: Record<string, string | null>, old: Record<string, string | null>, where: string) => {
		rows.set(id, { set, old });
		planned.push({ table, id, old, where });
	};
	const fixed: RefCounts = { ...emptyRefs(), segments: rw.segmentIds.length + rw.scoring, steps: rw.automation, forms: rw.forms, reports: rw.reports, views: rw.views };
	// Indexes (into `stmts`) of bulk updates whose changed-row counts are added at the end.
	const countSteps: number[] = [];
	const countCampaigns: number[] = [];
	const countKeys: number[] = [];
	const countSettings: number[] = [];
	// #851: each by-name bulk update, as `EXISTS` over the same rows, so the catch-up pass can tell
	// whether it has anything to do without running them.
	const probes: string[] = [];
	const probeBinds: unknown[] = [];
	const IN = '(SELECT value FROM json_each(?))';
	/** One by-name bulk update: `col` = `to` where `match` (one `?`, bound to `names`), the value not
	 *  already `to` (#851: a case-only rename is no change, and counts none). */
	const bulk = (counter: number[], table: string, col: string, match: string, to: string, names: string, extra = '') => {
		const where = `${extra}${match} AND ${col} IS NOT ?`;
		counter.push(stmts.length);
		stmts.push(db.prepare(`UPDATE ${table} SET ${col} = ? WHERE ${where}`).bind(to, names, to));
		probes.push(`EXISTS (SELECT 1 FROM ${table} WHERE ${where})`);
		probeBinds.push(names, to);
	};

	if (tags && lowerList.length) {
		const names = JSON.stringify(lowerList);
		// Tag steps, tag/no-tag conditions, engagement auto-tags; campaign auto-tags (all by name,
		// ignoring case, as their readers do).
		bulk(countSteps, 'automation_steps', 'tag_name', `LOWER(TRIM(tag_name)) IN ${IN}`, tags.toName, names);
		bulk(countSteps, 'automation_steps', 'gate_name', `LOWER(TRIM(gate_name)) IN ${IN}`, tags.toName, names, "gate_kind IN ('tag', 'no-tag') AND ");
		bulk(countSteps, 'automation_steps', 'tag_on_open', `LOWER(TRIM(tag_on_open)) IN ${IN}`, tags.toName, names);
		bulk(countSteps, 'automation_steps', 'tag_on_click', `LOWER(TRIM(tag_on_click)) IN ${IN}`, tags.toName, names);
		bulk(countCampaigns, 'campaigns', 'tag_on_open', `LOWER(TRIM(tag_on_open)) IN ${IN}`, tags.toName, names);
		bulk(countCampaigns, 'campaigns', 'tag_on_click', `LOWER(TRIM(tag_on_click)) IN ${IN}`, tags.toName, names);

		// #807: the names inside multi-tag steps' `tag_changes`. A tag that lands in both lists (add
		// Engaged, remove Hot, then Engaged merged into Hot) stays in Add and leaves Remove: the step
		// still gives the contact that tag, and never deletes and re-adds it. Sent after the tag_name
		// update above, so these rows end with their own mirror.
		const multiRows = new Map<number, GuardedRow>();
		const multi = await db
			.prepare("SELECT s.id, s.tag_changes, a.name FROM automation_steps s JOIN automations a ON a.id = s.automation_id WHERE s.type = 'tag' AND s.tag_changes IS NOT NULL")
			.all<{ id: number; tag_changes: string; name: string }>();
		for (const st of multi.results) {
			const c = stepTagChanges(st);
			const swap = (list: string[]) => cleanTagNames(list.map((n) => (lower.has(n.trim().toLowerCase()) ? tags.toName : n)));
			const add = swap(c.add);
			const adding = new Set(add.map((n) => n.toLowerCase()));
			const next = { add, remove: swap(c.remove).filter((n) => !adding.has(n.toLowerCase())) };
			if (JSON.stringify(next) === JSON.stringify(c)) continue;
			const mirror = legacyTagColumns(next);
			// Guarded on tag_changes only: the tag_name update above may already have changed the mirror.
			plan(multiRows, 'automation_steps', st.id, { tag_changes: JSON.stringify(next), tag_action: mirror.tag_action, tag_name: mirror.tag_name }, { tag_changes: st.tag_changes }, `a tag step of «${st.name}»`);
			// A step whose tag_name mirror (its first change) the update above rewrites is counted there.
			if (!lower.has(legacyTagColumns(c).tag_name.trim().toLowerCase())) fixed.steps++;
		}
		if (multiRows.size) stmts.push(...guardedWrites(db, 'automation_steps', multiRows));

		// Webhook keys' comma-separated default tags (same normalisation as /settings/webhooks).
		const keyRows = new Map<number, GuardedRow>();
		const keys = await db.prepare('SELECT id, label, default_tags FROM webhook_keys WHERE default_tags IS NOT NULL').all<{ id: number; label: string | null; default_tags: string }>();
		for (const k of keys.results) {
			const list = k.default_tags.split(',').map((t) => t.trim()).filter(Boolean);
			if (!list.some((t) => lower.has(t.toLowerCase()))) continue;
			const seen = new Set<string>();
			const next: string[] = [];
			for (const t of list.map((t) => (lower.has(t.toLowerCase()) ? tags.toName : t))) {
				if (seen.has(t.toLowerCase())) continue;
				seen.add(t.toLowerCase());
				next.push(t);
			}
			if (next.join(', ') === k.default_tags) continue; // #851: already holds the new name
			plan(keyRows, 'webhook_keys', k.id, { default_tags: next.join(', ') || null }, { default_tags: k.default_tags }, `the webhook key «${k.label ?? k.id}»`);
			fixed.webhookKeys++;
		}
		if (keyRows.size) stmts.push(...guardedWrites(db, 'webhook_keys', keyRows));
	}

	// #812: exit goals. A tag goal is evaluated by its tag id: a merged tag's id becomes the survivor's,
	// and the shown name follows; a goal stored before #812 (name only) is matched by name. A segment
	// goal naming a merged group follows it too.
	if (tags || ids) {
		const goalRows = new Map<number, GuardedRow>();
		const fromTagIds = new Set((tags?.from ?? []).map((t) => t.id));
		const goals = await db.prepare('SELECT id, name, exit_rules FROM automations WHERE exit_rules IS NOT NULL').all<{ id: number; name: string; exit_rules: string }>();
		for (const a of goals.results) {
			let changed = false;
			const parsed = parseExitRules(a.exit_rules);
			const where = `the exit goals of «${a.name}»`;
			// Merge: the goals are one set (any goal met ends the pass), so "gets A" and "loses B" would be
			// met by everyone once A and B are one group.
			if (spec.check) {
				const keys = new Set<string>();
				for (const g of parsed) {
					if (g.kind === 'tag' || g.kind === 'no_tag') {
						if (g.tag_id !== undefined ? checkIds.has(g.tag_id) : checkLower.has(g.tag.trim().toLowerCase())) keys.add(g.tag_id !== undefined ? `i:${g.tag_id}` : `n:${g.tag.trim().toLowerCase()}`);
					} else if (g.kind === 'segment' && checkIds.has(g.list_id)) keys.add(`i:${g.list_id}`);
				}
				if (keys.size >= 2) namedBoth(placeKey('automations', 'exit_rules', a.id), where, false);
			}
			const rules = parsed.map((r) => {
				if (tags && (r.kind === 'tag' || r.kind === 'no_tag')) {
					const hit = r.tag_id !== undefined ? fromTagIds.has(r.tag_id) : lower.has(r.tag.trim().toLowerCase());
					if (hit) {
						const next = { ...r, tag: tags.toName, ...(tags.toId > 0 ? { tag_id: tags.toId } : {}) };
						// #851: a goal already naming the new name and id is no change.
						if (next.tag !== r.tag || next.tag_id !== r.tag_id) changed = true;
						return next;
					}
				}
				if (ids && r.kind === 'segment' && idFrom.has(r.list_id)) {
					changed = true;
					return { ...r, list_id: ids.to };
				}
				return r;
			});
			if (!changed || both.has(placeKey('automations', 'exit_rules', a.id))) continue; // #851: never rewrite one naming two
			plan(goalRows, 'automations', a.id, { exit_rules: JSON.stringify(rules) }, { exit_rules: a.exit_rules }, where);
			fixed.steps++;
		}
		if (goalRows.size) stmts.push(...guardedWrites(db, 'automations', goalRows));
	}

	// Merge: trigger settings naming a merged group by id ("Opens an email" limited to a group, a
	// topic opt out / in), in both the trigger rows and the automations' copy of the first one.
	if (ids) {
		for (const table of ['automation_triggers', 'automations'] as const) {
			const rows = new Map<number, GuardedRow>();
			const res = await db.prepare(`SELECT id, trigger_config FROM ${table} WHERE trigger_config IS NOT NULL`).all<{ id: number; trigger_config: string }>();
			for (const t of res.results) {
				const cfg = parseObject(t.trigger_config);
				if (!cfg) continue;
				let n = 0;
				const next = { ...cfg };
				for (const key of ['list_id', 'topic_list_id']) {
					const id = positiveIdOf(cfg[key]);
					if (id !== null && idFrom.has(id)) {
						next[key] = ids.to;
						n++;
					}
				}
				if (!n) continue;
				plan(rows, table, t.id, { trigger_config: JSON.stringify(next) }, { trigger_config: t.trigger_config }, table === 'automations' ? `the start trigger of automation #${t.id}` : 'a start trigger');
				if (table === 'automation_triggers') fixed.steps++;
			}
			if (rows.size) stmts.push(...guardedWrites(db, table, rows));
		}
	}

	// #886: a scoring rule "Added to a list, segment or tag" names its group by id (`filter.list_id`).
	if (ids) {
		const ruleRows = new Map<number, GuardedRow>();
		const res = await db
			.prepare("SELECT r.id, r.filter, d.name FROM score_rules r LEFT JOIN score_defs d ON d.id = r.score_id WHERE r.kind = 'event' AND r.filter IS NOT NULL")
			.all<{ id: number; filter: string; name: string | null }>();
		for (const r of res.results) {
			const f = parseObject(r.filter);
			const id = f ? positiveIdOf(f.list_id) : null;
			if (!f || id === null || !idFrom.has(id)) continue;
			plan(ruleRows, 'score_rules', r.id, { filter: JSON.stringify({ ...f, list_id: ids.to }) }, { filter: r.filter }, `a scoring rule of «${r.name ?? 'a score'}»`);
		}
		if (ruleRows.size) stmts.push(...guardedWrites(db, 'score_rules', ruleRows));
	}

	// #886: sign-ups waiting for their confirmation email to be clicked: the lists (by name and id),
	// tags (by name) and topics (by id) they asked for are applied on confirm, so they follow too.
	const listLower = new Set((spec.listNames?.from ?? []).map((n) => n.trim().toLowerCase()));
	if (tags || ids || listLower.size) {
		const intentRows = new Map<number, GuardedRow>();
		let pending: { id: number; email: string; intent: string }[] = [];
		try {
			pending = (
				await db
					.prepare('SELECT id, email, intent FROM subscription_confirmations WHERE intent IS NOT NULL AND confirmed_at IS NULL AND cancelled_at IS NULL')
					.all<{ id: number; email: string; intent: string }>()
			).results;
		} catch {
			// before the double opt-in table exists
		}
		const uniq = (list: unknown[]) => {
			const seen = new Set<string>();
			return list.filter((v) => {
				const k = typeof v === 'string' ? v.trim().toLowerCase() : String(v);
				if (seen.has(k)) return false;
				seen.add(k);
				return true;
			});
		};
		for (const c of pending) {
			const it = parseObject(c.intent);
			if (!it) continue;
			const next: Record<string, unknown> = { ...it };
			let n = 0;
			const swap = (arr: unknown[], hit: (v: unknown) => boolean, to: unknown): unknown[] =>
				uniq(
					arr.map((v) => {
						if (!hit(v)) return v;
						n++;
						return to;
					})
				);
			if (tags && Array.isArray(it.tags)) {
				next.tags = swap(it.tags, (v) => typeof v === 'string' && v !== tags.toName && lower.has(v.trim().toLowerCase()), tags.toName);
			}
			if (listLower.size && spec.listNames && Array.isArray(it.lists)) {
				const toName = spec.listNames.toName;
				next.lists = swap(it.lists, (v) => typeof v === 'string' && v !== toName && listLower.has(v.trim().toLowerCase()), toName);
			}
			if (ids) {
				for (const key of ['list_ids', 'topics']) {
					const arr = it[key];
					if (Array.isArray(arr)) next[key] = swap(arr, (v) => idFrom.has(positiveIdOf(v) ?? 0), ids.to);
				}
			}
			if (!n) continue;
			plan(intentRows, 'subscription_confirmations', c.id, { intent: JSON.stringify(next) }, { intent: c.intent }, 'a sign-up waiting for confirmation');
		}
		if (intentRows.size) stmts.push(...guardedWrites(db, 'subscription_confirmations', intentRows));
	}

	if (spec.listNames?.from.length) {
		const names = JSON.stringify([...new Set(spec.listNames.from.map((n) => n.trim().toLowerCase()))]);
		bulk(countKeys, 'webhook_keys', 'default_list', `LOWER(TRIM(default_list)) IN ${IN}`, spec.listNames.toName, names);
		bulk(countSettings, 'app_state', 'value', `LOWER(TRIM(value)) IN ${IN}`, spec.listNames.toName, names, "key = 'luma_list' AND ");
	}

	const tally = (results: D1Result[], offset: number): RefCounts => {
		const sum = (idx: number[]) => idx.reduce((n, i) => n + (results[offset + i]?.meta.changes ?? 0), 0);
		return {
			...fixed,
			steps: fixed.steps + sum(countSteps),
			campaigns: fixed.campaigns + sum(countCampaigns),
			webhookKeys: fixed.webhookKeys + sum(countKeys),
			settings: fixed.settings + sum(countSettings)
		};
	};
	const probe = probes.length ? db.prepare(`SELECT (${probes.join(' OR ')}) AS hit`).bind(...probeBinds) : null;
	return { stmts, tally, namesBoth, bothRows: [...both.values()], planned, probe };
}

/** Rewrite every by-name reference to the tags `fromNames` to `toName` now, in one batch (see
 *  `groupRewriteStatements`). The tags keep their rows; for a rename or merge use those. */
export async function rewriteTagRefs(db: D1Database, fromNames: string[], toName: string): Promise<RefCounts> {
	const from = fromNames.map((n) => n.trim()).filter(Boolean);
	if (!from.length) return emptyRefs();
	const rows = await db
		.prepare("SELECT id, name FROM lists WHERE kind = 'tag' AND name IN (SELECT value FROM json_each(?))")
		.bind(JSON.stringify(from))
		.all<{ id: number; name: string }>();
	const into = await db.prepare("SELECT id FROM lists WHERE kind = 'tag' AND name = ? COLLATE NOCASE ORDER BY id LIMIT 1").bind(toName).first<{ id: number }>();
	const named = from.map((name) => ({ id: rows.results.find((r) => r.name === name)?.id ?? 0, name }));
	const built = await groupRewriteStatements(db, { tags: { from: named, toName, toId: into?.id ?? 0 } });
	if (!built.stmts.length) return emptyRefs();
	return built.tally(await db.batch(built.stmts), 0);
}

/** Rewrite by-name references to the lists `fromNames` now: webhook key default list and the Luma
 *  list setting. */
export async function rewriteListRefs(db: D1Database, fromNames: string[], toName: string): Promise<RefCounts> {
	const built = await groupRewriteStatements(db, { listNames: { from: fromNames, toName } });
	if (!built.stmts.length) return emptyRefs();
	return built.tally(await db.batch(built.stmts), 0);
}

/**
 * #839: another tag, not among `ids`, whose name differs from one of `names` only by capital letters.
 * Automation conditions, forms, tag steps and webhook keys match tag names ignoring case and can't
 * tell the two apart, so renaming or merging one of them would quietly change what those match.
 */
async function caseTwinProblem(db: D1Database, names: string[], ids: number[], verb: 'renamed' | 'merged'): Promise<string | null> {
	const lowerNames = [...new Set(names.map((n) => n.trim().toLowerCase()))];
	if (!lowerNames.length) return null;
	const twin = await db
		.prepare(
			`SELECT name FROM lists WHERE kind = 'tag' AND id NOT IN (SELECT value FROM json_each(?))
			 AND LOWER(TRIM(name)) IN (SELECT value FROM json_each(?)) ORDER BY id LIMIT 1`
		)
		.bind(JSON.stringify(ids), JSON.stringify(lowerNames))
		.first<{ name: string }>();
	if (!twin) return null;
	return `Another tag, “${twin.name}”, has the same name apart from capital letters. Automation conditions, forms and tag steps can't tell the two apart, so this tag can't be ${verb} while both exist. Merge the two tags into one first.`;
}

/** #839: the refusal for a merge where one set of conditions names two of the merged groups. */
function namesBothMessage(kind: string, where: string[]): string {
	const shown = where.slice(0, 5).join(', ');
	const more = where.length > 5 ? ` and ${where.length - 5} more` : '';
	return `These can't be merged: ${shown}${more} ${where.length === 1 ? 'uses' : 'use'} two of these ${kind}s in the same set of conditions, so merging would change who ${where.length === 1 ? 'it matches' : 'they match'}. Change those conditions first.`;
}

/**
 * #839: where rules, steps, forms or settings already name `target`, a tag or list name no group has
 * yet, matched the way each reader matches it (exactly in segment, scoring and report rules,
 * ignoring capital letters elsewhere). Renaming (or merging into a new group) under that name would
 * make them start matching that group's members. A use that already names one of `sources` the same
 * way is left out (it is rewritten anyway).
 */
export async function targetNameUses(db: D1Database, kind: 'tag' | 'list', target: string, sources: string[]): Promise<string[]> {
	const t = target.trim();
	const tl = t.toLowerCase();
	const srcExact = new Set(sources.map((n) => n.trim()));
	const srcLower = new Set([...srcExact].map((n) => n.toLowerCase()));
	const names = (v: string, ctx: StoreCtx) => {
		const x = v.trim();
		return ctx === 'segment' ? x === t && !srcExact.has(x) : x.toLowerCase() === tl && !srcLower.has(x.toLowerCase());
	};
	const lowerHit = (v: unknown) => typeof v === 'string' && names(v, 'form');
	const out: string[] = [];
	const add = (where: string) => {
		if (!out.includes(where)) out.push(where);
	};
	if (kind === 'list') {
		const [keys, luma] = await db.batch([
			db.prepare('SELECT id, label, default_list FROM webhook_keys WHERE default_list IS NOT NULL'),
			db.prepare("SELECT value FROM app_state WHERE key = 'luma_list'")
		]);
		for (const k of keys.results as { id: number; label: string | null; default_list: string }[]) if (lowerHit(k.default_list)) add(`the webhook key «${k.label ?? k.id}»`);
		for (const r of luma.results as { value: string | null }[]) if (lowerHit(r.value)) add('the Luma list setting');
		return out;
	}
	await ruleRewriteStatements(db, () => null, {
		all: true,
		inspect: (seen) => {
			for (const r of seen.rules) {
				if (r.invalid) continue;
				if (seen.ctx === 'form' ? FORM_TAG_FIELDS.has(r.field) && formRuleValues(r).some((v) => names(v, 'form')) : r.field === 'tag' && typeof (r.value ?? '') === 'string' && names(r.value ?? '', seen.ctx)) add(seen.where); // #864: not text used to throw
			}
		},
		extras: {
			formAction: (a) => {
				if ((a.type === 'add_tag' || a.type === 'remove_tag') && lowerHit(a.tag)) add('a form action');
				return null;
			}
		}
	});
	const steps = await db
		.prepare(
			`SELECT s.tag_name, s.gate_kind, s.gate_name, s.tag_on_open, s.tag_on_click, s.tag_changes, a.name FROM automation_steps s
			 JOIN automations a ON a.id = s.automation_id
			 WHERE s.tag_name IS NOT NULL OR s.gate_kind IN ('tag', 'no-tag') OR s.tag_on_open IS NOT NULL OR s.tag_on_click IS NOT NULL OR s.tag_changes IS NOT NULL`
		)
		.all<{ tag_name: string | null; gate_kind: string | null; gate_name: string | null; tag_on_open: string | null; tag_on_click: string | null; tag_changes: string | null; name: string }>();
	for (const st of steps.results) {
		const c = st.tag_changes ? stepTagChanges({ tag_changes: st.tag_changes }) : { add: [] as string[], remove: [] as string[] };
		if (
			lowerHit(st.tag_name) ||
			((st.gate_kind === 'tag' || st.gate_kind === 'no-tag') && lowerHit(st.gate_name)) ||
			lowerHit(st.tag_on_open) ||
			lowerHit(st.tag_on_click) ||
			[...c.add, ...c.remove].some(lowerHit)
		)
			add(`a step of «${st.name}»`);
	}
	const camps = await db
		.prepare('SELECT subject, tag_on_open, tag_on_click FROM campaigns WHERE tag_on_open IS NOT NULL OR tag_on_click IS NOT NULL')
		.all<{ subject: string | null; tag_on_open: string | null; tag_on_click: string | null }>();
	for (const c of camps.results) if (lowerHit(c.tag_on_open) || lowerHit(c.tag_on_click)) add(`the campaign “${c.subject || 'no subject'}”`);
	const keys = await db.prepare('SELECT id, label, default_tags FROM webhook_keys WHERE default_tags IS NOT NULL').all<{ id: number; label: string | null; default_tags: string }>();
	for (const k of keys.results) if (k.default_tags.split(',').some(lowerHit)) add(`the webhook key «${k.label ?? k.id}»`);
	const goals = await db.prepare('SELECT name, exit_rules FROM automations WHERE exit_rules IS NOT NULL').all<{ name: string; exit_rules: string }>();
	// A goal with a tag id names that tag, not a name; only goals stored before #812 go by name.
	for (const a of goals.results) if (parseExitRules(a.exit_rules).some((g) => (g.kind === 'tag' || g.kind === 'no_tag') && g.tag_id === undefined && lowerHit(g.tag))) add(`the exit goals of «${a.name}»`);
	return out;
}

/** #839: the refusal for a rename or merge onto a name that rules already use. */
function targetNameMessage(kind: string, target: string, where: string[], verb: 'Renaming' | 'Merging'): string {
	const shown = where.slice(0, 5).join(', ') + (where.length > 5 ? ` and ${where.length - 5} more` : '');
	return `${shown} already ${where.length === 1 ? 'names' : 'name'} “${target}”, a ${kind} that doesn't exist yet. ${verb} under that name would make ${where.length === 1 ? 'it' : 'them'} match this ${kind}'s members. Change ${where.length === 1 ? 'that' : 'those'} first, or pick another name.`;
}

/**
 * #839: a campaign (any status: a canceled one can be reopened as a draft, a sent one duplicated with
 * its audience) whose included side reaches one of the merged groups and whose excluded side another (directly, or one level through a rule-based segment's rules), would
 * have one group on both sides after the merge. The subjects of up to 5 such campaigns.
 */
export async function mixedAudienceCampaigns(db: D1Database, involvedIds: number[], tagNames: { name: string; key: string }[]): Promise<string[]> {
	const involved = new Set(involvedIds);
	const auds = await db
		.prepare(
			`SELECT ca.campaign_id, ca.list_id, ca.mode, c.subject FROM campaign_audiences ca JOIN campaigns c ON c.id = ca.campaign_id
			 ORDER BY ca.campaign_id`
		)
		.all<{ campaign_id: number; list_id: number; mode: string; subject: string | null }>();
	if (!auds.results.length) return [];
	const segs = await db.prepare("SELECT id, rules FROM lists WHERE kind = 'segment' AND rules IS NOT NULL").all<{ id: number; rules: string }>();
	const reach = new Map<number, Set<string>>();
	for (const s of segs.results) {
		const keys = new Set<string>();
		for (const r of (parseRules(s.rules)?.rules ?? []) as unknown[] as StoredRule[]) {
			// #856: saved data that isn't a rule object reaches nothing (the guard in the batch reads it the same way).
			if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
			if (r.invalid) continue;
			const id = r.field === 'list' || r.field === 'topic' ? positiveIdOf(r.value) : null;
			if (id !== null && involved.has(id)) keys.add(`i:${id}`);
			const v: unknown = r.value;
			if (r.field === 'tag' && typeof v === 'string') for (const t of tagNames) if (v.trim() === t.name.trim()) keys.add(t.key);
		}
		if (keys.size) reach.set(s.id, keys);
	}
	const byCampaign = new Map<number, { subject: string | null; inc: Set<string>; exc: Set<string> }>();
	for (const a of auds.results) {
		const c = byCampaign.get(a.campaign_id) ?? { subject: a.subject, inc: new Set<string>(), exc: new Set<string>() };
		const side = a.mode === 'exclude' ? c.exc : c.inc;
		if (involved.has(a.list_id)) side.add(`i:${a.list_id}`);
		for (const k of reach.get(a.list_id) ?? []) side.add(k);
		byCampaign.set(a.campaign_id, c);
	}
	const out: string[] = [];
	for (const c of byCampaign.values()) {
		if ([...c.inc].some((x) => [...c.exc].some((y) => x !== y))) out.push(`“${c.subject || 'no subject'}”`);
		if (out.length >= 5) break;
	}
	return out;
}

/** #856: the refusal for a campaign that includes one of the merged groups and excludes another. */
function mixedAudienceMessage(mixed: string[], kind: string): string {
	return `These can't be merged: ${mixed.join(', ')} sends to one of them and excludes another (directly or through a segment's rules), and the merged ${kind} can't be both. Change that campaign's audience first.`;
}

/** #856: the refusal when the guard stopped the merge but no campaign can be named any more. */
const MIXED_AUDIENCE_UNNAMED = 'A campaign saved at the same moment includes one of these groups and excludes another. Nothing was merged. Try again.';

/** #856: the text the guard's failure carries (SQLite's "bad JSON path: '<this>'"), so a merge can tell it from any other failure. */
const MIXED_AUDIENCE_GUARD_TAG = 'merge-guard-856 mixed audience';

/** #856: did this batch fail because the mixed-audience guard fired? */
function isMixedAudienceGuardError(e: unknown): boolean {
	const texts = [e instanceof Error ? e.message : String(e), e instanceof Error && e.cause ? String(e.cause) : ''];
	return texts.some((t) => t.includes(MIXED_AUDIENCE_GUARD_TAG));
}

/** The characters JavaScript's `trim()` (and `Number()`) strip, for SQLite's `trim(x, chars)`. */
const JS_TRIM_CHARS = 'char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)';

/**
 * #856: the same test as `mixedAudienceCampaigns`, as one statement inside the merge's own batch, so
 * a campaign saved after the early check still stops the merge. It makes the batch fail (a JSON path
 * that isn't one, carrying `MIXED_AUDIENCE_GUARD_TAG`) when any campaign, whatever its status, has an
 * include reaching one of the groups (`groupIds`: every merged group and the survivor) and an exclude
 * reaching another: directly, or one level through a rule-based segment's `list` / `topic` rules (by
 * id) or `tag` rules (by name, `tagNames` = `{ name, key }` where `key` names the group the tag is).
 * Read before any repoint in the batch, so it sees the audiences as they are.
 *
 * Saved rules are read the way the early check reads them (`parseRules`, `positiveIdOf`), and never
 * so that malformed data throws: rules that aren't JSON, a `rules` that isn't an array, or an element
 * that isn't an object reach nothing. Every JSON function that could throw sits behind a CASE (SQLite
 * evaluates CASE lazily; it promises no order for AND or WHERE). An id is what
 * `Number(String(v).trim())` makes of the value, a positive integer: a JSON number, or text in
 * JavaScript number syntax (decimal with sign, fraction or exponent, or 0x / 0o / 0b), after peeling
 * one-element arrays (`String([12])` is "12"). Hex, octal and binary are matched against the ids'
 * own spellings (`hex` / `oct` / `bin`, built here), decimals by value. The steps are MATERIALIZED:
 * flattened, each column would be pasted into the next as a whole expression, and the statement grows
 * until SQLite runs out of memory preparing it.
 */
export function mixedAudienceGuard(db: D1Database, groupIds: number[], tagNames: { name: string; key: string }[]): D1PreparedStatement {
	const WS = JS_TRIM_CHARS;
	const ids = groupIds.map((id) => ({ id, hex: id.toString(16), oct: id.toString(8), bin: id.toString(2) }));
	const notInvalid = `(json_type(r.value, '$.invalid') IS NULL OR json_type(r.value, '$.invalid') IN ('null', 'false') OR json_extract(r.value, '$.invalid') IN (0, ''))`;
	// The value's spelling as a key: `x:` / `o:` / `b:` + the digits without leading zeros, or `d:` + the
	// decimal's integer value; NULL when it isn't a positive integer in any of them.
	const based = (prefix: string, bad: string, tag: string) =>
		`WHEN low GLOB '${prefix}?*' AND substr(low, 3) NOT GLOB '*[^${bad}]*' THEN '${tag}:' || ltrim(substr(low, 3), '0')`;
	const decimal = `WHEN mant NOT GLOB '*[^0-9.]*' AND mant GLOB '*[0-9]*' AND length(mant) - length(replace(mant, '.', '')) <= 1
		   AND (ex IS NULL OR (exd GLOB '[0-9]*' AND exd NOT GLOB '*[^0-9]*'))
		   AND CAST(u AS REAL) > 0 AND CAST(u AS REAL) < 9e18 AND CAST(u AS REAL) = CAST(CAST(u AS REAL) AS INTEGER)
		 THEN 'd:' || CAST(CAST(u AS REAL) AS INTEGER)`;
	return db
		.prepare(
			`WITH ids(v, hx, oc, bn) AS (
			   SELECT json_extract(value, '$.id'), json_extract(value, '$.hex'), json_extract(value, '$.oct'), json_extract(value, '$.bin') FROM json_each(?1)
			 ),
			 idkeys(v, key) AS (
			   SELECT v, 'd:' || v FROM ids UNION ALL SELECT v, 'x:' || hx FROM ids UNION ALL SELECT v, 'o:' || oc FROM ids UNION ALL SELECT v, 'b:' || bn FROM ids
			 ),
			 names(n, k) AS (SELECT trim(json_extract(value, '$.name'), ${WS}), json_extract(value, '$.key') FROM json_each(?2)),
			 -- MATERIALIZED must stay: without it SQLite pastes each stage into the next and runs out of memory preparing the statement.
			 segs(seg_id, doc) AS MATERIALIZED (
			   SELECT s.id, CASE WHEN json_valid(s.rules) THEN CASE WHEN json_type(s.rules, '$.rules') = 'array' THEN s.rules END END
			   FROM lists s WHERE s.kind = 'segment' AND s.id IN (SELECT list_id FROM campaign_audiences)
			 ),
			 rules(seg_id, field, val, ok) AS MATERIALIZED (
			   SELECT g.seg_id,
			     CASE WHEN r.type = 'object' THEN json_extract(r.value, '$.field') END,
			     CASE WHEN r.type = 'object' THEN r.value -> '$.value' END,
			     CASE WHEN r.type = 'object' THEN ${notInvalid} ELSE 0 END
			   FROM segs g JOIN json_each(g.doc, '$.rules') r
			 ),
			 leafs(seg_id, j) AS MATERIALIZED (
			   SELECT seg_id, CASE WHEN json_type(val) = 'array' THEN rtrim(ltrim(val, '['), ']') ELSE val END
			   FROM rules WHERE ok AND field IN ('list', 'topic')
			 ),
			 toks(seg_id, t) AS MATERIALIZED (
			   SELECT seg_id,
			     CASE WHEN json_valid(j) THEN CASE json_type(j) WHEN 'integer' THEN j WHEN 'real' THEN j WHEN 'text' THEN trim(j ->> '$', ${WS}) END END
			   FROM leafs
			 ),
			 signed(seg_id, low, u) AS MATERIALIZED (
			   SELECT seg_id, lower(t), lower(CASE WHEN substr(t, 1, 1) = '+' THEN substr(t, 2) ELSE t END) FROM toks WHERE t <> ''
			 ),
			 split(seg_id, low, u, mant, ex) AS MATERIALIZED (
			   SELECT seg_id, low, u,
			     CASE WHEN instr(u, 'e') > 0 THEN substr(u, 1, instr(u, 'e') - 1) ELSE u END,
			     CASE WHEN instr(u, 'e') > 0 THEN substr(u, instr(u, 'e') + 1) END
			   FROM signed
			 ),
			 n(seg_id, low, u, mant, ex, exd) AS MATERIALIZED (
			   SELECT seg_id, low, u, mant, ex, CASE WHEN substr(ex, 1, 1) IN ('+', '-') THEN substr(ex, 2) ELSE ex END FROM split
			 ),
			 keyed(seg_id, key) AS MATERIALIZED (
			   SELECT seg_id, CASE ${based('0x', '0-9a-f', 'x')} ${based('0o', '0-7', 'o')} ${based('0b', '01', 'b')} ${decimal} END FROM n
			 ),
			 reach(campaign_id, mode, k) AS (
			   SELECT ca.campaign_id, ca.mode, 'i:' || ca.list_id FROM campaign_audiences ca WHERE ca.list_id IN (SELECT v FROM ids)
			   UNION
			   SELECT ca.campaign_id, ca.mode, 'i:' || i.v FROM keyed kd JOIN idkeys i ON i.key = kd.key JOIN campaign_audiences ca ON ca.list_id = kd.seg_id
			   UNION
			   SELECT ca.campaign_id, ca.mode, nm.k FROM rules r JOIN names nm
			     ON r.ok AND r.field = 'tag' AND json_type(r.val) = 'text' AND trim(r.val ->> '$', ${WS}) = nm.n
			     JOIN campaign_audiences ca ON ca.list_id = r.seg_id
			 )
			 SELECT CASE WHEN EXISTS (
			   SELECT 1 FROM reach a JOIN reach b ON b.campaign_id = a.campaign_id AND b.mode = 'exclude' AND b.k <> a.k
			   WHERE a.mode <> 'exclude'
			 ) THEN json_extract('{}', '${MIXED_AUDIENCE_GUARD_TAG}') ELSE 1 END AS ok`
		)
		.bind(JSON.stringify(ids), JSON.stringify(tagNames));
}

/**
 * #851: what a rename / merge still left after its catch-up pass, by what happened to it (each a
 * list of places, display text):
 * - `marked`: marked as using a deleted tag or list, so it matches nobody; `notMarked`: could be
 *   marked, but the marking did not go through; `byHand`: a store that is never marked (forms,
 *   reports, saved views, webhook keys, exit goals, start triggers, multi-tag steps, campaigns).
 * - Merge only, a rule set naming two of the merged groups (never rewritten): `changed` = every
 *   rule in it marked and it shows under Needs attention (a segment, or an automation rule set with
 *   a "does not have" / "is not in" rule); `changedHidden` = every rule marked but it is not listed
 *   there (a scoring condition, an automation set with only "has" / "is in" rules); `changedByHand`
 *   = not marked (a form, report, saved view or exit goal, or the marking failed).
 * - `held`: old names a new group of the same kind took meanwhile (its rules were left alone).
 * - `unfinished`: the check itself did not finish (the rename or merge still went through).
 */
export type Leftover = {
	verb: 'renamed' | 'merged';
	kind: string;
	marked: string[];
	notMarked: string[];
	byHand: string[];
	changed: string[];
	changedHidden: string[];
	changedByHand: string[];
	held: string[];
	unfinished: boolean;
};

/** #851: nothing left behind. */
export function noLeftover(verb: Leftover['verb'], kind: string): Leftover {
	return { verb, kind, marked: [], notMarked: [], byHand: [], changed: [], changedHidden: [], changedByHand: [], held: [], unfinished: false };
}

/** #851: true when the result has something to say beyond the rename / merge itself. */
export function hasLeftover(l: Leftover): boolean {
	return (
		l.unfinished ||
		[l.held, l.marked, l.notMarked, l.byHand, l.changed, l.changedHidden, l.changedByHand].some((x) => x.length > 0)
	);
}

export type RenameResult = { ok: true; name: string; refs: RefCounts; leftover: Leftover } | { ok: false; error: string };

/** Rename a list / segment / tag. Unique per kind (case-insensitive); nothing may be renamed
 *  to `snapshot:approved` unless it already is (#110). Name references follow the rename, in the
 *  same batch as the rename itself (#839: all or nothing). */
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
	if (name === g.name) return { ok: true, name, refs: emptyRefs(), leftover: noLeftover('renamed', g.kind) };
	if (g.kind === 'tag') {
		const twin = await caseTwinProblem(db, [g.name], [g.id], 'renamed');
		if (twin) return { ok: false, error: twin };
	}
	if (g.kind === 'tag' || g.kind === 'list') {
		const uses = await targetNameUses(db, g.kind, name, [g.name]);
		if (uses.length) return { ok: false, error: targetNameMessage(g.kind, name, uses, 'Renaming') };
	}

	// Built from one read, sent in one batch with the rename. An item saved in between makes the batch
	// fail as a whole (guardedWrites); it is built and tried once more, then refused, never half done.
	const spec: GroupRewrite | null =
		g.kind === 'tag'
			? { tags: { from: [{ id: g.id, name: g.name }], toName: name, toId: g.id } }
			: g.kind === 'list'
				? { listNames: { from: [g.name], toName: name } }
				: null;
	for (let attempt = 1; ; attempt++) {
		const built = spec ? await groupRewriteStatements(db, spec) : null;
		let results: D1Result[];
		try {
			results = await db.batch([db.prepare('UPDATE lists SET name = ? WHERE id = ?').bind(name, g.id), ...(built?.stmts ?? [])]);
		} catch (e) {
			const changed = built ? await changedMeanwhile(db, built.planned) : [];
			if (!changed.length) throw e;
			if (attempt >= 2) return { ok: false, error: changedMeanwhileMessage('renamed', changed) };
			continue;
		}
		const refs = built ? built.tally(results, 1) : emptyRefs();
		if (!spec) return { ok: true, name, refs, leftover: noLeftover('renamed', g.kind) };
		// #851: rules created while this ran still name the old name: one extra pass. Never throws.
		const after = await catchUpRefs(db, spec, { goneIds: [], keepId: g.id, verb: 'renamed', kind: g.kind });
		return { ok: true, name, refs: addRefs(refs, after.refs), leftover: after.leftover };
	}
}

/** #839: the refusal when items were edited while a rename or merge ran (nothing was changed). */
function changedMeanwhileMessage(verb: 'renamed' | 'merged', where: string[]): string {
	const shown = where.slice(0, 5).join(', ') + (where.length > 5 ? ` and ${where.length - 5} more` : '');
	return `Nothing was ${verb}: ${shown} ${where.length === 1 ? 'was' : 'were'} changed by someone else at the same moment. Try again.`;
}

function addRefs(a: RefCounts, b: RefCounts): RefCounts {
	const out = { ...a };
	for (const k of Object.keys(b) as (keyof RefCounts)[]) out[k] += b[k];
	return out;
}

/** #852: the app_state key of the newsletter archive's Auto-publish lists (a JSON array of list ids). */
const AUTO_GROUPS_KEY = 'archive_auto_groups';
/** Its value read as a JSON array; anything else reads as empty (json_each never sees bad JSON). */
const AUTO_GROUPS_VALUE = `(CASE WHEN json_valid(app_state.value) THEN (CASE WHEN json_type(app_state.value) = 'array' THEN app_state.value ELSE '[]' END) ELSE '[]' END)`;
/** One stored element (`a`, a json_each row) as an id. */
const AUTO_GROUPS_ID = (a: string) => `CAST(${a}.value AS INTEGER)`;
/** One stored element kept exactly as stored (an object or array stays JSON, not a string). */
const AUTO_GROUPS_KEEP = (a: string) => `(CASE WHEN ${a}.type IN ('object', 'array') THEN json(${a}.value) ELSE ${a}.value END)`;
/** The merged-away ids, bound as ?1 (one JSON array). */
const AUTO_GROUPS_GONE = '(SELECT value FROM json_each(?1))';
/** True when the stored array names one of the merged-away ids. */
const AUTO_GROUPS_HIT = `EXISTS (SELECT 1 FROM json_each(${AUTO_GROUPS_VALUE}) j WHERE ${AUTO_GROUPS_ID('j')} IN ${AUTO_GROUPS_GONE})`;

/**
 * #852: the Auto-publish update, fail closed: a merge never adds a group an admin did not pick.
 * - Into an existing group (`survivorNew` false): the merged-away ids are removed and nothing is
 *   added. The write never names the survivor, so whether it was listed decides nothing here and
 *   a settings save at the same moment cannot make the merge add it.
 * - Into a group this merge created (`survivorNew` true): each merged-away id is replaced by the
 *   survivor (?2) in its place, listed once (a new name has no earlier private purpose).
 * Only when a merged-away id is listed (`AUTO_GROUPS_HIT`), so nothing is written when nothing
 * changes and a value that is not a JSON array is never written. Other entries are kept as stored,
 * in their order: json_group_array over a subquery ordered by the array index (`j.key`).
 */
function autoGroupsUpdate(db: D1Database, toId: number, idsJson: string, survivorNew: boolean): D1PreparedStatement {
	if (!survivorNew) {
		return db
			.prepare(
				`UPDATE app_state SET value = (
					SELECT json_group_array(v) FROM (
						SELECT ${AUTO_GROUPS_KEEP('j')} AS v FROM json_each(${AUTO_GROUPS_VALUE}) j
						WHERE ${AUTO_GROUPS_ID('j')} NOT IN ${AUTO_GROUPS_GONE}
						ORDER BY j.key
					)
				)
				WHERE key = '${AUTO_GROUPS_KEY}' AND ${AUTO_GROUPS_HIT}`
			)
			.bind(idsJson);
	}
	const mapped = (a: string) => `(CASE WHEN ${AUTO_GROUPS_ID(a)} IN ${AUTO_GROUPS_GONE} THEN ?2 ELSE ${AUTO_GROUPS_ID(a)} END)`;
	return db
		.prepare(
			`UPDATE app_state SET value = (
				SELECT json_group_array(v) FROM (
					SELECT (CASE WHEN ${AUTO_GROUPS_ID('j')} IN ${AUTO_GROUPS_GONE} THEN ?2 ELSE ${AUTO_GROUPS_KEEP('j')} END) AS v
					FROM json_each(${AUTO_GROUPS_VALUE}) j
					WHERE NOT (${mapped('j')} = ?2 AND EXISTS (SELECT 1 FROM json_each(${AUTO_GROUPS_VALUE}) k WHERE k.key < j.key AND ${mapped('k')} = ?2))
					ORDER BY j.key
				)
			)
			WHERE key = '${AUTO_GROUPS_KEY}' AND ${AUTO_GROUPS_HIT}`
		)
		.bind(idsJson, toId);
}

/** #852: what the Auto-publish update did, from the read just before it in the same batch. */
export type AutoPublishChange = {
	/** The merged-away ids that were listed (and are no longer). */
	removed: number[];
	/** The survivor was listed before this write. */
	survivorListed: boolean;
	/** The survivor was added in their place (only for a survivor this merge created). */
	survivorAdded: boolean;
};

const noAutoPublishChange = (): AutoPublishChange => ({ removed: [], survivorListed: false, survivorAdded: false });

/** Reads the `autoPublishReadAt` / `autoPublishAt` results of one batch. */
function autoPublishChangeOf(read: D1Result | undefined, write: D1Result | undefined, survivorNew: boolean): AutoPublishChange {
	const row = (read?.results?.[0] ?? null) as { removed: string | null; listed: number | null } | null;
	if (!row || (write?.meta.changes ?? 0) === 0) return { ...noAutoPublishChange(), survivorListed: (row?.listed ?? 0) === 1 };
	let removed: number[] = [];
	try {
		const v = JSON.parse(row.removed ?? '[]');
		if (Array.isArray(v)) removed = [...new Set(v.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
	} catch {
		removed = [];
	}
	return { removed, survivorListed: row.listed === 1, survivorAdded: survivorNew && removed.length > 0 };
}

/** Two results of the same merge (main batch, then catch-up) as one. */
function addAutoPublish(a: AutoPublishChange, b: AutoPublishChange): AutoPublishChange {
	return {
		removed: [...new Set([...a.removed, ...b.removed])],
		survivorListed: a.survivorListed || b.survivorListed,
		survivorAdded: a.survivorAdded || b.survivorAdded
	};
}

/**
 * The repoints a merge needs outside the rule stores, by id (`idsJson` = the merged-away ids): start
 * triggers, legacy list-member Conditions, campaigns' list and audiences, topics and topic opt-outs,
 * and (#852) the newsletter archive's Auto-publish lists (`autoGroupsUpdate`; `survivorNew` = the
 * survivor was created by this merge). Shared by the merge's own batch and its #851 catch-up pass
 * (`probe`: one read, `hit` = 1 when any of them would change a row). `gateAt` / `campaignsAt` index
 * the gate and campaign list updates; `autoPublishReadAt` the read of the Auto-publish lists just
 * before their update (`autoPublishAt`), in the same batch, so it sees exactly what the update changed.
 */
function mergeRepoints(
	db: D1Database,
	toId: number,
	idsJson: string,
	survivorNew: boolean
): { stmts: D1PreparedStatement[]; probe: D1PreparedStatement; gateAt: number; campaignsAt: number; autoPublishReadAt: number; autoPublishAt: number } {
	const IN = '(SELECT value FROM json_each(?))';
	const stmts = [
		// #805: every start trigger on a merged group, then the copy in the old column.
		db.prepare(`UPDATE automation_triggers SET trigger_list_id = ? WHERE trigger_list_id IN ${IN}`).bind(toId, idsJson),
		db.prepare(`UPDATE automations SET trigger_list_id = ? WHERE trigger_list_id IN ${IN}`).bind(toId, idsJson),
		db.prepare(`UPDATE automation_steps SET gate_ref_id = ? WHERE gate_kind = 'list-member' AND gate_ref_id IN ${IN}`).bind(toId, idsJson),
		db.prepare(`UPDATE campaigns SET list_id = ? WHERE list_id IN ${IN}`).bind(toId, idsJson),
		// #332: multi-group audiences follow (a duplicate of the target is dropped).
		db.prepare(`UPDATE OR IGNORE campaign_audiences SET list_id = ? WHERE list_id IN ${IN}`).bind(toId, idsJson),
		db.prepare(`DELETE FROM campaign_audiences WHERE list_id IN ${IN}`).bind(idsJson),
		// #839: a merged topic (into a topic): sends and automations "about" it, and who opted out of it, follow.
		db.prepare(`UPDATE campaigns SET topic_list_id = ? WHERE topic_list_id IN ${IN}`).bind(toId, idsJson),
		db.prepare(`UPDATE automations SET topic_list_id = ? WHERE topic_list_id IN ${IN}`).bind(toId, idsJson),
		db.prepare(`INSERT OR IGNORE INTO topic_optouts (contact_id, list_id, created_at) SELECT contact_id, ?, MIN(created_at) FROM topic_optouts WHERE list_id IN ${IN} GROUP BY contact_id`).bind(toId, idsJson),
		// #852: which merged-away ids are listed and whether the survivor is, read in the same batch
		// (one transaction) right before the update below. Nothing is published here (only sends publish).
		db
			.prepare(
				`SELECT (SELECT json_group_array(${AUTO_GROUPS_ID('j')}) FROM json_each(${AUTO_GROUPS_VALUE}) j WHERE ${AUTO_GROUPS_ID('j')} IN ${AUTO_GROUPS_GONE}) AS removed,
				        EXISTS (SELECT 1 FROM json_each(${AUTO_GROUPS_VALUE}) j WHERE ${AUTO_GROUPS_ID('j')} = ?2) AS listed
				 FROM app_state WHERE key = '${AUTO_GROUPS_KEY}'`
			)
			.bind(idsJson, toId),
		autoGroupsUpdate(db, toId, idsJson, survivorNew)
	];
	const J = '(SELECT value FROM json_each(?1))';
	const probe = db
		.prepare(
			`SELECT (EXISTS (SELECT 1 FROM automation_triggers WHERE trigger_list_id IN ${J})
			 OR EXISTS (SELECT 1 FROM automations WHERE trigger_list_id IN ${J} OR topic_list_id IN ${J})
			 OR EXISTS (SELECT 1 FROM automation_steps WHERE gate_kind = 'list-member' AND gate_ref_id IN ${J})
			 OR EXISTS (SELECT 1 FROM campaigns WHERE list_id IN ${J} OR topic_list_id IN ${J})
			 OR EXISTS (SELECT 1 FROM campaign_audiences WHERE list_id IN ${J})
			 OR EXISTS (SELECT 1 FROM topic_optouts WHERE list_id IN ${J})
			 OR EXISTS (SELECT 1 FROM app_state WHERE key = '${AUTO_GROUPS_KEY}' AND ${AUTO_GROUPS_HIT})) AS hit`
		)
		.bind(idsJson);
	return { stmts, probe, gateAt: 2, campaignsAt: 3, autoPublishReadAt: stmts.length - 2, autoPublishAt: stmts.length - 1 };
}

/** #851: what a rename / merge refreshes, and what it found still left. */
export type CatchUp = { refs: RefCounts; leftover: Leftover; /** #852: what the catch-up did to the Auto-publish lists. */ autoPublish: AutoPublishChange };

/** #851: a place a leftover is in: `key` (`placeKey`) identifies it, `where` is for display only. */
type Place = { key: string; where: string };

/** #851: the stores the marks reach (by `placeKey` prefix): the walker's rule stores without `all`,
 *  and legacy gates (keyed on `gate_rules`). Everything else is fixed by hand. */
const MARKABLE_KEYS = ['lists.rules:', 'score_rules.rules:', 'automation_steps.gate_rules:', 'automations.entry_rules:', 'automation_steps.wait_config:'];
const markableKey = (k: string) => MARKABLE_KEYS.some((p) => k.startsWith(p));
/** Readers that match tag names exactly (a case-only rename changes what they match). */
const EXACT_KEYS = ['lists.rules:', 'score_rules.rules:', 'reports.spec:'];

/**
 * #851: the rows a rewrite with `spec` would still change, or that name two merged groups (read
 * only): every planned row of `groupRewriteStatements` and its `bothRows`, legacy tag gates naming
 * an old tag, and (merge) list-member gates and the by-id stores of `mergeRepoints` naming a gone
 * group. Split into the ones the marks reach and the rest; `both` = the rule sets naming two merged
 * groups. Left out because they still work: a rename's exit goal judged by the tag's id (which a
 * rename keeps), and on a case-only rename every place whose reader ignores capital letters.
 */
async function leftoverWheres(db: D1Database, spec: GroupRewrite, goneIds: number[]): Promise<{ markable: Place[]; byHand: Place[]; both: BothRow[] }> {
	const built = await groupRewriteStatements(db, spec);
	const markable: Place[] = [];
	const byHand: Place[] = [];
	const seen = new Set<string>();
	const tags = spec.tags;
	const caseOnly = !!tags && !spec.ids && tags.from.every((t) => t.name.trim().toLowerCase() === tags.toName.trim().toLowerCase());
	const add = (key: string, where: string) => {
		if (seen.has(key)) return;
		if (caseOnly && !EXACT_KEYS.some((p) => key.startsWith(p))) return;
		seen.add(key);
		(markableKey(key) ? markable : byHand).push({ key, where });
	};
	const names = [...new Set((tags?.from ?? []).map((t) => t.name.trim().toLowerCase()))];
	const renameKeepsId = !!tags && !spec.ids;
	for (const p of built.planned) {
		const goals = p.old.exit_rules;
		if (renameKeepsId && typeof goals === 'string') {
			let byName = false;
			for (const g of parseExitRules(goals)) {
				if (g.kind !== 'tag' && g.kind !== 'no_tag') continue;
				if (g.tag_id === undefined && names.includes(g.tag.trim().toLowerCase())) byName = true;
			}
			// Every goal on this tag goes by its id (only its shown name is out of date): it still works.
			if (!byName) continue;
		}
		add(plannedKey(p), p.where);
	}
	if (spec.listNames?.from.length) {
		// Reads one at a time (never a batch: a batch is a write's moment).
		const lowerNames = JSON.stringify(spec.listNames.from.map((n) => n.trim().toLowerCase()));
		const keys = await db
			.prepare('SELECT id, label FROM webhook_keys WHERE LOWER(TRIM(default_list)) IN (SELECT value FROM json_each(?)) AND default_list IS NOT ?')
			.bind(lowerNames, spec.listNames.toName)
			.all<{ id: number; label: string | null }>();
		const luma = await db
			.prepare("SELECT 1 AS x FROM app_state WHERE key = 'luma_list' AND LOWER(TRIM(value)) IN (SELECT value FROM json_each(?)) AND value IS NOT ?")
			.bind(lowerNames, spec.listNames.toName)
			.all<{ x: number }>();
		for (const k of keys.results) add(placeKey('webhook_keys', 'default_list', k.id), `the webhook key «${k.label ?? k.id}»`);
		if (luma.results.length) add('app_state.luma_list:0', 'the Luma list setting');
	}
	if (tags && names.length) {
		const gates = await db
			.prepare(
				`SELECT s.id, a.name FROM automation_steps s JOIN automations a ON a.id = s.automation_id
				 WHERE s.gate_kind IN ('tag', 'no-tag') AND LOWER(TRIM(s.gate_name)) IN (SELECT value FROM json_each(?)) AND s.gate_name IS NOT ?`
			)
			.bind(JSON.stringify(names), tags.toName)
			.all<{ id: number; name: string }>();
		for (const g of gates.results) add(placeKey('automation_steps', 'gate_rules', g.id), `a Condition step of «${g.name}»`);
	}
	if (goneIds.length) {
		const J = '(SELECT value FROM json_each(?1))';
		// One read per store (D1 allows only a few terms in one compound SELECT).
		const reads = [
			`SELECT 'automation_steps.gate_rules:' || s.id AS k, 'a Condition step of «' || a.name || '»' AS w FROM automation_steps s JOIN automations a ON a.id = s.automation_id
			 WHERE s.gate_kind = 'list-member' AND s.gate_ref_id IN ${J}`,
			`SELECT 'campaigns:' || id AS k, 'the campaign “' || COALESCE(NULLIF(subject, ''), 'no subject') || '”' AS w FROM campaigns WHERE list_id IN ${J} OR topic_list_id IN ${J}`,
			`SELECT 'campaigns:' || c.id AS k, 'the campaign “' || COALESCE(NULLIF(c.subject, ''), 'no subject') || '”' AS w FROM campaign_audiences ca JOIN campaigns c ON c.id = ca.campaign_id WHERE ca.list_id IN ${J}`,
			`SELECT 'automation_triggers:' || t.id AS k, 'the start trigger of «' || a.name || '»' AS w FROM automation_triggers t JOIN automations a ON a.id = t.automation_id WHERE t.trigger_list_id IN ${J}`,
			`SELECT 'automations:' || id AS k, 'the automation «' || name || '»' AS w FROM automations WHERE trigger_list_id IN ${J} OR topic_list_id IN ${J}`,
			`SELECT 'topic_optouts:0' AS k, 'the opt-outs of a merged topic' AS w FROM topic_optouts WHERE list_id IN ${J} LIMIT 1`
		];
		for (const sql of reads) {
			const rows = await db.prepare(sql).bind(JSON.stringify(goneIds)).all<{ k: string; w: string }>();
			for (const r of rows.results) add(r.k, r.w);
		}
	}
	return { markable, byHand, both: built.bothRows };
}

/** #851: true when a failed batch failed on its own guard (a planned row was saved meanwhile),
 *  false for any other error (or when that cannot be told). */
async function guardFailed(db: D1Database, planned: readonly PlannedRow[]): Promise<boolean> {
	try {
		return (await changedMeanwhile(db, planned)).length > 0;
	} catch {
		return false;
	}
}

/** #851: the segments that name any of `ids` in a `list` rule, at any depth (their counts go stale
 *  when those are marked). */
async function dependentSegments(db: D1Database, ids: number[]): Promise<number[]> {
	if (!ids.length) return [];
	const segs = await db.prepare("SELECT id, rules FROM lists WHERE kind = 'segment' AND rules IS NOT NULL").all<{ id: number; rules: string }>();
	const namedBy = new Map<number, number[]>();
	for (const s of segs.results) {
		for (const r of parseRules(s.rules)?.rules ?? []) {
			if (r.field !== 'list' || r.invalid) continue;
			const g = positiveIdOf(r.value);
			if (g !== null) namedBy.set(g, [...(namedBy.get(g) ?? []), s.id]);
		}
	}
	const start = new Set(ids);
	const out = new Set<number>();
	const queue = [...ids];
	while (queue.length) {
		for (const parent of namedBy.get(queue.pop()!) ?? []) {
			if (out.has(parent) || start.has(parent)) continue;
			out.add(parent);
			queue.push(parent);
		}
	}
	return [...out];
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * #851: run right after a rename or merge went through. A rule created or edited between the plan
 * and the write, naming the old tag or list name or a merged group's id, is not in the plan. Look
 * once more across the same stores and rewrite what is found through the same code
 * (`groupRewriteStatements`; a merge also repeats `mergeRepoints`), only when there is something to
 * write. A rule set naming two of the merged groups is never rewritten. Then one read-only look:
 * what is still left is marked as using a deleted tag / list where `groupRuleMarks` can mark it, and
 * reported either way (`Leftover`). Never more than this one extra pass. An old name a new group of
 * the same kind now holds (ignoring case; `keepId` = the renamed group or the survivor) is left alone:
 * that group owns its rules. Never throws: the rename or merge is already done, so a failure here is
 * reported as `unfinished`.
 */
async function catchUpRefs(
	db: D1Database,
	spec: GroupRewrite,
	opts: { goneIds: number[]; keepId: number; verb: Leftover['verb']; kind: string; survivorNew?: boolean }
): Promise<CatchUp> {
	const state: CatchUp = { refs: emptyRefs(), leftover: noLeftover(opts.verb, opts.kind), autoPublish: noAutoPublishChange() };
	try {
		await catchUpPass(db, spec, opts, state);
	} catch (e) {
		console.error('rename / merge catch-up did not finish:', errText(e));
		state.leftover.unfinished = true;
	}
	return state;
}

async function catchUpPass(db: D1Database, spec: GroupRewrite, opts: { goneIds: number[]; keepId: number; kind: string; survivorNew?: boolean }, state: CatchUp): Promise<void> {
	const left = state.leftover;
	// Old names another group of the same kind took meanwhile.
	const heldNames = async (kind: 'tag' | 'list', from: string[]): Promise<Set<string>> => {
		const held = await db
			.prepare('SELECT name FROM lists WHERE kind = ? AND id != ? AND LOWER(TRIM(name)) IN (SELECT value FROM json_each(?))')
			.bind(kind, opts.keepId, JSON.stringify(from.map((n) => n.trim().toLowerCase())))
			.all<{ name: string }>();
		return new Set(held.results.map((r) => r.name.trim().toLowerCase()));
	};
	let tags = spec.tags;
	let check = spec.check;
	if (tags?.from.length) {
		const taken = await heldNames('tag', tags.from.map((t) => t.name));
		for (const t of tags.from) if (taken.has(t.name.trim().toLowerCase())) left.held.push(t.name);
		const from = tags.from.filter((t) => !taken.has(t.name.trim().toLowerCase()));
		tags = from.length ? { ...tags, from } : undefined;
		// A name a new tag now holds is that tag's, not one of the merged ones.
		if (check && taken.size) check = { ...check, tagNames: check.tagNames.filter((n) => !taken.has(n.trim().toLowerCase())) };
	}
	let listNames = spec.listNames;
	if (listNames?.from.length) {
		const taken = await heldNames('list', listNames.from);
		for (const n of listNames.from) if (taken.has(n.trim().toLowerCase())) left.held.push(n);
		const from = listNames.from.filter((n) => !taken.has(n.trim().toLowerCase()));
		listNames = from.length ? { ...listNames, from } : undefined;
	}
	const again: GroupRewrite = {
		...(tags ? { tags } : {}),
		...(spec.ids ? { ids: spec.ids } : {}),
		...(listNames ? { listNames } : {}),
		...(check ? { check } : {})
	};
	if (!again.tags && !again.ids && !again.listNames) return;

	const built = await groupRewriteStatements(db, again);
	const repoint = again.ids && opts.goneIds.length ? mergeRepoints(db, again.ids.to, JSON.stringify(opts.goneIds), opts.survivorNew === true) : null;
	// Only write when there is something to write (a planned row, or a bulk update with a row to change).
	let need = built.planned.length > 0;
	if (!need && built.probe) need = ((await built.probe.first<{ hit: number }>())?.hit ?? 0) === 1;
	if (!need && repoint) need = ((await repoint.probe.first<{ hit: number }>())?.hit ?? 0) === 1;
	if (!need && !built.bothRows.length) return;
	if (need) {
		try {
			const results = await db.batch([...built.stmts, ...(repoint?.stmts ?? [])]);
			state.refs = built.tally(results, 0);
			if (repoint) {
				state.refs.steps += results[built.stmts.length + repoint.gateAt]?.meta.changes ?? 0;
				state.refs.campaigns += results[built.stmts.length + repoint.campaignsAt]?.meta.changes ?? 0;
				state.autoPublish = autoPublishChangeOf(
					results[built.stmts.length + repoint.autoPublishReadAt],
					results[built.stmts.length + repoint.autoPublishAt],
					opts.survivorNew === true
				);
			}
		} catch (e) {
			// Nothing in that batch was kept; the look below says what is left. A row saved again at
			// that very moment is expected; anything else is logged.
			if (!(await guardFailed(db, built.planned))) console.error('rename / merge catch-up write failed:', errText(e));
		}
	}

	const { markable, byHand, both } = await leftoverWheres(db, again, opts.goneIds);
	for (const p of byHand) left.byHand.push(p.where);
	// A set naming two of the merged groups: in a store the marks reach, EVERY rule in it is marked
	// (so it matches nobody, or its automation pauses at it); elsewhere it is fixed by hand.
	const bothMark = both.filter((b) => markableKey(b.key));
	for (const b of both) if (!markableKey(b.key)) left.changedByHand.push(b.where);
	if (!markable.length && !bothMark.length) return;

	const bothKeys = new Set(bothMark.map((b) => b.key));
	let covered: Set<string> | null = null;
	let done = false;
	// Built from one read and sent in one batch; a row saved meanwhile (a legacy gate turned into a
	// rule set, a rule set edited) fails it on its guard: built again and sent once more, as a delete
	// does. Never more than that.
	for (let attempt = 1; attempt <= 2 && !done; attempt++) {
		let planned: PlannedRow[] = [];
		covered = null;
		try {
			const marks = await groupRuleMarks(
				db,
				opts.goneIds,
				(again.tags?.from ?? []).map((t) => t.name),
				{ skip: (k) => bothKeys.has(k) }
			);
			const whole = bothKeys.size
				? await ruleMarkStatements(db, (r) => !r.invalid, opts.kind === 'tag' ? DELETED_TAG : DELETED_LIST, { only: (k) => bothKeys.has(k) })
				: null;
			planned = [...(marks.planned ?? []), ...(whole?.planned ?? [])];
			covered = new Set(planned.map(plannedKey));
			const stale = await dependentSegments(db, [...marks.segmentIds, ...(whole?.segmentIds ?? [])]);
			const stmts = [...marks.stmts, ...(whole?.stmts ?? [])];
			// #825: the marked segments' own counts are cleared by the marks; the segments naming them too.
			if (stmts.length && stale.length) stmts.push(db.prepare('UPDATE lists SET member_count_at = NULL WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(stale)));
			if (stmts.length) await db.batch(stmts);
			done = true;
		} catch (e) {
			// All or nothing: none of them was marked.
			const guard = await guardFailed(db, planned);
			if (!guard) console.error('rename / merge leftover marking failed:', errText(e));
			if (!guard) break;
		}
	}
	for (const p of markable) {
		// Not something the marks match: a surviving tag still answers that name, so it still works.
		if (covered && !covered.has(p.key)) continue;
		(done ? left.marked : left.notMarked).push(p.where);
	}
	for (const b of bothMark) {
		if (!done || !covered?.has(b.key)) left.changedByHand.push(b.where);
		else if (b.key.startsWith('lists.rules:') || (b.negative && !b.key.startsWith('score_rules.rules:'))) left.changed.push(b.where);
		else left.changedHidden.push(b.where);
	}
}

/** A list of places for a message: the first five, then "and N more". */
function placesText(where: string[]): string {
	return where.slice(0, 5).join(', ') + (where.length > 5 ? ` and ${where.length - 5} more` : '');
}

/** #851: the note added to a rename / merge that went through: what the catch-up pass found still
 *  left, in plain words and only what happened. Empty when nothing was left. */
export function leftoverMessage(l: Leftover): string {
	const kind = l.kind === 'segment' ? 'group' : l.kind;
	const out: string[] = [];
	const say = (where: string[], text: (one: boolean, w: (a: string, b: string) => string) => string) => {
		if (!where.length) return;
		const one = where.length === 1;
		out.push(`${placesText(where)} ${text(one, (a, b) => (one ? a : b))}`);
	};
	if (l.unfinished) {
		out.push(`${l.verb === 'renamed' ? 'Renamed' : 'Merged'}, but the check for rules saved at the same moment did not finish. A rule saved while this ran may still name the old ${kind}.`);
	}
	if (l.held.length) {
		const names = l.held.map((n) => `“${n}”`).join(', ');
		out.push(`A new ${kind} named ${names} was made at the same moment, so rules that name ${names} were left for that new ${kind}.`);
	}
	const two = `saved at the same moment and named two of the merged ${kind}s in one set of conditions, so the merge changed what`;
	say(l.changed, (_o, w) => `${w('was', 'were')} ${two} ${w('it means', 'they mean')}. Every condition in ${w('it', 'them')} is marked as using a deleted ${kind}: a segment matches nobody and an automation pauses at ${w('it', 'them')}, and ${w('it shows', 'they show')} under Needs attention on the Dashboard. Open ${w('it', 'them')} and set the conditions again.`);
	say(l.changedHidden, (_o, w) => `${w('was', 'were')} ${two} ${w('it means', 'they mean')}. Every condition in ${w('it', 'them')} is marked as using a deleted ${kind}, but ${w('it does', 'they do')} not show under Needs attention. Fix ${w('it', 'them')} by hand: open ${w('it', 'them')} and set the conditions again.`);
	say(l.changedByHand, (_o, w) => `${w('was', 'were')} ${two} ${w('it means', 'they mean')}. ${w('It is', 'They are')} not marked and ${w('does', 'do')} not show under Needs attention. Fix ${w('it', 'them')} by hand: open ${w('it', 'them')} and set the conditions again.`);
	say(l.marked, (_o, w) => `${w('was', 'were')} saved at the same moment and still ${w('names', 'name')} the old ${kind}. ${w('It is', 'They are')} marked as using a deleted ${kind}, so ${w('it matches', 'they match')} nobody. A marked segment, or an automation rule that says "does not have" or "is not in", shows under Needs attention on the Dashboard. Open ${w('it', 'them')} and pick the right ${kind} again.`);
	say(l.notMarked, (_o, w) => `${w('was', 'were')} saved at the same moment and still ${w('names', 'name')} the old ${kind}. Marking ${w('it', 'them')} did not work, so ${w('it is', 'they are')} not marked and ${w('does', 'do')} not show under Needs attention. Open ${w('it', 'them')} and pick the right ${kind} again.`);
	say(l.byHand, (_o, w) => `still ${w('names', 'name')} the old ${kind}. ${w('It is', 'They are')} not marked and ${w('does', 'do')} not show under Needs attention. Open ${w('it', 'them')} and pick the right ${kind} again.`);
	return out.join(' ');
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
			/**
			 * #852: the newsletter archive's Auto-publish lists. `removed` = the merged groups that were
			 * listed (no longer are); `survivorAdded` = the survivor took their place (only a survivor this
			 * merge created); `survivorListed` = the survivor was already listed. An existing survivor is
			 * never added.
			 */
			autoPublish: { removed: { id: number; name: string }[]; survivorListed: boolean; survivorAdded: boolean };
			/** #851: what the catch-up pass found still naming a merged group or tag. */
			leftover: Leftover;
	  }
	| { ok: false; error: string };

/**
 * Merge groups of one kind (tags or lists) into a survivor: an existing group (`intoId`) or
 * a name (an existing group of that name, else a new one). Members of the others are added
 * to the survivor (INSERT OR IGNORE, keeping their original added_at), everything that
 * points at them (triggers, list-member branches, campaign rows and topics, topic opt-outs,
 * rules by id or by name in every rule store, forms, reports, saved views) is repointed, then
 * they're deleted, all in ONE batch (#839). Idempotent: merging again finds nothing left to move.
 * Refused while one set of conditions names two of the groups (#839), or another tag differs from
 * one of them only by capital letters.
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
	// #839: every campaign, whatever its status, and also one level through segment rules (a campaign
	// that sends to A and excludes a segment "is not in B").
	const tagKeys = kind === 'tag' ? [...sources.map((g) => ({ name: g.name, key: `i:${g.id}` })), { name: into.name, key: into.created ? 'i:new' : `i:${into.id}` }] : [];
	const mixed = await mixedAudienceCampaigns(db, involved, tagKeys);
	if (mixed.length) {
		return { ok: false, error: mixedAudienceMessage(mixed, kind) };
	}
	// #839: a public topic merged into a group that isn't one would lose its opt-outs on every send
	// "about" it and its entry on the preference page.
	if (kind === 'list') {
		const topics = await db
			.prepare("SELECT id, name FROM lists WHERE id IN (SELECT value FROM json_each(?)) AND kind = 'list' AND public_topic = 1")
			.bind(JSON.stringify(involved))
			.all<{ id: number; name: string }>();
		const intoTopic = !into.created && topics.results.some((t) => t.id === into.id);
		const lost = topics.results.filter((t) => t.id !== into.id);
		if (lost.length && !intoTopic) {
			return {
				ok: false,
				error: `“${lost[0].name}” is a topic on the preference page and “${into.name}” is not. Merging would drop its opt-outs and its place on that page. Make “${into.name}” a topic first, or merge into a topic.`
			};
		}
	}
	if (kind === 'tag') {
		const twin = await caseTwinProblem(db, [...sources.map((g) => g.name), into.name], involved, 'merged');
		if (twin) return { ok: false, error: twin };
	}

	const ids = sources.map((g) => g.id);
	const names = sources.map((g) => g.name);
	// Built before anything is written. A new survivor's id is not known yet: rules are pointed at
	// a placeholder id first and only built for real once the row exists (below).
	const spec = (toId: number): GroupRewrite => ({
		ids: { from: ids, to: toId },
		check: { groupIds: involved, tagNames: kind === 'tag' ? [...names, into.name] : [] },
		...(kind === 'tag' ? { tags: { from: sources.map((g) => ({ id: g.id, name: g.name })), toName: into.name, toId } } : { listNames: { from: names, toName: into.name } })
	});
	if (into.created) {
		// #839: rules may already name the new name (a tag nobody has yet); they would start matching.
		const uses = await targetNameUses(db, kind as 'tag' | 'list', into.name, names);
		if (uses.length) return { ok: false, error: targetNameMessage(kind, into.name, uses, 'Merging') };
		const dry = await groupRewriteStatements(db, spec(0));
		if (dry.namesBoth.length) return { ok: false, error: namesBothMessage(kind, dry.namesBoth) };
		const row = await db.prepare('INSERT INTO lists (name, kind) VALUES (?, ?) RETURNING id').bind(into.name, kind).first<{ id: number }>();
		into.id = row!.id;
	}
	const dropNew = async () => {
		// The new survivor was made for this merge only; nothing points at it yet.
		if (into.created) await db.prepare('DELETE FROM lists WHERE id = ? AND NOT EXISTS (SELECT 1 FROM list_members WHERE list_id = ?)').bind(into.id, into.id).run();
	};
	let committed = false;
	try {
		const totalMembers = sources.reduce((n, g) => n + g.members, 0);
		const idsJson = JSON.stringify(ids);
		const IN = '(SELECT value FROM json_each(?))';
		const hit = await db.prepare(`SELECT DISTINCT automation_id FROM automation_triggers WHERE trigger_list_id IN ${IN}`).bind(idsJson).all<{ automation_id: number }>();
		const automationIds = new Set(hit.results.map((r) => r.automation_id)); // #805: automations, not trigger rows
		// #856: a campaign saved after the check above, including one of these groups and excluding
		// another, fails the whole batch here (first, before any repoint), so nothing is merged.
		const guardIds = [...ids, into.id];
		const guardTags = kind === 'tag' ? [...sources.map((g) => ({ name: g.name, key: `i:${g.id}` })), { name: into.name, key: `i:${into.id}` }] : [];
		const repoints = mergeRepoints(db, into.id, idsJson, into.created);
		const head: D1PreparedStatement[] = [
			mixedAudienceGuard(db, guardIds, guardTags),
			db.prepare(`INSERT OR IGNORE INTO list_members (list_id, contact_id, added_at) SELECT ?, contact_id, MIN(added_at) FROM list_members WHERE list_id IN ${IN} GROUP BY contact_id`).bind(into.id, idsJson),
			// Triggers, legacy Conditions, campaigns, audiences, topics, opt-outs, Auto-publish lists (#852).
			...repoints.stmts
		];
		// The batch, in order (the #851 catch-up batch has no guard and keeps its own indexes):
		//   [0]                       the #856 mixed-audience guard
		//   [MEMBERS_AT = 1]          members moved into the survivor
		//   [REPOINTS_AT = 2 ...]     `repoints.stmts`: gate at REPOINTS_AT + gateAt (4), campaigns at
		//                             REPOINTS_AT + campaignsAt (5), then the #852 Auto-publish read and
		//                             update last (REPOINTS_AT + autoPublishReadAt / autoPublishAt)
		//   [head.length ...]         the rule rewrites (`built.stmts`, tallied from head.length)
		//   then `tail`               the member and group deletes
		const MEMBERS_AT = 1; // after the guard
		const REPOINTS_AT = 2;
		const autoPublishReadAt = REPOINTS_AT + repoints.autoPublishReadAt;
		const autoPublishAt = REPOINTS_AT + repoints.autoPublishAt;
		const tail: D1PreparedStatement[] = [
			db.prepare(`DELETE FROM list_members WHERE list_id IN ${IN}`).bind(idsJson),
			db.prepare(`DELETE FROM lists WHERE id IN ${IN}`).bind(idsJson)
		];
		// One batch; an item saved after the read makes it fail as a whole (guardedWrites): built and
		// tried once more, then refused.
		for (let attempt = 1; ; attempt++) {
			const built = await groupRewriteStatements(db, spec(into.id));
			if (built.namesBoth.length) {
				await dropNew();
				return { ok: false, error: namesBothMessage(kind, built.namesBoth) };
			}
			let results: D1Result[];
			try {
				results = await db.batch([...head, ...built.stmts, ...tail]);
			} catch (e) {
				// #856: the guard failed it (a campaign saved meanwhile mixes the groups): refused, as the
				// check above refuses, with nothing merged. Read again so the campaigns are named; when
				// none can be (changed back since), the guard's own failure still refuses, unnamed.
				const guardFired = isMixedAudienceGuardError(e);
				let mixedNow: string[];
				try {
					mixedNow = await mixedAudienceCampaigns(db, guardIds, guardTags);
				} catch (readError) {
					if (!guardFired) throw readError;
					console.error('mergeGroups: the mixed-audience guard fired, then reading which campaigns failed', readError);
					mixedNow = [];
				}
				if (mixedNow.length || guardFired) {
					await dropNew();
					return { ok: false, error: mixedNow.length ? mixedAudienceMessage(mixedNow, kind) : MIXED_AUDIENCE_UNNAMED };
				}
				const changed = await changedMeanwhile(db, built.planned);
				if (!changed.length) throw e;
				if (attempt >= 2) {
					await dropNew();
					return { ok: false, error: changedMeanwhileMessage('merged', changed) };
				}
				continue;
			}
			const membersAdded = results[MEMBERS_AT].meta.changes ?? 0;
			// #851: rules created while this ran still name a merged group or tag: one extra pass.
			// The merge is done: whatever happens next, the survivor stays.
			committed = true;
			const after = await catchUpRefs(db, spec(into.id), { goneIds: ids, keepId: into.id, verb: 'merged', kind, survivorNew: into.created });
			const auto = addAutoPublish(autoPublishChangeOf(results[autoPublishReadAt], results[autoPublishAt], into.created), after.autoPublish);
			return {
				ok: true,
				into,
				merged: sources.map((g) => ({ id: g.id, name: g.name })),
				membersAdded,
				duplicates: totalMembers - membersAdded,
				automations: automationIds.size,
				branches: results[REPOINTS_AT + repoints.gateAt].meta.changes ?? 0,
				campaigns: results[REPOINTS_AT + repoints.campaignsAt].meta.changes ?? 0,
				refs: addRefs(built.tally(results, head.length), after.refs),
				autoPublish: {
					removed: sources.filter((g) => auto.removed.includes(g.id)).map((g) => ({ id: g.id, name: g.name })),
					survivorListed: auto.survivorListed,
					survivorAdded: auto.survivorAdded
				},
				leftover: after.leftover
			};
		}
	} catch (e) {
		// Whatever failed after the new survivor was made (building the writes or the batch), it goes.
		// Never once the merge went through (#851: the catch-up pass runs after it).
		if (!committed) await dropNew();
		throw e;
	}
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
	// #886: `deadRule` is true for a mark that is not text too; that one "could not be read" (below).
	const n = parsed.rules.findIndex((r) => !invalidNotText(r) && health.deadRule(r as RuleRef));
	// #839: a condition naming a segment built from rules is broken too, for another reason.
	const named = n >= 0 && !(parsed.rules[n] as RuleRef).invalid ? health.namedRuleSegment(parsed.rules[n] as RuleRef) : null;
	// #870: a condition that could not be read (#864) or is not finished (#867) is worded as such.
	const odd = n >= 0 ? -1 : parsed.rules.findIndex((r) => invalidNotText(r) || ruleValueUnreadable(r as SegmentRule));
	const unfinished = n >= 0 || odd >= 0 ? -1 : parsed.rules.findIndex((r) => ruleUncompilable(r as SegmentRule));
	const which =
		named !== null
			? `condition ${n + 1} names a segment built from rules`
			: n >= 0
				? `condition ${n + 1} uses something that was deleted`
				: odd >= 0
					? `condition ${odd + 1} could not be read`
					: unfinished >= 0
						? `condition ${unfinished + 1} is not finished`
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
	await markDependentCountsStale(db, id); // #839: segments naming it may stop being broken
	return inserted.meta.changes ?? 0;
}
