// #785: in-app settings (src/lib/server/app-secrets.ts) and the first one moved over, the Postmark
// account token. Rule: the Worker secret wins, else the value saved in the app, else ''.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import {
	APP_SECRETS,
	APP_SECRET_CACHE_MS,
	APP_SECRET_MIN_LENGTH,
	APP_SECRET_PREFIX,
	appSecretInfo,
	appSecretProviderLabel,
	__cachedAppSecretIdsForTests,
	clearAppSecretCache,
	removeAppSecret,
	resolveAppSecret,
	setAppSecret,
	type AppSecretEntry
} from '../src/lib/server/app-secrets';
import { storeSecret } from '../src/lib/server/integrations/secrets';
import { resolveMailCredentials } from '../src/lib/server/mail/config';
import { runDomainAuthCheck } from '../src/lib/server/domain-auth';
import { CLOUDFLARE_ONLY_ROWS, optionalChecks } from '../src/lib/server/setup-checks';
import { load, actions } from '../src/routes/settings/sending/+page.server';

const db = (env as any).DB as D1Database;
const PROVIDER = APP_SECRETS.postmark_account.provider;
const FIXED_NOW = 1_796_000_000_000;

function newKey(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const MAIL_KEY = newKey();
// Fake tokens, built from short parts.
const APP_TOKEN = ['acct', 'app', 'fake', '785', 'a1b2'].join('-');
const WORKER_TOKEN = ['acct', 'worker', 'fake', '785', 'c3d4'].join('-');

let admin: any;
let member: any;
// The one clock mock (Date.now); tests move it with clock.mockReturnValue.
let clock: { mockReturnValue: (v: number) => unknown };

function sessionUser(u: { id: number; github_login: string; role: 'admin' | 'member' }) {
	return { ...u, name: null, avatar_url: null, tourSeen: true, navLayout: 'top', passwordSetAt: null, mustChangePassword: false } as any;
}

async function makeUser(login: string, role: 'admin' | 'member') {
	const r = await db.prepare('INSERT INTO users (github_login, role) VALUES (?, ?) RETURNING id').bind(login, role).first<{ id: number }>();
	return sessionUser({ id: r!.id, github_login: login, role });
}

beforeAll(async () => {
	admin = await makeUser('secrets785-admin', 'admin');
	member = await makeUser('secrets785-member', 'member');
});

beforeEach(async () => {
	clock = vi.spyOn(Date, 'now').mockReturnValue(FIXED_NOW);
	await db.prepare('DELETE FROM integration_secrets WHERE provider = ?').bind(PROVIDER).run();
	await db.prepare('DELETE FROM integration_syncs WHERE provider = ?').bind(PROVIDER).run();
	clearAppSecretCache(db);
});

afterEach(() => {
	vi.restoreAllMocks();
});

const withKey = (over: Record<string, unknown> = {}) => ({ MAIL_TOKEN_KEY: MAIL_KEY, ...over });

function pageEvent(action: string | null, opts: { user: any; envOver?: Record<string, unknown>; form?: Record<string, string> }) {
	const url = new URL(`https://crm.myapp.example/settings/sending${action ? `?/${action}` : ''}`);
	const fd = new FormData();
	for (const [k, v] of Object.entries(opts.form ?? {})) fd.append(k, v);
	return {
		url,
		params: {},
		request: new Request(url, action ? { method: 'POST', body: fd } : undefined),
		locals: { user: opts.user, authed: !!opts.user },
		platform: { env: { ...(env as any), MAIL_TOKEN_KEY: MAIL_KEY, POSTMARK_ACCOUNT_TOKEN: '', ...opts.envOver } }
	} as any;
}

describe('resolveAppSecret', () => {
	it('the Worker secret wins over the app value', async () => {
		expect((await setAppSecret(db, withKey(), 'postmark_account', APP_TOKEN, admin)).ok).toBe(true);
		expect(await resolveAppSecret(db, withKey({ POSTMARK_ACCOUNT_TOKEN: ` ${WORKER_TOKEN} ` }), 'postmark_account')).toBe(WORKER_TOKEN);
	});

	it('the app value is used when the Worker secret is absent or blank', async () => {
		await setAppSecret(db, withKey(), 'postmark_account', APP_TOKEN, admin);
		expect(await resolveAppSecret(db, withKey(), 'postmark_account')).toBe(APP_TOKEN);
		expect(await resolveAppSecret(db, withKey({ POSTMARK_ACCOUNT_TOKEN: '  ' }), 'postmark_account')).toBe(APP_TOKEN);
	});

	it('neither gives empty', async () => {
		expect(await resolveAppSecret(db, withKey(), 'postmark_account')).toBe('');
		expect(await resolveAppSecret(db, {}, 'postmark_account')).toBe('');
		expect(await resolveAppSecret(null, {}, 'postmark_account')).toBe('');
	});

	it('an unreadable blob gives empty and does not throw', async () => {
		await setAppSecret(db, withKey(), 'postmark_account', APP_TOKEN, admin);
		// Another MAIL_TOKEN_KEY, or none at all: the blob won't open.
		expect(await resolveAppSecret(db, { MAIL_TOKEN_KEY: newKey() }, 'postmark_account')).toBe('');
		expect(await resolveAppSecret(db, {}, 'postmark_account')).toBe('');
		// A corrupt blob.
		await db.prepare('UPDATE integration_secrets SET blob = ? WHERE provider = ?').bind('v1.not-a-real-blob', PROVIDER).run();
		clearAppSecretCache(db);
		vi.spyOn(console, 'error').mockImplementation(() => {});
		expect(await resolveAppSecret(db, withKey(), 'postmark_account')).toBe('');
		const info = await appSecretInfo(db, withKey(), 'postmark_account');
		expect(info).toMatchObject({ source: 'none', stored: true, unreadable: true });
	});

	it('the memo is cleared on set and remove (and caches a negative answer)', async () => {
		expect(await resolveAppSecret(db, withKey(), 'postmark_account')).toBe('');
		// Stored behind the module's back: the cached "none" still answers.
		await storeSecret(db, MAIL_KEY, PROVIDER, APP_TOKEN, admin.id);
		expect(await resolveAppSecret(db, withKey(), 'postmark_account')).toBe('');
		const other = ['acct', 'other', 'fake', '785', 'e5f6'].join('-');
		await setAppSecret(db, withKey(), 'postmark_account', other, admin);
		expect(await resolveAppSecret(db, withKey(), 'postmark_account')).toBe(other);
		// Deleted behind the module's back: the cached value still answers until a remove.
		await db.prepare('DELETE FROM integration_secrets WHERE provider = ?').bind(PROVIDER).run();
		expect(await resolveAppSecret(db, withKey(), 'postmark_account')).toBe(other);
		expect(await removeAppSecret(db, 'postmark_account')).toBe(false);
		expect(await resolveAppSecret(db, withKey(), 'postmark_account')).toBe('');
	});
});

describe('setAppSecret / removeAppSecret / appSecretInfo', () => {
	it('validates: trimmed, 20 to 200 characters, no whitespace', async () => {
		const clean = APP_SECRETS.postmark_account.clean;
		expect(clean(`  ${APP_TOKEN}  `)).toEqual({ ok: true, value: APP_TOKEN });
		expect(clean('').ok).toBe(false);
		expect(clean('short-token').ok).toBe(false);
		expect(clean('x'.repeat(201)).ok).toBe(false);
		expect(clean('acct app fake 785 a1b2 more').ok).toBe(false);
		const bad = clean('acct app fake 785 a1b2 more');
		expect(JSON.stringify(bad)).not.toContain('acct app');
	});

	it('set and remove write the audit row with last4 only', async () => {
		const res = await setAppSecret(db, withKey(), 'postmark_account', APP_TOKEN, admin);
		expect(res).toEqual({ ok: true, last4: 'a1b2' });
		expect(await removeAppSecret(db, 'postmark_account')).toBe(true);
		const rows = await db
			.prepare(`SELECT trigger, detail FROM integration_syncs WHERE provider = ? ORDER BY id`)
			.bind(PROVIDER)
			.all<{ trigger: string; detail: string }>();
		expect(rows.results.map((r) => [r.trigger, JSON.parse(r.detail)])).toEqual([
			['token', { action: 'set', last4: 'a1b2' }],
			['token', { action: 'removed', last4: 'a1b2' }]
		]);
		expect(JSON.stringify(rows.results)).not.toContain(APP_TOKEN);
		expect(await removeAppSecret(db, 'postmark_account')).toBe(false);
	});

	it('no value in any returned info', async () => {
		const states = [] as unknown[];
		states.push(await appSecretInfo(db, withKey(), 'postmark_account'));
		await setAppSecret(db, withKey(), 'postmark_account', APP_TOKEN, admin);
		const app = await appSecretInfo(db, withKey(), 'postmark_account');
		expect(app).toMatchObject({ source: 'app', last4: 'a1b2', setByLogin: 'secrets785-admin', keyReady: true, stored: true, unreadable: false });
		states.push(app);
		const worker = await appSecretInfo(db, withKey({ POSTMARK_ACCOUNT_TOKEN: WORKER_TOKEN }), 'postmark_account');
		expect(worker.source).toBe('worker');
		states.push(worker);
		states.push(await appSecretInfo(db, {}, 'postmark_account'));
		const text = JSON.stringify(states);
		expect(text).not.toContain(APP_TOKEN);
		expect(text).not.toContain(WORKER_TOKEN);
	});

	it('refused without MAIL_TOKEN_KEY (or with an invalid one), nothing stored', async () => {
		for (const e of [{}, { MAIL_TOKEN_KEY: 'too-short' }]) {
			const res = await setAppSecret(db, e, 'postmark_account', APP_TOKEN, admin);
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.error).toContain('MAIL_TOKEN_KEY');
				expect(res.error).not.toContain(APP_TOKEN);
			}
		}
		const row = await db.prepare('SELECT 1 AS x FROM integration_secrets WHERE provider = ?').bind(PROVIDER).first();
		expect(row).toBeNull();
		expect((await appSecretInfo(db, {}, 'postmark_account')).keyReady).toBe(false);
	});
});

