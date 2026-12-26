// #872: Business review next steps. Each finding's actions (href and label), the member view, and
// that no action ever points at something that sends, schedules, activates, enrolls or writes.
// One fixed clock: Date is faked to NOW and NOW is passed everywhere.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { env } from 'cloudflare:test';
import {
	buildBusinessReview,
	findingActions,
	reviewPeriods,
	emailPeriod,
	topRow,
	SAVE_SEGMENT_PARAM,
	WIN_BACK_HREF,
	ADDED_LIST_NOTE,
	QUIET_LIST_NOTE,
	type ActionContext,
	type ReviewAction,
	type ReviewFinding,
	type ReviewLevel
} from '../src/lib/server/reports/review';
import type { ReportResult } from '../src/lib/server/reports/engine';
import reviewPage from '../src/routes/reports/review/+page.svelte?raw';
import overviewSource from '../src/lib/components/ContactsOverview.svelte?raw';
import emailSource from '../src/lib/review-email.ts?raw';
import deliverabilityPage from '../src/routes/deliverability/+page.svelte?raw';
import { actions as contactsActions } from '../src/routes/contacts/+page.server';
import { actionNotes, FROM_REVIEW_FIELD, shortPeriodText } from '../src/lib/business-review-view';
import { syncLegacyTrigger } from './legacy-trigger';

const db = (env as { DB: D1Database }).DB;
const PREFIX = 'bra872-';
const NOW = new Date('2026-06-15T19:00:00Z');
const UTC = 'UTC';

const periods = reviewPeriods(NOW, UTC, '30d');
const CUR = periods.current;
const EMAIL = emailPeriod(CUR, UTC);

function ctx(over: Partial<ActionContext> = {}): ActionContext {
	return {
		admin: true,
		cur: CUR,
		emailCur: EMAIL,
		range: '30d',
		heldForm: { id: '7', name: 'Newsletter' },
		topForm: { id: '8', name: 'Contact us' },
		failedAutomation: { id: '9', name: 'Welcome' },
		...over
	};
}

function finding(key: string, level: ReviewLevel = 'info', extra: Partial<ReviewFinding> = {}): ReviewFinding {
	return {
		key,
		level,
		headline: 'A headline.',
		detail: 'A detail.',
		figure: 1,
		previous: null,
		change: null,
		format: 'count',
		changeUnit: null,
		today: false,
		report: { href: '/reports/b/x', label: 'X' },
		adminOnly: false,
		...extra
	};
}

const KEYS = [
	'audience',
	'went_quiet',
	'quiet_today',
	'click_rate',
	'best_campaign',
	'weakest_campaign',
	'bounce_rate',
	'complaint_rate',
	'unsub_rate',
	'unsub_reason',
	'form_held',
	'form_submissions',
	'automation_failed',
	'needs_attention',
	'deals_won',
	'wins_email',
	'money_owed'
];
const LEVELS: ReviewLevel[] = ['act', 'watch', 'good', 'info'];
/** The links the rules already carry (the email's one link): the default next step. */
const OLD_ACTION: Record<string, { href: string; label: string }> = {
	best_campaign: { href: '/campaign/3', label: 'Open the campaign' },
	weakest_campaign: { href: '/campaign/4', label: 'Open the campaign' },
	needs_attention: { href: '/campaign/5', label: 'Open the campaign' },
	deals_won: { href: '/pipeline', label: 'Open Pipeline' },
	wins_email: { href: '/pipeline', label: 'Open Pipeline' }
};

function actionsFor(key: string, level: ReviewLevel, c: ActionContext): ReviewAction[] {
	return findingActions(finding(key, level, OLD_ACTION[key] ? { action: OLD_ACTION[key] } : {}), c);
}

function query(href: string): URLSearchParams {
	return new URL(href, 'http://app.test').searchParams;
}

