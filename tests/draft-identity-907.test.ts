import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { isRedirect } from '@sveltejs/kit';

// #907: one draft's content is never saved, scheduled or sent as another's. No provider is called.
const spies = vi.hoisted(() => ({ sendCampaignEmail: vi.fn(), sendBatch: vi.fn(), sendTestEmail: vi.fn() }));
// The test pool doesn't compile runes: a module's `$state` is a plain variable here.
vi.hoisted(() => ((globalThis as any).$state = Object.assign((v: unknown) => v, { raw: (v: unknown) => v })));
vi.mock('../src/lib/server/send', () => ({ sendCampaignEmail: spies.sendCampaignEmail, withUnconfirmed: (s: string) => s }));
vi.mock('../src/lib/server/postmark', () => ({ sendBatch: spies.sendBatch, suppress: vi.fn() }));
vi.mock('../src/lib/server/test-send', () => ({ sendTestEmail: spies.sendTestEmail }));

import { actions as compose, load as composeLoad } from '../src/routes/compose/+page.server';
import { GET as reopen } from '../src/routes/compose/reopen/+server';
import { actions as template } from '../src/routes/templates/[id]/+page.server';
import { actions as hostedPage } from '../src/routes/pages/[id]/+page.server';
import { abandonedAt, arrivedAt, draftInUrl, keepFor, NOTHING_KEPT, ownDraft, recordId, recordKey, type Kept } from '../src/lib/open-record';
import { dismissLostSend, leftSendNotice, leftTriggerNotice, lostSends, reportLeft } from '../src/lib/lost-send.svelte';
import { templateNameChecks, TEMPLATE_NAME_ID } from '../src/lib/presend-checks';
import { applyPolicy, DEFAULT_POLICY, heldSummary, overrideReasons, scheduleOverrideText } from '../src/lib/presend-policy';
import { preflightScheduled, recheckHeld } from '../src/lib/server/preflight';
import { runPresendChecks } from '../src/lib/server/presend-checks';
import { BODY_WITHOUT_PLACEHOLDER_SQL, isTemplatePlaceholder } from '../src/lib/server/template-placeholder';
import openRecord from '../src/lib/open-record.svelte.ts?raw';
import formPage from '../src/routes/forms/[id]/+page.svelte?raw';
import automationPage from '../src/routes/automations/[id]/+page.svelte?raw';
import { unsavedChanges } from '../src/lib/unsaved-changes';
import { DRAFT_KEY_PREFIX, draftTryFromForm, OLDER_SAVE_MESSAGE } from '../src/lib/server/draft-key';
import { HELD_STALE_MESSAGE } from '../src/lib/server/loaded-from';
import { duplicateAsDraft, reopenAsDraft, updateDraft } from '../src/lib/server/campaign-drafts';
import { prepareBroadcast, storeScheduled } from '../src/lib/server/campaign-schedule';
import { claimScheduledCampaign } from '../src/lib/server/scheduled';
import { holdScheduledForList, releaseHeldCampaign } from '../src/lib/server/deliverability-alerts';
import { savePresendPolicy } from '../src/lib/server/presend-policy';
import scheduleApi from '../src/lib/server/campaign-schedule-api.ts?raw';
import { templateUses } from '../src/lib/server/template-uses';
import { templateDeleteQuestion } from '../src/lib/delete-question';
import { parseReportSpec } from '../src/lib/report-spec';
import { isWholeDayRange } from '../src/lib/report-local-days';
import { withLocalDays } from '../src/lib/server/reports/local-days';
import { builtInByKey, builtInSpec, resolveParams } from '../src/lib/server/reports/builtins';
import { metricCatalog } from '../src/lib/server/reports/access';
import { setSettings } from '../src/lib/server/settings';
import composePage from '../src/routes/compose/+page.svelte?raw';
import templatePage from '../src/routes/templates/[id]/+page.svelte?raw';
import pagesPage from '../src/routes/pages/[id]/+page.svelte?raw';
import layout from '../src/routes/+layout.svelte?raw';

const db = (env as any).DB as D1Database;
const platformEnv = { ...(env as any), POSTMARK_TOKEN: 'test', POSTMARK_STREAM: 'broadcast', SESSION_SECRET: 'secret', PUBLIC_BASE_URL: 'https://app.test' };
type Fields = Record<string, string | string[]>;

function event(path: string, action: string, fields: Fields, params: Record<string, string> = {}, role: 'admin' | 'member' = 'admin') {
	const fd = new FormData();
	for (const [k, v] of Object.entries(fields)) for (const one of [v].flat()) fd.append(k, one);
	const url = new URL(`https://app.test${path}?/${action}`);
	return { platform: { env: platformEnv }, params, locals: { user: { id: 1, role } }, url, request: new Request(url, { method: 'POST', body: fd }) } as any;
}
async function run(fn: any, e: any): Promise<{ redirect?: string; result?: any }> {
	try {
		return { result: await fn(e) };
	} catch (err) {
		if (!isRedirect(err)) throw err;
		return { redirect: err.location };
	}
}
const act = (name: 'saveDraft' | 'send' | 'test' | 'direct', fields: Fields, role?: 'admin' | 'member') => run(compose[name], event('/compose', name, fields, {}, role));
const row = (id: number) => db.prepare('SELECT * FROM campaigns WHERE id = ?').bind(id).first<any>();
const all = async (table: string) => (await db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all()).results;
const snapshot = async () => JSON.stringify([await all('campaigns'), await all('campaign_audiences'), await all('app_state')]);
const audience = async (id: number) => (await db.prepare('SELECT mode, list_id FROM campaign_audiences WHERE campaign_id = ? ORDER BY mode, position').bind(id).all<any>()).results.map((r) => `${r.mode}:${r.list_id}`);
const draftOf = (r: { redirect?: string }) => Number(new URL(r.redirect!, 'https://app.test').searchParams.get('draft'));
const later = () => new Date(Date.now() + 2 * 86_400_000).toISOString();

let listA: number, listB: number, A: number, B: number;
const insertList = async (name: string, email: string) => {
	const id = (await db.prepare("INSERT INTO lists (name, kind) VALUES (?, 'list') RETURNING id").bind(name).first<{ id: number }>())!.id;
	const c = (await db.prepare('INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id').bind(email).first<{ id: number }>())!.id;
	await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(id, c).run();
	return id;
};
const insertDraft = async (subject: string, list: number, more: { body?: string; status?: string; template?: number } = {}) => {
	const id = (await db
		.prepare(`INSERT INTO campaigns (subject, body_md, body_html, from_email, status, list_id, template_id) VALUES (?, ?, '<p>x</p>', 'news@app.test', ?, ?, ?) RETURNING id`)
		.bind(subject, more.body ?? `Body of ${subject}`, more.status ?? 'draft', list, more.template ?? null)
		.first<{ id: number }>())!.id;
	await db.prepare("INSERT INTO campaign_audiences (campaign_id, list_id, mode, position) VALUES (?, ?, 'include', 0)").bind(id, list).run();
	return id;
};
/** What a page showing draft A posts. */
const contentOfA = (extra: Fields = {}): Fields => ({ subject: 'A text', from: 'news@app.test', body_md: 'Body of A', include_id: String(listA), ...extra });

