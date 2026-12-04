// In-app settings (#785, part 1 of #767; docs/in-app-settings.md). Some settings could only be set
// as a Worker secret, which a Deploy-to-Cloudflare install (no terminal, no config file) can't do.
// This module is the one way to set such a value inside the app.
//
// The rule, for every setting moved here: the Worker secret wins when it is set (so no existing
// install changes behaviour); else the value saved in the app; else '' (the feature is off). While
// the Worker secret is set, the app refuses to store a value (it would never be used).
//
// Storage: an `integration_secrets` row (provider = the entry's `provider`), sealed with
// MAIL_TOKEN_KEY through the generic helpers in ./integrations/secrets.ts, like the Anthropic and
// OpenAI-compatible keys. Set and remove each run as ONE db.batch (the row write and its audit row
// together, like ai/key.ts), so a failed write leaves neither. Audit: an `integration_syncs` row,
// trigger 'token', detail `{ action, last4 }`. No migration.
//
// Provider namespace: `integration_secrets.provider` (and `integration_syncs.provider`) is shared
// with other features. Values in use elsewhere: 'timing', 'github' (integrations/secrets.ts
// SECRET_NAMES), 'zoho_books' (ZOHO_PROVIDER), 'anthropic' (ai/key.ts ANTHROPIC_PROVIDER),
// 'openai_compat' (ai/key.ts OPENAI_SECRET_PROVIDER), 'mail_postmark', 'mail_resend',
// 'mail_resend_webhook' (mail/config.ts POSTMARK_SECRET, RESEND_KEY_SECRET,
// RESEND_WEBHOOK_SECRET_ROW). Every APP_SECRETS provider starts with APP_SECRET_PREFIX ('app:'),
// so an entry can never collide with one of them (tests/app-secrets-785.test.ts checks it).
//
// The value never leaves the server: nothing here logs it, returns it to a page or puts it in an
// error message. `appSecretInfo` gives a settings page the source and the app value's last 4 only.
// No SvelteKit imports: the route enforces the admin role.

import { isValidKey, open, seal } from './crypto-box';
import { auditSecretRemovalStatement, auditSecretStatement, openSecret, secretRow, storeSealedSecretStatement } from './integrations/secrets';

export type CleanResult = { ok: true; value: string } | { ok: false; error: string };

/** Every `APP_SECRETS` provider starts with this, so it never collides with another feature's row. */
export const APP_SECRET_PREFIX = 'app:';

/** No entry may accept a value shorter than this, so the last 4 shown is a small share of it. */
export const APP_SECRET_MIN_LENGTH = 16;

export type AppSecretEntry = {
	/** `integration_secrets.provider` of the saved value. Starts with APP_SECRET_PREFIX. */
	provider: string;
	/** The Worker secret it stands in for (that secret wins when set). */
	envName: string;
	/** Plain-words name for pages and messages. */
	label: string;
	/** Shortest accepted value, after trimming (at least APP_SECRET_MIN_LENGTH). */
	min: number;
	/** Longest accepted value, after trimming. */
	max: number;
	/** Validates a pasted value. An error never echoes the value. */
	clean: (raw: string) => CleanResult;
};

/** Printable ASCII without the space: no control characters, DEL, whitespace or invisible Unicode. */
const PRINTABLE = /^[\x21-\x7E]+$/;

/** Trimmed, `min`–`max` characters, printable ASCII only (no spaces). Errors never echo the value. */
function tokenCleaner(what: string, min: number, max: number): (raw: string) => CleanResult {
	return (raw) => {
		const value = String(raw ?? '').trim();
		if (!value) return { ok: false, error: `Paste the ${what} first.` };
		if (/\s/.test(value)) return { ok: false, error: `The ${what} can't contain spaces or line breaks.` };
		if (!PRINTABLE.test(value)) {
			return { ok: false, error: `The ${what} can only contain letters, digits and symbols. Copy it again from its source.` };
		}
		if (value.length < min) return { ok: false, error: `That ${what} is too short.` };
		if (value.length > max) return { ok: false, error: `That ${what} is too long.` };
		return { ok: true, value };
	};
}

function tokenEntry(e: { provider: string; envName: string; label: string; what: string; min: number; max: number }): AppSecretEntry {
	return { provider: e.provider, envName: e.envName, label: e.label, min: e.min, max: e.max, clean: tokenCleaner(e.what, e.min, e.max) };
}

export const APP_SECRETS = {
	postmark_account: tokenEntry({
		provider: 'app:postmark_account',
		envName: 'POSTMARK_ACCOUNT_TOKEN',
		label: 'Postmark account token',
		what: 'account token',
		min: 20,
		max: 200
	})
} satisfies Record<string, AppSecretEntry>;

export type AppSecretId = keyof typeof APP_SECRETS;

export function isAppSecretId(id: string): id is AppSecretId {
	return Object.prototype.hasOwnProperty.call(APP_SECRETS, id);
}

/** The label of an `integration_secrets` / `integration_syncs` provider owned by this module, else null. */
export function appSecretProviderLabel(provider: string): string | null {
	for (const entry of Object.values(APP_SECRETS) as AppSecretEntry[]) {
		if (entry.provider === provider) return entry.label;
	}
	return null;
}

