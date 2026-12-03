import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import {
	attentionCount,
	CF_VARIABLES,
	CLOUDFLARE_ONLY,
	CLOUDFLARE_ONLY_ROWS,
	CONNECT_PROVIDER_ID,
	optionalChecks,
	postmarkChecks,
	runSetupChecks,
	sendingProviderRows,
	setupTokenCheck,
	type SetupCheck
} from '../src/lib/server/setup-checks';

// #770: Settings → Setup wording. Plain titles, fixes in the app first and a command never alone,
// only required rows counted, the setup token as housekeeping, one "Connect a sending provider" row
// until a provider is connected.

const db = (env as { DB: D1Database }).DB;

const SECRETS = {
	SESSION_SECRET: 'sess-secret-value-770',
	POSTMARK_TOKEN: 'pm-token-value-770',
	CRON_KEY: 'cron-key-value-770',
	WEBHOOK_KEY: 'webhook-key-value-770',
	MAIL_TOKEN_KEY: 'mail-token-key-770'
};

function goodEnv(extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		DB: db,
		MEDIA: {},
		POSTMARK_FROM: 'sender@ourco.test',
		POSTMARK_STREAM: 'broadcast',
		POSTMARK_STREAM_TX: 'outbound',
		...SECRETS,
		...extra
	};
}

/** Postmark stand-in that answers every check as healthy for SECRETS.POSTMARK_TOKEN. */
const goodPostmark = (async (input: string | URL | Request, init?: RequestInit) => {
	const url = new URL(String(input instanceof Request ? input.url : input));
	if (new Headers(init?.headers).get('X-Postmark-Server-Token') !== SECRETS.POSTMARK_TOKEN) return new Response('{}', { status: 401 });
	const answers: Record<string, unknown> = {
		'/message-streams/broadcast': { ID: 'broadcast', SubscriptionManagementConfiguration: { UnsubscribeHandlingType: 'Custom' } },
		'/message-streams/outbound': { ID: 'outbound' },
		'/webhooks': { Webhooks: [{ ID: 1, Url: `https://crm.ourco.test/api/webhook?key=${SECRETS.WEBHOOK_KEY}` }] }
	};
	const body = answers[url.pathname];
	return body ? new Response(JSON.stringify(body), { status: 200 }) : new Response('{}', { status: 404 });
}) as typeof fetch;

/** Any other provider's API: refuses every key (the rows still come back). */
const refuseAll = (async () => new Response('{}', { status: 401 })) as typeof fetch;

/** A fetch that must never be called. */
const noFetch = (async () => {
	throw new Error('no request expected');
}) as typeof fetch;

const byId = (rows: SetupCheck[], id: string) => {
	const r = rows.find((c) => c.id === id);
	if (!r) throw new Error(`no row ${id}`);
	return r;
};

beforeEach(async () => {
	await db.prepare(`DELETE FROM app_state WHERE key IN ('last_tick', 'default_from', 'mail_settings')`).run();
	await db.prepare(`INSERT INTO app_state (key, value, updated_at) VALUES ('last_tick', 'x', datetime('now', '-1 minutes'))`).run();
});

describe('the banner count', () => {
	it('counts required and sending-provider rows only', () => {
		const row = (group: SetupCheck['group'], state: SetupCheck['state']): SetupCheck => ({ id: `${group}-${state}`, group, label: 'x', state, detail: 'x' });
		expect(attentionCount([row('optional', 'optional'), row('optional', 'cleanup'), row('optional', 'attention')])).toBe(0);
		expect(attentionCount([row('required', 'attention'), row('postmark', 'attention'), row('required', 'ready')])).toBe(2);
	});

	it('is 0 when only optional and housekeeping rows are open', async () => {
		const report = await runSetupChecks(db, goodEnv({ SETUP_TOKEN: 'leftover-setup-phrase-770' }), goodPostmark); // gitleaks:allow
		expect(report.attention).toBe(0);
		const open = report.checks.filter((c) => c.state !== 'ready');
		expect(open.length).toBeGreaterThan(0);
		expect(open.every((c) => c.group === 'optional')).toBe(true);
		expect(byId(report.checks, 'setup_token').state).toBe('cleanup');
	});
});

describe('the setup token row', () => {
	it('is housekeeping while set: neutral state, the dashboard clicks first, the command last', () => {
		const row = setupTokenCheck({ SETUP_TOKEN: 'leftover-setup-phrase-770' }); // gitleaks:allow
		expect(row.state).toBe('cleanup');
		expect(row.label).toBe('First-run setup token');
		expect(row.name).toBe('SETUP_TOKEN');
		expect(row.detail).toContain('no longer used');
		expect(row.fix!.indexOf(CF_VARIABLES)).toBeGreaterThanOrEqual(0);
		expect(row.fix!.indexOf(CF_VARIABLES)).toBeLessThan(row.fix!.indexOf('npx wrangler secret delete SETUP_TOKEN'));
		expect(JSON.stringify(row)).not.toContain('leftover-setup-phrase-770');
	});
});

