// #866: the weekly Business review email to admins. Off by default; claimed once per week with a
// compare-and-set; recipients re-checked at send; one message per admin built from
// buildBusinessReview; sent as account mail. No email leaves: Postmark's sendBatch is replaced (as
// in the account-mail tests) and most sends go through the `deliver` seam. One fixed clock: Date.now
// is pinned once and every `now` is passed in.
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { isHttpError } from '@sveltejs/kit';

const spies = vi.hoisted(() => ({ sendBatch: vi.fn() }));
vi.mock('../src/lib/server/postmark', async (orig) => ({
	...(await orig<object>()),
	sendBatch: spies.sendBatch
}));

import {
	DEFAULT_REVIEW_EMAIL,
	getReviewEmailConfig,
	getReviewEmailRun,
	getReviewEmailState,
	localClock,
	normalizeReviewEmailConfig,
	absoluteBase,
	REVIEW_EMAIL_CONFLICT,
	REVIEW_EMAIL_KEY,
	REVIEW_EMAIL_MAX_RECIPIENTS,
	REVIEW_EMAIL_NO_BASE,
	REVIEW_EMAIL_RUN_KEY,
	REVIEW_TEST_KEY_PREFIX,
	REVIEW_VIEWER_FIELDS,
	reviewEmailDue,
	runReviewEmail,
	saveReviewEmailConfig,
	sendReviewTest,
	type ReviewEmailConfig
} from '../src/lib/server/review-email';
import { absoluteLink, figureLine, inert, renderReviewEmail, reviewEmailSubject } from '../src/lib/review-email';
import { buildBusinessReview, type BusinessReview, type ReviewFinding } from '../src/lib/server/reports/review';
import { ACCOUNT_MAIL_KIND } from '../src/lib/server/system-mail';
import { parseSendLogFilter, sendLogRows } from '../src/lib/server/sendlog-query';
import { runReport } from '../src/lib/server/reports/engine';
import { parseReportSpec } from '../src/lib/report-spec';
import { campaignSendRows } from '../src/lib/server/reports/campaign-counts';
import { load as settingsLoad, actions as settingsActions } from '../src/routes/settings/reports/+page.server';
import { clearDomainCache, SEEN_BASE_URL_KEY } from '../src/lib/server/public-url';
import tickSource from '../src/routes/api/automations/tick/+server.ts?raw';
import reviewSource from '../src/lib/server/reports/review.ts?raw';
import { POST as tickPost } from '../src/routes/api/automations/tick/+server';

const db = (env as { DB: D1Database }).DB;
const BASE = 'https://crm.test';
const testEnv = { DB: db, SESSION_SECRET: 'review-email-866', POSTMARK_TOKEN: 'pm-test', POSTMARK_FROM: 'from@ourco.example', PUBLIC_BASE_URL: BASE };
const PREFIX = 're866-';
// Monday 21 December 2026, 09:00 UTC. The one clock of this file.
const NOW_MS = Date.parse('2026-12-21T09:00:00Z');
const NOW = new Date(NOW_MS);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (offsetMs: number) => new Date(NOW_MS + offsetMs);

// Users: ids fixed so the tests can list them.
const ADMIN_A = 8661;
const ADMIN_B = 8662;
const ADMIN_C = 8663;
const MEMBER = 8664;
const DISABLED_ADMIN = 8665;
const UNVERIFIED_ADMIN = 8666;
const ALL_USERS = [ADMIN_A, ADMIN_B, ADMIN_C, MEMBER, DISABLED_ADMIN, UNVERIFIED_ADMIN];
const emailOf = (id: number) => `user${id}@ourco.example`;

type Deliver = ReturnType<typeof vi.fn>;
/** A fake send: accepts unless `fail` names the address. */
function fakeDeliver(fail: (to: string) => 'refuse' | 'throw' | null = () => null): Deliver {
	return vi.fn(async (_db: D1Database, input: { recipients: { email: string }[] }) => {
		const to = input.recipients[0]!.email;
		const f = fail(to);
		if (f === 'throw') throw new Error('transport down');
		if (f === 'refuse') return { accepted: 0, failed: 1, firstError: 'refused', results: [] };
		return { accepted: 1, failed: 0, firstError: null, results: [] };
	});
}
const sentTo = (d: Deliver) => d.mock.calls.map((c) => (c[1] as { recipients: { email: string }[] }).recipients[0]!.email);

function finding(over: Partial<ReviewFinding>): ReviewFinding {
	return {
		key: 'audience',
		level: 'info',
		headline: 'You added 12 subscribers.',
		detail: 'A detail.',
		figure: 12,
		previous: 9,
		change: 3,
		format: 'count',
		changeUnit: 'diff',
		today: false,
		report: { href: '/reports/b/audience-growth?p_range=custom', label: 'Audience growth' },
		action: { href: '/contacts', label: 'Open Contacts' },
		adminOnly: false,
		...over
	};
}

function fakeReview(findings: ReviewFinding[]): BusinessReview {
	const p = { fromDay: '2026-12-14', toDay: '2026-12-20', from: '2026-12-14 00:00:00', to: '2026-12-20 23:59:59', days: 7 };
	return {
		range: { ...p, key: '7d' },
		previous: { fromDay: '2026-12-07', toDay: '2026-12-13', from: '2026-12-07 00:00:00', to: '2026-12-13 23:59:59', days: 7 },
		findings,
		skipped: [{ key: 'forms', text: 'Not enough form submissions to judge.' }],
		unreadable: 0
	};
}

const ADMIN_FINDING = finding({ key: 'money_owed', level: 'act', headline: 'USD 1,200.00 is overdue.', figure: 1200, previous: null, change: null, format: 'currency', changeUnit: null, currency: 'USD', adminOnly: true, report: { href: '/reports/b/money-owed', label: 'Money owed' }, action: { href: '/companies', label: 'Open Companies' } });
const REVIEW = fakeReview([finding({}), ADMIN_FINDING]);
const fakeBuild = () => vi.fn(async () => REVIEW);

async function setConfig(cfg: Partial<ReviewEmailConfig>) {
	await saveReviewEmailConfig(db, { ...DEFAULT_REVIEW_EMAIL, on: true, weekday: 1, hour: 8, recipients: [ADMIN_A], ...cfg });
}

/**
 * The real D1 binding, with `hook` run around every statement's `run()` (before and after), so a
 * test can write between a read and the compare-and-set that follows it.
 */
type Hook = (when: 'before' | 'after', sql: string, args: unknown[]) => Promise<void> | void;
function hookedDb(hook: Hook): D1Database {
	const wrap = (stmt: D1PreparedStatement, sql: string, args: unknown[]): D1PreparedStatement =>
		new Proxy(stmt, {
			get(t, k) {
				if (k === 'bind') return (...a: unknown[]) => wrap(t.bind(...a), sql, a);
				if (k === 'run')
					return async () => {
						await hook('before', sql, args);
						const r = await t.run();
						await hook('after', sql, args);
						return r;
					};
				const v = Reflect.get(t, k);
				return typeof v === 'function' ? v.bind(t) : v;
			}
		});
	return new Proxy(db, {
		get(t, k) {
			if (k === 'prepare') return (sql: string) => wrap(t.prepare(sql), sql, []);
			const v = Reflect.get(t, k);
			return typeof v === 'function' ? v.bind(t) : v;
		}
	});
}
const isClaimOf = (key: string, sql: string, args: unknown[]) => /WHERE app_state\.value IS \?3/.test(sql) && args[0] === key;

