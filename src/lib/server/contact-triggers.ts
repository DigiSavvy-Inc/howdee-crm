// #808: firing the start triggers about the contact itself (config + words in universal
// `$lib/contact-triggers`, user guide docs/automation-triggers.md).
//
// - "Tag is removed"  — `fireTagRemovedTriggers`, called by every path that takes a tag off a
//   contact, with only the contacts whose membership row was really deleted.
// - "Contact replies" — `fireReplyTriggers`, called by /api/inbound once a reply that is not an
//   automatic one is stored (a retried webhook is stored once, so it fires once).
// - "Field changes"   — `watchSnapshot` before a write, `fireWatchedChanges` after it: only the
//   watched keys whose value really changed (custom fields and STANDARD_WATCH_FIELDS). The same
//   call marks "Date arrives" triggers on a written date field for their same-day recheck.
// - "Contact is added" and "Date arrives" — polled by the heartbeat (`runPolledContactTriggers`).
//   Each start is claimed in `trigger_once_fires` (INSERT OR IGNORE … RETURNING) before the contact
//   is enrolled, so a late, slow or repeated heartbeat never starts anyone twice.
//
// The in-app assistant never causes a start here: a contact it creates (`added_via` =
// 'assistant') is never "added", and its field writes and tag removals never call these hooks.
//
// Every start goes through `enroll()` (entry conditions, re-entry, the one-running-pass rule and
// the daily start limit); a paused automation records a pending trigger instead (#397). Nothing
// here sends email.

import {
	ASSISTANT_ADDED_VIA,
	STANDARD_WATCH_FIELDS,
	changedKeys,
	dateKeysFor,
	fieldChangeMatches,
	occurrenceOn,
	parseContactAdded,
	parseDateTrigger,
	parseFieldChanged,
	parseReplyTrigger,
	shiftDate,
	type DateTriggerConfig
} from '$lib/contact-triggers';
import { enroll, type FieldStepHooks } from './automations';
import { liveTriggersOfType } from './automation-triggers';
import { logEvent, recordPendingTriggers } from './automation-flow';
import { localParts, localToUtc, sqliteUtc } from './businessdays';
import { getTimezone } from './settings';

type Live = {
	automation_id: number;
	status: string;
	id: number;
	trigger_config: string | null;
};

/** The caps and batch sizes of this module, in one place. Every function that uses them takes an
 *  optional `limits` (production values by default), so tests can prove the same behaviour with a
 *  few hundred rows. */
export type TriggerLimits = {
	/** "Field changes": starts per trigger in the request that made the changes. */
	fieldChangeInline: number;
	/** "Field changes": queued starts per heartbeat across every trigger. */
	fieldDrainPerTick: number;
	/** Contacts per enroll call / queue insert. */
	startChunk: number;
	/** "Contact is added": new contacts per trigger per heartbeat. */
	contactAddedBatch: number;
	/** "Date arrives": rows per page, and pages per trigger per heartbeat. */
	datePage: number;
	datePagesPerTick: number;
};
export const DEFAULT_TRIGGER_LIMITS: Readonly<TriggerLimits> = Object.freeze({
	fieldChangeInline: 2000,
	fieldDrainPerTick: 2000,
	startChunk: 500,
	contactAddedBatch: 500,
	datePage: 500,
	datePagesPerTick: 10
});
let baseLimits: Readonly<TriggerLimits> = DEFAULT_TRIGGER_LIMITS;
/** The limits in effect: the defaults (or a test's override), then `over`. */
export function triggerLimits(over?: Partial<TriggerLimits>): TriggerLimits {
	return { ...baseLimits, ...(over ?? {}) };
}
/** Tests only: limits for code reached through a route (an import, the heartbeat), which can't
 *  pass `limits` itself. `null` restores the production defaults. */
export function setTriggerLimitsForTests(over: Partial<TriggerLimits> | null): void {
	baseLimits = over ? { ...DEFAULT_TRIGGER_LIMITS, ...over } : DEFAULT_TRIGGER_LIMITS;
}

/** How late "Date arrives" may still start someone (a heartbeat that was down). */
export const DATE_CATCHUP_DAYS = 7;
/** "Contact is added": at most this many new contacts per trigger per heartbeat. */
export const POLL_BATCH = DEFAULT_TRIGGER_LIMITS.contactAddedBatch;
/** "Contact is added": a contact is looked at only once it is this old, so the request that made
 *  it (an import adds lists and tags in later statements) has finished first. */
export const CONTACT_ADDED_SETTLE_SECONDS = 60;
/** "Date arrives": rows per page of the daily evaluation, and pages per trigger per heartbeat
 *  (an evaluation that needs more carries on in the next heartbeat). */
export const DATE_PAGE = DEFAULT_TRIGGER_LIMITS.datePage;
export const DATE_PAGES_PER_TICK = DEFAULT_TRIGGER_LIMITS.datePagesPerTick;
/** "Date arrives": a same-day recheck runs at most this often per trigger. */
export const DATE_RECHECK_MINUTES = 15;


export type FireOpts = {
	now?: Date;
	/** The automation whose own step made the change: it never starts itself this way. */
	actorAutomationId?: number | null;
	chainHops?: number;
	chainStartedAt?: string | null;
};

export type FireSummary = { enrolled: number; pending: number };

async function startOrRecord(db: D1Database, t: Live, type: string, contactIds: number[], opts: FireOpts, detail: string | null): Promise<FireSummary> {
	const out: FireSummary = { enrolled: 0, pending: 0 };
	if (!contactIds.length) return out;
	if (t.status === 'paused') {
		await recordPendingTriggers(db, t.automation_id, contactIds, type, t.id, {
			actorAutomationId: opts.actorAutomationId ?? null
		});
		out.pending += contactIds.length;
		return out;
	}
	const r = await enroll(db, t.automation_id, contactIds, {
		now: opts.now,
		trigger: { id: t.id, type },
		actorAutomationId: opts.actorAutomationId ?? null,
		chainHops: opts.chainHops,
		chainStartedAt: opts.chainStartedAt
	});
	out.enrolled += r.created.length;
	if (detail && contactIds.length === 1) {
		for (const id of r.created) await logEvent(db, { id, automation_id: t.automation_id, contact_id: contactIds[0] }, null, `trigger:${type}`, detail);
	}
	return out;
}

// ── Tag is removed ───────────────────────────────────────────────────────────────────────────

/** "Tag is removed": `contactIds` = the contacts whose membership row of this tag was really
 *  deleted. Best-effort: a failure is logged, never thrown at the caller's write. */
