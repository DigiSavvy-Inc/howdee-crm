// #395: enroll a whole list / segment into an automation from the builder's Enroll modal.
// Refused unless the automation is active (403). The modal asks for a preview first
// (`listEnrollPreview`) and the action needs `confirm=1`. One request enrolls at most
// ENROLL_REQUEST_CAP contacts (in enroll()'s batches of 90); the rest are queued in
// app_state `automation_enroll_queue` and drained by the heartbeat tick, ENROLL_REQUEST_CAP
// per tick, by ascending contact id (`after_id` cursor). A queued job re-resolves the
// list's members each tick and is dropped once the automation is no longer active.

import { reentersAfterFinish } from '$lib/automation-reentry';
import { enroll } from './automations';
import { memberIds } from './segments';
import { optedOutIds } from './topics';
import { contactsMatchingRules } from './condition-eval';
import { lastPassId, passesSince } from './start-safe';
import { parseGateRules, UNREADABLE_RULE } from '$lib/condition-rules';
import { ENROLL_GROUP_BROKEN_MESSAGE, loadRuleHealth, type RuleHealth } from './rule-health';

export const ENROLL_REQUEST_CAP = 2000;
const QUEUE_KEY = 'automation_enroll_queue';
const IN_CHUNK = 500;

type ListRow = { id: number; name: string; kind: string; rules: string | null };
type QueueJob = { automation_id: number; list_id: number; after_id: number; ignore_entry?: boolean };

export type EnrollProblem = { ok: false; status: 400 | 403 | 404; error: string };

async function readyAutomation(
	db: D1Database,
	automationId: number
): Promise<{ ok: true; name: string; reentry: string } | EnrollProblem> {
	const a = await db
		.prepare('SELECT name, status, reentry FROM automations WHERE id = ?')
		.bind(automationId)
		.first<{ name: string; status: string; reentry: string }>();
	if (!a) return { ok: false, status: 404, error: 'Automation not found.' };
	if (a.status !== 'active') {
		return { ok: false, status: 403, error: `“${a.name}” is ${a.status}. Activate it before enrolling contacts.` };
	}
	const steps = await db
		.prepare('SELECT COUNT(*) AS n FROM automation_steps WHERE automation_id = ?')
		.bind(automationId)
		.first<{ n: number }>();
	if (!steps?.n) return { ok: false, status: 400, error: 'Add at least one step before enrolling contacts.' };
	return { ok: true, name: a.name, reentry: a.reentry };
}

async function loadList(db: D1Database, listId: number): Promise<ListRow | null> {
	if (!listId) return null;
	return db.prepare('SELECT id, name, kind, rules FROM lists WHERE id = ?').bind(listId).first<ListRow>();
}

/** #870: a segment that is broken (#836, #864, #867) is refused here, the check that holds a
 *  campaign to it. Its members are what its rules match, and a broken rule can't say who they are. */
function ruleSegment(list: ListRow): boolean {
	return list.kind === 'segment' && !!list.rules;
}

async function brokenList(db: D1Database, list: ListRow): Promise<boolean> {
	if (!ruleSegment(list)) return false;
	return (await loadRuleHealth(db)).brokenGroup(list.id);
}

const BROKEN_LIST: EnrollProblem = { ok: false, status: 400, error: ENROLL_GROUP_BROKEN_MESSAGE };

/** Subscribed, non-archived members, ascending id (the queue cursor needs a stable order). #884:
 *  without the ones who opted out of the list itself (a topic). */
async function eligibleIds(db: D1Database, list: ListRow): Promise<number[]> {
	const ids = await memberIds(db, list, true);
	const out = await optedOutIds(db, ids, list.id);
	return ids.filter((id) => Number.isInteger(id) && !out.has(id)).sort((a, b) => a - b);
}

