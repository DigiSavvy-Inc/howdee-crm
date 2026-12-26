// Automation engine: enroll contacts into a drip flow, and `tick()` to walk each
// enrollment through its steps over time. See epic #1 / issue #4.
//
// The send is NOT transactional with D1, so two mechanisms make a step exactly-once:
//   1. Claim-before-send: a conditional UPDATE leases the enrollment (pushes
//      next_run_at into the future) keyed on (id, current_step). Only the winner
//      proceeds to call Postmark; a concurrent tick that loses the claim skips.
//   2. Recipient-row guard: a successfully-sent step leaves an `accepted` recipients
//      row for (step_campaign, contact). If a tick crashes after the send but before
//      advancing, the lease expires, the row re-arms as due, and the guard recognizes
//      the step already sent — so it advances without re-sending.
//
// Reuse: one `campaigns` row per step (lazily created) so the existing campaign stats,
// webhook MessageID attribution, and contact history all work for free.
//
// Assumptions (v1):
//   - Concurrent ticks. Since #729 an install may run two clocks (the app's own Cron
//     Trigger and the heartbeat Worker), so two ticks can start in the same minute. The
//     claim (1) is what keeps them apart: only one wins each (enrollment, step). The
//     recipient-row guard (2) is read-before-write, so it is not a hard exactly-once
//     boundary on its own; it only matters after a lease expires (1h, far past a tick's
//     run time). If that window ever matters, add a UNIQUE(campaign_id, contact_id,
//     enrollment_id, enrollment_visit) on recipients and claim-by-insert before the send.
//   - The pointer is a step ID (#74): `current_step_id` survives add/move/reorder, so
//     the builder no longer locks structural edits while enrollments are active. "Next"
//     is still resolved by position order at advance time; deleting a step re-points its
//     in-flight enrollments (handled in the builder's deleteStep action).

import { renderBody, storedBlocks } from './compose-body';
import { getSignature } from './email-signature';
import type { EmailSignature } from '$lib/signature';
import { sendCampaignEmail, type SendableRecipient } from './send';
import {
	claimedProvider,
	claimEmailVisit,
	emailClaimDone,
	emailClaimRelease,
	emailClaimStopped,
	neverCalledOut,
	outcomeUnknown
} from './automation-send-claim';
import { EMAIL_MAYBE_SENT, EMAIL_MAYBE_SENT_MOVED, EMAIL_NOT_STARTED, EMAIL_SEND_UNFINISHED } from './email-outcome';
import { countQueries, PASS_QUERY_RESERVE, POLL_QUERY_RESERVE, TICK_QUERY_BUDGET } from './query-budget';
import { postmarkProvider, type MailProvider } from './mail';
import { buildCondCtx, checkCondition, formatTagCondition } from '$lib/conditionals';
import {
	ACTION_RATE_HOLDS,
	STEP_RUN_PENDING,
	STEP_RUN_RECLAIM_SECONDS,
	NOTIFY_RATE,
	NOTIFY_RATE_HELD_DAY,
	NOTIFY_RATE_HELD_MINUTE,
	NOTIFY_TICK_HELD,
	WEBHOOK_PER_MINUTE,
	WEBHOOK_HOST_RATE_HELD,
	WEBHOOK_RATE_HELD,
	WEBHOOK_TICK_BUDGET,
	bareHost,
	webhookDeliveryId,
	WEBHOOK_TICK_HELD,
	WEBHOOK_TIMEOUT_MS,
	parseWebhook
} from '$lib/automation-actions';
import { runNotify, runUpdateField, runWebhook } from './automation-actions';
import { appHosts } from './automation-action-config';
import { decodeCondition } from '$lib/company-metrics';
import { contactMatchesMetric } from './company-metrics';
import { decodeVisited } from '$lib/site-trigger';
import { contactMatchesVisited } from './site-activity';
import { classifyProxyOpen } from './engagement';
import { addScorePoints } from './scoring/contact';
import { withActorScoreSources } from './scoring/engine';
import { adjustedLabel, parseAdjustScore } from '$lib/score-trigger';
import {
	BRANCH_NOT_CONFIGURED,
	GOTO_MAX_JUMPS_PER_PASS,
	PIPELINE_REMOVED_LABEL,
	STEP_NOT_FINISHED,
	TIER_CLEARED_LABEL,
	TOPIC_OPTED_OUT,
	endAllAutomationsCount,
	numberedStepTitle,
	stepNumbers,
	stepShortTitle
} from '$lib/automation-action-labels';
import { compileSegment, parseRules } from './segment-query';
import { parseGateRules } from '$lib/condition-rules';
import { contactsMatchingRulesDetail, evaluateRules } from './condition-eval';
import { CONDITION_DEAD_REF, CONDITION_UNREADABLE, DEAD_REF_LABEL, ENTRY_DEAD_REF, ENTRY_UNREADABLE, GOAL_DEAD_REF, loadRuleHealth, ruleHasRef, rulesHaveUnreadable, ruleSetUnknownRef, UNREADABLE_LABEL, type RuleHealth } from './rule-health';
import { addLabel } from './automation-labels';
import { addToPipeline, moveCard, removeFromPipeline } from './pipeline';
import { setTierOverride } from './tier-override';
import { TIER_LABELS, isTier } from '$lib/engagement-view';
import { STEP_COLS, nextStep, weekdayDueUtc, type StepRow } from './automation-tree';
import {
	frequencyHold,
	getFrequencyCap,
	goalHit,
	logEnrolled,
	logEvent,
	recordPendingTriggers,
	waitDateTarget,
	fieldDateTarget,
	waitEventHappened,
	latestPassEmail,
	windowNextOpen
} from './automation-flow';
import { EDIT_MARKER_FAILED, EDIT_MARKER_HOLD } from '$lib/edit-marker';
import { emailStepMarker } from './edit-marker-check';
import { fieldDateGraceSeconds, FIELD_DATE_EXIT_REASON, FIELD_DATE_RECHECK_SECONDS, FREQUENCY_CAP_PREFIX, jumpLimitText, SKIP_SETTLING_TEXT, parseExitRules, parseWait, WAIT_DELAY_DEFAULT, WAIT_TIMEOUT_DEFAULT, waitLaneLabels, waitLengthSeconds, type FrequencyCap } from '$lib/automation-flow';
import { activityWaitCheck } from './activity-wait';
import { getSettings, getTimezone } from './settings';
import { HELD_TIMELINE_TEXT, isHeldMessageId } from '$lib/recipient-allowlist';
import { FINISH_SETUP_FROM, FINISH_SETUP_SENDING, isFinishSetupMessage } from '$lib/finish-setup';
import { abVariantFor } from '$lib/automation-ab';
import { applyWeekdayOnly, sqliteUtc } from './businessdays';
import { contactOptedOut, optedOutIds } from './topics';
import { SKIPPED_EMAIL_UNSUBSCRIBED, SUBSCRIPTION_KIND } from '$lib/subscription-trigger';
import { startedByText, type StartSource } from '$lib/automation-trigger';
import { liveTriggersOfType, startedByOf } from './automation-triggers';
import {
	CHAIN_STOPPED_LABEL,
	DAILY_LIMIT_TEXT,
	DAILY_STARTS_PER_CONTACT,
	STARTS_PER_CONTACT_PER_TICK,
	nextChain,
	TAG_CHAIN_MAX_HOPS,
	chainStoppedText,
	stepTagChanges,
	tagAppliedText
} from '$lib/automation-tags';
import {
	RESEND_GUARD_DEFAULT,
	RESTART_CAP,
	RESTART_WINDOW_DEFAULT,
	RESTART_WINDOW_MIN,
	RESTARTED_REASON,
	reentersAfterFinish,
	resendSkippedText,
	restartedByText,
	type IgnoredReason
} from '$lib/automation-reentry';

// #345: the step-tree helpers live in automation-tree.ts (engine-free, so the builder's
// write layer can use them without importing the engine); re-exported for existing callers.
export { STEP_COLS, nextStep, weekdayDueUtc, type StepRow };

/** #810: what an Update a field step calls after a real change (implemented by `fieldStepHooks`
 *  in contact-triggers.ts and handed in by the tick route; this module never imports that one). */
export type FieldStepHooks = {
	snapshot(db: D1Database, contactId: number): Promise<Record<string, unknown>>;
	changed(
		db: D1Database,
		contactId: number,
		before: Record<string, unknown>,
		opts: { now: Date; capped: boolean; actorAutomationId?: number | null; chainHops?: number; chainStartedAt?: string | null }
	): Promise<{ wouldStart: boolean }>;
};

export type EngineConfig = {
	token: string; // POSTMARK_TOKEN (only used when `provider` is unset)
	/** #700: the active sending provider (Settings → Sending, else the env). Unset = a Postmark
	 *  adapter for `token` + `stream`. */
	provider?: MailProvider | null;
	secret: string; // SESSION_SECRET (signs unsubscribe links)
	baseUrl: string; // PUBLIC_BASE_URL
	stream: string; // POSTMARK_STREAM (broadcast)
	inboundAddress?: string; // POSTMARK_INBOUND_ADDRESS — reply capture (#38)
	/** #731: POSTMARK_FROM, the last stand-in for an email step saved with no From (after
	 *  Settings → General → Default From). Unset = no env stand-in. */
	envFrom?: string;
	/** #810: the transactional stream (notify steps). Unset = the provider's, else 'outbound'. */
	txStream?: string;
	/** #810: MAIL_TOKEN_KEY, to open a webhook step's signing secret. */
	mailKey?: string;
	/** #810: the fetch a webhook step calls with (tests). */
	fetch?: typeof fetch;
	/** #810: what an Update a field step does after a real change ("Field changes" starts and the
	 *  "Date arrives" recheck). Set by the tick route (`fieldStepHooks` in contact-triggers.ts),
	 *  never imported here: that module enrolls. Unset = the step writes the field and starts nothing. */
	fieldSteps?: FieldStepHooks;
	/** #810: tests only: the notify and webhook limits (per minute, per day, per engine run). */
	actionLimits?: Partial<{
		webhookPerMinute: number;
		webhookCallsPerTick: number;
		webhookMsPerTick: number;
		webhookTimeoutMs: number;
		notifyPerMinute: number;
		notifyPerDay: number;
		notifyPerTick: number;
	}>;
	/** #887: D1 queries one tick may use (default TICK_QUERY_BUDGET, query-budget.ts). */
	queryBudget?: number;
};

// Postmark recipient-level error codes that won't succeed on retry → fail the
// enrollment immediately rather than burning the attempts budget.
//   300 = Invalid email request (malformed address)
//   406 = Inactive recipient (suppressed / previously hard-bounced)
const HARD_ERROR_CODES = new Set([300, 406]);
const MAX_ATTEMPTS = 5; // transient-failure retries before giving up on a step
const RETRY_DELAY_SECONDS = 600; // 10 min between transient retries
const LEASE_SECONDS = 3600; // claim marker: a crashed mid-step re-arms after 1h
const DEFAULT_BATCH = 50;
const MAX_BATCH = 200;
// #887: a pass at a wait step that checks again and again (until an event, a rule set or an activity)
// and is still waiting is only a re-check (a poll). Everything else is a due step: the other steps, a
// delay / date / date field / send window wait (a due date field wait may have reached its date), a
// wait past its time limit and a skipped wait. Due steps take the tick's batch first; polls then get what is left of it, and
// never fewer than POLL_SHARE. (`?1` is the tick's clock, bound by `dueSql`.)
export const POLL_SHARE = 10;
const POLL_DUE = `(e.wait_started_at IS NOT NULL AND e.wait_skip_by IS NULL
			     AND COALESCE(e.wait_length_seconds <= 0 OR datetime(e.wait_started_at, '+' || e.wait_length_seconds || ' seconds') > MAX(datetime('now'), ?1), 1)
			     AND EXISTS (SELECT 1 FROM automation_steps s WHERE s.id = e.current_step_id AND s.type = 'wait'
			       AND CASE WHEN json_valid(s.wait_config) THEN json_extract(s.wait_config, '$.mode') END IN ('event', 'rules', 'activity')))`;
const STEP_DUE = `NOT ${POLL_DUE}`;

// #146 goto_step loop guards: jumps per enrollment per tick, and per pass (jump_count).
const MAX_JUMPS_PER_TICK = 3;
const MAX_JUMPS_PER_PASS = GOTO_MAX_JUMPS_PER_PASS;

// #395: a contact held at an unfinished step is re-checked this often (saving the step
// releases them immediately; this is the backstop).
const HOLD_RECHECK_SECONDS = 600;

// #731: a pass held by a "Finish setup" hold (no sender / no sending provider) for this long since
// the first such hold fails, like an email with no From did before #731.
export const SETUP_HOLD_MAX_HOURS = 24;
export const SETUP_HOLD_FAILED_FROM = 'No sender configured for 24 hours';
export const SETUP_HOLD_FAILED_SENDING = 'No sending provider configured for 24 hours';

/**
 * #731: when the current "Finish setup" hold of this pass at this step began, from its timeline:
 * the earliest `held` event with a Finish-setup detail for this step after the pass's last event
 * of any other kind (so a hold released by a send, a step change or a loop starts a new clock).
 * The engine logs that event on the first hold (and whenever the reason changes), and logs one
 * again whenever none is found (the log write is best-effort), so the clock never goes missing;
 * at worst it starts one tick late. Null = no such event yet. No migration needed.
 */
async function setupHoldSince(db: D1Database, enrollmentId: number, stepId: number): Promise<{ hours: number } | null> {
	const row = await db
		.prepare(
			`SELECT (julianday('now') - julianday(MIN(at))) * 24 AS hours FROM automation_enrollment_events
			 WHERE enrollment_id = ? AND step_id = ? AND kind = 'held' AND COALESCE(detail, '') IN (?, ?)
			   AND id > COALESCE((SELECT MAX(id) FROM automation_enrollment_events
			                      WHERE enrollment_id = ? AND NOT (kind = 'held' AND COALESCE(detail, '') IN (?, ?))), 0)`
		)
		.bind(enrollmentId, stepId, FINISH_SETUP_SENDING, FINISH_SETUP_FROM, enrollmentId, FINISH_SETUP_SENDING, FINISH_SETUP_FROM)
		.first<{ hours: number | null }>();
	return row?.hours == null ? null : { hours: row.hours };
}

// #397: how often a contact parked at an event wait is re-checked (it also wakes at its timeout).
export const WAIT_POLL_SECONDS = 300;


type ContactRow = {
	id: number;
	email: string;
	name: string | null;
	first_name: string | null;
	last_name: string | null;
	company: string | null;
	meta: string | null;
	tags: string | null;
	subscribed: number;
	archived_at: string | null;
};

type DueRow = {
	id: number;
	automation_id: number;
	contact_id: number;
	current_step_id: number | null;
	attempts: number;
	jump_count: number; // #146: goto_step jumps taken this pass
	chain_hops?: number; // #807: hops the change that started this pass had travelled
	chain_started_at?: string | null; // #807: when that chain began (NULL = this pass began it)
	enrolled_at?: string; // #397: exit goals count replies / stage moves after this
	last_error?: string | null;
	wait_started_at?: string | null; // #397: when the pass started waiting at its current wait step
	wait_length_seconds?: number | null; // #809: that wait's length when it started (NULL = the step's)
	wait_skip_by?: string | null; // #811: an admin skipped the wait in progress (who did it)
	wait_skip_at?: string | null; // #811: when they pressed it (the skipped wait's end)
	exit_rules?: string | null; // #397: the automation's exit goals (JSON)
	trigger_type?: string | null; // #444: `subscription_changed` passes may run for unsubscribed contacts (#805: the pass's trigger)
	reentry?: string | null; // #806: the automation's re-entry choice
	resend_guard_days?: number | null; // #806: restart only, "Do not send the same email again within"
	next_run_at?: string; // #887: when it was due (put back when its email is held)
	step_type?: string | null; // #887: its step's type when the tick read it
};

/** The tick's due passes (#836: `extra` narrows it, e.g. to leave out passes already seen).
 *  ?1 = the tick's clock, ?2 = the limit; for the refill, ?3 = the seen pass ids and ?4 = the held
 *  step ids. */
function dueSql(extra: string): string {
	return `SELECT e.id, e.automation_id, e.contact_id, e.current_step_id, e.attempts, e.jump_count, e.chain_hops, e.chain_started_at,
			        e.enrolled_at, e.last_error, e.wait_started_at, e.wait_length_seconds, e.wait_skip_by, e.wait_skip_at, a.exit_rules, a.reentry, a.resend_guard_days, e.next_run_at,
			        (SELECT st.type FROM automation_steps st WHERE st.id = e.current_step_id) AS step_type,
			        COALESCE(e.trigger_type, CASE WHEN e.trigger_id IS NULL AND EXISTS (
			          SELECT 1 FROM automation_triggers t WHERE t.automation_id = a.id AND t.trigger_type = 'subscription_changed')
			          THEN 'subscription_changed' END) AS trigger_type
			 FROM automation_enrollments e
			 JOIN automations a ON a.id = e.automation_id
			 WHERE e.status = 'active'
			   AND e.next_run_at IS NOT NULL
			   AND e.next_run_at <= MAX(datetime('now'), ?1)
			   AND a.status = 'active'${extra}
			 ORDER BY e.next_run_at
			 LIMIT ?2`;
}

/** #887: the tick's two reads (due steps, re-checked waits), for the query plan test. */
export const DUE_STEPS_SQL = dueSql(` AND ${STEP_DUE}`);
export const DUE_POLLS_SQL = dueSql(` AND ${POLL_DUE}`);

/** #397: per-tick state shared by every enrollment processed in one tick. */
type TickCtx = {
	actionEnrollGuard: Map<number, number>;
	jumpGuard: Map<number, number>;
	cap: FrequencyCap;
	tz: string | null; // read on first use (date / window waits)
	signature?: EmailSignature | null; // #594: read on first email send (undefined = not yet)
	standInFrom?: string; // #731: Default From, else POSTMARK_FROM — read on first email step with no From
	now: Date; // #806: the tick's clock: due selection and the claim lease only
	/** #806: the clock a caller injected (tests), else null: each step then reads the real time
	 *  when it runs, exactly as before (stepNow). */
	fixedNow: Date | null;
	/** #810: this run's webhook calls and the time they took, and its notify emails (the per-run budget). */
	webhookCalls: number;
	webhookMs: number;
	notifySends: number;
	/** #810: the app's own hosts (read on the first webhook step). */
	ownHosts?: string[];
	/** #836: one rule-health snapshot per tick, read on first use. */
	health?: Promise<RuleHealth>;
	/** #836: automations this tick paused for an undecidable rule (their other due passes are skipped). */
	paused: Set<number>;
	/** #887: the email steps that had a send with no clear outcome in this tick. The other contacts at
	 *  such a step wait for the next heartbeat; from the second step on, every email step does (an
	 *  outage). So an outage stops two passes at most, not a whole batch. */
	unclearSteps: Set<number>;
	/** #887: the runtime takes no more requests in this run: every email step waits. */
	noMoreSends: boolean;
};

/** #887: every email step of this tick waits for the next heartbeat. */
const holdsAllSends = (ctx: TickCtx) => ctx.noMoreSends || ctx.unclearSteps.size > 1;
/** #887: this pass's email waits for the next heartbeat. */
const holdsSend = (ctx: TickCtx, e: DueRow) => e.step_type === 'email' && (holdsAllSends(ctx) || ctx.unclearSteps.has(e.current_step_id ?? 0));

/** #836: the tick's one rule-health snapshot (read once, on first use). */
function tickHealth(db: D1Database, ctx: TickCtx): Promise<RuleHealth> {
	if (!ctx.health) ctx.health = loadRuleHealth(db);
	return ctx.health;
}

/** #806: "now" for work inside a step: the injected clock, else the real time at this moment. */
function stepNow(ctx: TickCtx): Date {
	return ctx.fixedNow ?? new Date();
}

// Lifecycle transition for one enrollment this tick. `sent` (whether Postmark was
// actually called) is tracked separately, so a final-step send counts as both a
// `sent` and a `completed`.
type Outcome = 'advanced' | 'completed' | 'cancelled' | 'failed' | 'retried' | 'lost' | 'gated' | 'held' | 'waiting';

export type TickSummary = {
	processed: number;
	sent: number; // steps actually sent via Postmark this tick
	advanced: number; // moved to a later step (with or without a fresh send)
	completed: number; // enrollments that finished their last step
	cancelled: number; // contact unsubscribed mid-flow
	failed: number; // hard failure or attempts exhausted
	retried: number; // transient failure, will retry next tick
	lost: number; // claim race lost to a concurrent tick
	held: number; // #395: waiting at a step that isn't finished (ready = 0); #397: or held by the frequency cap — not persisted to tick_log
	waiting: number; // #397: parked at a wait-until step (no event yet, time not reached, outside the window) — not persisted
	goals: number; // #397: passes that left early on an exit goal (also counted in `completed`) — not persisted
	tagged: number; // tag-action steps applied this tick
	gated: number; // legacy: condition gates (#13) filtered non-matching contacts here. Gates
	//                are unified into branches as of #0029 — always 0 going forward; kept
	//                (with the tick_log column) so historical ticks stay meaningful.
	actions: { enrolled: number; ended: number; skipped: number; jumped: number; pipeline: number; tier: number; score: number; notified: number; fields: number; webhooks: number }; // #128/#146/#207/#460/#467/#810: action-step outcomes
	//          (`pipeline` = cards added/moved/removed by pipeline action steps)
	//          this tick. NOT persisted to `tick_log` (that table's columns are unchanged by
	//          design) — only reflected in the in-memory TickSummary this call returns.
	//          `end_all_automations` adds N (the number of other active passes it cancelled)
	//          to `ended` in one hit, not just 1 — see `processEnrollment`.
};

/**
 * Enroll contacts into an automation. Skips unsubscribed and archived (#280) contacts and anyone with an
 * ACTIVE pass (partial unique index ux_enrollments_active + ON CONFLICT). The
 * automation's re-entry policy decides whether a finished pass blocks re-enrollment:
 * 'once' (default) — ANY prior pass (any status) blocks; 'multiple' — only an active
 * pass blocks, history rows accumulate. The first step's delay schedules
 * `next_run_at`. No-op if the automation has no steps.
 *
 * `opts.now` (default `new Date()`) and `opts.tz` (default `getTimezone(db)`) only matter
 * when the first step is `weekday_only` (#119): the due instant is computed in JS
 * (now + delay, shifted off a weekend) and bound as a literal timestamp instead of
 * letting SQLite's `datetime('now', ?)` modifier compute it server-side. The timezone
 * is not read when the flag is off. A failed read falls back to the default zone.
 * When the first step is NOT weekday_only, behavior is unchanged from before #119
 * (same SQL, same `datetime('now', ?)` modifier).
 */