beforeEach(async () => {
	vi.clearAllMocks();
	spies.sendCampaignEmail.mockImplementation(async (_db: unknown, o: any) => (o.onProviderCall?.(), { accepted: 1, failed: 0, unknown: 0, firstError: null }));
	spies.sendTestEmail.mockResolvedValue({ ok: true });
	await db.batch(
		['recipients', 'campaign_audiences', 'campaigns', 'list_members', 'lists', 'contacts', 'templates', 'pages'].map((t) => db.prepare(`DELETE FROM ${t}`)).concat(db.prepare("DELETE FROM app_state WHERE key LIKE 'compose_draft_key%' OR key IN ('timezone', 'archive_template_id')"))
	);
	[listA, listB] = [await insertList('List A', 'ann@one.test'), await insertList('List B', 'bob@two.test')];
	[A, B] = [await insertDraft('A', listA), await insertDraft('B', listB)];
});

describe('which record the address names', () => {
	const id = (path: string, params = {}) => recordId(new URL(path, 'https://app.test'), params);

	it('another draft, another prefill or a new email is another record; the saved notice is not', () => {
		expect(id('/compose?draft=1')).not.toBe(id('/compose?draft=2'));
		expect(id('/compose?draft=1')).not.toBe(id('/compose'));
		expect(id('/compose?draft=1&saved=1')).toBe(id('/compose?draft=1'));
		expect(id('/compose?draft=1&saved=1&separate=9')).toBe(id('/compose?draft=1'));
		expect(id('/compose?draft=1#psc-title')).toBe(id('/compose?draft=1'));
		expect(id('/compose?/send')).toBe(id('/compose'));
		for (const q of ['include_id=3', 'direct=1&to=a@one.test', 'template=4', 'list=5', 'reengage=1', 'opening=Hi']) expect(id(`/compose?${q}`), q).not.toBe(id('/compose'));
		expect(id('/compose?include_id=3')).not.toBe(id('/compose?include_id=4'));
		expect(id('/compose?a=1&b=2')).toBe(id('/compose?b=2&a=1'));
		expect(id('/compose?draft=x')).toBe(recordId(new URL('https://app.test/compose?draft=x')));
	});

	it('elsewhere the route parameters: a tab or filter on the same record keeps the page', () => {
		expect(id('/templates/1', { id: '1' })).not.toBe(id('/templates/2', { id: '2' }));
		expect(id('/forms/1?tab=look', { id: '1' })).toBe(id('/forms/1?tab=questions', { id: '1' }));
		expect(id('/settings/general')).toBe(id('/settings/scoring'));
		expect(draftInUrl(new URL('https://app.test/campaigns?draft=4'))).toBe(0);
		expect(draftInUrl(new URL('https://app.test/compose?draft=-4'))).toBe(0);
	});

	it('the redirect after a first save keeps the page; Back to the new email, or another draft, does not', () => {
		const [fresh, seven, eight] = [id('/compose'), id('/compose?draft=7&saved=1'), id('/compose?draft=8')];
		let kept: Kept = NOTHING_KEPT;
		const opened = recordKey(kept, fresh);
		kept = keepFor(kept, fresh, seven);
		expect(recordKey(kept, fresh)).toBe(opened); // the save is still on its way
		expect(recordKey(kept, seven)).toBe(opened);
		kept = arrivedAt(kept, seven);
		expect(recordKey(kept, seven)).toBe(opened);
		expect(recordKey(kept, fresh)).not.toBe(opened); // Back: an empty email
		expect(recordKey(kept, eight)).not.toBe(opened);
		kept = arrivedAt(kept, eight);
		expect(recordKey(kept, seven)).not.toBe(opened); // back to 7 later: loaded again
	});

	it('a redirect that never lands keeps nothing for later', () => {
		const [fresh, seven, eight] = [id('/compose'), id('/compose?draft=7'), id('/compose?draft=8')];
		const opened = recordKey(NOTHING_KEPT, fresh);
		let kept = keepFor(NOTHING_KEPT, fresh, seven);
		kept = arrivedAt(kept, eight);
		expect(recordKey(kept, seven)).not.toBe(opened);
		expect(keepFor(NOTHING_KEPT, seven, seven)).toBe(NOTHING_KEPT); // saving an open draft again
	});

	it('the root layout mounts every page under that key, and tells it about each navigation', () => {
		expect(layout.match(/@render children\(\)/g)).toHaveLength(2);
		expect(layout.match(/\{#key openRecordKey\(\)\}\{@render children\(\)\}\{\/key\}/g)).toHaveLength(2);
		expect(layout).toMatch(/afterNavigate\(\(nav\) => \{\s*recordArrived\(nav\);/);
	});

	it('the leave guard asks before a change of draft would drop typing, and never after a save', async () => {
		let subject = 'A';
		const g = unsavedChanges(() => ({ subject }));
		const nav = () => ({ type: 'link', cancel: vi.fn() });
		const ask = vi.fn(() => false);
		const clean = nav();
		g.check(clean, ask);
		expect(ask).not.toHaveBeenCalled();
		subject = 'A typed';
		const dirty = nav();
		g.check(dirty, ask);
		expect(dirty.cancel).toHaveBeenCalled();
		const redirectNav = nav();
		await g.posting()({ type: 'redirect', location: '/compose?draft=1&saved=1' }, async () => g.check(redirectNav, ask));
		expect(redirectNav.cancel).not.toHaveBeenCalled();
	});

	it('Compose posts both the draft of the address and the one its content is from; an answer that comes after it moved on is dropped', () => {
		expect(composePage).toContain('name="draft_id" value={draftId}');
		expect(composePage).toContain(`name="loaded_from" value={mine ?? 'new'}`);
		expect(composePage).toContain('const draftId = $derived(data.draft?.id ?? (mixed ? mixed.target || null : mine));');
		expect(composePage).toContain('onDestroy(() => (gone = true));');
		expect(composePage).toContain("formData.set('draft_try', String(++tries));");
		for (const src of [templatePage, pagesPage]) {
			expect(src).toContain('name="loaded_from" value={loadedFrom}');
			expect(src).toContain('if (gone) return;');
		}
	});
});

describe('the server refuses content loaded from another draft', () => {
	const cases: [string, 'saveDraft' | 'send' | 'test' | 'direct', Fields][] = [
		['Save draft', 'saveDraft', {}],
		['Send', 'send', {}],
		['Schedule', 'send', { schedule_at: later() }],
		['Send test', 'test', { test_to: 'me@app.test' }],
		['1:1 send', 'direct', { direct_to: 'ann@one.test' }]
	];

	it.each(cases)('%s: nothing is written or sent, the message names both and the work comes back', async (_n, name, extra) => {
		const before = await snapshot();
		for (const from of [String(A), 'new', '0', '-1', 'x', '']) {
			const r = await act(name, contentOfA({ draft_id: String(B), loaded_from: from, draft_key: 'key-907-mixed', draft_try: '1', send_anyway: '1', ...extra }));
			expect(r.result?.status, from).toBe(409);
			const said = r.result.data.error ?? r.result.data.testError;
			expect(said).toMatch(/^Nothing was saved, scheduled or sent: this page shows .* used as draft #\d+\. What you typed is still here\./);
			if (from === String(A)) expect(said).toContain(`shows draft #${A}, but it would have been used as draft #${B}`);
			if (name !== 'test') expect(r.result.data.values).toMatchObject({ draft_id: B, subject: 'A text' });
		}
		expect(await snapshot()).toBe(before);
		expect(spies.sendCampaignEmail).not.toHaveBeenCalled();
		expect(spies.sendTestEmail).not.toHaveBeenCalled();
	});

	it.each(cases)('%s: a draft’s content with no draft to go to is refused too', async (_n, name, extra) => {
		const before = await snapshot();
		const r = await act(name, contentOfA({ loaded_from: String(A), send_anyway: '1', ...extra }));
		expect(r.result?.status).toBe(409);
		expect(await snapshot()).toBe(before);
		expect(spies.sendCampaignEmail).not.toHaveBeenCalled();
		expect(spies.sendTestEmail).not.toHaveBeenCalled();
	});

	it('content of the draft itself goes on as before', async () => {
		const own = contentOfA({ draft_id: String(A), loaded_from: String(A), send_anyway: '1' });
		expect((await act('saveDraft', own)).redirect).toBe(`/compose?draft=${A}&saved=1`);
		expect((await act('test', { ...own, test_to: 'me@app.test' })).result).toMatchObject({ testSuccess: true });
		expect((await act('send', { ...own, schedule_at: later() })).redirect).toBe(`/campaign/${A}`);
		expect(await row(A)).toMatchObject({ status: 'scheduled', subject: 'A text' });
		expect(await row(B)).toMatchObject({ status: 'draft', subject: 'B' });
		const c = await insertDraft('C', listB);
		expect((await act('send', { ...own, draft_id: String(c), loaded_from: String(c) })).redirect).toBe(`/campaign/${c}`);
		expect(spies.sendCampaignEmail).toHaveBeenCalledTimes(1);
	});

	it('the other guards still hold with the right draft: sent already, held, and a member changing a held audience', async () => {
		const own = (id: number) => contentOfA({ draft_id: String(id), loaded_from: String(id), send_anyway: '1' });
		await db.prepare("UPDATE campaigns SET status = 'sent' WHERE id = ?").bind(A).run();
		expect((await act('saveDraft', own(A))).result?.data.error).toBe('This draft was already sent or scheduled.');
		expect((await act('send', own(A))).result?.data.error).toBe('This draft was already sent or scheduled.');
		await db.prepare("UPDATE campaigns SET held_at = '2026-12-01 00:00:00', held_reason = 'deliverability' WHERE id = ?").bind(B).run();
		expect((await act('send', own(B))).result?.data.hold).toEqual([]);
		expect((await act('saveDraft', own(B), 'member')).result?.status).toBe(403);
		expect(spies.sendCampaignEmail).not.toHaveBeenCalled();
	});
});

describe('a page that was open since before the update (no loaded_from)', () => {
	it('Save draft: its own new draft, the one in the address untouched, and the page loads again in full', async () => {
		const before = JSON.stringify([await row(B), await audience(B)]);
		const r = await act('saveDraft', contentOfA({ draft_id: String(B), draft_key: 'key-907-stale' }));
		const copy = draftOf(r);
		expect(r.redirect).toBe(`/compose/reopen?draft=${copy}&separate=${B}`);
		expect([A, B]).not.toContain(copy);
		expect(await row(copy)).toMatchObject({ subject: 'A text', body_md: 'Body of A', status: 'draft', list_id: listA });
		expect(await audience(copy)).toEqual([`include:${listA}`]);
		expect(JSON.stringify([await row(B), await audience(B)])).toBe(before);
		// The answer was lost and it is pressed again: the same copy, not another.
		expect(draftOf(await act('saveDraft', contentOfA({ subject: 'A text 2', draft_id: String(B), draft_key: 'key-907-stale' })))).toBe(copy);
		expect((await row(copy)).subject).toBe('A text 2');
		expect((await all('campaigns')).length).toBe(3);
	});

	it('Save draft without a key works the same', async () => {
		const r = await act('saveDraft', contentOfA({ draft_id: String(B) }));
		expect((await row(draftOf(r))).subject).toBe('A text');
		expect((await row(B)).subject).toBe('B');
	});

	it('a key that made this very draft proves it: saved in place', async () => {
		const id = draftOf(await act('saveDraft', contentOfA({ draft_key: 'key-907-own' })));
		const r = await act('saveDraft', contentOfA({ subject: 'Again', draft_id: String(id), draft_key: 'key-907-own' }));
		expect(r.redirect).toBe(`/compose?draft=${id}&saved=1`);
		expect((await row(id)).subject).toBe('Again');
	});

	it('no copy of a draft that is held, scheduled, sent or deleted: refused, nothing written', async () => {
		await db.prepare("UPDATE campaigns SET held_at = '2026-12-01 00:00:00' WHERE id = ?").bind(B).run();
		let before = await snapshot();
		expect((await act('saveDraft', contentOfA({ draft_id: String(B), draft_key: 'key-907-held' }))).result).toMatchObject({ status: 409, data: { error: HELD_STALE_MESSAGE } });
		expect(await snapshot()).toBe(before);
		for (const status of ['scheduled', 'sending', 'sent']) {
			await db.prepare('UPDATE campaigns SET held_at = NULL, status = ? WHERE id = ?').bind(status, B).run();
			before = await snapshot();
			expect((await act('saveDraft', contentOfA({ draft_id: String(B), draft_key: 'key-907-gone' }))).result?.data.error).toBe('This draft was already sent or scheduled.');
			expect(await snapshot()).toBe(before);
		}
		expect((await act('saveDraft', contentOfA({ draft_id: '999999' }))).result?.data.error).toMatch(/^This draft was deleted/);
	});

	it('Send, Schedule, Send test and 1:1 are refused and say to save first', async () => {
		const before = await snapshot();
		for (const [name, extra] of [['send', {}], ['send', { schedule_at: later() }], ['test', { test_to: 'me@app.test' }], ['direct', { direct_to: 'ann@one.test' }]] as ['send' | 'test' | 'direct', Fields][]) {
			const r = await act(name, contentOfA({ draft_id: String(B), send_anyway: '1', ...extra }));
			expect(r.result?.status).toBe(409);
			expect(r.result.data.error ?? r.result.data.testError).toMatch(name === 'direct' ? /Choose Campaign, then press Save draft first/ : /Press Save draft first/);
		}
		expect(await snapshot()).toBe(before);
		expect(spies.sendCampaignEmail).not.toHaveBeenCalled();
		expect(spies.sendTestEmail).not.toHaveBeenCalled();
	});

	it('a new email has no draft to be mixed up with: it works as before', async () => {
		expect((await act('saveDraft', contentOfA())).redirect).toMatch(/^\/compose\?draft=\d+&saved=1$/);
		expect((await act('send', contentOfA({ send_anyway: '1' }))).redirect).toMatch(/^\/campaign\/\d+$/);
	});

	it('/compose/reopen only leads back into Compose', async () => {
		const to = async (q: string) => (await run(reopen, { url: new URL(`https://app.test/compose/reopen${q}`) })).redirect;
		expect(await to('?draft=7&separate=5')).toBe('/compose?draft=7&saved=1&separate=5');
		expect(await to('?draft=7')).toBe('/compose?draft=7&saved=1');
		for (const q of ['', '?draft=//evil.example', '?draft=-1', '?draft=1.5']) expect(await to(q)).toBe('/compose');
		expect(await to('?draft=7&separate=//evil.example')).toBe('/compose?draft=7&saved=1');
	});
});

describe('saves of one page keep their order', () => {
	const state = async (key: string) => (await db.prepare('SELECT value FROM app_state WHERE key = ?').bind(`${DRAFT_KEY_PREFIX}1:${key}`).first<{ value: string }>())?.value;
	const save = (subject: string, n: number, extra: Fields = {}) => act('saveDraft', { subject, loaded_from: 'new', draft_key: 'key-907-order', draft_try: String(n), ...extra });

	it('a first save that arrives after the repeated one does not overwrite it', async () => {
		const id = draftOf(await save('Newer', 2, { include_id: String(listB) }));
		const late = await save('Older', 1, { include_id: String(listA) });
		expect(late.result).toMatchObject({ status: 409, data: { error: OLDER_SAVE_MESSAGE } });
		expect((await row(id)).subject).toBe('Newer');
		expect(await audience(id)).toEqual([`include:${listB}`]);
		expect(await state('key-907-order')).toBe(`${id}:2`);
		expect((await all('campaigns')).length).toBe(3);
	});

	it('in order, each one is written; the same one twice changes nothing', async () => {
		const id = draftOf(await save('One', 1));
		for (const [s, n] of [['Two', 2], ['Two', 2], ['Three', 3]] as [string, number][]) expect(draftOf(await save(s, n))).toBe(id);
		expect((await row(id)).subject).toBe('Three');
		expect((await save('Two', 2)).result?.status).toBe(409);
	});

	it('ten and two are compared as numbers, and at once only the newest stays', async () => {
		const id = draftOf(await save('Ten', 10));
		expect((await save('Nine', 9)).result?.status).toBe(409);
		await Promise.all([11, 14, 12, 13].map((n) => save(`Save ${n}`, n)));
		expect((await row(id)).subject).toBe('Save 14');
	});

	it('an open draft too: a save that hung does not overwrite the later one', async () => {
		const own = { draft_id: String(A), loaded_from: String(A) };
		expect((await save('A newer', 2, own)).redirect).toBe(`/compose?draft=${A}&saved=1`);
		expect((await save('A older', 1, own)).result?.status).toBe(409);
		expect((await row(A)).subject).toBe('A newer');
	});

	it('reads only a plain number', () => {
		const fd = new FormData();
		expect(draftTryFromForm(fd)).toBe(0);
		for (const [raw, n] of [['1', 1], ['42', 42], ['0', 0], ['-1', 0], ['1e9', 0], ['12345678', 0], ['x', 0]] as [string, number][]) {
			fd.set('draft_try', raw);
			expect(draftTryFromForm(fd), raw).toBe(n);
		}
	});
});

describe('templates and hosted pages', () => {
	const tpl = async (name: string) => (await db.prepare("INSERT INTO templates (name, kind, html) VALUES (?, 'html', ?) RETURNING id").bind(name, `<p>${name}</p>`).first<{ id: number }>())!.id;
	const page = async (slug: string) => (await db.prepare("INSERT INTO pages (slug, title, blocks) VALUES (?, ?, '[]') RETURNING id").bind(slug, `Title ${slug}`).first<{ id: number }>())!.id;
	const saveT = (id: number, f: Fields) => run(template.save, event(`/templates/${id}`, 'save', f, { id: String(id) }));
	const saveP = (id: number, f: Fields) => run(hostedPage.save, event(`/pages/${id}`, 'save', { blocks: '[]', ...f }, { id: String(id) }));

	it('a template: refused from another one, saved from its own', async () => {
		const [one, two] = [await tpl('One'), await tpl('Two')];
		const before = await all('templates');
		const r = await saveT(two, { name: 'One', html: '<p>One</p>', loaded_from: String(one) });
		expect(r.result).toMatchObject({ status: 409 });
		expect(r.result.data.error).toContain('shows another template, but it would have been saved over “Two”');
		expect(await all('templates')).toEqual(before);
		expect((await saveT(two, { name: 'Two b', html: 'x', loaded_from: String(two) })).result).toEqual({ saved: true });
	});

	it('a template page from before the update: allowed while its name still says which one it is', async () => {
		const [one, two] = [await tpl('One'), await tpl('Two')];
		expect((await saveT(two, { name: 'Two', html: 'new' })).result).toEqual({ saved: true });
		for (const name of ['One', 'Renamed']) expect((await saveT(two, { name, html: 'bad' })).result).toMatchObject({ status: 409 });
		await db.prepare("UPDATE templates SET name = 'Two' WHERE id = ?").bind(one).run();
		expect((await saveT(two, { name: 'Two', html: 'bad' })).result?.data.error).toMatch(/open since before an update/);
		expect(await db.prepare('SELECT html FROM templates WHERE id = ?').bind(two).first()).toEqual({ html: 'new' });
	});

	it('a hosted page: the same, by its address', async () => {
		const [one, two] = [await page('one'), await page('two')];
		const before = await all('pages');
		expect((await saveP(two, { title: 'Title one', slug: 'one-more', loaded_from: String(one) })).result).toMatchObject({ status: 409 });
		expect((await saveP(two, { title: 'Title one', slug: 'one' })).result).toMatchObject({ status: 409 });
		expect(await all('pages')).toEqual(before);
		expect((await saveP(two, { title: 'New title', slug: 'two' })).result).toEqual({ saved: true });
		expect((await saveP(two, { title: 'New title', slug: 'two-b', loaded_from: String(two) })).result).toEqual({ saved: true });
		expect((await saveP(99999, { title: 'x', slug: 'x', loaded_from: '99999' })).result).toMatchObject({ status: 404 });
	});
});

describe('a raw HTML template that was deleted', () => {
	const PLACEHOLDER = '[HTML template: Spring]';
	const opened = async (id: number) =>
		(await composeLoad({ platform: { env: platformEnv }, params: {}, locals: { user: { id: 1, role: 'admin' } }, url: new URL(`https://app.test/compose?draft=${id}`) } as any)) as any;

	it('the delete question says its drafts are left without content; a builder template keeps its words', async () => {
		const html = (await db.prepare("INSERT INTO templates (name, kind, html) VALUES ('Spring', 'html', '<p>S</p>') RETURNING id").first<{ id: number }>())!.id;
		const builder = (await db.prepare("INSERT INTO templates (name, kind, blocks) VALUES ('Shell', 'builder', '[]') RETURNING id").first<{ id: number }>())!.id;
		await insertDraft('d1', listA, { template: html });
		await insertDraft('d2', listA, { template: builder });
		const uses = await templateUses(db);
		expect(uses[html]).toEqual({ drafts: 1, scheduled: 0, archive: false, html: true });
		expect(uses[builder]).toEqual({ drafts: 1, scheduled: 0, archive: false });
		expect(templateDeleteQuestion('Spring', uses[html])).toContain('1 draft uses it. It is left without its content: this template is the whole email.');
		expect(templateDeleteQuestion('Spring', { drafts: 2, scheduled: 1, archive: false, html: true })).toMatch(/2 drafts use it\. They are left without their content.*\n\n.*A campaign taken back to draft has no content left\.$/s);
		expect(templateDeleteQuestion('Shell', uses[builder])).toContain('It keeps its text but loses this design.');
	});

	it('taken back to draft, or duplicated: Compose opens it empty and says why', async () => {
		const id = await insertDraft('Spring news', listA, { status: 'scheduled', body: PLACEHOLDER, template: 987 });
		const copy = (await duplicateAsDraft(db, id))!;
		expect((await reopenAsDraft(db, id)).ok).toBe(true);
		for (const d of [id, copy]) {
			expect((await row(d)).body_md).toBe('');
			expect((await opened(d)).draft).toMatchObject({ body_md: '', template_id: null, template_gone: true });
		}
	});

	it('a draft that already holds the placeholder is neither shown nor sent with it', async () => {
		const id = await insertDraft('Old one', listA, { body: PLACEHOLDER, template: 987 });
		expect((await opened(id)).draft.body_md).toBe('');
		const input = { subject: 'S', from: 'news@app.test', body: { blocks: null, md: PLACEHOLDER }, preheader: '', audience: { include: [listA], exclude: [] }, topic: null, bestTime: false, scheduledAt: null };
		const opts = { env: platformEnv, draftId: id, sendAnyway: true, role: 'admin' };
		expect(await prepareBroadcast(db, { ...input, templateId: 0 } as any, opts)).toMatchObject({ ok: false, error: 'Email body is empty.' });
		expect(await prepareBroadcast(db, { ...input, templateId: 987 } as any, opts)).toMatchObject({ ok: false, error: 'That template no longer exists.' });
		await updateDraft(db, id, { preheader: 'Peek' });
		expect((await row(id)).body_html).not.toContain('HTML template');
	});

	it('text someone wrote is kept, also when it starts like that', async () => {
		const id = await insertDraft('Mine', listA, { status: 'scheduled', body: '[HTML template: x] is what we call it' });
		await reopenAsDraft(db, id);
		expect((await row(id)).body_md).toBe('[HTML template: x] is what we call it');
	});

	it('an address that names a campaign that is no longer a draft says so', async () => {
		await db.prepare("UPDATE campaigns SET status = 'sent' WHERE id = ?").bind(A).run();
		expect(await opened(A)).toMatchObject({ draft: null, goneDraft: A });
		expect(await opened(B)).toMatchObject({ draft: { id: B }, goneDraft: 0 });
	});
});

describe('report ranges', () => {
	const spec = (timeRange: unknown, more = {}) => parseReportSpec({ entity: 'contacts', filters: { match: 'all', rules: [] }, columns: ['contacts'], timeRange, ...more });
	const Z = { from: '2026-06-01T00:00:00Z', to: '2026-06-30T23:59:59Z' };
	const DAYS = { from: '2026-06-01 00:00:00', to: '2026-06-30 23:59:59' };

	it('times that name their zone stay exact UTC, also after the spec is stored and read again', async () => {
		await setSettings(db, { timezone: 'America/Los_Angeles' });
		const s = spec(Z);
		expect(s.timeRange).toEqual({ ...DAYS, exact: true });
		expect(spec(JSON.parse(JSON.stringify(s.timeRange)))).toEqual(s);
		expect(isWholeDayRange(s.timeRange)).toBe(false);
		const run = await withLocalDays(db, s);
		expect(run.spec.timeRange).toEqual({ ...DAYS, exact: true });
		expect(run.zone).toBeUndefined();
		expect(run.customDates).toMatchObject({ zone: 'UTC' });
		expect(run.customDates!.note).toContain('has times, read in UTC');
	});

	it('an offset, a fraction or one zoned end counts; the same edges as an instant too', () => {
		for (const r of [
			{ from: '2026-06-01T02:00:00+02:00', to: '2026-07-01T01:59:59+02:00' },
			{ from: '2026-06-01T00:00:00.000Z', to: '2026-06-30T23:59:59.999Z' },
			{ from: '2026-06-01', to: Z.to },
			{ from: Z.from, to: '2026-06-30' }
		]) expect(spec(r).timeRange, JSON.stringify(r)).toEqual({ ...DAYS, exact: true });
	});

	it('dates, and times without a zone, are still days in the account’s time zone', async () => {
		await setSettings(db, { timezone: 'America/Los_Angeles' });
		for (const r of [{ from: '2026-06-01', to: '2026-06-30' }, DAYS]) {
			const run = await withLocalDays(db, spec(r));
			expect(run.spec.timeRange).toEqual({ from: '2026-06-01 07:00:00', to: '2026-07-01 06:59:59' });
		}
		// Already unmistakable: nothing extra is stored.
		expect(spec({ from: '2026-06-01T09:00:00Z', to: Z.to }).timeRange).toEqual({ from: '2026-06-01 09:00:00', to: DAYS.to });
	});

	it('exact is true or false, with from and to only', () => {
		expect(spec({ ...DAYS, exact: false }).timeRange).toEqual(DAYS);
		expect(() => spec({ ...DAYS, exact: 'yes' })).toThrow(/exact/);
		expect(() => spec({ preset: '7d', exact: true })).toThrow(/preset/);
		expect(metricCatalog({ role: 'admin' } as any).notes.join(' ')).toContain('is that exact UTC instant, never a day');
	});

	it('Duplicate keeps Compare for a custom range that starts today, ahead of UTC', () => {
		const now = new Date('2026-12-25T13:00:00Z'); // 26 December, 2 am in Auckland
		const def = builtInByKey('campaign-performance')!;
		const params = resolveParams(def, new URLSearchParams('p_range=custom&p_from=2026-12-26&p_to=2026-12-26&p_compare=previous'), now, 'Pacific/Auckland');
		const viewer = { role: 'admin' } as any;
		expect(builtInSpec(def, params, viewer, 'Pacific/Auckland', now).compare).toBe('previous');
		expect(builtInSpec(def, params, viewer, 'America/Los_Angeles', now).compare).toBeUndefined(); // tomorrow there
		const past = resolveParams(def, new URLSearchParams('p_range=custom&p_from=2026-12-01&p_to=2026-12-10&p_compare=previous'), now);
		expect(builtInSpec(def, past, viewer, 'UTC', now).compare).toBe('previous');
	});
});

describe('a refused mix-up stays refused', () => {
	it('Save twice, then Send, Schedule, Send test and 1:1: all refused, nothing written', async () => {
		const before = await snapshot();
		for (const from of [null, A]) {
			let mine: number | null = from;
			const press = async (name: 'saveDraft' | 'send' | 'test' | 'direct', extra: Fields = {}) => {
				const r = await act(name, contentOfA({ draft_id: String(B), loaded_from: String(mine ?? 'new'), send_anyway: '1', draft_key: 'key-907-twice', ...extra }));
				expect(r.result?.status).toBe(409);
				if (name !== 'test') expect(r.result.data.mixedUp).toEqual({ from: from ?? 0, target: B });
				mine = ownDraft(mine, r.result.data); // what the page does with the answer
				expect(mine).toBe(from);
			};
			await press('saveDraft', { draft_try: '1' });
			await press('saveDraft', { draft_try: '2' });
			await press('send');
			await press('send', { schedule_at: later() });
			await press('test', { test_to: 'me@app.test' });
			await press('direct', { direct_to: 'ann@one.test' });
			await press('saveDraft', { draft_try: '3' });
		}
		expect(await snapshot()).toBe(before);
		expect(spies.sendCampaignEmail).not.toHaveBeenCalled();
		expect(spies.sendTestEmail).not.toHaveBeenCalled();
	});

	it('a new email whose first save did land still gets that draft’s number from a later refusal', async () => {
		const save = (n: number, extra: Fields) => act('saveDraft', { subject: 'New', loaded_from: 'new', draft_key: 'key-907-landed', draft_try: String(n), ...extra });
		const id = draftOf(await save(1, {}));
		await db.prepare("UPDATE campaigns SET status = 'scheduled' WHERE id = ?").bind(id).run();
		const r = await save(2, {});
		expect(r.result?.status).toBe(400);
		expect(ownDraft(null, r.result.data)).toBe(id);
		expect(ownDraft(5, r.result.data)).toBe(5);
		expect(ownDraft(null, null)).toBeNull();
	});

	it('the page takes a number from a refusal only through ownDraft; templates and pages never do', async () => {
		expect(composePage).toContain('mine = ownDraft(mine, result.data);');
		expect(composePage.match(/^\t+mine\s*(\?\?)?=[^\n]*/gm)!.map((l) => l.trim())).toEqual(['mine = id;', 'mine = ownDraft(mine, result.data);']); // `id` = the redirect's own number
		for (const src of [templatePage, pagesPage]) {
			expect(src).toMatch(/const loadedFrom = untrack\(\(\) => data\.(template|page)\.id\);/);
			expect(src).not.toMatch(/loadedFrom = \$state/);
		}
		const t = (await db.prepare("INSERT INTO templates (name, kind, html) VALUES ('T', 'html', 'x') RETURNING id").first<{ id: number }>())!.id;
		for (let i = 0; i < 2; i++) expect((await run(template.save, event(`/templates/${t}`, 'save', { name: 'T', html: 'bad', loaded_from: String(t + 1) }, { id: String(t) }))).result?.status).toBe(409);
		expect(await db.prepare('SELECT html FROM templates WHERE id = ?').bind(t).first()).toEqual({ html: 'x' });
	});
});

describe('New campaign while the redirect after a first save is loading', () => {
	const id = (path: string) => recordId(new URL(path, 'https://app.test'));
	it('starts the page again, once', () => {
		const [fresh, seven] = [id('/compose'), id('/compose?draft=7&saved=1')];
		const opened = recordKey(NOTHING_KEPT, fresh);
		const kept = arrivedAt(keepFor(NOTHING_KEPT, fresh, seven), fresh);
		expect(recordKey(kept, fresh)).not.toBe(opened);
		expect(recordKey(kept, seven)).not.toBe(opened);
		expect(arrivedAt(kept, fresh)).toEqual(kept);
	});

	it('another draft opened instead is mounted once, not twice', () => {
		const [fresh, seven, eight] = [id('/compose'), id('/compose?draft=7'), id('/compose?draft=8')];
		const kept = keepFor(NOTHING_KEPT, fresh, seven);
		expect(recordKey(arrivedAt(kept, eight), eight)).toBe(recordKey(kept, eight));
	});

	it('what was typed since that save is asked about first; Cancel goes on to the saved draft without a second question', async () => {
		const [fresh, seven, eight] = [id('/compose'), id('/compose?draft=7'), id('/compose?draft=8')];
		const kept = keepFor(NOTHING_KEPT, fresh, seven);
		expect([fresh, seven, eight].map((x) => abandonedAt(kept, x))).toEqual([true, false, false]);
		expect(abandonedAt(NOTHING_KEPT, fresh)).toBe(false);
		expect(openRecord).toContain('if (abandonedAt(kept, id) && keptPage?.unsaved() && !confirm(LEAVE_UNSAVED_MESSAGE)) return keptPage.resume();');
		expect(composePage).toContain('unsaved: () => guard.dirty(), resume: () => void guard.follow(() => goto(to, { replace: true }))');
		let subject = 'One';
		const g = unsavedChanges(() => ({ subject }));
		subject = 'Two';
		const ask = vi.fn(() => false);
		const nav = { type: 'goto', cancel: vi.fn() };
		await g.follow(async () => g.check(nav, ask));
		expect(ask).not.toHaveBeenCalled();
		g.check(nav, ask);
		expect(nav.cancel).toHaveBeenCalledTimes(1);
	});
});

describe('the template placeholder', () => {
	it('SQL and the editor agree on what one is: one line only', async () => {
		const cases: [string, boolean][] = [
			['[HTML template: Spring]', true],
			['[Template: Spring]', true],
			['[Template: a ] b]', true],
			['[HTML template: ]', true],
			['[HTML template: Spring]\n\nReal words\n\n[see the site]', false],
			['[HTML template: Spring]\r\nReal [words]', false],
			['[HTML template: Spring] Real [words]', false],
			['[HTML template: Spring] Real [words]', false],
			['[HTML template: Spring] and more', false],
			['Read [HTML template: Spring]', false],
			[' [HTML template: Spring]', false],
			['[HTML template: Spring]\n', false],
			['[html template: Spring]', false],
			['[HTML Template: Spring]', false],
			['[Template: ', false],
			['', false]
		];
		for (const [body, is] of cases) {
			expect(isTemplatePlaceholder(body, false), JSON.stringify(body)).toBe(is);
			const got = await db.prepare(`SELECT ${BODY_WITHOUT_PLACEHOLDER_SQL} AS b FROM (SELECT ? AS body_md, NULL AS body_blocks)`).bind(body).first<{ b: string }>();
			expect(got!.b, JSON.stringify(body)).toBe(is ? '' : body);
			expect(isTemplatePlaceholder(body, true)).toBe(false);
		}
	});

	it('taken back to draft, a real body that starts like one is kept whole', async () => {
		const body = '[HTML template: Spring]\n\nHello there\n\n[Unsubscribe here]';
		const id = await insertDraft('Real', listA, { status: 'scheduled', body });
		await reopenAsDraft(db, id);
		expect((await row(id)).body_md).toBe(body);
	});
});

describe('a template’s name saved as the email', () => {
	const para = (...texts: string[]) => JSON.stringify(texts.map((text, i) => ({ id: `p${i}`, type: 'paragraph', content: [{ type: 'text', text }] })));
	const NAME = '[HTML template: Spring & co]';
	const own = (extra: Fields = {}) => contentOfA({ draft_id: String(A), loaded_from: String(A), ...extra });

	it('finds a whole paragraph only', () => {
		const found = (html: string) => templateNameChecks(html).map((c) => c.items);
		expect(found('<p style="x">[HTML template: Spring &amp; co]</p><p><strong>[Template: B]</strong></p>')).toEqual([[NAME, '[Template: B]']]);
		for (const ok of ['<p>See [HTML template: Spring].</p>', '<p>[HTML template: Spring] is new</p>', '<p>[HTML template: Spring]<br>[more]</p>', '<pre>[HTML template: Spring]</pre>', '<p>[Templates: Spring]</p>', '<p>Hi</p>']) expect(found(ok), ok).toEqual([]);
	});

	it('Send and Schedule are stopped, with words that say what to replace; a mention is not', async () => {
		for (const extra of [{}, { schedule_at: later() }] as Fields[]) {
			const before = await snapshot();
			const r = await act('send', own({ body_blocks: para('Hello', NAME), ...extra }));
			expect(r.result?.status).toBe(400);
			const row = r.result.data.checks.checks.find((c: any) => c.id === TEMPLATE_NAME_ID);
			expect(row).toMatchObject({ level: 'block', title: `The email says “${NAME}” where its content should be` });
			expect(row.detail).toContain('Replace that paragraph with your own text, or delete it and pick a template under Start from.');
			expect(await snapshot()).toBe(before);
		}
		expect(spies.sendCampaignEmail).not.toHaveBeenCalled();
		expect((await act('send', own({ body_blocks: para(`We renamed ${NAME} today`), schedule_at: later() }))).redirect).toBe(`/campaign/${A}`);
	});

	it('no setting turns it off or softens it; the panel and the Data API use the same check', async () => {
		const r = await runPresendChecks(db, { subject: 'S', preheader: '', body: { blocks: JSON.parse(para(NAME)), md: '' }, templateId: null, audience: { include: [listA], exclude: [] } } as any);
		for (const policy of [DEFAULT_POLICY, { ...DEFAULT_POLICY, enforcement: 'warn' as const }, { ...DEFAULT_POLICY, levels: { [TEMPLATE_NAME_ID]: 'off' as const } }]) {
			for (const scheduling of [false, true]) expect(applyPolicy(r, policy, { scheduling }).checks.find((c) => c.id === TEMPLATE_NAME_ID)?.level).toBe('block');
		}
	});

	const scheduled = async (html: string, body = 'x') => {
		const id = await insertDraft('Due', listA, { status: 'scheduled', body });
		await db.prepare("UPDATE campaigns SET body_html = ?, scheduled_at = datetime('now', '-1 minute') WHERE id = ?").bind(html, id).run();
		return id;
	};
	const fire = async (id: number, enforcement: 'warn' | 'block' | 'strict', fetcher = vi.fn(async () => new Response(null, { status: 200 }))) =>
		({ out: await preflightScheduled(db, (await row(id)) as any, { policy: { ...DEFAULT_POLICY, enforcement }, fetcher: fetcher as any, retryDelayMs: 0 }), fetcher });

	it('a scheduled campaign is held when it is due, at once and under every setting', async () => {
		for (const mode of ['warn', 'block', 'strict'] as const) {
			const id = await scheduled('<p>[HTML template: Spring]</p><a href="https://ok.test/">x</a>');
			const { out, fetcher } = await fire(id, mode);
			expect(out.action, mode).toBe('hold');
			expect(fetcher).not.toHaveBeenCalled();
			expect(await row(id)).toMatchObject({ status: 'scheduled', held_reason: 'preflight' });
			expect(heldSummary(out.report)).toBe('a template’s name where the content should be');
			// Re-check now looks at it too: it stays held.
			expect(await recheckHeld(db, id, { fetcher: fetcher as any, retryDelayMs: 0 })).toMatchObject({ ok: true, released: false });
		}
	});

	it('a scheduled campaign whose stored email is right goes on, though its text is the placeholder', async () => {
		for (const mode of ['warn', 'block'] as const) {
			const id = await scheduled('<html><body><p>Spring is here</p></body></html>', '[HTML template: Spring]');
			expect((await fire(id, mode)).out.action).toBe('send');
			expect((await row(id)).held_at).toBeNull();
		}
	});
});

describe('answers that come after the page was left', () => {
	const sendOf = (more = {}) => ({ ask: 'send' as const, subject: 'Spring news', draft: 12, ...more });

	it('no answer: names the email, says the outcome is unknown and where to look', () => {
		expect(leftSendNotice(sendOf(), { type: 'error', error: { status: 500 } })).toEqual({
			text: 'We don\'t know whether “Spring news” was sent: the server could not be reached or did not answer. Look before you send it again, so nobody gets it twice.',
			href: '/campaign/12',
			link: 'Open this campaign'
		});
		expect(leftSendNotice(sendOf({ ask: 'schedule', subject: ' ', draft: null }), { type: 'error', status: 502 })).toMatchObject({ text: expect.stringContaining('“Untitled” was scheduled'), href: '/campaigns' });
		expect(leftSendNotice(sendOf({ direct: true }), { type: 'error' })).toMatchObject({ href: '/campaigns', link: 'Open Campaigns' });
		expect(leftSendNotice(sendOf({ ask: 'test', testTo: 'me@app.test' }), { type: 'error' })!.text).toMatch(/whether the test of “Spring news” was sent: .* Look in the inbox of me@app\.test\.$/);
	});

	it('a definite no says not sent, why, and links the draft; never that nobody knows', () => {
		const answers: [any, string][] = [
			[{ type: 'failure', status: 400, data: { error: 'Email body is empty.' } }, 'Email body is empty.'],
			[{ type: 'failure', status: 400, data: { testError: 'Enter a valid test recipient email.' } }, 'Enter a valid test recipient email.'],
			[{ type: 'failure', status: 400 }, 'The server gave no reason.'],
			[{ type: 'error', status: 403, error: { message: 'Admins only' } }, 'Admins only'],
			[{ type: 'error', error: { status: 404, message: 'Not Found' } }, 'Not Found'],
			[{ type: 'redirect', location: '/login?next=1' }, 'You were signed out. Sign in again first.']
		];
		for (const [answer, reason] of answers) {
			for (const [ask, start] of [['send', 'Not sent: your send of'], ['schedule', 'Not scheduled: your schedule of'], ['test', 'Test not sent: your test of']] as const) {
				const n = leftSendNotice(sendOf({ ask }), answer)!;
				expect(n).toEqual({ text: `${start} “Spring news” was refused. ${reason}`, href: '/compose?draft=12', link: 'Open the draft' });
				expect(n.text).not.toMatch(/don't know|did not answer/);
			}
		}
		expect(leftSendNotice(sendOf({ draft: null }), answers[0]![0])).toMatchObject({ href: '/campaigns', link: 'Open Campaigns' });
	});

	it('one that worked says nothing', () => {
		for (const r of [{ type: 'success' }, { type: 'redirect', location: '/campaign/12' }]) expect(leftSendNotice(sendOf(), r)).toBeNull();
		reportLeft(null);
		expect(lostSends()).toEqual([]);
	});

	it('the lines are listed and dismissed one by one; nothing in them can send or save', () => {
		reportLeft(leftSendNotice(sendOf(), { type: 'failure' }));
		reportLeft(leftSendNotice(sendOf(), { type: 'error' }));
		expect(lostSends()).toHaveLength(2);
		dismissLostSend(lostSends()[0]!.id);
		expect(lostSends().map((l) => l.href)).toEqual(['/campaign/12']);
		dismissLostSend(lostSends()[0]!.id);
		const block = layout.slice(layout.indexOf('{#each lostSends()'), layout.indexOf('{/each}', layout.indexOf('{#each lostSends()')));
		expect(block).not.toMatch(/<form|formaction|type="submit"|fetch|goto/);
		expect(block).toContain('role="alert"');
	});

	it('Compose tells it only when the page was left, for Send, Schedule, 1:1 and Send test; its own page is as before', () => {
		expect(composePage).toContain('if (gone) return reportLeft(leftSendNotice(asked, result));');
		expect(composePage).toContain('const left = gone ? leftSendNotice(asked, result) : null;');
		expect(composePage.match(/reportLeft\(/g)).toHaveLength(2);
		expect(composePage).toMatch(/if \(left\) return reportLeft\([^\n]*\n\t*await posted\(result, \(\) => update\(/);
		expect(composePage).not.toContain("result.type === 'failure') return;");
	});

	it('an automation’s trigger Save names the part that failed, what was saved and what was not tried', () => {
		const a = { id: 4, name: 'Welcome' };
		expect(leftTriggerNotice(a, 'the re-entry setting', { reason: 'Pick a window.' }, ['the trigger'], ['the topic'])).toEqual({
			text: '“Welcome”: The re-entry setting was not saved. Pick a window. Saved before that: the trigger. Not tried: the topic.',
			href: '/automations/4',
			link: 'Open the automation'
		});
		expect(leftTriggerNotice(a, 'the topic', 'unknown', ['the trigger', 'the re-entry setting'], []).text).toBe(
			'“Welcome”: We don\'t know whether the topic was saved: the server could not be reached or did not answer. Saved before that: the trigger and the re-entry setting.'
		);
		const save = automationPage.slice(automationPage.indexOf('const saveTrigger'), automationPage.indexOf('// ---- Performance / Enrollment inspector tabs'));
		expect(save).toContain('if (!left) return;\n'); // nothing extra while the page is open
		expect(save.match(/\btell\(/g)).toHaveLength(5); // the trigger (refused, or no answer), re-entry, topic, a dropped connection
	});

	it('a form posts to the form it was opened for, and publishes nothing once it was left', () => {
		expect(formPage).toContain('const formUrl = untrack(() => `/forms/${data.form.id}`);');
		expect(formPage).toContain('fetch(`${formUrl}?/${action}`');
		expect(formPage).not.toMatch(/fetch\(`\?\//);
		const publish = formPage.slice(formPage.indexOf('async function publish()'), formPage.indexOf('async function simple('));
		expect(publish).toMatch(/if \(dirty && !\(await save\(\)\)\) return;\s*if \(left\) return;\s*const r = await post\('publish'\);\s*if \(left\) return;/);
	});

	it('an automation’s trigger Save finishes on the automation it was pressed on', () => {
		const save = automationPage.slice(automationPage.indexOf('const saveTrigger'), automationPage.indexOf('// ---- Performance / Enrollment inspector tabs'));
		const after = save.slice(save.indexOf('return async ({ result, update })'));
		expect(after).toContain('/automations/${at.id}?/setReentry');
		expect(after).toContain('/automations/${at.id}?/setTopic');
		expect(after).not.toMatch(/\ba\.(id|reentry|topic_list_id)/);
	});
});

describe('Send anyway ticked while scheduling', () => {
	const NAME = '[HTML template: Spring]';
	const body = JSON.stringify([{ id: 'p', type: 'paragraph', content: [{ type: 'text', text: NAME }] }]);
	const withLink = JSON.stringify([
		{ id: 'p', type: 'paragraph', content: [{ type: 'text', text: NAME }] },
		{ id: 'q', type: 'paragraph', content: [{ type: 'text', text: 'here', marks: [{ type: 'link', href: 'https://ok.com/' }] }] }
	]);
	const status = (n: number) => ({ policy: DEFAULT_POLICY, fetcher: (async () => new Response(null, { status: n })) as any, retryDelayMs: 0 });
	const overrideOf = async (id: number) => {
		const r = await row(id);
		return [r.preflight_override_by, r.preflight_override_user_id];
	};
	const due = (id: number, o: any = status(200)) => row(id).then((r) => preflightScheduled(db, r as any, o));
	const draftA = (extra: Fields = {}) => contentOfA({ draft_id: String(A), loaded_from: String(A), body_blocks: body, schedule_at: later(), send_anyway: '1', ...extra });
	const schedule = async (extra: Fields = {}) => {
		vi.stubGlobal('fetch', async () => new Response(null, { status: 200 }));
		try {
			expect((await act('send', draftA(extra))).redirect).toBe(`/campaign/${A}`);
		} finally {
			vi.unstubAllGlobals();
		}
	};

	beforeEach(async () => {
		await db.prepare("INSERT INTO users (id, email, github_login, role) VALUES (1, 'boss@app.test', 'boss', 'admin') ON CONFLICT(id) DO UPDATE SET role = 'admin', disabled_at = NULL").run();
		await savePresendPolicy(db, DEFAULT_POLICY);
	});

	it('is recorded with who and what for, and honoured when the campaign is due', async () => {
		await schedule();
		const [by, uid] = await overrideOf(A);
		expect(by).toMatch(/^@.+ at \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC when scheduling, for: content\.template_name$/);
		expect(uid).toBe(1);
		expect(JSON.parse((await row(A)).preflight_report).overriddenBy).toBe(by);
		for (const enforcement of ['warn', 'block', 'strict'] as const) expect((await due(A, { ...status(200), policy: { ...DEFAULT_POLICY, enforcement } })).action, enforcement).toBe('send');
		expect(JSON.parse((await row(A)).preflight_report).overriddenBy).toBe(by); // the record stays after the check
	});

	it('nothing is recorded when nothing was blocking, or without the tick', async () => {
		await schedule({ body_blocks: '', body_md: 'Fine' });
		expect(await overrideOf(A)).toEqual([null, null]);
		const r = await act('send', contentOfA({ draft_id: String(B), loaded_from: String(B), body_blocks: body, schedule_at: later() }));
		expect(r.result?.status).toBe(400);
		expect(await overrideOf(B)).toEqual([null, null]);
	});

	it('only an admin, and only while overrides are allowed', async () => {
		expect((await act('send', draftA(), 'member')).result?.status).toBe(400);
		await savePresendPolicy(db, { ...DEFAULT_POLICY, override: 'none' });
		expect((await act('send', draftA())).result?.status).toBe(400);
		expect(await row(A)).toMatchObject({ status: 'draft', preflight_override_by: null });
		// Given, but the person is no longer an admin (or overrides were turned off) when it is due.
		await savePresendPolicy(db, DEFAULT_POLICY);
		await schedule();
		expect((await due(A, { ...status(200), policy: { ...DEFAULT_POLICY, override: 'none' } })).action).toBe('hold');
		expect(await overrideOf(A)).toEqual([null, null]);
		await reopenAsDraft(db, A);
		await schedule();
		await db.prepare("UPDATE users SET role = 'member' WHERE id = 1").run();
		expect((await due(A)).action).toBe('hold');
	});

	it('does not excuse a link that is broken when due; waiting for it keeps the override, a hold clears it', async () => {
		await schedule({ body_blocks: withLink });
		expect(overrideReasons((await overrideOf(A))[0])).toEqual([TEMPLATE_NAME_ID]);
		const waiting = await due(A, status(404));
		expect(waiting.action).toBe('retry');
		expect(waiting.report!.checks.filter((c) => c.level === 'block').map((c) => c.id)).toEqual(['links.live_broken']);
		expect((await overrideOf(A))[1]).toBe(1);
		expect((await due(A, status(200))).action).toBe('send'); // the link is back
		expect((await due(A, { ...status(404), policy: { ...DEFAULT_POLICY, retryMinutes: 0 } })).action).toBe('hold');
		expect(await overrideOf(A)).toEqual([null, null]);
		expect(await recheckHeld(db, A, status(200))).toMatchObject({ ok: true, released: false }); // both are looked at again
	});

	it('a deliverability hold clears it, and its release does not bring it back', async () => {
		await schedule();
		expect(await holdScheduledForList(db, listA, 1, new Date())).toEqual([A]);
		expect(await overrideOf(A)).toEqual([null, null]);
		expect(await releaseHeldCampaign(db, A)).toBe(true);
		expect((await due(A)).action).toBe('hold');
	});

	it('Edit clears it, whatever is scheduled again; a duplicate never has it; going out uses it up', async () => {
		await schedule();
		const copy = (await duplicateAsDraft(db, A))!;
		expect(await overrideOf(copy)).toEqual([null, null]);
		expect((await reopenAsDraft(db, A)).ok).toBe(true);
		expect(await overrideOf(A)).toEqual([null, null]);
		await schedule({ body_blocks: '', body_md: 'Other words' });
		expect(await overrideOf(A)).toEqual([null, null]);
		await reopenAsDraft(db, A);
		await schedule();
		await db.prepare("UPDATE campaigns SET scheduled_at = '2026-01-01 00:00:00' WHERE id = ?").bind(A).run();
		expect(await claimScheduledCampaign(db, A)).toBe(true);
		expect(await overrideOf(A)).toEqual([null, null]);
	});

	it('a schedule never keeps an older one, and the Data API neither gives nor keeps one', async () => {
		const old = scheduleOverrideText('boss', '2026-01-01 00:00:00', [TEMPLATE_NAME_ID]);
		const prepared = { ok: true, recipients: [], htmlTemplate: '<p>x</p>', textTemplate: 'x', bodyMd: 'x', bodyBlocks: null, checks: { checks: [], blocks: 0, warnings: 0 }, overrode: [TEMPLATE_NAME_ID] } as any;
		const content = { subject: 'S', from: 'news@app.test', body: { blocks: null, md: 'x' }, preheader: '', audience: { include: [listA], exclude: [] }, topic: null, templateId: 0, bestTime: false, scheduledAt: '2099-01-01 00:00:00' } as any;
		const extras = { tagOnOpen: null, tagOnClick: null, resendAt: null, resendSubject: null, resendDelay: null, weekdayOnly: false, archiveAfterSend: null };
		await db.prepare('UPDATE campaigns SET preflight_override_by = ?, preflight_override_user_id = 1 WHERE id = ?').bind(old, A).run();
		expect(await storeScheduled(db, A, content, prepared, extras)).toBe(A); // as the Data API calls it: nobody named
		expect(await overrideOf(A)).toEqual([null, null]);
		expect(scheduleApi).not.toMatch(/scheduledBy|sendAnyway:|overrode/);
	});

	it('names its checks at the end; one given on a held send names none', () => {
		expect(overrideReasons(scheduleOverrideText('boss', '2026-01-01 00:00:00', ['a.b', 'a.b', 'c']))).toEqual(['a.b', 'c']);
		for (const by of [null, '', '@boss at 2026-01-01 00:00:00 UTC']) expect(overrideReasons(by)).toBeNull();
	});
});
