import { loadRuleRetention } from '$lib/server/rule-retention';
import { retryOutcome } from '$lib/retry-outcome';
import { error, fail, redirect, type Actions, type RequestEvent } from '@sveltejs/kit';
import { triggerConfigForOutput } from '$lib/engagement-trigger';
import { fromPreviousStats } from '$lib/server/automation-from-previous';
import { maybeSentSql } from '$lib/server/email-outcome';
import { lastEnrollmentId, pendingTriggerCampaigns, stampPendingFires } from '$lib/server/pending-trigger-fires';
import { isValidKey } from '$lib/server/crypto-box';
import { WEBHOOK_CLEARED_NOTE } from '$lib/automation-actions';
import { SITE_CHOICE_REQUIRED, parseSiteChoice } from '$lib/site-trigger';
import { appHosts, notifyOutsideWarnings, notifyUnverifiedWarnings, withActionTitles } from '$lib/server/automation-action-config';
import type { PageServerLoad } from './$types';
import { getDB, env, FINISH_SETUP_SENDING, mailToken, sendingUnconfigured } from '$lib/server/db';
import { mailSetup } from '$lib/server/mail';
import { MERGE_TAGS } from '$lib/server/email';
import { enrollContactsInAutomation, restartEnrollment } from '$lib/server/automations';
import { enrollSkipText } from '$lib/server/contact-bulk';
import { enrollSkipReason, enrollSkipRows } from '$lib/server/enroll-reason';
import { enrollFromList, listEnrollPreview } from '$lib/server/automation-enroll';
import { ensureSegmentBaseline, segmentBaselineExists, segmentEligibleCount, segmentTriggersOf } from '$lib/server/segment-trigger';
import { triggersForOutput, triggersOf, type TriggerRow } from '$lib/server/automation-triggers';
import { fromAllowed, getSettings, getTimezone } from '$lib/server/settings';
import { formatDateTime } from '$lib/report-view';
import { dismissFailingTriggers, failingTriggers } from '$lib/server/contact-triggers';
import { allLabelsWithCounts, listLabels } from '$lib/server/automation-labels';
import { activationProblems, deleteAutomations, noteStatusChange, overdueEnrollments, statusChangedAt, webhookNotes, deletedGoalTags } from '$lib/server/automation-bulk';
import { tagLoopFor, tagLoopWarning } from '$lib/server/automation-tag-loops';
import { ageAutomation, logRowText, recentTestToolLog, skipStatus, skipWait, testToolsOn, userActor } from '$lib/server/test-tools';
import { shiftSeconds, SHIFT_RANGE_ERROR } from '$lib/test-tools';
import { GOTO_MAX_JUMPS_PER_PASS, gotoLoopWarnings } from '$lib/automation-action-labels';
import { listStages } from '$lib/server/pipeline';
import {
	INSPECTOR_PAGE_SIZE,
	automationStepRows,
	automationStepStats,
	enrollPreviewCount,
	enrollmentCounts,
	enrollmentPage
} from '$lib/server/automation-read';
import { publicBaseUrlFor } from '$lib/server/public-url';
import { bodyIsEmpty, readComposeBody } from '$lib/server/compose-body';
import { sendTestEmail } from '$lib/server/test-send';
import { BILLING_TAGS_BLANKED_NOTE } from '$lib/server/billing-merge';
import { saveStepUndo, takeStepUndo } from '$lib/server/step-undo';
import { isEmail } from '$lib/csv';
import { parseApprovedSenders } from '$lib/approved-senders';
import { normalizeRuleSet, parseGateRules, type ConditionRule, type ConditionRuleSet } from '$lib/condition-rules';
import { triggerEmailNames, triggerEmailOptions, triggerLinkOptions } from '$lib/server/engagement-trigger-read';
import { storedBlocks } from '$lib/server/compose-body';
import {
	cancelEnrollment,
	cleanDay,
	clearPendingTriggers,
	funnelStats,
	logStatusChanges,
	pendingTriggerCount,
	pendingTriggerGroups,
	clearPendingTriggerContacts, pendingOptedOut,
	predecessors,
	statusHistory,
	timelineFor
} from '$lib/server/automation-flow';
import { parseExitRules, parseWait, type WaitSpec } from '$lib/automation-flow';
import { topicRows } from '$lib/server/topics';
import { topicDisplay } from '$lib/topics';
import { automationPresendChecks } from '$lib/server/automation-checks';
import { abTestsFor } from '$lib/server/automation-ab';
import { canSeeBilling } from '$lib/server/integrations/zoho';
import { scorePicker } from '$lib/server/scoring/query';
import { fieldPicker } from '$lib/server/custom-fields';
import { formPicker } from '$lib/server/form-reads';
import { forPicker, ruleListIds } from '$lib/server/group-archive';
// #345: every builder edit goes through the shared write layer (also used by the assistant,
// the API and MCP); this file only parses the drawer's form fields into its input.
import {
	addLabel,
	addStep,
	deleteStep,
	duplicateAutomation,
	duplicateStep,
	moveStep,
	pickVariantWinner,
	removeLabel,
	renameAutomation,
	reorderSteps,
	restoreStepSnapshot,
	setExitRules,
	setReentry,
	setStepVariant,
	setStepWait,
	setEntryRules,
	entryRulesProblem,
	addTrigger,
	removeTrigger,
	setTrigger,
	updateTrigger,
	stepSnapshot,
	updateStep,
	type Actor,
	type WriteOpts
} from '$lib/server/automation-write';
import {
	GATE_KINDS,
	toSeconds,
	type ActionSpec,
	type BranchCondition,
	type StepFields,
	type StepType,
	type TriggerSpec
} from '$lib/automation-spec';

type Automation = {
	id: number;
	name: string;
	status: string;
	trigger_type: string;
	trigger_list_id: number | null;
	trigger_metric: string | null; // #170: company_metric trigger
	trigger_direction: string | null;
	trigger_threshold: number | null;
	trigger_site_id: number | null; // #154: site_visit trigger (NULL = any site)
	trigger_path_op: string | null;
	trigger_path: string | null;
	trigger_cooldown_hours: number | null;
	trigger_stage_id: number | null; // #207: pipeline_stage_entered trigger
	reentry: string; // 'once' | 'multiple' | 'restart' (#806)
	restart_window_seconds: number; // #806
	resend_guard_days: number; // #806
	topic_list_id: number | null; // #414: the topic every email step belongs to (NULL = none)
	created_at: string;
	exit_rules: string | null; // #397: exit goals (JSON)
	trigger_config: string | null; // #412: email_opened / email_clicked config (JSON)
	entry_rules: string | null; // #412: entry conditions (ConditionRuleSet JSON)
	chain_capped_count?: number; // #807: tag changes stopped by the chain limit
	chain_capped_at?: string | null;
};

/** #472: every group id this automation points at — trigger (column or config), topic, entry
 *  and exit rules, Condition steps — so an archived one stays in the pickers as "(archived)". */
function automationListRefs(
	a: Automation,
	triggers: TriggerRow[],
	steps: { gate_ref_id: number | null; gate_rules: string | null; wait_config?: string | null }[]
): number[] {
	const out: (number | null)[] = [a.topic_list_id, ...ruleListIds(a.entry_rules)];
	// #805: every start trigger.
	for (const t of triggers) {
		out.push(t.trigger_list_id);
		try {
			const cfg = t.trigger_config ? JSON.parse(t.trigger_config) : null;
			if (cfg && typeof cfg === 'object') out.push(Number(cfg.list_id) || null, Number(cfg.topic_list_id) || null);
		} catch {
			// unreadable config — nothing to keep
		}
	}
	for (const r of parseExitRules(a.exit_rules)) if (r.kind === 'segment') out.push(r.list_id);
	for (const s of steps) {
		out.push(s.gate_ref_id, ...ruleListIds(s.gate_rules));
		// #626: a rules wait's list / topic rules.
		const w = parseWait(s.wait_config ?? null);
		if (w?.mode === 'rules' && w.rules) out.push(...ruleListIds(JSON.stringify(w.rules)));
	}
	return out.filter((n): n is number => typeof n === 'number');
}

/** #809: the activation confirm's go-to warnings (a go-to pointing back with no wait in between). */
async function gotoLoopWarningsFor(db: D1Database, id: number): Promise<string[]> {
	const rows = await db
		.prepare('SELECT id, position, type, parent_step_id, branch_label, action_kind, target_step_id, delay_before_seconds FROM automation_steps WHERE automation_id = ?')
		.bind(id)
		.all<{ id: number; position: number; type: string; parent_step_id: number | null; branch_label: string | null; action_kind: string | null; target_step_id: number | null; delay_before_seconds: number | null }>();
	return gotoLoopWarnings(rows.results, GOTO_MAX_JUMPS_PER_PASS);
}

async function getAutomation(db: D1Database, id: number): Promise<Automation> {
	const a = await db
		.prepare('SELECT id, name, status, trigger_type, trigger_list_id, trigger_metric, trigger_direction, trigger_threshold, trigger_site_id, trigger_path_op, trigger_path, trigger_cooldown_hours, trigger_stage_id, reentry, restart_window_seconds, resend_guard_days, topic_list_id, created_at, exit_rules, trigger_config, entry_rules, chain_capped_count, chain_capped_at FROM automations WHERE id = ?')
		.bind(id)
		.first<Automation>();
	if (!a) throw error(404, 'Automation not found');
	return a;
}

