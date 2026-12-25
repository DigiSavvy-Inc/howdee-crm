// #398: "Simulate a contact" — the path one contact would take through an automation if they
// were enrolled today. Read-only: nothing is enrolled, sent, tagged or recorded. Branch
// decisions are the engine's own (`previewBranch` → `branchLabel` → condition-eval.ts) against
// live data; waits are shown as durations from enrollment. What can't be known today is said
// so: an event wait is shown as timing out (the event hasn't happened yet), an A/B split with
// no pass yet uses a stand-in, and a branch that tests an email the contact hasn't received
// yet reads today's data (usually NO).

import { ENTRY_DEAD_REF, ENTRY_UNREADABLE, GOAL_DEAD_REF, loadRuleHealth, rulesHaveUnreadable } from './rule-health';

/** #867: the preview's words for a step holding a stored entry that is not a condition. */
const UNREADABLE_PREVIEW = 'Paused: a condition here could not be read';
import { parseGateRules } from '$lib/condition-rules';
import { notifyRecipients } from './automation-actions';
import { actionTitles, notifyPeople } from './automation-action-config';
import { addressList } from '$lib/automation-actions';
import { reentersAfterFinish, RESEND_GUARD_DEFAULT, resendSkippedText, RESTART_WINDOW_DEFAULT, windowText } from '$lib/automation-reentry';
import { sqliteUtc } from './businessdays';
import { GOTO_MAX_JUMPS_PER_PASS, stepNumbers, numberedStepTitle, stepShortTitle } from '$lib/automation-action-labels';
import { ACTIVITY_LANE_LABELS, FIELD_DATE_LANE_LABELS, durationText, jumpLimitText, parseExitRules, parseWait, waitText, WAIT_DELAY_DEFAULT, WAIT_TIMEOUT_DEFAULT, WAIT_LANE_LABELS } from '$lib/automation-flow';
import { applyWeekdayOnly } from './businessdays';
import { abVariantFor } from '$lib/automation-ab';
import { STEP_COLS, nextStep, type StepRow } from './automation-tree';
import { fieldDateTarget, goalHit, recipientEngaged, waitDateTarget, windowNextOpen } from './automation-flow';
import { previewBranch } from './automations';
import { evaluateRules } from './condition-eval';
import { getTimezone } from './settings';
import { startedByFor } from './automation-triggers';
import { startedByText } from '$lib/automation-trigger';
import { SUBSCRIPTION_KIND } from '$lib/subscription-trigger';
import { stepTagChanges } from '$lib/automation-tags';

export type SimStep = {
	step_id: number;
	/** "3. Welcome, {{first_name}}" */
	title: string;
	type: string;
	/** Lane depth (0 = trunk) for indenting. */
	depth: number;
	/** The wait before this step ("waits 2 days"), or null. */
	wait: string | null;
	/** Time since enrollment when the step runs ("right away", "after 3 days"). */
	at: string;
	/** What happens here ("YES", "Variant B", "Jumps to 2. …"), or null. */
	decision: string | null;
	/** A caveat ("assumes they don't click in time"), or null. */
	note: string | null;
};

export type SimResult = {
	contact: { id: number; email: string; name: string | null };
	/** #805: "Started by: …" when a start trigger was picked. */
	started_by?: string;
	/** Why they wouldn't be enrolled / would stop early (empty = they would be). */
	notes: string[];
	path: SimStep[];
	/** How the walk ends: "Completes after step 7", "Ends at 5. End automation", … */
	end: string;
};

const MAX_VISITS = 200;
const MAX_JUMPS = GOTO_MAX_JUMPS_PER_PASS; // #809: the engine's per-pass limit

function atText(seconds: number): string {
	return seconds <= 0 ? 'right away' : `after ${durationText(seconds)}`;
}

/** #805: `opts.triggerId` = simulate the pass as started by that start trigger (its words show in
 *  the notes; a "Subscription changes" trigger lets an unsubscribed contact in, emails skipped). */