describe('each finding’s next steps', () => {
	it('audience: a net loss shows recent unsubscribes (all statuses, to today)', () => {
		const [a, ...rest] = actionsFor('audience', 'watch', ctx());
		expect(rest).toEqual([]);
		expect(a).toEqual({ kind: 'main', label: 'See recent unsubscribes', href: '/contacts?status=all&unsub_from=2026-05-16' });
		expect(actionsFor('audience', 'act', ctx())[0]!.href).toBe(a!.href);
	});

	it('audience: a gain shows contacts added in this period, says how it differs, offers to save them', () => {
		const [a, b] = actionsFor('audience', 'good', ctx());
		expect(a).toEqual({
			kind: 'main',
			label: 'See contacts added in this period',
			href: '/contacts?added_from=2026-05-16&added_to=2026-06-14',
			note: ADDED_LIST_NOTE
		});
		expect(ADDED_LIST_NOTE).toMatch(/UTC/);
		expect(ADDED_LIST_NOTE).toMatch(/can differ from the count/);
		expect(b!.kind).toBe('quiet');
		expect(b!.label).toBe('Save them as a segment');
		const q = query(b!.href);
		expect(q.get('added_from')).toBe('2026-05-16');
		expect(q.get('added_to')).toBe('2026-06-14');
		expect(q.get(SAVE_SEGMENT_PARAM)).toBe('Contacts added 16 May to 14 Jun 2026');
		expect(actionsFor('audience', 'info', ctx())).toEqual([a, b]);
	});

	it('went quiet: save who is quiet now as a segment, and draft a win-back email with no audience', () => {
		const [a, b] = actionsFor('went_quiet', 'watch', ctx());
		expect(a!.kind).toBe('main');
		expect(a!.label).toBe('Save contacts who are quiet now as a segment');
		expect(a!.label).not.toMatch(/these contacts/i);
		expect(a!.note).toBe(QUIET_LIST_NOTE);
		expect(QUIET_LIST_NOTE).toBe('The list shows who is quiet today, so it can differ from the count.');
		const q = query(a!.href);
		expect(new URL(a!.href, 'http://app.test').pathname).toBe('/contacts');
		expect(q.get('cooled_days')).toBe('31');
		expect(q.get(SAVE_SEGMENT_PARAM)).toBe('Quiet now (review of 16 May to 14 Jun 2026)');
		expect(b).toEqual({ kind: 'quiet', label: 'Draft a win-back email', href: WIN_BACK_HREF });
		// No audience is chosen: Compose's audience parameters are never set.
		expect(query(b!.href).has('include_id')).toBe(false);
		expect(query(b!.href).has('list_id')).toBe(false);
		expect(query(b!.href).get('reengage')).toBe('1');
		expect(query(actionsFor('went_quiet', 'info', ctx({ range: '7d' }))[0]!.href).get('cooled_days')).toBe('8');
	});

	it('went quiet: the win-back draft shows only at act or watch, never at good', () => {
		expect(actionsFor('went_quiet', 'act', ctx()).map((a) => a.href)).toContain(WIN_BACK_HREF);
		expect(actionsFor('went_quiet', 'watch', ctx()).map((a) => a.href)).toContain(WIN_BACK_HREF);
		const good = actionsFor('went_quiet', 'good', ctx());
		expect(good.length).toBe(1);
		expect(good.some((a) => a.href.startsWith('/compose'))).toBe(false);
		expect(actionsFor('went_quiet', 'info', ctx()).some((a) => a.href.startsWith('/compose'))).toBe(false);
	});

	it('every prefilled name carries the period’s own days, so each period’s name is new', () => {
		const names = (c: ActionContext) =>
			KEYS.flatMap((key) => LEVELS.flatMap((level) => actionsFor(key, level, c)))
				.map((a) => query(a.href).get(SAVE_SEGMENT_PARAM))
				.filter((n): n is string => n != null);
		const now = names(ctx());
		expect(new Set(now)).toEqual(
			new Set(['Contacts added 16 May to 14 Jun 2026', 'Quiet now (review of 16 May to 14 Jun 2026)', 'Cool or cold (review of 16 May to 14 Jun 2026)'])
		);
		// The next week, and the same week in another range, give other names.
		const later = reviewPeriods(new Date(NOW.getTime() + 7 * 86_400_000), UTC, '30d').current;
		const week = reviewPeriods(NOW, UTC, '7d').current;
		for (const other of [names(ctx({ cur: later })), names(ctx({ cur: week, range: '7d' }))]) {
			expect(other.length).toBe(now.length);
			for (const n of other) expect(now).not.toContain(n);
		}
		expect(shortPeriodText(later)).toBe('23 May to 21 Jun 2026');
		// Within the box's 60 characters, even across a year end.
		const span = { fromDay: '2025-10-25', toDay: '2026-01-22' };
		expect(shortPeriodText(span)).toBe('25 Oct 2025 to 22 Jan 2026');
		for (const n of names(ctx({ cur: { ...CUR, ...span } }))) expect(n.length).toBeLessThanOrEqual(60);
	});

	it('only went quiet offers a win-back draft', () => {
		for (const key of KEYS.filter((k) => k !== 'went_quiet')) {
			for (const level of LEVELS) expect(actionsFor(key, level, ctx()).some((a) => a.href.startsWith('/compose'))).toBe(false);
		}
	});

	it('cool or cold today: see the cool and cold subscribers it counts, save them as a segment (#891)', () => {
		const [a, b] = actionsFor('quiet_today', 'info', ctx());
		expect(a).toEqual({ kind: 'main', label: 'See cool and cold subscribers', href: '/contacts?status=subscribed&tier=cool%2Ccold' });
		expect(b!.kind).toBe('quiet');
		expect(b!.label).toBe('Save them as a segment');
		expect(query(b!.href).get('tier')).toBe('cool,cold');
		expect(query(b!.href).get(SAVE_SEGMENT_PARAM)).toBe('Cool or cold (review of 16 May to 14 Jun 2026)');
	});

	it('click rate has no next step (the report link is enough)', () => {
		for (const level of LEVELS) expect(actionsFor('click_rate', level, ctx())).toEqual([]);
	});

	it('best, weakest, Needs attention, deals won and wins from email keep their one link', () => {
		for (const key of Object.keys(OLD_ACTION)) {
			expect(actionsFor(key, 'info', ctx())).toEqual([{ kind: 'main', ...OLD_ACTION[key] }]);
		}
		expect(findingActions(finding('needs_attention', 'act'), ctx())).toEqual([]);
	});

	it('bounces and complaints: the suppressed list, then (admins) the alert settings', () => {
		for (const key of ['bounce_rate', 'complaint_rate']) {
			expect(actionsFor(key, 'act', ctx())).toEqual([
				{ kind: 'main', label: 'Open the suppressed list', href: '/deliverability#suppressed' },
				{ kind: 'quiet', label: 'Alert settings', href: '/settings/deliverability' }
			]);
			expect(actionsFor(key, 'act', ctx({ admin: false }))).toEqual([{ kind: 'main', label: 'Open the suppressed list', href: '/deliverability#suppressed' }]);
		}
		expect(deliverabilityPage).toContain('id="suppressed"');
	});

	it('unsubscribe rate and reason: recent unsubscribes; the reason adds (admins) the unsubscribe page settings', () => {
		expect(actionsFor('unsub_rate', 'watch', ctx())).toEqual([
			{ kind: 'main', label: 'See recent unsubscribes', href: `/contacts?status=all&unsub_from=${EMAIL.fromDay}` }
		]);
		expect(actionsFor('unsub_reason', 'info', ctx())).toEqual([
			{ kind: 'main', label: 'See recent unsubscribes', href: '/contacts?status=all&unsub_from=2026-05-16' },
			{ kind: 'quiet', label: 'Unsubscribe page settings', href: '/settings/unsubscribe' }
		]);
		expect(actionsFor('unsub_reason', 'info', ctx({ admin: false })).map((a) => a.href)).toEqual(['/contacts?status=all&unsub_from=2026-05-16']);
	});

	it('forms: the form’s own page (held: its Submissions tab), then Forms', () => {
		expect(actionsFor('form_held', 'act', ctx())).toEqual([
			{ kind: 'main', label: 'Open “Newsletter” submissions', href: '/forms/7?tab=submissions' },
			{ kind: 'quiet', label: 'Open Forms', href: '/forms' }
		]);
		expect(actionsFor('form_submissions', 'watch', ctx())).toEqual([
			{ kind: 'main', label: 'Open “Contact us”', href: '/forms/8' },
			{ kind: 'quiet', label: 'Open Forms', href: '/forms' }
		]);
		expect(actionsFor('form_held', 'act', ctx({ heldForm: null }))).toEqual([{ kind: 'main', label: 'Open Forms', href: '/forms' }]);
	});

	it('a form or automation with no name says “this form” / “this automation”, never empty quotes', () => {
		const blank = ctx({ heldForm: { id: '7', name: '' }, topForm: { id: '8', name: '  ' }, failedAutomation: { id: '9', name: '' } });
		expect(actionsFor('form_held', 'act', blank)[0]).toEqual({ kind: 'main', label: 'Open this form’s submissions', href: '/forms/7?tab=submissions' });
		expect(actionsFor('form_submissions', 'info', blank)[0]).toEqual({ kind: 'main', label: 'Open this form', href: '/forms/8' });
		expect(actionsFor('automation_failed', 'watch', blank)[0]).toEqual({
			kind: 'main',
			label: 'See all failed passes in this automation',
			href: '/automations/9?insp_status=failed#inspector'
		});
		for (const key of KEYS) {
			for (const a of actionsFor(key, 'act', blank)) expect(a.label).not.toMatch(/“\s*”/);
		}
	});

	it('failed passes: the automation’s inspector filtered to failed, then Automations', () => {
		expect(actionsFor('automation_failed', 'watch', ctx())).toEqual([
			{ kind: 'main', label: 'See all failed passes in “Welcome”', href: '/automations/9?insp_status=failed#inspector' },
			{ kind: 'quiet', label: 'Open Automations', href: '/automations' }
		]);
	});

	it('money owed: overdue companies when anything is overdue, else Companies', () => {
		expect(actionsFor('money_owed', 'act', ctx())).toEqual([{ kind: 'main', label: 'See overdue companies', href: '/companies?filter=overdue' }]);
		expect(actionsFor('money_owed', 'info', ctx())).toEqual([{ kind: 'main', label: 'Open Companies', href: '/companies' }]);
	});

	it('at most two per finding, the main one first', () => {
		for (const key of KEYS) {
			for (const level of LEVELS) {
				for (const admin of [true, false]) {
					const list = actionsFor(key, level, ctx({ admin }));
					expect(list.length).toBeLessThanOrEqual(2);
					if (list.length) expect(list[0]!.kind).toBe('main');
					if (list.length === 2) expect(list[1]!.kind).toBe('quiet');
				}
			}
		}
	});

	it('members never get an admin-only page', () => {
		const adminPages = ['/settings'];
		for (const key of KEYS) {
			for (const level of LEVELS) {
				for (const a of actionsFor(key, level, ctx({ admin: false }))) {
					for (const p of adminPages) expect(a.href.startsWith(p)).toBe(false);
				}
			}
		}
	});

	it('no next step points at a send, schedule, activate or enrol endpoint, or any form action', () => {
		const banned = /(^|\/)api\/|\?\/|(^|[/?&=])(send|schedule|unschedule|activate|enroll|enrol|enrollList|enrollContacts|testStep|test)(\b|$)/i;
		for (const key of KEYS) {
			for (const level of LEVELS) {
				for (const admin of [true, false]) {
					for (const a of actionsFor(key, level, ctx({ admin }))) {
						expect(a.href.startsWith('/')).toBe(true);
						expect(a.href).not.toMatch(banned);
						const url = new URL(a.href, 'http://app.test');
						expect(url.pathname).not.toMatch(/\/(send|schedule|activate|enroll)/i);
					}
				}
			}
		}
	});

	it('topRow picks the rules’ row: the first strict maximum, with its key', () => {
		const result = {
			columns: [],
			rows: [
				{ form: 'A', held: 0, submissions: 0 },
				{ form: 'B', held: 2, submissions: 3 },
				{ form: 'C', held: 2, submissions: 3 }
			],
			rowKeys: ['1', '2', '3'],
			total: 3
		} as unknown as ReportResult;
		expect(topRow(result, 'held', 'form')).toEqual({ id: '2', name: 'B' });
		const none = { ...result, rows: result.rows.map((r) => ({ ...r, held: 0, submissions: 0 })) } as unknown as ReportResult;
		expect(topRow(none, 'held', 'form')).toBeNull();
		expect(topRow(none, 'submissions', 'form', true)).toEqual({ id: '1', name: 'A' });
		expect(topRow({ ...result, rowKeys: undefined } as unknown as ReportResult, 'held', 'form')).toBeNull();
	});
});

