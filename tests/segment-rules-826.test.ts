// #826: segment rules are checked before they are saved (never cut short, never a silent switch to
// hand-picked), the live count matches the saved member count, "Build with rules" from Contacts,
// the explicit way back to hand-picked, and Rename / Delete on a group's own page with the
// /groups/[kind] confirmation rules.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { load, actions } from '../src/routes/lists/[id]/+page.server';
import { POST as countPost } from '../src/routes/lists/[id]/count/+server';
import { actions as contactsActions } from '../src/routes/contacts/+page.server';
import { actions as groupsActions } from '../src/routes/groups/[kind]/+page.server';
import { checkSegmentRules, SEGMENT_RULES_MAX, SEGMENT_RULES_MAX_CHARS } from '../src/lib/server/segment-query';
import { appendRule } from '../src/lib/server/segment-filter-rule';
import { deletedNoteAfter, deletedParam, withoutDeleted } from '../src/lib/deleted-note';
import { createLiveCounter, COUNT_FAILED, type CountFetcher, type LiveCountState } from '../src/lib/live-count';
import { DELETE_CONFIRM_MEMBERS, dynamicMemberCount, planGroupDelete } from '../src/lib/server/groups-bulk';
import { syncLegacyTrigger } from './legacy-trigger';
import contactsPage from '../src/routes/contacts/+page.svelte?raw';

const db = (env as any).DB as D1Database;
const member = { id: 2, role: 'member' };

beforeEach(async () => {
	await db.batch([
		db.prepare('DELETE FROM trigger_segment_members'),
		db.prepare('DELETE FROM trigger_segment_state'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_labels'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts')
	]);
});

const one = async <T>(sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).first<T>())!;

async function contact(email: string, source: string, subscribed = 1): Promise<number> {
	return (await one<{ id: number }>('INSERT INTO contacts (email, source, subscribed) VALUES (?, ?, ?) RETURNING id', email, source, subscribed)).id;
}
async function group(name: string, kind: string, rules: unknown = null): Promise<number> {
	return (await one<{ id: number }>('INSERT INTO lists (name, kind, rules) VALUES (?, ?, ?) RETURNING id', name, kind, rules ? JSON.stringify(rules) : null)).id;
}
async function storedRules(id: number): Promise<string | null> {
	return (await one<{ rules: string | null }>('SELECT rules FROM lists WHERE id = ?', id)).rules;
}
async function exists(id: number): Promise<boolean> {
	return !!(await db.prepare('SELECT id FROM lists WHERE id = ?').bind(id).first());
}

function form(fields: Record<string, string>): FormData {
	const fd = new FormData();
	for (const [k, v] of Object.entries(fields)) fd.append(k, v);
	return fd;
}
function actionEvent(path: string, listId: number, fields: Record<string, string>, user: unknown = member) {
	const url = new URL(`https://app.test/lists/${listId}${path}`);
	return {
		platform: { env },
		params: { id: String(listId) },
		url,
		locals: user === null ? undefined : { user },
		request: new Request(url, { method: 'POST', body: form(fields) })
	} as any;
}
const runLoad = async (listId: number, qs = '') =>
	(await load({ platform: { env }, params: { id: String(listId) }, url: new URL(`https://app.test/lists/${listId}${qs}`), locals: { user: member } } as any)) as any;

async function status(p: Response | Promise<Response>): Promise<number> {
	try {
		return (await p).status;
	} catch (e) {
		return (e as { status: number }).status;
	}
}
async function thrown(p: Promise<unknown>): Promise<any> {
	try {
		await p;
	} catch (e) {
		return e;
	}
	return null;
}

const SOURCE_IS = (v: string) => ({ field: 'source', op: 'is', value: v });

