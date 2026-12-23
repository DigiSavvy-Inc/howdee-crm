// #836 follow-up: a rule naming a deleted score, list or tag matches nobody (never left out of its
// group, never NOT'd into everyone), a segment that uses one is broken, and a negative use of a
// broken segment lets nobody through. Campaigns whose audience uses one are held, not sent;
// automations are paused on delete and a pass in flight waits; segment triggers keep their
// snapshot; the delete dialog lists what depends on it and needs the typed gate.
// Real D1 rows; every match is asserted by exact ids. The only provider is the stubbed Postmark
// batch endpoint, and every test asserts it was never called.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { isRedirect } from '@sveltejs/kit';
import { compileSegment, parseRules, type SegmentRules } from '../src/lib/server/segment-query';
import { contactsMatchingRules, evaluateRules } from '../src/lib/server/condition-eval';
import { contactsWhere, parseContactsFilter, resolveContactsFilter } from '../src/lib/server/contacts-query';
import { deleteGroups, planGroupDelete } from '../src/lib/server/groups-bulk';
import { deleteScoreWithRules } from '../src/lib/server/score-delete';
import { createScore } from '../src/lib/server/scoring/store';
import { addScorePoints } from '../src/lib/server/scoring/contact';
import { validateScore } from '../src/lib/scoring';
import { audienceProblem, AUDIENCE_DEAD_MESSAGE, AUDIENCE_HELD_MESSAGE, CONDITION_DEAD_REF, loadRuleHealth, DeadAudienceError } from '../src/lib/server/rule-health';
import { recipientsForAudience, writeAudience } from '../src/lib/server/campaign-audience';
import { processScheduledCampaigns } from '../src/lib/server/scheduled';
import { scheduleDraft } from '../src/lib/server/campaign-schedule-api';
import { enroll, tick } from '../src/lib/server/automations';
import { processSegmentTriggers } from '../src/lib/server/segment-trigger';
import { activationProblems } from '../src/lib/server/automation-bulk';
import { brokenAttention, deleteImpact } from '../src/lib/server/delete-impact';
import { impactCampaignText, impactNeedsTyped, TYPED_DELETE_ERROR } from '../src/lib/delete-impact';
import { DELETED_LIST, DELETED_TAG, parseGateRules } from '../src/lib/condition-rules';
import { actions as compose } from '../src/routes/compose/+page.server';
import { actions as groupsActions } from '../src/routes/groups/[kind]/+page.server';
import { syncLegacyTrigger } from './legacy-trigger';
import { UNSUB_PLACEHOLDER } from '../src/lib/server/email';

const db = (env as any).DB as D1Database;
// One clock read for the whole file; Date is pinned to it.
const NOW = new Date();
const BATCH_URL = 'https://api.postmarkapp.com/email/batch';
const SENDING_ENV = { ...(env as any), POSTMARK_TOKEN: 'test', POSTMARK_STREAM: 'broadcast', SESSION_SECRET: 'secret', PUBLIC_BASE_URL: 'https://app.test' };
const cfg = { token: 't', secret: 's', baseUrl: 'https://app.test', stream: 'broadcast' };

/** Every Postmark batch the stubbed provider received (each test asserts none). */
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
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM automation_labels'),
		db.prepare('DELETE FROM trigger_segment_members'),
		db.prepare('DELETE FROM trigger_segment_state'),
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM campaign_audiences'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM score_change_events'),
		db.prepare('DELETE FROM contact_scores'),
		db.prepare('DELETE FROM score_points'),
		db.prepare('DELETE FROM score_rules'),
		db.prepare('DELETE FROM score_defs WHERE is_default = 0'),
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
const segment = (rules: SegmentRules, name = `Seg ${++seq}`) => idOf("INSERT INTO lists (name, kind, rules) VALUES (?, 'segment', ?) RETURNING id", name, JSON.stringify(rules));
const join = (listId: number, ...contacts: number[]) =>
	db.batch(contacts.map((c) => db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(listId, c)));
