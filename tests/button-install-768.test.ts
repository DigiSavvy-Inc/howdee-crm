// #768: the Deploy to Cloudflare button left a live app with no SESSION_SECRET. Cloudflare writes
// the real database_id into its copy of wrangler.jsonc before the build, so the deploy took the
// classic path and set no internal keys; and every entry under "vars" became a required field on
// the Deploy page. These tests pin the fixes: Workers Builds always runs the install flow, the
// secrets are checked after the upload, WORKER_NAME / PUBLIC_BASE_URL are filled in when absent,
// the template sets no var, and every reader treats a missing var as "not set".
import { describe, expect, it, beforeEach } from 'vitest';
import { env as testEnv } from 'cloudflare:test';
import template from '../wrangler.example.jsonc?raw';
import { WRAPPER_MARKER } from '../scripts/wrap-worker-lib.mjs';
import {
	BUILT_CONFIG,
	BUILT_ENTRY,
	DEPLOY_REDIRECT,
	GENERATED_SECRETS,
	MARKER_FILE,
	RELIST_WAIT_LONG_MS,
	RELIST_WAIT_MS,
	chooseMode,
	missingGeneratedSecrets,
	parseArgs,
	parseSecretNames,
	runDeploy
} from '../scripts/deploy-plan.mjs';
import { configFromTemplate, maskComments, readConfig, readVar, setDatabaseId, setVar, stripJsonc } from '../scripts/install-config.mjs';
import { workerName, resolveBaseUrl } from '../src/lib/server/public-url';
import { defaultListName } from '../src/lib/server/default-list';
import { archiveRouteHosts } from '../src/lib/server/archive-public';
import { reviewToAddress } from '../src/lib/server/ai/jobs-email';
import { forwardSenderAddress } from '../src/lib/server/reply-forward';
import { resolveMailCredentials } from '../src/lib/server/mail/config';
import { INSTALL_UNFINISHED_KEY, INSTALL_UNFINISHED_MESSAGE } from '../src/lib/server/setup';
import { load as setupLoad, actions as setupActions } from '../src/routes/setup/+page.server';

const DB_ID = '11111111-2222-3333-4444-555555555555';
const WORKER = 'howdee-crm';
const WORKERS_DEV = 'https://howdee-crm.someone.workers.dev';
const NAMES = GENERATED_SECRETS.map((s) => s.name);

/** What the button's repo copy looks like at build time: the template, plus Cloudflare's database id. */
const BUTTON_CONFIG = setDatabaseId(configFromTemplate(template), DB_ID);

type Result = { code: number; stdout?: string; stderr?: string };
const json = (v: unknown): Result => ({ code: 0, stdout: JSON.stringify(v) });
const secretList = (names: string[]): Result => json(names.map((name) => ({ name, type: 'secret_text' })));

const BUILD_OUTPUT: Record<string, string> = {
	[DEPLOY_REDIRECT]: JSON.stringify({ configPath: '../../.svelte-kit/cloudflare/worker/wrangler.json' }),
	[BUILT_CONFIG]: JSON.stringify({ main: 'index.js', no_bundle: true }),
	[BUILT_ENTRY]: `${WRAPPER_MARKER}\nimport app from './_app.js';\n`
};

/**
 * Fake account. `secrets` is what `wrangler secret list` shows; a successful upload with a secrets
 * file or a bulk set adds names, unless `drop` says that name never sticks. `list` can answer a
 * `wrangler secret list` instead (e.g. to hide a name for a moment or to fail): `at.post` = after the
 * first upload, `at.n` = its index within that phase (0 = the first); `undefined` = the real list.
 */
function fakeContext(opts: {
	config?: string;
	secrets?: string[];
	drop?: (name: string, step: string) => boolean;
	list?: (at: { post: boolean; n: number }, names: string[]) => Result | undefined;
	/** `SELECT COUNT(*) FROM users` / `FROM integration_secrets`; null = the query fails. Default 0. */
	users?: number | null;
	tokens?: number | null;
	ci?: boolean;
	workersBuilds?: boolean;
	argv?: string[];
	answers?: Record<string, Result>;
}) {
	const files: Record<string, string> = { 'wrangler.example.jsonc': template };
	if (opts.config !== undefined) files['wrangler.jsonc'] = opts.config;
	const onAccount = new Set(opts.secrets ?? []);
	const calls: string[] = [];
	/** Commands and config writes, in order (a write records the WORKER_NAME it leaves). */
	const events: string[] = [];
	const logs: string[] = [];
	const secretFiles: Record<string, string>[] = [];
	let counter = 0;
	const lists = { pre: 0, post: 0 };
	let afterUpload = false;
	/** Every wait the deploy asked for (never a real one). */
	const sleeps: number[] = [];
	const count = (n: number | null | undefined): Result => (n === null ? { code: 1, stderr: 'D1 error' } : json([{ results: [{ n: n ?? 0 }] }]));
	const ctx = {
		sleep: (ms: number) => {
			sleeps.push(ms);
			events.push(`sleep ${ms}`);
		},
		ci: opts.ci,
		workersBuilds: opts.workersBuilds,
		argv: opts.argv,
		run(step: string[]): Result {
			const text = step.join(' ');
			calls.push(text);
			events.push(`run ${text}`);
			if (text.startsWith('wrangler deploy')) afterUpload = true;
			const fixed = Object.entries(opts.answers ?? {}).find(([k]) => text === k || text.startsWith(`${k} `));
			if (fixed) return fixed[1];
			if (text === 'wrangler d1 list --json') return json([{ uuid: DB_ID, name: WORKER }]);
			if (text === 'wrangler r2 bucket list') return { code: 0, stdout: `name: ${WORKER}-media` };
			if (text.startsWith('wrangler d1 execute')) return count(text.includes('FROM integration_secrets') ? opts.tokens : opts.users);
			if (text.startsWith('wrangler secret list')) {
				const at = { post: afterUpload, n: afterUpload ? lists.post++ : lists.pre++ };
				return opts.list?.(at, [...onAccount]) ?? secretList([...onAccount]);
			}
			if (text === 'npm run build') {
				Object.assign(files, BUILD_OUTPUT);
				return { code: 0 };
			}
			if (text.startsWith('wrangler deploy --secrets-file') || text.startsWith('wrangler secret bulk')) {
				for (const name of Object.keys(secretFiles.at(-1) ?? {})) if (!opts.drop?.(name, text)) onAccount.add(name);
			}
			if (text.startsWith('wrangler deploy')) return { code: 0, stdout: `Uploaded ${WORKER}\n  ${WORKERS_DEV}` };
			return { code: 0, stdout: '' };
		},
		exists: (f: string) => f in files,
		read: (f: string) => files[f],
		write: (f: string, t: string) => {
			files[f] = t;
			events.push(f === 'wrangler.jsonc' ? `write ${f} WORKER_NAME=${readVar(t, 'WORKER_NAME')}` : `write ${f}`);
		},
		remove: (f: string) => {
			delete files[f];
		},
		randomBytes: (n: number) => {
			counter++;
			return new Uint8Array(n).fill(counter);
		},
		withSecretsFile<T>(secrets: Record<string, string>, fn: (p: string) => T): T {
			secretFiles.push({ ...secrets });
			return fn('/tmp/fake/secrets.json');
		},
		log: (l: string) => {
			logs.push(l);
		}
	};
	return { ctx, files, calls, events, logs, secretFiles, onAccount, sleeps };
}