export async function simulateContact(
	db: D1Database,
	automationId: number,
	contactId: number,
	now: Date = new Date(),
	opts: { triggerId?: number | null } = {}
): Promise<SimResult | null> {
	const auto = await db
		.prepare('SELECT id, reentry, restart_window_seconds, resend_guard_days, exit_rules, entry_rules FROM automations WHERE id = ?')
		.bind(automationId)
		.first<{ id: number; reentry: string; restart_window_seconds: number | null; resend_guard_days: number | null; exit_rules: string | null; entry_rules: string | null }>();
	const contact = await db
		.prepare('SELECT id, email, name, subscribed, archived_at FROM contacts WHERE id = ?')
		.bind(contactId)
		.first<{ id: number; email: string; name: string | null; subscribed: number; archived_at: string | null }>();
	if (!auto || !contact) return null;

	const notes: string[] = [];
	const trigger = opts.triggerId
		? await db
				.prepare('SELECT id, trigger_type FROM automation_triggers WHERE id = ? AND automation_id = ?')
				.bind(opts.triggerId, automationId)
				.first<{ id: number; trigger_type: string }>()
		: null;
	const startedBy = trigger ? startedByText(await startedByFor(db, trigger.id)) : null;
	if (contact.subscribed !== 1 && trigger?.trigger_type === SUBSCRIPTION_KIND) {
		notes.push('Unsubscribed — this trigger still enrolls them, but email steps are skipped.');
	} else if (contact.subscribed !== 1) notes.push('Unsubscribed — they wouldn’t be enrolled.');
	if (contact.archived_at) notes.push('Archived — they wouldn’t be enrolled.');
	const passes = (
		await db
			.prepare('SELECT id, status, enrolled_at FROM automation_enrollments WHERE automation_id = ? AND contact_id = ? ORDER BY id DESC')
			.bind(automationId, contactId)
			.all<{ id: number; status: string; enrolled_at: string }>()
	).results;
	const active = passes.find((p) => p.status === 'active');
	// #806: restart mode. Which case applies is read from their most recent pass's real start.
	let restarting = false;
	if (auto.reentry === 'restart') {
		const windowSeconds = auto.restart_window_seconds ?? RESTART_WINDOW_DEFAULT;
		const w = windowText(windowSeconds);
		const lastStart = passes.reduce<string | null>((m, p) => (m === null || p.enrolled_at > m ? p.enrolled_at : m), null);
		const ago = lastStart ? (now.getTime() - Date.parse(`${lastStart.replace(' ', 'T')}Z`)) / 1000 : Infinity;
		const inWindow = ago < windowSeconds;
		if (active && inWindow) {
			notes.push(`Already in this automation. Their pass began ${lastStart} UTC, less than ${w} ago, so a start now would be ignored. Adding them by hand would do nothing.`);
		} else if (active) {
			restarting = true;
			notes.push('Already in this automation. A start now would end their current pass and send them back to the first step, shown below. Adding them by hand would do nothing.');
		} else if (lastStart && inWindow) {
			notes.push(`Their last pass began ${lastStart} UTC, less than ${w} ago, so a start now would be ignored.`);
		}
	} else if (active) notes.push('Already in this automation (an active pass) — they wouldn’t be enrolled again until it ends.');
	else if (passes.length && !reentersAfterFinish(auto.reentry)) notes.push('Already went through once and re-entry is “once” — they wouldn’t be enrolled again.');
	// Split / A/B hashes use the pass id: their active pass, else a stand-in for a new one (a
	// restart is a new pass, so never the old pass's id).
	const current = restarting ? undefined : active;
	const passId = current?.id ?? 0;
	// #806: the resend limit (restart only): an email step this automation sent them within it is skipped.
	const guardDays = auto.reentry === 'restart' ? (auto.resend_guard_days ?? RESEND_GUARD_DEFAULT) : 0;
	const lastSentOf = async (stepId: number): Promise<{ id: number; at: string } | null> => {
		const r = await db
			.prepare(
				`SELECT r.id, r.sent_at AS at FROM recipients r JOIN campaigns c ON c.id = r.campaign_id
				 WHERE c.automation_step_id = ? AND r.contact_id = ? AND r.status = 'accepted' AND r.enrollment_id IS NOT NULL
				   AND r.enrollment_id IS NOT ? AND r.sent_at IS NOT NULL
				 ORDER BY r.sent_at DESC, r.id DESC LIMIT 1`
			)
			.bind(stepId, contactId, current?.id ?? null)
			.first<{ id: number; at: string }>();
		return r ?? null;
	};
	// #806: "the previous email" so far on the simulated path: the earlier send a skipped email
	// stands in for (its real opens / clicks are known), or null after an email that would send.
	let standIn: number | null = null;

	const all = (await db.prepare(`SELECT ${STEP_COLS} FROM automation_steps WHERE automation_id = ?`).bind(automationId).all<StepRow>()).results;
	const numbers = stepNumbers(all);
	const byId = new Map(all.map((s) => [s.id, s]));
	const depthOf = (s: StepRow): number => {
		let d = 0;
		let p = s.parent_step_id;
		while (p && d < 20) {
			d++;
			p = byId.get(p)?.parent_step_id ?? null;
		}
		return d;
	};
	const stageNames = new Map(
		(await db.prepare('SELECT id, name FROM pipeline_stages').all<{ id: number; name: string }>()).results.map((r) => [r.id, r.name])
	);
	// #810: notify / update a field / webhook titles with every address and the field's label.
	const actionTitle = await actionTitles(db, all);
	const title = (s: StepRow) =>
		numberedStepTitle(
			numbers.get(s.id),
			stepShortTitle({
				...s,
				target_stage_name: s.action_kind === 'pipeline_move' ? (stageNames.get(s.target_stage_id ?? 0) ?? null) : undefined,
				action_title: actionTitle.get(s.id) ?? null
			})
		);
	const result = (path: SimStep[], end: string): SimResult => ({
		contact: { id: contact.id, email: contact.email, name: contact.name },
		...(startedBy ? { started_by: startedBy } : {}),
		notes,
		path,
		end
	});

	// #836: where the engine would pause the automation (an undecidable rule), the preview stops and
	// says so: contact conditions, exit goals on a broken segment, Condition steps and rules waits.
	const health = await loadRuleHealth(db);
	const entry = parseGateRules(auto.entry_rules, { keepUnreadable: true }); // #867: as enroll() reads them
	if (entry && health.ruleSetUnknown(entry.rules)) return result([], `${rulesHaveUnreadable(entry.rules) ? ENTRY_UNREADABLE : ENTRY_DEAD_REF} Nobody is enrolled meanwhile.`);
	// Exit goals that are already met (tag / segment — reply and stage only count after enrolling).
	const rules = parseExitRules(auto.exit_rules);
	if (rules.some((g) => g.kind === 'segment' && !health.missingGroup(g.list_id) && health.brokenGroup(g.list_id))) return result([], GOAL_DEAD_REF);
	if (rules.length) {
		const kind = await goalHit(db, rules, { contact_id: contactId, enrolled_at: now.toISOString().replace('T', ' ').slice(0, 19) });
		if (kind) return result([], `An exit goal (${kind}) is already met — the pass would complete before the first step.`);
	}

	const firstLane = (parentId: number, label: 'yes' | 'no') =>
		all.filter((s) => s.parent_step_id === parentId && s.branch_label === label).sort((a, b) => a.position - b.position)[0] ?? null;
	let tz: string | null = null;
	let step: StepRow | null = all.filter((s) => s.parent_step_id === null).sort((a, b) => a.position - b.position)[0] ?? null;
	if (!step) return result([], 'This automation has no steps yet.');

	const path: SimStep[] = [];
	let elapsed = 0;
	let jumps = 0;
	while (step) {
		if (path.length >= MAX_VISITS) return result(path, 'Stopped: the preview reached its step limit (a loop?).');
		const s: StepRow = step;
		const delay = Math.max(0, s.delay_before_seconds ?? 0);
		elapsed += delay;
		const row: SimStep = {
			step_id: s.id,
			title: title(s),
			type: s.type,
			depth: depthOf(s),
			wait: delay > 0 ? `waits ${durationText(delay)}${s.weekday_only ? ' (weekdays only)' : ''}` : null,
			at: atText(elapsed),
			decision: null,
			note: null
		};
		path.push(row);
		if (s.ready === 0) {
			row.note = 'Unfinished step — the contact would be held here until it’s saved.';
			return result(path, `Held at ${row.title}.`);
		}
		let next: StepRow | null = null;
		let decided = false;

		if (s.type === 'end') return result(path, `Ends at ${row.title}.`);
		if (s.type === 'email') {
			const prior = guardDays > 0 ? await lastSentOf(s.id) : null;
			const at = new Date(now.getTime() + elapsed * 1000);
			standIn = null;
			if (prior && prior.at >= sqliteUtc(new Date(at.getTime() - guardDays * 86_400_000))) {
				// #806: the resend limit skips it; the flow goes on to the next step.
				const days = Math.max(0, Math.floor((at.getTime() - Date.parse(`${prior.at.replace(' ', 'T')}Z`)) / 86_400_000));
				row.decision = `Would be skipped: “${s.subject}”`;
				row.note = resendSkippedText(days);
				standIn = prior.id;
			} else if (s.ab_enabled && s.ab_subject) {
				const v = abVariantFor(passId, s.id);
				row.decision = `Variant ${v.toUpperCase()}: “${v === 'b' ? s.ab_subject : s.subject}”`;
				if (!current) row.note = 'A/B variant is picked per pass; a new pass may get the other one.';
			} else row.decision = `Sends “${s.subject}”`;
		} else if (s.type === 'branch') {
			const label = await previewBranch(db, s, contactId, passId);
			const lane = label === 'yes' ? 'yes' : 'no';
			row.decision =
				label === 'unknown'
					? rulesHaveUnreadable(parseGateRules(s.gate_rules ?? null, { keepUnreadable: true })?.rules ?? [])
						? UNREADABLE_PREVIEW
						: 'Paused: the condition uses a deleted list, tag, score or stage, or a segment that does'
					: label === 'misconfigured'
						? 'NO — the condition isn’t configured'
						: lane.toUpperCase();
			if (s.gate_kind === 'split' && !current) row.note = `Split ${s.split_pct ?? 50}% YES — picked per pass; a new pass may go the other way.`;
			else if (!s.gate_rules && (s.gate_kind === 'opened' || s.gate_kind === 'clicked')) row.note = 'Checked against today’s data — engagement after enrolling isn’t known yet.';
			next = label === 'unknown' ? null : firstLane(s.id, lane);
			decided = !!next;
		} else if (s.type === 'wait') {
			const w = parseWait(s.wait_config ?? null, { keepUnreadable: true }); // #867: as the engine reads it
			if (w?.mode === 'delay') {
				// #625: a set period (weekdays_only moves a weekend end to Monday).
				const start = new Date(now.getTime() + elapsed * 1000);
				let until = new Date(start.getTime() + (w.seconds ?? WAIT_DELAY_DEFAULT) * 1000);
				if (w.weekdays_only) {
					tz ??= await getTimezone(db);
					until = applyWeekdayOnly(until, tz);
				}
				const extra = Math.max(0, Math.round((until.getTime() - start.getTime()) / 1000));
				elapsed += extra;
				row.decision = waitText(w);
			} else if (w?.mode === 'rules') {
				// #626: today's data — a match goes "Did it" now; else the time limit, or no limit.
				// #809: "Only count what happens after the wait starts" — nothing has happened after it yet.
				const since = w.since_start === true ? sqliteUtc(new Date(now.getTime() + elapsed * 1000)) : undefined;
				const unknown = !!w.rules && health.ruleSetUnknown(w.rules.rules);
				const { pass } = w.rules && !unknown ? await evaluateRules(db, contactId, w.rules, { stepId: s.id, enrollmentId: passId || null, since, health }) : { pass: false };
				if (unknown) {
					row.decision = w.rules && rulesHaveUnreadable(w.rules.rules) ? UNREADABLE_PREVIEW : 'Paused: the wait uses a deleted list, tag, score or stage, or a segment that does';
					next = null;
				} else if (pass) {
					row.decision = `${WAIT_LANE_LABELS.yes} — matches the conditions today`;
					next = firstLane(s.id, 'yes');
				} else if (w.timeout_seconds) {
					elapsed += w.timeout_seconds;
					row.decision = `${WAIT_LANE_LABELS.no} after ${durationText(w.timeout_seconds)}`;
					row.note = 'Doesn’t match the conditions today — the preview assumes nothing changes in time.';
					next = firstLane(s.id, 'no');
				} else {
					row.decision = 'Waits — doesn’t match the conditions today (no time limit)';
					return result(path, `Waits at ${row.title} until the contact matches its conditions (no time limit).`);
				}
				decided = !!next;
			} else if (w?.mode === 'event' && standIn !== null && (w.event === 'opened' || w.event === 'clicked') && (await recipientEngaged(db, standIn, w.event))) {
				// #806: the previous email was skipped; they already opened / clicked its earlier send.
				row.decision = `${WAIT_LANE_LABELS.yes} right away`;
				row.note = `The email before it would be skipped; they already ${w.event} its earlier send.`;
				next = firstLane(s.id, 'yes');
				decided = !!next;
			} else if (w?.mode === 'activity') {
				// #809: only what they do after the wait starts counts, and that isn't known yet.
				const timeout = w.timeout_seconds ?? WAIT_TIMEOUT_DEFAULT;
				elapsed += timeout;
				row.decision = `${ACTIVITY_LANE_LABELS.no} after ${durationText(timeout)}`;
				row.note = `${waitText(w)} — the preview assumes they do none of it in time.`;
				next = firstLane(s.id, 'no');
				decided = !!next;
			} else if (w?.mode === 'event') {
				const timeout = w.timeout_seconds ?? WAIT_TIMEOUT_DEFAULT;
				elapsed += timeout;
				row.decision = `${WAIT_LANE_LABELS.no} after ${durationText(timeout)}`;
				row.note = `${waitText(w)} — the preview assumes it doesn’t happen in time.`;
				next = firstLane(s.id, 'no');
				decided = !!next;
			} else if (w?.mode === 'field_date') {
				// #627: today's value of the contact's field; missing / passed follows if_passed.
				tz ??= await getTimezone(db);
				const c = await db.prepare('SELECT meta FROM contacts WHERE id = ?').bind(contactId).first<{ meta: string | null }>();
				let value: unknown = null;
				try {
					value = (JSON.parse(c?.meta ?? '{}') ?? {})[w.field ?? ''];
				} catch {
					/* missing */
				}
				const start = new Date(now.getTime() + elapsed * 1000);
				const target = fieldDateTarget(w, value, tz);
				if (!target || target.getTime() <= start.getTime()) {
					// #812: the "Too late" lane: what sits in "On time" is skipped.
					if (w.if_passed === 'lane') {
						row.decision = `${FIELD_DATE_LANE_LABELS.no}: ${target ? 'the date has passed' : 'the date is missing'}`;
						next = firstLane(s.id, 'no');
						decided = !!next;
					} else if (w.if_passed === 'exit') {
						row.decision = `${waitText(w)} — the date has passed (or is missing): the pass ends here`;
						return result(path, `Ends at ${row.title} (date passed).`);
					} else row.decision = `${waitText(w)} — the date has passed (or is missing): continues right away`;
				} else {
					const extra = Math.round((target.getTime() - start.getTime()) / 1000);
					if (w.if_passed === 'lane' && w.check_only) {
						// #812: a check, no wait.
						row.decision = `${FIELD_DATE_LANE_LABELS.yes}: the date is still ahead`;
						next = firstLane(s.id, 'yes');
						decided = !!next;
					} else {
						elapsed += extra;
						row.decision = `${waitText(w)} (about ${durationText(extra)})`;
					}
					if (w.if_passed === 'lane' && !w.check_only) {
						// #812: the preview can only show the on-time result.
						row.note = `Shows the on-time result. For real, it takes ${FIELD_DATE_LANE_LABELS.no} if the date is cleared or becomes unreadable${w.same_date ? ', or changes from the one the previous date wait saw' : ''}, or if the contact is woken more than 15 minutes (hour-based times) or 2 hours (day-based times) after its time.`;
						row.decision = `${FIELD_DATE_LANE_LABELS.yes} in about ${durationText(extra)}`;
						next = firstLane(s.id, 'yes');
						decided = !!next;
					}
				}
			} else if (w) {
				tz ??= await getTimezone(db);
				const start = new Date(now.getTime() + elapsed * 1000);
				const until = w.mode === 'date' ? waitDateTarget(w, start, tz) : windowNextOpen(w, start, tz);
				const extra = until ? Math.max(0, Math.round((until.getTime() - start.getTime()) / 1000)) : 0;
				elapsed += extra;
				row.decision = extra > 0 ? `${waitText(w)} (about ${durationText(extra)})` : `${waitText(w)} — continues right away`;
			}
		} else if (s.type === 'tag') {
			row.decision = await tagStepPreview(db, s, contactId, automationId);
		} else if (s.type === 'action') {
			if (s.action_kind === 'goto_step') {
				const target = s.target_step_id ? byId.get(s.target_step_id) : undefined;
				if (!target || target.id === s.id) row.decision = 'Skipped: no valid target step';
				else if (++jumps > MAX_JUMPS) row.decision = jumpLimitText(true, MAX_JUMPS); // #809: the engine's wording
				else {
					row.decision = `Jumps to ${title(target)}`;
					next = target;
					decided = true;
				}
			} else if (s.action_kind === 'notify') {
				// #810: who would get the email today, every address (nothing is sent in a simulation).
				const to = await notifyRecipients(db, s.action_config ?? null, contact.email);
				const team = new Set((await notifyPeople(db)).map((p) => (p.email ?? '').trim().toLowerCase()).filter(Boolean));
				row.decision = to.length
					? `Would ${to.every((e) => team.has(e)) ? 'notify the team' : 'email'}: ${addressList(to)} (not sent in a simulation)`
					: 'Skipped: no one to notify';
			} else if (s.action_kind === 'update_field' || s.action_kind === 'webhook') {
				const t = actionTitle.get(s.id) ?? stepShortTitle(s);
				row.decision = `Would ${t.replace(/^\w/, (x) => x.toLowerCase())} (not done in a simulation)`;
			} else row.decision = 'Runs this action';
		}

		step = decided ? next : await nextStep(db, s);
	}
	return result(path, `Completes after ${path[path.length - 1].title}.`);
}

