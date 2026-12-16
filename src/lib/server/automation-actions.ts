// #810: the work of the Notify someone, Update a field and Send a webhook steps. The engine
// (automations.ts) claims the pass, holds it, records the decision and advances; these functions
// only do the step's own work and say what happened. Docs: docs/automation-actions.md.

import {
	NOTIFY_NO_ONE,
	WEBHOOK_DELIVERY_HEADER,
	WEBHOOK_SIGNATURE_HEADER,
	WEBHOOK_TIMEOUT_MS,
	fieldEmptyLabel,
	fieldSetLabel,
	fieldUnchangedLabel,
	isStandardUpdateField,
	notifiedLabel,
	parseNotify,
	parseUpdateField,
	parseWebhook,
	updateFieldName,
	webhookActionUrlProblem,
	webhookFailedLabel,
	webhookSentLabel
} from '$lib/automation-actions';
import { buildCondCtx, evaluateConditionals } from '$lib/conditionals';
import { valueProblem } from '$lib/custom-fields';
import { applyMergeTokens, hasCompanyTags, parseCompanyToken } from '$lib/merge-tags';
import { open, isValidKey } from './crypto-box';
import { notifyPeople } from './automation-action-config';
import { customFieldByKey } from './custom-fields';
import { companyMergeFields } from './company-metrics';
import { fillRecipientTemplates, renderEmailHtml, renderEmailText, type MergeRecipient } from './email';
import { isHeldMessageId } from '$lib/recipient-allowlist';
import { sendCampaignEmail } from './send';
import { applyContactMeta } from './contact-write';
import { syncCompanyMembership } from './companies';
import { localParts } from './businessdays';
import { hmac } from './token';
import type { MailProvider } from './mail/provider';

/** `system_kind` of a notify email's campaign row: kept out of the send log, Conversations,
 *  reports and the API like account mail (`visibleCampaignSql`). */
export const NOTIFY_MAIL_KIND = 'automation_notify';

export type ActionContact = {
	id: number;
	email: string;
	name: string | null;
	first_name: string | null;
	last_name: string | null;
	company: string | null;
	meta: string | null;
	tags: string | null;
};

function recipientOf(c: ActionContact): MergeRecipient {
	return { email: c.email, name: c.name, first_name: c.first_name, last_name: c.last_name, company: c.company };
}

/** Merge tags filled from the contact for a field value: `{{#if}}` and `{{field:key}}`, the
 *  contact's own tags and `{{company.*}}` (loaded the way email steps load them). A tag with no
 *  value is empty: never a greeting stand-in such as "there". */
async function fillValue(db: D1Database, template: string, c: ActionContact): Promise<string> {
	const withFields = evaluateConditionals(template, buildCondCtx(c.tags, c.meta));
	const company = hasCompanyTags(withFields) ? ((await companyMergeFields(db, [c.id])).get(c.id) ?? {}) : {};
	const full = (c.name ?? '').trim() || [c.first_name, c.last_name].filter(Boolean).join(' ').trim();
	const values: Record<string, string> = {
		first_name: (c.first_name ?? '').trim(),
		last_name: (c.last_name ?? '').trim(),
		name: full,
		company: (c.company ?? '').trim(),
		email: c.email
	};
	return applyMergeTokens(withFields, 'text', (token) => {
		if (Object.prototype.hasOwnProperty.call(values, token)) return values[token];
		const ct = parseCompanyToken(token);
		if (!ct) return null;
		return (company[ct.key] ?? '').trim() || ct.fallback;
	});
}

// ── Notify someone ──────────────────────────────────────────────────────────────────────────

/** Addresses never emailed: ones that hard bounced, complained of spam, or that the sending
 *  provider suppressed (the reasons the webhook and the suppression sync record). */
async function suppressedAddresses(db: D1Database, emails: string[]): Promise<Set<string>> {
	if (!emails.length) return new Set();
	// Addresses are stored lowercased (every writer normalizes them); comparing the bare column
	// keeps idx_unsubscribes_email usable.
	const rows = await db
		.prepare(
			`SELECT DISTINCT email FROM unsubscribes
			 WHERE email IN (SELECT value FROM json_each(?))
			   AND (reason IN ('HardBounce', 'Marked as spam', 'SpamComplaint', 'ManualSuppression') OR reason LIKE 'postmark:%')`
		)
		.bind(JSON.stringify(emails))
		.all<{ email: string }>();
	return new Set(rows.results.map((r) => r.email));
}