/** No generated value appears in any log line or on any command line. */
function expectNoValues(t: ReturnType<typeof fakeContext>) {
	const logs = t.logs.join('\n');
	const calls = t.calls.join('\n');
	for (const sent of t.secretFiles) {
		for (const value of Object.values(sent)) {
			expect(logs).not.toContain(value);
			expect(calls).not.toContain(value);
		}
	}
}

describe('#768 Workers Builds never takes the classic path', () => {
	it('chooseMode: a real database id in Workers Builds is still the install flow, with the reason', () => {
		const flags = parseArgs([]).flags;
		const base = { configExisted: true, databaseId: DB_ID, markerExists: false, flags };
		expect(chooseMode(base).mode).toBe('classic');
		const wb = chooseMode({ ...base, workersBuilds: true });
		expect(wb.mode).toBe('install');
		expect(wb.reason).toMatch(/^Workers Builds/);
	});

	it('real database id + only SETUP_TOKEN set: the five generated secrets are uploaded, no setup token made', () => {
		const t = fakeContext({ config: BUTTON_CONFIG, secrets: ['SETUP_TOKEN'], ci: true, workersBuilds: true });
		expect(runDeploy(t.ctx)).toBe(0);
		expect(t.logs[0]).toMatch(/^Deploy mode: install \(Workers Builds/);
		expect(t.secretFiles).toHaveLength(1);
		expect(Object.keys(t.secretFiles[0]).sort()).toEqual([...NAMES].sort());
		expect(t.calls).toContain('wrangler deploy --secrets-file /tmp/fake/secrets.json');
		expect(t.calls.some((c) => c.startsWith('wrangler secret bulk'))).toBe(false);
		expect(t.calls.some((c) => c.includes(' create '))).toBe(false);
		// Two looks before the upload (five names missing from the first), one after it.
		expect(t.calls.filter((c) => c.startsWith('wrangler secret list'))).toHaveLength(3);
		expect(t.sleeps).toEqual([RELIST_WAIT_MS]);
		expect(t.logs.join('\n')).not.toContain('/setup#token=');
		expectNoValues(t);
	});

	it('Workers Builds is treated as CI even when the context says nothing about CI: no SETUP_TOKEN', () => {
		const t = fakeContext({ config: BUTTON_CONFIG, secrets: [], workersBuilds: true });
		expect(runDeploy(t.ctx)).toBe(0);
		expect(Object.keys(t.secretFiles[0])).not.toContain('SETUP_TOKEN');
		expect(t.logs.join('\n')).not.toContain('/setup#token=');
	});

	it('all secrets set: a plain upload, nothing generated', () => {
		const t = fakeContext({ config: BUTTON_CONFIG, secrets: [...NAMES, 'SETUP_TOKEN'], ci: true, workersBuilds: true });
		expect(runDeploy(t.ctx)).toBe(0);
		expect(t.secretFiles).toEqual([]);
		expect(t.calls.filter((c) => c.startsWith('wrangler deploy'))[0]).toBe('wrangler deploy');
		expect(t.calls.some((c) => c.startsWith('wrangler secret bulk'))).toBe(false);
		expect(t.logs).toContain('Secrets: nothing to set.');
	});
});

describe('#768 the secrets are checked after the upload', () => {
	const listCalls = (t: ReturnType<typeof fakeContext>) => t.calls.filter((c) => c.startsWith('wrangler secret list'));
	const bulkCalls = (t: ReturnType<typeof fakeContext>) => t.calls.filter((c) => c.startsWith('wrangler secret bulk'));

	it('a name set before the upload that the list then does not show is never written, and the run passes', () => {
		// Everything was set before; the list after the upload leaves SESSION_SECRET out.
		const t = fakeContext({
			config: BUTTON_CONFIG,
			secrets: [...NAMES, 'SETUP_TOKEN'],
			ci: true,
			workersBuilds: true,
			list: (at, names) => (at.post ? secretList(names.filter((x) => x !== 'SESSION_SECRET')) : undefined)
		});
		expect(runDeploy(t.ctx)).toBe(0);
		expect(bulkCalls(t)).toEqual([]);
		expect(t.secretFiles).toEqual([]);
		const line = t.logs.find((l) => l.includes('did not show SESSION_SECRET')) ?? '';
		expect(line).toMatch(/set before this run\. Nothing was changed/);
		expect(t.calls).toContain(`wrangler deploy --var PUBLIC_BASE_URL:${WORKERS_DEV}`);
		expectNoValues(t);
	});

	it('a mix: the name this run uploaded is checked, the one set before is never sent again', () => {
		const t = fakeContext({
			config: BUTTON_CONFIG,
			secrets: NAMES.filter((n) => n !== 'MAIL_TOKEN_KEY'),
			ci: true,
			workersBuilds: true,
			list: (at, names) => (at.post ? secretList(names.filter((x) => x !== 'SESSION_SECRET')) : undefined)
		});
		expect(runDeploy(t.ctx)).toBe(0);
		expect(t.secretFiles).toHaveLength(1);
		expect(Object.keys(t.secretFiles[0])).toEqual(['MAIL_TOKEN_KEY']);
		expect(bulkCalls(t)).toEqual([]);
		expect(t.logs.some((l) => l.includes('did not show SESSION_SECRET'))).toBe(true);
		expectNoValues(t);
	});

	it('a generated name missing after the upload but listed on the second look: no bulk step at all', () => {
		const t = fakeContext({
			config: BUTTON_CONFIG,
			secrets: [],
			ci: true,
			workersBuilds: true,
			list: (at, names) => (at.post && at.n === 0 ? secretList(names.filter((x) => x !== 'CRON_KEY')) : undefined)
		});
		expect(runDeploy(t.ctx)).toBe(0);
		expect(bulkCalls(t)).toEqual([]);
		expect(t.secretFiles).toHaveLength(1);
		// Two looks before the upload, two after it.
		expect(listCalls(t)).toHaveLength(4);
		// Each second look waits first (the fake sleep: never a real wait).
		expect(t.sleeps).toEqual([RELIST_WAIT_MS, RELIST_WAIT_MS]);
		const lastList = t.events.lastIndexOf('run wrangler secret list --format json');
		const firstPostList = t.events.indexOf('run wrangler secret list --format json', t.events.findIndex((e) => e.startsWith('run wrangler deploy')));
		const lastSleep = t.events.lastIndexOf(`sleep ${RELIST_WAIT_MS}`);
		expect(lastSleep).toBeGreaterThan(firstPostList);
		expect(lastSleep).toBeLessThan(lastList);
		expectNoValues(t);
	});

	it('still missing after the second look: the bulk step sends exactly the value the upload carried, then passes', () => {
		const t = fakeContext({
			config: BUTTON_CONFIG,
			secrets: [],
			ci: true,
			workersBuilds: true,
			drop: (name, step) => name === 'MAIL_TOKEN_KEY' && step.startsWith('wrangler deploy')
		});
		expect(runDeploy(t.ctx)).toBe(0);
		expect(bulkCalls(t)).toEqual(['wrangler secret bulk /tmp/fake/secrets.json']);
		expect(t.secretFiles).toHaveLength(2);
		expect(t.secretFiles[1]).toEqual({ MAIL_TOKEN_KEY: t.secretFiles[0].MAIL_TOKEN_KEY });
		// Two looks before the upload, then after it, the second look, and after the bulk step.
		expect(listCalls(t)).toHaveLength(5);
		expect(t.logs.some((l) => l.includes('still missing MAIL_TOKEN_KEY'))).toBe(true);
		expect(t.logs).toContain('Set 1 missing secret again: MAIL_TOKEN_KEY.');
		expectNoValues(t);
	});

	it('the same value sent again and still not listed: exit 1 naming the name', () => {
		const t = fakeContext({
			config: BUTTON_CONFIG,
			secrets: [],
			ci: true,
			workersBuilds: true,
			drop: (name) => name === 'MAIL_TOKEN_KEY'
		});
		expect(runDeploy(t.ctx)).toBe(1);
		expect(t.secretFiles[1]).toEqual({ MAIL_TOKEN_KEY: t.secretFiles[0].MAIL_TOKEN_KEY });
		expect(t.logs.at(-1)).toMatch(/could not be set on the Worker: MAIL_TOKEN_KEY\./);
		expectNoValues(t);
	});

	it('a post-upload list that fails: exit with its code, no bulk step, and the log says the upload ran', () => {
		const t = fakeContext({
			config: BUTTON_CONFIG,
			secrets: [],
			ci: true,
			workersBuilds: true,
			list: (at) => (at.post && at.n === 0 ? { code: 2, stderr: 'Internal server error' } : undefined)
		});
		expect(runDeploy(t.ctx)).toBe(2);
		expect(bulkCalls(t)).toEqual([]);
		const all = t.logs.join('\n');
		expect(all).not.toMatch(/Nothing after it ran/);
		expect(all).toMatch(/The upload did run/);
		expect(t.calls.some((c) => c.startsWith('wrangler deploy --var'))).toBe(false);
		expectNoValues(t);
	});

	it('a post-upload "Worker not found": exit 1, no bulk step, never read as "no secrets set"', () => {
		const t = fakeContext({
			config: BUTTON_CONFIG,
			secrets: [],
			ci: true,
			workersBuilds: true,
			list: (at) => (at.post && at.n === 0 ? { code: 1, stderr: `Worker "${WORKER}" not found.` } : undefined)
		});
		expect(runDeploy(t.ctx)).toBe(1);
		expect(bulkCalls(t)).toEqual([]);
		expect(t.secretFiles).toHaveLength(1);
		const all = t.logs.join('\n');
		expect(all).toMatch(/not found, right after the upload\. The upload did run/);
		expect(all).not.toMatch(/Nothing after it ran/);
		expectNoValues(t);
	});

	it('still missing after the bulk set: a non-zero exit, the names in the log, no value anywhere', () => {
		const t = fakeContext({
			config: BUTTON_CONFIG,
			secrets: [],
			ci: true,
			workersBuilds: true,
			drop: (name) => name === 'SESSION_SECRET' || name === 'CRON_KEY'
		});
		expect(runDeploy(t.ctx)).not.toBe(0);
		expect(t.secretFiles[1]).toEqual({ SESSION_SECRET: t.secretFiles[0].SESSION_SECRET, CRON_KEY: t.secretFiles[0].CRON_KEY });
		const last = t.logs.at(-1) ?? '';
		expect(last).toContain('SESSION_SECRET');
		expect(last).toContain('CRON_KEY');
		expect(last).toMatch(/could not be set/);
		// The address step never ran, and the build's redirect is gone.
		expect(t.calls.some((c) => c.startsWith('wrangler deploy --var'))).toBe(false);
		expect(DEPLOY_REDIRECT in t.files).toBe(false);
		expectNoValues(t);
	});

	it('a failed bulk set fails the run and names the missing keys', () => {
		const t = fakeContext({
			config: BUTTON_CONFIG,
			secrets: [],
			ci: true,
			workersBuilds: true,
			drop: (name, step) => name === 'WEBHOOK_KEY' && step.startsWith('wrangler deploy'),
			answers: { 'wrangler secret bulk': { code: 3, stderr: 'upload refused' } }
		});
		expect(runDeploy(t.ctx)).toBe(3);
		expect(t.logs.at(-1)).toMatch(/missing internal keys: WEBHOOK_KEY/);
		expectNoValues(t);
	});

	it('missingGeneratedSecrets lists only generated names that are absent', () => {
		expect(missingGeneratedSecrets([...NAMES, 'SETUP_TOKEN'])).toEqual([]);
		expect(missingGeneratedSecrets(['SESSION_SECRET', 'SETUP_TOKEN'])).toEqual(NAMES.filter((n) => n !== 'SESSION_SECRET'));
		expect(parseSecretNames(secretList(['A']).stdout)).toEqual(['A']);
	});
});

describe('#768 classic mode outside Workers Builds is unchanged', () => {
	it('runs migrations, build, upload, and nothing else', () => {
		const installed = setVar(setVar(BUTTON_CONFIG, 'WORKER_NAME', WORKER), 'PUBLIC_BASE_URL', WORKERS_DEV);
		for (const ci of [false, true]) {
			const t = fakeContext({ config: installed, secrets: [], ci });
			expect(runDeploy(t.ctx)).toBe(0);
			expect(t.calls).toEqual([`wrangler d1 migrations apply ${WORKER} --remote`, 'npm run build', 'wrangler deploy']);
			expect(t.secretFiles).toEqual([]);
			expect(t.files['wrangler.jsonc']).toBe(installed);
			expect(t.logs).toEqual([
				'Deploy mode: classic (wrangler.jsonc has a D1 database_id). Migrations, build, upload; nothing else is checked or changed.'
			]);
		}
	});
});

describe('#768 WORKER_NAME and PUBLIC_BASE_URL when absent', () => {
	it('fills WORKER_NAME from "name" before the build and PUBLIC_BASE_URL from the upload', () => {
		expect(readVar(BUTTON_CONFIG, 'WORKER_NAME')).toBeNull();
		expect(readVar(BUTTON_CONFIG, 'PUBLIC_BASE_URL')).toBeNull();
		const t = fakeContext({ config: BUTTON_CONFIG, secrets: [...NAMES], ci: true, workersBuilds: true });
		expect(runDeploy(t.ctx)).toBe(0);
		const text = t.files['wrangler.jsonc'];
		expect(readVar(text, 'WORKER_NAME')).toBe(WORKER);
		expect(readConfig(text).publicBaseUrl).toBe(WORKERS_DEV);
		expect(t.logs).toContain(`Set WORKER_NAME to ${WORKER} in wrangler.jsonc.`);
		// WORKER_NAME was written to the config before the build, so the first upload carries it.
		const written = t.events.indexOf(`write wrangler.jsonc WORKER_NAME=${WORKER}`);
		const built = t.events.indexOf('run npm run build');
		expect(written).toBeGreaterThan(-1);
		expect(built).toBeGreaterThan(written);
		expect(t.calls).toContain(`wrangler deploy --var PUBLIC_BASE_URL:${WORKERS_DEV}`);
		// The commented-out template lines are still there, untouched.
		expect(text).toContain('// "WORKER_NAME": "the-name-above",');
		expect(text).toContain('// "PUBLIC_BASE_URL": "https://crm.example.com",');
	});

	it('corrects a WORKER_NAME that differs from "name" with one log line', () => {
		const wrong = setVar(BUTTON_CONFIG, 'WORKER_NAME', 'old-name');
		const t = fakeContext({ config: wrong, secrets: [...NAMES], ci: true, workersBuilds: true });
		expect(runDeploy(t.ctx)).toBe(0);
		expect(readVar(t.files['wrangler.jsonc'], 'WORKER_NAME')).toBe(WORKER);
		expect(t.logs.filter((l) => l.includes('WORKER_NAME'))).toEqual([
			`WORKER_NAME was "old-name", not the Worker's name; set it to ${WORKER} in wrangler.jsonc.`
		]);
	});

	it('leaves a matching WORKER_NAME alone', () => {
		const right = setVar(BUTTON_CONFIG, 'WORKER_NAME', WORKER);
		const t = fakeContext({ config: right, secrets: [...NAMES], ci: true, workersBuilds: true });
		expect(runDeploy(t.ctx)).toBe(0);
		expect(t.logs.some((l) => l.includes('WORKER_NAME'))).toBe(false);
	});

	it('setVar inserts a missing key into a JSONC vars block that holds only comments', () => {
		const once = setVar(BUTTON_CONFIG, 'WORKER_NAME', WORKER);
		expect(JSON.parse(stripJsonc(once)).vars).toEqual({ WORKER_NAME: WORKER });
		const twice = setVar(once, 'PUBLIC_BASE_URL', WORKERS_DEV);
		expect(JSON.parse(stripJsonc(twice)).vars).toEqual({ WORKER_NAME: WORKER, PUBLIC_BASE_URL: WORKERS_DEV });
		// Replacing a value edits the code line, never the commented-out one with the same key.
		const replaced = setVar(twice, 'PUBLIC_BASE_URL', 'https://other.example.net');
		expect(JSON.parse(stripJsonc(replaced)).vars.PUBLIC_BASE_URL).toBe('https://other.example.net');
		expect(replaced).toContain('// "PUBLIC_BASE_URL": "https://crm.example.com",');
		// Every comment of the template survives.
		const comments = (s: string) => s.split('\n').filter((l) => l.trim().startsWith('//'));
		expect(comments(replaced)).toEqual(comments(BUTTON_CONFIG));
		// A "}" inside a string value doesn't end the block.
		const brace = setVar(setVar(BUTTON_CONFIG, 'ARCHIVE_ROUTE_HOSTS', 'a}b'), 'WORKER_NAME', WORKER);
		expect(JSON.parse(stripJsonc(brace)).vars).toEqual({ WORKER_NAME: WORKER, ARCHIVE_ROUTE_HOSTS: 'a}b' });
	});
});

describe('#768 setVar / readVar edge cases', () => {
	const codeCount = (text: string, key: string) => (maskComments(text).match(new RegExp(`"${key}"\\s*:`, 'g')) ?? []).length;
	const vars = (text: string) => JSON.parse(stripJsonc(text)).vars;

	it('a key whose value is not a string (null) is replaced, not added a second time', () => {
		const withNull = setVar(BUTTON_CONFIG, 'WORKER_NAME', 'x').replace('"WORKER_NAME": "x"', '"WORKER_NAME": null');
		expect(vars(withNull)).toEqual({ WORKER_NAME: null });
		expect(readVar(withNull, 'WORKER_NAME')).toBeNull();
		const out = setVar(withNull, 'WORKER_NAME', WORKER);
		expect(codeCount(out, 'WORKER_NAME')).toBe(1);
		expect(vars(out)).toEqual({ WORKER_NAME: WORKER });
	});

	it('a nested object value does not end the vars block early', () => {
		const nested = setVar(BUTTON_CONFIG, 'WORKER_NAME', 'old-name').replace(
			'"WORKER_NAME": "old-name"',
			'"NESTED": { "inner": { "deep": 1, "text": "a}b" } },\n\t\t"WORKER_NAME": "old-name"'
		);
		expect(vars(nested)).toEqual({ NESTED: { inner: { deep: 1, text: 'a}b' } }, WORKER_NAME: 'old-name' });
		const out = setVar(nested, 'WORKER_NAME', WORKER);
		expect(codeCount(out, 'WORKER_NAME')).toBe(1);
		expect(vars(out)).toEqual({ NESTED: { inner: { deep: 1, text: 'a}b' } }, WORKER_NAME: WORKER });
		const added = setVar(out, 'PUBLIC_BASE_URL', WORKERS_DEV);
		expect(vars(added)).toEqual({ NESTED: { inner: { deep: 1, text: 'a}b' } }, WORKER_NAME: WORKER, PUBLIC_BASE_URL: WORKERS_DEV });
	});

	it('only the top-level "vars" counts, never one under "env"', () => {
		const withEnv = BUTTON_CONFIG.replace('{', '{\n\t"env": { "staging": { "vars": { "WORKER_NAME": "staging-name" } } },');
		expect(readVar(withEnv, 'WORKER_NAME')).toBeNull();
		const out = setVar(withEnv, 'WORKER_NAME', WORKER);
		const cfg = JSON.parse(stripJsonc(out));
		expect(cfg.vars).toEqual({ WORKER_NAME: WORKER });
		expect(cfg.env.staging.vars).toEqual({ WORKER_NAME: 'staging-name' });
		expect(readVar(out, 'WORKER_NAME')).toBe(WORKER);
	});
});

describe('#768 the template asks the Deploy page for no var', () => {
	it('configFromTemplate sets none, so the public wrangler.jsonc has an empty vars block', () => {
		expect(JSON.parse(stripJsonc(template)).vars).toEqual({});
		expect(JSON.parse(stripJsonc(configFromTemplate(template))).vars).toEqual({});
	});

	it('every reader treats a missing var as "not set"', async () => {
		// None of the twelve template vars: only bindings and secrets.
		const bare: Record<string, unknown> = { SESSION_SECRET: 'secret-768' };
		expect(workerName(bare as never)).toBe('');
		expect(defaultListName(bare)).toBe('');
		expect(archiveRouteHosts(bare)).toEqual([]);
		expect(reviewToAddress(bare as never)).toBe('');
		expect(reviewToAddress(bare as never, 'owner@ourco.example')).toBe('owner@ourco.example');
		expect(forwardSenderAddress(bare as never)).toBe('');
		expect(resolveBaseUrl(null, (bare as { PUBLIC_BASE_URL?: string }).PUBLIC_BASE_URL, 'https://app.test', null).url).toBe('https://app.test');
		const creds = await resolveMailCredentials(null, bare as never);
		expect(creds.postmark.stream).toBe('broadcast');
		expect(creds.postmark.txStream).toBe('outbound');
	});
});

describe('#768 /setup says the install did not finish when SESSION_SECRET is missing', () => {
	const db = (testEnv as { DB: D1Database }).DB;
	const TOKEN = 'setup-token-768-abcdefghijkl';

	beforeEach(async () => {
		await db.prepare(`DELETE FROM users`).run();
		await db.prepare(`DELETE FROM login_attempts`).run();
	});

	function event(env: Record<string, unknown>, fields?: Record<string, string>) {
		const url = new URL('https://app.test/setup');
		let request: Request;
		if (fields) {
			const body = new FormData();
			for (const [k, v] of Object.entries(fields)) body.set(k, v);
			request = new Request(url, { method: 'POST', body, headers: { 'cf-connecting-ip': 'ip-768' } });
		} else request = new Request(url, { method: 'GET' });
		return {
			request,
			url,
			params: {},
			platform: { env: { DB: db, SETUP_TOKEN: TOKEN, ...env } },
			locals: { user: null, authed: false },
			cookies: { get: () => undefined, set: () => {}, delete: () => {}, getAll: () => [], serialize: () => '' },
			getClientAddress: () => '127.0.0.1'
		} as any;
	}

	it('the load explains it in plain words and names the secret as secondary text', async () => {
		const data = (await setupLoad(event({}))) as any;
		expect(data.unfinished).toEqual({ message: INSTALL_UNFINISHED_MESSAGE, key: INSTALL_UNFINISHED_KEY });
		expect(INSTALL_UNFINISHED_MESSAGE).toMatch(/install didn't finish/);
		expect(INSTALL_UNFINISHED_MESSAGE).toMatch(/open this Worker in the Cloudflare dashboard and run its build again/);
		expect(INSTALL_UNFINISHED_MESSAGE).toMatch(/current release of the project/);
		expect(INSTALL_UNFINISHED_MESSAGE).toContain('npm run deploy -- --setup');
		expect(INSTALL_UNFINISHED_MESSAGE).not.toMatch(/Deployments/);
		expect(INSTALL_UNFINISHED_MESSAGE).not.toContain('SESSION_SECRET');
		expect(INSTALL_UNFINISHED_KEY).toBe('SESSION_SECRET');
		const ok = (await setupLoad(event({ SESSION_SECRET: 'secret-768' }))) as any;
		expect(ok.unfinished).toBeNull();
	});

	it('the action answers with the same message and never a value', async () => {
		const res = (await setupActions.default(
			event({}, { token: TOKEN, name: 'Ada Admin', email: 'ada@ourco.example', password: 'plum tractor velvet', confirm: 'plum tractor velvet' })
		)) as any;
		expect(res.status).toBe(500);
		expect(res.data).toEqual({ error: INSTALL_UNFINISHED_MESSAGE, missingKey: INSTALL_UNFINISHED_KEY });
		expect(JSON.stringify(res.data)).not.toContain(TOKEN);
	});
});

it('#768 the marker file is never written for a Workers Builds run on a finished install', () => {
	const t = fakeContext({ config: BUTTON_CONFIG, secrets: [...NAMES], ci: true, workersBuilds: true });
	expect(runDeploy(t.ctx)).toBe(0);
	expect(MARKER_FILE in t.files).toBe(false);
});

describe('#768 a bucket the one-page list missed', () => {
	const exists10004: Result = { code: 1, stderr: 'The bucket you tried to create already exists, and you own it. [code: 10004]' };

	it('Workers Builds: not in the list, create says it already exists → found, and the install carries on', () => {
		const t = fakeContext({
			config: BUTTON_CONFIG,
			secrets: [],
			ci: true,
			workersBuilds: true,
			answers: { 'wrangler r2 bucket list': { code: 0, stdout: 'Listing buckets...' }, 'wrangler r2 bucket create': exists10004 }
		});
		expect(runDeploy(t.ctx)).toBe(0);
		expect(t.calls).toContain(`wrangler r2 bucket create ${WORKER}-media`);
		expect(t.logs.filter((l) => l.startsWith(`Bucket ${WORKER}-media found`))).toHaveLength(1);
		expect(t.logs.some((l) => l.startsWith('Created bucket'))).toBe(false);
		expect(t.calls).toContain(`wrangler d1 migrations apply ${WORKER} --remote`);
		expectNoValues(t);
	});

	it('a brand-new terminal install with the same create failure is still refused', () => {
		const t = fakeContext({
			answers: {
				'wrangler d1 list --json': json([]),
				'wrangler d1 create': { code: 0, stdout: `"database_id": "${DB_ID}"` },
				'wrangler r2 bucket list': { code: 0, stdout: 'Listing buckets...' },
				'wrangler r2 bucket create': exists10004
			}
		});
		expect(runDeploy(t.ctx)).toBe(1);
		expect(t.logs.at(-1)).toMatch(/Couldn't create bucket "howdee-crm-media": the name is taken/);
		expect(t.logs.some((l) => l.startsWith(`Bucket ${WORKER}-media found`))).toBe(false);
		expect(t.calls.some((c) => c.startsWith('wrangler d1 migrations'))).toBe(false);
		expectNoValues(t);
	});
});

describe('#768 a wrong secret list before the upload never replaces a key', () => {
	const notFound: Result = { code: 1, stderr: `Worker "${WORKER}" not found.` };
	const built = (t: ReturnType<typeof fakeContext>) => t.calls.includes('npm run build');
	const uploads = (t: ReturnType<typeof fakeContext>) => t.calls.filter((c) => c.startsWith('wrangler deploy'));
	const tokenQueries = (t: ReturnType<typeof fakeContext>) => t.calls.filter((c) => c.includes('FROM integration_secrets'));
	const preLists = (t: ReturnType<typeof fakeContext>) => {
		const upload = t.calls.findIndex((c) => c.startsWith('wrangler deploy'));
		return t.calls.slice(0, upload < 0 ? t.calls.length : upload).filter((c) => c.startsWith('wrangler secret list'));
	};
	const WILL_GENERATE = /every secret list missed/;
	/** Before the upload, the n-th list hides `name` (all of them when `upTo` is omitted). */
	const hidePre =
		(name: string, upTo = Infinity) =>
		(at: { post: boolean; n: number }, names: string[]): Result | undefined =>
			!at.post && at.n <= upTo ? secretList(names.filter((x) => x !== name)) : undefined;
	const notFoundPre = (upTo: number) => (at: { post: boolean; n: number }): Result | undefined => (!at.post && at.n <= upTo ? notFound : undefined);
	const base = { config: BUTTON_CONFIG, ci: true, workersBuilds: true };
	const GUARD1_HINT =
		'Run the deploy again. If it stops here every time, this Worker really is new (renamed, deleted, or a database adopted with --adopt-database): set SESSION_SECRET, WEBHOOK_KEY, CRON_KEY, INGEST_KEY, MAIL_TOKEN_KEY on it with `npx wrangler secret put <NAME>` (use the original MAIL_TOKEN_KEY if integration tokens are saved), then run the deploy again.';
	/** Waits recorded before the first upload. */
	const preSleeps = (t: ReturnType<typeof fakeContext>) => {
		const upload = t.events.findIndex((e) => e.startsWith('run wrangler deploy'));
		return t.events.slice(0, upload < 0 ? t.events.length : upload).filter((e) => e.startsWith('sleep '));
	};

	it('users and "Worker not found" on both looks: exit 1, nothing built, uploaded or generated', () => {
		const t = fakeContext({ ...base, secrets: [...NAMES], users: 3, list: notFoundPre(1) });
		expect(runDeploy(t.ctx)).toBe(1);
		expect(built(t)).toBe(false);
		expect(uploads(t)).toEqual([]);
		expect(t.secretFiles).toEqual([]);
		expect(t.sleeps).toEqual([RELIST_WAIT_MS]);
		expect(t.logs.at(-1)).toBe(
			`The database already has users but Cloudflare did not list this Worker, so no keys were generated and nothing was built or uploaded. ${GUARD1_HINT}`
		);
		expectNoValues(t);
	});

	it('an unreadable user count and "Worker not found" on both looks: the same stop, in plain words', () => {
		const t = fakeContext({ ...base, secrets: [...NAMES], users: null, list: notFoundPre(1) });
		expect(runDeploy(t.ctx)).toBe(1);
		expect(built(t)).toBe(false);
		expect(uploads(t)).toEqual([]);
		expect(t.secretFiles).toEqual([]);
		expect(t.logs.at(-1)).toBe(
			`The number of users couldn't be read and Cloudflare did not list this Worker, so no keys were generated and nothing was built or uploaded. ${GUARD1_HINT}`
		);
		expectNoValues(t);
	});

	it('a second list that fails: exit 1, nothing built', () => {
		const t = fakeContext({
			...base,
			secrets: [],
			list: (at) => (!at.post && at.n === 1 ? { code: 1, stderr: 'Internal server error' } : undefined)
		});
		expect(runDeploy(t.ctx)).toBe(1);
		expect(built(t)).toBe(false);
		expect(t.secretFiles).toEqual([]);
		expectNoValues(t);
	});

	it('users, the Worker listed and then "not found" on the second look: exit 1, nothing built', () => {
		const t = fakeContext({
			...base,
			secrets: NAMES.filter((n) => n !== 'INGEST_KEY'),
			users: 3,
			list: (at) => (!at.post && at.n === 1 ? notFound : undefined)
		});
		expect(runDeploy(t.ctx)).toBe(1);
		expect(built(t)).toBe(false);
		expect(t.secretFiles).toEqual([]);
		expect(t.logs.at(-1)).toMatch(/then on another look did not, so no keys were generated and nothing was built or uploaded/);
		expectNoValues(t);
	});

	it('users, the first list misses MAIL_TOKEN_KEY, the second shows it: nothing generated, a plain upload', () => {
		const t = fakeContext({ ...base, secrets: [...NAMES], users: 3, list: hidePre('MAIL_TOKEN_KEY', 0) });
		expect(runDeploy(t.ctx)).toBe(0);
		expect(t.secretFiles).toEqual([]);
		expect(uploads(t)[0]).toBe('wrangler deploy');
		expect(preLists(t)).toHaveLength(2);
		expect(t.sleeps).toEqual([RELIST_WAIT_MS]);
		expect(tokenQueries(t)).toEqual([]);
		expect(t.logs).toContain('Secrets: nothing to set.');
		expect(t.logs.some((l) => WILL_GENERATE.test(l))).toBe(false);
		expectNoValues(t);
	});

	it('users, two lists miss INGEST_KEY and the third shows it: nothing generated', () => {
		const t = fakeContext({ ...base, secrets: [...NAMES], users: 3, list: hidePre('INGEST_KEY', 1) });
		expect(runDeploy(t.ctx)).toBe(0);
		expect(t.secretFiles).toEqual([]);
		expect(preLists(t)).toHaveLength(3);
		expect(t.sleeps).toEqual([RELIST_WAIT_MS, RELIST_WAIT_LONG_MS]);
		expect(t.logs.some((l) => WILL_GENERATE.test(l))).toBe(false);
		expectNoValues(t);
	});

	it('users, all three lists miss INGEST_KEY: only INGEST_KEY is generated, with one line naming it', () => {
		const t = fakeContext({ ...base, secrets: NAMES.filter((n) => n !== 'INGEST_KEY'), users: 3, tokens: 4 });
		expect(runDeploy(t.ctx)).toBe(0);
		expect(t.secretFiles).toHaveLength(1);
		expect(Object.keys(t.secretFiles[0])).toEqual(['INGEST_KEY']);
		expect(preLists(t)).toHaveLength(3);
		expect(t.sleeps).toEqual([RELIST_WAIT_MS, RELIST_WAIT_LONG_MS]);
		expect(tokenQueries(t)).toEqual([]);
		expect(t.logs.filter((l) => WILL_GENERATE.test(l))).toEqual([
			"This install already has users (or the number couldn't be read), and every secret list missed INGEST_KEY: generating it."
		]);
		expectNoValues(t);
	});

	it('users, every list misses MAIL_TOKEN_KEY and saved tokens exist: exit 1, no new key, no "generating" line', () => {
		const t = fakeContext({ ...base, secrets: NAMES.filter((n) => n !== 'MAIL_TOKEN_KEY'), users: 3, tokens: 2 });
		expect(runDeploy(t.ctx)).toBe(1);
		expect(built(t)).toBe(false);
		expect(uploads(t)).toEqual([]);
		expect(t.secretFiles).toEqual([]);
		expect(t.logs.at(-1)).toMatch(/Saved encrypted tokens exist, but the key that encrypts them \(MAIL_TOKEN_KEY\) was not listed.*no new key was made/);
		expect(t.logs.at(-1)).toMatch(/set the original MAIL_TOKEN_KEY back on the Worker by hand/);
		expect(t.logs.some((l) => WILL_GENERATE.test(l) || /generating/.test(l))).toBe(false);
		expectNoValues(t);
	});

	it('0 users, the lists miss MAIL_TOKEN_KEY and saved tokens exist: exit 1, nothing built', () => {
		const t = fakeContext({ ...base, secrets: NAMES.filter((n) => n !== 'MAIL_TOKEN_KEY'), users: 0, tokens: 2 });
		expect(runDeploy(t.ctx)).toBe(1);
		expect(built(t)).toBe(false);
		expect(t.secretFiles).toEqual([]);
		expect(t.sleeps).toEqual([RELIST_WAIT_MS]);
		expect(t.logs.some((l) => /generating/.test(l))).toBe(false);
		expectNoValues(t);
	});

	it('users, every list misses MAIL_TOKEN_KEY, no saved tokens: it is generated', () => {
		const t = fakeContext({ ...base, secrets: NAMES.filter((n) => n !== 'MAIL_TOKEN_KEY'), users: 3, tokens: 0 });
		expect(runDeploy(t.ctx)).toBe(0);
		expect(tokenQueries(t)).toHaveLength(1);
		expect(Object.keys(t.secretFiles[0])).toEqual(['MAIL_TOKEN_KEY']);
		expectNoValues(t);
	});

	it('users, every list misses MAIL_TOKEN_KEY and the token count fails: exit 1', () => {
		const t = fakeContext({ ...base, secrets: NAMES.filter((n) => n !== 'MAIL_TOKEN_KEY'), users: 3, tokens: null });
		expect(runDeploy(t.ctx)).toBe(1);
		expect(built(t)).toBe(false);
		expect(t.secretFiles).toEqual([]);
		expectNoValues(t);
	});

	it('a button install (0 users, only SETUP_TOKEN listed, twice): all five generated', () => {
		const t = fakeContext({ ...base, secrets: ['SETUP_TOKEN'], users: 0, tokens: 0 });
		expect(runDeploy(t.ctx)).toBe(0);
		expect(Object.keys(t.secretFiles[0]).sort()).toEqual([...NAMES].sort());
		expect(preLists(t)).toHaveLength(2);
		expect(t.sleeps).toEqual([RELIST_WAIT_MS]);
		expectNoValues(t);
	});

	it('a button install whose token count query fails: carries on, all five generated', () => {
		const t = fakeContext({ ...base, secrets: ['SETUP_TOKEN'], users: 0, tokens: null });
		expect(runDeploy(t.ctx)).toBe(0);
		expect(tokenQueries(t)).toHaveLength(1);
		expect(Object.keys(t.secretFiles[0]).sort()).toEqual([...NAMES].sort());
		expectNoValues(t);
	});

	it('0 users, the Worker has all five, the first list misses WEBHOOK_KEY and the second shows it: nothing generated', () => {
		const t = fakeContext({ ...base, secrets: [...NAMES], users: 0, list: hidePre('WEBHOOK_KEY', 0) });
		expect(runDeploy(t.ctx)).toBe(0);
		expect(t.secretFiles).toEqual([]);
		expect(uploads(t)[0]).toBe('wrangler deploy');
		expect(preLists(t)).toHaveLength(2);
		expect(t.sleeps).toEqual([RELIST_WAIT_MS]);
		expectNoValues(t);
	});

	it('0 users, the first list says "not found" and the second lists the Worker with all five: nothing generated', () => {
		const t = fakeContext({ ...base, secrets: [...NAMES], users: 0, list: notFoundPre(0) });
		expect(runDeploy(t.ctx)).toBe(0);
		expect(t.secretFiles).toEqual([]);
		expect(uploads(t)[0]).toBe('wrangler deploy');
		expect(t.sleeps).toEqual([RELIST_WAIT_MS]);
		expectNoValues(t);
	});

	it('users, all five on the first look: one list, no wait, no token count, a plain upload', () => {
		const t = fakeContext({ ...base, secrets: [...NAMES], users: 3 });
		expect(runDeploy(t.ctx)).toBe(0);
		expect(preLists(t)).toHaveLength(1);
		expect(preSleeps(t)).toEqual([]);
		expect(tokenQueries(t)).toEqual([]);
		expect(uploads(t)[0]).toBe('wrangler deploy');
		expect(t.secretFiles).toEqual([]);
		expectNoValues(t);
	});

	it('users, first "not found", second and third list some: only names missing from both are generated', () => {
		const t = fakeContext({
			...base,
			secrets: [...NAMES],
			users: 3,
			tokens: 0,
			list: (at, names) => {
				if (at.post) return undefined;
				if (at.n === 0) return notFound;
				const hidden = at.n === 1 ? ['WEBHOOK_KEY', 'CRON_KEY'] : ['CRON_KEY', 'INGEST_KEY'];
				return secretList(names.filter((x) => !hidden.includes(x)));
			}
		});
		expect(runDeploy(t.ctx)).toBe(0);
		expect(t.secretFiles).toHaveLength(1);
		expect(Object.keys(t.secretFiles[0])).toEqual(['CRON_KEY']);
		expect(t.sleeps).toEqual([RELIST_WAIT_MS, RELIST_WAIT_LONG_MS]);
		expectNoValues(t);
	});

	it('users, first "not found", second lists the Worker, third "not found": exit 1, nothing built', () => {
		const t = fakeContext({
			...base,
			secrets: NAMES.filter((n) => n !== 'INGEST_KEY'),
			users: 3,
			list: (at) => (!at.post && (at.n === 0 || at.n === 2) ? notFound : undefined)
		});
		expect(runDeploy(t.ctx)).toBe(1);
		expect(built(t)).toBe(false);
		expect(t.secretFiles).toEqual([]);
		expect(t.logs.at(-1)).toMatch(/Cloudflare listed Worker "howdee-crm", then on another look did not/);
		expectNoValues(t);
	});

	it('users, the third look fails: exit 1 before the build', () => {
		const t = fakeContext({
			...base,
			secrets: NAMES.filter((n) => n !== 'INGEST_KEY'),
			users: 3,
			list: (at) => (!at.post && at.n === 2 ? { code: 1, stderr: 'Internal server error' } : undefined)
		});
		expect(runDeploy(t.ctx)).toBe(1);
		expect(built(t)).toBe(false);
		expect(t.secretFiles).toEqual([]);
		expect(t.sleeps).toEqual([RELIST_WAIT_MS, RELIST_WAIT_LONG_MS]);
		expectNoValues(t);
	});

	it('users, only SETUP_TOKEN on all three looks, no saved tokens: all five generated', () => {
		const t = fakeContext({ ...base, secrets: ['SETUP_TOKEN'], users: 3, tokens: 0 });
		expect(runDeploy(t.ctx)).toBe(0);
		expect(preLists(t)).toHaveLength(3);
		expect(Object.keys(t.secretFiles[0]).sort()).toEqual([...NAMES].sort());
		expectNoValues(t);
	});

	it('the guard 1 message names the five keys and how to set them by hand (names only)', () => {
		const t = fakeContext({ ...base, secrets: [], users: 3, list: notFoundPre(1) });
		expect(runDeploy(t.ctx)).toBe(1);
		const last = t.logs.at(-1) ?? '';
		for (const name of NAMES) expect(last).toContain(name);
		expect(last).toContain('npx wrangler secret put <NAME>');
		expect(last).toMatch(/use the original MAIL_TOKEN_KEY if integration tokens are saved/);
		expectNoValues(t);
	});

	it('0 users and "not found" on both looks (a new Worker): all five generated, exactly one wait', () => {
		const t = fakeContext({ ...base, secrets: [], users: 0, list: notFoundPre(1) });
		expect(runDeploy(t.ctx)).toBe(0);
		expect(Object.keys(t.secretFiles[0]).sort()).toEqual([...NAMES].sort());
		expect(preLists(t)).toHaveLength(2);
		expect(t.sleeps).toEqual([RELIST_WAIT_MS]);
		expect(t.logs.some((l) => WILL_GENERATE.test(l))).toBe(false);
		expectNoValues(t);
	});
});

describe('#768 Workers Builds uses the bucket picked on the setup page', () => {
	it('database being created, bucket in the list: used, not refused', () => {
		const t = fakeContext({
			config: configFromTemplate(template),
			secrets: [],
			ci: true,
			workersBuilds: true,
			answers: { 'wrangler d1 list --json': json([]), 'wrangler d1 create': { code: 0, stdout: `"database_id": "${DB_ID}"` } }
		});
		expect(runDeploy(t.ctx)).toBe(0);
		expect(t.logs).toContain(`Bucket ${WORKER}-media found.`);
		expect(t.calls.some((c) => c.startsWith('wrangler r2 bucket create'))).toBe(false);
		expectNoValues(t);
	});
});

describe('#768 setVar: a "vars" that is not an object, and a key written twice', () => {
	const vars = (text: string) => JSON.parse(stripJsonc(text)).vars;

	it('a top-level "vars" of null, [] or a string is replaced by an object holding the key', () => {
		for (const bad of ['null', '[]', '"text"']) {
			const text = `{\n\t"name": "w",\n\t"vars": ${bad},\n\t"compatibility_date": "2026-01-01"\n}\n`;
			const out = setVar(text, 'WORKER_NAME', WORKER);
			expect(vars(out)).toEqual({ WORKER_NAME: WORKER });
			expect((maskComments(out).match(/"vars"\s*:/g) ?? []).length).toBe(1);
			expect(JSON.parse(stripJsonc(out)).compatibility_date).toBe('2026-01-01');
		}
	});

	it('a key written twice: the last one (the one a parser keeps) is edited', () => {
		const text = `{\n\t"name": "w",\n\t"vars": { "WORKER_NAME": "first", "WORKER_NAME": "second" }\n}\n`;
		expect(readVar(text, 'WORKER_NAME')).toBe('second');
		const out = setVar(text, 'WORKER_NAME', WORKER);
		expect(readVar(out, 'WORKER_NAME')).toBe(WORKER);
		expect(out).toContain('"WORKER_NAME": "first"');
		expect(out).not.toContain('"second"');
	});
});
