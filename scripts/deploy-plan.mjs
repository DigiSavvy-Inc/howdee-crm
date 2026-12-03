/**
 * `npm run deploy` (scripts/deploy.mjs runs this). Pure: every command, file and random byte goes
 * through the context, so tests drive it with a fake runner. No node imports (the unit test runs
 * in workerd). Spec: docs/easy-install.md → "What the deploy does" (#730).
 *
 * Two modes, picked from local files and flags before any network call:
 *
 * - **classic** — an existing install (wrangler.jsonc has a real D1 database_id, no unfinished
 *   install, no flag, not Workers Builds). Exactly the pre-#730 deploy: `wrangler d1 migrations apply <database_name>
 *   --remote`, `npm run build`, `wrangler deploy`, interactive, nothing listed, created, written or
 *   generated. (#741: the upload is refused unless the build is the wrapped one, and the build's
 *   deploy redirect is deleted after it; both apply to install mode too.)
 * - **install** — a new install (config just written from the template, no or all-zero database_id,
 *   a pending-install marker, `--setup` / `--new-setup-token`, or any Workers Builds run — #768:
 *   Cloudflare writes the real database_id before the build). Order: database → bucket →
 *   WORKER_NAME → migrations → build → upload (with any missing secrets) → setup link → secrets
 *   check (a name this run uploaded and the list doesn't show, after one more look, gets the same
 *   value again with `wrangler secret bulk`; still missing = exit 1; a name set before the run is
 *   never written) → address. A failing step
 *   stops the run; a failed migration uploads nothing. A secret value is never logged: generated
 *   secrets reach wrangler only through the temporary secrets file the context creates and deletes
 *   (`wrangler deploy --secrets-file`). The one value ever printed is a SETUP_TOKEN this run
 *   generated, inside the one-time setup link's URL fragment.
 */

import {
	configFromTemplate,
	isPlaceholderDatabaseId,
	needsPublicUrl,
	readConfig,
	readDatabaseBinding,
	readVar,
	setDatabaseId,
	setVar,
	stripJsonc
} from './install-config.mjs';
import { WRAPPER_MARKER } from './wrap-worker-lib.mjs';

export const CONFIG_FILE = 'wrangler.jsonc';
export const TEMPLATE_FILE = 'wrangler.example.jsonc';
/** Pending-install marker: git-ignored (.wrangler), holds step and resource names only, never a secret. */
export const MARKER_FILE = '.wrangler/howdee-install.json';

/**
 * #741: `npm run build` (adapter-cloudflare 9) writes this redirect; `wrangler deploy` with no
 * `--config` uploads the config it names. The deploy deletes it after its last upload, so a later
 * hand-run `wrangler deploy` without a fresh build reads wrangler.jsonc, which has an assets
 * binding but no `main` and no assets `directory`, and wrangler stops with "Cannot use assets with
 * a binding in an assets-only Worker" instead of uploading a stale build; commands run from
 * heartbeat/ never find it. That only holds while wrangler.jsonc keeps that shape, so
 * `configLayoutProblem` refuses to deploy otherwise.
 */
export const DEPLOY_REDIRECT = '.wrangler/deploy/config.json';
/** #741: the adapter's generated deploy config, and the Worker entry the build wraps. */
export const BUILT_CONFIG = '.svelte-kit/cloudflare/worker/wrangler.json';
export const BUILT_ENTRY = '.svelte-kit/cloudflare/worker/index.js';

/** Command-line flags (`npm run deploy -- --setup`). */
export const FLAGS = Object.freeze({
	'--setup': 'setup',
	'--adopt-database': 'adoptDatabase',
	'--new-setup-token': 'newSetupToken'
});

/**
 * Secrets the deploy generates when missing. `encoding` is how the random bytes are written.
 * SETUP_TOKEN is separate: only while no user exists, and never in CI (it would land in a build log).
 */
export const GENERATED_SECRETS = Object.freeze([
	{ name: 'SESSION_SECRET', bytes: 32, encoding: 'base64url' },
	{ name: 'WEBHOOK_KEY', bytes: 32, encoding: 'hex' },
	{ name: 'CRON_KEY', bytes: 32, encoding: 'hex' },
	{ name: 'INGEST_KEY', bytes: 32, encoding: 'hex' },
	{ name: 'MAIL_TOKEN_KEY', bytes: 32, encoding: 'base64url' }
]);
export const SETUP_TOKEN = Object.freeze({ name: 'SETUP_TOKEN', bytes: 24, encoding: 'base64url' });

/** Cloudflare API token permission each command needs, for the one-line refusal message. */
const PERMISSIONS = [
	{ prefix: ['wrangler', 'd1'], permission: 'Account · D1 · Edit' },
	{ prefix: ['wrangler', 'r2'], permission: 'Account · Workers R2 Storage · Edit' },
	{ prefix: ['wrangler', 'secret'], permission: 'Account · Workers Scripts · Edit' },
	{ prefix: ['wrangler', 'deploy'], permission: 'Account · Workers Scripts · Edit' }
];

const NEW_TOKEN_HINT = '`npm run deploy -- --new-setup-token`';

/** #768: the short wait before a second look at the secret list (`ctx.sleep`, a no-op when absent). */
export const RELIST_WAIT_MS = 2000;
/**
 * #768: guard 1's way out when the Worker really is new (names only, never a value).
 */
const WORKER_REALLY_NEW_HINT = `Run the deploy again. If it stops here every time, this Worker really is new (renamed, deleted, or a database adopted with --adopt-database): set ${GENERATED_SECRETS.map((s) => s.name).join(', ')} on it with \`npx wrangler secret put <NAME>\` (use the original MAIL_TOKEN_KEY if integration tokens are saved), then run the deploy again.`;

/** #768: the longer wait before a third look, on an install that already has users. */
export const RELIST_WAIT_LONG_MS = 6000;

/**
 * Wait `ms` through the context (scripts/deploy.mjs blocks; tests record it). No-op without one.
 * @param {{ sleep?: (ms: number) => void }} ctx
 * @param {number} ms
 * @returns {void}
 */
function pause(ctx, ms) {
	if (typeof ctx.sleep === 'function') ctx.sleep(ms);
}
/**
 * #747: /setup refuses a SETUP_TOKEN shorter than this (after trimming); keep in step with
 * SETUP_TOKEN_MIN_LENGTH in src/lib/server/setup.ts. A generated token (24 bytes, base64url) is 32.
 */
export const SETUP_TOKEN_MIN_LENGTH = 20;
const SETUP_TOKEN_MIN_TEXT = `at least ${SETUP_TOKEN_MIN_LENGTH} characters`;