describe('checkSegmentRules (#826)', () => {
	it('accepts finished rules and cleans them', () => {
		const r = checkSegmentRules(JSON.stringify({ match: 'any', rules: [{ ...SOURCE_IS('web'), extra: 'x' }] }));
		expect(r.ok).toBe(true);
		if (r.ok) expect(r.rules).toEqual({ match: 'any', rules: [SOURCE_IS('web')] });
	});

	it('refuses unreadable, empty, unfinished, too many and too long rules', () => {
		expect(checkSegmentRules('{not json').ok).toBe(false);
		expect(checkSegmentRules(JSON.stringify({ rules: 'x' })).ok).toBe(false);
		const empty = checkSegmentRules(JSON.stringify({ match: 'all', rules: [] }));
		expect(empty.ok ? '' : empty.error).toMatch(/at least one condition/);
		const unfinished = checkSegmentRules(JSON.stringify({ match: 'all', rules: [SOURCE_IS('web'), { field: 'tag', op: 'has', value: '' }] }));
		expect(unfinished.ok ? '' : unfinished.error).toMatch(/Condition 2 is not finished/);
		const many = Array.from({ length: SEGMENT_RULES_MAX + 1 }, () => SOURCE_IS('web'));
		expect(checkSegmentRules(JSON.stringify({ match: 'all', rules: many })).ok).toBe(false);
		const long = checkSegmentRules(JSON.stringify({ match: 'all', rules: [SOURCE_IS('w'.repeat(SEGMENT_RULES_MAX_CHARS))] }));
		expect(long.ok ? '' : long.error).toMatch(/too long/);
	});

	it('keeps a rule marked as using a deleted list, but needs one working rule', () => {
		const gone = { field: 'list', op: 'in', value: '999', invalid: 'deleted_list' };
		expect(checkSegmentRules(JSON.stringify({ match: 'all', rules: [gone, SOURCE_IS('web')] })).ok).toBe(true);
		expect(checkSegmentRules(JSON.stringify({ match: 'all', rules: [gone] })).ok).toBe(false);
	});
});

describe('?/saveRules (#826)', () => {
	it('refuses over-long and invalid rules and leaves the stored rules unchanged', async () => {
		const saved = { match: 'all', rules: [SOURCE_IS('web')] };
		const seg = await group('Web', 'segment', saved);
		const before = await storedRules(seg);
		const tries = [
			JSON.stringify({ match: 'all', rules: [SOURCE_IS('w'.repeat(SEGMENT_RULES_MAX_CHARS))] }),
			JSON.stringify({ match: 'all', rules: [{ field: 'tag', op: 'has', value: '' }] }),
			JSON.stringify({ match: 'all', rules: [] }),
			'{"match":"all","rules":[{"field":"source"'
		];
		for (const rules of tries) {
			const res = (await actions.saveRules!(actionEvent('?/saveRules', seg, { rules }))) as any;
			expect(res.status).toBe(400);
			expect(res.data.rulesError).toBeTruthy();
			expect(await storedRules(seg)).toBe(before);
		}
	});

	it('saves good rules whole', async () => {
		const seg = await group('Hand', 'segment');
		const rules = { match: 'all', rules: [SOURCE_IS('web'), { field: 'subscribed', op: 'yes' }] };
		const res = (await actions.saveRules!(actionEvent('?/saveRules', seg, { rules: JSON.stringify(rules) }))) as any;
		expect(res.rulesOk).toBe(true);
		expect(JSON.parse((await storedRules(seg))!)).toEqual(rules);
	});
});

