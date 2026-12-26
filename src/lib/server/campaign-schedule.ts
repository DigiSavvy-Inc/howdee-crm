// #802: the one copy of "validate, check and store a broadcast as scheduled". Compose's send
// action (Schedule and Send now share the validation and the pre-send checks) and
// POST /api/v1/campaigns/:id/schedule both call it, so the two can't drift.
// This module never sends: it imports no send / postmark / scheduler code
// (tests/api-v1-campaigns-252.test.ts walks the import graph).
import { parseBlocks } from '$lib/blocks';
import { applyPolicy, canSendAnyway, scheduleOverrideText } from '$lib/presend-policy';
import type { ChecksReport } from '$lib/presend-checks';
import { UNSUB_PLACEHOLDER } from './email';
import { bodyBlocksColumn, bodyIsEmpty, renderBody, renderBodyInTemplate, type ComposeBody } from './compose-body';
import { getSignature } from './email-signature';
import { getSettings, fromAllowed } from './settings';
import { audienceStatements, audienceTooBig, recipientsForAudience, type Audience } from './campaign-audience';
import { campaignHeld, DRAFT_HELD_MESSAGE, HELD_ADMIN_ONLY, heldAudienceChange, heldGroups, heldGroupsMessage, type HeldBy } from './campaign-hold';
import { audienceProblem, loadRuleHealth } from './rule-health';
import { runPresendChecks } from './presend-checks';
import { getPresendPolicy } from './presend-policy';
import { sendingSetupMissing } from './mail/configured';
import { FINISH_SETUP_SENDING } from '$lib/finish-setup';
import { resolveTopicId } from './topics';
import { withoutPlaceholder } from './template-placeholder';
import type { TemplateRow } from './templates';
import type { SendableRow } from './segments';

export type BroadcastInput = {
	subject: string;
	from: string;
	body: ComposeBody;
	preheader: string;
	/** Included groups that still exist (existingGroups), minus excluded ones. #836: callers refuse
	 *  with `AUDIENCE_DEAD_MESSAGE` when `existingGroups` reports a missing one. */
	audience: Audience;
	/** #414: "This email belongs to topic …": null = automatic, 0 = none, else a list id. */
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
	/** #907: the blocking checks an allowed "Send anyway" let through ([] = nothing was blocking). */
	overrode: string[];
};

/** `hold` (#883): refused for a deliverability hold; the other campaigns that hold a list (empty =
 *  this one's own hold). `setup`: no sending provider is configured (#731) — Compose answers 409, as the API does. */
export type PrepareFailure = { ok: false; error: string; checks?: ChecksReport; setup?: true; hold?: HeldBy[] };

/**
 * Compose's rules, in Compose's order: required fields, approved sender, template, recipients,
 * then the pre-send checks with the Settings policy applied (at schedule time a failing live
 * link only warns), then (#731, #802) a sending provider must be configured — `env` is the
 * Worker env, required so no caller can skip it. A blocking check passes only with `sendAnyway`
 * from a role allowed to override; the API never passes it. Then the email is rendered. Reads
 * only, never writes.
 * #883: `draftId` = the draft being sent or scheduled (null = none). A list under another
 * campaign's deliverability hold is refused, and so is Send now on a draft that is itself held;
 * "Send anyway" doesn't lift either. Scheduling a held draft is allowed: the scheduler never
 * claims it until an admin releases the hold. Only an admin may change a held draft's audience.
 */
