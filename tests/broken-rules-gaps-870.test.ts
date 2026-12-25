// #870: the gaps the #864 review found on main, closed. Each one only makes a broken rule do less
// (refused, held, paused, frozen or not counted), never more. Real D1 rows. Nothing here sends:
// the provider is stubbed and the send tests assert no batch and no recipients.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { checkSegmentRules, compileSegment, type SegmentRules } from '../src/lib/server/segment-query';
import {
	AUDIENCE_DEAD_MESSAGE,
	AUDIENCE_HELD_MESSAGE,
	audienceProblem,
	brokenCause,
	CONDITION_UNREADABLE,
	ENROLL_GROUP_BROKEN_MESSAGE,
	invalidNotText,
	loadRuleHealth,
	UNREADABLE_LABEL
} from '../src/lib/server/rule-health';
import { enrollFromList, entryBlockedCount, listEnrollPreview, processEnrollQueue } from '../src/lib/server/automation-enroll';
import { enrollSkipReason } from '../src/lib/server/enroll-reason';
import { enroll, tick } from '../src/lib/server/automations';
import { activationProblems } from '../src/lib/server/automation-bulk';
import { UNREADABLE_STEP_PROBLEM } from '../src/lib/server/automation-write';
import { handPickedProblem, mergeGroups, storedIdOf } from '../src/lib/server/groups-bulk';
import { contactWriteTriggerNotes, newContactTriggerNotes } from '../src/lib/server/ai/tools/trigger-guard';
import { POST as countPost } from '../src/routes/lists/[id]/count/+server';
import { cannotCountText, postRulesCount } from '../src/lib/live-count';
import { conditionUnreadableFrozen } from '../src/lib/server/scoring/engine';
import { createScore } from '../src/lib/server/scoring/store';
import { validateScore } from '../src/lib/scoring';
import { load as scoringLoad } from '../src/routes/settings/scoring/[id]/+page.server';
import { skipWait } from '../src/lib/server/skip-wait';
import { writeAudience } from '../src/lib/server/campaign-audience';
import { processScheduledCampaigns } from '../src/lib/server/scheduled';
import { UNSUB_PLACEHOLDER } from '../src/lib/server/email';
import { actions as contactActions } from '../src/routes/contacts/+page.server';
import { actions as listActions } from '../src/routes/lists/[id]/+page.server';
import { actions as automationActions } from '../src/routes/automations/[id]/+page.server';
import { syncLegacyTrigger } from './legacy-trigger';
import automationPage from '../src/routes/automations/[id]/+page.svelte?raw';
import contactsPage from '../src/routes/contacts/+page.svelte?raw';
import listPage from '../src/routes/lists/[id]/+page.svelte?raw';
import dashboardPage from '../src/routes/+page.svelte?raw';
import scoringPage from '../src/routes/settings/scoring/[id]/+page.svelte?raw';

const db = (env as any).DB as D1Database;
// One fixed clock for the whole file.
const NOW = new Date(Date.UTC(2026, 11, 1, 12, 0, 0));
const BATCH_URL = 'https://api.postmarkapp.com/email/batch';
const cfg = { token: 't', secret: 's', baseUrl: 'https://app.test', stream: 'broadcast' };
const SUBSCRIBED = { field: 'subscribed', op: 'yes' };
const QUEUE_KEY = 'automation_enroll_queue';

let batches: unknown[] = [];

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	batches = [];
	vi.stubGlobal('fetch', async (u: string | URL | Request, init?: RequestInit) => {
		if (String(u) === BATCH_URL) {
			const msgs = JSON.parse(String(init?.body)) as { To: string }[];
			batches.push(msgs);
			return Response.json(msgs.map((m, i) => ({ ErrorCode: 0, Message: 'OK', MessageID: `mid-${i}`, To: m.To })));
		}
		return new Response('ok', { status: 200 });
	});
	// Children before parents.
	await db.batch([
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM campaign_audiences'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('DELETE FROM trigger_segment_members'),
		db.prepare('DELETE FROM trigger_segment_state'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM automation_status_history'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM automation_labels'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM score_change_events'),
		db.prepare('DELETE FROM contact_scores'),
		db.prepare('DELETE FROM score_points'),
		db.prepare('DELETE FROM score_rules'),
		db.prepare('DELETE FROM score_defs WHERE is_default = 0'),
		db.prepare('DELETE FROM app_state WHERE key = ?').bind(QUEUE_KEY),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts')
	]);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

let seq = 0;
async function one<R>(sql: string, ...binds: unknown[]): Promise<R> {
	return (await db.prepare(sql).bind(...binds).first<R>())!;
}
const idOf = async (sql: string, ...binds: unknown[]) => (await one<{ id: number }>(sql, ...binds)).id;
const contact = (email: string) => idOf('INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id', email);
const list = (name: string, kind = 'list') => idOf('INSERT INTO lists (name, kind) VALUES (?, ?) RETURNING id', name, kind);
const segment = (rules: unknown, name = `Seg ${++seq}`) => idOf("INSERT INTO lists (name, kind, rules) VALUES (?, 'segment', ?) RETURNING id", name, JSON.stringify(rules));
const join = (listId: number, ...contacts: number[]) =>
	db.batch(contacts.map((c) => db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(listId, c)));
const count = async (table: string) => (await one<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)).n;
const status = async (aid: number) => (await one<{ status: string }>('SELECT status FROM automations WHERE id = ?', aid)).status;
const labels = async (aid: number) =>
	(await db.prepare('SELECT label FROM automation_labels WHERE automation_id = ? ORDER BY label').bind(aid).all<{ label: string }>()).results.map((r) => r.label);
