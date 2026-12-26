// #811: "Move time forward" for the test tools, done as AGEING: every stored time that belongs to
// some contacts (their passes, sends, mail events, visits, forms, replies, tags, scores, trigger
// fire rows, …) is made N seconds older, in one atomic batch. Relative order is kept and every
// window the engine compares against the real clock ages together: a wait's start and the click
// made five minutes into it, the restart window, the resend limit, the frequency cap, cooldowns,
// the chain window, the daily start count, the click settle queue, "opened in the last 7 days".
//
// AGE_REGISTRY lists each table, the time columns aged, the columns deliberately left alone (with
// the reason) and how a row links to a contact. AGE_EXCLUDED lists tables left out entirely. The
// test tests/automation-ageing-811.test.ts reads the schema built from the migrations and fails
// when a table with a contact / enrollment / recipient / event / email link and a time-like column
// is in neither, so a later migration can't silently break the ageing.
//
// What stays on the real calendar (docs/automation-testing.md): fixed-date waits, send windows,
// date field waits and the "Date arrives" trigger read the real date, and counters that belong to
// the whole workspace are not tied to these contacts.
import { sqliteUtc } from './businessdays';
import { snapshot } from './snapshot';

export type AgeLink =
	| { kind: 'self' } // the contacts table itself
	| { kind: 'contact'; column: string }
	| { kind: 'enrollment'; column: string }
	| { kind: 'event'; column: string }
	| { kind: 'email'; column: string }
	| { kind: 'automation'; column: string }; // only when a whole automation is aged

export type AgeEntry = {
	table: string;
	link: AgeLink;
	/** Time columns made older. */
	columns: string[];
	/** Time-like columns left alone, with why. */
	keep?: Record<string, string>;
	/** Extra assignments in the same UPDATE (e.g. mark a derived row for recompute). */
	also?: string;
};

export const AGE_REGISTRY: AgeEntry[] = [
	{ table: 'contacts', link: { kind: 'self' }, columns: ['created_at', 'archived_at'], keep: { avatar_checked_at: 'avatar cache stamp, not something the contact did' } },
	{
		table: 'automation_enrollments',
		link: { kind: 'contact', column: 'contact_id' },
		columns: ['enrolled_at', 'next_run_at', 'wait_started_at', 'wait_skip_at', 'chain_started_at', 'last_step_at', 'ended_at'],
		keep: { claimed_until: 'the heartbeat lease: a claimed contact is skipped instead' }
	},
	{ table: 'automation_enrollment_events', link: { kind: 'contact', column: 'contact_id' }, columns: ['at'] },
	{ table: 'automation_branch_hits', link: { kind: 'enrollment', column: 'enrollment_id' }, columns: ['decided_at'] },
	{ table: 'automation_step_runs', link: { kind: 'enrollment', column: 'enrollment_id' }, columns: ['ran_at'] },
	{ table: 'automation_own_changes', link: { kind: 'contact', column: 'contact_id' }, columns: ['at'] },
	{ table: 'automation_pending_triggers', link: { kind: 'contact', column: 'contact_id' }, columns: ['at'] },
	{ table: 'automation_action_calls', link: { kind: 'automation', column: 'automation_id' }, columns: ['at'] },
	{ table: 'recipients', link: { kind: 'contact', column: 'contact_id' }, columns: ['sent_at', 'send_after'] },
	{ table: 'events', link: { kind: 'contact', column: 'contact_id' }, columns: ['recorded_at', 'processed_at'] },
	{
		table: 'pending_click_events',
		link: { kind: 'event', column: 'event_id' },
		columns: ['due_at'],
		keep: {
			claimed_until: 'the heartbeat lease',
			queued_at: 'the drop-after-a-day guard reads it; in real time the heartbeat acts on the click at its due time long before'
		}
	},
	{ table: 'site_events', link: { kind: 'contact', column: 'contact_id' }, columns: ['occurred_at', 'received_at'] },
	{ table: 'form_submissions', link: { kind: 'contact', column: 'contact_id' }, columns: ['created_at', 'held_at', 'released_at'] },
	{
		table: 'subscription_confirmations',
		link: { kind: 'contact', column: 'contact_id' },
		columns: ['created_at', 'expires_at', 'confirmed_at', 'expired_at', 'cancelled_at', 'last_sent_at']
	},
	{ table: 'webhook_events', link: { kind: 'email', column: 'email' }, columns: ['created_at'] },
	{ table: 'replies', link: { kind: 'contact', column: 'contact_id' }, columns: ['received_at', 'triggers_done_at', 'forwarded_at'], keep: { processing_until: 'a processing lease' } },
	{ table: 'unsubscribes', link: { kind: 'contact', column: 'contact_id' }, columns: ['created_at', 'resubscribed_at'] },
	{ table: 'topic_optouts', link: { kind: 'contact', column: 'contact_id' }, columns: ['created_at'] },
	{ table: 'list_members', link: { kind: 'contact', column: 'contact_id' }, columns: ['added_at'] },
	{ table: 'site_visit_fires', link: { kind: 'contact', column: 'contact_id' }, columns: ['fired_at'] },
	{ table: 'engagement_trigger_fires', link: { kind: 'contact', column: 'contact_id' }, columns: ['fired_at'] },
	{ table: 'trigger_engagement_fires', link: { kind: 'contact', column: 'contact_id' }, columns: ['fired_at'] },
	{ table: 'trigger_site_fires', link: { kind: 'contact', column: 'contact_id' }, columns: ['fired_at'] },
	{ table: 'trigger_once_fires', link: { kind: 'contact', column: 'contact_id' }, columns: ['fired_at'] },
	{ table: 'trigger_segment_members', link: { kind: 'contact', column: 'contact_id' }, columns: ['seen_at'] },
	{ table: 'segment_trigger_members', link: { kind: 'contact', column: 'contact_id' }, columns: ['seen_at'] },
	{ table: 'trigger_contact_queue', link: { kind: 'contact', column: 'contact_id' }, columns: ['queued_at'] },
	{
		table: 'contact_engagement',
		link: { kind: 'contact', column: 'contact_id' },
		columns: ['first_sent_at', 'last_sent_at', 'last_open_at', 'last_click_at', 'last_reply_at', 'tier_changed_at', 'tier_override_until', 'tier_override_at', 'last_human_open_at'],
		keep: { computed_at: 'when the rollup was computed; the row is marked for recompute instead' },
		also: 'dirty = 1'
	},
	{ table: 'contact_scores', link: { kind: 'contact', column: 'contact_id' }, columns: ['changed_at', 'updated_at'], also: 'dirty = 1' },
	{ table: 'score_points', link: { kind: 'contact', column: 'contact_id' }, columns: ['earned_at', 'expires_at'] },
	{ table: 'score_change_events', link: { kind: 'contact', column: 'contact_id' }, columns: ['created_at'] },
	{ table: 'contact_ratings', link: { kind: 'contact', column: 'contact_id' }, columns: ['created_at'] },
	{
		table: 'pipeline_cards',
		link: { kind: 'contact', column: 'contact_id' },
		columns: ['entered_stage_at', 'created_at', 'updated_at'],
		keep: { expected_close_on: 'a calendar date a person typed (real calendar)', next_step_due_on: 'a calendar date a person typed (real calendar)' }
	},
	{ table: 'pipeline_history', link: { kind: 'contact', column: 'contact_id' }, columns: ['created_at'] }
];