export type EnrollPreview = {
	ok: true;
	list_id: number;
	list_name: string;
	/** Members of the list / segment (any status). */
	members: number;
	/** Subscribed, not archived — the ones enroll() may take. */
	eligible: number;
	/** Eligible but blocked by the re-entry policy (a prior pass for 'once', an active one for 'multiple'). */
	already: number;
	/** #412: eligible, not already in, but not matching the entry conditions (0 = none set).
	 *  Ticking "ignore entry conditions" adds them back. */
	entry_blocked: number;
	/** eligible − already − entry_blocked: what a confirmed enroll would add. */
	will_enroll: number;
	/** How many of those go in this request; the rest are queued for the heartbeat. */
	now: number;
	queued: number;
};

/** The count the Enroll modal shows before asking for confirmation. */
export async function listEnrollPreview(db: D1Database, automationId: number, listId: number): Promise<EnrollPreview | EnrollProblem> {
	const a = await readyAutomation(db, automationId);
	if (!a.ok) return a;
	const list = await loadList(db, listId);
	if (!list) return { ok: false, status: 400, error: 'Choose a list or segment to enroll.' };
	if (await brokenList(db, list)) return BROKEN_LIST;
	const members = (await memberIds(db, list)).length;
	const ids = await eligibleIds(db, list);
	const blocked = new Set<number>();
	const activeOnly = reentersAfterFinish(a.reentry) ? "AND status = 'active'" : '';
	for (let i = 0; i < ids.length; i += IN_CHUNK) {
		const rows = await db
			.prepare(
				`SELECT DISTINCT contact_id FROM automation_enrollments
				 WHERE automation_id = ? ${activeOnly} AND contact_id IN (SELECT value FROM json_each(?))`
			)
			.bind(automationId, JSON.stringify(ids.slice(i, i + IN_CHUNK)))
			.all<{ contact_id: number }>();
		for (const r of rows.results) blocked.add(r.contact_id);
	}
	const already = blocked.size;
	// #412: of the rest, the ones the entry conditions would turn away.
	const entryBlocked = await entryBlockedCount(db, automationId, ids.filter((id) => !blocked.has(id)));
	const willEnroll = Math.max(0, ids.length - already - entryBlocked);
	return {
		ok: true,
		list_id: list.id,
		list_name: list.name,
		members,
		eligible: ids.length,
		already,
		entry_blocked: entryBlocked,
		will_enroll: willEnroll,
		now: Math.min(ids.length, ENROLL_REQUEST_CAP),
		queued: Math.max(0, ids.length - ENROLL_REQUEST_CAP)
	};
}

/** #412: how many of these contacts the automation's entry conditions turn away (0 when it
 *  has none). */
export async function entryBlockedCount(db: D1Database, automationId: number, contactIds: number[]): Promise<number> {
	if (contactIds.length === 0) return 0;
	const row = await db.prepare('SELECT entry_rules FROM automations WHERE id = ?').bind(automationId).first<{ entry_rules: string | null }>();
	const set = parseGateRules(row?.entry_rules, { keepUnreadable: true }); // #867: as enroll() reads them
	if (!set) return 0;
	// #870: an entry that is not a condition makes enroll() take nobody (it pauses the automation).
	if (set.rules.some((r) => r.field === UNREADABLE_RULE)) return contactIds.length;
	return contactIds.length - (await contactsMatchingRules(db, set, contactIds)).length;
}

export type ListEnrollResult = { ok: true; enrolled: number; skipped: number; queued: number };

/** Enroll a list / segment's eligible members: the first ENROLL_REQUEST_CAP now, the rest queued.
 *  #412: `ignoreEntryRules` = the operator ticked "ignore entry conditions" (kept for the queue). */
