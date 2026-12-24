// #866 (B5b of #824): the weekly Business review email to admins. OFF BY DEFAULT.
//
// This is a send path on a timer, so every rule leans towards not sending:
//  - Config (app_state `business_review_email`) is one JSON value read by `normalizeReviewEmailConfig`;
//    anything unreadable or out of range is off.
//  - Due only on the chosen local weekday (Settings → Timezone), at or after the chosen local hour,
//    when the last run's day isn't today and the last run is more than 6 days old. A missed hour sends
//    later the same local day, never on a later day.
//  - The week is claimed with one compare-and-set on the run row (`business_review_email_run`)
//    before anything is sent, so two overlapping ticks send once. A failure after the claim never
//    releases it: a week can be missed, never sent twice.
//  - Recipients are re-checked at send time: a user of this app, admin, not disabled, a verified
//    email. Anyone else is skipped and logged. At most REVIEW_EMAIL_MAX_RECIPIENTS. Never a contact.
//  - Each message is the review `buildBusinessReview` gives that recipient, built with their real
//    user row. Recipients who look the same to it (REVIEW_VIEWER_FIELDS) share one build; no findings
//    at all = nothing sent that week, reason recorded.
//  - Just before EACH send the setting and that user's row are read again: switched off = stop,
//    no longer listed / not an enabled verified admin = skipped, a role that no longer matches the
//    build's viewer = that build is not sent to them.
//  - Links use the configured address only (Settings → Domain, PUBLIC_BASE_URL, the address saved
//    at setup), never the request's. None, or one `absoluteBase` refuses = no send: the week is
//    claimed and the reason recorded.
//  - Sent as account mail (`deliverAccountMail`, the invite path): transactional stream, no tracking,
//    no unsubscribe footer, stored with `system_kind = 'account'` and no contact.
// No assistant or MCP tool may import this module (it sends).

import { deliverAccountMail, type AccountEnv, type SendOpts } from './account-tokens';
import { getBranding } from './branding';
import { publicBaseUrl } from './public-url';
import { emailDocument } from './email';
import { getTimezone } from './settings';
import { buildBusinessReview, type BusinessReview, type ReviewInput } from './reports/review';
import { localDayOf, tzOffsetMinutes } from '$lib/contacts-overview';
import { renderReviewEmail } from '$lib/review-email';
import { isEmail } from '$lib/csv';

/** app_state key: the setting (JSON {@link ReviewEmailConfig}). */
export const REVIEW_EMAIL_KEY = 'business_review_email';
/** app_state key: the last weekly run (JSON {@link ReviewEmailRun}); the compare-and-set claim lives here. */
export const REVIEW_EMAIL_RUN_KEY = 'business_review_email_run';
/** Hard cap on recipients per run. */
export const REVIEW_EMAIL_MAX_RECIPIENTS = 20;
/** A week is never sent less than this many days after the last run (time zone or day changes). */
export const REVIEW_EMAIL_MIN_GAP_DAYS = 6;
/** The range the email covers. */
export const REVIEW_EMAIL_RANGE = '7d' as const;
/** Stored recipient ids are capped here on read (the send cap is REVIEW_EMAIL_MAX_RECIPIENTS). */
const STORED_RECIPIENTS_MAX = 100;
/**
 * The user fields `buildBusinessReview` reads. Recipients equal on these share one build. A test
 * reads every field the real function touches and fails when it reads one not listed here.
 */
export const REVIEW_VIEWER_FIELDS = ['role'] as const;
/** app_state key prefix: the last "Send me a test now" per admin (one per minute). */
export const REVIEW_TEST_KEY_PREFIX = 'business_review_email_test:';
/** One test per admin per this many milliseconds. */
export const REVIEW_TEST_GAP_MS = 60_000;
/** Shown when a settings write lost twice to another admin's. */
export const REVIEW_EMAIL_CONFLICT = 'This was changed by someone else. Try again.';
/** Shown (and recorded) when no absolute site address can be found for the links. */
export const REVIEW_EMAIL_NO_BASE = 'Set the site address first (Settings, Domain): without it the links in the email would not work.';

