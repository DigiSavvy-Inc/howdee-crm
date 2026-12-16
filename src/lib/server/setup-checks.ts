// #609: Settings → Setup — what a working install needs, and what is still missing.
//
// Three groups: required (local reads only), Postmark (the active sending provider's own checks,
// #700 — for Postmark, its API with the server token) and optional (one row per optional integration from the #605 table). A row is
// `ready`, `attention` (needs fixing) or `optional` (optional and not set up). Secrets are
// only ever reported as set / not set: no value, prefix or length reaches a row.
//
// `localRequiredAttention` is the cheap, network-free part the dashboard uses for its admin
// notice, so the dashboard never calls Postmark.

import { isEmail } from '$lib/csv';
import { secretRow, ZOHO_ORG_KEY, ZOHO_PROVIDER } from './integrations/secrets';
import { ANTHROPIC_PROVIDER, OPENAI_SECRET_PROVIDER } from './ai/key';
import { appSecretInfo, type AppSecretInfo } from './app-secrets';
import { mailSetup, postmarkCheckRows, resendCheckRows, webhookMatches } from './mail';
import { resolveMailCredentials } from './mail/config';
import { CLOCK_KEY, SENDS_SKIPPED_KEY, SKIP_KEY, TICK_SKIPPED_NO_PUBLIC_URL, TICK_SKIPPED_NO_SENDING } from './internal-tick';
import { sendingUnconfigured } from './db';
import { SEEN_BASE_URL_KEY } from './public-url';
import { FINISH_SETUP_FROM, FINISH_SETUP_SENDING } from '$lib/finish-setup';
import { allowlistNotice, allowlistStatus } from '$lib/recipient-allowlist';

/** #770: `cleanup` = housekeeping (something left over that can be removed). Never counted. */
export type SetupState = 'ready' | 'attention' | 'optional' | 'cleanup';
export type SetupGroup = 'required' | 'postmark' | 'optional';

export type SetupCheck = {
	id: string;
	group: SetupGroup;
	/** What the row is for, in plain words (#770). */
	label: string;
	/** The secret, variable or binding behind it, shown as small secondary text (#770). */
	name?: string;
	state: SetupState;
	/** What was found — never a secret value. */
	detail: string;
	/** One line on how to fix it (only when not ready). #770: in the app first (with `href`), then
	 *  the Cloudflare dashboard clicks, then a terminal command last — never a command alone. */
	fix?: string;
	/** The settings page that covers it. */
	href?: string;
};

export type SetupReport = {
	checks: SetupCheck[];
	/** #770: required and sending-provider rows that need attention. Optional and housekeeping
	 *  rows never count. */
	attention: number;
};

/** #770: where secrets and variables live in the Cloudflare dashboard. */
export const CF_VARIABLES = 'Workers & Pages, this Worker, Settings, Variables and Secrets';

/** #770: a row that only Cloudflare can change says so, then the dashboard clicks. */
export const CLOUDFLARE_ONLY = 'Set in Cloudflare, not in this app';

/** #770: the fix line for a secret / variable that only Cloudflare can set. */
export function cloudflareOnlyFix(what: string, command?: string): string {
	return `${CLOUDFLARE_ONLY}: ${CF_VARIABLES}, add ${what}.${command ? ` From a terminal: ${command}.` : ''}`;
}

/** A heartbeat tick older than this many minutes counts as stale (the cron runs every minute). */
export const TICK_STALE_MINUTES = 10;

/**
 * The newest file in `migrations/`, baked in at build time by the `define` in vite.config.ts
 * and vitest.config.ts. Null when the build didn't define it.
 */
export function expectedMigration(): string | null {
	return typeof __LATEST_MIGRATION__ === 'string' && __LATEST_MIGRATION__ ? __LATEST_MIGRATION__ : null;
}

type AnyEnv = Record<string, unknown> | undefined | null;

function str(env: AnyEnv, name: string): string {
	const v = env?.[name];
	return typeof v === 'string' ? v.trim() : '';
}

function isSet(env: AnyEnv, name: string): boolean {
	return str(env, name) !== '';
}

/** A real From address: valid, and not a placeholder on example.com / .org / .net. */
export function usableFrom(value: string | null | undefined): boolean {
	const v = (value ?? '').trim().toLowerCase();
	if (!v || !isEmail(v)) return false;
	const domain = v.split('@')[1] ?? '';
	return !/(^|\.)example\.(com|org|net)$/.test(domain);
}

async function appState(db: D1Database, key: string): Promise<{ value: string | null; updated_at: string | null } | null> {
	return db.prepare(`SELECT value, updated_at FROM app_state WHERE key = ?`).bind(key).first<{ value: string | null; updated_at: string | null }>();
}

async function hasSecretRow(db: D1Database, provider: string): Promise<boolean> {
	try {
		return !!(await secretRow(db, provider));
	} catch {
		return false;
	}
}

// ---------------------------------------------------------------------------------------
// Required (local)