/** provider → label for every entry (for pages that list `integration_syncs` rows). */
export function appSecretProviderLabels(): Record<string, string> {
	const out: Record<string, string> = {};
	for (const entry of Object.values(APP_SECRETS) as AppSecretEntry[]) out[entry.provider] = entry.label;
	return out;
}

/** Refusal when MAIL_TOKEN_KEY is missing or invalid (`envName` = the Worker secret to use instead). */
export function keyMissingMessage(id: AppSecretId): string {
	return `MAIL_TOKEN_KEY is not set (or not valid), so this can't be saved in the app. Ask your operator to set it, or set the ${APP_SECRETS[id].envName} Worker secret in Cloudflare.`;
}

/** Refusal while the Worker secret is set: the app value would never be used. */
export function workerSecretInUseMessage(id: AppSecretId): string {
	const name = APP_SECRETS[id].envName;
	return `The ${name} value set in Cloudflare is in use, so nothing was saved here. To manage it in the app, remove the ${name} secret in Cloudflare first (Workers & Pages, this Worker, Settings, Variables and Secrets).`;
}

/** How long one isolate trusts its last read of a saved value. */
export const APP_SECRET_CACHE_MS = 30_000;

/** Untyped on purpose: every name here is an optional secret a generated Env may not declare. */
function envString(env: unknown, name: string): string {
	const v = (env as Record<string, unknown> | null | undefined)?.[name];
	return typeof v === 'string' ? v.trim() : '';
}

function mailTokenKey(env: unknown): string | undefined {
	const v = (env as { MAIL_TOKEN_KEY?: unknown } | null | undefined)?.MAIL_TOKEN_KEY;
	return typeof v === 'string' ? v : undefined;
}

/** MAIL_TOKEN_KEY is valid, so values can be saved in the app. */
export function appSecretKeyReady(env: unknown): boolean {
	return isValidKey(mailTokenKey(env));
}

/** The Worker secret for this entry is set (non-empty), so it is the value in effect. */
export function appSecretWorkerSet(env: unknown, id: AppSecretId): boolean {
	return !!envString(env, APP_SECRETS[id].envName);
}

// Per-isolate memo of the opened app value, per database and id. Negative answers (nothing saved,
// unreadable) are cached too. The Worker secret is read fresh every time.
// - An entry is served only while it is younger than APP_SECRET_CACHE_MS and was read with the same
//   MAIL_TOKEN_KEY. One found expired is deleted before the database is read again, so plaintext is
//   not kept past its lifetime.
// - `generations` counts clears per database and id. A read notes the generation when it starts and
//   stores its result only when no clear happened meanwhile, so a read that began before a set or a
//   remove can never put the old answer back.
// - A database read that throws is not cached (that call answers ''), so one transient D1 error
//   doesn't turn the setting off for 30 s. A missing row or a blob that won't open is cached.
// - `appSecretInfo` never reads or writes the memo: another isolate's cached answer must not make a
//   settings page say a value it just saved can't be read.
type Memo = { at: number; mailKey: string | undefined; value: string | null };
const memo = new WeakMap<D1Database, Map<AppSecretId, Memo>>();
const generations = new WeakMap<D1Database, Map<AppSecretId, number>>();

function generationOf(db: D1Database, id: AppSecretId): number {
	return generations.get(db)?.get(id) ?? 0;
}

export function clearAppSecretCache(db: D1Database, id?: AppSecretId): void {
	let gens = generations.get(db);
	if (!gens) {
		gens = new Map<AppSecretId, number>();
		generations.set(db, gens);
	}
	const ids = id ? [id] : (Object.keys(APP_SECRETS) as AppSecretId[]);
	for (const i of ids) gens.set(i, (gens.get(i) ?? 0) + 1);
	if (!id) memo.delete(db);
	else memo.get(db)?.delete(id);
}

/** Tests only: the ids with a memo entry for this database (never the values). */
export function __cachedAppSecretIdsForTests(db: D1Database): AppSecretId[] {
	return [...(memo.get(db)?.keys() ?? [])];
}

/** The opened app value, or null (none saved, no valid key, won't open, read failed). Never throws. */
async function storedValue(db: D1Database, env: unknown, id: AppSecretId): Promise<string | null> {
	const mailKey = mailTokenKey(env);
	const now = Date.now();
	const hit = memo.get(db)?.get(id);
	if (hit) {
		if (hit.mailKey === mailKey && now - hit.at < APP_SECRET_CACHE_MS) return hit.value;
		// Expired (or read with another key): drop it before reading again.
		memo.get(db)?.delete(id);
	}
	const generation = generationOf(db, id);
	let value: string | null = null;
	try {
		// openSecret answers null (no throw) for a missing row, no valid key or a blob that won't open.
		value = (await openSecret(db, mailKey, APP_SECRETS[id].provider))?.trim() || null;
	} catch {
		// The database read itself failed: answer '' for this call, cache nothing.
		return null;
	}
	// A set or remove happened while this read was in flight: its answer may be stale, don't keep it.
	if (generationOf(db, id) !== generation) return value;
	let map = memo.get(db);
	if (!map) {
		map = new Map<AppSecretId, Memo>();
		memo.set(db, map);
	}
	map.set(id, { at: now, mailKey, value });
	return value;
}