async function tagged(name: string, ...contacts: number[]): Promise<number> {
	const id = await list(name, 'tag');
	if (contacts.length) await join(id, ...contacts);
	return id;
}
async function segRules(id: number): Promise<SegmentRules> {
	return parseRules((await one<{ rules: string }>('SELECT rules FROM lists WHERE id = ?', id)).rules)!;
}
async function matching(rules: SegmentRules): Promise<number[]> {
	const c = compileSegment(rules);
	return (await db.prepare(c.sql).bind(...c.binds).all<{ id: number }>()).results.map((r) => r.id).sort((a, b) => a - b);
}
const matchingStored = async (segId: number) => matching(await segRules(segId));
const sorted = (...ids: number[]) => [...ids].sort((a, b) => a - b);
const count = async (table: string) => (await one<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)).n;
const tagRule = (name: string, op = 'is') => ({ field: 'tag', op, value: name });
const inList = (id: number, op = 'in') => ({ field: 'list', op, value: String(id) });

async function makeScore(): Promise<number> {
	const v = validateScore({ name: `Dead ref ${++seq}`, decay_mode: 'none', bands: '[{"label":"Hot","min":50},{"label":"Warm","min":10}]' });
	if (!v.ok) throw new Error(v.error);
	const r = await createScore(db, v.value);
	if (!r.ok) throw new Error(r.error);
	return r.id;
}
const give = (ids: number[], scoreId: number, points: number) => addScorePoints(db, ids, scoreId, { points, expires_days: null, source_type: 'manual' });
const sv = (scoreId: number, op: string, value: string) => ({ field: 'score_value', op, value, value2: String(scoreId) });
const band = (scoreId: number, op: string, value: string) => ({ field: 'score_band', op, value, value2: String(scoreId) });

async function run(fn: (e: any) => unknown, e: any): Promise<{ redirect?: string; result?: any }> {
	try {
		return { result: await fn(e) };
	} catch (err) {
		if (!isRedirect(err)) throw err;
		return { redirect: err.location };
	}
}
function composeEvent(fields: [string, string][]) {
	const fd = new FormData();
	for (const [k, v] of fields) fd.append(k, v);
	const url = new URL('https://app.test/compose?/send');
	return { platform: { env: SENDING_ENV }, params: {}, url, locals: { user: { id: 1, role: 'admin', github_login: 'ourco-admin' } }, request: new Request(url, { method: 'POST', body: fd }) } as any;
}
function groupsEvent(kind: string, fields: [string, string][]) {
	const fd = new FormData();
	for (const [k, v] of fields) fd.append(k, v);
	const url = new URL(`https://app.test/groups/${kind}?/delete`);
	return { platform: { env }, params: { kind }, url, locals: { user: { id: 2, role: 'member' } }, request: new Request(url, { method: 'POST', body: fd }) } as any;
}
const para = (text: string) => ({ id: `p${++seq}`, type: 'paragraph', content: [{ type: 'text', text }] });
const composeBase: [string, string][] = [
	['subject', 'Hello'],
	['from', 'alan@ourco.example'],
	['preheader', 'p'],
	['body_blocks', JSON.stringify([para('A real update with plenty of words. '.repeat(8))])],
	['send_anyway', '1']
];
async function scheduledCampaign(include: number[], exclude: number[]): Promise<number> {
	const id = await idOf(
		`INSERT INTO campaigns (subject, body_md, body_html, body_text, from_email, status, scheduled_at)
		 VALUES ('Spring', 'x', ?, ?, 'alan@ourco.example', 'scheduled', datetime('now', '-1 minute')) RETURNING id`,
		`<p>x <a href="${UNSUB_PLACEHOLDER}">Unsubscribe</a></p>`,
		`x\n\nUnsubscribe: ${UNSUB_PLACEHOLDER}`
	);
	await writeAudience(db, id, { include, exclude });
	return id;
}