export async function enroll(
	db: D1Database,
	automationId: number,
	contactIds: number[],
	// #412: `ignoreEntryRules` = the operator's "ignore entry conditions" on a manual enroll.
	// #444: `allowUnsubscribed` (set by fireSubscriptionTriggers for `subscription_changed`
	// automations) lets unsubscribed contacts in; the engine then never emails them.
	// #516: `formSubmissionId` (the "Form submitted" trigger) is stamped on each new pass, so a
	// Condition step's `form_answer` rule reads that submission's answers.
	// #673: `ignoreReentry` (the contact page's "Enroll again" / "Restart") treats a once-only
	// automation as `multiple` for this call. The one-active-pass index still applies.
	opts: {
		tz?: string;
		now?: Date;
		ignoreEntryRules?: boolean;
		ignoreReentry?: boolean;
		allowUnsubscribed?: boolean;
		formSubmissionId?: number | null;
		// #805: what started the pass: the start trigger that fired (`trigger`), else `source` (by
		// hand, bulk, the API, another automation, a form, …). Stored on each new pass with its
		// plain words ("Started by: …") and in its `enrolled` timeline event. Every caller in the
		// app passes one; neither = no recorded source (no "Started by" line).
		trigger?: { id: number; type: string } | null;
		source?: StartSource | null;
		// #806, restart mode only (a start trigger): `restartable` = the contacts a list / tag add
		// really added (undefined = every contact: an event, not a membership); a contact who was
		// already a member is never restarted. `actorAutomationId` = the automation whose own step
		// or email caused this start; `ownChangeIds` = contacts whose start it caused (the segment
		// poller, the score queue). Its own changes never start or restart it (counted as ignored).
		restartable?: number[];
		actorAutomationId?: number | null;
		ownChangeIds?: number[];
		// #807: how many automation-to-automation hops the change behind this start has travelled
		// (0 = any other start) and when that chain began (NULL = this pass begins it). Both are
		// written in the INSERT that creates each pass (`chain_hops`, `chain_started_at`); see
		// `nextChain` for how a caller gets them.
		chainHops?: number;
		chainStartedAt?: string | null;
		// #887: the email an "Opens an email" / "Clicks a link" start fired on, kept when the start is
		// recorded as pending (see `recordPendingTriggers`).
		campaignId?: number | null;
	} = {}
): Promise<{
	enrolled: number;
	skipped: number;
	created: number[];
	entryBlocked: number;
	restarted?: number;
	restartsIgnored?: number;
	ignored?: Record<IgnoredReason, number>;
	undecided?: number[]; // #886: contacts whose conditions could not be read, kept as pending starts
}> {
	if (contactIds.length === 0) return { enrolled: 0, skipped: 0, created: [], entryBlocked: 0 };

	// Resolve the first TRUNK step (lowest position) and seed the id pointer (#74).
	// Branch children (parent_step_id set) are never an entry point (#75).
	const first = await db
		.prepare(
			'SELECT id, delay_before_seconds, weekday_only FROM automation_steps WHERE automation_id = ? AND parent_step_id IS NULL ORDER BY position LIMIT 1'
		)
		.bind(automationId)
		.first<{ id: number; delay_before_seconds: number; weekday_only: number }>();
	if (!first) return { enrolled: 0, skipped: contactIds.length, created: [], entryBlocked: 0 };

	const auto = await db
		.prepare('SELECT reentry, entry_rules, restart_window_seconds FROM automations WHERE id = ?')
		.bind(automationId)
		.first<{ reentry: string; entry_rules: string | null; restart_window_seconds: number | null }>();
	// #806: 'restart' lets a finished pass back in like 'multiple' (and restarts a running one below).
	const multiple = opts.ignoreReentry === true || reentersAfterFinish(auto?.reentry);

	// #412: entry conditions — every trigger path (and manual enrolls unless told to ignore
	// them) only takes the contacts that match.
	let ids = [...new Set(contactIds)];
	let entryBlocked = 0;
	let unread: { undecided?: number[] } = {}; // #886
	const entry = opts.ignoreEntryRules ? null : parseGateRules(auto?.entry_rules, { keepUnreadable: true }); // #867: an unreadable entry is false
	if (entry) {
		// #836: one snapshot for the check and the rules (read only when a rule names something).
		const health = entry.rules.some((r) => ruleHasRef(r)) ? await loadRuleHealth(db) : undefined;
		// Contact conditions that can't be decided (a "not" rule on something deleted, or a broken
		// segment) let nobody in, and the automation is paused and labelled. An automatic start is
		// kept as a pending start, like every start while paused, so the owner decides for everyone
		// alike on resume; nobody is enrolled without that choice.
		if (health && health.ruleSetUnknown(entry.rules)) {
			// #867: an entry that is not a condition (main dropped it) is undecidable too: same pause.
			const unreadable = rulesHaveUnreadable(entry.rules);
			if (await pauseAutomationForUnknownRef(db, automationId, unreadable ? UNREADABLE_LABEL : DEAD_REF_LABEL))
				console.warn(`automation ${automationId}: ${unreadable ? ENTRY_UNREADABLE : ENTRY_DEAD_REF}`);
			if (isAutomaticStart(opts) && ids.length) {
				// The same source string and restart rules the live start path records, so Enroll
				// pending treats these exactly as starts that came in while paused.
				await recordPendingTriggers(db, automationId, ids, await pendingSourceFor(db, opts), opts.trigger?.id ?? null, {
					restartable: opts.restartable,
					actorAutomationId: opts.actorAutomationId ?? null,
					ownChangeIds: opts.ownChangeIds,
					campaignId: opts.campaignId ?? null
				});
			}
			// #886: starts being enrolled from the pending list stay on it (nothing was decided).
			return { enrolled: 0, skipped: contactIds.length, created: [], entryBlocked: ids.length, ...(opts.source?.kind === 'pending' ? { undecided: ids } : {}) };
		}
		const { matched: keep, undecided, error } = await contactsMatchingRulesDetail(db, entry, ids, health);
		// #886: a failed read is not "does not match". An automatic start is kept as a pending start; by
		// hand, nothing could be read = an error the person sees (else those are left out, as before);
		// from the pending list they are named in `undecided` and stay on it.
		if (undecided.length && isAutomaticStart(opts)) {
			await recordPendingTriggers(db, automationId, undecided, await pendingSourceFor(db, opts), opts.trigger?.id ?? null, {
				restartable: opts.restartable,
				actorAutomationId: opts.actorAutomationId ?? null,
				ownChangeIds: opts.ownChangeIds,
				campaignId: opts.campaignId ?? null
			});
			unread = { undecided };
		} else if (undecided.length === ids.length && opts.source?.kind !== 'pending') throw error;
		else if (undecided.length) unread = { undecided };
		entryBlocked = ids.length - keep.length;
		ids = keep;
		if (ids.length === 0) return { enrolled: 0, skipped: contactIds.length, created: [], entryBlocked, ...unread };
	}

	// #807: a start that isn't by hand is held by the daily backstop (see overDailyLimit), checked
	// below only for contacts who would really get a pass.
	const automatic = isAutomaticStart(opts);
	const chainHops = Math.max(0, Math.floor(opts.chainHops ?? 0));
	const chainStartedAt = chainHops > 0 ? (opts.chainStartedAt ?? null) : null;

	// #119: weekday_only computes the due instant in JS so a weekend landing can be
	// pushed to Monday; everything else keeps the original SQL-side modifier untouched.
	// Timezone is read only for that flag, and a failed read cannot fail enrollment.
	let dueExpr: string;
	let dueParam: string;
	const dueLiteral = await weekdayDueUtc(
		db,
		first.delay_before_seconds,
		first.weekday_only,
		opts.now ?? new Date(),
		opts.tz
	);
	if (dueLiteral) {
		dueExpr = '?';
		dueParam = dueLiteral;
	} else {
		dueExpr = `datetime('now', ?)`;
		dueParam = `+${Math.max(0, first.delay_before_seconds)} seconds`;
	}

	// #395: one INSERT OR IGNORE per batch of ENROLL_BATCH ids (at most 90 bound variables: 9
	// fixed with the optional enrolled_at, ENROLL_BATCH ids and the once-only automation id, under
	// D1's 100 cap) instead of one statement per contact. OR IGNORE covers the partial unique index
	// ux_enrollments_active (one ACTIVE pass per contact per automation).
	const once = multiple ? '' : 'AND NOT EXISTS (SELECT 1 FROM automation_enrollments p WHERE p.automation_id = ? AND p.contact_id = c.id)';
	const subscribedSql = opts.allowUnsubscribed ? '' : 'AND c.subscribed = 1';
	const source: StartSource | null = opts.trigger ? { kind: 'trigger', id: opts.trigger.id, type: opts.trigger.type } : (opts.source ?? null);

	// #806: "Every time, and restart if they are already in it" and a START TRIGGER: its own path.
	// Manual / bulk / API / job enrolls never restart (the contact page's Restart is restartEnrollment).
	if (auto?.reentry === 'restart' && source?.kind === 'trigger') {
		// #806: due on this call's clock (the weekday rule's own value when it moved it).
		const now = opts.now ?? new Date();
		const res = await enrollRestartMode(db, automationId, contactIds.length, ids, entryBlocked, {
			firstStepId: first.id,
			dueExpr: '?',
			dueParam: dueLiteral ?? sqliteUtc(new Date(now.getTime() + Math.max(0, first.delay_before_seconds) * 1000)),
			now,
			windowSeconds: auto.restart_window_seconds ?? RESTART_WINDOW_DEFAULT,
			allowUnsubscribed: opts.allowUnsubscribed === true,
			source,
			formSubmissionId: opts.formSubmissionId ?? null,
			restartable: opts.restartable,
			own: opts.actorAutomationId === automationId ? ids : (opts.ownChangeIds ?? []),
			chainHops,
			chainStartedAt,
			dailyLimit: automatic
		});
		return { ...res, ...unread };
	}

	// #807: the daily limit, only for contacts this INSERT would really give a pass (eligible, no
	// running pass, not held by "once"), so a start that would be skipped anyway is not counted.
	if (automatic) {
		const wouldGetPass = await freshCandidates(db, automationId, ids, { multiple, allowUnsubscribed: opts.allowUnsubscribed === true });
		const over = await overDailyLimit(db, automationId, wouldGetPass, opts.now ?? new Date());
		if (over.size) {
			ids = ids.filter((id) => !over.has(id));
			await noteDailyLimit(db, automationId, [...over], opts.now ?? new Date(), { count: true });
			if (ids.length === 0) return { enrolled: 0, skipped: contactIds.length, created: [], entryBlocked, ...unread };
		}
	}

	const created = await insertFreshPasses(db, automationId, ids, {
		firstStepId: first.id,
		dueExpr,
		dueParam,
		subscribedSql,
		once,
		multiple,
		source,
		// #806: a caller's clock, when it gives one (the restart limit compares pass starts).
		enrolledAt: opts.now ? sqliteUtc(opts.now) : null,
		chainHops,
		chainStartedAt
	});
	const enrolled = created.length;
	if (opts.formSubmissionId && created.length) {
		await db
			.prepare('UPDATE automation_enrollments SET form_submission_id = ? WHERE id IN (SELECT value FROM json_each(?))')
			.bind(opts.formSubmissionId, JSON.stringify(created))
			.run();
	}
	// #805: what started it, in plain words (best-effort: the pass already exists).
	const startedBy = created.length ? await stampStartedBy(db, source, created) : null;
	// #397: each new pass starts its timeline at the entry step.
	await logEnrolled(db, created, startedByText(startedBy));
	return { enrolled, skipped: contactIds.length - enrolled, created, entryBlocked, ...unread };
}

/** #395: the fresh INSERT OR IGNORE, one statement per ENROLL_BATCH ids. #806: a restart-mode
 *  start stamps `enrolledAt` (its clock) so the restart limit compares like with like. */
async function insertFreshPasses(
	db: D1Database,
	automationId: number,
	ids: number[],
	o: {
		firstStepId: number;
		dueExpr: string;
		dueParam: string;
		subscribedSql: string;
		once: string;
		multiple: boolean;
		source: StartSource | null;
		enrolledAt: string | null;
		chainHops: number; // #807
		chainStartedAt: string | null;
	}
): Promise<number[]> {
	const triggerId = o.source?.kind === 'trigger' ? o.source.id : null;
	const triggerType = o.source?.kind === 'trigger' ? o.source.type : null;
	const atCol = o.enrolledAt ? ', enrolled_at' : '';
	const atVal = o.enrolledAt ? ', ?' : '';
	const created: number[] = [];
	try {
		for (const part of chunkArr(ids, ENROLL_BATCH)) {
			const res = await db
				.prepare(
					`INSERT OR IGNORE INTO automation_enrollments (automation_id, contact_id, current_step_id, next_run_at, status, start_source, trigger_id, trigger_type, chain_hops, chain_started_at${atCol})
					 SELECT ?, c.id, ?, ${o.dueExpr}, 'active', ?, ?, ?, ?, ?${atVal}
					 FROM contacts c
					 WHERE c.id IN (${part.map(() => '?').join(', ')}) ${o.subscribedSql} AND c.archived_at IS NULL
					   ${o.once}
					 RETURNING id`
				)
				.bind(
					automationId,
					o.firstStepId,
					o.dueParam,
					o.source?.kind ?? null,
					triggerId,
					triggerType,
					o.chainHops,
					o.chainStartedAt,
					...(o.enrolledAt ? [o.enrolledAt] : []),
					...part,
					...(o.multiple ? [] : [automationId])
				)
				.all<{ id: number }>();
			created.push(...res.results.map((r) => r.id));
		}
	} finally {
		await dropPendingOf(db, automationId, created);
	}
	return created;
}

/** #886: a contact who got a pass is no longer a pending start of that automation, so "Enroll
 *  pending" never starts them a second time. Best-effort: the passes already exist. */
async function dropPendingOf(db: D1Database, automationId: number, passIds: number[]): Promise<void> {
	if (!passIds.length) return;
	try {
		await db
			.prepare('DELETE FROM automation_pending_triggers WHERE automation_id = ? AND contact_id IN (SELECT contact_id FROM automation_enrollments WHERE id IN (SELECT value FROM json_each(?)))')
			.bind(automationId, JSON.stringify(passIds))
			.run();
	} catch (e) {
		console.error(`automation ${automationId}: pending starts were not cleared:`, e instanceof Error ? e.message : e);
	}
}

/** #805: store "what started it" on new passes. Best-effort; returns the words (or null). */
async function stampStartedBy(db: D1Database, source: StartSource | null, ids: number[]): Promise<string | null> {
	if (!source) return null;
	try {
		const startedBy = await startedByOf(db, source);
		if (startedBy && ids.length) {
			await db
				.prepare('UPDATE automation_enrollments SET started_by = ? WHERE id IN (SELECT value FROM json_each(?))')
				.bind(startedBy, JSON.stringify(ids))
				.run();
		}
		return startedBy;
	} catch (e) {
		console.error('started-by text failed:', e);
		return null;
	}
}

/** #806: how long a pass restarted mid-send waits before its first step (see restartSweep). */
export const SENDING_GRACE_SECONDS = 120;

/** #806: contacts per restart `db.batch` (five statements each). */
const RESTART_BATCH = 20;

type RestartModeOpts = {
	firstStepId: number;
	dueExpr: string;
	dueParam: string;
	now: Date;
	windowSeconds: number;
	allowUnsubscribed: boolean;
	source: StartSource;
	formSubmissionId: number | null;
	/** Contacts a list add really added; undefined = every contact (an event, not a membership). */
	restartable?: number[];
	/** Contacts whose start was caused by this automation's own change. */
	own: number[];
	/** #807: hops and chain start stored on each new pass (fresh or restarted). */
	chainHops: number;
	chainStartedAt: string | null;
	/** #807: a start that isn't by hand: the daily limit applies to the passes it would create. */
	dailyLimit: boolean;
};

/**
 * #806: a start trigger for a restart-mode automation. Per contact, in this order:
 *   1. its own change (a step of this automation, or tag-on-open / tag-on-click of its own email)
 *      → ignored, reason 'own_change';
 *   2. a running pass and the contact was already a member of the list / tag (`restartable`)
 *      → nothing (a re-add is not a start);
 *   3. their most recent pass here, running or ended, began less than the restart limit ago
 *      → ignored, 'window';
 *   4. a running pass → restarted (at most RESTART_CAP per call, the rest 'too_many');
 *   5. no running pass → a fresh pass, like 'multiple'.
 * The fresh insert and the restart sweep each run whatever happens to the other. Each restart is
 * one conditional write in a `db.batch` with its timeline lines and counters (see restartSweep).
 * Every time comparison uses `now`.
 */
async function enrollRestartMode(
	db: D1Database,
	automationId: number,
	requested: number,
	ids: number[],
	entryBlocked: number,
	o: RestartModeOpts
): Promise<{
	enrolled: number;
	skipped: number;
	created: number[];
	entryBlocked: number;
	restarted: number;
	restartsIgnored: number;
	ignored: Record<IgnoredReason, number>;
}> {
	const ignored: Record<IgnoredReason, number> = { window: 0, own_change: 0, too_many: 0, lost: 0, daily_limit: 0 };
	const nowSql = sqliteUtc(o.now);
	const cutoff = sqliteUtc(new Date(o.now.getTime() - Math.max(RESTART_WINDOW_MIN, o.windowSeconds) * 1000));
	const own = new Set(o.own);
	const restartable = o.restartable ? new Set(o.restartable) : null;
	const candidates = ids.filter((id) => !own.has(id));
	ignored.own_change = ids.length - candidates.length;

	// Their latest pass start and running pass, 500 contacts per read.
	const latest = new Map<number, { last_at: string; active_id: number | null }>();
	for (const part of chunkArr(candidates, 500)) {
		const rows = await db
			.prepare(
				`SELECT contact_id, MAX(enrolled_at) AS last_at, MAX(CASE WHEN status = 'active' THEN id END) AS active_id
				 FROM automation_enrollments WHERE automation_id = ? AND contact_id IN (SELECT value FROM json_each(?))
				 GROUP BY contact_id`
			)
			.bind(automationId, JSON.stringify(part))
			.all<{ contact_id: number; last_at: string; active_id: number | null }>();
		for (const r of rows.results) latest.set(r.contact_id, { last_at: r.last_at, active_id: r.active_id });
	}
	const fresh: number[] = [];
	const toRestart: { oldId: number; contactId: number }[] = [];
	for (const id of candidates) {
		const l = latest.get(id);
		if (l?.active_id && restartable && !restartable.has(id)) continue;
		if (l && l.last_at > cutoff) {
			ignored.window++;
			continue;
		}
		if (l?.active_id) toRestart.push({ oldId: l.active_id, contactId: id });
		else fresh.push(id);
	}
	let batch = toRestart.slice(0, RESTART_CAP);
	ignored.too_many = toRestart.length - batch.length;

	// #807: the daily limit, after the own-change, re-add, restart-limit and cap decisions: only
	// for the passes this call would really create (a fresh pass for an eligible contact, or a
	// restart).
	if (o.dailyLimit) {
		const eligibleFresh = await freshCandidates(db, automationId, fresh, { multiple: true, allowUnsubscribed: o.allowUnsubscribed });
		const over = await overDailyLimit(db, automationId, [...eligibleFresh, ...batch.map((b) => b.contactId)], o.now);
		if (over.size) {
			ignored.daily_limit = over.size;
			fresh.splice(0, fresh.length, ...fresh.filter((id) => !over.has(id)));
			batch = batch.filter((b) => !over.has(b.contactId));
			await noteDailyLimit(db, automationId, [...over], o.now, { count: false }); // counted below
		}
	}

	let startedBy: string | null = null;
	try {
		startedBy = await startedByOf(db, o.source);
	} catch (e) {
		console.error('started-by text failed:', e);
	}
	const subscribedSql = o.allowUnsubscribed ? '' : 'AND c.subscribed = 1';
	const insertOpts = {
		firstStepId: o.firstStepId,
		dueExpr: o.dueExpr,
		dueParam: o.dueParam,
		subscribedSql,
		once: '',
		multiple: true,
		source: o.source,
		enrolledAt: nowSql,
		chainHops: o.chainHops,
		chainStartedAt: o.chainStartedAt
	};
	const afterInsert = async (created: number[], text: string | null) => {
		if (!created.length) return;
		if (o.formSubmissionId) {
			await db
				.prepare('UPDATE automation_enrollments SET form_submission_id = ? WHERE id IN (SELECT value FROM json_each(?))')
				.bind(o.formSubmissionId, JSON.stringify(created))
				.run();
		}
		if (startedBy) {
			await db
				.prepare('UPDATE automation_enrollments SET started_by = ? WHERE id IN (SELECT value FROM json_each(?))')
				.bind(startedBy, JSON.stringify(created))
				.run();
		}
		await logEnrolled(db, created, text);
	};

	// 1. Fresh passes. A failure here never stops the restarts below (reported after them).
	const created: number[] = [];
	let freshError: unknown = null;
	try {
		created.push(...(await insertFreshPasses(db, automationId, fresh, insertOpts)));
		await afterInsert(created, startedByText(startedBy));
	} catch (e) {
		freshError = e;
	}

	// 2. Restarts, in batches. A failure stops the rest of the sweep but never the fresh passes.
	let restarted: number[] = [];
	try {
		const r = await restartSweep(db, automationId, batch, { ...o, nowSql, cutoff, startedBy });
		restarted = r.created;
		await dropPendingOf(db, automationId, restarted);
		ignored.lost += r.lost;
		// A pass that ended on its own between the read and the write: enroll them afresh.
		if (r.untouched.length) {
			const again = await insertFreshPasses(db, automationId, r.untouched, insertOpts);
			await afterInsert(again, startedByText(startedBy));
			created.push(...again);
		}
	} catch (e) {
		console.error('restart sweep failed:', e);
	}

	// 'lost' rows were written by the restart batch itself.
	await countIgnoredStarts(db, automationId, { ...ignored, lost: 0 }, o.now);
	if (freshError) throw freshError;
	const all = [...created, ...restarted];
	const restartsIgnored = ignored.window + ignored.own_change + ignored.too_many + ignored.lost + ignored.daily_limit;
	return {
		enrolled: all.length,
		skipped: requested - all.length,
		created: all,
		entryBlocked,
		restarted: restarted.length,
		restartsIgnored,
		ignored
	};
}

/** #806: add ignored starts to the per-day counters (best-effort). */
export async function countIgnoredStarts(
	db: D1Database,
	automationId: number,
	counts: Partial<Record<IgnoredReason, number>>,
	now: Date
): Promise<void> {
	const day = sqliteUtc(now).slice(0, 10);
	const stmts = (Object.entries(counts) as [IgnoredReason, number][])
		.filter(([, n]) => n > 0)
		.map(([reason, n]) => ignoredStartStmt(db, automationId, day, reason, n));
	if (!stmts.length) return;
	try {
		await db.batch(stmts);
	} catch (e) {
		console.error('ignored start count failed:', e);
	}
}

/** #807: starts that are not by hand (a start trigger, another automation, a form). The Enroll
 *  dialog, bulk enroll, the contact page, the Data API, Enroll pending and a manual restart are. */
const BY_HAND_SOURCES = new Set<StartSource['kind']>(['manual', 'bulk', 'api', 'job', 'restart', 'pending', 'activation']);
/** #836: the pending-start source string the trigger modules use for this start (`score:<id>` for
 *  a score trigger, so a score delete's cleanup finds it; else the trigger type, else the source). */
async function pendingSourceFor(db: D1Database, opts: { trigger?: { id: number; type: string } | null; source?: StartSource | null }): Promise<string> {
	if (opts.trigger?.type === 'score_changed') {
		const row = await db.prepare('SELECT trigger_config FROM automation_triggers WHERE id = ?').bind(opts.trigger.id).first<{ trigger_config: string | null }>();
		let scoreId: unknown = null;
		try {
			scoreId = row?.trigger_config ? (JSON.parse(row.trigger_config) as { score_id?: unknown }).score_id : null;
		} catch {
			scoreId = null;
		}
		const n = Number(scoreId);
		if (Number.isInteger(n) && n > 0) return `score:${n}`;
	}
	return opts.trigger?.type ?? opts.source?.kind ?? 'trigger';
}

function isAutomaticStart(opts: { trigger?: { id: number; type: string } | null; source?: StartSource | null }): boolean {
	if (opts.source && BY_HAND_SOURCES.has(opts.source.kind)) return false;
	return !!opts.trigger || opts.source?.kind === 'automation' || opts.source?.kind === 'form';
}

/** #807: `start_source` of the passes that count toward the daily limit (the starts it holds). */
const AUTOMATIC_SOURCE_SQL = "('trigger', 'automation', 'form')";

/** #807: of `ids`, the contacts a fresh INSERT would really give a pass: eligible (subscribed
 *  unless allowed, not archived), no running pass, and not held by "once". Read-only. */
async function freshCandidates(
	db: D1Database,
	automationId: number,
	ids: number[],
	o: { multiple: boolean; allowUnsubscribed: boolean }
): Promise<number[]> {
	const out: number[] = [];
	for (const part of chunkArr(ids, 500)) {
		const rows = await db
			.prepare(
				`SELECT c.id FROM contacts c
				 WHERE c.id IN (SELECT value FROM json_each(?)) ${o.allowUnsubscribed ? '' : 'AND c.subscribed = 1'} AND c.archived_at IS NULL
				   AND NOT EXISTS (SELECT 1 FROM automation_enrollments p WHERE p.automation_id = ? AND p.contact_id = c.id ${o.multiple ? "AND p.status = 'active'" : ''})`
			)
			.bind(JSON.stringify(part), automationId)
			.all<{ id: number }>();
		out.push(...rows.results.map((r) => r.id));
	}
	return out;
}