export async function prepareBroadcast(
	db: D1Database,
	input: BroadcastInput,
	opts: { env: unknown; draftId: number | null; media?: R2Bucket; sendAnyway?: boolean; role?: string }
): Promise<PreparedBroadcast | PrepareFailure> {
	const c = { ...input, body: withoutPlaceholder(input.body) }; // #907: "[HTML template: name]" is never sent as text
	const listId = c.audience.include[0] ?? 0;
	if (!c.subject) return { ok: false, error: 'Subject is required.' };
	if (!c.from) return { ok: false, error: 'From address is required.' };
	if (!c.templateId && bodyIsEmpty(c.body)) return { ok: false, error: 'Email body is empty.' };
	if (!listId) return { ok: false, error: 'Choose a list or segment to send to.' };
	// #883: more than 20 included or left-out groups is refused, never cut.
	const tooBig = audienceTooBig(c.audience);
	if (tooBig) return { ok: false, error: tooBig };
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

	if (!c.scheduledAt && opts.draftId && (await campaignHeld(db, opts.draftId))) return { ok: false, error: DRAFT_HELD_MESSAGE, hold: [] };
	if (opts.draftId && opts.role !== 'admin' && (await heldAudienceChange(db, opts.draftId, c.audience))) return { ok: false, error: HELD_ADMIN_ONLY, hold: [] };
	const held = await heldGroups(db, c.audience.include, opts.draftId);
	if (held.length) return { ok: false, error: heldGroupsMessage(held), hold: held };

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
	return { ok: true, recipients, htmlTemplate, textTemplate, bodyMd, bodyBlocks, checks, overrode: checks.checks.filter((k) => k.level === 'block').map((k) => k.id) };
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
	/** #907: the admin scheduling in Compose. Recorded only when the schedule was accepted because of their
	 *  "Send anyway" (`overrode`), so it holds when the campaign is due. The Data API never passes it. */
	scheduledBy?: { login: string; userId: number } | null;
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
	// #907: written with every schedule, so an earlier one never carries over.
	const by = x.scheduledBy && p.overrode?.length ? scheduleOverrideText(x.scheduledBy.login, new Date().toISOString().slice(0, 19).replace('T', ' '), p.overrode) : null;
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
		p.bodyBlocks,
		by,
		by ? x.scheduledBy!.userId : null,
		by ? JSON.stringify({ ...p.checks, overriddenBy: by }) : null
	];
	// #883: a new campaign is first written as a bare draft (no audience, so nothing can send it),
	// then promoted like any draft.
	let id = draftId;
	const created = !id;
	if (!id) {
		const row = await db
			.prepare(`INSERT INTO campaigns (subject, body_md, body_html, from_email, status) VALUES (?, ?, ?, ?, 'draft') RETURNING id`)
			.bind(c.subject, p.bodyMd, p.htmlTemplate, c.from)
			.first<{ id: number }>();
		if (!row) return null;
		id = row.id;
	}
	// #883: the audience (#332, resolved again by the scheduler when it fires), the topic (#414), the
	// archive flag (#481) and the promotion to 'scheduled' are ONE batch, the promotion last. The
	// first statement fails the whole batch unless the row is still the draft that was read (with
	// `guard`, unchanged since then), so a lost race writes nothing at all.
	const draftWhere = guard ? ` AND ${guard.where}` : '';
	const draftBinds = guard ? guard.binds : [];
	const stmts: D1PreparedStatement[] = [
		db
			.prepare(
				`SELECT CASE WHEN EXISTS (SELECT 1 FROM campaigns WHERE id = ? AND status = 'draft'${draftWhere}) THEN 1
				        ELSE json('not the draft that was read') END AS ok`
			)
			.bind(id, ...draftBinds),
		...audienceStatements(db, id, c.audience),
		db.prepare('UPDATE campaigns SET topic_list_id = ? WHERE id = ?').bind(c.topic, id),
		...(x.archiveAfterSend !== null ? [db.prepare('UPDATE campaigns SET archive_after_send = ? WHERE id = ?').bind(x.archiveAfterSend ? 1 : 0, id)] : [])
	];
	const promoteAt = stmts.length;
	stmts.push(
		db
			.prepare(
				`UPDATE campaigns SET subject = ?, body_md = ?, body_html = ?, body_text = ?, list_id = ?, from_email = ?,
				        status = 'scheduled', scheduled_at = ?, recipient_count = ?, tag_on_open = ?, tag_on_click = ?,
				        resend_at = ?, resend_status = ?, resend_subject = ?, weekday_only = ?, best_time = ?,
				        preheader = ?, template_id = ?, resend_delay = ?, body_blocks = ?, error = NULL,
				        preflight_override_by = ?, preflight_override_user_id = ?, preflight_report = COALESCE(?, preflight_report)
				 WHERE id = ? AND status = 'draft'
				 RETURNING id`
			)
			.bind(...fields, id),
		// The audit row (#802) right after the promotion: its `WHERE changes() > 0` reads it.
		...(guard?.also ?? [])
	);
	let results: D1Result<{ id: number }>[];
	try {
		results = await db.batch<{ id: number }>(stmts);
	} catch (e) {
		if (created) {
			// Our own bare draft: remove it, then report the failure.
			await db.prepare(`DELETE FROM campaigns WHERE id = ? AND status = 'draft'`).bind(id).run();
			throw e;
		}
		// The first statement refused: no longer the draft that was read. Anything else is an error.
		const still = await db.prepare(`SELECT 1 AS ok FROM campaigns WHERE id = ? AND status = 'draft'${draftWhere}`).bind(id, ...draftBinds).first();
		if (!still) return null;
		throw e;
	}
	return results[promoteAt]?.results[0]?.id ?? null;
}