export async function migrationsCheck(db: D1Database, expected = expectedMigration()): Promise<SetupCheck> {
	const base = { id: 'migrations', group: 'required' as const, label: 'Database up to date', name: 'D1 migrations' };
	let applied: string | null = null;
	try {
		applied = (await db.prepare('SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1').first<{ name: string }>())?.name ?? null;
	} catch {
		applied = null;
	}
	const fix =
		'A deploy applies them, not this app. In Cloudflare: Workers & Pages, this Worker, Deployments, then run the latest build again (Workers Builds runs the deploy, which applies the migrations first). From a terminal: `npm run deploy`, or `npx wrangler d1 migrations apply <database> --remote`.';
	if (!applied) return { ...base, state: 'attention', detail: 'No migrations have been applied to this database.', fix };
	if (!expected) return { ...base, state: 'ready', detail: `Latest applied: ${applied}.` };
	if (applied === expected) return { ...base, state: 'ready', detail: `Up to date (${applied}).` };
	// Names start with a zero-padded number, so a plain compare orders them.
	if (applied > expected) return { ...base, state: 'ready', detail: `Latest applied: ${applied} (newer than this build's ${expected}).` };
	return { ...base, state: 'attention', detail: `Behind: latest applied is ${applied}, this build expects ${expected}.`, fix };
}

function bindingCheck(env: AnyEnv): SetupCheck {
	const bound = !!env?.MEDIA;
	return {
		id: 'media',
		group: 'required',
		label: 'File storage for images and backups',
		name: 'R2 binding MEDIA',
		state: bound ? 'ready' : 'attention',
		detail: bound ? 'Bound.' : 'Not bound.',
		fix: bound
			? undefined
			: `${CLOUDFLARE_ONLY}: Workers & Pages, this Worker, Settings, Bindings, add an R2 bucket binding named MEDIA. From a terminal: add an \`r2_buckets\` entry with binding \`MEDIA\` to wrangler.jsonc and deploy.`
	};
}

function secretCheck(env: AnyEnv, name: string, label: string, fix: string): SetupCheck {
	const set = isSet(env, name);
	return {
		id: name.toLowerCase(),
		group: 'required',
		label,
		name,
		state: set ? 'ready' : 'attention',
		detail: set ? 'Set.' : 'Not set.',
		fix: set ? undefined : fix
	};
}

async function defaultFromCheck(db: D1Database, env: AnyEnv): Promise<SetupCheck> {
	const base = { id: 'default_from', group: 'required' as const, label: 'Default From address', name: 'POSTMARK_FROM', href: '/settings' };
	const stored = (await appState(db, 'default_from'))?.value?.trim() || '';
	if (usableFrom(stored)) return { ...base, state: 'ready', detail: `Settings → General: ${stored}.` };
	const pmFrom = str(env, 'POSTMARK_FROM');
	if (usableFrom(pmFrom)) return { ...base, state: 'ready', detail: `POSTMARK_FROM in wrangler.jsonc: ${pmFrom}.` };
	return {
		...base,
		state: 'attention',
		detail: pmFrom ? `POSTMARK_FROM is a placeholder (${pmFrom}) and Settings has no Default From.` : 'Neither Settings → General nor POSTMARK_FROM has a From address.',
		fix: 'Set it in the setup wizard (step 1) or Settings → General. Use an address on a domain your sending provider has verified. Until one is set, sends are refused with "Finish setup". POSTMARK_FROM in wrangler.jsonc works too.'
	};
}

/** The last tick: when, how long ago, and which clock ran it (#729: `cron` = the app's own Cron
 *  Trigger, `http` = the CRON_KEY endpoint; null for ticks recorded before #729). The clock has its
 *  own key (CLOCK_KEY), so a long or cut-off `last_tick` summary never hides it. */
async function lastTick(db: D1Database): Promise<{ at: string; age: number; clock: 'cron' | 'http' | 'test' | null } | null> {
	const row = await db
		.prepare(
			`SELECT t.updated_at, CAST((julianday('now') - julianday(t.updated_at)) * 1440 AS INTEGER) AS age, c.value AS clock
			 FROM app_state t LEFT JOIN app_state c ON c.key = ?
			 WHERE t.key = 'last_tick'`
		)
		.bind(CLOCK_KEY)
		.first<{ updated_at: string | null; age: number | null; clock: string | null }>();
	if (!row?.updated_at) return null;
	const clock = row.clock === 'cron' || row.clock === 'http' || row.clock === 'test' ? row.clock : null;
	return { at: row.updated_at, age: row.age ?? 0, clock };
}

/** #731: a new install that uses the built-in clock simply hasn't ticked yet. Said first, before
 *  any advice about `triggers.crons`, CRON_KEY or the heartbeat Worker. #732: Cloudflare can take
 *  up to 15 minutes to start a new schedule (measured: 8 minutes on a fresh account). */
export const FIRST_TICK_NOTE =
	'The built-in clock runs once a minute. On Cloudflare a new schedule can take up to 15 minutes to start after the first deploy.';

