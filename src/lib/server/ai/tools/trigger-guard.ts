// #535: the assistant never enrolls anyone, but a rule-based segment that is the `list_added`
// trigger of an active or paused automation is polled by the heartbeat (#413,
// processSegmentTriggers): whoever starts matching it is enrolled (or, paused, recorded as a
// pending trigger). So a write that can push contacts into such a segment — new segment rules,
// a tag / list membership its rules read, a field or company its rules read, a tier, a pipeline
// stage, a resubscribe, a restored or a brand-new contact, score points on a score its
// `score_value` / `score_band` rules read (#552) — waits for the user's Approve, with the
// reason on the card. A tag / list / company / pipeline write counts for a score too when a
// scoring event rule can award points for the rows it adds (`pointsScores`, #552).
//
// #808: the newer start triggers never start anyone from an assistant write: a contact it
// creates is never "added" (`added_via` = 'assistant'), and its field writes and tag removals
// never call the "Field changes" / "Tag is removed" hooks. The one that reads stored data later
// is "Date arrives": a date the assistant writes into a date field such a trigger watches can
// start the contact when that date comes, so that write asks too (`dateTriggerNotes`).
//
// #885: contactWriteTriggerNotes also asks for scheduled campaigns whose audience the write
// changes, pending resends, scoring condition rules (./send-guard.ts) and contacts in an automation
// at or just before a step that reads what changes (./step-guard.ts; docs/assistant-safety.md).
//
// Read-only, engine-free (no automations / enroll import — tests/ai-no-send.test.ts).

import { eventTypeDef, parseFilter } from '$lib/scoring';
import { compileRule, compileSegment, parseRules, type SegmentRule, type SegmentRules } from '../../segment-query';
import { ruleReads, type TouchedAttrs } from './guard-reads';
import { campaignAudienceNotes, conditionFedScores, newContactCampaignNotes, movingScores, scoreTriggerNotes, tagIds, type FedScore } from './send-guard';
import { activePassNotes } from './step-guard';

export type TriggerSegment = {
	automation_id: number;
	automation_name: string;
	status: string;
	list_id: number;
	segment_name: string;
	rules: SegmentRules;
};

/** Every dynamic segment that triggers an active or paused `list_added` automation. */
export async function triggerSegments(db: D1Database): Promise<TriggerSegment[]> {
	const rows = await db
		.prepare(
			`SELECT a.id AS automation_id, a.name AS automation_name, a.status, l.id AS list_id, l.name AS segment_name, l.rules
			 FROM automation_triggers t JOIN automations a ON a.id = t.automation_id JOIN lists l ON l.id = t.trigger_list_id
			 WHERE a.status IN ('active', 'paused') AND t.trigger_type = 'list_added' AND l.kind = 'segment' AND l.rules IS NOT NULL
			 ORDER BY a.id, t.position, t.id`
		)
		.all<Omit<TriggerSegment, 'rules'> & { rules: string }>();
	const out: TriggerSegment[] = [];
	for (const r of rows.results) {
		const rules = parseRules(r.rules);
		if (rules) out.push({ ...r, rules });
	}
	return out;
}

// #885: TouchedAttrs and the rule predicate live in ./guard-reads.ts (the send guard reads them too).
export type { TouchedAttrs } from './guard-reads';

/** Count of `ids` not in the segment right now (they are the ones who could enter it). */
async function notInSegment(db: D1Database, rules: SegmentRules, ids: number[]): Promise<number> {
	if (!ids.length) return 0;
	const c = compileSegment(rules);
	const row = await db
		.prepare(`SELECT COUNT(*) AS n FROM contacts WHERE id IN (SELECT value FROM json_each(?)) AND id NOT IN (${c.sql})`)
		.bind(JSON.stringify(ids), ...c.binds)
		.first<{ n: number }>();
	return row?.n ?? 0;
}

/** #808: one card note per live "Date arrives" trigger whose date field is one of `fields`
 *  (custom field keys, any case). */
