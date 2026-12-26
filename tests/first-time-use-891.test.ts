// #891: first-time use. Each block covers one item of the issue that has server logic: the numbers
// a page shows match what its button opens, a step leads somewhere, nothing that was saved is lost.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { narrowedExtra } from '../src/lib/server/overview-narrow';
import { loadContactsOverview } from '../src/lib/server/contacts-overview';
import { contactsFilterParams, contactsWhere, parseContactsFilter } from '../src/lib/server/contacts-query';
import { contactFilterChips } from '../src/lib/contact-filter-chips';
import { parseTierList, tierListLabel } from '../src/lib/tier-list';
import { mailTokenKeyCheck, MAIL_KEY_INVALID_DETAIL } from '../src/lib/server/mail-key-check';
import { segmentRulesWords } from '../src/lib/segment-words';
import { composeForGroupHref, emailGroupAction, EMAIL_GROUP_ARCHIVED, EMAIL_GROUP_NEEDS_FIX } from '../src/lib/email-group';
import { findingActions, type ActionContext, type ReviewFinding } from '../src/lib/server/reports/review';
import { quietToday } from '../src/lib/server/reports/outcomes';
import { addToPipeline, boardData, cardFor } from '../src/lib/server/pipeline';
import { loadPipelineSummary } from '../src/lib/server/pipeline-dashboard';
import { openDealsHeader, openDealsText } from '../src/lib/pipeline-header';
import { WON_VALUE_ERROR, wonValueFrom } from '../src/lib/server/pipeline-won';
import { unsubscribedWhy, unsubscribedWhyText, wasWere } from '../src/lib/import-summary';
import { keptUnsubscribedNote } from '../src/lib/form-submission-note';
import { recordedText } from '../src/lib/server/resubscribe-record';
import { bulkResubscribe } from '../src/lib/server/contact-bulk';
import { retryOutcome } from '../src/lib/retry-outcome';
import { signInWithPassword, usernameAttemptKey } from '../src/lib/server/login-attempts';
import { hashPassword } from '../src/lib/server/password';
import { leftOutCampaignsSql } from '../src/lib/server/groups-bulk';
import { clearMxCache, mxStatuses } from '../src/lib/server/hygiene';
import { domainMailLookup } from '../src/lib/server/spam';
import { checkBulkFilter } from '../src/lib/server/bulk-filter-check';
import { CANCELLED_WITHOUT_TURN, handleAction } from '../src/lib/server/ai/chat';
import { createThread } from '../src/lib/server/ai/threads';
import { STEPS } from '../src/lib/tour-steps';
import { syncLegacyTrigger } from './legacy-trigger';
import { unsavedChanges } from '../src/lib/unsaved-changes';
import { load as composeLoad } from '../src/routes/compose/+page.server';
import { actions as groupsActions } from '../src/routes/groups/[kind]/+page.server';
import { actions as contactsActions } from '../src/routes/contacts/+page.server';
import { actions as boardActions } from '../src/routes/pipeline/+page.server';

const db = (env as any).DB as D1Database;
const P = 'ftu891-';
const NOW = new Date('2026-12-25T12:00:00Z');
const realFetch = globalThis.fetch;
let seq = 0;

async function one<T>(sql: string, ...binds: unknown[]): Promise<T> {
	return (await db.prepare(sql).bind(...binds).first<T>())!;
}
async function contact(name: string, opts: { subscribed?: number; archived?: boolean; tier?: string } = {}): Promise<number> {
	const id = (
		await one<{ id: number }>(
			`INSERT INTO contacts (email, name, subscribed, archived_at) VALUES (?, ?, ?, ?) RETURNING id`,
			`${P}${name.toLowerCase()}-${++seq}@ourco.example`,
			name,
			opts.subscribed ?? 1,
			opts.archived ? '2026-12-01 00:00:00' : null
		)
	).id;
	if (opts.tier) await db.prepare('INSERT INTO contact_engagement (contact_id, tier, score) VALUES (?, ?, 0)').bind(id, opts.tier).run();
	return id;
}
const stage = async (name: string) => (await one<{ id: number }>('SELECT id FROM pipeline_stages WHERE name = ?', name)).id;

async function reset() {
	// Child rows before contacts (foreign keys).
	await db.batch([
		db.prepare('DELETE FROM ai_actions'),
		db.prepare('DELETE FROM ai_messages'),
		db.prepare('DELETE FROM ai_threads'),
		db.prepare('DELETE FROM pipeline_history'),
		db.prepare('DELETE FROM pipeline_cards'),
		db.prepare('DELETE FROM pipeline_stages'),
		db.prepare('DELETE FROM contact_engagement'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM unsubscribes'),
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM campaign_audiences'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM login_attempts'),
		db.prepare(`DELETE FROM users WHERE instr(github_login, ?) = 1`).bind(P),
		db.prepare('DELETE FROM contacts'),
		db.prepare(
			`INSERT INTO pipeline_stages (name, color, position, kind) VALUES
			 ('Lead','muted',0,'open'),('Proposal','viz-2',1,'open'),('Won','success',2,'won'),('Lost','danger',3,'lost')`
		)
	]);
}
beforeEach(async () => {
	await reset();
	// Hygiene asks DNS over HTTPS: a domain with "nomx" in it has no mail server; nothing reaches a network.
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		const url = new URL(String(input));
		const name = url.searchParams.get('name') ?? '';
		const answer = name.includes('nomx') ? [] : [{ type: url.searchParams.get('type') === 'MX' ? 15 : 1 }];
		return new Response(JSON.stringify({ Answer: answer }), { status: 200 });
	}) as typeof fetch;
	clearMxCache();
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

function formEvent(path: string, fields: Record<string, string>, extra: Record<string, unknown> = {}) {
	const url = new URL(`https://app.test${path}`);
	const body = new FormData();
	for (const [k, v] of Object.entries(fields)) body.set(k, v);
	return {
		request: new Request(url, { method: 'POST', body }),
		platform: { env },
		url,
		params: {},
		locals: { user: { id: 42, github_login: 'x', name: null, avatar_url: null, role: 'member', tourSeen: true, navLayout: 'top' } },
		cookies: { get: () => undefined, set: () => {} },
		...extra
	} as any;
}