export const load: PageServerLoad = async (event) => {
	const db = getDB(event);
	const id = Number(event.params.id);
	if (!id) throw error(404, 'Automation not found');

	const automation = await getAutomation(db, id);
	const triggers = await triggersOf(db, id); // #805: every start trigger, in order

	const steps = await automationStepRows(db, id);

	const counts = await enrollmentCounts(db, id);
	// #887: failed passes whose email may have been sent, and that Retry could send again.
	const maybeSent =
		counts.failed > 0
			? ((
					await db
						.prepare(`SELECT COUNT(*) AS n FROM automation_enrollments e WHERE e.automation_id = ? AND e.status = 'failed' AND ${maybeSentSql('e')}`)
						.bind(id)
						.first<{ n: number }>()
				)?.n ?? 0)
			: 0;

	const listRows = await db
		.prepare(`SELECT id, name, kind, archived_at, (kind = 'segment' AND rules IS NOT NULL) AS dynamic FROM lists ORDER BY kind, name`)
		.all<{ id: number; name: string; kind: string; archived_at: string | null; dynamic: number }>();
	// #472: archived groups only where this automation already uses them (labelled "(archived)").
	const lists = { results: forPicker(listRows.results, automationListRefs(automation, triggers, steps)) };

	// #396: the inspector filters + pages in SQL (?insp_q, ?insp_status, ?insp_step, ?insp_page).
	const sp = event.url.searchParams;

	// Per-step funnel (#14) + branch yes/no counts, over all time: the canvas pills and the Activity tile.
	const stepStats = await automationStepStats(db, id);
	const inspFilter = {
		q: (sp.get('insp_q') ?? '').slice(0, 200),
		status: sp.get('insp_status') ?? '',
		step: Number(sp.get('insp_step')) || null,
		page: Math.max(1, Math.floor(Number(sp.get('insp_page')) || 1))
	};
	const inspector = await enrollmentPage(db, id, {
		q: inspFilter.q,
		status: inspFilter.status,
		stepId: inspFilter.step,
		limit: INSPECTOR_PAGE_SIZE,
		offset: (inspFilter.page - 1) * INSPECTOR_PAGE_SIZE
	});

	// Branch decisions for the enrollments on this inspector page — grouped client-side.
	const branchHits = await db
		.prepare(
			`SELECT bh.step_id, bh.enrollment_id, bh.label, bh.decided_at
			 FROM automation_branch_hits bh
			 WHERE bh.enrollment_id IN (SELECT value FROM json_each(?))`
		)
		.bind(JSON.stringify(inspector.rows.map((e) => e.id)))
		.all<{ step_id: number; enrollment_id: number; label: string; decided_at: string }>();

	// #397: each inspector pass's full path (appended timeline) with timestamps.
	const timeline = await timelineFor(db, inspector.rows.map((e) => e.id));

	// #397: Performance funnel (reached / exited by goal per step) in the picked date range.
	const perfRange = { from: cleanDay(sp.get('perf_from')), to: cleanDay(sp.get('perf_to')) };
	const funnel = await funnelStats(db, id, perfRange);
	// #888: the Performance tab's own counts. Only that tab shows them (once anyone has been in the
	// automation), and only a picked range needs a second read: without one they are the counts above.
	const showPerformance = steps.length > 0 && counts.active + counts.completed + counts.cancelled + counts.restarted + counts.failed > 0;
	const perfStats = showPerformance && (perfRange.from || perfRange.to) ? await automationStepStats(db, id, perfRange) : stepStats;

	// #396 status strip: the next due step of a live flow.
	const nextRun = await db
		.prepare(`SELECT MIN(next_run_at) AS at FROM automation_enrollments WHERE automation_id = ? AND status = 'active'`)
		.bind(id)
		.first<{ at: string | null }>();
	const settings = await getSettings(db);
	const defaultFrom = settings.default_from || (event.platform?.env?.POSTMARK_FROM ?? '');

	const labels = await listLabels(db, id);
	const allLabels = (await allLabelsWithCounts(db)).map((x) => x.label);

	// #128: action-step target picker — every OTHER automation (self is never a valid
	// target), active ones first so the common case (target something live) sorts to the
	// top, then alphabetical within each group.
	const targetAutomations = await db
		.prepare(
			`SELECT id, name, status FROM automations
			 WHERE id != ?
			 ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, name COLLATE NOCASE`
		)
		.bind(id)
		.all<{ id: number; name: string; status: string }>();

	// #154: "Visits a page" trigger site picker (disabled sites listed too, so a saved
	// choice still shows; the trigger only fires for an enabled site's beacons anyway).
	const trackingSites = await db
		.prepare('SELECT id, name, domain, enabled FROM tracking_sites ORDER BY name COLLATE NOCASE')
		.all<{ id: number; name: string; domain: string; enabled: number }>();

	// #807: a tag-change loop through this automation, shown as a warning in the editor.
	const tagLoop = await tagLoopFor(db, id);
	// #808: a start trigger that keeps failing (the heartbeat retries it, backing off).
	const failing = await failingTriggers(db, id);
	// #811: the test tools (admins, only while the install turns them on).
	const testTools = testToolsOn(event.platform?.env) && isAdminUser(event);
	const testLog = testTools ? (await recentTestToolLog(db, { type: 'automation', id })).map((r) => ({ at: r.created_at, text: logRowText(r) })) : [];

	return {
		// #833: open / click configs go to the page as parsed, never as stored.
		automation: { ...automation, trigger_config: triggerConfigForOutput(automation.trigger_type, automation.trigger_config) },
		testTools,
		testLog,
		tagLoopWarning: tagLoop ? tagLoopWarning(tagLoop) : null,
		// #807: the chain warning's last time, in Settings → Timezone.
		chainCappedAt: automation.chain_capped_at ? formatDateTime(automation.chain_capped_at, await getTimezone(db)) : null,
		triggerFailing: failing.count ? { count: failing.count, at: failing.failed_at ? formatDateTime(failing.failed_at, await getTimezone(db)) : null } : null,
		triggers: triggersForOutput(triggers),
		// #254: blocks parsed + sanitised for the editor (NULL = a markdown step).
		steps: steps.map((s) => ({ ...s, body_blocks: storedBlocks(s.body_blocks) })),
		counts,
		maybeSent,
		stepStats,
		perfStats,
		lists: lists.results,
		// #414: the optional topic picker (public label; a hidden one says so).
		topics: (await topicRows(db)).map((t) => ({ id: t.id, label: topicDisplay(t)?.label ?? `${t.name} (hidden: no label)` })),
		// #467: the score pickers (Condition / entry rules, the score_changed trigger, Adjust score).
		scores: await scorePicker(db, { all: true }),
		customFields: await fieldPicker(db),
		// #516: the form_submitted trigger + the Forms rule kinds (questions for "Answer to a form question").
		forms: await formPicker(db),
		activeEnrollments: counts.active,
		defaultFrom,
		// #396: the step drawer's From picker (the setting Compose's sends are checked against).
		approvedSenders: parseApprovedSenders(settings.approved_senders),
		// #396: where an email step's "Send test" goes — never chosen in the browser.
		testTo: await testRecipient(db, event.locals?.user?.id ?? null, defaultFrom),
		statusSince: automation.status === 'draft' ? automation.created_at : await statusChangedAt(db, id),
		nextRunAt: nextRun?.at ?? null,
		now: new Date().toISOString(),
		mergeTags: MERGE_TAGS,
		enrollments: inspector.rows,
		inspector: { total: inspector.total, pageSize: INSPECTOR_PAGE_SIZE, ...inspFilter },
		branchHits: branchHits.results,
		// #397
		timeline: Object.fromEntries(timeline),
		funnel: {
			...funnel,
			predecessors: Object.fromEntries(predecessors(steps)),
			// #888: From previous over the same passes (of those that reached the step before in the range).
			fromPrevious: showPerformance ? await fromPreviousStats(db, id, predecessors(steps), perfRange) : {},
			range: perfRange
		},
		exitRules: parseExitRules(automation.exit_rules),
		// #812: exit goals whose tag was deleted (inert): named on the goals tile.
		goalTagsMissing: await deletedGoalTags(db, automation.exit_rules),
		// #412: titles of the emails the trigger names; the entry conditions.
		triggerEmails: await triggerEmailNames(db, triggers),
		entryRules: parseGateRules(automation.entry_rules),
		// #886: how far back form submissions and site activity go (beside "did not" rules).
		retention: await loadRuleRetention(db),
		statusHistory: await statusHistory(db, id),
		pendingTriggers: await pendingTriggerCount(db, id),
		// #398: A/B tests on email steps (variant B + per-variant stats), keyed by step id.
		abTests: await abTestsFor(db, id),
		labels,
		allLabels,
		targetAutomations: targetAutomations.results,
		trackingSites: trackingSites.results,
		// #207: stage pickers (trigger, pipeline action step, pipeline-stage condition).
		pipelineStages: (await listStages(db)).map((st) => ({ id: st.id, name: st.name, color: st.color, kind: st.kind })),
		// #221: the Condition rule builder's "Company is …" picker (same cap as /lists/[id]).
		companies: (await db.prepare('SELECT id, name FROM companies ORDER BY name COLLATE NOCASE LIMIT 500').all<{ id: number; name: string }>())
			.results,
		// #445: the Billing company-metric group (trigger, Condition rules) only with billing access.
		billing: await canSeeBilling(db, event.locals?.user ?? null),
		// #810: Notify someone's people picker (every address shown); webhook steps are edited by
		// admins only; which webhook steps have a signing secret (never the secret; its last 4
		// characters for admins only).
		teamMembers: (
			await db
				.prepare(
					"SELECT id, COALESCE(NULLIF(TRIM(name), ''), github_login, email) AS label, email, email_verified_at FROM users WHERE disabled_at IS NULL ORDER BY label COLLATE NOCASE"
				)
				.all<{ id: number; label: string | null; email: string | null; email_verified_at: string | null }>()
		).results.map((u) => {
			// Only a verified address is a team address (see notifyPeople).
			const email = u.email_verified_at ? (u.email ?? '').trim().toLowerCase() || null : null;
			return { id: u.id, label: u.label ?? `User ${u.id}`, email, hasEmail: !!email };
		}),
		isAdmin: isAdminUser(event),
		mailKeySet: isValidKey(event.platform?.env?.MAIL_TOKEN_KEY),
		webhookSecrets: Object.fromEntries(
			(
				await db
					.prepare("SELECT id, action_secret_hint FROM automation_steps WHERE automation_id = ? AND action_kind = 'webhook' AND action_secret IS NOT NULL")
					.bind(id)
					.all<{ id: number; action_secret_hint: string | null }>()
			).results.map((r) => [r.id, isAdminUser(event) ? (r.action_secret_hint ?? 'set') : 'set'])
		) as Record<number, string>,
		// #810: the notify / update a field / webhook titles with every address and the field labels.
		// The canvas shows up to 3 addresses ("and N more"); the tooltip has them all.
		actionStepTitles: Object.fromEntries(
			(await withActionTitles(db, steps, 3)).filter((s) => s.action_title).map((s) => [s.id, s.action_title!])
		) as Record<number, string>,
		actionStepFullTitles: Object.fromEntries(
			(await withActionTitles(db, steps)).filter((s) => s.action_title).map((s) => [s.id, s.action_title!])
		) as Record<number, string>,
		clearedCopies: Number(event.url.searchParams.get('cleared') ?? 0) || 0
	};
};