/** The stored setting's version, as the page's hidden field carries it. */
const version = async () => (await getReviewEmailState(db)).version;

/** Delete every configured address source (restored by the returned function). */
async function withNoConfiguredAddress(): Promise<() => Promise<void>> {
	const saved = await db
		.prepare(`SELECT key, value FROM app_state WHERE key IN ('custom_domain', ?)`)
		.bind(SEEN_BASE_URL_KEY)
		.all<{ key: string; value: string }>();
	await db.prepare(`DELETE FROM app_state WHERE key IN ('custom_domain', ?)`).bind(SEEN_BASE_URL_KEY).run();
	clearDomainCache();
	return async () => {
		for (const r of saved.results ?? []) await db.prepare(`INSERT OR REPLACE INTO app_state (key, value) VALUES (?, ?)`).bind(r.key, r.value).run();
		clearDomainCache();
	};
}

async function setZone(zone: string | null) {
	await db.prepare(`DELETE FROM app_state WHERE key = 'timezone'`).run();
	if (zone) await db.prepare(`INSERT INTO app_state (key, value) VALUES ('timezone', ?)`).bind(zone).run();
}

async function cleanup() {
	await db.batch([
		db.prepare(`DELETE FROM recipients WHERE campaign_id IN (SELECT id FROM campaigns WHERE system_kind = ?)`).bind(ACCOUNT_MAIL_KIND),
		db.prepare(`DELETE FROM campaigns WHERE system_kind = ?`).bind(ACCOUNT_MAIL_KIND),
		db.prepare(`DELETE FROM app_state WHERE key IN (?, ?, 'timezone')`).bind(REVIEW_EMAIL_KEY, REVIEW_EMAIL_RUN_KEY),
		db.prepare(`DELETE FROM app_state WHERE instr(key, ?) = 1`).bind(REVIEW_TEST_KEY_PREFIX),
		db.prepare(`DELETE FROM contacts WHERE instr(email, '${PREFIX}') = 1`),
		db.prepare(`DELETE FROM users WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ALL_USERS))
	]);
}

async function seedUsers() {
	const add = (id: number, role: string, verified: boolean, disabled: boolean) =>
		db
			.prepare(
				`INSERT INTO users (id, github_login, name, role, email, email_verified_at, disabled_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`
			)
			.bind(id, `re866-${id}`, `Person ${id}`, role, emailOf(id), verified ? '2026-01-01 00:00:00' : null, disabled ? '2026-01-01 00:00:00' : null);
	await db.batch([
		add(ADMIN_A, 'admin', true, false),
		add(ADMIN_B, 'admin', true, false),
		add(ADMIN_C, 'admin', true, false),
		add(MEMBER, 'member', true, false),
		add(DISABLED_ADMIN, 'admin', true, true),
		add(UNVERIFIED_ADMIN, 'admin', false, false)
	]);
}

beforeAll(() => {
	vi.spyOn(Date, 'now').mockReturnValue(NOW_MS);
});
afterAll(async () => {
	vi.restoreAllMocks();
	await cleanup();
});
beforeEach(async () => {
	spies.sendBatch.mockReset();
	spies.sendBatch.mockImplementation(async (_t: string, msgs: unknown[]) => msgs.map((_, i) => ({ ErrorCode: 0, Message: 'OK', MessageID: `m866-${i}` })));
	await cleanup();
	await seedUsers();
	await setZone('UTC');
});

describe('#866 the setting', () => {
	it('is off by default and anything unreadable is off', async () => {
		expect(await getReviewEmailConfig(db)).toEqual(DEFAULT_REVIEW_EMAIL);
		expect(DEFAULT_REVIEW_EMAIL.on).toBe(false);
		expect(normalizeReviewEmailConfig('{not json').on).toBe(false);
		expect(normalizeReviewEmailConfig({ on: 'yes', weekday: 1, hour: 8 }).on).toBe(false);
		expect(normalizeReviewEmailConfig({ on: true, weekday: 8, hour: 8 }).on).toBe(false);
		expect(normalizeReviewEmailConfig({ on: true, weekday: 1, hour: 24 }).on).toBe(false);
		expect(normalizeReviewEmailConfig({ on: true, weekday: 1, hour: 1.5 }).on).toBe(false);
		expect(normalizeReviewEmailConfig([1, 2]).on).toBe(false);
		const ok = normalizeReviewEmailConfig({ on: true, weekday: 3, hour: 0, recipients: [5, 5, 'x', -1, 6] });
		expect(ok).toEqual({ on: true, weekday: 3, hour: 0, recipients: [5, 6] });
	});

	it('a fresh install never sends, whatever the day or hour', async () => {
		const deliver = fakeDeliver();
		const build = fakeBuild();
		for (let h = 0; h < 8 * 24; h += 1) {
			const res = await runReviewEmail(db, testEnv, { now: at(h * HOUR), deliver: deliver as never, build });
			expect(res).toEqual({ off: true });
		}
		expect(deliver).not.toHaveBeenCalled();
		expect(build).not.toHaveBeenCalled();
		expect(await getReviewEmailRun(db)).toBeNull();
	});

	it('runs in the tick after sends, automations and engagement, in its own guard, not while sends are off', () => {
		const i = tickSource.indexOf("guard('business review email'");
		expect(i).toBeGreaterThan(tickSource.indexOf('runEngagementJob(db)'));
		expect(i).toBeGreaterThan(tickSource.indexOf("guard('automation tick'"));
		expect(i).toBeGreaterThan(tickSource.indexOf("guard('scheduled campaigns'"));
		expect(tickSource).toMatch(/const reviewEmail = sendsOff\s*\? skippedSend/);
		// After the heartbeat is recorded, so a slow or failing build never costs the stamp.
		expect(tickSource.indexOf("'last_tick',")).toBeGreaterThan(0);
		expect(i).toBeGreaterThan(tickSource.indexOf("'last_tick',"));
		expect(i).toBeGreaterThan(tickSource.indexOf('db.prepare(upsert).bind(CLOCK_KEY'));
	});
});

describe('#866 when it is due', () => {
	const cfg: ReviewEmailConfig = { on: true, weekday: 1, hour: 8, recipients: [1] };

	it('the chosen weekday at or after the hour, the same local day only', () => {
		expect(localClock(NOW, 'UTC')).toEqual({ day: '2026-12-21', weekday: 1, hour: 9 });
		expect(reviewEmailDue(cfg, null, new Date('2026-12-21T07:59:00Z'), 'UTC').due).toBe(false);
		expect(reviewEmailDue(cfg, null, new Date('2026-12-21T08:00:00Z'), 'UTC').due).toBe(true);
		expect(reviewEmailDue(cfg, null, new Date('2026-12-21T23:59:00Z'), 'UTC').due).toBe(true);
		// Never on a later day.
		expect(reviewEmailDue(cfg, null, new Date('2026-12-22T08:00:00Z'), 'UTC').due).toBe(false);
		// Off = never.
		expect(reviewEmailDue({ ...cfg, on: false }, null, NOW, 'UTC').due).toBe(false);
	});

	it('not again the same day, nor within 6 days of the last run', () => {
		expect(reviewEmailDue(cfg, { day: '2026-12-21', at: '2026-12-21T08:00:00Z', done: true, sent: 1, skipped: 0, failed: 0, reason: null }, NOW, 'UTC').due).toBe(false);
		expect(reviewEmailDue(cfg, { day: '2026-12-14', at: '2026-12-14T08:00:00Z', done: true, sent: 1, skipped: 0, failed: 0, reason: null }, NOW, 'UTC').due).toBe(true);
		// A run recorded on an earlier day but less than 6 days ago (a time zone change): not again.
		expect(reviewEmailDue(cfg, { day: '2026-12-14', at: '2026-12-20T00:00:00Z', done: true, sent: 1, skipped: 0, failed: 0, reason: null }, NOW, 'UTC').due).toBe(false);
		// An unreadable stamp: don't send.
		expect(reviewEmailDue(cfg, { day: '2026-12-14', at: 'garbage', done: true, sent: 1, skipped: 0, failed: 0, reason: null }, NOW, 'UTC').due).toBe(false);
	});

	it('across a clock change: a skipped hour sends at the next local hour, a repeated hour sends once', async () => {
		const sunday2: ReviewEmailConfig = { on: true, weekday: 7, hour: 2, recipients: [1] };
		// 8 March 2026, Los Angeles: 02:00 PST becomes 03:00 PDT at 10:00 UTC.
		expect(reviewEmailDue(sunday2, null, new Date('2026-03-08T09:59:00Z'), 'America/Los_Angeles').due).toBe(false);
		expect(reviewEmailDue(sunday2, null, new Date('2026-03-08T10:00:00Z'), 'America/Los_Angeles').due).toBe(true);
		// 1 November 2026: 01:00 to 01:59 happens twice (08:00 and 09:00 UTC).
		await setZone('America/Los_Angeles');
		await setConfig({ weekday: 7, hour: 1, recipients: [ADMIN_A] });
		const deliver = fakeDeliver();
		const build = fakeBuild();
		const first = await runReviewEmail(db, testEnv, { now: new Date('2026-11-01T08:30:00Z'), deliver: deliver as never, build });
		const second = await runReviewEmail(db, testEnv, { now: new Date('2026-11-01T09:30:00Z'), deliver: deliver as never, build });
		expect(first).toMatchObject({ day: '2026-11-01', sent: 1 });
		expect(second).toEqual({ due: false });
		expect(deliver).toHaveBeenCalledTimes(1);
	});

	it('a time zone change after this week’s send does not send it again', async () => {
		await setConfig({ recipients: [ADMIN_A] });
		const deliver = fakeDeliver();
		const build = fakeBuild();
		// Sent Monday 08:00 UTC.
		expect(await runReviewEmail(db, testEnv, { now: new Date('2026-12-21T08:00:00Z'), deliver: deliver as never, build })).toMatchObject({ sent: 1 });
		// The zone changes to Los Angeles: Monday 08:00 there is 16:00 UTC the same date.
		await setZone('America/Los_Angeles');
		expect(await runReviewEmail(db, testEnv, { now: new Date('2026-12-21T16:00:00Z'), deliver: deliver as never, build })).toEqual({ due: false });
		expect(deliver).toHaveBeenCalledTimes(1);
		// The week after (Monday 28 December in Los Angeles): sent again.
		await setZone('America/Los_Angeles');
		expect(await runReviewEmail(db, testEnv, { now: new Date('2026-12-28T16:00:00Z'), deliver: deliver as never, build })).toMatchObject({ day: '2026-12-28', sent: 1 });
		expect(deliver).toHaveBeenCalledTimes(2);
	});

	it('a missed hour sends later the same day, and not the next day', async () => {
		await setConfig({ recipients: [ADMIN_A] });
		const deliver = fakeDeliver();
		const build = fakeBuild();
		// The heartbeat was down Monday from 08:00: Tuesday is too late.
		expect(await runReviewEmail(db, testEnv, { now: new Date('2026-12-22T08:30:00Z'), deliver: deliver as never, build })).toEqual({ due: false });
		expect(deliver).not.toHaveBeenCalled();
		// Back at 20:00 on Monday: sent.
		expect(await runReviewEmail(db, testEnv, { now: new Date('2026-12-21T20:00:00Z'), deliver: deliver as never, build })).toMatchObject({ day: '2026-12-21', sent: 1 });
		expect(deliver).toHaveBeenCalledTimes(1);
	});

	it('two overlapping ticks claim the week once', async () => {
		await setConfig({ recipients: [ADMIN_A, ADMIN_B] });
		const deliver = fakeDeliver();
		const build = fakeBuild();
		const results = await Promise.all([
			runReviewEmail(db, testEnv, { now: NOW, deliver: deliver as never, build }),
			runReviewEmail(db, testEnv, { now: NOW, deliver: deliver as never, build }),
			runReviewEmail(db, testEnv, { now: NOW, deliver: deliver as never, build })
		]);
		expect(results.filter((r) => 'sent' in r)).toHaveLength(1);
		expect(sentTo(deliver).sort()).toEqual([emailOf(ADMIN_A), emailOf(ADMIN_B)]);
		// And a later tick the same day sends nothing.
		await runReviewEmail(db, testEnv, { now: at(HOUR), deliver: deliver as never, build });
		expect(deliver).toHaveBeenCalledTimes(2);
	});
});

describe('#866 who gets it', () => {
	it('only admins, not disabled, with a verified address; a member is never mailed even if listed', async () => {
		await setConfig({ recipients: [MEMBER, DISABLED_ADMIN, UNVERIFIED_ADMIN, ADMIN_A, 999_999] });
		const deliver = fakeDeliver();
		const build = fakeBuild();
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		const res = await runReviewEmail(db, testEnv, { now: NOW, deliver: deliver as never, build });
		expect(sentTo(deliver)).toEqual([emailOf(ADMIN_A)]);
		expect(res).toMatchObject({ sent: 1, skipped: 4, failed: 0 });
		const logged = errors.mock.calls.map((c) => String(c[0])).join('\n');
		expect(logged).toContain(`user ${MEMBER} skipped (not an admin)`);
		expect(logged).toContain(`user ${DISABLED_ADMIN} skipped (disabled)`);
		expect(logged).toContain(`user ${UNVERIFIED_ADMIN} skipped (email not verified)`);
		expect(logged).not.toContain('@'); // never an address in the log
		errors.mockRestore();
	});

	it('re-checks at send time: someone made a member after being listed is skipped', async () => {
		await setConfig({ recipients: [ADMIN_A, ADMIN_B] });
		await db.prepare(`UPDATE users SET role = 'member' WHERE id = ?`).bind(ADMIN_B).run();
		const deliver = fakeDeliver();
		const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
		await runReviewEmail(db, testEnv, { now: NOW, deliver: deliver as never, build: fakeBuild() });
		expect(sentTo(deliver)).toEqual([emailOf(ADMIN_A)]);
		quiet.mockRestore();
	});

	it(`sends to at most ${REVIEW_EMAIL_MAX_RECIPIENTS}`, async () => {
		const ids = Array.from({ length: REVIEW_EMAIL_MAX_RECIPIENTS + 3 }, (_, i) => 8700 + i);
		await db.batch(
			ids.map((id) =>
				db
					.prepare(`INSERT INTO users (id, github_login, role, email, email_verified_at) VALUES (?, ?, 'admin', ?, '2026-01-01 00:00:00')`)
					.bind(id, `re866-${id}`, emailOf(id))
			)
		);
		try {
			await setConfig({ recipients: ids });
			const deliver = fakeDeliver();
			const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
			const res = await runReviewEmail(db, testEnv, { now: NOW, deliver: deliver as never, build: fakeBuild() });
			expect(deliver).toHaveBeenCalledTimes(REVIEW_EMAIL_MAX_RECIPIENTS);
			expect(res).toMatchObject({ sent: REVIEW_EMAIL_MAX_RECIPIENTS, skipped: 3 });
			quiet.mockRestore();
		} finally {
			await db.prepare(`DELETE FROM users WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids)).run();
		}
	});

	it('each review is built as an admin; the admin-only findings are in the email', async () => {
		await setConfig({ recipients: [MEMBER, ADMIN_A] });
		const deliver = fakeDeliver();
		const build = fakeBuild();
		const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
		await runReviewEmail(db, testEnv, { now: NOW, deliver: deliver as never, build });
		quiet.mockRestore();
		for (const call of build.mock.calls) expect((call as unknown[])[1]).toMatchObject({ range: '7d', user: { role: 'admin' } });
		const input = deliver.mock.calls[0]![1] as { textTemplate: string; htmlTemplate: string; subject: string };
		expect(input.textTemplate).toContain('USD 1,200.00 is overdue.');
		expect(input.subject).toBe('Your week in Howdee CRM: 1 thing needs action');
	});

	it('a member’s view never reaches an email: a real review built as a member leaves the money out', async () => {
		// The real function: a member's review has no admin-only finding, so it can't be what is mailed.
		const memberReview = await buildBusinessReview(db, { now: NOW, zone: 'UTC', range: '7d', user: { role: 'member' } });
		expect(memberReview.findings.every((f) => !f.adminOnly)).toBe(true);
		expect(memberReview.skipped.some((s) => s.key === 'money_owed')).toBe(false);
		const adminReview = await buildBusinessReview(db, { now: NOW, zone: 'UTC', range: '7d', user: { role: 'admin' } });
		expect(adminReview.skipped.some((s) => s.key === 'money_owed')).toBe(true);
	});

	it('each review is built with the recipient’s real user row, once per distinct viewer', async () => {
		await setConfig({ recipients: [ADMIN_B, ADMIN_A, ADMIN_C] });
		const deliver = fakeDeliver();
		const build = fakeBuild();
		await runReviewEmail(db, testEnv, { now: NOW, deliver: deliver as never, build });
		expect(sentTo(deliver)).toEqual([emailOf(ADMIN_B), emailOf(ADMIN_A), emailOf(ADMIN_C)]);
		// Three admins look the same to the review: one build, as the first of them, from the users row.
		expect(build).toHaveBeenCalledTimes(1);
		expect((build.mock.calls[0] as unknown[])[1]).toMatchObject({ user: { id: ADMIN_B, role: 'admin', email: emailOf(ADMIN_B) } });
	});

	it('buildBusinessReview reads no user field beyond REVIEW_VIEWER_FIELDS (else the shared build is wrong)', async () => {
		const read = new Set<string>();
		const row = { id: ADMIN_A, role: 'admin', email: emailOf(ADMIN_A), disabled_at: null, email_verified_at: '2026-01-01 00:00:00' };
		const user = new Proxy(row, {
			get(t, k, r) {
				read.add(String(k));
				return Reflect.get(t, k, r);
			},
			has(t, k) {
				read.add(String(k));
				return Reflect.has(t, k);
			},
			ownKeys(t) {
				read.add('(all keys)');
				return Reflect.ownKeys(t);
			}
		});
		await buildBusinessReview(db, { now: NOW, zone: 'UTC', range: '7d', user: user as never });
		expect(read.size).toBeGreaterThan(0);
		expect([...read].filter((k) => !(REVIEW_VIEWER_FIELDS as readonly string[]).includes(k))).toEqual([]);
	});

	it('review.ts reads the user only through one accessor, `input.user?.role` (every branch, not just the seeded ones)', () => {
		const code = reviewSource.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
		// `input` is used three times: the parameter, the destructuring (no user) and the role read.
		expect(code.match(/\binput\b/g)).toHaveLength(3);
		expect(code).toMatch(/const \{ now, zone, range \} = input;/);
		expect(code.match(/input\.user\?\.role/g)).toHaveLength(1);
		// No other read of a `user` anywhere in the module (the type field is the one declaration).
		expect(code.match(/\buser\b/g)).toHaveLength(2);
		expect([...REVIEW_VIEWER_FIELDS]).toEqual(['role']);
	});
});