describe('unsaved work asks before it is lost', () => {
	const page = () => {
		const s: Record<string, any> = { subject: '', blocks: [{ type: 'paragraph' }] };
		const guard = unsavedChanges(() => s);
		/** Leaves; returns whether the page let go, and whether it asked. */
		const leave = (type = 'link', stay = true) => {
			let stopped = false;
			let asked = false;
			guard.check({ type, cancel: () => (stopped = true) }, () => ((asked = true), !stay));
			return { stopped, asked };
		};
		return { s, guard, leave };
	};

	it('an unchanged page, and one whose editor tidied its blocks, never asks', () => {
		const { s, guard, leave } = page();
		expect(leave()).toEqual({ stopped: false, asked: false });
		s.blocks = [{ type: 'paragraph', id: 'b1' }];
		guard.loaded('blocks');
		expect(leave()).toEqual({ stopped: false, asked: false });
		expect(leave('leave')).toEqual({ stopped: false, asked: false });
	});

	it('a change asks; the browser asks by itself on closing the tab; undoing it asks nothing', () => {
		const { s, guard, leave } = page();
		guard.loaded('blocks');
		s.subject = 'Hello';
		expect(leave()).toEqual({ stopped: true, asked: true });
		expect(leave('link', false)).toEqual({ stopped: false, asked: true });
		expect(leave('leave')).toEqual({ stopped: true, asked: false });
		s.subject = '';
		expect(leave().asked).toBe(false);
	});

	it('typing before the editor has loaded counts, and so do changes made before a hidden editor comes back', () => {
		const { s, guard } = page();
		s.subject = 'Typed early';
		guard.loaded('blocks');
		expect(guard.dirty()).toBe(true);
		s.subject = '';
		s.blocks = [{ type: 'paragraph', text: 'mine' }];
		guard.loaded('blocks'); // the editor is shown again (another template picked)
		expect(guard.dirty()).toBe(true);
	});

	it('a save keeps what was posted; what is typed meanwhile still counts', async () => {
		const { s, guard } = page();
		s.subject = 'One';
		const done = guard.posting();
		s.subject = 'One and two';
		await done({ type: 'success' }, async () => {});
		expect(guard.dirty()).toBe(true);
		await guard.posting()({ type: 'success' }, async () => {});
		expect(guard.dirty()).toBe(false);
	});

	it('the page change after a send is never asked about, even after more typing', async () => {
		const { s, guard, leave } = page();
		s.subject = 'Go';
		const done = guard.posting();
		s.subject = 'Go!';
		await done({ type: 'redirect', location: '/campaign/7' }, async () => {
			expect(leave('goto')).toEqual({ stopped: false, asked: false });
		});
	});

	it('a refused or failed save, and one sent to the sign-in page, saved nothing', async () => {
		for (const result of [{ type: 'failure' }, { type: 'error' }, { type: 'redirect', location: '/login' }, { type: 'redirect', location: 'https://app.test/login?next=1' }]) {
			const { s, guard, leave } = page();
			s.subject = 'Keep me';
			let ran = 0;
			await guard.posting()(result, async () => {
				ran++;
				expect(leave('goto')).toEqual({ stopped: true, asked: true });
			});
			expect(ran).toBe(1); // the form's own next step runs once, never again
			expect(guard.dirty()).toBe(true);
		}
	});
});

describe('the tour shows no raw HTML', () => {
	it('no step body holds a tag', () => {
		for (const s of STEPS) expect(s.body).not.toMatch(/<\/?[a-z][^>]*>/i);
	});
});

describe('an Overview tile counts within the filter', () => {
	it('joins its condition with the page filter: narrower kept, impossible = nobody', () => {
		const f = (q: string) => parseContactsFilter(new URLSearchParams(q));
		expect(narrowedExtra(f(''), { tier: 'hot', pipeline: 'none' })).toEqual({ tier: 'hot', pipeline: 'none' });
		expect(narrowedExtra(f('tier=warm'), { tier: 'hot', pipeline: 'none' })).toBeNull();
		expect(narrowedExtra(f('tier=hot,warm'), { tier: 'hot', pipeline: 'none' })).toEqual({ tier: 'hot', pipeline: 'none' });
		expect(narrowedExtra(f('pipeline=any'), { tier: 'hot', pipeline: 'none' })).toBeNull();
		expect(narrowedExtra(f('pipeline=7'), { pipeline: 'any' })).toEqual({ pipeline: '7' });
		expect(narrowedExtra(f('has_company=yes'), { tier: 'hot', has_company: 'no' })).toBeNull();
		// Status: the default view hides unsubscribed people, so a tile about them still widens it.
		expect(narrowedExtra(f(''), { status: 'all', unsub_from: '2026-12-01' })).toEqual({ status: 'all', unsub_from: '2026-12-01' });
		expect(narrowedExtra(f('status=unsubscribed'), { status: 'subscribed' })).toBeNull();
		expect(narrowedExtra(f('status=subscribed'), { status: 'all', unsub_from: '2026-12-01' })).toMatchObject({ status: 'subscribed' });
		// With archived contacts shown the default is everyone, so "active" there was picked on purpose.
		for (const a of ['1', 'all']) {
			expect(narrowedExtra(f(`archived=${a}&status=active`), { status: 'all', unsub_from: '2026-12-01' })).toEqual({ status: 'active', unsub_from: '2026-12-01' });
			expect(narrowedExtra(f(`archived=${a}&status=active`), { status: 'subscribed' })).toEqual({ status: 'subscribed' });
			expect(narrowedExtra(f(`archived=${a}`), { status: 'all', unsub_from: '2026-12-01' })).toMatchObject({ status: 'all' });
		}
		// Days: the narrower window.
		expect(narrowedExtra(f('added_from=2026-12-10'), { added_from: '2026-12-01' })).toEqual({ added_from: '2026-12-10' });
		expect(narrowedExtra(f('added_from=2026-11-10'), { added_from: '2026-12-01' })).toEqual({ added_from: '2026-12-01' });
		expect(narrowedExtra(f('cooled_days=7'), { cooled_days: '30' })).toEqual({ cooled_days: '7' });
		expect(narrowedExtra(f('awaiting=1&awaiting_days=10'), { awaiting: '1', awaiting_days: '3' })).toEqual({ awaiting: '1', awaiting_days: '10' });
		expect(narrowedExtra(f('hygiene=typo'), { hygiene: 'invalid' })).toBeNull();
	});

	it('"Hot, no pipeline card" on a Warm page counts nobody and links nowhere; unfiltered it counts hot contacts off the board', async () => {
		const hot = await contact('Hot', { tier: 'hot' });
		await contact('Warm', { tier: 'warm' });
		const onBoard = await contact('Hotboard', { tier: 'hot' });
		await addToPipeline(db, onBoard, await stage('Lead'), { kind: 'user', id: 1 });
		const tile = async (q: string) =>
			(await loadContactsOverview(db, parseContactsFilter(new URLSearchParams(q)), { period: '30d', tz: 'UTC', now: NOW })).tiles.find((t) => t.key === 'hot_no_pipeline')!;
		const all = await tile('');
		expect(all.value).toBe(1);
		expect(all.href).toContain('tier=hot');
		const warm = await tile('tier=warm');
		expect(warm.value).toBe(0);
		expect(warm.href).toBeNull();
		expect(hot).toBeGreaterThan(0);
	});
});