export const actions: Actions = {
	rename: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const name = String((await event.request.formData()).get('name') ?? '');
		const r = await renameAutomation(db, id, { name }, actorOf(event));
		if (!r.ok) return fail(r.status ?? 400, { error: r.error });
		return { ok: true };
	},

	setTrigger: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const data = await event.request.formData();
		// #412: the drawer also posts the entry conditions (Advanced); checked before anything is saved.
		const entry = data.has('entry_rules') ? entryRulesFromForm(data) : undefined;
		if (entry && !entry.ok) return fail(400, { error: entry.error });
		if (entry?.ok) {
			const p = await entryRulesProblem(db, id, entry.set);
			if (p) return fail(400, { error: p });
		}
		// #805: `trigger_id` = change that start trigger (manual removes it); `add=1` = add one
		// more (manual adds nothing); neither = this becomes the only trigger (as before #805).
		const triggerId = Number(data.get('trigger_id')) || 0;
		const adding = String(data.get('add') ?? '') === '1';
		const spec = triggerFromForm(data);
		// #853: with two or more tracking sites a "Visits a page" trigger names its site or Any
		// tracked site on purpose; an empty choice never falls back to every site. Before any write.
		if (spec.type === 'site_visit' && parseSiteChoice(String(data.get('trigger_site_id') ?? '')) === 'missing') {
			const sites = await db.prepare('SELECT COUNT(*) AS n FROM tracking_sites').first<{ n: number }>();
			if ((sites?.n ?? 0) > 1) return fail(400, { error: SITE_CHOICE_REQUIRED });
		}
		// #833: the drawer's "Match every click to <site>" box, the only way to keep a link held for
		// review as the site's address. Its own field, never read from the posted config.
		const confirmed = String(data.get('confirm_site_link') ?? '').trim();
		const triggerOpts = confirmed ? { confirmSiteLinks: [confirmed] } : {};
		if (!(adding && spec.type === 'manual')) {
			const r = triggerId
				? await updateTrigger(db, id, { trigger_id: triggerId, trigger: spec }, actorOf(event), triggerOpts)
				: adding
					? await addTrigger(db, id, spec, actorOf(event), triggerOpts)
					: await setTrigger(db, id, spec, actorOf(event), triggerOpts);
			if (!r.ok) return fail(r.status ?? 400, { error: r.error });
		}
		if (entry?.ok) {
			const e = await setEntryRules(db, id, { rules: entry.set }, actorOf(event));
			if (!e.ok) return fail(e.status ?? 400, { error: e.error });
		}
		return { ok: true };
	},

	// #805: remove one start trigger (the last one leaves "only when someone is added by hand").
	removeTrigger: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const triggerId = Number((await event.request.formData()).get('trigger_id')) || 0;
		const r = await removeTrigger(db, id, { trigger_id: triggerId }, actorOf(event));
		if (!r.ok) return fail(r.status ?? 400, { error: r.error });
		return { ok: true };
	},

	// #412: the engagement trigger's "Select email" options (`q` narrows, ≤ 50) and, for one
	// email, its "Select link" options. Read-only, called by the trigger drawer.
	triggerEmails: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const q = String((await event.request.formData()).get('q') ?? '').slice(0, 200);
		return { triggerEmailOptions: await triggerEmailOptions(db, id, q) };
	},

	triggerLinks: async (event) => {
		const db = getDB(event);
		const data = await event.request.formData();
		const campaignId = Number(data.get('campaign_id')) || 0;
		const stepId = Number(data.get('step_id')) || 0;
		const links = campaignId || stepId ? await triggerLinkOptions(db, campaignId ? { campaign_id: campaignId } : { step_id: stepId }) : [];
		return { triggerLinkOptions: links };
	},

	// Re-entry policy: 'once' (any prior pass blocks re-enrollment — the default),
	// 'multiple' (a contact can re-enter after a pass ends; one active pass at a time) or #806
	// 'restart' (a start trigger mid-flow moves them back to the first step), with
	// `restart_window_seconds` ("Do not restart more often than every …"; kept when not posted).
	setReentry: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const form = await event.request.formData();
		const reentry = String(form.get('reentry') ?? '');
		const raw = form.get('restart_window_seconds');
		const days = form.get('resend_guard_days');
		const r = await setReentry(
			db,
			id,
			{
				reentry,
				restart_window_seconds: raw === null ? undefined : String(raw),
				resend_guard_days: days === null ? undefined : String(days)
			},
			actorOf(event)
		);
		if (!r.ok) return fail(r.status ?? 400, { error: r.error });
		return { ok: true };
	},

	// #414: the topic every email step belongs to ('' = none). Contacts who opted out of it on
	// the preference page skip the emails; the flow continues.
	setTopic: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const raw = Number((await event.request.formData()).get('topic_list_id') ?? '') || 0;
		const topic = raw
			? await db.prepare("SELECT id FROM lists WHERE id = ? AND kind = 'list' AND public_topic = 1").bind(raw).first<{ id: number }>()
			: null;
		if (raw && !topic) return fail(400, { error: 'That list is not a subscription topic.' });
		const res = await db.prepare('UPDATE automations SET topic_list_id = ? WHERE id = ?').bind(topic?.id ?? null, id).run();
		if (!res.meta.changes) return fail(404, { error: 'Automation not found.' });
		return { ok: true };
	},

	// #395: the full activation check (every step finished and complete, the trigger and every
	// reference still there). Problems come back with step ids so the editor can link to each.
	// Contacts already due (a paused flow) send within minutes of activation, so that needs
	// `confirm=1` — the first post returns the count for the editor's confirm.
	activate: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const automation = await getAutomation(db, id);
		const data = await event.request.formData();
		const confirmed = String(data.get('confirm') ?? '') === '1';
		// #398: "Activate anyway" past blocking pre-send checks (Compose's "Send anyway").
		const checksOk = String(data.get('checks_ok') ?? '') === '1';

		const problems = await activationProblems(db, id);
		if (problems.length) {
			const error = problems.length === 1 ? 'Fix this before activating:' : `Fix these ${problems.length} things before activating:`;
			return fail(400, { error, activationProblems: problems });
		}
		// #398: Compose's pre-send checks on every email step (and variant B of a running A/B
		// test). A block stops activation until the operator confirms; warnings never do.
		if (automation.status !== 'active') {
			const checks = await automationPresendChecks(db, id, { media: event.platform?.env?.MEDIA });
			if (checks.blocks > 0 && !checksOk) {
				const steps = checks.steps
					.filter((st) => st.report.blocks + st.report.warns > 0)
					.map((st) => ({ ...st, report: { ...st.report, checks: st.report.checks.filter((c) => c.level !== 'pass') } }));
				return fail(400, { activateChecks: { steps, blocks: checks.blocks, warns: checks.warns } });
			}
		}
		// #413: a rule-based segment trigger only fires for contacts who enter after activation;
		// the first activation offers to enroll the ones already in it.
		// #805: each segment trigger keeps its own baseline. The offer lists every segment whose
		// trigger has none yet (once per segment), each with its count; the user ticks which to
		// enroll (`enroll_list`, a list id each). The rest are baselined silently.
		const segs = automation.status !== 'active' ? await segmentTriggersOf(db, id) : [];
		const fresh: typeof segs = [];
		for (const sg of segs) {
			if (fresh.some((f) => f.list_id === sg.list_id)) continue;
			if (!(await segmentBaselineExists(db, sg.trigger_id, sg.list_id))) fresh.push(sg);
		}
		if (automation.status !== 'active' && !confirmed) {
			const overdue = await overdueEnrollments(db, id);
			const segments: { list_id: number; name: string; members: number }[] = [];
			for (const sg of fresh) {
				const members = await segmentEligibleCount(db, sg.rules);
				if (members > 0) segments.push({ list_id: sg.list_id, name: sg.name, members });
			}
			// #807: a loop of automations starting each other through tag changes is a warning
			// in the confirm, never a block.
			const loop = await tagLoopFor(db, id);
			// #809: a go-to pointing back with no wait in between (a warning, never a block).
			const gotoWarnings = await gotoLoopWarningsFor(db, id);
			// #810: a notify step that emails an address outside the team asks first too.
			const outsideWarnings = await notifyOutsideWarnings(db, id);
			// #810: chosen team members who can't be emailed yet (a warning, never a block).
			const unverifiedWarnings = await notifyUnverifiedWarnings(db, id);
			if (overdue > 0 || segments.length > 0 || loop || gotoWarnings.length || outsideWarnings.length || unverifiedWarnings.length) {
				// #810: where a webhook step sends contact data, as information in the same confirm.
				const hookNotes = await webhookNotes(db, id);
				// `segments` / `loop` / `gotoWarnings` are only present when there's something to say,
				// so the plain overdue confirm keeps its #395 shape.
				const activateConfirm = {
					overdue,
					...(segments.length ? { segments } : {}),
					...(loop ? { loopWarning: tagLoopWarning(loop) } : {}),
					...(gotoWarnings.length ? { gotoWarnings } : {}),
					...(outsideWarnings.length ? { outsideWarnings } : {}),
					...(unverifiedWarnings.length ? { unverifiedWarnings } : {}),
					...(hookNotes.length ? { webhookNotes: hookNotes } : {})
				};
				// checksOk rides along so the confirm post keeps "Activate anyway" past the checks.
				return checksOk ? { activateConfirm, checksOk } : { activateConfirm };
			}
		}
		await db.prepare(`UPDATE automations SET status = 'active' WHERE id = ?`).bind(id).run();
		if (automation.status !== 'active') {
			await noteStatusChange(db, [id]);
			await logStatusChanges(db, [{ id, from: automation.status, to: 'active' }], null, event.locals?.user?.id ?? null);
		}
		for (const sg of segs) await ensureSegmentBaseline(db, sg.trigger_id, sg.list_id, sg.rules);
		const ticked = new Set(data.getAll('enroll_list').map((v) => Number(v)));
		const take = fresh.filter((sg) => ticked.has(sg.list_id));
		if (take.length) {
			let enrolled = 0;
			let skipped = 0;
			let queued = 0;
			// #870: a ticked group that could not be enrolled (a broken segment) is named with the
			// reason; the automation stays active.
			const groupSkips: { name: string; reason: string }[] = [];
			for (const sg of take) {
				const r = await enrollFromList(db, id, sg.list_id, { activation: true });
				if (!r.ok) {
					groupSkips.push({ name: sg.name, reason: r.error });
					continue;
				}
				enrolled += r.enrolled;
				skipped += r.skipped;
				queued += r.queued;
			}
			return { ok: true, enrolled, skipped, queued, enrollDone: true, ...(groupSkips.length ? { groupSkips } : {}) };
		}
		return { ok: true };
	},

	// #398: start / edit an A/B test on an email step (variant B), or stop it without a winner.
	setVariant: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const data = await event.request.formData();
		const stepId = Number(data.get('step_id'));
		const stop = String(data.get('stop') ?? '') === '1';
		const variant = stop
			? null
			: { subject: String(data.get('ab_subject') ?? ''), preheader: String(data.get('ab_preheader') ?? ''), body_md: String(data.get('ab_body_md') ?? '') };
		const r = await setStepVariant(db, id, { step_id: stepId, variant }, actorOf(event));
		if (!r.ok) return fail(r.status ?? 400, { abError: r.error, abStep: stepId });
		return { ok: true, abSaved: stepId };
	},

	// #398: end an A/B test with the operator's pick (B winning becomes the step's email).
	pickWinner: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const data = await event.request.formData();
		const stepId = Number(data.get('step_id'));
		// pickVariantWinner refuses anything but 'a' / 'b'.
		const winner = String(data.get('winner') ?? '') as 'a' | 'b';
		const r = await pickVariantWinner(db, id, { step_id: stepId, winner }, actorOf(event));
		if (!r.ok) return fail(r.status ?? 400, { abError: r.error, abStep: stepId });
		return { ok: true, abSaved: stepId };
	},

	// #397: exit conditions (goals) — the editor posts the whole list as JSON.
	setExitRules: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		let rules: unknown = [];
		try {
			rules = JSON.parse(String((await event.request.formData()).get('exit_rules') ?? '[]') || '[]');
		} catch {
			return fail(400, { exitError: 'Those exit rules could not be read.' });
		}
		// #812: the builder may create a tag the operator chose to create in the picker.
		const r = await setExitRules(db, id, { rules, createTags: true }, actorOf(event));
		if (!r.ok) return fail(r.status ?? 400, { exitError: r.error });
		return { exitSaved: r.data.count };
	},

	// #397: contacts that triggered while the automation was paused — offered on resume, never
	// automatic. Only while active; without `confirm=1` it returns the count for the confirm.
	enrollPending: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const automation = await getAutomation(db, id);
		if (automation.status !== 'active') return fail(403, { error: 'Resume the automation before enrolling these contacts.' });
		const confirmed = String((await event.request.formData()).get('confirm') ?? '') === '1';
		let enrolled = 0;
		let skipped = 0;
		let unread = 0;
		let optedOut = 0; // #884: left out, off the list
		// #886: a read that fails is a plain message, never an error page. What was enrolled before it has
		// left the list already, group by group; everyone else is still on it.
		try {
			const groups = await pendingTriggerGroups(db, id);
			// #805: each group as started by the trigger that fired (when it is still there).
			// #444: "Subscription changes" contacts are often unsubscribed — let them in like the trigger does.
			const triggers = await triggersOf(db, id);
			// #884: who opted out of the start's own list or topic since they were recorded.
			const outOf = (g: (typeof groups)[number]) => {
				const t = triggers.find((x) => x.id === g.triggerId);
				return pendingOptedOut(db, id, g.contactIds, t ? [t] : triggers);
			};
			if (!confirmed) {
				const all = groups.flatMap((g) => g.contactIds);
				const out = new Set<number>();
				for (const g of groups) for (const c of await outOf(g)) out.add(c);
				const { eligible } = await enrollPreviewCount(db, id, all.filter((c) => !out.has(c)));
				return { pendingPreview: { total: all.length, eligible, ...(out.size ? { optedOut: out.size } : {}) } };
			}
			// #887: the email each opens / clicks start fired on, for its "once per email" record.
			const campaigns = await pendingTriggerCampaigns(db, id);
			for (const g of groups) {
				const out = await outOf(g);
				if (out.size) {
					await clearPendingTriggerContacts(db, id, [...out]);
					optedOut += out.size;
					g.contactIds = g.contactIds.filter((c) => !out.has(c));
					if (!g.contactIds.length) continue;
				}
				const t = triggers.find((x) => x.id === g.triggerId) ?? null;
				const subscription = t ? t.trigger_type === 'subscription_changed' : triggers.some((x) => x.trigger_type === 'subscription_changed');
				const afterId = await lastEnrollmentId(db);
				const r = await enrollContactsInAutomation(db, id, g.contactIds, {
					allowUnsubscribed: subscription,
					trigger: t ? { id: t.id, type: t.trigger_type } : null,
					source: { kind: 'pending' },
					// #806: the live restart rules, kept on each recorded start; the restart limit is
					// measured now, at resume time.
					restartable: g.restartable,
					ownChangeIds: g.ownChangeIds
				});
				// (The groups already enrolled have left the list, so a retry never offers them again.)
				if (!r.ok) return fail(400, { error: r.error });
				// #887: "once per email" and visit cooldowns count for these starts, as for live ones.
				await stampPendingFires(db, { automationId: id, trigger: t, contactIds: g.contactIds, afterId, campaigns, now: new Date() });
				// #886: only who was decided leaves the list; a contact who could not be read stays on it.
				const undecided = new Set(r.undecided ?? []);
				await clearPendingTriggerContacts(db, id, g.contactIds.filter((c) => !undecided.has(c)));
				enrolled += r.enrolled;
				skipped += r.skipped - undecided.size;
				unread += undecided.size;
			}
		} catch (e) {
			console.error(`enroll pending: automation ${id} failed:`, e instanceof Error ? e.message : e);
			return fail(503, {
				error: `Some data could not be read just now.${enrolled ? ` ${enrolled} contact${enrolled === 1 ? ' was' : 's were'} enrolled; the rest` : ' The contacts'} are still listed here. Try again in a minute.`
			});
		}
		return { enrolled, skipped, enrollDone: true, pendingDone: true, ...(unread ? { pendingUnread: unread } : {}), ...(optedOut ? { pendingOptedOut: optedOut } : {}) };
	},

	// #807: the admin has seen the chain-limit warning; it comes back with the next stop.
	dismissChainWarning: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		await db.prepare('UPDATE automations SET chain_capped_count = 0, chain_capped_at = NULL WHERE id = ?').bind(id).run();
		return { chainWarningDismissed: true };
	},

	// #808: the admin has seen the failing-trigger warning; it comes back with the next streak.
	dismissTriggerFailures: async (event) => {
		await dismissFailingTriggers(getDB(event), Number(event.params.id));
		return { triggerFailuresDismissed: true };
	},

	discardPending: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const n = await clearPendingTriggers(db, id);
		return { pendingDiscarded: n };
	},

	// Free-form labels (#74) — lightweight organisation, not a `lists(kind=...)` grouping.
	addLabel: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const raw = String((await event.request.formData()).get('label') ?? '');
		const result = await addLabel(db, id, { label: raw }, actorOf(event));
		if (!result.ok) return fail(400, { labelError: result.error });
		return { labelOk: true };
	},

	removeLabel: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const label = String((await event.request.formData()).get('label') ?? '');
		await removeLabel(db, id, { label }, actorOf(event));
		return { labelOk: true };
	},

	// #397: an optional reason goes into the status history.
	pause: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const reason = String((await event.request.formData()).get('reason') ?? '').trim();
		const before = await db.prepare('SELECT status FROM automations WHERE id = ?').bind(id).first<{ status: string }>();
		const r = await db.prepare(`UPDATE automations SET status = 'paused' WHERE id = ? AND status != 'paused'`).bind(id).run();
		if (r.meta.changes) {
			await noteStatusChange(db, [id]);
			await logStatusChanges(db, [{ id, from: before?.status ?? null, to: 'paused' }], reason || null, event.locals?.user?.id ?? null);
		}
		return { ok: true };
	},

	delete: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);

		// Shared with the list page's bulkDelete (#164): refuses once anything has gone out
		// (campaign rows reference the automation, no cascade) — pause instead.
		const { skipped } = await deleteAutomations(db, [id]);
		if (skipped.length > 0) {
			return fail(400, {
				error: 'This automation has already sent emails — pause it instead of deleting.'
			});
		}
		throw redirect(303, '/automations');
	},

	// Manually enroll a list/segment's subscribed contacts (#10). #395: refused unless the
	// automation is active (403); without `confirm=1` it only returns the preview. One request
	// enrolls ≤ 2,000 contacts; the rest are queued for the heartbeat (automation-enroll.ts).
	enrollList: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const data = await event.request.formData();
		const listId = Number(data.get('list_id'));
		if (!listId) return fail(400, { error: 'Choose a list or segment to enroll.' });

		if (String(data.get('confirm') ?? '') !== '1') {
			const p = await listEnrollPreview(db, id, listId);
			if (!p.ok) return fail(p.status, { error: p.error });
			return { enrollPreview: p };
		}
		const r = await enrollFromList(db, id, listId, { ignoreEntryRules: ignoreEntry(data) });
		if (!r.ok) return fail(r.status, { error: r.error });
		return { enrolled: r.enrolled, skipped: r.skipped, queued: r.queued, enrollDone: true };
	},

	// Enroll hand-picked contacts (#98) — the typeahead picker alongside the
	// list/segment form above. Shares enrollContactsInAutomation with the bulk bars
	// (#97) and the contact detail page, so the active/step-count validation and
	// skip accounting (unsubscribed / already mid-flow) are identical everywhere.
	enrollContacts: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const data = await event.request.formData();
		const ids = data
			.getAll('contact_ids')
			.map((v) => Number(v))
			.filter((n) => Number.isInteger(n) && n > 0);

		// #678: per-contact overrides, same rules as the contact page (#673). `again_ids` = "Enroll
		// again" (once only), `restart_ids` = "Restart from the first step" (a running pass). Each
		// is re-checked here: a flag that doesn't match the contact's real reason is ignored and the
		// contact is enrolled like any other. Never allowUnsubscribed — unsubscribed or archived
		// contacts stay blocked whatever the form says.
		const picked = new Set(ids);
		const flagged = (name: string) =>
			new Set(
				data
					.getAll(name)
					.map((v) => Number(v))
					.filter((n) => picked.has(n))
			);
		const againIds = flagged('again_ids');
		const restartIds = flagged('restart_ids');

		let canRestart = false;
		if (restartIds.size > 0) {
			const auto = await db
				.prepare(
					`SELECT a.status, (SELECT COUNT(*) FROM automation_steps s WHERE s.automation_id = a.id AND s.parent_step_id IS NULL) AS trunk
					 FROM automations a WHERE a.id = ?`
				)
				.bind(id)
				.first<{ status: string; trunk: number }>();
			canRestart = auto?.status === 'active' && (auto.trunk ?? 0) > 0;
		}

		const plain: number[] = [];
		const forcedAgain: number[] = [];
		const forcedRestart: number[] = [];
		for (const cid of picked) {
			if (restartIds.has(cid) && canRestart) {
				const reason = await enrollSkipReason(db, id, cid, { ignoreEntryRules: true, ignoreReentry: true });
				if (reason === 'active') {
					forcedRestart.push(cid);
					continue;
				}
			}
			if (againIds.has(cid)) {
				const reason = await enrollSkipReason(db, id, cid, { ignoreEntryRules: true, ignoreReentry: false });
				if (reason === 'once') {
					forcedAgain.push(cid);
					continue;
				}
			}
			plain.push(cid);
		}

		let enrolled = 0;
		let skipped = 0;
		// #705: each skip reason counted on its own for the result line.
		const skips = { unsubscribed: 0, pending: 0, archived: 0, already: 0, entry: 0 };
		const addSkips = (s: typeof skips) => {
			for (const k of Object.keys(skips) as (keyof typeof skips)[]) skips[k] += s[k];
		};
		if (plain.length > 0 || forcedAgain.length + forcedRestart.length === 0) {
			const result = await enrollContactsInAutomation(db, id, plain, { ignoreEntryRules: ignoreEntry(data), source: { kind: 'manual' } });
			if (!result.ok) return fail(400, { error: result.error });
			enrolled += result.enrolled;
			skipped += result.skipped;
			addSkips(result.skips);
		}
		let restarted = 0;
		if (forcedAgain.length + forcedRestart.length > 0) {
			const ended: number[] = [];
			for (const cid of forcedRestart) {
				if ((await restartEnrollment(db, id, cid)) > 0) {
					restarted++;
					ended.push(cid);
				}
			}
			// #805: a contact whose pass was ended here is recorded as restarted; the rest by hand.
			const again = [...forcedAgain, ...forcedRestart.filter((cid) => !ended.includes(cid))];
			for (const [ids, kind] of [
				[again, 'manual'],
				[ended, 'restart']
			] as const) {
				if (ids.length === 0) continue;
				const result = await enrollContactsInAutomation(db, id, [...ids], { ignoreEntryRules: true, ignoreReentry: true, source: { kind } });
				if (!result.ok) return fail(400, { error: result.error });
				enrolled += result.enrolled;
				skipped += result.skipped;
				addSkips(result.skips);
			}
		}
		return { enrolled, restarted, skipped, skipText: enrollSkipText(skips).replace(/^ · /, ''), enrollDone: true };
	},

	// --- Step builder (#9, unlocked by #74) ---------------------------------------
	// The engine pointer is a step ID, so add / duplicate / move / reorder are safe
	// while enrollments are active: an in-flight contact keeps pointing at its step,
	// and "next" resolves from the new order at advance time. Deleting a step is the
	// one structural edit that touches in-flight state — deleteStep re-points its
	// enrollments to the following step (or completes them at the end of the flow).

	addStep: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const data = await event.request.formData();
		const rawType = String(data.get('type') ?? 'email');
		const type = (['tag', 'branch', 'action', 'end', 'wait'].includes(rawType) ? rawType : 'email') as StepType;

		// Target sibling group (#76): trunk by default, or inside a branch path when
		// parent_step_id + branch_label are sent. Action steps (#128): the ＋ menu creates a
		// bare step the drawer then configures via ?/updateStep; a posted target is validated.
		const r = await addStep(
			db,
			id,
			{
				type,
				parent_step_id: data.get('parent_step_id') ? Number(data.get('parent_step_id')) : null,
				branch_label: String(data.get('branch_label')) === 'no' ? 'no' : 'yes',
				// #731: Settings default From first; POSTMARK_FROM is optional now.
				from_email: (await getSettings(db)).default_from || (event.platform?.env?.POSTMARK_FROM ?? ''),
				action: type === 'action' ? actionFromForm(data) : undefined
			},
			actorOf(event),
			await stepWriteOpts(event)
		);
		if (!r.ok) return fail(r.status ?? 400, { error: r.error });
		// newStepId lets the ＋ menu jump straight into the drawer for a fresh action step
		// (#128) — harmless for the other types, which don't use it.
		return { ok: true, newStepId: r.data.step_id };
	},

	updateStep: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const data = await event.request.formData();
		const stepId = Number(data.get('step_id'));

		const step = await db
			.prepare('SELECT id, type FROM automation_steps WHERE id = ? AND automation_id = ?')
			.bind(stepId, id)
			.first<{ id: number; type: string }>();
		if (!step) return fail(404, { error: 'Step not found.' });

		// #809: a wait's new length for the contacts already waiting there (the save dialog's choice).
		const waiting = String(data.get('waiting') ?? '') === 'apply' ? 'apply' : 'keep';
		const r = await updateStep(db, id, { step_id: stepId, fields: stepFieldsFromForm(step.type, data), waiting }, actorOf(event), await stepWriteOpts(event));
		if (!r.ok) return r.status === 404 ? fail(404, { error: r.error }) : fail(r.status ?? 400, { error: r.error, stepId });
		return { ok: true, savedStep: stepId };
	},

	// #396: the canvas's inline wait node — the wait only, the step's settings untouched.
	setWait: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const data = await event.request.formData();
		const stepId = Number(data.get('step_id'));
		const r = await setStepWait(
			db,
			id,
			{ step_id: stepId, wait_seconds: toSeconds(Number(data.get('delay_value')), String(data.get('delay_unit') ?? 'days')), weekday_only: !!data.get('weekday_only') },
			actorOf(event),
			await stepWriteOpts(event)
		);
		if (!r.ok) return fail(r.status ?? 400, { error: r.error });
		return { ok: true, savedWait: stepId };
	},

	duplicateStep: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const stepId = Number((await event.request.formData()).get('step_id'));
		const r = await duplicateStep(db, id, { step_id: stepId }, actorOf(event), await stepWriteOpts(event));
		if (!r.ok) return fail(r.status ?? 400, { error: r.error });
		// #810: a member's copy of a webhook step comes over unfinished and empty; say so.
		return r.data.cleared_steps.length ? { ok: true, notice: WEBHOOK_CLEARED_NOTE } : { ok: true };
	},

	// Duplicate the whole automation as a draft copy (#77) — steps, tree structure, and
	// branch conditions included. Parent/ref ids are remapped to the copied steps.
	duplicate: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		await getAutomation(db, id); // 404 for a missing one
		// #347: shared with POST /api/v1/automations/:id/duplicate.
		const r = await duplicateAutomation(db, id, actorOf(event), { admin: isAdminUser(event) });
		if (!r.ok) return fail(r.status ?? 400, { error: r.error });
		// #810: the copy's page says which webhook steps came over unfinished.
		throw redirect(303, `/automations/${r.data.automation_id}${r.data.cleared_steps.length ? `?cleared=${r.data.cleared_steps.length}` : ''}`);
	},


	// Deleting a branch step removes its whole subtree (#75); waiting enrollments are
	// re-pointed to the following step (#74) — see deleteStep in automation-write.ts.
	deleteStep: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const stepId = Number((await event.request.formData()).get('step_id'));
		// #396: keep what's about to go so the toast's Undo can put it back.
		const snap = await stepSnapshot(db, id, stepId);
		const r = await deleteStep(db, id, { step_id: stepId }, actorOf(event), await stepWriteOpts(event));
		if (!r.ok) return fail(r.status ?? 400, { error: r.error });
		const undoToken = snap ? await saveStepUndo(db, snap) : null;
		return { ok: true, deletedStep: stepId, deletedCount: r.data.deleted.length, undoToken };
	},

	// #396: the delete toast's Undo — re-creates the deleted step (and its lanes) in place.
	restoreStep: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const token = String((await event.request.formData()).get('token') ?? '');
		const snap = await takeStepUndo(db, id, token);
		if (!snap) return fail(400, { error: 'This delete can no longer be undone.' });
		const r = await restoreStepSnapshot(db, id, snap, actorOf(event), await stepWriteOpts(event));
		if (!r.ok) return fail(r.status ?? 400, { error: r.error });
		return { ok: true, restoredStep: r.data.step_id, ...(r.data.notice ? { notice: r.data.notice } : {}) };
	},

	// Move within the step's own sibling group (trunk, or one branch path) — position is
	// sibling order in the tree (#75), so cross-group moves are meaningless here.
	moveStep: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const data = await event.request.formData();
		const stepId = Number(data.get('step_id'));
		const dir = String(data.get('dir')) === 'up' ? 'up' : 'down';
		const r = await moveStep(db, id, { step_id: stepId, dir }, actorOf(event), await stepWriteOpts(event));
		if (!r.ok) return fail(r.status ?? 400, { error: r.error });
		return { ok: true };
	},

	// Drag-reorder within one lane: the trunk, or (#396) a branch path when parent_step_id +
	// branch_label are posted — steps never move between lanes (#75/#76).
	reorderSteps: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const data = await event.request.formData();
		const raw = String(data.get('order') ?? '');
		const order = raw.split(',').map(Number).filter((n) => Number.isFinite(n) && n > 0);
		const parent = Number(data.get('parent_step_id')) || null;
		const r = await reorderSteps(
			db,
			id,
			{ order, parent_step_id: parent, branch_label: parent ? (String(data.get('branch_label')) === 'no' ? 'no' : 'yes') : null },
			actorOf(event),
			await stepWriteOpts(event)
		);
		if (!r.ok) return fail(r.status ?? 400, { error: r.error });
		return { ok: true };
	},

	// "This will enroll N contacts" — the Enroll modal's count before its confirm.
	// #395: a list / segment preview goes through listEnrollPreview (refused unless the automation
	// is active and has steps; members / subscribed / already-in / queued detail as `enrollPreview`).
	// #396: hand-picked contacts are counted by enrollPreviewCount (same rules as enroll()).
	// Both return `preview: { total, eligible }` for the modal's one-line count.
	enrollPreview: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const data = await event.request.formData();
		const listId = Number(data.get('list_id')) || 0;
		if (listId) {
			const p = await listEnrollPreview(db, id, listId);
			if (!p.ok) return fail(p.status, { error: p.error });
			return { enrollPreview: p, preview: { total: p.members, eligible: p.will_enroll, entry_blocked: p.entry_blocked } };
		}
		const ids = data
			.getAll('contact_ids')
			.map((v) => Number(v))
			.filter((n) => Number.isInteger(n) && n > 0);
		const { total, eligible, entry_blocked } = await enrollPreviewCount(db, id, ids);
		// #678: one row per skipped hand-picked contact with its reason (contact conditions
		// included, so the reason shows even before "Ignore contact conditions" is ticked).
		const { rows, more } = await enrollSkipRows(db, id, ids);
		return { preview: { total, eligible, entry_blocked, skipped: rows, skipped_more: more } };
	},

	// #396: the email step drawer's "Send test" — the drawer's current (unsaved) content, sent
	// through the same path as Compose's test (unsubscribe link + List-Unsubscribe headers,
	// #373), to the signed-in user only. Members may use it, as they may Compose's test.
	testStep: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const data = await event.request.formData();
		const stepId = Number(data.get('step_id'));
		const step = await db
			.prepare("SELECT id FROM automation_steps WHERE id = ? AND automation_id = ? AND type = 'email'")
			.bind(stepId, id)
			.first<{ id: number }>();
		if (!step) return fail(404, { testError: 'Email step not found.', testStepId: stepId });

		const settings = await getSettings(db);
		const to = await testRecipient(db, event.locals?.user?.id ?? null, settings.default_from || (event.platform?.env?.POSTMARK_FROM ?? ''));
		const subject = String(data.get('subject') ?? '').trim();
		const from = String(data.get('from_email') ?? '').trim();
		const body = readComposeBody(data);
		const preheader = String(data.get('preheader') ?? '').trim();
		if (!subject || !from || bodyIsEmpty(body)) {
			return fail(400, { testError: 'Add a subject, from address, and body before testing.', testStepId: stepId });
		}
		if (!isEmail(to)) return fail(400, { testError: 'There is no address to send your test to.', testStepId: stepId });
		if (!fromAllowed(from, settings.approved_senders)) {
			return fail(400, { testError: `From “${from}” isn't an approved Postmark sender (Settings → Approved senders).`, testStepId: stepId });
		}
		const { provider: mail, creds: mailCreds } = await mailSetup(db, event.platform?.env);
		if (sendingUnconfigured(mail, mailCreds)) return fail(409, { testError: FINISH_SETUP_SENDING, testStepId: stepId });
		const sent = await sendTestEmail(
			db,
			{
				provider: mail,
				token: mailToken(event, mailCreds),
				stream: mailCreds.postmark.stream || env(event, 'POSTMARK_STREAM'),
				secret: env(event, 'SESSION_SECRET'),
				baseUrl: await publicBaseUrlFor(event)
			},
			{ from, to, subject, body, preheader, viewer: event.locals?.user ?? null }
		);
		if (!sent.ok) return fail(400, { testError: sent.error, testStepId: stepId });
		// #885: billing tags left blank for someone who may not see billing, and said so.
		return { testSuccess: true, testTo: to, testStepId: stepId, ...(sent.billingBlanked ? { testNote: BILLING_TAGS_BLANKED_NOTE } : {}) };
	},

	// --- Enrollment inspector actions (#80) ----------------------------------------

	// #396: every failed pass back to active — the newest per contact, and none for a contact
	// that already has an active pass (one active pass per contact per automation).
	// #887: a pass whose email may have been sent is left out (a retry can send a second copy); only
	// `maybe_sent=1`, its own button with its own warning, retries those, and only those.
	retryAllFailed: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const wantMaybe = String((await event.request.formData()).get('maybe_sent') ?? '') === '1';
		const failed = await db
			.prepare(
				`SELECT e.id, e.contact_id, ${maybeSentSql('e')} AS maybe FROM automation_enrollments e
				 WHERE e.automation_id = ? AND e.status = 'failed' AND e.current_step_id IS NOT NULL
				   AND NOT EXISTS (SELECT 1 FROM automation_enrollments o WHERE o.automation_id = e.automation_id AND o.contact_id = e.contact_id AND o.status = 'active')
				 ORDER BY e.id DESC`
			)
			.bind(id)
			.all<{ id: number; contact_id: number; maybe: number }>();
		const seen = new Set<number>();
		const ids: number[] = [];
		for (const f of failed.results) {
			if (seen.has(f.contact_id)) continue;
			seen.add(f.contact_id);
			if (!!f.maybe === wantMaybe) ids.push(f.id);
		}
		for (let i = 0; i < ids.length; i += 40) {
			const part = ids.slice(i, i + 40);
			// #810: the claim of the step each pass returns to (this visit) goes, so the step runs again.
			await db.batch([
				db
					.prepare(
						`DELETE FROM automation_step_runs WHERE rowid IN (
						   SELECT r.rowid FROM automation_step_runs r JOIN automation_enrollments e ON e.id = r.enrollment_id
						   WHERE e.id IN (${part.map(() => '?').join(', ')}) AND e.status = 'failed' AND r.step_id = e.current_step_id AND r.visit = e.jump_count)`
					)
					.bind(...part),
				db
					.prepare(
						`UPDATE automation_enrollments AS e SET status = 'active', attempts = 0, next_run_at = datetime('now'), ended_at = NULL,
						   last_error = CASE WHEN ${maybeSentSql('e')} THEN NULL ELSE last_error END
						 WHERE id IN (${part.map(() => '?').join(', ')}) AND status = 'failed'`
					)
					.bind(...part)
			]);
		}
		const left = await db
			.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(${maybeSentSql('e')}), 0) AS maybe FROM automation_enrollments e WHERE automation_id = ? AND status = 'failed'`)
			.bind(id)
			.first<{ n: number; maybe: number }>();
		// #891: each button counts only its own kind of pass as still failed.
		return retryOutcome(wantMaybe, ids.length, left?.n ?? 0, left?.maybe ?? 0);
	},

	retryEnrollment: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const fd = await event.request.formData();
		const enrollmentId = Number(fd.get('enrollment_id'));
		if (!enrollmentId) return fail(400, { error: 'Missing enrollment_id.' });

		const enr = await db
			.prepare(`SELECT e.status, e.current_step_id, e.contact_id, ${maybeSentSql('e')} AS maybe FROM automation_enrollments e WHERE e.id = ? AND e.automation_id = ?`)
			.bind(enrollmentId, id)
			.first<{ status: string; current_step_id: number | null; contact_id: number; maybe: number }>();
		if (!enr || enr.status !== 'failed' || enr.current_step_id === null) {
			return fail(400, { error: 'Cannot retry: enrollment must be failed with a step pointer.' });
		}
		// #887: only after the warning (the button posts `maybe_sent=1` once it was confirmed).
		if (enr.maybe && String(fd.get('maybe_sent') ?? '') !== '1') {
			return fail(409, { error: 'This email may already have been sent, so a retry can send a second copy. Reload the page, then press Retry and confirm.' });
		}
		// Re-entry ('multiple') can start a NEWER pass while this failed one sits in
		// history — reactivating would then violate ux_enrollments_active (one active
		// pass per contact per automation). Refuse instead of erroring on the index.
		const newer = await db
			.prepare(
				`SELECT id FROM automation_enrollments WHERE automation_id = ? AND contact_id = ? AND status = 'active' AND id != ?`
			)
			.bind(id, enr.contact_id, enrollmentId)
			.first<{ id: number }>();
		if (newer) {
			return fail(400, { error: 'Cannot retry: this contact already has an active pass through this automation.' });
		}
		// #810: the claim of the step this pass returns to (this visit) goes, so the step runs again.
		const [, reopened] = await db.batch([
			db
				.prepare(
					`DELETE FROM automation_step_runs WHERE rowid IN (
					   SELECT r.rowid FROM automation_step_runs r JOIN automation_enrollments e ON e.id = r.enrollment_id
					   WHERE e.id = ?1 AND e.status = 'failed' AND r.step_id = e.current_step_id AND r.visit = e.jump_count)`
				)
				.bind(enrollmentId),
			db
				.prepare(
					`UPDATE automation_enrollments AS e SET status='active', attempts=0, next_run_at=datetime('now'), ended_at=NULL,
					   last_error = CASE WHEN ${maybeSentSql('e')} THEN NULL ELSE last_error END
					 WHERE id=? AND status = 'failed'`
				)
				.bind(enrollmentId)
		]);
		if (!reopened.meta?.changes) return fail(409, { error: 'Cannot retry: this pass is no longer failed.' });
		return { ok: true };
	},

	// #811: "Skip this wait" — any install, admins only, a pass parked in a wait step. The engine
	// ends the waiting at the next heartbeat after running the wait's own check.
	skipWait: async (event) => {
		if (!isAdminUser(event)) return fail(403, { error: 'Only an admin can skip a wait.' });
		const db = getDB(event);
		const id = Number(event.params.id);
		const enrollmentId = Number((await event.request.formData()).get('enrollment_id'));
		if (!enrollmentId) return fail(400, { error: 'Missing enrollment_id.' });
		const res = await skipWait(db, enrollmentId, userActor(event.locals?.user ?? null), { automationId: id });
		if (!res.ok) return fail(skipStatus(res.reason), { error: res.message });
		return { ok: true, skipNote: 'Wait skipped. At the next heartbeat (within a minute) the wait checks what already happened and the contact takes that lane.' };
	},

	// #811: "Move time forward" — test tools only (AUTOMATION_TEST_TOOLS=1 and an allowlist),
	// admins only. Everything that happened to the contacts in this automation becomes older.
	shiftTime: async (event) => {
		if (!testToolsOn(event.platform?.env)) error(404, 'Not found');
		if (!isAdminUser(event)) return fail(403, { error: 'Only an admin can move time forward.' });
		const fd = await event.request.formData();
		const seconds = shiftSeconds(fd.get('amount'), fd.get('unit'));
		if (seconds === null) return fail(400, { error: SHIFT_RANGE_ERROR });
		const res = await ageAutomation(getDB(event), Number(event.params.id), seconds, userActor(event.locals?.user ?? null));
		if (!res.ok) return fail(res.status, { error: res.error });
		const n = (k: number, w: string) => `${k} ${w}${k === 1 ? '' : 's'}`;
		const skipped = res.skipped ? ` ${n(res.skipped, 'contact')} skipped: the heartbeat was working on them, try again.` : '';
		return {
			ok: true,
			shiftNote: `Moved time forward for ${n(res.contacts, 'contact')}.${skipped} Waits that have now ended are due at once and move on at the next heartbeat.`
		};
	},

	cancelEnrollment: async (event) => {
		const db = getDB(event);
		const id = Number(event.params.id);
		const enrollmentId = Number((await event.request.formData()).get('enrollment_id'));
		if (!enrollmentId) return fail(400, { error: 'Missing enrollment_id.' });

		// #802: shared with POST /api/v1/automations/:id/enrollments/:enrollmentId/cancel.
		if (!(await cancelEnrollment(db, id, enrollmentId)).ok) {
			return fail(400, { error: 'Cannot cancel: enrollment must be active.' });
		}
		return { ok: true };
	}
};

// --- Form → automation-write input (#345) -------------------------------------------------
// The builder's drawer posts flat form fields; these turn them into the shared write
// layer's typed input. Validation happens there, not here.

/** #810: the signed-in user is an admin. */
function isAdminUser(event: RequestEvent): boolean {
	return (event.locals?.user ?? null)?.role === 'admin';
}

/** #810: only an admin adds, changes, deletes, restores or copies a webhook step, or types a
 *  notify address outside the team; the key seals a signing secret; a webhook may not call the
 *  app's own hosts (its configured address, never the request's). */
async function stepWriteOpts(event: RequestEvent): Promise<WriteOpts> {
	return {
		admin: isAdminUser(event),
		builder: true,
		mailKey: event.platform?.env?.MAIL_TOKEN_KEY || undefined,
		ownHosts: await appHosts(getDB(event), event.platform?.env?.PUBLIC_BASE_URL)
	};
}

function actorOf(event: RequestEvent): Actor {
	return { kind: 'user', id: event.locals?.user?.id ?? null };
}

/** #396: an email step's test goes to the signed-in user's own address (users.email), else to
 *  the operator's default From — the mailbox Compose's test defaults to. Never a posted address. */
async function testRecipient(db: D1Database, userId: number | null, fallback: string): Promise<string> {
	if (userId) {
		const u = await db.prepare('SELECT email FROM users WHERE id = ?').bind(userId).first<{ email: string | null }>();
		if (u?.email) return u.email;
	}
	return fallback;
}

const num = (v: FormDataEntryValue | null) => Number(v) || null;

/** #412: the manual Enroll modal's "Ignore entry conditions" box. */
function ignoreEntry(data: FormData): boolean {
	return String(data.get('ignore_entry') ?? '') === '1';
}

/** #412: the trigger drawer's Advanced → entry conditions (hidden JSON; '' / no rules = none). */
function entryRulesFromForm(data: FormData): { ok: true; set: ConditionRuleSet | null } | { ok: false; error: string } {
	const raw = String(data.get('entry_rules') ?? '').trim();
	if (!raw) return { ok: true, set: null };
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { ok: false, error: 'Entry conditions: invalid rules.' };
	}
	const rules = (parsed as { rules?: unknown[] } | null)?.rules;
	if (!Array.isArray(rules) || rules.length === 0) return { ok: true, set: null };
	const set = normalizeRuleSet(parsed);
	return set ? { ok: true, set } : { ok: false, error: 'Entry conditions: invalid rules.' };
}

function triggerFromForm(data: FormData): TriggerSpec {
	const type = String(data.get('trigger_type') ?? 'manual') as TriggerSpec['type'];
	// #412: the engagement kinds post their whole config as JSON (EngagementTriggerFields);
	// #434: so does site_activity (SiteActivityTriggerFields), #444 subscription_changed, #467 score_changed,
	// #516 form_submitted (FormTriggerFields).
	if (
		type === 'email_opened' ||
		type === 'email_clicked' ||
		type === 'site_activity' ||
		type === 'subscription_changed' ||
		type === 'score_changed' ||
		type === 'form_submitted' ||
		// #808 (ContactTriggerFields)
		type === 'contact_added' ||
		type === 'replied' ||
		type === 'field_changed' ||
		type === 'date_arrives'
	) {
		let cfg: Record<string, unknown> = {};
		try {
			const parsed = JSON.parse(String(data.get('trigger_config') ?? '{}'));
			if (parsed && typeof parsed === 'object') cfg = parsed;
		} catch {
			/* falls back to the defaults (any email) */
		}
		return { ...(cfg as Partial<TriggerSpec>), type };
	}
	const rawThreshold = String(data.get('trigger_threshold') ?? '').trim();
	const rawSite = String(data.get('trigger_site_id') ?? '').trim();
	const rawCd = String(data.get('trigger_cooldown_hours') ?? '').trim();
	return {
		// #808: the "Tag is added" card saves the list_added trigger on a tag.
		type: (type as string) === 'tag_added' ? 'list_added' : type,
		list_id: num(data.get('trigger_list_id')),
		metric: String(data.get('trigger_metric') ?? ''),
		direction: String(data.get('trigger_direction') ?? '') === 'below' ? 'below' : 'above',
		threshold: rawThreshold === '' ? null : Number(rawThreshold),
		// #853: `any` = Any tracked site (NULL); nothing picked is checked in ?/setTrigger.
		site_id: (() => {
			const c = parseSiteChoice(rawSite);
			return c === 'missing' ? null : c;
		})(),
		path_op: String(data.get('trigger_path_op') ?? 'contains'),
		path: String(data.get('trigger_path') ?? ''),
		cooldown_hours: rawCd === '' ? null : Number(rawCd),
		stage_id: num(data.get('trigger_stage_id')),
		// #808: the site visit trigger's "Count only real people" checkbox.
		...(data.get('trigger_real_people_present') === '1' ? { real_people: data.get('trigger_real_people') === '1' } : {})
	};
}

// #128: the drawer's `action_kind` radio + `target_automation_id` <select>. The End radio's
// select carries a sentinel first option, `__all__` ("All other automations") — choosing it
// saves `end_all_automations` (no target). A direct `action_kind=end_all_automations` post
// keeps whatever target came with it, so the write layer rejects it rather than silently
// dropping it. #146: goto_step carries `target_step_id`; #207: pipeline kinds carry stages.
function actionFromForm(data: FormData): ActionSpec {
	const rawKind = String(data.get('action_kind') ?? 'enroll_automation');
	if (rawKind === 'pipeline_move' || rawKind === 'pipeline_remove') {
		return { kind: rawKind, stage_id: num(data.get('target_stage_id')), only_from_stage_id: num(data.get('only_from_stage_id')) };
	}
	if (rawKind === 'goto_step') return { kind: 'goto_step', step_id: num(data.get('target_step_id')) };
	// #460: set_tier carries `target_tier` (a tier or 'clear'); `tier_until=days` + `tier_days`
	// = an override for N days, otherwise until cleared.
	if (rawKind === 'set_tier') {
		const rawDays = String(data.get('tier_days') ?? '').trim();
		const forDays = String(data.get('tier_until') ?? '') === 'days';
		return { kind: 'set_tier', tier: String(data.get('target_tier') ?? ''), days: forDays ? Number(rawDays || 0) : null };
	}
	// #467: adjust_score carries `target_score_id`, `score_delta` and `score_expires_days` (blank = never).
	if (rawKind === 'adjust_score') {
		const rawExp = String(data.get('score_expires_days') ?? '').trim();
		return {
			kind: 'adjust_score',
			score_id: num(data.get('target_score_id')),
			points: Number(String(data.get('score_delta') ?? '').trim().replace('−', '-')) || null,
			expires_days: rawExp === '' ? null : Number(rawExp)
		};
	}
	// #810: notify / update a field / webhook. The webhook secret: a typed one replaces it,
	// `webhook_secret_remove=1` removes it, neither keeps the stored one.
	if (rawKind === 'notify') {
		return {
			kind: 'notify',
			notify: {
				user_ids: data.getAll('notify_user_id').map((v) => Number(v)).filter((n) => n > 0),
				emails: String(data.get('notify_emails') ?? '').split(/[\s,;]+/).filter(Boolean),
				subject: String(data.get('notify_subject') ?? ''),
				body: String(data.get('notify_body') ?? '')
			}
		};
	}
	if (rawKind === 'update_field') {
		const mode = String(data.get('field_mode') ?? 'value');
		return { kind: 'update_field', update_field: { field: String(data.get('field_key') ?? ''), mode: mode as 'value' | 'today' | 'clear', value: String(data.get('field_value') ?? '') } };
	}
	if (rawKind === 'webhook') {
		const secret = String(data.get('webhook_secret') ?? '').trim();
		return {
			kind: 'webhook',
			webhook: {
				url: String(data.get('webhook_url') ?? ''),
				fields: data.getAll('webhook_field').map(String),
				stop_on_failure: data.get('webhook_stop') === '1',
				...(secret ? { secret } : data.get('webhook_secret_remove') === '1' ? { secret: null } : {})
			}
		};
	}
	const rawTarget = String(data.get('target_automation_id') ?? '');
	if (rawKind === 'end_automation' && rawTarget === '__all__') return { kind: 'end_all_automations', automation_id: null };
	const kind: ActionSpec['kind'] =
		rawKind === 'end_all_automations' ? 'end_all_automations' : rawKind === 'end_automation' ? 'end_automation' : 'enroll_automation';
	return { kind, automation_id: Number(rawTarget) || null };
}

function branchFromForm(data: FormData): BranchCondition {
	// #221: the editor posts a rule set (gate_mode=rules); malformed JSON is rejected there.
	if (String(data.get('gate_mode') ?? '') === 'rules') {
		let raw: { match?: 'all' | 'any'; rules?: ConditionRule[] } | null = null;
		try {
			raw = JSON.parse(String(data.get('gate_rules') ?? ''));
		} catch {
			/* malformed → rejected by the write layer */
		}
		return { kind: 'rules', match: raw?.match, rules: raw?.rules };
	}
	const posted = String(data.get('gate_kind') ?? 'tag');
	const kind = ((GATE_KINDS as readonly string[]).includes(posted) ? posted : 'tag') as BranchCondition['kind'];
	if (kind === 'company-metric') {
		return { kind, metric: String(data.get('metric') ?? ''), op: String(data.get('metric_op') ?? ''), value: String(data.get('metric_value') ?? '') };
	}
	if (kind === 'visited') {
		return { kind, mode: String(data.get('visited_mode') ?? ''), name: String(data.get('visited_match') ?? ''), days: String(data.get('visited_days') ?? '') };
	}
	return {
		kind,
		name: String(data.get('gate_name') ?? ''),
		value: String(data.get('gate_value') ?? ''),
		list_id: num(data.get('gate_ref_id')),
		step_id: num(data.get('gate_ref_id')),
		stage_id: num(data.get('gate_ref_id')),
		mode: String(data.get('pipeline_mode') ?? 'in'),
		pct: Number(data.get('split_pct'))
	};
}

// #397: the wait drawer's fields. Validation is the write layer's (normalizeWait).
function waitFromForm(data: FormData): WaitSpec {
	const mode = String(data.get('wait_mode') ?? 'delay') as WaitSpec['mode'];
	// #625: a set period of time (minutes / hours / days / weeks).
	if (mode === 'delay') {
		return {
			mode,
			seconds: toSeconds(Number(data.get('wait_delay_value')), String(data.get('wait_delay_unit') ?? 'days')),
			weekdays_only: !!data.get('wait_weekdays_only')
		};
	}
	if (mode === 'event') {
		return {
			mode,
			event: String(data.get('wait_event') ?? '') as WaitSpec['event'],
			path: String(data.get('wait_path') ?? ''),
			timeout_seconds: toSeconds(Number(data.get('wait_timeout_value')), String(data.get('wait_timeout_unit') ?? 'days'))
		};
	}
	// #626: until the contact matches a rule set; the time limit only when its box is ticked.
	if (mode === 'rules') {
		let rules: unknown = null;
		try {
			rules = JSON.parse(String(data.get('wait_rules') ?? ''));
		} catch {
			rules = null;
		}
		// #809: the drawer always posts the switch ("1" = on / "0" = off); a form without it leaves it
		// to the write layer (kept on an edit, on for a new rules wait).
		const wait: WaitSpec = { mode, rules: rules as WaitSpec['rules'] };
		if (data.has('wait_since_start')) wait.since_start = String(data.get('wait_since_start')) === '1';
		if (data.get('wait_limit')) {
			// A ticked limit of 0 is refused by the write layer (0 alone would read as "no limit").
			wait.timeout_seconds = toSeconds(Number(data.get('wait_timeout_value')), String(data.get('wait_timeout_unit') ?? 'days')) || 1;
		}
		return wait;
	}
	// #809: until they do any of the ticked things, or the time limit passes.
	if (mode === 'activity') {
		return {
			mode,
			activities: data.getAll('wait_activity').map((v) => String(v)) as WaitSpec['activities'],
			timeout_seconds: toSeconds(Number(data.get('wait_timeout_value')), String(data.get('wait_timeout_unit') ?? 'days'))
		};
	}
	if (mode === 'date') {
		return String(data.get('wait_date_kind') ?? 'at') === 'at'
			? { mode, at: String(data.get('wait_at') ?? '') }
			: { mode, day: String(data.get('wait_day') ?? 'weekday') as WaitSpec['day'], time: String(data.get('wait_time') ?? '') };
	}
	if (mode === 'field_date') {
		return {
			mode,
			field: String(data.get('wait_field') ?? ''),
			relation: String(data.get('wait_relation') ?? 'on') as WaitSpec['relation'],
			offset: Number(data.get('wait_offset')),
			unit: String(data.get('wait_offset_unit') ?? 'days') as WaitSpec['unit'],
			time: String(data.get('wait_field_time') ?? ''),
			if_passed: String(data.get('wait_if_passed') ?? 'continue') as WaitSpec['if_passed'],
			// #812: the "Too late" path's two options (kept only with that choice).
			check_only: data.get('wait_check_only') === '1',
			same_date: data.get('wait_same_date') === '1'
		};
	}
	return {
		mode: 'window',
		start: String(data.get('wait_start') ?? ''),
		end: String(data.get('wait_end') ?? ''),
		days: String(data.get('wait_days') ?? '') === 'every' ? 'every' : 'weekdays'
	};
}

function stepFieldsFromForm(type: string, data: FormData): StepFields {
	const fields: StepFields = {
		wait_seconds: toSeconds(Number(data.get('delay_value')), String(data.get('delay_unit') ?? 'days')),
		weekday_only: !!data.get('weekday_only')
	};
	if (type === 'tag') {
		if (data.get('tag_lists')) {
			// #807: the drawer's two lists and its switch.
			fields.tag_add = data.getAll('tag_add').map(String);
			fields.tag_remove = data.getAll('tag_remove').map(String);
			fields.tag_fires_triggers = !!data.get('tag_fires_triggers');
		} else {
			fields.tag_action = String(data.get('tag_action') ?? '') === 'remove' ? 'remove' : 'add';
			fields.tag_name = String(data.get('tag_name') ?? '');
		}
	} else if (type === 'action') {
		fields.action = actionFromForm(data);
	} else if (type === 'branch') {
		fields.condition = branchFromForm(data);
	} else if (type === 'wait') {
		fields.wait = waitFromForm(data);
	} else {
		// #254: visual-editor blocks (sanitised) win; a plain `body_md` post stores markdown.
		fields.subject = String(data.get('subject') ?? '');
		fields.from_email = String(data.get('from_email') ?? '');
		fields.body_blocks = String(data.get('body_blocks') ?? '');
		fields.body_md = String(data.get('body_md') ?? '');
		fields.preheader = String(data.get('preheader') ?? '');
		// Engagement auto-tags (#42): a name only when its checkbox is on.
		fields.tag_on_open = data.get('tag_on_open_enabled') ? String(data.get('tag_on_open') ?? '') : null;
		fields.tag_on_click = data.get('tag_on_click_enabled') ? String(data.get('tag_on_click') ?? '') : null;
		// #808: "Count only real people", only when the drawer showed it (else the step keeps its own).
		if (data.get('tag_real_people_present') === '1') fields.tag_real_people = data.get('tag_real_people') === '1';
	}
	return fields;
}
