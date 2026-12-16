import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';

// #806: re-entry "Every time, and restart if they are already in it" — a start trigger for a
// contact mid-flow ends their pass and starts a new one at the first step, in one write, at most
// once per restart window (counted from their latest pass, running or ended); the resend limit
// skips an email they already got from this automation. One fixed clock: every call takes `now`.
const spies = vi.hoisted(() => ({ sendBatch: vi.fn() }));
vi.mock('../src/lib/server/postmark', async (orig) => ({ ...(await orig<object>()), sendBatch: spies.sendBatch }));

import { enroll, restartEnrollment, tick } from '../src/lib/server/automations';
import { createAutomation, duplicateAutomation, readSpec, setReentry, validateSpec } from '../src/lib/server/automation-write';
import { activationProblems } from '../src/lib/server/automation-bulk';
import { funnelStats, timelineFor } from '../src/lib/server/automation-flow';
import { triggersOf } from '../src/lib/server/automation-triggers';
import { fireEngagementTriggers } from '../src/lib/server/engagement-trigger';
import { simulateContact } from '../src/lib/server/automation-simulate';
import { completedReasonText, timelineText } from '../src/lib/automation-flow';
import { reentryText } from '../src/lib/automation-trigger';
import {
	cleanResendGuard,
	cleanRestartWindow,
	reentersAfterFinish,
	resendSkippedText,
	RESEND_GUARD_ERROR,
	RESTART_NEEDS_TRIGGER,
	RESTART_ONLY_ERROR,
	RESTART_WINDOW_ERROR,
	restartedByText,
	restartSettingsProblem,
	restartSwitchConfirm,
	windowText
} from '../src/lib/automation-reentry';
import { sqliteUtc } from '../src/lib/server/businessdays';
import type { TriggerSpec } from '../src/lib/automation-spec';

const db = (env as any).DB as D1Database;
const cfg = { token: 'x', secret: 's', baseUrl: 'https://app.test', stream: 'broadcast' };
const actor = { kind: 'system' } as const;
const T0 = new Date('2026-12-01T12:00:00Z');
/** T0 plus `min` minutes: the one clock every call here uses. */
const at = (min: number) => new Date(T0.getTime() + min * 60_000);

