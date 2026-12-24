import { describe, expect, it } from 'vitest';
import contactsPage from '../src/routes/contacts/+page.svelte?raw';
import listPage from '../src/routes/lists/[id]/+page.svelte?raw';
import groupsPage from '../src/routes/groups/[kind]/+page.svelte?raw';
import groupsRail from '../src/lib/components/GroupsRail.svelte?raw';
import { hasNoticeResult, noticeOffScreen } from '../src/lib/page-notice';

// #846: page-level action results sit in one boxed notice area under the heading, above the first
// card, in the shared .notice look (app.css, #427).

const at = (src: string, needle: string) => {
	const i = src.indexOf(needle);
	expect(i, needle).toBeGreaterThan(-1);
	return i;
};

describe('Contacts page notice area', () => {
	const area = () => contactsPage.slice(at(contactsPage, '<div class="page-notices"'), at(contactsPage, '<div class="contacts-layout"'));

	it('comes after the heading row and before the first card', () => {
		const head = at(contactsPage, '<div class="pagehead">');
		const notices = at(contactsPage, '<div class="page-notices"');
		expect(head).toBeLessThan(notices);
		expect(notices).toBeLessThan(at(contactsPage, '<div class="contacts-layout"'));
		expect(notices).toBeLessThan(at(contactsPage, '<ContactsOverview'));
		expect(notices).toBeLessThan(at(contactsPage, '<section class="card contacts-main">'));
	});

	it('holds every page-level result, each boxed and with its role', () => {
		const a = area();
		expect(a).toContain('<p class="notice ok" role="status">{form.groupMessage}</p>');
		expect(a).toContain('<p class="notice ok" role="status">{form.viewMessage}</p>');
		expect(a).toContain('<p class="notice warn" role="status">{note}</p>');
		expect(a).toMatch(/<p class="notice err" role="alert">\{form\.groupError\}[^\n]*Open the Groups page<\/a>/);
		for (const key of ['form?.success', 'form?.groupCreated', 'form?.manualSuccess']) expect(a).toContain(key);
		// Each of those results appears once, here.
		for (const key of ['{#if form?.groupMessage}', '{#if form?.viewMessage}', '{#each data.viewNotes', '{#if form?.manualSuccess}'])
			expect(contactsPage.split(key).length - 1, key).toBe(1);
	});

	it('has no unboxed banner or third style left', () => {
		expect(contactsPage).not.toMatch(/class="(ok|err|notice warn) banner"/);
		expect(contactsPage).not.toMatch(/class="(ok|err) flash"/);
		expect(contactsPage).not.toMatch(/^\s*\.(banner|flash) \{/m);
	});

	it('keeps bulk-bar and filter results in the table card, boxed', () => {
		const card = contactsPage.slice(at(contactsPage, '<section class="card contacts-main">'));
		expect(card).toContain('<p class="notice err" role="alert">{data.filterError}</p>');
		expect(card).toContain('<p class="notice err" role="alert">{form.bulkError}</p>');
		expect(card).toContain('<p class="notice ok" role="status">{form.bulkSuccess}');
	});

	it('reveals a new result without moving focus', () => {
		expect(contactsPage).toContain('bind:this={noticeArea}');
		expect(contactsPage).toContain('revealNotice(noticeArea)');
		expect(contactsPage).toMatch(/\.page-notices \{[^}]*scroll-margin-top/);
	});
});

describe('groups drawer on a phone', () => {
	// The rail's group and saved-view results show in the page notice area, which the full-height
	// drawer covers below 1024px: the drawer closes so the result is seen. Each action keeps its
	// own focus step first (#825 / #835), then closeForNotice() runs (a no-op on wide screens).
	const closer = () => groupsRail.slice(at(groupsRail, 'function closeForNotice()'), at(groupsRail, '// Row menu: one open at a time.'));

	it('closes only on narrow screens, through the notice callback', () => {
		const fn = closer();
		expect(fn).toContain('if (!narrow || !drawerOpen) return;');
		expect(fn).toContain('drawerOpen = false;');
		expect(fn).toContain('if (onNoticeDrawerClosed) onNoticeDrawerClosed();');
	});

	it('rename success closes it; a rename error stays inline in the drawer', () => {
		const rename = groupsRail.slice(at(groupsRail, 'action="?/renameGroup"'), at(groupsRail, '<input type="hidden" name="id" value={g.id} />'));
		const ok = rename.slice(at(rename, "result.type === 'success'"), at(rename, "result.type === 'failure'"));
		expect(ok).toMatch(/await update\(\{ navigate: false \}\);\s*await tick\(\);\s*root\?\.querySelector<HTMLButtonElement>\(`#rail-more-\$\{g\.id\}`\)\?\.focus\(\);\s*closeForNotice\(\);/);
		const bad = rename.slice(at(rename, "result.type === 'failure'"));
		expect(bad.slice(0, bad.indexOf('} else {'))).not.toContain('closeForNotice');
		expect(groupsRail).toContain('{#if renameError}<p class="rail-err" role="alert">{renameError}</p>{/if}');
	});

	it('archive / delete (success or failure) close it after the page updates', () => {
		const confirmForm = groupsRail.slice(at(groupsRail, "'?/archiveGroup' : '?/deleteGroup'"), at(groupsRail, '<input type="hidden" name="id" value={confirm.group.id} />'));
		expect(confirmForm).toMatch(
			/await update\(\{ navigate: false \}\);\s*await tick\(\);\s*searchInput\?\.focus\(\);\s*if \(result\.type === 'success' \|\| result\.type === 'failure'\) closeForNotice\(\);/
		);
	});

	it('saved-view save / update / rename / share close it on success; viewError stays inline', () => {
		const fn = groupsRail.slice(at(groupsRail, 'function viewEnhance('), at(groupsRail, 'const focusViewLink'));
		const fail = fn.slice(at(fn, "result.type === 'failure'"), at(fn, 'const id ='));
		expect(fail).toContain('viewError = ');
		expect(fail).toContain('return;');
		expect(fail).not.toContain('closeForNotice');
		expect(fn).toMatch(
			/await update\(\{ navigate: false, reset: false \}\);\s*await tick\(\);[\s\S]*?if \(sel\) root\?\.querySelector<HTMLElement>\(sel\)\?\.focus\(\);\s*if \(result\.type === 'success'\) closeForNotice\(\);/
		);
		for (const action of ['saveContactView', 'updateContactView', 'renameContactView', 'shareContactView']) {
			const form = groupsRail.slice(at(groupsRail, `action="?/${action}"`));
			expect(form.slice(0, form.indexOf('>')), action).toContain('use:enhance={viewEnhance(');
		}
		expect(groupsRail).toContain('{#if viewError}<p class="rail-err" role="alert">{viewError}</p>{/if}');
	});

	it('saved-view delete closes it on success; a failure shows viewError in the drawer', () => {
		const del = groupsRail.slice(at(groupsRail, 'action="?/deleteContactView"'), at(groupsRail, '<input type="hidden" name="id" value={viewDelete.id} />'));
		expect(del).toMatch(/if \(result\.type === 'failure'\) viewError = /);
		expect(del).toMatch(/await update\(\{ navigate: false \}\);\s*await tick\(\);\s*searchInput\?\.focus\(\);\s*if \(result\.type === 'success'\) closeForNotice\(\);/);
	});

	it('the page: a hand close focuses Groups as before; a notice close focuses it without scrolling, then reveals', () => {
		expect(contactsPage).toContain('onDrawerClosed={() => groupsButton?.focus()}');
		const handler = contactsPage.slice(at(contactsPage, 'onNoticeDrawerClosed={() => {'), at(contactsPage, 'views={data.views}'));
		const notice = handler.slice(at(handler, 'groupsButton?.focus({ preventScroll: true });'));
		expect(notice).toContain('revealNotice(noticeArea);');
		expect(notice).not.toMatch(/noticeArea\??\.focus/);
	});
});

describe('groups and list pages', () => {
	it('groups: results are boxed notices above the first card', () => {
		const notices = at(groupsPage, '<div class="page-notices"');
		expect(at(groupsPage, '<h1>')).toBeLessThan(notices);
		expect(notices).toBeLessThan(at(groupsPage, '<section class="card">'));
		expect(groupsPage).toContain('<p class="notice ok" role="status">{form.bulkMessage}</p>');
		expect(groupsPage).toContain('<p class="notice err" role="alert">{form.bulkError}</p>');
		expect(groupsPage).not.toContain('bulk-flash');
	});

	it('list: archive / rename results are above the first card; the page text colours do not tint notices', () => {
		const firstCard = at(listPage, '<section class="card');
		expect(at(listPage, '{#if form?.archiveOk}')).toBeLessThan(firstCard);
		expect(at(listPage, '{#if form?.renameOk}')).toBeLessThan(firstCard);
		expect(listPage).toMatch(/\.notice\.ok, \.notice\.err \{ color: var\(--text\);/);
		expect(listPage).toContain('<p class="notice ok" role="status">Now a hand-picked segment');
		expect(listPage).not.toMatch(/class="(ok|err) flash"/);
	});
});

describe('page-notice helpers', () => {
	it('noticeOffScreen: above the header or below the viewport', () => {
		expect(noticeOffScreen(-40, 800, 0)).toBe(true);
		expect(noticeOffScreen(30, 800, 64)).toBe(true);
		expect(noticeOffScreen(100, 800, 64)).toBe(false);
		expect(noticeOffScreen(800, 800, 64)).toBe(true);
	});

	it('hasNoticeResult: only for the listed keys with a value', () => {
		expect(hasNoticeResult(null, ['groupMessage'])).toBe(false);
		expect(hasNoticeResult({ bulkSuccess: 'Added 3' }, ['groupMessage'])).toBe(false);
		expect(hasNoticeResult({ groupMessage: 'Archived “X”.' }, ['groupMessage'])).toBe(true);
		expect(hasNoticeResult({ groupError: '' }, ['groupError'])).toBe(false);
	});
});