/** #807: the daily count, one contact (shared with tests: EXPLAIN QUERY PLAN). Passes this
 *  automation began for the contact after `since` through starts that aren't by hand. */
export const DAILY_COUNT_SQL = `SELECT COUNT(*) AS n FROM automation_enrollments
	 WHERE automation_id = ? AND contact_id = ? AND enrolled_at > ? AND start_source IN ${AUTOMATIC_SOURCE_SQL}`;

/** #807: the contacts who already began this automation DAILY_STARTS_PER_CONTACT times in the 24
 *  hours before `now` through starts that aren't by hand (counted from the enrollments table,
 *  whatever the pass's status; an operator's "Enroll again" does not use up the allowance). */
async function overDailyLimit(db: D1Database, automationId: number, ids: number[], now: Date): Promise<Set<number>> {
	const out = new Set<number>();
	if (!ids.length) return out;
	const since = sqliteUtc(new Date(now.getTime() - 86_400_000));
	for (const part of chunkArr(ids, 500)) {
		const rows = await db
			.prepare(
				`SELECT e.contact_id FROM automation_enrollments e
				 WHERE e.automation_id = ? AND e.contact_id IN (SELECT value FROM json_each(?)) AND e.enrolled_at > ?
				   AND e.start_source IN ${AUTOMATIC_SOURCE_SQL}
				 GROUP BY e.contact_id HAVING COUNT(*) >= ?`
			)
			.bind(automationId, JSON.stringify(part), since, DAILY_STARTS_PER_CONTACT)
			.all<{ contact_id: number }>();
		for (const r of rows.results) out.add(r.contact_id);
	}
	return out;
}

/** #807: statements per `noteDailyLimit` batch. */
const DAILY_NOTE_BATCH = 50;

/** #807: starts the daily limit ignored: counted ('daily_limit') unless the caller counts them,
 *  and said once on each contact's latest pass of this automation. Best-effort. */
async function noteDailyLimit(db: D1Database, automationId: number, contactIds: number[], now: Date, o: { count: boolean }): Promise<void> {
	if (o.count) await countIgnoredStarts(db, automationId, { daily_limit: contactIds.length }, now);
	const at = sqliteUtc(now);
	for (const part of chunkArr(contactIds, DAILY_NOTE_BATCH)) {
		try {
			await db.batch(
				part.map((c) =>
					db
						.prepare(
							`INSERT INTO automation_enrollment_events (enrollment_id, automation_id, contact_id, step_id, kind, detail, at)
							 SELECT e.id, e.automation_id, e.contact_id, NULL, 'skipped', ?, ?
							 FROM automation_enrollments e
							 WHERE e.id = (SELECT MAX(id) FROM automation_enrollments WHERE automation_id = ? AND contact_id = ?)
							   AND NOT EXISTS (SELECT 1 FROM automation_enrollment_events v WHERE v.enrollment_id = e.id AND v.kind = 'skipped' AND v.detail = ?)`
						)
						.bind(DAILY_LIMIT_TEXT, at, automationId, c, DAILY_LIMIT_TEXT)
				)
			);
		} catch (e) {
			console.error('daily limit note failed:', e);
		}
	}
}

/**
 * #807: would a start of `automationId` for this contact begin (or record) a pass? Used only to
 * decide whether a start refused at the chain limit is worth counting: not when the automation is
 * off, takes each contact once and they've been through, or they're in it now and it doesn't
 * restart. Entry conditions and the daily limit are not checked (the refusal still counts).
 */
export async function wouldStart(db: D1Database, automationId: number, contactId: number): Promise<boolean> {
	const r = await db
		.prepare(
			`SELECT a.status, a.reentry,
			        EXISTS (SELECT 1 FROM automation_enrollments e WHERE e.automation_id = a.id AND e.contact_id = ?) AS any_pass,
			        EXISTS (SELECT 1 FROM automation_enrollments e WHERE e.automation_id = a.id AND e.contact_id = ? AND e.status = 'active') AS running
			 FROM automations a WHERE a.id = ?`
		)
		.bind(contactId, contactId, automationId)
		.first<{ status: string; reentry: string | null; any_pass: number; running: number }>();
	if (!r || (r.status !== 'active' && r.status !== 'paused')) return false;
	if (!reentersAfterFinish(r.reentry) && r.any_pass) return false;
	if (r.running && r.reentry !== 'restart') return false;
	return true;
}

/** #807: the chain a start caused by `actorAutomationId`'s own change carries, per contact: from
 *  that automation's latest pass for the contact (the pass that made the change), see nextChain. */
export async function actorChainHops(
	db: D1Database,
	actorAutomationId: number,
	contactIds: number[],
	now: Date
): Promise<Map<number, { hops: number; startedAt: string | null }>> {
	const out = new Map<number, { hops: number; startedAt: string | null }>();
	for (const part of chunkArr(contactIds, 500)) {
		const rows = await db
			.prepare(
				`SELECT e.contact_id, e.chain_hops, e.chain_started_at, e.enrolled_at FROM automation_enrollments e
				 WHERE e.id IN (SELECT MAX(id) FROM automation_enrollments WHERE automation_id = ? AND contact_id IN (SELECT value FROM json_each(?)) GROUP BY contact_id)`
			)
			.bind(actorAutomationId, JSON.stringify(part))
			.all<{ contact_id: number; chain_hops: number; chain_started_at: string | null; enrolled_at: string }>();
		for (const r of rows.results) out.set(r.contact_id, nextChain(r, now));
	}
	return out;
}

/** #807: a start refused because the change had passed through TAG_CHAIN_MAX_HOPS automations:
 *  a line on the pass that made the change (`pass`, else the actor's latest pass for the contact)
 *  and the actor's editor warning. Call only when a start would really have happened. */
export async function noteChainCapped(
	db: D1Database,
	actorAutomationId: number,
	contactId: number,
	now: Date,
	o: { pass?: { id: number; automation_id: number; contact_id: number }; stepId?: number | null; kind?: string; log?: boolean } = {}
): Promise<void> {
	try {
		let pass = o.pass ?? null;
		if (!pass && o.log !== false) {
			pass = await db
				.prepare('SELECT id, automation_id, contact_id FROM automation_enrollments WHERE automation_id = ? AND contact_id = ? ORDER BY id DESC LIMIT 1')
				.bind(actorAutomationId, contactId)
				.first<{ id: number; automation_id: number; contact_id: number }>();
		}
		if (pass && o.log !== false) await logEvent(db, pass, o.stepId ?? null, o.kind ?? 'skipped', chainStoppedText('hops'), { at: sqliteUtc(now) });
		await db
			.prepare('UPDATE automations SET chain_capped_count = chain_capped_count + 1, chain_capped_at = ? WHERE id = ?')
			.bind(sqliteUtc(now), actorAutomationId)
			.run();
	} catch (e) {
		console.error('chain limit note failed:', e);
	}
}

function ignoredStartStmt(db: D1Database, automationId: number, day: string, reason: IgnoredReason, n: number): D1PreparedStatement {
	return db
		.prepare(
			`INSERT INTO automation_ignored_starts (automation_id, day, reason, n) VALUES (?, ?, ?, ?)
			 ON CONFLICT(automation_id, day, reason) DO UPDATE SET n = n + excluded.n`
		)
		.bind(automationId, day, reason, n);
}

/**
 * #806: the restart write. For each running pass, five statements in one `db.batch` (a
 * transaction), each running only when the one before changed a row (`changes()`):
 *   1. end the running pass: `status = 'active'`, begun at or before the restart limit's cutoff,
 *      contact still eligible → 'cancelled', completed_reason 'restarted';
 *   2. insert the new pass at the first step (enrolled_at = now);
 *   3. the old pass's closing timeline line; 4. the new pass's "Restarted by: …" line;
 *   5. when nothing happened and another running pass now exists, another restart got there first:
 *      counted as ignored ('lost').
 * Never two active passes, never none, and the timeline / counter rows cannot be lost. The
 * engine's own writes are all `AND status = 'active'`, so a pass it had claimed stops at its next
 * write ('lost'); an email already handed to the provider may still go out once, and the resend
 * limit stops the new pass sending it again.
 */
async function restartSweep(
	db: D1Database,
	automationId: number,
	passes: { oldId: number; contactId: number }[],
	o: RestartModeOpts & { nowSql: string; cutoff: string; startedBy: string | null }
): Promise<{ created: number[]; lost: number; untouched: number[] }> {
	const out = { created: [] as number[], lost: 0, untouched: [] as number[] };
	const eligible = `${o.allowUnsubscribed ? '' : 'AND c.subscribed = 1'} AND c.archived_at IS NULL`;
	const triggerId = o.source.kind === 'trigger' ? o.source.id : null;
	const triggerType = o.source.kind === 'trigger' ? o.source.type : null;
	const day = o.nowSql.slice(0, 10);
	const restartedBy = restartedByText(o.startedBy);
	// #806: a pass the engine is working on right now (its `claimed_until` lease, set by the claim
	// and cleared by every engine write that releases the pass) may be inside a send whose
	// recipient row is written only when the provider answers. Its new pass is due no sooner than
	// SENDING_GRACE_SECONDS later, so an overlapping tick cannot send that first email again before
	// the row exists (the resend limit then sees it). Decided in the restart batch itself, from the
	// old row (the cancel below leaves claimed_until alone), so a claim can't slip in between. A pass
	// claimed by a Worker from before this column (NULL) gets no grace: accepted for the deploy minute.
	const graceDue = sqliteUtc(new Date(o.now.getTime() + SENDING_GRACE_SECONDS * 1000));
	for (const part of chunkArr(passes, RESTART_BATCH)) {
		const stmts: D1PreparedStatement[] = [];
		for (const p of part) {
			stmts.push(
				db
					.prepare(
						`UPDATE automation_enrollments
						 SET status = 'cancelled', completed_reason = ?, next_run_at = NULL, ended_at = ?, wait_started_at = NULL
						 WHERE id = ? AND status = 'active' AND enrolled_at <= ?
						   AND EXISTS (SELECT 1 FROM contacts c WHERE c.id = automation_enrollments.contact_id ${eligible})`
					)
					.bind(RESTARTED_REASON, o.nowSql, p.oldId, o.cutoff),
				db
					.prepare(
						`INSERT INTO automation_enrollments (automation_id, contact_id, current_step_id, next_run_at, status, enrolled_at, start_source, trigger_id, trigger_type, started_by, form_submission_id, chain_hops, chain_started_at)
						 SELECT ?, ?, ?,
						        CASE WHEN (SELECT o.claimed_until FROM automation_enrollments o WHERE o.id = ?) > ? THEN MAX(?, ?) ELSE ? END,
						        'active', ?, 'trigger', ?, ?, ?, ?, ?, ? WHERE changes() > 0
						 RETURNING id`
					)
					.bind(
						automationId,
						p.contactId,
						o.firstStepId,
						p.oldId,
						o.nowSql,
						graceDue,
						o.dueParam,
						o.dueParam,
						o.nowSql,
						triggerId,
						triggerType,
						o.startedBy,
						o.formSubmissionId,
						o.chainHops,
						o.chainStartedAt
					),
				db
					.prepare(
						`INSERT INTO automation_enrollment_events (enrollment_id, automation_id, contact_id, step_id, kind, detail, at)
						 SELECT ?, ?, ?, NULL, 'cancelled', ?, ? WHERE changes() > 0`
					)
					.bind(p.oldId, automationId, p.contactId, RESTARTED_REASON, o.nowSql),
				db
					.prepare(
						`INSERT INTO automation_enrollment_events (enrollment_id, automation_id, contact_id, step_id, kind, detail, at)
						 SELECT e.id, e.automation_id, e.contact_id, e.current_step_id, 'enrolled', ?, ?
						 FROM automation_enrollments e
						 WHERE e.automation_id = ? AND e.contact_id = ? AND e.status = 'active' AND changes() > 0`
					)
					.bind(restartedBy, o.nowSql, automationId, p.contactId),
				db
					.prepare(
						`INSERT INTO automation_ignored_starts (automation_id, day, reason, n)
						 SELECT ?, ?, 'lost', 1
						 WHERE changes() = 0
						   AND EXISTS (SELECT 1 FROM automation_enrollments e WHERE e.automation_id = ? AND e.contact_id = ? AND e.status = 'active' AND e.id != ?)
						 ON CONFLICT(automation_id, day, reason) DO UPDATE SET n = n + 1`
					)
					.bind(automationId, day, automationId, p.contactId, p.oldId)
			);
		}
		const res = await db.batch(stmts);
		part.forEach((p, i) => {
			const newId = (res[i * 5 + 1].results as { id: number }[] | undefined)?.[0]?.id;
			if (newId) out.created.push(newId);
			else if (res[i * 5 + 4].meta?.changes) out.lost++;
			else out.untouched.push(p.contactId);
		});
	}
	return out;
}

/** #806: a change an automation step made to a contact (or a tag-on-open / tag-on-click of its
 *  own email). The rule-based segment poller reads it: a segment start of that same automation
 *  is not fired by it. Best-effort. */
export async function markOwnChange(db: D1Database, automationId: number, contactId: number, now: Date = new Date()): Promise<void> {
	try {
		await db
			.prepare(
				`INSERT INTO automation_own_changes (automation_id, contact_id, at) VALUES (?, ?, ?)
				 ON CONFLICT(automation_id, contact_id) DO UPDATE SET at = excluded.at`
			)
			.bind(automationId, contactId, sqliteUtc(now))
			.run();
	} catch (e) {
		console.error('own change marker failed:', e);
	}
}

/** #395: contact ids per enroll() INSERT. */
export const ENROLL_BATCH = 80; // #807: 80 ids + up to 10 other bound values = 90

export type EnrollResult =
	| { ok: true; enrolled: number; skipped: number; entryBlocked: number; skips: EnrollSkips; automationName: string; undecided?: number[] } // #886: could not be read
	| { ok: false; error: string };

/**
 * Hand-picked enrollment (#97): enroll specific contact ids into one automation, with
 * the validation the manual `/automations/[id]` enrollList action already does
 * (active status, at least one step) surfaced as a user-facing error instead of a
 * silent no-op. `enroll()` binds one statement per contact id in a loop rather than
 * building a single IN(...) query, so there's no D1 100-var cap to chunk around here.
 */
export async function enrollContactsInAutomation(
	db: D1Database,
	automationId: number,
	contactIds: number[],
	// #805: `source` = how the caller enrolls (by hand, bulk, the API, a form, …), stored on the pass.
	opts: {
		ignoreEntryRules?: boolean;
		ignoreReentry?: boolean;
		allowUnsubscribed?: boolean;
		trigger?: { id: number; type: string } | null;
		source?: StartSource;
		// #806: the restart rules of starts recorded while paused (see enroll()).
		restartable?: number[];
		ownChangeIds?: number[];
	} = {}
): Promise<EnrollResult> {
	const ids = [...new Set(contactIds.filter((n) => Number.isInteger(n) && n > 0))];
	if (ids.length === 0) return { ok: false, error: 'Select at least one contact.' };

	const automation = await db
		.prepare('SELECT id, name, status FROM automations WHERE id = ?')
		.bind(automationId)
		.first<{ id: number; name: string; status: string }>();
	if (!automation) return { ok: false, error: 'That automation no longer exists.' };
	if (automation.status !== 'active') {
		return {
			ok: false,
			error: `“${automation.name}” is ${automation.status}. Activate it before enrolling contacts.`
		};
	}

	const stepCount = await db
		.prepare('SELECT COUNT(*) AS n FROM automation_steps WHERE automation_id = ?')
		.bind(automationId)
		.first<{ n: number }>();
	if ((stepCount?.n ?? 0) === 0) {
		return { ok: false, error: `Add at least one step to “${automation.name}” before enrolling contacts.` };
	}

	// #705: why contacts will be skipped, counted before enrolling (read-only; enroll() decides).
	const skips = await enrollSkipBreakdown(db, automationId, ids, opts);
	const { enrolled, skipped, entryBlocked, undecided } = await enroll(db, automationId, ids, {
		ignoreEntryRules: opts.ignoreEntryRules,
		ignoreReentry: opts.ignoreReentry,
		allowUnsubscribed: opts.allowUnsubscribed,
		trigger: opts.trigger,
		source: opts.source,
		restartable: opts.restartable,
		ownChangeIds: opts.ownChangeIds
	});
	// Whatever enroll() skipped beyond those reasons is the contact conditions (entry rules).
	const entryOnly = Math.max(0, skipped - skips.unsubscribed - skips.pending - skips.archived - skips.already);
	return {
		ok: true,
		enrolled,
		skipped,
		entryBlocked,
		skips: { ...skips, entry: Math.min(entryOnly, entryBlocked) },
		automationName: automation.name,
		...(undecided?.length ? { undecided } : {})
	};
}

/** #705: skip reasons for a manual enrol, so notices count them separately. */
export type EnrollSkips = { unsubscribed: number; pending: number; archived: number; already: number; entry: number };

/**
 * Counts, over `ids`, the contacts enroll() will skip and why: archived, unsubscribed, pending
 * double opt-in (not subscribed yet), or already in it (an active pass; any pass under `once`
 * re-entry). With `allowUnsubscribed` the two subscription counts are 0. Mirrors enroll()'s checks.
 */
async function enrollSkipBreakdown(
	db: D1Database,
	automationId: number,
	ids: number[],
	opts: { ignoreReentry?: boolean; allowUnsubscribed?: boolean }
): Promise<Omit<EnrollSkips, 'entry'>> {
	const auto = await db.prepare('SELECT reentry FROM automations WHERE id = ?').bind(automationId).first<{ reentry: string }>();
	const once = opts.ignoreReentry !== true && !reentersAfterFinish(auto?.reentry);
	const eligible = opts.allowUnsubscribed ? '1' : 'c.subscribed = 1';
	const out = { unsubscribed: 0, pending: 0, archived: 0, already: 0 };
	for (let i = 0; i < ids.length; i += 500) {
		const row = await db
			.prepare(
				`SELECT COALESCE(SUM(c.archived_at IS NOT NULL), 0) AS archived,
				        COALESCE(SUM(c.archived_at IS NULL AND ? = 0 AND c.subscribed = 0 AND c.confirm_pending = 0), 0) AS unsubscribed,
				        COALESCE(SUM(c.archived_at IS NULL AND ? = 0 AND c.subscribed = 0 AND c.confirm_pending = 1), 0) AS pending,
				        COALESCE(SUM(c.archived_at IS NULL AND ${eligible} AND EXISTS (
				          SELECT 1 FROM automation_enrollments e WHERE e.automation_id = ? AND e.contact_id = c.id
				            AND (e.status = 'active' OR ? = 1))), 0) AS already
				 FROM contacts c WHERE c.id IN (SELECT value FROM json_each(?))`
			)
			.bind(opts.allowUnsubscribed ? 1 : 0, opts.allowUnsubscribed ? 1 : 0, automationId, once ? 1 : 0, JSON.stringify(ids.slice(i, i + 500)))
			.first<typeof out>();
		out.archived += row?.archived ?? 0;
		out.unsubscribed += row?.unsubscribed ?? 0;
		out.pending += row?.pending ?? 0;
		out.already += row?.already ?? 0;
	}
	return out;
}

/**
 * #673: end one contact's running pass in one automation (the contact page's "Restart from the
 * first step"), the same write as the inspector's Cancel. Returns how many passes it ended.
 */
export async function restartEnrollment(db: D1Database, automationId: number, contactId: number): Promise<number> {
	// #806: ended with the reason 'restarted' and its closing timeline line, like a trigger restart
	// (Performance counts both). No time limit here.
	const res = await db
		.prepare(
			`UPDATE automation_enrollments SET status = 'cancelled', completed_reason = ?, next_run_at = NULL, ended_at = datetime('now')
			 WHERE automation_id = ? AND contact_id = ? AND status = 'active'
			 RETURNING id`
		)
		.bind(RESTARTED_REASON, automationId, contactId)
		.all<{ id: number }>();
	for (const r of res.results) {
		await logEvent(db, { id: r.id, automation_id: automationId, contact_id: contactId }, null, 'cancelled', RESTARTED_REASON);
	}
	return res.results.length;
}

/** Active automations, for the enroll-from-bulk-bar pickers (/contacts, /lists/[id]). */
export async function listActiveAutomations(db: D1Database): Promise<{ id: number; name: string }[]> {
	const rows = await db
		.prepare(`SELECT id, name FROM automations WHERE status = 'active' ORDER BY name COLLATE NOCASE`)
		.all<{ id: number; name: string }>();
	return rows.results;
}

/**
 * Run one pass of the engine: send every enrollment whose next step is due, advance
 * the pointer, and schedule the next step. Idempotent and batched. Driven by the
 * external heartbeat Worker (#7) hitting the tick endpoint (#5).
 */