const CLOCK_TEXT = { cron: ' by the built-in clock', http: ' by the heartbeat endpoint', test: ' by a test run (Run the engine now), not by a clock' } as const;

export async function heartbeatCheck(db: D1Database): Promise<SetupCheck> {
	const base = { id: 'heartbeat', group: 'required' as const, label: 'Background clock', name: 'last tick' };
	const tick = await lastTick(db);
	const fix =
		'Not in this app. In Cloudflare: Workers & Pages, this Worker, Settings, Trigger Events, add a Cron Trigger that runs every minute. From a terminal: add `triggers.crons` to wrangler.jsonc (the built-in clock; `npm run build` adds the handler) and deploy, or deploy the heartbeat Worker (heartbeat/) with the same CRON_KEY as this Worker; see heartbeat/README.md.';
	if (!tick) return { ...base, state: 'attention', detail: 'The heartbeat has never ticked.', fix: `${FIRST_TICK_NOTE} If it still says this after that: ${fix}` };
	const detail = `Last tick ${tick.at} UTC (${tick.age} min ago)${tick.clock ? CLOCK_TEXT[tick.clock] : ''}.`;
	if (tick.age > TICK_STALE_MINUTES) return { ...base, state: 'attention', detail, fix };
	return { ...base, state: 'ready', detail };
}

/** #729: CRON_KEY only gates the HTTP tick endpoint (the heartbeat Worker, manual runs). With the
 *  built-in clock ticking it isn't needed, so "not set" is fine once that clock has ticked recently.
 *  /api/health still needs it (its only key). */
async function cronKeyCheck(db: D1Database, env: AnyEnv): Promise<SetupCheck> {
	const check = secretCheck(
		env,
		'CRON_KEY',
		'Background clock key',
		`Not needed when the built-in clock runs the tick, except for /api/health. ${CLOUDFLARE_ONLY}: ${CF_VARIABLES}, add CRON_KEY here and on the heartbeat Worker, with the same value. From a terminal: \`npx wrangler secret put CRON_KEY\` on both.`
	);
	if (check.state === 'ready') return check;
	const tick = await lastTick(db);
	if (tick?.clock === 'cron' && tick.age <= TICK_STALE_MINUTES)
		return { ...check, state: 'ready', detail: 'Not set. Not needed: the built-in clock runs the tick (/api/health still needs it).', fix: undefined };
	if (!tick)
		return {
			...check,
			fix: `${FIRST_TICK_NOTE} After that this row turns ready by itself (only /api/health still needs CRON_KEY). If you use the heartbeat Worker instead: ${CF_VARIABLES}, add CRON_KEY here and on that Worker, with the same value (from a terminal: \`npx wrangler secret put CRON_KEY\`).`
		};
	return check;
}

/** #729: the built-in clock ran nothing because the app has no public address (its links would
 *  point at the internal origin). #731: the origin recorded at first-admin creation (or chosen in
 *  the setup wizard, `public_base_url_seen`) counts as that address, so this row only shows while
 *  none of the three is set. */
async function publicUrlCheck(db: D1Database, env: AnyEnv): Promise<SetupCheck | null> {
	const skip = await appState(db, SKIP_KEY);
	if (skip?.value !== TICK_SKIPPED_NO_PUBLIC_URL) return null;
	if (isSet(env, 'PUBLIC_BASE_URL') || (await appState(db, 'custom_domain'))?.value?.trim() || (await appState(db, SEEN_BASE_URL_KEY))?.value?.trim()) return null;
	return {
		id: 'public_url',
		group: 'required',
		label: "App's public address",
		name: 'PUBLIC_BASE_URL',
		state: 'attention',
		detail: `The built-in clock skipped its tick at ${skip.updated_at ?? '?'} UTC: no public address is set, so unsubscribe and tracking links could not be built. Nothing was sent.`,
		fix: `Open the setup wizard's first step at the app's own address and choose “Use this address for links”, or set the address in Settings → Domain, then wait a minute. In Cloudflare: ${CF_VARIABLES}, add PUBLIC_BASE_URL (or set it in wrangler.jsonc).`,
		href: '/settings/setup?wizard=address'
	};
}

/** #731: the last tick skipped every job that sends email because the provider resolution found no
 *  sending credentials (housekeeping still ran). Only listed while that is still true, decided the
 *  same provider-aware way as the tick (`providerFor`, through `mailSetup`). */
async function sendsSkippedCheck(db: D1Database, env: AnyEnv): Promise<SetupCheck | null> {
	const skip = await appState(db, SENDS_SKIPPED_KEY);
	if (skip?.value !== TICK_SKIPPED_NO_SENDING) return null;
	const { provider, creds } = await mailSetup(db, env);
	if (!sendingUnconfigured(provider, creds)) return null;
	return {
		id: 'tick_no_sending',
		group: 'required',
		label: 'Scheduled work',
		state: 'attention',
		detail: `The last tick (${skip.updated_at ?? '?'} UTC) sent nothing: no sending provider is connected yet. Scheduled campaigns stay scheduled and automation emails wait; housekeeping (backups, scoring, engagement, pruning) still runs.`,
		fix: 'Paste the token in Settings → Sending (or the setup wizard), then wait a minute.',
		href: '/settings/setup?wizard=sending'
	};
}