export async function fireTagRemovedTriggers(db: D1Database, tagId: number, contactIds: number[], opts: FireOpts = {}): Promise<FireSummary> {
	const out: FireSummary = { enrolled: 0, pending: 0 };
	const ids = [...new Set(contactIds.filter((n) => Number.isInteger(n) && n > 0))];
	if (!tagId || !ids.length) return out;
	// #812: passes of these contacts in automations with a "Tag is removed" exit goal on this tag
	// come due now, so the goal check ends them at the next heartbeat (a cancelled booking).
	try {
		await wakeTagRemovedGoals(db, tagId, ids, opts.now ?? new Date());
	} catch (e) {
		console.error('tag removed goal wake failed:', e instanceof Error ? e.message : e);
	}
	try {
		for (const t of await liveTriggersOfType(db, 'tag_removed', 't.trigger_list_id = ?', [tagId])) {
			if (opts.actorAutomationId && t.automation_id === opts.actorAutomationId) continue;
			const r = await startOrRecord(db, t, 'tag_removed', ids, opts, null);
			out.enrolled += r.enrolled;
			out.pending += r.pending;
		}
	} catch (e) {
		console.error('tag removed trigger failed:', e instanceof Error ? e.message : e);
	}
	return out;
}

/**
 * #812: one conditional UPDATE: the active, unclaimed passes of these contacts in automations with
 * a "Tag is removed" exit goal on this tag (by id, or by name for a goal stored without one) come
 * due at `now`. Nothing else changes; the engine's goal check does the rest. Returns how many.
 */
export async function wakeTagRemovedGoals(db: D1Database, tagId: number, contactIds: number[], now: Date): Promise<number> {
	if (!tagId || !contactIds.length) return 0;
	const at = sqliteUtc(now);
	const res = await db
		.prepare(
			`UPDATE automation_enrollments SET next_run_at = ?1
			 WHERE contact_id IN (SELECT value FROM json_each(?2)) AND status = 'active' AND claimed_until IS NULL
			   AND (next_run_at IS NULL OR next_run_at > ?1)
			   AND automation_id IN (
			     SELECT a.id FROM automations a, json_each(a.exit_rules) g
			     WHERE a.exit_rules IS NOT NULL AND json_valid(a.exit_rules) AND json_extract(g.value, '$.kind') = 'no_tag'
			       AND (json_extract(g.value, '$.tag_id') = ?3
			            OR (json_extract(g.value, '$.tag_id') IS NULL
			                AND lower(json_extract(g.value, '$.tag')) = (SELECT lower(name) FROM lists WHERE id = ?3))))`
		)
		.bind(at, JSON.stringify(contactIds), tagId)
		.run();
	return res.meta?.changes ?? 0;
}

/** Take a tag (by name, any case) off one contact and fire "Tag is removed" when it was there.
 *  Returns whether a membership row was deleted. */
export async function removeTagAndFire(db: D1Database, name: string, contactId: number, opts: FireOpts = {}): Promise<boolean> {
	const tn = name.trim();
	if (!tn) return false;
	const rows = await db
		.prepare(
			"DELETE FROM list_members WHERE contact_id = ? AND list_id IN (SELECT id FROM lists WHERE name = ? COLLATE NOCASE AND kind = 'tag') RETURNING list_id"
		)
		.bind(contactId, tn)
		.all<{ list_id: number }>();
	for (const r of rows.results) await fireTagRemovedTriggers(db, r.list_id, [contactId], opts);
	return rows.results.length > 0;
}

// ── Contact replies ──────────────────────────────────────────────────────────────────────────

/** "Contact replies": a captured reply that is not an automatic one (the caller checks with
 *  `isAutoReply`). It counts only when `fromEmail` is the contact's own address (any case).
 *  `campaignId` = the email it answers, when reply capture could tell. Best-effort. */
export async function fireReplyTriggers(
	db: D1Database,
	ev: {
		contactId: number;
		campaignId: number | null;
		fromEmail: string;
		now?: Date;
	}
): Promise<FireSummary & { failed?: boolean }> {
	const out: FireSummary & { failed?: boolean } = { enrolled: 0, pending: 0 };
	try {
		const live = await liveTriggersOfType(db, 'replied');
		if (!live.length) return out;
		const contact = await db.prepare('SELECT email FROM contacts WHERE id = ?').bind(ev.contactId).first<{ email: string }>();
		if (!contact || contact.email.trim().toLowerCase() !== ev.fromEmail.trim().toLowerCase()) return out;
		const campaign = ev.campaignId
			? await db.prepare('SELECT id, automation_step_id, subject FROM campaigns WHERE id = ?').bind(ev.campaignId).first<{
					id: number;
					automation_step_id: number | null;
					subject: string | null;
				}>()
			: null;
		const detail = campaign ? `replied to “${campaign.subject ?? `email #${campaign.id}`}”`.slice(0, 300) : 'replied';
		for (const t of live) {
			const e = parseReplyTrigger(t.trigger_config).email;
			if (e !== 'any') {
				if (!campaign) continue;
				if ('campaign_id' in e && e.campaign_id !== campaign.id) continue;
				if ('step_id' in e && e.step_id !== campaign.automation_step_id) continue;
				if ('step_ref' in e) continue;
			}
			const r = await startOrRecord(db, t, 'replied', [ev.contactId], { now: ev.now }, detail);
			out.enrolled += r.enrolled;
			out.pending += r.pending;
		}
	} catch (e) {
		out.failed = true; // never thrown at the caller; /api/inbound leaves the reply unfinished
		console.error('reply trigger failed:', e instanceof Error ? e.message : e);
	}
	return out;
}

// ── Field changes (and the date recheck mark) ────────────────────────────────────────────────

/** The watched values of a contact: its custom fields (meta) and the standard fields
 *  "Field changes" may watch, as text. */
export type WatchValues = Record<string, unknown>;

type WatchRow = {
	id: number;
	first_name: string | null;
	last_name: string | null;
	name: string | null;
	company: string | null;
	meta: string | null;
};

function watchValues(r: WatchRow): WatchValues {
	const out: WatchValues = { ...metaObject(r.meta) };
	for (const f of STANDARD_WATCH_FIELDS) if (f.column) out[f.key] = r[f.column];
	return out;
}

