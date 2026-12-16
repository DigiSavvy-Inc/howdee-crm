// #810: save-time checks for the Notify someone, Update a field and Send a webhook steps: the
// columns each stores (`action_config` JSON, and for a webhook the sealed `action_secret` with its
// `action_secret_hint`), plus the read helpers the titles, the activation check and the outline
// share. Called by automation-write.ts's stepColumns. No send, no engine import.

import {
	BLOCKED_FIELD_ERROR,
	NOTIFY_OUTSIDE_ADMIN_ONLY,
	WEBHOOK_ADMIN_ONLY,
	hasMergeTag,
	isBlockedUpdateField,
	isStandardUpdateField,
	normalizeNotify,
	normalizeUpdateField,
	normalizeWebhookFields,
	notifyOutsideAddresses,
	notifyTitle,
	parseNotify,
	parseUpdateField,
	parseWebhook,
	updateFieldTitle,
	webhookActionUrlProblem,
	webhookSecretProblem,
	webhookTitle,
	type NotifyConfig,
	type NotifyPerson,
	type WebhookConfig
} from '$lib/automation-actions';
import { valueProblem, type CustomField } from '$lib/custom-fields';
import type { ActionSpec } from '$lib/automation-spec';
import { customFieldByKey } from './custom-fields';
import { isValidKey, seal } from './crypto-box';
import { publicBaseUrl } from './public-url';

export type ActionConfigCtx = {
	/** The step being edited (null = a new step): a webhook keeps its stored secret, and a member
	 *  in the builder may keep the outside addresses an admin put on a notify step. */
	stepId: number | null;
	/** An admin in the builder: may add or change a webhook step and type outside addresses. */
	admin?: boolean;
	/** The request comes from the builder (a signed-in person), not the API, MCP or the assistant. */
	builder?: boolean;
	/** MAIL_TOKEN_KEY, to seal a new signing secret. */
	mailKey?: string;
	/** Re-checking a stored step (activation): nothing is written, no permission applies. */
	check?: boolean;
	/** #812: a step created unfinished: a notify step may have no recipient yet. */
	unfinished?: boolean;
	/** The app's own hosts (a webhook may not call them). */
	ownHosts?: string[];
};

type Out = { ok: true; cols: Record<string, string | number | null> } | { ok: false; error: string };

/** The app's own hosts, from its configured public address and PUBLIC_BASE_URL (never the
 *  request's). A webhook step may not call any of them. */
export async function appHosts(db: D1Database, envBase?: string | null): Promise<string[]> {
	const out: string[] = [];
	for (const raw of [await publicBaseUrl(db, { PUBLIC_BASE_URL: envBase ?? undefined }), envBase ?? '']) {
		try {
			if (raw) out.push(new URL(raw).hostname.toLowerCase().replace(/\.+$/, ''));
		} catch {
			/* not a URL */
		}
	}
	return [...new Set(out)];
}

/**
 * Team members a notify step may email: active users (not disabled) whose address is verified.
 * `email_verified_at` is set when the address came from a trusted step (the first admin typed it
 * with the setup token; an invite was accepted from that address) or when its verify link was
 * opened, and `setUserEmail` clears it whenever the address changes, so a changed address counts
 * only once it is confirmed. GitHub sign-in brings no address of its own (an address added later
 * is unverified until confirmed), and Google connects a mailbox, not a sign-in. There is no record
 * of an earlier verified address, so an unverified one is left out (the timeline says how many).
 */
export async function notifyPeople(db: D1Database): Promise<NotifyPerson[]> {
	return (
		await db
			.prepare(
				`SELECT id, LOWER(TRIM(email)) AS email FROM users
				 WHERE disabled_at IS NULL AND email_verified_at IS NOT NULL AND TRIM(COALESCE(email, '')) <> ''`
			)
			.all<NotifyPerson>()
	).results;
}

/** A field the Update a field step may write, or why not. Custom fields must be defined and active. */
export async function updatableFieldProblem(db: D1Database, key: string): Promise<{ problem: string | null; field?: CustomField }> {
	if (isBlockedUpdateField(key)) return { problem: BLOCKED_FIELD_ERROR };
	const cf = await customFieldByKey(db, key);
	if (cf) {
		if (cf.archived_at) return { problem: `“${cf.label}” is archived. Choose an active field.` };
		return { problem: null, field: cf };
	}
	if (isStandardUpdateField(key)) return { problem: null };
	return { problem: 'That field no longer exists. Choose another field.' };
}

