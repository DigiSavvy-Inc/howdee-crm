import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';

// #808: "Date arrives". Evaluated once a day at its time in the workspace timezone (here Los
// Angeles), catching up after downtime (at most 7 days), never firing an occurrence due before the
// previous evaluation, with a same-day recheck for dates written after the time had passed, and a
// fire recorded per occurrence (the year, or once). Every tick gets an explicit clock; the
// trigger's creation time (its activation) is set explicitly too.

import { createFromSpec } from '../src/lib/server/automation-write';
import type { TriggerSpec } from '../src/lib/automation-spec';
import { DATE_RECHECK_MINUTES, dateFireAt, fireWatchedChange, runPolledContactTriggers, watchSnapshot } from '../src/lib/server/contact-triggers';
import { anniversary, dateKeysFor, normalizeDateTrigger, occurrenceOn, type DateTriggerConfig } from '../src/lib/contact-triggers';
import { localParts, sqliteUtc } from '../src/lib/server/businessdays';

const db = (env as any).DB as D1Database;
const actor = { kind: 'system' } as const;
const TZ = 'America/Los_Angeles';
const Z = (iso: string) => new Date(iso);

beforeEach(async () => {
	await db.batch([
		db.prepare('DELETE FROM trigger_once_fires'),
		db.prepare('DELETE FROM trigger_contact_queue'),
		db.prepare('DELETE FROM trigger_poll_state'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM custom_fields'),
		db.prepare('DELETE FROM contacts')
	]);
	await db.prepare(`INSERT INTO custom_fields (key, label, type) VALUES ('renewal', 'Renewal', 'date')`).run();
});

const one = async <T>(sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).first<T>())!;

/** An active "Date arrives" flow on `renewal`, turned on (made) at `madeAt`. */
async function dateFlow(cfg: Partial<DateTriggerConfig>, madeAt: string, reentry = 'once'): Promise<number> {
	const r = await createFromSpec(
		db,
		{ name: 'Renewal', reentry: reentry as 'once', trigger: { type: 'date_arrives', field: 'renewal', ...cfg } as TriggerSpec, steps: [{ type: 'tag', tag_action: 'add', tag_name: 'due' }] },
		actor
	);
	if (!r.ok) throw new Error(JSON.stringify(r));
	await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(r.data.automation_id).run();
	await db.prepare('UPDATE automation_triggers SET created_at = ? WHERE automation_id = ?').bind(sqliteUtc(Z(madeAt)), r.data.automation_id).run();
	return r.data.automation_id;
}

/** A contact as an existing one (written long ago). */
async function contact(email: string, renewal: string | null): Promise<number> {
	return (
		await one<{ id: number }>(
			`INSERT INTO contacts (email, subscribed, meta, created_at) VALUES (?, 1, ?, '2020-01-01 00:00:00') RETURNING id`,
			email,
			renewal ? JSON.stringify({ renewal }) : null
		)
	).id;
}

/** A contact created now through a write path (the date recheck mark comes with it). */
async function newContact(email: string, renewal: string, now: Date): Promise<number> {
	const id = (await one<{ id: number }>(`INSERT INTO contacts (email, subscribed, created_at) VALUES (?, 1, ?) RETURNING id`, email, sqliteUtc(now))).id;
	await db.prepare('UPDATE contacts SET meta = ? WHERE id = ?').bind(JSON.stringify({ renewal }), id).run();
	await fireWatchedChange(db, id, {}, { created: true, now });
	return id;
}

/** An edit of the date field (the contact page, the API). */
async function setDate(id: number, renewal: string, now: Date) {
	const before = await watchSnapshot(db, id);
	await db.prepare('UPDATE contacts SET meta = ? WHERE id = ?').bind(JSON.stringify({ renewal }), id).run();
	await fireWatchedChange(db, id, before, { now });
}