describe('Settings → Sending actions', () => {
	it('a member cannot load the page or call either action', async () => {
		await expect(load(pageEvent(null, { user: member }))).rejects.toMatchObject({ status: 403 });
		await expect(actions.setAccountToken(pageEvent('setAccountToken', { user: member, form: { value: APP_TOKEN } }))).rejects.toMatchObject({ status: 403 });
		await expect(actions.removeAccountToken(pageEvent('removeAccountToken', { user: member }))).rejects.toMatchObject({ status: 403 });
		await expect(actions.setAccountToken(pageEvent('setAccountToken', { user: null, form: { value: APP_TOKEN } }))).rejects.toMatchObject({ status: 403 });
		expect(await resolveAppSecret(db, withKey(), 'postmark_account')).toBe('');
	});

	it('an admin saves, the load shows the source, and remove clears it', async () => {
		const saved = (await actions.setAccountToken(pageEvent('setAccountToken', { user: admin, form: { value: APP_TOKEN } }))) as any;
		expect(saved).toEqual({ accountTokenSaved: true });
		expect(await resolveAppSecret(db, withKey(), 'postmark_account')).toBe(APP_TOKEN);
		expect((await resolveMailCredentials(db, withKey())).postmark.accountToken).toBe(APP_TOKEN);

		const data = (await load(pageEvent(null, { user: admin }))) as any;
		expect(data.postmark.accountToken).toMatchObject({ source: 'app', last4: 'a1b2' });
		expect(JSON.stringify(data)).not.toContain(APP_TOKEN);

		const removed = (await actions.removeAccountToken(pageEvent('removeAccountToken', { user: admin }))) as any;
		expect(removed).toEqual({ accountTokenRemoved: true });
		expect(await resolveAppSecret(db, withKey(), 'postmark_account')).toBe('');
	});

	it('refuses a bad value and a missing MAIL_TOKEN_KEY with a 400', async () => {
		const bad = (await actions.setAccountToken(pageEvent('setAccountToken', { user: admin, form: { value: 'too short' } }))) as any;
		expect(bad.status).toBe(400);
		const noKey = (await actions.setAccountToken(pageEvent('setAccountToken', { user: admin, form: { value: APP_TOKEN }, envOver: { MAIL_TOKEN_KEY: '' } }))) as any;
		expect(noKey.status).toBe(400);
		expect(String(noKey.data.accountTokenError)).toContain('MAIL_TOKEN_KEY');
		expect(JSON.stringify(noKey)).not.toContain(APP_TOKEN);
	});
});