describe('live count (#826)', () => {
	it('equals the saved member count for the same rules', async () => {
		await contact('a@ourco.example', 'web');
		await contact('b@ourco.example', 'web');
		await contact('c@ourco.example', 'web', 0); // unsubscribed: not counted
		await contact('d@ourco.example', 'import');
		const seg = await group('Web', 'segment');
		const rules = JSON.stringify({ match: 'all', rules: [SOURCE_IS('web')] });

		const res = await countPost(actionEvent('/count', seg, { rules }));
		expect(res.status).toBe(200);
		const { count } = (await res.json()) as { count: number };
		expect(count).toBe(2);

		await actions.saveRules!(actionEvent('?/saveRules', seg, { rules }));
		expect((await runLoad(seg)).total).toBe(count);
		expect(await dynamicMemberCount(db, await storedRules(seg))).toBe(count);
	});

	it('refuses signed-out requests and reports unfinished rules', async () => {
		const seg = await group('Web', 'segment');
		const rules = JSON.stringify({ match: 'all', rules: [SOURCE_IS('web')] });
		expect(await status(countPost(actionEvent('/count', seg, { rules }, null)))).toBe(401);
		// Only a deleted company: nobody matches; the editor marks the condition itself.
		const gone = await countPost(actionEvent('/count', seg, { rules: JSON.stringify({ match: 'all', rules: [{ field: 'company_id', op: 'is', value: '4', invalid: 'deleted_company' }] }) }));
		expect(await gone.json()).toEqual({ count: 0 });
		const bad = await countPost(actionEvent('/count', seg, { rules: JSON.stringify({ match: 'all', rules: [{ field: 'tag', op: 'has', value: '' }] }) }));
		expect(bad.status).toBe(400);
		expect(((await bad.json()) as { error: string }).error).toMatch(/not finished/);
		const list = await group('List', 'list');
		expect(await status(countPost(actionEvent('/count', list, { rules })))).toBe(404);
	});

	it('refuses an oversized body by content-length before reading it (413)', async () => {
		const seg = await group('Web', 'segment');
		const ev = actionEvent('/count', seg, {});
		let read = false;
		ev.request = {
			headers: new Headers({ 'content-length': String(SEGMENT_RULES_MAX_CHARS * 10) }),
			formData: async () => {
				read = true;
				return new FormData();
			}
		};
		expect(await status(countPost(ev))).toBe(413);
		expect(read).toBe(false);
	});
});

describe('live count helper (#826)', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	/** A fetcher whose answers the test releases by hand, in any order. */
	function manualFetcher() {
		const calls: { body: string; signal: AbortSignal; resolve: (v: { count: number } | { error: string }) => void }[] = [];
		const fetcher: CountFetcher = (body, signal) => new Promise((resolve) => calls.push({ body, signal, resolve }));
		return { calls, fetcher };
	}
	function track() {
		const states: LiveCountState[] = [];
		return { states, onChange: (s: LiveCountState) => states.push(s), last: () => states[states.length - 1] };
	}

	it('waits for the pause, and only the last change is sent', async () => {
		vi.useFakeTimers();
		const { calls, fetcher } = manualFetcher();
		const t = track();
		const c = createLiveCounter({ fetcher, onChange: t.onChange, delay: 400 });
		c.schedule('a');
		await vi.advanceTimersByTimeAsync(200);
		c.schedule('b');
		await vi.advanceTimersByTimeAsync(399);
		expect(calls).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(calls.map((x) => x.body)).toEqual(['b']);
		calls[0]!.resolve({ count: 7 });
		await vi.advanceTimersByTimeAsync(0);
		expect(t.last()).toEqual({ count: 7, error: '', counting: false });
	});

	it("a later request's answer wins over an earlier, slower one", async () => {
		vi.useFakeTimers();
		const { calls, fetcher } = manualFetcher();
		const t = track();
		const c = createLiveCounter({ fetcher, onChange: t.onChange, delay: 400 });
		c.schedule('first');
		await vi.advanceTimersByTimeAsync(400);
		c.schedule('second');
		await vi.advanceTimersByTimeAsync(400);
		expect(calls.map((x) => x.body)).toEqual(['first', 'second']);
		expect(calls[0]!.signal.aborted).toBe(true);
		calls[1]!.resolve({ count: 2 });
		await vi.advanceTimersByTimeAsync(0);
		calls[0]!.resolve({ count: 1 }); // the slow, older answer arrives last
		await vi.advanceTimersByTimeAsync(0);
		expect(t.last()).toEqual({ count: 2, error: '', counting: false });
		expect(t.states.some((s) => s.count === 1)).toBe(false);
	});

	it('an aborted request never updates the state', async () => {
		vi.useFakeTimers();
		const { calls, fetcher } = manualFetcher();
		const t = track();
		const c = createLiveCounter({ fetcher, onChange: t.onChange, delay: 400 });
		c.schedule('a');
		await vi.advanceTimersByTimeAsync(400);
		const before = t.states.length;
		c.dispose();
		expect(calls[0]!.signal.aborted).toBe(true);
		calls[0]!.resolve({ count: 99 });
		await vi.advanceTimersByTimeAsync(1000);
		expect(t.states.length).toBe(before);

		// Clearing the conditions aborts the request in flight too; its late failure changes nothing.
		const m = manualFetcher();
		const t2 = track();
		const failing: CountFetcher = async (body, signal) => {
			const v = await m.fetcher(body, signal);
			if (signal.aborted) throw new Error('aborted');
			return v;
		};
		const c2 = createLiveCounter({ fetcher: failing, onChange: t2.onChange, delay: 400 });
		c2.schedule('a');
		await vi.advanceTimersByTimeAsync(400);
		c2.schedule(null);
		await vi.advanceTimersByTimeAsync(400);
		expect(m.calls[0]!.signal.aborted).toBe(true);
		m.calls[0]!.resolve({ count: 5 });
		await vi.advanceTimersByTimeAsync(0);
		expect(t2.last()).toEqual({ count: null, error: '', counting: false });
		expect(t2.states.some((s) => s.error === COUNT_FAILED)).toBe(false);
	});

	it('shows the reason when the count is refused', async () => {
		vi.useFakeTimers();
		const { calls, fetcher } = manualFetcher();
		const t = track();
		const c = createLiveCounter({ fetcher, onChange: t.onChange, delay: 400 });
		c.schedule('x');
		await vi.advanceTimersByTimeAsync(400);
		calls[0]!.resolve({ error: 'Condition 1 is not finished.' });
		await vi.advanceTimersByTimeAsync(0);
		expect(t.last()).toEqual({ count: null, error: 'Condition 1 is not finished.', counting: false });
	});
});