/** Tables with a contact link and a time-like column that ageing leaves alone, and why. */
export const AGE_EXCLUDED: Record<string, string> = {
	users: 'team members, not contacts',
	account_tokens: 'team member invitations and password resets',
	mail_accounts: 'a team member’s connected mailbox',
	luma_events: 'an inbound delivery log, read by nothing that measures time',
	conversation_hidden_sends: 'an operator hid a send in Conversations; not something the contact did',
	// #854: dated by the daily tier pass and read against the record's own first day (app_state),
	// which ageing doesn't move; nothing an automation waits on reads it.
	engagement_tier_changes: 'the daily tier record, dated by the pass that wrote it, not something the contact did',
	// An optional feature's own tables, named by the feature itself (an empty list in builds
	// without it): see snapshot-feature.ts.
	...snapshot.ageingExclusions
};

/** Time-like columns: the ageing test checks every one of these. A name ending in `_at`, `_until`,
 *  `_on`, `_after`, `_date`, `_time`, or one of `at`, `ts`, `day`, `date`, `created`, `updated`, or
 *  a column whose default is a `datetime(...)` / `CURRENT_TIMESTAMP` expression. */
export function isTimeLikeColumn(name: string, defaultValue?: string | null): boolean {
	const d = String(defaultValue ?? '').toLowerCase();
	return (
		/(_at|_until|_on|_after|_date|_time)$/.test(name) ||
		['at', 'ts', 'day', 'date', 'created', 'updated'].includes(name) ||
		d.includes('datetime(') ||
		d.includes('current_timestamp')
	);
}

/** Columns that link a row to a contact (directly or through a pass, send or mail event). */
export const LINK_COLUMNS = ['contact_id', 'enrollment_id', 'recipient_id', 'event_id', 'email'];

/** Tables whose rows belong to a contact: any table that reaches one of these through a chain of
 *  foreign keys is linked too (the schema test follows them). */
export const LINK_ROOT_TABLES = ['contacts', 'automation_enrollments', 'recipients', 'events', 'replies', 'form_submissions', 'pipeline_cards'];