describe('Settings → Setup row', () => {
	it('ready from either source, says which, and points to Settings → Sending first', async () => {
		expect(CLOUDFLARE_ONLY_ROWS as readonly string[]).not.toContain('postmark_account');
		const none = (await optionalChecks(db, withKey({ DB: db }))).find((r) => r.id === 'postmark_account')!;
		expect(none.state).toBe('optional');
		expect(none.href).toBe('/settings/sending');
		expect(none.fix!.indexOf('Settings → Sending')).toBeGreaterThanOrEqual(0);
		expect(none.fix!.indexOf('Settings → Sending')).toBeLessThan(none.fix!.indexOf('Workers & Pages'));

		const worker = (await optionalChecks(db, withKey({ DB: db, POSTMARK_ACCOUNT_TOKEN: WORKER_TOKEN }))).find((r) => r.id === 'postmark_account')!;
		expect(worker).toMatchObject({ state: 'ready' });
		expect(worker.detail).toContain('Worker secret');

		await setAppSecret(db, withKey(), 'postmark_account', APP_TOKEN, admin);
		const app = (await optionalChecks(db, withKey({ DB: db }))).find((r) => r.id === 'postmark_account')!;
		expect(app).toMatchObject({ state: 'ready' });
		expect(app.detail).toContain('in the app');
		expect(JSON.stringify([none, worker, app])).not.toContain(APP_TOKEN);
	});
});

