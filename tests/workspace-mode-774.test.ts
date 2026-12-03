import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { actions } from '../src/routes/settings/+page.server';
import { findActiveUserById, getUserById, listUsers } from '../src/lib/server/users';
import {
	DEFAULT_WORKSPACE_MODE,
	MODE_CONFIG,
	MODE_STORAGE_KEY,
	PRIMARY_NAV_HREFS,
	WORKSPACE_MODES,
	isWorkspaceMode,
	navForMode,
	orderByKeys,
	parseWorkspaceMode,
	stepMode,
	withWorkspaceModeAttr
} from '../src/lib/workspace-mode';
import { STEPS, tourStepsFor } from '../src/lib/tour-steps';
import { GLYPHS, ICON_NAMES } from '../src/lib/icons/glyphs';
import { iconSvg } from '../src/lib/icons/icon';
import layout from '../src/routes/+layout.svelte?raw';
import hooks from '../src/hooks.server.ts?raw';

const rawFiles = import.meta.glob(['../src/app.html'], { query: '?raw', import: 'default', eager: true }) as Record<
	string,
	string
>;
const appHtml = Object.values(rawFiles)[0] ?? '';

// #774: workspace modes 1/4 — storage, the switch, navigation order.

const db = (env as { DB: D1Database }).DB;
const PREFIX = 'wsmode-test-';

async function cleanup() {
	await db.prepare(`DELETE FROM users WHERE github_login LIKE ?`).bind(`${PREFIX}%`).run();
}

async function makeUser(role: 'admin' | 'member' = 'member', login = 'jdoe'): Promise<number> {
	const res = await db
		.prepare(`INSERT INTO users (github_login, role) VALUES (?, ?)`)
		.bind(`${PREFIX}${login}`, role)
		.run();
	return res.meta.last_row_id as number;
}

function actionEvent(user: { id: number; role?: string } | null, mode: string) {
	const body = new FormData();
	body.set('workspace_mode', mode);
	const url = new URL('https://app.test/settings?/setWorkspaceMode');
	return {
		request: new Request(url, { method: 'POST', body }),
		platform: { env },
		url,
		params: {},
		locals: { user, authed: !!user }
	} as any;
}

/** The hrefs of the layout's primary `nav` array, in source order. */
function layoutNavHrefs(): string[] {
	const start = layout.indexOf('const nav: NavItem[] = [');
	const end = layout.indexOf('];', start);
	expect(start).toBeGreaterThan(-1);
	return [...layout.slice(start, end).matchAll(/href: '([^']+)'/g)].map((m) => m[1]);
}

describe('parseWorkspaceMode / isWorkspaceMode', () => {
	it('accepts each valid mode', () => {
		for (const m of ['email', 'crm', 'sales']) {
			expect(parseWorkspaceMode(m)).toBe(m);
			expect(isWorkspaceMode(m)).toBe(true);
		}
		expect(WORKSPACE_MODES).toEqual(['email', 'crm', 'sales']);
	});

	it('turns unknown and empty values into the default', () => {
		expect(DEFAULT_WORKSPACE_MODE).toBe('email');
		for (const raw of ['', 'Email', 'CRM', 'marketing', null, undefined, 3, {}]) {
			expect(parseWorkspaceMode(raw)).toBe('email');
			expect(isWorkspaceMode(raw)).toBe(false);
		}
		expect(MODE_STORAGE_KEY).toBe('mode');
	});

	it('stepMode wraps both ways', () => {
		expect(stepMode('email', 1)).toBe('crm');
		expect(stepMode('sales', 1)).toBe('email');
		expect(stepMode('email', -1)).toBe('sales');
	});
});