/** `col` made `seconds` older, keeping its exact stored form: the date and time part (`YYYY-MM-DD
 *  HH:MM:SS`, with a space or a `T`, or `HH:MM` only) is shifted, and whatever follows it (fractional
 *  seconds, `Z`, an offset such as `+02:00`) is kept as it was, so nothing is added or dropped. A
 *  date alone shifts by whole days. Unreadable values are left alone. `seconds` is a checked integer
 *  written into the SQL text (a bound number in SQL arithmetic is REAL on D1). */
export function agedSql(col: string, seconds: number): string {
	const mod = `'-${Math.floor(seconds)} seconds'`;
	const sep = `substr(${col}, 11, 1)`;
	return `CASE WHEN ${col} IS NULL THEN NULL
	  WHEN length(${col}) = 10 AND date(${col}) IS NOT NULL THEN date(${col}, ${mod})
	  WHEN length(${col}) >= 19 AND datetime(substr(${col}, 1, 19)) IS NOT NULL AND substr(${col}, 17, 1) = ':'
	    THEN replace(datetime(substr(${col}, 1, 19), ${mod}), ' ', ${sep}) || substr(${col}, 20)
	  WHEN length(${col}) >= 16 AND datetime(substr(${col}, 1, 16)) IS NOT NULL
	    THEN replace(substr(datetime(substr(${col}, 1, 16), ${mod}), 1, 16), ' ', ${sep}) || substr(${col}, 17)
	  ELSE ${col} END`;
}

/** ?1 = the contact ids (JSON), ?2 = now: the ones with no pass the heartbeat is working on. */
const ELIGIBLE = `(SELECT j.value FROM json_each(?1) j WHERE NOT EXISTS (
	SELECT 1 FROM automation_enrollments x WHERE x.contact_id = j.value AND x.status = 'active' AND x.claimed_until > ?2))`;

function linkWhere(link: AgeLink): string {
	switch (link.kind) {
		case 'self':
			return `id IN ${ELIGIBLE}`;
		case 'contact':
			return `${link.column} IN ${ELIGIBLE}`;
		case 'enrollment':
			return `${link.column} IN (SELECT id FROM automation_enrollments WHERE contact_id IN ${ELIGIBLE})`;
		case 'event':
			return `${link.column} IN (SELECT id FROM events WHERE contact_id IN ${ELIGIBLE})`;
		case 'email':
			return `lower(${link.column}) IN (SELECT lower(email) FROM contacts WHERE id IN ${ELIGIBLE})`;
		case 'automation':
			return `${link.column} = ?3`;
	}
}

export type AgeResult = { contacts: number; skipped: number; passes: number };

/**
 * Make everything that happened to `contactIds` `seconds` older, in one batch (atomic on D1). A
 * contact with a pass the heartbeat holds right now is skipped whole (counted in `skipped`).
 * `automationId` = a whole automation is aged: its webhook rate window ages too. Each active pass
 * of an aged contact gets the timeline line `note` (written after the shift, so it isn't aged),
 * and `extra` statements run at the end of the same batch (the log row).
 */
export async function ageContacts(
	db: D1Database,
	contactIds: number[],
	seconds: number,
	opts: { now: Date; note: string; automationId?: number; extra?: D1PreparedStatement[] }
): Promise<AgeResult> {
	const ids = JSON.stringify([...new Set(contactIds)]);
	const nowText = sqliteUtc(opts.now);
	const eligible = await db
		.prepare(`SELECT COUNT(*) AS n FROM ${ELIGIBLE} e`)
		.bind(ids, nowText)
		.first<{ n: number }>();
	const passes = await db
		.prepare(`SELECT COUNT(*) AS n FROM automation_enrollments WHERE status = 'active' AND contact_id IN ${ELIGIBLE}`)
		.bind(ids, nowText)
		.first<{ n: number }>();
	const stmts: D1PreparedStatement[] = [];
	for (const entry of AGE_REGISTRY) {
		if (entry.link.kind === 'automation' && opts.automationId === undefined) continue;
		const sets = entry.columns.map((c) => `${c} = ${agedSql(c, seconds)}`);
		if (entry.also) sets.push(entry.also);
		stmts.push(db.prepare(`UPDATE ${entry.table} SET ${sets.join(', ')} WHERE ${linkWhere(entry.link)}`).bind(...(entry.link.kind === 'automation' ? [ids, nowText, opts.automationId] : [ids, nowText])));
	}
	stmts.push(
		db
			.prepare(
				`INSERT INTO automation_enrollment_events (enrollment_id, automation_id, contact_id, step_id, kind, detail, at)
				 SELECT id, automation_id, contact_id, current_step_id, 'note', ?3, ?2 FROM automation_enrollments
				 WHERE status = 'active' AND contact_id IN ${ELIGIBLE}`
			)
			.bind(ids, nowText, opts.note.slice(0, 300))
	);
	stmts.push(...(opts.extra ?? []));
	await db.batch(stmts);
	const total = JSON.parse(ids).length as number;
	return { contacts: eligible?.n ?? 0, skipped: total - (eligible?.n ?? 0), passes: passes?.n ?? 0 };
}