export async function dateTriggerNotes(db: D1Database, fields: string[]): Promise<string[]> {
	if (!fields.length) return [];
	const rows = await db
		.prepare(
			`SELECT a.name, a.status, json_extract(t.trigger_config, '$.field') AS field FROM automation_triggers t
			 JOIN automations a ON a.id = t.automation_id
			 WHERE a.status IN ('active', 'paused') AND t.trigger_type = 'date_arrives' AND json_valid(t.trigger_config)
			   AND lower(json_extract(t.trigger_config, '$.field')) IN (SELECT lower(value) FROM json_each(?))
			 ORDER BY a.id, t.position, t.id`
		)
		.bind(JSON.stringify(fields))
		.all<{ name: string; status: string; field: string }>();
	return rows.results.map((r) =>
		r.status === 'paused'
			? `Paused automation “${r.name}” starts on the date in “${r.field}”. When the date written here comes, the contact is held as a pending start.`
			: `Active automation “${r.name}” starts on the date in “${r.field}”. When the date written here comes, it can start the contact.`
	);
}

/** #808: notes for a write that makes contacts eligible again (restore from archive, resubscribe):
 *  per live "Date arrives" trigger, how many of `ids` have a date in its field, so they can be
 *  started when that date comes. */
export async function dateTriggerContactNotes(db: D1Database, ids: number[]): Promise<string[]> {
	if (!ids.length) return [];
	const rows = await db
		.prepare(
			`SELECT a.name, a.status, json_extract(t.trigger_config, '$.field') AS field,
			        (SELECT COUNT(*) FROM contacts c WHERE c.id IN (SELECT value FROM json_each(?1)) AND json_valid(c.meta)
			           AND TRIM(COALESCE(CAST(json_extract(c.meta, '$."' || REPLACE(json_extract(t.trigger_config, '$.field'), '"', '') || '"') AS TEXT), '')) != '') AS n
			 FROM automation_triggers t JOIN automations a ON a.id = t.automation_id
			 WHERE a.status IN ('active', 'paused') AND t.trigger_type = 'date_arrives' AND json_valid(t.trigger_config)
			 ORDER BY a.id, t.position, t.id`
		)
		.bind(JSON.stringify(ids))
		.all<{ name: string; status: string; field: string; n: number }>();
	return rows.results
		.filter((r) => r.n > 0)
		.map(
			(r) =>
				`${r.status === 'paused' ? 'Paused' : 'Active'} automation “${r.name}” starts on the date in “${r.field}”. ${r.n.toLocaleString('en-US')} of these contacts ${r.n === 1 ? 'has' : 'have'} a date there, so when it comes ${r.status === 'paused' ? 'they are held as pending starts' : 'it can start them'}.`
		);
}

/**
 * #885: notes for contacts put in the company `name`. A "Company metric" start fires after a sync
 * for everyone linked to a company whose number crossed its limit (metric-trigger.ts), so someone
 * moved into a company that has synced numbers can be started by the next one. Says no figure.
 */
async function metricTriggerNotes(db: D1Database, name: string | null | undefined): Promise<string[]> {
	const company = (name ?? '').trim().slice(0, 200);
	if (!company) return [];
	const rows = await db
		.prepare(
			`SELECT DISTINCT a.id, a.name, a.status FROM automation_triggers t JOIN automations a ON a.id = t.automation_id
			 WHERE a.status IN ('active', 'paused') AND t.trigger_type = 'company_metric'
			   AND EXISTS (SELECT 1 FROM companies co JOIN company_metrics m ON m.company_id = co.id WHERE co.name = ? COLLATE NOCASE)
			 ORDER BY a.id`
		)
		.bind(company)
		.all<{ name: string; status: string }>();
	return rows.results.map(
		(r) =>
			`${r.status === 'paused' ? 'Paused' : 'Active'} automation “${r.name}” starts everyone at a company when one of its numbers crosses a limit. “${company}” has synced numbers, so at a later sync this contact can be ${r.status === 'paused' ? 'held as a pending start' : 'started'}.`
	);
}

function automationText(t: TriggerSegment): string {
	return t.status === 'paused'
		? `the trigger of paused automation “${t.automation_name}” (contacts who enter are held as pending triggers)`
		: `the trigger of active automation “${t.automation_name}” (contacts who enter are enrolled on the next heartbeat)`;
}

type PointsScore = FedScore & { later: boolean };