describe('withWorkspaceModeAttr', () => {
	const doc = '<!doctype html>\n<html lang="en">\n\t<head></head><body></body></html>';

	it('stamps data-mode on the <html> tag, next to data-nav', () => {
		expect(withWorkspaceModeAttr(doc, 'crm')).toContain('<html data-mode="crm" lang="en">');
		expect(withWorkspaceModeAttr('<html data-nav="left" lang="en">', 'sales')).toBe(
			'<html data-mode="sales" data-nav="left" lang="en">'
		);
	});

	it('leaves chunks without <html> untouched and only touches the first tag', () => {
		expect(withWorkspaceModeAttr('<main>later</main>', 'crm')).toBe('<main>later</main>');
		const out = withWorkspaceModeAttr(`${doc}<html lang="x">`, 'crm');
		expect(out.match(/data-mode=/g)?.length).toBe(1);
	});

	it('coerces an invalid mode to the default', () => {
		expect(withWorkspaceModeAttr('<html>', 'nope' as any)).toBe('<html data-mode="email">');
	});

	it('hooks stamp it in the same pass as data-nav; app.html only falls back', () => {
		expect(hooks).toContain('withWorkspaceModeAttr(withNavLayoutAttr(html, layout), mode)');
		expect(appHtml).toContain("localStorage.getItem('mode')");
		expect(appHtml).toContain("!document.documentElement.hasAttribute('data-mode')");
	});
});

describe('setWorkspaceMode action', () => {
	beforeEach(cleanup);
	afterEach(cleanup);

	it('401s without a user', async () => {
		const res = (await actions.setWorkspaceMode(actionEvent(null, 'crm'))) as any;
		expect(res.status).toBe(401);
	});

	it('400s for an unknown value and keeps the saved mode', async () => {
		const id = await makeUser();
		await actions.setWorkspaceMode(actionEvent({ id }, 'sales'));
		const res = (await actions.setWorkspaceMode(actionEvent({ id }, 'marketing'))) as any;
		expect(res.status).toBe(400);
		expect((await findActiveUserById(db, id))?.workspaceMode).toBe('sales');
	});

	it('defaults to email, saves and returns the mode', async () => {
		const id = await makeUser('admin', 'boss');
		expect((await findActiveUserById(db, id))?.workspaceMode).toBe('email');
		const res = await actions.setWorkspaceMode(actionEvent({ id, role: 'admin' }, 'crm'));
		expect(res).toEqual({ workspaceMode: 'crm' });
		expect((await findActiveUserById(db, id))?.workspaceMode).toBe('crm');
		expect((await getUserById(db, id))?.workspace_mode).toBe('crm');
	});

	it('a member may save their own mode', async () => {
		const id = await makeUser('member');
		const res = await actions.setWorkspaceMode(actionEvent({ id, role: 'member' }, 'sales'));
		expect(res).toEqual({ workspaceMode: 'sales' });
		expect((await findActiveUserById(db, id))?.workspaceMode).toBe('sales');
	});
});

describe('users.workspace_mode missing (before migration 0141)', () => {
	it('falls back to email and keeps the other optional columns', async () => {
		const inserted = await db
			.prepare(`INSERT INTO users (github_login, role, nav_layout) VALUES (?, 'member', 'left')`)
			.bind(`${PREFIX}premig`)
			.run();
		const id = inserted.meta.last_row_id as number;
		await db.prepare('ALTER TABLE users DROP COLUMN workspace_mode').run();
		try {
			const session = await findActiveUserById(db, id);
			expect(session?.workspaceMode).toBe('email');
			expect(session?.navLayout).toBe('left');
			expect((await getUserById(db, id))?.workspace_mode).toBe('email');
			const listed = (await listUsers(db)).find((u) => u.id === id);
			expect(listed?.workspace_mode).toBe('email');
			expect(listed?.nav_layout).toBe('left');
		} finally {
			await db.prepare(`ALTER TABLE users ADD COLUMN workspace_mode TEXT NOT NULL DEFAULT 'email'`).run();
			await cleanup();
		}
	});
});

