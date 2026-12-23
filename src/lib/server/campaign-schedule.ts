// #802: the one copy of "validate, check and store a broadcast as scheduled". Compose's send
// action (Schedule and Send now share the validation and the pre-send checks) and
// POST /api/v1/campaigns/:id/schedule both call it, so the two can't drift.
// This module never sends: it imports no send / postmark / scheduler code
// (tests/api-v1-campaigns-252.test.ts walks the import graph).
import { parseBlocks } from '$lib/blocks';
import { applyPolicy, canSendAnyway } from '$lib/presend-policy';
import type { ChecksReport } from '$lib/presend-checks';
import { UNSUB_PLACEHOLDER } from './email';
import { bodyBlocksColumn, bodyIsEmpty, renderBody, renderBodyInTemplate, type ComposeBody } from './compose-body';
import { getSignature } from './email-signature';
import { getSettings, fromAllowed } from './settings';
import { recipientsForAudience, writeAudience, type Audience } from './campaign-audience';
import { audienceProblem, loadRuleHealth } from './rule-health';
import { runPresendChecks } from './presend-checks';
import { getPresendPolicy } from './presend-policy';
import { sendingSetupMissing } from './mail/configured';
import { FINISH_SETUP_SENDING } from '$lib/finish-setup';
import { resolveTopicId } from './topics';
import type { TemplateRow } from './templates';
import type { SendableRow } from './segments';

/** #414: "This email belongs to topic …" — NULL = automatic, 0 = none, else a list id. */
export async function writeTopic(db: D1Database, campaignId: number, topic: number | null) {
	await db.prepare('UPDATE campaigns SET topic_list_id = ? WHERE id = ?').bind(topic, campaignId).run();
}

export type BroadcastInput = {
	subject: string;
	from: string;
	body: ComposeBody;
	preheader: string;
	/** Included groups that still exist (existingGroups), minus excluded ones. #836: callers refuse
	 *  with `AUDIENCE_DEAD_MESSAGE` when `existingGroups` reports a missing one. */
	audience: Audience;
	topic: number | null;
	templateId: number;
	bestTime: boolean;
	/** UTC 'YYYY-MM-DD HH:MM:SS' for a scheduled send, null for send now. */
	scheduledAt: string | null;
};

export type PreparedBroadcast = {
	ok: true;
	recipients: SendableRow[];
	htmlTemplate: string;
	textTemplate: string;
	bodyMd: string;
	bodyBlocks: string | null;
	checks: ChecksReport;
};

/** `setup`: no sending provider is configured (#731) — Compose answers 409, as the API does. */
export type PrepareFailure = { ok: false; error: string; checks?: ChecksReport; setup?: true };

/**
 * Compose's rules, in Compose's order: required fields, approved sender, template, recipients,
 * then the pre-send checks with the Settings policy applied (at schedule time a failing live
 * link only warns), then (#731, #802) a sending provider must be configured — `env` is the
 * Worker env, required so no caller can skip it. A blocking check passes only with `sendAnyway`
 * from a role allowed to override; the API never passes it. Then the email is rendered. Reads
 * only, never writes.
 */