describe('the page and the email', () => {
	it('the page shows the next steps under the headline, main button then quiet link', () => {
		const head = reviewPage.indexOf('<h3>{f.headline}</h3>');
		const next = reviewPage.indexOf('class="next"');
		expect(head).toBeGreaterThan(-1);
		expect(next).toBeGreaterThan(head);
		expect(next).toBeLessThan(reviewPage.indexOf('class="figure"'));
		expect(reviewPage).toContain('class="btn"');
		expect(reviewPage).toContain('class="quiet"');
		// The notes come from one shared helper, under the steps and above the figure.
		const notes = reviewPage.indexOf('actionNotes(f.actions)');
		expect(notes).toBeGreaterThan(next);
		expect(notes).toBeLessThan(reviewPage.indexOf('class="figure"'));
		expect(reviewPage.match(/class="next-note/g)?.length).toBe(1);
	});

	it('a finding’s notes are listed once each, in order', () => {
		expect(actionNotes(undefined)).toEqual([]);
		expect(actionNotes([{ note: 'A' }, {}, { note: 'A' }, { note: 'B' }])).toEqual(['A', 'B']);
		expect(actionNotes(actionsFor('went_quiet', 'act', ctx()))).toEqual([QUIET_LIST_NOTE]);
		expect(actionNotes(actionsFor('audience', 'good', ctx()))).toEqual([ADDED_LIST_NOTE]);
	});

	it('the Contacts overview fills the Save as segment box from the link and saves nothing by itself', () => {
		expect(overviewSource).toContain('SAVE_SEGMENT_PARAM');
		expect(overviewSource).toContain('bind:open={saveOpen}');
		expect(overviewSource).toContain('bind:value={segmentName}');
		expect(overviewSource).toContain('goto(next, { shallow: true, replace: true, state: {} })');
		// The review marker rides with the form once the box was opened from a review link.
		expect(overviewSource).toContain('fromReview = true;');
		expect(overviewSource).toContain('{#if fromReview}<input type="hidden" name={FROM_REVIEW_FIELD} value="1" />{/if}');
	});

	it('a refused or finished save stays on the filtered page (never the action’s bare /contacts)', () => {
		// The cause: SvelteKit's enhance goes to the action's address with `?/saveView` stripped, so
		// `action="?/saveView"` landed on /contacts with no filter. Now the action carries the filter
		// and the result is applied to this page.
		expect(overviewSource).not.toContain('action="?/saveView"');
		expect(overviewSource).toContain('action={saveAction}');
		expect(overviewSource).toContain('return qs ? `?${qs}&/saveView` : \'?/saveView\';');
		expect(overviewSource).toContain('await update({ reset: false, navigate: false });');
		// After a save the box closes and the review marker is dropped.
		const done = overviewSource.indexOf("if (result.type === 'success') {");
		expect(done).toBeGreaterThan(-1);
		expect(overviewSource.slice(done, done + 200)).toContain('fromReview = false;');
		expect(overviewSource.slice(done, done + 200)).toContain('saveOpen = false;');
		// The only POST is still the Save segment form the person submits.
		expect(overviewSource.match(/fetch\(/g)).toBeNull();
	});

	it('the weekly email gets no next-step buttons', () => {
		expect(emailSource).not.toContain('actions');
	});
});

// --- with the database ---

async function run(sql: string, ...binds: unknown[]) {
	await db.prepare(sql).bind(...binds).run();
}

const MINE = `(SELECT id FROM contacts WHERE instr(email, '${PREFIX}') = 1)`;

async function cleanup() {
	await db.batch([
		db.prepare(`DELETE FROM contact_engagement WHERE contact_id IN ${MINE}`),
		db.prepare(`DELETE FROM app_state WHERE key = 'timezone'`),
		db.prepare(`DELETE FROM contacts WHERE instr(email, '${PREFIX}') = 1`)
	]);
}

describe('buildBusinessReview', () => {
	beforeEach(async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(NOW);
		await cleanup();
		await run(`INSERT INTO app_state (key, value) VALUES ('timezone', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, UTC);
	});
	afterEach(() => {
		vi.useRealTimers();
	});
	afterAll(async () => {
		await cleanup();
	});

	it('attaches the next steps to each finding, for admins and members alike where allowed', async () => {
		await run(
			`WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 60)
			 INSERT INTO contacts (email, subscribed, created_at) SELECT ?1 || i || '@x.example', 1, '2025-01-01 00:00:00' FROM k`,
			`${PREFIX}s-`
		);
		await run(
			`INSERT INTO contact_engagement (contact_id, tier, score)
			 SELECT id, 'cold', 0 FROM contacts WHERE instr(email, ?) = 1 ORDER BY id LIMIT 15`,
			`${PREFIX}s-`
		);
		for (const user of [{ role: 'admin' as const }, { role: 'member' as const }]) {
			const r = await buildBusinessReview(db, { now: NOW, zone: UTC, range: '30d', user });
			const f = r.findings.find((x) => x.key === 'quiet_today');
			expect(f?.actions?.[0]).toEqual({ kind: 'main', label: 'See cool and cold subscribers', href: '/contacts?status=subscribed&tier=cool%2Ccold' });
			expect(f!.actions![1]!.label).toBe('Save them as a segment');
			expect(query(f!.actions![1]!.href).get(SAVE_SEGMENT_PARAM)).toBe(`Cool or cold (review of ${shortPeriodText(r.range)})`);
			// The email's one link is the first next step (#891: the people the number counts).
			expect(f?.action).toEqual({ href: '/contacts?status=subscribed&tier=cool%2Ccold', label: 'See cool and cold subscribers' });
			for (const finding of r.findings) {
				expect(Array.isArray(finding.actions)).toBe(true);
				expect(finding.actions!.length).toBeLessThanOrEqual(2);
				if (user.role === 'member') {
					expect(finding.adminOnly).toBe(false);
					for (const a of finding.actions!) expect(a.href.startsWith('/settings')).toBe(false);
				}
			}
		}
	});
});

// --- the Save as segment box opened from a review ---

describe('Save as segment from a review never joins an existing group', () => {
	const admin = { id: 1, github_login: 'adm', role: 'admin', name: null, avatar_url: null };
	const SAVE = `${PREFIX}save-`;
	const MY_LISTS = `(SELECT id FROM lists WHERE instr(lower(name), '${PREFIX}') = 1)`;
	const MY_AUTOS = `(SELECT id FROM automations WHERE instr(name, '${PREFIX}') = 1)`;

	async function cleanSaves() {
		await db.batch([
			db.prepare(`DELETE FROM automation_enrollments WHERE automation_id IN ${MY_AUTOS}`),
			db.prepare(`DELETE FROM automation_triggers WHERE automation_id IN ${MY_AUTOS}`),
			db.prepare(`DELETE FROM automation_steps WHERE automation_id IN ${MY_AUTOS}`),
			db.prepare(`DELETE FROM automations WHERE instr(name, '${PREFIX}') = 1`),
			db.prepare(`DELETE FROM list_members WHERE list_id IN ${MY_LISTS}`),
			db.prepare(`DELETE FROM list_members WHERE contact_id IN ${MINE}`),
			db.prepare(`DELETE FROM lists WHERE instr(lower(name), '${PREFIX}') = 1`),
			db.prepare(`DELETE FROM contacts WHERE instr(email, '${SAVE}') = 1`)
		]);
	}

	async function count(sql: string, ...binds: unknown[]): Promise<number> {
		const row = await db.prepare(sql).bind(...binds).first<{ n: number }>();
		return row?.n ?? 0;
	}

	/** An existing segment with one member and an active automation that starts when someone is added. */
	async function existingSegment(name: string, id: number | null = null): Promise<{ list: number; auto: number }> {
		const list = (
			await db.prepare(`INSERT INTO lists (id, name, kind) VALUES (?, ?, 'segment') RETURNING id`).bind(id, name).first<{ id: number }>()
		)!.id;
		const old = (await db.prepare(`INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id`).bind(`${SAVE}old@x.example`).first<{ id: number }>())!.id;
		await run(`INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)`, list, old);
		const auto = (
			await db
				.prepare(`INSERT INTO automations (name, status, trigger_type, trigger_list_id) VALUES (?, 'active', 'list_added', ?) RETURNING id`)
				.bind(`${PREFIX}starts on add`, list)
				.first<{ id: number }>()
		)!.id;
		await syncLegacyTrigger(db, auto);
		await run(
			`INSERT INTO automation_steps (automation_id, position, delay_before_seconds, type, subject, body_md, from_email)
			 VALUES (?, 0, 3600, 'email', 'Holding', 'body', 'sender@app.example')`,
			auto
		);
		for (const who of ['a', 'b']) await run(`INSERT INTO contacts (email, subscribed) VALUES (?, 1)`, `${SAVE}${who}@x.example`);
		return { list, auto };
	}

	async function save(fields: Record<string, string>): Promise<any> {
		const fd = new FormData();
		for (const [k, v] of Object.entries({ q: SAVE, live: '0', ...fields })) fd.set(k, v);
		return (contactsActions as any).saveView({
			platform: { env },
			locals: { user: admin },
			request: new Request('https://app.test/contacts?/saveView', { method: 'POST', body: fd })
		});
	}

	beforeEach(async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(NOW);
		await cleanSaves();
	});
	afterEach(() => {
		vi.useRealTimers();
	});
	afterAll(async () => {
		await cleanSaves();
	});

	it('refuses a name an existing group has (any case), creates nothing, adds and enrols nobody', async () => {
		const name = `${PREFIX}Quiet now (review of 16 May to 14 Jun 2026)`;
		const { list, auto } = await existingSegment(name);
		const lists = await count(`SELECT COUNT(*) AS n FROM lists`);
		for (const typed of [name, name.toUpperCase(), `  ${name.toLowerCase()}  `]) {
			const r = await save({ new_segment: typed, [FROM_REVIEW_FIELD]: '1' });
			expect(r.status).toBe(400);
			expect(r.data.bulkError).toMatch(/already exists\. Pick a different name/);
			expect(r.data.viewSaved).toBe(true);
		}
		// The person edited the name to another group's name: still refused while the marker is there.
		await run(`INSERT INTO lists (name, kind) VALUES (?, 'list')`, `${PREFIX}Newsletter`);
		const edited = await save({ new_segment: `${PREFIX}NEWSLETTER`, [FROM_REVIEW_FIELD]: '1' });
		expect(edited.status).toBe(400);
		expect(await count(`SELECT COUNT(*) AS n FROM lists`)).toBe(lists + 1);
		expect(await count(`SELECT COUNT(*) AS n FROM list_members WHERE list_id = ?`, list)).toBe(1);
		expect(await count(`SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?`, auto)).toBe(0);
	});

	it('a name of digits only is refused, never read as the id of an existing group', async () => {
		const { list, auto } = await existingSegment(`${PREFIX}Group 42`, 42);
		expect(list).toBe(42);
		const lists = await count(`SELECT COUNT(*) AS n FROM lists`);
		for (const typed of ['42', ' 042 ']) {
			const r = await save({ new_segment: typed, [FROM_REVIEW_FIELD]: '1' });
			expect(r.status).toBe(400);
			expect(r.data.bulkError).toBe('Use a name with letters in it, not only digits.');
		}
		// A forged target id beside a fresh name is ignored too: the save only creates.
		const forged = await save({ new_segment: `${PREFIX}Fresh beside 42`, segment_id: '42', target_id: '42', [FROM_REVIEW_FIELD]: '1' });
		expect(forged.bulkSuccess).toBeTruthy();
		expect(await count(`SELECT COUNT(*) AS n FROM lists`)).toBe(lists + 1);
		expect(await count(`SELECT COUNT(*) AS n FROM list_members WHERE list_id = 42`)).toBe(1);
		expect(await count(`SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?`, auto)).toBe(0);
	});

	it('a new dated name from the review creates a new snapshot segment holding exactly the selection', async () => {
		await existingSegment(`${PREFIX}Quiet now (review of 9 May to 7 Jun 2026)`);
		const before = (await db.prepare(`SELECT id FROM lists`).all<{ id: number }>()).results.map((r) => r.id);
		const name = `${PREFIX}Quiet now (review of 16 May to 14 Jun 2026)`;
		const r = await save({ new_segment: name, [FROM_REVIEW_FIELD]: '1' });
		expect(r.bulkSuccess).toBe(`Added 3 to “${name}”`);
		expect(r.viewSaved).toBe(true);
		const made = await db
			.prepare(`SELECT id, kind, rules FROM lists WHERE name = ?`)
			.bind(name)
			.first<{ id: number; kind: string; rules: string | null }>();
		expect(made?.kind).toBe('segment');
		expect(made?.rules ?? null).toBeNull();
		expect(before).not.toContain(made!.id);
		const members = (
			await db.prepare(`SELECT c.email FROM list_members m JOIN contacts c ON c.id = m.contact_id WHERE m.list_id = ? ORDER BY c.email`).bind(made!.id).all<{ email: string }>()
		).results.map((x) => x.email);
		expect(members).toEqual([`${SAVE}a@x.example`, `${SAVE}b@x.example`, `${SAVE}old@x.example`]);
	});

	it('an ordinary snapshot save (no marker) still adds to the existing group, as before', async () => {
		const name = `${PREFIX}Went quiet, last 30 days`;
		const { list, auto } = await existingSegment(name);
		const lists = await count(`SELECT COUNT(*) AS n FROM lists`);
		const r = await save({ new_segment: name.toUpperCase() });
		expect(r.bulkSuccess).toBeTruthy();
		expect(r.viewSaved).toBe(true);
		expect(await count(`SELECT COUNT(*) AS n FROM lists`)).toBe(lists);
		expect(await count(`SELECT COUNT(*) AS n FROM list_members WHERE list_id = ?`, list)).toBe(3);
		// And its automation starts for the two new members, which is why the review's save refuses.
		expect(await count(`SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?`, auto)).toBe(2);
		// A marker of any other value is no marker.
		const other = await save({ new_segment: name, [FROM_REVIEW_FIELD]: '0' });
		expect(other.bulkSuccess).toBeTruthy();
	});

	it('a refusal is a plain failure on this page: no redirect, nothing created', async () => {
		const name = `${PREFIX}Taken name`;
		await existingSegment(name);
		const lists = await count(`SELECT COUNT(*) AS n FROM lists`);
		const r = await save({ new_segment: name, added_from: '2026-05-16', added_to: '2026-06-14', [FROM_REVIEW_FIELD]: '1' });
		expect(r.status).toBe(400);
		expect(Object.keys(r.data).sort()).toEqual(['bulkError', 'viewSaved']);
		expect(await count(`SELECT COUNT(*) AS n FROM lists`)).toBe(lists);
	});

	it('a marked snapshot save with no filter at all is refused and creates nothing', async () => {
		await existingSegment(`${PREFIX}Somebody`);
		const lists = await count(`SELECT COUNT(*) AS n FROM lists`);
		const members = await count(`SELECT COUNT(*) AS n FROM list_members`);
		const r = await save({ q: '', new_segment: `${PREFIX}Everyone by mistake`, [FROM_REVIEW_FIELD]: '1' });
		expect(r.status).toBe(400);
		expect(r.data.bulkError).toMatch(/lost its filter, so it would take every contact/);
		expect(await count(`SELECT COUNT(*) AS n FROM lists`)).toBe(lists);
		expect(await count(`SELECT COUNT(*) AS n FROM list_members`)).toBe(members);
		// An ordinary save with no filter is not refused (unchanged).
		const plain = await save({ q: '', new_segment: `${PREFIX}Everyone on purpose` });
		expect(plain.bulkSuccess).toBeTruthy();
	});

	it('an ordinary save (no marker) with a digits-only name is refused too (#875): the group with that id is untouched', async () => {
		const { list, auto } = await existingSegment(`${PREFIX}Group 42`, 42);
		const lists = await count(`SELECT COUNT(*) AS n FROM lists`);
		const r = await save({ new_segment: '42' });
		expect(r.status).toBe(400);
		expect(r.data.bulkError).toBe('Use a name with letters in it, not only digits.');
		expect(await count(`SELECT COUNT(*) AS n FROM lists`)).toBe(lists);
		expect(await count(`SELECT COUNT(*) AS n FROM list_members WHERE list_id = ?`, list)).toBe(1);
		expect(await count(`SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?`, auto)).toBe(0);
	});
});