describe('navigation order per mode', () => {
	const before = [
		'/',
		'/campaigns',
		'/contacts',
		'/companies',
		'/pipeline',
		'/automations',
		'/conversations',
		'/deliverability',
		'/reports'
	];

	it('the layout nav list is the pre-#774 order', () => {
		expect(layoutNavHrefs()).toEqual(before);
		expect([...PRIMARY_NAV_HREFS]).toEqual(before);
	});

	it('email mode equals the order before this change', () => {
		expect([...MODE_CONFIG.email.navOrder]).toEqual(before);
		const items = before.map((href) => ({ href }));
		expect(navForMode(items, 'email').map((i) => i.href)).toEqual(before);
	});

	it('every mode has exactly the same hrefs, Companies right after Contacts', () => {
		for (const m of WORKSPACE_MODES) {
			const order = [...MODE_CONFIG[m].navOrder];
			expect([...order].sort(), m).toEqual([...before].sort());
			expect(new Set(order).size, m).toBe(order.length);
			expect(order.indexOf('/companies'), m).toBe(order.indexOf('/contacts') + 1);
			expect(order[0], m).toBe('/');
		}
	});

	it('matches the spec table', () => {
		expect(MODE_CONFIG.crm.navOrder).toEqual([
			'/', '/contacts', '/companies', '/conversations', '/pipeline', '/campaigns', '/automations', '/reports', '/deliverability'
		]);
		expect(MODE_CONFIG.sales.navOrder).toEqual([
			'/', '/pipeline', '/contacts', '/companies', '/conversations', '/campaigns', '/automations', '/reports', '/deliverability'
		]);
		expect(MODE_CONFIG.email.mainAction.label).toBe('Start a campaign');
		expect(MODE_CONFIG.crm.mainAction.label).toBe('Add contacts');
		expect(MODE_CONFIG.sales.mainAction.label).toBe('Add to pipeline');
	});

	it('Creative stays last: rendered after the ordered primary nav', () => {
		const navLoop = layout.indexOf('{#each orderedNav as item (item.href)}');
		const creative = layout.indexOf('data-tour="creative"');
		expect(navLoop).toBeGreaterThan(-1);
		expect(creative).toBeGreaterThan(navLoop);
		expect(layout).not.toContain('{#each nav as item');
	});

	it('orderByKeys never drops an unlisted item', () => {
		const out = orderByKeys(['x', 'b', 'a'], (s) => s, ['a', 'b']);
		expect(out).toEqual(['a', 'b', 'x']);
	});
});

describe('tour order per mode', () => {
	const navIds = (mode: 'email' | 'crm' | 'sales') =>
		tourStepsFor(mode)
			.filter((s) => s.target?.startsWith('[data-tour="nav-'))
			.map((s) => s.id);

	it('email mode keeps the tour as it was', () => {
		expect(tourStepsFor('email')).toEqual(STEPS);
	});

	it('nav steps follow the mode order; other steps keep their place', () => {
		expect(navIds('crm')).toEqual(['dashboard', 'contacts', 'replies', 'pipeline', 'campaigns', 'automations', 'deliverability']);
		expect(navIds('sales')).toEqual(['dashboard', 'pipeline', 'contacts', 'replies', 'campaigns', 'automations', 'deliverability']);
		for (const m of ['crm', 'sales'] as const) {
			const steps = tourStepsFor(m);
			expect(steps.length).toBe(STEPS.length);
			steps.forEach((s, i) => {
				if (!STEPS[i].target?.startsWith('[data-tour="nav-')) expect(s).toBe(STEPS[i]);
			});
		}
	});
});

describe('mode glyphs', () => {
	const names = ['mode-email', 'mode-crm', 'mode-sales'] as const;

	it('exist, render and use only allowed elements', () => {
		const allowed = new Set(['path', 'circle', 'rect', 'line', 'polyline', 'polygon']);
		for (const name of names) {
			expect(ICON_NAMES).toContain(name);
			expect(iconSvg(name, 16).startsWith('<svg ')).toBe(true);
			const tags = [...GLYPHS[name].matchAll(/<\s*\/?\s*([a-zA-Z][\w:-]*)/g)].map((m) => m[1]);
			for (const t of tags) expect(allowed.has(t), `${name}: <${t}>`).toBe(true);
		}
	});

	it('are distinct from the campaigns, contacts and pipeline nav icons', () => {
		const navIcons = [GLYPHS.campaigns, GLYPHS.contacts, GLYPHS.pipeline] as string[];
		for (const name of names) expect(navIcons).not.toContain(GLYPHS[name]);
		expect(new Set(names.map((n) => GLYPHS[n])).size).toBe(3);
		for (const m of WORKSPACE_MODES) expect(MODE_CONFIG[m].icon).toBe(`mode-${m}`);
	});
});

describe('the switch', () => {
	it('is mounted in the layout, saving through setWorkspaceMode without navigating', () => {
		expect(layout).toContain('<ModeSwitch');
		expect(layout).toContain("fetch('/settings?/setWorkspaceMode'");
		expect(layout).toContain("invalidate('app:user')");
		expect(layout).toMatch(/:global\(html\[data-write-mode\]\) \.page-strip \{\s*display: none;/);
	});
});