/** Read the watched values of contacts (before a write). Missing contacts are left out. */
export async function watchSnapshots(db: D1Database, ids: number[]): Promise<Map<number, WatchValues>> {
	const out = new Map<number, WatchValues>();
	for (let i = 0; i < ids.length; i += 500) {
		const rows = await db
			.prepare('SELECT id, first_name, last_name, name, company, meta FROM contacts WHERE id IN (SELECT value FROM json_each(?))')
			.bind(JSON.stringify(ids.slice(i, i + 500)))
			.all<WatchRow>();
		for (const r of rows.results) out.set(r.id, watchValues(r));
	}
	return out;
}

export async function watchSnapshot(db: D1Database, id: number): Promise<WatchValues> {
	return (await watchSnapshots(db, [id])).get(id) ?? {};
}

/** Mark the live "Date arrives" triggers on any of `keys` for a recheck of these contacts (the
 *  write's moment is kept: a write late in the day still counts for that day after midnight).
 *  One statement. */
export async function markDateRecheck(db: D1Database, contactIds: number[], keys: string[], now: Date = new Date()): Promise<void> {
	if (!contactIds.length || !keys.length) return;
	await db
		.prepare(
			`INSERT OR IGNORE INTO trigger_contact_queue (trigger_id, contact_id, queued_at)
			 SELECT t.id, c.id, ?3 FROM automation_triggers t
			 JOIN automations a ON a.id = t.automation_id AND a.status IN ('active', 'paused')
			 JOIN contacts c ON c.id IN (SELECT value FROM json_each(?1))
			 WHERE t.trigger_type = 'date_arrives' AND json_valid(t.trigger_config)
			   AND json_extract(t.trigger_config, '$.field') IN (SELECT value FROM json_each(?2))`
		)
		.bind(JSON.stringify(contactIds), JSON.stringify(keys), sqliteUtc(now))
		.run();
}

/** "Field changes": at most this many starts per trigger in the request that made the changes
 *  (a big import); the rest are queued for the heartbeat (`trigger_contact_queue`). */
export const FIELD_CHANGE_INLINE_MAX = DEFAULT_TRIGGER_LIMITS.fieldChangeInline;
/** Contacts per enroll call. */

/**
 * After a write to contacts (custom fields and / or the standard fields): "Field changes" for
 * every watched key whose value really changed, and the date recheck mark for written date
 * fields. `before` = `watchSnapshots` taken before the write. `created` = these contacts were
 * just created: a new contact's first values are not a change (that is "Contact is added"), but
 * its date fields are still marked. Best-effort: never throws at the caller's write.
 */
export async function fireWatchedChanges(
	db: D1Database,
	before: Map<number, WatchValues>,
	opts: FireOpts & { created?: boolean; limits?: Partial<TriggerLimits> } = {}
): Promise<FireSummary> {
	const lim = triggerLimits(opts.limits);
	const out: FireSummary = { enrolled: 0, pending: 0 };
	try {
		const ids = [...before.keys()];
		if (!ids.length) return out;
		const after = await watchSnapshots(db, ids);
		const changes = new Map<number, ReturnType<typeof changedKeys>>();
		const keys = new Set<string>();
		for (const id of ids) {
			const c = changedKeys(before.get(id) ?? {}, after.get(id) ?? {});
			if (!c.length) continue;
			changes.set(id, c);
			for (const x of c) keys.add(x.key);
		}
		if (!changes.size) return out;
		// The contacts whose date fields were written; one statement per key for all of them.
		const byKey = new Map<string, number[]>();
		for (const [id, list] of changes) {
			for (const x of list) {
				const who = byKey.get(x.key) ?? [];
				who.push(id);
				byKey.set(x.key, who);
			}
		}
		for (const [key, who] of byKey) await markDateRecheck(db, who, [key], opts.now);
		if (opts.created) return out;
		const live = await liveTriggersOfType(db, 'field_changed');
		for (const t of live) {
			if (opts.actorAutomationId && t.automation_id === opts.actorAutomationId) continue;
			const cfg = parseFieldChanged(t.trigger_config);
			if (!cfg || !keys.has(cfg.field)) continue;
			// Set-based: every matching contact of this trigger, started in chunks. Each trigger is
			// isolated: one failing never skips the others, nor its own queued rest.
			try {
				const matched: { id: number; from: string; to: string }[] = [];
				for (const id of byKey.get(cfg.field) ?? []) {
					const c = changes.get(id)!.find((x) => x.key === cfg.field)!;
					if (fieldChangeMatches(cfg, c.from, c.to)) matched.push({ id, from: valueText(c.from), to: valueText(c.to) });
				}
				if (!matched.length) continue;
				// The rest wait for the heartbeat (drainFieldChangeQueue), with the change seen, so the
				// request stays bounded. Queued first: a failed start below can't lose them.
				const later = matched.slice(lim.fieldChangeInline);
				for (let i = 0; i < later.length; i += lim.startChunk) {
					await db
						.prepare(
							`INSERT OR IGNORE INTO trigger_contact_queue (trigger_id, contact_id, queued_at, field, from_value, to_value)
							 SELECT ?1, json_extract(value, '$.id'), ?2, ?3, json_extract(value, '$.from'), json_extract(value, '$.to') FROM json_each(?4)`
						)
						.bind(t.id, sqliteUtc(opts.now ?? new Date()), cfg.field, JSON.stringify(later.slice(i, i + lim.startChunk)))
						.run();
				}
				const ids = matched.slice(0, lim.fieldChangeInline).map((m) => m.id);
				if (ids.length === 1) {
					const label = STANDARD_WATCH_FIELDS.find((f) => f.key === cfg.field)?.label ?? cfg.field;
					const to = matched[0].to === '' ? 'blank' : `“${matched[0].to.slice(0, 80)}”`;
					const r = await startOrRecord(db, t, 'field_changed', ids, opts, `“${label}” changed to ${to}`.slice(0, 300));
					out.enrolled += r.enrolled;
					out.pending += r.pending;
					continue;
				}
				for (let i = 0; i < ids.length; i += lim.startChunk) {
					const r = await startOrRecord(db, t, 'field_changed', ids.slice(i, i + lim.startChunk), opts, null);
					out.enrolled += r.enrolled;
					out.pending += r.pending;
				}
			} catch (e) {
				console.error(`field change trigger ${t.id} failed:`, e instanceof Error ? e.message : e);
			}
		}
	} catch (e) {
		console.error('field change trigger failed:', e instanceof Error ? e.message : e);
	}
	return out;
}

/** A watched value as the text a change is recorded with. */
function valueText(v: unknown): string {
	return v === undefined || v === null ? '' : String(v).trim();
}