/** Who a notify step sends to right now. The chosen team members are read live: active users
 *  at a verified address (`notifyPeople`); a disabled, removed or unverified one is left out and
 *  counted in `skipped`. Typed (outside) addresses go only while the step was last saved by an
 *  admin with them. Never the contact's own address, never a suppressed one. */
export async function notifyRecipientsFull(db: D1Database, cfgJson: string | null, contactEmail: string): Promise<{ to: string[]; skipped: number }> {
	const cfg = parseNotify(cfgJson);
	if (!cfg) return { to: [], skipped: 0 };
	const out = new Set<string>();
	let skipped = 0;
	if (cfg.user_ids.length) {
		const people = new Map((await notifyPeople(db)).map((p) => [p.id, p.email]));
		for (const id of cfg.user_ids) {
			const e = people.get(id);
			if (e) out.add(e);
			else skipped++;
		}
	}
	if (cfg.admin_saved) for (const e of cfg.emails) out.add(e.toLowerCase());
	out.delete(contactEmail.trim().toLowerCase());
	const suppressed = await suppressedAddresses(db, [...out]);
	return { to: [...out].filter((e) => !suppressed.has(e)), skipped };
}

export async function notifyRecipients(db: D1Database, cfgJson: string | null, contactEmail: string): Promise<string[]> {
	return (await notifyRecipientsFull(db, cfgJson, contactEmail)).to;
}

export type NotifySend = {
	provider: MailProvider | null | undefined;
	token: string;
	secret: string;
	baseUrl: string;
	stream: string;
	from: string;
};

