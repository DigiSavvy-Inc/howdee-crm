// #811: `GET /api/v1/contacts/:id/automations?timeline=1` (read_write keys): what a scripted
// tester asserts on, shaped so it never shows more than a key sees elsewhere:
//   - a webhook step is only "Send a webhook" (never its host);
//   - a notify step names team members, never an outside address, and its lines never list who
//     was emailed;
//   - error text is the app's own short reasons only: a provider's answer becomes "the provider
//     refused it", anything else unknown "an internal error" (the detail stays in the app's UI);
//   - bounded: the 20 most recent passes (`before` = an enrollment id cursor, `passes_more`), at
//     most 200 timeline lines per pass (the most recent, oldest first, `events_more`).
import { stepTitles, timelineDetail } from './automation-flow';
import { FREQUENCY_CAP_PREFIX, parseWait, timelineText, waitLaneLabels } from '$lib/automation-flow';
import { ACTION_RATE_HOLDS, NOTIFY_NO_ONE, parseNotify } from '$lib/automation-actions';
import { BRANCH_NOT_CONFIGURED, TOPIC_OPTED_OUT } from '$lib/automation-action-labels';
import { isFinishSetupMessage } from '$lib/finish-setup';
import { EMAIL_OUTCOME_TEXTS } from './email-outcome';
import { EDIT_MARKER_FAILED, EDIT_MARKER_HOLD } from '$lib/edit-marker';

export const PASSES_LIMIT = 20;
export const EVENTS_LIMIT = 200;
export const PROVIDER_REFUSED = 'the provider refused it';
export const INTERNAL_ERROR = 'an internal error';

type StepInfo = { id: number; type: string; action_kind: string | null; action_config: string | null; wait_config: string | null };

/** The app's own short reasons, shown as they are. */
function ownReason(text: string): boolean {
	return (
		text.startsWith(FREQUENCY_CAP_PREFIX) ||
		isFinishSetupMessage(text) ||
		ACTION_RATE_HOLDS.includes(text) ||
		EMAIL_OUTCOME_TEXTS.includes(text) || // #887: never "the provider refused it"
		text === EDIT_MARKER_HOLD ||
		text === EDIT_MARKER_FAILED ||
		text === TOPIC_OPTED_OUT ||
		text === BRANCH_NOT_CONFIGURED ||
		text === 'archived' ||
		text === 'unsubscribed' ||
		text === 'contact deleted' ||
		text === 'attempts exhausted' ||
		text.startsWith('No sender configured') ||
		text.startsWith('No sending provider configured') ||
		text.startsWith('webhook failed: ') ||
		text.startsWith(NOTIFY_NO_ONE)
	);
}

/** Error text as the API may show it. `step` = the step it happened at (an email or notify step's
 *  unknown text came from the provider). */
export function safeError(text: string | null | undefined, step?: StepInfo | null): string | null {
	if (!text) return null;
	if (ownReason(text)) return text;
	if (step && (step.type === 'email' || (step.type === 'action' && step.action_kind === 'notify'))) return PROVIDER_REFUSED;
	return INTERNAL_ERROR;
}

/** A timeline line's detail, made safe for the step it belongs to. */
function safeDetail(kind: string, detail: string | null, step: StepInfo | null): string | null {
	if (detail === null) return null;
	if (kind === 'failed' || kind === 'held') return safeError(detail, step);
	// #833: a start trigger's line shows its link as the shared cleaner does.
	if (kind.startsWith('trigger:')) return timelineDetail(kind, detail);
	if (step?.type === 'action' && step.action_kind === 'notify') return safeNotifyLabel(detail);
	return detail;
}

/** A notify step's decision label without addresses. */
function safeNotifyLabel(label: string): string {
	if (label.startsWith('notify failed')) return `notify failed: ${PROVIDER_REFUSED}`;
	if (label.startsWith(NOTIFY_NO_ONE)) return label;
	if (label.startsWith('skipped')) return label;
	const held = /· (\d+) held for testing/.exec(label);
	return `notified the team${held ? ` · ${held[1]} held for testing (outside the test allowlist)` : ''}`;
}

