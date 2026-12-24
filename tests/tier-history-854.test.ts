// #854: engagement tier history (the daily record) and the reports that count from it:
// Audience growth's Went quiet / Came back and the Score band changes built-in.
// One fixed clock: Date is faked to NOW and every instant used is passed explicitly.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { builtInByKey, resolveParams, runBuiltIn } from '../src/lib/server/reports/builtins';
import {
	addDays,
	nextTierHistoryState,
	parseTierHistoryState,
	recordTierChanges,
	tierHistoryState,
	tierMovesByPair,
	tierPeriodAvailable,
	tierPeriodBlank,
	tierPeriods,
	windowSpan,
	TIER_HISTORY_KEY,
	TIER_HISTORY_KEEP_DAYS,
	TIER_HISTORY_MAX_GAPS,
	TIER_DATING,
	TIER_PASS_LATE_AFTER_SECONDS,
	tierPassLate,
	type TierGap,
	type TierHistoryState
} from '../src/lib/server/tier-history';
import { runEngagementJob } from '../src/lib/server/engagement';

const db = (env as { DB: D1Database }).DB;
const PREFIX = 'th854-';
const NOW = new Date('2026-06-15T19:00:00Z'); // Monday 15 June, 12:00 in Los Angeles (UTC−7)
const LA = 'America/Los_Angeles';
const DAY_MS = 86_400_000;
const admin = { role: 'admin' as const };
const member = { role: 'member' as const };

/** 00:10 in Los Angeles (PDT, UTC−7) on a June day: when a pass normally runs. */
function laPass(day: string): Date {
	return new Date(`${day}T07:10:00Z`);
}

async function run(sql: string, ...binds: unknown[]) {
	await db.prepare(sql).bind(...binds).run();
}

async function cleanup() {
	const mine = `(SELECT id FROM contacts WHERE email LIKE '${PREFIX}%')`;
	await db.batch([
		db.prepare(`DELETE FROM engagement_tier_changes WHERE contact_id IN ${mine}`),
		db.prepare(`DELETE FROM engagement_tier_seen WHERE contact_id IN ${mine}`),
		db.prepare(`DELETE FROM contact_engagement WHERE contact_id IN ${mine}`),
		db.prepare(`DELETE FROM app_state WHERE key IN ('${TIER_HISTORY_KEY}', 'timezone', 'engagement_full_at')`),
		db.prepare(`DELETE FROM contacts WHERE email LIKE '${PREFIX}%'`)
	]);
}

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	await cleanup();
});

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	await cleanup();
});

type ContactOpts = { subscribed?: 0 | 1; archived?: boolean; tier?: string };
async function contact(name: string, o: ContactOpts = {}): Promise<number> {
	const row = await db
		.prepare(`INSERT INTO contacts (email, name, subscribed, archived_at, created_at) VALUES (?, ?, ?, ?, '2025-01-01 00:00:00') RETURNING id`)
		.bind(`${PREFIX}${name}@x.example`, name, o.subscribed ?? 1, o.archived ? '2026-06-01 00:00:00' : null)
		.first<{ id: number }>();
	if (o.tier) await run(`INSERT INTO contact_engagement (contact_id, tier, dirty) VALUES (?, ?, 0)`, row!.id, o.tier);
	return row!.id;
}

async function setTier(contactId: number, tier: string) {
	await run(`UPDATE contact_engagement SET tier = ? WHERE contact_id = ?`, tier, contactId);
}

async function setSubscribed(contactId: number, subscribed: 0 | 1) {
	await run(`UPDATE contacts SET subscribed = ? WHERE id = ?`, subscribed, contactId);
}

type ChangeRow = { contact_id: number; day: string; from_tier: string; to_tier: string; from_subscribed: number; to_subscribed: number };
async function changeRows(): Promise<ChangeRow[]> {
	const res = await db
		.prepare(
			`SELECT contact_id, day, from_tier, to_tier, from_subscribed, to_subscribed FROM engagement_tier_changes
			 WHERE contact_id IN (SELECT id FROM contacts WHERE email LIKE '${PREFIX}%') ORDER BY contact_id, day`
		)
		.all<ChangeRow>();
	return res.results;
}

async function setState(state: TierHistoryState) {
	await run(`INSERT OR REPLACE INTO app_state (key, value) VALUES (?, ?)`, TIER_HISTORY_KEY, JSON.stringify(state));
}

async function change(contactId: number, day: string, from: string, to: string, fromSub = 1, toSub = 1) {
	await run(
		`INSERT INTO engagement_tier_changes (contact_id, day, from_tier, to_tier, from_subscribed, to_subscribed) VALUES (?, ?, ?, ?, ?, ?)`,
		contactId,
		day,
		from,
		to,
		fromSub,
		toSub
	);
}

async function report(key: string, query = '', viewer: { role: 'admin' | 'member' } = admin) {
	const def = builtInByKey(key)!;
	expect(def, key).toBeTruthy();
	return await runBuiltIn(db, def, resolveParams(def, new URLSearchParams(query), NOW), viewer, NOW);
}

/** The report as seen at `at` (an explicit instant; the faked clock is not read). */
async function reportAt(key: string, query: string, at: Date) {
	const def = builtInByKey(key)!;
	return await runBuiltIn(db, def, resolveParams(def, new URLSearchParams(query), at), admin, at);
}

async function setTimezone() {
	await run(`INSERT OR REPLACE INTO app_state (key, value) VALUES ('timezone', ?)`, LA);
}