describe('"Unsubscribed in period" with archived contacts shown and Active picked', () => {
	it('counts and links inside the filter', async () => {
		const id = await contact('Left', { subscribed: 0 });
		await db.prepare(`INSERT INTO unsubscribes (email, contact_id, reason, created_at) SELECT email, id, 'Too many emails', '2026-12-20 10:00:00' FROM contacts WHERE id = ?`).bind(id).run();
		const tile = async (q: string) =>
			(await loadContactsOverview(db, parseContactsFilter(new URLSearchParams(q)), { period: '30d', tz: 'UTC', now: NOW })).tiles.find((t) => t.key === 'unsubscribed')!;
		expect((await tile('archived=all')).value).toBe(1);
		const picked = await tile('archived=all&status=active');
		expect(picked.value).toBe(0);
		expect(new URL(picked.href!, 'https://app.test').searchParams.get('status')).toBe('active');
	});
});

describe('the Data API bulk filter takes several tiers in any order', () => {
	it('any order of real tiers; an unknown one is still refused', () => {
		for (const tier of ['cool,cold', 'cold,cool', 'cold, cool', 'cold,hot,warm']) expect(checkBulkFilter({ tier }).ok, tier).toBe(true);
		for (const tier of ['cold,lukewarm', 'lukewarm', 'cold,cool,vip']) expect(checkBulkFilter({ tier }).ok, tier).toBe(false);
	});
});

describe('no mail server means no MX, no A and no AAAA record', () => {
	/** Answers per type; 'fail' = the lookup failed. */
	const dns = (records: (name: string) => Partial<Record<'MX' | 'A' | 'AAAA', true | 'fail'>>) => {
		const asked: string[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = new URL(String(input));
			const type = url.searchParams.get('type') as 'MX' | 'A' | 'AAAA';
			asked.push(type);
			const got = records(url.searchParams.get('name')!)[type];
			if (got === 'fail') throw new Error('timed out');
			return new Response(JSON.stringify({ Status: 0, Answer: got ? [{ type: { MX: 15, A: 1, AAAA: 28 }[type] }] : [] }), { status: 200 });
		}) as typeof fetch;
		return asked;
	};

	it('an IPv6-only domain is fine, nothing at all is none, a failed lookup is unknown', async () => {
		const asked = dns((n) => (n === 'six.test' ? { AAAA: true } : n === 'mxfail.test' ? { MX: 'fail' } : n === 'afail.test' ? { A: 'fail', AAAA: true } : n === 'sixfail.test' ? { AAAA: 'fail' } : n === 'mx.test' ? { MX: true } : {}));
		expect(await domainMailLookup('six.test')).toEqual({ status: 'ok', lookups: 3 });
		expect(asked).toEqual(['MX', 'A', 'AAAA']);
		expect(await domainMailLookup('nothing.test')).toEqual({ status: 'none', lookups: 3 });
		expect(await domainMailLookup('mx.test')).toEqual({ status: 'ok', lookups: 1 });
		for (const d of ['mxfail.test', 'afail.test', 'sixfail.test']) expect((await domainMailLookup(d)).status, d).toBe('unknown');
	});

	it('only a definite "none" adds someone unsubscribed', async () => {
		dns((n) => (n === 'six.test' ? { AAAA: true } : n === 'sixfail.test' ? { AAAA: 'fail' } : {}));
		await contactsActions.addManual(formEvent('/contacts?/addManual', { emails: 'a@six.test\nb@sixfail.test\nc@nothing.test' }));
		const rows = await db.prepare('SELECT email, subscribed FROM contacts ORDER BY email').all();
		expect(rows.results).toEqual([
			{ email: 'a@six.test', subscribed: 1 },
			{ email: 'b@sixfail.test', subscribed: 1 },
			{ email: 'c@nothing.test', subscribed: 0 }
		]);
	});

	it('the cap counts every question and is never passed; what is left is "not checked"', async () => {
		let asked = dns(() => ({}));
		const none = await mxStatuses(Array.from({ length: 20 }, (_, i) => `n${i}.test`), { max: 20 });
		expect(asked.length).toBe(18);
		expect([none.looked, none.unchecked]).toEqual([6, 14]);
		expect(none.statuses.get('n19.test')).toBe('unknown');
		asked = dns(() => ({ MX: true }));
		const withMx = await mxStatuses(Array.from({ length: 20 }, (_, i) => `m${i}.test`), { max: 20 });
		expect(asked.length).toBeLessThanOrEqual(20);
		expect(withMx.looked).toBe(18);
	});
});