/** An active automation with one tag step (it sends nothing). */
async function activeAutomation(entryRules: unknown = null): Promise<number> {
	const aid = await idOf(
		"INSERT INTO automations (name, status, trigger_type, entry_rules) VALUES (?, 'active', 'manual', ?) RETURNING id",
		`Auto ${++seq}`,
		entryRules ? JSON.stringify(entryRules) : null
	);
	await db.prepare("INSERT INTO automation_steps (automation_id, position, type, tag_action, tag_name, subject, body_md, from_email) VALUES (?, 0, 'tag', 'add', 'in', '', '', '')").bind(aid).run();
	return aid;
}
/** Make every active pass due at the pinned clock. */
const due = () => db.prepare("UPDATE automation_enrollments SET next_run_at = '2026-12-01 11:00:00', claimed_until = NULL WHERE status = 'active'").run();
async function makeScore(): Promise<number> {
	const v = validateScore({ name: `Fit ${++seq}`, decay_mode: 'none', bands: '[{"label":"Hot","min":50}]' });
	if (!v.ok) throw new Error(v.error);
	const r = await createScore(db, v.value);
	if (!r.ok) throw new Error(r.error);
	return r.id;
}
function countEvent(listId: number, rules: string) {
	const url = new URL(`https://app.test/lists/${listId}/count`);
	const fd = new FormData();
	fd.set('rules', rules);
	return {
		platform: { env },
		params: { id: String(listId) },
		url,
		locals: { user: { id: 2, role: 'member' } },
		request: new Request(url, { method: 'POST', body: fd })
	} as any;
}

describe('#870 1: enrolling by hand from a broken segment is refused', () => {
	it('the preview, the enroll and the queued rest refuse a broken segment; a healthy one is unchanged', async () => {
		const [a, b] = [await contact('a@hand.example'), await contact('b@hand.example')];
		const aid = await activeAutomation();
		// "any": the unfinished rule matches nobody, the other still matches both. Broken all the same.
		const broken = await segment({ match: 'any', rules: [{ field: 'tag', op: 'not', value: '' }, SUBSCRIBED] }, 'Broken');
		expect((await loadRuleHealth(db)).brokenGroup(broken)).toBe(true);

		expect(await listEnrollPreview(db, aid, broken)).toEqual({ ok: false, status: 400, error: ENROLL_GROUP_BROKEN_MESSAGE });
		expect(await enrollFromList(db, aid, broken)).toEqual({ ok: false, status: 400, error: ENROLL_GROUP_BROKEN_MESSAGE });
		expect(await enrollFromList(db, aid, broken, { activation: true })).toEqual({ ok: false, status: 400, error: ENROLL_GROUP_BROKEN_MESSAGE });
		expect(await count('automation_enrollments')).toBe(0);

		// A job queued before the segment broke is dropped: nobody is enrolled.
		await db
			.prepare("INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, datetime('now'))")
			.bind(QUEUE_KEY, JSON.stringify([{ automation_id: aid, list_id: broken, after_id: 0 }]))
			.run();
		expect(await processEnrollQueue(db)).toEqual({ jobs: 1, enrolled: 0, skipped: 0, remaining: 0 });
		expect(await db.prepare('SELECT value FROM app_state WHERE key = ?').bind(QUEUE_KEY).first()).toBeNull();
		expect(await count('automation_enrollments')).toBe(0);

		// The same segment, fixed: enrolled as before.
		const healthy = await segment({ match: 'any', rules: [SUBSCRIBED] }, 'Healthy');
		expect(await listEnrollPreview(db, aid, healthy)).toMatchObject({ ok: true, eligible: 2, will_enroll: 2 });
		expect(await enrollFromList(db, aid, healthy)).toMatchObject({ ok: true, enrolled: 2 });
		expect((await db.prepare('SELECT contact_id FROM automation_enrollments ORDER BY contact_id').all<{ contact_id: number }>()).results.map((r) => r.contact_id)).toEqual(
			[a, b].sort((x, y) => x - y)
		);
		expect(batches).toEqual([]);
	});

	it('a hand-picked list is never refused (it has no rules)', async () => {
		const a = await contact('a@picked.example');
		const aid = await activeAutomation();
		const picked = await list('Picked');
		await join(picked, a);
		expect(await listEnrollPreview(db, aid, picked)).toMatchObject({ ok: true, eligible: 1 });
	});
});