/** #731: automation emails held by a "Finish setup" hold right now (active passes whose last_error
 *  is one of the two messages). Counts only; a held pass fails after 24 hours (automations.ts). */
async function setupHoldsCheck(db: D1Database): Promise<SetupCheck | null> {
	const rows = await db
		.prepare(`SELECT last_error AS reason, COUNT(*) AS n FROM automation_enrollments WHERE status = 'active' AND last_error IN (?, ?) GROUP BY last_error`)
		.bind(FINISH_SETUP_FROM, FINISH_SETUP_SENDING)
		.all<{ reason: string; n: number }>();
	const count = (reason: string) => rows.results.find((r) => r.reason === reason)?.n ?? 0;
	const noFrom = count(FINISH_SETUP_FROM);
	const noSending = count(FINISH_SETUP_SENDING);
	if (!noFrom && !noSending) return null;
	const emails = (n: number) => `${n.toLocaleString('en-US')} automation email${n === 1 ? ' is' : 's are'} waiting`;
	const parts = [
		...(noSending ? [`${emails(noSending)}: no sending provider configured.`] : []),
		...(noFrom ? [`${emails(noFrom)}: no sender configured.`] : [])
	];
	return {
		id: 'automation_setup_holds',
		group: 'required',
		label: 'Automation emails',
		state: 'attention',
		detail: `${parts.join(' ')} A pass still waiting after 24 hours fails.`,
		fix: noSending
			? 'Paste the sending provider’s token in Settings → Sending (or the setup wizard); the waiting emails go out within about 10 minutes.'
			: 'Set the Default From address in Settings → General; the waiting emails go out within about 10 minutes.',
		href: noSending ? '/settings/setup?wizard=sending' : '/settings'
	};
}

/** #700: the sending provider's credential — Settings → Sending first, then the Worker secret.
 *  Same row id as before (`postmark_token`) while Postmark is the only adapter. A stored token
 *  that can't be read is a problem, never "set": sending is off then (no env fallback). */
async function providerTokenCheck(db: D1Database, env: AnyEnv): Promise<SetupCheck> {
	const creds = await resolveMailCredentials(db, env);
	if (creds.provider === 'resend') {
		// #702: Resend's API key, same rules (Settings first, unreadable = a problem).
		const rbase = { id: 'resend_api_key', group: 'required' as const, label: 'Sending provider key', name: 'RESEND_API_KEY', href: '/settings/sending' };
		const rfrom = creds.resend.apiKeyFrom;
		if (rfrom === 'none') return { ...rbase, state: 'attention', detail: 'Not set.', fix: RESEND_KEY_FIX };
		if (rfrom === 'unreadable') return { ...rbase, state: 'attention', detail: creds.resend.apiKeyError ?? 'Can’t be read.', fix: UNREADABLE_RESEND_FIX };
		return { ...rbase, state: 'ready', detail: rfrom === 'app' ? 'Set in Settings → Sending.' : 'Set.' };
	}
	const from = creds.postmark.tokenFrom;
	const base = { id: 'postmark_token', group: 'required' as const, label: 'Sending provider key', name: 'POSTMARK_TOKEN', href: '/settings/sending' };
	if (from === 'none')
		return { ...base, state: 'attention', detail: 'Not set.', fix: POSTMARK_TOKEN_FIX };
	if (from === 'unreadable') return { ...base, state: 'attention', detail: creds.postmark.tokenError ?? 'Can’t be read.', fix: UNREADABLE_TOKEN_FIX };
	return { ...base, state: 'ready', detail: from === 'app' ? 'Set in Settings → Sending.' : 'Set.' };
}

/** #770: same order as every fix: the app, then the dashboard, then the terminal. */
export const POSTMARK_TOKEN_FIX = `Paste it in the setup wizard (step 2) or Settings → Sending. Or in Cloudflare: ${CF_VARIABLES}, add POSTMARK_TOKEN (from a terminal: \`npx wrangler secret put POSTMARK_TOKEN\`).`;
const RESEND_KEY_FIX = `Paste it in Settings → Sending. Or in Cloudflare: ${CF_VARIABLES}, add RESEND_API_KEY (from a terminal: \`npx wrangler secret put RESEND_API_KEY\`).`;

const UNREADABLE_RESEND_FIX =
	'Set MAIL_TOKEN_KEY back to the key the Resend key was saved with, or save the key again in Settings → Sending (Clear there falls back to RESEND_API_KEY).';

const UNREADABLE_TOKEN_FIX =
	'Set MAIL_TOKEN_KEY back to the key the token was saved with, or save the token again in Settings → Sending (Clear token there falls back to POSTMARK_TOKEN).';