describe('rule 1: a rule on a deleted score matches nobody, inside its group', () => {
	it('AND / OR / only-score / between / band / not-band / gt / gte / lte after the score is deleted', async () => {
		const [c1, c2, c3, c4] = [await contact('c1@dead.example'), await contact('c2@dead.example'), await contact('c3@dead.example'), await contact('c4@dead.example')];
		await tagged('customer', c1, c2);
		const s = await makeScore();
		await give([c1, c3], s, 5);
		await give([c2], s, 60);
		const all = (...rules: object[]) => ({ match: 'all' as const, rules: rules as SegmentRules['rules'] });
		const any = (...rules: object[]) => ({ match: 'any' as const, rules: rules as SegmentRules['rules'] });
		const cases = {
			and: all(tagRule('customer'), sv(s, 'lt', '20')),
			or: any(tagRule('customer'), sv(s, 'lt', '20')),
			only: all(sv(s, 'lt', '20')),
			between: all(sv(s, 'between', '0:30')),
			band: all(band(s, 'is', 'Warm')),
			notBand: all(band(s, 'not', 'Hot')),
			gt: all(sv(s, 'gt', '1')),
			gte: all(sv(s, 'gte', '0')),
			lte: all(sv(s, 'lte', '100'))
		};
		const segs: Record<string, number> = {};
		for (const [k, r] of Object.entries(cases)) segs[k] = await segment(r);

		// While the score exists (a missing score row reads as 0): unchanged.
		expect(await matchingStored(segs.and)).toEqual(sorted(c1));
		expect(await matchingStored(segs.or)).toEqual(sorted(c1, c2, c3, c4));
		expect(await matchingStored(segs.only)).toEqual(sorted(c1, c3, c4));
		expect(await matchingStored(segs.notBand)).toEqual(sorted(c1, c3, c4));

		expect((await deleteScoreWithRules(db, s)).deleted).toBe(true);
		for (const k of ['and', 'only', 'between', 'band', 'notBand', 'gt', 'gte', 'lte']) {
			expect(await matchingStored(segs[k]), k).toEqual([]); // marked rule
			expect(await matching(cases[k as keyof typeof cases]), `${k} unmarked`).toEqual([]); // the JSON as written before
		}
		expect(await matchingStored(segs.or)).toEqual(sorted(c1, c2)); // the tag rule alone
		expect(await matching(cases.or)).toEqual(sorted(c1, c2));
		expect(batches).toEqual([]);
	});
});