describe('#870 2: a deleted mark that is not text makes its segment broken', () => {
	for (const invalid of [1, true, { kind: 'x' }, ['deleted_list']]) {
		it(`invalid: ${JSON.stringify(invalid)}`, async () => {
			const rule = { field: 'tag', op: 'not', value: 'VIP', invalid };
			expect(invalidNotText(rule)).toBe(true);
			// It already matched nobody.
			expect(compileSegment({ match: 'all', rules: [rule] } as unknown as SegmentRules).sql).toContain('(0=1)');
			const seg = await segment({ match: 'all', rules: [rule] });
			const health = await loadRuleHealth(db);
			expect(health.brokenSegments.has(seg)).toBe(true);
			expect(brokenCause(health, seg)).toMatchObject({ unreadable: true, matchAll: true });
			expect(await audienceProblem(db, { include: [], exclude: [seg] }, health)).toBe(AUDIENCE_DEAD_MESSAGE);
			// Never saved as a live rule.
			const check = checkSegmentRules(JSON.stringify({ match: 'all', rules: [SUBSCRIBED, rule] }));
			expect(check).toEqual({ ok: false, error: 'Condition 2 could not be read.', unreadable: true });
		});
	}

	it('a falsy mark or a text mark reads as before', async () => {
		expect(invalidNotText({ field: 'subscribed', op: 'yes', invalid: false })).toBe(false);
		expect(invalidNotText({ field: 'subscribed', op: 'yes', invalid: 0 })).toBe(false);
		expect(invalidNotText({ field: 'list', op: 'in', value: '5', invalid: 'deleted_list' })).toBe(false);
		expect(invalidNotText(null)).toBe(false);
		const fine = await segment({ match: 'all', rules: [{ field: 'subscribed', op: 'yes', invalid: false }] });
		expect((await loadRuleHealth(db)).brokenSegments.has(fine)).toBe(false);
	});

	it('used as an exclusion, the scheduled send is held: zero recipients, zero messages', async () => {
		const [a, b] = [await contact('a@excl.example'), await contact('b@excl.example')];
		const newsletter = await list('Newsletter');
		await join(newsletter, a, b);
		const seg = await segment({ match: 'all', rules: [{ field: 'tag', op: 'has', value: 'VIP', invalid: 1 }] }, 'Odd mark');
		const scheduled = await idOf(
			`INSERT INTO campaigns (subject, body_md, body_html, body_text, from_email, status, scheduled_at)
			 VALUES ('Spring', 'x', ?, ?, 'alan@ourco.example', 'scheduled', '2026-12-01 11:00:00') RETURNING id`,
			`<p>x <a href="${UNSUB_PLACEHOLDER}">Unsubscribe</a></p>`,
			`x\n\nUnsubscribe: ${UNSUB_PLACEHOLDER}`
		);
		await writeAudience(db, scheduled, { include: [newsletter], exclude: [seg] });
		expect(await processScheduledCampaigns(db, cfg)).toEqual({ fired: 0, failed: 0, held: 1 });
		expect(await one('SELECT status, held_reason, error FROM campaigns WHERE id = ?', scheduled)).toEqual({
			status: 'scheduled',
			held_reason: 'audience',
			error: AUDIENCE_HELD_MESSAGE
		});
		expect(await count('recipients')).toBe(0);
		expect(batches).toEqual([]);
	});
});

describe('#870 3: a merge leaves a list stored as a list of ids naming nothing', () => {
	it('in a rules wait, a scoring condition and a segment; a text id is still rewritten', async () => {
		const [from, into] = [await list('From'), await list('Into')];
		const asArray = { field: 'list', op: 'in', value: [from] };
		const asText = { field: 'list', op: 'in', value: String(from) };
		const rules = { match: 'all', rules: [asArray, asText] };
		const aid = await idOf("INSERT INTO automations (name, status) VALUES ('Wait', 'draft') RETURNING id");
		const wait = await idOf(
			"INSERT INTO automation_steps (automation_id, position, type, wait_config, subject, body_md, from_email) VALUES (?, 0, 'wait', ?, '', '', '') RETURNING id",
			aid,
			JSON.stringify({ mode: 'rules', rules })
		);
		const s = await makeScore();
		const rule = await idOf("INSERT INTO score_rules (score_id, kind, rules, points) VALUES (?, 'condition', ?, 5) RETURNING id", s, JSON.stringify(rules));
		const seg = await segment(rules, 'Stored');

		const r = await mergeGroups(db, { intoId: into }, [from], 'list');
		expect(r.ok).toBe(true);
		const merged = [asArray, { ...asText, value: String(into) }];
		const waitAfter = JSON.parse((await one<{ v: string }>('SELECT wait_config AS v FROM automation_steps WHERE id = ?', wait)).v);
		expect(waitAfter.rules.rules).toEqual(merged);
		expect(JSON.parse((await one<{ v: string }>('SELECT rules AS v FROM score_rules WHERE id = ?', rule)).v).rules).toEqual(merged);
		expect(JSON.parse((await one<{ v: string }>('SELECT rules AS v FROM lists WHERE id = ?', seg)).v).rules).toEqual(merged);
	});

	// The merge check reads ids as the rewrite does: a list of ids names no group, so a set holding one
	// beside a text rule names only one of the merged groups and the merge goes ahead.
	for (const direction of ['A into B', 'B into A'] as const) {
		it(`a list-of-ids rule beside a text "not in" rule does not count as naming both (${direction})`, async () => {
			const [A, B] = [await list(`A ${++seq}`), await list(`B ${++seq}`)];
			const [from, into] = direction === 'A into B' ? [A, B] : [B, A];
			const asArray = { field: 'list', op: 'in', value: [A] };
			const asText = { field: 'list', op: 'not', value: String(B) };
			const rules = { match: 'all', rules: [asArray, asText] };
			const seg = await segment(rules, `Both ${direction}`);
			const aid = await idOf("INSERT INTO automations (name, status) VALUES (?, 'draft') RETURNING id", `Wait ${++seq}`);
			const wait = await idOf(
				"INSERT INTO automation_steps (automation_id, position, type, wait_config, subject, body_md, from_email) VALUES (?, 0, 'wait', ?, '', '', '') RETURNING id",
				aid,
				JSON.stringify({ mode: 'rules', rules })
			);

			const r = await mergeGroups(db, { intoId: into }, [from], 'list');
			expect(r.ok).toBe(true);
			// The text rule names the survivor, as a normal merge leaves it (B: unchanged; A: rewritten from B).
			const expected = [asArray, { ...asText, value: String(into) }];
			const segAfter = JSON.parse((await one<{ v: string }>('SELECT rules AS v FROM lists WHERE id = ?', seg)).v).rules;
			const waitAfter = JSON.parse((await one<{ v: string }>('SELECT wait_config AS v FROM automation_steps WHERE id = ?', wait)).v).rules.rules;
			for (const after of [segAfter, waitAfter]) {
				expect(after).toEqual(expected);
				expect(after[0].value).toEqual([A]);
				expect(after.some((x: { invalid?: unknown }) => 'invalid' in x)).toBe(false);
			}
		});
	}

	it('storedIdOf reads only text or a finite number', () => {
		expect(storedIdOf('12')).toBe(12);
		expect(storedIdOf(12)).toBe(12);
		expect(storedIdOf([12])).toBeNull();
		expect(storedIdOf({ id: 12 })).toBeNull();
		expect(storedIdOf(true)).toBeNull();
		expect(storedIdOf(null)).toBeNull();
	});
});