/**
 * @typedef {{ code: number, stdout?: string, stderr?: string }} RunResult
 * @typedef {{
 *   run(step: string[], opts?: { capture?: boolean }): RunResult,
 *   exists(file: string): boolean,
 *   read(file: string): string,
 *   write(file: string, text: string): void,
 *   remove(file: string): void,
 *   randomBytes(n: number): Uint8Array,
 *   withSecretsFile<T>(secrets: Record<string, string>, fn: (path: string) => T): T,
 *   log(line: string): void,
 *   sleep?(ms: number): void,
 *   argv?: string[],
 *   ci?: boolean,
 *   workersBuilds?: boolean
 * }} DeployContext
 * @typedef {{ setup: boolean, adoptDatabase: boolean, newSetupToken: boolean }} DeployFlags
 * @typedef {{ database?: string, bucket?: string, createdDatabase?: string, createdBucket?: string, steps?: string[] }} Marker
 */

// ---------------------------------------------------------------------------------------------
// Classic mode: the pre-#730 deploy, unchanged.

/**
 * @param {string} databaseName D1 `database_name` for the `DB` binding in wrangler.jsonc
 * @returns {string[][]}
 */
export function deployPlan(databaseName) {
	if (!databaseName) throw new Error('D1 database name is required');
	return [
		['wrangler', 'd1', 'migrations', 'apply', databaseName, '--remote'],
		['npm', 'run', 'build'],
		['wrangler', 'deploy']
	];
}

/**
 * Read the `database_name` next to the D1 binding `DB` (the pre-#730 lookup, kept as is).
 * @param {string} wranglerConfig contents of wrangler.jsonc
 * @returns {string}
 */
export function databaseNameFromWranglerConfig(wranglerConfig) {
	const bindingAt = wranglerConfig.search(/"binding"\s*:\s*"DB"/);
	if (bindingAt < 0) {
		throw new Error('wrangler config has no D1 binding "DB"');
	}
	const window = wranglerConfig.slice(Math.max(0, bindingAt - 400), bindingAt + 400);
	const name = window.match(/"database_name"\s*:\s*"([^"]+)"/);
	if (!name || !name[1]) {
		throw new Error('D1 binding "DB" has no database_name');
	}
	return name[1];
}

// ---------------------------------------------------------------------------------------------
// Pure helpers.

/**
 * @param {string[] | undefined} argv
 * @returns {{ flags: DeployFlags, error: string | null }}
 */
export function parseArgs(argv) {
	/** @type {DeployFlags} */
	const flags = { setup: false, adoptDatabase: false, newSetupToken: false };
	for (const arg of argv ?? []) {
		const key = /** @type {keyof DeployFlags | undefined} */ (FLAGS[/** @type {keyof typeof FLAGS} */ (arg)]);
		if (!key) return { flags, error: `Unknown option "${arg}". Options: ${Object.keys(FLAGS).join(', ')}.` };
		flags[key] = true;
	}
	return { flags, error: null };
}

/**
 * Pick the mode from local facts only. #768: Workers Builds never takes the classic path:
 * Cloudflare writes the real database_id into its copy of wrangler.jsonc before the build, so the
 * id says nothing about whether this install finished. The install flow is safe to repeat
 * (database kept, bucket found, only missing secrets set).
 * @param {{ configExisted: boolean, databaseId: string | null, markerExists: boolean, flags: DeployFlags, workersBuilds?: boolean }} facts
 * @returns {{ mode: 'classic' | 'install', reason: string }}
 */
export function chooseMode(facts) {
	if (!facts.configExisted) return { mode: 'install', reason: `${CONFIG_FILE} was just written from ${TEMPLATE_FILE}` };
	if (facts.flags.setup) return { mode: 'install', reason: '--setup was passed' };
	if (facts.flags.newSetupToken) return { mode: 'install', reason: '--new-setup-token was passed' };
	if (facts.markerExists) return { mode: 'install', reason: `an earlier install run didn't finish (${MARKER_FILE})` };
	if (isPlaceholderDatabaseId(facts.databaseId)) return { mode: 'install', reason: `${CONFIG_FILE} has no D1 database_id` };
	if (facts.workersBuilds) return { mode: 'install', reason: 'Workers Builds: every build checks the database, bucket and secrets' };
	return { mode: 'classic', reason: `${CONFIG_FILE} has a D1 database_id` };
}