describe('appendRule limits (#826)', () => {
	it('refuses past the editor maximum and past the length limit', () => {
		const full = { match: 'all' as const, rules: Array.from({ length: SEGMENT_RULES_MAX }, () => SOURCE_IS('web')) };
		const r = appendRule(full, SOURCE_IS('x'));
		expect(r.ok ? '' : r.error).toMatch(new RegExp(`most it can have is ${SEGMENT_RULES_MAX}`));
		const almost = { match: 'all' as const, rules: Array.from({ length: SEGMENT_RULES_MAX - 1 }, () => SOURCE_IS('web')) };
		const ok = appendRule(almost, SOURCE_IS('x'));
		expect(ok.ok).toBe(true);
		if (ok.ok) expect(checkSegmentRules(JSON.stringify(ok.rules)).ok).toBe(true);
		const long = { match: 'all' as const, rules: [SOURCE_IS('w'.repeat(SEGMENT_RULES_MAX_CHARS - 60))] };
		const r2 = appendRule(long, SOURCE_IS('x'.repeat(100)));
		expect(r2.ok ? '' : r2.error).toMatch(/too long to save/);
	});
});

describe('back to hand-picked (#826)', () => {
	it('keeps the people who match now as members and removes the rules', async () => {
		const a = await contact('a@ourco.example', 'web');
		const b = await contact('b@ourco.example', 'web');
		const old = await contact('old@ourco.example', 'import');
		const seg = await group('Web', 'segment', { match: 'all', rules: [SOURCE_IS('web')] });
		await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(seg, old).run();
		const res = (await actions.clearRules!(actionEvent('?/clearRules', seg, {}))) as any;
		expect(res.rulesCleared).toBe(2);
		expect(await storedRules(seg)).toBeNull();
		const rows = await db.prepare('SELECT contact_id FROM list_members WHERE list_id = ? ORDER BY contact_id').bind(seg).all<{ contact_id: number }>();
		expect(rows.results.map((r) => r.contact_id)).toEqual([a, b]);
		const again = (await actions.clearRules!(actionEvent('?/clearRules', seg, {}))) as any;
		expect(again.status).toBe(400);
	});

	it('enrolls nobody, even when the segment starts an active automation', async () => {
		await contact('a@ourco.example', 'web');
		await contact('b@ourco.example', 'web');
		const seg = await group('Web', 'segment', { match: 'all', rules: [SOURCE_IS('web')] });
		const auto = (await one<{ id: number }>("INSERT INTO automations (name, status, trigger_type, trigger_list_id) VALUES ('Welcome', 'active', 'list_added', ?) RETURNING id", seg)).id;
		await syncLegacyTrigger(db, auto);
		const res = (await actions.clearRules!(actionEvent('?/clearRules', seg, {}))) as any;
		expect(res.rulesCleared).toBe(2);
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?', auto)).n).toBe(0);
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_pending_triggers WHERE automation_id = ?', auto)).n).toBe(0);
	});
});