describe('#870 4: the assistant trigger notes skip an entry that is not a condition', () => {
	it('null, a word and a number in a trigger segment: no error, the readable rule still asks', async () => {
		const a = await contact('a@guard.example');
		for (const junk of [null, 'tag', 5]) {
			const seg = await segment({ match: 'all', rules: [junk, { field: 'tag', op: 'has', value: 'VIP' }] });
			const aid = await idOf("INSERT INTO automations (name, status) VALUES (?, 'active') RETURNING id", `Guard ${++seq}`);
			const t = await idOf("INSERT INTO automation_triggers (automation_id, position, trigger_type, trigger_list_id) VALUES (?, 0, 'list_added', ?) RETURNING id", aid, seg);
			const notes = await contactWriteTriggerNotes(db, [a], { tags: ['VIP'] });
			expect(notes.length, JSON.stringify(junk)).toBe(1);
			expect(Array.isArray(await newContactTriggerNotes(db, { tags: ['VIP'], listIds: [], company: false }))).toBe(true);
			await db.prepare('DELETE FROM automation_triggers WHERE id = ?').bind(t).run();
		}
	});
});

describe('#870 5: the live count says it cannot count yet', () => {
	it('200 with a plain line for an entry that could not be read; an unfinished rule is still a 400', async () => {
		const seg = await segment({ match: 'all', rules: [SUBSCRIBED] });
		const res = await countPost(countEvent(seg, JSON.stringify({ match: 'all', rules: [SUBSCRIBED, null] })));
		expect(res.status).toBe(200);
		const body = (await res.json()) as { count: unknown; cannotCount: string };
		expect(body.count).toBeNull();
		expect(body.cannotCount).toBe("Can't count yet: condition 2 could not be read. Remove it or set it again to see who matches.");
		expect(cannotCountText('Condition 2 could not be read.')).toBe(body.cannotCount);
		const bad = await countPost(countEvent(seg, JSON.stringify({ match: 'all', rules: [{ field: 'tag', op: 'has', value: '' }] })));
		expect(bad.status).toBe(400);
	});

	it('the page fetcher shows that line', async () => {
		const fetcher = postRulesCount(
			() => '/lists/1/count',
			(async () => Response.json({ count: null, cannotCount: 'Can\'t count yet: condition 1 could not be read. Remove it or set it again to see who matches.' })) as unknown as typeof fetch
		);
		expect(await fetcher('{}', new AbortController().signal)).toEqual({ error: "Can't count yet: condition 1 could not be read. Remove it or set it again to see who matches." });
	});
});

describe('#870 6: turning such a segment hand-picked says what is wrong', () => {
	it('could not be read, or is not finished; never "uses something that was deleted"', async () => {
		const nullEntry = await segment({ match: 'all', rules: [SUBSCRIBED, null] });
		expect(await handPickedProblem(db, nullEntry)).toMatch(/condition 2 could not be read/);
		const notText = await segment({ match: 'all', rules: [{ field: 'tag', op: 'has', value: ['VIP'] }] });
		expect(await handPickedProblem(db, notText)).toMatch(/condition 1 could not be read/);
		const oddMark = await segment({ match: 'all', rules: [{ field: 'tag', op: 'has', value: 'VIP', invalid: 1 }] });
		expect(await handPickedProblem(db, oddMark)).toMatch(/condition 1 could not be read/);
		const word = await segment({ match: 'all', rules: ['tag'] });
		expect(await handPickedProblem(db, word)).toMatch(/condition 1 is not finished/);
		for (const id of [nullEntry, notText, oddMark, word]) expect(await handPickedProblem(db, id)).not.toMatch(/deleted/);
		expect(await handPickedProblem(db, await segment({ match: 'all', rules: [SUBSCRIBED] }))).toBeNull();
	});
});