describe('titles', () => {
	it('say what a row does, with the secret name as secondary text', async () => {
		const report = await runSetupChecks(db, goodEnv(), goodPostmark);
		expect(byId(report.checks, 'session_secret')).toMatchObject({ label: 'Sign-in sessions', name: 'SESSION_SECRET' });
		expect(byId(report.checks, 'cron_key')).toMatchObject({ label: 'Background clock key', name: 'CRON_KEY' });
		expect(byId(report.checks, 'mail_token_key')).toMatchObject({ label: 'Encryption key for saved tokens', name: 'MAIL_TOKEN_KEY' });
		expect(byId(report.checks, 'postmark_token')).toMatchObject({ label: 'Sending provider key', name: 'POSTMARK_TOKEN' });
	});
});

describe('fix lines', () => {
	it('every Cloudflare-only row says so and gives the dashboard clicks', async () => {
		const rows = await optionalChecks(db, { DB: db });
		for (const id of CLOUDFLARE_ONLY_ROWS) {
			const fix = byId(rows, id).fix ?? '';
			expect(fix.startsWith(`${CLOUDFLARE_ONLY}: ${CF_VARIABLES}`), id).toBe(true);
		}
		expect(byId(rows, 'app_password').detail).toContain('Most installs never need it');
	});

	it('no fix is a terminal command alone: the app or the dashboard comes first', async () => {
		const bare = { DB: db } as Record<string, unknown>;
		const fixes: string[] = [];
		const collect = (rows: SetupCheck[]) => rows.forEach((r) => r.fix && fixes.push(r.fix));
		collect((await runSetupChecks(db, bare, noFetch)).checks);
		collect((await runSetupChecks(db, goodEnv({ CRON_KEY: '', MEDIA: undefined, SESSION_SECRET: '' }), goodPostmark)).checks);
		collect(await postmarkChecks(goodEnv({ WEBHOOK_KEY: '' }), goodPostmark));
		collect(await postmarkChecks(goodEnv({ POSTMARK_TOKEN: '' }), goodPostmark));
		collect(await sendingProviderRows(db, { ...bare, MAIL_PROVIDER: 'resend', RESEND_API_KEY: 'resend-key-770' }, refuseAll));
		expect(fixes.length).toBeGreaterThan(10);
		for (const fix of fixes) {
			const tick = fix.indexOf('`');
			if (tick < 0) continue;
			const before = fix.slice(0, tick);
			expect(before.trim().length, fix).toBeGreaterThan(0);
			expect(before, fix).toMatch(/Settings|Workers & Pages|setup wizard|Postmark|Resend/);
			const app = fix.indexOf('Settings →');
			const dash = fix.indexOf('Workers & Pages');
			// A row the app can do: the in-app place comes before the dashboard clicks. A Cloudflare-only
			// row starts with the dashboard clicks; a later pointer to an in-app page that lists the steps
			// (e.g. "Settings → Mail lists the steps") is fine.
			if (!fix.startsWith(CLOUDFLARE_ONLY) && app >= 0 && dash >= 0) expect(app, fix).toBeLessThan(dash);
			if (dash >= 0) expect(dash, fix).toBeLessThan(tick);
		}
	});
});

describe('the Sending provider section', () => {
	it('none connected: one row asking to connect one, linking to the wizard, no Postmark rows', async () => {
		const rows = await sendingProviderRows(db, { DB: db }, noFetch);
		expect(rows.map((r) => r.id)).toEqual([CONNECT_PROVIDER_ID]);
		expect(rows[0]).toMatchObject({ label: 'Connect a sending provider', state: 'attention', href: '/settings/setup?wizard=sending' });
		const report = await runSetupChecks(db, goodEnv({ POSTMARK_TOKEN: undefined }), noFetch);
		// The Sending provider section (and the required group) carry no Postmark rows. The optional
		// "Postmark account token" row (postmark_account) lives in the Optional group and stays.
		const providerAndRequired = report.checks.filter((c) => c.group !== 'optional');
		expect(providerAndRequired.some((c) => c.id.startsWith('postmark_'))).toBe(false);
		expect(report.checks.filter((c) => c.group === 'postmark').map((c) => c.id)).toEqual([CONNECT_PROVIDER_ID]);
		expect(byId(report.checks, CONNECT_PROVIDER_ID).group).toBe('postmark');
	});

	it('Postmark connected: its rows only', async () => {
		const rows = await sendingProviderRows(db, goodEnv(), goodPostmark);
		expect(rows.map((r) => r.id).sort()).toEqual(['postmark_streams', 'postmark_token', 'postmark_unsubscribe', 'postmark_webhook']);
		expect(rows.every((r) => r.state === 'ready')).toBe(true);
		expect(byId(rows, 'postmark_webhook').label).toBe('Tracking events from Postmark');
	});

	it('another provider connected: its rows only', async () => {
		const rows = await sendingProviderRows(db, { DB: db, MAIL_PROVIDER: 'resend', RESEND_API_KEY: 'resend-key-770' }, refuseAll);
		expect(rows.length).toBeGreaterThan(0);
		expect(rows.every((r) => r.id.startsWith('resend_'))).toBe(true);
		expect(byId(rows, 'resend_api_key')).toMatchObject({ label: 'Sending provider key', name: 'RESEND_API_KEY' });
	});
});