describe('create with rules from Contacts (#826)', () => {
	async function create(fields: Record<string, string>) {
		const url = new URL('https://app.test/contacts?/createGroup');
		return await contactsActions.createGroup!({ platform: { env }, url, locals: { user: member }, request: new Request(url, { method: 'POST', body: form(fields) }) } as any);
	}

	it('"Build with rules" redirects to the new segment with the editor open', async () => {
		const e = await thrown(create({ kind: 'segment', name: 'VIP', build: 'rules' }));
		const id = (await one<{ id: number }>("SELECT id FROM lists WHERE name = 'VIP' AND kind = 'segment'")).id;
		expect(e?.status).toBe(303);
		expect(e?.location).toBe(`/lists/${id}?rules=open`);
		expect((await runLoad(id, '?rules=open')).openRules).toBe(true);
		expect((await runLoad(id)).openRules).toBe(false);
	});

	it('"Pick people by hand" stays on Contacts with the banner', async () => {
		const res = (await create({ kind: 'segment', name: 'Hand', build: 'hand' })) as any;
		expect(res.groupCreated.kind).toBe('segment');
		expect(await storedRules(res.groupCreated.id)).toBeNull();
	});

	it('the New segment modal offers both choices', () => {
		expect(contactsPage).toContain('Pick people by hand');
		expect(contactsPage).toContain('Build with rules');
	});
});

