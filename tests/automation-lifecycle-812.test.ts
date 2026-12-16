import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';

// #812: the Engagement lifecycle template (and Win-back / Re-engage / List clean-up beside it),
// driven with the #811 test tools: events are simulated through the real ingest paths, time is
// one fixed clock passed to every call, the engine runs by calling tick. Nothing sleeps.
const spies = vi.hoisted(() => ({ sendBatch: vi.fn() }));
vi.mock('../src/lib/server/postmark', async (orig) => ({ ...(await orig<object>()), sendBatch: spies.sendBatch }));

import { tick } from '../src/lib/server/automations';
import { updateStep, type Actor } from '../src/lib/server/automation-write';
import { createDraftFromTemplate } from '../src/lib/server/automation-templates';
import { simulateEvent } from '../src/lib/server/test-tools';
import { processSettledClicks } from '../src/lib/server/mail-event-ingest';
import { runPolledContactTriggers } from '../src/lib/server/contact-triggers';
import { deleteContactsByIds } from '../src/lib/server/contacts';
import { subscriptionChanged } from '../src/lib/server/subscription-trigger';
import { enrollmentCounts } from '../src/lib/server/automation-read';
import { funnelStats } from '../src/lib/server/automation-flow';
import { pruneRestartedPasses, RESTART_CANDIDATES_SQL } from '../src/lib/server/restart-prune';
import { activationProblems, restartWindowWarning } from '../src/lib/server/automation-bulk';
import { createForm } from '../src/lib/server/forms';
import { emptyForm } from '../src/lib/forms';
import { finishAndActivate } from './template-helpers';

const db = (env as any).DB as D1Database;
const cfg = { token: 'x', secret: 's', baseUrl: 'https://app.test', stream: 'broadcast' };
const actor: Actor = { kind: 'system' };
const FROM = 'alan@ourco.example';

const NOW = Date.parse('2030-06-03T10:00:00Z');
const MIN = 60_000;
const DAY = 1440; // minutes
const HOUR = 60;
const at = (minutes: number) => new Date(NOW + minutes * MIN);
const sql = (minutes: number) => at(minutes).toISOString().slice(0, 19).replace('T', ' ');
const ctx = (minutes: number) => ({ actor: '@ourco-admin', env: { SESSION_SECRET: 'test-session-secret' }, baseUrl: 'https://app.test', now: at(minutes) });
/** The engine moves a pass one step per run: a few runs from `minutes`. */
async function settle(minutes: number) {
	for (let i = 0; i < 4; i++) await tick(db, cfg, { now: at(minutes + i) });
}