describe('#866 what is sent', () => {
	it('no findings at all: nothing is sent that week and the reason is recorded', async () => {
		await setConfig({ recipients: [ADMIN_A, ADMIN_B] });
		const deliver = fakeDeliver();
		const build = vi.fn(async () => fakeReview([]));
		const res = await runReviewEmail(db, testEnv, { now: NOW, deliver: deliver as never, build });
		expect(deliver).not.toHaveBeenCalled();
		expect(res).toMatchObject({ sent: 0, failed: 0 });
		const run = await getReviewEmailRun(db);
		expect(run).toMatchObject({ day: '2026-12-21', done: true, sent: 0 });
		expect(run!.reason).toContain('no findings');
		// The week is spent: a later tick the same day doesn't try again.
		await runReviewEmail(db, testEnv, { now: at(HOUR), deliver: deliver as never, build: fakeBuild() });
		expect(deliver).not.toHaveBeenCalled();
	});

	it('one recipient’s failure doesn’t stop the others, is logged, and nobody is mailed twice', async () => {
		await setConfig({ recipients: [ADMIN_A, ADMIN_B, ADMIN_C] });
		const deliver = fakeDeliver((to) => (to === emailOf(ADMIN_A) ? 'throw' : to === emailOf(ADMIN_B) ? 'refuse' : null));
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		const res = await runReviewEmail(db, testEnv, { now: NOW, deliver: deliver as never, build: fakeBuild() });
		expect(res).toMatchObject({ sent: 1, failed: 2 });
		expect(sentTo(deliver)).toEqual([emailOf(ADMIN_A), emailOf(ADMIN_B), emailOf(ADMIN_C)]);
		const logged = errors.mock.calls.map((c) => String(c[0])).join('\n');
		expect(logged).toContain(`not sent to user ${ADMIN_A}`);
		expect(logged).toContain(`not sent to user ${ADMIN_B}`);
		errors.mockRestore();
		const run = await getReviewEmailRun(db);
		expect(run).toMatchObject({ done: true, sent: 1, failed: 2 });
		// Later the same day and the next day: nothing more.
		const again = fakeDeliver();
		await runReviewEmail(db, testEnv, { now: at(2 * HOUR), deliver: again as never, build: fakeBuild() });
		await runReviewEmail(db, testEnv, { now: at(DAY), deliver: again as never, build: fakeBuild() });
		expect(again).not.toHaveBeenCalled();
	});

	it('a review that can’t be built sends nothing and keeps the week claimed', async () => {
		await setConfig({ recipients: [ADMIN_A, ADMIN_B] });
		const deliver = fakeDeliver();
		const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
		const res = await runReviewEmail(db, testEnv, { now: NOW, deliver: deliver as never, build: vi.fn(async () => { throw new Error('boom'); }) });
		quiet.mockRestore();
		expect(deliver).not.toHaveBeenCalled();
		expect(res).toMatchObject({ sent: 0, failed: 2 });
		expect((await getReviewEmailRun(db))!.reason).toContain('could not be built');
	});

	it('the message: subject, both date ranges, findings worst first, absolute links, no images, no tracking', () => {
		const msg = renderReviewEmail(REVIEW, { appName: 'Howdee CRM', baseUrl: BASE, zone: 'UTC' });
		expect(msg.subject).toBe('Your week in Howdee CRM: 1 thing needs action');
		expect(reviewEmailSubject('Howdee CRM', 0)).toBe('Your week in Howdee CRM: nothing needs action');
		expect(reviewEmailSubject('Howdee CRM', 3)).toBe('Your week in Howdee CRM: 3 things need action');
		expect(msg.text).toContain('14 December to 20 December 2026 compared with 7 December to 13 December 2026, in UTC.');
		expect(msg.text.indexOf('Needs action')).toBeLessThan(msg.text.indexOf('For the record'));
		expect(msg.text.indexOf('USD 1,200.00 is overdue.')).toBeLessThan(msg.text.indexOf('You added 12 subscribers.'));
		expect(msg.text).toContain('12 · previous period 9 · change +3');
		expect(msg.text).toContain(`See Audience growth: ${BASE}/reports/b/audience-growth?p_range=custom`);
		expect(msg.text).toContain(`Open Contacts: ${BASE}/contacts`);
		expect(msg.text).toContain('Not shown, and why');
		expect(msg.text).toContain('Not enough form submissions to judge.');
		expect(msg.text).toContain(`${BASE}/settings/reports`);
		for (const href of [...msg.html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]!)) expect(href.startsWith(`${BASE}/`)).toBe(true);
		expect(msg.html).not.toMatch(/<img|src=|url\(/i);
		expect(absoluteLink(BASE, '//evil.example/x')).toBeNull();
		expect(absoluteLink(BASE, 'https://evil.example/x')).toBeNull();
		expect(inert('{{first_name}} %%UNSUB_URL%%')).not.toContain('{{');
	});

	it('the HTML is escaped and merge tokens are inert, in a headline, a report label and a skipped text', () => {
		const evil = '<img src=x onerror=alert(1)> say "hi" {{first_name}} %%UNSUB_URL%%';
		const review = fakeReview([finding({ level: 'act', headline: evil, report: { href: '/reports/b/audience-growth', label: evil } })]);
		review.skipped = [{ key: 'forms', text: evil }];
		const msg = renderReviewEmail(review, { appName: 'Howdee CRM', baseUrl: BASE, zone: 'UTC' });
		expect(msg.html).not.toContain('<img');
		expect(msg.html).not.toContain('"hi"');
		expect(msg.html).toContain('&lt;img src=x onerror=alert(1)&gt;');
		expect(msg.html).toContain('&quot;hi&quot;');
		// Headline, label and skipped text are all in the HTML, escaped.
		expect(msg.html.split('&lt;img').length - 1).toBe(3);
		for (const part of [msg.html, msg.text, msg.subject]) {
			expect(part).not.toContain('{{');
			expect(part).not.toContain('%%UNSUB');
		}
	});

	it('no absolute site address: nothing is sent, the reason is recorded, the week is used', async () => {
		await setConfig({ recipients: [ADMIN_A] });
		expect(absoluteBase('')).toBeNull();
		expect(absoluteBase('/settings')).toBeNull();
		expect(absoluteBase('https://scheduled.invalid')).toBeNull();
		expect(absoluteBase('ftp://crm.test')).toBeNull();
		expect(absoluteBase(`${BASE}/`)).toBe(BASE);
		const deliver = fakeDeliver();
		const build = fakeBuild();
		const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
		const res = await runReviewEmail(db, testEnv, { now: NOW, deliver: deliver as never, build, baseUrl: '' });
		quiet.mockRestore();
		expect(deliver).not.toHaveBeenCalled();
		expect(build).not.toHaveBeenCalled();
		expect(res).toMatchObject({ sent: 0, failed: 0, reason: REVIEW_EMAIL_NO_BASE });
		expect(await getReviewEmailRun(db)).toMatchObject({ day: '2026-12-21', done: true, sent: 0, reason: REVIEW_EMAIL_NO_BASE });
	});

	it('the claim is a compare-and-set: a run row written between the read and the claim means exactly one sender', async () => {
		await setConfig({ recipients: [ADMIN_A, ADMIN_B] });
		const deliver = fakeDeliver();
		let other: Awaited<ReturnType<typeof runReviewEmail>> | null = null;
		let fired = false;
		const racing = hookedDb(async (when, sql, args) => {
			if (when === 'before' && !fired && isClaimOf(REVIEW_EMAIL_RUN_KEY, sql, args)) {
				fired = true;
				// Another tick reads, claims and sends in full before this one's claim lands.
				other = await runReviewEmail(db, testEnv, { now: NOW, deliver: deliver as never, build: fakeBuild() });
			}
		});
		const mine = await runReviewEmail(racing, testEnv, { now: NOW, deliver: deliver as never, build: fakeBuild() });
		expect(fired).toBe(true);
		expect(other).toMatchObject({ day: '2026-12-21', sent: 2 });
		expect(mine).toEqual({ claimed: false });
		expect(sentTo(deliver).sort()).toEqual([emailOf(ADMIN_A), emailOf(ADMIN_B)]);
	});

	it('the Worker died after the claim: nothing more that day, and the next week sends', async () => {
		await setConfig({ recipients: [ADMIN_A] });
		const dead = { day: '2026-12-21', at: at(-HOUR).toISOString(), done: false, sent: 0, skipped: 0, failed: 0, reason: null };
		await db.prepare(`INSERT INTO app_state (key, value) VALUES (?, ?)`).bind(REVIEW_EMAIL_RUN_KEY, JSON.stringify(dead)).run();
		const deliver = fakeDeliver();
		expect(await runReviewEmail(db, testEnv, { now: NOW, deliver: deliver as never, build: fakeBuild() })).toEqual({ due: false });
		expect(await runReviewEmail(db, testEnv, { now: at(10 * HOUR), deliver: deliver as never, build: fakeBuild() })).toEqual({ due: false });
		expect(deliver).not.toHaveBeenCalled();
		expect(await runReviewEmail(db, testEnv, { now: at(7 * DAY), deliver: deliver as never, build: fakeBuild() })).toMatchObject({ day: '2026-12-28', sent: 1 });
		expect(sentTo(deliver)).toEqual([emailOf(ADMIN_A)]);
	});

	it('switched off after the claim: nothing is sent and the reason is recorded', async () => {
		await setConfig({ recipients: [ADMIN_A, ADMIN_B] });
		const deliver = fakeDeliver();
		const build = fakeBuild();
		const offAfterClaim = hookedDb(async (when, sql, args) => {
			if (when === 'after' && isClaimOf(REVIEW_EMAIL_RUN_KEY, sql, args)) await setConfig({ on: false, recipients: [ADMIN_A, ADMIN_B] });
		});
		const res = await runReviewEmail(offAfterClaim, testEnv, { now: NOW, deliver: deliver as never, build });
		expect(deliver).not.toHaveBeenCalled();
		expect(build).not.toHaveBeenCalled();
		expect(res).toMatchObject({ day: '2026-12-21', sent: 0 });
		expect((await getReviewEmailRun(db))!.reason).toContain('switched off');
	});

	it('switched off between send 1 and send 2: only the first is mailed', async () => {
		await setConfig({ recipients: [ADMIN_A, ADMIN_B, ADMIN_C] });
		const base = fakeDeliver();
		const deliver = vi.fn(async (d: D1Database, input: { recipients: { email: string }[] }) => {
			const out: unknown = await (base as unknown as (d: D1Database, i: unknown) => Promise<unknown>)(d, input);
			if (base.mock.calls.length === 1) await setConfig({ on: false, recipients: [ADMIN_A, ADMIN_B, ADMIN_C] });
			return out;
		});
		const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
		const res = await runReviewEmail(db, testEnv, { now: NOW, deliver: deliver as never, build: fakeBuild() });
		quiet.mockRestore();
		expect(sentTo(base)).toEqual([emailOf(ADMIN_A)]);
		expect(res).toMatchObject({ sent: 1, skipped: 2, failed: 0 });
		expect((await getReviewEmailRun(db))!.reason).toContain('switched off during the run');
	});

	it('a recipient made a member after the review was built and before their send is not mailed', async () => {
		await setConfig({ recipients: [ADMIN_A, ADMIN_B] });
		const deliver = fakeDeliver();
		const build = vi.fn(async () => {
			await db.prepare(`UPDATE users SET role = 'member' WHERE id = ?`).bind(ADMIN_B).run();
			return REVIEW;
		});
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		const res = await runReviewEmail(db, testEnv, { now: NOW, deliver: deliver as never, build });
		const logged = errors.mock.calls.map((c) => String(c[0])).join('\n');
		errors.mockRestore();
		expect(build).toHaveBeenCalledTimes(1);
		expect(sentTo(deliver)).toEqual([emailOf(ADMIN_A)]);
		expect(res).toMatchObject({ sent: 1, skipped: 1 });
		expect(logged).toContain(`user ${ADMIN_B} skipped (not an admin, changed during the run)`);
	});

	it('a recipient removed from the list mid-run is not mailed; the others are', async () => {
		await setConfig({ recipients: [ADMIN_A, ADMIN_B, ADMIN_C] });
		const base = fakeDeliver();
		const deliver = vi.fn(async (d: D1Database, input: { recipients: { email: string }[] }) => {
			const out: unknown = await (base as unknown as (d: D1Database, i: unknown) => Promise<unknown>)(d, input);
			if (base.mock.calls.length === 1) await setConfig({ recipients: [ADMIN_A, ADMIN_C] });
			return out;
		});
		const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
		const res = await runReviewEmail(db, testEnv, { now: NOW, deliver: deliver as never, build: fakeBuild() });
		quiet.mockRestore();
		expect(sentTo(base)).toEqual([emailOf(ADMIN_A), emailOf(ADMIN_C)]);
		expect(res).toMatchObject({ sent: 2, skipped: 1 });
	});

	it('absoluteBase keeps only the origin and refuses every unsafe shape', () => {
		expect(absoluteBase('https://crm.test/some/path?x=1#y')).toBe('https://crm.test');
		expect(absoluteBase('http://crm.test:8443/')).toBe('http://crm.test:8443');
		for (const bad of [
			'https://user:secret@crm.test',
			'https://user@crm.test',
			'https://intranet',
			'http://localhost:5173',
			'https://app.localhost',
			'http://127.0.0.1:8787',
			'http://0.0.0.0',
			'http://[::1]:8787',
			'https://scheduled.invalid',
			'javascript:alert(1)',
			'crm.test'
		]) {
			expect(absoluteBase(bad), bad).toBeNull();
		}
	});

	it('the tick with no configured address sends nothing and records why, whatever the request origin', async () => {
		await setConfig({ recipients: [ADMIN_A] });
		const restore = await withNoConfiguredAddress();
		try {
			// The heartbeat's request arrives on some address with a real-looking host: it is never used.
			const url = new URL('https://heartbeat-internal.example/api/automations/tick');
			const bare = { ...testEnv, PUBLIC_BASE_URL: undefined, CRON_KEY: 'cron-866' };
			const ev = {
				url,
				params: {},
				request: new Request(url, { method: 'POST', headers: { authorization: 'Bearer cron-866' } }),
				locals: { user: null },
				platform: { env: bare }
			} as never;
			const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
			const res = await tickPost(ev);
			quiet.mockRestore();
			expect(res.status).toBe(200);
			const body = (await res.json()) as { reviewEmail?: unknown };
			expect(body.reviewEmail).toMatchObject({ day: '2026-12-21', sent: 0, reason: REVIEW_EMAIL_NO_BASE });
			expect(await getReviewEmailRun(db)).toMatchObject({ done: true, sent: 0, reason: REVIEW_EMAIL_NO_BASE });
			const mailed = await db
				.prepare(`SELECT COUNT(*) AS n FROM campaigns WHERE system_kind = ? AND instr(subject, 'Your week in') > 0`)
				.bind(ACCOUNT_MAIL_KIND)
				.first<{ n: number }>();
			expect(mailed!.n).toBe(0);
		} finally {
			await restore();
		}
		expect(tickSource).toMatch(/runReviewEmail\(db, \(event\.platform\?\.env \?\? \{\}\) as AccountEnv\)\)/);
	});

	it('figures equal buildBusinessReview for the same inputs, and every link is an existing route', async () => {
		// Twelve subscribers added in the period: enough for the audience finding.
		await db.batch(
			Array.from({ length: 12 }, (_, i) =>
				db.prepare(`INSERT INTO contacts (email, subscribed, created_at) VALUES (?, 1, '2026-12-16 10:00:00')`).bind(`${PREFIX}${i}@ourco.example`)
			)
		);
		await setConfig({ recipients: [ADMIN_A] });
		const expected = await buildBusinessReview(db, { now: NOW, zone: 'UTC', range: '7d', user: { role: 'admin' } });
		expect(expected.findings.length).toBeGreaterThan(0);
		const deliver = fakeDeliver();
		await runReviewEmail(db, testEnv, { now: NOW, deliver: deliver as never });
		expect(deliver).toHaveBeenCalledTimes(1);
		const input = deliver.mock.calls[0]![1] as { textTemplate: string; htmlTemplate: string; trackOpens: boolean; trackLinks: string; unsubscribe: boolean; streamKind: string };
		for (const f of expected.findings) {
			expect(input.textTemplate).toContain(inert(f.headline));
			expect(input.textTemplate).toContain(inert(figureLine(f)));
		}
		for (const s of expected.skipped) expect(input.textTemplate).toContain(inert(s.text));
		expect(input).toMatchObject({ trackOpens: false, trackLinks: 'None', unsubscribe: false, streamKind: 'transactional' });

		const routes = Object.keys(import.meta.glob(['../src/routes/**/+page.svelte', '../src/routes/**/+server.ts'], { query: '?raw', import: 'default' }))
			.map((k) => k.replace('../src/routes', '').replace(/\/\+(page\.svelte|server\.ts)$/, '') || '/')
			.map((r) => new RegExp(`^${r.replace(/\[[^\]]+\]/g, '[^/]+')}$`));
		const hrefs = [...input.htmlTemplate.matchAll(/href="([^"]+)"/g)].map((m) => m[1]!.replace(/&amp;/g, '&'));
		expect(hrefs.length).toBeGreaterThan(1);
		for (const href of hrefs) {
			expect(href.startsWith(`${BASE}/`)).toBe(true);
			const path = new URL(href).pathname;
			expect(routes.some((r) => r.test(path)), path).toBe(true);
		}
	});

	it('is stored as account mail, with no contact, and stays out of campaign lists, reports and the review’s email figures', async () => {
		await setConfig({ recipients: [ADMIN_A] });
		const wide = [{ from: '2000-01-01 00:00:00', to: '2100-01-01 00:00:00' }];
		const sendsBefore = await campaignSendRows(db, wide);
		const res = await runReviewEmail(db, testEnv, { now: NOW, build: fakeBuild() });
		expect(res).toMatchObject({ sent: 1 });
		expect(spies.sendBatch).toHaveBeenCalledTimes(1);
		const row = await db
			.prepare(`SELECT id, system_kind, subject, list_id FROM campaigns WHERE system_kind = ? ORDER BY id DESC LIMIT 1`)
			.bind(ACCOUNT_MAIL_KIND)
			.first<{ id: number; system_kind: string; subject: string; list_id: number | null }>();
		expect(row).toMatchObject({ system_kind: ACCOUNT_MAIL_KIND, subject: 'Your week in Howdee CRM: 1 thing needs action', list_id: null });
		const recips = await db.prepare(`SELECT contact_id, email FROM recipients WHERE campaign_id = ?`).bind(row!.id).all<{ contact_id: number | null; email: string }>();
		expect(recips.results).toEqual([{ contact_id: null, email: emailOf(ADMIN_A) }]);
		const log = await sendLogRows(db, parseSendLogFilter(new URLSearchParams({ q: 'Your week in' })), { sort: 'date', dir: 'desc', limit: 100, offset: 0 });
		expect(log.map((r) => r.id)).not.toContain(row!.id);
		const report = await runReport(db, parseReportSpec({ entity: 'campaigns', filters: { match: 'all', rules: [] }, columns: ['subject'], limit: 1000 }), { role: 'admin' });
		expect(report.rows.map((r) => r.subject)).not.toContain(row!.subject);
		expect(await campaignSendRows(db, wide)).toEqual(sendsBefore);
	});
});