/** #807: what a tag step would do to this contact today (their tags now; earlier tag steps of the
 *  walk are not applied) and, with its switch on, which other automations it would start. */
async function tagStepPreview(db: D1Database, s: StepRow, contactId: number, automationId: number): Promise<string> {
	const c = stepTagChanges(s);
	const has = new Set(
		(
			await db
				.prepare("SELECT LOWER(l.name) AS n FROM list_members m JOIN lists l ON l.id = m.list_id AND l.kind = 'tag' WHERE m.contact_id = ?")
				.bind(contactId)
				.all<{ n: string }>()
		).results.map((r) => r.n)
	);
	const adds = c.add.filter((n) => !has.has(n.toLowerCase()));
	const removes = c.remove.filter((n) => has.has(n.toLowerCase()));
	const q = (names: string[]) => names.map((n) => `“${n}”`).join(', ');
	const parts: string[] = [];
	if (adds.length) parts.push(`Adds ${q(adds)}`);
	if (removes.length) parts.push(`Removes ${q(removes)}`);
	if (!parts.length) parts.push('No tag would change (they already match)');
	// #808: a real removal starts the "Tag is removed" automations on that tag.
	if (s.tag_fires_triggers === 1 && (adds.length || removes.length)) {
		const starts = await db
			.prepare(
				`SELECT a.name, MAX(a.status) AS status FROM automation_triggers t
				 JOIN automations a ON a.id = t.automation_id AND a.status IN ('active', 'paused') AND a.id != ?
				 JOIN lists l ON l.id = t.trigger_list_id AND l.kind = 'tag'
				 WHERE (t.trigger_type = 'list_added' AND LOWER(l.name) IN (SELECT value FROM json_each(?)))
				    OR (t.trigger_type = 'tag_removed' AND LOWER(l.name) IN (SELECT value FROM json_each(?)))
				 GROUP BY a.id ORDER BY a.name COLLATE NOCASE`
			)
			.bind(automationId, JSON.stringify(adds.map((n) => n.toLowerCase())), JSON.stringify(removes.map((n) => n.toLowerCase())))
			.all<{ name: string; status: string }>();
		const q2 = (rows: { name: string }[]) => rows.map((r) => `“${r.name}”`).join(', ');
		const active = starts.results.filter((r) => r.status === 'active');
		const paused = starts.results.filter((r) => r.status === 'paused');
		if (active.length) parts.push(`starts ${q2(active)}`);
		// #807: a paused automation records the start for when it resumes.
		if (paused.length) parts.push(`would be recorded for when ${q2(paused)} ${paused.length === 1 ? 'resumes' : 'resume'}`);
	}
	return parts.join(' · ');
}