describe('domain auth', () => {
	let realFetch: typeof fetch;
	let tokensSeen: string[] = [];

	beforeEach(() => {
		tokensSeen = [];
		realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = input instanceof Request ? input.url : String(input);
			const host = new URL(url).hostname;
			if (host === 'api.postmarkapp.com') {
				const h = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
				const acct = h.get('X-Postmark-Account-Token');
				if (acct) tokensSeen.push(acct);
				if (url.includes('/domains')) return Response.json({ TotalCount: 0, Domains: [] });
				return Response.json({ ID: 'broadcast', SubscriptionManagementConfiguration: { UnsubscribeHandlingType: 'Custom' } });
			}
			return Response.json({ Status: 0, Answer: [] }, { headers: { 'content-type': 'application/dns-json' } });
		}) as typeof fetch;
	});

	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	const authEnv = (over: Record<string, unknown> = {}) =>
		({ MAIL_TOKEN_KEY: MAIL_KEY, POSTMARK_FROM: 'news@ourco.example', POSTMARK_TOKEN: 'pm-server-785', POSTMARK_STREAM: 'broadcast', ...over }) as any;

	it('uses the token saved in the app when no Worker secret is set', async () => {
		await setAppSecret(db, withKey(), 'postmark_account', APP_TOKEN, admin);
		await runDomainAuthCheck(db, authEnv(), 'manual');
		expect(tokensSeen.length).toBeGreaterThan(0);
		expect(new Set(tokensSeen)).toEqual(new Set([APP_TOKEN]));
	});

	it('the Worker secret wins, and with neither no Domains request is made', async () => {
		await setAppSecret(db, withKey(), 'postmark_account', APP_TOKEN, admin);
		await runDomainAuthCheck(db, authEnv({ POSTMARK_ACCOUNT_TOKEN: WORKER_TOKEN }), 'manual');
		expect(new Set(tokensSeen)).toEqual(new Set([WORKER_TOKEN]));
		await removeAppSecret(db, 'postmark_account');
		tokensSeen = [];
		await runDomainAuthCheck(db, authEnv(), 'manual');
		expect(tokensSeen).toEqual([]);
	});
});

// ---- Review follow-ups: cleaner, registry, memo, atomic writes, Worker-secret lock, leaks ----

/** The first `n`-character slice of `value` found in `text`, else null. */
function sliceIn(text: string, value: string, n: number): string | null {
	for (let i = 0; i + n <= value.length; i++) {
		const part = value.slice(i, i + n);
		if (text.includes(part)) return part;
	}
	return null;
}

async function rowCounts(): Promise<{ secrets: number; audits: number }> {
	const s = await db.prepare('SELECT COUNT(*) AS n FROM integration_secrets WHERE provider = ?').bind(PROVIDER).first<{ n: number }>();
	const a = await db.prepare('SELECT COUNT(*) AS n FROM integration_syncs WHERE provider = ?').bind(PROVIDER).first<{ n: number }>();
	return { secrets: s?.n ?? 0, audits: a?.n ?? 0 };
}

/** A database whose batch always fails (reads go to the real one). */
function failingBatchDb(): D1Database {
	return {
		prepare: (sql: string) => db.prepare(sql),
		batch: async () => {
			throw new Error('batch failed (test)');
		}
	} as unknown as D1Database;
}

/**
 * The real test D1, except that the audit INSERT into integration_syncs uses a `trigger` value its
 * CHECK constraint refuses, so that statement fails inside the real batch (no product seam needed).
 */
function badAuditDb(): D1Database {
	return {
		prepare: (sql: string) => db.prepare(sql.includes('INSERT INTO integration_syncs') ? sql.replace("'token'", "'not-a-trigger'") : sql),
		batch: (stmts: D1PreparedStatement[]) => db.batch(stmts)
	} as unknown as D1Database;
}

/**
 * A database over the real one that counts SELECTs and, while held, pauses each SELECT after it has
 * read its row (so a read can be caught in flight). Writes and batches go straight through.
 */