describe('the daily record', () => {
	it('the first pass records nothing: it remembers every tier and subscription and sets the starting point', async () => {
		const a = await contact('a', { tier: 'hot' });
		const b = await contact('b', { tier: 'cold', subscribed: 0 });
		const first = await recordTierChanges(db, NOW, LA);
		// The pass on 15 June dates its rows 14 June (the last whole day it covers).
		expect(first).toEqual({ day: '2026-06-14', ran: true, first: true, changes: 0 });
		expect(await changeRows()).toEqual([]);
		// A first pass at 12:00 is late, but there is nothing before it to misdate: no gap.
		expect(await tierHistoryState(db)).toEqual({ baseline: '2026-06-15', start: '2026-06-16', day: '2026-06-14', gaps: [], zone: LA, passAt: NOW.toISOString() });
		const seen = await db
			.prepare(`SELECT contact_id, tier, subscribed FROM engagement_tier_seen WHERE contact_id IN (?, ?) ORDER BY contact_id`)
			.bind(a, b)
			.all<{ contact_id: number; tier: string; subscribed: number }>();
		expect(seen.results).toEqual([
			{ contact_id: a, tier: 'hot', subscribed: 1 },
			{ contact_id: b, tier: 'cold', subscribed: 0 }
		]);
	});

	it('only a real change writes a row, dated the day before the pass; a second run that day writes nothing new', async () => {
		const a = await contact('a', { tier: 'hot' });
		const b = await contact('b', { tier: 'warm' });
		await recordTierChanges(db, laPass('2026-06-15'), LA);
		// a moves during 15 June; the pass just after midnight on 16 June records it, dated 15 June.
		await setTier(a, 'cool');
		const second = await recordTierChanges(db, laPass('2026-06-16'), LA);
		expect(second).toEqual({ day: '2026-06-15', ran: true, first: false, changes: 1 });
		expect(await changeRows()).toEqual([{ contact_id: a, day: '2026-06-15', from_tier: 'hot', to_tier: 'cool', from_subscribed: 1, to_subscribed: 1 }]);
		// b did not change: no row. Running again the same day (a retried tick): nothing new, even after another move.
		await setTier(b, 'cold');
		const again = await recordTierChanges(db, new Date(laPass('2026-06-16').getTime() + 3_600_000), LA);
		expect(again).toEqual({ day: '2026-06-15', ran: false, first: false, changes: 0 });
		expect((await changeRows()).length).toBe(1);
		// The next day's pass picks b's move up, dated 16 June.
		const third = await recordTierChanges(db, laPass('2026-06-17'), LA);
		expect(third.changes).toBe(1);
		expect((await changeRows()).find((r) => r.contact_id === b)).toMatchObject({ day: '2026-06-16', from_tier: 'warm', to_tier: 'cold' });
		expect(await tierHistoryState(db)).toEqual({ baseline: '2026-06-15', start: '2026-06-16', day: '2026-06-16', gaps: [], zone: LA, passAt: laPass('2026-06-17').toISOString() });
	});

	it('a contact first seen later is only remembered; two moves between passes are one row', async () => {
		const a = await contact('a', { tier: 'hot' });
		await recordTierChanges(db, NOW, LA);
		const late = await contact('late', { tier: 'warm' });
		await setTier(a, 'warm');
		await setTier(a, 'cold');
		await recordTierChanges(db, new Date(NOW.getTime() + DAY_MS), LA);
		expect(await changeRows()).toEqual([{ contact_id: a, day: '2026-06-15', from_tier: 'hot', to_tier: 'cold', from_subscribed: 1, to_subscribed: 1 }]);
		const seen = await db.prepare(`SELECT tier FROM engagement_tier_seen WHERE contact_id = ?`).bind(late).first<{ tier: string }>();
		expect(seen?.tier).toBe('warm');
	});

	it('remembers whether the contact was subscribed at each end of a change', async () => {
		const a = await contact('a', { tier: 'hot' });
		const b = await contact('b', { tier: 'cold' });
		await recordTierChanges(db, laPass('2026-06-10'), LA);
		// a unsubscribes on 10 June (forced cold); b unsubscribes too, but was cold already: no tier change.
		await setSubscribed(a, 0);
		await setTier(a, 'cold');
		await setSubscribed(b, 0);
		await recordTierChanges(db, laPass('2026-06-11'), LA);
		// a resubscribes on 11 June and is hot again.
		await setSubscribed(a, 1);
		await setTier(a, 'hot');
		await recordTierChanges(db, laPass('2026-06-12'), LA);
		expect(await changeRows()).toEqual([
			{ contact_id: a, day: '2026-06-10', from_tier: 'hot', to_tier: 'cold', from_subscribed: 1, to_subscribed: 0 },
			{ contact_id: a, day: '2026-06-11', from_tier: 'cold', to_tier: 'hot', from_subscribed: 0, to_subscribed: 1 }
		]);
		const seenB = await db.prepare(`SELECT tier, subscribed FROM engagement_tier_seen WHERE contact_id = ?`).bind(b).first<{ tier: string; subscribed: number }>();
		expect(seenB).toEqual({ tier: 'cold', subscribed: 0 });
	});

	it('two overlapping ticks on one day: one records, the other writes nothing', async () => {
		const a = await contact('a', { tier: 'hot' });
		await recordTierChanges(db, NOW, LA);
		await setTier(a, 'cold');
		const next = new Date(NOW.getTime() + DAY_MS);
		// Both read the state before either writes (or one after the other): either way the guard
		// (or the day check) leaves exactly one pass that ran.
		const [x, y] = await Promise.all([recordTierChanges(db, next, LA), recordTierChanges(db, next, LA)]);
		expect([x.ran, y.ran].filter(Boolean)).toEqual([true]);
		expect(await changeRows()).toEqual([{ contact_id: a, day: '2026-06-15', from_tier: 'hot', to_tier: 'cold', from_subscribed: 1, to_subscribed: 1 }]);
	});

	it('a missed pass is kept as a gap: every day it lumped together, the dated day included', async () => {
		const a = await contact('a', { tier: 'hot' });
		await recordTierChanges(db, laPass('2026-06-05'), LA); // first pass, records up to 4 June
		await recordTierChanges(db, laPass('2026-06-06'), LA); // Saturday: records 5 June
		await setTier(a, 'cold'); // moves on Saturday 6 June, after that pass
		// No pass on Sunday or Monday. Tuesday's pass records the move, dated Monday 8 June.
		const tue = await recordTierChanges(db, laPass('2026-06-09'), LA);
		expect(tue).toMatchObject({ day: '2026-06-08', ran: true, changes: 1 });
		expect((await changeRows()).map((r) => r.day)).toEqual(['2026-06-08']);
		expect(await tierHistoryState(db)).toEqual({
			baseline: '2026-06-05',
			start: '2026-06-06',
			day: '2026-06-08',
			gaps: [['2026-06-06', '2026-06-08', { causes: ['missed'] }]],
			zone: LA,
			passAt: laPass('2026-06-09').toISOString()
		});
	});

	it('a catch-up pass at 14:00 after an outage: the gap runs through its own day, and the next pass is normal', async () => {
		const a = await contact('a', { tier: 'hot' });
		await recordTierChanges(db, laPass('2026-06-05'), LA);
		await recordTierChanges(db, laPass('2026-06-06'), LA); // records 5 June
		await setTier(a, 'cold');
		// The heartbeat comes back at 14:00 on 9 June: rows dated 8 June also hold 9 June's morning.
		const back = await recordTierChanges(db, new Date('2026-06-09T21:00:00Z'), LA);
		expect(back).toMatchObject({ day: '2026-06-08', ran: true, changes: 1 });
		const why = { causes: ['missed', 'late'], lateAt: '2026-06-09T21:00:00.000Z' };
		expect((await tierHistoryState(db))?.gaps).toEqual([['2026-06-06', '2026-06-09', why]]);
		// The report names both causes and when the late pass ran, and says the last pass was late.
		const seen = await reportAt('audience-growth', '?p_range=30d&p_compare=off', new Date('2026-06-09T22:00:00Z'));
		expect(seen.notices).toContain(
			'Moves from 2026-06-06 to 2026-06-09 cannot be placed on an exact day because the nightly pass did not run and a pass ran after 3:00 (at 14:00 on 2026-06-09), so a period that includes any of those days shows Went quiet and Came back blank.'
		);
		expect(seen.notices).toContain(
			'The last nightly pass ran at 14:00 on 2026-06-09, more than 3 hours after midnight: the engagement recompute is finishing late, so the days it covers show Went quiet and Came back blank, and so will later days until a pass runs by 3:00.'
		);
		// The next pass is on time: it records 9 June (from 14:00) inside the gap, and adds none.
		await recordTierChanges(db, laPass('2026-06-10'), LA);
		await recordTierChanges(db, laPass('2026-06-11'), LA);
		expect(await tierHistoryState(db)).toMatchObject({ day: '2026-06-10', gaps: [['2026-06-06', '2026-06-09', why]] });
		const later = await reportAt('audience-growth', '?p_range=30d&p_compare=off', new Date('2026-06-11T19:00:00Z'));
		expect((later.notices ?? []).some((n) => n.startsWith('The last nightly pass ran at'))).toBe(false);
	});

	it('a late pass with no skipped day: a gap from the day it dates to its own day', async () => {
		await contact('a', { tier: 'hot' });
		await recordTierChanges(db, laPass('2026-06-05'), LA);
		await recordTierChanges(db, laPass('2026-06-06'), LA); // records 5 June
		// An outage from late on 6 June to 14:00 on 7 June: that pass dates 6 June and covers 7 June's morning.
		await recordTierChanges(db, new Date('2026-06-07T21:00:00Z'), LA);
		expect(await tierHistoryState(db)).toMatchObject({ day: '2026-06-06', gaps: [['2026-06-06', '2026-06-07', { causes: ['late'], lateAt: '2026-06-07T21:00:00.000Z' }]] });
	});

	it('3 hours after midnight is the limit: a pass at 02:59 is on time, one at 03:01 is late', async () => {
		await contact('a', { tier: 'hot' });
		await recordTierChanges(db, laPass('2026-06-05'), LA);
		await recordTierChanges(db, new Date('2026-06-06T09:59:00Z'), LA); // 02:59 PDT
		expect((await tierHistoryState(db))?.gaps).toEqual([]);
		await recordTierChanges(db, new Date('2026-06-07T10:01:00Z'), LA); // 03:01 PDT
		expect(await tierHistoryState(db)).toMatchObject({ day: '2026-06-06', gaps: [['2026-06-06', '2026-06-07', { causes: ['late'], lateAt: '2026-06-07T10:01:00.000Z' }]] });
		expect(TIER_PASS_LATE_AFTER_SECONDS).toBe(3 * 60 * 60);
	});

	it('late is the time on the clock: daylight-saving days are judged by 03:00 local', async () => {
		// Spring forward (8 March, 02:00 to 03:00): 03:59 PDT is only 2 h 59 min after midnight, but it is after 03:00.
		expect(tierPassLate(Date.parse('2026-03-08T10:59:00Z'), LA)).toBe(true);
		expect(tierPassLate(Date.parse('2026-03-08T09:59:00Z'), LA)).toBe(false); // 01:59 PST
		// Fall back (1 November, 02:00 to 01:00): 02:30 PST is 3 h 30 min after midnight, but before 03:00.
		expect(tierPassLate(Date.parse('2026-11-01T10:30:00Z'), LA)).toBe(false);
		expect(tierPassLate(Date.parse('2026-11-01T11:01:00Z'), LA)).toBe(true); // 03:01 PST
		// Through the pass: a 03:59 pass on the spring-forward day stores its day as a gap.
		await contact('a', { tier: 'hot' });
		await recordTierChanges(db, new Date('2026-03-07T08:10:00Z'), LA); // 00:10 PST on 7 March
		await recordTierChanges(db, new Date('2026-03-08T10:59:00Z'), LA);
		expect((await tierHistoryState(db))?.gaps).toEqual([['2026-03-07', '2026-03-08', { causes: ['late'], lateAt: '2026-03-08T10:59:00.000Z' }]]);
		// And a 02:30 pass on the fall-back day does not.
		await setState({ baseline: '2026-10-01', start: '2026-10-02', day: '2026-10-30', gaps: [], zone: LA });
		await recordTierChanges(db, new Date('2026-11-01T10:30:00Z'), LA);
		expect(await tierHistoryState(db)).toMatchObject({ day: '2026-10-31', gaps: [] });
	});

	it('a timezone setting that cannot be read skips the pass instead of recording with the default zone', async () => {
		await contact('a', { tier: 'hot' });
		await recordTierChanges(db, laPass('2026-06-05'), LA);
		const before = await tierHistoryState(db);
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const failing = {
			prepare: (sql: string) => {
				if (sql.includes(`key = 'timezone'`)) throw new Error('read failed');
				return db.prepare(sql);
			},
			batch: (statements: D1PreparedStatement[]) => db.batch(statements)
		} as unknown as D1Database;
		const run1 = await recordTierChanges(failing, laPass('2026-06-06'));
		expect(run1).toEqual({ day: '', ran: false, first: false, changes: 0, skipped: 'zone_unread' });
		expect(logged).toHaveBeenCalled();
		expect(await tierHistoryState(db)).toEqual(before);
		// The setting not set at all is the default zone, not a failure: the pass runs.
		const run2 = await recordTierChanges(db, laPass('2026-06-06'));
		expect(run2).toMatchObject({ day: '2026-06-05', ran: true });
		expect(await tierHistoryState(db)).toMatchObject({ zone: 'America/Los_Angeles', gaps: [] });
	});

	it('a timezone change is a gap through the pass day; the new zone is kept', async () => {
		await contact('a', { tier: 'hot' });
		await recordTierChanges(db, laPass('2026-06-05'), LA);
		await recordTierChanges(db, laPass('2026-06-06'), LA); // records 5 June, Los Angeles
		const NY = 'America/New_York';
		await recordTierChanges(db, new Date('2026-06-07T04:10:00Z'), NY); // 00:10 on 7 June in New York
		const why = { causes: ['zone'] };
		expect(await tierHistoryState(db)).toMatchObject({ day: '2026-06-06', zone: NY, gaps: [['2026-06-06', '2026-06-07', why]] });
		await recordTierChanges(db, new Date('2026-06-08T04:10:00Z'), NY);
		expect(await tierHistoryState(db)).toMatchObject({ day: '2026-06-07', zone: NY, gaps: [['2026-06-06', '2026-06-07', why]] });
	});

	it('a resubscribe not yet recomputed keeps the remembered subscription, so the next move is not Came back', async () => {
		const a = await contact('a', { tier: 'cold', subscribed: 0 });
		await recordTierChanges(db, laPass('2026-06-05'), LA);
		// Resubscribed, marked for recompute, tier still the old cold one when the pass reads it.
		await setSubscribed(a, 1);
		await run(`UPDATE contact_engagement SET dirty = 1 WHERE contact_id = ?`, a);
		await recordTierChanges(db, laPass('2026-06-06'), LA);
		const seen = await db.prepare(`SELECT tier, subscribed FROM engagement_tier_seen WHERE contact_id = ?`).bind(a).first<{ tier: string; subscribed: number }>();
		expect(seen).toEqual({ tier: 'cold', subscribed: 0 });
		// Recomputed: warm. The move is recorded as starting unsubscribed, so it is not Came back.
		await run(`UPDATE contact_engagement SET dirty = 0, tier = 'warm' WHERE contact_id = ?`, a);
		await recordTierChanges(db, laPass('2026-06-07'), LA);
		expect((await changeRows()).map((r) => [r.day, r.from_tier, r.to_tier, r.from_subscribed, r.to_subscribed])).toEqual([['2026-06-06', 'cold', 'warm', 0, 1]]);
	});

	it('the local day at a clock change: the pass at 00:30 on the day the clocks move records the day before', async () => {
		// Every pass here is on time (00:30) except the one at 23:30 on 31 October, which is late.
		const a = await contact('a', { tier: 'hot' });
		// 7 March 23:30 PST: the first pass, local day 7 March, records up to 6 March.
		expect((await recordTierChanges(db, new Date('2026-03-08T07:30:00Z'), LA)).day).toBe('2026-03-06');
		await setTier(a, 'cold');
		// 8 March 00:30 PST (clocks go forward at 02:00): local day 8 March, though UTC is still 08:30.
		const spring = await recordTierChanges(db, new Date('2026-03-08T08:30:00Z'), LA);
		expect(spring).toMatchObject({ day: '2026-03-07', changes: 1 });
		await setTier(a, 'hot');
		// 1 November 00:30 PDT (clocks go back at 02:00): 07:30 UTC is local 1 November, 06:30 UTC is
		// 31 October 23:30, a late pass: its rows (dated 30 October) also hold 31 October's moves so far.
		const fallEve = await recordTierChanges(db, new Date('2026-11-01T06:30:00Z'), LA);
		expect(fallEve.day).toBe('2026-10-30');
		await setTier(a, 'cool');
		const fall = await recordTierChanges(db, new Date('2026-11-01T07:30:00Z'), LA);
		expect(fall).toMatchObject({ day: '2026-10-31', changes: 1 });
		expect((await changeRows()).map((r) => [r.day, r.from_tier, r.to_tier])).toEqual([
			['2026-03-07', 'hot', 'cold'],
			['2026-10-30', 'cold', 'hot'],
			['2026-10-31', 'hot', 'cool']
		]);
		// March to October had no pass and the 31 October pass was late: one gap, 8 March to 31 October.
		// The 00:30 pass on 1 November is on time and adds none.
		expect((await tierHistoryState(db))?.gaps).toEqual([['2026-03-08', '2026-10-31', { causes: ['missed', 'late'], lateAt: '2026-11-01T06:30:00.000Z' }]]);
	});

	it('keeps 400 days: older rows and gaps go and the first recorded day moves forward', async () => {
		const a = await contact('a', { tier: 'hot' });
		const oldGap: TierGap = ['2025-03-01', '2025-03-03', { causes: ['missed'] }];
		const keptGap: TierGap = ['2026-01-10', '2026-01-12', { causes: ['zone'] }];
		await setState({ baseline: '2025-01-01', start: '2025-01-02', day: '2026-06-13', gaps: [oldGap, keptGap] });
		await run(`INSERT INTO engagement_tier_seen (contact_id, tier, subscribed) VALUES (?, 'hot', 1)`, a);
		const cutoff = addDays('2026-06-14', -TIER_HISTORY_KEEP_DAYS);
		await change(a, addDays(cutoff, -1), 'warm', 'hot');
		await change(a, cutoff, 'cold', 'warm');
		await recordTierChanges(db, laPass('2026-06-15'), LA);
		expect((await changeRows()).map((r) => r.day)).toEqual([cutoff]);
		expect(await tierHistoryState(db)).toEqual({ baseline: '2025-01-01', start: cutoff, day: '2026-06-14', gaps: [keptGap], zone: LA, passAt: laPass('2026-06-15').toISOString() });
	});

	it('keeps at most a bounded list of gaps: the oldest goes and the first recorded day moves after it', () => {
		const gaps: TierGap[] = Array.from({ length: TIER_HISTORY_MAX_GAPS }, (_, i) => {
			const first = addDays('2026-01-01', i * 4);
			return [first, addDays(first, 1), { causes: ['missed'] }];
		});
		const before: TierHistoryState = { baseline: '2025-12-30', start: '2025-12-31', day: '2026-06-10', gaps };
		const after = nextTierHistoryState(before, '2026-06-14', '2026-06-15');
		expect(after.gaps.length).toBe(TIER_HISTORY_MAX_GAPS);
		expect(after.gaps[after.gaps.length - 1]).toEqual(['2026-06-11', '2026-06-14', { causes: ['missed'] }]);
		expect(after.gaps[0]).toEqual(gaps[1]);
		expect(after.start).toBe(addDays(gaps[0]![1], 1));
	});

	it('deleting a contact deletes its rows', async () => {
		const a = await contact('a', { tier: 'hot' });
		await change(a, '2026-06-10', 'hot', 'cold');
		await run(`INSERT INTO engagement_tier_seen (contact_id, tier, subscribed) VALUES (?, 'cold', 1)`, a);
		await run(`DELETE FROM contact_engagement WHERE contact_id = ?`, a);
		await run(`DELETE FROM contacts WHERE id = ?`, a);
		const left = await db.prepare(`SELECT (SELECT COUNT(*) FROM engagement_tier_changes WHERE contact_id = ?1) + (SELECT COUNT(*) FROM engagement_tier_seen WHERE contact_id = ?1) AS n`).bind(a).first<{ n: number }>();
		expect(left?.n).toBe(0);
	});

	it('runs in the engagement job only once the backlog is drained', async () => {
		await contact('a', { tier: 'hot' });
		const job = await runEngagementJob(db, NOW);
		expect(job.remaining).toBe(0);
		expect(job.tierHistory).toMatchObject({ ran: true, first: true, changes: 0 });
		expect((await runEngagementJob(db, new Date(NOW.getTime() + 60_000))).tierHistory?.ran).toBe(false);
	});

	it('a failing tier pass is logged and never fails the engagement job', async () => {
		await contact('a', { tier: 'hot' });
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		await run(`ALTER TABLE engagement_tier_seen RENAME TO engagement_tier_seen_away_854`);
		try {
			const job = await runEngagementJob(db, NOW);
			expect(job.remaining).toBe(0);
			expect(typeof job.snapshot).toBe('boolean');
			expect(job.tierHistory).toBeNull();
			expect(logged).toHaveBeenCalled();
		} finally {
			await run(`ALTER TABLE engagement_tier_seen_away_854 RENAME TO engagement_tier_seen`);
		}
		expect(await tierHistoryState(db)).toBeNull();
	});

	it('reads an unreadable state as not started; an older state without gaps has none', () => {
		expect(parseTierHistoryState(null)).toBeNull();
		expect(parseTierHistoryState('not json')).toBeNull();
		expect(parseTierHistoryState('{"baseline":"2026-06-01"}')).toBeNull();
		expect(parseTierHistoryState('{"baseline":"2026-06-01","start":"2026-06-02","day":"2026-06-03","gaps":[["2026-06-01"]]}')).toBeNull();
		expect(parseTierHistoryState('{"baseline":"2026-06-01","start":"2026-06-02","day":"2026-06-03"}')).toEqual({
			baseline: '2026-06-01',
			start: '2026-06-02',
			day: '2026-06-03',
			gaps: []
		});
		// A gap without its reasons reads as one with none.
		expect(parseTierHistoryState('{"baseline":"2026-06-01","start":"2026-06-02","day":"2026-06-05","gaps":[["2026-06-03","2026-06-04"]]}')?.gaps).toEqual([['2026-06-03', '2026-06-04', { causes: [] }]]);
	});

	it('merged gaps keep every distinct cause and the latest late time', () => {
		const before: TierHistoryState = { baseline: '2026-05-31', start: '2026-06-01', day: '2026-06-08', gaps: [['2026-06-06', '2026-06-09', { causes: ['missed', 'late'], lateAt: '2026-06-09T21:00:00.000Z' }]], zone: LA };
		const after = nextTierHistoryState(before, '2026-06-09', '2026-06-10', { zone: 'America/New_York' });
		expect(after.gaps).toEqual([['2026-06-06', '2026-06-10', { causes: ['missed', 'late', 'zone'], lateAt: '2026-06-09T21:00:00.000Z' }]]);
	});
});