/** The network-free required checks. */
export async function localRequiredChecks(db: D1Database, env: AnyEnv): Promise<SetupCheck[]> {
	const [migrations, from, heartbeat, token, cronKey, publicUrl, sendsSkipped, setupHolds] = await Promise.all([
		migrationsCheck(db),
		defaultFromCheck(db, env),
		heartbeatCheck(db),
		providerTokenCheck(db, env),
		cronKeyCheck(db, env),
		publicUrlCheck(db, env),
		sendsSkippedCheck(db, env),
		setupHoldsCheck(db)
	]);
	return [
		migrations,
		bindingCheck(env),
		secretCheck(
			env,
			'SESSION_SECRET',
			'Sign-in sessions',
			`${CLOUDFLARE_ONLY}: ${CF_VARIABLES}, add SESSION_SECRET as a secret with a long random value. From a terminal: \`npx wrangler secret put SESSION_SECRET\`.`
		),
		token,
		from,
		cronKey,
		heartbeat,
		...(publicUrl ? [publicUrl] : []),
		...(sendsSkipped ? [sendsSkipped] : []),
		...(setupHolds ? [setupHolds] : [])
	];
}

/** Count of required checks needing attention — the dashboard notice. No network calls. */
export async function localRequiredAttention(db: D1Database, env: AnyEnv): Promise<number> {
	return (await localRequiredChecks(db, env)).filter((c) => c.state === 'attention').length;
}

// ---------------------------------------------------------------------------------------
// Sending provider (#700): the active provider answers its own checks. For Postmark these are
// the four #609 rows (token, streams, webhook, unsubscribe handling), now in mail/postmark.ts.

/** True when the Postmark webhook URL is this install's `/api/webhook` with our key. */
export { webhookMatches };

/** The Postmark rows for an env alone (no Settings → Sending values). */
export async function postmarkChecks(env: AnyEnv, fetchFn: typeof fetch = fetch): Promise<SetupCheck[]> {
	return postmarkCheckRows(
		{ token: str(env, 'POSTMARK_TOKEN'), broadcast: str(env, 'POSTMARK_STREAM'), transactional: str(env, 'POSTMARK_STREAM_TX'), webhookKey: str(env, 'WEBHOOK_KEY') },
		fetchFn
	);
}

/** The active provider's rows, credentials from Settings → Sending first, then the env. */
export async function providerChecks(db: D1Database, env: AnyEnv, fetchFn: typeof fetch = fetch): Promise<SetupCheck[]> {
	const { provider, creds } = await mailSetup(db, env);
	if (provider) return (await provider.check(fetchFn)).rows;
	if (creds.provider === 'resend') {
		// #702: Resend's own "not set" rows; an unreadable saved key says so.
		const rows = await resendCheckRows({ apiKey: '', webhookSecret: creds.resend.webhookSecret }, fetchFn);
		const bad = creds.resend.apiKeyError;
		return bad ? rows.map((r) => (r.id === 'resend_api_key' ? { ...r, detail: bad, fix: UNREADABLE_RESEND_FIX } : r)) : rows;
	}
	// Not configured: the provider's own "not set" rows.
	const rows = await postmarkCheckRows({ token: '', broadcast: creds.postmark.stream, transactional: creds.postmark.txStream, webhookKey: creds.postmark.webhookKey }, fetchFn);
	const unreadable = creds.postmark.tokenError;
	if (!unreadable) return rows;
	// A stored token that can't be read: say so instead of "not set".
	return rows.map((r) =>
		r.id === 'postmark_token'
			? { ...r, href: '/settings/sending', detail: unreadable, fix: UNREADABLE_TOKEN_FIX }
			: r.state === 'attention' && r.detail.startsWith('Not checked:')
				? { ...r, detail: 'Not checked: the saved sending token can’t be read.' }
				: r
	);
}

// ---------------------------------------------------------------------------------------
// Optional (#605 table)

type OptionalSpec = {
	/** Plain-words title. */
	label: string;
	/** The secrets / variables behind it (secondary text). */
	name?: string;
	set: boolean;
	setText: string;
	notSetText: string;
	href?: string;
	/** How to set it up, shown while it isn't (#770: the app first, then Cloudflare, then the terminal). */
	fix?: string;
};

function optional(id: string, o: OptionalSpec): SetupCheck {
	return {
		id,
		group: 'optional',
		label: o.label,
		...(o.name ? { name: o.name } : {}),
		state: o.set ? 'ready' : 'optional',
		detail: o.set ? o.setText : o.notSetText,
		...(!o.set && o.fix ? { fix: o.fix } : {}),
		href: o.href
	};
}

/**
 * #747: Settings → Setup is only reachable signed in, so the first admin exists and `/setup` is
 * gone: SETUP_TOKEN does nothing any more. Unset is `ready` (nothing to do). #770: still set is
 * housekeeping (`cleanup`, "Can be removed"), never "needs attention", and never counted.
 */