/** "Field changes": at most this many queued starts per heartbeat across every trigger. */
export const FIELD_DRAIN_PER_TICK = DEFAULT_TRIGGER_LIMITS.fieldDrainPerTick;

/** Shares of `budget` among queues of these sizes, as even as they can be (a small queue takes
 *  what it has, the rest is split among the bigger ones), so no trigger starves the others. */
export function fairShares(sizes: Map<number, number>, budget: number): Map<number, number> {
	const out = new Map<number, number>();
	const order = [...sizes].sort((a, b) => a[1] - b[1]);
	let left = budget;
	order.forEach(([id, n], i) => {
		const share = Math.min(n, Math.floor(left / (order.length - i)));
		out.set(id, share);
		left -= share;
	});
	return out;
}

/**
 * The heartbeat's half of "Field changes" for big writes. For each ACTIVE automation's field
 * trigger (a paused one keeps its rows until it is resumed), its fair share of
 * FIELD_DRAIN_PER_TICK queued contacts. Each is re-checked first: the trigger's current settings
 * must still match the change that was seen, and the contact's field must still hold the new
 * value (a reverted import starts nobody); otherwise the row is dropped and counted as skipped.
 */
export async function drainFieldChangeQueue(db: D1Database, now: Date = new Date(), limits?: Partial<TriggerLimits>): Promise<FireSummary & { skipped: number }> {
	const lim = triggerLimits(limits);
	const out = { enrolled: 0, pending: 0, skipped: 0 };
	const ready: Live[] = [];
	for (const t of await liveTriggersOfType(db, 'field_changed')) {
		if (t.status !== 'active') continue;
		if (await retryBlocked(db, t.id, now)) continue;
		ready.push(t);
	}
	if (!ready.length) return out;
	const sizes = await db
		.prepare('SELECT trigger_id, COUNT(*) AS n FROM trigger_contact_queue WHERE trigger_id IN (SELECT value FROM json_each(?)) GROUP BY trigger_id')
		.bind(JSON.stringify(ready.map((t) => t.id)))
		.all<{ trigger_id: number; n: number }>();
	if (!sizes.results.length) return out;
	const shares = fairShares(new Map(sizes.results.map((r) => [r.trigger_id, r.n])), lim.fieldDrainPerTick);
	for (const t of ready) {
		const share = shares.get(t.id) ?? 0;
		if (!share) continue;
		try {
			const rows = await db
				.prepare('SELECT contact_id, field, from_value, to_value FROM trigger_contact_queue WHERE trigger_id = ? ORDER BY contact_id LIMIT ?')
				.bind(t.id, share)
				.all<{
					contact_id: number;
					field: string | null;
					from_value: string | null;
					to_value: string | null;
				}>();
			const cfg = parseFieldChanged(t.trigger_config);
			const current = await watchSnapshots(
				db,
				rows.results.map((r) => r.contact_id)
			);
			const ok: number[] = [];
			const skip: number[] = [];
			for (const row of rows.results) {
				const still =
					!!cfg &&
					row.field === cfg.field &&
					fieldChangeMatches(cfg, row.from_value ?? '', row.to_value ?? '') &&
					valueText(current.get(row.contact_id)?.[cfg.field]) === (row.to_value ?? '');
				(still ? ok : skip).push(row.contact_id);
			}
			const drop = (ids: number[]) =>
				db
					.prepare('DELETE FROM trigger_contact_queue WHERE trigger_id = ? AND contact_id IN (SELECT value FROM json_each(?))')
					.bind(t.id, JSON.stringify(ids))
					.run();
			if (skip.length) await drop(skip);
			out.skipped += skip.length;
			for (let i = 0; i < ok.length; i += lim.startChunk) {
				const part = ok.slice(i, i + lim.startChunk);
				// A bulk write is where a chain starts: no automation's step made these changes.
				const r = await startOrRecord(db, t, 'field_changed', part, { now, chainHops: 0 }, null);
				out.enrolled += r.enrolled;
				out.pending += r.pending;
				await drop(part);
			}
			await noteSuccess(db, t.id);
		} catch (e) {
			await noteFailure(db, t, now, e);
		}
	}
	return out;
}

/** Whether a live "Field changes" trigger watches one of `keys` (lets a bulk write skip the
 *  snapshot reads when nothing watches what it writes). */
export async function anyWatching(db: D1Database, keys: string[]): Promise<boolean> {
	const live = await liveTriggersOfType(db, 'field_changed');
	return live.some((t) => {
		const f = parseFieldChanged(t.trigger_config)?.field;
		return !!f && keys.includes(f);
	});
}

/** One contact: `fireWatchedChanges` with its snapshot. */
export async function fireWatchedChange(
	db: D1Database,
	contactId: number,
	before: WatchValues,
	opts: FireOpts & { created?: boolean } = {}
): Promise<FireSummary> {
	return fireWatchedChanges(db, new Map([[contactId, before]]), opts);
}

/**
 * #810: what an automation's "Update a field" step does after its write. Under the chain limit:
 * `fireWatchedChange` with the acting automation and the hop count. Over it (`capped`): nothing
 * starts, but the date recheck mark is still written, and `wouldStart` says whether a live
 * "Field changes" start of another automation matched the change (the engine then records the
 * stop). Handed to the engine by the tick route (`EngineConfig.fieldSteps`): the engine never
 * imports this module.
 */
export const fieldStepHooks: FieldStepHooks = {
	snapshot: watchSnapshot,
	async changed(db, contactId, before, opts) {
		if (!opts.capped) {
			await fireWatchedChange(db, contactId, before, opts);
			return { wouldStart: false };
		}
		try {
			const after = await watchSnapshot(db, contactId);
			const changes = changedKeys(before, after);
			if (!changes.length) return { wouldStart: false };
			await markDateRecheck(
				db,
				[contactId],
				changes.map((c) => c.key),
				opts.now
			);
			for (const t of await liveTriggersOfType(db, 'field_changed')) {
				if (opts.actorAutomationId && t.automation_id === opts.actorAutomationId) continue;
				const cfg = parseFieldChanged(t.trigger_config);
				const c = cfg ? changes.find((x) => x.key === cfg.field) : null;
				if (cfg && c && fieldChangeMatches(cfg, c.from, c.to)) return { wouldStart: true };
			}
		} catch (e) {
			console.error('field change (chain stopped) failed:', e instanceof Error ? e.message : e);
		}
		return { wouldStart: false };
	}
};