describe('#866 the test button and the settings page', () => {
	function event(fields: Record<string, string> | null, user: { id: number; role: string } | null) {
		const url = new URL(`${BASE}/settings/reports`);
		let request: Request;
		if (fields) {
			const body = new FormData();
			for (const [k, v] of Object.entries(fields)) body.set(k, v);
			request = new Request(url, { method: 'POST', body, headers: { origin: BASE } });
		} else request = new Request(url);
		return { request, url, params: {}, platform: { env: testEnv }, locals: { user, authed: !!user } } as never;
	}

	it('the test mails only the clicking admin and does not claim the week', async () => {
		await setConfig({ recipients: [ADMIN_A, ADMIN_B] });
		const deliver = fakeDeliver();
		const res = await sendReviewTest(db, testEnv, ADMIN_C, { now: NOW, deliver: deliver as never, build: fakeBuild() });
		expect(res).toEqual({ ok: true, to: emailOf(ADMIN_C) });
		expect(sentTo(deliver)).toEqual([emailOf(ADMIN_C)]);
		expect((deliver.mock.calls[0]![1] as { subject: string }).subject.startsWith('Test: ')).toBe(true);
		expect(await getReviewEmailRun(db)).toBeNull();
		// The weekly one still goes out.
		const weekly = fakeDeliver();
		expect(await runReviewEmail(db, testEnv, { now: NOW, deliver: weekly as never, build: fakeBuild() })).toMatchObject({ sent: 2 });
		// A member or an unverified admin gets no test.
		const none = fakeDeliver();
		expect((await sendReviewTest(db, testEnv, MEMBER, { now: NOW, deliver: none as never, build: fakeBuild() })).ok).toBe(false);
		expect((await sendReviewTest(db, testEnv, UNVERIFIED_ADMIN, { now: NOW, deliver: none as never, build: fakeBuild() })).ok).toBe(false);
		expect(none).not.toHaveBeenCalled();
	});

	it('the test action sends to the signed-in admin only (through the account-mail path)', async () => {
		const res = (await settingsActions.test!(event({}, { id: ADMIN_B, role: 'admin' }))) as { tested?: string };
		expect(res.tested).toBe(`Sent a test to ${emailOf(ADMIN_B)}.`);
		const to = spies.sendBatch.mock.calls.flatMap((c) => (c[1] as { To: string }[]).map((m) => m.To));
		expect(to).toEqual([emailOf(ADMIN_B)]);
		expect(await getReviewEmailRun(db)).toBeNull();
	});

	it('one test per admin per minute; a second click inside the minute sends nothing', async () => {
		const deliver = fakeDeliver();
		const send = (ms: number) => sendReviewTest(db, testEnv, ADMIN_C, { now: at(ms), deliver: deliver as never, build: fakeBuild() });
		expect(await send(0)).toEqual({ ok: true, to: emailOf(ADMIN_C) });
		const again = await send(30_000);
		expect(again.ok).toBe(false);
		expect(!again.ok && again.error).toContain('less than a minute ago');
		expect(deliver).toHaveBeenCalledTimes(1);
		// Another admin is not held up by it.
		expect((await sendReviewTest(db, testEnv, ADMIN_B, { now: at(30_000), deliver: deliver as never, build: fakeBuild() })).ok).toBe(true);
		expect(await send(61_000)).toEqual({ ok: true, to: emailOf(ADMIN_C) });
		// Reversed arrival: a click computed earlier arrives after a later one stored its stamp.
		expect((await send(60_000)).ok).toBe(false);
		expect(sentTo(deliver)).toEqual([emailOf(ADMIN_C), emailOf(ADMIN_B), emailOf(ADMIN_C)]);
		const later = fakeDeliver();
		const reversed = (ms: number) => sendReviewTest(db, testEnv, ADMIN_A, { now: at(ms), deliver: later as never, build: fakeBuild() });
		expect((await reversed(5_000)).ok).toBe(true);
		const early = await reversed(1_000);
		expect(early.ok).toBe(false);
		expect(later).toHaveBeenCalledTimes(1);
		expect((await reversed(65_000)).ok).toBe(true);
		await db.prepare(`DELETE FROM app_state WHERE key = ?`).bind(`${REVIEW_TEST_KEY_PREFIX}${ADMIN_A}`).run();
		// Through the page: the second click at the same moment gets a plain message.
		const first = (await settingsActions.test!(event({}, { id: ADMIN_A, role: 'admin' }))) as { tested?: string };
		expect(first.tested).toBe(`Sent a test to ${emailOf(ADMIN_A)}.`);
		const second = (await settingsActions.test!(event({}, { id: ADMIN_A, role: 'admin' }))) as { status?: number; data?: { testError?: string } };
		expect(second.status).toBe(400);
		expect(second.data?.testError).toContain('less than a minute ago');
		expect(spies.sendBatch).toHaveBeenCalledTimes(1);
	});

	it('the test is not sent without an absolute site address, and says to set it', async () => {
		const deliver = fakeDeliver();
		for (const baseUrl of ['', '/x', 'https://scheduled.invalid']) {
			expect(await sendReviewTest(db, testEnv, ADMIN_C, { now: NOW, deliver: deliver as never, build: fakeBuild(), baseUrl })).toEqual({ ok: false, error: REVIEW_EMAIL_NO_BASE });
		}
		expect(deliver).not.toHaveBeenCalled();
		// Through the page on an install with no configured address at all.
		const saved = await db
			.prepare(`SELECT key, value FROM app_state WHERE key IN ('custom_domain', ?)`)
			.bind(SEEN_BASE_URL_KEY)
			.all<{ key: string; value: string }>();
		await db.prepare(`DELETE FROM app_state WHERE key IN ('custom_domain', ?)`).bind(SEEN_BASE_URL_KEY).run();
		clearDomainCache();
		try {
			const bare = { ...testEnv, PUBLIC_BASE_URL: undefined };
			const ev = { ...(event({}, { id: ADMIN_A, role: 'admin' }) as object), platform: { env: bare } } as never;
			const res = (await settingsActions.test!(ev)) as { status?: number; data?: { testError?: string } };
			expect(res.status).toBe(400);
			expect(res.data?.testError).toBe(REVIEW_EMAIL_NO_BASE);
			expect(spies.sendBatch).not.toHaveBeenCalled();
			// Refused before the minute is claimed.
			expect(await db.prepare(`SELECT 1 FROM app_state WHERE key = ?`).bind(`${REVIEW_TEST_KEY_PREFIX}${ADMIN_A}`).first()).toBeNull();
		} finally {
			for (const r of saved.results ?? []) await db.prepare(`INSERT INTO app_state (key, value) VALUES (?, ?)`).bind(r.key, r.value).run();
			clearDomainCache();
		}
	});

	it('Save, Add me and Remove are compare-and-set: a change made meanwhile is never overwritten', async () => {
		await setConfig({ recipients: [ADMIN_A] });
		const withDb = (d: D1Database, fields: Record<string, string>, user: { id: number; role: string }) =>
			({ ...(event(fields, user) as object), platform: { env: { ...testEnv, DB: d } } }) as never;
		// Another admin changes it between this read and this write: refused in plain words, theirs stands.
		let n = 0;
		const clash = hookedDb(async (when, sql, args) => {
			if (when === 'before' && isClaimOf(REVIEW_EMAIL_KEY, sql, args)) await setConfig({ hour: 10 + n++, recipients: [ADMIN_C] });
		});
		for (const [name, fields] of [
			['save', { on: '1', weekday: '2', hour: '7' }],
			['addMe', {}],
			['removeRecipient', { user_id: String(ADMIN_C) }]
		] as const) {
			const v = await version();
			const res = (await settingsActions[name]!(withDb(clash, { ...fields, version: v }, { id: ADMIN_A, role: 'admin' }))) as { status?: number; data?: { error?: string } };
			expect(res.status, name).toBe(409);
			expect(res.data?.error).toBe(REVIEW_EMAIL_CONFLICT);
			expect((await getReviewEmailConfig(db)).recipients).toEqual([ADMIN_C]);
		}
	});

	it('a Save from an old page can not turn the email back on; a Save from a current page works', async () => {
		await setConfig({ hour: 8, recipients: [ADMIN_A, ADMIN_B] });
		// A loads the page while it is on.
		const pageA = (await settingsLoad(event(null, { id: ADMIN_A, role: 'admin' }))) as { version: string; cfg: ReviewEmailConfig };
		expect(pageA.cfg.on).toBe(true);
		// B loads it and switches it off.
		const pageB = (await settingsLoad(event(null, { id: ADMIN_B, role: 'admin' }))) as { version: string };
		expect(await settingsActions.save!(event({ weekday: '1', hour: '8', version: pageB.version }, { id: ADMIN_B, role: 'admin' }))).toEqual({ saved: true });
		expect((await getReviewEmailConfig(db)).on).toBe(false);
		const offText = await db.prepare(`SELECT value FROM app_state WHERE key = ?`).bind(REVIEW_EMAIL_KEY).first<{ value: string }>();
		// A changes only the hour on the old page (the switch still shows on) and saves: refused, nothing changes.
		for (const [name, fields] of [
			['save', { on: '1', weekday: '1', hour: '9' }],
			['addMe', {}],
			['removeRecipient', { user_id: String(ADMIN_B) }]
		] as const) {
			const res = (await settingsActions[name]!(event({ ...fields, version: pageA.version }, { id: ADMIN_A, role: 'admin' }))) as { status?: number; data?: { error?: string } };
			expect(res.status, name).toBe(409);
			expect(res.data?.error).toBe(REVIEW_EMAIL_CONFLICT);
		}
		// A form with no version is refused too.
		expect(((await settingsActions.save!(event({ on: '1', weekday: '1', hour: '9' }, { id: ADMIN_A, role: 'admin' }))) as { status?: number }).status).toBe(409);
		expect(await db.prepare(`SELECT value FROM app_state WHERE key = ?`).bind(REVIEW_EMAIL_KEY).first<{ value: string }>()).toEqual(offText);
		// After a reload, A's Save works.
		const fresh = (await settingsLoad(event(null, { id: ADMIN_A, role: 'admin' }))) as { version: string };
		expect(await settingsActions.save!(event({ on: '1', weekday: '1', hour: '9', version: fresh.version }, { id: ADMIN_A, role: 'admin' }))).toEqual({ saved: true });
		expect(await getReviewEmailConfig(db)).toEqual({ on: true, weekday: 1, hour: 9, recipients: [ADMIN_A, ADMIN_B] });
	});

	it('a run row not done reads as in progress for 10 minutes, then as did not finish', async () => {
		const put = async (offsetMs: number, done: boolean) =>
			db
				.prepare(`INSERT OR REPLACE INTO app_state (key, value) VALUES (?, ?)`)
				.bind(REVIEW_EMAIL_RUN_KEY, JSON.stringify({ day: '2026-12-21', at: at(offsetMs).toISOString(), done, sent: 0, skipped: 0, failed: 0, reason: null }))
				.run();
		const state = async () => ((await settingsLoad(event(null, { id: ADMIN_A, role: 'admin' }))) as { runState: string | null }).runState;
		expect(await state()).toBeNull();
		await put(-2 * 60_000, false);
		expect(await state()).toBe('running');
		await put(-11 * 60_000, false);
		expect(await state()).toBe('unfinished');
		await put(-11 * 60_000, true);
		expect(await state()).toBe('done');
	});

	it('members get 403 on the page and on every action', async () => {
		const member = { id: MEMBER, role: 'member' };
		const statusOf = async (fn: () => unknown) => {
			try {
				await fn();
				return 0;
			} catch (e) {
				return isHttpError(e) ? e.status : -1;
			}
		};
		expect(await statusOf(() => settingsLoad(event(null, member)))).toBe(403);
		for (const name of ['save', 'addMe', 'removeRecipient', 'test'] as const) {
			expect(await statusOf(() => settingsActions[name]!(event({ on: '1', weekday: '1', hour: '8', user_id: String(ADMIN_A) }, member)))).toBe(403);
		}
		expect(spies.sendBatch).not.toHaveBeenCalled();
		expect((await getReviewEmailConfig(db)).on).toBe(false);
	});

	it('turning it on lists the admin who did; others add only themselves; an admin removes anyone', async () => {
		expect(await settingsActions.save!(event({ on: '1', weekday: '3', hour: '7', version: await version() }, { id: ADMIN_A, role: 'admin' }))).toEqual({ saved: true });
		expect(await getReviewEmailConfig(db)).toEqual({ on: true, weekday: 3, hour: 7, recipients: [ADMIN_A] });
		// addMe ignores any user id in the form: it adds the signed-in admin.
		await settingsActions.addMe!(event({ user_id: String(ADMIN_C), version: await version() }, { id: ADMIN_B, role: 'admin' }));
		expect((await getReviewEmailConfig(db)).recipients).toEqual([ADMIN_A, ADMIN_B]);
		await settingsActions.removeRecipient!(event({ user_id: String(ADMIN_A), version: await version() }, { id: ADMIN_B, role: 'admin' }));
		expect((await getReviewEmailConfig(db)).recipients).toEqual([ADMIN_B]);
		// Switching off keeps the list; bad values are refused.
		await settingsActions.save!(event({ weekday: '3', hour: '7', version: await version() }, { id: ADMIN_A, role: 'admin' }));
		expect((await getReviewEmailConfig(db)).on).toBe(false);
		const bad = (await settingsActions.save!(event({ on: '1', weekday: '9', hour: '7', version: await version() }, { id: ADMIN_A, role: 'admin' }))) as { status?: number };
		expect(bad.status).toBe(400);
		expect((await getReviewEmailConfig(db)).on).toBe(false);
	});
});