export async function tick(
	database: D1Database,
	cfg: EngineConfig,
	opts: { batchSize?: number; actionEnrollGuard?: Map<number, number>; jumpGuard?: Map<number, number>; now?: Date } = {}
): Promise<TickSummary> {
	const batchSize = Math.min(Math.max(1, opts.batchSize ?? DEFAULT_BATCH), MAX_BATCH);
	// #887: every query of this tick is counted; see query-budget.ts.
	const { db, used } = countQueries(database);
	const budget = cfg.queryBudget ?? TICK_QUERY_BUDGET;
	const summary: TickSummary = {
		processed: 0,
		sent: 0,
		advanced: 0,
		completed: 0,
		cancelled: 0,
		failed: 0,
		retried: 0,
		lost: 0,
		held: 0,
		waiting: 0,
		goals: 0,
		tagged: 0,
		gated: 0,
		actions: { enrolled: 0, ended: 0, skipped: 0, jumped: 0, pipeline: 0, tier: 0, score: 0, notified: 0, fields: 0, webhooks: 0 }
	};

	// #128: per-tick loop guard for `enroll_automation` action steps — a contact may be
	// freshly enrolled by action steps at most 5 times within one tick (counts across ALL
	// action steps/automations for that contact, not per-step). Re-entry 'once' already
	// stops most ping-pong; this stops 'multiple' <-> 'multiple' loops within a single tick.
	// Newly-created passes are only picked up on the NEXT tick (see processEnrollment), so
	// this map only ever needs to defend the current tick's own enrollments. Exposed as an
	// opt-in override (default a fresh Map) mainly for tests that want to inspect it.
	const actionEnrollGuard = opts.actionEnrollGuard ?? new Map<number, number>();
	// #146: per-tick goto_step guard, keyed by enrollment id — at most MAX_JUMPS_PER_TICK
	// jumps per enrollment per tick (the per-pass cap lives in automation_enrollments.jump_count).
	const jumpGuard = opts.jumpGuard ?? new Map<number, number>();

	// #805: `trigger_type` is the pass's own trigger. A pass with none (added by hand, or from
	// before #805) counts as a "Subscription changes" pass when the automation has that trigger.
	// #806: the tick's clock (default: the real one). A pass is due by it or by the real clock.
	const tickNow = opts.now ?? new Date();
	// #887: due steps first, then passes that are only re-checked in a wait (POLL_DUE), with their
	// own share of the tick. A crowd of waiting contacts can
	// no longer push due steps back; the polls still get at least POLL_SHARE slots every tick.
	const due = await db
		.prepare(DUE_STEPS_SQL)
		.bind(sqliteUtc(tickNow), batchSize)
		.all<DueRow>();
	const pollLimit = Math.max(POLL_SHARE, batchSize - due.results.length);
	const polls = await db
		.prepare(DUE_POLLS_SQL)
		.bind(sqliteUtc(tickNow), pollLimit)
		.all<DueRow>();

	// #397: the frequency cap is read once per tick (only when something is due).
	const ctx: TickCtx = {
		actionEnrollGuard,
		jumpGuard,
		cap: due.results.length || polls.results.length ? await getFrequencyCap(db) : { per_day: null, per_week: null },
		tz: null,
		now: tickNow,
		fixedNow: opts.now ?? null,
		webhookCalls: 0,
		webhookMs: 0,
		notifySends: 0,
		paused: new Set<number>(),
		unclearSteps: new Set<number>(),
		noMoreSends: false
	};

	// #836: a pass whose automation this tick paused (an undecidable rule) is skipped; the slots
	// it frees are refilled once from passes of automations still active, so a paused automation
	// never holds up healthy ones.
	// #887: it stops before a pass it might not have the queries to finish: that pass and the rest
	// are left untouched (still due), and the next heartbeat takes them.
	const run = async (rows: DueRow[], keep: number): Promise<number> => {
		let skipped = 0;
		for (const e of rows) {
			if (used() + PASS_QUERY_RESERVE + keep > budget) return 0;
			if (ctx.paused.has(e.automation_id)) {
				skipped++;
				continue;
			}
			// #887: not touched at all, so it keeps its place; its slot goes to a pass that can run.
			if (holdsSend(ctx, e)) {
				skipped++;
				summary.held++;
				continue;
			}
			await runOne(e);
		}
		return skipped;
	};
	const runOne = async (e: DueRow) => {
		summary.processed++;
		try {
			const { outcome, sent, tagged, action, actionCount, goal } = await processEnrollment(db, cfg, e, ctx);
			if (sent) summary.sent++;
			if (tagged) summary.tagged++;
			if (goal) summary.goals++;
			if (action) summary.actions[action] += actionCount ?? 1;
			summary[outcome]++;
		} catch (err) {
			// Isolate a poison enrollment: never let one throw (e.g. a Postmark network
			// rejection, which surfaces as an exception rather than an ErrorCode) abort the
			// rest of the batch. Count it toward the attempts cap so it eventually fails out
			// instead of retrying forever on the 1h lease.
			summary[await failTransient(db, e, String(err).slice(0, 300))]++;
		}
	};
	// Each share refills the slots a paused automation or a held email freed, from its own kind of
	// pass (#887: never with another email that would be held).
	const runShare = async (rows: DueRow[], kind: string, keep = 0) => {
		const freed = await run(rows, keep);
		if (freed > 0) {
			const seen = rows.map((r) => r.id);
			const more = await db
				.prepare(dueSql(` AND ${kind} AND e.id NOT IN (SELECT value FROM json_each(?3)) AND e.current_step_id NOT IN (SELECT value FROM json_each(?4))${
						holdsAllSends(ctx) ? ` AND NOT EXISTS (SELECT 1 FROM automation_steps h WHERE h.id = e.current_step_id AND h.type = 'email')` : ''
					}`))
				.bind(sqliteUtc(tickNow), freed, JSON.stringify(seen), JSON.stringify([...ctx.unclearSteps]))
				.all<DueRow>();
			await run(more.results, keep);
		}
	};
	await runShare(due.results, STEP_DUE, polls.results.length ? POLL_QUERY_RESERVE : 0);
	await runShare(polls.results, POLL_DUE);

	// Persist a summary row for this tick when any work was done. Best-effort:
	// a logging failure must never fail the tick itself.
	if (summary.processed > 0) {
		try {
			await db
				.prepare(
					`INSERT INTO tick_log (processed, sent, advanced, completed, cancelled, failed, retried, lost, tagged, gated)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
				)
				.bind(
					summary.processed, summary.sent, summary.advanced, summary.completed,
					summary.cancelled, summary.failed, summary.retried, summary.lost,
					summary.tagged, summary.gated
				)
				.run();
			await db
				.prepare(`DELETE FROM tick_log WHERE id NOT IN (SELECT id FROM tick_log ORDER BY id DESC LIMIT 500)`)
				.run();
		} catch {
			/* best-effort — never fail a tick over a log write */
		}
	}

	return summary;
}

/** #802: run one of the engine's `AND status = 'active'` writes. False when it changed no row:
 *  a cancel (or another writer) ended the pass first, so the caller writes no event, bumps no
 *  counter and reports 'lost'. */
async function changedRow(stmt: D1PreparedStatement): Promise<boolean> {
	return !!(await stmt.run()).meta?.changes;
}

async function processEnrollment(
	db: D1Database,
	cfg: EngineConfig,
	e: DueRow,
	ctx: TickCtx
): Promise<{
	outcome: Outcome;
	sent: boolean;
	tagged?: boolean;
	goal?: boolean;
	action?: 'enrolled' | 'ended' | 'skipped' | 'jumped' | 'pipeline' | 'tier' | 'score' | 'notified' | 'fields' | 'webhooks';
	actionCount?: number; // #128: how much `action` adds to summary.actions[action] (default 1;
	//                       N for an `end_all_automations` hit that ended N other passes).
}> {
	const { actionEnrollGuard, jumpGuard } = ctx;
	// 0. A NULL pointer can't be claimed (`= NULL` never matches) and would re-arm as
	//    'lost' every tick forever — close it out instead. Shouldn't happen for active
	//    enrollments, but a pre-#74 backfill miss or direct DB edit could produce one.
	if (e.current_step_id === null) {
		const closed = await changedRow(
			db.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, status='completed', next_run_at=NULL, ended_at=datetime('now') WHERE id=? AND status = 'active'`).bind(e.id)
		);
		if (!closed) return { outcome: 'lost', sent: false };
		await logEvent(db, e, null, 'completed');
		return { outcome: 'completed', sent: false };
	}

	// 1. Claim the enrollment by leasing it. Keyed on current_step_id so a stale racer
	//    (still holding an old pointer) can't win.
	const claim = await db
		.prepare(
			`UPDATE automation_enrollments
			 SET next_run_at = datetime(MAX(datetime('now'), ?), ?), claimed_until = datetime(MAX(datetime('now'), ?), ?)
			 WHERE id = ? AND current_step_id = ? AND status = 'active' AND next_run_at <= MAX(datetime('now'), ?)
			   AND EXISTS (SELECT 1 FROM automations a WHERE a.id = automation_enrollments.automation_id AND a.status = 'active')`
		)
		// #836: only a pass of an automation that is still active is claimed (a delete or another
		// tick may have paused it after this tick selected the row).
		// #806: claimed_until = the lease (equal to next_run_at while this step runs), so a restart
		// can tell a pass the engine is working on right now. The tick's clock when it is later.
		.bind(sqliteUtc(ctx.now), `+${LEASE_SECONDS} seconds`, sqliteUtc(ctx.now), `+${LEASE_SECONDS} seconds`, e.id, e.current_step_id, sqliteUtc(ctx.now))
		.run();
	if (claim.meta.changes === 0) return { outcome: 'lost', sent: false };

	// 2. Load the step at the current pointer.
	const step = await db
		.prepare(`SELECT ${STEP_COLS} FROM automation_steps WHERE id = ? AND automation_id = ?`)
		.bind(e.current_step_id, e.automation_id)
		.first<StepRow>();
	if (!step) {
		// The step was deleted out from under the pointer (builder re-points on delete,
		// but defend anyway) → nothing left to do here. #887: only while the pointer still names
		// that step: a delete that already moved the pass on (between the claim and this read) wins.
		const write = db
			.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, status='completed', next_run_at=NULL, ended_at=datetime('now') WHERE id=? AND status = 'active' AND current_step_id IS ?`)
			.bind(e.id, e.current_step_id);
		if (!(await changedRow(write))) return { outcome: 'lost', sent: false };
		await logEvent(db, e, null, 'completed');
		return { outcome: 'completed', sent: false };
	}

	// 3. Contact must still be subscribed and not archived (#280).
	const contact = await db
		.prepare(CONTACT_SQL)
		.bind(e.contact_id)
		.first<ContactRow>();
	// #444: a `subscription_changed` automation keeps running for an unsubscribed contact —
	// tags, conditions, waits, actions and End only; an email step ends the pass (step 4').
	const unsubscribedRun = !!contact && contact.subscribed !== 1 && e.trigger_type === SUBSCRIPTION_KIND;
	if (!contact || (contact.subscribed !== 1 && !unsubscribedRun)) {
		const write = db
			.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, status='cancelled', next_run_at=NULL, ended_at=datetime('now') WHERE id=? AND status = 'active'`)
			.bind(e.id);
		if (!(await changedRow(write))) return { outcome: 'lost', sent: false };
		await logEvent(db, e, step.id, 'cancelled', contact ? 'unsubscribed' : 'contact deleted');
		return { outcome: 'cancelled', sent: false };
	}
	if (contact.archived_at) {
		const write = db
			.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, status='cancelled', next_run_at=NULL, ended_at=datetime('now'), last_error='archived' WHERE id=? AND status = 'active'`)
			.bind(e.id);
		if (!(await changedRow(write))) return { outcome: 'lost', sent: false };
		await logEvent(db, e, step.id, 'cancelled', 'archived');
		return { outcome: 'cancelled', sent: false };
	}

	// 3'. #397: exit goals — checked before every step. The first rule met completes the pass
	//     with completed_reason 'goal:<kind>' (unsubscribe / bounce are the cancel above).
	const rules = parseExitRules(e.exit_rules);
	// #836: an exit goal on a broken segment can't be decided: the automation is paused (the pass
	// stays where it is, nothing runs or is sent) until the goal or the segment is fixed.
	if (rules.some((g) => g.kind === 'segment')) {
		const health = await tickHealth(db, ctx);
		// A goal on a deleted list never fires (false, as before); on a broken segment it is unknown.
		if (rules.some((g) => g.kind === 'segment' && !health.missingGroup(g.list_id) && health.brokenGroup(g.list_id))) {
			return pauseForUnknownRef(db, e, step.id, GOAL_DEAD_REF, DEAD_REF_LABEL, ctx);
		}
	}
	if (rules.length && e.enrolled_at) {
		const kind = await goalHit(db, rules, { contact_id: contact.id, enrolled_at: e.enrolled_at });
		if (kind) {
			const write = db
				.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, status='completed', completed_reason=?, next_run_at=NULL, ended_at=datetime('now') WHERE id=? AND status = 'active'`)
				.bind(`goal:${kind}`, e.id);
			if (!(await changedRow(write))) return { outcome: 'lost', sent: false };
			await logEvent(db, e, step.id, 'exit', `goal:${kind}`);
			return { outcome: 'completed', sent: false, goal: true };
		}
	}

	// 3a. #395: a step added in the builder but never saved valid (ready = 0) holds the
	//     contact — no send, no advance, attempts untouched. Saving the step releases them at
	//     once (automation-write.ts); this re-check is only the backstop.
	if (step.ready === 0) {
		const write = db
			.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, next_run_at = datetime('now', ?), last_error = ? WHERE id = ? AND status = 'active'`)
			.bind(`+${HOLD_RECHECK_SECONDS} seconds`, STEP_NOT_FINISHED, e.id);
		if (!(await changedRow(write))) return { outcome: 'lost', sent: false };
		return { outcome: 'held', sent: false };
	}

	// 3a'. End step: the flow terminates here by design — complete the enrollment.
	if (step.type === 'end') {
		const write = db
			.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, status='completed', next_run_at=NULL, last_step_at=datetime('now'), ended_at=datetime('now') WHERE id=? AND status = 'active'`)
			.bind(e.id);
		if (!(await changedRow(write))) return { outcome: 'lost', sent: false };
		await logEvent(db, e, step.id, 'completed');
		return { outcome: 'completed', sent: false };
	}

	// 3b. Tag-action step: add / remove its tags (#807: several, in one atomic write), then
	//     advance. No campaign/send. Idempotent.
	if (step.type === 'tag') {
		// #806: the tag rows it writes carry this automation to the score queue, and the segment
		// poller is told this automation changed the contact (its own segment start ignores it).
		// Only a restart automation needs it (the others never skip their own starts).
		const restartMode = e.reentry === 'restart';
		const applied = restartMode
			? await withActorScoreSources(db, e.automation_id, () => applyTagAction(db, step, contact.id), stepNow(ctx))
			: await applyTagAction(db, step, contact.id);
		// #807: with the step's switch on, its real changes may start other automations. Fired
		// straight from the committed changes, before anything else can fail: a retry of this step
		// finds every tag already as the step wants it, so `applied` is empty and it fires nothing
		// (the batch is the only write that can report a change). For most targets a second start
		// would also meet the one-running-pass rule (ux_enrollments_active); a restart-mode target
		// would restart instead, and what stops that is the already-applied tags (the retry fires
		// nothing) together with its restart limit (a start within it is ignored).
		if (step.tag_fires_triggers === 1 && (applied.added.length || applied.removed.length)) {
			try {
				await fireTagStepTriggers(db, e, step.id, applied, ctx);
			} catch (err) {
				console.error('tag step trigger failed:', err);
			}
		}
		if (restartMode) await markOwnChange(db, e.automation_id, contact.id, stepNow(ctx));
		await logEvent(db, e, step.id, 'tag', tagAppliedText(applied.added.map((t) => t.name), applied.removed.map((t) => t.name)));
		return { outcome: await advance(db, e, step), sent: false, tagged: true };
	}

	// 3b'. #397: wait-until step — an event (with a timeout and YES / NO lanes), a date /
	//      time, or a send window. Re-evaluated each time the contact comes due.
	if (step.type === 'wait') return runWaitStep(db, e, step, ctx);

	// 3c. Branch (#75): evaluate the condition, record the decision, and route down the
	// labeled child path — or straight past the branch when the chosen path is empty.
	if (step.type === 'branch') {
		const decided = await branchLabel(db, step, e, contact, await tickHealth(db, ctx));
		// #836: a "not" rule on something deleted, or a broken segment: neither lane can be trusted.
		// The automation is paused (this pass stays at the step); it goes on once fixed and resumed.
		if (decided === 'unknown') return pauseForUnknownRef(db, e, step.id, ...unknownReason(parseGateRules(step.gate_rules, { keepUnreadable: true })?.rules), ctx);
		// #395: a misconfigured legacy condition goes NO (like a rule that can't compile) and
		// says so on the enrollment, so it shows in the inspector.
		const label = decided === 'misconfigured' ? 'no' : decided;
		if (decided === 'misconfigured') {
			await db.prepare('UPDATE automation_enrollments SET last_error = ? WHERE id = ?').bind(BRANCH_NOT_CONFIGURED, e.id).run();
		}
		await db
			.prepare(
				`INSERT INTO automation_branch_hits (step_id, enrollment_id, label) VALUES (?, ?, ?)
				 ON CONFLICT(step_id, enrollment_id) DO UPDATE SET label = excluded.label, decided_at = datetime('now')`
			)
			.bind(step.id, e.id, label)
			.run();
		await logEvent(db, e, step.id, 'branch', label);
		return { outcome: await enterLane(db, e, step, label), sent: false };
	}

	// 3d. Action step (#128): act on the contact's membership in ANOTHER automation —
	// enroll them in it, or end their active pass there. No send, no campaign row; the
	// contact advances to the next step in THIS flow immediately afterward, same as a tag
	// step. A pass newly created by `enroll_automation` here has no due enrollment yet, so
	// it is only picked up by the NEXT tick — never processed within this same loop.
	if (step.type === 'action') {
		// #146: goto_step moves the pointer to another step in THIS automation instead of
		// advancing. Any skip (deleted target, jump limit) records why and advances normally.
		if (step.action_kind === 'goto_step') {
			const jump = await runGotoStep(db, step, e, jumpGuard);
			if (jump.lost) return { outcome: 'lost', sent: false };
			// #809: the limit is said in the contact's path (the stored decision label stays the same).
			await recordDecision(db, step.id, e, jump.label, jump.limit ? jumpLimitText(jump.limit === 'pass', jump.limit === 'pass' ? MAX_JUMPS_PER_PASS : MAX_JUMPS_PER_TICK) : undefined);
			if (jump.target) return { outcome: 'advanced', sent: false, action: 'jumped' };
			return { outcome: await advance(db, e, step), sent: false, action: 'skipped' };
		}
		// #207: add/move/remove the contact's pipeline card, then continue like any action.
		if (step.action_kind === 'pipeline_move' || step.action_kind === 'pipeline_remove') {
			// #806: own change, like a tag step (the stage trigger itself skips its own moves).
			const restartMode = e.reentry === 'restart';
			const pl = restartMode ? await withActorScoreSources(db, e.automation_id, () => runPipelineStep(db, step, e), stepNow(ctx)) : await runPipelineStep(db, step, e);
			if (restartMode && !pl.startsWith('skipped')) await markOwnChange(db, e.automation_id, contact.id, stepNow(ctx));
			await recordDecision(db, step.id, e, pl);
			return { outcome: await advance(db, e, step), sent: false, action: pl.startsWith('skipped') ? 'skipped' : 'pipeline' };
		}
		// #810: Notify someone / Send a webhook / Update a field.
		if (step.action_kind === 'notify' || step.action_kind === 'webhook' || step.action_kind === 'update_field') {
			return runConfiguredAction(db, cfg, e, step, contact, ctx);
		}
		// #460: set / clear the contact's engagement tier override. Runs for an unsubscribed
		// contact in a subscription_changed automation too (the override wins over
		// unsubscribed-cold).
		if (step.action_kind === 'set_tier') {
			const t = await runSetTierStep(db, step, e);
			if (e.reentry === 'restart' && !t.startsWith('skipped')) await markOwnChange(db, e.automation_id, contact.id, stepNow(ctx)); // #806
			await recordDecision(db, step.id, e, t);
			return { outcome: await advance(db, e, step), sent: false, action: t.startsWith('skipped') ? 'skipped' : 'tier' };
		}
		// #467: add / take away points on one of the contact's scores (an `automation` ledger row).
		if (step.action_kind === 'adjust_score') {
			const t = await runAdjustScoreStep(db, step, e);
			if (e.reentry === 'restart' && !t.startsWith('skipped')) await markOwnChange(db, e.automation_id, contact.id, stepNow(ctx)); // #806
			await recordDecision(db, step.id, e, t);
			return { outcome: await advance(db, e, step), sent: false, action: t.startsWith('skipped') ? 'skipped' : 'score' };
		}
		const label = await runActionStep(db, step, e, ctx);
		await recordDecision(db, step.id, e, label);
		const endAllCount = endAllAutomationsCount(label);
		const action: 'enrolled' | 'ended' | 'skipped' =
			label === 'enrolled' ? 'enrolled' : label === 'ended' || endAllCount !== null ? 'ended' : 'skipped';
		return { outcome: await advance(db, e, step), sent: false, action, actionCount: endAllCount ?? 1 };
	}

	// 4'. #444: never email an unsubscribed contact — the pass ends here instead.
	if (unsubscribedRun) {
		const write = db
			.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, status='completed', next_run_at=NULL, last_step_at=datetime('now'), ended_at=datetime('now') WHERE id=? AND status = 'active'`)
			.bind(e.id);
		if (!(await changedRow(write))) return { outcome: 'lost', sent: false };
		await logEvent(db, e, step.id, 'completed', SKIPPED_EMAIL_UNSUBSCRIBED);
		return { outcome: 'completed', sent: false };
	}

	// 4. The one campaign row for this step, if it exists yet (created below, after the holds).
	// 5. Guard: if an `accepted` recipient row already exists for THIS visit of this step —
	//    same pass (enrollment_id) and same jump_count (a go-to loop back here bumps it, #395)
	//    — the send happened on a prior (crashed) tick → just advance, don't re-send. A row
	//    from before migration 0099 has no enrollment_id: it still counts, but only for the
	//    contact's first pass through this automation (the pre-#395 behaviour), so a second
	//    pass ('multiple' re-entry) gets the email. #731: checked before the "Finish setup"
	//    holds, so a send that already went out is advanced, never held. A step with no
	//    campaign row yet has no recipients, so there is nothing to check.
	const visit = e.jump_count ?? 0;
	//    (#887: one read with the automation's topic, used in 5b, to spare a query per email.)
	const about = await db
		.prepare(`SELECT (SELECT id FROM campaigns WHERE automation_step_id = ?1 LIMIT 1) AS campaign_id, topic_list_id FROM automations WHERE id = ?2`)
		.bind(step.id, e.automation_id)
		.first<{ campaign_id: number | null; topic_list_id: number | null }>();
	const existingCampaign = about?.campaign_id ? { id: about.campaign_id } : null;
	if (existingCampaign) {
		const alreadySent = await db
			.prepare(
				`SELECT id FROM recipients
				 WHERE campaign_id = ? AND contact_id = ? AND status = 'accepted'
				   AND ((enrollment_id = ? AND COALESCE(enrollment_visit, 0) = ?)
				     OR (enrollment_id IS NULL
				         AND ? = (SELECT MIN(p.id) FROM automation_enrollments p WHERE p.automation_id = ? AND p.contact_id = ?)))
				 LIMIT 1`
			)
			.bind(existingCampaign.id, contact.id, e.id, visit, e.id, e.automation_id, contact.id)
			.first<{ id: number }>();
		if (alreadySent) return { outcome: await advance(db, e, step), sent: false };

		// 5'''. #806: the resend limit (restart only). This automation already sent the contact this
		//       step (either A/B variant, any earlier pass) within `resend_guard_days` → skip it and
		//       continue. The firm stop for a flow that feeds itself (an open restarts it, the first
		//       email goes out again) and for a restart landing while the old pass was sending.
		const guardDays = e.reentry === 'restart' ? (e.resend_guard_days ?? RESEND_GUARD_DEFAULT) : 0;
		if (guardDays > 0) {
			const since = sqliteUtc(new Date(stepNow(ctx).getTime() - guardDays * 86_400_000));
			const prior = await db
				.prepare(
					`SELECT id, t AS at FROM (
					   SELECT r.id, COALESCE(r.sent_at, (SELECT MAX(v.at) FROM automation_enrollment_events v
					                                     WHERE v.enrollment_id = r.enrollment_id AND v.step_id = ? AND v.kind = 'sent')) AS t
					   FROM recipients r
					   WHERE r.campaign_id = ? AND r.contact_id = ? AND r.status = 'accepted'
					     AND r.enrollment_id IS NOT NULL AND r.enrollment_id != ?)
					 WHERE t >= ? ORDER BY t DESC, id DESC LIMIT 1`
				)
				.bind(step.id, existingCampaign.id, contact.id, e.id, since)
				.first<{ id: number; at: string }>();
			if (prior?.at) {
				const days = Math.max(0, Math.floor((stepNow(ctx).getTime() - Date.parse(`${prior.at.replace(' ', 'T')}Z`)) / 86_400_000));
				// The skip line names the send it stands in for: a following "opens / clicks the
				// previous email" wait reads that email (latestPassEmail in automation-flow.ts).
				await logEvent(db, e, step.id, 'skipped', resendSkippedText(days), { recipientId: prior.id, at: sqliteUtc(stepNow(ctx)) });
				return { outcome: await advance(db, e, step), sent: false };
			}
		}
	}

	// 5'. #812: an email that still holds starter text marked for the author (`[[EDIT ME: …]]`, read
	//     in the rendered text) is never sent: the pass is held here with its own reason, one timeline
	//     line, re-checked like a setup hold, and failed after SETUP_HOLD_MAX_HOURS of it. Saving the
	//     step releases the pass (markReady).
	if (emailStepMarker(step)) {
		const at = stepNow(ctx);
		const since = await db
			.prepare(
				`SELECT (julianday(?) - julianday(MIN(at))) * 24 AS hours FROM automation_enrollment_events
				 WHERE enrollment_id = ? AND step_id = ? AND kind = 'held' AND detail = ?
				   AND id > COALESCE((SELECT MAX(id) FROM automation_enrollment_events WHERE enrollment_id = ? AND NOT (kind = 'held' AND COALESCE(detail, '') = ?)), 0)`
			)
			.bind(sqliteUtc(at), e.id, step.id, EDIT_MARKER_HOLD, e.id, EDIT_MARKER_HOLD)
			.first<{ hours: number | null }>();
		if (since?.hours == null) await logEvent(db, e, step.id, 'held', EDIT_MARKER_HOLD, { at: sqliteUtc(at) });
		else if (since.hours >= SETUP_HOLD_MAX_HOURS) {
			const write = db
				.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, status='failed', next_run_at=NULL, last_error=?, ended_at=datetime('now') WHERE id=? AND status = 'active'`)
				.bind(EDIT_MARKER_FAILED, e.id);
			if (!(await changedRow(write))) return { outcome: 'lost', sent: false };
			await logEvent(db, e, step.id, 'failed', EDIT_MARKER_FAILED, { at: sqliteUtc(at) });
			return { outcome: 'failed', sent: false };
		}
		const write = db
			.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, next_run_at = datetime('now', ?), last_error = ? WHERE id = ? AND status = 'active'`)
			.bind(`+${HOLD_RECHECK_SECONDS} seconds`, EDIT_MARKER_HOLD, e.id);
		if (!(await changedRow(write))) return { outcome: 'lost', sent: false };
		return { outcome: 'held', sent: false };
	}

	// 5''. #731: "Finish setup" holds. No sending provider configured yet, or no From for this
	//      step (its own, else Settings → General → Default From, else POSTMARK_FROM): nothing is
	//      sent and the pass is held at this step like an unfinished step (3a) — re-checked every
	//      HOLD_RECHECK_SECONDS, `attempts` untouched (never burns the retry budget), the reason in
	//      last_error. A step with its own From and a configured provider never reaches either hold.
	//      Bounded: held this way for SETUP_HOLD_MAX_HOURS since the first such hold → failed.
	let from = step.from_email ?? '';
	if (!from.trim()) {
		if (ctx.standInFrom === undefined) {
			ctx.standInFrom = (await getSettings(db)).default_from?.trim() || cfg.envFrom?.trim() || '';
		}
		from = ctx.standInFrom;
	}
	const setupHold = !cfg.provider && !cfg.token?.trim() ? FINISH_SETUP_SENDING : !from.trim() ? FINISH_SETUP_FROM : null;
	if (setupHold) {
		const since = await setupHoldSince(db, e.id, step.id);
		if (since === null || e.last_error !== setupHold) await logEvent(db, e, step.id, 'held', setupHold);
		if (since !== null && since.hours >= SETUP_HOLD_MAX_HOURS) {
			const errMsg = setupHold === FINISH_SETUP_SENDING ? SETUP_HOLD_FAILED_SENDING : SETUP_HOLD_FAILED_FROM;
			const write = db
				.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, status='failed', next_run_at=NULL, last_error=?, ended_at=datetime('now') WHERE id=? AND status = 'active'`)
				.bind(errMsg, e.id);
			if (!(await changedRow(write))) return { outcome: 'lost', sent: false };
			await logEvent(db, e, step.id, 'failed', errMsg);
			return { outcome: 'failed', sent: false };
		}
		const write = db
			.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, next_run_at = datetime('now', ?), last_error = ? WHERE id = ? AND status = 'active'`)
			.bind(`+${HOLD_RECHECK_SECONDS} seconds`, setupHold, e.id);
		if (!(await changedRow(write))) return { outcome: 'lost', sent: false };
		return { outcome: 'held', sent: false };
	}
	const sendStep = from === step.from_email ? step : { ...step, from_email: from };

	if (ctx.signature === undefined) ctx.signature = await getSignature(db);
	const campaignId = existingCampaign?.id ?? (await getOrCreateStepCampaign(db, e.automation_id, sendStep, ctx.signature));

	// 5b. #414: the automation's topic — a contact who opted out of it on the preference page
	//     skips the email (no send) and the flow continues.
	if (about?.topic_list_id && (await contactOptedOut(db, contact.id, about.topic_list_id))) {
		await db.prepare('UPDATE automation_enrollments SET last_error = ? WHERE id = ?').bind(TOPIC_OPTED_OUT, e.id).run();
		return { outcome: await advance(db, e, step), sent: false };
	}

	// 5'. #397: frequency cap (Settings → Automations) — hold the email, with the reason in
	//     last_error, until the contact's oldest counted automation email ages out of the window.
	if (ctx.cap.per_day || ctx.cap.per_week) {
		const hold = await frequencyHold(db, contact.id, ctx.cap, stepNow(ctx)); // #811: the step's clock
		if (hold) {
			if (!(e.last_error ?? '').startsWith(FREQUENCY_CAP_PREFIX)) await logEvent(db, e, step.id, 'held', hold.reason);
			const write = db.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, next_run_at = ?, last_error = ? WHERE id = ? AND status = 'active'`).bind(hold.until, hold.reason, e.id);
			if (!(await changedRow(write))) return { outcome: 'lost', sent: false };
			return { outcome: 'held', sent: false };
		}
	}

	// 6. Send the step. #398: while an A/B test runs, the pass gets variant A (the step's own
	//    copy) or B (ab_subject, and ab_preheader / ab_body_md when set) by a stable hash.
	const variant = step.ab_enabled && step.ab_subject ? abVariantFor(e.id, step.id) : null;
	const { html, text } = variant === 'b' ? renderVariantBody(step, ctx.signature) : renderStepBody(step, ctx.signature);
	const subject = variant === 'b' ? step.ab_subject! : step.subject;
	const recipient: SendableRecipient = {
		id: contact.id,
		email: contact.email,
		name: contact.name,
		first_name: contact.first_name,
		last_name: contact.last_name,
		company: contact.company,
		tags: contact.tags,
		meta: contact.meta
	};

	// #836: right before the provider call, the automation must still be active (a delete or an
	// undecidable rule may have paused it during this tick). Paused → the pass is released, due
	// again at once, and runs when the automation is resumed.
	// #887: the same read says whether an earlier try already claimed this visit.
	const claimKey = { enrollmentId: e.id, stepId: step.id, visit };
	const live = await db
		.prepare(
			`SELECT (SELECT done FROM automation_step_runs WHERE enrollment_id = ?1 AND step_id = ?2 AND visit = ?3) AS claim
			 FROM automations WHERE id = ?4 AND status = 'active'`
		)
		.bind(e.id, step.id, visit, e.automation_id)
		.first<{ claim: number | null }>();
	if (!live) {
		await db.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, next_run_at = datetime('now') WHERE id = ? AND status = 'active'`).bind(e.id).run();
		ctx.paused.add(e.automation_id); // its other due passes this tick are skipped, their slots refilled
		return { outcome: 'held', sent: false };
	}
	// #887: an earlier try that sent it and saved that moves on; one that never finished, or stopped
	// on an unknown outcome, stops the pass (it may have been sent): the email is never sent again on
	// its own.
	if (live.claim === 1) return { outcome: await advance(db, e, step), sent: false };
	if (live.claim !== null) return stopMaybeSent(db, e, claimKey, EMAIL_SEND_UNFINISHED);

	// #887: the visit is claimed at the provider call itself (claimedProvider), so an error before the
	// call leaves no claim. No provider = the Postmark adapter the send path would build.
	const { provider, attempt } = claimedProvider(cfg.provider ?? postmarkProvider({ token: cfg.token, broadcast: cfg.stream, transactional: cfg.stream }), () =>
		claimEmailVisit(db, { ...claimKey, automationId: e.automation_id, at: sqliteUtc(stepNow(ctx)) })
	);
	const dropErrorRow = () => db.prepare(`DELETE FROM recipients WHERE campaign_id = ? AND contact_id = ? AND status = 'error'`).bind(campaignId, contact.id);
	let res: Pick<Awaited<ReturnType<typeof sendCampaignEmail>>, 'accepted' | 'results'>;
	try {
		res = await sendCampaignEmail(db, {
			provider,
			secret: cfg.secret,
			baseUrl: cfg.baseUrl,
			campaignId,
			recipients: [recipient],
			subject,
			htmlTemplate: html,
			textTemplate: text,
			from,
			stream: cfg.stream,
			trackOpens: true,
			trackLinks: 'HtmlAndText',
			unsubscribe: true,
			replyToInbound: cfg.inboundAddress,
			enrollment: { id: e.id, visit },
			abVariant: variant ?? undefined,
			...(ctx.fixedNow ? { sentAt: sqliteUtc(ctx.fixedNow) } : {}) // #806: else send.ts stamps the real time
		});
	} catch (err) {
		// #887: it threw before the provider was called: nothing was sent, retried like any error.
		if (!attempt.called && !attempt.claimFailed) throw err;
		console.error('automation email send threw:', String(err).slice(0, 200));
		if (attempt.called) ctx.unclearSteps.add(step.id);
		// The provider clearly refused it: nothing was sent, whatever failed after that.
		const refused = attempt.result && attempt.result.ErrorCode !== 0 && !outcomeUnknown(attempt.result) ? attempt.result : null;
		// It was accepted and that is saved: carry on as sent. Not saved, or that can't be read either:
		// it may have been sent.
		const saved = attempt.called && !refused && (await db
			.prepare(
				`SELECT 1 AS ok FROM recipients WHERE campaign_id = ? AND contact_id = ? AND status = 'accepted' AND enrollment_id = ? AND COALESCE(enrollment_visit, 0) = ? LIMIT 1`
			)
			.bind(campaignId, contact.id, e.id, visit)
			.first()
			.catch(() => null));
		if (refused || attempt.claimFailed) res = { accepted: 0, results: refused ? [refused] : [] };
		else if (saved) res = { accepted: 1, results: attempt.result ? [attempt.result] : [] };
		else return stopMaybeSent(db, e, claimKey, EMAIL_MAYBE_SENT);
	}

	if (attempt.claimFailed) {
		// Nothing was sent: retried like any error, with a reason that doesn't blame the provider.
		await db.batch([dropErrorRow(), emailClaimRelease(db, claimKey)]).catch(() => null);
		return { outcome: await failTransient(db, e, EMAIL_NOT_STARTED), sent: false };
	}
	if (attempt.claim !== null && attempt.claim !== 'claimed') {
		// Another tick took this visit between the read above and the call: nothing was sent here.
		await dropErrorRow().run();
		if (attempt.claim === 'gone') return { outcome: 'lost', sent: false };
		if (attempt.claim === 'done') return { outcome: await advance(db, e, step), sent: false };
		return stopMaybeSent(db, e, claimKey, EMAIL_SEND_UNFINISHED);
	}

	if (res.accepted === 1) {
		await db.batch([emailClaimDone(db, claimKey), bumpCampaignSent(db, campaignId)]);
		await logEvent(db, e, step.id, 'sent', variant ? `${subject} (variant ${variant.toUpperCase()})` : subject);
		// #811: the test recipient allowlist held it back: recorded as sent, so the flow carries on.
		if (isHeldMessageId(res.results?.[0]?.MessageID)) await logEvent(db, e, step.id, 'note', HELD_TIMELINE_TEXT);
		if ((e.last_error ?? '').startsWith(FREQUENCY_CAP_PREFIX) || isFinishSetupMessage(e.last_error)) {
			await db.prepare('UPDATE automation_enrollments SET last_error = NULL WHERE id = ?').bind(e.id).run();
		}
		return { outcome: await advance(db, e, step), sent: true };
	}

	// #887: the runtime takes no more requests in this run (nothing left the Worker): the claim is
	// given back and this tick's email steps wait for the next heartbeat, no attempt used up.
	if (attempt.called && neverCalledOut(res.results?.[0])) {
		await db.batch([dropErrorRow(), emailClaimRelease(db, claimKey)]);
		ctx.noMoreSends = true;
		return releaseHeldSend(db, e);
	}

	// #887: not accepted, but not proven unsent either (a timeout, a dropped connection, a server
	// error, "may have been sent"): the pass stops here, the error row stays as the record, nothing is
	// sent again. (Provider not called: nothing was sent, handled like a refusal below.)
	if (attempt.called && outcomeUnknown(res.results?.[0])) {
		ctx.unclearSteps.add(step.id);
		return stopMaybeSent(db, e, claimKey, EMAIL_MAYBE_SENT);
	}

	// 7. Failure. sendCampaignEmail inserted an 'error' recipient row; drop it so the
	//    guard (step 5) and stats don't treat the failed attempt as a real send. The provider
	//    refused it, so nothing went out: the claim is given back for the retry (#887).
	await db.batch([dropErrorRow(), emailClaimRelease(db, claimKey)]);

	const code = res.results[0]?.ErrorCode ?? -1;
	if (HARD_ERROR_CODES.has(code) || res.results[0]?.Permanent === true) {
		const errMsg = (res.results[0]?.Message ?? `Postmark error ${code}`).slice(0, 300);
		const write = db
			.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, status='failed', next_run_at=NULL, last_error=?, ended_at=datetime('now') WHERE id=? AND status = 'active' AND current_step_id = ?`)
			.bind(errMsg, e.id, step.id);
		if (!(await changedRow(write))) return { outcome: 'lost', sent: false };
		await logEvent(db, e, step.id, 'failed', errMsg);
		return { outcome: 'failed', sent: false };
	}

	const postmarkMsg = res.results[0]?.Message;
	return { outcome: await failTransient(db, e, postmarkMsg ?? undefined), sent: false };
}