export async function prepareBroadcast(
	db: D1Database,
	c: BroadcastInput,
	opts: { env: unknown; media?: R2Bucket; sendAnyway?: boolean; role?: string }
): Promise<PreparedBroadcast | PrepareFailure> {
	const listId = c.audience.include[0] ?? 0;
	if (!c.subject) return { ok: false, error: 'Subject is required.' };
	if (!c.from) return { ok: false, error: 'From address is required.' };
	if (!c.templateId && bodyIsEmpty(c.body)) return { ok: false, error: 'Email body is empty.' };
	if (!listId) return { ok: false, error: 'Choose a list or segment to send to.' };
	if (c.bestTime && !c.scheduledAt) return { ok: false, error: "Sending at each contact's best time needs a scheduled start." };
	if (!fromAllowed(c.from, (await getSettings(db)).approved_senders)) {
		return { ok: false, error: `From “${c.from}” isn't an approved Postmark sender (Settings → Approved senders).` };
	}

	// Start-from template (#60/#64): builder templates are layout shells — the composed content
	// lands in their content area at assembly.
	let template: TemplateRow | null = null;
	if (c.templateId) {
		template = await db
			.prepare('SELECT name, kind, blocks, html, use_global_header, use_global_footer, canvas FROM templates WHERE id = ?')
			.bind(c.templateId)
			.first();
		if (!template) return { ok: false, error: 'That template no longer exists.' };
		if (template.kind === 'html' && !(template.html ?? '').trim()) return { ok: false, error: `Template “${template.name}” has no HTML yet.` };
		if (template.kind === 'builder' && parseBlocks(template.blocks).length === 0 && bodyIsEmpty(c.body)) {
			return { ok: false, error: `Template “${template.name}” is empty and so is the content.` };
		}
	}

	// #836: an included or excluded group that is a broken segment (a deleted list or score in its
	// rules) refuses the send or schedule up front; nothing is stored.
	const health = await loadRuleHealth(db); // #836: one snapshot for the audience and the checks
	const dead = await audienceProblem(db, c.audience, health);
	if (dead) return { ok: false, error: dead };

	const recipients = await recipientsForAudience(db, c.audience, { topicId: await resolveTopicId(db, c.topic, c.audience), health });
	if (recipients.length === 0) {
		const many = c.audience.include.length > 1 || c.audience.exclude.length;
		return { ok: false, error: many ? 'That audience has no subscribed contacts.' : 'That list has no subscribed contacts.' };
	}

	// #311 / #479: enforced here, not only in the panel; the live link check runs here too.
	const policy = await getPresendPolicy(db);
	const checks = applyPolicy(
		await runPresendChecks(
			db,
			{ subject: c.subject, preheader: c.preheader, body: c.body, templateId: c.templateId || null, audience: c.audience, topicId: c.topic },
			{ media: opts.media, recipients, checkLinks: true, health }
		),
		policy,
		{ scheduling: !!c.scheduledAt }
	);
	if (checks.blocks > 0) {
		const allowed = canSendAnyway(policy, opts.role);
		if (!opts.sendAnyway || !allowed) {
			const fix = `Fix ${checks.blocks === 1 ? 'it' : 'them'}`;
			const how = allowed
				? `${fix} or tick “Send anyway”.`
				: `${fix} first${policy.override === 'none' ? ': overrides are off in Settings → General → Pre-send checks' : ': only an admin can send anyway'}.`;
			return { ok: false, error: `Pre-send checks found ${checks.blocks} blocking problem${checks.blocks === 1 ? '' : 's'}. ${how}`, checks };
		}
	}
	// #731 / #802: no provider → refused before anything is stored, so a scheduled row can't wait
	// and then fire late whenever sending gets set up.
	if (await sendingSetupMissing(db, opts.env)) return { ok: false, error: FINISH_SETUP_SENDING, setup: true };

	// Permission reminder (#54): the first included group's origin note goes in the footer.
	const originNote = (await db.prepare('SELECT origin FROM lists WHERE id = ?').bind(listId).first<{ origin: string | null }>())?.origin ?? undefined;
	let bodyMd = c.body.md;
	// #250: the editor's blocks are kept with the row (NULL for markdown and raw-HTML templates).
	let bodyBlocks = bodyBlocksColumn(c.body);
	let htmlTemplate: string;
	let textTemplate: string;
	if (template?.kind === 'builder') {
		({ html: htmlTemplate, text: textTemplate } = await renderBodyInTemplate(db, template, c.body, { preheader: c.preheader, originNote }));
		bodyMd = bodyMd || `[Template: ${template.name}]`; // campaigns.body_md is NOT NULL
	} else if (template?.kind === 'html') {
		// Raw HTML is sent as-is — but never without an unsubscribe path: if the placeholder is
		// missing, append the standard footer (with the reminder).
		let raw = template.html ?? '';
		if (!raw.includes(UNSUB_PLACEHOLDER)) {
			const reminder = originNote ? `You're receiving this email because: ${originNote}<br>` : '';
			const footer = `<div style="max-width:640px;padding:16px 24px 40px;font-family:Arial,sans-serif;font-size:12px;line-height:1.5;color:#8b949e;">${reminder}Don't want these emails? <a href="${UNSUB_PLACEHOLDER}" style="color:#8b949e;">Unsubscribe here</a>.</div>`;
			raw = raw.includes('</body>') ? raw.replace('</body>', `${footer}</body>`) : raw + footer;
		}
		htmlTemplate = raw;
		bodyMd = `[HTML template: ${template.name}]`;
		bodyBlocks = null;
		const stripped = raw
			.replace(/<style[\s\S]*?<\/style>/gi, ' ')
			.replace(/<[^>]+>/g, ' ')
			.replace(/\s{2,}/g, ' ')
			.trim()
			.slice(0, 5000);
		textTemplate = `${stripped}\n\nUnsubscribe: ${UNSUB_PLACEHOLDER}`;
	} else {
		({ html: htmlTemplate, text: textTemplate } = renderBody(c.body, { preheader: c.preheader, originNote, signature: await getSignature(db) }));
	}
	return { ok: true, recipients, htmlTemplate, textTemplate, bodyMd, bodyBlocks, checks };
}