describe('rule 1: a rule on a deleted list or tag matches nobody, inside its group', () => {
	it('"tag customer AND in list VIP", "OR", "not in list VIP" after VIP is deleted: nobody, the tag group, nobody', async () => {
		const [a, b, c, d] = [await contact('a@dead.example'), await contact('b@dead.example'), await contact('c@dead.example'), await contact('d@dead.example')];
		await tagged('customer', a, b);
		const vip = await list('VIP');
		await join(vip, a, c);
		const and = await segment({ match: 'all', rules: [tagRule('customer'), inList(vip)] });
		const or = await segment({ match: 'any', rules: [tagRule('customer'), inList(vip)] });
		const not = await segment({ match: 'all', rules: [inList(vip, 'not')] });
		// Nothing deleted: as before.
		expect(await matchingStored(and)).toEqual(sorted(a));
		expect(await matchingStored(or)).toEqual(sorted(a, b, c));
		expect(await matchingStored(not)).toEqual(sorted(b, d));

		const res = await deleteGroups(db, [vip], 'list');
		expect(res.deleted).toBe(1);
		expect(res.failed).toBeUndefined();
		expect(await matchingStored(and)).toEqual([]);
		expect(await matchingStored(or)).toEqual(sorted(a, b));
		expect(await matchingStored(not)).toEqual([]);
		// The same rules as written before the delete (no marker): the compiler fails closed too.
		expect(await matching({ match: 'all', rules: [inList(vip, 'not')] })).toEqual([]);
		expect((await segRules(not)).rules[0].invalid).toBe(DELETED_LIST);
		expect(await one('SELECT member_count_at FROM lists WHERE id = ?', and)).toEqual({ member_count_at: null });
	});

	it('a deleted tag marks the tag rules: "has" and "has not" match nobody; a never-created tag is unchanged', async () => {
		const [a, b] = [await contact('a@tag.example'), await contact('b@tag.example')];
		const t = await tagged('lapsed', a);
		const has = await segment({ match: 'all', rules: [tagRule('lapsed')] });
		const hasNot = await segment({ match: 'all', rules: [tagRule('lapsed', 'not')] });
		const neverCreated = await segment({ match: 'all', rules: [tagRule('not-yet-a-tag', 'not')] });
		expect(await matchingStored(hasNot)).toEqual(sorted(b));
		// A scoring condition rule and an automation's contact conditions naming the tag are marked too.
		const sc = await makeScore();
		const sr = await idOf("INSERT INTO score_rules (score_id, kind, rules, points) VALUES (?, 'condition', ?, 5) RETURNING id", sc, JSON.stringify({ match: 'all', rules: [tagRule('lapsed', 'not')] }));
		const aid = await idOf("INSERT INTO automations (name, status, trigger_type, entry_rules) VALUES ('T', 'draft', 'manual', ?) RETURNING id", JSON.stringify({ match: 'all', rules: [{ field: 'tag', op: 'not', value: 'lapsed' }] }));
		await deleteGroups(db, [t], 'tag');
		expect((await segRules(hasNot)).rules[0].invalid).toBe(DELETED_TAG);
		expect(JSON.parse((await one<{ rules: string }>('SELECT rules FROM score_rules WHERE id = ?', sr)).rules).rules[0].invalid).toBe(DELETED_TAG);
		expect(parseGateRules((await one<{ entry_rules: string }>('SELECT entry_rules FROM automations WHERE id = ?', aid)).entry_rules)!.rules[0].invalid).toBe(DELETED_TAG);
		expect(await matchingStored(has)).toEqual([]);
		expect(await matchingStored(hasNot)).toEqual([]);
		expect(await matchingStored(neverCreated)).toEqual(sorted(a, b));
	});
});

describe('rule 2: broken segments', () => {
	it('a segment naming a broken segment is broken, two levels deep; a cycle terminates', async () => {
		const vip = await list('VIP');
		const s1 = await segment({ match: 'all', rules: [inList(vip)] });
		const s2 = await segment({ match: 'any', rules: [inList(s1), { field: 'subscribed', op: 'yes' }] });
		const s3 = await segment({ match: 'all', rules: [inList(s2)] });
		const okSeg = await segment({ match: 'all', rules: [{ field: 'subscribed', op: 'yes' }] });
		// A cycle: c1 → c2 → c1.
		const c1 = await segment({ match: 'all', rules: [{ field: 'subscribed', op: 'yes' }] });
		const c2 = await segment({ match: 'all', rules: [inList(c1)] });
		await db.prepare('UPDATE lists SET rules = ? WHERE id = ?').bind(JSON.stringify({ match: 'all', rules: [inList(c2)] }), c1).run();

		// #839: a segment whose rules name a segment built from rules is broken from the start (inside a
		// segment "is in" reads stored members, and such a segment has none); a cycle of them terminates.
		expect([...(await loadRuleHealth(db)).brokenSegments].sort((x, y) => x - y)).toEqual(sorted(s2, s3, c1, c2));
		await deleteGroups(db, [vip], 'list');
		const h = await loadRuleHealth(db);
		expect([...h.brokenSegments].sort((x, y) => x - y)).toEqual(sorted(s1, s2, s3, c1, c2));
		expect(h.brokenGroup(okSeg)).toBe(false);
		expect(h.brokenGroup(vip)).toBe(true); // missing
	});

	it('"not in segment X" with X broken matches nobody in entry rules and Condition rules', async () => {
		const [a, b] = [await contact('a@neg.example'), await contact('b@neg.example')];
		const vip = await list('VIP');
		await join(vip, a);
		const x = await segment({ match: 'all', rules: [inList(vip)] });
		const set = { match: 'all' as const, rules: [inList(x, 'not')] };
		expect(await contactsMatchingRules(db, set, [a, b])).toEqual([b]);
		// Break X the way data from before this change looks: a marked rule, written directly.
		await db.prepare('UPDATE lists SET rules = ? WHERE id = ?').bind(JSON.stringify({ match: 'all', rules: [{ ...inList(vip), invalid: DELETED_LIST }] }), x).run();
		expect(await contactsMatchingRules(db, set, [a, b])).toEqual([]);
		expect((await evaluateRules(db, b, set)).pass).toBe(false);
		// The /contacts filter "not in X" (what bulk actions on "all matching" re-run): nobody.
		const f = await resolveContactsFilter(db, parseContactsFilter(new URLSearchParams(`notin=${x}&status=all`)));
		const { where, params } = contactsWhere(f);
		expect((await db.prepare(`SELECT id FROM contacts ${where}`).bind(...params).all()).results).toEqual([]);
	});
});