function gatedDb() {
	let gate: Promise<void> | null = null;
	let letGo: () => void = () => {};
	let markReached: () => void = () => {};
	let reached: Promise<void> = Promise.resolve();
	let reads = 0;
	const stub = {
		prepare(sql: string) {
			const st = db.prepare(sql);
			if (!sql.trim().startsWith('SELECT')) return st;
			reads++;
			return {
				bind: (...args: unknown[]) => {
					const bound = st.bind(...args);
					return {
						first: async () => {
							const row = await bound.first();
							markReached();
							if (gate) await gate;
							return row;
						}
					};
				}
			};
		},
		batch: (stmts: D1PreparedStatement[]) => db.batch(stmts)
	};
	return {
		db: stub as unknown as D1Database,
		reads: () => reads,
		hold() {
			gate = new Promise<void>((r) => {
				letGo = r;
			});
			reached = new Promise<void>((r) => {
				markReached = r;
			});
		},
		reached: () => reached,
		release() {
			gate = null;
			letGo();
		}
	};
}

describe('the cleaner', () => {
	const clean = APP_SECRETS.postmark_account.clean;
	// 20 printable characters, built from short parts.
	const base = ['Qz7w', 'K2mV', 't9xL', 'p4rH', 'n6sa'].join('');
	const mid = (c: string) => base.slice(0, 10) + c + base.slice(10);
	const cases: Array<[string, string, string]> = [
		['a carriage return', mid('\r'), 'spaces or line breaks'],
		['a line feed', mid('\n'), 'spaces or line breaks'],
		['a NUL', mid('\u0000'), 'letters, digits and symbols'],
		['a zero-width space', mid('​'), 'letters, digits and symbols'],
		['a space in the middle', mid(' '), 'spaces or line breaks'],
		['a value that is too short but otherwise valid', base.slice(0, 15), 'too short'],
		['a value that is too long', Array.from({ length: 21 }, () => base.slice(0, 10)).join('-'), 'too long']
	];

	it('accepts the base value', () => {
		expect(clean(base)).toEqual({ ok: true, value: base });
	});

	for (const [name, value, why] of cases) {
		it(`rejects ${name}, without echoing it`, () => {
			const res = clean(value);
			expect(res.ok).toBe(false);
			if (res.ok) return;
			expect(res.error).toContain(why);
			expect(res.error).not.toContain(value);
			expect(sliceIn(res.error, value, 6)).toBeNull();
		});
	}
});

describe('the registry', () => {
	it('every entry: min >= 16 and enforced, provider has the app: prefix, providers unique', () => {
		const entries = Object.values(APP_SECRETS) as AppSecretEntry[];
		expect(entries.length).toBeGreaterThan(0);
		expect(APP_SECRET_PREFIX).toBe('app:');
		expect(APP_SECRET_MIN_LENGTH).toBe(16);
		for (const e of entries) {
			expect(e.min).toBeGreaterThanOrEqual(16);
			expect(e.max).toBeGreaterThanOrEqual(e.min);
			expect(e.provider.startsWith('app:')).toBe(true);
			const ofLength = (n: number) => Array.from({ length: n }, (_, i) => 'Ab3-'[i % 4]).join('');
			expect(e.clean(ofLength(e.min)).ok).toBe(true);
			expect(e.clean(ofLength(e.min - 1)).ok).toBe(false);
			expect(e.clean(ofLength(e.max)).ok).toBe(true);
			expect(e.clean(ofLength(e.max + 1)).ok).toBe(false);
		}
		expect(new Set(entries.map((e) => e.provider)).size).toBe(entries.length);
		expect(APP_SECRETS.postmark_account.provider).toBe('app:postmark_account');
	});

	it('the provider has a readable label for the sync log', () => {
		expect(appSecretProviderLabel('app:postmark_account')).toBe('Postmark account token');
		expect(appSecretProviderLabel('github')).toBeNull();
	});
});