export type ScheduleExtras = {
	tagOnOpen: string | null;
	tagOnClick: string | null;
	/** UTC auto-resend time (#82), null = none. */
	resendAt: string | null;
	resendSubject: string | null;
	resendDelay: string | null;
	weekdayOnly: boolean;
	/** #481: "Publish to newsletter archive"; null = keep the stored value (a member's Schedule). */
	archiveAfterSend: boolean | null;
};

/** #802 (the API): promote the draft only while it is unchanged since it was read, and run
 *  `also` (the audit INSERT, `WHERE changes() > 0`) in the same batch as the UPDATE. */
export type StoreGuard = { where: string; binds: unknown[]; also: D1PreparedStatement[] };

/**
 * Store a prepared broadcast as `status = 'scheduled'` (#35): a draft row is promoted in place
 * (`WHERE status = 'draft'`, so a double submit or a race finds nothing), else a new row. The
 * heartbeat fires it; recipients are resolved again then. Returns the id, or null when the
 * draft was no longer a draft (or, with `guard`, no longer as it was read).
 */
export async function storeScheduled(
	db: D1Database,
	draftId: number | null,
	c: BroadcastInput & { scheduledAt: string },
	p: PreparedBroadcast,
	x: ScheduleExtras,
	guard?: StoreGuard
): Promise<number | null> {
	const fields = [
		c.subject,
		p.bodyMd,
		p.htmlTemplate,
		p.textTemplate,
		c.audience.include[0] ?? null,
		c.from,
		c.scheduledAt,
		p.recipients.length,
		x.tagOnOpen,
		x.tagOnClick,
		x.resendAt,
		x.resendAt ? 'pending' : null,
		x.resendSubject,
		x.weekdayOnly ? 1 : 0,
		c.bestTime ? 1 : 0,
		c.preheader || null,
		c.templateId || null,
		x.resendDelay || null,
		p.bodyBlocks
	];
	const promote = (where: string, binds: unknown[]) =>
		db
			.prepare(
				`UPDATE campaigns SET subject = ?, body_md = ?, body_html = ?, body_text = ?, list_id = ?, from_email = ?,
				        status = 'scheduled', scheduled_at = ?, recipient_count = ?, tag_on_open = ?, tag_on_click = ?,
				        resend_at = ?, resend_status = ?, resend_subject = ?, weekday_only = ?, best_time = ?,
				        preheader = ?, template_id = ?, resend_delay = ?, body_blocks = ?, error = NULL
				 WHERE id = ? AND status = 'draft'${where}
				 RETURNING id`
			)
			.bind(...fields, draftId, ...binds);
	const row = draftId
		? guard
			? ((await db.batch<{ id: number }>([promote(` AND ${guard.where}`, guard.binds), ...guard.also]))[0].results[0] ?? null)
			: await promote('', []).first<{ id: number }>()
		: await db
				.prepare(
					`INSERT INTO campaigns (subject, body_md, body_html, body_text, list_id, from_email, status, scheduled_at, recipient_count, tag_on_open, tag_on_click, resend_at, resend_status, resend_subject, weekday_only, best_time, preheader, template_id, resend_delay, body_blocks)
					 VALUES (?, ?, ?, ?, ?, ?, 'scheduled', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					 RETURNING id`
				)
				.bind(...fields)
				.first<{ id: number }>();
	if (!row) return null;
	// #332: the scheduler resolves these groups again when it fires.
	await writeAudience(db, row.id, c.audience);
	await writeTopic(db, row.id, c.topic);
	// #481: "Publish to newsletter archive after sending" — applied when the scheduler sends it.
	if (x.archiveAfterSend !== null) {
		await db.prepare('UPDATE campaigns SET archive_after_send = ? WHERE id = ?').bind(x.archiveAfterSend ? 1 : 0, row.id).run();
	}
	return row.id;
}
