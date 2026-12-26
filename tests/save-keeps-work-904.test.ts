import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { isRedirect } from '@sveltejs/kit';

// #904: a save that gets no answer keeps the page; a repeated Save draft updates the same draft.
vi.mock('../src/lib/server/send', () => ({ sendCampaignEmail: vi.fn() }));
vi.mock('../src/lib/server/postmark', () => ({ sendBatch: vi.fn(), suppress: vi.fn() }));

import { actions as compose } from '../src/routes/compose/+page.server';
import { newDraftKey, notSavedMessage, samePage, staysOnPage, unsavedChanges } from '../src/lib/unsaved-changes';
import { createKeyedDraft, DRAFT_KEY_PREFIX, draftKeyFromForm } from '../src/lib/server/draft-key';
import composePage from '../src/routes/compose/+page.svelte?raw';
import templatePage from '../src/routes/templates/[id]/+page.svelte?raw';
import pagesPage from '../src/routes/pages/[id]/+page.svelte?raw';

const db = (env as any).DB as D1Database;
const platformEnv = { ...(env as any), POSTMARK_TOKEN: 'test', POSTMARK_STREAM: 'broadcast', SESSION_SECRET: 'secret', PUBLIC_BASE_URL: 'https://app.test' };

type Who = { id: number; role: 'admin' | 'member' };
const ADMIN: Who = { id: 1, role: 'admin' };

function saveEvent(fields: Record<string, string | string[]>, user: Who = ADMIN) {
	const fd = new FormData();
	for (const [k, v] of Object.entries(fields)) for (const one of [v].flat()) fd.append(k, one);
	if (fd.has('draft_id')) fd.append('loaded_from', String(fd.get('draft_id'))); // #907: as the page posts it
	const url = new URL('https://app.test/compose?/saveDraft');
	return { platform: { env: platformEnv }, params: {}, locals: { user }, url, request: new Request(url, { method: 'POST', body: fd }) } as any;
}

async function save(fields: Record<string, string | string[]>, user?: Who): Promise<{ redirect?: string; result?: any }> {
	try {
		return { result: await compose.saveDraft!(saveEvent(fields, user)) };
	} catch (err) {
		if (!isRedirect(err)) throw err;
		return { redirect: err.location };
	}
}

const draftIdOf = (r: { redirect?: string }) => Number(new URL(r.redirect!, 'https://app.test').searchParams.get('draft'));
const stateKey = (key: string, user: Who = ADMIN) => `${DRAFT_KEY_PREFIX}${user.id}:${key}`;
const keyRows = async () => (await db.prepare(`SELECT key, value FROM app_state WHERE substr(key, 1, 18) = 'compose_draft_key:' ORDER BY key`).all<{ key: string; value: string }>()).results;
const drafts = async () => (await db.prepare("SELECT id, subject FROM campaigns WHERE status = 'draft' ORDER BY id").all<{ id: number; subject: string }>()).results;