describe('several tiers in the Contacts filter', () => {
	it('parses, round-trips, words a chip and counts either tier', async () => {
		expect(parseTierList('cold, COOL,nope,cool')).toEqual(['cool', 'cold']);
		expect(tierListLabel(['cool', 'cold'])).toBe('Cool or Cold');
		const f = parseContactsFilter(new URLSearchParams('tier=cool,cold'));
		expect(f.tier).toBe('');
		expect(f.tiers).toEqual(['cool', 'cold']);
		expect(contactsFilterParams(f).tier).toBe('cool,cold');
		expect(parseContactsFilter(new URLSearchParams('tier=cold')).tier).toBe('cold');
		expect(contactFilterChips(f).map((c) => c.label)).toContain('Tier: Cool or Cold');
		await contact('A', { tier: 'cool' });
		await contact('B', { tier: 'cold' });
		await contact('C', { tier: 'warm' });
		const w = contactsWhere(f);
		expect((await one<{ n: number }>(`SELECT COUNT(*) AS n FROM contacts ${w.where}`, ...w.params)).n).toBe(2);
	});
});

describe('the Business review number equals what its button opens', () => {
	const ctx: ActionContext = {
		admin: true,
		cur: { fromDay: '2026-11-25', toDay: '2026-12-24' } as any,
		emailCur: { fromDay: '2026-11-25', toDay: '2026-12-21' } as any,
		range: '30d',
		heldForm: null,
		topForm: null,
		failedAutomation: null
	};
	const finding = (key: string, extra: Partial<ReviewFinding> = {}): ReviewFinding =>
		({ key, level: 'info', headline: 'h', detail: 'd', figure: 1, previous: null, change: null, format: 'count', changeUnit: null, today: true, report: { href: '/', label: 'x' }, adminOnly: false, ...extra }) as ReviewFinding;

	it('"cool or cold today" opens the subscribed cool and cold contacts it counts', async () => {
		await contact('Cool', { tier: 'cool' });
		await contact('Cold', { tier: 'cold' });
		await contact('Warm', { tier: 'warm' });
		await contact('Gone', { tier: 'cold', subscribed: 0 });
		await contact('Archived', { tier: 'cool', archived: true });
		const q = await quietToday(db);
		const [main] = findingActions(finding('quiet_today'), ctx);
		const f = parseContactsFilter(new URL(main!.href, 'https://app.test').searchParams);
		const w = contactsWhere(f);
		const opened = (await one<{ n: number }>(`SELECT COUNT(*) AS n FROM contacts ${w.where}`, ...w.params)).n;
		expect(q.quiet).toBe(2);
		expect(opened).toBe(q.quiet);
		expect(main!.label).toBe('See cool and cold subscribers');
	});

	it('a Needs attention step to a broken segment says it can’t be emailed', () => {
		const [a] = findingActions(finding('needs_attention', { level: 'act', action: { href: '/lists/12', label: 'Open the segment' } }), ctx);
		expect(a).toEqual({ kind: 'main', href: '/lists/12', label: 'Open the segment', note: EMAIL_GROUP_NEEDS_FIX });
		const [c] = findingActions(finding('needs_attention', { level: 'act', action: { href: '/campaign/3', label: 'Open the campaign' } }), ctx);
		expect(c!.note).toBeUndefined();
	});
});

describe('Email this group', () => {
	it('opens Compose with the group, or says why not', () => {
		expect(composeForGroupHref(5)).toBe('/compose?include_id=5');
		expect(emailGroupAction({ id: 5, kind: 'segment' })).toEqual({ href: '/compose?include_id=5', label: 'Email this group' });
		expect(emailGroupAction({ id: 5, kind: 'tag' })).toMatchObject({ href: '/compose?include_id=5' });
		expect(emailGroupAction({ id: 5, kind: 'list', archived: true })).toEqual({ blocked: EMAIL_GROUP_ARCHIVED });
		const broken = emailGroupAction({ id: 5, kind: 'segment', broken: 'A rule here uses a deleted company.' });
		expect(broken && 'blocked' in broken ? broken.blocked : '').toContain('deleted company');
		expect(emailGroupAction({ id: 5, kind: 'company' })).toBeNull();
	});
});

describe('Compose opened by Email this group', () => {
	it('chooses the group and nothing else: an archived, deleted or tag id chooses nobody, and nothing is saved', async () => {
		const id = async (name: string, kind: string, archived: string | null = null) =>
			(await one<{ id: number }>('INSERT INTO lists (name, kind, archived_at) VALUES (?, ?, ?) RETURNING id', `${P}${name}`, kind, archived)).id;
		const list = await id('l', 'list');
		const empty = await id('s', 'segment');
		const gone = await id('a', 'list', '2026-12-01 00:00:00');
		const tag = await id('t', 'tag');
		const open = async (q: string) => (await composeLoad({ ...formEvent(`/compose?${q}`, {}), depends: () => {} } as any)) as any;
		expect((await open(`include_id=${list}`)).initialIncludeIds).toEqual([list]);
		const e = await open(`include_id=${empty}`);
		expect(e.initialIncludeIds).toEqual([empty]);
		expect(e.segments.find((x: any) => x.id === empty).recipients).toBe(0);
		for (const q of [`include_id=${gone}`, 'include_id=999999', 'include_id=abc']) expect((await open(q)).initialIncludeIds).toEqual([]);
		const t = await open(`include_id=${tag}`);
		expect(t.initialIncludeIds).toEqual([]);
		expect(t.prefillTags).toEqual([{ id: tag, name: `${P}t` }]);
		expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM campaigns')).n).toBe(0);
	});
});

describe('a segment page says its rules in words', () => {
	it('one line per rule, with names', () => {
		const w = segmentRulesWords(
			{ match: 'any', rules: [{ field: 'tag', op: 'is', value: 'vip' }, { field: 'list', op: 'in', value: '3' }, { field: 'score_value', op: 'gte', value: '50', value2: '2' }, null] },
			{ list: (id) => (id === 3 ? 'Newsletter' : null), score: (id) => (id === 2 ? 'Lead score' : null) }
		)!;
		expect(w.intro).toBe('Everyone who matches any of:');
		expect(w.lines).toEqual(['has tag “vip”', 'is in “Newsletter”', '“Lead score” is at least 50', 'a condition that could not be read']);
		expect(segmentRulesWords({ match: 'all', rules: [] })).toBeNull();
	});
});

