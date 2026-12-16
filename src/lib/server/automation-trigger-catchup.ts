// #805: the deploy-gap catch-up. Migration 0144 moves every automation's one trigger (and its
// per-automation state) to the per-trigger tables. Between the migration being applied and the
// new Worker going live, the old Worker still writes the old shape: `automations.trigger_*` on
// a new automation, and rows in `site_visit_fires`, `engagement_trigger_fires` and
// `segment_trigger_state` / `segment_trigger_members`. The tick runs this on every heartbeat for
// the first CATCHUP_WINDOW_MS after the new code first ran (stamped in app_state), then marks it
// done and never runs it again. Nobody runs SQL by hand against production.
//
// Every statement is idempotent and only adds: a trigger row only for an automation with no
// trigger row at all, state rows with INSERT OR IGNORE (an existing, newer row always wins), and
// only onto an automation's single trigger of the matching kind (never a guess between two).
// No engine, send or enroll imports.

export const CATCHUP_KEY = 'automation_triggers_catchup_805';
export const CATCHUP_WINDOW_MS = 15 * 60_000;

export type CatchupSummary = { ran: boolean; done: boolean; triggers: number; siteFires: number; engagementFires: number; segmentStates: number; segmentMembers: number };

const COLS =
	'trigger_metric, trigger_direction, trigger_threshold, trigger_site_id, trigger_path_op, trigger_path, trigger_cooldown_hours, trigger_stage_id, trigger_config';

/** The SQL, in order: the statements the backfill in 0144 ran, limited to what is missing. */
function catchupStatements(db: D1Database): D1PreparedStatement[] {
	const oneOf = (types: string) =>
		`(SELECT COUNT(*) FROM automation_triggers t2 WHERE t2.automation_id = t.automation_id AND t2.trigger_type IN (${types})) = 1`;
	return [
		// (a) An automation the old Worker created or changed with no trigger row yet (one that has
		// any row is never touched). A list that no longer exists is copied as NULL.
		db.prepare(
			`INSERT INTO automation_triggers (automation_id, position, trigger_type, trigger_list_id, ${COLS})
			 SELECT a.id, 0, a.trigger_type, (SELECT l.id FROM lists l WHERE l.id = a.trigger_list_id), ${COLS.split(', ').map((c) => `a.${c}`).join(', ')}
			 FROM automations a
			 WHERE a.trigger_type IS NOT NULL AND a.trigger_type != 'manual'
			   AND NOT EXISTS (SELECT 1 FROM automation_triggers x WHERE x.automation_id = a.id)`
		),
		// (b) Site cooldowns (site_visit and site_activity shared the old table).
		db.prepare(
			`INSERT OR IGNORE INTO trigger_site_fires (trigger_id, contact_id, fired_at)
			 SELECT t.id, f.contact_id, f.fired_at FROM site_visit_fires f
			 JOIN contacts c ON c.id = f.contact_id
			 JOIN automation_triggers t ON t.automation_id = f.automation_id AND t.trigger_type IN ('site_visit', 'site_activity')
			 WHERE ${oneOf("'site_visit', 'site_activity'")}`
		),
		// (b) Once-per-email records, onto the one trigger of that kind.
		db.prepare(
			`INSERT OR IGNORE INTO trigger_engagement_fires (trigger_id, contact_id, campaign_id, kind, fired_at)
			 SELECT t.id, f.contact_id, f.campaign_id, f.kind, f.fired_at FROM engagement_trigger_fires f
			 JOIN contacts c ON c.id = f.contact_id
			 JOIN automation_triggers t ON t.automation_id = f.automation_id AND t.trigger_type = f.kind
			 WHERE (SELECT COUNT(*) FROM automation_triggers t2 WHERE t2.automation_id = t.automation_id AND t2.trigger_type = f.kind) = 1`
		),
		// (c) A segment baseline the old Worker took, onto the one list_added trigger on that list.
		db.prepare(
			`INSERT OR IGNORE INTO trigger_segment_state (trigger_id, list_id, baselined_at)
			 SELECT t.id, s.list_id, s.baselined_at FROM segment_trigger_state s
			 JOIN automation_triggers t ON t.automation_id = s.automation_id AND t.trigger_type = 'list_added' AND t.trigger_list_id = s.list_id
			 WHERE (SELECT COUNT(*) FROM automation_triggers t2
			        WHERE t2.automation_id = t.automation_id AND t2.trigger_type = 'list_added' AND t2.trigger_list_id = s.list_id) = 1`
		),
		// (c) …and the members it had seen, for a trigger whose baseline is on that same list.
		db.prepare(
			`INSERT OR IGNORE INTO trigger_segment_members (trigger_id, contact_id, seen_at)
			 SELECT st.trigger_id, m.contact_id, m.seen_at FROM segment_trigger_members m
			 JOIN contacts c ON c.id = m.contact_id
			 JOIN segment_trigger_state os ON os.automation_id = m.automation_id
			 JOIN automation_triggers t ON t.automation_id = m.automation_id AND t.trigger_type = 'list_added' AND t.trigger_list_id = os.list_id
			 JOIN trigger_segment_state st ON st.trigger_id = t.id AND st.list_id = os.list_id
			 WHERE (SELECT COUNT(*) FROM automation_triggers t2
			        WHERE t2.automation_id = t.automation_id AND t2.trigger_type = 'list_added' AND t2.trigger_list_id = os.list_id) = 1`
		)
	];
}

/** Heartbeat: the catch-up while its window is open (first call stamps the start). Best-effort
 *  callers catch; a failed run leaves the window as it was and the next tick tries again. */
export async function runTriggerCatchup(db: D1Database, now: Date = new Date()): Promise<CatchupSummary> {
	const none: CatchupSummary = { ran: false, done: false, triggers: 0, siteFires: 0, engagementFires: 0, segmentStates: 0, segmentMembers: 0 };
	const row = await db.prepare('SELECT value FROM app_state WHERE key = ?').bind(CATCHUP_KEY).first<{ value: string }>();
	let state: { first_seen?: string; done?: boolean } = {};
	try {
		state = row?.value ? JSON.parse(row.value) : {};
	} catch {
		state = {};
	}
	if (state.done) return { ...none, done: true };
	const first = state.first_seen ? Date.parse(state.first_seen) : NaN;
	if (!Number.isFinite(first)) {
		await db
			.prepare('INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
			.bind(CATCHUP_KEY, JSON.stringify({ first_seen: now.toISOString() }))
			.run();
	} else if (now.getTime() - first > CATCHUP_WINDOW_MS) {
		await db.prepare('UPDATE app_state SET value = ? WHERE key = ?').bind(JSON.stringify({ first_seen: state.first_seen, done: true }), CATCHUP_KEY).run();
		return { ...none, done: true };
	}
	const res = await db.batch(catchupStatements(db));
	const n = (i: number) => res[i].meta.changes ?? 0;
	return { ran: true, done: false, triggers: n(0), siteFires: n(1), engagementFires: n(2), segmentStates: n(3), segmentMembers: n(4) };
}