beforeEach(async () => {
	vi.clearAllMocks();
	spies.sendBatch.mockImplementation(async (_t: string, msgs: { To: string }[]) => msgs.map((m, i) => ({ ErrorCode: 0, Message: 'OK', MessageID: `pm-${i}-${m.To}`, To: m.To })));
	await db.batch([
		db.prepare('DELETE FROM pending_click_events'),
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM unsubscribes'),
		db.prepare('DELETE FROM engagement_trigger_fires'),
		db.prepare('DELETE FROM contact_engagement'),
		db.prepare('DELETE FROM automation_step_runs'),
		db.prepare('DELETE FROM automation_status_history'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM replies'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM test_tool_log'),
		db.prepare('DELETE FROM site_events'),
		db.prepare('DELETE FROM site_visit_fires'),
		db.prepare('DELETE FROM tracking_sites'),
		db.prepare('DELETE FROM form_submissions'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_ignored_starts'),
		db.prepare('DELETE FROM automation_restart_daily'),
		db.prepare("DELETE FROM app_state WHERE key IN ('restart_prune_at', 'restart_prune_try_at')"),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_labels'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM forms'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts'),
		db.prepare("UPDATE users SET email = 'admin@ourco.example', email_verified_at = datetime('now') WHERE id = 1")
	]);
});

const one = async <T>(q: string, ...binds: unknown[]) => (await db.prepare(q).bind(...binds).first<T>())!;
const LIFECYCLE = ['Engaged', 'Stale', 'Disengaged'];

/** A draft from the template, finished and switched on. */
async function fromTemplate(key: string, settings: Record<string, unknown> = {}): Promise<number> {
	const r = await createDraftFromTemplate(db, key, settings, actor, { defaultFrom: FROM, userId: 1 });
	if (!r.ok) throw new Error(r.error);
	await finishAndActivate(db, r.data.automation_id, actor);
	return r.data.automation_id;
}
let seq = 0;
const contact = async (addedVia: string | null = null) =>
	(await one<{ id: number }>('INSERT INTO contacts (email, subscribed, added_via, created_at) VALUES (?, 1, ?, ?) RETURNING id', `life${++seq}@example.test`, addedVia, sql(-5))).id;
/** A sent email to the contact, so opens and clicks have something to attach to. */
async function sentEmail(cid: number) {
	const email = (await one<{ email: string }>('SELECT email FROM contacts WHERE id = ?', cid)).email;
	const camp = (
		await one<{ id: number }>(
			"INSERT INTO campaigns (subject, body_md, body_html, from_email, status) VALUES ('News', 'x', '<a href=\"https://example.test/a\">A</a> <a href=\"https://example.test/b\">B</a>', ?, 'sent') RETURNING id",
			FROM
		)
	).id;
	await db
		.prepare("INSERT INTO recipients (campaign_id, contact_id, email, message_id, status, provider, sent_at) VALUES (?, ?, ?, ?, 'accepted', 'postmark', ?)")
		.bind(camp, cid, email, `msg-${camp}-${cid}`, sql(-60))
		.run();
}
const allTags = async (cid: number) =>
	(
		await db
			.prepare(`SELECT l.name FROM list_members lm JOIN lists l ON l.id = lm.list_id WHERE lm.contact_id = ? AND l.kind = 'tag' ORDER BY l.name`)
			.bind(cid)
			.all<{ name: string }>()
	).results.map((r) => r.name);
const tagsOf = async (cid: number, names = LIFECYCLE) => (await allTags(cid)).filter((n) => names.includes(n));
const passes = async (aid: number, cid: number) =>
	(await db.prepare('SELECT id, status, completed_reason FROM automation_enrollments WHERE automation_id = ? AND contact_id = ? ORDER BY id').bind(aid, cid).all<{ id: number; status: string; completed_reason: string | null }>())
		.results;
const count = async (aid: number, cid: number) => (await passes(aid, cid)).length;
/** Emails the automation sent this contact: one row per step send. */
const stepSends = async (cid: number) =>
	(
		await db
			.prepare(`SELECT c.automation_step_id AS step, COUNT(*) AS n FROM recipients r JOIN campaigns c ON c.id = r.campaign_id WHERE r.contact_id = ? AND c.automation_step_id IS NOT NULL GROUP BY c.automation_step_id`)
			.bind(cid)
			.all<{ step: number; n: number }>()
	).results;
/** A real open at `minutes`, then the engine. */
async function open(cid: number, minutes: number) {
	expect(await simulateEvent(db, cid, { type: 'opened' }, ctx(minutes))).toMatchObject({ ok: true });
}

describe('engagement lifecycle', () => {
	it('entry gives Engaged; N quiet days give Stale; M more give Disengaged; exactly one tag after every single engine run', async () => {
		const aid = await fromTemplate('engagement-lifecycle');
		const cid = await contact();
		await sentEmail(cid);
		await open(cid, 0);
		// Run the engine one heartbeat at a time over the whole life of the pass, checking after
		// every run: never two of the three tags, never none once it started.
		const checks = [0, 1, 2, 3, 30 * DAY - 10, 30 * DAY + 1, 30 * DAY + 2, 30 * DAY + 3, 90 * DAY - 10, 90 * DAY + 1, 90 * DAY + 2, 90 * DAY + 3, 90 * DAY + 4, 90 * DAY + 5, 90 * DAY + 6];
		const seen: string[] = [];
		for (const m of checks) {
			await tick(db, cfg, { now: at(m) });
			const tags = await tagsOf(cid);
			expect(tags.length, `after the run at minute ${m}: ${tags.join(', ')}`).toBe(1);
			if (seen.at(-1) !== tags[0]) seen.push(tags[0]);
		}
		expect(seen).toEqual(['Engaged', 'Stale', 'Disengaged']);
		// The loop's own tag changes started nothing here: one pass, run to the end.
		expect((await passes(aid, cid)).map((p) => p.status)).toEqual(['completed']);
	});

	it('custom tag names and lengths are used', async () => {
		await fromTemplate('engagement-lifecycle', { engaged_tag: 'Active', stale_tag: 'Cooling', disengaged_tag: 'Gone quiet', stale_days: 5, disengaged_days: 7 });
		const cid = await contact();
		await sentEmail(cid);
		await open(cid, 0);
		await settle(0);
		const names = ['Active', 'Cooling', 'Gone quiet', ...LIFECYCLE];
		expect(await tagsOf(cid, names)).toEqual(['Active']);
		await settle(5 * DAY + 5);
		expect(await tagsOf(cid, names)).toEqual(['Cooling']);
		await settle(12 * DAY + 10);
		expect(await tagsOf(cid, names)).toEqual(['Gone quiet']);
	});

	it('a contact who is added starts it; with “everyone except imports”, an import does not', async () => {
		const aid = await fromTemplate('engagement-lifecycle');
		const imported = await contact('import');
		const manual = await contact('manual');
		await runPolledContactTriggers(db, at(0));
		await settle(1);
		expect(await tagsOf(imported)).toEqual(['Engaged']);
		expect(await tagsOf(manual)).toEqual(['Engaged']);
		// The same with the choice: only the manual one starts.
		await db.prepare("UPDATE automations SET status = 'paused' WHERE id = ?").bind(aid).run();
		await fromTemplate('engagement-lifecycle', { new_contacts: 'no_imports', engaged_tag: 'Fresh' });
		const imported2 = await contact('import');
		const manual2 = await contact('manual');
		await runPolledContactTriggers(db, at(2));
		await settle(3);
		expect(await tagsOf(imported2, ['Fresh'])).toEqual([]);
		expect(await tagsOf(manual2, ['Fresh'])).toEqual(['Fresh']);
	});

	it('a form submission starts it only when the form’s “Enrol in automations” switch is on', async () => {
		await fromTemplate('engagement-lifecycle');
		const formId = await createForm(db, 'Contact us', null);
		const spec = emptyForm('Contact us');
		spec.settings.enroll = false;
		await db.prepare("UPDATE forms SET spec = ?, status = 'published' WHERE id = ?").bind(JSON.stringify(spec), formId).run();
		const cid = await contact();
		expect(await simulateEvent(db, cid, { type: 'submitted_form', form_id: formId }, ctx(0))).toMatchObject({ ok: true });
		await settle(0);
		expect(await tagsOf(cid)).toEqual([]);
		spec.settings.enroll = true;
		await db.prepare('UPDATE forms SET spec = ? WHERE id = ?').bind(JSON.stringify(spec), formId).run();
		expect(await simulateEvent(db, cid, { type: 'submitted_form', form_id: formId }, ctx(5))).toMatchObject({ ok: true });
		await settle(5);
		expect(await tagsOf(cid)).toEqual(['Engaged']);
	});

	it('a site visit starts it', async () => {
		await fromTemplate('engagement-lifecycle');
		await db.prepare("INSERT INTO tracking_sites (name, domain, origins, site_key, enabled) VALUES ('Site', 'site.example', '[]', 'dsv_site812', 1)").run();
		const cid = await contact();
		expect(await simulateEvent(db, cid, { type: 'visited', path: '/pricing' }, ctx(0))).toMatchObject({ ok: true });
		await processSettledClicks(db, at(10));
		await settle(10);
		expect(await tagsOf(cid)).toEqual(['Engaged']);
	});

	it('entry applies Engaged once even when the contact has it, and starts no tag trigger then', async () => {
		await fromTemplate('engagement-lifecycle');
		const engagedId = (await one<{ id: number }>("SELECT id FROM lists WHERE kind = 'tag' AND name = 'Engaged'")).id;
		// A probe: an active automation that starts when Engaged is added.
		const probe = (await one<{ id: number }>("INSERT INTO automations (name, status, trigger_type) VALUES ('Probe', 'active', 'manual') RETURNING id")).id;
		await db.prepare("INSERT INTO automation_triggers (automation_id, position, trigger_type, trigger_list_id) VALUES (?, 0, 'list_added', ?)").bind(probe, engagedId).run();
		await db
			.prepare("INSERT INTO automation_steps (automation_id, position, type, tag_action, tag_name, subject, body_md, from_email) VALUES (?, 0, 'tag', 'add', 'probed', '', '', '')")
			.bind(probe)
			.run();

		const had = await contact();
		await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(engagedId, had).run();
		const fresh = await contact();
		for (const cid of [had, fresh]) {
			await sentEmail(cid);
			await open(cid, 0);
		}
		await settle(0);
		expect(await tagsOf(had)).toEqual(['Engaged']);
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM list_members WHERE list_id = ? AND contact_id = ?', engagedId, had)).n).toBe(1);
		const probePasses = async (cid: number) => (await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ? AND contact_id = ?', probe, cid)).n;
		expect(await probePasses(had)).toBe(0); // no real change: nothing started
		expect(await probePasses(fresh)).toBe(1); // a real add starts it once
	});

	it('any counted activity returns the contact to Engaged and restarts the clock from then, also after the flow ended (a reply, then a click)', async () => {
		const aid = await fromTemplate('engagement-lifecycle');
		const cid = await contact();
		await sentEmail(cid);
		await open(cid, 0);
		await settle(0);
		await settle(30 * DAY + 5);
		expect(await tagsOf(cid)).toEqual(['Stale']);

		// A reply on day 40: back to Engaged, and Stale comes 30 days after the reply, not before.
		expect(await simulateEvent(db, cid, { type: 'replied' }, ctx(40 * DAY))).toMatchObject({ ok: true });
		await settle(40 * DAY);
		expect(await tagsOf(cid)).toEqual(['Engaged']);
		await settle(70 * DAY - 10);
		expect(await tagsOf(cid)).toEqual(['Engaged']);
		await settle(70 * DAY + 5);
		expect(await tagsOf(cid)).toEqual(['Stale']);
		await settle(130 * DAY + 10);
		expect(await tagsOf(cid)).toEqual(['Disengaged']);
		expect((await passes(aid, cid)).at(-1)!.status).toBe('completed');

		// After the flow ended: a reply (stamped with the fixed clock) starts it again.
		expect(await simulateEvent(db, cid, { type: 'replied' }, ctx(140 * DAY))).toMatchObject({ ok: true });
		const reply = await one<{ received_at: string }>('SELECT received_at FROM replies WHERE contact_id = ? ORDER BY id DESC LIMIT 1', cid);
		expect(reply.received_at).toBe(sql(140 * DAY));
		await settle(140 * DAY);
		expect(await tagsOf(cid)).toEqual(['Engaged']);
		expect((await passes(aid, cid)).at(-1)!.status).toBe('active');

		// And a real click later still restarts it.
		await settle(180 * DAY);
		expect(await tagsOf(cid)).toEqual(['Stale']);
		expect(await simulateEvent(db, cid, { type: 'clicked' }, ctx(185 * DAY))).toMatchObject({ ok: true });
		await processSettledClicks(db, at(185 * DAY + 5));
		await settle(185 * DAY + 5);
		expect(await tagsOf(cid)).toEqual(['Engaged']);
		const all = await passes(aid, cid);
		expect(all.map((p) => p.completed_reason)).toContain('restarted');
		expect(all.at(-1)!.status).toBe('active');
	});

	it('repeat activity inside the 24 hour window is ignored; after it, it restarts', async () => {
		const aid = await fromTemplate('engagement-lifecycle');
		expect((await one<{ w: number }>('SELECT restart_window_seconds AS w FROM automations WHERE id = ?', aid)).w).toBe(24 * 3600);
		const cid = await contact();
		await sentEmail(cid);
		await open(cid, 0);
		await settle(0);
		await open(cid, 23 * HOUR);
		await settle(23 * HOUR);
		expect(await count(aid, cid)).toBe(1);
		await open(cid, 25 * HOUR);
		await settle(25 * HOUR);
		expect(await count(aid, cid)).toBe(2);
		expect((await passes(aid, cid))[0].completed_reason).toBe('restarted');
	});

	it('an automatic open and a security scanner click change nothing', async () => {
		const aid = await fromTemplate('engagement-lifecycle');
		const cid = await contact();
		await sentEmail(cid);
		await open(cid, 0);
		await settle(0);
		await settle(30 * DAY + 5);
		expect(await tagsOf(cid)).toEqual(['Stale']);
		const before = (await passes(aid, cid)).length;
		await simulateEvent(db, cid, { type: 'opened_proxy' }, ctx(35 * DAY));
		await simulateEvent(db, cid, { type: 'clicked_scanner' }, ctx(35 * DAY + 1));
		await processSettledClicks(db, at(35 * DAY + 10));
		await settle(35 * DAY + 10);
		expect(await tagsOf(cid)).toEqual(['Stale']);
		expect((await passes(aid, cid)).length).toBe(before);
	});

	it('changing N with contacts waiting: keep leaves their wait, apply uses the new length', async () => {
		const aid = await fromTemplate('engagement-lifecycle');
		const wait = (await one<{ id: number }>("SELECT id FROM automation_steps WHERE automation_id = ? AND type = 'wait' ORDER BY id LIMIT 1", aid)).id;
		const first = await contact();
		const second = await contact();
		for (const cid of [first, second]) {
			await sentEmail(cid);
			await open(cid, 0);
		}
		await settle(0);
		expect(await updateStep(db, aid, { step_id: wait, fields: { wait: { mode: 'delay', seconds: 10 * 86400 } }, waiting: 'keep', now: at(DAY) }, actor)).toMatchObject({ ok: true });
		await settle(11 * DAY);
		expect(await tagsOf(first)).toEqual(['Engaged']);
		expect(await tagsOf(second)).toEqual(['Engaged']);
		expect(await updateStep(db, aid, { step_id: wait, fields: { wait: { mode: 'delay', seconds: 5 * 86400 } }, waiting: 'apply', now: at(12 * DAY) }, actor)).toMatchObject({ ok: true });
		await settle(12 * DAY + 1);
		expect(await tagsOf(first)).toEqual(['Stale']);
		expect(await tagsOf(second)).toEqual(['Stale']);
		const late = await contact();
		await sentEmail(late);
		await open(late, 13 * DAY);
		await settle(13 * DAY);
		await settle(17 * DAY);
		expect(await tagsOf(late)).toEqual(['Engaged']);
		await settle(18 * DAY + 5);
		expect(await tagsOf(late)).toEqual(['Stale']);
	});

	it('unsubscribing, archiving or deleting a contact mid-wait ends the pass cleanly', async () => {
		const aid = await fromTemplate('engagement-lifecycle');
		const unsub = await contact();
		const archived = await contact();
		const gone = await contact();
		for (const cid of [unsub, archived, gone]) {
			await sentEmail(cid);
			await open(cid, 0);
		}
		await settle(0);
		await db.prepare('UPDATE contacts SET subscribed = 0 WHERE id = ?').bind(unsub).run();
		await db.prepare('UPDATE contacts SET archived_at = ? WHERE id = ?').bind(sql(DAY), archived).run();
		await deleteContactsByIds(db, [gone]);
		await settle(30 * DAY + 5);
		for (const cid of [unsub, archived]) {
			expect(await tagsOf(cid)).toEqual(['Engaged']);
			expect((await passes(aid, cid)).map((p) => p.status)).toEqual(['cancelled']);
		}
		expect(await passes(aid, gone)).toEqual([]);
	});

	it('with List clean-up active, unsubscribing removes the lifecycle tags and adds “email stopped”; subscribing again removes that', async () => {
		const life = await fromTemplate('engagement-lifecycle');
		await fromTemplate('list-cleanup');
		const cid = await contact();
		await sentEmail(cid);
		await open(cid, 0);
		await settle(0);
		expect(await tagsOf(cid)).toEqual(['Engaged']);
		expect(await simulateEvent(db, cid, { type: 'unsubscribed' }, ctx(DAY))).toMatchObject({ ok: true });
		await settle(DAY);
		expect(await allTags(cid)).toEqual(['email stopped']);
		expect((await passes(life, cid)).at(-1)!.status).not.toBe('active');
		await db.prepare('UPDATE contacts SET subscribed = 1 WHERE id = ?').bind(cid).run();
		await subscriptionChanged(db, [cid], 'resubscribed', { now: at(2 * DAY) });
		await settle(2 * DAY);
		expect(await allTags(cid)).toEqual([]);
	});

	it('the prune deletes old restarted passes but keeps the 5 newest, active, failed and goal-exit passes, and the restart totals stay right', async () => {
		const aid = await fromTemplate('engagement-lifecycle');
		const cid = await contact();
		const other = await contact();
		const ins = (a: number) => async (c: number, status: string, reason: string | null, endedDaysAgo: number | null) => {
			const id = (
				await one<{ id: number }>(
					'INSERT INTO automation_enrollments (automation_id, contact_id, status, completed_reason, enrolled_at, ended_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
					a,
					c,
					status,
					reason,
					sql(-(endedDaysAgo ?? 0) * DAY - 60),
					endedDaysAgo === null ? null : sql(-endedDaysAgo * DAY)
				)
			).id;
			if (reason === 'restarted') {
				await db
					.prepare("INSERT INTO automation_enrollment_events (enrollment_id, automation_id, contact_id, kind, detail, at) VALUES (?, ?, ?, 'cancelled', 'restarted', ?)")
					.bind(id, a, c, sql(-(endedDaysAgo ?? 0) * DAY))
					.run();
			}
			return id;
		};
		const add = ins(aid);
		// 12 old restarted passes (40 to 51 days ago); a failed one and a goal exit, older still; one active.
		for (let i = 0; i < 12; i++) await add(cid, 'cancelled', 'restarted', 40 + i);
		const failed = await add(cid, 'failed', null, 70);
		const goal = await add(cid, 'completed', 'goal:reply', 80);
		const active = await add(cid, 'active', null, null);
		// Another contact: 3 old restarted passes only (all within its 5 newest: kept).
		for (let i = 0; i < 3; i++) await add(other, 'cancelled', 'restarted', 60 + i);
		// A recent restarted pass is never pruned.
		await add(cid, 'cancelled', 'restarted', 2);
		// An automation that is not in restart mode: its old passes ended by the contact page's
		// Restart are left alone.
		const plain = (await one<{ id: number }>("INSERT INTO automations (name, status, trigger_type, reentry) VALUES ('Plain', 'active', 'manual', 'multiple') RETURNING id")).id;
		for (let i = 0; i < 8; i++) await ins(plain)(cid, 'cancelled', 'restarted', 40 + i);

		const before = await enrollmentCounts(db, aid);
		const funnelBefore = await funnelStats(db, aid);
		expect(before.restarted).toBe(16);
		const r = await pruneRestartedPasses(db, at(0), { force: true });
		// cid's ended passes, newest first: the recent one, 40 … 51 days, the failed one, the goal exit.
		// Kept: the 5 newest (recent + 40..43), so 8 restarted ones (44..51) go.
		expect(r).toEqual({ ran: true, deleted: 8 });
		const after = await enrollmentCounts(db, aid);
		expect(after.restarted).toBe(before.restarted);
		expect((await funnelStats(db, aid)).restarts).toBe(funnelBefore.restarts);
		expect((await one<{ n: number }>("SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ? AND contact_id = ? AND completed_reason = 'restarted'", aid, cid)).n).toBe(5);
		for (const [id, status] of [
			[failed, 'failed'],
			[goal, 'completed'],
			[active, 'active']
		] as const)
			expect(await one<{ status: string }>('SELECT status FROM automation_enrollments WHERE id = ?', id)).toMatchObject({ status });
		expect(await count(aid, other)).toBe(3);
		expect(await count(plain, cid)).toBe(8);
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_enrollment_events e WHERE NOT EXISTS (SELECT 1 FROM automation_enrollments x WHERE x.id = e.enrollment_id)')).n).toBe(0);
		// A second forced run finds nothing more.
		expect((await pruneRestartedPasses(db, at(0), { force: true })).deleted).toBe(0);
	});

	it('the prune runs at most once a day, only when an automation is in restart mode, and finds its candidates through the partial index', async () => {
		expect(await pruneRestartedPasses(db, at(0))).toEqual({ ran: true, deleted: 0 }); // no restart automation: stamps, reads nothing else
		expect(await pruneRestartedPasses(db, at(60))).toEqual({ ran: false, deleted: 0 });
		expect((await pruneRestartedPasses(db, at(DAY + 1))).ran).toBe(true);
		const plan = (await db.prepare(`EXPLAIN QUERY PLAN ${RESTART_CANDIDATES_SQL}`).bind(sql(0)).all<{ detail: string }>()).results.map((r) => r.detail);
		const line = plan.find((d) => d.includes('ix_enrollments_restarted'));
		expect(line).toMatch(/^SEARCH e USING (COVERING )?INDEX ix_enrollments_restarted/);
		await db.prepare("DELETE FROM app_state WHERE key IN ('restart_prune_at', 'restart_prune_try_at')").run();
	});

	it('a prune run that fails writes no daily stamp: it is retried at a later tick, at most every 10 minutes', async () => {
		await fromTemplate('engagement-lifecycle');
		const stamp = async () => (await db.prepare("SELECT value FROM app_state WHERE key = 'restart_prune_at'").first<{ value: string }>())?.value ?? null;
		await db.prepare('DROP INDEX ix_enrollments_restarted').run(); // the candidate query now fails
		try {
			await expect(pruneRestartedPasses(db, at(0))).rejects.toThrow();
			expect(await stamp()).toBeNull();
			expect(await pruneRestartedPasses(db, at(5))).toEqual({ ran: false, deleted: 0 }); // inside 10 minutes
			await expect(pruneRestartedPasses(db, at(11))).rejects.toThrow(); // retried
		} finally {
			await db.prepare("CREATE INDEX ix_enrollments_restarted ON automation_enrollments (automation_id, contact_id, ended_at) WHERE completed_reason = 'restarted'").run();
		}
		expect(await pruneRestartedPasses(db, at(22))).toEqual({ ran: true, deleted: 0 });
		expect(await stamp()).toBe(at(22).toISOString());
		expect((await pruneRestartedPasses(db, at(40))).ran).toBe(false);
	});

	it('activating a restart automation asks first when its restart window is at least as long as its shortest wait', async () => {
		const life = await fromTemplate('engagement-lifecycle');
		expect(await restartWindowWarning(db, life)).toBeNull();
		const short = await fromTemplate('engagement-lifecycle', { stale_days: 2, restart_hours: 47, engaged_tag: 'E2', stale_tag: 'S2', disengaged_tag: 'D2' });
		const wait = (await one<{ id: number }>("SELECT id FROM automation_steps WHERE automation_id = ? AND type = 'wait' ORDER BY id LIMIT 1", short)).id;
		await db.prepare('UPDATE automation_steps SET wait_config = ? WHERE id = ?').bind(JSON.stringify({ mode: 'delay', seconds: 40 * 3600 }), wait).run();
		expect(await restartWindowWarning(db, short)).toBe(
			'its restart window (47 hours) is at least as long as its shortest wait (40 hours): a contact who comes back during that time would be missed'
		);
		expect(await activationProblems(db, short)).toEqual([]); // a question, never a refusal
	});

	it('the resend limit survives the prune: the send time comes over from the timeline before it goes', async () => {
		const aid = (await one<{ id: number }>("INSERT INTO automations (name, status, trigger_type, reentry, restart_window_seconds, resend_guard_days) VALUES ('Resend', 'active', 'manual', 'restart', 3600, 60) RETURNING id")).id;
		const step = (await one<{ id: number }>("INSERT INTO automation_steps (automation_id, position, type, subject, body_md, from_email) VALUES (?, 0, 'email', 'Hello again', 'Hi {{first_name}},\n\nA note.', ?) RETURNING id", aid, FROM)).id;
		const camp = (await one<{ id: number }>("INSERT INTO campaigns (subject, body_md, body_html, from_email, status, automation_id, automation_step_id) VALUES ('Hello again', 'x', 'x', ?, 'sent', ?, ?) RETURNING id", FROM, aid, step)).id;
		const cid = await contact();
		const email = (await one<{ email: string }>('SELECT email FROM contacts WHERE id = ?', cid)).email;
		const pass = async (endedDaysAgo: number) =>
			(await one<{ id: number }>("INSERT INTO automation_enrollments (automation_id, contact_id, status, completed_reason, enrolled_at, ended_at) VALUES (?, ?, 'cancelled', 'restarted', ?, ?) RETURNING id", aid, cid, sql(-endedDaysAgo * DAY - 60), sql(-endedDaysAgo * DAY))).id;
		// The oldest pass sent the email 40 days ago; its recipient row has no sent_at (from before it existed).
		const old = await pass(40);
		await db.prepare("INSERT INTO recipients (campaign_id, contact_id, email, message_id, status, provider, enrollment_id) VALUES (?, ?, ?, 'old-send', 'accepted', 'postmark', ?)").bind(camp, cid, email, old).run();
		await db.prepare("INSERT INTO automation_enrollment_events (enrollment_id, automation_id, contact_id, step_id, kind, detail, at) VALUES (?, ?, ?, ?, 'sent', 'Hello again', ?)").bind(old, aid, cid, step, sql(-40 * DAY)).run();
		for (let i = 1; i <= 5; i++) await pass(i);
		expect((await pruneRestartedPasses(db, at(0), { force: true })).deleted).toBe(1);
		expect((await one<{ sent_at: string }>("SELECT sent_at FROM recipients WHERE message_id = 'old-send'")).sent_at).toBe(sql(-40 * DAY));
		// A new pass reaches the email: inside the 60 day limit, it is skipped, nothing is sent.
		await db.prepare("INSERT INTO automation_enrollments (automation_id, contact_id, current_step_id, status, next_run_at) VALUES (?, ?, ?, 'active', ?)").bind(aid, cid, step, sql(0)).run();
		await settle(0);
		expect(spies.sendBatch).not.toHaveBeenCalled();
		expect((await one<{ n: number }>("SELECT COUNT(*) AS n FROM automation_enrollment_events WHERE contact_id = ? AND kind = 'skipped'", cid)).n).toBe(1);
	});
});

describe('win-back and re-engage beside the lifecycle', () => {
	it('each starts once per real change of its tag, and again after the contact comes back and lapses again', async () => {
		await fromTemplate('engagement-lifecycle');
		const reengage = await fromTemplate('re-engage-stale');
		const winback = await fromTemplate('win-back');
		const cid = await contact();
		await sentEmail(cid);
		await open(cid, 0);
		await settle(0);
		expect([await count(reengage, cid), await count(winback, cid)]).toEqual([0, 0]);
		await settle(30 * DAY + 5);
		expect([await count(reengage, cid), await count(winback, cid)]).toEqual([1, 0]);
		await settle(90 * DAY + 10);
		expect([await count(reengage, cid), await count(winback, cid)]).toEqual([1, 1]);
		// More engine runs change no tag, so nothing starts again.
		await settle(95 * DAY);
		expect([await count(reengage, cid), await count(winback, cid)]).toEqual([1, 1]);
		// They come back (a reply): Engaged, the win-back pass sees the activity and ends.
		expect(await simulateEvent(db, cid, { type: 'replied' }, ctx(96 * DAY))).toMatchObject({ ok: true });
		await settle(96 * DAY);
		expect(await tagsOf(cid)).toEqual(['Engaged']);
		await settle(97 * DAY);
		expect((await passes(winback, cid)).at(-1)!.status).toBe('completed');
		// They lapse again: one more start of each.
		await settle(126 * DAY + 5);
		expect(await tagsOf(cid)).toEqual(['Stale']);
		await settle(186 * DAY + 10);
		expect(await tagsOf(cid)).toEqual(['Disengaged']);
		expect([await count(reengage, cid), await count(winback, cid)]).toEqual([2, 2]);
	});

	it('200 opens in one minute make one restart, and no email goes out twice', async () => {
		const life = await fromTemplate('engagement-lifecycle');
		const reengage = await fromTemplate('re-engage-stale');
		await fromTemplate('win-back');
		const cid = await contact();
		await sentEmail(cid);
		await open(cid, 0);
		await settle(0);
		await settle(30 * DAY + 5); // Stale: Re-engage sends its first email
		expect(await count(reengage, cid)).toBe(1);
		const passesBefore = await count(life, cid);
		for (let i = 0; i < 200; i++) {
			await simulateEvent(db, cid, { type: 'opened' }, { ...ctx(32 * DAY), now: new Date(at(32 * DAY).getTime() + i * 250) });
		}
		await settle(32 * DAY + 1);
		await settle(40 * DAY);
		const all = await passes(life, cid);
		expect(all.length).toBe(passesBefore + 1);
		expect(all.filter((p) => p.completed_reason === 'restarted')).toHaveLength(1);
		expect(await tagsOf(cid)).toEqual(['Engaged']);
		expect(await count(reengage, cid)).toBe(1);
		// Every email step sent at most once; the re-engage question was never needed.
		const sends = await stepSends(cid);
		expect(sends.length).toBe(1);
		expect(sends.every((s) => s.n === 1)).toBe(true);
	});

	it('a proxy open and a scanner click start nothing in the companions either', async () => {
		await fromTemplate('engagement-lifecycle');
		const reengage = await fromTemplate('re-engage-stale');
		const cid = await contact();
		await sentEmail(cid);
		await open(cid, 0);
		await settle(0);
		await settle(30 * DAY + 5);
		await simulateEvent(db, cid, { type: 'opened_proxy' }, ctx(31 * DAY));
		await simulateEvent(db, cid, { type: 'clicked_scanner' }, ctx(31 * DAY + 1));
		await processSettledClicks(db, at(31 * DAY + 10));
		await settle(36 * DAY);
		// The re-engage wait saw nothing real: it took "Did nothing" and sent its question.
		expect(await tagsOf(cid)).toEqual(['Stale']);
		const lanes = await db
			.prepare("SELECT h.label FROM automation_branch_hits h JOIN automation_enrollments e ON e.id = h.enrollment_id WHERE e.automation_id = ? AND e.contact_id = ?")
			.bind(reengage, cid)
			.all<{ label: string }>();
		expect(lanes.results.map((r) => r.label)).toEqual(['no']);
	});
});