/** #887: an email step whose outcome is unknown: the pass is failed with the reason (the owner
 *  checks the sending service and may Retry), and its claim is kept as stopped, so no later tick
 *  sends it again. Only while the pass is still at that step: a cancel, or a step delete that moved
 *  it, wins, and the timeline then says the email may have been sent. */
async function stopMaybeSent(
	db: D1Database,
	e: DueRow,
	claimKey: { enrollmentId: number; stepId: number; visit: number },
	reason: string
): Promise<{ outcome: Outcome; sent: boolean }> {
	const [w] = await db.batch([
		db
			.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, status='failed', next_run_at=NULL, last_error=?, ended_at=datetime('now') WHERE id=? AND status = 'active' AND current_step_id = ?`)
			.bind(reason, e.id, claimKey.stepId),
		emailClaimStopped(db, claimKey)
	]);
	if (!w.meta?.changes) {
		if (reason === EMAIL_MAYBE_SENT) await logEvent(db, e, claimKey.stepId, 'note', EMAIL_MAYBE_SENT_MOVED);
		return { outcome: 'lost', sent: false };
	}
	await logEvent(db, e, claimKey.stepId, 'failed', reason);
	return { outcome: 'failed', sent: false };
}

/** #887: give back a pass whose email could not be sent in this run (`TickCtx.noMoreSends`): due as it
 *  was, so it keeps its place and still shows as late; attempts untouched. */
async function releaseHeldSend(db: D1Database, e: DueRow): Promise<{ outcome: Outcome; sent: boolean }> {
	const write = db
		.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, next_run_at = ? WHERE id = ? AND status = 'active' AND current_step_id IS ?`)
		.bind(e.next_run_at ?? sqliteUtc(new Date()), e.id, e.current_step_id);
	return { outcome: (await changedRow(write)) ? 'held' : 'lost', sent: false };
}

/**
 * Transient-failure handling: bump the attempts counter and re-arm the enrollment to
 * retry soon, or give up once the cap is hit. Shared by the in-band transient path
 * (Postmark returned a soft error) and the tick loop's catch (the send threw).
 * Optional `errMsg` is stored in last_error (truncated to 300 chars).
 * #887: only while the pass is still at the step this tick claimed. An error just after a jump
 * (or any move) leaves the pass at its new step with that step's own wait, never a 10 minute retry.
 */
async function failTransient(db: D1Database, e: DueRow, errMsg?: string): Promise<Outcome> {
	const attempts = e.attempts + 1;
	const truncMsg = errMsg !== undefined ? errMsg.slice(0, 300) : undefined;
	const at = `WHERE id=? AND status = 'active' AND current_step_id IS ?`;
	if (attempts >= MAX_ATTEMPTS) {
		if (truncMsg !== undefined) {
			const write = db
				.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, status='failed', attempts=?, next_run_at=NULL, last_error=?, ended_at=datetime('now') ${at}`)
				.bind(attempts, truncMsg, e.id, e.current_step_id);
			if (!(await changedRow(write))) return 'lost';
		} else {
			const write = db
				.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, status='failed', attempts=?, next_run_at=NULL, ended_at=datetime('now') ${at}`)
				.bind(attempts, e.id, e.current_step_id);
			if (!(await changedRow(write))) return 'lost';
		}
		await logEvent(db, e, e.current_step_id, 'failed', truncMsg ?? 'attempts exhausted');
		return 'failed';
	}
	if (truncMsg !== undefined) {
		const write = db
			.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, attempts=?, next_run_at=datetime('now', ?), last_error=? ${at}`)
			.bind(attempts, `+${RETRY_DELAY_SECONDS} seconds`, truncMsg, e.id, e.current_step_id);
		if (!(await changedRow(write))) return 'lost';
	} else {
		const write = db
			.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, attempts=?, next_run_at=datetime('now', ?) ${at}`)
			.bind(attempts, `+${RETRY_DELAY_SECONDS} seconds`, e.id, e.current_step_id);
		if (!(await changedRow(write))) return 'lost';
	}
	return 'retried';
}

/** Point the enrollment at `step`, scheduled after its delay. Resets attempts.
 *  #119: a `weekday_only` step computes its due instant in JS (now + delay, shifted off
 *  a weekend) and binds it as a literal timestamp instead of the SQL modifier.
 *  The timezone is read only when that flag is set. */
async function goToStep(db: D1Database, e: DueRow, step: StepRow): Promise<boolean> {
	// #397: moving the pointer ends any wait in progress and appends `reached` to the timeline.
	// #802: only while the pass is still active — a cancel that landed mid-step sticks (false).
	// #887: and only while it is still at the step this tick claimed: a step delete that moved it
	// meanwhile wins (the pass stays where the delete put it).
	const dueLiteral = await weekdayDueUtc(db, step.delay_before_seconds ?? 0, step.weekday_only);
	let res: D1Result;
	if (dueLiteral) {
		res = await db
			.prepare(
				`UPDATE automation_enrollments
				 SET claimed_until = NULL, current_step_id=?, next_run_at=?,
				     last_step_at=datetime('now'), attempts=0, wait_started_at=NULL
				 WHERE id=? AND status = 'active' AND current_step_id IS ?`
			)
			.bind(step.id, dueLiteral, e.id, e.current_step_id)
			.run();
	} else {
		res = await db
			.prepare(
				`UPDATE automation_enrollments
				 SET claimed_until = NULL, current_step_id=?, next_run_at=datetime('now', ?),
				     last_step_at=datetime('now'), attempts=0, wait_started_at=NULL
				 WHERE id=? AND status = 'active' AND current_step_id IS ?`
			)
			.bind(step.id, `+${Math.max(0, step.delay_before_seconds ?? 0)} seconds`, e.id, e.current_step_id)
			.run();
	}
	if (!res.meta?.changes) return false;
	await logEvent(db, e, step.id, 'reached');
	return true;
}

/** Route into a branch / wait lane (#75, #397): its first step, or — an empty lane — straight
 *  on after the step (re-join). */
async function enterLane(db: D1Database, e: DueRow, step: StepRow, label: 'yes' | 'no'): Promise<Outcome> {
	const child = await db
		.prepare(
			`SELECT ${STEP_COLS} FROM automation_steps
			 WHERE parent_step_id = ? AND branch_label = ? ORDER BY position LIMIT 1`
		)
		.bind(step.id, label)
		.first<StepRow>();
	if (child) return (await goToStep(db, e, child)) ? 'advanced' : 'lost';
	return advance(db, e, step);
}

function sqlMs(s: string): number {
	return Date.parse(`${s.replace(' ', 'T')}Z`);
}

/**
 * #397: a wait-until step. The first time the contact is evaluated here stamps
 * `wait_started_at`; then:
 *   delay  — (#625) wait_started_at + seconds (weekdays_only: a weekend → Monday, same
 *            time) reached → continue; else wake then. No lanes.
 *   event  — happened → YES lane; timeout passed → NO lane; else re-check every
 *            WAIT_POLL_SECONDS (and exactly at the timeout). Opened / clicked with no
 *            email sent in this pass → NO lane at once ("no previous email, skipped").
 *   field_date — (#627) the contact's date field ± offset; see below.
 *   rules  — (#626) the contact matches the rule set → YES lane; the optional time limit
 *            passed → NO lane; else re-check every WAIT_POLL_SECONDS. No limit = wait until
 *            they match.
 *   date   — target reached → continue; else wake at the target.
 *   window — inside the window → continue; else wake when it next opens.
 * A config that can't be read continues (activation refuses an unconfigured wait).
 */