describe('New segment on the Segments page opens it', () => {
	const create = async (fields: Record<string, string>, kind = 'segment'): Promise<any> => {
		try {
			return await groupsActions.create(formEvent(`/groups/${kind}?/create`, fields, { params: { kind } }));
		} catch (e) {
			return e; // a redirect is thrown
		}
	};

	it('by rules opens the rule editor, by hand opens the segment, a list stays put', async () => {
		const rules = await create({ name: `${P}rules`, build: 'rules' });
		const id1 = (await one<{ id: number }>('SELECT id FROM lists WHERE name = ?', `${P}rules`)).id;
		expect(rules).toMatchObject({ status: 303, location: `/lists/${id1}?rules=open` });
		const hand = await create({ name: `${P}hand`, build: 'hand' });
		const id2 = (await one<{ id: number }>('SELECT id FROM lists WHERE name = ?', `${P}hand`)).id;
		expect(hand).toMatchObject({ status: 303, location: `/lists/${id2}` });
		expect(await create({ name: `${P}list` }, 'list')).toEqual({ ok: true });
	});
});

describe('Setup checks the mail token key like Integrations', () => {
	it('set but unusable needs attention, and the key is never shown', () => {
		const good = 'A'.repeat(43); // 32 zero bytes, base64url
		expect(mailTokenKeyCheck(good, 'fix').state).toBe('ready');
		const bad = mailTokenKeyCheck('not-a-key-891', 'fix');
		expect(bad.state).toBe('attention');
		expect(bad.detail).toBe(MAIL_KEY_INVALID_DETAIL);
		expect(JSON.stringify(bad)).not.toContain('not-a-key-891');
		expect(JSON.stringify(mailTokenKeyCheck(good, 'fix'))).not.toContain(good);
		expect(mailTokenKeyCheck(undefined, 'fix').state).toBe('optional');
	});
});

describe('Mark won asks for the value and says who', () => {
	it('reads the value, a skip and a bad amount', () => {
		const fd = (f: Record<string, string>) => {
			const d = new FormData();
			for (const [k, v] of Object.entries(f)) d.set(k, v);
			return d;
		};
		expect(wonValueFrom(fd({ won_value: '$1,200' }))).toEqual({ value: 1200 });
		expect(wonValueFrom(fd({ won_value: '' }))).toEqual({ value: null });
		expect(wonValueFrom(fd({ won_value: '1200', skip_value: '1' }))).toEqual({ value: null });
		expect(wonValueFrom(fd({ won_value: 'lots' }))).toEqual({ error: WON_VALUE_ERROR });
	});

	it('marks won with the value, names the person, and refuses a bad value before moving', async () => {
		const a = await contact('Ann');
		await addToPipeline(db, a, await stage('Lead'), { kind: 'user', id: 1 });
		const bad = await boardActions.mark(formEvent('/pipeline?/mark', { contact_id: String(a), kind: 'won', won_value: 'lots' }));
		expect((bad as any).status).toBe(400);
		expect((await cardFor(db, a)).card!.stage_kind).toBe('open');
		const ok = await boardActions.mark(formEvent('/pipeline?/mark', { contact_id: String(a), kind: 'won', won_value: '900' }));
		expect(ok).toEqual({ pipelineOk: 'Won: Ann. The value is saved.' });
		const card = (await cardFor(db, a)).card!;
		expect(card.stage_kind).toBe('won');
		expect(card.value).toBe(900);

		// The value is saved first: when the move is then refused, the message says both.
		const h = await contact('Half');
		await addToPipeline(db, h, await stage('Lead'), { kind: 'user', id: 1 });
		const half: any = await boardActions.mark(formEvent('/pipeline?/mark', { contact_id: String(h), kind: 'won', won_value: '700', lost_reason: 'x'.repeat(5000) }));
		expect(half.status).toBe(400);
		expect(half.data.pipelineError).toMatch(/^The value was saved, but the deal was not moved: /);
		expect((await cardFor(db, h)).card).toMatchObject({ value: 700, stage_kind: 'open' });

		const b = await contact('Bo');
		await addToPipeline(db, b, await stage('Lead'), { kind: 'user', id: 1 });
		const moved = await boardActions.move(formEvent('/pipeline?/move', { contact_id: String(b), stage_id: String(await stage('Won')), skip_value: '1', won_value: '5' }));
		expect(moved).toEqual({ pipelineOk: 'Won: Bo. No value yet: add one with Edit when you know it.' });
		expect((await cardFor(db, b)).card!.value).toBeNull();
		// Skipped and blank are "no value", never 0.
		expect(await one('SELECT value FROM pipeline_cards WHERE contact_id = ?', b)).toEqual({ value: null });
		// Reordering a card inside the won stage is not a new win.
		const wonStage = String(await stage('Won'));
		expect(await boardActions.move(formEvent('/pipeline?/move', { contact_id: String(b), stage_id: wonStage, position: '0' }))).toEqual({ pipelineOk: 'Moved.' });
		// A move into an open stage still just says Moved.
		const c = await contact('Cy');
		await addToPipeline(db, c, await stage('Lead'), { kind: 'user', id: 1 });
		expect(await boardActions.move(formEvent('/pipeline?/move', { contact_id: String(c), stage_id: String(await stage('Proposal')) }))).toEqual({ pipelineOk: 'Moved.' });
	});
});