/** A stored meta column → object ({} for NULL / junk). */
export function metaObject(json: string | null | undefined): Record<string, unknown> {
	if (!json) return {};
	try {
		const v = JSON.parse(json);
		return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
	} catch {
		return {};
	}
}

// ── Polled: "Contact is added" and "Date arrives" ─────────────────────────────────────────────

type PollState = {
	since: string;
	last_id: number;
	evaluated_at: string | null;
	eval_until: string | null;
	eval_cursor: number;
	rechecked_at: string | null;
};

/** The first moment a polled trigger may fire for: when its automation was last turned on from
 *  off (a resume from paused is not a new start: the trigger kept running while paused), or the
 *  trigger was made, whichever is later. Starts before it are never made up. */
async function activationSince(db: D1Database, t: Live, now: Date): Promise<string> {
	const r = await db
		.prepare(
			`SELECT MAX(COALESCE((SELECT MAX(h.at) FROM automation_status_history h
			                      WHERE h.automation_id = ? AND h.to_status = 'active' AND COALESCE(h.from_status, '') NOT IN ('active', 'paused')), ''),
			            COALESCE((SELECT created_at FROM automation_triggers WHERE id = ?), '')) AS at`
		)
		.bind(t.automation_id, t.id)
		.first<{ at: string | null }>();
	return r?.at || sqliteUtc(now);
}

const STATE_COLS = 'since, last_id, evaluated_at, eval_until, eval_cursor, rechecked_at';

/** The trigger's poll state; made (or reset, after the automation was turned on again from off)
 *  so that nothing from before `since` is started. */