async function runWaitStep(db: D1Database, e: DueRow, step: StepRow, ctx: TickCtx): Promise<{ outcome: Outcome; sent: boolean }> {
	const w = parseWait(step.wait_config ?? null, { keepUnreadable: true }); // #867: an entry that is not a condition pauses, never dropped
	if (!w) {
		await logEvent(db, e, step.id, 'wait', 'not configured — continued');
		return { outcome: await advance(db, e, step), sent: false };
	}
	const now = stepNow(ctx); // #806: the real time at this step, unless a caller injected a clock
	let started = e.wait_started_at ?? null;
	// #809: the length this contact waits. Stamped when the wait starts, so an edit of the step's
	// length later leaves them on theirs ("Keep their original wait") unless the editor applies
	// the new one. NULL (a pass that started waiting before #809) = the step's own length.
	let length = e.wait_length_seconds ?? waitLengthSeconds(w);
	if (!started) {
		started = sqliteUtc(now);
		length = waitLengthSeconds(w);
		const stamp = db
			.prepare(`UPDATE automation_enrollments SET wait_started_at = ?, wait_length_seconds = ?, wait_skip_by = NULL, wait_skip_at = NULL WHERE id = ? AND status = 'active' AND current_step_id = ?`)
			.bind(started, length, e.id, step.id);
		if (!(await changedRow(stamp))) return { outcome: 'lost', sent: false };
	}
	// #811: a "Skip this wait" pressed after the tick read this pass (before its claim) is seen here.
	const flag = await db.prepare('SELECT wait_skip_by, wait_skip_at FROM automation_enrollments WHERE id = ?').bind(e.id).first<{ wait_skip_by: string | null; wait_skip_at: string | null }>();
	if (flag) {
		e.wait_skip_by = flag.wait_skip_by;
		e.wait_skip_at = flag.wait_skip_at;
	}
	// #811: parking never buries a skip: when the flag is set by the time this write runs, the
	// pass is due now instead (decided inside the write, no read-then-write gap). `holdSkip` = the
	// skip itself is holding the pass (a click still settling): keep the wake time.
	// #886: parking follows a good read, so earlier passing read errors no longer count.
	// #887: only while the pass is still at this wait: a step delete that moved it wins.
	const park = async (until: Date, holdSkip = false) => {
		const write = holdSkip
			? db.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, attempts = 0, next_run_at = ? WHERE id = ? AND status = 'active' AND current_step_id = ?`).bind(sqliteUtc(until), e.id, step.id)
			: db
					.prepare(
						`UPDATE automation_enrollments SET claimed_until = NULL, attempts = 0, next_run_at = CASE WHEN wait_skip_by IS NOT NULL THEN ?2 ELSE ?1 END WHERE id = ?3 AND status = 'active' AND current_step_id = ?4`
					)
					.bind(sqliteUtc(until), sqliteUtc(now), e.id, step.id);
		return { outcome: ((await changedRow(write)) ? 'waiting' : 'lost') as Outcome, sent: false };
	};

	// The lane taken is also a yes / no hit, so the canvas lane percentages work as for a branch.
	const hit = async (label: 'yes' | 'no') =>
		db
			.prepare(
				`INSERT INTO automation_branch_hits (step_id, enrollment_id, label) VALUES (?, ?, ?)
				 ON CONFLICT(step_id, enrollment_id) DO UPDATE SET label = excluded.label, decided_at = datetime('now')`
			)
			.bind(step.id, e.id, label)
			.run();

	// #811: "Skip this wait" on a wait in progress. The waiting ends at the moment it was pressed,
	// but the wait's own check runs first, exactly as at a real time-out: an event or rules wait
	// takes its YES lane when the thing already happened, an activity wait counts what happened
	// before the skip (a click or visit still inside its settle time holds the pass until it
	// settles, then decides), else the time-out lane. A date field wait keeps its rule for a
	// missing date; every other kind continues. The flag is cleared (changed-row check) before
	// the pass moves, so it is acted on once.
	if (e.wait_started_at && e.wait_skip_by) {
		const who = e.wait_skip_by;
		const skipAt = e.wait_skip_at ? new Date(sqlMs(e.wait_skip_at)) : now;
		const lanes = waitLaneLabels(w);
		let decision: { lane: 'yes' | 'no'; why: string } | { lane: 'continue'; why: string } | { lane: 'exit'; why: string } | null = null;
		if (w.mode === 'rules') {
			// #836: undecidable rules (see rule-health.ts): the automation is paused, no lane taken.
			if (w.rules && (await ruleSetUnknownRef(db, w.rules.rules, await tickHealth(db, ctx)))) return pauseForUnknownRef(db, e, step.id, ...unknownReason(w.rules.rules), ctx);
			const since = w.since_start === true ? started : undefined;
			const { pass } = w.rules ? await evaluateRules(db, e.contact_id, w.rules, { stepId: step.id, enrollmentId: e.id, since, health: await tickHealth(db, ctx) }) : { pass: false };
			decision = pass ? { lane: 'yes', why: 'conditions met' } : { lane: 'no', why: 'conditions not met' };
		} else if (w.mode === 'event') {
			const noEmail = (w.event === 'opened' || w.event === 'clicked') && (await latestPassEmail(db, e.id)) === null;
			const happened = !noEmail && (await waitEventHappened(db, w, e, started, sqliteUtc(skipAt)));
			decision = happened ? { lane: 'yes', why: `${w.event}` } : { lane: 'no', why: noEmail ? 'no previous email' : `not ${w.event}` };
		} else if (w.mode === 'activity') {
			const check = await activityWaitCheck(db, w, e.contact_id, started, now, skipAt);
			if (check.did) decision = { lane: 'yes', why: `did something (${check.did})` };
			else if (check.recheckAt) {
				// A click or visit before the skip is still inside its settle time: hold until it
				// settles (the path says so once), then decide.
				const seen = await db
					.prepare(`SELECT 1 FROM automation_enrollment_events WHERE enrollment_id = ? AND kind = 'note' AND detail = ? AND at >= ? LIMIT 1`)
					.bind(e.id, SKIP_SETTLING_TEXT, e.wait_skip_at ?? sqliteUtc(skipAt))
					.first();
				if (!seen) await logEvent(db, e, step.id, 'note', SKIP_SETTLING_TEXT, { at: sqliteUtc(now) });
				return await park(new Date(Math.max(check.recheckAt.getTime(), now.getTime() + 1000)), true);
			} else decision = { lane: 'no', why: 'did nothing' };
		} else if (w.mode === 'field_date') {
			ctx.tz ??= await getTimezone(db);
			const row = await db.prepare('SELECT meta FROM contacts WHERE id = ?').bind(e.contact_id).first<{ meta: string | null }>();
			let value: unknown = null;
			try {
				value = (JSON.parse(row?.meta ?? '{}') ?? {})[w.field ?? ''];
			} catch {
				/* malformed meta — missing */
			}
			const missing = !fieldDateTarget(w, value, ctx.tz);
			// #812: with the "Too late" lane, a missing date takes it; else the skip counts as on time.
			if (w.if_passed === 'lane') decision = missing ? { lane: 'no', why: 'date missing or unreadable' } : { lane: 'yes', why: 'date treated as reached' };
			else decision = missing && w.if_passed === 'exit' ? { lane: 'exit', why: 'date missing or unreadable' } : { lane: 'continue', why: missing ? 'date missing or unreadable' : 'date treated as reached' };
		} else {
			decision = { lane: 'continue', why: w.mode === 'window' ? 'send window not waited for' : 'time treated as passed' };
		}
		const clear = db
			.prepare(`UPDATE automation_enrollments SET wait_skip_by = NULL, wait_skip_at = NULL WHERE id = ? AND status = 'active' AND wait_skip_by IS NOT NULL`)
			.bind(e.id);
		if (!(await changedRow(clear))) return { outcome: 'lost', sent: false };
		const by = `skipped by ${who}`;
		if (decision.lane === 'yes' || decision.lane === 'no') {
			await hit(decision.lane);
			await logEvent(db, e, step.id, 'wait', `${by}, took «${lanes[decision.lane]}» (${decision.why})`);
			return { outcome: await enterLane(db, e, step, decision.lane), sent: false };
		}
		if (decision.lane === 'exit') {
			const write = db
				.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, status='completed', completed_reason=?, next_run_at=NULL, ended_at=datetime('now') WHERE id=? AND status = 'active'`)
				.bind(FIELD_DATE_EXIT_REASON, e.id);
			if (!(await changedRow(write))) return { outcome: 'lost', sent: false };
			await logEvent(db, e, step.id, 'exit', `${by}: ${decision.why}, ended`);
			return { outcome: 'completed', sent: false };
		}
		await logEvent(db, e, step.id, 'wait', `${by}, continued (${decision.why})`);
		return { outcome: await advance(db, e, step), sent: false };
	}

	if (w.mode === 'delay') {
		// #625: a set period of time from when the contact reached the step; weekdays_only moves a
		// Saturday / Sunday result to Monday at the same local time.
		let target = new Date(sqlMs(started) + (length ?? w.seconds ?? WAIT_DELAY_DEFAULT) * 1000);
		if (w.weekdays_only) {
			ctx.tz ??= await getTimezone(db);
			target = applyWeekdayOnly(target, ctx.tz);
		}
		if (now.getTime() >= target.getTime()) {
			await logEvent(db, e, step.id, 'wait', 'time passed');
			return { outcome: await advance(db, e, step), sent: false };
		}
		return park(target);
	}

	if (w.mode === 'rules') {
		// #626: until the contact matches the rule set (the Condition step's evaluator; a rule that
		// can't compile counts false). Time limit set → "Timed out" at the deadline; none → wait
		// until they match, re-checked every WAIT_POLL_SECONDS.
		// #809: with "Only count what happens after the wait starts", rules about what the contact
		// did only see activity after `started`.
		// #836: undecidable rules (a "not" rule on something deleted, or a broken segment): the
		// automation is paused, so neither "conditions met" nor a time-out sends it down a lane.
		if (w.rules && (await ruleSetUnknownRef(db, w.rules.rules, await tickHealth(db, ctx)))) return pauseForUnknownRef(db, e, step.id, ...unknownReason(w.rules.rules), ctx);
		const since = w.since_start === true ? started : undefined;
		const { pass } = w.rules ? await evaluateRules(db, e.contact_id, w.rules, { stepId: step.id, enrollmentId: e.id, since, health: await tickHealth(db, ctx) }) : { pass: false };
		if (pass) {
			await hit('yes');
			await logEvent(db, e, step.id, 'wait', 'conditions met');
			return { outcome: await enterLane(db, e, step, 'yes'), sent: false };
		}
		const next = now.getTime() + WAIT_POLL_SECONDS * 1000;
		const limit = length ?? w.timeout_seconds ?? 0; // 0 = no time limit
		if (!limit) return park(new Date(next));
		const deadline = sqlMs(started) + limit * 1000;
		if (now.getTime() >= deadline) {
			await hit('no');
			await logEvent(db, e, step.id, 'wait', 'timed out');
			return { outcome: await enterLane(db, e, step, 'no'), sent: false };
		}
		return park(new Date(Math.min(deadline, next)));
	}

	if (w.mode === 'event') {
		// #625: opens / clicks the previous email, but this pass was sent none — it can never
		// happen, so take "Timed out" now instead of holding for the whole timeout.
		if (w.event === 'opened' || w.event === 'clicked') {
			// #806: an email the resend limit skipped counts, as the earlier send it stood in for.
			const sent = await latestPassEmail(db, e.id);
			if (sent === null) {
				await hit('no');
				await logEvent(db, e, step.id, 'wait', 'no previous email, skipped');
				return { outcome: await enterLane(db, e, step, 'no'), sent: false };
			}
		}
		if (await waitEventHappened(db, w, e, started)) {
			await hit('yes');
			await logEvent(db, e, step.id, 'wait', `${w.event}`);
			return { outcome: await enterLane(db, e, step, 'yes'), sent: false };
		}
		const deadline = sqlMs(started) + (length ?? w.timeout_seconds ?? WAIT_TIMEOUT_DEFAULT) * 1000;
		if (now.getTime() >= deadline) {
			await hit('no');
			await logEvent(db, e, step.id, 'wait', 'timed out');
			return { outcome: await enterLane(db, e, step, 'no'), sent: false };
		}
		return park(new Date(Math.min(deadline, now.getTime() + WAIT_POLL_SECONDS * 1000)));
	}

	if (w.mode === 'activity') {
		// #809: any of the ticked activities after the wait started and no later than its deadline
		// (real people only) → "Did something"; the time limit passed → "Did nothing". A counted
		// event wakes the pass at once (wakeActivityWaits); this poll is the fallback. A click or page
		// view still inside its settle time that came before the deadline parks the pass until it
		// settles, even past the deadline, so a real click in the last minutes never times out.
		const deadline = sqlMs(started) + (length ?? w.timeout_seconds ?? WAIT_TIMEOUT_DEFAULT) * 1000;
		const check = await activityWaitCheck(db, w, e.contact_id, started, now, new Date(deadline));
		if (check.did) {
			await hit('yes');
			await logEvent(db, e, step.id, 'wait', `did something (${check.did})`);
			return { outcome: await enterLane(db, e, step, 'yes'), sent: false };
		}
		const settleAt = check.recheckAt ? Math.max(check.recheckAt.getTime(), now.getTime() + 1000) : null;
		if (now.getTime() >= deadline) {
			if (settleAt !== null) return await park(new Date(settleAt));
			await hit('no');
			await logEvent(db, e, step.id, 'wait', 'did nothing in time');
			return { outcome: await enterLane(db, e, step, 'no'), sent: false };
		}
		let wake = Math.min(deadline, now.getTime() + WAIT_POLL_SECONDS * 1000);
		if (settleAt !== null) wake = Math.min(wake, settleAt);
		return await park(new Date(wake));
	}

	ctx.tz ??= await getTimezone(db);
	if (w.mode === 'field_date') {
		// #627: re-read the contact's field at every wake, so a changed date moves the wait. A
		// missing / unreadable value counts as passed; a target already past when the contact
		// ARRIVES follows if_passed; later (the wait ran its course) it simply continues.
		const row = await db.prepare('SELECT meta FROM contacts WHERE id = ?').bind(e.contact_id).first<{ meta: string | null }>();
		let value: unknown = null;
		try {
			value = (JSON.parse(row?.meta ?? '{}') ?? {})[w.field ?? ''];
		} catch {
			/* malformed meta — missing */
		}
		const target = fieldDateTarget(w, value, ctx.tz);
		const arrived = !e.wait_started_at;
		// #812: the "Too late" lane is decided at every wake, not only on arrival.
		if (w.if_passed === 'lane') return await fieldDateLane(db, e, step, w, value, target, arrived, now, hit, park);
		if (!target || (arrived && now.getTime() >= target.getTime())) {
			const why = target ? 'date already passed' : 'date missing or unreadable';
			if (w.if_passed === 'exit') {
				const write = db
					.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, status='completed', completed_reason=?, next_run_at=NULL, ended_at=datetime('now') WHERE id=? AND status = 'active'`)
					.bind(FIELD_DATE_EXIT_REASON, e.id);
				if (!(await changedRow(write))) return { outcome: 'lost', sent: false };
				await logEvent(db, e, step.id, 'exit', `${why} — ended`);
				return { outcome: 'completed', sent: false };
			}
			await logEvent(db, e, step.id, 'wait', `${why} — continued`);
			return { outcome: await advance(db, e, step), sent: false };
		}
		if (now.getTime() >= target.getTime()) {
			await logEvent(db, e, step.id, 'wait', 'date reached');
			return { outcome: await advance(db, e, step), sent: false };
		}
		return park(new Date(Math.min(target.getTime(), now.getTime() + FIELD_DATE_RECHECK_SECONDS * 1000)));
	}
	if (w.mode === 'date') {
		const target = waitDateTarget(w, new Date(sqlMs(started)), ctx.tz);
		if (now.getTime() >= target.getTime()) {
			await logEvent(db, e, step.id, 'wait', 'time reached');
			return { outcome: await advance(db, e, step), sent: false };
		}
		return park(target);
	}
	const opens = windowNextOpen(w, now, ctx.tz);
	if (!opens) {
		await logEvent(db, e, step.id, 'wait', 'inside the send window');
		return { outcome: await advance(db, e, step), sent: false };
	}
	return park(opens);
}

/**
 * #812: a date field wait with the "Too late" lane, at arrival and at every wake (the field is
 * re-read each time). Too late: the date is missing or unreadable; it is not the date the pass's
 * previous date wait decided on (`same_date`); with `check_only`, the target isn't ahead any more;
 * the target had already passed when the contact arrived; or it passed by more than the grace
 * period (fieldDateGraceSeconds) before this wake: a late heartbeat or a date moved into the past.
 * On time: the target was reached within the grace period (or, `check_only`, is still ahead). The
 * date decided on is recorded for a later `same_date` wait.
 */
async function fieldDateLane(
	db: D1Database,
	e: DueRow,
	step: StepRow,
	w: NonNullable<ReturnType<typeof parseWait>>,
	value: unknown,
	target: Date | null,
	arrived: boolean,
	now: Date,
	hit: (label: 'yes' | 'no') => Promise<unknown>,
	park: (until: Date) => Promise<{ outcome: Outcome; sent: boolean }>
): Promise<{ outcome: Outcome; sent: boolean }> {
	// The calendar date the field holds (the same parse as the target), for `same_date`: another
	// time on the same day, or the same date written another way, is the same date.
	const day = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value ?? '').trim());
	const seen = target && day ? `${w.field ?? ''}=${day[1]}-${day[2]}-${day[3]}` : null;
	const take = async (lane: 'yes' | 'no', why: string, record: boolean): Promise<{ outcome: Outcome; sent: boolean }> => {
		if (record && seen) {
			const write = db.prepare(`UPDATE automation_enrollments SET lane_date_value = ? WHERE id = ? AND status = 'active'`).bind(seen, e.id);
			if (!(await changedRow(write))) return { outcome: 'lost', sent: false };
		}
		await hit(lane);
		await logEvent(db, e, step.id, 'wait', `${why}: ${lane === 'yes' ? 'on time' : 'too late'}`);
		return { outcome: await enterLane(db, e, step, lane), sent: false };
	};
	if (!target || !seen) return await take('no', 'date missing or unreadable', false);
	if (w.same_date) {
		// Compared only with a previous date wait on the same field; none = satisfied.
		const prev = await db.prepare('SELECT lane_date_value FROM automation_enrollments WHERE id = ?').bind(e.id).first<{ lane_date_value: string | null }>();
		const p = prev?.lane_date_value ?? '';
		const cut = p.lastIndexOf('=');
		if (cut > 0 && p.slice(0, cut) === (w.field ?? '') && p !== seen) return await take('no', 'the date changed since the previous step', false);
	}
	if (w.check_only) return await take(now.getTime() < target.getTime() ? 'yes' : 'no', now.getTime() < target.getTime() ? 'date still ahead' : 'date already passed', true);
	if (now.getTime() < target.getTime()) return await park(new Date(Math.min(target.getTime(), now.getTime() + FIELD_DATE_RECHECK_SECONDS * 1000)));
	if (arrived) return await take('no', 'date already passed', true);
	if (now.getTime() - target.getTime() > fieldDateGraceSeconds(w) * 1000) return await take('no', 'its time passed while waiting', true);
	return await take('yes', 'date reached', true);
}

/** Move the enrollment to the next step in the tree (or complete it). */
async function advance(db: D1Database, e: DueRow, fromStep: StepRow): Promise<Outcome> {
	const next = await nextStep(db, fromStep);

	if (!next) {
		// Done. The pointer keeps the last executed step's id; status carries the state.
		// #802: only while still active — a pass cancelled mid-step stays cancelled ('lost').
		// #887: and still at the step this tick claimed. When the step was deleted while the engine
		// worked on it, the delete has already moved the pass on: it is not ended here.
		const done = await db
			.prepare(
				`UPDATE automation_enrollments
				 SET claimed_until = NULL, status='completed', next_run_at=NULL,
				     last_step_at=datetime('now'), ended_at=datetime('now'), attempts=0
				 WHERE id=? AND status = 'active' AND current_step_id IS ?`
			)
			.bind(e.id, e.current_step_id)
			.run();
		if (!done.meta?.changes) return 'lost';
		await logEvent(db, e, fromStep.id, 'completed');
		return 'completed';
	}

	return (await goToStep(db, e, next)) ? 'advanced' : 'lost';
}

/**
 * Resolve + apply one `action` step (#128): enroll the contact in ANOTHER automation, or
 * end their active pass there. Returns the decision label recorded in
 * `automation_branch_hits` (the same table/helper branch decisions use) so the inspector's
 * history explains what happened. Every outcome here is a no-op from the POV of advancing
 * THIS flow — the contact always continues to the next step in `e.automation_id`
 * immediately afterward (handled by the caller), exactly like a tag step.
 *
 * `enroll_automation` never enrolls into the step's own automation (self-target is also
 * refused at save time in the builder), skips a target that isn't `active` (paused/draft)
 * or was deleted (FK nulled `target_automation_id`), and is capped by a per-tick,
 * per-contact loop guard (`actionEnrollGuard`, shared across all action steps this tick) —
 * at most 5 fresh enrollments per contact per tick, so a 'multiple' <-> 'multiple'
 * enroll-each-other pair can't spin forever within one tick. `enroll()` only reports
 * counts, not a reason for a skip (already mid-flow, unsubscribed, or blocked by the
 * target's re-entry policy are all indistinguishable from here) — labeled honestly as
 * 'skipped: not enrolled' rather than guessing.
 *
 * `end_automation` cancels the contact's ACTIVE pass in the target, if any
 * (`status='cancelled'`, `ended_at` stamped) — a no-op when there isn't one.
 *
 * `end_all_automations` (no `target_automation_id`) cancels EVERY other automation the
 * contact currently has an active pass in — every `automation_enrollments` row for this
 * contact with `status='active'` and `automation_id != e.automation_id` (so it never
 * touches the pass running this very step). Decision label is `ended N automations`
 * (N = rows changed), or `no active pass` when N is 0 — same as `end_automation`'s
 * no-op label, so the two share one "nothing to end" phrase. Never enrolls anything, so
 * the loop guard doesn't apply to it.
 */
async function runActionStep(
	db: D1Database,
	step: StepRow,
	e: DueRow,
	ctx: TickCtx
): Promise<string> {
	const { actionEnrollGuard } = ctx;
	const target = step.target_automation_id
		? await db
				.prepare('SELECT id, name, status FROM automations WHERE id = ?')
				.bind(step.target_automation_id)
				.first<{ id: number; name: string; status: string }>()
		: null;

	if (step.action_kind === 'end_automation') {
		if (!target) return 'skipped: deleted';
		const changes = await endActiveEnrollment(db, target.id, e.contact_id);
		return changes > 0 ? 'ended' : 'no active pass';
	}

	if (step.action_kind === 'end_all_automations') {
		const changes = await endAllOtherActiveEnrollments(db, e.automation_id, e.contact_id);
		return changes > 0 ? `ended ${changes} automations` : 'no active pass';
	}

	// enroll_automation.
	if (!target) return 'skipped: deleted';
	if (target.id === e.automation_id) return 'skipped: self';
	if (target.status !== 'active') return `skipped: ${target.status}`;

	const guardCount = actionEnrollGuard.get(e.contact_id) ?? 0;
	if (guardCount >= STARTS_PER_CONTACT_PER_TICK) return 'skipped: loop guard';

	// #807: the start carries this pass's chain (hops + 1 within 24 hours of its start, else a
	// fresh chain), like a tag step's; past the limit it is refused (counted and logged only when
	// it would really have started).
	const chain = nextChain(e, stepNow(ctx));
	if (chain.hops > TAG_CHAIN_MAX_HOPS) {
		if (!(await wouldStart(db, target.id, e.contact_id))) return 'skipped: not enrolled';
		// The step's own decision line (recordDecision) says why; this only counts the warning.
		await noteChainCapped(db, e.automation_id, e.contact_id, stepNow(ctx), { log: false });
		return CHAIN_STOPPED_LABEL;
	}
	const { enrolled } = await enroll(db, target.id, [e.contact_id], {
		source: { kind: 'automation', automationId: e.automation_id },
		now: stepNow(ctx),
		chainHops: chain.hops,
		chainStartedAt: chain.startedAt
	});
	if (enrolled === 1) {
		actionEnrollGuard.set(e.contact_id, guardCount + 1);
		return 'enrolled';
	}
	return 'skipped: not enrolled';
}

/**
 * Run one pipeline action step (#207). The actor is this automation (`automation:<id>`),
 * so the pipeline history says who moved the card and the stage-entered trigger skips
 * this automation (no self-loop). Returns the decision label:
 *   pipeline_move   — `moved to «Proposal»` / `added to «Proposal»` (not on the board yet),
 *                     or `skipped: deleted stage`, `skipped: not in «Qualified»` (the
 *                     only-from guard; a contact not on the board never passes it),
 *                     `skipped: already in «Proposal»`
 *   pipeline_remove — `removed from pipeline` / `skipped: not in pipeline`
 */
async function runPipelineStep(db: D1Database, step: StepRow, e: DueRow): Promise<string> {
	const actor = { kind: 'automation' as const, id: e.automation_id };
	if (step.action_kind === 'pipeline_remove') {
		const res = await removeFromPipeline(db, e.contact_id, actor);
		return res.ok && res.removed ? PIPELINE_REMOVED_LABEL : 'skipped: not in pipeline';
	}
	const stageName = async (id: number | null) =>
		id
			? ((await db.prepare('SELECT name FROM pipeline_stages WHERE id = ?').bind(id).first<{ name: string }>())?.name ?? null)
			: null;
	const target = await stageName(step.target_stage_id);
	if (!target) return 'skipped: deleted stage';
	const card = await db
		.prepare('SELECT stage_id FROM pipeline_cards WHERE contact_id = ?')
		.bind(e.contact_id)
		.first<{ stage_id: number }>();
	if (step.only_from_stage_id) {
		const from = await stageName(step.only_from_stage_id);
		if (!from) return 'skipped: deleted stage';
		if (card?.stage_id !== step.only_from_stage_id) return `skipped: not in «${from}»`;
	}
	if (card?.stage_id === step.target_stage_id) return `skipped: already in «${target}»`;
	if (card) {
		const res = await moveCard(db, e.contact_id, step.target_stage_id!, actor);
		return res.ok ? `moved to «${target}»` : `skipped: ${res.error}`;
	}
	const res = await addToPipeline(db, e.contact_id, step.target_stage_id!, actor);
	return res.ok ? `added to «${target}»` : `skipped: ${res.error}`;
}

/**
 * Run one "Set engagement tier" action step (#460) through `setTierOverride` with source
 * `automation:<id>`. Labels: `tier set to «Hot» (until 2026-11-23)` / `tier set to «Hot»`,
 * `tier override cleared`, `skipped: already Hot by override`, `skipped: no tier override`.
 */
async function runSetTierStep(db: D1Database, step: StepRow, e: DueRow): Promise<string> {
	const tier = step.target_tier && step.target_tier !== 'clear' && isTier(step.target_tier) ? step.target_tier : null;
	if (step.target_tier && step.target_tier !== 'clear' && !tier) return 'skipped: unknown tier';
	const res = await setTierOverride(db, [e.contact_id], { tier, days: step.tier_days, source: `automation:${e.automation_id}` });
	if (!res.changed.length) return tier ? `skipped: already ${TIER_LABELS[tier]} by override` : 'skipped: no tier override';
	if (!tier) return TIER_CLEARED_LABEL;
	return `tier set to «${TIER_LABELS[tier]}»${res.until ? ` (until ${res.until.slice(0, 10)})` : ''}`;
}

/**
 * Run one "Adjust score" action step (#467): one `score_points` row with source_type
 * 'automation' and source_id '<automation>:<step>:<enrollment>', recomputed inline (one
 * contact). Labels: `Adjusted Email interest by +5`, `skipped: deleted score`,
 * `skipped: not configured`.
 */
async function runAdjustScoreStep(db: D1Database, step: StepRow, e: DueRow): Promise<string> {
	const cfg = parseAdjustScore(step.action_config ?? null);
	if (!cfg) return 'skipped: not configured';
	const score = await db.prepare('SELECT name FROM score_defs WHERE id = ?').bind(cfg.score_id).first<{ name: string }>();
	if (!score) return 'skipped: deleted score';
	const res = await addScorePoints(db, [e.contact_id], cfg.score_id, {
		points: cfg.points,
		expires_days: cfg.expires_days,
		source_type: 'automation',
		sourceId: () => `${e.automation_id}:${step.id}:${e.id}`,
		note: null,
		actorAutomationId: e.reentry === 'restart' ? e.automation_id : null // #806: its own "Score changes" start is not fired by it
	});
	if (!res.ok) return `skipped: ${res.error}`;
	if (!res.affected) return 'skipped: contact deleted';
	return adjustedLabel(score.name, cfg.points);
}

/** #810: housekeeping. Step-run rows older than 2 days whose pass is no longer active at that
 *  step (it moved on, ended or is gone) are not needed by the once-per-visit claim any more, and
 *  are past every rate-limit window. #887: an email claim with no clear outcome stays while its pass
 *  is failed at that step (Retry must still know the email may have been sent). At most `max` (1,000) per tick. */
export async function pruneStepRuns(db: D1Database, now: Date = new Date(), max = 1000): Promise<{ deleted: number; calls: number }> {
	const res = await db
		.prepare(
			`DELETE FROM automation_step_runs WHERE rowid IN (
			   SELECT r.rowid FROM automation_step_runs r
			   WHERE r.ran_at < ?
			     AND NOT EXISTS (SELECT 1 FROM automation_enrollments e WHERE e.id = r.enrollment_id AND e.current_step_id = r.step_id
			                       AND (e.status = 'active' OR (e.status = 'failed' AND r.kind = 'email' AND r.done != 1)))
			   LIMIT CAST(? AS INTEGER))`
		)
		.bind(sqliteUtc(new Date(now.getTime() - 2 * 86400 * 1000)), max)
		.run();
	// The call record: past every rate window after a day; 2 days kept, at most `max` per tick.
	const calls = await db
		.prepare('DELETE FROM automation_action_calls WHERE id IN (SELECT id FROM automation_action_calls WHERE at < ? ORDER BY id LIMIT CAST(? AS INTEGER))')
		.bind(sqliteUtc(new Date(now.getTime() - 2 * 86400 * 1000)), max)
		.run();
	return { deleted: res.meta?.changes ?? 0, calls: calls.meta?.changes ?? 0 };
}

/** #810: the limits of the notify and webhook steps (EngineConfig.actionLimits overrides them in tests). */
type ActionLimits = {
	webhookPerMinute: number;
	webhookCallsPerTick: number;
	webhookMsPerTick: number;
	webhookTimeoutMs: number;
	notifyPerMinute: number;
	notifyPerDay: number;
	notifyPerTick: number;
};

function actionLimits(cfg: EngineConfig): ActionLimits {
	return {
		webhookPerMinute: WEBHOOK_PER_MINUTE,
		webhookCallsPerTick: WEBHOOK_TICK_BUDGET.calls,
		webhookMsPerTick: WEBHOOK_TICK_BUDGET.ms,
		webhookTimeoutMs: WEBHOOK_TIMEOUT_MS,
		notifyPerMinute: NOTIFY_RATE.perMinute,
		notifyPerDay: NOTIFY_RATE.perDay,
		notifyPerTick: NOTIFY_RATE.perTick,
		...cfg.actionLimits
	};
}

/** #810: runs of a step kind of this automation in the `seconds` before `now`, and the oldest one
 *  (from the run log: only real runs have a row, a held pass writes none). */
async function recentRuns(
	db: D1Database,
	by: { automationId: number; kind: string } | { host: string },
	now: Date,
	seconds: number
): Promise<{ n: number; oldest: string | null }> {
	const where = 'host' in by ? 'host = ?' : 'automation_id = ? AND kind = ?';
	const binds = 'host' in by ? [by.host] : [by.automationId, by.kind];
	const row = await db
		.prepare(`SELECT COUNT(*) AS n, MIN(at) AS oldest FROM automation_action_calls WHERE ${where} AND at > ? AND at <= ?`)
		.bind(...binds, sqliteUtc(new Date(now.getTime() - seconds * 1000)), sqliteUtc(now))
		.first<{ n: number; oldest: string | null }>();
	return { n: row?.n ?? 0, oldest: row?.oldest ?? null };
}

/** #810: a real webhook call or notify send, in the record the rate limits count. */
function noteCall(db: D1Database, automationId: number, kind: string, host: string | null, now: Date): Promise<D1Result> {
	return db.prepare('INSERT INTO automation_action_calls (automation_id, kind, host, at) VALUES (?, ?, ?, ?)').bind(automationId, kind, host, sqliteUtc(now)).run();
}

/** #810: the host a webhook step calls, as the per-host limit counts it. */
function webhookStepHost(json: string | null | undefined): string | null {
	const url = parseWebhook(json ?? null)?.url;
	try {
		return url ? bareHost(new URL(url).hostname) : null;
	} catch {
		return null;
	}
}

/** Seconds from `now` until the oldest run in the window leaves it (at least 1). */
function untilWindowFrees(oldest: string | null, now: Date, seconds: number): number {
	if (!oldest) return seconds;
	const t = Date.parse(`${oldest.replace(' ', 'T')}Z`);
	return Number.isFinite(t) ? Math.max(1, Math.ceil((t + seconds * 1000 - now.getTime()) / 1000)) : seconds;
}

/**
 * #810: Notify someone, Send a webhook and Update a field. Each runs at most once per visit: the
 * holds (sending not set up; the per-minute, per-day and per-run limits) come first, then the
 * `automation_step_runs` claim, which only succeeds while the pass is still active and still at
 * this step (a pass cancelled or restarted since the engine picked it does nothing). A claim
 * already taken means a crashed earlier tick did the work, so the pass just moves on. A failed
 * webhook with "Stop on failure" fails the pass; any other failure is on the timeline and the
 * flow continues.
 */
async function runConfiguredAction(
	db: D1Database,
	cfg: EngineConfig,
	e: DueRow,
	step: StepRow,
	contact: ContactRow,
	ctx: TickCtx
): Promise<{ outcome: Outcome; sent: boolean; action?: 'notified' | 'fields' | 'webhooks' }> {
	const now = stepNow(ctx);
	const lim = actionLimits(cfg);
	const kind = step.action_kind as 'notify' | 'webhook' | 'update_field';
	const visit = e.jump_count ?? 0;
	// A hold gives back an unfinished claim of this visit in the same batch, only when that write
	// changed the pass (`changes()`), so the next run does the work again; it leaves a finished
	// claim alone, and a pending one of another try (`keepClaim`). A failure keeps the claim,
	// marked finished with a failure (done = 2): Retry clears it. Calls are counted separately
	// (automation_action_calls), so neither ever erases a call from the rate windows.
	const releaseClaim = () =>
		db.prepare(`DELETE FROM automation_step_runs WHERE enrollment_id = ? AND step_id = ? AND visit = ? AND done = 0 AND changes() > 0`).bind(e.id, step.id, visit);
	const hold = async (reason: string, seconds: number, keepClaim = false): Promise<{ outcome: Outcome; sent: boolean }> => {
		const write = db
			.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, next_run_at = ?, last_error = ? WHERE id = ? AND status = 'active'`)
			.bind(sqliteUtc(new Date(now.getTime() + seconds * 1000)), reason, e.id);
		const [w] = await db.batch(keepClaim ? [write] : [write, releaseClaim()]);
		if (!w.meta?.changes) return { outcome: 'lost', sent: false };
		if (e.last_error !== reason) await logEvent(db, e, step.id, 'held', reason);
		return { outcome: 'held', sent: false };
	};
	const fail = async (reason: string): Promise<{ outcome: Outcome; sent: boolean }> => {
		const write = db
			.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, status='failed', next_run_at=NULL, last_error=?, ended_at=datetime('now') WHERE id=? AND status = 'active'`)
			.bind(reason.slice(0, 300), e.id);
		const failedClaim = db
			.prepare('UPDATE automation_step_runs SET done = 2 WHERE enrollment_id = ? AND step_id = ? AND visit = ? AND changes() > 0')
			.bind(e.id, step.id, visit);
		const [w] = await db.batch([write, failedClaim]);
		if (!w.meta?.changes) return { outcome: 'lost', sent: false };
		await logEvent(db, e, step.id, 'failed', reason.slice(0, 300));
		return { outcome: 'failed', sent: false };
	};
	const markDone = () =>
		db.prepare('UPDATE automation_step_runs SET done = 1 WHERE enrollment_id = ? AND step_id = ? AND visit = ?').bind(e.id, step.id, visit).run();

	// 1. Holds, before anything is claimed or done.
	if (kind === 'notify') {
		let from = ctx.standInFrom;
		if (from === undefined) from = ctx.standInFrom = (await getSettings(db)).default_from?.trim() || cfg.envFrom?.trim() || '';
		const setup = !cfg.provider && !cfg.token?.trim() ? FINISH_SETUP_SENDING : !from.trim() ? FINISH_SETUP_FROM : null;
		if (setup) {
			const since = await setupHoldSince(db, e.id, step.id);
			if (since !== null && since.hours >= SETUP_HOLD_MAX_HOURS) return fail(setup === FINISH_SETUP_SENDING ? SETUP_HOLD_FAILED_SENDING : SETUP_HOLD_FAILED_FROM);
			if (since === null && e.last_error === setup) await logEvent(db, e, step.id, 'held', setup);
			return hold(setup, HOLD_RECHECK_SECONDS);
		}
		if (ctx.notifySends >= lim.notifyPerTick) return hold(NOTIFY_TICK_HELD, 1);
		const minute = await recentRuns(db, { automationId: e.automation_id, kind: 'notify' }, now, 60);
		if (minute.n >= lim.notifyPerMinute) return hold(NOTIFY_RATE_HELD_MINUTE, untilWindowFrees(minute.oldest, now, 60));
		const day = await recentRuns(db, { automationId: e.automation_id, kind: 'notify' }, now, 86400);
		if (day.n >= lim.notifyPerDay) return hold(NOTIFY_RATE_HELD_DAY, untilWindowFrees(day.oldest, now, 86400));
	} else if (kind === 'webhook') {
		if (ctx.webhookCalls >= lim.webhookCallsPerTick || ctx.webhookMs + lim.webhookTimeoutMs > lim.webhookMsPerTick) return hold(WEBHOOK_TICK_HELD, 1);
		const minute = await recentRuns(db, { automationId: e.automation_id, kind: 'webhook' }, now, 60);
		if (minute.n >= lim.webhookPerMinute) return hold(WEBHOOK_RATE_HELD, untilWindowFrees(minute.oldest, now, 60));
		// The same address across every automation.
		const host = webhookStepHost(step.action_config);
		if (host) {
			const toHost = await recentRuns(db, { host }, now, 60);
			if (toHost.n >= lim.webhookPerMinute) return hold(WEBHOOK_HOST_RATE_HELD, untilWindowFrees(toHost.oldest, now, 60));
		}
	}

	// 2. A hold of ours from an earlier run is over: clear it, only on this still-active pass and
	//    only while it still says that (never a cancel reason).
	if (e.last_error && (ACTION_RATE_HOLDS.includes(e.last_error) || isFinishSetupMessage(e.last_error))) {
		const cleared = await changedRow(
			db.prepare(`UPDATE automation_enrollments SET last_error = NULL WHERE id = ? AND status = 'active' AND last_error = ?`).bind(e.id, e.last_error)
		);
		if (!cleared) return { outcome: 'lost', sent: false };
	}

	// 3. The once-per-visit claim, only for a pass still active and still at this step. A claim
	//    that never finished (the Worker died between the claim and the work) is not "done": after
	//    STEP_RUN_RECLAIM_SECONDS it is taken over and the work runs again.
	const liveAtStep = `EXISTS (SELECT 1 FROM automation_enrollments WHERE id = ?1 AND status = 'active' AND current_step_id = ?2)`;
	let claimed = await changedRow(
		db
			.prepare(
				`INSERT OR IGNORE INTO automation_step_runs (enrollment_id, step_id, visit, automation_id, kind, ran_at, done)
				 SELECT ?1, ?2, ?3, ?4, ?5, ?6, 0 WHERE ${liveAtStep}`
			)
			.bind(e.id, step.id, visit, e.automation_id, kind, sqliteUtc(now))
	);
	if (!claimed) {
		claimed = await changedRow(
			db
				.prepare(
					`UPDATE automation_step_runs SET ran_at = ?4 WHERE enrollment_id = ?1 AND step_id = ?2 AND visit = ?3 AND done = 0 AND ran_at <= ?5 AND ${liveAtStep}`
				)
				.bind(e.id, step.id, visit, sqliteUtc(now), sqliteUtc(new Date(now.getTime() - STEP_RUN_RECLAIM_SECONDS * 1000)))
		);
	}
	if (!claimed) {
		const live = await db
			.prepare(`SELECT 1 AS ok FROM automation_enrollments WHERE id = ? AND status = 'active' AND current_step_id = ?`)
			.bind(e.id, step.id)
			.first<{ ok: number }>();
		// Gone or moved: nothing to do.
		if (!live) return { outcome: 'lost', sent: false };
		const run = await db
			.prepare('SELECT done, ran_at FROM automation_step_runs WHERE enrollment_id = ? AND step_id = ? AND visit = ?')
			.bind(e.id, step.id, visit)
			.first<{ done: number; ran_at: string }>();
		// No row at all (the claim failed for another reason): never move on without the work.
		if (!run) return { outcome: 'lost', sent: false };
		// This visit already did the work: move on. A try that may still be running: wait it out.
		if (run.done) return { outcome: await advance(db, e, step), sent: false };
		return hold(STEP_RUN_PENDING, untilWindowFrees(run.ran_at, now, STEP_RUN_RECLAIM_SECONDS), true);
	}

	if (kind === 'update_field') {
		ctx.tz ??= await getTimezone(db);
		const hooks = cfg.fieldSteps;
		const before = hooks ? await hooks.snapshot(db, contact.id) : null;
		const r = await runUpdateField(db, step.action_config ?? null, contact, { now, tz: ctx.tz });
		await markDone();
		if (r.changed) {
			// Like a tag step: a real change may start "Field changes" automations, never this one,
			// and only while the chain is under its limit; past it the stop is recorded and the
			// "Date arrives" recheck mark is still written.
			const chain = nextChain(e, now);
			const capped = chain.hops > TAG_CHAIN_MAX_HOPS;
			if (hooks && before) {
				const res = await hooks.changed(db, contact.id, before, {
					now,
					capped,
					actorAutomationId: e.automation_id,
					chainHops: chain.hops,
					chainStartedAt: chain.startedAt
				});
				if (capped && res.wouldStart) await noteChainCapped(db, e.automation_id, contact.id, now, { pass: e, stepId: step.id, kind: 'action' });
			}
			if (e.reentry === 'restart') await markOwnChange(db, e.automation_id, contact.id, now); // #806
		}
		await recordDecision(db, step.id, e, r.label);
		return { outcome: await advance(db, e, step), sent: false, ...(r.changed ? { action: 'fields' as const } : {}) };
	}

	if (kind === 'notify') {
		ctx.notifySends++;
		const r = await runNotify(db, step.action_config ?? null, contact, {
			provider: cfg.provider,
			token: cfg.token,
			secret: cfg.secret,
			baseUrl: cfg.baseUrl,
			stream: cfg.provider?.streams.transactional || cfg.txStream || 'outbound',
			from: ctx.standInFrom ?? ''
		});
		if (r.attempted) await noteCall(db, e.automation_id, 'notify', null, now);
		await markDone();
		await recordDecision(db, step.id, e, r.label);
		return { outcome: await advance(db, e, step), sent: false, ...(r.sent ? { action: 'notified' as const } : {}) };
	}

	const sealed = await db.prepare('SELECT action_secret FROM automation_steps WHERE id = ?').bind(step.id).first<{ action_secret: string | null }>();
	const auto = await db.prepare('SELECT name FROM automations WHERE id = ?').bind(e.automation_id).first<{ name: string }>();
	ctx.ownHosts ??= await appHosts(db, cfg.baseUrl);
	const started = Date.now();
	const r = await runWebhook(db, step.action_config ?? null, sealed?.action_secret ?? null, contact, {
		automation: { id: e.automation_id, name: auto?.name ?? '' },
		stepId: step.id,
		deliveryId: webhookDeliveryId(e.id, step.id, visit),
		now,
		mailKey: cfg.mailKey,
		fetch: cfg.fetch,
		timeoutMs: lim.webhookTimeoutMs,
		ownHosts: ctx.ownHosts
	});
	if (r.called) {
		ctx.webhookCalls++;
		ctx.webhookMs += Date.now() - started;
		await noteCall(db, e.automation_id, 'webhook', webhookStepHost(step.action_config), now);
	}
	await markDone();
	await recordDecision(db, step.id, e, r.label);
	if (!r.ok && parseWebhook(step.action_config ?? null)?.stop_on_failure) return fail(r.label);
	return { outcome: await advance(db, e, step), sent: false, ...(r.ok ? { action: 'webhooks' as const } : {}) };
}

/** Record an action-step decision in automation_branch_hits (one row per step+enrollment;
 *  a repeat hit overwrites the label and time — kept for the existing stats) and append it to
 *  the pass's timeline (#397, never overwritten). */
async function recordDecision(db: D1Database, stepId: number, e: DueRow, label: string, timelineDetail?: string): Promise<void> {
	await db
		.prepare(
			`INSERT INTO automation_branch_hits (step_id, enrollment_id, label) VALUES (?, ?, ?)
			 ON CONFLICT(step_id, enrollment_id) DO UPDATE SET label = excluded.label, decided_at = datetime('now')`
		)
		.bind(stepId, e.id, label)
		.run();
	await logEvent(db, e, stepId, 'action', timelineDetail ?? label);
}

/**
 * Run one `goto_step` action (#146): point the enrollment at `target_step_id` (a step in
 * the same automation, trunk or inside a branch lane), scheduled after the TARGET's wait
 * with its `weekday_only` applied — exactly like a normal advance onto that step. No send.
 * Returns the decision label and, when the jump happened, the target.
 *
 * Skips (the caller then advances to the next step as usual):
 *   - `skipped: deleted step` — target deleted (FK nulled), or no longer in this automation
 *   - `skipped: self` — target is the goto step itself (refused at save time too)
 *   - `skipped: jump limit` — MAX_JUMPS_PER_TICK for this enrollment this tick, or
 *     MAX_JUMPS_PER_PASS for this pass (`automation_enrollments.jump_count`), so an
 *     A→B→A loop always ends.
 */
async function runGotoStep(
	db: D1Database,
	step: StepRow,
	e: DueRow,
	jumpGuard: Map<number, number>
): Promise<{ label: string; target: StepRow | null; lost?: true; limit?: 'pass' | 'tick' }> {
	const target = step.target_step_id
		? await db
				.prepare(`SELECT ${STEP_COLS} FROM automation_steps WHERE id = ? AND automation_id = ?`)
				.bind(step.target_step_id, e.automation_id)
				.first<StepRow>()
		: null;
	if (!target) return { label: 'skipped: deleted step', target: null };
	if (target.id === step.id) return { label: 'skipped: self', target: null };

	const tickJumps = jumpGuard.get(e.id) ?? 0;
	if (tickJumps >= MAX_JUMPS_PER_TICK || (e.jump_count ?? 0) >= MAX_JUMPS_PER_PASS) {
		return { label: 'skipped: jump limit', target: null, limit: (e.jump_count ?? 0) >= MAX_JUMPS_PER_PASS ? 'pass' : 'tick' };
	}

	// Count the jump first (#395: the target's already-sent guard is keyed on jump_count, so a
	// crash between the two writes can only cost a duplicate jump, never a skipped send).
	// #802: both writes only while the pass is active; a cancel that won → lost (no jump logged).
	const bump = db.prepare(`UPDATE automation_enrollments SET jump_count = jump_count + 1 WHERE id = ? AND status = 'active'`).bind(e.id);
	if (!(await changedRow(bump)) || !(await goToStep(db, e, target))) return { label: '', target: null, lost: true };
	jumpGuard.set(e.id, tickJumps + 1);

	const all = await db
		.prepare('SELECT id, position, type, parent_step_id, branch_label FROM automation_steps WHERE automation_id = ?')
		.bind(e.automation_id)
		.all<{ id: number; position: number; type: string; parent_step_id: number | null; branch_label: string | null }>();
	const n = stepNumbers(all.results).get(target.id);
	return { label: `jumped to «${numberedStepTitle(n, stepShortTitle(target))}»`, target };
}

/**
 * #836: pause an automation whose rule can't be decided (a "not" rule on a deleted list, tag,
 * score or stage, or any use of a broken segment) and label it, the same label a delete sets. The
 * pass that met it stays where it is (its claim released, the reason in `last_error`), and no
 * pass of a paused automation is due, so nothing is re-checked pass by pass. Resuming needs the
 * activation check, which names the rule.
 */
export async function pauseAutomationForUnknownRef(db: D1Database, automationId: number, label: string = DEAD_REF_LABEL): Promise<boolean> {
	const res = await db.prepare("UPDATE automations SET status = 'paused' WHERE id = ? AND status = 'active'").bind(automationId).run();
	await addLabel(db, automationId, label); // best effort (label cap)
	return (res.meta?.changes ?? 0) > 0;
}

/** #867: the pass message and label for a Condition / rules wait that can't be decided: an entry
 *  that is not a condition, else (#836) a deleted reference or a broken segment. */
function unknownReason(rules: readonly { field: string }[] | undefined): [string, string] {
	return rules && rulesHaveUnreadable(rules) ? [CONDITION_UNREADABLE, UNREADABLE_LABEL] : [CONDITION_DEAD_REF, DEAD_REF_LABEL];
}

async function pauseForUnknownRef(db: D1Database, e: DueRow, stepId: number, reason: string, label: string, ctx: TickCtx): Promise<{ outcome: Outcome; sent: boolean }> {
	await pauseAutomationForUnknownRef(db, e.automation_id, label);
	ctx.paused.add(e.automation_id);
	// next_run_at back to now (the claim had moved it by the lease), so it runs as soon as the
	// owner fixes the rule and resumes.
	const write = db
		.prepare(`UPDATE automation_enrollments SET claimed_until = NULL, next_run_at = datetime('now'), last_error = ? WHERE id = ? AND status = 'active'`)
		.bind(reason, e.id);
	if (!(await changedRow(write))) return { outcome: 'lost', sent: false };
	if (e.last_error !== reason) await logEvent(db, e, stepId, 'held', reason);
	return { outcome: 'held', sent: false };
}

const CONTACT_SQL = `SELECT c.id, c.email, c.name, c.first_name, c.last_name, c.company, c.meta, c.subscribed, c.archived_at, (SELECT GROUP_CONCAT(l.name) FROM list_members lm2 JOIN lists l ON l.id = lm2.list_id WHERE lm2.contact_id = c.id AND l.kind = 'tag') AS tags FROM contacts c WHERE c.id = ?`;

/**
 * #398: the simulator's read-only view of a branch decision — the engine's own `branchLabel`
 * against today's data, with no hit recorded and nothing written. `enrollmentId` only feeds
 * the split hash (a contact without a pass gets a stand-in). Null = contact not found.
 */
export async function previewBranch(
	db: D1Database,
	step: StepRow,
	contactId: number,
	enrollmentId: number
): Promise<'yes' | 'no' | 'misconfigured' | 'unknown' | null> {
	const contact = await db.prepare(CONTACT_SQL).bind(contactId).first<ContactRow>();
	if (!contact) return null;
	const e: DueRow = { id: enrollmentId, automation_id: 0, contact_id: contactId, current_step_id: step.id, attempts: 0, jump_count: 0 };
	return branchLabel(db, step, e, contact, await loadRuleHealth(db));
}

/**
 * Decide which way a branch sends this enrollment (#75). #395: a misconfigured or dangling
 * legacy condition (no tag / field / list / step, a deleted list, an unknown kind) returns
 * 'misconfigured' — the caller routes it NO and records BRANCH_NOT_CONFIGURED — the same as
 * a #221 rule that can't compile counts as false. (Before #395 these failed open to YES.)
 */
async function branchLabel(
	db: D1Database,
	step: StepRow,
	e: DueRow,
	contact: ContactRow,
	health: RuleHealth
): Promise<'yes' | 'no' | 'misconfigured' | 'unknown'> {
	const kind = step.gate_kind ?? '';

	// A/B split: deterministic per (enrollment, step) so a retried tick can't flip sides.
	if (kind === 'split') {
		const pct = Math.min(100, Math.max(0, step.split_pct ?? 50));
		// Knuth multiplicative hash over the ids — stable, uniform enough for A/B.
		const h = Math.abs((e.id * 2654435761 + step.id * 40503) % 100);
		return h < pct ? 'yes' : 'no';
	}

	// #221: a rule set (match all/any) replaces the single gate. NULL = legacy columns below.
	const ruleSet = parseGateRules(step.gate_rules, { keepUnreadable: true }); // #867: an unreadable entry is false, never dropped
	if (ruleSet) {
		// #836: a "not" rule on something deleted, or a broken segment: neither lane can be trusted
		// (NO may email the people YES was meant to hold back). A positive rule on something
		// deleted is simply false and decides as before.
		if (health.ruleSetUnknown(ruleSet.rules)) return 'unknown';
		const { pass } = await evaluateRules(db, contact.id, ruleSet, { stepId: step.id, enrollmentId: e.id, health });
		return pass ? 'yes' : 'no';
	}

	// Engagement: did this contact open/click the referenced email step's campaign?
	// #395: Apple Mail / prefetch auto-opens don't count as "opened" (classifyProxyOpen, the
	// campaign stats' filter); a click does, since a click implies a real open.
	if (kind === 'opened' || kind === 'clicked') {
		if (!step.gate_ref_id) return 'misconfigured';
		// #839: its email step is gone (its mail detached): "opened" and its NO lane ("did not open")
		// can't be answered, so the automation is paused, never routed.
		if (health.stepMissing(step.gate_ref_id)) return 'unknown';
		if (kind === 'opened') return (await contactOpenedStep(db, step.gate_ref_id, contact.id)) ? 'yes' : 'no';
		const hit = await db
			.prepare(
				`SELECT 1 FROM events ev
				 JOIN campaigns c ON c.id = ev.campaign_id
				 WHERE c.automation_step_id = ? AND ev.contact_id = ? AND ev.type = 'click' LIMIT 1`
			)
			.bind(step.gate_ref_id, contact.id)
			.first<{ 1: number }>();
		return hit ? 'yes' : 'no';
	}

	// List/segment membership — dynamic segments resolve through their rules (#66).
	if (kind === 'list-member') {
		if (!step.gate_ref_id) return 'misconfigured';
		const list = await db
			.prepare('SELECT id, kind, rules FROM lists WHERE id = ?')
			.bind(step.gate_ref_id)
			.first<{ id: number; kind: string; rules: string | null }>();
		if (!list) return 'misconfigured'; // list deleted: "is in" it is false (NO, #395)
		const rules = list.kind === 'segment' ? parseRules(list.rules) : null;
		if (rules) {
			if (health.brokenGroup(list.id)) return 'unknown'; // #836: a broken segment
			const compiled = compileSegment(rules);
			const hit = await db
				.prepare(`SELECT 1 FROM (${compiled.sql}) WHERE id = ? LIMIT 1`)
				.bind(...compiled.binds, contact.id)
				.first<{ 1: number }>();
			return hit ? 'yes' : 'no';
		}
		const hit = await db
			.prepare('SELECT 1 FROM list_members WHERE list_id = ? AND contact_id = ? LIMIT 1')
			.bind(list.id, contact.id)
			.first<{ 1: number }>();
		return hit ? 'yes' : 'no';
	}

	// #154: site activity — visited a page containing … / did event … (in the last N days).
	if (kind === 'visited') {
		const cond = decodeVisited(step.gate_name, step.gate_value);
		if (!cond) return 'misconfigured';
		return (await contactMatchesVisited(db, contact.id, cond)) ? 'yes' : 'no';
	}

	// #207: pipeline stage — gate_value 'in' (gate_ref_id = stage id) | 'any' | 'none'.
	if (kind === 'pipeline-stage') {
		const mode = step.gate_value ?? '';
		if (mode !== 'in' && mode !== 'any' && mode !== 'none') return 'misconfigured';
		if (mode === 'in' && !step.gate_ref_id) return 'misconfigured';
		const card = await db
			.prepare('SELECT stage_id FROM pipeline_cards WHERE contact_id = ?')
			.bind(contact.id)
			.first<{ stage_id: number }>();
		const hit = mode === 'none' ? !card : mode === 'any' ? !!card : card?.stage_id === step.gate_ref_id;
		return hit ? 'yes' : 'no';
	}

	// #170: the contact's company metric (no company / no value = NO).
	if (kind === 'company-metric') {
		const cond = decodeCondition(`${step.gate_name ?? ''}:${step.gate_value ?? ''}`);
		if (!cond) return 'misconfigured';
		return (await contactMatchesMetric(db, contact.id, cond)) ? 'yes' : 'no';
	}

	// Contact-shaped conditions share the gate evaluator (tag / no-tag / field-*).
	const hit = evalContactCondition(step, contact);
	return hit === null ? 'misconfigured' : hit ? 'yes' : 'no';
}

/** #395: did the contact really open this email step's campaign — a click, or an open that
 *  `classifyProxyOpen` doesn't flag as an Apple Mail / prefetch auto-open? */
async function contactOpenedStep(db: D1Database, emailStepId: number, contactId: number): Promise<boolean> {
	const rows = await db
		.prepare(
			`SELECT ev.type, ev.detail, ev.recorded_at,
			        (SELECT MIN(d.recorded_at) FROM events d
			          WHERE d.campaign_id = ev.campaign_id AND d.type = 'delivery' AND d.recipient_id = ev.recipient_id) AS delivered_at
			 FROM events ev
			 JOIN campaigns c ON c.id = ev.campaign_id
			 WHERE c.automation_step_id = ? AND ev.contact_id = ? AND ev.type IN ('open', 'click')
			 ORDER BY ev.type = 'click' DESC
			 LIMIT 50`
		)
		.bind(emailStepId, contactId)
		.all<{ type: string; detail: string | null; recorded_at: string; delivered_at: string | null }>();
	return rows.results.some((r) => r.type === 'click' || !classifyProxyOpen(parseDetail(r.detail), r.delivered_at, r.recorded_at));
}

function parseDetail(raw: string | null): unknown {
	if (!raw) return {};
	try {
		return JSON.parse(raw);
	} catch {
		return {};
	}
}

/**
 * Contact-shaped branch condition (#78; unified with gates #13/0029): the contains kinds
 * are evaluated inline (substring, case-insensitive, against the contact's meta field);
 * everything else goes through the shared conditional grammar. Null = misconfigured (#395:
 * the caller routes it NO).
 */
function evalContactCondition(step: StepRow, contact: ContactRow): boolean | null {
	if (step.gate_kind === 'field-contains' || step.gate_kind === 'field-not-contains') {
		const name = (step.gate_name ?? '').trim();
		const needle = (step.gate_value ?? '').trim();
		if (!name || !needle) return null;
		let meta: Record<string, unknown> = {};
		try {
			meta = JSON.parse(contact.meta ?? '{}') ?? {};
		} catch {
			/* malformed meta — treated as empty */
		}
		const hay = String(meta[name] ?? '');
		const hit = hay.toLowerCase().includes(needle.toLowerCase());
		return step.gate_kind === 'field-contains' ? hit : !hit;
	}
	const cond = gateCondition(step);
	return cond ? checkCondition(cond, buildCondCtx(contact.tags, contact.meta)) : null;
}

/**
 * Cancel the contact's active pass in one automation. This is the `end_automation`
 * write (#128): status cancelled, next run cleared, ended_at stamped. A contact with
 * no active pass is unchanged. Returns how many rows changed (0 or 1).
 */
export async function endActiveEnrollment(
	db: D1Database,
	automationId: number,
	contactId: number
): Promise<number> {
	const res = await db
		.prepare(
			`UPDATE automation_enrollments SET status='cancelled', next_run_at=NULL, ended_at=datetime('now')
			 WHERE automation_id=? AND contact_id=? AND status='active'`
		)
		.bind(automationId, contactId)
		.run();
	return res.meta.changes ?? 0;
}

/**
 * Cancel the contact's active pass in EVERY automation except `excludeAutomationId`. This
 * is the `end_all_automations` write (#128) — same per-row effect as `endActiveEnrollment`
 * (status cancelled, next run cleared, ended_at stamped), applied to every other active
 * pass in one statement. `excludeAutomationId` is always the automation the action step
 * itself lives in, so the pass currently running this step is never touched. Returns how
 * many rows changed (0 if the contact had no other active passes).
 */
export async function endAllOtherActiveEnrollments(
	db: D1Database,
	excludeAutomationId: number,
	contactId: number
): Promise<number> {
	const res = await db
		.prepare(
			`UPDATE automation_enrollments SET status='cancelled', next_run_at=NULL, ended_at=datetime('now')
			 WHERE contact_id=? AND automation_id!=? AND status='active'`
		)
		.bind(contactId, excludeAutomationId)
		.run();
	return res.meta.changes ?? 0;
}

/** Branch rule → condition string for the shared evaluator (#13/#75). Misconfigured = null
 *  (#395: the branch goes NO and records that it isn't configured). */
function gateCondition(step: StepRow): string | null {
	const name = (step.gate_name ?? '').trim().replaceAll('}', '').replaceAll('"', '');
	if (!name) return null;
	if (step.gate_kind === 'tag' || step.gate_kind === 'no-tag') {
		const negate = step.gate_kind === 'no-tag';
		// Null would fail this branch open (YES). A name the parser rejects must stay
		// a condition so checkCondition returns false, the same as before #126.
		return formatTagCondition(name, negate) ?? `${negate ? '!' : ''}tag:${name}`;
	}
	if (step.gate_kind === 'field-exists') return `field:${name}`;
	if (step.gate_kind === 'field-not-exists') return `!field:${name}`;
	if (step.gate_kind === 'field-eq')
		return `field:${name} == "${(step.gate_value ?? '').replaceAll('"', '').replaceAll('}', '')}"`;
	return null;
}