export function setupTokenCheck(env: AnyEnv): SetupCheck {
	const base = { id: 'setup_token', group: 'optional' as const, label: 'First-run setup token', name: 'SETUP_TOKEN' };
	if (!isSet(env, 'SETUP_TOKEN')) {
		return { ...base, state: 'ready', detail: 'Not set. The first admin exists, so it isn’t needed.' };
	}
	return {
		...base,
		state: 'cleanup',
		detail: 'The first admin exists, so the setup phrase is no longer used. Nothing is wrong; SETUP_TOKEN can be deleted to tidy up.',
		fix: `In Cloudflare: ${CF_VARIABLES}, delete SETUP_TOKEN. From a terminal: \`npx wrangler secret delete SETUP_TOKEN\`.`
	};
}

/** #770: the rows that only Cloudflare can set today. Each fix starts with CLOUDFLARE_ONLY. */
// #785: the Postmark account token can be saved in Settings → Sending, so it is no longer one of them.
export const CLOUDFLARE_ONLY_ROWS = ['github_oauth', 'google', 'inbound', 'cf_api', 'default_list', 'archive_routes', 'app_password'] as const;

/** #785: Settings → Sending first, then Cloudflare, then the terminal. */
export const POSTMARK_ACCOUNT_FIX = `Paste it in Settings → Sending → Account token (Postmark → Account → API Tokens). Or in Cloudflare: ${CF_VARIABLES}, add POSTMARK_ACCOUNT_TOKEN as a secret (from a terminal: \`npx wrangler secret put POSTMARK_ACCOUNT_TOKEN\`).`;

const NO_APP_SECRET: AppSecretInfo = { source: 'none', last4: null, setByLogin: null, setAt: null, keyReady: false, stored: false, unreadable: false };

async function safeAppSecretInfo(db: D1Database, env: AnyEnv): Promise<AppSecretInfo> {
	try {
		return await appSecretInfo(db, env, 'postmark_account');
	} catch {
		return NO_APP_SECRET;
	}
}