describe('availability', () => {
	const state: TierHistoryState = { baseline: '2026-05-31', start: '2026-06-01', day: '2026-06-14', gaps: [] };

	it('a period that starts before the first recorded day is not available, one that starts on it is', () => {
		expect(tierPeriodBlank('2026-05-31', '2026-06-06', state)).toBe('before_start');
		expect(tierPeriodAvailable('2026-06-01', '2026-06-07', state)).toBe(true);
		expect(tierPeriodBlank('2026-06-01', '2026-06-07', null)).toBe('not_started');
	});

	it('a day not recorded yet is not a reason to blank: the period is counted through the last recorded day', () => {
		expect(tierPeriodBlank('2026-06-08', '2026-06-21', state)).toBeNull();
		const span = { fromDay: '2026-06-03', toDay: '2026-06-17' };
		const [first, current] = tierPeriods(['2026-06-01', '2026-06-15'], 'week', span, state);
		// The cut first week counts 3 to 7 June; the week in progress counts 15 June to the last recorded day, 14 June: nothing yet.
		expect(first).toEqual({ period: { key: '2026-06-01', s: '2026-06-03', e: '2026-06-08' }, blank: null, lastDay: '2026-06-07', cutStart: true, cutEnd: false, soFar: false });
		expect(current).toEqual({ period: { key: '2026-06-15', s: '2026-06-15', e: '2026-06-15' }, blank: 'not_recorded_yet', lastDay: '2026-06-17', cutStart: false, cutEnd: true, soFar: true });
		const [week8] = tierPeriods(['2026-06-08'], 'week', span, { ...state, day: '2026-06-10' });
		expect(week8).toMatchObject({ period: { key: '2026-06-08', s: '2026-06-08', e: '2026-06-11' }, blank: null, soFar: true });
	});

	it('a period that touches a gap is not available, on either side', () => {
		const gapped = { ...state, gaps: [['2026-06-06', '2026-06-08', { causes: ['missed'] }]] as TierGap[] };
		expect(tierPeriodBlank('2026-06-01', '2026-06-07', gapped)).toBe('gap');
		expect(tierPeriodBlank('2026-06-08', '2026-06-14', gapped)).toBe('gap');
		expect(tierPeriodAvailable('2026-06-05', '2026-06-05', gapped)).toBe(true);
		expect(tierPeriodAvailable('2026-06-09', '2026-06-09', gapped)).toBe(true);
	});

	it('a window that starts part way through a day counts that whole local day', () => {
		const midday = windowSpan({ from: '2026-06-03 19:00:00', to: '2026-06-12 06:59:59' }, LA);
		expect(midday).toEqual({ fromDay: '2026-06-03', toDay: '2026-06-11' });
		expect(tierPeriods(['2026-06-01'], 'week', midday, state)[0]!.period).toEqual({ key: '2026-06-01', s: '2026-06-03', e: '2026-06-08' });
	});
});