describe('a won deal starts its automation once, with the value already saved', () => {
	it('by Mark won and by a move; pressing it again starts nothing', async () => {
		const won = await stage('Won');
		const auto = (await one<{ id: number }>(`INSERT INTO automations (name, status, reentry, trigger_type, trigger_stage_id) VALUES (?, 'active', 'multiple', 'pipeline_stage_entered', ?) RETURNING id`, `${P}won`, won)).id;
		await db.batch([
			db.prepare(`INSERT INTO automation_steps (automation_id, position, delay_before_seconds, subject, body_md, from_email, type, tag_action, tag_name) VALUES (?, 0, 0, '', '', '', 'tag', 'add', 'won')`).bind(auto),
			// The value each card had at the moment its pass began.
			db.prepare('CREATE TABLE ftu891_seen (contact_id INTEGER, value INTEGER)'),
			db.prepare(`CREATE TRIGGER ftu891_t AFTER INSERT ON automation_enrollments BEGIN
				INSERT INTO ftu891_seen SELECT NEW.contact_id, (SELECT value FROM pipeline_cards WHERE contact_id = NEW.contact_id); END`)
		]);
		await syncLegacyTrigger(db, auto);
		try {
			const a = await contact('Ann');
			const b = await contact('Bo');
			for (const id of [a, b]) await addToPipeline(db, id, await stage('Lead'), { kind: 'user', id: 1 });
			const mark = () => boardActions.mark(formEvent('/pipeline?/mark', { contact_id: String(a), kind: 'won', won_value: '900' }));
			await mark();
			await mark();
			const move = () => boardActions.move(formEvent('/pipeline?/move', { contact_id: String(b), stage_id: String(won), won_value: '' }));
			await move();
			await move();
			const seen = await db.prepare('SELECT contact_id, value FROM ftu891_seen ORDER BY contact_id').all();
			expect(seen.results).toEqual([{ contact_id: a, value: 900 }, { contact_id: b, value: null }]);
		} finally {
			await db.batch([
				db.prepare('DROP TRIGGER ftu891_t'),
				db.prepare('DROP TABLE ftu891_seen'),
				db.prepare('DELETE FROM automation_enrollments WHERE automation_id = ?').bind(auto),
				db.prepare('DELETE FROM automation_steps WHERE automation_id = ?').bind(auto),
				db.prepare('DELETE FROM automations WHERE id = ?').bind(auto)
			]);
		}
	});
});

describe('the Pipeline header counts open deals like the Dashboard', () => {
	it('open stages only, archived contacts left out', async () => {
		const user = { kind: 'user' as const, id: 1 };
		const a = await contact('Open1');
		const b = await contact('Open2');
		const c = await contact('Arch', { archived: true });
		const d = await contact('Winner');
		await addToPipeline(db, a, await stage('Lead'), user, { value: 100 });
		await addToPipeline(db, b, await stage('Proposal'), user);
		await addToPipeline(db, c, await stage('Lead'), user, { value: 50 });
		await addToPipeline(db, d, await stage('Won'), user, { value: 999 });
		const board = await boardData(db, {});
		const header = openDealsHeader(board.stages);
		const summary = await loadPipelineSummary(db, NOW);
		expect(header).toEqual({ count: 2, value: 100 });
		expect(header.count).toBe(summary.open_count);
		expect(header.value).toBe(summary.open_value);
		expect(openDealsText(1)).toBe('1 open deal');
		expect(openDealsText(2)).toBe('2 open deals');
	});
});

describe('imports and adding by hand say who came in unsubscribed', () => {
	it('one reason per contact, in order, with "was" / "were"', () => {
		const why = unsubscribedWhy([
			{ invalid: true, prior: true, columnNo: true },
			{ invalid: false, prior: true, columnNo: false },
			{ invalid: false, prior: false, columnNo: true },
			{ invalid: false, prior: false, columnNo: false }
		]);
		expect(why).toEqual({ total: 3, noMailServer: 1, optedOut: 1, byColumn: 1 });
		expect(unsubscribedWhyText(why)).toBe(
			'3 new contacts came in unsubscribed: 1 has no mail server or a throwaway address, 1 was unsubscribed before, 1 is not marked subscribed in the Subscribed column. Nothing is sent to them.'
		);
		expect(unsubscribedWhyText({ total: 0, noMailServer: 0, optedOut: 0, byColumn: 0 })).toBeNull();
		expect(wasWere(1)).toBe('1 was');
		expect(wasWere(3)).toBe('3 were');
	});

	it('adding by hand puts a new address with no mail server in unsubscribed, like an import, and links to them', async () => {
		const out: any = await contactsActions.addManual(formEvent('/contacts?/addManual', { emails: `a@nomx.test\nb@ourco.example` }));
		const sub = async (e: string) => (await one<{ id: number; subscribed: number }>('SELECT id, subscribed FROM contacts WHERE email = ?', e));
		expect((await sub('a@nomx.test')).subscribed).toBe(0);
		expect((await sub('b@ourco.example')).subscribed).toBe(1);
		expect(out.unsubscribed).toMatchObject({ total: 1, noMailServer: 1 });
		expect(out.keptPeople).toEqual({ people: [{ id: (await sub('a@nomx.test')).id, email: 'a@nomx.test' }], more: 0 });

		const csv = 'email\nc@nomx.test\nd@ourco.example\nb@ourco.example\n';
		const fd = new FormData();
		fd.set('file', new File([csv], 'people.csv', { type: 'text/csv' }));
		fd.set('email_col', 'email');
		fd.set('list_name', `${P}import`);
		const preview: any = await contactsActions.importPreview({ platform: { env }, request: new Request('https://app.test/contacts?/importPreview', { method: 'POST', body: fd }) } as any);
		expect(preview.preview.subscription).toMatchObject({ newCount: 2, existingCount: 1 });
		const imported: any = await contactsActions.import({ platform: { env }, request: new Request('https://app.test/contacts?/import', { method: 'POST', body: fd }) } as any);
		expect((await sub('c@nomx.test')).subscribed).toBe(0);
		expect(imported.unsubscribed).toMatchObject({ total: 1, noMailServer: 1 });
	});
});