/** Send the notify email. Returns the decision label, or `failed` with the transport's reason. */
export async function runNotify(
	db: D1Database,
	cfgJson: string | null,
	contact: ActionContact,
	send: NotifySend,
	deliver: typeof sendCampaignEmail = sendCampaignEmail
): Promise<{ label: string; failed?: string; sent?: boolean; attempted?: boolean }> {
	const cfg = parseNotify(cfgJson);
	if (!cfg) return { label: 'skipped: not configured' };
	const { to, skipped } = await notifyRecipientsFull(db, cfgJson, contact.email);
	if (!to.length) return { label: skipped ? `${NOTIFY_NO_ONE} (${skipped} team member${skipped === 1 ? '' : 's'} with no verified address)` : NOTIFY_NO_ONE };
	const link = `${send.baseUrl}/contacts/${contact.id}`;
	const md = `${cfg.body}\n\n[Open ${contact.email} in the CRM](${link})`;
	const filled = fillRecipientTemplates(
		{ subject: cfg.subject, html: renderEmailHtml(md, { unsubscribe: false }), text: renderEmailText(`${cfg.body}\n\nOpen the contact: ${link}`, { unsubscribe: false }) },
		'',
		recipientOf(contact),
		buildCondCtx(contact.tags, contact.meta)
	);
	// Merge tags are filled from the contact above; braces left in its values can't be filled again
	// with a team member's details (a zero-width space breaks the pair).
	const inert = (s: string) => s.replace(/\{\{/g, '{​{');
	const msg = { subject: inert(filled.subject).replace(/[\r\n]+/g, ' ').slice(0, 300), html: inert(filled.html), text: inert(filled.text) };
	const row = await db
		.prepare(
			`INSERT INTO campaigns (subject, body_md, body_html, body_text, list_id, from_email, status, sent_at, system_kind)
			 VALUES (?, ?, ?, ?, NULL, ?, 'sending', datetime('now'), ?) RETURNING id`
		)
		.bind(msg.subject, msg.text, msg.html, msg.text, send.from, NOTIFY_MAIL_KIND)
		.first<{ id: number }>();
	const campaignId = row!.id;
	let accepted = 0;
	let held = 0;
	let error: string | null = null;
	try {
		const res = await deliver(db, {
			token: send.token,
			provider: send.provider ?? undefined,
			secret: send.secret || 'unused',
			baseUrl: send.baseUrl,
			campaignId,
			recipients: to.map((email) => ({ id: null, email, name: null, first_name: null, last_name: null })),
			subject: msg.subject,
			htmlTemplate: msg.html,
			textTemplate: msg.text,
			from: send.from,
			stream: send.stream,
			streamKind: 'transactional',
			trackOpens: false,
			trackLinks: 'None',
			unsubscribe: false
		});
		accepted = res.accepted;
		error = res.firstError ?? null;
		// #811: held back by the test recipient allowlist (recorded as sent, never delivered).
		held = (res.results ?? []).filter((r) => isHeldMessageId(r?.MessageID)).length;
	} catch (e) {
		error = e instanceof Error ? e.message : 'send failed';
	}
	await db
		.prepare('UPDATE campaigns SET status = ?, recipient_count = ?, error = ? WHERE id = ?')
		.bind(accepted > 0 ? 'sent' : 'failed', accepted, accepted > 0 ? null : (error ?? 'not sent').slice(0, 300), campaignId)
		.run();
	if (!accepted) return { label: `notify failed: ${(error ?? 'not sent').slice(0, 200)}`, failed: (error ?? 'not sent').slice(0, 300), attempted: true };
	const label = notifiedLabel(to, skipped);
	return { label: held ? `${label} · ${held} held for testing (outside the test allowlist)`.slice(0, 300) : label, sent: true, attempted: true };
}

// ── Update a field ──────────────────────────────────────────────────────────────────────────

/** Write the field. Returns the decision label, whether the stored value changed and the key. */
export async function runUpdateField(
	db: D1Database,
	cfgJson: string | null,
	contact: ActionContact,
	opts: { now: Date; tz: string }
): Promise<{ label: string; changed: boolean; field?: string }> {
	const cfg = parseUpdateField(cfgJson);
	if (!cfg) return { label: 'skipped: not configured', changed: false };
	const cf = await customFieldByKey(db, cfg.field);
	const name = updateFieldName(cfg.field, cf?.label, !!cf?.archived_at);
	if (cf?.archived_at) return { label: `skipped: “${name}” is archived`, changed: false };
	if (!cf && !isStandardUpdateField(cfg.field)) return { label: 'skipped: the field no longer exists', changed: false };
	let value = '';
	if (cfg.mode === 'today') {
		const p = localParts(opts.now, opts.tz);
		value = `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
	} else if (cfg.mode === 'value') {
		value = (await fillValue(db, cfg.value ?? '', contact)).trim().slice(0, 500);
		if (!value) return { label: fieldEmptyLabel(name), changed: false };
	}
	if (cf && value) {
		const p = valueProblem(cf, value);
		if (p) return { label: `skipped: ${p}`.slice(0, 300), changed: false };
	}
	const column = cfg.field === 'first_name' || cfg.field === 'last_name' || cfg.field === 'company' ? cfg.field : null;
	if (column && !cf) {
		const current = (contact[column] ?? '').trim();
		if (current === value) return { label: fieldUnchangedLabel(name), changed: false };
		await db.prepare(`UPDATE contacts SET ${column} = ? WHERE id = ?`).bind(value || null, contact.id).run();
		// The company text and its link move together (#166); no "added to company" starts from here.
		if (column === 'company') await syncCompanyMembership(db, contact.id, value || null, { enroll: false });
		return { label: fieldSetLabel(name), changed: true, field: cfg.field };
	}
	let meta: Record<string, unknown> = {};
	try {
		meta = contact.meta ? JSON.parse(contact.meta) : {};
	} catch {
		meta = {};
	}
	const current = meta[cfg.field] === undefined || meta[cfg.field] === null ? '' : String(meta[cfg.field]).trim();
	if (current === value) return { label: fieldUnchangedLabel(name), changed: false };
	await applyContactMeta(db, contact.id, { [cfg.field]: value || null });
	return { label: fieldSetLabel(name), changed: true, field: cfg.field };
}

// ── Send a webhook ──────────────────────────────────────────────────────────────────────────

export type WebhookCall = {
	automation: { id: number; name: string };
	stepId: number;
	/** `webhookDeliveryId(enrollment, step, visit)`: identical on every attempt of one visit. */
	deliveryId: string;
	now: Date;
	mailKey?: string;
	fetch?: typeof fetch;
	timeoutMs?: number;
	/** The app's own hosts (never called). */
	ownHosts?: string[];
};

/** The contact's tags, one row each (a tag name may hold a comma). */
export async function contactTagNames(db: D1Database, contactId: number): Promise<string[]> {
	const rows = await db
		.prepare("SELECT l.name FROM list_members lm JOIN lists l ON l.id = lm.list_id WHERE lm.contact_id = ? AND l.kind = 'tag' ORDER BY l.name")
		.bind(contactId)
		.all<{ name: string }>();
	return rows.results.map((r) => r.name);
}

/** The JSON body: never more than the contact's id, email, name, tags and the ticked fields. */
export function webhookBody(contact: ActionContact, tags: string[], fields: string[], call: Pick<WebhookCall, 'automation' | 'stepId' | 'now' | 'deliveryId'>): string {
	let meta: Record<string, unknown> = {};
	try {
		meta = contact.meta ? JSON.parse(contact.meta) : {};
	} catch {
		meta = {};
	}
	const picked: Record<string, string> = {};
	for (const k of fields) {
		const v = k === 'first_name' || k === 'last_name' || k === 'company' ? contact[k] : meta[k];
		if (v !== undefined && v !== null && String(v) !== '') picked[k] = String(v);
	}
	const name = (contact.name ?? '').trim() || [contact.first_name, contact.last_name].filter(Boolean).join(' ').trim() || null;
	return JSON.stringify({
		event: 'automation.step',
		delivery_id: call.deliveryId,
		automation: call.automation,
		step_id: call.stepId,
		sent_at: call.now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
		contact: { id: contact.id, email: contact.email, name, tags, fields: picked }
	});
}

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

/** `t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`. */
export async function webhookSignature(secret: string, body: string, now: Date): Promise<string> {
	const t = Math.floor(now.getTime() / 1000);
	return `t=${t},v1=${hex(await hmac(secret, `${t}.${body}`))}`;
}

/** One POST, no retry, no redirects. ok = a 2xx answer. `called` = the request went out. */
export async function runWebhook(
	db: D1Database,
	cfgJson: string | null,
	sealedSecret: string | null,
	contact: ActionContact,
	call: WebhookCall
): Promise<{ ok: boolean; label: string; called: boolean }> {
	const cfg = parseWebhook(cfgJson);
	if (!cfg) return { ok: false, label: webhookFailedLabel('not configured'), called: false };
	const urlProblem = webhookActionUrlProblem(cfg.url, { ownHosts: call.ownHosts });
	if (urlProblem) return { ok: false, label: webhookFailedLabel(urlProblem), called: false };
	const body = webhookBody(contact, await contactTagNames(db, contact.id), cfg.fields, call);
	const headers: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'howdee-crm-automation', [WEBHOOK_DELIVERY_HEADER]: call.deliveryId };
	if (sealedSecret) {
		const unreadable = { ok: false, label: webhookFailedLabel("the signing secret can't be read (MAIL_TOKEN_KEY)"), called: false };
		if (!isValidKey(call.mailKey)) return unreadable;
		let secret: string;
		try {
			secret = await open(call.mailKey, sealedSecret);
		} catch {
			return unreadable;
		}
		headers[WEBHOOK_SIGNATURE_HEADER] = await webhookSignature(secret, body, call.now);
	}
	try {
		const res = await (call.fetch ?? fetch)(cfg.url, {
			method: 'POST',
			headers,
			body,
			redirect: 'manual',
			signal: AbortSignal.timeout(call.timeoutMs ?? WEBHOOK_TIMEOUT_MS)
		});
		if (res.status >= 300 && res.status < 400) return { ok: false, label: webhookFailedLabel(`redirect (HTTP ${res.status}) not followed`), called: true };
		if (res.status === 0 || res.type === 'opaqueredirect') return { ok: false, label: webhookFailedLabel('redirect not followed'), called: true };
		if (res.status < 200 || res.status >= 300) return { ok: false, label: webhookFailedLabel(`HTTP ${res.status}`), called: true };
		return { ok: true, label: webhookSentLabel(res.status), called: true };
	} catch (e) {
		const name = e instanceof Error ? e.name : '';
		return { ok: false, label: webhookFailedLabel(name === 'TimeoutError' || name === 'AbortError' ? 'no answer within 10 seconds' : 'network error'), called: true };
	}
}