export async function optionalChecks(db: D1Database, env: AnyEnv): Promise<SetupCheck[]> {
	const [timingRow, githubRow, zohoRow, zohoOrg, anthropicRow, luma, openaiRow, pmAccount] = await Promise.all([
		hasSecretRow(db, 'timing'),
		hasSecretRow(db, 'github'),
		hasSecretRow(db, ZOHO_PROVIDER),
		appState(db, ZOHO_ORG_KEY),
		hasSecretRow(db, ANTHROPIC_PROVIDER),
		appState(db, 'luma_webhook_secret'),
		hasSecretRow(db, OPENAI_SECRET_PROVIDER),
		safeAppSecretInfo(db, env)
	]);
	const both = (a: string, b: string) => isSet(env, a) && isSet(env, b);
	return [
		optional('github_oauth', {
			label: 'Sign in with GitHub',
			name: 'GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET',
			set: both('GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'),
			setText: 'GITHUB_CLIENT_ID and _SECRET are set.',
			notSetText: 'Not set: password sign-in only.',
			href: '/settings/users',
			fix: cloudflareOnlyFix('GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET from a GitHub OAuth App', '`npx wrangler secret put GITHUB_CLIENT_ID`, then `_SECRET`')
		}),
		optional('app_password', {
			label: 'Break-glass server password',
			name: 'APP_PASSWORD',
			set: isSet(env, 'APP_PASSWORD'),
			setText: 'APP_PASSWORD is set.',
			notSetText: 'Not set. Optional: a fallback sign-in for when no admin can sign in. Most installs never need it.',
			fix: cloudflareOnlyFix('APP_PASSWORD as a secret, only if you want this fallback', '`npx wrangler secret put APP_PASSWORD`')
		}),
		setupTokenCheck(env),
		optional('mail_token_key', {
			label: 'Encryption key for saved tokens',
			name: 'MAIL_TOKEN_KEY',
			set: isSet(env, 'MAIL_TOKEN_KEY'),
			setText: 'MAIL_TOKEN_KEY is set.',
			notSetText: 'Not set: in-app tokens, Zoho and Gmail are off.',
			href: '/settings/integrations',
			fix: cloudflareOnlyFix('MAIL_TOKEN_KEY as a secret (32 random bytes, base64url)', '`npx wrangler secret put MAIL_TOKEN_KEY`')
		}),
		optional('timing', {
			label: 'Timing',
			name: 'TIMING_API_TOKEN',
			set: timingRow || isSet(env, 'TIMING_API_TOKEN'),
			setText: timingRow ? 'Token set in the app.' : 'TIMING_API_TOKEN is set.',
			notSetText: 'Not connected.',
			href: '/settings/integrations'
		}),
		optional('github_token', {
			label: 'GitHub repos',
			name: 'GITHUB_TOKEN',
			set: githubRow || isSet(env, 'GITHUB_TOKEN'),
			setText: githubRow ? 'Token set in the app.' : 'GITHUB_TOKEN is set.',
			notSetText: 'Not connected.',
			href: '/settings/integrations'
		}),
		optional('zoho', {
			label: 'Zoho Books',
			set: zohoRow && !!zohoOrg?.value,
			setText: 'Connected.',
			notSetText: zohoRow ? 'Connected, no organization picked.' : 'Not connected.',
			href: '/settings/integrations'
		}),
		optional('google', {
			label: 'Gmail sync',
			name: 'GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET',
			set: both('GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'),
			setText: 'GOOGLE_CLIENT_ID and _SECRET are set.',
			notSetText: 'Not set.',
			href: '/settings/mail',
			fix: cloudflareOnlyFix('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET from a Google OAuth client (Settings → Mail lists the steps)', '`npx wrangler secret put GOOGLE_CLIENT_ID`, then `_SECRET`')
		}),
		optional('anthropic', {
			label: 'AI assistant',
			name: 'ANTHROPIC_API_KEY',
			set: anthropicRow || isSet(env, 'ANTHROPIC_API_KEY'),
			setText: anthropicRow ? 'Key set in the app.' : 'ANTHROPIC_API_KEY is set.',
			notSetText: 'No key.',
			href: '/settings/assistant'
		}),
		// #696: the optional second AI provider (OpenAI-compatible endpoint).
		optional('openai', {
			label: 'AI: OpenAI-compatible provider',
			name: 'OPENAI_API_KEY',
			set: openaiRow || isSet(env, 'OPENAI_API_KEY'),
			setText: openaiRow ? 'Key set in the app.' : 'OPENAI_API_KEY is set.',
			notSetText: 'Not set: Claude only.',
			href: '/settings/assistant'
		}),
		optional('postmark_account', {
			label: 'Postmark account token',
			name: 'POSTMARK_ACCOUNT_TOKEN',
			set: pmAccount.source !== 'none',
			setText: pmAccount.source === 'worker' ? 'Set as the POSTMARK_ACCOUNT_TOKEN Worker secret.' : 'Set in the app (Settings → Sending).',
			notSetText: pmAccount.unreadable
				? "Saved in the app but it can't be read (check MAIL_TOKEN_KEY): DKIM / Return-Path read from DNS only."
				: 'Not set: DKIM / Return-Path read from DNS only.',
			href: '/settings/sending',
			fix: POSTMARK_ACCOUNT_FIX
		}),
		optional('inbound', {
			label: 'Reply capture',
			name: 'INBOUND_KEY, POSTMARK_INBOUND_ADDRESS',
			set: both('INBOUND_KEY', 'POSTMARK_INBOUND_ADDRESS'),
			setText: 'INBOUND_KEY and POSTMARK_INBOUND_ADDRESS are set.',
			notSetText: 'Not set.',
			href: '/settings',
			fix: cloudflareOnlyFix('INBOUND_KEY (secret) and POSTMARK_INBOUND_ADDRESS (text)', '`npx wrangler secret put INBOUND_KEY`, and POSTMARK_INBOUND_ADDRESS in wrangler.jsonc')
		}),
		optional('luma', {
			label: 'Luma registrants',
			name: 'LUMA_WEBHOOK_SECRET',
			set: !!luma?.value?.trim() || isSet(env, 'LUMA_WEBHOOK_SECRET'),
			setText: 'Signing secret set.',
			notSetText: 'Not set.',
			href: '/settings'
		}),
		optional('ingest_key', {
			label: 'Ingest key',
			name: 'INGEST_KEY',
			set: isSet(env, 'INGEST_KEY'),
			setText: 'INGEST_KEY is set.',
			notSetText: 'Not set: webhook keys still work.',
			href: '/settings/webhooks',
			fix: `Webhook keys in Settings → Webhooks do the same job. For a server-to-server key: ${CF_VARIABLES}, add INGEST_KEY as a secret (from a terminal: \`npx wrangler secret put INGEST_KEY\`).`
		}),
		optional('cf_api', {
			label: 'Attach custom domain',
			name: 'CF_API_TOKEN, CF_ACCOUNT_ID, WORKER_NAME',
			set: isSet(env, 'CF_API_TOKEN') && both('CF_ACCOUNT_ID', 'WORKER_NAME'),
			setText: 'CF_API_TOKEN, CF_ACCOUNT_ID and WORKER_NAME are set.',
			notSetText: 'Not set: use the dashboard steps.',
			href: '/settings/domain',
			fix: cloudflareOnlyFix('CF_API_TOKEN (secret), CF_ACCOUNT_ID and WORKER_NAME (text)', '`npx wrangler secret put CF_API_TOKEN`, and the two vars in wrangler.jsonc')
		}),
		optional('default_list', {
			label: 'Default ingest list',
			name: 'DEFAULT_LIST_NAME',
			set: isSet(env, 'DEFAULT_LIST_NAME'),
			setText: 'DEFAULT_LIST_NAME is set.',
			notSetText: 'Not set: ingest needs a list per request or key.',
			href: '/settings/webhooks',
			fix: cloudflareOnlyFix('DEFAULT_LIST_NAME (text) with the list name', 'set DEFAULT_LIST_NAME in wrangler.jsonc and deploy')
		}),
		optional('archive_routes', {
			label: 'Newsletter archive routes',
			name: 'ARCHIVE_ROUTE_HOSTS',
			set: isSet(env, 'ARCHIVE_ROUTE_HOSTS'),
			setText: 'ARCHIVE_ROUTE_HOSTS is set.',
			notSetText: 'Not set.',
			href: '/settings/newsletter',
			fix: cloudflareOnlyFix('ARCHIVE_ROUTE_HOSTS (text), plus the matching routes under Settings, Domains & Routes', 'set ARCHIVE_ROUTE_HOSTS and `routes` in wrangler.jsonc and deploy')
		})
	];
}