describe('rule 3: a campaign whose audience uses a deleted list or score is held, not sent', () => {
	async function fixture() {
		const [n1, n2, v1] = [await contact('n1@camp.example'), await contact('n2@camp.example'), await contact('v1@camp.example')];
		const newsletter = await list('Newsletter');
		await join(newsletter, n1, n2, v1);
		const vip = await list('VIP');
		await join(vip, v1);
		const exclude = await segment({ match: 'all', rules: [inList(vip)] }, 'VIPs');
		return { n1, n2, v1, newsletter, vip, exclude };
	}

	it('broken exclusion: send now refused, scheduled send held, Data API schedule refused; zero recipients, zero messages', async () => {
		const f = await fixture();
		expect((await recipientsForAudience(db, { include: [f.newsletter], exclude: [f.exclude] })).map((r) => r.id).sort((a, b) => a - b)).toEqual(sorted(f.n1, f.n2));
		const scheduled = await scheduledCampaign([f.newsletter], [f.exclude]);
		const draft = await idOf(
			`INSERT INTO campaigns (subject, body_md, body_html, from_email, status, list_id) VALUES ('Draft', 'Some words for the body of this email.', '<p>x</p>', 'alan@ourco.example', 'draft', ?) RETURNING id`,
			f.newsletter
		);
		await writeAudience(db, draft, { include: [f.newsletter], exclude: [f.exclude] });

		await deleteGroups(db, [f.vip], 'list');
		expect(await audienceProblem(db, { include: [f.newsletter], exclude: [f.exclude] })).toBe(AUDIENCE_DEAD_MESSAGE);
		await expect(recipientsForAudience(db, { include: [f.newsletter], exclude: [f.exclude] })).rejects.toBeInstanceOf(DeadAudienceError);

		const campaignsBefore = await count('campaigns');
		const sendNow = await run(compose.send!, composeEvent([...composeBase, ['include_id', String(f.newsletter)], ['exclude_id', String(f.exclude)]]));
		expect(sendNow.redirect).toBeUndefined();
		expect(sendNow.result?.status).toBe(400);
		expect(sendNow.result?.data.error).toBe(AUDIENCE_DEAD_MESSAGE);
		expect(await count('campaigns')).toBe(campaignsBefore);

		const out = await processScheduledCampaigns(db, cfg);
		expect(out).toEqual({ fired: 0, failed: 0, held: 1 });
		expect(await one('SELECT status, held_reason, error, recipient_count FROM campaigns WHERE id = ?', scheduled)).toEqual({
			status: 'scheduled',
			held_reason: 'audience',
			error: AUDIENCE_HELD_MESSAGE,
			recipient_count: 0
		});
		expect((await one<{ held_at: string | null }>('SELECT held_at FROM campaigns WHERE id = ?', scheduled)).held_at).not.toBeNull();
		// A second tick leaves it held (the claim never takes a held row).
		expect(await processScheduledCampaigns(db, cfg)).toEqual({ fired: 0, failed: 0 });

		const api = await scheduleDraft(db, draft, new Date(NOW.getTime() + 3600_000), { key: { id: 1, label: 'k' }, now: NOW, env: SENDING_ENV });
		expect(api.ok).toBe(false);
		expect(api.ok ? '' : api.error).toBe(AUDIENCE_DEAD_MESSAGE);
		expect((await one<{ status: string }>('SELECT status FROM campaigns WHERE id = ?', draft)).status).toBe('draft');

		expect(await count('recipients')).toBe(0);
		expect(batches).toEqual([]);
	});

	it('broken include: the scheduled send is held and nobody is sent to', async () => {
		const f = await fixture();
		const scheduled = await scheduledCampaign([f.exclude], []);
		await deleteGroups(db, [f.vip], 'list');
		expect(await processScheduledCampaigns(db, cfg)).toEqual({ fired: 0, failed: 0, held: 1 });
		expect(await one('SELECT status, held_reason FROM campaigns WHERE id = ?', scheduled)).toEqual({ status: 'scheduled', held_reason: 'audience' });
		expect(await count('recipients')).toBe(0);
		expect(batches).toEqual([]);
	});

	it('a campaign with nothing deleted still sends exactly to the union minus the exclusion', async () => {
		const f = await fixture();
		const scheduled = await scheduledCampaign([f.newsletter], [f.exclude]);
		const out = await processScheduledCampaigns(db, cfg);
		expect(out, JSON.stringify(await one('SELECT error FROM campaigns WHERE id = ?', scheduled))).toEqual({ fired: 1, failed: 0 });
		const to = (batches as { To: string }[][]).flat().map((m) => m.To).sort();
		expect(to).toEqual(['n1@camp.example', 'n2@camp.example']);
		expect((await one<{ status: string }>('SELECT status FROM campaigns WHERE id = ?', scheduled)).status).toBe('sent');
	});
});