describe('adding by hand never turns anyone back on', () => {
	it('an existing unsubscribed contact stays so and is linked; one waiting to confirm is left alone', async () => {
		await db.batch([
			db.prepare(`INSERT INTO contacts (email, subscribed) VALUES ('out@ourco.example', 0)`),
			db.prepare(`INSERT INTO contacts (email, subscribed) VALUES ('live@nomx.test', 1)`),
			db.prepare(`INSERT INTO contacts (email, subscribed, confirm_pending) VALUES ('wait@ourco.example', 0, 1)`),
			db.prepare(`INSERT INTO unsubscribes (email, reason) VALUES ('gone@ourco.example', 'No longer interested')`)
		]);
		const out: any = await contactsActions.addManual(
			formEvent('/contacts?/addManual', { emails: 'out@ourco.example\nlive@nomx.test\nwait@ourco.example\ngone@ourco.example\nnew@ourco.example' })
		);
		const rows = await db.prepare('SELECT email, subscribed, confirm_pending FROM contacts ORDER BY email').all();
		expect(rows.results).toEqual([
			{ email: 'gone@ourco.example', subscribed: 0, confirm_pending: 0 },
			{ email: 'live@nomx.test', subscribed: 1, confirm_pending: 0 },
			{ email: 'new@ourco.example', subscribed: 1, confirm_pending: 0 },
			{ email: 'out@ourco.example', subscribed: 0, confirm_pending: 0 },
			{ email: 'wait@ourco.example', subscribed: 0, confirm_pending: 1 }
		]);
		expect(out.unsubscribed).toEqual({ total: 1, noMailServer: 0, optedOut: 1, byColumn: 0 });
		expect(out.stayedUnsubscribed).toBe(1);
		expect(out.keptPeople.people.map((p: any) => p.email)).toEqual(['out@ourco.example', 'gone@ourco.example']);
	});
});

describe('Resubscribe on people already subscribed records their agreement', () => {
	it('says so instead of "Resubscribed 0"', async () => {
		const id = await contact('Back');
		const email = (await one<{ email: string }>('SELECT email FROM contacts WHERE id = ?', id)).email;
		await db.prepare(`INSERT INTO unsubscribes (email, reason) VALUES (?, 'Too many emails')`).bind(email).run();
		const out = await bulkResubscribe(db, { ok: true, ids: [id], all: false, missing: 0 });
		const message = out.ok ? out.message : '';
		expect(message.startsWith(recordedText(1))).toBe(true);
		expect(message).not.toMatch(/Resubscribed 0/);
		const open = await one<{ n: number }>('SELECT COUNT(*) AS n FROM unsubscribes WHERE email = ? AND resubscribed_at IS NULL', email);
		expect(open.n).toBe(0);
	});
});

describe('kept unsubscribed shows as text on a form submission', () => {
	it('reads the stored detail', () => {
		expect(keptUnsubscribedNote('kept unsubscribed: no consent')).toBe('Kept unsubscribed: no consent was given on the form.');
		expect(keptUnsubscribedNote('hygiene ok; kept unsubscribed: was unsubscribed before, no consent')).toMatch(/unsubscribed before/);
		expect(keptUnsubscribedNote('pending confirmation: confirm email sent')).toBeNull();
		expect(keptUnsubscribedNote(null)).toBeNull();
	});
});

describe('Retry emails that may have been sent', () => {
	it('does not count ordinary failures as still failed', () => {
		expect(retryOutcome(true, 1, 3, 0)).toEqual({ retried: 1, stillFailed: 0 });
		expect(retryOutcome(true, 0, 3, 1)).toEqual({ retried: 0, stillFailed: 1 });
		expect(retryOutcome(false, 2, 3, 1)).toEqual({ retried: 2, stillFailed: 2, stillMaybeSent: 1 });
	});
});

describe('the left-out count reads the group’s own audience rows', () => {
	it('same numbers: only campaigns that leave the group out and don’t send to it', async () => {
		const g = (await one<{ id: number }>(`INSERT INTO lists (name, kind) VALUES (?, 'list') RETURNING id`, `${P}g`)).id;
		const other = (await one<{ id: number }>(`INSERT INTO lists (name, kind) VALUES (?, 'list') RETURNING id`, `${P}o`)).id;
		const camp = async (listId: number) => (await one<{ id: number }>(`INSERT INTO campaigns (subject, body_md, body_html, from_email, list_id, status) VALUES ('s', '', '', 'me@ourco.example', ?, 'draft') RETURNING id`, listId)).id;
		const c1 = await camp(other);
		const c2 = await camp(other);
		const c3 = await camp(g);
		await db.batch([
			db.prepare(`INSERT INTO campaign_audiences (campaign_id, list_id, mode) VALUES (?, ?, 'exclude')`).bind(c1, g),
			db.prepare(`INSERT INTO campaign_audiences (campaign_id, list_id, mode) VALUES (?, ?, 'include')`).bind(c2, g),
			db.prepare(`INSERT INTO campaign_audiences (campaign_id, list_id, mode) VALUES (?, ?, 'exclude')`).bind(c3, g)
		]);
		const n = await one<{ n: number }>(`SELECT ${leftOutCampaignsSql('l')} AS n FROM lists l WHERE l.id = ?`, g);
		expect(n.n).toBe(1);
	});
});

describe('sign in with the email address', () => {
	async function user(login: string, email: string, password: string): Promise<number> {
		return (await one<{ id: number }>(
			`INSERT INTO users (github_login, role, email, password_hash) VALUES (?, 'member', ?, ?) RETURNING id`,
			login,
			email,
			await hashPassword(password, 1000)
		)).id;
	}

	it('the email works, every wrong sign-in gets the same answer, and tries count under the username', async () => {
		const pw = ['correct', 'horse', 'battery', '891'].join('-');
		const id = await user(`${P}ann`, 'ann.lee@ourco.example', pw);
		expect(await signInWithPassword(db, { username: 'Ann.Lee@ourco.example', password: pw, ip: '198.51.100.7' })).toEqual({ ok: true, userId: id });
		const wrongPw = await signInWithPassword(db, { username: 'ann.lee@ourco.example', password: 'nope', ip: '198.51.100.7' });
		const wrongUser = await signInWithPassword(db, { username: 'nobody@ourco.example', password: pw, ip: '198.51.100.7' });
		expect(wrongPw).toEqual({ ok: false, status: 401 });
		expect(wrongUser).toEqual(wrongPw);
		const counted = await one<{ n: number }>('SELECT COUNT(*) AS n FROM login_attempts WHERE username = ? AND ok = 0', usernameAttemptKey(`${P}ann`));
		expect(counted.n).toBe(1);
		// Four more wrong tries by email lock the username too.
		for (let i = 0; i < 4; i++) await signInWithPassword(db, { username: 'ann.lee@ourco.example', password: 'nope', ip: `198.51.100.${10 + i}` });
		const locked = await signInWithPassword(db, { username: `${P}ann`, password: pw, ip: '198.51.100.99' });
		expect(locked).toMatchObject({ ok: false, status: 429 });
	});
});

