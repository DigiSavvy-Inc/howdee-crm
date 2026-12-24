// Settings → Reports (#866), admin-only (load + every action): the weekly Business review email.
// Off by default. Turning it on with nobody listed lists the acting admin. An admin may add only
// themselves, and may remove anyone. "Send me a test now" mails only the clicking admin and never
// claims the week; one per admin per minute; not sent without an absolute site address. Save, Add me
// and Remove are compare-and-set writes on the stored setting (one retry, then "changed by someone
// else"). Each form carries the stored setting's version (hidden `version`); a Save, Add me or
// Remove from a page whose version is no longer stored changes nothing and gets the same 409, so an
// old page can't turn the email back on. Nothing here is reachable from the assistant or MCP.
import { error, fail, type Actions } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { getDB } from '$lib/server/db';
import { getTimezone } from '$lib/server/settings';
import type { AccountEnv } from '$lib/server/account-tokens';
import {
	getReviewEmailRun,
	getReviewEmailState,
	loadRecipientRows,
	recipientProblem,
	REVIEW_EMAIL_CONFLICT,
	REVIEW_EMAIL_MAX_RECIPIENTS,
	REVIEW_EMAIL_MIN_GAP_DAYS,
	sendReviewTest,
	updateReviewEmailConfig,
	WEEKDAYS
} from '$lib/server/review-email';

function requireAdmin(event: { locals: App.Locals }): number {
	const user = event.locals?.user ?? null;
	if (user?.role !== 'admin') throw error(403, 'Admins only.');
	return user.id;
}

function accountEnv(event: { platform?: App.Platform }): AccountEnv {
	return (event.platform?.env ?? {}) as AccountEnv;
}

type Person = { id: number; name: string | null; github_login: string; email: string | null };

async function people(db: D1Database, ids: number[]): Promise<Map<number, Person>> {
	if (!ids.length) return new Map();
	const { results } = await db
		.prepare(`SELECT id, name, github_login, email FROM users WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`)
		.bind(JSON.stringify(ids))
		.all<Person>();
	return new Map((results ?? []).map((p) => [Number(p.id), p]));
}

export const load: PageServerLoad = async (event) => {
	const me = requireAdmin(event);
	const db = getDB(event);
	const [{ cfg, version }, run, zone] = await Promise.all([getReviewEmailState(db), getReviewEmailRun(db), getTimezone(db)]);
	// A run row not done: still going for its first RUN_IN_PROGRESS_MS, else it did not finish.
	const claimedAt = run ? Date.parse(run.at) : NaN;
	const runState = !run ? null : run.done ? 'done' : Number.isFinite(claimedAt) && Date.now() - claimedAt < RUN_IN_PROGRESS_MS ? 'running' : 'unfinished';
	const ids = [...new Set([...cfg.recipients, me])];
	const [rows, names] = await Promise.all([loadRecipientRows(db, ids), people(db, ids)]);
	const label = (id: number) => {
		const p = names.get(id);
		return p ? p.name?.trim() || p.github_login : `User ${id}`;
	};
	return {
		cfg,
		version,
		run,
		runState,
		zone,
		me,
		meListed: cfg.recipients.includes(me),
		meProblem: recipientProblem(rows.get(me)),
		recipients: cfg.recipients.map((id) => ({
			id,
			label: label(id),
			email: names.get(id)?.email ?? null,
			problem: recipientProblem(rows.get(id))
		})),
		weekdays: WEEKDAYS.map((name, i) => ({ value: i + 1, name })),
		max: REVIEW_EMAIL_MAX_RECIPIENTS,
		minGapDays: REVIEW_EMAIL_MIN_GAP_DAYS
	};
};

/** How long a run row that isn't done reads as "in progress" before "did not finish". */
const RUN_IN_PROGRESS_MS = 10 * 60_000;

/** The setting version the page was loaded with ('' when missing, which never matches). */
function versionOf(data: FormData): string {
	return String(data.get('version') ?? '');
}

function intIn(raw: FormDataEntryValue | null, min: number, max: number): number | null {
	const s = String(raw ?? '').trim();
	if (!/^\d{1,2}$/.test(s)) return null;
	const n = Number(s);
	return n >= min && n <= max ? n : null;
}

export const actions: Actions = {
	save: async (event) => {
		const me = requireAdmin(event);
		const db = getDB(event);
		const data = await event.request.formData();
		const weekday = intIn(data.get('weekday'), 1, 7);
		const hour = intIn(data.get('hour'), 0, 23);
		if (weekday === null || hour === null) return fail(400, { error: 'Pick a day and an hour.' });
		const on = data.get('on') === '1';
		// Turning it on with nobody listed lists the admin who turned it on.
		const res = await updateReviewEmailConfig(
			db,
			(cfg) => ({
				on,
				weekday,
				hour,
				recipients: on && cfg.recipients.length === 0 ? [me] : cfg.recipients
			}),
			{ expected: versionOf(data) }
		);
		if (!res.ok) return fail(409, { error: REVIEW_EMAIL_CONFLICT });
		return { saved: true };
	},
	addMe: async (event) => {
		const me = requireAdmin(event);
		const db = getDB(event);
		const data = await event.request.formData();
		const res = await updateReviewEmailConfig(
			db,
			(cfg) => (cfg.recipients.includes(me) ? cfg : { ...cfg, recipients: [...cfg.recipients, me] }),
			{ expected: versionOf(data) }
		);
		if (!res.ok) return fail(409, { error: REVIEW_EMAIL_CONFLICT });
		return { saved: true };
	},
	removeRecipient: async (event) => {
		requireAdmin(event);
		const db = getDB(event);
		const data = await event.request.formData();
		const id = Number(data.get('user_id'));
		if (!Number.isInteger(id) || id <= 0) return fail(400, { error: 'Pick someone to remove.' });
		const res = await updateReviewEmailConfig(db, (cfg) => ({ ...cfg, recipients: cfg.recipients.filter((r) => r !== id) }), {
			expected: versionOf(data)
		});
		if (!res.ok) return fail(409, { error: REVIEW_EMAIL_CONFLICT });
		return { saved: true };
	},
	test: async (event) => {
		const me = requireAdmin(event);
		const db = getDB(event);
		let res;
		try {
			res = await sendReviewTest(db, accountEnv(event), me);
		} catch (err) {
			console.error('Weekly business review test failed', err);
			return fail(500, { testError: 'The test could not be sent. Try again later.' });
		}
		if (!res.ok) return fail(400, { testError: res.error });
		return { tested: `Sent a test to ${res.to}.` };
	}
};