describe('rule 4: automations', () => {
	async function brokenSetup() {
		const [a, b] = [await contact('a@auto.example'), await contact('b@auto.example')];
		const vip = await list('VIP');
		await join(vip, a);
		const x = await segment({ match: 'all', rules: [inList(vip)] }, 'X');
		return { a, b, vip, x };
	}

	it('entry rule "not in segment X", X broken by the delete: paused and labelled; enrolling afterwards adds nobody', async () => {
		const f = await brokenSetup();
		const aid = await idOf("INSERT INTO automations (name, status, trigger_type, entry_rules) VALUES ('Entry', 'active', 'manual', ?) RETURNING id", JSON.stringify({ match: 'all', rules: [inList(f.x, 'not')] }));
		await db.prepare("INSERT INTO automation_steps (automation_id, position, type, tag_action, tag_name, subject, body_md, from_email) VALUES (?, 0, 'tag', 'add', 'x', '', '', '')").bind(aid).run();

		const impact = await deleteImpact(db, { groupIds: [f.vip] });
		expect(impact.automations).toEqual([{ id: aid, name: 'Entry', status: 'active', parts: ['conditions'] }]);
		const res = await deleteGroups(db, [f.vip], 'list');
		expect(res.automationsPaused.map((p) => p.id)).toEqual([aid]);
		expect((await one<{ status: string }>('SELECT status FROM automations WHERE id = ?', aid)).status).toBe('paused');
		expect(await db.prepare("SELECT 1 FROM automation_labels WHERE automation_id = ? AND label = 'uses deleted list'").bind(aid).first()).not.toBeNull();
		expect((await activationProblems(db, aid)).some((p) => /contact conditions use a "not" rule on a deleted list/.test(p.message))).toBe(true);

		await enroll(db, aid, [f.a, f.b]);
		expect(await contactsMatchingRules(db, parseGateRules(JSON.stringify({ match: 'all', rules: [inList(f.x, 'not')] }))!, [f.a, f.b])).toEqual([]);
		expect(await count('automation_enrollments')).toBe(0);
		expect(batches).toEqual([]);
	});

	it('a pass already at a Condition step whose rules use a broken segment is held, takes no lane, sends nothing', async () => {
		const f = await brokenSetup();
		const aid = await idOf("INSERT INTO automations (name, status) VALUES ('Branchy', 'active') RETURNING id");
		const cond = await idOf(
			`INSERT INTO automation_steps (automation_id, position, type, gate_rules, subject, body_md, from_email) VALUES (?, 0, 'branch', ?, '', '', '') RETURNING id`,
			aid,
			JSON.stringify({ match: 'all', rules: [inList(f.x, 'not')] })
		);
		for (const label of ['yes', 'no']) {
			await db
				.prepare(
					`INSERT INTO automation_steps (automation_id, position, type, subject, body_md, from_email, parent_step_id, branch_label) VALUES (?, 0, 'email', ?, 'hi', 'alan@ourco.example', ?, ?)`
				)
				.bind(aid, `Lane ${label}`, cond, label)
				.run();
		}
		await enroll(db, aid, [f.b]);
		// The segment breaks while the automation stays active (data from before this change).
		await db.prepare('UPDATE lists SET rules = ? WHERE id = ?').bind(JSON.stringify({ match: 'all', rules: [{ ...inList(f.vip), invalid: DELETED_LIST }] }), f.x).run();
		await db.prepare("UPDATE automation_enrollments SET next_run_at = datetime('now', '-1 minute')").run();
		await tick(db, cfg);

		const pass = await one<{ status: string; current_step_id: number; last_error: string }>('SELECT status, current_step_id, last_error FROM automation_enrollments WHERE automation_id = ?', aid);
		expect(pass).toEqual({ status: 'active', current_step_id: cond, last_error: CONDITION_DEAD_REF });
		// "not in" a broken segment can't be decided: the automation is paused (no per-pass hold).
		expect((await one<{ status: string }>('SELECT status FROM automations WHERE id = ?', aid)).status).toBe('paused');
		expect(await count('automation_branch_hits')).toBe(0);
		expect(await count('recipients')).toBe(0);
		expect(batches).toEqual([]);
	});

	it('an exit goal on a segment the delete breaks: the automation is paused', async () => {
		const f = await brokenSetup();
		const aid = await idOf("INSERT INTO automations (name, status, trigger_type, exit_rules) VALUES ('Goal', 'active', 'manual', ?) RETURNING id", JSON.stringify([{ kind: 'segment', list_id: f.x }]));
		await db.prepare("INSERT INTO automation_steps (automation_id, position, type, tag_action, tag_name, subject, body_md, from_email) VALUES (?, 0, 'tag', 'add', 'x', '', '', '')").bind(aid).run();
		expect((await deleteImpact(db, { groupIds: [f.vip] })).automations.map((a) => a.parts)).toEqual([['goal']]);
		await deleteGroups(db, [f.vip], 'list');
		expect((await one<{ status: string }>('SELECT status FROM automations WHERE id = ?', aid)).status).toBe('paused');
		expect((await activationProblems(db, aid)).some((p) => /exit goal/.test(p.message))).toBe(true);
	});
});

