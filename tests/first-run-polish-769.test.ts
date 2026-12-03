import { describe, it, expect } from 'vitest';
import { isSetupUrl, tourShouldAutoStart, SETUP_DISMISSED_KEY } from '../src/lib/tour-start';
import { STEPS } from '../src/lib/tour-steps';
import { userChipLabel } from '../src/lib/user-menu';
import { splitInlineCode } from '../src/lib/inline-code';
import setupPage from '../src/routes/settings/setup/+page.svelte?raw';
import layout from '../src/routes/+layout.svelte?raw';
import tourComponent from '../src/lib/components/Tour.svelte?raw';

const u = (path: string) => new URL(`https://app.test${path}`);
const fresh = { tourSeen: false, seenLocal: false };

describe('#769 tour gating', () => {
	it('never opens on a setup page', () => {
		for (const p of ['/setup', '/setup/', '/settings/setup', '/settings/setup?first=1', '/settings/setup?wizard=done']) {
			expect(isSetupUrl(u(p))).toBe(true);
			expect(tourShouldAutoStart({ ...fresh, url: u(p) })).toBe(false);
			expect(tourShouldAutoStart({ ...fresh, url: u(p), setupAttention: 0, setupDismissed: true })).toBe(false);
		}
		expect(isSetupUrl(u('/settings/setupx'))).toBe(false);
		expect(isSetupUrl(u('/'))).toBe(false);
	});

	it('waits while a required setup check needs attention', () => {
		expect(tourShouldAutoStart({ ...fresh, url: u('/'), setupAttention: 2 })).toBe(false);
		expect(tourShouldAutoStart({ ...fresh, url: u('/'), setupAttention: 2, setupDismissed: false })).toBe(false);
	});

	it('opens on the Dashboard once setup is complete, or after setup was skipped', () => {
		expect(tourShouldAutoStart({ ...fresh, url: u('/'), setupAttention: 0 })).toBe(true);
		expect(tourShouldAutoStart({ ...fresh, url: u('/'), setupAttention: 3, setupDismissed: true })).toBe(true);
	});

	it('only on the Dashboard', () => {
		expect(tourShouldAutoStart({ ...fresh, url: u('/contacts'), setupAttention: 0 })).toBe(false);
		expect(tourShouldAutoStart({ ...fresh, url: u('/campaigns'), setupAttention: 0, setupDismissed: true })).toBe(false);
	});

	it('never once seen (DB or this browser)', () => {
		expect(tourShouldAutoStart({ tourSeen: true, seenLocal: false, url: u('/'), setupAttention: 0 })).toBe(false);
		expect(tourShouldAutoStart({ tourSeen: false, seenLocal: true, url: u('/'), setupAttention: 0 })).toBe(false);
	});

	it('the setup page records a skip or finish and the tour reads it with the Dashboard count', () => {
		expect(setupPage).toContain('SETUP_DISMISSED_KEY');
		expect(setupPage).toContain('Skip setup for now');
		expect(tourComponent).toContain('SETUP_DISMISSED_KEY');
		expect(tourComponent).toContain('setupAttention');
		expect(SETUP_DISMISSED_KEY).toBe('setup:dismissed:v1');
	});

	it('the welcome step is provider neutral', () => {
		const welcome = STEPS.find((s) => s.id === 'welcome');
		expect(welcome?.body).toContain('your own sending provider');
		expect(welcome?.body).not.toContain('Postmark');
	});
});

describe('#769 user chip label', () => {
	it('a real GitHub login shows as @login', () => {
		expect(userChipLabel({ github_login: 'jdoe', name: 'Jane Doe' })).toBe('@jdoe');
		expect(userChipLabel({ github_login: 'jdoe', name: null })).toBe('@jdoe');
	});

	it('an email username shows the name, else the plain address', () => {
		expect(userChipLabel({ github_login: 'jane@ourco.example', name: 'Jane Doe' })).toBe('Jane Doe');
		expect(userChipLabel({ github_login: 'jane@ourco.example', name: '' })).toBe('jane@ourco.example');
		expect(userChipLabel({ github_login: 'jane@ourco.example', name: null })).toBe('jane@ourco.example');
	});

	it('the layout uses it for the chip and the menu head', () => {
		expect(layout).not.toContain('@{data.user.github_login}');
		expect(layout.match(/userChipLabel\(data\.user\)/g)?.length).toBe(2);
	});
});

describe('#769 backtick splitting', () => {
	it('splits commands into code parts', () => {
		expect(splitInlineCode('Run `npx wrangler secret put CRON_KEY` with a value.')).toEqual([
			{ code: false, text: 'Run ' },
			{ code: true, text: 'npx wrangler secret put CRON_KEY' },
			{ code: false, text: ' with a value.' }
		]);
	});

	it('handles several, none, and unmatched backticks', () => {
		expect(splitInlineCode('`a` and `b`')).toEqual([
			{ code: true, text: 'a' },
			{ code: false, text: ' and ' },
			{ code: true, text: 'b' }
		]);
		expect(splitInlineCode('plain text')).toEqual([{ code: false, text: 'plain text' }]);
		expect(splitInlineCode('one ` only')).toEqual([{ code: false, text: 'one ` only' }]);
		expect(splitInlineCode('')).toEqual([]);
	});

	it('keeps markup as text: the setup page never uses {@html} on check text', () => {
		expect(splitInlineCode('`<b>x</b>`')).toEqual([{ code: true, text: '<b>x</b>' }]);
		expect(setupPage).not.toContain('{@html');
		expect(setupPage).toContain('{@render inline(c.fix)}');
	});
});