describe('the memo', () => {
	it('an expired entry is dropped before the database is read again', async () => {
		const g = gatedDb();
		expect(await resolveAppSecret(g.db, withKey(), 'postmark_account')).toBe('');
		expect(g.reads()).toBe(1);
		// Saved behind the module's back: the cached negative answer still holds while fresh.
		await storeSecret(db, MAIL_KEY, PROVIDER, APP_TOKEN, admin.id);
		clock.mockReturnValue(FIXED_NOW + APP_SECRET_CACHE_MS - 1);
		expect(await resolveAppSecret(g.db, withKey(), 'postmark_account')).toBe('');
		expect(g.reads()).toBe(1);
		expect(__cachedAppSecretIdsForTests(g.db)).toEqual(['postmark_account']);

		clock.mockReturnValue(FIXED_NOW + APP_SECRET_CACHE_MS + 1);
		g.hold();
		const pending = resolveAppSecret(g.db, withKey(), 'postmark_account');
		await g.reached();
		// Mid re-read: the stale entry is already gone.
		expect(__cachedAppSecretIdsForTests(g.db)).toEqual([]);
		g.release();
		expect(await pending).toBe(APP_TOKEN);
		expect(g.reads()).toBe(2);
		expect(__cachedAppSecretIdsForTests(g.db)).toEqual(['postmark_account']);
	});

	it('a changed MAIL_TOKEN_KEY bypasses a cached negative answer', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		await storeSecret(db, MAIL_KEY, PROVIDER, APP_TOKEN, admin.id);
		// Read with another key: it won't open, so "none" is cached for that key.
		expect(await resolveAppSecret(db, { MAIL_TOKEN_KEY: newKey() }, 'postmark_account')).toBe('');
		expect(await resolveAppSecret(db, withKey(), 'postmark_account')).toBe(APP_TOKEN);
	});

	it('a database read that throws is not cached: the next call reads again', async () => {
		await storeSecret(db, MAIL_KEY, PROVIDER, APP_TOKEN, admin.id);
		let failNext = true;
		const flaky = {
			prepare(sql: string) {
				if (failNext && sql.trim().startsWith('SELECT')) {
					failNext = false;
					throw new Error('D1 read failed (test)');
				}
				return db.prepare(sql);
			},
			batch: (stmts: D1PreparedStatement[]) => db.batch(stmts)
		} as unknown as D1Database;
		expect(await resolveAppSecret(flaky, withKey(), 'postmark_account')).toBe('');
		expect(__cachedAppSecretIdsForTests(flaky)).toEqual([]);
		expect(await resolveAppSecret(flaky, withKey(), 'postmark_account')).toBe(APP_TOKEN);
		expect(__cachedAppSecretIdsForTests(flaky)).toEqual(['postmark_account']);
	});

	it('appSecretInfo ignores the memo: readable right after a save despite a cached "none"', async () => {
		expect(await resolveAppSecret(db, withKey(), 'postmark_account')).toBe('');
		expect(__cachedAppSecretIdsForTests(db)).toEqual(['postmark_account']);
		// Saved without clearing this memo (as another isolate would).
		await storeSecret(db, MAIL_KEY, PROVIDER, APP_TOKEN, admin.id);
		const info = await appSecretInfo(db, withKey(), 'postmark_account');
		expect(info).toMatchObject({ source: 'app', last4: 'a1b2', stored: true, unreadable: false });
		// It neither read nor wrote the memo: the cached negative is still there until it expires.
		expect(await resolveAppSecret(db, withKey(), 'postmark_account')).toBe('');
	});

	it('a read that began before setAppSecret does not overwrite the fresh value', async () => {
		const g = gatedDb();
		g.hold();
		const before = resolveAppSecret(g.db, withKey(), 'postmark_account');
		// It has read "nothing saved" and is paused there.
		await g.reached();
		expect((await setAppSecret(g.db, withKey(), 'postmark_account', APP_TOKEN, admin)).ok).toBe(true);
		g.release();
		expect(await before).toBe('');
		// Its stale answer was not stored.
		expect(__cachedAppSecretIdsForTests(g.db)).toEqual([]);
		expect(await resolveAppSecret(g.db, withKey(), 'postmark_account')).toBe(APP_TOKEN);
	});

	it('a read that began before removeAppSecret does not put the old value back', async () => {
		const g = gatedDb();
		await setAppSecret(g.db, withKey(), 'postmark_account', APP_TOKEN, admin);
		g.hold();
		const before = resolveAppSecret(g.db, withKey(), 'postmark_account');
		await g.reached();
		expect(await removeAppSecret(g.db, 'postmark_account')).toBe(true);
		g.release();
		expect(await before).toBe(APP_TOKEN);
		expect(__cachedAppSecretIdsForTests(g.db)).toEqual([]);
		expect(await resolveAppSecret(g.db, withKey(), 'postmark_account')).toBe('');
	});
});

