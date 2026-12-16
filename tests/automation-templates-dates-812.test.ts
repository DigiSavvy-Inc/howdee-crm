import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';

// #812: the two date-based templates, Call booked (5) and Event or webinar (11), through the real
// engine with one fixed clock: a reminder whose time has already passed (or whose date is missing)
// is never sent; a missing date waits a day, then tells the team and ends without emailing the
// contact; a second booking starts the flow again. Also the date field wait's "Too late" lane on
// its own (canvas spec, Simulate, Performance labels, timeline).
const spies = vi.hoisted(() => ({ sendBatch: vi.fn() }));
vi.mock('../src/lib/server/postmark', async (orig) => ({ ...(await orig<object>()), sendBatch: spies.sendBatch }));

import { tick, autoEnroll } from '../src/lib/server/automations';
import { createFromSpec, readSpec, type Actor } from '../src/lib/server/automation-write';
import { createDraftFromTemplate } from '../src/lib/server/automation-templates';
import { simulateContact } from '../src/lib/server/automation-simulate';
import { passesWithTimeline } from '../src/lib/server/pass-timeline-api';
import { FIELD_DATE_LANE_LABELS, stepHasLanes, waitHasLanes, waitLaneLabels, waitText } from '../src/lib/automation-flow';
import { finishAndActivate } from './template-helpers';

const db = (env as any).DB as D1Database;
const cfg = { token: 'x', secret: 's', baseUrl: 'https://app.test', stream: 'broadcast', envFrom: 'alan@ourco.example' };
const actor: Actor = { kind: 'system' };
const FROM = 'alan@ourco.example';

// 2030-06-03 is a Monday; the workspace timezone is set to UTC.
const NOW = Date.parse('2030-06-03T10:00:00Z');
const MIN = 60_000;
const HOUR = 60;
const DAY = 1440;
const at = (minutes: number) => new Date(NOW + minutes * MIN);
const dayStr = (days: number) => new Date(NOW + days * 86400_000).toISOString().slice(0, 10);