/** The Worker secret when set, else the value saved in the app, else ''. Never throws. */
export async function resolveAppSecret(db: D1Database | null | undefined, env: unknown, id: AppSecretId): Promise<string> {
	const worker = envString(env, APP_SECRETS[id].envName);
	if (worker) return worker;
	if (!db) return '';
	return (await storedValue(db, env, id)) ?? '';
}

/** What a settings page shows. Never the value or its blob. */
export type AppSecretInfo = {
	/** Which value is in effect. */
	source: 'worker' | 'app' | 'none';
	/** Last 4 characters of the value saved in the app (null when none is saved). */
	last4: string | null;
	setByLogin: string | null;
	setAt: string | null;
	/** MAIL_TOKEN_KEY is valid, so the form can save. */
	keyReady: boolean;
	/** A value is saved in the app (in effect or not), so Remove applies. */
	stored: boolean;
	/** A value is saved in the app but can't be opened (MAIL_TOKEN_KEY missing or changed). */
	unreadable: boolean;
};

export async function appSecretInfo(db: D1Database, env: unknown, id: AppSecretId): Promise<AppSecretInfo> {
	const keyReady = appSecretKeyReady(env);
	const worker = appSecretWorkerSet(env, id);
	let row: Awaited<ReturnType<typeof secretRow>> = null;
	try {
		row = await secretRow(db, APP_SECRETS[id].provider);
	} catch {
		row = null;
	}
	// Opens the row just read (no memo): right after a save, another isolate may still cache "none".
	let usable = false;
	const mailKey = mailTokenKey(env);
	if (row && isValidKey(mailKey)) {
		try {
			usable = !!(await open(mailKey, row.blob)).trim();
		} catch {
			usable = false;
		}
	}
	return {
		source: worker ? 'worker' : usable ? 'app' : 'none',
		last4: row?.last4 ?? null,
		setByLogin: row?.set_by_login ?? null,
		setAt: row?.set_at ?? null,
		keyReady,
		stored: !!row,
		unreadable: !!row && !usable
	};
}

export type AppSecretUser = { id: number } | null | undefined;

/**
 * Validate, seal, then store (replacing any saved value) and audit in ONE db.batch, so either both
 * rows are written or neither is. Refused while the Worker secret is set, and without a valid
 * MAIL_TOKEN_KEY. Admin callers only (the route checks).
 */
export async function setAppSecret(
	db: D1Database,
	env: unknown,
	id: AppSecretId,
	raw: string,
	user: AppSecretUser
): Promise<{ ok: true; last4: string } | { ok: false; error: string }> {
	if (appSecretWorkerSet(env, id)) return { ok: false, error: workerSecretInUseMessage(id) };
	const mailKey = mailTokenKey(env);
	if (!isValidKey(mailKey)) return { ok: false, error: keyMissingMessage(id) };
	const cleaned = APP_SECRETS[id].clean(raw);
	if (!cleaned.ok) return cleaned;
	const label = APP_SECRETS[id].label.toLowerCase();
	let blob: string;
	try {
		blob = await seal(mailKey, cleaned.value);
	} catch {
		// Nothing was sent to the database.
		return { ok: false, error: `The ${label} couldn't be saved. Try again.` };
	}
	const provider = APP_SECRETS[id].provider;
	const last4 = cleaned.value.slice(-4);
	// Cleared before and after the write, so no read that overlaps it can store its answer.
	clearAppSecretCache(db, id);
	try {
		await db.batch([
			storeSealedSecretStatement(db, provider, blob, last4, user?.id ?? null),
			auditSecretStatement(db, provider, 'set', last4)
		]);
	} catch {
		// The batch is one transaction, so it wrote both rows or neither; but a lost response can hide a
		// commit, so don't claim either way.
		return { ok: false, error: `The ${label} may not have been saved. Reload the page to check.` };
	} finally {
		clearAppSecretCache(db, id);
	}
	return { ok: true, last4 };
}

/**
 * Delete the saved value and audit it in ONE db.batch (the audit statement reads last4 from the row
 * about to go, so it runs first and writes nothing when there is no row). False when none was saved.
 * A database failure throws (the batch wrote both rows or neither; a lost response can hide a
 * commit, so the route says "may not have been removed"). Works without MAIL_TOKEN_KEY.
 */
export async function removeAppSecret(db: D1Database, id: AppSecretId): Promise<boolean> {
	const provider = APP_SECRETS[id].provider;
	clearAppSecretCache(db, id);
	try {
		const [, deleted] = await db.batch([
			auditSecretRemovalStatement(db, provider),
			db.prepare('DELETE FROM integration_secrets WHERE provider = ? RETURNING last4').bind(provider)
		]);
		return (deleted?.results?.length ?? 0) > 0;
	} finally {
		clearAppSecretCache(db, id);
	}
}