describe('rule 5: segment triggers keep their snapshot while broken', () => {
	it('break the segment, poll, repair, poll: no new enrollments or pending starts', async () => {
		const [a, b] = [await contact('a@trig.example'), await contact('b@trig.example')];
		await db.prepare("UPDATE contacts SET source = 'vip'").run();
		const l = await list('Gate');
		await join(l, a, b);
		const seg = await segment({ match: 'all', rules: [{ field: 'source', op: 'is', value: 'vip' }, inList(l)] }, 'Trig');
		const aid = await idOf("INSERT INTO automations (name, status, trigger_type, trigger_list_id) VALUES ('Flow', 'active', 'list_added', ?) RETURNING id", seg);
		await syncLegacyTrigger(db, aid);
		await db.prepare("INSERT INTO automation_steps (automation_id, position, type, tag_action, tag_name, subject, body_md, from_email, delay_before_seconds) VALUES (?, 0, 'tag', 'add', 'x', '', '', '', 3600)").bind(aid).run();
		const rows = async () => ({
			enrollments: await count('automation_enrollments'),
			pending: await count('automation_pending_triggers'),
			snapshot: await count('trigger_segment_members')
		});

		expect((await processSegmentTriggers(db, NOW)).baselined).toBe(1);
		expect(await rows()).toEqual({ enrollments: 0, pending: 0, snapshot: 2 });

		await deleteGroups(db, [l], 'list'); // breaks the segment; pauses the automation
		expect((await processSegmentTriggers(db, NOW)).broken).toBe(1);
		expect(await rows()).toEqual({ enrollments: 0, pending: 0, snapshot: 2 });

		// Repaired: the dead rule removed.
		await db.prepare('UPDATE lists SET rules = ? WHERE id = ?').bind(JSON.stringify({ match: 'all', rules: [{ field: 'source', op: 'is', value: 'vip' }] }), seg).run();
		await processSegmentTriggers(db, NOW);
		expect(await rows()).toEqual({ enrollments: 0, pending: 0, snapshot: 2 });
		expect(batches).toEqual([]);
	});

	it('deleting a score clears its queued score changes and pending starts', async () => {
		const c = await contact('q@score.example');
		const s = await makeScore();
		const aid = await idOf("INSERT INTO automations (name, status) VALUES ('Score flow', 'paused') RETURNING id");
		await db.prepare("INSERT INTO score_change_events (contact_id, score_id, old_value, new_value, created_at) VALUES (?, ?, 0, 5, datetime('now'))").bind(c, s).run();
		await db.prepare('INSERT INTO automation_pending_triggers (automation_id, contact_id, source) VALUES (?, ?, ?)').bind(aid, c, `score:${s}`).run();
		await deleteScoreWithRules(db, s);
		expect(await count('score_change_events')).toBe(0);
		expect(await count('automation_pending_triggers')).toBe(0);
	});
});