beforeEach(async () => {
	vi.clearAllMocks();
	spies.sendBatch.mockImplementation(async (_t: string, msgs: { To: string }[]) => msgs.map((m, i) => ({ ErrorCode: 0, Message: 'OK', MessageID: `pm-${i}-${m.To}`, To: m.To })));
	await db.batch([
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM automation_step_runs'),
		db.prepare('DELETE FROM automation_action_calls'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_ignored_starts'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_labels'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contact_engagement'),
		db.prepare('DELETE FROM contacts'),
		db.prepare("DELETE FROM custom_fields WHERE key IN ('call_date', 'event_date')"),
		db.prepare("INSERT INTO app_state (key, value) VALUES ('timezone', 'UTC') ON CONFLICT(key) DO UPDATE SET value = 'UTC'"),
		db.prepare("UPDATE users SET email = 'admin@ourco.example', email_verified_at = datetime('now') WHERE id = 1")
	]);
});
afterEach(async () => {
	await db.prepare("DELETE FROM app_state WHERE key = 'timezone'").run();
});

const one = async <T>(q: string, ...binds: unknown[]) => (await db.prepare(q).bind(...binds).first<T>())!;
let seq = 0;
async function contact(date?: string, field = 'call_date'): Promise<number> {
	const meta = date ? JSON.stringify({ [field]: date }) : '{}';
	return (await one<{ id: number }>('INSERT INTO contacts (email, subscribed, meta) VALUES (?, 1, ?) RETURNING id', `date${++seq}@example.test`, meta)).id;
}
async function make(key: string, settings: Record<string, unknown> = {}): Promise<number> {
	const r = await createDraftFromTemplate(db, key, settings, actor, { defaultFrom: FROM, userId: 1 });
	if (!r.ok) throw new Error(r.error);
	await finishAndActivate(db, r.data.automation_id, actor);
	return r.data.automation_id;
}
/** Add the tag the way a booking tool would (a real add that starts tag-triggered automations). */
async function tag(cid: number, name: string) {
	const list = await one<{ id: number }>("SELECT id FROM lists WHERE kind = 'tag' AND name = ?", name);
	const res = await db.prepare('INSERT OR IGNORE INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(list.id, cid).run();
	if (res.meta?.changes) await autoEnroll(db, list.id, [cid], { added: [cid] });
}
/** Subjects the contact was sent, in order. */
const subjects = async (cid: number) =>
	(await db.prepare('SELECT c.subject FROM recipients r JOIN campaigns c ON c.id = r.campaign_id WHERE r.contact_id = ? ORDER BY r.id').bind(cid).all<{ subject: string }>()).results.map(
		(r) => r.subject
	);
/** Engine runs: `n` runs, one minute apart, from `minutes`. */
async function run(minutes: number, n = 6) {
	for (let i = 0; i < n; i++) await tick(db, cfg, { now: at(minutes + i) });
}
const notifies = () => spies.sendBatch.mock.calls.flatMap((c) => c[1] as { To: string; Subject: string }[]).filter((m) => m.To === 'admin@ourco.example');
const status = async (aid: number, cid: number) => (await one<{ status: string }>('SELECT status FROM automation_enrollments WHERE automation_id = ? AND contact_id = ? ORDER BY id DESC LIMIT 1', aid, cid)).status;

describe('the date field wait’s “Too late” lane', () => {
	it('has lanes only with if_passed “lane”, with their own names', () => {
		expect(waitHasLanes({ mode: 'field_date', if_passed: 'lane' })).toBe(true);
		expect(waitHasLanes({ mode: 'field_date', if_passed: 'continue' })).toBe(false);
		expect(stepHasLanes({ type: 'wait', wait_config: JSON.stringify({ mode: 'field_date', field: 'x', relation: 'on', time: '09:00', if_passed: 'lane' }) })).toBe(true);
		expect(waitLaneLabels({ mode: 'field_date', if_passed: 'lane' })).toEqual(FIELD_DATE_LANE_LABELS);
		expect(FIELD_DATE_LANE_LABELS).toEqual({ yes: 'On time', no: 'Too late' });
		expect(waitText({ mode: 'field_date', field: 'x', relation: 'on', if_passed: 'lane' }, { fieldLabel: 'Call date' })).toBe('Wait until Call date · too late if passed or missing');
	});
});

describe('Call booked (5)', () => {
	it('a call the day after tomorrow: confirmation, both reminders on time, then the thank-you; the tags come off', async () => {
		const aid = await make('call-booked');
		const cid = await contact(dayStr(2));
		await tag(cid, 'Call booked');
		await run(0);
		expect(await subjects(cid)).toEqual(['Your call is booked']);
		await run(DAY - HOUR); // the day before at 09:00
		expect(await subjects(cid)).toEqual(['Your call is booked', 'Tomorrow: our call']);
		await run(2 * DAY - 2 * HOUR); // the day of at 08:00
		expect(await subjects(cid)).toEqual(['Your call is booked', 'Tomorrow: our call', 'Today: our call']);
		await run(3 * DAY);
		expect(await subjects(cid)).toEqual(['Your call is booked', 'Tomorrow: our call', 'Today: our call', 'Thanks for your time']);
		expect(await status(aid, cid)).toBe('completed');
		expect((await one<{ n: number }>("SELECT COUNT(*) AS n FROM list_members lm JOIN lists l ON l.id = lm.list_id WHERE lm.contact_id = ? AND l.name IN ('Call booked', 'No-show')", cid)).n).toBe(0);
		// The lanes taken are recorded with their names on the timeline.
		const lanes = JSON.stringify(await passesWithTimeline(db, cid, null));
		expect(lanes).toContain('On time');
	});

	it('a call tomorrow: the day-before reminder is already too late and is skipped, the morning one goes', async () => {
		await make('call-booked');
		const cid = await contact(dayStr(1));
		await tag(cid, 'Call booked');
		await run(0);
		await run(DAY - 2 * HOUR);
		expect(await subjects(cid)).toEqual(['Your call is booked', 'Today: our call']);
	});

	it('a call date already passed, or unreadable, when they enter: nothing to the contact; the team is told why; the tag comes off', async () => {
		const aid = await make('call-booked');
		const past = await contact(dayStr(-3));
		const junk = await contact('next tuesday');
		for (const cid of [past, junk]) await tag(cid, 'Call booked');
		await run(0, 10);
		for (const cid of [past, junk]) {
			expect(await subjects(cid)).toEqual([]);
			expect(await status(aid, cid)).toBe('completed');
			// A normal ending, not "Exited by goal" (the tag removal is the path's last step).
			expect((await one<{ r: string | null }>('SELECT completed_reason AS r FROM automation_enrollments WHERE automation_id = ? AND contact_id = ?', aid, cid)).r).toBeNull();
			expect((await one<{ n: number }>("SELECT COUNT(*) AS n FROM list_members lm JOIN lists l ON l.id = lm.list_id WHERE lm.contact_id = ? AND l.name = 'Call booked'", cid)).n).toBe(0);
		}
		expect(notifies().map((m) => m.Subject.replace(/: .*$/, ''))).toEqual(['Call booked with a past or unreadable date', 'Call booked with a past or unreadable date']);
	});

	it('rescheduled to today while waiting for the day-before reminder: it is too late, never sent late', async () => {
		await make('call-booked');
		const cid = await contact(dayStr(5));
		await tag(cid, 'Call booked');
		await run(0);
		await db.prepare('UPDATE contacts SET meta = ? WHERE id = ?').bind(JSON.stringify({ call_date: dayStr(1) }), cid).run();
		await run(DAY); // 10:00 on the new call day: the day before 09:00 was yesterday, today's 08:00 two hours ago
		await run(DAY + 30);
		expect(await subjects(cid)).toEqual(['Your call is booked']);
		await run(2 * DAY + 5); // the day after, 10:00: the follow-up for the call that happened
		expect((await subjects(cid)).at(-1)).toBe('Thanks for your time');
	});

	it('the date cleared while waiting: no reminder and no follow-up', async () => {
		const aid = await make('call-booked');
		const cid = await contact(dayStr(5));
		await tag(cid, 'Call booked');
		await run(0);
		await db.prepare("UPDATE contacts SET meta = '{}' WHERE id = ?").bind(cid).run();
		await run(DAY, 10);
		expect(await subjects(cid)).toEqual(['Your call is booked']);
		expect(await status(aid, cid)).toBe('completed');
	});

	it('a heartbeat that runs three hours late skips the reminder whose time it missed', async () => {
		await make('call-booked');
		const cid = await contact(dayStr(2));
		await tag(cid, 'Call booked');
		await run(0);
		await run(DAY + 2 * HOUR); // 12:00, three hours after the 09:00 day-before reminder
		expect(await subjects(cid)).toEqual(['Your call is booked']);
		await run(2 * DAY - 2 * HOUR); // on time for the morning one
		expect(await subjects(cid)).toEqual(['Your call is booked', 'Today: our call']);
	});

	it('removing the Call booked tag cancels: the pass ends and nothing more is sent', async () => {
		const aid = await make('call-booked');
		const cid = await contact(dayStr(3));
		await tag(cid, 'Call booked');
		await run(0);
		await db.prepare("DELETE FROM list_members WHERE contact_id = ? AND list_id = (SELECT id FROM lists WHERE kind = 'tag' AND name = 'Call booked')").bind(cid).run();
		await run(2 * DAY - HOUR, 10);
		await run(4 * DAY, 10);
		expect(await subjects(cid)).toEqual(['Your call is booked']);
		expect(await one<{ status: string; completed_reason: string }>('SELECT status, completed_reason FROM automation_enrollments WHERE automation_id = ? AND contact_id = ?', aid, cid)).toEqual({
			status: 'completed',
			completed_reason: 'goal:no_tag'
		});
	});

	it('the same day at another time, or the same date written another way, is the same date: the follow-up goes', async () => {
		for (const [i, rewrite] of [`${dayStr(2)}T15:00`, `${dayStr(2)} 09:30:00`].entries()) {
			await make('call-booked', { booked_tag: `Call booked ${i}`, no_show_tag: `No-show ${i}` });
			const cid = await contact(dayStr(2));
			await tag(cid, `Call booked ${i}`);
			await run(0);
			await run(DAY - HOUR);
			await run(2 * DAY - 2 * HOUR);
			await db.prepare('UPDATE contacts SET meta = ? WHERE id = ?').bind(JSON.stringify({ call_date: rewrite }), cid).run();
			await run(3 * DAY, 8);
			expect((await subjects(cid)).at(-1), rewrite).toBe('Thanks for your time');
			await db.prepare("UPDATE automations SET status = 'paused'").run();
		}
	});

	it('“same date” with no previous date wait on that field is satisfied', async () => {
		await db.prepare("INSERT INTO custom_fields (key, label, type, position) VALUES ('call_date', 'Call date', 'date', 98) ON CONFLICT DO NOTHING").run();
		const made = await createFromSpec(
			db,
			{
				name: 'Same date alone',
				triggers: [],
				steps: [{ type: 'wait', wait: { mode: 'field_date', field: 'call_date', relation: 'on', time: '11:00', if_passed: 'lane', same_date: true }, yes: [{ type: 'tag', tag_add: ['went812'] }], no: [] }]
			},
			{ kind: 'system' },
			{ defaultFrom: 'alan@ourco.example' }
		);
		if (!made.ok) throw new Error(made.error);
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(made.data.automation_id).run();
		const cid = await contact(dayStr(0));
		await db
			.prepare("INSERT INTO automation_enrollments (automation_id, contact_id, current_step_id, status, next_run_at) SELECT ?, ?, id, 'active', datetime('now') FROM automation_steps WHERE automation_id = ? AND type = 'wait'")
			.bind(made.data.automation_id, cid, made.data.automation_id)
			.run();
		await run(0);
		await run(60);
		expect((await one<{ n: number }>("SELECT COUNT(*) AS n FROM list_members m JOIN lists l ON l.id = m.list_id WHERE m.contact_id = ? AND l.name = 'went812'", cid)).n).toBe(1);
	});

	it('the follow-up is not sent when the date changed after the last reminder', async () => {
		await make('call-booked');
		const cid = await contact(dayStr(2));
		await tag(cid, 'Call booked');
		await run(0);
		await run(DAY - HOUR);
		await run(2 * DAY - 2 * HOUR);
		expect(await subjects(cid)).toEqual(['Your call is booked', 'Tomorrow: our call', 'Today: our call']);
		await db.prepare('UPDATE contacts SET meta = ? WHERE id = ?').bind(JSON.stringify({ call_date: dayStr(9) }), cid).run();
		await run(2 * DAY + 4 * HOUR, 10);
		await run(10 * DAY + 5, 10);
		expect(await subjects(cid)).toEqual(['Your call is booked', 'Tomorrow: our call', 'Today: our call']);
	});

	it('no date: waits a day, tells the team, emails the contact nothing and ends; a date set in time goes on', async () => {
		const aid = await make('call-booked');
		const cid = await contact();
		const late = await contact();
		await tag(cid, 'Call booked');
		await tag(late, 'Call booked');
		await run(0);
		// The second contact gets a date within the day.
		await db.prepare('UPDATE contacts SET meta = ? WHERE id = ?').bind(JSON.stringify({ call_date: dayStr(3) }), late).run();
		await run(10 * HOUR);
		expect(await subjects(late)).toEqual(['Your call is booked']);
		await run(DAY + 10);
		expect(await subjects(cid)).toEqual([]);
		expect(await status(aid, cid)).toBe('completed');
		expect((await one<{ r: string | null }>('SELECT completed_reason AS r FROM automation_enrollments WHERE automation_id = ? AND contact_id = ?', aid, cid)).r).toBeNull();
		expect(notifies().map((m) => m.Subject)).toEqual([`Call booked without a date: ${(await one<{ email: string }>('SELECT email FROM contacts WHERE id = ?', cid)).email}`]);
		// Its tag was removed, so setting the date and tagging again starts it.
		expect((await one<{ n: number }>("SELECT COUNT(*) AS n FROM list_members lm JOIN lists l ON l.id = lm.list_id WHERE lm.contact_id = ? AND l.name = 'Call booked'", cid)).n).toBe(0);
	});

	it('a second booking after the first finished starts it again', async () => {
		const aid = await make('call-booked');
		const cid = await contact(dayStr(1));
		await tag(cid, 'Call booked');
		await run(0);
		await run(DAY - 2 * HOUR);
		await run(2 * DAY, 10);
		expect(await status(aid, cid)).toBe('completed');
		await db.prepare('UPDATE contacts SET meta = ? WHERE id = ?').bind(JSON.stringify({ call_date: dayStr(5) }), cid).run();
		await tag(cid, 'Call booked');
		await run(2 * DAY + 20);
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ? AND contact_id = ?', aid, cid)).n).toBe(2);
		expect((await subjects(cid)).filter((s) => s === 'Your call is booked')).toHaveLength(2);
	});

	it('Simulate shows the Too late lane for a passed date', async () => {
		const aid = await make('call-booked');
		const cid = await contact(dayStr(-3));
		// Tagged (not started: a preview), so the cancel goal isn't met.
		await db.prepare("INSERT INTO list_members (list_id, contact_id) SELECT id, ? FROM lists WHERE kind = 'tag' AND name = 'Call booked'").bind(cid).run();
		const sim = await simulateContact(db, aid, cid, at(0));
		const text = JSON.stringify(sim);
		expect(text).toContain('Too late: the date has passed');
		// A date still ahead: the on-time result, with the grace periods said.
		const ahead = await contact(dayStr(5));
		await db.prepare("INSERT INTO list_members (list_id, contact_id) SELECT id, ? FROM lists WHERE kind = 'tag' AND name = 'Call booked'").bind(ahead).run();
		const sim2 = JSON.stringify(await simulateContact(db, aid, ahead, at(0)));
		expect(sim2).toContain('Shows the on-time result');
		expect(sim2).toContain('15 minutes (hour-based times) or 2 hours (day-based times)');
		expect(text).not.toContain('Sends “Your call is booked”');
	});
});

describe('Event or webinar (11)', () => {
	it('the start time drives the reminders: the day before at the start time, and an hour before', async () => {
		const aid = await make('event-webinar', { start_time: '15:00' });
		const spec = await readSpec(db, aid);
		expect(spec.ok && JSON.stringify(spec.data)).toContain('"time":"15:00"');
		const cid = await contact(dayStr(2), 'event_date');
		await tag(cid, 'Event registered');
		await run(0);
		expect(await subjects(cid)).toEqual(["You're registered"]);
		await run(DAY + 5 * HOUR); // day before at 15:00
		expect(await subjects(cid)).toEqual(["You're registered", 'Tomorrow: see you there']);
		await run(2 * DAY + 4 * HOUR); // 14:00 on the day
		expect(await subjects(cid)).toEqual(["You're registered", 'Tomorrow: see you there', 'Starting in an hour']);
		await run(3 * DAY + 10);
		expect((await subjects(cid)).at(-1)).toBe('The replay and resources');
	});

	it('an event in an hour and a half: the day-before reminder is skipped, the hour-before one goes', async () => {
		await make('event-webinar', { start_time: '11:30' });
		const cid = await contact(dayStr(0), 'event_date');
		await tag(cid, 'Event registered');
		await run(0);
		await run(30); // 10:30 = an hour before 11:30
		expect(await subjects(cid)).toEqual(["You're registered", 'Starting in an hour']);
	});

	it('an event in 20 minutes: both reminders are too late, nothing is sent late', async () => {
		await make('event-webinar', { start_time: '10:20' });
		const cid = await contact(dayStr(0), 'event_date');
		await tag(cid, 'Event registered');
		await run(0, 10);
		expect(await subjects(cid)).toEqual(["You're registered"]);
	});

	it('importing a past registrant sends them nothing (no confirmation, no replay)', async () => {
		const aid = await make('event-webinar');
		const cid = await contact(dayStr(-3), 'event_date');
		await tag(cid, 'Event registered');
		await run(0, 10);
		await run(5 * DAY, 10);
		expect(await subjects(cid)).toEqual([]);
		expect(await status(aid, cid)).toBe('completed');
		expect(notifies()).toHaveLength(1);
	});

	it('an hour-based reminder 20 minutes late is skipped (15 minute grace)', async () => {
		await make('event-webinar', { start_time: '15:00' });
		const cid = await contact(dayStr(2), 'event_date');
		await tag(cid, 'Event registered');
		await run(0);
		await run(DAY + 5 * HOUR); // day before, on time
		await run(2 * DAY + 4 * HOUR + 20); // 14:20, the 14:00 reminder missed by 20 minutes
		expect(await subjects(cid)).toEqual(["You're registered", 'Tomorrow: see you there']);
	});

	it('removing the tag cancels the registration: nothing more is sent', async () => {
		const aid = await make('event-webinar');
		const cid = await contact(dayStr(3), 'event_date');
		await tag(cid, 'Event registered');
		await run(0);
		await db.prepare("DELETE FROM list_members WHERE contact_id = ? AND list_id = (SELECT id FROM lists WHERE kind = 'tag' AND name = 'Event registered')").bind(cid).run();
		await run(2 * DAY, 10);
		await run(5 * DAY, 10);
		expect(await subjects(cid)).toEqual(["You're registered"]);
		expect((await one<{ r: string }>('SELECT completed_reason AS r FROM automation_enrollments WHERE automation_id = ? AND contact_id = ?', aid, cid)).r).toBe('goal:no_tag');
	});

	it('no date: tells the team after a day and ends without emailing the contact', async () => {
		const aid = await make('event-webinar');
		const cid = await contact();
		await tag(cid, 'Event registered');
		await run(0);
		await run(DAY + 10);
		expect(await subjects(cid)).toEqual([]);
		expect(await status(aid, cid)).toBe('completed');
		expect(notifies()).toHaveLength(1);
	});

	it('a weekly series: the tag comes off right after the replay, so next week’s registration starts a new pass', async () => {
		const aid = await make('event-webinar');
		const cid = await contact(dayStr(1), 'event_date');
		await tag(cid, 'Event registered');
		await run(0, 6);
		await run(DAY - HOUR); // an hour before the start
		await run(2 * DAY, 10); // the day after, 10:00: the replay, then the tag comes off
		expect((await subjects(cid)).at(-1)).toBe('The replay and resources');
		expect(await status(aid, cid)).toBe('completed');
		await db.prepare('UPDATE contacts SET meta = ? WHERE id = ?').bind(JSON.stringify({ event_date: dayStr(8) }), cid).run();
		await tag(cid, 'Event registered');
		await run(2 * DAY + 30);
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ? AND contact_id = ?', aid, cid)).n).toBe(2);
		expect((await subjects(cid)).filter((x) => x === "You're registered")).toHaveLength(2);
	});

	it('in a timezone with daylight saving, a start time in the skipped hour still gives each reminder once, never late', async () => {
		await db.prepare("UPDATE app_state SET value = 'America/New_York' WHERE key = 'timezone'").run();
		// 2031-03-09 is the US spring-forward day: 02:00 to 03:00 does not exist in New York.
		await make('event-webinar', { start_time: '02:30' });
		const cid = await contact('2031-03-09', 'event_date');
		await tag(cid, 'Event registered');
		const base = Date.parse('2031-03-06T12:00:00Z');
		const sentAt: Record<string, number> = {};
		// The engine every 10 minutes for four days.
		for (let m = 0; m <= 4 * DAY; m += 10) {
			await tick(db, cfg, { now: new Date(base + m * MIN) });
			for (const subj of await subjects(cid)) if (!(subj in sentAt)) sentAt[subj] = base + m * MIN;
		}
		const all = await subjects(cid);
		expect(all.filter((x) => x === 'Tomorrow: see you there')).toHaveLength(1);
		expect(all.filter((x) => x === 'Starting in an hour')).toHaveLength(1);
		// The day before at 02:30 EST = 07:30 UTC (sent at the next run, inside its grace); an hour
		// before the start, inside the 15 minute grace.
		expect(sentAt['Tomorrow: see you there']).toBeGreaterThanOrEqual(Date.parse('2031-03-08T07:30:00Z'));
		expect(sentAt['Tomorrow: see you there']).toBeLessThanOrEqual(Date.parse('2031-03-08T07:45:00Z'));
		const hour = sentAt['Starting in an hour'];
		expect(hour).toBeGreaterThanOrEqual(Date.parse('2031-03-09T05:30:00Z'));
		expect(hour).toBeLessThanOrEqual(Date.parse('2031-03-09T07:30:00Z'));
	});
});