/**
 * #552: named scores an active scoring event rule can award points to for the rows this write
 * adds: `list_members` (a tag, list or company group) or `pipeline_history` (a stage). Those
 * points are quiet for `score_changed`, but the value still moves, so a `score_value` /
 * `score_band` trigger rule can start matching. A rule on one tag / list counts only for that
 * one; a company or pipeline change could be any company group or stage, so every rule on that
 * source counts. #885: `later` = those points run out or fade, and that change is not quiet.
 */
async function pointsScores(db: D1Database, t: TouchedAttrs): Promise<PointsScore[]> {
	if (t.removed) return [];
	const anyGroup = !!t.company || !!t.companyName;
	const lists = anyGroup || !!t.tags?.length || !!t.listIds?.length;
	if (!lists && !t.pipeline) return [];
	const rules = await db
		.prepare(
			`SELECT r.score_id AS id, d.name, r.event_type, r.filter, ((d.decay_mode = 'expire' AND r.expires_days IS NOT NULL) OR d.decay_mode = 'half_life') AS later FROM score_rules r JOIN score_defs d ON d.id = r.score_id
			 WHERE d.status = 'active' AND r.active = 1 AND r.kind = 'event'`
		)
		.all<FedScore & { event_type: string; filter: string | null; later: number }>();
	const groupIds = new Set(t.listIds ?? []); // tags too: the callers add their ids
	const out = new Map<number, PointsScore>();
	for (const r of rules.results) {
		const source = eventTypeDef(r.event_type)?.source;
		const listId = parseFilter(r.filter).list_id;
		const fed =
			source === 'pipeline_history'
				? !!t.pipeline
				: source === 'list_members' && lists && (anyGroup || listId == null || groupIds.has(Number(listId)));
		if (fed) out.set(r.id, { id: r.id, name: r.name, later: !!r.later || !!out.get(r.id)?.later });
	}
	return [...out.values()];
}

function scoresText(s: FedScore[]): string {
	return `${s.length === 1 ? 'the score' : 'the scores'} ${s.map((x) => `“${x.name}”`).join(', ')}`;
}

/**
 * Trigger segments a contact write could push some of `ids` into. Returns one card note per
 * segment (empty = no guard needed). A segment is only counted when its rules read what the
 * write changes (or a score the write can add points to, #552) and at least one of the
 * contacts is not in it yet.
 */
export async function contactWriteTriggerNotes(db: D1Database, ids: number[], write: TouchedAttrs, now: Date = new Date()): Promise<string[]> {
	if (!ids.length) return []; // nobody changes
	// #885: a `list` rule can name a tag by its id.
	const touched: TouchedAttrs = { ...write, listIds: [...(write.listIds ?? []), ...(await tagIds(db, write.tags ?? []))] };
	const notes: string[] = [];
	const segments = await triggerSegments(db);
	// #885: scoring condition rules too. They are not quiet (#552 covers event points only), so a
	// score they move can also start a "Score changes" automation.
	const byCondition = await conditionFedScores(db, touched);
	const byPoints = await pointsScores(db, touched);
	const fed = [...byPoints, ...byCondition].filter((s, i, all) => all.findIndex((x) => x.id === s.id) === i);
	for (const t of segments) {
		const direct = t.rules.rules.some((r) => ruleReads(r, touched));
		const via = direct ? [] : fed.filter((s) => t.rules.rules.some((r) => ruleReads(r, { scoreIds: [s.id] })));
		if (!direct && !via.length) continue;
		const outside = await notInSegment(db, t.rules, ids);
		if (!outside) continue;
		const why = direct ? 'Its rules read what this changes' : `Its rules read ${scoresText(via)}, which this change can add points to through a scoring rule`;
		notes.push(
			`Segment “${t.segment_name}” is ${automationText(t)}. ${why}, and ${outside.toLocaleString('en-US')} of these contacts ${outside === 1 ? 'is' : 'are'} not in it yet, so they may enter it.`
		);
	}
	// #808: a date field a "Date arrives" trigger watches.
	if (touched.fields?.length) notes.push(...(await dateTriggerNotes(db, touched.fields)));
	notes.push(...(await scoreTriggerNotes(db, byCondition)));
	// #885: the points are quiet now (#552), but not when they run out or fade.
	const later = [...byPoints.filter((s) => s.later), ...(await movingScores(db, touched.scoreIds ?? [], !!touched.pointsExpire))];
	notes.push(...(await scoreTriggerNotes(db, later.filter((s) => !byCondition.some((x) => x.id === s.id)), true)));
	notes.push(...(await metricTriggerNotes(db, touched.newCompany)));
	// #885: a scheduled campaign or resend that finds its people at send time, and automation steps
	// that re-read the contact. Both also read the scores this change can move.
	const wide: TouchedAttrs = { ...touched, scoreIds: [...(touched.scoreIds ?? []), ...fed.map((s) => s.id)] };
	notes.push(...(await campaignAudienceNotes(db, ids, wide, now)));
	notes.push(...(await activePassNotes(db, ids, wide)));
	return notes;
}