const tick = (iso: string) => runPolledContactTriggers(db, Z(iso), TZ);
const passes = async (aid: number, cid: number) =>
	(await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ? AND contact_id = ?', aid, cid)).n;
const finishPasses = () => db.prepare("UPDATE automation_enrollments SET status = 'completed' WHERE status = 'active'").run();

describe('Date arrives: the daily evaluation (#808)', () => {
	it('a tick two hours late still fires, once', async () => {
		const aid = await dateFlow({ relation: 'on', time: '09:00' }, '2027-05-01T00:00:00Z');
		const c = await contact('late@ourco.example', '2027-05-03');
		await tick('2027-05-02T16:00:00Z');
		await tick('2027-05-03T15:59:00Z'); // 08:59 PDT
		expect(await passes(aid, c)).toBe(0);
		await tick('2027-05-03T18:00:00Z'); // 11:00 PDT: the 09:00 heartbeat never ran
		await tick('2027-05-03T18:01:00Z');
		await tick('2027-05-04T16:00:00Z');
		expect(await passes(aid, c)).toBe(1);
	});

	it('three days of downtime: every missed day fires at the first tick back, up to 7 days', async () => {
		const aid = await dateFlow({ relation: 'on', time: '09:00' }, '2027-05-01T00:00:00Z');
		const ids = await Promise.all(['2027-05-02', '2027-05-03', '2027-05-04', '2027-05-20', '2027-04-28'].map((d, i) => contact(`down${i}@ourco.example`, d)));
		await tick('2027-05-01T17:00:00Z');
		await tick('2027-05-05T05:00:00Z'); // 22:00 PDT on 4 May, before 5 May's time
		expect(await Promise.all(ids.map((c) => passes(aid, c)))).toEqual([1, 1, 1, 0, 0]);
	});

	it('downtime longer than 7 days: what was due more than 7 days ago is not made up', async () => {
		const aid = await dateFlow({ relation: 'on', time: '09:00' }, '2027-05-01T00:00:00Z');
		const old = await contact('old@ourco.example', '2027-05-03');
		const recent = await contact('recent@ourco.example', '2027-05-08');
		await tick('2027-05-01T17:00:00Z');
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		await tick('2027-05-12T17:00:00Z');
		expect([await passes(aid, old), await passes(aid, recent)]).toEqual([0, 1]);
		expect(warn.mock.calls.some((c) => /down for more than 7 days/.test(String(c[0])))).toBe(true);
		warn.mockRestore();
	});

	it('days before: fires on the shifted day at its time', async () => {
		const aid = await dateFlow({ relation: 'before', days: 3, time: '09:00' }, '2027-03-10T00:00:00Z');
		const c = await contact('before@ourco.example', '2027-03-20'); // fires 2027-03-17 09:00 PDT = 16:00 UTC
		await tick('2027-03-16T17:00:00Z');
		expect(await passes(aid, c)).toBe(0);
		await tick('2027-03-17T16:00:00Z');
		expect(await passes(aid, c)).toBe(1);
	});

	it('two overlapping ticks start a contact once', async () => {
		const aid = await dateFlow({ relation: 'on', time: '09:00' }, '2027-05-01T00:00:00Z');
		const c = await contact('twice@ourco.example', '2027-05-03');
		await tick('2027-05-02T16:00:00Z');
		await Promise.all([tick('2027-05-03T16:00:00Z'), tick('2027-05-03T16:00:00Z')]);
		expect(await passes(aid, c)).toBe(1);
	});
});

describe('Date arrives: new and changed dates (#808)', () => {
	it('an import of dates that already passed fires nothing, ever', async () => {
		const once = await dateFlow({ relation: 'on', time: '09:00' }, '2027-05-01T00:00:00Z');
		const yearly = await dateFlow({ relation: 'on', time: '09:00', yearly: true }, '2027-05-01T00:00:00Z');
		await tick('2027-05-10T16:00:00Z'); // today's evaluation has run
		const a = await newContact('imported-a@ourco.example', '2027-05-07', Z('2027-05-10T16:10:00Z')); // 3 days ago
		const b = await newContact('imported-b@ourco.example', '1990-05-07', Z('2027-05-10T16:10:00Z')); // a birthday 3 days ago
		for (const t of ['2027-05-10T16:30:00Z', '2027-05-11T16:00:00Z', '2027-05-14T16:00:00Z']) await tick(t);
		expect([await passes(once, a), await passes(yearly, b)]).toEqual([0, 0]);
	});

	it('a date entered today before its time fires at the time; after it, at the next recheck', async () => {
		const aid = await dateFlow({ relation: 'on', time: '09:00' }, '2027-05-01T00:00:00Z');
		await tick('2027-05-09T16:00:00Z');
		const early = await newContact('early@ourco.example', '2027-05-10', Z('2027-05-10T15:00:00Z')); // 08:00 PDT
		await tick('2027-05-10T15:01:00Z');
		expect(await passes(aid, early)).toBe(0); // not yet 09:00
		await tick('2027-05-10T16:00:00Z');
		expect(await passes(aid, early)).toBe(1);

		const late = await newContact('late-entry@ourco.example', '2027-05-10', Z('2027-05-10T17:00:00Z')); // 10:00 PDT
		await tick('2027-05-10T17:01:00Z');
		expect(await passes(aid, late)).toBe(1);

		// The recheck runs at most every DATE_RECHECK_MINUTES.
		const later = await newContact('later-entry@ourco.example', '2027-05-10', Z('2027-05-10T17:05:00Z'));
		await tick('2027-05-10T17:06:00Z');
		expect(await passes(aid, later)).toBe(0);
		await tick(new Date(Z('2027-05-10T17:01:00Z').getTime() + DATE_RECHECK_MINUTES * 60_000).toISOString());
		expect(await passes(aid, later)).toBe(1);
	});

	it('a date written just before midnight, for that day, still fires when the recheck runs after midnight', async () => {
		const aid = await dateFlow({ relation: 'on', time: '09:00' }, '2027-05-01T00:00:00Z');
		await tick('2027-05-10T16:00:00Z'); // 10 May's evaluation
		await newContact('earlier@ourco.example', '2027-05-10', Z('2027-05-11T06:40:00Z'));
		await tick('2027-05-11T06:41:00Z'); // a recheck at 23:41 PDT
		const late = await newContact('late-night@ourco.example', '2027-05-10', Z('2027-05-11T06:50:00Z')); // 23:50 PDT on 10 May
		await tick('2027-05-11T06:52:00Z'); // within 15 minutes of the last recheck: waits
		expect(await passes(aid, late)).toBe(0);
		await tick('2027-05-11T07:05:00Z'); // 00:05 PDT on 11 May
		expect(await passes(aid, late)).toBe(1);
	});

	it('correcting a date after it fired never fires it again (once, or that year)', async () => {
		const once = await dateFlow({ relation: 'on', time: '09:00' }, '2027-05-01T00:00:00Z', 'multiple');
		const yearly = await dateFlow({ relation: 'on', time: '09:00', yearly: true }, '2027-05-01T00:00:00Z', 'multiple');
		const a = await contact('fix-a@ourco.example', '2027-05-03');
		const b = await contact('fix-b@ourco.example', '1990-05-03');
		await tick('2027-05-02T16:00:00Z');
		await tick('2027-05-03T16:00:00Z');
		expect([await passes(once, a), await passes(yearly, b)]).toEqual([1, 1]);
		await finishPasses();
		await setDate(a, '2027-05-05', Z('2027-05-03T18:00:00Z'));
		await setDate(b, '1990-05-05', Z('2027-05-03T18:00:00Z'));
		for (const t of ['2027-05-04T16:00:00Z', '2027-05-05T16:00:00Z', '2027-05-05T17:00:00Z']) await tick(t);
		expect([await passes(once, a), await passes(yearly, b)]).toEqual([1, 1]);
		// Next year the corrected birthday fires.
		await tick('2028-05-04T16:00:00Z');
		await tick('2028-05-05T16:00:00Z');
		expect(await passes(yearly, b)).toBe(2);
	});

	it('the day it is turned on: a time already past fires nothing; a time still to come fires', async () => {
		const c = await contact('today@ourco.example', '2027-05-03');
		const afterTime = await dateFlow({ relation: 'on', time: '09:00' }, '2027-05-03T17:00:00Z'); // 10:00 PDT
		const beforeTime = await dateFlow({ relation: 'on', time: '09:00' }, '2027-05-03T15:00:00Z'); // 08:00 PDT
		await tick('2027-05-03T15:01:00Z');
		await tick('2027-05-03T17:01:00Z');
		await tick('2027-05-04T16:00:00Z');
		expect([await passes(afterTime, c), await passes(beforeTime, c)]).toEqual([0, 1]);
	});
});

describe('Date arrives: calendars and clocks (#808)', () => {
	it('the spring day: 02:30 does not exist; it fires once that day', async () => {
		const aid = await dateFlow({ relation: 'on', time: '02:30' }, '2027-03-13T20:00:00Z');
		const c = await contact('spring@ourco.example', '2027-03-14');
		const due = dateFireAt({ time: '02:30' }, '2027-03-14', TZ);
		const p = localParts(due, TZ);
		expect([p.y, p.m, p.day]).toEqual([2027, 3, 14]);
		await tick('2027-03-14T08:00:00Z'); // 00:00 PST
		expect(await passes(aid, c)).toBe(0);
		await tick('2027-03-14T11:00:00Z'); // 04:00 PDT
		await tick('2027-03-15T11:00:00Z');
		expect(await passes(aid, c)).toBe(1);
	});

	it('the autumn day: 01:30 happens twice; it fires once, at the first', async () => {
		const aid = await dateFlow({ relation: 'on', time: '01:30' }, '2027-11-06T20:00:00Z');
		const c = await contact('autumn@ourco.example', '2027-11-07');
		expect(dateFireAt({ time: '01:30' }, '2027-11-07', TZ).toISOString()).toBe('2027-11-07T08:30:00.000Z');
		await tick('2027-11-07T08:29:00Z');
		expect(await passes(aid, c)).toBe(0);
		await tick('2027-11-07T08:31:00Z');
		await tick('2027-11-07T09:31:00Z'); // the second 01:30 (PST)
		await tick('2027-11-08T09:31:00Z');
		expect(await passes(aid, c)).toBe(1);
	});

	it('every year: 29 February fires on the 28th in other years, on the 29th in a leap year', async () => {
		const aid = await dateFlow({ relation: 'on', time: '08:30', yearly: true }, '2027-02-20T00:00:00Z', 'multiple');
		const c = await contact('leap@ourco.example', '1992-02-29');
		await tick('2027-02-27T16:31:00Z');
		await tick('2027-02-28T16:31:00Z'); // 08:31 PST
		expect(await passes(aid, c)).toBe(1);
		await finishPasses();
		await tick('2027-03-01T16:31:00Z');
		await tick('2028-02-27T16:31:00Z');
		await tick('2028-02-28T16:31:00Z');
		expect(await passes(aid, c)).toBe(1); // 2028 is a leap year: not the 28th
		await tick('2028-02-29T16:31:00Z');
		expect(await passes(aid, c)).toBe(2);
		expect(anniversary([1992, 2, 29], 2027)).toBe('2027-02-28');
		expect(dateKeysFor({ field: 'renewal', relation: 'on', days: 0, time: '08:30', yearly: true }, ['2027-02-28'])).toEqual(['02-28', '02-29']);
	});
});

describe('Date arrives: settings (#808)', () => {
	it('refuses a field that is not a date field, an archived one, and a cleared time', async () => {
		await db.prepare(`INSERT INTO custom_fields (key, label, type) VALUES ('plan', 'Plan', 'text')`).run();
		await db.prepare(`INSERT INTO custom_fields (key, label, type, archived_at) VALUES ('gone', 'Gone', 'date', '2026-01-01 00:00:00')`).run();
		const make = (t: Record<string, unknown>) =>
			createFromSpec(db, { name: 'X', trigger: { type: 'date_arrives', ...t } as TriggerSpec, steps: [{ type: 'tag', tag_action: 'add', tag_name: 'x' }] }, actor);
		expect((await make({ field: 'plan' })).ok).toBe(false);
		expect((await make({ field: 'gone' })).ok).toBe(false);
		expect(await make({ field: 'renewal', time: '' })).toMatchObject({ ok: false, error: expect.stringContaining('Set the time of day') });
		expect((await make({ field: 'renewal' })).ok).toBe(true); // absent = 09:00
	});

	it('pure: the config check and the occurrence of a value on a day', () => {
		const cfg = normalizeDateTrigger({ field: 'renewal', relation: 'after', days: 2, time: '9:05' });
		expect(cfg).toMatchObject({ ok: true, config: { relation: 'after', days: 2, time: '09:05', yearly: false } });
		if (!cfg.ok) return;
		expect(occurrenceOn(cfg.config, '2027-05-01', '2027-05-03')).toBe('');
		expect(occurrenceOn(cfg.config, '2027-05-01', '2027-05-02')).toBeNull();
		expect(occurrenceOn({ ...cfg.config, yearly: true }, '1990-05-01', '2027-05-03')).toBe('2027');
		expect(occurrenceOn({ ...cfg.config, yearly: true }, '2030-05-01', '2027-05-03')).toBeNull(); // not before its first year
		expect(occurrenceOn(cfg.config, 'not a date', '2027-05-03')).toBeNull();
		expect(normalizeDateTrigger({ field: 'renewal', relation: 'before', days: 0 }).ok).toBe(false);
		expect(normalizeDateTrigger({ field: 'renewal', time: '25:00' }).ok).toBe(false);
	});
});