// The seeded record for the report tests. State: first recorded day 1 June, recorded up to
// 14 June (the pass this morning).
const STATE: TierHistoryState = { baseline: '2026-05-31', start: '2026-06-01', day: '2026-06-14', gaps: [] };
/** [day, from, to, subscribed before, subscribed after]; subscribed defaults to 1. */
type SeedChange = [string, string, string, number?, number?];
type Seed = { name: string; opts?: ContactOpts; changes: SeedChange[] };
const SEEDS: Seed[] = [
	{ name: 'a', changes: [['2026-06-02', 'hot', 'warm'], ['2026-06-04', 'warm', 'cool']] }, // went quiet, week of 1 June
	{ name: 'b', changes: [['2026-06-03', 'warm', 'cold'], ['2026-06-05', 'cold', 'hot']] }, // quiet and back: neither
	{ name: 'c', changes: [['2026-06-09', 'cool', 'warm']] }, // came back, week of 8 June
	// went quiet on 9 June, then unsubscribed on 14 June: unsubscribed today, so left out of Went quiet
	{ name: 'd', opts: { subscribed: 0 }, changes: [['2026-06-09', 'hot', 'cool'], ['2026-06-14', 'cool', 'cold', 1, 0]] },
	{ name: 'e', opts: { archived: true }, changes: [['2026-06-10', 'warm', 'cool']] }, // archived: moves only
	{ name: 'f', changes: [['2026-06-06', 'hot', 'never']] }, // off the ladder
	{ name: 'g', changes: [['2026-06-07', 'warm', 'cool'], ['2026-06-08', 'cool', 'hot']] }, // quiet in one week, back the next
	{ name: 'h', changes: [['2026-05-31', 'hot', 'cold']] }, // before the first recorded day
	// unsubscribed (forced cold) on 2 June, resubscribed on 9 June: neither, and not a move
	{ name: 'u', changes: [['2026-06-02', 'hot', 'cold', 1, 0], ['2026-06-09', 'cold', 'hot', 0, 1]] },
	// net: hot to cool to warm to cool in the week of 8 June = went quiet once
	{ name: 'n', changes: [['2026-06-08', 'hot', 'cool'], ['2026-06-09', 'cool', 'warm'], ['2026-06-10', 'warm', 'cool']] },
	// net: hot to cool to hot = neither
	{ name: 'r', changes: [['2026-06-11', 'hot', 'cool'], ['2026-06-12', 'cool', 'hot']] }
];