export async function enrollFromList(
	db: D1Database,
	automationId: number,
	listId: number,
	// #805: `activation` = the "enroll the people already in it" offer when the automation is
	// turned on; otherwise a bulk enroll. The queued rest is recorded as a queued enroll.
	opts: { ignoreEntryRules?: boolean; activation?: boolean } = {}
): Promise<ListEnrollResult | EnrollProblem> {
	const a = await readyAutomation(db, automationId);
	if (!a.ok) return a;
	const list = await loadList(db, listId);
	if (!list) return { ok: false, status: 400, error: 'Choose a list or segment to enroll.' };
	if (await brokenList(db, list)) return BROKEN_LIST;
	const ids = await eligibleIds(db, list);
	const batch = ids.slice(0, ENROLL_REQUEST_CAP);
	const { enrolled, skipped } = await enroll(db, automationId, batch, {
		ignoreEntryRules: opts.ignoreEntryRules,
		source: opts.activation ? { kind: 'activation', listId: list.id } : { kind: 'bulk' }
	});
	const queued = ids.length - batch.length;
	if (queued > 0) {
		const job: QueueJob = { automation_id: automationId, list_id: list.id, after_id: batch[batch.length - 1] };
		if (opts.ignoreEntryRules) job.ignore_entry = true;
		// #887: written against the queue as it is now (compare-and-set), so a drain running at the
		// same moment never overwrites this job, and this never overwrites the drain's progress.
		await updateQueue(db, (jobs) => [...jobs.filter((j) => !sameJob(j, job)), job]);
	}
	return { ok: true, enrolled, skipped, queued };
}

/** The same queued enroll (one per automation and list). */
function sameJob(a: QueueJob, b: QueueJob): boolean {
	return a.automation_id === b.automation_id && a.list_id === b.list_id;
}

/** The job exactly as it was read (same cursor and options). */
function sameState(a: QueueJob, b: QueueJob): boolean {
	return sameJob(a, b) && a.after_id === b.after_id && (a.ignore_entry === true) === (b.ignore_entry === true);
}

export type EnrollQueueSummary = { jobs: number; enrolled: number; skipped: number; remaining: number };

/** Heartbeat: drain queued list enrollments, at most ENROLL_REQUEST_CAP contacts per tick. */
export async function processEnrollQueue(db: D1Database): Promise<EnrollQueueSummary> {
	const jobs = await readQueue(db);
	const summary: EnrollQueueSummary = { jobs: jobs.length, enrolled: 0, skipped: 0, remaining: 0 };
	if (jobs.length === 0) return summary;
	let budget = ENROLL_REQUEST_CAP;
	let kept = 0;
	// #887: what this drain did to each job it read (dropped, or its new cursor). Written back by
	// compare-and-set against the queue as it is then: a job added or replaced meanwhile (another
	// enroll, another tick) is kept exactly as it is.
	const done = new Map<QueueJob, number | null>();
	// #870: one rule-health snapshot per pass, loaded the first time a job needs it. `null` = the
	// load failed: rule-segment jobs are kept as they are for the next tick (nobody enrolled from
	// them), every other job runs as before, so a failed load never stalls the queue.
	let health: RuleHealth | null | undefined;
	for (const job of jobs) {
		if (budget <= 0) {
			kept++;
			continue;
		}
		// #886: a read that fails keeps this job as it is; the others run.
		const read = await (async () => {
			const a = await readyAutomation(db, job.automation_id);
			return { a, list: a.ok ? await loadList(db, job.list_id) : null };
		})().catch((e: unknown) => {
			console.error(`enroll queue: automation ${job.automation_id} could not be read`, e);
			return null;
		});
		if (!read) {
			kept++;
			continue;
		}
		const { a, list } = read;
		if (!a.ok || !list) {
			done.set(job, null); // paused / deleted automation or list — drop the job
			continue;
		}
		if (ruleSegment(list)) {
			if (health === undefined) {
				try {
					health = await loadRuleHealth(db);
				} catch (e) {
					console.error('enroll queue: rule health failed', e);
					health = null;
				}
			}
			if (health === null) {
				kept++;
				continue;
			}
			if (health.brokenGroup(list.id)) {
				done.set(job, null); // #870: a broken segment — drop the job, enroll nobody
				continue;
			}
		}
		const eligible = await eligibleIds(db, list).catch((e: unknown) => {
			console.error(`enroll queue: the group of automation ${job.automation_id} could not be read`, e);
			return null;
		});
		if (!eligible) {
			kept++;
			continue;
		}
		const ids = eligible.filter((id) => id > job.after_id);
		const batch = ids.slice(0, budget);
		if (batch.length) {
			// #886: one failing job never stops the others: it stays queued for the next tick, from after
			// the last contact it did start.
			let before: number | null = null;
			let r: Awaited<ReturnType<typeof enroll>>;
			try {
				before = await lastPassId(db);
				r = await enroll(db, job.automation_id, batch, { ignoreEntryRules: job.ignore_entry === true, source: { kind: 'job' } });
			} catch (e) {
				console.error(`enroll queue: automation ${job.automation_id} failed`, e);
				const made = before === null ? [] : await passesSince(db, before, job.automation_id, batch).catch(() => []);
				kept++;
				done.set(job, Math.max(job.after_id, ...made.map((m) => m.contact_id)));
				continue;
			}
			summary.enrolled += r.enrolled;
			summary.skipped += r.skipped;
			budget -= batch.length;
		}
		if (ids.length > batch.length) {
			kept++;
			done.set(job, batch[batch.length - 1] ?? job.after_id);
		} else done.set(job, null);
	}
	summary.remaining = kept;
	// Only the jobs this drain worked on change. A job that is no longer as it was read (another
	// enroll replaced it, another tick moved it on) and any job added meanwhile stay as they are.
	await updateQueue(db, (current) =>
		current.flatMap((j) => {
			const read = [...done.keys()].find((o) => sameState(o, j));
			if (!read) return [j];
			const after = done.get(read);
			return after === null || after === undefined ? [] : [{ ...j, after_id: after }];
		})
	);
	return summary;
}