/** What a brand-new contact is given in the same call (create_contact). */
export type NewContactAttrs = {
	tags: string[]; // incl. any the write may add on its own (hygiene:invalid)
	listIds: number[];
	company: boolean; // a company puts the contact in a company group too
	fields?: string[]; // #808: custom field keys it is given (a "Date arrives" field asks)
	email?: string; // #885: its address (a pending resend can match a recipient by address)
	companyName?: string | null; // #885: its company (a "Company metric" start)
};

/**
 * True only when the new contact certainly can't match `r`: a positive tag / list / topic-in
 * rule for something this call doesn't give it. Everything else (subscribed, source, created,
 * negative rules, never_opened, …) may match a new contact, so it counts as "may match".
 */
export function newContactMisses(r: SegmentRule, a: NewContactAttrs): boolean {
	const v = String(r.value ?? '').trim();
	if (r.field === 'tag') return r.op !== 'not' && !!v && !a.tags.some((n) => n.toLowerCase() === v.toLowerCase());
	if (r.field === 'list' || r.field === 'topic') return r.op === 'in' && !a.company && !a.listIds.includes(Number(v));
	return false;
}

/**
 * Card notes for create_contact: one per trigger segment the new contact may enter. It can't be
 * checked against the rules before it exists, so a segment is left out only when a rule it
 * needs (ALL: any one; ANY: every one) is a positive tag / list / topic rule this call doesn't
 * satisfy. Empty = no trigger segment it could enter.
 */
export async function newContactTriggerNotes(db: D1Database, attrs: NewContactAttrs, now: Date = new Date()): Promise<string[]> {
	// #885: a `list` rule can name a tag by its id.
	const given: NewContactAttrs = { ...attrs, listIds: [...attrs.listIds, ...(await tagIds(db, attrs.tags))] };
	const notes: string[] = [];
	for (const t of await triggerSegments(db)) {
		// #870: an entry that is not a condition is skipped (it matches nobody).
		const live = t.rules.rules.filter((r) => !!r && typeof r === 'object' && !r.invalid && compileRule(r));
		const misses = live.filter((r) => newContactMisses(r, given)).length;
		const ruledOut = live.length > 0 && (t.rules.match === 'any' ? misses === live.length : misses > 0);
		if (ruledOut) continue;
		notes.push(
			`Segment “${t.segment_name}” is ${automationText(t)}. A new contact can't be checked against its rules until it exists, and it may match them, so it may enter it.`
		);
	}
	// #808: "Contact is added" never starts a contact the assistant creates, so it adds no note;
	// a date field a "Date arrives" trigger watches does.
	if (given.fields?.length) notes.push(...(await dateTriggerNotes(db, given.fields)));
	// #885: scoring condition rules read a new contact for the first time, so any of them can give it
	// points and a score that starts an automation. (A trigger segment that reads the score is
	// counted above: a score rule never rules a new contact out.)
	const byCondition = await conditionFedScores(db, { archived: true });
	notes.push(...(await scoreTriggerNotes(db, byCondition)));
	const later = (await pointsScores(db, { tags: given.tags, listIds: given.listIds, company: given.company })).filter((s) => s.later && !byCondition.some((x) => x.id === s.id));
	notes.push(...(await scoreTriggerNotes(db, later, true)));
	notes.push(...(await metricTriggerNotes(db, given.companyName)));
	// #885: a scheduled campaign whose audience the new contact joins or may match, a pending resend.
	notes.push(...(await newContactCampaignNotes(db, given, (r) => newContactMisses(r, given), now)));
	return notes;
}