describe('rule 6: the delete confirmation', () => {
	it('lists a scheduled campaign that excludes a segment using the list, needs the typed gate, and the server refuses without it', async () => {
		const vip = await list('VIP');
		const newsletter = await list('Newsletter');
		await join(newsletter, await contact('n@conf.example'));
		const s = await segment({ match: 'all', rules: [inList(vip)] }, 'VIPs');
		const camp = await scheduledCampaign([newsletter], [s]);

		const plan = await planGroupDelete(db, [vip], 'list');
		expect(plan.impact.segments).toEqual([{ id: s, name: 'VIPs' }]);
		expect(plan.impact.campaigns).toEqual([{ id: camp, subject: 'Spring', status: 'scheduled', mode: 'exclude' }]);
		expect(impactCampaignText(plan.impact.campaigns[0])).toContain('will be held, not sent');
		expect(impactNeedsTyped(plan.impact)).toBe(true);
		expect(plan.needsTyped).toBe(true);

		const refused = (await groupsActions.delete(groupsEvent('list', [['id', String(vip)]]))) as any;
		expect(refused.status).toBe(400);
		expect(refused.data.bulkError).toBe(TYPED_DELETE_ERROR);
		expect(await db.prepare('SELECT 1 FROM lists WHERE id = ?').bind(vip).first()).not.toBeNull();

		const ok = (await groupsActions.delete(groupsEvent('list', [['id', String(vip)], ['confirm', 'delete']]))) as any;
		expect(ok.bulkMessage).toMatch(/^Deleted 1 list/);
		expect(await db.prepare('SELECT 1 FROM lists WHERE id = ?').bind(vip).first()).toBeNull();
		expect(batches).toEqual([]);
	});
});

describe('rule 8: data from before this change', () => {
	it('a stored DELETED_LIST rule in an "all" group matches nobody and is listed under Needs attention', async () => {
		const a = await contact('a@old.example');
		await tagged('customer', a);
		const seg = await segment({ match: 'all', rules: [tagRule('customer'), { field: 'list', op: 'in', value: '424242', invalid: DELETED_LIST }] }, 'Old seg');
		expect(await matchingStored(seg)).toEqual([]);
		const att = await brokenAttention(db);
		expect(att.segments).toEqual([{ id: seg, name: 'Old seg', why: 'A rule here uses a deleted list, so it matches nobody.' }]);
	});
});