function parseQueue(raw: string | null | undefined): QueueJob[] {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed)
			? parsed.filter((j) => j && Number.isInteger(j.automation_id) && Number.isInteger(j.list_id) && Number.isInteger(j.after_id))
			: [];
	} catch {
		return [];
	}
}

async function readRaw(db: D1Database): Promise<string | null> {
	const row = await db.prepare('SELECT value FROM app_state WHERE key = ?').bind(QUEUE_KEY).first<{ value: string }>();
	return row?.value ?? null;
}

async function readQueue(db: D1Database): Promise<QueueJob[]> {
	return parseQueue(await readRaw(db));
}

/**
 * #887: change the queue by compare-and-set: read it, apply `change`, and write only while it is
 * still exactly what was read; otherwise read it again and apply `change` to that (a few tries).
 * So two writers (an enroll adding a job, a drain moving one on, two ticks at once) never lose
 * each other's jobs.
 */
async function updateQueue(db: D1Database, change: (jobs: QueueJob[]) => QueueJob[]): Promise<void> {
	for (let attempt = 0; attempt < 5; attempt++) {
		const raw = await readRaw(db);
		const next = change(parseQueue(raw));
		let res: D1Result;
		if (next.length === 0) {
			if (raw === null) return;
			res = await db.prepare('DELETE FROM app_state WHERE key = ? AND value = ?').bind(QUEUE_KEY, raw).run();
		} else if (raw === null) {
			res = await db
				.prepare(`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO NOTHING`)
				.bind(QUEUE_KEY, JSON.stringify(next))
				.run();
		} else {
			res = await db
				.prepare(`UPDATE app_state SET value = ?, updated_at = datetime('now') WHERE key = ? AND value = ?`)
				.bind(JSON.stringify(next), QUEUE_KEY, raw)
				.run();
		}
		if (res.meta?.changes) return;
	}
	throw new Error('The queue of bulk enrolls is busy. Try again.');
}