describe('#870 7: an automation can not be resumed past an unreadable condition', () => {
	it('a Condition step or a rules wait with such an entry is refused at activation; saved again, it is not', async () => {
		const aid = await idOf("INSERT INTO automations (name, status) VALUES ('Resume', 'paused') RETURNING id");
		const cond = await idOf(
			"INSERT INTO automation_steps (automation_id, position, type, gate_rules, subject, body_md, from_email) VALUES (?, 0, 'branch', ?, '', '', '') RETURNING id",
			aid,
			JSON.stringify({ match: 'any', rules: [SUBSCRIBED, null] })
		);
		const wait = await idOf(
			"INSERT INTO automation_steps (automation_id, position, type, wait_config, subject, body_md, from_email) VALUES (?, 1, 'wait', ?, '', '', '') RETURNING id",
			aid,
			JSON.stringify({ mode: 'rules', rules: { match: 'all', rules: ['tag'] }, timeout_seconds: 3600 })
		);
		const flagged = async () => (await activationProblems(db, aid)).filter((p) => p.message.endsWith(UNREADABLE_STEP_PROBLEM)).map((p) => p.step_id);
		expect((await flagged()).sort((x, y) => (x ?? 0) - (y ?? 0))).toEqual([cond, wait].sort((x, y) => x - y));
		await db.prepare('UPDATE automation_steps SET gate_rules = ? WHERE id = ?').bind(JSON.stringify({ match: 'any', rules: [SUBSCRIBED] }), cond).run();
		await db
			.prepare('UPDATE automation_steps SET wait_config = ? WHERE id = ?')
			.bind(JSON.stringify({ mode: 'rules', rules: { match: 'all', rules: [SUBSCRIBED] }, timeout_seconds: 3600 }), wait)
			.run();
		expect(await flagged()).toEqual([]);
		expect(UNREADABLE_STEP_PROBLEM).toBe('A condition here could not be read. Open the step, check its conditions and save.');
	});
});

describe('#870 8: the enroll previews agree with enroll()', () => {
	it('"any" contact conditions holding an unreadable entry: everyone blocked, reason "conditions", enroll takes nobody', async () => {
		const [a, b] = [await contact('a@agree.example'), await contact('b@agree.example')];
		const aid = await activeAutomation({ match: 'any', rules: [null, SUBSCRIBED] });
		expect(await entryBlockedCount(db, aid, [a, b])).toBe(2);
		expect(await enrollSkipReason(db, aid, a)).toBe('conditions');
		expect(await listEnrollPreview(db, aid, await segment({ match: 'all', rules: [SUBSCRIBED] }))).toMatchObject({ ok: true, eligible: 2, entry_blocked: 2, will_enroll: 0 });
		expect(await enroll(db, aid, [a, b])).toMatchObject({ enrolled: 0 });
		expect(await count('automation_enrollments')).toBe(0);

		// Healthy contact conditions read exactly as before.
		const fine = await activeAutomation({ match: 'any', rules: [SUBSCRIBED] });
		expect(await entryBlockedCount(db, fine, [a, b])).toBe(0);
		expect(await enrollSkipReason(db, fine, a)).toBeNull();
	});
});

describe('#870 9 and 10: the Dashboard header and the frozen scoring note', () => {
	it('the Needs attention header covers all three causes', () => {
		expect(dashboardPage).toContain('Needs attention: something uses a deleted list, tag or score, a condition that could not be read, or one that is not finished.');
	});

	it('a frozen condition shows a standing note on its row; a healthy one does not', async () => {
		const s = await makeScore();
		const frozen = await idOf("INSERT INTO score_rules (score_id, kind, rules, points) VALUES (?, 'condition', ?, 5) RETURNING id", s, JSON.stringify({ match: 'all', rules: [null, SUBSCRIBED] }));
		await idOf("INSERT INTO score_rules (score_id, kind, rules, points) VALUES (?, 'condition', ?, 5) RETURNING id", s, JSON.stringify({ match: 'all', rules: [SUBSCRIBED] }));
		// Made only of such entries: not frozen (as on main, it matches nobody).
		await idOf("INSERT INTO score_rules (score_id, kind, rules, points) VALUES (?, 'condition', ?, 5) RETURNING id", s, JSON.stringify({ match: 'all', rules: ['tag'] }));
		expect(conditionUnreadableFrozen(JSON.stringify({ match: 'all', rules: ['tag', SUBSCRIBED] }))).toBe(true);
		expect(conditionUnreadableFrozen(JSON.stringify({ match: 'all', rules: ['tag'] }))).toBe(false);
		expect(conditionUnreadableFrozen(null)).toBe(false);
		const data = (await scoringLoad({
			platform: { env },
			params: { id: String(s) },
			url: new URL(`https://app.test/settings/scoring/${s}`),
			locals: { user: { id: 1, role: 'admin' } }
		} as any)) as unknown as { frozenUnreadable: number[] };
		expect(data.frozenUnreadable).toEqual([frozen]);
		expect(scoringPage).toContain('Frozen: a condition here could not be read.');
	});
});