async function seedRecord(state: TierHistoryState = STATE) {
	await setState(state);
	for (const s of SEEDS) {
		const cid = await contact(s.name, s.opts);
		for (const [day, from, to, fs, ts] of s.changes) await change(cid, day, from, to, fs ?? 1, ts ?? 1);
	}
}

const RANK: Record<string, number> = { hot: 3, warm: 2, cool: 1, cold: 0 };

/** The rules, rebuilt in plain JS from SEEDS: per period (its days in [s, e)). */
function byHand(s: string, e: string) {
	let wentQuiet = 0;
	let cameBack = 0;
	let moves = 0;
	let up = 0;
	let down = 0;
	const people = new Set<string>();
	for (const seed of SEEDS) {
		const inPeriod = seed.changes.filter(([day]) => day >= s && day < e).sort((x, y) => x[0].localeCompare(y[0]));
		if (!inPeriod.length) continue;
		for (const [, from, to, fs, ts] of inPeriod) {
			if ((fs ?? 1) !== 1 || (ts ?? 1) !== 1) continue; // an unsubscribe or a resubscribe is not a move
			moves++;
			people.add(seed.name);
			if (from in RANK && to in RANK) {
				if (RANK[to]! > RANK[from]!) up++;
				if (RANK[to]! < RANK[from]!) down++;
			}
		}
		const activeToday = (seed.opts?.subscribed ?? 1) === 1 && !seed.opts?.archived;
		if (!activeToday) continue;
		const first = inPeriod[0]!;
		const last = inPeriod[inPeriod.length - 1]!;
		if ((first[3] ?? 1) !== 1 || (last[4] ?? 1) !== 1) continue;
		if (['hot', 'warm'].includes(first[1]) && ['cool', 'cold'].includes(last[2])) wentQuiet++;
		if (['cool', 'cold'].includes(first[1]) && ['hot', 'warm'].includes(last[2])) cameBack++;
	}
	return { moves, contacts: people.size, moved_up: up, moved_down: down, went_quiet: wentQuiet, came_back: cameBack };
}