/**
 * Card notes for restore_contacts. Archived contacts are never in a dynamic segment
 * (compileSegment), so a restored contact whose rules already match enters it on the next
 * poll. Counts, per trigger segment, the archived contacts of `ids` that match its rules.
 * #885: `fed` = the scores restoring can change; a segment that reads one of them counts too.
 */
export async function restoreTriggerNotes(db: D1Database, ids: number[], fed: FedScore[] = []): Promise<string[]> {
	if (!ids.length) return [];
	const notes: string[] = [];
	for (const t of await triggerSegments(db)) {
		const c = compileSegment(t.rules, { includeArchived: true });
		const row = await db
			.prepare(`SELECT COUNT(*) AS n FROM contacts WHERE archived_at IS NOT NULL AND id IN (SELECT value FROM json_each(?)) AND id IN (${c.sql})`)
			.bind(JSON.stringify(ids), ...c.binds)
			.first<{ n: number }>();
		const n = row?.n ?? 0;
		if (!n) {
			const via = fed.filter((s) => t.rules.rules.some((r) => ruleReads(r, { scoreIds: [s.id] })));
			if (via.length) {
				notes.push(
					`Segment “${t.segment_name}” is ${automationText(t)}. Its rules read ${scoresText(via)}, which can change once these contacts are restored, so they may enter it.`
				);
			}
			continue;
		}
		notes.push(
			`Segment “${t.segment_name}” is ${automationText(t)}. ${n.toLocaleString('en-US')} of these archived contacts ${n === 1 ? 'matches' : 'match'} its rules, so ${n === 1 ? 'it enters' : 'they enter'} it once restored.`
		);
	}
	return notes;
}

export type SegmentChange = { before: number; after: number; entering: number; entering_subscribed: number; leaving: number };

/** The real membership change of replacing a segment's rules: who enters, who leaves. */
export async function segmentRuleChange(db: D1Database, oldRules: SegmentRules | null, newRules: SegmentRules): Promise<SegmentChange> {
	const o = compileSegment(oldRules ?? { match: 'all', rules: [] });
	const n = compileSegment(newRules);
	const oldSql = oldRules ? o.sql : 'SELECT 0 WHERE 0';
	const oldBinds = oldRules ? o.binds : [];
	const row = await db
		.prepare(
			`SELECT
				(SELECT COUNT(*) FROM (${oldSql})) AS n_before,
				(SELECT COUNT(*) FROM (${n.sql})) AS n_after,
				(SELECT COUNT(*) FROM contacts WHERE id IN (${n.sql}) AND id NOT IN (${oldSql})) AS entering,
				(SELECT COUNT(*) FROM contacts WHERE subscribed = 1 AND id IN (${n.sql}) AND id NOT IN (${oldSql})) AS entering_subscribed,
				(SELECT COUNT(*) FROM contacts WHERE id IN (${oldSql}) AND id NOT IN (${n.sql})) AS leaving`
		)
		.bind(...oldBinds, ...n.binds, ...n.binds, ...oldBinds, ...n.binds, ...oldBinds, ...oldBinds, ...n.binds)
		.first<{ n_before: number; n_after: number; entering: number; entering_subscribed: number; leaving: number }>();
	return {
		before: row?.n_before ?? 0,
		after: row?.n_after ?? 0,
		entering: row?.entering ?? 0,
		entering_subscribed: row?.entering_subscribed ?? 0,
		leaving: row?.leaving ?? 0
	};
}

/** Card notes when this segment triggers automations, given how many contacts would enter. */
export async function segmentTriggerNotes(db: D1Database, listId: number, change: SegmentChange): Promise<string[]> {
	const hits = (await triggerSegments(db)).filter((t) => t.list_id === listId);
	return hits.map(
		(t) =>
			`This segment is ${automationText(t)}. ${change.entering.toLocaleString('en-US')} contact${change.entering === 1 ? '' : 's'} would enter it (${change.entering_subscribed.toLocaleString('en-US')} subscribed).`
	);
}