beforeEach(async () => {
	vi.clearAllMocks();
	spies.sendBatch.mockImplementation(async (_t: string, msgs: unknown[]) =>
		msgs.map((_, i) => ({ ErrorCode: 0, Message: 'OK', MessageID: `m-${Math.random()}-${i}` }))
	);
	await db.batch([
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM trigger_segment_members'),
		db.prepare('DELETE FROM trigger_segment_state'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM automation_ignored_starts'),
		db.prepare('DELETE FROM automation_own_changes'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts')
	]);
});

const one = async <T>(sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).first<T>())!;

async function contact(email: string): Promise<number> {
	return (await one<{ id: number }>('INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id', email)).id;
}
async function list(name: string): Promise<number> {
	return (await one<{ id: number }>(`INSERT INTO lists (name, kind) VALUES (?, 'tag') RETURNING id`, name)).id;
}
type StepOpts = Record<string, string | number | null>;
async function step(aid: number, position: number, type: string, o: StepOpts = {}): Promise<number> {
	const cols: StepOpts = {
		automation_id: aid,
		position,
		type,
		delay_before_seconds: 0,
		subject: type === 'email' ? 'Hello' : '',
		body_md: type === 'email' ? 'Body' : '',
		from_email: type === 'email' ? 'alan@ourco.example' : '',
		...o
	};
	const keys = Object.keys(cols);
	return (
		await one<{ id: number }>(
			`INSERT INTO automation_steps (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')}) RETURNING id`,
			...keys.map((k) => cols[k])
		)
	).id;
}
const WAIT_DAY = { wait_config: JSON.stringify({ mode: 'delay', seconds: 86400 }) };

/** An automation with one start trigger, active once the steps are in. */
async function flow(trigger: TriggerSpec, reentry: 'once' | 'multiple' | 'restart' = 'restart', extra: { window?: number; resend?: number } = {}) {
	const made = await createAutomation(
		db,
		{
			name: 'Flow',
			triggers: [trigger],
			reentry,
			...(reentry === 'restart' ? { restart_window_seconds: extra.window, resend_guard_days: extra.resend } : {})
		},
		actor
	);
	if (!made.ok) throw new Error(made.error);
	const aid = made.data.automation_id;
	const trig = (await triggersOf(db, aid))[0];
	return { aid, trigger: { id: trig.id, type: trig.trigger_type } };
}
const listFlow = async (reentry: 'once' | 'multiple' | 'restart' = 'restart', extra: { window?: number; resend?: number } = {}) =>
	flow({ type: 'list_added', list_id: await list(`t${Math.random()}`) }, reentry, extra);
const activate = (aid: number) => db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();

const passes = async (aid: number, cid: number) =>
	(
		await db
			.prepare(
				`SELECT id, status, current_step_id, completed_reason, enrolled_at FROM automation_enrollments
				 WHERE automation_id = ? AND contact_id = ? ORDER BY id`
			)
			.bind(aid, cid)
			.all<{ id: number; status: string; current_step_id: number; completed_reason: string | null; enrolled_at: string }>()
	).results;
const ignoredBy = async (aid: number) => (await funnelStats(db, aid)).ignoredBy;
const lines = async (passId: number) => ((await timelineFor(db, [passId])).get(passId) ?? []).map((e) => timelineText(e));

describe('vocabulary (#806)', () => {
	it('three choices in the editor’s words; restart lets a finished pass back in like multiple', () => {
		expect(reentersAfterFinish('once')).toBe(false);
		expect(reentersAfterFinish('multiple')).toBe(true);
		expect(reentersAfterFinish('restart')).toBe(true);
		expect(reentryText('restart')).toBe('every time, and restart if they are already in it');
		expect(reentryText('multiple')).toBe('every time, after they finish');
		expect(reentryText('once')).toBe('once only');
		expect(windowText(3600)).toBe('1 hour');
		expect(windowText(900)).toBe('15 minutes');
	});
	it('restart limit and resend limit: whole numbers in range; strict = JSON integers only', () => {
		expect(cleanRestartWindow(3600)).toBe(3600);
		expect(cleanRestartWindow('60')).toBe(60);
		expect(cleanRestartWindow(59)).toBeNull();
		expect(cleanRestartWindow(30 * 86400 + 1)).toBeNull();
		expect(cleanRestartWindow(90.5)).toBeNull();
		expect(cleanRestartWindow('1e3')).toBeNull();
		expect(cleanResendGuard(0)).toBe(0);
		expect(cleanResendGuard(365)).toBe(365);
		expect(cleanResendGuard(366)).toBeNull();
		expect(cleanResendGuard(-1)).toBeNull();
		expect(restartSettingsProblem('restart', { restart_window_seconds: '600' }, { strict: true })?.message).toBe(RESTART_WINDOW_ERROR);
		expect(restartSettingsProblem('restart', { resend_guard_days: 400 })?.message).toBe(RESEND_GUARD_ERROR);
		expect(restartSettingsProblem('multiple', { resend_guard_days: 5 })?.message).toBe(RESTART_ONLY_ERROR);
		expect(restartSettingsProblem('restart', { restart_window_seconds: 600, resend_guard_days: 0 }, { strict: true })).toBeNull();
	});
	it('timeline and reason words', () => {
		expect(restartedByText('opened any email')).toBe('Restarted by: opened any email');
		expect(timelineText({ kind: 'enrolled', detail: 'Restarted by: opened any email' })).toBe('Restarted by: opened any email');
		expect(timelineText({ kind: 'cancelled', detail: 'restarted' })).toBe('Ended: restarted from the first step');
		expect(completedReasonText('restarted')).toBe('Restarted from the first step');
		expect(resendSkippedText(0)).toBe('Skipped: they got this email today');
		expect(resendSkippedText(1)).toBe('Skipped: they got this email 1 day ago');
		expect(timelineText({ kind: 'skipped', detail: resendSkippedText(3) })).toBe('Skipped: they got this email 3 days ago');
		expect(restartSwitchConfirm(12)).toMatch(/^12 contacts are in this automation now\./);
		expect(restartSwitchConfirm(1)).toMatch(/^1 contact is in this automation now\./);
	});
});

describe('restart path in enroll() (#806)', () => {
	it('restarts a contact who is mid-wait: old pass ended, new one at the first step, never two active', async () => {
		const { aid, trigger } = await listFlow('restart', { resend: 0 });
		const s1 = await step(aid, 0, 'email');
		const s2 = await step(aid, 1, 'wait', WAIT_DAY);
		await activate(aid);
		const c = await contact('ann@ourco.example');

		await enroll(db, aid, [c], { trigger, now: T0 });
		await tick(db, cfg, { now: T0 }); // email 1, then on to the wait
		await tick(db, cfg, { now: T0 }); // parked at the wait
		const before = await passes(aid, c);
		expect(before).toHaveLength(1);
		expect(before[0].current_step_id).toBe(s2);

		const r = await enroll(db, aid, [c], { trigger, now: at(120) });
		expect(r.restarted).toBe(1);
		const after = await passes(aid, c);
		expect(after).toHaveLength(2);
		expect(after[0]).toMatchObject({ status: 'cancelled', completed_reason: 'restarted' });
		expect(after[1]).toMatchObject({ status: 'active', current_step_id: s1, enrolled_at: sqliteUtc(at(120)) });
		expect(after.filter((p) => p.status === 'active')).toHaveLength(1);
		expect((await lines(after[1].id))[0]).toMatch(/^Restarted by: /);
		expect(await lines(after[0].id)).toContain('Ended: restarted from the first step');

		// Resend limit 0 = always send: the new pass sends the first email again.
		await tick(db, cfg, { now: at(120) });
		expect(spies.sendBatch).toHaveBeenCalledTimes(2);
	});

	it('restarts a contact between steps (waiting out a step delay), right after its own tag step', async () => {
		const { aid, trigger } = await listFlow();
		const s1 = await step(aid, 0, 'tag', { tag_action: 'add', tag_name: 'a' });
		await step(aid, 1, 'email', { delay_before_seconds: 3 * 86400 });
		await activate(aid);
		const c = await contact('bo@ourco.example');
		await enroll(db, aid, [c], { trigger, now: T0 });
		await tick(db, cfg, { now: T0 }); // tag step → waiting 3 days before the email
		const [p] = await passes(aid, c);
		expect(p.current_step_id).not.toBe(s1);

		// A real start two hours later: the tag step a moment ago no longer blocks it (#806 fix 4).
		const r = await enroll(db, aid, [c], { trigger, now: at(120) });
		expect(r.restarted).toBe(1);
		const all = await passes(aid, c);
		expect(all.map((x) => x.status)).toEqual(['cancelled', 'active']);
		expect(all[1].current_step_id).toBe(s1);
	});

	it('works while the pass is held (no sending provider yet)', async () => {
		const { aid, trigger } = await listFlow();
		const s1 = await step(aid, 0, 'email');
		await activate(aid);
		const c = await contact('held@ourco.example');
		await enroll(db, aid, [c], { trigger, now: T0 });
		const held = await tick(db, { ...cfg, token: '' }, { now: T0 });
		expect(held.held).toBe(1);
		const r = await enroll(db, aid, [c], { trigger, now: at(120) });
		expect(r.restarted).toBe(1);
		const all = await passes(aid, c);
		expect(all.map((x) => x.status)).toEqual(['cancelled', 'active']);
		expect(all[1].current_step_id).toBe(s1);
	});

	it('restart racing an engine claim: the restart wins, the old pass runs nothing more, the email goes out once', async () => {
		const { aid, trigger } = await listFlow();
		const s1 = await step(aid, 0, 'email');
		await step(aid, 1, 'tag', { tag_action: 'add', tag_name: 'after' });
		await activate(aid);
		const c = await contact('cy@ourco.example');
		await enroll(db, aid, [c], { trigger, now: T0 });

		// The trigger fires while the engine is sending this pass's email (after its claim).
		spies.sendBatch.mockImplementationOnce(async (_t: string, msgs: unknown[]) => {
			await enroll(db, aid, [c], { trigger, now: at(120) });
			return msgs.map((_, i) => ({ ErrorCode: 0, Message: 'OK', MessageID: `race-${i}` }));
		});
		const summary = await tick(db, cfg, { now: T0 });
		expect(summary.lost).toBe(1); // the engine's advance found the pass already ended
		expect(spies.sendBatch).toHaveBeenCalledTimes(1); // the email in flight went out once

		const all = await passes(aid, c);
		expect(all.map((x) => x.status)).toEqual(['cancelled', 'active']);
		expect(all[0].completed_reason).toBe('restarted');
		expect(all[1].current_step_id).toBe(s1);
		const tagged = await one<{ n: number }>("SELECT COUNT(*) AS n FROM automation_enrollment_events WHERE enrollment_id = ? AND kind = 'tag'", all[0].id);
		expect(tagged.n).toBe(0);

		// The new pass reaches step 1: the resend limit skips the email the old pass just sent.
		await tick(db, cfg, { now: at(121) });
		expect(spies.sendBatch).toHaveBeenCalledTimes(1);
		expect(await lines(all[1].id)).toContain('Skipped: they got this email today');
	});

	it('50 trigger events in one minute make one restart; the rest are ignored and counted by the day', async () => {
		const { aid, trigger } = await listFlow();
		await step(aid, 0, 'email', { delay_before_seconds: 86400 });
		await activate(aid);
		const c = await contact('di@ourco.example');
		await enroll(db, aid, [c], { trigger, now: T0 });

		let restarted = 0;
		let ignored = 0;
		for (let i = 0; i < 50; i++) {
			const r = await enroll(db, aid, [c], { trigger, now: new Date(at(120).getTime() + i * 1000) });
			restarted += r.restarted ?? 0;
			ignored += r.restartsIgnored ?? 0;
		}
		expect(restarted).toBe(1);
		expect(ignored).toBe(49);
		expect(await passes(aid, c)).toHaveLength(2);

		const f = await funnelStats(db, aid);
		expect(f.restarts).toBe(1);
		expect(f.restartsIgnored).toBe(49);
		expect(f.ignoredBy.window).toBe(49);
		// Filtered by the day the starts were ignored, not when the pass began.
		const day = sqliteUtc(T0).slice(0, 10);
		expect((await funnelStats(db, aid, { from: day, to: day })).restartsIgnored).toBe(49);
		expect((await funnelStats(db, aid, { from: '2026-11-01', to: '2026-11-30' })).restartsIgnored).toBe(0);
	});

	it('the restart window also covers a start right after a pass ended (#806 fix 3)', async () => {
		const { aid, trigger } = await listFlow();
		await step(aid, 0, 'tag', { tag_action: 'add', tag_name: 'only' });
		await activate(aid);
		const c = await contact('ended@ourco.example');
		await enroll(db, aid, [c], { trigger, now: T0 });
		await tick(db, cfg, { now: T0 }); // the one step, then the pass completes
		expect((await passes(aid, c))[0].status).toBe('completed');

		const soon = await enroll(db, aid, [c], { trigger, now: at(1) });
		expect(soon).toMatchObject({ enrolled: 0, restarted: 0, restartsIgnored: 1 });
		expect((await ignoredBy(aid)).window).toBe(1);

		const later = await enroll(db, aid, [c], { trigger, now: at(61) });
		expect(later.enrolled).toBe(1);
		expect((await passes(aid, c)).map((p) => p.status)).toEqual(['completed', 'active']);
	});

	it('a concurrent restart that loses is counted as ignored', async () => {
		const { aid, trigger } = await listFlow();
		await step(aid, 0, 'email', { delay_before_seconds: 86400 });
		await activate(aid);
		const c = await contact('race2@ourco.example');
		await enroll(db, aid, [c], { trigger, now: T0 });

		// The first call's restart write is held back while a second call restarts them first.
		let held = false;
		const slow = new Proxy(db, {
			get(t, p) {
				if (p === 'batch') {
					return async (stmts: D1PreparedStatement[]) => {
						if (!held) {
							held = true;
							await enroll(db, aid, [c], { trigger, now: at(120) });
						}
						return t.batch(stmts);
					};
				}
				const v = Reflect.get(t, p);
				return typeof v === 'function' ? v.bind(t) : v;
			}
		}) as D1Database;
		const loser = await enroll(slow, aid, [c], { trigger, now: at(120) });
		expect(loser.restarted).toBe(0);
		expect(loser.ignored?.lost).toBe(1);
		const all = await passes(aid, c);
		expect(all.map((p) => p.status)).toEqual(['cancelled', 'active']);
		expect((await ignoredBy(aid)).lost).toBe(1);
	});

	it('manual enroll never restarts; the contact page Restart ignores the window', async () => {
		const { aid, trigger } = await listFlow();
		await step(aid, 0, 'email', { delay_before_seconds: 86400 });
		await activate(aid);
		const c = await contact('gu@ourco.example');
		await enroll(db, aid, [c], { trigger, now: T0 });

		const manual = await enroll(db, aid, [c], { source: { kind: 'manual' }, now: at(120) });
		expect(manual.enrolled).toBe(0);
		expect(await passes(aid, c)).toHaveLength(1);

		// Inside the window, Restart still ends the pass and the forced enroll starts a new one.
		expect(await restartEnrollment(db, aid, c)).toBe(1);
		const r = await enroll(db, aid, [c], { source: { kind: 'restart' }, now: at(1) });
		expect(r.enrolled).toBe(1);
		const all = await passes(aid, c);
		expect(all[0]).toMatchObject({ status: 'cancelled', completed_reason: 'restarted' });
		expect(all[1].status).toBe('active');
	});

	it('once and every-time modes are unchanged', async () => {
		const multi = await listFlow('multiple');
		await step(multi.aid, 0, 'email', { delay_before_seconds: 86400 });
		await activate(multi.aid);
		const once = await listFlow('once');
		await step(once.aid, 0, 'email', { delay_before_seconds: 86400 });
		await activate(once.aid);
		const c = await contact('hal@ourco.example');

		// multiple: a start mid-flow does nothing.
		await enroll(db, multi.aid, [c], { trigger: multi.trigger, now: T0 });
		const m = await enroll(db, multi.aid, [c], { trigger: multi.trigger, now: at(120) });
		expect(m).toMatchObject({ enrolled: 0 });
		expect(m.restarted).toBeUndefined();
		expect(await passes(multi.aid, c)).toHaveLength(1);

		// once: a finished pass blocks; restart re-enters after a finished pass like multiple.
		await enroll(db, once.aid, [c], { trigger: once.trigger, now: T0 });
		await db.prepare("UPDATE automation_enrollments SET status = 'completed' WHERE automation_id = ?").bind(once.aid).run();
		expect((await enroll(db, once.aid, [c], { trigger: once.trigger, now: at(120) })).enrolled).toBe(0);
		await setReentry(db, once.aid, { reentry: 'restart' }, actor);
		expect((await enroll(db, once.aid, [c], { trigger: once.trigger, now: at(120) })).enrolled).toBe(1);
	});
});

describe('resend limit (#806 fix 2)', () => {
	it('the self-feeding loop: "opens an email" (once per email off) restarts, the email goes out once', async () => {
		const { aid, trigger } = await flow({ type: 'email_opened', email: 'any', once_per_email: false, ignore_proxy_opens: false } as TriggerSpec);
		await step(aid, 0, 'email', { subject: 'Welcome' });
		await step(aid, 1, 'wait', WAIT_DAY);
		await activate(aid);
		const c = await contact('loop@ourco.example');

		await enroll(db, aid, [c], { trigger, now: T0 });
		await tick(db, cfg, { now: T0 });
		expect(spies.sendBatch).toHaveBeenCalledTimes(1);
		const r = await one<{ id: number; campaign_id: number }>('SELECT id, campaign_id FROM recipients WHERE contact_id = ?', c);

		// Ten opens of that email, two hours apart: each restarts them, each new pass skips it.
		for (let i = 1; i <= 10; i++) {
			const now = at(i * 120);
			const fired = await fireEngagementTriggers(db, { type: 'open', campaignId: r.campaign_id, contactId: c, recipientId: r.id, detail: {}, now });
			expect(fired.matched).toBe(1);
			await tick(db, cfg, { now });
		}
		expect((await passes(aid, c)).filter((p) => p.completed_reason === 'restarted')).toHaveLength(10);
		expect(spies.sendBatch).toHaveBeenCalledTimes(1);
		const all = await passes(aid, c);
		expect(all).toHaveLength(11);
		const skips = await one<{ n: number }>(
			"SELECT COUNT(*) AS n FROM automation_enrollment_events WHERE automation_id = ? AND kind = 'skipped' AND detail = ?",
			aid,
			'Skipped: they got this email today'
		);
		expect(skips.n).toBe(10);
	});

	it('A/B variants count as the same email; past the limit it sends again; 0 = always send', async () => {
		const { aid, trigger } = await listFlow('restart', { resend: 2 });
		await step(aid, 0, 'email', { ab_enabled: 1, ab_subject: 'Hello B' });
		await step(aid, 1, 'wait', WAIT_DAY);
		await activate(aid);
		const c = await contact('ab@ourco.example');
		await enroll(db, aid, [c], { trigger, now: T0 });
		await tick(db, cfg, { now: T0 });
		expect(spies.sendBatch).toHaveBeenCalledTimes(1);

		// A day later: whichever variant this pass gets, it is skipped.
		await enroll(db, aid, [c], { trigger, now: at(24 * 60) });
		await tick(db, cfg, { now: at(24 * 60) });
		expect(spies.sendBatch).toHaveBeenCalledTimes(1);
		const latest = (await passes(aid, c)).at(-1)!;
		expect(await lines(latest.id)).toContain('Skipped: they got this email 1 day ago');

		// Three days after the send: outside the 2-day limit, it goes out again.
		await enroll(db, aid, [c], { trigger, now: at(3 * 24 * 60) });
		await tick(db, cfg, { now: at(3 * 24 * 60) });
		expect(spies.sendBatch).toHaveBeenCalledTimes(2);
	});

	it('only restart automations skip; a multiple automation sends a second pass its email', async () => {
		const { aid, trigger } = await listFlow('multiple');
		await step(aid, 0, 'email');
		await activate(aid);
		const c = await contact('multi@ourco.example');
		await enroll(db, aid, [c], { trigger, now: T0 });
		await tick(db, cfg, { now: T0 });
		await enroll(db, aid, [c], { trigger, now: at(10) });
		await tick(db, cfg, { now: at(10) });
		expect(spies.sendBatch).toHaveBeenCalledTimes(2);
	});
});

describe('spec, Duplicate, activation, Simulate (#806)', () => {
	it('readSpec carries restart + both settings; validateSpec refuses bad or misplaced ones; Duplicate copies them', async () => {
		const { aid } = await listFlow('restart', { window: 900, resend: 7 });
		await step(aid, 0, 'email');
		const spec = await readSpec(db, aid);
		expect(spec.ok && spec.data).toMatchObject({ reentry: 'restart', restart_window_seconds: 900, resend_guard_days: 7 });

		const bad = (s: object) => validateSpec(db, { name: 'x', triggers: [], steps: [], ...s } as never);
		expect((await bad({ reentry: 'restart', restart_window_seconds: 30 })).some((p) => p.path === 'restart_window_seconds' && p.message === RESTART_WINDOW_ERROR)).toBe(true);
		expect((await bad({ reentry: 'restart', resend_guard_days: 366 })).some((p) => p.path === 'resend_guard_days')).toBe(true);
		expect((await bad({ reentry: 'restart', resend_guard_days: '5' })).some((p) => p.path === 'resend_guard_days')).toBe(true);
		expect((await bad({ reentry: 'multiple', resend_guard_days: 5 })).some((p) => p.message === RESTART_ONLY_ERROR)).toBe(true);
		expect((await bad({ restart_window_seconds: 600 })).some((p) => p.message === RESTART_ONLY_ERROR)).toBe(true);
		expect((await bad({ reentry: 'sometimes' })).some((p) => p.path === 'reentry')).toBe(true);

		const dup = await duplicateAutomation(db, aid, actor);
		expect(dup.ok).toBe(true);
		const copy = await one<object>('SELECT reentry, restart_window_seconds, resend_guard_days FROM automations WHERE id = ?', dup.ok ? dup.data.automation_id : 0);
		expect(copy).toEqual({ reentry: 'restart', restart_window_seconds: 900, resend_guard_days: 7 });

		// Other modes read back without the keys.
		await setReentry(db, aid, { reentry: 'multiple' }, actor);
		const plain = await readSpec(db, aid);
		expect(plain.ok && 'restart_window_seconds' in plain.data).toBe(false);
		expect(plain.ok && 'resend_guard_days' in plain.data).toBe(false);
	});

	it('setReentry checks both settings first, keeps them when left out, refuses them without restart', async () => {
		const { aid } = await listFlow('restart', { window: 600, resend: 9 });
		expect((await setReentry(db, aid, { reentry: 'restart', restart_window_seconds: 10 }, actor)).ok).toBe(false);
		expect((await setReentry(db, aid, { reentry: 'restart', resend_guard_days: 1000 }, actor)).ok).toBe(false);
		expect((await setReentry(db, aid, { reentry: 'multiple', resend_guard_days: 3 }, actor)).ok).toBe(false);
		expect(await one('SELECT reentry, restart_window_seconds, resend_guard_days FROM automations WHERE id = ?', aid)).toEqual({
			reentry: 'restart',
			restart_window_seconds: 600,
			resend_guard_days: 9
		});
		expect((await setReentry(db, aid, { reentry: 'restart', resend_guard_days: '0' }, actor)).ok).toBe(true);
		expect(await one('SELECT restart_window_seconds, resend_guard_days FROM automations WHERE id = ?', aid)).toEqual({
			restart_window_seconds: 600,
			resend_guard_days: 0
		});
	});

	it('activation refuses restart with no start trigger, and a bad stored setting', async () => {
		const made = await createAutomation(db, { name: 'Manual', triggers: [], reentry: 'restart' }, actor);
		const aid = made.ok ? made.data.automation_id : 0;
		await step(aid, 0, 'tag', { tag_action: 'add', tag_name: 'a' });
		expect((await activationProblems(db, aid)).map((p) => p.message)).toContain(RESTART_NEEDS_TRIGGER);
		await db.prepare('UPDATE automations SET resend_guard_days = 999 WHERE id = ?').bind(aid).run();
		expect((await activationProblems(db, aid)).map((p) => p.message)).toContain(RESEND_GUARD_ERROR);
	});

	it('Simulate says which case applies from the pass’s real start, and which emails would be skipped', async () => {
		const { aid, trigger } = await listFlow();
		await step(aid, 0, 'email', { subject: 'First' });
		await step(aid, 1, 'wait', WAIT_DAY);
		await step(aid, 2, 'branch', { gate_kind: 'split', split_pct: 50 });
		await activate(aid);
		const c = await contact('ida@ourco.example');
		await enroll(db, aid, [c], { trigger, now: T0 });
		await tick(db, cfg, { now: T0 });

		const inside = await simulateContact(db, aid, c, at(30));
		expect(inside!.notes.join(' ')).toMatch(/less than 1 hour ago, so a start now would be ignored/);
		const outside = await simulateContact(db, aid, c, at(120));
		const note = outside!.notes.join(' ');
		expect(note).toMatch(/send them back to the first step/);
		expect(note).not.toMatch(/[—–]/); // no dash as punctuation
		expect(outside!.path[0].decision).toBe('Would be skipped: “First”');
		expect(outside!.path[0].note).toBe('Skipped: they got this email today');
		// A restart is a new pass: the split is said to be picked per pass, not read off the old one.
		const split = outside!.path.find((s) => s.type === 'branch');
		expect(split?.note).toMatch(/picked per pass/);
	});
});