describe('#870 11: tests the #867 review left open', () => {
	const waitStep = (aid: number, rules: unknown) =>
		idOf(
			"INSERT INTO automation_steps (automation_id, position, type, wait_config, subject, body_md, from_email) VALUES (?, 0, 'wait', ?, '', '', '') RETURNING id",
			aid,
			JSON.stringify({ mode: 'rules', rules, timeout_seconds: 3600 })
		);
	const laneTag = (aid: number, parent: number, label: 'yes' | 'no') =>
		db
			.prepare(
				`INSERT INTO automation_steps (automation_id, position, type, tag_action, tag_name, subject, body_md, from_email, parent_step_id, branch_label)
				 VALUES (?, 0, 'tag', 'add', ?, '', '', '', ?, ?)`
			)
			.bind(aid, `went-${label}`, parent, label)
			.run();
	const laneEmail = (aid: number, parent: number, label: 'yes' | 'no') =>
		db
			.prepare(
				`INSERT INTO automation_steps (automation_id, position, type, subject, body_md, from_email, parent_step_id, branch_label)
				 VALUES (?, 0, 'email', 'Hello', 'Hello there', 'alan@ourco.example', ?, ?)`
			)
			.bind(aid, parent, label)
			.run();

	it('a rules wait made only of unreadable entries pauses (never met, never timed out)', async () => {
		const a = await contact('a@onlyjunk.example');
		const aid = await idOf("INSERT INTO automations (name, status) VALUES ('Only junk', 'active') RETURNING id");
		const wait = await waitStep(aid, { match: 'all', rules: ['tag', null, 5] });
		await laneTag(aid, wait, 'yes');
		await laneTag(aid, wait, 'no');
		await enroll(db, aid, [a]);
		// Long past its time limit: a decidable wait would take the time-out lane.
		await db.prepare("UPDATE automation_enrollments SET wait_started_at = '2026-11-01 00:00:00', wait_length_seconds = 3600").run();
		await due();
		await tick(db, cfg);
		expect(await one('SELECT status, current_step_id, last_error FROM automation_enrollments WHERE automation_id = ?', aid)).toEqual({
			status: 'active',
			current_step_id: wait,
			last_error: CONDITION_UNREADABLE
		});
		expect(await status(aid)).toBe('paused');
		expect(await labels(aid)).toEqual([UNREADABLE_LABEL]);
		expect(await count('automation_branch_hits')).toBe(0);
	});

	it('Skip this wait on such a wait pauses too: no lane taken', async () => {
		const a = await contact('a@skip.example');
		const aid = await idOf("INSERT INTO automations (name, status) VALUES ('Skip', 'active') RETURNING id");
		const wait = await waitStep(aid, { match: 'all', rules: ['tag', SUBSCRIBED] });
		await laneTag(aid, wait, 'yes');
		await laneTag(aid, wait, 'no');
		await enroll(db, aid, [a]);
		// Parked in the wait (started, wakes later), so it can be skipped.
		await db
			.prepare("UPDATE automation_enrollments SET wait_started_at = '2026-12-01 10:00:00', wait_length_seconds = 3600, next_run_at = '2026-12-03 00:00:00', claimed_until = NULL, attempts = 0")
			.run();
		const pid = (await one<{ id: number }>('SELECT id FROM automation_enrollments WHERE automation_id = ?', aid)).id;
		expect(await skipWait(db, pid, '@ourco-admin', {}, NOW)).toMatchObject({ ok: true });
		await tick(db, cfg);
		expect(await one('SELECT status, current_step_id, last_error FROM automation_enrollments WHERE id = ?', pid)).toEqual({
			status: 'active',
			current_step_id: wait,
			last_error: CONDITION_UNREADABLE
		});
		expect(await status(aid)).toBe('paused');
		expect(await count('automation_branch_hits')).toBe(0);
	});

	it('a Condition step with an email step in each lane: paused, nothing is sent, now or on the next tick', async () => {
		const a = await contact('a@lanes.example');
		const aid = await idOf("INSERT INTO automations (name, status) VALUES ('Lanes', 'active') RETURNING id");
		const cond = await idOf(
			"INSERT INTO automation_steps (automation_id, position, type, gate_rules, subject, body_md, from_email) VALUES (?, 0, 'branch', ?, '', '', '') RETURNING id",
			aid,
			JSON.stringify({ match: 'any', rules: [null, SUBSCRIBED] })
		);
		await laneEmail(aid, cond, 'yes');
		await laneEmail(aid, cond, 'no');
		expect((await enroll(db, aid, [a])).enrolled).toBe(1);
		await due();
		await tick(db, cfg);
		expect(await status(aid)).toBe('paused');
		expect(await one('SELECT current_step_id, last_error FROM automation_enrollments WHERE automation_id = ?', aid)).toEqual({ current_step_id: cond, last_error: CONDITION_UNREADABLE });
		await due();
		await tick(db, cfg);
		expect(await count('recipients')).toBe(0);
		expect(await count('automation_branch_hits')).toBe(0);
		expect(batches).toEqual([]);
	});
});

type Fields = Record<string, string | string[]>;
function formOf(fields: Fields): FormData {
	const fd = new FormData();
	for (const [k, v] of Object.entries(fields)) for (const one of Array.isArray(v) ? v : [v]) fd.append(k, one);
	return fd;
}
const contactsBulk = (fields: Fields) =>
	({ platform: { env }, locals: {}, request: new Request('https://app.test/contacts?/addToAutomation', { method: 'POST', body: formOf(fields) }) }) as any;
const listBulk = (listId: number, fields: Fields) =>
	({
		platform: { env },
		params: { id: String(listId) },
		locals: {},
		request: new Request(`https://app.test/lists/${listId}?/addToAutomation`, { method: 'POST', body: formOf(fields) })
	}) as any;
const passesOf = async (aid: number) =>
	(await db.prepare('SELECT contact_id FROM automation_enrollments WHERE automation_id = ? ORDER BY contact_id').bind(aid).all<{ contact_id: number }>()).results.map(
		(r) => r.contact_id
	);
/** "any": the unfinished rule matches nobody, the other still matches everyone subscribed. Broken. */
const BROKEN_RULES = { match: 'any', rules: [{ field: 'tag', op: 'not', value: '' }, SUBSCRIBED] };