describe('sign in with the email address: nobody else’s account, no telling answers', () => {
	const add = async (login: string, email: string | null, password: string | null, disabled = false) =>
		(await one<{ id: number }>(
			`INSERT INTO users (github_login, role, email, password_hash, disabled_at) VALUES (?, 'member', ?, ?, ?) RETURNING id`,
			login, email, password ? await hashPassword(password, 1000) : null, disabled ? '2026-12-01 00:00:00' : null
		)).id;
	const pw = (n: number) => ['long', 'pass', 'phrase', String(n)].join('-');
	const attempt = (username: string, password: string, ip = '198.51.100.20') => signInWithPassword(db, { username, password, ip });
	const failures = async (name: string) => (await one<{ n: number }>('SELECT COUNT(*) AS n FROM login_attempts WHERE username = ? AND ok = 0', usernameAttemptKey(name))).n;

	it('two people can’t share an address (in any letter case), and a username wins over an email', async () => {
		await add(`${P}a`, 'Shared@ourco.example', pw(1));
		await expect(add(`${P}b`, 'shared@OURCO.example', pw(2))).rejects.toThrow(/UNIQUE/);
		// Someone whose username is written like another person's address: that name is theirs alone.
		const named = await add(`${P}c@ourco.example`, null, pw(3));
		await add(`${P}d`, `${P}c@ourco.example`, pw(4));
		expect(await attempt(`${P}c@ourco.example`, pw(3))).toEqual({ ok: true, userId: named });
		expect(await attempt(`${P}c@ourco.example`, pw(4))).toEqual({ ok: false, status: 401 });
	});

	it('disabled, no password, someone else’s password, no such person: one answer', async () => {
		await add(`${P}off`, 'off@ourco.example', pw(5), true);
		await add(`${P}gh`, 'gh@ourco.example', null);
		await add(`${P}ok`, 'ok@ourco.example', pw(6));
		const same = { ok: false, status: 401 };
		expect(await attempt('off@ourco.example', pw(5))).toEqual(same);
		expect(await attempt('gh@ourco.example', '')).toEqual(same);
		expect(await attempt('gh@ourco.example', pw(6))).toEqual(same);
		expect(await attempt('ok@ourco.example', pw(5))).toEqual(same);
		expect(await attempt('nobody@ourco.example', pw(6))).toEqual(same);
		expect(await attempt('', pw(6))).toEqual(same);
		expect(await attempt('ourco.example', pw(6))).toEqual(same); // never a partial match
		expect(await attempt('%@ourco.example', pw(6))).toEqual(same);
	});

	it('tries by username and by email add up, and an unknown address locks the same way', async () => {
		await add(`${P}mix`, 'mix@ourco.example', pw(7));
		for (let i = 0; i < 5; i++) expect(await attempt(i % 2 ? `${P}MIX` : 'Mix@ourco.example', 'wrong', `198.51.100.${30 + i}`)).toMatchObject({ status: 401 });
		expect(await failures(`${P}mix`)).toBe(5);
		expect(await attempt('mix@ourco.example', pw(7), '198.51.100.90')).toMatchObject({ status: 429 });
		expect(await attempt(`${P}mix`, pw(7), '198.51.100.91')).toMatchObject({ status: 429 });
		for (let i = 0; i < 5; i++) await attempt('ghost@ourco.example', 'wrong', `198.51.100.${50 + i}`);
		expect(await attempt('ghost@ourco.example', 'wrong', '198.51.100.92')).toMatchObject({ status: 429 });
	});
});

describe('a waiting assistant card can be cancelled with no model key', () => {
	it('cancels, answers the paused call, and starts no turn', async () => {
		const uid = (await one<{ id: number }>(`INSERT INTO users (github_login, role) VALUES (?, 'admin') RETURNING id`, `${P}op`)).id;
		const thread = await createThread(db, uid, 'claude-sonnet-5-5', null, 'Test');
		const row = await one<{ id: number }>(
			`INSERT INTO ai_actions (thread_id, user_id, tool, input, status, after) VALUES (?, ?, 'add_tag', ?, 'pending', NULL) RETURNING id`,
			thread,
			uid,
			JSON.stringify({ tool_use_id: 'toolu_891', args: {} })
		);
		const url = new URL(`https://app.test/api/assistant/actions/${row.id}`);
		const event = {
			url,
			params: { id: String(row.id) },
			request: new Request(url, { method: 'POST', body: JSON.stringify({ op: 'cancel' }), headers: { 'content-type': 'application/json' } }),
			locals: { user: { id: uid, github_login: `${P}op`, role: 'admin', name: null, avatar_url: null, tourSeen: true, navLayout: 'top' } },
			platform: { env: { ...(env as any), ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '' } }
		} as any;
		const res = await handleAction(event);
		expect(res.status).toBe(200);
		expect(res.headers.get('content-type')).toContain('application/json');
		const body = (await res.json()) as { note: string; action: { status: string } };
		expect(body.note).toBe(CANCELLED_WITHOUT_TURN);
		expect((await one<{ status: string }>('SELECT status FROM ai_actions WHERE id = ?', row.id)).status).toBe('cancelled');
		const answered = await one<{ n: number }>(`SELECT COUNT(*) AS n FROM ai_messages WHERE thread_id = ? AND role = 'tool'`, thread);
		expect(answered.n).toBe(1);
	});
});