describe('Audience growth: Went quiet and Came back', () => {
	it('before the record starts the report is exactly as before: no columns, the old today line', async () => {
		const result = await report('audience-growth', '?p_range=30d');
		expect(result.columns.map((c) => c.key)).toEqual(['week', 'added', 'lost_unsub', 'lost_bounce', 'lost_spam', 'lost_other', 'lost_total', 'net']);
		expect(result.notices).toContain('Cool or cold today: 0 of 0 subscribed contacts. Today only, never compared: who went quiet in each period is not recorded.');
	});

	it('per week, by hand from the seeded rows; weeks before the first recorded day are blank, never 0', async () => {
		await seedRecord();
		const result = await report('audience-growth', '?p_range=30d&p_compare=off');
		expect(result.columns.map((c) => c.key)).toEqual([
			'week',
			'added',
			'lost_unsub',
			'lost_bounce',
			'lost_spam',
			'lost_other',
			'lost_total',
			'net',
			'went_quiet',
			'came_back'
		]);
		const rows = result.rows.map((r) => [r.week, r.went_quiet, r.came_back]);
		expect(rows).toEqual([
			['2026-05-11', null, null],
			['2026-05-18', null, null],
			['2026-05-25', null, null], // has h's change on 31 May, but starts before 1 June
			['2026-06-01', 2, 0], // a and g went quiet; b went quiet and came back: neither; u unsubscribed: neither
			['2026-06-08', 1, 2], // n went quiet (net); c and g came back; r neither; d (unsubscribed today), e (archived), u (resubscribed) left out
			['2026-06-15', null, null] // starts today: no day of it is recorded yet
		]);
		const w1 = byHand('2026-06-01', '2026-06-08');
		const w2 = byHand('2026-06-08', '2026-06-15');
		expect([w1.went_quiet, w1.came_back, w2.went_quiet, w2.came_back]).toEqual([2, 0, 1, 2]);
		// Nine subscribed, active contacts (d is unsubscribed, e archived); none has a tier row yet.
		expect(result.notices).toContain("Cool or cold today: 0 of 9 subscribed contacts. Today's figure, not a period figure, never compared.");
		expect(result.notices).toContain(
			'Went quiet and Came back are read from the daily tier record, whose first recorded day is 2026-06-01: a period that starts before it shows them blank, never a partial count. ' + TIER_DATING
		);
		expect(result.notices).toContain(
			'A period with no day recorded yet (one that starts today, or after 2026-06-14) shows Went quiet and Came back blank until the next nightly pass records it.'
		);
		expect(result.notices).toContain('This range starts before 2026-06-01, so its earlier periods are blank. A range of this length has Went quiet and Came back in every period from 2026-07-01.');
	});

	it('a period in progress is counted through the last recorded day, by hand', async () => {
		await seedRecord();
		// June so far: 1 to 15 June in the range, counted through 14 June (today is recorded tonight).
		const months = await report('audience-growth', '?p_range=30d&p_by=month&p_compare=off');
		expect(months.rows.map((r) => [r.month, r.went_quiet, r.came_back])).toEqual([
			['2026-05', null, null],
			['2026-06', byHand('2026-06-01', '2026-06-15').went_quiet, byHand('2026-06-01', '2026-06-15').came_back]
		]);
		expect(pick(byHand('2026-06-01', '2026-06-15'))).toEqual({ went_quiet: 2, came_back: 1 }); // a and n; c
		expect(months.notices).toContain("Went quiet and Came back are counted through 2026-06-14; today is added after tonight's pass.");
		// A week in progress on a Thursday: the week of 8 June, recorded up to Wednesday 10 June.
		await setState({ ...STATE, day: '2026-06-10' });
		const thu = await reportAt('audience-growth', '?p_range=30d&p_compare=off', new Date('2026-06-11T19:00:00Z'));
		expect(thu.rows.find((r) => r.week === '2026-06-08')).toMatchObject(pick(byHand('2026-06-08', '2026-06-11')));
		expect(pick(byHand('2026-06-08', '2026-06-11'))).toEqual({ went_quiet: 1, came_back: 2 }); // n hot to cool (net); c, g
		expect(thu.notices).toContain("Went quiet and Came back are counted through 2026-06-10; today is added after tonight's pass.");
	});

	it('compared: a period in progress gets no change against a whole one (#843 marks it partial)', async () => {
		await setState({ baseline: '2026-03-31', start: '2026-04-01', day: '2026-06-10', gaps: [] });
		const a = await contact('a');
		await change(a, '2026-06-09', 'warm', 'cool');
		const result = await reportAt('audience-growth', '?p_range=30d', new Date('2026-06-11T19:00:00Z'));
		const idx = result.rows.findIndex((r) => r.week === '2026-06-08');
		expect(result.rows[idx]!.went_quiet).toBe(1);
		expect(result.compare!.rows[idx]!.went_quiet).toMatchObject({ change: 'partial' });
		expect(result.compare!.rows[idx]!.added).toMatchObject({ change: 'partial' });
	});

	it('by day and by month, the same rule', async () => {
		await seedRecord();
		const days = await report('audience-growth', '?p_range=30d&p_by=day&p_compare=off');
		expect(days.rows.find((r) => r.day === '2026-05-31')).toMatchObject({ went_quiet: null, came_back: null });
		// 2 June: a hot → warm (both engaged), u's unsubscribe: neither counts.
		expect(days.rows.find((r) => r.day === '2026-06-02')).toMatchObject({ went_quiet: 0, came_back: 0 });
		expect(days.rows.find((r) => r.day === '2026-06-04')).toMatchObject(pick(byHand('2026-06-04', '2026-06-05')));
		expect(days.rows.find((r) => r.day === '2026-06-04')).toMatchObject({ went_quiet: 1, came_back: 0 }); // a warm → cool
		expect(days.rows.find((r) => r.day === '2026-06-05')).toMatchObject({ went_quiet: 0, came_back: 1 }); // b cold → hot
		// 9 June: c and n came back; u's resubscribe and d (unsubscribed today) are left out.
		expect(days.rows.find((r) => r.day === '2026-06-09')).toMatchObject({ went_quiet: 0, came_back: 2 });
		expect(days.rows.find((r) => r.day === '2026-06-15')).toMatchObject({ went_quiet: null, came_back: null }); // today: nothing recorded yet
		const months = await report('audience-growth', '?p_range=custom&p_from=2026-06-01&p_to=2026-06-14&p_by=month&p_compare=off');
		// June from 1 to 14: a and n went quiet; c came back; b, g, r and u end where they started (engaged).
		expect(months.rows.map((r) => [r.month, r.went_quiet, r.came_back])).toEqual([['2026-06', 2, 1]]);
		expect(pick(byHand('2026-06-01', '2026-06-15'))).toEqual({ went_quiet: 2, came_back: 1 });
	});

	it('the net move decides: hot, cool, warm, cool is Went quiet once; hot, cool, hot is neither', async () => {
		await seedRecord();
		const result = await report('audience-growth', '?p_range=custom&p_from=2026-06-08&p_to=2026-06-12&p_by=week&p_compare=off');
		// 8 to 12 June: n (hot → cool → warm → cool) went quiet once; r (11 hot → cool, 12 cool → hot) neither;
		// c and g came back.
		expect(result.rows.map((r) => [r.week, r.went_quiet, r.came_back])).toEqual([['2026-06-08', 1, 2]]);
		expect(pick(byHand('2026-06-08', '2026-06-13'))).toEqual({ went_quiet: 1, came_back: 2 });
		// Up to 11 June only, r is hot → cool: it went quiet, so the 12 June move back is what cancels it.
		const to11 = await report('audience-growth', '?p_range=custom&p_from=2026-06-08&p_to=2026-06-11&p_by=week&p_compare=off');
		expect(to11.rows.map((r) => [r.week, r.went_quiet, r.came_back])).toEqual([['2026-06-08', 2, 2]]);
		expect(pick(byHand('2026-06-08', '2026-06-12'))).toEqual({ went_quiet: 2, came_back: 2 });
	});

	it('a range that starts part way through a day counts that whole local day in the first period, by hand', async () => {
		await seedRecord();
		// 7 days back from 12:00 on 15 June starts at 12:00 on 8 June: the week of 8 June counts 8 to 14 June.
		const weeks = await report('audience-growth', '?p_range=7d&p_compare=off');
		expect(weeks.rows.map((r) => [r.week, r.went_quiet, r.came_back])).toEqual([
			['2026-06-08', byHand('2026-06-08', '2026-06-15').went_quiet, byHand('2026-06-08', '2026-06-15').came_back],
			['2026-06-15', null, null]
		]);
		expect(pick(byHand('2026-06-08', '2026-06-15'))).toEqual({ went_quiet: 1, came_back: 2 });
		const days = await report('audience-growth', '?p_range=7d&p_by=day&p_compare=off');
		// 8 June, the cut day, counts all of it: n went quiet, g came back.
		expect(days.rows.find((r) => r.day === '2026-06-08')).toMatchObject(pick(byHand('2026-06-08', '2026-06-09')));
		expect(pick(byHand('2026-06-08', '2026-06-09'))).toEqual({ went_quiet: 1, came_back: 1 });
		expect(days.rows.find((r) => r.day === '2026-06-09')).toMatchObject(pick(byHand('2026-06-09', '2026-06-10')));
		const def = weeks.columns.find((c) => c.key === 'went_quiet')?.definition ?? '';
		expect(def).toContain("When the range starts part way through a day, the first period counts that whole local day, while Added and Lost start at the range's time.");
		// A custom range from local midnight on a Wednesday counts the cut week over the same days as Added.
		const custom = await report('audience-growth', '?p_range=custom&p_from=2026-06-03&p_to=2026-06-14&p_by=week&p_compare=off');
		expect(custom.rows.map((r) => [r.week, r.went_quiet, r.came_back])).toEqual([
			['2026-06-01', byHand('2026-06-03', '2026-06-08').went_quiet, byHand('2026-06-03', '2026-06-08').came_back],
			['2026-06-08', 1, 2]
		]);
	});

	it('compared: an earlier period before the first recorded day reads "No earlier data", never 0', async () => {
		await seedRecord();
		const result = await report('audience-growth', '?p_range=30d');
		expect(result.compare?.metrics.map((m) => m.key)).toEqual(['added', 'lost_unsub', 'lost_bounce', 'lost_spam', 'lost_other', 'lost_total', 'went_quiet', 'came_back']);
		expect(result.compare?.metrics.find((m) => m.key === 'went_quiet')?.better).toBe('down');
		expect(result.compare?.metrics.find((m) => m.key === 'came_back')?.better).toBe('up');
		const at = (week: string) => result.compare!.rows[result.rows.findIndex((r) => r.week === week)]!;
		expect(at('2026-06-01').went_quiet).toEqual({ previous: null, change: 'no_data' });
		expect(at('2026-06-08').came_back).toEqual({ previous: null, change: 'no_data' });
	});

	it('compared: with the earlier period recorded, its count is the previous value', async () => {
		await setState({ baseline: '2026-03-31', start: '2026-04-01', day: '2026-06-14', gaps: [] });
		const a = await contact('a');
		const i = await contact('i');
		await change(a, '2026-06-04', 'warm', 'cool');
		await change(i, '2026-05-05', 'hot', 'cold'); // the week of 4 May lines up with the week of 1 June
		const result = await report('audience-growth', '?p_range=30d');
		const idx = result.rows.findIndex((r) => r.week === '2026-06-01');
		expect(result.rows[idx]!.went_quiet).toBe(1);
		expect(result.compare!.rows[idx]!.went_quiet).toEqual({ previous: 1, change: 0 });
	});

	it('a record that fell behind counts so far, says so, and the comparison says it is not like for like', async () => {
		await seedRecord({ ...STATE, day: '2026-06-09' });
		const result = await report('audience-growth', '?p_range=30d&p_compare=off');
		expect(result.rows.find((r) => r.week === '2026-06-01')).toMatchObject({ went_quiet: 2 });
		// The week of 8 June counted 8 and 9 June: n hot, cool, warm (neither); c and g came back.
		expect(result.rows.find((r) => r.week === '2026-06-08')).toMatchObject(pick(byHand('2026-06-08', '2026-06-10')));
		expect(pick(byHand('2026-06-08', '2026-06-10'))).toEqual({ went_quiet: 0, came_back: 2 });
		expect(result.notices).toContain(
			'Went quiet and Came back are counted through 2026-06-09: the daily tier pass has not recorded the days since, so a period with a later day shows a count so far.'
		);
		const compared = await report('audience-growth', '?p_range=30d');
		expect(compared.compare?.notes).toContain(
			'Went quiet and Came back are counted only through 2026-06-09 (the daily tier pass fell behind), so for a period with a later day they read n/a: a count so far is not like for like with the whole period before'
		);
		const idx = compared.rows.findIndex((r) => r.week === '2026-06-08');
		expect(compared.compare!.rows[idx]!.went_quiet).toEqual({ previous: null, change: null });
		expect(compared.compare!.rows[idx]!.came_back).toEqual({ previous: null, change: null });
	});

	it('a week that is over but counted short (recorded through Saturday) gets no change against a whole week', async () => {
		await setState({ baseline: '2026-03-31', start: '2026-04-01', day: '2026-06-13', gaps: [] });
		const a = await contact('a');
		const i = await contact('i');
		await change(a, '2026-06-09', 'warm', 'cool');
		await change(i, '2026-05-12', 'hot', 'cold'); // the week of 11 May lines up with the week of 8 June
		const result = await report('audience-growth', '?p_range=30d');
		const idx = result.rows.findIndex((r) => r.week === '2026-06-08');
		// 8 to 13 June counted: a went quiet. The week is over (today is Monday 15 June), so #843 does not mark it partial.
		expect(result.rows[idx]!.went_quiet).toBe(1);
		expect(result.compare!.rows[idx]!.went_quiet).toEqual({ previous: null, change: null });
		expect(result.compare!.rows[idx]!.added).not.toEqual({ previous: null, change: null });
		// An earlier week counted in full keeps its change.
		const w1 = result.rows.findIndex((r) => r.week === '2026-06-01');
		expect(result.compare!.rows[w1]!.went_quiet).toEqual({ previous: 0, change: 0 });
	});

	it('compared by day: the day where the two windows meet counts in the current one only', async () => {
		await setState({ baseline: '2026-03-31', start: '2026-04-01', day: '2026-06-14', gaps: [] });
		const a = await contact('a');
		await change(a, '2026-06-08', 'warm', 'cool');
		// 7 days back from 12:00 on 15 June: 8 June 12:00 to now; the previous window ends at 8 June 11:59:59.
		const result = await report('audience-growth', '?p_range=7d&p_by=day');
		expect(result.rows[0]).toMatchObject({ day: '2026-06-08', went_quiet: 1 });
		// The previous window's last day is 8 June: it is not counted there again (no value, not 1).
		const last = result.rows.length - 1;
		expect(result.rows[last]).toMatchObject({ day: '2026-06-15' });
		expect(result.compare!.rows[last]!.went_quiet).toMatchObject({ previous: null });
	});

	it('members see the same counts (the report is open to every signed-in user)', async () => {
		await seedRecord();
		const result = await report('audience-growth', '?p_range=30d&p_compare=off', member);
		expect(result.rows.find((r) => r.week === '2026-06-01')).toMatchObject({ went_quiet: 2, came_back: 0 });
	});
});