export const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;

export type ReviewEmailConfig = {
	on: boolean;
	/** 1 = Monday … 7 = Sunday. */
	weekday: number;
	/** Local hour, 0–23. */
	hour: number;
	/** User ids, in the order they were added. */
	recipients: number[];
};

export const DEFAULT_REVIEW_EMAIL: ReviewEmailConfig = { on: false, weekday: 1, hour: 8, recipients: [] };

export type ReviewEmailRun = {
	/** The local day ('YYYY-MM-DD') the run was claimed for. */
	day: string;
	/** When it was claimed (ISO). */
	at: string;
	done: boolean;
	sent: number;
	skipped: number;
	failed: number;
	/** Why nothing (or not everything) was sent, in plain words. */
	reason: string | null;
};

function isWeekday(n: unknown): n is number {
	return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 7;
}

function isHour(n: unknown): n is number {
	return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 23;
}

/** The stored setting, validated. Anything unreadable or out of range = off (with defaults). */
export function normalizeReviewEmailConfig(raw: unknown): ReviewEmailConfig {
	let value = raw;
	if (typeof value === 'string') {
		try {
			value = JSON.parse(value);
		} catch {
			return { ...DEFAULT_REVIEW_EMAIL };
		}
	}
	if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...DEFAULT_REVIEW_EMAIL };
	const v = value as Record<string, unknown>;
	const weekday = isWeekday(v.weekday) ? v.weekday : null;
	const hour = isHour(v.hour) ? v.hour : null;
	const list = Array.isArray(v.recipients) ? v.recipients : [];
	const recipients: number[] = [];
	for (const id of list) {
		if (typeof id === 'number' && Number.isInteger(id) && id > 0 && !recipients.includes(id)) recipients.push(id);
		if (recipients.length >= STORED_RECIPIENTS_MAX) break;
	}
	const ok = v.on === true && weekday !== null && hour !== null;
	return {
		on: ok,
		weekday: weekday ?? DEFAULT_REVIEW_EMAIL.weekday,
		hour: hour ?? DEFAULT_REVIEW_EMAIL.hour,
		recipients
	};
}

function parseRun(raw: string | null): ReviewEmailRun | null {
	if (!raw) return null;
	try {
		const v = JSON.parse(raw) as Partial<ReviewEmailRun>;
		if (!v || typeof v !== 'object' || typeof v.day !== 'string' || typeof v.at !== 'string') return null;
		return {
			day: v.day,
			at: v.at,
			done: v.done === true,
			sent: Number(v.sent) || 0,
			skipped: Number(v.skipped) || 0,
			failed: Number(v.failed) || 0,
			reason: typeof v.reason === 'string' ? v.reason : null
		};
	} catch {
		return null;
	}
}

async function readValue(db: D1Database, key: string): Promise<string | null> {
	const row = await db.prepare(`SELECT value FROM app_state WHERE key = ?`).bind(key).first<{ value: string | null }>();
	return row?.value ?? null;
}

export async function getReviewEmailConfig(db: D1Database): Promise<ReviewEmailConfig> {
	return normalizeReviewEmailConfig(await readValue(db, REVIEW_EMAIL_KEY));
}