describe('#870 review: the bulk bar refuses an "all matching" enroll through a broken segment', () => {
	it('on the broken segment\'s own page: refused, no enrolment rows; hand-ticked rows still enrol', async () => {
		const [a, b] = [await contact('a@bulkseg.example'), await contact('b@bulkseg.example')];
		const aid = await activeAutomation();
		const broken = await segment(BROKEN_RULES, 'Broken');
		const refused = await listActions.addToAutomation(listBulk(broken, { automation_id: String(aid), all: '1' }));
		expect(refused).toMatchObject({ status: 400, data: { bulkError: ENROLL_GROUP_BROKEN_MESSAGE } });
		expect(await count('automation_enrollments')).toBe(0);
		// The old field name for "all matching" is refused the same way.
		expect(await listActions.addToAutomation(listBulk(broken, { automation_id: String(aid), select_all: '1' }))).toMatchObject({ status: 400 });
		expect(await count('automation_enrollments')).toBe(0);

		// Rows ticked by hand are the owner's own pick: enrolled as on main.
		const ticked = await listActions.addToAutomation(listBulk(broken, { automation_id: String(aid), contact_ids: [String(a)] }));
		expect(ticked).toMatchObject({ affected: 1, bulkHref: `/automations/${aid}` });
		expect(await passesOf(aid)).toEqual([a]);
		expect(b).toBeGreaterThan(0);
		expect(batches).toEqual([]);
	});

	it('on /contacts filtered by a broken segment: refused, no enrolment rows; hand-ticked rows still enrol', async () => {
		const [a, b] = [await contact('a@bulkfilter.example'), await contact('b@bulkfilter.example')];
		const aid = await activeAutomation();
		const broken = await segment(BROKEN_RULES, 'Broken filter');
		const refused = await contactActions.addToAutomation(contactsBulk({ automation_id: String(aid), all: '1', in: String(broken), status: 'all' }));
		expect(refused).toMatchObject({ status: 400, data: { bulkError: ENROLL_GROUP_BROKEN_MESSAGE } });
		expect(await count('automation_enrollments')).toBe(0);

		const ticked = await contactActions.addToAutomation(
			contactsBulk({ automation_id: String(aid), contact_ids: [String(a), String(b)], in: String(broken), status: 'all' })
		);
		expect(ticked).toMatchObject({ affected: 2 });
		expect(await passesOf(aid)).toEqual([a, b].sort((x, y) => x - y));
		expect(batches).toEqual([]);
	});

	it('other bulk actions over the broken segment are not refused by this check', async () => {
		const a = await contact('a@bulktag.example');
		const broken = await segment(BROKEN_RULES, 'Broken tag');
		expect(await contactActions.bulkTag({ ...contactsBulk({ all: '1', in: String(broken), status: 'all', tag: 'seen' }) })).toMatchObject({ affected: 1 });
		expect(a).toBeGreaterThan(0);
	});

	it('a healthy segment and a plain list enrol "all matching" as before, on both pages', async () => {
		const [a, b] = [await contact('a@bulkok.example'), await contact('b@bulkok.example')];
		const healthy = await segment({ match: 'any', rules: [SUBSCRIBED] }, 'Healthy');
		const own = await activeAutomation();
		expect(await listActions.addToAutomation(listBulk(healthy, { automation_id: String(own), all: '1' }))).toMatchObject({ affected: 2 });
		expect(await passesOf(own)).toEqual([a, b].sort((x, y) => x - y));

		const viaFilter = await activeAutomation();
		expect(await contactActions.addToAutomation(contactsBulk({ automation_id: String(viaFilter), all: '1', in: String(healthy), status: 'all' }))).toMatchObject({
			affected: 2
		});
		expect(await passesOf(viaFilter)).toEqual([a, b].sort((x, y) => x - y));

		const picked = await list('Picked');
		await join(picked, a);
		const fromList = await activeAutomation();
		expect(await listActions.addToAutomation(listBulk(picked, { automation_id: String(fromList), all: '1' }))).toMatchObject({ affected: 1 });
		expect(await passesOf(fromList)).toEqual([a]);
		expect(batches).toEqual([]);
	});

	it('both bulk bars show bulkError', () => {
		expect(contactsPage).toContain('{form.bulkError}');
		expect(listPage).toContain('{form.bulkError}');
	});
});