describe('rename and delete on the group page (#826)', () => {
	it('renames with the shared rules', async () => {
		const t = await group('hot', 'tag');
		await group('warm', 'tag');
		const clash = (await actions.renameGroup!(actionEvent('?/renameGroup', t, { name: 'Warm' }))) as any;
		expect(clash.status).toBe(400);
		const ok = (await actions.renameGroup!(actionEvent('?/renameGroup', t, { name: 'very hot' }))) as any;
		expect(ok.renameOk).toBe('very hot');
		expect((await one<{ name: string }>('SELECT name FROM lists WHERE id = ?', t)).name).toBe('very hot');
	});

	it('deletes a small group and lands on its kind page', async () => {
		const l = await group('Small', 'list');
		const e = await thrown(actions.deleteGroup!(actionEvent('?/deleteGroup', l, {})) as Promise<unknown>);
		expect(e?.status).toBe(303);
		expect(e?.location).toBe('/groups/list?deleted=Small');
		expect(await exists(l)).toBe(false);
	});

	it('needs typed delete above the member limit, as on /groups/[kind]', async () => {
		const l = await group('Big', 'list');
		const ids: number[] = [];
		for (let i = 0; i <= DELETE_CONFIRM_MEMBERS; i++) ids.push(await contact(`p${i}@ourco.example`, 'import'));
		await db
			.prepare('INSERT INTO list_members (list_id, contact_id) SELECT ?, value FROM json_each(?)')
			.bind(l, JSON.stringify(ids))
			.run();
		expect((await planGroupDelete(db, [l], 'list')).needsTyped).toBe(true);
		expect((await runLoad(l)).manage.needsTyped).toBe(true);
		const refused = (await actions.deleteGroup!(actionEvent('?/deleteGroup', l, {}))) as any;
		expect(refused.status).toBe(400);
		expect(await exists(l)).toBe(true);
		const e = await thrown(actions.deleteGroup!(actionEvent('?/deleteGroup', l, { confirm: 'delete' })) as Promise<unknown>);
		expect(e?.status).toBe(303);
		expect(await exists(l)).toBe(false);
	});

	it('needs typed delete when an automation starts from it, and pauses it', async () => {
		const t = await group('trigger-tag', 'tag');
		const auto = (await one<{ id: number }>("INSERT INTO automations (name, status, trigger_type, trigger_list_id) VALUES ('Nurture', 'active', 'list_added', ?) RETURNING id", t)).id;
		await syncLegacyTrigger(db, auto);
		const draft = (await one<{ id: number }>("INSERT INTO automations (name, status, trigger_type, trigger_list_id) VALUES ('Later', 'draft', 'list_added', ?) RETURNING id", t)).id;
		await syncLegacyTrigger(db, draft);
		const manage = (await runLoad(t)).manage;
		expect(manage.automations).toEqual(['Later', 'Nurture']);
		// Only the active one is paused; the draft just loses its trigger.
		expect(manage.pausing).toEqual(['Nurture']);
		expect(manage.unlinking).toEqual(['Later']);
		const refused = (await actions.deleteGroup!(actionEvent('?/deleteGroup', t, {}))) as any;
		expect(refused.status).toBe(400);
		await thrown(actions.deleteGroup!(actionEvent('?/deleteGroup', t, { confirm: 'delete' })) as Promise<unknown>);
		expect(await exists(t)).toBe(false);
		expect((await one<{ status: string }>('SELECT status FROM automations WHERE id = ?', auto)).status).toBe('paused');
		expect((await one<{ status: string }>('SELECT status FROM automations WHERE id = ?', draft)).status).toBe('draft');
	});

	it('/groups/[kind] uses the same confirmation rule', async () => {
		const t = await group('trigger-tag', 'tag');
		const auto = (await one<{ id: number }>("INSERT INTO automations (name, status, trigger_type, trigger_list_id) VALUES ('Flow', 'active', 'list_added', ?) RETURNING id", t)).id;
		await syncLegacyTrigger(db, auto);
		const url = new URL('https://app.test/groups/tag?/delete');
		const ev = (fields: Record<string, string>) =>
			({ platform: { env }, params: { kind: 'tag' }, url, locals: { user: member }, request: new Request(url, { method: 'POST', body: form(fields) }) }) as any;
		const refused = (await groupsActions.delete!(ev({ id: String(t) }))) as any;
		expect(refused.data.bulkError).toMatch(/Type “delete”/);
		const ok = (await groupsActions.delete!(ev({ id: String(t), confirm: 'delete' }))) as any;
		expect(ok.bulkMessage).toContain('Paused Flow');
	});

	it('refuses a group a campaign was sent to, and offers nothing for a company', async () => {
		const l = await group('Sent', 'list');
		await db.prepare("INSERT INTO campaigns (subject, body_md, body_html, from_email, status, list_id) VALUES ('Hi', 'x', 'x', 'me@ourco.example', 'sent', ?)").bind(l).run();
		expect((await runLoad(l)).manage.deleteBlock).toMatch(/campaign/);
		const res = (await actions.deleteGroup!(actionEvent('?/deleteGroup', l, { confirm: 'delete' }))) as any;
		expect(res.status).toBe(400);
		expect(res.data.deleteError).toBe('Can\'t delete “Sent”: sent to by 1 campaign.');
		expect(await exists(l)).toBe(true);
		const co = await group('Acme', 'company');
		expect((await runLoad(co)).manage.manageable).toBe(false);
	});
});

describe('"Deleted" note on /groups/[kind] (#826)', () => {
	const at = (path: string) => new URL(`https://app.test${path}`);

	it('shows on arrival from the redirect and survives the shallow strip', () => {
		// The delete's redirect is a client-side goto (type "goto", not "enter"): the note is read from it.
		const arrived = deletedNoteAfter(null, { shallow: false, to: { url: at('/groups/segment?deleted=VIP%20list&x=1') } });
		expect(arrived).toBe('VIP list');
		const stripped = withoutDeleted(at('/groups/segment?deleted=VIP%20list&x=1'));
		expect(stripped?.pathname + (stripped?.search ?? '')).toBe('/groups/segment?x=1');
		expect(deletedNoteAfter(arrived, { shallow: true, to: { url: stripped! } })).toBe('VIP list');
	});

	it('is gone on the next real navigation, and there is nothing to strip without it', () => {
		expect(deletedNoteAfter('VIP list', { shallow: false, to: { url: at('/groups/tag') } })).toBeNull();
		expect(withoutDeleted(at('/groups/segment?x=1'))).toBeNull();
		expect(deletedParam(at('/groups/segment?deleted=%20%20'))).toBeNull();
		expect(deletedParam(at(`/groups/segment?deleted=${'n'.repeat(80)}`))).toHaveLength(60);
	});
});