export async function actionConfigColumns(db: D1Database, a: ActionSpec, ctx: ActionConfigCtx): Promise<Out> {
	if (a.kind === 'notify') {
		const n = normalizeNotify(a.notify, { allowEmpty: ctx.unfinished === true });
		if (!n.ok) return n;
		if (n.value.user_ids.length) {
			const rows = await db
				.prepare('SELECT id, email, disabled_at, email_verified_at FROM users WHERE id IN (SELECT value FROM json_each(?))')
				.bind(JSON.stringify(n.value.user_ids))
				.all<{ id: number; email: string | null; disabled_at: string | null; email_verified_at: string | null }>();
			if (rows.results.length !== n.value.user_ids.length) return { ok: false, error: 'A chosen team member no longer exists.' };
			if (ctx.check && !n.value.emails.length && !rows.results.some((r) => !r.disabled_at && r.email_verified_at && (r.email ?? '').trim())) {
				return { ok: false, error: 'No one to notify: the chosen team members are disabled or have no verified email address.' };
			}
		}
		// Recipients are stored by user: a typed address that is a team member's (verified)
		// address becomes that member's id, so what stays typed is by definition outside the team.
		// Only an admin in the builder adds one; the API, MCP, the assistant and specs never.
		const people = await notifyPeople(db);
		const value = { ...n.value, user_ids: [...n.value.user_ids], emails: [] as string[] };
		for (const e of n.value.emails) {
			const p = people.find((x) => x.email === e.toLowerCase());
			if (p) {
				if (!value.user_ids.includes(p.id)) value.user_ids.push(p.id);
			} else value.emails.push(e);
		}
		if (value.emails.length && !ctx.admin && !ctx.check) return { ok: false, error: `${NOTIFY_OUTSIDE_ADMIN_ONLY} (${value.emails.join(', ')})` };
		const stored: NotifyConfig = { ...value, ...(value.emails.length && ctx.admin ? { admin_saved: true } : {}) };
		return { ok: true, cols: { action_config: JSON.stringify(stored), action_secret: null, action_secret_hint: null } };
	}
	if (a.kind === 'update_field') {
		const n = normalizeUpdateField(a.update_field);
		if (!n.ok) return n;
		const f = await updatableFieldProblem(db, n.value.field);
		if (f.problem) return { ok: false, error: f.problem };
		const cf = f.field;
		if (n.value.mode === 'today' && cf && cf.type !== 'date' && cf.type !== 'text') return { ok: false, error: `“${cf.label}” isn't a date field.` };
		if (n.value.mode === 'value' && cf && !hasMergeTag(n.value.value ?? '')) {
			const p = valueProblem(cf, n.value.value ?? '');
			if (p) return { ok: false, error: p };
		}
		return { ok: true, cols: { action_config: JSON.stringify(n.value), action_secret: null, action_secret_hint: null } };
	}
	if (a.kind === 'webhook') {
		if (!ctx.admin && !ctx.check) return { ok: false, error: WEBHOOK_ADMIN_ONLY };
		const w = a.webhook;
		if (!w || typeof w !== 'object') return { ok: false, error: 'Enter the webhook URL.' };
		const url = String(w.url ?? '').trim();
		const urlProblem = webhookActionUrlProblem(url, { ownHosts: ctx.ownHosts ?? (await appHosts(db)) });
		if (urlProblem) return { ok: false, error: urlProblem };
		const fields = normalizeWebhookFields(w.fields);
		if (!fields.ok) return fields;
		for (const k of fields.value) {
			const p = await updatableFieldProblem(db, k);
			if (p.problem && !isStandardUpdateField(k)) return { ok: false, error: `“${k}”: ${p.problem}` };
		}
		const cfg: WebhookConfig = { url, fields: fields.value, stop_on_failure: w.stop_on_failure === true };
		const cols: Record<string, string | number | null> = { action_config: JSON.stringify(cfg) };
		if (typeof w.secret === 'string' && w.secret.trim()) {
			const secret = w.secret.trim();
			const sp = webhookSecretProblem(secret);
			if (sp) return { ok: false, error: sp };
			if (!isValidKey(ctx.mailKey)) return { ok: false, error: 'A signing secret needs MAIL_TOKEN_KEY to be set, so it can be stored encrypted.' };
			if (!ctx.check) {
				cols.action_secret = await seal(ctx.mailKey, secret);
				cols.action_secret_hint = secret.slice(-4);
			}
		} else if (w.secret === null || w.secret === '' || !ctx.stepId) {
			// Removed, or a new step without one.
			if (!ctx.check) {
				cols.action_secret = null;
				cols.action_secret_hint = null;
			}
		} else {
			// Left out: the stored secret stays, but only on a step that was already a webhook.
			const prev = await db
				.prepare('SELECT action_kind FROM automation_steps WHERE id = ?')
				.bind(ctx.stepId)
				.first<{ action_kind: string | null }>();
			if (prev?.action_kind !== 'webhook' && !ctx.check) {
				cols.action_secret = null;
				cols.action_secret_hint = null;
			}
		}
		return { ok: true, cols };
	}
	return { ok: false, error: 'Unknown action kind.' };
}