describe('#870 review: Activate names a ticked segment it skipped', () => {
	const automationEvent = (aid: number, fields: Fields) =>
		({
			platform: { env: { ...(env as any), POSTMARK_FROM: 'alan@ourco.example' } },
			params: { id: String(aid) },
			locals: {},
			request: new Request(`https://app.test/automations/${aid}`, { method: 'POST', body: formOf(fields) })
		}) as any;
	async function draftOn(listId: number): Promise<number> {
		const aid = await idOf("INSERT INTO automations (name, status, trigger_type, trigger_list_id) VALUES (?, 'draft', 'list_added', ?) RETURNING id", `Act ${++seq}`, listId);
		await syncLegacyTrigger(db, aid);
		await db
			.prepare("INSERT INTO automation_steps (automation_id, position, type, tag_action, tag_name, subject, body_md, from_email, delay_before_seconds) VALUES (?, 0, 'tag', 'add', 'x', '', '', '', 3600)")
			.bind(aid)
			.run();
		return aid;
	}

	it('a broken trigger segment is refused at Activate before anything is enrolled', async () => {
		await contact('a@activate.example');
		const broken = await segment(BROKEN_RULES, 'Broken start');
		const aid = await draftOn(broken);
		const refused: any = await automationActions.activate(automationEvent(aid, { confirm: '1', enroll_list: String(broken) }));
		expect(refused).toMatchObject({ status: 400 });
		expect(await status(aid)).toBe('draft');
		expect(await count('automation_enrollments')).toBe(0);
	});

	it('a ticked segment that breaks after the checks: nobody enrolled from it, the group and the reason come back', async () => {
		await contact('a@activatelate.example');
		const seg = await segment({ match: 'all', rules: [SUBSCRIBED] }, 'Late break');
		const aid = await draftOn(seg);
		// The segment's rules change between the activation checks and the enroll (another save):
		// the write that turns the automation on also breaks the segment.
		const racing = new Proxy(db, {
			get(target, prop) {
				if (prop === 'prepare') {
					return (sql: string) => {
						const stmt = target.prepare(sql);
						if (!sql.startsWith("UPDATE automations SET status = 'active'")) return stmt;
						return {
							bind: (...args: unknown[]) => ({
								run: async () => {
									const r = await stmt.bind(...args).run();
									await target.prepare('UPDATE lists SET rules = ? WHERE id = ?').bind(JSON.stringify(BROKEN_RULES), seg).run();
									return r;
								}
							})
						};
					};
				}
				const v = (target as any)[prop];
				return typeof v === 'function' ? v.bind(target) : v;
			}
		});
		const ev = automationEvent(aid, { confirm: '1', enroll_list: String(seg) });
		ev.platform.env = { ...ev.platform.env, DB: racing };
		const done: any = await automationActions.activate(ev);
		expect(done).toMatchObject({ ok: true, enrolled: 0, enrollDone: true, groupSkips: [{ name: 'Late break', reason: ENROLL_GROUP_BROKEN_MESSAGE }] });
		expect(await status(aid)).toBe('active');
		expect(await count('automation_enrollments')).toBe(0);
		expect(automationPage).toContain('Skipped “{g.name}”. {g.reason}');
	});

	it('a healthy segment ticked at Activate enrols as before, with no skip note', async () => {
		const a = await contact('a@activateok.example');
		const healthy = await segment({ match: 'all', rules: [SUBSCRIBED] }, 'Healthy start');
		const aid = await draftOn(healthy);
		const done: any = await automationActions.activate(automationEvent(aid, { confirm: '1', enroll_list: String(healthy) }));
		expect(done).toMatchObject({ ok: true, enrolled: 1, enrollDone: true });
		expect(done.groupSkips).toBeUndefined();
		expect(await passesOf(aid)).toEqual([a]);
	});
});

describe('#870 review: the enroll queue reads rule health once per pass', () => {
	/** `db` with `batch` counted, and failing for the first `failFirst` calls. */
	function countingDb(failFirst = 0) {
		const calls = { batch: 0 };
		const wrapped = new Proxy(db, {
			get(target, prop) {
				if (prop === 'batch') {
					return async (stmts: D1PreparedStatement[]) => {
						calls.batch += 1;
						if (calls.batch <= failFirst) throw new Error('D1 unavailable');
						return target.batch(stmts);
					};
				}
				const v = (target as any)[prop];
				return typeof v === 'function' ? v.bind(target) : v;
			}
		}) as D1Database;
		return { wrapped, calls };
	}
	const queue = (jobs: unknown[]) =>
		db.prepare("INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, datetime('now'))").bind(QUEUE_KEY, JSON.stringify(jobs)).run();

	it('two broken-segment jobs: one health read, both dropped, nobody enrolled', async () => {
		await contact('a@queue.example');
		const aid = await activeAutomation();
		const [s1, s2] = [await segment(BROKEN_RULES, 'Q1'), await segment(BROKEN_RULES, 'Q2')];
		await queue([
			{ automation_id: aid, list_id: s1, after_id: 0 },
			{ automation_id: aid, list_id: s2, after_id: 0 }
		]);
		const { wrapped, calls } = countingDb();
		expect(await processEnrollQueue(wrapped)).toEqual({ jobs: 2, enrolled: 0, skipped: 0, remaining: 0 });
		expect(calls.batch).toBe(1);
		expect(await count('automation_enrollments')).toBe(0);
	});

	it('a failed health read keeps the segment job for the next tick and still runs a plain list job', async () => {
		const a = await contact('a@queuefail.example');
		const aid = await activeAutomation();
		const healthy = await segment({ match: 'all', rules: [SUBSCRIBED] }, 'Q healthy');
		const picked = await list('Q picked');
		await join(picked, a);
		const segJob = { automation_id: aid, list_id: healthy, after_id: 0 };
		await queue([segJob, { automation_id: aid, list_id: picked, after_id: 0 }]);
		const { wrapped } = countingDb(1);
		expect(await processEnrollQueue(wrapped)).toMatchObject({ jobs: 2, enrolled: 1, remaining: 1 });
		expect(JSON.parse((await one<{ value: string }>('SELECT value FROM app_state WHERE key = ?', QUEUE_KEY)).value)).toEqual([segJob]);
		expect(await passesOf(aid)).toEqual([a]);
		// The next tick, with health readable, takes the kept job as before (a is already in it).
		expect(await processEnrollQueue(db)).toMatchObject({ jobs: 1, remaining: 0 });
	});
});