// ---------------------------------------------------------------------------------------
// Sending provider section (#770)

/** #770: plain titles and the secret / variable name for the provider's own rows (mail/*.ts
 *  keeps its labels for Settings → Sending). Ids are unchanged. */
const PROVIDER_ROW_TEXT: Record<string, { label: string; name?: string }> = {
	postmark_token: { label: 'Sending provider key', name: 'POSTMARK_TOKEN' },
	postmark_streams: { label: 'Message streams', name: 'POSTMARK_STREAM, POSTMARK_STREAM_TX' },
	postmark_webhook: { label: 'Tracking events from Postmark', name: 'WEBHOOK_KEY' },
	postmark_unsubscribe: { label: 'Unsubscribe handling' },
	resend_api_key: { label: 'Sending provider key', name: 'RESEND_API_KEY' },
	resend_domains: { label: 'Sending domains' },
	resend_webhook: { label: 'Tracking events from Resend', name: 'RESEND_WEBHOOK_SECRET' },
	resend_tracking: { label: 'Open and click tracking' }
};

/** #770: the one row shown in place of a provider's rows while none is connected. */
export const CONNECT_PROVIDER_ID = 'sending_provider';

export function connectProviderCheck(): SetupCheck {
	return {
		id: CONNECT_PROVIDER_ID,
		group: 'postmark',
		label: 'Connect a sending provider',
		state: 'attention',
		detail: 'No sending provider is connected yet, so nothing can be sent.',
		fix: `Open the setup wizard: pick a provider and paste its key (step 2), or use Settings → Sending. Or in Cloudflare: ${CF_VARIABLES}, add the provider's key (POSTMARK_TOKEN or RESEND_API_KEY).`,
		href: '/settings/setup?wizard=sending'
	};
}

/** #770: the Sending provider section's rows (required token / streams rows included). None
 *  connected → the single "Connect a sending provider" row; a connected provider (or one whose saved
 *  key can't be read) → that provider's rows only. */
export async function sendingProviderRows(db: D1Database, env: AnyEnv, fetchFn: typeof fetch = fetch): Promise<SetupCheck[]> {
	const { provider, creds } = await mailSetup(db, env);
	const unreadable = creds.provider === 'resend' ? creds.resend.apiKeyError : creds.postmark.tokenError;
	if (!provider && !unreadable) return [connectProviderCheck()];
	const rows = await providerChecks(db, env, fetchFn);
	return rows.map((r) => ({ ...r, ...(PROVIDER_ROW_TEXT[r.id] ?? {}) }));
}

// ---------------------------------------------------------------------------------------

/** #770: only required and sending-provider rows count; optional and housekeeping never do. */
export function attentionCount(checks: SetupCheck[]): number {
	return checks.filter((c) => c.group !== 'optional' && c.state === 'attention').length;
}

/** #811: an active test recipient allowlist: a warning row (other or all email is held). Null when
 *  off. Optional group, so it never counts toward "needs attention" but always shows. */
export function mailAllowlistCheck(env: AnyEnv): SetupCheck | null {
	const notice = allowlistNotice(allowlistStatus(env));
	if (!notice) return null;
	return {
		id: 'mail_allowlist',
		group: 'optional',
		label: 'Test recipient list',
		name: 'MAIL_RECIPIENT_ALLOWLIST',
		state: 'attention',
		detail: notice,
		fix: `For a live install, remove it. ${CLOUDFLARE_ONLY}: ${CF_VARIABLES}, delete MAIL_RECIPIENT_ALLOWLIST and deploy.`
	};
}

export async function runSetupChecks(db: D1Database, env: AnyEnv, fetchFn: typeof fetch = fetch): Promise<SetupReport> {
	const [local, pm, opt0] = await Promise.all([localRequiredChecks(db, env), sendingProviderRows(db, env, fetchFn), optionalChecks(db, env)]);
	const allow = mailAllowlistCheck(env);
	const opt = allow ? [allow, ...opt0] : opt0;
	// The verified token row (and the streams row after it) replace the local "is it set" row; with
	// no provider connected they go, and the Sending provider section asks for one instead.
	const verified = pm.filter((c) => c.group === 'required');
	const required = local.flatMap((c) => (c.id === 'postmark_token' || c.id === 'resend_api_key' ? verified : [c]));
	const checks = [...required, ...pm.filter((c) => c.group !== 'required'), ...opt];
	return { checks, attention: attentionCount(checks) };
}