/** #807: the tags a tag step really changed (a tag the contact already had, or didn't have to
 *  remove, is not listed). */
export type AppliedTags = { added: { id: number; name: string }[]; removed: { id: number; name: string }[] };

/** Apply a tag step to the contact: every remove and add in ONE `db.batch` (atomic), so a contact
 *  never holds a tag the step removes together with one it adds. Each statement says whether it
 *  changed a row (`RETURNING`). Tags to add are found or created first. Idempotent. Firing other
 *  automations is the caller's (fireTagStepTriggers), only with the step's switch on. */
export async function applyTagAction(db: D1Database, step: Pick<StepRow, 'tag_changes' | 'tag_action' | 'tag_name'>, contactId: number): Promise<AppliedTags> {
	const changes = stepTagChanges(step);
	// Whatever is stored (a merge or rename, an old write), a tag the step also adds is never
	// removed: removing and re-adding it would report a change the contact never saw.
	const adding = new Set(changes.add.map((n) => n.toLowerCase()));
	const removes = changes.remove.filter((n) => !adding.has(n.toLowerCase()));
	const out: AppliedTags = { added: [], removed: [] };
	if (!changes.add.length && !removes.length) return out; // misconfigured step → no-op

	const adds: { id: number; name: string }[] = [];
	for (const name of changes.add) {
		const id = await ensureTag(db, name);
		if (id != null && !adds.some((t) => t.id === id)) adds.push({ id, name });
	}
	const stmts = [
		...removes.map((name) =>
			db
				.prepare(
					`DELETE FROM list_members
					 WHERE contact_id = ? AND list_id IN (SELECT id FROM lists WHERE name = ? COLLATE NOCASE AND kind = 'tag')
					 RETURNING list_id`
				)
				.bind(contactId, name)
		),
		...adds.map((t) => db.prepare('INSERT OR IGNORE INTO list_members (list_id, contact_id) VALUES (?, ?) RETURNING list_id').bind(t.id, contactId))
	];
	const res = await db.batch<{ list_id: number }>(stmts);
	removes.forEach((name, i) => {
		const rows = res[i]?.results ?? [];
		if (rows.length) out.removed.push({ id: rows[0].list_id, name });
	});
	adds.forEach((t, i) => {
		if ((res[removes.length + i]?.results ?? []).length) out.added.push(t);
	});
	// A tag both removed and added in this one step is where it started: not a change.
	const both = new Set(out.added.filter((t) => out.removed.some((r) => r.id === t.id)).map((t) => t.id));
	if (both.size) {
		out.added = out.added.filter((t) => !both.has(t.id));
		out.removed = out.removed.filter((t) => !both.has(t.id));
	}
	return out;
}