describe('atomic set and remove', () => {
	it('a failed batch on set stores nothing, writes no audit row, and does not claim it was saved', async () => {
		const res = await setAppSecret(failingBatchDb(), withKey(), 'postmark_account', APP_TOKEN, admin);
		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.error).toContain('may not have been saved');
			expect(res.error).not.toContain(APP_TOKEN);
		}
		expect(await rowCounts()).toEqual({ secrets: 0, audits: 0 });

		const viaAction = (await actions.setAccountToken(
			pageEvent('setAccountToken', { user: admin, form: { value: APP_TOKEN }, envOver: { DB: failingBatchDb() } })
		)) as any;
		expect(viaAction.status).toBe(400);
		expect(String(viaAction.data.accountTokenError)).toContain('may not have been saved');
		expect(await rowCounts()).toEqual({ secrets: 0, audits: 0 });
	});

	it('a failed batch on remove keeps the value, writes no audit row, and does not claim it was removed', async () => {
		expect((await setAppSecret(db, withKey(), 'postmark_account', APP_TOKEN, admin)).ok).toBe(true);
		expect(await rowCounts()).toEqual({ secrets: 1, audits: 1 });

		await expect(removeAppSecret(failingBatchDb(), 'postmark_account')).rejects.toThrow();
		expect(await rowCounts()).toEqual({ secrets: 1, audits: 1 });

		const viaAction = (await actions.removeAccountToken(
			pageEvent('removeAccountToken', { user: admin, envOver: { DB: failingBatchDb() } })
		)) as any;
		expect(viaAction.status).toBe(500);
		expect(String(viaAction.data.accountTokenError)).toContain('may not have been removed');
		expect(await rowCounts()).toEqual({ secrets: 1, audits: 1 });
		expect(await resolveAppSecret(db, withKey(), 'postmark_account')).toBe(APP_TOKEN);
	});

	it('against the real D1: a refused audit row rolls back the secret row too (set)', async () => {
		const res = await setAppSecret(badAuditDb(), withKey(), 'postmark_account', APP_TOKEN, admin);
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.error).toContain('may not have been saved');
		expect(await rowCounts()).toEqual({ secrets: 0, audits: 0 });
		expect(await resolveAppSecret(db, withKey(), 'postmark_account')).toBe('');
	});

	it('against the real D1: a refused removal audit keeps the row (remove)', async () => {
		expect((await setAppSecret(db, withKey(), 'postmark_account', APP_TOKEN, admin)).ok).toBe(true);
		await expect(removeAppSecret(badAuditDb(), 'postmark_account')).rejects.toThrow();
		expect(await rowCounts()).toEqual({ secrets: 1, audits: 1 });
		expect(await resolveAppSecret(db, withKey(), 'postmark_account')).toBe(APP_TOKEN);
	});

	it('removing when nothing is saved writes no audit row', async () => {
		expect(await removeAppSecret(db, 'postmark_account')).toBe(false);
		expect(await rowCounts()).toEqual({ secrets: 0, audits: 0 });
	});
});

describe('Worker secret lock', () => {
	it('set is refused while the Worker secret is set: nothing stored, no audit row', async () => {
		const res = await setAppSecret(db, withKey({ POSTMARK_ACCOUNT_TOKEN: WORKER_TOKEN }), 'postmark_account', APP_TOKEN, admin);
		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.error).toContain('Cloudflare');
			expect(res.error).toContain('POSTMARK_ACCOUNT_TOKEN');
			expect(res.error).not.toContain(APP_TOKEN);
			expect(res.error).not.toContain(WORKER_TOKEN);
		}
		expect(await rowCounts()).toEqual({ secrets: 0, audits: 0 });

		const viaAction = (await actions.setAccountToken(
			pageEvent('setAccountToken', { user: admin, form: { value: APP_TOKEN }, envOver: { POSTMARK_ACCOUNT_TOKEN: WORKER_TOKEN } })
		)) as any;
		expect(viaAction.status).toBe(400);
		expect(String(viaAction.data.accountTokenError)).toContain('in use');
		expect(await rowCounts()).toEqual({ secrets: 0, audits: 0 });
	});

	it('a blank Worker secret does not lock', async () => {
		expect((await setAppSecret(db, withKey({ POSTMARK_ACCOUNT_TOKEN: '   ' }), 'postmark_account', APP_TOKEN, admin)).ok).toBe(true);
	});
});

describe('Settings → Sending access', () => {
	it('a signed-out request cannot load the page or call either action', async () => {
		await expect(load(pageEvent(null, { user: null }))).rejects.toMatchObject({ status: 403 });
		await expect(actions.setAccountToken(pageEvent('setAccountToken', { user: null, form: { value: APP_TOKEN } }))).rejects.toMatchObject({ status: 403 });
		await expect(actions.removeAccountToken(pageEvent('removeAccountToken', { user: null }))).rejects.toMatchObject({ status: 403 });
		expect(await rowCounts()).toEqual({ secrets: 0, audits: 0 });
	});

	it('a member cannot either, and a saved value stays', async () => {
		await setAppSecret(db, withKey(), 'postmark_account', APP_TOKEN, admin);
		await expect(load(pageEvent(null, { user: member }))).rejects.toMatchObject({ status: 403 });
		await expect(actions.setAccountToken(pageEvent('setAccountToken', { user: member, form: { value: WORKER_TOKEN } }))).rejects.toMatchObject({ status: 403 });
		await expect(actions.removeAccountToken(pageEvent('removeAccountToken', { user: member }))).rejects.toMatchObject({ status: 403 });
		expect(await rowCounts()).toEqual({ secrets: 1, audits: 1 });
		expect(await resolveAppSecret(db, withKey(), 'postmark_account')).toBe(APP_TOKEN);
	});
});