type TitleRow = { id: number; action_kind: string | null; action_config?: string | null };

/** The titles of the notify / update a field / webhook steps among `rows`, with every address,
 *  the field's label (archived ones say so) and the webhook's host. `max` shortens address lists. */
export async function actionTitles(db: D1Database, rows: TitleRow[], max = Infinity): Promise<Map<number, string>> {
	const out = new Map<number, string>();
	const mine = rows.filter((r) => r.action_kind === 'notify' || r.action_kind === 'update_field' || r.action_kind === 'webhook');
	if (!mine.length) return out;
	const people = mine.some((r) => r.action_kind === 'notify') ? await notifyPeople(db) : [];
	for (const r of mine) {
		if (r.action_kind === 'notify') out.set(r.id, notifyTitle(parseNotify(r.action_config, { allowEmpty: true }), people, max));
		else if (r.action_kind === 'webhook') out.set(r.id, webhookTitle(parseWebhook(r.action_config)));
		else {
			const c = parseUpdateField(r.action_config);
			const cf = c ? await customFieldByKey(db, c.field) : null;
			out.set(r.id, updateFieldTitle(c, cf?.label ?? null, !!cf?.archived_at));
		}
	}
	return out;
}

/** Rows with `action_title` filled for these three kinds (stepShortTitle uses it). */
export async function withActionTitles<T extends TitleRow>(db: D1Database, rows: T[], max = Infinity): Promise<(T & { action_title?: string })[]> {
	const titles = await actionTitles(db, rows, max);
	return rows.map((r) => (titles.has(r.id) ? { ...r, action_title: titles.get(r.id) } : r));
}

/** The activation confirm's lines: every notify step that emails an address outside the team. */
export async function notifyOutsideWarnings(db: D1Database, automationId: number): Promise<string[]> {
	const rows = (
		await db
			.prepare("SELECT id, action_config FROM automation_steps WHERE automation_id = ? AND type = 'action' AND action_kind = 'notify'")
			.bind(automationId)
			.all<{ id: number; action_config: string | null }>()
	).results;
	if (!rows.length) return [];
	const people = await notifyPeople(db);
	const out: string[] = [];
	for (const r of rows) {
		const c = parseNotify(r.action_config);
		const outside = c ? notifyOutsideAddresses(c, people) : [];
		if (outside.length) {
			out.push(
				`A Notify someone step (“${c!.subject}”) emails ${outside.length === 1 ? 'an address' : 'addresses'} outside your team: ${outside.join(', ')}. Each email holds the contact's details.`
			);
		}
	}
	return out;
}

/** #810: the activation confirm's lines for notify steps whose chosen team members can't be
 *  emailed yet (no verified address, or disabled), named. A warning: the step still sends to the
 *  rest; a step with nobody left is refused by the activation check itself. */
export async function notifyUnverifiedWarnings(db: D1Database, automationId: number): Promise<string[]> {
	const rows = (
		await db
			.prepare("SELECT action_config FROM automation_steps WHERE automation_id = ? AND type = 'action' AND action_kind = 'notify'")
			.bind(automationId)
			.all<{ action_config: string | null }>()
	).results;
	const out: string[] = [];
	for (const r of rows) {
		const c = parseNotify(r.action_config);
		if (!c?.user_ids.length) continue;
		const waiting = (
			await db
				.prepare(
					`SELECT COALESCE(NULLIF(TRIM(name), ''), github_login) AS label FROM users
					 WHERE id IN (SELECT value FROM json_each(?)) AND (disabled_at IS NOT NULL OR email_verified_at IS NULL OR TRIM(COALESCE(email, '')) = '')
					 ORDER BY label COLLATE NOCASE`
				)
				.bind(JSON.stringify(c.user_ids))
				.all<{ label: string }>()
		).results.map((x) => x.label);
		if (waiting.length) {
			out.push(`A Notify someone step (“${c.subject}”) won't email ${waiting.join(', ')} until they confirm their address (or are enabled again).`);
		}
	}
	return out;
}