/**
 * #807: a tag step's real changes start other automations' "added to tag" starts. Never the
 * automation that made the change. Each new pass is inserted with this pass's chain (`nextChain`:
 * hops + 1 and the same start within 24 hours of the chain's start, else a fresh chain);
 * past TAG_CHAIN_MAX_HOPS nothing starts and, when a start was really refused (some target would
 * have begun or recorded a pass), the contact's path says why and the automation counts it (an
 * admin warning in the editor). The per-contact, per-tick cap of "Start an automation" action steps
 * (`actionEnrollGuard`) counts these starts too. A paused automation records the start like any
 * other (enrolled on resume by hand, which begins a new chain).
 * Removed tags: the "removed from tag" start comes with #808; `applied.removed` is where it plugs in.
 */
async function fireTagStepTriggers(db: D1Database, e: DueRow, stepId: number, applied: AppliedTags, ctx: TickCtx): Promise<void> {
	const targets: { automationId: number; status: string; triggerId: number; type: 'list_added' | 'tag_removed' }[] = [];
	for (const tag of applied.added) {
		for (const a of await listAddedAutomations(db, tag.id)) {
			if (a.id !== e.automation_id) targets.push({ automationId: a.id, status: a.status, triggerId: a.trigger_id, type: 'list_added' });
		}
	}
	// #808: a tag the step really took off starts the "Tag is removed" automations on it.
	for (const tag of applied.removed) {
		for (const t of await liveTriggersOfType(db, 'tag_removed', 't.trigger_list_id = ?', [tag.id])) {
			if (t.automation_id !== e.automation_id) targets.push({ automationId: t.automation_id, status: t.status, triggerId: t.id, type: 'tag_removed' });
		}
	}
	if (!targets.length) return;
	const contactId = e.contact_id;

	const chain = nextChain(e, stepNow(ctx));
	if (chain.hops > TAG_CHAIN_MAX_HOPS) {
		for (const t of targets) {
			if (!(await wouldStart(db, t.automationId, contactId))) continue;
			await noteChainCapped(db, e.automation_id, contactId, stepNow(ctx), { pass: e, stepId, kind: 'tag' });
			return;
		}
		return;
	}

	for (const t of targets) {
		if (t.status === 'paused') {
			await recordPendingTriggers(db, t.automationId, [contactId], t.type, t.triggerId, { restartable: [contactId], actorAutomationId: e.automation_id });
			continue;
		}
		const count = ctx.actionEnrollGuard.get(contactId) ?? 0;
		if (count >= STARTS_PER_CONTACT_PER_TICK) {
			await logEvent(db, e, stepId, 'tag', chainStoppedText('tick'));
			return;
		}
		const r = await enroll(db, t.automationId, [contactId], {
			now: stepNow(ctx),
			trigger: { id: t.triggerId, type: t.type },
			restartable: [contactId],
			actorAutomationId: e.automation_id,
			chainHops: chain.hops,
			chainStartedAt: chain.startedAt
		});
		if (r.enrolled > 0) ctx.actionEnrollGuard.set(contactId, count + 1);
	}
}

/** Find a tag by name, or create it. Lookup is case-insensitive so a second spelling
 *  does not create another row. Does not add a contact. */
export async function ensureTag(db: D1Database, name: string): Promise<number | null> {
	const tagName = name.trim();
	if (!tagName) return null;
	const existing = await db
		.prepare("SELECT id FROM lists WHERE name = ? COLLATE NOCASE AND kind = 'tag'")
		.bind(tagName)
		.first<{ id: number }>();
	if (existing) return existing.id;
	const created = await db
		.prepare("INSERT INTO lists (name, kind) VALUES (?, 'tag') RETURNING id")
		.bind(tagName)
		.first<{ id: number }>();
	return created?.id ?? null;
}

/** Find-or-create a tag list (kind='tag') and add the contact. Idempotent — membership
 *  PK (list_id, contact_id) makes re-adds a no-op. Shared by tag steps (engine) and
 *  engagement auto-tagging at webhook time (#42). #806: true when the contact was not already
 *  tagged (the membership row is new) — what `autoEnroll`'s `added` needs. */
export async function addTag(db: D1Database, name: string, contactId: number): Promise<boolean> {
	const tagId = await ensureTag(db, name);
	if (tagId == null) return false;
	const res = await db
		.prepare('INSERT OR IGNORE INTO list_members (list_id, contact_id) VALUES (?, ?)')
		.bind(tagId, contactId)
		.run();
	return (res.meta?.changes ?? 0) > 0;
}

/** #250: a step's email — its editor blocks when set, else the markdown as before. */
function renderStepBody(step: StepRow, signature: EmailSignature | null): { html: string; text: string } {
	return renderBody(
		{ blocks: storedBlocks(step.body_blocks), md: step.body_md },
		{ preheader: step.preheader ?? undefined, signature }
	);
}

/** #398: variant B of an A/B test — its own body when set (markdown), else the step's body;
 *  its own preheader when set, else the step's. */
export function renderVariantBody(step: StepRow, signature: EmailSignature | null): { html: string; text: string } {
	const ownBody = (step.ab_body_md ?? '').trim();
	return renderBody(
		ownBody ? { blocks: null, md: ownBody } : { blocks: storedBlocks(step.body_blocks), md: step.body_md },
		{ preheader: (step.ab_preheader ?? '').trim() || step.preheader || undefined, signature }
	);
}

/** One campaign per step. The partial-unique index on automation_step_id makes the
 *  insert race-safe; on conflict we fall through to the re-select. */
async function getOrCreateStepCampaign(
	db: D1Database,
	automationId: number,
	step: StepRow,
	signature: EmailSignature | null
): Promise<number> {
	const existing = await db
		.prepare(`SELECT id FROM campaigns WHERE automation_step_id = ? LIMIT 1`)
		.bind(step.id)
		.first<{ id: number }>();
	if (existing) return existing.id;

	const { html } = renderStepBody(step, signature);
	const created = await db
		.prepare(
			// The conflict target must repeat the partial index's WHERE predicate.
			`INSERT INTO campaigns (subject, body_md, body_html, list_id, from_email, status, automation_id, automation_step_id, sent_at)
			 VALUES (?, ?, ?, NULL, ?, 'sending', ?, ?, NULL)
			 ON CONFLICT(automation_step_id) WHERE automation_step_id IS NOT NULL DO NOTHING
			 RETURNING id`
		)
		.bind(step.subject, step.body_md, html, step.from_email, automationId, step.id)
		.first<{ id: number }>();
	if (created) return created.id;

	// Lost the insert race to a concurrent tick — read the winner's row.
	const won = await db
		.prepare(`SELECT id FROM campaigns WHERE automation_step_id = ? LIMIT 1`)
		.bind(step.id)
		.first<{ id: number }>();
	if (!won) throw new Error(`step campaign missing after conflict for step ${step.id}`);
	return won.id;
}

// --- Auto-enrollment for the `list_added` trigger (#6) --------------------------
// Called from every path that adds a contact to a list (CSV import, manual add,
// bulk add-to-list/segment, and the ingest API). Best-effort: callers wrap these
// so a failure never breaks the contact-add happy path.

function chunkArr<T>(arr: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
	return out;
}

/** #805: every list_added trigger on `listId` (one automation may have several). */
async function listAddedAutomations(db: D1Database, listId: number): Promise<{ id: number; status: string; trigger_id: number }[]> {
	const rows = await liveTriggersOfType(db, 'list_added', 't.trigger_list_id = ?', [listId]);
	return rows.map((t) => ({ id: t.automation_id, status: t.status, trigger_id: t.id }));
}

/**
 * #806: what a list / tag add really did. `added` = the contacts whose membership row did not
 * exist before this add (the caller knows: `INSERT OR IGNORE … RETURNING`, or `changes`). A
 * restart-mode automation only restarts those; a contact who was already a member is never
 * restarted. `actorAutomationId` = the automation whose own email's tag-on-open / tag-on-click
 * made this add (its own start is not fired by it). Who 'once' / 'multiple' enroll is unchanged.
 */
export type ListAdd = { added: number[]; actorAutomationId?: number | null };

/** Enroll the given contact ids into any active list_added automation on `listId`. #397: a
 *  PAUSED one records them instead (offered for enrollment on resume, never automatic). */
export async function autoEnroll(db: D1Database, listId: number, contactIds: number[], add: ListAdd): Promise<void> {
	if (!listId || contactIds.length === 0) return;
	const autos = await listAddedAutomations(db, listId);
	if (autos.length === 0) return;
	// #884: nobody who opted out of this list (a topic) starts its automations by being put back on it.
	const out = await optedOutIds(db, contactIds, listId);
	if (out.size) contactIds = contactIds.filter((id) => !out.has(id));
	if (contactIds.length === 0) return;
	for (const a of autos) {
		if (a.status === 'paused')
			await recordPendingTriggers(db, a.id, contactIds, 'list_added', a.trigger_id, { restartable: add.added, actorAutomationId: add.actorAutomationId ?? null });
		else
			await enroll(db, a.id, contactIds, {
				trigger: { id: a.trigger_id, type: 'list_added' },
				restartable: add.added,
				actorAutomationId: add.actorAutomationId ?? null
			});
	}
}

/** Same, but for callers that hold emails (import/manual add). Resolves ids only if
 *  a triggered automation actually exists, so the common case is one cheap query.
 *  #806: `add.added` = contact ids whose membership row is new (see ListAdd). */
export async function autoEnrollByEmails(db: D1Database, listId: number, emails: string[], add: ListAdd): Promise<void> {
	if (!listId || emails.length === 0) return;
	const autos = await listAddedAutomations(db, listId);
	if (autos.length === 0) return;

	const ids: number[] = [];
	for (const part of chunkArr(emails, 100)) {
		const placeholders = part.map(() => '?').join(',');
		const rows = await db
			.prepare(`SELECT id FROM contacts WHERE email IN (${placeholders})`)
			.bind(...part)
			.all<{ id: number }>();
		ids.push(...rows.results.map((r) => r.id));
	}
	// #884: skip whoever opted out of this list (a topic), as autoEnroll does.
	const optedOut = await optedOutIds(db, ids, listId);
	if (optedOut.size) ids.splice(0, ids.length, ...ids.filter((id) => !optedOut.has(id)));
	if (ids.length === 0) return;
	for (const a of autos) {
		if (a.status === 'paused') await recordPendingTriggers(db, a.id, ids, 'list_added', a.trigger_id, { restartable: add.added });
		else await enroll(db, a.id, ids, { trigger: { id: a.trigger_id, type: 'list_added' }, restartable: add.added });
	}
}

function bumpCampaignSent(db: D1Database, campaignId: number): D1PreparedStatement {
	return db
		.prepare(
			`UPDATE campaigns
			 SET recipient_count = recipient_count + 1,
			     status = 'sent',
			     sent_at = COALESCE(sent_at, datetime('now'))
			 WHERE id = ?`
		)
		.bind(campaignId);
}