describe('resolveMailCredentials: account token precedence', () => {
	it('the Worker secret wins over the app value', async () => {
		await setAppSecret(db, withKey(), 'postmark_account', APP_TOKEN, admin);
		const creds = await resolveMailCredentials(db, withKey({ POSTMARK_ACCOUNT_TOKEN: WORKER_TOKEN }));
		expect(creds.postmark.accountToken).toBe(WORKER_TOKEN);
	});

	it('only the app value: the app value', async () => {
		await setAppSecret(db, withKey(), 'postmark_account', APP_TOKEN, admin);
		expect((await resolveMailCredentials(db, withKey())).postmark.accountToken).toBe(APP_TOKEN);
	});

	it('db = null: the Worker secret, else empty', async () => {
		await setAppSecret(db, withKey(), 'postmark_account', APP_TOKEN, admin);
		expect((await resolveMailCredentials(null, withKey({ POSTMARK_ACCOUNT_TOKEN: WORKER_TOKEN }))).postmark.accountToken).toBe(WORKER_TOKEN);
		expect((await resolveMailCredentials(null, withKey())).postmark.accountToken).toBe('');
	});
});

describe('leak checks', () => {
	// Built from short parts; ends in a1b2 like the other fakes.
	const LEAK_TOKEN = ['Qz7w', 'K2mV', 't9xL', 'p4rH', 'n6s', 'a1b2'].join('');

	it('info and action results hold neither the value nor any 8-character slice of it', async () => {
		// Everything logged during the flow, unreadable-blob path included.
		const logged: string[] = [];
		const capture = (...args: unknown[]) => {
			logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack ?? ''}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
		};
		vi.spyOn(console, 'error').mockImplementation(capture);
		vi.spyOn(console, 'warn').mockImplementation(capture);
		vi.spyOn(console, 'log').mockImplementation(capture);
		const outputs: unknown[] = [];
		outputs.push(await appSecretInfo(db, withKey(), 'postmark_account'));
		outputs.push(await actions.setAccountToken(pageEvent('setAccountToken', { user: admin, form: { value: LEAK_TOKEN } })));
		outputs.push(await appSecretInfo(db, withKey(), 'postmark_account'));
		outputs.push(await appSecretInfo(db, withKey({ POSTMARK_ACCOUNT_TOKEN: WORKER_TOKEN }), 'postmark_account'));
		outputs.push(await appSecretInfo(db, {}, 'postmark_account'));
		outputs.push(await load(pageEvent(null, { user: admin })));
		// Refusals that saw the value: bad characters, the Worker-secret lock, no key.
		outputs.push(await actions.setAccountToken(pageEvent('setAccountToken', { user: admin, form: { value: `${LEAK_TOKEN} x` } })));
		outputs.push(
			await actions.setAccountToken(
				pageEvent('setAccountToken', { user: admin, form: { value: LEAK_TOKEN }, envOver: { POSTMARK_ACCOUNT_TOKEN: WORKER_TOKEN } })
			)
		);
		outputs.push(await actions.setAccountToken(pageEvent('setAccountToken', { user: admin, form: { value: LEAK_TOKEN }, envOver: { MAIL_TOKEN_KEY: '' } })));
		outputs.push(await setAppSecret(failingBatchDb(), withKey(), 'postmark_account', LEAK_TOKEN, admin));
		outputs.push(await resolveAppSecret(db, withKey(), 'postmark_account') === LEAK_TOKEN);
		// Unreadable: another MAIL_TOKEN_KEY, then a corrupt blob.
		clearAppSecretCache(db);
		outputs.push(await resolveAppSecret(db, { MAIL_TOKEN_KEY: newKey() }, 'postmark_account'));
		outputs.push(await appSecretInfo(db, { MAIL_TOKEN_KEY: newKey() }, 'postmark_account'));
		await db.prepare('UPDATE integration_secrets SET blob = ? WHERE provider = ?').bind('v1.not-a-real-blob', PROVIDER).run();
		clearAppSecretCache(db);
		outputs.push(await resolveAppSecret(db, withKey(), 'postmark_account'));
		outputs.push(await appSecretInfo(db, withKey(), 'postmark_account'));
		outputs.push(await actions.removeAccountToken(pageEvent('removeAccountToken', { user: admin })));
		const text = JSON.stringify(outputs);
		expect(text).not.toContain(LEAK_TOKEN);
		expect(sliceIn(text, LEAK_TOKEN, 8)).toBeNull();
		const logs = logged.join('\n');
		expect(logs).not.toContain(LEAK_TOKEN);
		expect(sliceIn(logs, LEAK_TOKEN, 8)).toBeNull();
	});
});