describe('a missed pass (catch-up): passes on Saturday 6 June, then Tuesday 9 June', () => {
	/** Daily passes at 00:10 from 31 May, none on 7 or 8 June, then daily again up to 15 June. */
	async function catchUp() {
		await setTimezone();
		const q = await contact('q', { tier: 'hot' });
		const w = await contact('w', { tier: 'warm' });
		const z = await contact('z', { tier: 'cool' });
		await recordTierChanges(db, laPass('2026-05-31'), LA); // first pass: start 1 June
		for (const day of ['2026-06-01', '2026-06-02', '2026-06-03']) await recordTierChanges(db, laPass(day), LA);
		await setTier(q, 'cool'); // 3 June
		for (const day of ['2026-06-04', '2026-06-05', '2026-06-06']) await recordTierChanges(db, laPass(day), LA);
		await setTier(w, 'cold'); // Saturday 6 June, after that day's pass
		await recordTierChanges(db, laPass('2026-06-09'), LA); // Tuesday: dates w's move 8 June
		await setTier(z, 'hot'); // 9 June
		for (const day of ['2026-06-10', '2026-06-11', '2026-06-12', '2026-06-13', '2026-06-14', '2026-06-15']) await recordTierChanges(db, laPass(day), LA);
		return { q, w, z };
	}

	it('records the gap, dates the lumped move with its last day, and blanks both weeks it touches', async () => {
		const { q, w, z } = await catchUp();
		expect(await tierHistoryState(db)).toMatchObject({ baseline: '2026-05-31', start: '2026-06-01', day: '2026-06-14', gaps: [['2026-06-06', '2026-06-08', { causes: ['missed'] }]] });
		expect((await changeRows()).map((r) => [r.contact_id, r.day, r.from_tier, r.to_tier])).toEqual([
			[q, '2026-06-03', 'hot', 'cool'],
			[w, '2026-06-08', 'warm', 'cold'],
			[z, '2026-06-09', 'cool', 'hot']
		]);
		const weeks = await report('audience-growth', '?p_range=30d&p_compare=off');
		// Without the gap the week of 1 June would read 1 (q) and the week of 8 June 1 (w), each a wrong whole number.
		expect(weeks.rows.find((r) => r.week === '2026-06-01')).toMatchObject({ went_quiet: null, came_back: null });
		expect(weeks.rows.find((r) => r.week === '2026-06-08')).toMatchObject({ went_quiet: null, came_back: null });
		expect(weeks.notices).toContain(
			'Moves from 2026-06-06 to 2026-06-08 cannot be placed on an exact day because the nightly pass did not run, so a period that includes any of those days shows Went quiet and Came back blank.'
		);
		const days = await report('audience-growth', '?p_range=30d&p_by=day&p_compare=off');
		expect(days.rows.find((r) => r.day === '2026-06-03')).toMatchObject({ went_quiet: 1, came_back: 0 }); // q
		expect(days.rows.find((r) => r.day === '2026-06-05')).toMatchObject({ went_quiet: 0, came_back: 0 });
		for (const day of ['2026-06-06', '2026-06-07', '2026-06-08']) expect(days.rows.find((r) => r.day === day)).toMatchObject({ went_quiet: null, came_back: null });
		expect(days.rows.find((r) => r.day === '2026-06-09')).toMatchObject({ went_quiet: 0, came_back: 1 }); // z
	});

	it('Score band changes blanks the same weeks and names the gap', async () => {
		await catchUp();
		const result = await report('score-band-changes', '?p_range=30d');
		const blank = { moves: null, contacts: null, moved_up: null, moved_down: null, went_quiet: null, came_back: null };
		expect(result.rows.find((r) => r.week === '2026-06-01')).toEqual({ week: '2026-06-01', ...blank });
		expect(result.rows.find((r) => r.week === '2026-06-08')).toEqual({ week: '2026-06-08', ...blank });
		expect(result.notices).toContain(
			'Moves from 2026-06-06 to 2026-06-08 cannot be placed on an exact day because the nightly pass did not run, so a period that includes any of those days shows these numbers blank.'
		);
		// No week has numbers, so there is no Moves by tier table.
		expect(result.secondary).toBeUndefined();
	});
});

describe('unsubscribe, then resubscribe, through the real passes', () => {
	it('is neither Went quiet nor Came back, and not a move on Score band changes', async () => {
		await setTimezone();
		const a = await contact('a', { tier: 'hot' });
		await setState({ baseline: '2026-05-31', start: '2026-06-01', day: '2026-06-01', gaps: [] });
		await run(`INSERT INTO engagement_tier_seen (contact_id, tier, subscribed) VALUES (?, 'hot', 1)`, a);
		await setSubscribed(a, 0);
		await setTier(a, 'cold'); // unsubscribed on 2 June
		await recordTierChanges(db, laPass('2026-06-03'), LA);
		await setSubscribed(a, 1);
		await setTier(a, 'hot'); // resubscribed on 3 June
		await recordTierChanges(db, laPass('2026-06-04'), LA);
		for (const day of ['2026-06-05', '2026-06-06', '2026-06-07', '2026-06-08']) await recordTierChanges(db, laPass(day), LA);
		expect((await changeRows()).map((r) => [r.day, r.from_subscribed, r.to_subscribed])).toEqual([
			['2026-06-02', 1, 0],
			['2026-06-03', 0, 1]
		]);
		const days = await report('audience-growth', '?p_range=custom&p_from=2026-06-01&p_to=2026-06-07&p_by=day&p_compare=off');
		expect(days.rows.find((r) => r.day === '2026-06-02')).toMatchObject({ went_quiet: 0, came_back: 0 });
		expect(days.rows.find((r) => r.day === '2026-06-03')).toMatchObject({ went_quiet: 0, came_back: 0 });
		const weeks = await report('score-band-changes', '?p_range=custom&p_from=2026-06-01&p_to=2026-06-07');
		expect(weeks.rows).toEqual([{ week: '2026-06-01', moves: 0, contacts: 0, moved_up: 0, moved_down: 0, went_quiet: 0, came_back: 0 }]);
	});
});

/** Only Went quiet and Came back of a by-hand count. */
function pick(c: ReturnType<typeof byHand>) {
	return { went_quiet: c.went_quiet, came_back: c.came_back };
}