export async function saveReviewEmailConfig(db: D1Database, cfg: ReviewEmailConfig): Promise<void> {
	// Stored as read back: a value the reader would turn off is stored off.
	const clean = normalizeReviewEmailConfig({ ...cfg });
	await db
		.prepare(
			`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, datetime('now'))
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
		)
		.bind(REVIEW_EMAIL_KEY, JSON.stringify(clean))
		.run();
}

/** The version of a stored setting text (what the page holds in a hidden field): a short SHA-256. */
export async function reviewEmailVersionOf(raw: string | null): Promise<string> {
	const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`v1:${raw ?? ''}`)));
	return [...bytes.slice(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The stored setting and its version, read once. */
export async function getReviewEmailState(db: D1Database): Promise<{ cfg: ReviewEmailConfig; version: string }> {
	const raw = await readValue(db, REVIEW_EMAIL_KEY);
	return { cfg: normalizeReviewEmailConfig(raw), version: await reviewEmailVersionOf(raw) };
}

/**
 * Read, change and write the setting as one compare-and-set on the stored text, so two admins at
 * once never lose a change: the write lands only if the value is still what was read. With
 * `expected` (the version the page was loaded with), a stored setting of any other version is a
 * conflict and nothing changes, so a Save from an old page never undoes a newer change. Without
 * it, a lost race is read and tried once more. A loss returns `conflict`.
 */
export async function updateReviewEmailConfig(
	db: D1Database,
	change: (cfg: ReviewEmailConfig) => ReviewEmailConfig,
	opts: { expected?: string } = {}
): Promise<{ ok: true; cfg: ReviewEmailConfig } | { ok: false; conflict: true }> {
	for (let attempt = 0; attempt < 2; attempt++) {
		const raw = await readValue(db, REVIEW_EMAIL_KEY);
		if (opts.expected !== undefined && (await reviewEmailVersionOf(raw)) !== opts.expected) return { ok: false, conflict: true };
		const current = normalizeReviewEmailConfig(raw);
		const next = normalizeReviewEmailConfig({ ...change(current) });
		const text = JSON.stringify(next);
		if (raw !== null && text === JSON.stringify(current)) return { ok: true, cfg: next };
		const res = await db
			.prepare(
				`INSERT INTO app_state (key, value, updated_at) VALUES (?1, ?2, datetime('now'))
				 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
				 WHERE app_state.value IS ?3`
			)
			.bind(REVIEW_EMAIL_KEY, text, raw)
			.run();
		if (Number(res.meta?.changes ?? 0) === 1) return { ok: true, cfg: next };
	}
	return { ok: false, conflict: true };
}

/**
 * The origin of `base` (scheme, host and port; never the raw input) when it can carry links in an
 * email, else null. Refused: blank or relative, not http(s), a username or password, a single-label
 * host (`intranet`, `[::1]`), `localhost` / `*.localhost`, `127.*`, `0.0.0.0` and `.invalid` hosts
 * (the internal tick origin is `https://scheduled.invalid`).
 */
export function absoluteBase(base: string | null | undefined): string | null {
	const s = (base ?? '').trim();
	if (!s) return null;
	let u: URL;
	try {
		u = new URL(s);
	} catch {
		return null;
	}
	if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
	if (u.username || u.password) return null;
	const host = u.hostname.toLowerCase().replace(/\.$/, '');
	if (!host || !host.includes('.') || host.startsWith('[')) return null;
	if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.invalid')) return null;
	if (/^127\./.test(host) || host === '0.0.0.0') return null;
	return u.origin;
}

/**
 * The links' base: `opts.baseUrl` when given (tests), else the configured address only (Settings →
 * Domain, PUBLIC_BASE_URL, the address saved at setup). Never the request's own origin: the
 * heartbeat reaches the tick at an internal address. Then `absoluteBase`.
 */
async function resolveBase(db: D1Database, env: AccountEnv, opts: SendOpts): Promise<string | null> {
	return absoluteBase(opts.baseUrl !== undefined ? opts.baseUrl : await publicBaseUrl(db, env));
}

export async function getReviewEmailRun(db: D1Database): Promise<ReviewEmailRun | null> {
	return parseRun(await readValue(db, REVIEW_EMAIL_RUN_KEY));
}

/** Local day, ISO weekday (1 = Monday) and local hour of `now` in `zone`. */
export function localClock(now: Date, zone: string): { day: string; weekday: number; hour: number } {
	const ms = now.getTime();
	const day = localDayOf(ms, zone);
	const js = new Date(`${day}T00:00:00Z`).getUTCDay();
	const hour = new Date(ms + tzOffsetMinutes(zone, now) * 60_000).getUTCHours();
	return { day, weekday: js === 0 ? 7 : js, hour };
}

/**
 * Whether the weekly email is due at `now`: on, the chosen local weekday, at or after the chosen local
 * hour, and this week's not sent (the last run's day isn't today or later, and it is more than
 * REVIEW_EMAIL_MIN_GAP_DAYS old). Never on a later day than the chosen one.
 */
export function reviewEmailDue(cfg: ReviewEmailConfig, run: ReviewEmailRun | null, now: Date, zone: string): { due: boolean; day: string } {
	const clock = localClock(now, zone);
	if (!cfg.on || !clock.day) return { due: false, day: clock.day };
	if (clock.weekday !== cfg.weekday || clock.hour < cfg.hour) return { due: false, day: clock.day };
	if (run) {
		if (run.day >= clock.day) return { due: false, day: clock.day };
		const last = Date.parse(run.at);
		// An unreadable stamp counts as recent: when in doubt, don't send.
		if (!Number.isFinite(last) || now.getTime() - last < REVIEW_EMAIL_MIN_GAP_DAYS * 86_400_000) return { due: false, day: clock.day };
	}
	return { due: true, day: clock.day };
}

export type RecipientRow = { id: number; email: string | null; role: string; disabled_at: string | null; email_verified_at: string | null };

/** The recipient's own user row as the review's viewer (its role narrowed to the type). */
export function viewerOf(row: RecipientRow): RecipientRow & { role: 'admin' | 'member' } {
	return { ...row, role: row.role === 'admin' ? 'admin' : 'member' };
}

/** Recipients with the same key look the same to `buildBusinessReview`. */
export function viewerKey(row: RecipientRow): string {
	const v = viewerOf(row);
	return JSON.stringify(REVIEW_VIEWER_FIELDS.map((f) => v[f]));
}

/** Why a listed user isn't mailed (null = they may be). */
export function recipientProblem(u: RecipientRow | undefined): string | null {
	if (!u) return 'no such user';
	if (u.role !== 'admin') return 'not an admin';
	if (u.disabled_at) return 'disabled';
	const email = (u.email ?? '').trim();
	if (!email || !isEmail(email)) return 'no email address';
	if (!u.email_verified_at) return 'email not verified';
	return null;
}

/** The listed users as they are now (one statement; the ids bound as one JSON array). */
export async function loadRecipientRows(db: D1Database, ids: number[]): Promise<Map<number, RecipientRow>> {
	if (!ids.length) return new Map();
	const { results } = await db
		.prepare(
			`SELECT id, email, role, disabled_at, email_verified_at FROM users
			 WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`
		)
		.bind(JSON.stringify(ids))
		.all<RecipientRow>();
	return new Map((results ?? []).map((r) => [Number(r.id), r]));
}

export type ReviewEmailOpts = SendOpts & {
	now?: Date;
	/** Test seam: defaults to buildBusinessReview. */
	build?: (db: D1Database, input: ReviewInput) => Promise<BusinessReview>;
};

export type ReviewEmailResult =
	| { off: true }
	| { due: false }
	| { claimed: false }
	| { day: string; sent: number; skipped: number; failed: number; reason: string | null };

/** A provider error can echo the address back; the log never carries one. */
function noAddress(s: string): string {
	return s.replace(/[^\s@<>"']+@[^\s@<>"']+/g, '[address]');
}

async function sendOne(
	db: D1Database,
	env: AccountEnv,
	to: string,
	review: BusinessReview,
	zone: string,
	opts: ReviewEmailOpts,
	baseUrl: string,
	subjectPrefix = ''
): Promise<{ ok: true } | { ok: false; error: string }> {
	const { appName } = await getBranding(db);
	return await deliverAccountMail(
		db,
		env,
		{
			to,
			build: (baseUrl) => {
				const msg = renderReviewEmail(review, { appName, baseUrl, zone });
				return { subject: `${subjectPrefix}${msg.subject}`, html: emailDocument(msg.html), text: msg.text };
			}
		},
		{ baseUrl, deliver: opts.deliver }
	);
}

/**
 * The weekly job (heartbeat tick). Off → nothing read but the setting. Due → claim the week, then
 * one message per eligible admin. Never throws for one recipient; the claim is never released.
 */
export async function runReviewEmail(db: D1Database, env: AccountEnv, opts: ReviewEmailOpts = {}): Promise<ReviewEmailResult> {
	const cfg = await getReviewEmailConfig(db);
	if (!cfg.on) return { off: true };
	const now = opts.now ?? new Date(Date.now());
	const zone = await getTimezone(db);
	const runRaw = await readValue(db, REVIEW_EMAIL_RUN_KEY);
	const { due, day } = reviewEmailDue(cfg, parseRun(runRaw), now, zone);
	if (!due) return { due: false };

	// Claim the week: only if the run row is still exactly what was read.
	const claimed: ReviewEmailRun = { day, at: now.toISOString(), done: false, sent: 0, skipped: 0, failed: 0, reason: null };
	const claimValue = JSON.stringify(claimed);
	const claim = await db
		.prepare(
			`INSERT INTO app_state (key, value, updated_at) VALUES (?1, ?2, datetime('now'))
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
			 WHERE app_state.value IS ?3`
		)
		.bind(REVIEW_EMAIL_RUN_KEY, claimValue, runRaw)
		.run();
	if (Number(claim.meta?.changes ?? 0) !== 1) return { claimed: false };

	let sent = 0;
	let skipped = 0;
	let failed = 0;
	const reasons: string[] = [];
	try {
		// Read the setting again after the claim: a change made meanwhile (switched off, someone
		// removed) is honoured.
		const latest = await getReviewEmailConfig(db);
		if (!latest.on) reasons.push('The email was switched off before it was sent.');
		const listed = latest.on ? latest.recipients : [];
		const rows = await loadRecipientRows(db, listed);
		const eligible: RecipientRow[] = [];
		for (const id of listed) {
			const row = rows.get(id);
			const problem = recipientProblem(row);
			if (problem) {
				skipped++;
				console.error(`Weekly business review: user ${id} skipped (${problem})`);
				continue;
			}
			if (eligible.length >= REVIEW_EMAIL_MAX_RECIPIENTS) {
				skipped++;
				console.error(`Weekly business review: user ${id} skipped (over the limit of ${REVIEW_EMAIL_MAX_RECIPIENTS})`);
				continue;
			}
			eligible.push(row!);
		}
		if (latest.on && !eligible.length) reasons.push('Nobody listed can receive it (each must be an admin, not disabled, with a verified email).');
		const baseUrl = eligible.length ? await resolveBase(db, env, opts) : null;
		if (eligible.length && !baseUrl) {
			skipped += eligible.length;
			reasons.push(REVIEW_EMAIL_NO_BASE);
			console.error('Weekly business review: nothing sent, no absolute site address for the links');
		}
		// Each review is built with the recipient's own user row. Recipients who look the same to
		// buildBusinessReview (REVIEW_VIEWER_FIELDS) share one build.
		const builds = new Map<string, BusinessReview | null>();
		let buildFailed = false;
		let noFindings = false;
		let stopped = false;
		let handled = 0;
		for (const r of baseUrl ? eligible : []) {
			handled++;
			const key = viewerKey(r);
			if (!builds.has(key)) {
				try {
					builds.set(key, await (opts.build ?? buildBusinessReview)(db, { now, zone, range: REVIEW_EMAIL_RANGE, user: viewerOf(r) }));
				} catch (err) {
					builds.set(key, null);
					buildFailed = true;
					console.error('Weekly business review: the review could not be built', err);
				}
			}
			const review = builds.get(key) ?? null;
			if (!review) {
				failed++;
				continue;
			}
			if (review.findings.length === 0) {
				noFindings = true;
				skipped++;
				continue;
			}
			// Just before this send: the setting and this user as they are now.
			const current = await getReviewEmailConfig(db);
			if (!current.on) {
				stopped = true;
				break;
			}
			if (!current.recipients.includes(r.id)) {
				skipped++;
				console.error(`Weekly business review: user ${r.id} skipped (removed from the list during the run)`);
				continue;
			}
			const fresh = (await loadRecipientRows(db, [r.id])).get(r.id);
			const problem = recipientProblem(fresh);
			if (problem) {
				skipped++;
				console.error(`Weekly business review: user ${r.id} skipped (${problem}, changed during the run)`);
				continue;
			}
			if (viewerKey(fresh!) !== key) {
				skipped++;
				console.error(`Weekly business review: user ${r.id} skipped (changed since the review was built)`);
				continue;
			}
			try {
				const res = await sendOne(db, env, fresh!.email!.trim(), review, zone, opts, baseUrl!);
				if (res.ok) sent++;
				else {
					failed++;
					console.error(`Weekly business review: not sent to user ${r.id}: ${noAddress(res.error).slice(0, 200)}`);
				}
			} catch (err) {
				failed++;
				console.error(`Weekly business review: not sent to user ${r.id}: ${noAddress(err instanceof Error ? err.message : String(err)).slice(0, 200)}`);
			}
		}
		if (stopped) {
			// This recipient and everyone after them.
			skipped += eligible.length - handled + 1;
			reasons.push('The email was switched off during the run, so the rest were not sent.');
			console.error('Weekly business review: switched off during the run, the rest not sent');
		}
		if (buildFailed) reasons.push('The review could not be built.');
		if (noFindings) reasons.push('The review had no findings this week, so nothing was sent.');
		if (failed && !buildFailed) reasons.push(`${failed} could not be sent (see the logs).`);
	} catch (err) {
		console.error('Weekly business review: the run failed', err);
		reasons.push('The run failed (see the logs).');
	}
	const result = { day, sent, skipped, failed, reason: reasons.join(' ') || null };
	try {
		const done: ReviewEmailRun = { ...claimed, done: true, sent, skipped, failed, reason: result.reason };
		await db
			.prepare(`UPDATE app_state SET value = ?, updated_at = datetime('now') WHERE key = ? AND value IS ?`)
			.bind(JSON.stringify(done), REVIEW_EMAIL_RUN_KEY, claimValue)
			.run();
	} catch (err) {
		console.error('Weekly business review: the run could not be recorded', err);
	}
	return result;
}

/**
 * "Send me a test now": this week's review to `userId` only, if they may receive it (admin, not
 * disabled, verified email), built with their own user row. Never reads or writes the run row, so
 * the week isn't claimed. No absolute site address = not sent. One test per admin per minute,
 * claimed with a compare-and-set on `REVIEW_TEST_KEY_PREFIX<id>` before the send: a request wins only
 * when no stamp exists or the stored one is more than a minute before this request's time (a stamp
 * later than it, from a request that arrived first, blocks). The address is the configured one only,
 * as for the weekly send.
 */
export async function sendReviewTest(
	db: D1Database,
	env: AccountEnv,
	userId: number,
	opts: ReviewEmailOpts = {}
): Promise<{ ok: true; to: string } | { ok: false; error: string }> {
	const rows = await loadRecipientRows(db, [userId]);
	const row = rows.get(userId);
	const problem = recipientProblem(row);
	if (problem) return { ok: false, error: `Can't send you a test: ${problem}.` };
	const baseUrl = await resolveBase(db, env, opts);
	if (!baseUrl) return { ok: false, error: REVIEW_EMAIL_NO_BASE };
	const now = opts.now ?? new Date(Date.now());
	const claim = await db
		.prepare(
			`INSERT INTO app_state (key, value, updated_at) VALUES (?1, ?2, datetime('now'))
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
			 WHERE app_state.value IS NULL OR app_state.value <= ?3`
		)
		.bind(`${REVIEW_TEST_KEY_PREFIX}${userId}`, now.toISOString(), new Date(now.getTime() - REVIEW_TEST_GAP_MS).toISOString())
		.run();
	if (Number(claim.meta?.changes ?? 0) !== 1) return { ok: false, error: 'You sent a test less than a minute ago. Wait a minute and try again.' };
	const zone = await getTimezone(db);
	const review = await (opts.build ?? buildBusinessReview)(db, { now, zone, range: REVIEW_EMAIL_RANGE, user: viewerOf(row!) });
	const to = row!.email!.trim();
	const res = await sendOne(db, env, to, review, zone, opts, baseUrl, 'Test: ');
	return res.ok ? { ok: true, to } : { ok: false, error: res.error };
}