async function pollState(db: D1Database, t: Live, now: Date): Promise<PollState> {
	const since = await activationSince(db, t, now);
	const row = await db.prepare(`SELECT ${STATE_COLS} FROM trigger_poll_state WHERE trigger_id = ?`).bind(t.id).first<PollState>();
	if (row && row.since >= since) return row;
	// Contact is added: everyone created before `since` was not "added" while it was on.
	const last = (await db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM contacts WHERE created_at < ?').bind(since).first<{ id: number }>())?.id ?? 0;
	await db
		.prepare(
			`INSERT INTO trigger_poll_state (trigger_id, since, last_id, evaluated_at, eval_until, eval_cursor, rechecked_at)
			 VALUES (?1, ?2, ?3, ?2, NULL, 0, NULL)
			 ON CONFLICT(trigger_id) DO UPDATE SET since = ?2, last_id = ?3, evaluated_at = ?2, eval_until = NULL, eval_cursor = 0
			 WHERE trigger_poll_state.since < ?2`
		)
		.bind(t.id, since, last)
		.run();
	return (await db.prepare(`SELECT ${STATE_COLS} FROM trigger_poll_state WHERE trigger_id = ?`).bind(t.id).first<PollState>())!;
}

/** Claim (trigger, contact, occurrence) rows; returns the contact ids this call claimed. */
async function claim(db: D1Database, triggerId: number, contactIds: number[], occurrence: string, now: Date): Promise<number[]> {
	const out: number[] = [];
	for (let i = 0; i < contactIds.length; i += 500) {
		const rows = await db
			.prepare(
				`INSERT OR IGNORE INTO trigger_once_fires (trigger_id, contact_id, occurrence, fired_at)
				 SELECT ?, c.id, ?, ? FROM contacts c WHERE c.id IN (SELECT value FROM json_each(?))
				 RETURNING contact_id`
			)
			.bind(triggerId, occurrence, sqliteUtc(now), JSON.stringify(contactIds.slice(i, i + 500)))
			.all<{ contact_id: number }>();
		out.push(...rows.results.map((r) => r.contact_id));
	}
	return out;
}

/** Start the contacts this call just claimed. When the start fails, the claims of the contacts
 *  that got neither a pass from this trigger at this moment nor a pending start this call wrote
 *  are released (so the next heartbeat tries them again; the one-running-pass rule and the claim
 *  keep a retry from starting anyone twice), and the failure is thrown on, so the caller's cursor
 *  does not move. */
async function startClaimed(db: D1Database, t: Live, type: string, claimed: number[], occurrence: string, now: Date): Promise<FireSummary> {
	if (!claimed.length) return { enrolled: 0, pending: 0 };
	// A paused automation records pending starts: which of these contacts already had one from
	// this trigger before this call (an older row never keeps a claim).
	const pendingIds = async () =>
		new Set(
			(
				await db
					.prepare(
						'SELECT contact_id FROM automation_pending_triggers WHERE automation_id = ? AND trigger_id = ? AND contact_id IN (SELECT value FROM json_each(?))'
					)
					.bind(t.automation_id, t.id, JSON.stringify(claimed))
					.all<{ contact_id: number }>()
			).results.map((r) => r.contact_id)
		);
	const pendingBefore = t.status === 'paused' ? await pendingIds() : new Set<number>();
	try {
		return await startOrRecord(db, t, type, claimed, { now }, null);
	} catch (e) {
		let released = 0;
		try {
			const started = new Set(
				(
					await db
						.prepare(
							'SELECT contact_id FROM automation_enrollments WHERE automation_id = ? AND trigger_id = ? AND enrolled_at >= ? AND contact_id IN (SELECT value FROM json_each(?))'
						)
						.bind(t.automation_id, t.id, sqliteUtc(now), JSON.stringify(claimed))
						.all<{ contact_id: number }>()
				).results.map((r) => r.contact_id)
			);
			if (t.status === 'paused') for (const id of await pendingIds()) if (!pendingBefore.has(id)) started.add(id);
			const release = claimed.filter((id) => !started.has(id));
			for (let i = 0; i < release.length; i += 500) {
				const res = await db
					.prepare('DELETE FROM trigger_once_fires WHERE trigger_id = ? AND occurrence = ? AND fired_at = ? AND contact_id IN (SELECT value FROM json_each(?))')
					.bind(t.id, occurrence, sqliteUtc(now), JSON.stringify(release.slice(i, i + 500)))
					.run();
				released += res.meta.changes ?? 0;
			}
		} catch (re) {
			console.error(`${type} trigger ${t.id}: releasing the claims of ${claimed.length} contact(s) failed:`, re instanceof Error ? re.message : re);
		}
		console.error(
			`${type} trigger ${t.id}: starting ${claimed.length} contact(s) failed; ${released} claim(s) released for the next heartbeat:`,
			e instanceof Error ? e.message : e
		);
		throw e;
	}
}

// ── Backoff for a failing trigger ─────────────────────────────────────────────────────────────

/** Minutes to wait after the 1st, 2nd, 3rd and later failures in a row. */
export const RETRY_MINUTES = [1, 5, 15, 60];
/** From this many failures in a row the automation shows a warning. */
export const FAIL_WARN_AFTER = 5;

/** Is this trigger waiting out a backoff? */
async function retryBlocked(db: D1Database, triggerId: number, now: Date): Promise<boolean> {
	const r = await db.prepare('SELECT retry_at FROM trigger_poll_state WHERE trigger_id = ?').bind(triggerId).first<{ retry_at: string | null }>();
	return !!r?.retry_at && r.retry_at > sqliteUtc(now);
}

/** Count a failure of this trigger's heartbeat work and set when to try again. Never throws. */
async function noteFailure(db: D1Database, t: Live, now: Date, e: unknown): Promise<void> {
	try {
		const row = await db
			.prepare(
				`INSERT INTO trigger_poll_state (trigger_id, since, fail_count, failed_at) VALUES (?1, ?2, 1, ?2)
				 ON CONFLICT(trigger_id) DO UPDATE SET fail_count = fail_count + 1, failed_at = ?2
				 RETURNING fail_count`
			)
			.bind(t.id, sqliteUtc(now))
			.first<{ fail_count: number }>();
		const n = row?.fail_count ?? 1;
		const wait = RETRY_MINUTES[Math.min(n, RETRY_MINUTES.length) - 1];
		await db
			.prepare('UPDATE trigger_poll_state SET retry_at = ? WHERE trigger_id = ?')
			.bind(sqliteUtc(new Date(now.getTime() + wait * 60_000)), t.id)
			.run();
		console.error(`trigger ${t.id} (automation ${t.automation_id}) failed ${n} time(s) in a row; next try in ${wait} min:`, e instanceof Error ? e.message : e);
	} catch (e2) {
		console.error(`trigger ${t.id}: recording its failure failed:`, e2 instanceof Error ? e2.message : e2);
	}
}

/** A success clears the failure count, the backoff and the warning. */
async function noteSuccess(db: D1Database, triggerId: number): Promise<void> {
	await db
		.prepare(
			'UPDATE trigger_poll_state SET fail_count = 0, retry_at = NULL, failed_at = NULL, fail_notice_hidden = 0 WHERE trigger_id = ? AND (fail_count > 0 OR retry_at IS NOT NULL)'
		)
		.bind(triggerId)
		.run();
}

/** For the automation page: its triggers that failed FAIL_WARN_AFTER times or more in a row and
 *  whose warning was not dismissed, with the last failure time. */
export async function failingTriggers(db: D1Database, automationId: number): Promise<{ count: number; failed_at: string | null }> {
	const r = await db
		.prepare(
			`SELECT COUNT(*) AS count, MAX(s.failed_at) AS failed_at FROM trigger_poll_state s JOIN automation_triggers t ON t.id = s.trigger_id
			 WHERE t.automation_id = ? AND s.fail_count >= ? AND s.fail_notice_hidden = 0`
		)
		.bind(automationId, FAIL_WARN_AFTER)
		.first<{ count: number; failed_at: string | null }>();
	return { count: r?.count ?? 0, failed_at: r?.failed_at ?? null };
}

/** Dismiss the warning (it comes back if the trigger keeps failing after a success, or on the
 *  next failure streak). */
export async function dismissFailingTriggers(db: D1Database, automationId: number): Promise<void> {
	await db
		.prepare('UPDATE trigger_poll_state SET fail_notice_hidden = 1 WHERE trigger_id IN (SELECT id FROM automation_triggers WHERE automation_id = ?)')
		.bind(automationId)
		.run();
}

export type PolledSummary = {
	contactAdded: number;
	dates: number;
	pending: number;
	fieldChanges: number;
};

/**
 * The heartbeat's pass over "Contact is added" and "Date arrives". `now` = the tick's clock,
 * `tz` = Settings → Timezone (read when not given). Each trigger is isolated (one failing never
 * stops the others).
 */
export async function runPolledContactTriggers(db: D1Database, now: Date = new Date(), tz?: string, limits?: Partial<TriggerLimits>): Promise<PolledSummary> {
	const lim = triggerLimits(limits);
	const out: PolledSummary = {
		contactAdded: 0,
		dates: 0,
		pending: 0,
		fieldChanges: 0
	};
	for (const t of await liveTriggersOfType(db, 'contact_added')) {
		if (await retryBlocked(db, t.id, now)) continue;
		try {
			const r = await pollContactAdded(db, t, now, lim);
			out.contactAdded += r.enrolled;
			out.pending += r.pending;
			await noteSuccess(db, t.id);
		} catch (e) {
			await noteFailure(db, t, now, e);
		}
	}
	const dates = await liveTriggersOfType(db, 'date_arrives');
	if (dates.length) {
		const zone = tz ?? (await getTimezone(db));
		for (const t of dates) {
			try {
				const r = await pollDateTrigger(db, t, now, zone, lim);
				out.dates += r.enrolled;
				out.pending += r.pending;
			} catch (e) {
				await noteFailure(db, t, now, e);
			}
		}
	}
	try {
		const f = await drainFieldChangeQueue(db, now, lim);
		out.fieldChanges += f.enrolled;
		out.pending += f.pending;
	} catch (e) {
		console.error('field change queue failed:', e instanceof Error ? e.message : e);
	}
	return out;
}

function addedViaMatches(sources: string[], addedVia: string | null): boolean {
	if (addedVia === ASSISTANT_ADDED_VIA) return false; // never, whatever the filter
	return !sources.length || (addedVia !== null && sources.includes(addedVia));
}

async function pollContactAdded(db: D1Database, t: Live, now: Date, lim: TriggerLimits = triggerLimits()): Promise<FireSummary> {
	const state = await pollState(db, t, now);
	const cfg = parseContactAdded(t.trigger_config);
	const rows = await db
		.prepare('SELECT id, added_via, confirm_pending, created_at FROM contacts WHERE id > ? ORDER BY id LIMIT ?')
		.bind(state.last_id, lim.contactAddedBatch)
		.all<{
			id: number;
			added_via: string | null;
			confirm_pending: number | null;
			created_at: string;
		}>();
	// Only contacts at least a minute old: the request that made them may still be adding their
	// lists and tags (entry conditions read them). The batch stops at the first younger one.
	const cutoff = sqliteUtc(new Date(now.getTime() - CONTACT_ADDED_SETTLE_SECONDS * 1000));
	const nowText = sqliteUtc(now);
	const taken: typeof rows.results = [];
	for (const c of rows.results) {
		if (c.created_at > cutoff && c.created_at <= nowText) break;
		taken.push(c);
	}
	if (!taken.length) return { enrolled: 0, pending: 0 };
	// Waiting on double opt-in: not started now; they start when they confirm (fireContactAddedOnConfirm).
	const match = taken.filter((c) => !c.confirm_pending && addedViaMatches(cfg.added_via, c.added_via)).map((c) => c.id);
	const claimed = await claim(db, t.id, match, '', now);
	const r = await startClaimed(db, t, 'contact_added', claimed, '', now); // throws: the cursor stays
	await db
		.prepare('UPDATE trigger_poll_state SET last_id = MAX(last_id, ?) WHERE trigger_id = ?')
		.bind(taken[taken.length - 1].id, t.id)
		.run();
	return r;
}

/** "Contact is added" for someone who just confirmed double opt-in as a new contact (the poller
 *  skipped them while they waited). Only triggers whose scan already passed them; the claim keeps
 *  it to once. Their `added_via` (set when the confirmation was asked for) is the source. */
export async function fireContactAddedOnConfirm(db: D1Database, contactId: number, now: Date = new Date()): Promise<FireSummary> {
	const out: FireSummary = { enrolled: 0, pending: 0 };
	try {
		const c = await db
			.prepare('SELECT id, added_via, created_at FROM contacts WHERE id = ?')
			.bind(contactId)
			.first<{ id: number; added_via: string | null; created_at: string }>();
		if (!c) return out;
		for (const t of await liveTriggersOfType(db, 'contact_added')) {
			const state = await pollState(db, t, now);
			if (state.last_id < contactId) continue; // the scan reaches them itself
			if (c.created_at < state.since) continue;
			if (!addedViaMatches(parseContactAdded(t.trigger_config).added_via, c.added_via)) continue;
			const claimed = await claim(db, t.id, [contactId], '', now);
			const r = await startClaimed(db, t, 'contact_added', claimed, '', now);
			out.enrolled += r.enrolled;
			out.pending += r.pending;
		}
	} catch (e) {
		console.error('contact added trigger failed:', e instanceof Error ? e.message : e);
	}
	return out;
}

/** Local calendar day ('YYYY-MM-DD') of an instant in `tz`. */
function localDay(d: Date, tz: string): string {
	const p = localParts(d, tz);
	return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** When the trigger is due on local day `day` (its time of day there). A time that doesn't exist
 *  that day (the hour skipped when clocks go forward) lands within the hour around it, on the same
 *  day; a time that happens twice (clocks go back) is the first one. */
export function dateFireAt(cfg: Pick<DateTriggerConfig, 'time'>, day: string, tz: string): Date {
	const [y, m, d] = day.split('-').map(Number);
	const [h, mi] = cfg.time.split(':').map(Number);
	return localToUtc(y, m, d, h, mi, 0, tz);
}

const ms = (sqlite: string) => Date.parse(sqlite.replace(' ', 'T') + 'Z');

/** Find the due contacts among `days` (a set-based scan of contacts, paged by id from
 *  `cursor`), claim each (trigger, contact, occurrence) and start them. `onlyIds` limits the scan
 *  to those contacts (the recheck). Returns where it stopped (null = done). */
async function fireDateDays(
	db: D1Database,
	t: Live,
	cfg: DateTriggerConfig,
	days: string[],
	now: Date,
	opts: { cursor: number; pages: number; page?: number; onlyIds?: number[] }
): Promise<{ summary: FireSummary; cursor: number | null }> {
	const summary: FireSummary = { enrolled: 0, pending: 0 };
	if (!days.length) return { summary, cursor: null };
	const path = `$."${cfg.field.replaceAll('"', '')}"`;
	const keys = JSON.stringify(dateKeysFor(cfg, days));
	const valueKey = cfg.yearly ? 'substr(CAST(json_extract(meta, ?1) AS TEXT), 6, 5)' : 'substr(CAST(json_extract(meta, ?1) AS TEXT), 1, 10)';
	let after = opts.cursor;
	for (let page = 0; page < opts.pages; page++) {
		const rows = await db
			.prepare(
				`SELECT id, CAST(json_extract(meta, ?1) AS TEXT) AS v FROM contacts
				 WHERE id > ?3 AND archived_at IS NULL AND json_valid(meta) AND ${valueKey} IN (SELECT value FROM json_each(?2))
				 ${opts.onlyIds ? 'AND id IN (SELECT value FROM json_each(?5))' : ''}
				 ORDER BY id LIMIT ?4`
			)
			.bind(path, keys, after, opts.page ?? DATE_PAGE, ...(opts.onlyIds ? [JSON.stringify(opts.onlyIds)] : []))
			.all<{ id: number; v: string | null }>();
		const byOcc = new Map<string, number[]>();
		for (const r of rows.results) {
			for (const day of days) {
				const occ = occurrenceOn(cfg, r.v, day);
				if (occ === null) continue;
				const list = byOcc.get(occ) ?? [];
				list.push(r.id);
				byOcc.set(occ, list);
				break;
			}
		}
		for (const [occ, ids] of byOcc) {
			const claimed = await claim(db, t.id, ids, occ, now);
			const r = await startClaimed(db, t, 'date_arrives', claimed, occ, now);
			summary.enrolled += r.enrolled;
			summary.pending += r.pending;
		}
		if (rows.results.length < (opts.page ?? DATE_PAGE)) return { summary, cursor: null };
		after = rows.results[rows.results.length - 1].id;
	}
	return { summary, cursor: after };
}

/**
 * "Date arrives", once a heartbeat for each trigger:
 * 1. The daily evaluation, once its time of day has come today (Settings → Timezone): fires the
 *    occurrences due after the previous evaluation and at or before now (the catch-up after
 *    downtime, at most DATE_CATCHUP_DAYS back). Never one due before the previous evaluation, so
 *    a date entered or imported after its day passed starts nobody. A big evaluation carries on
 *    in the next heartbeat (`eval_until` / `eval_cursor`).
 * 2. The same-day recheck (at most every DATE_RECHECK_MINUTES): the contacts whose date field was
 *    written since, for an occurrence due today whose time has passed.
 */
async function pollDateTrigger(db: D1Database, t: Live, now: Date, tz: string, lim: TriggerLimits = triggerLimits()): Promise<FireSummary> {
	const out: FireSummary = { enrolled: 0, pending: 0 };
	const cfg = parseDateTrigger(t.trigger_config);
	if (!cfg) return out;
	const state = await pollState(db, t, now);
	const sinceMs = ms(state.since);
	const nowMs = now.getTime();
	const today = localDay(now, tz);
	const dueToday = dateFireAt(cfg, today, tz).getTime();
	const add = (s: FireSummary) => {
		out.enrolled += s.enrolled;
		out.pending += s.pending;
	};

	// 1. The daily evaluation (or the rest of one in progress).
	const prevMs = state.evaluated_at ? ms(state.evaluated_at) : sinceMs;
	let endMs: number | null = state.eval_until ? ms(state.eval_until) : null;
	// Today's, once its time has come; or at once when a whole day was missed (downtime).
	const dueYesterday = dateFireAt(cfg, shiftDate(today, -1), tz).getTime();
	if (endMs === null && ((nowMs >= dueToday && prevMs < dueToday) || prevMs < dueYesterday)) endMs = nowMs;
	// A failing evaluation waits out its backoff; the recheck below runs whatever happened here.
	if (endMs !== null && (await retryBlocked(db, t.id, now))) endMs = null;
	if (endMs !== null)
		try {
			const capMs = endMs - DATE_CATCHUP_DAYS * 86_400_000;
			const startMs = Math.max(prevMs, sinceMs, capMs);
			if (capMs > Math.max(prevMs, sinceMs) && !state.eval_until) {
				console.warn(
					`date trigger ${t.id}: the heartbeat was down for more than ${DATE_CATCHUP_DAYS} days; dates due between ${sqliteUtc(new Date(Math.max(prevMs, sinceMs)))} and ${sqliteUtc(new Date(capMs))} UTC are not started`
				);
			}
			const days: string[] = [];
			for (let d = localDay(new Date(startMs), tz); d <= localDay(new Date(endMs), tz); d = shiftDate(d, 1)) {
				const due = dateFireAt(cfg, d, tz).getTime();
				if (due > startMs && due <= endMs) days.push(d);
			}
			const r = await fireDateDays(db, t, cfg, days, now, {
				cursor: state.eval_until ? state.eval_cursor : 0,
				pages: lim.datePagesPerTick,
				page: lim.datePage
			});
			add(r.summary);
			const end = sqliteUtc(new Date(endMs));
			if (r.cursor === null) {
				await db.prepare('UPDATE trigger_poll_state SET evaluated_at = ?, eval_until = NULL, eval_cursor = 0 WHERE trigger_id = ?').bind(end, t.id).run();
			} else {
				await db.prepare('UPDATE trigger_poll_state SET eval_until = ?, eval_cursor = ? WHERE trigger_id = ?').bind(end, r.cursor, t.id).run();
			}
			await noteSuccess(db, t.id);
		} catch (e) {
			await noteFailure(db, t, now, e);
		}

	// 2. The recheck of contacts whose date was written: an occurrence due on the day of the
	// write (even when that was yesterday, before midnight) or today, whose time has passed.
	const waiting = await db
		.prepare('SELECT contact_id, queued_at FROM trigger_contact_queue WHERE trigger_id = ? ORDER BY contact_id LIMIT ?')
		.bind(t.id, lim.datePage)
		.all<{ contact_id: number; queued_at: string }>();
	if (waiting.results.length) {
		const gate = sqliteUtc(new Date(nowMs - DATE_RECHECK_MINUTES * 60_000));
		// The changed-row check is the claim: two heartbeats never both recheck.
		const took = await db
			.prepare('UPDATE trigger_poll_state SET rechecked_at = ? WHERE trigger_id = ? AND (rechecked_at IS NULL OR rechecked_at <= ?)')
			.bind(sqliteUtc(now), t.id, gate)
			.run();
		if ((took.meta.changes ?? 0) > 0) {
			const byDay = new Map<string, number[]>();
			for (const w of waiting.results) {
				const day = localDay(new Date(ms(w.queued_at)), tz);
				const list = byDay.get(day) ?? [];
				list.push(w.contact_id);
				byDay.set(day, list);
			}
			for (const [writeDay, ids] of byDay) {
				const days = [...new Set([writeDay, today])].filter((d) => {
					const due = dateFireAt(cfg, d, tz).getTime();
					return due <= nowMs && due >= sinceMs;
				});
				if (days.length)
					add(
						(
							await fireDateDays(db, t, cfg, days, now, {
								cursor: 0,
								pages: 1,
								page: lim.datePage,
								onlyIds: ids
							})
						).summary
					);
				// Let go only once handled (a failure above leaves them for the next recheck).
				await db
					.prepare('DELETE FROM trigger_contact_queue WHERE trigger_id = ? AND contact_id IN (SELECT value FROM json_each(?))')
					.bind(t.id, JSON.stringify(ids))
					.run();
			}
		}
	}
	return out;
}

export const TRIGGER_FIRES_PRUNE_KEY = 'trigger_once_fires_prune_at';

/** Delete `trigger_once_fires` / poll rows whose trigger or contact is gone (the foreign keys
 *  cascade too; this catches rows a cascade missed). Once a day (app_state stamp), bounded. */
export async function pruneTriggerFires(db: D1Database, now: Date = new Date(), limit = 2000): Promise<number> {
	const last = await db.prepare('SELECT value FROM app_state WHERE key = ?').bind(TRIGGER_FIRES_PRUNE_KEY).first<{ value: string }>();
	if (last && ms(last.value) > now.getTime() - 86_400_000) return 0;
	const r = await db
		.prepare(
			`DELETE FROM trigger_once_fires WHERE rowid IN (
			   SELECT f.rowid FROM trigger_once_fires f
			   WHERE NOT EXISTS (SELECT 1 FROM automation_triggers t WHERE t.id = f.trigger_id)
			      OR NOT EXISTS (SELECT 1 FROM contacts c WHERE c.id = f.contact_id)
			   LIMIT ?)`
		)
		.bind(limit)
		.run();
	await db.prepare('DELETE FROM trigger_poll_state WHERE NOT EXISTS (SELECT 1 FROM automation_triggers t WHERE t.id = trigger_poll_state.trigger_id)').run();
	const n = r.meta.changes ?? 0;
	// Stamped only once a pass found less than a full batch (it finished); else the next tick goes on.
	if (n < limit) {
		await db
			.prepare("INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')")
			.bind(TRIGGER_FIRES_PRUNE_KEY, sqliteUtc(now))
			.run();
	}
	return n;
}