describe('what stays on the page', () => {
	it('a save that got no usable answer stays; every other result is applied', () => {
		expect(staysOnPage('save', { type: 'error' })).toBe(true);
		for (const type of ['success', 'failure', 'redirect']) expect(staysOnPage('save', { type })).toBe(false);
	});

	it('a refusal is an answer: it shows as before; "try later" is not', () => {
		for (const status of [400, 401, 403, 404, 413]) expect(staysOnPage('save', { type: 'error', status }), String(status)).toBe(false);
		// A plain 403 (not from the action): SvelteKit puts the status on the error itself.
		expect(staysOnPage('save', { type: 'error', error: { status: 403 } })).toBe(false);
		for (const status of [408, 429, 500, 502, 503, 522]) expect(staysOnPage('save', { type: 'error', status }), String(status)).toBe(true);
		expect(staysOnPage('save', { type: 'error', error: { status: 500 } })).toBe(true); // no network
	});

	it('Send, Schedule and Send test never stay: the first one may have gone out', () => {
		for (const type of ['error', 'success', 'failure', 'redirect']) expect(staysOnPage('send', { type })).toBe(false);
	});

	it('says plainly that nothing was saved and which button to press', () => {
		expect(notSavedMessage('Save draft')).toBe(
			'Not saved: the server could not be reached or did not answer. Your work is still on this page. Press Save draft again.'
		);
		expect(notSavedMessage('Save')).toMatch(/Press Save again\.$/);
	});

	it('a lost save leaves the work counted as unsaved, so leaving still asks', async () => {
		let subject = 'Hello';
		const changes = unsavedChanges(() => ({ subject }));
		subject = 'Hello again';
		const posted = changes.posting();
		await posted({ type: 'error' }, async () => {});
		expect(changes.dirty()).toBe(true);
	});

	it('Compose: only the Save draft button is a save; everything else goes on to SvelteKit as before', () => {
		const handler = composePage.slice(composePage.indexOf('use:enhance={({ action'), composePage.indexOf('<input type="hidden" name="direct"'));
		const [saveBranch, rest] = [handler.slice(0, handler.indexOf("'?/test'")), handler.slice(handler.indexOf("'?/test'"))];
		// The action of the button that was pressed decides; without one the form's own action (send) counts.
		expect(saveBranch).toContain("if (action.search === '?/saveDraft') {");
		expect(saveBranch).toContain("staysOnPage('save', result)");
		expect(composePage).toContain("action={mode === 'direct' ? '?/direct' : '?/send'}");
		expect(composePage.match(/formaction="[^"]*"/g)).toEqual(['formaction="?/test"', 'formaction="?/saveDraft"']);
		// Send, Schedule, Direct and Send test: no key, no staying, one update() each and nothing posted again.
		expect(rest).not.toMatch(/staysOnPage|draftKey|draft_key|draftNotSaved|requestSubmit|fetch\(/);
		expect(rest.match(/update\(\{ reset: false, navigate: false \}\)/g)).toHaveLength(2);
	});

	it('Compose says it next to the button, templates and pages at the top and in the bar; "Saved." never shows with it', () => {
		expect(composePage.indexOf("notSavedMessage('Save draft')")).toBeGreaterThan(composePage.indexOf('formaction="?/saveDraft"'));
		expect(composePage).toContain('{#if draftSaved && !form && !draftNotSaved}');
		for (const src of [templatePage, pagesPage]) {
			expect(src).toContain('use:enhance={saveKeepingWork}');
			expect(src).toContain("notSavedMessage('Save')");
			expect(src).toContain("status={notSaved ? (saving ? '' : 'Not saved.') : form?.saved ? 'Saved.' : ''}");
			expect(src).toContain('{#if form?.saved && !notSaved}');
		}
	});

	it('the key belongs to the page address: a #link keeps it, New campaign or a saved draft does not', () => {
		const at = (path: string) => ({ url: new URL(path, 'https://app.test') });
		expect(samePage(at('/compose'), at('/compose#psc-title'))).toBe(true);
		expect(samePage(at('/compose'), at('/compose?draft=7&saved=1'))).toBe(false);
		expect(samePage(at('/compose?draft=7&saved=1'), at('/compose'))).toBe(false);
		expect(samePage(null, at('/compose'))).toBe(false);
		const [a, b] = [newDraftKey(), newDraftKey()];
		expect(a).toMatch(/^[0-9a-f]{32}$/);
		expect(a).not.toBe(b);
	});
});

describe('Save draft after an unknown outcome', () => {
	beforeEach(async () => {
		await db.batch([
			db.prepare('DELETE FROM recipients'),
			db.prepare('DELETE FROM campaign_audiences'),
			db.prepare('DELETE FROM campaigns'),
			db.prepare('DELETE FROM lists'),
			db.prepare(`DELETE FROM app_state WHERE key LIKE 'compose_draft_key%'`)
		]);
	});

	const group = async (name: string) => (await db.prepare("INSERT INTO lists (name, kind) VALUES (?, 'list') RETURNING id").bind(name).first<{ id: number }>())!.id;
	const audienceOf = async (id: number) =>
		(await db.prepare('SELECT list_id, mode FROM campaign_audiences WHERE campaign_id = ? ORDER BY mode, position').bind(id).all<{ list_id: number; mode: string }>()).results.map((r) => `${r.mode}:${r.list_id}`);

	it('reads only a plain key, and ties it to the person', () => {
		const fd = new FormData();
		const good = 'key-904-Plain-0001';
		fd.set('draft_key', good);
		expect(draftKeyFromForm(fd, 7)).toBe(`${DRAFT_KEY_PREFIX}7:${good}`);
		expect(draftKeyFromForm(fd, 8)).not.toBe(draftKeyFromForm(fd, 7));
		for (const bad of ['', 'short', 'has space here', "quote'key-123", 'x'.repeat(65), 'x'.repeat(200_000), '%%%%%%%%%', '7:abcdefgh']) {
			fd.set('draft_key', bad);
			expect(draftKeyFromForm(fd, 7)).toBeNull();
		}
		fd.set('draft_key', new Blob(['a']) as any);
		expect(draftKeyFromForm(fd, 7)).toBeNull();
	});

	it('a bad key is ignored: the draft is saved and no key is stored', async () => {
		await save({ subject: 'Kept', draft_key: 'x'.repeat(5000) });
		expect((await drafts()).map((d) => d.subject)).toEqual(['Kept']);
		expect(await keyRows()).toEqual([]);
	});

	it('the same key updates the draft the first save made, never a second copy', async () => {
		const first = await save({ subject: 'First try', draft_key: 'key-904-one' });
		expect(first.redirect).toMatch(/draft=\d+/);
		// The answer was lost: the page still has no draft id and posts the same key again.
		const second = await save({ subject: 'Second try', draft_key: 'key-904-one' });
		expect(second.redirect).toBe(first.redirect);
		const rows = await drafts();
		expect(rows).toHaveLength(1);
		expect(rows[0].subject).toBe('Second try');
		expect(await keyRows()).toEqual([{ key: stateKey('key-904-one'), value: String(rows[0].id) }]);
	});

	it('the first save stores everything with the draft; the second replaces the audience too', async () => {
		const [a, b, c] = [await group('A'), await group('B'), await group('C')];
		const id = draftIdOf(await save({ subject: 'One', draft_key: 'key-904-aud', include_id: [String(a), String(b)], exclude_id: String(c), topic_id: '0', archive_after_send: '1' }));
		expect(await audienceOf(id)).toEqual([`exclude:${c}`, `include:${a}`, `include:${b}`]);
		expect(await db.prepare('SELECT list_id, topic_list_id, archive_after_send, status, recipient_count FROM campaigns WHERE id = ?').bind(id).first()).toEqual({
			list_id: a, topic_list_id: 0, archive_after_send: 1, status: 'draft', recipient_count: 0
		});
		await save({ subject: 'Two', draft_key: 'key-904-aud', include_id: String(b), exclude_id: [String(a), String(c)] });
		expect(await audienceOf(id)).toEqual([`exclude:${a}`, `exclude:${c}`, `include:${b}`]);
		expect((await db.prepare('SELECT list_id FROM campaigns WHERE id = ?').bind(id).first<{ list_id: number }>())!.list_id).toBe(b);
	});

	it('two saves at once with one key make one draft, whole', async () => {
		const [a, b] = [await group('A'), await group('B')];
		for (let round = 0; round < 5; round++) {
			const key = `key-904-race-${round}`;
			const got = await Promise.all([
				save({ subject: 'Slow', draft_key: key, include_id: String(a) }),
				save({ subject: 'Fast', draft_key: key, include_id: String(b), exclude_id: String(a) })
			]);
			expect(got[0]!.redirect).toBe(got[1]!.redirect);
			const id = draftIdOf(got[0]!);
			const row = (await drafts()).find((d) => d.id === id)!;
			// Content and audience come from the same save.
			expect(await audienceOf(id)).toEqual(row.subject === 'Slow' ? [`include:${a}`] : [`exclude:${a}`, `include:${b}`]);
		}
		expect(await drafts()).toHaveLength(5);
	});

	it('a save that finds the key taken writes nothing of its own; a failed one leaves no draft and no key', async () => {
		const id = draftIdOf(await save({ subject: 'First', draft_key: 'key-904-taken' }));
		const insert = () => db.prepare("INSERT INTO campaigns (subject, body_md, body_html, from_email, status) VALUES ('Second', '', '', 'a@app.test', 'draft') RETURNING id");
		expect(await createKeyedDraft(db, stateKey('key-904-taken'), insert(), [])).toEqual({ id, created: false });
		await expect(createKeyedDraft(db, stateKey('key-904-broken'), insert(), [db.prepare("SELECT json('not json')")])).rejects.toThrow();
		expect((await drafts()).map((d) => d.subject)).toEqual(['First']);
		expect((await keyRows()).map((k) => k.key)).toEqual([stateKey('key-904-taken')]);
	});

	it('someone else’s key finds nothing: they get their own draft', async () => {
		await save({ subject: 'Mine', draft_key: 'key-904-user' });
		const other = await save({ subject: 'Theirs', draft_key: 'key-904-user' }, { id: 2, role: 'member' });
		expect(other.redirect).toBeTruthy();
		expect((await drafts()).map((d) => d.subject)).toEqual(['Mine', 'Theirs']);
	});

	it('an open draft wins over the key', async () => {
		const open = draftIdOf(await save({ subject: 'Open' }));
		const keyed = draftIdOf(await save({ subject: 'Keyed', draft_key: 'key-904-open' }));
		await save({ subject: 'Open 2', draft_id: String(open), draft_key: 'key-904-open' });
		expect(await drafts()).toEqual([{ id: open, subject: 'Open 2' }, { id: keyed, subject: 'Keyed' }]);
	});

	it('a held draft: a member’s repeated save can’t change who it goes to', async () => {
		const member: Who = { id: 3, role: 'member' };
		const [a, b] = [await group('A'), await group('B')];
		const id = draftIdOf(await save({ subject: 'Held', draft_key: 'key-904-held', include_id: String(a) }, member));
		await db.prepare("UPDATE campaigns SET held_at = '2026-12-01 00:00:00' WHERE id = ?").bind(id).run();
		const r = await save({ subject: 'Held', draft_key: 'key-904-held', include_id: String(b) }, member);
		expect(r.result?.status).toBe(403);
		expect(await audienceOf(id)).toEqual([`include:${a}`]);
	});

	it('another key, or none, makes its own draft', async () => {
		await save({ subject: 'A', draft_key: 'key-904-aaa' });
		await save({ subject: 'B', draft_key: 'key-904-bbb' });
		await save({ subject: 'C' });
		expect((await drafts()).map((d) => d.subject)).toEqual(['A', 'B', 'C']);
	});

	it('a key whose draft was scheduled, is sending, was sent or was deleted: refused, nothing changed, no copy', async () => {
		const a = await group('A');
		for (const status of ['scheduled', 'sending', 'sent', 'failed', 'canceled']) {
			const key = `key-904-${status}`;
			const id = draftIdOf(await save({ subject: 'Gone out', draft_key: key, include_id: String(a) }));
			await db.prepare('UPDATE campaigns SET status = ? WHERE id = ?').bind(status, id).run();
			const before = await db.prepare('SELECT * FROM campaigns WHERE id = ?').bind(id).first();
			const count = (await db.prepare('SELECT COUNT(*) AS n FROM campaigns').first<{ n: number }>())!.n;
			const r = await save({ subject: 'Changed', draft_key: key });
			expect(r.result?.status, status).toBe(400);
			expect(r.result.data.error).toBe('This draft was already sent or scheduled.');
			// The page now names that campaign, so Send from it is refused as well instead of sending a copy.
			expect(r.result.data.values).toMatchObject({ draft_id: id, subject: 'Changed' });
			expect(await db.prepare('SELECT * FROM campaigns WHERE id = ?').bind(id).first()).toEqual(before);
			expect(await audienceOf(id)).toEqual([`include:${a}`]);
			expect((await db.prepare('SELECT COUNT(*) AS n FROM campaigns').first<{ n: number }>())!.n).toBe(count);
		}
		const gone = draftIdOf(await save({ subject: 'Deleted', draft_key: 'key-904-deleted' }));
		await db.prepare('DELETE FROM campaigns WHERE id = ?').bind(gone).run();
		const r = await save({ subject: 'Deleted', draft_key: 'key-904-deleted' });
		expect(r.result?.status).toBe(400);
		expect(r.result.data.error).toMatch(/^This draft was deleted/);
		expect(await drafts()).toEqual([]);
	});

	it('a refused save remembers nothing', async () => {
		const r = await save({ subject: '', draft_key: 'key-904-empty' });
		expect(r.result?.status).toBe(400);
		expect(await keyRows()).toEqual([]);
	});

	it('keys older than two days are dropped when a new draft is saved, and nothing else is', async () => {
		const put = (key: string, days: number) => db.prepare(`INSERT INTO app_state (key, value, updated_at) VALUES (?, '1', datetime('now', ?))`).bind(key, `-${days} days`).run();
		await put(stateKey('key-904-old'), 3);
		await put(stateKey('key-904-yesterday'), 1);
		await put('compose_draft_keyring', 30);
		await put('composeXdraft_key:x', 30);
		await save({ subject: 'Fresh', draft_key: 'key-904-new' });
		expect((await keyRows()).map((k) => k.key)).toEqual([stateKey('key-904-new'), stateKey('key-904-yesterday')]);
		const others = await db.prepare("SELECT COUNT(*) AS n FROM app_state WHERE key IN ('compose_draft_keyring', 'composeXdraft_key:x')").first<{ n: number }>();
		expect(others!.n).toBe(2);
		await db.prepare("DELETE FROM app_state WHERE key IN ('compose_draft_keyring', 'composeXdraft_key:x')").run();
	});
});