describe('Score band changes', () => {
	it('no rows before the record starts, and says so', async () => {
		const result = await report('score-band-changes');
		expect(result.rows).toEqual([]);
		expect(result.notices?.[0]).toMatch(/^The daily tier record has not started yet/);
	});

	it('per week, by hand from the seeded rows, with blank weeks the record does not fully cover', async () => {
		await seedRecord();
		const result = await report('score-band-changes', '?p_range=30d');
		expect(result.columns.map((c) => c.key)).toEqual(['week', 'moves', 'contacts', 'moved_up', 'moved_down', 'went_quiet', 'came_back']);
		const blank = { moves: null, contacts: null, moved_up: null, moved_down: null, went_quiet: null, came_back: null };
		expect(result.rows).toEqual([
			{ week: '2026-05-11', ...blank },
			{ week: '2026-05-18', ...blank },
			{ week: '2026-05-25', ...blank },
			{ week: '2026-06-01', ...byHand('2026-06-01', '2026-06-08') },
			{ week: '2026-06-08', ...byHand('2026-06-08', '2026-06-15') },
			{ week: '2026-06-15', ...blank }
		]);
		// The same figures written out. Week of 1 June: a 2, b 2, f 1, g 1 (u's unsubscribe left out).
		// Week of 8 June: c, d (not its 14 June unsubscribe), e, g, n 3, r 2 (u's resubscribe left out).
		expect(result.rows[3]).toEqual({ week: '2026-06-01', moves: 6, contacts: 4, moved_up: 1, moved_down: 4, went_quiet: 2, came_back: 0 });
		expect(result.rows[4]).toEqual({ week: '2026-06-08', moves: 9, contacts: 6, moved_up: 4, moved_down: 5, went_quiet: 1, came_back: 2 });
		expect(result.secondary?.title).toBe('Moves by tier');
		expect(result.secondary?.rows[0]).toEqual({ from_tier: 'Warm', to_tier: 'Cool', moves: 4 });
		// Every counted move in the weeks with numbers, none from the week of 25 May (h).
		expect(result.secondary!.rows.reduce((n, r) => n + Number(r.moves), 0)).toBe(15);
		expect(result.compare).toBeUndefined();
	});

	it('a week the range cuts short counts the days inside the range and says it is partial, by hand', async () => {
		await seedRecord();
		const fromWed = await report('score-band-changes', '?p_range=custom&p_from=2026-06-03&p_to=2026-06-14');
		expect(fromWed.rows).toEqual([
			{ week: '2026-06-01', ...byHand('2026-06-03', '2026-06-08') },
			{ week: '2026-06-08', ...byHand('2026-06-08', '2026-06-15') }
		]);
		// 3 to 7 June: a's warm to cool, b's two moves, f, g's 7 June move; went quiet a and g.
		expect(fromWed.rows[0]).toEqual({ week: '2026-06-01', moves: 5, contacts: 4, moved_up: 1, moved_down: 3, went_quiet: 2, came_back: 0 });
		expect(fromWed.notices).toContain('The week of 2026-06-01 is partial: it counts 2026-06-03 to 2026-06-07, the days inside the range.');
		const toWed = await report('score-band-changes', '?p_range=custom&p_from=2026-06-01&p_to=2026-06-10');
		expect(toWed.rows).toEqual([
			{ week: '2026-06-01', ...byHand('2026-06-01', '2026-06-08') },
			{ week: '2026-06-08', ...byHand('2026-06-08', '2026-06-11') }
		]);
		expect(toWed.notices).toContain('The week of 2026-06-08 is partial: it counts 2026-06-08 to 2026-06-10, the days inside the range.');
		// Recorded only through 9 June: the notice names the day counting really stopped.
		await setState({ ...STATE, day: '2026-06-09' });
		const behind = await report('score-band-changes', '?p_range=custom&p_from=2026-06-01&p_to=2026-06-10');
		expect(behind.rows[1]).toEqual({ week: '2026-06-08', ...byHand('2026-06-08', '2026-06-10') });
		expect(behind.notices).toContain(
			'The week of 2026-06-08 is partial: it counts 2026-06-08 to 2026-06-09, the days inside the range recorded so far (the range runs to 2026-06-10).'
		);
	});

	it('a week in progress shows its count so far, by hand', async () => {
		await seedRecord({ ...STATE, day: '2026-06-10' });
		const thu = await reportAt('score-band-changes', '?p_range=30d', new Date('2026-06-11T19:00:00Z'));
		expect(thu.rows.find((r) => r.week === '2026-06-08')).toEqual({ week: '2026-06-08', ...byHand('2026-06-08', '2026-06-11') });
		expect(thu.notices).toContain("These numbers are counted through 2026-06-10; today is added after tonight's pass.");
	});

	it('moves by tier over the given periods only, unsubscribes left out', async () => {
		await seedRecord();
		const pairs = await tierMovesByPair(db, [{ key: '2026-06-01', s: '2026-06-01', e: '2026-06-08' }]);
		expect(pairs).toEqual(
			[
				{ from_tier: 'cold', to_tier: 'hot', moves: 1 },
				{ from_tier: 'hot', to_tier: 'never', moves: 1 },
				{ from_tier: 'hot', to_tier: 'warm', moves: 1 },
				{ from_tier: 'warm', to_tier: 'cold', moves: 1 },
				{ from_tier: 'warm', to_tier: 'cool', moves: 2 }
			].sort((x, y) => y.moves - x.moves || x.from_tier.localeCompare(y.from_tier) || x.to_tier.localeCompare(y.to_tier))
		);
	});

	it('is in the Contacts folder, a table, not compared and with no contact list', () => {
		const def = builtInByKey('score-band-changes')!;
		expect(def).toMatchObject({ folder: 'Contacts', chart: 'table', audience: false, duplicable: false });
		expect(def.compare).toBeUndefined();
		expect(def.adminOnly).toBeFalsy();
	});
});

describe('the default view after the first pass (first pass Wednesday 3 June, first recorded day 4 June)', () => {
	const first = { baseline: '2026-06-03', start: '2026-06-04', gaps: [] as TierGap[] };
	const numbered = (rows: Record<string, unknown>[]) => rows.filter((r) => r.went_quiet !== null).map((r) => String(r.week));

	it('the day after: every row is blank, and the notice says when the 90 day range is counted in full', async () => {
		await setState({ ...first, day: '2026-06-03' });
		const at = new Date('2026-06-04T19:00:00Z'); // Thursday 4 June, 12:00
		const growth = await reportAt('audience-growth', '', at);
		expect(growth.rows.length).toBeGreaterThan(10);
		expect(numbered(growth.rows)).toEqual([]);
		expect(growth.notices).toContain('This range starts before 2026-06-04, so its earlier periods are blank. A range of this length has Went quiet and Came back in every period from 2026-09-02.');
		const bands = await reportAt('score-band-changes', '', at);
		expect(numbered(bands.rows)).toEqual([]);
	});

	it('a week later: one row, the current week so far', async () => {
		await setState({ ...first, day: '2026-06-10' });
		const at = new Date('2026-06-11T19:00:00Z'); // Thursday 11 June
		const growth = await reportAt('audience-growth', '', at);
		// The week of 1 June starts before 4 June: blank. The week of 8 June counts 8 to 10 June.
		expect(numbered(growth.rows)).toEqual(['2026-06-08']);
		expect(growth.rows.find((r) => r.week === '2026-06-08')).toMatchObject({ went_quiet: 0, came_back: 0 });
		expect(numbered((await reportAt('score-band-changes', '', at)).rows)).toEqual(['2026-06-08']);
	});

	it('60 days later: every week from 8 June has a number, the last one so far; earlier weeks are blank', async () => {
		await setState({ ...first, day: '2026-08-01' });
		const at = new Date('2026-08-02T19:00:00Z'); // Sunday 2 August
		const weeks = ['2026-06-08', '2026-06-15', '2026-06-22', '2026-06-29', '2026-07-06', '2026-07-13', '2026-07-20', '2026-07-27'];
		const growth = await reportAt('audience-growth', '', at);
		expect(numbered(growth.rows)).toEqual(weeks);
		expect(growth.rows.filter((r) => r.went_quiet === null).length).toBe(growth.rows.length - weeks.length);
		expect(growth.notices).toContain("Went quiet and Came back are counted through 2026-08-01; today is added after tonight's pass.");
		expect(numbered((await reportAt('score-band-changes', '', at)).rows)).toEqual(weeks);
	});
});