/** @param {string | undefined} s */
export function stripAnsi(s) {
	// eslint-disable-next-line no-control-regex
	return (s ?? '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\u001b\][^\u0007]*\u0007/g, '');
}

/** @param {Uint8Array} bytes */
export function toHex(bytes) {
	return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** @param {Uint8Array} bytes */
export function toBase64url(bytes) {
	let bin = '';
	for (const b of bytes) bin += String.fromCharCode(b);
	return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * @param {{ bytes: number, encoding: string }} spec
 * @param {(n: number) => Uint8Array} randomBytes
 */
export function generateValue(spec, randomBytes) {
	const bytes = randomBytes(spec.bytes);
	if (!(bytes instanceof Uint8Array) || bytes.length !== spec.bytes) throw new Error('random source returned the wrong length');
	return spec.encoding === 'hex' ? toHex(bytes) : toBase64url(bytes);
}

/**
 * Parse JSON from a command's stdout, skipping any text before the first `[` or `{`.
 * @param {string | undefined} out
 */
export function parseJsonOutput(out) {
	const text = stripAnsi(out).trim();
	try {
		return JSON.parse(text);
	} catch {
		const start = text.search(/[[{]/);
		if (start < 0) return null;
		const end = Math.max(text.lastIndexOf(']'), text.lastIndexOf('}'));
		try {
			return JSON.parse(text.slice(start, end + 1));
		} catch {
			return null;
		}
	}
}

/**
 * `wrangler d1 list --json` → [{ uuid, name }].
 * @param {string | undefined} out
 * @returns {{ uuid: string, name: string }[] | null}
 */
export function parseDatabases(out) {
	const json = parseJsonOutput(out);
	if (!Array.isArray(json)) return null;
	return json
		.filter((d) => d && typeof d.name === 'string')
		.map((d) => ({ uuid: String(d.uuid ?? d.id ?? ''), name: d.name }));
}

/**
 * The id in `wrangler d1 create` output (it prints a config snippet with `"database_id": "<uuid>"`).
 * @param {string | undefined} out
 */
export function parseCreatedDatabaseId(out) {
	const m = stripAnsi(out).match(/database_id"?\s*[:=]\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i);
	return m ? m[1] : null;
}

/**
 * `wrangler r2 bucket list` (text only, no JSON option: `name: <bucket>` lines) → names. It is a
 * single page from the API.
 * @param {string | undefined} out
 */
export function parseBuckets(out) {
	return [...stripAnsi(out).matchAll(/^[ \t]*name:[ \t]*(\S+)[ \t]*$/gm)].map((m) => m[1]);
}

/**
 * `wrangler secret list --format json` → names (values are never listed by wrangler).
 * @param {string | undefined} out
 * @returns {string[] | null}
 */
export function parseSecretNames(out) {
	const json = parseJsonOutput(out);
	if (!Array.isArray(json)) return null;
	return json.filter((s) => s && typeof s.name === 'string').map((s) => s.name);
}

/**
 * `wrangler d1 execute … --json` of `SELECT COUNT(*) AS n FROM users` → the count, or null.
 * @param {string | undefined} out
 */
export function parseUserCount(out) {
	const json = parseJsonOutput(out);
	const first = Array.isArray(json) ? json[0] : json;
	const n = first?.results?.[0]?.n;
	return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

/**
 * The first workers.dev address in `wrangler deploy` output.
 * @param {string | undefined} out
 */
export function parseWorkerUrl(out) {
	const m = stripAnsi(out).match(/https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.workers\.dev\b/i);
	return m ? m[0] : null;
}

/** @param {string} s */
function escapeRe(s) {
	return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * wrangler's own message for `secret list` on a Worker that doesn't exist yet:
 * `Worker "<name>" not found.` (optionally ` (env: <env>)` before "not found").
 * @param {RunResult} result
 * @param {string} workerName
 */
export function isWorkerNotFound(result, workerName) {
	return new RegExp(`Worker "${escapeRe(workerName)}"(?: \\(env: [^)]*\\))? not found\\.`).test(output(result));
}

/**
 * What to do about the `DB` database in install mode.
 * @param {{ name: string, id: string | null }} db from wrangler.jsonc
 * @param {{ uuid: string, name: string }[]} existing on the account
 * @param {{ workersBuilds?: boolean, adoptDatabase?: boolean, createdByThisInstall?: boolean }} [opts]
 * @returns {{ action: 'keep' } | { action: 'adopt', id: string, why: string } | { action: 'create' } | { action: 'stop', message: string }}
 */
export function planDatabase(db, existing, opts = {}) {
	if (!isPlaceholderDatabaseId(db.id)) {
		if (existing.some((d) => d.uuid === db.id)) return { action: 'keep' };
		// Never create a replacement and never overwrite a real id.
		return {
			action: 'stop',
			message: `Database "${db.name}" in ${CONFIG_FILE}: this database id is not on the logged-in Cloudflare account; check \`wrangler whoami\` or CLOUDFLARE_ACCOUNT_ID.`
		};
	}
	const byName = existing.find((d) => d.name === db.name);
	if (!byName) return { action: 'create' };
	if (opts.createdByThisInstall) return { action: 'adopt', id: byName.uuid, why: 'created by an earlier run of this install' };
	// Workers Builds provisions the database from the config before the deploy command runs. A
	// same-named database is adopted here because a button install has no other way to find its own
	// database on a later build; telling its own from another install's is tracked separately.
	if (opts.workersBuilds) return { action: 'adopt', id: byName.uuid, why: 'provisioned by Workers Builds' };
	if (opts.adoptDatabase) return { action: 'adopt', id: byName.uuid, why: '--adopt-database' };
	return {
		action: 'stop',
		message: `A database named "${db.name}" already exists on this account and this install didn't create it. Change database_name in ${CONFIG_FILE}, or run \`npm run deploy -- --adopt-database\` to use that database.`
	};
}

/**
 * The secrets to generate: every GENERATED_SECRETS name that isn't set, plus SETUP_TOKEN while no
 * user exists (not in CI). Existing values are never read. The one replacement: `newSetupToken`
 * replaces SETUP_TOKEN (only that name, only with no user, never in CI).
 * @param {string[]} setNames
 * @param {{ users: number | null, ci?: boolean, newSetupToken?: boolean }} state
 * @param {(n: number) => Uint8Array} randomBytes
 * @returns {{ secrets: Record<string, string>, setupToken: string | null }}
 */
export function planSecrets(setNames, state, randomBytes) {
	const have = new Set(setNames);
	/** @type {Record<string, string>} */
	const secrets = {};
	for (const spec of GENERATED_SECRETS) {
		if (!have.has(spec.name)) secrets[spec.name] = generateValue(spec, randomBytes);
	}
	let setupToken = null;
	if (state.users === 0 && !state.ci && (state.newSetupToken || !have.has(SETUP_TOKEN.name))) {
		setupToken = generateValue(SETUP_TOKEN, randomBytes);
		secrets[SETUP_TOKEN.name] = setupToken;
	}
	return { secrets, setupToken };
}

/** @param {string[]} step */
function stepText(step) {
	return step.join(' ');
}

/** @param {RunResult} r */
function output(r) {
	return stripAnsi(`${r.stdout ?? ''}\n${r.stderr ?? ''}`);
}

/**
 * Wrangler can't pick an account without a terminal. Its message lists the accounts; we don't.
 * @param {RunResult} result
 */
export function multiAccountLine(result) {
	if (!/More than one account available/i.test(output(result))) return null;
	return 'This Cloudflare login can reach more than one account and wrangler can\'t ask which one here. Set CLOUDFLARE_ACCOUNT_ID to the account to install into and run npm run deploy again (account_id in wrangler.jsonc alone is not enough: `wrangler r2 bucket list` doesn\'t read it).';
}

/**
 * One clear line when Cloudflare refused a command for lack of a login or permission, else null.
 * Only an API refusal counts (authentication error / code 10000, or a 403 from the API), never a
 * local file error such as EACCES.
 * @param {string[]} step
 * @param {RunResult} result
 */
export function refusalLine(step, result) {
	const out = output(result);
	if (/not logged in|not authenticated|CLOUDFLARE_API_TOKEN environment variable/i.test(out)) {
		return `"${stepText(step)}" needs a Cloudflare login: run \`npx wrangler login\`, or set CLOUDFLARE_API_TOKEN.`;
	}
	const apiRefusal =
		/Authentication error|\[code: 1000[01]\]/i.test(out) ||
		(/A request to the Cloudflare API/i.test(out) && /\b403\b|Forbidden|Unauthorized|not authorized/i.test(out));
	if (!apiRefusal) return null;
	const rule = PERMISSIONS.find((p) => p.prefix.every((part, i) => step[i] === part));
	const permission = rule ? rule.permission : 'the right';
	return `Cloudflare refused "${stepText(step)}": the API token needs the "${permission}" permission.`;
}

/**
 * Report a failed step and return its exit code (at least 1).
 * @param {DeployContext} ctx
 * @param {string[]} step
 * @param {RunResult} result
 */
function fail(ctx, step, result) {
	const line = multiAccountLine(result) ?? refusalLine(step, result);
	if (line) {
		ctx.log(line);
	} else {
		const detail = stripAnsi(result.stderr || result.stdout || '').trim();
		if (detail) ctx.log(detail);
		ctx.log(`"${stepText(step)}" failed. Nothing after it ran.`);
	}
	return result.code || 1;
}

/**
 * A captured wrangler command (the runner disables colour); ANSI is stripped as well.
 * @param {DeployContext} ctx
 * @param {string[]} step
 * @returns {RunResult}
 */
function capture(ctx, step) {
	const r = ctx.run(step, { capture: true });
	return { code: r.code, stdout: stripAnsi(r.stdout), stderr: stripAnsi(r.stderr) };
}

/** @param {DeployContext} ctx @param {RunResult} r */
function echo(ctx, r) {
	for (const part of [r.stdout, r.stderr]) {
		const text = (part ?? '').trim();
		if (text) ctx.log(text);
	}
}

/** @param {DeployContext} ctx @returns {Marker} */
function readMarker(ctx) {
	if (!ctx.exists(MARKER_FILE)) return {};
	try {
		const m = JSON.parse(ctx.read(MARKER_FILE));
		return m && typeof m === 'object' ? m : {};
	} catch {
		return {};
	}
}

/** @param {DeployContext} ctx @param {Marker} marker */
function writeMarker(ctx, marker) {
	ctx.write(MARKER_FILE, `${JSON.stringify(marker, null, '\t')}\n`);
}

/**
 * `base` joined with a relative POSIX path, `.` / `..` resolved; null when `rel` is absolute or
 * climbs above the root.
 * @param {string} base
 * @param {string} rel
 */
export function joinPosix(base, rel) {
	if (rel.startsWith('/') || /^[A-Za-z]:[\\/]/.test(rel)) return null;
	/** @type {string[]} */
	const out = [];
	for (const part of `${base}/${rel}`.replace(/\\/g, '/').split('/')) {
		if (part === '' || part === '.') continue;
		if (part === '..') {
			if (!out.length) return null;
			out.pop();
		} else out.push(part);
	}
	return out.join('/');
}

/**
 * #741: why the build in the working folder must not be uploaded, or null when it may: the
 * redirect must name the adapter's generated config, and the Worker entry must be the wrapped one
 * (scripts/wrap-worker.mjs), so a `wrangler deploy` never ships a Worker without its clock or a
 * half-written build.
 * @param {Pick<DeployContext, 'exists' | 'read'>} ctx
 * @returns {string | null}
 */
export function builtWorkerProblem(ctx) {
	const rebuild = 'Run `npm run build` (or `npm run deploy`) and try again.';
	if (ctx.exists(CONFIG_FILE)) {
		const layout = configLayoutProblem(ctx.read(CONFIG_FILE));
		if (layout) return layout.replace(' Nothing was run.', ' Nothing was uploaded.');
	}
	if (!ctx.exists(DEPLOY_REDIRECT)) return `Nothing to upload: ${DEPLOY_REDIRECT} is missing, so there is no fresh build. ${rebuild}`;
	/** @type {unknown} */
	let configPath;
	try {
		configPath = JSON.parse(ctx.read(DEPLOY_REDIRECT))?.configPath;
	} catch {
		return `${DEPLOY_REDIRECT} is not valid JSON. ${rebuild}`;
	}
	const target = typeof configPath === 'string' ? joinPosix('.wrangler/deploy', configPath) : null;
	if (target !== BUILT_CONFIG) {
		return `${DEPLOY_REDIRECT} points at ${JSON.stringify(configPath ?? null)}, not ${BUILT_CONFIG}. ${rebuild}`;
	}
	if (!ctx.exists(BUILT_CONFIG)) return `${BUILT_CONFIG} is missing. ${rebuild}`;
	if (!ctx.exists(BUILT_ENTRY) || !ctx.read(BUILT_ENTRY).startsWith(WRAPPER_MARKER)) {
		return `${BUILT_ENTRY} is not the wrapped Worker (scripts/wrap-worker.mjs did not run on this build), so it has no scheduled handler. ${rebuild}`;
	}
	return null;
}

/**
 * #741: why wrangler.jsonc is not on the adapter-cloudflare 9 shape, or null. No `main` (the adapter
 * sets the entry), and `assets` with a `binding` but no `directory` (the adapter sets the folder).
 * With that shape a hand-run `wrangler deploy` that finds no build redirect stops with an error; with
 * an old `directory` and no binding it could publish the static files alone.
 * @param {string} text contents of wrangler.jsonc
 * @returns {string | null}
 */
export function configLayoutProblem(text) {
	/** @type {any} */
	let cfg;
	try {
		cfg = JSON.parse(stripJsonc(text));
	} catch (e) {
		return `${CONFIG_FILE} isn't valid JSONC: ${e instanceof Error ? e.message : e}`;
	}
	/** @type {string[]} */
	const fixes = [];
	if (cfg?.main !== undefined) fixes.push('remove "main"');
	const assets = cfg?.assets;
	if (assets && typeof assets === 'object' && assets.directory !== undefined) fixes.push('remove "directory" under "assets"');
	if (!assets || typeof assets !== 'object' || typeof assets.binding !== 'string' || !assets.binding) fixes.push('set "assets": { "binding": "ASSETS" }');
	if (!fixes.length) return null;
	return `${CONFIG_FILE} still has the build settings from before SvelteKit 3 (#741): ${fixes.join(', ')}. The build sets the Worker entry and the assets folder itself now. Nothing was run.`;
}

/**
 * #741: delete the build's deploy redirect (only that file; the rest of .wrangler stays).
 * @param {DeployContext} ctx
 */
function dropRedirect(ctx) {
	try {
		if (ctx.exists(DEPLOY_REDIRECT)) ctx.remove(DEPLOY_REDIRECT);
	} catch (e) {
		ctx.log(`Warning: couldn't delete ${DEPLOY_REDIRECT} (${e instanceof Error ? e.message : String(e)}). Delete it by hand before running wrangler in heartbeat/.`);
	}
}

/**
 * Names of the secrets set on the Worker (never values). Only wrangler's "Worker … not found" means
 * a Worker that doesn't exist yet (none set); any other failure is reported and returns its code.
 * @param {DeployContext} ctx
 * @param {string} workerName
 * @returns {{ names: string[], workerIsNew: boolean } | { code: number }}
 */
function listSecretNames(ctx, workerName) {
	const step = ['wrangler', 'secret', 'list', '--format', 'json'];
	const r = capture(ctx, step);
	if (r.code !== 0) {
		if (!multiAccountLine(r) && !refusalLine(step, r) && isWorkerNotFound(r, workerName)) return { names: [], workerIsNew: true };
		return { code: fail(ctx, step, r) };
	}
	const names = parseSecretNames(r.stdout);
	if (!names) {
		ctx.log(`Couldn't read the secret names from "${stepText(step)}".`);
		return { code: 1 };
	}
	return { names, workerIsNew: false };
}

/**
 * GENERATED_SECRETS names missing from `names`.
 * @param {string[]} names
 * @returns {string[]}
 */
export function missingGeneratedSecrets(names) {
	const have = new Set(names);
	return GENERATED_SECRETS.map((s) => s.name).filter((n) => !have.has(n));
}

/**
 * Report a step that failed after the upload ran (never says "nothing after it ran": the app is
 * already uploaded). Returns its exit code (at least 1).
 * @param {DeployContext} ctx
 * @param {string[]} step
 * @param {RunResult} result
 * @param {string} what what this means for the install, one sentence
 * @returns {number}
 */
function failAfterUpload(ctx, step, result, what) {
	const line = multiAccountLine(result) ?? refusalLine(step, result);
	if (line) {
		ctx.log(line);
	} else {
		const detail = stripAnsi(result.stderr || result.stdout || '').trim();
		if (detail) ctx.log(detail);
	}
	ctx.log(`"${stepText(step)}" failed after the upload. The upload did run; ${what}`);
	return result.code || 1;
}

/**
 * #768: the secret names after the upload. Unlike `listSecretNames`, "Worker … not found" is a
 * failure here (the Worker was just uploaded), never "no secrets set".
 * @param {DeployContext} ctx
 * @param {string} workerName
 * @returns {{ names: string[] } | { code: number }}
 */
function listSecretNamesAfterUpload(ctx, workerName) {
	const step = ['wrangler', 'secret', 'list', '--format', 'json'];
	const unchecked = 'its secrets could not be checked. Run the build (or npm run deploy) again.';
	const r = capture(ctx, step);
	if (r.code !== 0) {
		if (!multiAccountLine(r) && !refusalLine(step, r) && isWorkerNotFound(r, workerName)) {
			ctx.log(`"${stepText(step)}" says Worker "${workerName}" was not found, right after the upload. The upload did run; ${unchecked}`);
			return { code: r.code || 1 };
		}
		return { code: failAfterUpload(ctx, step, r, unchecked) };
	}
	const names = parseSecretNames(r.stdout);
	if (!names) {
		ctx.log(`Couldn't read the secret names from "${stepText(step)}" after the upload. The upload did run; ${unchecked}`);
		return { code: 1 };
	}
	return { names };
}

/**
 * #768: after the upload, check every GENERATED_SECRETS name is on the Worker. Existing secrets are
 * never written: a value is only ever sent for a name this run generated and uploaded, and only the
 * value it uploaded.
 *
 * - A name in `before` (set before this run) that the list doesn't show is a listing delay: one log
 *   line (name only), nothing written, not a failure.
 * - A name this run uploaded that the list doesn't show: list once more; still missing → resend the
 *   same value from `uploaded` with `wrangler secret bulk` (temporary secrets file), list again; still
 *   missing → the names (never a value) are logged and the run fails.
 * - A list that fails, or says the Worker isn't found, fails the run.
 * @param {DeployContext} ctx
 * @param {string} workerName
 * @param {string[]} before secret names listed before the upload
 * @param {Record<string, string>} uploaded the secrets this run uploaded with the Worker
 * @returns {number} 0 when every generated secret is set (or was set before this run)
 */
function ensureGeneratedSecrets(ctx, workerName, before, uploaded) {
	const existed = new Set(before);
	const first = listSecretNamesAfterUpload(ctx, workerName);
	if ('code' in first) return first.code;
	const missing = missingGeneratedSecrets(first.names);
	const delayed = missing.filter((n) => existed.has(n));
	if (delayed.length) {
		ctx.log(
			`The secret list after the upload did not show ${delayed.join(', ')}, which ${delayed.length === 1 ? 'was' : 'were'} set before this run. Nothing was changed for ${delayed.length === 1 ? 'it' : 'them'} (most likely a listing delay).`
		);
	}
	let ours = missing.filter((n) => !existed.has(n));
	if (!ours.length) return 0;
	pause(ctx, RELIST_WAIT_MS);
	const relist = listSecretNamesAfterUpload(ctx, workerName);
	if ('code' in relist) return relist.code;
	const shown = new Set(relist.names);
	ours = ours.filter((n) => !shown.has(n));
	if (!ours.length) return 0;
	// Every generated name missing before the run was uploaded with a value; one without a value
	// can't be resent (a new value is never generated here).
	const noValue = ours.filter((n) => typeof uploaded[n] !== 'string');
	if (noValue.length) {
		ctx.log(`These secrets are missing on the Worker and this run has no value for them: ${noValue.join(', ')}. Nothing was changed. Run the build again.`);
		return 1;
	}
	ctx.log(`After the upload the Worker is still missing ${ours.join(', ')}. Sending the same ${ours.length === 1 ? 'value' : 'values'} again.`);
	/** @type {Record<string, string>} */
	const resend = {};
	for (const name of ours) resend[name] = uploaded[name];
	const bulkStep = ['wrangler', 'secret', 'bulk'];
	const bulk = ctx.withSecretsFile(resend, (path) => capture(ctx, [...bulkStep, path]));
	if (bulk.code !== 0) {
		failAfterUpload(ctx, bulkStep, bulk, 'the missing keys could not be sent again.');
		ctx.log(`The app is missing internal keys: ${ours.join(', ')}. Run the build again.`);
		return bulk.code || 1;
	}
	const last = listSecretNamesAfterUpload(ctx, workerName);
	if ('code' in last) return last.code;
	const lastShown = new Set(last.names);
	const still = ours.filter((n) => !lastShown.has(n));
	if (still.length) {
		ctx.log(`These secrets could not be set on the Worker: ${still.join(', ')}. The app can't sign anyone in without them. Run the build again.`);
		return 1;
	}
	ctx.log(`Set ${ours.length} missing secret${ours.length === 1 ? '' : 's'} again: ${ours.join(', ')}.`);
	return 0;
}

// ---------------------------------------------------------------------------------------------

/**
 * @param {DeployContext} ctx
 * @returns {number} exit code
 */
export function runDeploy(ctx) {
	const { flags, error } = parseArgs(ctx.argv);
	if (error) {
		ctx.log(error);
		return 1;
	}

	// Local only, before any network call: config and marker decide the mode.
	const configExisted = ctx.exists(CONFIG_FILE);
	if (!configExisted) {
		if (!ctx.exists(TEMPLATE_FILE)) {
			ctx.log(`No ${CONFIG_FILE} and no ${TEMPLATE_FILE} to write it from.`);
			return 1;
		}
		ctx.write(CONFIG_FILE, configFromTemplate(ctx.read(TEMPLATE_FILE)));
		ctx.log(`Wrote ${CONFIG_FILE} from ${TEMPLATE_FILE}.`);
	}
	const text = ctx.read(CONFIG_FILE);
	// #741: before any migration or build, so an old config never half-deploys.
	const layout = configLayoutProblem(text);
	if (layout) {
		ctx.log(layout);
		return 1;
	}
	const { mode, reason } = chooseMode({
		configExisted,
		databaseId: readDatabaseBinding(text).id,
		markerExists: ctx.exists(MARKER_FILE),
		flags,
		workersBuilds: ctx.workersBuilds
	});

	if (mode === 'classic') {
		ctx.log(`Deploy mode: classic (${reason}). Migrations, build, upload; nothing else is checked or changed.`);
		let databaseName;
		try {
			databaseName = databaseNameFromWranglerConfig(text);
		} catch (e) {
			ctx.log(e instanceof Error ? e.message : String(e));
			return 1;
		}
		for (const step of deployPlan(databaseName)) {
			const upload = step[0] === 'wrangler' && step[1] === 'deploy';
			if (upload) {
				const problem = builtWorkerProblem(ctx);
				if (problem) {
					ctx.log(problem);
					return 1;
				}
			}
			const code = ctx.run(step).code;
			if (code !== 0) return code;
			if (upload) dropRedirect(ctx);
		}
		return 0;
	}

	ctx.log(`Deploy mode: install (${reason}).`);
	return runInstall(ctx, text, flags, configExisted);
}

/**
 * @param {DeployContext} ctx
 * @param {string} text contents of wrangler.jsonc
 * @param {DeployFlags} flags
 * @param {boolean} configExisted
 */
function runInstall(ctx, text, flags, configExisted) {
	let cfg;
	try {
		cfg = readConfig(text);
	} catch (e) {
		ctx.log(e instanceof Error ? e.message : String(e));
		return 1;
	}
	// Workers Builds is always CI: no SETUP_TOKEN is generated or printed there (it would land in a build log).
	const inCi = Boolean(ctx.ci || ctx.workersBuilds);
	if (flags.newSetupToken && inCi) {
		ctx.log('--new-setup-token prints a token, so it doesn\'t run in CI. Run it from a terminal.');
		return 1;
	}

	// The marker is for a first install that stops half way. `--setup` / `--new-setup-token` on an
	// install that already has its database id leave none behind, so the next plain run is classic.
	const markerExisted = ctx.exists(MARKER_FILE);
	const tracked = !configExisted || isPlaceholderDatabaseId(cfg.database.id) || markerExisted;
	const previous = readMarker(ctx);
	/** @type {Marker} */
	const marker = {
		database: cfg.database.name,
		bucket: cfg.bucket,
		createdDatabase: previous.createdDatabase,
		createdBucket: previous.createdBucket,
		steps: []
	};
	const save = () => {
		if (tracked) writeMarker(ctx, marker);
	};
	save();
	/** @param {string} name */
	const done = (name) => {
		marker.steps = [...(marker.steps ?? []), name];
		save();
	};

	// 1. Database.
	const listDb = ['wrangler', 'd1', 'list', '--json'];
	let r = capture(ctx, listDb);
	if (r.code !== 0) return fail(ctx, listDb, r);
	const databases = parseDatabases(r.stdout);
	if (!databases) {
		ctx.log(`Couldn't read the database list from "${stepText(listDb)}".`);
		return 1;
	}
	const dbPlan = planDatabase(cfg.database, databases, {
		workersBuilds: ctx.workersBuilds,
		adoptDatabase: flags.adoptDatabase,
		createdByThisInstall: previous.createdDatabase === cfg.database.name
	});
	if (dbPlan.action === 'stop') {
		ctx.log(dbPlan.message);
		return 1;
	}

	// 2. Bucket: checked before anything is created, so a new install never takes over a bucket
	// someone else made (no id ties a bucket to this install, as one does a database).
	const listR2 = ['wrangler', 'r2', 'bucket', 'list'];
	r = capture(ctx, listR2);
	if (r.code !== 0) return fail(ctx, listR2, r);
	const bucketExists = parseBuckets(r.stdout).includes(cfg.bucket);
	// An install that already owns its resources (database kept or adopted), or any Workers Builds
	// run (the bucket was picked on Cloudflare's setup page), uses a same-named bucket. A new
	// terminal install never takes over one it didn't make.
	const ownsResources = dbPlan.action === 'keep' || dbPlan.action === 'adopt' || Boolean(ctx.workersBuilds);
	if (bucketExists && !ownsResources && previous.createdBucket !== cfg.bucket) {
		ctx.log(`A bucket named "${cfg.bucket}" already exists on this account. Change bucket_name in ${CONFIG_FILE} and run npm run deploy again.`);
		return 1;
	}

	let text2 = text;
	if (dbPlan.action === 'keep') {
		ctx.log(`Database ${cfg.database.name} found.`);
	} else {
		let id = dbPlan.action === 'adopt' ? dbPlan.id : null;
		if (dbPlan.action === 'create') {
			const create = ['wrangler', 'd1', 'create', cfg.database.name];
			r = capture(ctx, create);
			if (r.code !== 0) return fail(ctx, create, r);
			marker.createdDatabase = cfg.database.name;
			save();
			id = parseCreatedDatabaseId(r.stdout);
			if (!id) {
				r = capture(ctx, listDb);
				if (r.code !== 0) return fail(ctx, listDb, r);
				id = parseDatabases(r.stdout)?.find((d) => d.name === cfg.database.name)?.uuid ?? null;
			}
			if (!id) {
				ctx.log(`Created database ${cfg.database.name}, but couldn't find its id. Run npm run deploy again.`);
				return 1;
			}
			ctx.log(`Created database ${cfg.database.name}.`);
		} else {
			ctx.log(`Database ${cfg.database.name} found (${dbPlan.why}).`);
		}
		text2 = setDatabaseId(text2, /** @type {string} */ (id));
		ctx.write(CONFIG_FILE, text2);
		ctx.log(`Wrote its id to ${CONFIG_FILE}.`);
	}
	done('database');

	if (bucketExists) {
		ctx.log(`Bucket ${cfg.bucket} found.`);
	} else {
		const create = ['wrangler', 'r2', 'bucket', 'create', cfg.bucket];
		r = capture(ctx, create);
		const alreadyExists = r.code !== 0 && !multiAccountLine(r) && !refusalLine(create, r) && /already exists|10004/i.test(output(r));
		// The bucket list is one page, so on a busy account this install's own bucket can be missing
		// from it: with `ownsResources` (above) "already exists" counts as found. A new terminal
		// install never does: it must not take over someone else's bucket.
		if (alreadyExists && ownsResources) {
			ctx.log(`Bucket ${cfg.bucket} found (not in the bucket list, which is one page; create says it already exists).`);
		} else if (r.code !== 0) {
			if (alreadyExists) {
				ctx.log(
					`Couldn't create bucket "${cfg.bucket}": the name is taken or wasn't in the bucket list. Pick another bucket_name in ${CONFIG_FILE} and run npm run deploy again.`
				);
				return r.code || 1;
			}
			return fail(ctx, create, r);
		} else {
			marker.createdBucket = cfg.bucket;
			ctx.log(`Created bucket ${cfg.bucket}.`);
		}
	}
	done('bucket');

	// #768: WORKER_NAME follows the Worker's "name" (Settings → Domain attaches to it). Written before
	// the build, so the upload carries it. The template no longer sets it.
	const workerVar = readVar(text2, 'WORKER_NAME');
	if (workerVar !== cfg.name) {
		text2 = setVar(text2, 'WORKER_NAME', cfg.name);
		ctx.write(CONFIG_FILE, text2);
		ctx.log(
			workerVar === null
				? `Set WORKER_NAME to ${cfg.name} in ${CONFIG_FILE}.`
				: `WORKER_NAME was "${workerVar}", not the Worker's name; set it to ${cfg.name} in ${CONFIG_FILE}.`
		);
	}

	// 3. Migrations. A failure stops here: nothing is uploaded.
	const migrate = ['wrangler', 'd1', 'migrations', 'apply', cfg.database.name, '--remote'];
	r = ctx.run(migrate);
	if (r.code !== 0) return fail(ctx, migrate, r);
	done('migrations');

	// Users decide the setup link. Unknown (query failed) = no SETUP_TOKEN is generated.
	const countUsers = ['wrangler', 'd1', 'execute', cfg.database.name, '--remote', '--json', '--command', 'SELECT COUNT(*) AS n FROM users'];
	r = capture(ctx, countUsers);
	const users = r.code === 0 ? parseUserCount(r.stdout) : null;

	// Names of the secrets already set (never values). Only wrangler's "Worker … not found" means
	// a Worker that doesn't exist yet (none set); any other failure stops.
	const listed = listSecretNames(ctx, cfg.name);
	if ('code' in listed) return listed.code;
	let workerIsNew = listed.workerIsNew;
	let setNames = listed.names;

	if (flags.newSetupToken && users !== 0) {
		ctx.log(
			users === null
				? "Couldn't read the number of users, so no new setup token was made. Nothing was built or uploaded."
				: 'An admin already exists, so --new-setup-token made nothing. Sign in instead. Nothing was built or uploaded.'
		);
		return 1;
	}

	// #768 guards: a wrong pre-upload secret list must never make the upload replace a real key.
	// A second look (after a short wait) whenever the first list said "not found" or misses a
	// generated name; only names missing from every look are generated. An install with users (or an
	// unreadable count) takes a third, longer look. A look that fails stops the run before the build.
	/**
	 * One more look at the secret names, merged into `setNames`.
	 * @param {number} wait
	 * @returns {number | null} an exit code, or null to carry on
	 */
	const lookAgain = (wait) => {
		pause(ctx, wait);
		const again = listSecretNames(ctx, cfg.name);
		if ('code' in again) return again.code;
		if (again.workerIsNew) {
			if (workerIsNew) return null; // still not found: decided below
			ctx.log(`Cloudflare listed Worker "${cfg.name}", then on another look did not, so no keys were generated and nothing was built or uploaded. Run the deploy again.`);
			return 1;
		}
		setNames = workerIsNew ? again.names : [...new Set([...setNames, ...again.names])];
		workerIsNew = false;
		return null;
	};
	if (workerIsNew || missingGeneratedSecrets(setNames).length) {
		const code = lookAgain(RELIST_WAIT_MS);
		if (code !== null) return code;
	}
	// (1) "Worker not found" twice with users in the database (or an unreadable count) is not a new
	// install: a new one has just been migrated and has 0 users.
	if (workerIsNew && users !== 0) {
		ctx.log(
			`${
				users === null
					? "The number of users couldn't be read and Cloudflare did not list this Worker"
					: 'The database already has users but Cloudflare did not list this Worker'
			}, so no keys were generated and nothing was built or uploaded. ${WORKER_REALLY_NEW_HINT}`
		);
		return 1;
	}
	// (2) An install with users still missing a name after two looks: a third, longer one.
	if (users !== 0 && missingGeneratedSecrets(setNames).length) {
		const code = lookAgain(RELIST_WAIT_LONG_MS);
		if (code !== null) return code;
	}
	// (3) Never a new MAIL_TOKEN_KEY while saved encrypted tokens exist: they would be unreadable.
	if (missingGeneratedSecrets(setNames).includes('MAIL_TOKEN_KEY')) {
		const countTokens = ['wrangler', 'd1', 'execute', cfg.database.name, '--remote', '--json', '--command', 'SELECT COUNT(*) AS n FROM integration_secrets'];
		r = capture(ctx, countTokens);
		const tokens = r.code === 0 ? parseUserCount(r.stdout) : null;
		if ((tokens !== null && tokens > 0) || (tokens === null && users !== 0)) {
			ctx.log(
				`${tokens === null ? "The saved encrypted tokens couldn't be counted" : 'Saved encrypted tokens exist'}, but the key that encrypts them (MAIL_TOKEN_KEY) was not listed on the Worker, so no new key was made (a new one would make them unreadable). Nothing was built or uploaded. Run it again; if this repeats, set the original MAIL_TOKEN_KEY back on the Worker by hand.`
			);
			return 1;
		}
	}
	const { secrets, setupToken } = planSecrets(setNames, { users, ci: inCi, newSetupToken: flags.newSetupToken }, ctx.randomBytes);
	const newNames = Object.keys(secrets);
	// Every guard passed: say what will be generated on an install that already has data (names only).
	if (users !== 0 && newNames.length) {
		ctx.log(
			`This install already has users (or the number couldn't be read), and every secret list missed ${newNames.join(', ')}: generating ${newNames.length === 1 ? 'it' : 'them'}.`
		);
	}

	// 4. Build.
	const build = ['npm', 'run', 'build'];
	r = ctx.run(build);
	if (r.code !== 0) return fail(ctx, build, r);
	done('build');

	// 5. Upload, with the missing secrets in the same version (no window without SESSION_SECRET).
	// #741: only the wrapped build this run just made.
	const problem = builtWorkerProblem(ctx);
	if (problem) {
		ctx.log(problem);
		return 1;
	}
	const upload = newNames.length
		? ctx.withSecretsFile(secrets, (path) => {
				const step = ['wrangler', 'deploy', '--secrets-file', path];
				return capture(ctx, step);
			})
		: capture(ctx, ['wrangler', 'deploy']);
	if (upload.code !== 0) return fail(ctx, ['wrangler', 'deploy'], upload);

	// From here on the Worker is live with the new secrets. The setup link goes out first, before
	// anything that could fail, so a generated SETUP_TOKEN can never be lost.
	const workerUrl = parseWorkerUrl(upload.stdout);
	const configured = needsPublicUrl(cfg.publicBaseUrl) ? null : cfg.publicBaseUrl.replace(/\/+$/, '');
	let base = configured ?? workerUrl;
	echo(ctx, upload);
	if (setupToken) ctx.log(`Open ${base ?? "your Worker's workers.dev address"}/setup#token=${setupToken} to create the first admin.`);

	// #768: check the internal keys really are on the Worker. Only a name this run uploaded is ever
	// sent again, with the same value; a name set before the run is never written. A build that
	// can't set them fails (its log names the missing keys, never a value).
	const keysCode = ensureGeneratedSecrets(ctx, cfg.name, setNames, secrets);
	if (keysCode !== 0) {
		dropRedirect(ctx);
		return keysCode;
	}

	let finished = true;
	try {
		done('upload');
		ctx.log(newNames.length ? `Set ${newNames.length} secret${newNames.length === 1 ? '' : 's'}: ${newNames.join(', ')}.` : 'Secrets: nothing to set.');

		// 6. A new install has no public address yet: use the workers.dev one, then upload again so
		// the Worker gets the var (no build needed). A failure here only warns.
		// #741: `wrangler deploy` uploads the config the build generated from wrangler.jsonc
		// (.svelte-kit/cloudflare/worker/wrangler.json, via .wrangler/deploy/config.json), which was
		// written before this var, so the upload passes it with `--var` too. The next build picks it
		// up from wrangler.jsonc.
		if (!configured && workerUrl) {
			text2 = setVar(text2, 'PUBLIC_BASE_URL', workerUrl);
			ctx.write(CONFIG_FILE, text2);
			ctx.log(`Set PUBLIC_BASE_URL to ${workerUrl} in ${CONFIG_FILE}.`);
			const again = ['wrangler', 'deploy', '--var', `PUBLIC_BASE_URL:${workerUrl}`];
			const stale = builtWorkerProblem(ctx);
			const r2 = stale ? { code: 1, stdout: '', stderr: stale } : capture(ctx, again);
			if (r2.code !== 0) {
				finished = false;
				fail(ctx, again, r2);
				ctx.log('Warning: the app is live, but the upload with its address failed. Run npm run deploy again to finish.');
			} else {
				echo(ctx, r2);
				ctx.log('Uploaded again with the address.');
				done('address');
			}
		} else if (!configured) {
			ctx.log(`Couldn't find the workers.dev address in the upload output; set PUBLIC_BASE_URL in ${CONFIG_FILE} yourself.`);
		}
	} catch (e) {
		finished = false;
		base = configured ?? workerUrl;
		ctx.log(`Warning: the app is live, but a step after the upload failed (${e instanceof Error ? e.message : String(e)}). Run npm run deploy again to finish.`);
	}
	// #741: no more uploads in this run (a failed second upload is retried by `npm run deploy`,
	// which builds again), so the redirect goes now.
	dropRedirect(ctx);

	// 7. Closing line.
	const where = base ?? "your Worker's workers.dev address";
	const looksFresh = !configExisted || dbPlan.action === 'create' || workerIsNew;
	if (setupToken) {
		ctx.log(`Done. Open the setup link above to create the first admin. It's shown only once; to get a fresh one, run ${NEW_TOKEN_HINT}.`);
	} else if (users === 0 && setNames.includes(SETUP_TOKEN.name)) {
		ctx.log(
			`No admin exists yet. Open ${where}/setup and either use the phrase you chose for SETUP_TOKEN (${SETUP_TOKEN_MIN_TEXT}), or run ${NEW_TOKEN_HINT} to get a fresh setup link.`
		);
	} else if (users === 0 && ctx.workersBuilds) {
		// The button path: the phrase typed on the Deploy page is meant to be SETUP_TOKEN, but the
		// secret list may not show it yet. Never print a value here.
		ctx.log(
			`No admin exists yet. Open ${where}/setup: the phrase you typed on the Deploy page is the setup token, and /setup asks for it. It needs ${SETUP_TOKEN_MIN_TEXT}. If /setup says the token is not set or too short, set a secret named SETUP_TOKEN on this Worker in the Cloudflare dashboard (Workers & Pages, the Worker, Settings), then open /setup again.`
		);
	} else if (users === 0) {
		ctx.log(`No admin exists and SETUP_TOKEN isn't set. Set it with \`npx wrangler secret put SETUP_TOKEN\` (${SETUP_TOKEN_MIN_TEXT}), then open ${where}/setup.`);
	} else if (users === null && looksFresh) {
		ctx.log(
			`Couldn't read the number of users. Open ${where}/setup to create the first admin; if it asks for a setup token you don't have, set one with \`npx wrangler secret put SETUP_TOKEN\` (${SETUP_TOKEN_MIN_TEXT}).`
		);
	} else {
		ctx.log(`Done. The app is at ${where}.`);
	}

	if (finished && tracked) {
		try {
			ctx.remove(MARKER_FILE);
		} catch {
			// a leftover marker only means the next run uses install mode again
		}
	}
	return 0;
}