/** A step's title for the API: webhook and notify steps say only what is safe. */
async function apiStepTitles(db: D1Database, steps: Map<number, StepInfo>): Promise<Map<number, string>> {
	const titles = await stepTitles(db, [...steps.keys()]);
	const notifyIds = [...steps.values()].filter((s) => s.type === 'action' && s.action_kind === 'notify');
	let names = new Map<number, string>();
	if (notifyIds.length) {
		const ids = [...new Set(notifyIds.flatMap((s) => parseNotify(s.action_config)?.user_ids ?? []))];
		if (ids.length) {
			const rows = await db
				.prepare(`SELECT id, COALESCE(NULLIF(TRIM(name), ''), github_login, 'a team member') AS n FROM users WHERE id IN (SELECT value FROM json_each(?))`)
				.bind(JSON.stringify(ids))
				.all<{ id: number; n: string }>();
			names = new Map(rows.results.map((r) => [r.id, r.n]));
		}
	}
	for (const s of steps.values()) {
		if (s.type !== 'action') continue;
		if (s.action_kind === 'webhook') titles.set(s.id, 'Send a webhook');
		else if (s.action_kind === 'notify') {
			const who = (parseNotify(s.action_config)?.user_ids ?? []).map((id) => names.get(id)).filter(Boolean) as string[];
			titles.set(s.id, who.length ? `Notify ${who.join(', ')}` : 'Notify the team');
		}
	}
	return titles;
}

type PassRow = {
	enrollment_id: number;
	automation_id: number;
	automation_name: string;
	status: string;
	current_step_id: number | null;
	next_run_at: string | null;
	enrolled_at: string;
	last_step_at: string | null;
	ended_at: string | null;
	end_reason: string | null;
	last_error: string | null;
	chain_hops: number | null;
	started_by: string | null;
};

function holdReason(status: string, lastError: string | null): string | null {
	if (status !== 'active' || !lastError) return null;
	if (lastError.startsWith(FREQUENCY_CAP_PREFIX) || isFinishSetupMessage(lastError) || ACTION_RATE_HOLDS.includes(lastError) || lastError === EDIT_MARKER_HOLD) return lastError;
	return null;
}

export async function passesWithTimeline(db: D1Database, contactId: number, before: number | null) {
	const rows = (
		await db
			.prepare(
				`SELECT e.id AS enrollment_id, e.automation_id, a.name AS automation_name, e.status, e.current_step_id, e.next_run_at,
				        e.enrolled_at, e.last_step_at, e.ended_at, e.completed_reason AS end_reason, e.last_error, e.chain_hops, e.started_by
				 FROM automation_enrollments e JOIN automations a ON a.id = e.automation_id
				 WHERE e.contact_id = ? ${before ? 'AND e.id < ?' : ''}
				 ORDER BY e.id DESC LIMIT ${PASSES_LIMIT + 1}`
			)
			.bind(...(before ? [contactId, before] : [contactId]))
			.all<PassRow>()
	).results;
	const more = rows.length > PASSES_LIMIT;
	const all = more
		? ((await db
				.prepare(`SELECT COUNT(*) AS n FROM automation_enrollments WHERE contact_id = ? ${before ? 'AND id < ?' : ''}`)
				.bind(...(before ? [contactId, before] : [contactId]))
				.first<{ n: number }>())?.n ?? 0)
		: 0;
	const passes = rows.slice(0, PASSES_LIMIT);
	const ids = passes.map((p) => p.enrollment_id);
	const json = JSON.stringify(ids);
	const [events, counts, hits] = ids.length
		? await db.batch<Record<string, unknown>>([
				db
					.prepare(
						`SELECT enrollment_id, step_id, kind, detail, at FROM (
						   SELECT enrollment_id, step_id, kind, detail, at, id,
						          ROW_NUMBER() OVER (PARTITION BY enrollment_id ORDER BY id DESC) AS rn
						   FROM automation_enrollment_events WHERE enrollment_id IN (SELECT value FROM json_each(?)))
						 WHERE rn <= ${EVENTS_LIMIT} ORDER BY id`
					)
					.bind(json),
				db.prepare(`SELECT enrollment_id, COUNT(*) AS n FROM automation_enrollment_events WHERE enrollment_id IN (SELECT value FROM json_each(?)) GROUP BY enrollment_id`).bind(json),
				db
					.prepare(`SELECT enrollment_id, step_id, label, decided_at FROM automation_branch_hits WHERE enrollment_id IN (SELECT value FROM json_each(?)) ORDER BY decided_at, step_id`)
					.bind(json)
			])
		: [{ results: [] }, { results: [] }, { results: [] }];
	type Ev = { enrollment_id: number; step_id: number | null; kind: string; detail: string | null; at: string };
	type Hit = { enrollment_id: number; step_id: number; label: string; decided_at: string };
	const evs = events.results as Ev[];
	const hs = hits.results as Hit[];
	const total = new Map((counts.results as { enrollment_id: number; n: number }[]).map((r) => [r.enrollment_id, r.n]));
	const stepIds = [...new Set([...passes.map((p) => p.current_step_id ?? 0), ...hs.map((h) => h.step_id), ...evs.map((t) => t.step_id ?? 0)].filter((n) => n > 0))];
	const steps = new Map<number, StepInfo>();
	if (stepIds.length) {
		const r = await db
			.prepare('SELECT id, type, action_kind, action_config, wait_config FROM automation_steps WHERE id IN (SELECT value FROM json_each(?))')
			.bind(JSON.stringify(stepIds))
			.all<StepInfo>();
		for (const s of r.results) steps.set(s.id, s);
	}
	const titles = await apiStepTitles(db, steps);
	const laneText = (h: Hit): string => {
		const s = steps.get(h.step_id);
		if (s?.type === 'wait' && (h.label === 'yes' || h.label === 'no')) return waitLaneLabels(parseWait(s.wait_config))[h.label];
		if (s?.type === 'action' && s.action_kind === 'notify') return safeNotifyLabel(h.label);
		return h.label;
	};
	const data = passes.map((p) => {
		const mine = evs.filter((t) => t.enrollment_id === p.enrollment_id);
		const current = p.current_step_id ? (steps.get(p.current_step_id) ?? null) : null;
		return {
			enrollment_id: p.enrollment_id,
			automation_id: p.automation_id,
			automation_name: p.automation_name,
			status: p.status,
			current_step_id: p.current_step_id,
			next_run_at: p.next_run_at,
			enrolled_at: p.enrolled_at,
			last_step_at: p.last_step_at,
			ended_at: p.ended_at,
			end_reason: p.end_reason,
			current_step: p.current_step_id ? (titles.get(p.current_step_id) ?? null) : null,
			last_error: safeError(p.last_error, current),
			hold_reason: holdReason(p.status, p.last_error),
			hop_count: p.chain_hops ?? 0,
			started_by: p.started_by ?? null,
			lanes: hs
				.filter((h) => h.enrollment_id === p.enrollment_id)
				.map((h) => ({ step_id: h.step_id, step: titles.get(h.step_id) ?? null, lane: laneText(h), label: steps.get(h.step_id)?.action_kind === 'notify' ? laneText(h) : h.label, at: h.decided_at })),
			timeline: mine.map((t) => {
				const step = t.step_id ? (steps.get(t.step_id) ?? null) : null;
				const safe = { kind: t.kind, detail: safeDetail(t.kind, t.detail, step) };
				return { at: t.at, kind: t.kind, step_id: t.step_id, text: timelineText(safe, t.step_id ? (titles.get(t.step_id) ?? null) : null) };
			}),
			events_more: Math.max(0, (total.get(p.enrollment_id) ?? 0) - mine.length)
		};
	});
	return { data, passes_more: more ? Math.max(1, all - PASSES_LIMIT) : 0, before: more ? passes[passes.length - 1].enrollment_id : null };
}
