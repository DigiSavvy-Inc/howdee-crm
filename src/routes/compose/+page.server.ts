import { createKeyedDraft, draftKeyFromForm, draftTryFromForm, inOrder, newerSaveStored, OLDER_SAVE_MESSAGE } from '$lib/server/draft-key';
import { draftMixUp, mixedUpIds, saveTarget } from '$lib/server/loaded-from';
import { BODY_WITHOUT_PLACEHOLDER_SQL, isTemplatePlaceholder } from '$lib/server/template-placeholder';
import { readOpening } from '$lib/suggestions-panel';
import { autoPublishOnSent } from '$lib/server/newsletter-archive';
import { fail, redirect, type Actions } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { getDB, env, FINISH_SETUP_SENDING, mailToken, sendingUnconfigured } from '$lib/server/db';
import { publicBaseUrlFor } from '$lib/server/public-url';
import { loadRuleHealth } from '$lib/server/rule-health';
import { MERGE_TAGS } from '$lib/server/email';
import { readComposeBody, storedBlocks, bodyIsEmpty, bodyBlocksColumn, renderBody } from '$lib/server/compose-body';
import { getSignature } from '$lib/server/email-signature';
import { sendCampaignEmail, withUnconfirmed } from '$lib/server/send';
import { finishStoppedSend, twice } from '$lib/server/send-outcome';
import { DRAFT_HELD_MESSAGE, HELD_ADMIN_ONLY, heldAudienceChange, type HeldBy } from '$lib/server/campaign-hold';
import { writeIfDraft, writeNewDraft } from '$lib/server/draft-write';
import { mailSetup } from '$lib/server/mail';
import { isEmail } from '$lib/csv';
import { getSettings, fromAllowed, getTimezone, DEFAULT_TIMEZONE } from '$lib/server/settings';
import { aiResendSubjectAvailable } from '$lib/server/ai-subject';
import { applyWeekdayOnly, parseZonedLocal, localParts } from '$lib/server/businessdays';
import { memberCount } from '$lib/server/segments';
import { audienceFromForm, audienceStatements, audienceTooBig, campaignRefBind, campaignRefSql, type CampaignRef, existingGroups, readAudience, DRAFT_AUDIENCE_MISSING_MESSAGE } from '$lib/server/campaign-audience';
import { topicRows } from '$lib/server/topics';
import { parseTopicChoice, topicDisplay } from '$lib/topics';
import { sendTestEmail } from '$lib/server/test-send';
import { BILLING_TAGS_BLANKED_NOTE } from '$lib/server/billing-merge';
import { forPicker } from '$lib/server/group-archive';
import { prepareBroadcast, storeScheduled } from '$lib/server/campaign-schedule';
import { AUDIENCE_DEAD_MESSAGE } from '$lib/server/rule-health';

// Shared UTC-string format for scheduled_at / resend_at — 'YYYY-MM-DD HH:MM:SS',
// directly comparable to SQLite's datetime('now').
function toUtcString(d: Date): string {
	return d.toISOString().slice(0, 19).replace('T', ' ');
}

// #240: a saved draft as compose reads it back.
type DraftRow = {
	id: number;
	subject: string;
	body_md: string;
	body_blocks: string | null;
	from_email: string;
	list_id: number | null;
	scheduled_at: string | null;
	tag_on_open: string | null;
	tag_on_click: string | null;
	weekday_only: number;
	best_time: number;
	resend_delay: string | null;
	resend_at: string | null;
	resend_subject: string | null;
	preheader: string | null;
	template_id: number | null;
	topic_list_id: number | null;
	archive_after_send: number;
	held_at: string | null;
};

const pad2 = (n: number) => String(n).padStart(2, '0');

/** The compose form value for a stored choice ('' = automatic). */
const topicValue = (t: number | null) => (t == null ? '' : String(t));

async function draftForCompose(db: D1Database, d: DraftRow, templates: { id: number }[]) {
	const templateId = d.template_id && templates.some((t) => t.id === d.template_id) ? d.template_id : null;
	// #332: every included / excluded group (legacy single list_id when the draft has no rows).
	const audience = await readAudience(db, d.id, d.list_id);
	// Sends store a placeholder body for template-only campaigns (body_md is NOT NULL);
	// don't hand that back to the editor as content, also when the template is gone (#907).
	const blocks = storedBlocks(d.body_blocks);
	const bodyMd = isTemplatePlaceholder(d.body_md, !!blocks) ? '' : d.body_md;
	// A scheduled campaign from before 0069 has a resend time but no stored choice.
	const resendDelay = d.resend_delay === '24h' || d.resend_delay === '3d' || d.resend_delay === 'custom' ? d.resend_delay : d.resend_at ? 'custom' : '';
	let resendAtLocal = '';
	if (resendDelay === 'custom' && d.resend_at) {
		const p = localParts(new Date(`${d.resend_at.replace(' ', 'T')}Z`), await getTimezone(db));
		resendAtLocal = `${p.y}-${pad2(p.m)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}`;
	}
	return {
		id: d.id,
		subject: d.subject,
		body_md: bodyMd,
		// #250: the editor opens these; null = body_md is converted on load (and only
		// written back as blocks when the user saves).
		body_blocks: blocks,
		from: d.from_email,
		list_id: d.list_id,
		include_ids: audience.include,
		exclude_ids: audience.exclude,
		// ISO UTC; the page turns it into the browser's local picker value.
		schedule_at: d.scheduled_at ? `${d.scheduled_at.replace(' ', 'T')}Z` : '',
		tag_on_open: d.tag_on_open ?? '',
		tag_on_click: d.tag_on_click ?? '',
		weekday_only: !!d.weekday_only,
		best_time: !!d.best_time,
		resend_delay: resendDelay,
		resend_at: resendAtLocal,
		resend_subject: d.resend_subject ?? '',
		preheader: d.preheader ?? '',
		template_id: templateId,
		// #907: it started from a template that was deleted since.
		template_gone: !!d.template_id && !templateId,
		topic_id: topicValue(d.topic_list_id),
		archive_after_send: !!d.archive_after_send,
		// #883: under a hold (deliverability, or one with no reason): Send now is refused until an admin
		// releases it.
		held_at: d.held_at
	};
}

/** #883: Send now failed before the provider was asked. */
const NOTHING_SENT_MESSAGE = 'Not sent: something failed before any email was handed over, so nobody was sent this email. Try again.';
/** #883: the same, and the campaign's state could not be put back (it still reads 'sending'). */
const NOTHING_SENT_OPEN_MESSAGE =
	'Not sent: something failed before any email was handed over, so nobody was sent this email. The campaign could not be put back as it was. Open the campaign.';

/** #883: why a draft couldn't be saved, scheduled or sent: deleted, or no longer a draft. */
async function notADraftMessage(db: D1Database, id: number): Promise<string> {
	const row = await db.prepare('SELECT 1 AS ok FROM campaigns WHERE id = ?').bind(id).first();
	return row ? 'This draft was already sent or scheduled.' : 'This draft was deleted, so nothing was saved or sent. Copy what you need into a new campaign.';
}

/** #883: take back a claim that never reached the provider: a draft is a draft again, a new
 *  campaign row is removed. Only while it has no recipients rows. When this fails too, the row
 *  stays 'sending', which nothing sends, and the Dashboard lists it. True when it was undone. */
async function undoUnsentClaim(db: D1Database, id: number, wasDraft: boolean): Promise<boolean> {
	const unsent = `WHERE id = ? AND status = 'sending' AND NOT EXISTS (SELECT 1 FROM recipients r WHERE r.campaign_id = campaigns.id)`;
	const sql = wasDraft ? `UPDATE campaigns SET status = 'draft', sent_at = NULL, body_md = ${BODY_WITHOUT_PLACEHOLDER_SQL} ${unsent}` : `DELETE FROM campaigns ${unsent}`;
	try {
		const res = await twice(() => db.prepare(sql).bind(id).run());
		if (res.meta.changes) return true;
		// A first try whose answer was lost may have landed: read what is there.
		const now = await db.prepare('SELECT status FROM campaigns WHERE id = ?').bind(id).first<{ status: string }>();
		return now ? wasDraft && now.status === 'draft' : !wasDraft;
	} catch (e) {
		console.error(`campaign ${id}: could not undo an unsent claim:`, e instanceof Error ? e.message : String(e));
		return false;
	}
}

/** #240: Save draft — subject only is required; never sends, schedules or creates recipients.
 *  #481 / #802: "Publish to newsletter archive" is stored only from an admin's save; a member's
 *  save keeps whatever is stored (off on a new draft), so the stored flag is always an admin's
 *  choice and POST /api/v1/campaigns/:id/schedule may honour it. */
async function saveDraft(db: D1Database, data: FormData, fallbackFrom: string, isAdmin: boolean, userId: number | null) {
	// #904: a Save draft repeated after an unknown outcome names the draft the first one made.
	const draftKey = draftKeyFromForm(data, userId);
	const attempt = draftTryFromForm(data);
	// #907: and never writes one draft's content over another.
	const target = await saveTarget(db, data, draftKey);
	let draftId = target.error === undefined ? target.draftId : Number(data.get('draft_id')) || 0;
	const separate = target.error === undefined ? target.separate : undefined;
	const subject = String(data.get('subject') ?? '').trim();
	const from = String(data.get('from') ?? '').trim() || fallbackFrom;
	const body = readComposeBody(data);
	const bodyMd = body.md;
	const preheader = String(data.get('preheader') ?? '').trim();
	const audienceRaw = audienceFromForm(data);
	const templateIdRaw = Number(data.get('template_id')) || 0;
	const scheduleAtIso = String(data.get('schedule_at') ?? '').trim();
	const tagOnOpen = String(data.get('tag_on_open') ?? '').trim().slice(0, 60) || null;
	const tagOnClick = String(data.get('tag_on_click') ?? '').trim().slice(0, 60) || null;
	const weekdayOnly = String(data.get('weekday_only') ?? '') === '1';
	const bestTime = String(data.get('best_time') ?? '') === '1';
	const resendDelayRaw = String(data.get('resend_delay') ?? '').trim();
	const resendAtLocal = String(data.get('resend_at') ?? '').trim();
	const resendSubject = String(data.get('resend_subject') ?? '').trim().slice(0, 500) || null;
	const topic = parseTopicChoice(data.get('topic_id'));

	const values = {
		draft_id: draftId, // #883: a refused save keeps editing this draft
		subject,
		from,
		body_md: bodyMd,
		body_blocks: bodyBlocksColumn(body) ?? '',
		list_id: audienceRaw.include[0] ?? 0,
		include_ids: audienceRaw.include,
		exclude_ids: audienceRaw.exclude,
		topic_id: topicValue(topic),
		preheader,
		direct_to: '',
		resend_delay: resendDelayRaw,
		resend_at: resendAtLocal,
		resend_subject: resendSubject ?? '',
		weekday_only: weekdayOnly,
		best_time: bestTime
	};
	if (target.error !== undefined) return fail(409, { error: target.error, values, mixedUp: mixedUpIds(data) });
	if (!subject) return fail(400, { error: 'Add a subject to save a draft.', values });
	// #883: more than 20 included or left-out groups is refused, never cut.
	const tooBig = audienceTooBig(audienceRaw);
	if (tooBig) return fail(400, { error: tooBig, values });

	// Optional fields are kept only when they still point at something real.
	// #883: except the audience: a group deleted meanwhile is never dropped quietly (a dropped
	// exclusion widens the send). Refused; the form comes back without it and with everything else.
	const { audience, missing } = await existingGroups(db, audienceRaw);
	if (missing.length) {
		return fail(400, {
			error: DRAFT_AUDIENCE_MISSING_MESSAGE,
			values: { ...values, list_id: audience.include[0] ?? 0, include_ids: audience.include, exclude_ids: audience.exclude }
		});
	}
	const templateId = templateIdRaw
		? ((await db.prepare("SELECT id FROM templates WHERE id = ? AND kind != 'web'").bind(templateIdRaw).first<{ id: number }>())?.id ?? null)
		: null;
	let scheduledAt: string | null = null;
	if (scheduleAtIso) {
		const t = new Date(scheduleAtIso);
		if (Number.isNaN(t.getTime())) return fail(400, { error: 'Invalid schedule time.', values });
		scheduledAt = toUtcString(t);
	}
	const resendDelay = resendDelayRaw === '24h' || resendDelayRaw === '3d' || resendDelayRaw === 'custom' ? resendDelayRaw : null;
	let resendAt: string | null = null;
	if (resendDelay === 'custom' && resendAtLocal) {
		const rt = parseZonedLocal(resendAtLocal, await getTimezone(db));
		if (!rt) return fail(400, { error: 'Invalid auto-resend time.', values });
		resendAt = toUtcString(rt);
	}

	// The stored HTML/text only feed the campaign page's "View email" preview.
	const { html: bodyHtml, text: bodyText } = renderBody(body, { preheader: preheader || undefined, signature: await getSignature(db) });
	const fields = [
		subject, bodyMd, bodyBlocksColumn(body), bodyHtml, bodyText, from, scheduledAt, tagOnOpen, tagOnClick,
		weekdayOnly ? 1 : 0, bestTime ? 1 : 0, resendDelay, resendAt, resendSubject, preheader || null, templateId
	];

	// #883: the audience (with list_id), the topic and the archive flag (#481) go in one batch with the
	// content, so a campaign scheduled meanwhile is never changed and nothing is half saved.
	const withAudience = (c: CampaignRef) => [
		...audienceStatements(db, c, audience),
		db.prepare(`UPDATE campaigns SET topic_list_id = ? WHERE id = ${campaignRefSql(c)}`).bind(topic, campaignRefBind(c)),
		...(isAdmin
			? [db.prepare(`UPDATE campaigns SET archive_after_send = ? WHERE id = ${campaignRefSql(c)}`).bind(data.get('archive_after_send') === '1' ? 1 : 0, campaignRefBind(c))]
			: [])
	];

	const insertDraft = () =>
		db
			.prepare(
				`INSERT INTO campaigns (subject, body_md, body_blocks, body_html, body_text, from_email, scheduled_at,
				        tag_on_open, tag_on_click, weekday_only, best_time, resend_delay, resend_at, resend_subject,
				        preheader, template_id, status, recipient_count)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 0)
				 RETURNING id`
			)
			.bind(...fields);

	if (!draftId && draftKey) {
		// #904: the draft, its audience and its key in one batch. When a save with the same key got there
		// first (it was still running when this one looked), this one saves that draft instead.
		const made = await createKeyedDraft(db, draftKey, insertDraft(), withAudience({ stateKey: draftKey }), attempt);
		if (made.created) return { id: made.id, separate };
		draftId = values.draft_id = made.id;
	}

	if (draftId) {
		// #883: a held draft goes to the same people until an admin says otherwise.
		if (!isAdmin && (await heldAudienceChange(db, draftId, audience))) return fail(403, { error: HELD_ADMIN_ONLY, values, hold: [] as HeldBy[] });
		const stmts = [
			...(draftKey ? inOrder(db, draftKey, attempt, draftId) : []), // #907
			db
				.prepare(
					`UPDATE campaigns SET subject = ?, body_md = ?, body_blocks = ?, body_html = ?, body_text = ?, from_email = ?,
					        scheduled_at = ?, tag_on_open = ?, tag_on_click = ?, weekday_only = ?, best_time = ?,
					        resend_delay = ?, resend_at = ?, resend_subject = ?, preheader = ?, template_id = ?
					 WHERE id = ? AND status = 'draft'`
				)
				.bind(...fields, draftId),
			...withAudience(draftId)
		];
		let saved: boolean;
		try {
			saved = await writeIfDraft(db, draftId, stmts);
		} catch (e) {
			// #907: an earlier save of this page that arrived after a newer one: the newer one stays.
			if (draftKey && (await newerSaveStored(db, draftKey, attempt))) return fail(409, { error: OLDER_SAVE_MESSAGE, values });
			throw e;
		}
		if (!saved) return fail(400, { error: await notADraftMessage(db, draftId), values });
		return { id: draftId, separate };
	}
	const row = await insertDraft().first<{ id: number }>();
	await writeNewDraft(db, row!.id, withAudience(row!.id));
	return { id: row!.id, separate };
}

/** #714: the subject idea a suggestion's "Re-engage" step fills in (edit it before sending). */
const REENGAGE_SUBJECT = 'Still want to hear from us?';

export const load: PageServerLoad = async (event) => {
	const db = getDB(event);
	const rows = await db
		.prepare(
			`SELECT l.id, l.name, l.kind, l.archived_at,
			        COUNT(CASE WHEN c.subscribed = 1 AND c.archived_at IS NULL THEN 1 END) AS recipients
			 FROM lists l
			 LEFT JOIN list_members lm ON lm.list_id = l.id
			 LEFT JOIN contacts c ON c.id = lm.contact_id
			 GROUP BY l.id
			 ORDER BY l.created_at DESC`
		)
		.all<{ id: number; name: string; kind: string; archived_at: string | null; recipients: number }>();

	// Contact-page "Email this person" button deep-links into 1:1 mode.
	let to = event.url.searchParams.get('to') ?? '';
	const direct = event.url.searchParams.get('direct') === '1';
	// #714: a suggestion's "Email them" opens 1:1 mode for a contact id (`?contact=`), and its
	// draft opening (`?opening=`) becomes the first paragraph. Prefill only: nothing is saved.
	const contactParam = Number(event.url.searchParams.get('contact')) || 0;
	if (direct && !to && contactParam > 0) {
		const c = await db.prepare('SELECT email FROM contacts WHERE id = ?').bind(contactParam).first<{ email: string }>();
		to = c?.email ?? '';
	}
	const opening = readOpening(event.url.searchParams);
	// #714: "Send a campaign" / "Re-engage" pick the group as the audience (`?include_id=`, live
	// lists / segments / tags only) and, for Re-engage, a subject idea.
	const prefillInclude = event.url.searchParams
		.getAll('include_id')
		.map(Number)
		.filter((n) => Number.isInteger(n) && n > 0)
		.slice(0, 20);
	const reengage = event.url.searchParams.get('reengage') === '1';

	// Start-from templates (#60) for broadcast sends.
	const templates = await db
		.prepare("SELECT id, name, kind FROM templates WHERE kind != 'web' ORDER BY name") // #481: web = archive page templates
		.all<{ id: number; name: string; kind: string }>();

	const settings = await getSettings(db);

	// #238: ?draft=<id> opens a saved draft (e.g. one made via POST /api/v1/campaigns).
	// #240: everything stored on the row prefills, not just subject + body.
	const draftId = Number(event.url.searchParams.get('draft')) || 0;
	const draftRow = draftId
		? await db
				.prepare(
					`SELECT id, subject, body_md, body_blocks, from_email, list_id, scheduled_at, tag_on_open, tag_on_click,
					        weekday_only, best_time, resend_delay, resend_at, resend_subject, preheader, template_id, topic_list_id, archive_after_send, held_at
					 FROM campaigns WHERE id = ? AND status = 'draft'`
				)
				.bind(draftId)
				.first<DraftRow>()
		: null;
	const draft = draftRow ? await draftForCompose(db, draftRow, templates.results) : null;

	// Dynamic segments (#66): the JOIN count is 0 for rule-based segments — recompute.
	const segRows = await db.prepare("SELECT id, kind, rules FROM lists WHERE kind = 'segment' AND rules IS NOT NULL").all<{ id: number; kind: string; rules: string | null }>();
	const dynIds = new Set(segRows.results.map((r) => r.id));
	const dynCounts = new Map<number, number>();
	for (const r of segRows.results) dynCounts.set(r.id, await memberCount(db, r));
	// #472: archived groups only when the draft being edited already uses them ("(archived)").
	const keep = draft ? [draft.list_id, ...draft.include_ids, ...draft.exclude_ids] : [];
	// #892: a broken segment (a rule names something deleted, or can't be read) is marked in the
	// picker, so it isn't picked by mistake (a send to it is held anyway).
	const broken = dynIds.size ? (await loadRuleHealth(db).catch(() => null))?.brokenSegments ?? new Set<number>() : new Set<number>();
	const withCounts = forPicker(rows.results, keep).map((r) =>
		dynIds.has(r.id) ? { ...r, recipients: dynCounts.get(r.id) ?? 0, dynamic: true, broken: broken.has(r.id) } : r
	);

	return {
		// #270: the visual editor + Design panel get the wide content column.
		wideLayout: true,
		lists: withCounts.filter((r) => r.kind === 'list'),
		segments: withCounts.filter((r) => r.kind === 'segment'),
		// #414: Audience → "This email belongs to topic …" (public label; internal names never).
		topics: (await topicRows(db)).map((t) => ({ id: t.id, label: topicDisplay(t)?.label ?? `${t.name} (hidden: no label)` })),
		templates: templates.results,
		defaultFrom: settings.default_from || (event.platform?.env?.POSTMARK_FROM ?? ''),
		mergeTags: MERGE_TAGS,
		initialMode: direct ? 'direct' : 'campaign',
		initialTo: to,
		// #714: suggestion prefills (only when no draft is being edited).
		// Compose's audience picker offers lists and segments; a tag id gets a note instead.
		initialIncludeIds: draft ? [] : prefillInclude.filter((id) => withCounts.some((r) => r.id === id && !r.archived_at && (r.kind === 'list' || r.kind === 'segment'))),
		prefillTags: draft ? [] : withCounts.filter((r) => prefillInclude.includes(r.id) && r.kind === 'tag' && !r.archived_at).map((r) => ({ id: r.id, name: r.name })),
		initialSubject: draft || !reengage ? '' : REENGAGE_SUBJECT,
		initialOpening: draft ? '' : opening,
		draft,
		// #907: the address names a draft that isn't one any more (sent, scheduled or deleted).
		goneDraft: draftId && !draft ? draftId : 0,
		// #246: "Suggest with Claude" on the auto-resend subject (toggle on + key set).
		aiSubject: await aiResendSubjectAvailable(db, event.platform?.env)
	};
};

export const actions: Actions = {
	// #240: park a half-built campaign. Redirects back into compose with a notice.
	saveDraft: async (event) => {
		const db = getDB(event);
		const data = await event.request.formData();
		const isAdmin = event.locals?.user?.role === 'admin'; // #481: the archive flag is admin only
		const settings = await getSettings(db);
		const res = await saveDraft(db, data, settings.default_from || (event.platform?.env?.POSTMARK_FROM ?? ''), isAdmin, event.locals?.user?.id ?? null);
		if (!('id' in res)) return res;
		// #907: a page from before an update is loaded again in full (reopen/+server.ts).
		if (res.separate) throw redirect(303, `/compose/reopen?draft=${res.id}&separate=${res.separate}`);
		throw redirect(303, `/compose?draft=${res.id}&saved=1`);
	},

	// Send a one-off test/preview to a single address. No campaign, no DB writes.
	test: async (event) => {
		const db = getDB(event);
		const data = await event.request.formData();
		const mixedUp = draftMixUp(data); // #907
		if (mixedUp) return fail(409, { testError: mixedUp });

		const subject = String(data.get('subject') ?? '').trim();
		const from = String(data.get('from') ?? '').trim();
		const body = readComposeBody(data);
		const preheader = String(data.get('preheader') ?? '').trim();
		const isDirect = String(data.get('direct') ?? '') === '1';
		const templateId = Number(data.get('template_id')) || 0;
		// #731: the stand-in recipient is POSTMARK_FROM, else Settings → General → Default From.
		const testTo =
			String(data.get('test_to') ?? '').trim() ||
			(event.platform?.env?.POSTMARK_FROM?.trim() || (await getSettings(db)).default_from?.trim() || '');

		if (!subject || !from || (bodyIsEmpty(body) && !templateId)) {
			return fail(400, { testError: 'Add a subject, from address, and body before testing.' });
		}
		if (!isEmail(testTo)) {
			return fail(400, { testError: 'Enter a valid test recipient email.' });
		}
		{
			const settings = await getSettings(db);
			if (!fromAllowed(from, settings.approved_senders)) {
				return fail(400, { testError: `From “${from}” isn't an approved Postmark sender (Settings → Approved senders).` });
			}
		}

		const { provider: mail, creds } = await mailSetup(db, event.platform?.env);
		// #731: no provider yet → the form's own error line, not an error page.
		if (sendingUnconfigured(mail, creds)) return fail(409, { testError: FINISH_SETUP_SENDING });
		const sent = await sendTestEmail(
			db,
			{
				provider: mail,
				token: mailToken(event, creds),
				stream: creds.postmark.stream || env(event, 'POSTMARK_STREAM'),
				secret: env(event, 'SESSION_SECRET'),
				baseUrl: await publicBaseUrlFor(event)
			},
			{ from, to: testTo, subject, body, preheader, templateId, direct: isDirect, viewer: event.locals?.user ?? null }
		);
		if (!sent.ok) return fail(400, { testError: sent.error });
		// #885: billing tags left blank for someone who may not see billing, and said so.
		return { testSuccess: true, testTo, ...(sent.billingBlanked ? { testNote: BILLING_TAGS_BLANKED_NOTE } : {}) };
	},

	send: async (event) => {
		const db = getDB(event);
		const data = await event.request.formData();

		const subject = String(data.get('subject') ?? '').trim();
		const from = String(data.get('from') ?? '').trim();
		const body = readComposeBody(data);
		let bodyMd = body.md;
		const preheader = String(data.get('preheader') ?? '').trim();
		// #332: included lists / segments (union) minus excluded ones.
		const { audience, missing } = await existingGroups(db, audienceFromForm(data));
		const listId = audience.include[0] ?? 0;
		// #414: the topic this email belongs to (its opt-outs are left out of the send).
		const topic = parseTopicChoice(data.get('topic_id'));
		const templateId = Number(data.get('template_id')) || 0;
		const scheduleAtIso = String(data.get('schedule_at') ?? '').trim();
		const tagOnOpen = String(data.get('tag_on_open') ?? '').trim().slice(0, 60) || null;
		const tagOnClick = String(data.get('tag_on_click') ?? '').trim().slice(0, 60) || null;
		// #240: sending/scheduling from a draft promotes that row instead of inserting a new one.
		const draftId = Number(data.get('draft_id')) || 0;
		// #481: Publish to newsletter archive after sending (broadcasts only).
		// #481 / #802: the stored flag is an admin's choice and holds whoever schedules or sends: an
		// admin's checkbox sets it either way, a member's Schedule / Send leaves it as stored (null).
		const archiveAfterSend = event.locals?.user?.role === 'admin' ? data.get('archive_after_send') === '1' : null;

		// Auto-resend to non-openers (#82): '' (off) | '24h' | '3d' | 'custom'.
		const resendDelay = String(data.get('resend_delay') ?? '').trim();
		const resendAtLocal = String(data.get('resend_at') ?? '').trim();
		const resendSubjectRaw = String(data.get('resend_subject') ?? '').trim().slice(0, 500) || null;

		// #119: opt-in "weekdays only" — a Sat/Sun due time (operator tz) moves to Monday,
		// same local time. One checkbox, applied to BOTH the scheduled send time and the
		// auto-resend timing computed in this same action.
		const weekdayOnly = String(data.get('weekday_only') ?? '') === '1';
		// Custom picker values are operator wall-clock, not UTC. Read the zone only
		// when the weekday flag is on or a custom resend time has to be interpreted.
		const tz = weekdayOnly || resendDelay === 'custom' ? await getTimezone(db) : null;
		// #115: "Send at each contact's best time" — scheduled sends only.
		const bestTime = String(data.get('best_time') ?? '') === '1';

		const values = {
			draft_id: draftId,
			subject,
			from,
			body_md: bodyMd,
			body_blocks: bodyBlocksColumn(body) ?? '',
			list_id: listId,
			include_ids: audience.include,
			exclude_ids: audience.exclude,
			topic_id: topicValue(topic),
			preheader,
			direct_to: '',
			resend_delay: resendDelay,
			resend_at: resendAtLocal,
			resend_subject: resendSubjectRaw ?? '',
			weekday_only: weekdayOnly,
			best_time: bestTime
		};

		// #907: this content was loaded from another draft: nothing is scheduled or sent.
		const mixedUp = draftMixUp(data);
		if (mixedUp) return fail(409, { error: mixedUp, values, mixedUp: mixedUpIds(data) });

		// Scheduling (#35): validate up front so nothing renders for an invalid time.
		// The weekday_only shift (#119) is applied BEFORE the min-future check's result is
		// stored, so scheduledAt always reflects the REAL send time (what the UI should show).
		let scheduledAt: string | null = null;
		let scheduleMoved = false;
		if (scheduleAtIso) {
			const t = new Date(scheduleAtIso);
			if (Number.isNaN(t.getTime())) return fail(400, { error: 'Invalid schedule time.', values });
			if (t.getTime() < Date.now() + 60_000) {
				return fail(400, { error: 'Schedule time must be at least a minute in the future.', values });
			}
			let finalT = t;
			if (weekdayOnly && tz) {
				finalT = applyWeekdayOnly(t, tz);
				scheduleMoved = finalT.getTime() !== t.getTime();
			}
			scheduledAt = toUtcString(finalT); // UTC, datetime('now')-comparable
		}

		// Auto-resend timing (#82), relative to: now for an immediate send, scheduled_at
		// for a scheduled one. weekday_only (#119) shifts the final resend instant too.
		let resendAt: string | null = null;
		let resendMoved = false;
		if (resendDelay === 'custom') {
			if (!resendAtLocal) return fail(400, { error: 'Choose an auto-resend time.', values });
			const rt = parseZonedLocal(resendAtLocal, tz ?? DEFAULT_TIMEZONE);
			if (!rt) return fail(400, { error: 'Invalid auto-resend time.', values });
			if (rt.getTime() < Date.now() + 60 * 60 * 1000) {
				return fail(400, { error: 'Auto-resend time must be at least 1 hour from now.', values });
			}
			if (scheduledAt) {
				const schedMs = Date.parse(`${scheduledAt.replace(' ', 'T')}Z`);
				if (rt.getTime() < schedMs + 60 * 60 * 1000) {
					return fail(400, { error: 'Auto-resend time must be at least 1 hour after the scheduled send.', values });
				}
			}
			let finalRt = rt;
			if (weekdayOnly && tz) {
				finalRt = applyWeekdayOnly(rt, tz);
				resendMoved = finalRt.getTime() !== rt.getTime();
			}
			resendAt = toUtcString(finalRt);
		} else if (resendDelay === '24h' || resendDelay === '3d') {
			const baseMs = scheduledAt ? Date.parse(`${scheduledAt.replace(' ', 'T')}Z`) : Date.now();
			const addMs = (resendDelay === '24h' ? 1 : 3) * 24 * 60 * 60 * 1000;
			let rt = new Date(baseMs + addMs);
			if (weekdayOnly && tz) {
				const shifted = applyWeekdayOnly(rt, tz);
				resendMoved = shifted.getTime() !== rt.getTime();
				rt = shifted;
			}
			resendAt = toUtcString(rt);
		} else if (resendDelay) {
			return fail(400, { error: 'Invalid auto-resend option.', values });
		}

		// #802: validation, recipients, the pre-send checks and rendering live in one shared helper
		// (also behind POST /api/v1/campaigns/:id/schedule). A block needs the explicit "Send
		// anyway" tick, from a role the Settings policy lets override.
		// #836: a chosen group that no longer exists is never dropped from the audience (an exclusion
		// dropped would widen the send): the send or schedule is refused.
		if (missing.length) return fail(400, { error: AUDIENCE_DEAD_MESSAGE, values });
		const content = { subject, from, body, preheader, audience, topic, templateId, bestTime, scheduledAt };
		const prepared = await prepareBroadcast(db, content, {
			env: event.platform?.env,
			draftId: draftId || null,
			media: event.platform?.env?.MEDIA,
			sendAnyway: String(data.get('send_anyway') ?? '') === '1',
			role: event.locals?.user?.role
		});
		// #731: no sending provider → 409 FINISH_SETUP_SENDING (checked in the shared helper, #802).
		if (!prepared.ok) {
			if (prepared.hold) return fail(400, { error: prepared.error, values, hold: prepared.hold });
			if (prepared.setup) return fail(409, { error: prepared.error, values });
			return fail(400, prepared.checks ? { error: prepared.error, values, checks: prepared.checks } : { error: prepared.error, values });
		}
		const recipients = { results: prepared.recipients };
		const { htmlTemplate, textTemplate, bodyBlocks } = prepared;
		bodyMd = prepared.bodyMd;

		// #700: the active sending provider; the token / stream still fall back to the env.
		// #731: none configured → refused inline before any campaign row is written or changed
		// (send and schedule alike); an unreadable saved token is still a 500 (mailToken).
		const { provider: mail, creds: mailCreds } = await mailSetup(db, event.platform?.env);
		if (sendingUnconfigured(mail, mailCreds)) return fail(409, { error: FINISH_SETUP_SENDING, values });
		const token = mailToken(event, mailCreds);
		const stream = mailCreds.postmark.stream || env(event, 'POSTMARK_STREAM');
		const secret = env(event, 'SESSION_SECRET');
		const baseUrl = await publicBaseUrlFor(event);

		// Scheduled (#35): store the fully-rendered campaign; the heartbeat fires it.
		// Recipients are re-resolved at send time (current membership + subscriptions).
		// A scheduled auto-resend (#82) is set up front too — resend_status='pending'
		// so processScheduledResends picks it up once this campaign lands on 'sent'.
		// #240: preheader / template / resend choice are stored too, so Edit on a scheduled
		// campaign reopens compose with them.
		if (scheduledAt) {
			const scheduledId = await storeScheduled(db, draftId || null, { ...content, scheduledAt }, prepared, {
				tagOnOpen,
				tagOnClick,
				resendAt,
				resendSubject: resendSubjectRaw,
				resendDelay: resendDelay || null,
				weekdayOnly,
				archiveAfterSend,
				scheduledBy: event.locals?.user?.id ? { login: event.locals.user.github_login || `user ${event.locals.user.id}`, userId: event.locals.user.id } : null
			});
			if (!scheduledId) return fail(400, { error: await notADraftMessage(db, draftId), values });
			// #119: one-time query-param flags so the campaign page can show "(moved to
			// Monday — weekdays only)" right after scheduling — not persisted beyond this redirect.
			const movedParams = new URLSearchParams();
			if (scheduleMoved) movedParams.set('sched_moved', '1');
			if (resendMoved) movedParams.set('resend_moved', '1');
			const qs = movedParams.toString();
			throw redirect(303, `/campaign/${scheduledId}${qs ? `?${qs}` : ''}`);
		}

		// Create the campaign first so unsubscribe links can reference its id.
		// #240: from a draft, claim that row (draft → sending) — the status guard means a
		// double submit finds nothing to claim and can't send twice.
		const campaign = draftId
			? await db
					.prepare(
						`UPDATE campaigns SET subject = ?, body_md = ?, body_blocks = ?, body_html = ?, body_text = NULL, list_id = ?, from_email = ?,
						        status = 'sending', sent_at = datetime('now'), scheduled_at = NULL, tag_on_open = ?, tag_on_click = ?,
						        weekday_only = ?, best_time = 0, resend_at = NULL, resend_status = NULL, resend_subject = NULL,
						        preheader = ?, template_id = ?, resend_delay = ?, error = NULL, best_time_queueing_since = NULL
						 WHERE id = ? AND status = 'draft' AND held_at IS NULL
						 RETURNING id`
					)
					.bind(subject, bodyMd, bodyBlocks, htmlTemplate, listId, from, tagOnOpen, tagOnClick, weekdayOnly ? 1 : 0, preheader || null, templateId || null, resendDelay || null, draftId)
					.first<{ id: number }>()
			: await db
					.prepare(
						`INSERT INTO campaigns (subject, body_md, body_blocks, body_html, list_id, from_email, status, sent_at, tag_on_open, tag_on_click, weekday_only)
						 VALUES (?, ?, ?, ?, ?, ?, 'sending', datetime('now'), ?, ?, ?)
						 RETURNING id`
					)
					.bind(subject, bodyMd, bodyBlocks, htmlTemplate, listId, from, tagOnOpen, tagOnClick, weekdayOnly ? 1 : 0)
					.first<{ id: number }>();
		if (!campaign) {
			// #883: still a draft but held meanwhile (or left held): say so.
			const held = await db.prepare(`SELECT 1 AS ok FROM campaigns WHERE id = ? AND status = 'draft' AND held_at IS NOT NULL`).bind(draftId).first();
			return fail(400, { error: held ? DRAFT_HELD_MESSAGE : await notADraftMessage(db, draftId), values, ...(held ? { hold: [] as HeldBy[] } : {}) });
		}
		const campaignId = campaign.id;

		// #883: set right before the provider is asked. Until then nothing can have been sent.
		let providerCalled = false;
		let sentOk = false;
		try {
			// The audience, the topic and what the archive reads (#481: the preheader for the teaser, the
			// template kind for the raw-HTML fallback, which a fresh send row doesn't otherwise store).
			await db.batch([
				...audienceStatements(db, campaignId, audience),
				db.prepare('UPDATE campaigns SET topic_list_id = ? WHERE id = ?').bind(topic, campaignId),
				db
					.prepare('UPDATE campaigns SET archive_after_send = COALESCE(?, archive_after_send), preheader = COALESCE(preheader, ?), template_id = COALESCE(template_id, ?) WHERE id = ?')
					.bind(archiveAfterSend === null ? null : archiveAfterSend ? 1 : 0, preheader || null, templateId || null, campaignId)
			]);

			const { accepted, failed, unknown, firstError } = await sendCampaignEmail(db, {
				token,
				provider: mail,
				secret,
				baseUrl,
				campaignId,
				recipients: recipients.results,
				subject,
				htmlTemplate,
				textTemplate,
				from,
				stream,
				replyToInbound: event.platform?.env?.POSTMARK_INBOUND_ADDRESS || undefined,
				onProviderCall: () => (providerCalled = true)
			});

			// The result and the auto-resend to non-openers (#82, only once the send landed) together.
			const ok = accepted > 0;
			await twice(() =>
				db
					.prepare(
						`UPDATE campaigns
						 SET status = ?1, recipient_count = ?2, error = ?3,
						     resend_at = COALESCE(?4, resend_at), resend_status = CASE WHEN ?4 IS NULL THEN resend_status ELSE 'pending' END,
						     resend_subject = CASE WHEN ?4 IS NULL THEN resend_subject ELSE ?5 END
						 WHERE id = ?6`
					)
					.bind(
						ok ? 'sent' : 'failed',
						accepted,
						failed > 0 ? withUnconfirmed(`${failed} failed. First error: ${firstError}`, unknown) : null,
						ok ? resendAt : null,
						resendSubjectRaw,
						campaignId
					)
					.run()
			);
			sentOk = ok;
		} catch (e) {
			console.error(`campaign ${campaignId}: send now failed:`, e instanceof Error ? e.message : String(e));
			if (!providerCalled) {
				// Nothing was handed over: the draft is a draft again (a new campaign is removed), so the
				// owner can simply try again.
				if (await undoUnsentClaim(db, campaignId, !!draftId)) return fail(500, { error: NOTHING_SENT_MESSAGE, values });
				return fail(500, { error: NOTHING_SENT_OPEN_MESSAGE, values, openCampaign: campaignId });
			}
			// The provider was asked: the campaign says what is recorded, and the owner lands on it
			// instead of on a form that offers to send it again.
			await finishStoppedSend(db, campaignId, e, resendAt ? 'The auto-resend to non-openers was not set up.' : '');
			throw redirect(303, `/campaign/${campaignId}`);
		}

		if (sentOk) await autoPublishOnSent(db, campaignId); // #481: best-effort, never throws

		// #119: one-time query-param flag — see the scheduled branch above for why.
		throw redirect(303, `/campaign/${campaignId}${resendMoved && sentOk ? '?resend_moved=1' : ''}`);
	},

	// Personal 1:1 send: single recipient, transactional stream, NO unsubscribe footer.
	// Logged as a campaign (list_id NULL) so it shows in the send log + contact history.
	direct: async (event) => {
		const db = getDB(event);
		const data = await event.request.formData();

		const subject = String(data.get('subject') ?? '').trim();
		const from = String(data.get('from') ?? '').trim();
		const body = readComposeBody(data);
		const bodyMd = body.md;
		const preheader = String(data.get('preheader') ?? '').trim();
		const to = String(data.get('direct_to') ?? '').trim().toLowerCase();

		const values = {
			draft_id: Number(data.get('draft_id')) || 0,
			subject,
			from,
			body_md: bodyMd,
			body_blocks: bodyBlocksColumn(body) ?? '',
			direct_to: to,
			preheader,
			list_id: 0,
			include_ids: [] as number[],
			exclude_ids: [] as number[],
			resend_delay: '',
			resend_at: '',
			resend_subject: '',
			weekday_only: false,
			best_time: false
		};
		const mixedUp = draftMixUp(data, true); // #907
		if (mixedUp) return fail(409, { error: mixedUp, values, mode: 'direct', mixedUp: mixedUpIds(data) });
		if (!subject) return fail(400, { error: 'Subject is required.', values, mode: 'direct' });
		if (!from) return fail(400, { error: 'From address is required.', values, mode: 'direct' });
		if (bodyIsEmpty(body)) return fail(400, { error: 'Email body is empty.', values, mode: 'direct' });
		if (!isEmail(to)) return fail(400, { error: 'Enter a valid recipient email.', values, mode: 'direct' });
		{
			const settings = await getSettings(db);
			if (!fromAllowed(from, settings.approved_senders)) {
				return fail(400, { error: `From “${from}” isn't an approved Postmark sender (Settings → Approved senders).`, values, mode: 'direct' });
			}
		}

		const { provider: mail, creds: mailCreds } = await mailSetup(db, event.platform?.env);
		if (sendingUnconfigured(mail, mailCreds)) return fail(409, { error: FINISH_SETUP_SENDING, values, mode: 'direct' });
		const token = mailToken(event, mailCreds);
		const txStream = mail?.streams.transactional ?? mailCreds.postmark.txStream;
		const secret = env(event, 'SESSION_SECRET');
		const baseUrl = await publicBaseUrlFor(event);

		// Use the contact record (if any) for personalization + history linkage.
		const contact = await db
			.prepare('SELECT id, email, name, first_name, last_name, company FROM contacts WHERE email = ?')
			.bind(to)
			.first<{
				id: number;
				email: string;
				name: string | null;
				first_name: string | null;
				last_name: string | null;
				company: string | null;
			}>();
		const r = contact ?? { id: null, email: to, name: null, first_name: null, last_name: null, company: null };

		const { html: htmlTemplate, text: textTemplate } = renderBody(body, { preheader, unsubscribe: false, signature: await getSignature(db) });

		const campaign = await db
			.prepare(
				`INSERT INTO campaigns (subject, body_md, body_blocks, body_html, list_id, from_email, status, sent_at)
				 VALUES (?, ?, ?, ?, NULL, ?, 'sending', datetime('now'))
				 RETURNING id`
			)
			.bind(subject, bodyMd, bodyBlocksColumn(body), htmlTemplate, from)
			.first<{ id: number }>();
		const campaignId = campaign!.id;

		// 1:1 has no in-body unsubscribe footer; transactional stream.
		// #883: as Send now: once the provider was asked, a failure ends on the campaign, never on a
		// form that offers to send the email again.
		let providerCalled = false;
		let ok = false;
		let firstError: string | null = null;
		try {
			const res = await sendCampaignEmail(db, {
				token,
				provider: mail,
				secret,
				baseUrl,
				campaignId,
				recipients: [r],
				subject,
				htmlTemplate,
				textTemplate,
				from,
				stream: txStream,
				unsubscribe: false,
				replyToInbound: event.platform?.env?.POSTMARK_INBOUND_ADDRESS || undefined,
				onProviderCall: () => (providerCalled = true)
			});
			ok = res.accepted > 0;
			firstError = res.firstError;
			await twice(() =>
				db
					.prepare(`UPDATE campaigns SET status = ?, recipient_count = ?, error = ? WHERE id = ?`)
					.bind(ok ? 'sent' : 'failed', res.accepted, ok ? null : withUnconfirmed(firstError ?? 'Unknown error', res.unknown), campaignId)
					.run()
			);
			// The provider never confirmed: it may have been sent, so this is not a plain failure.
			if (res.unknown) ok = true;
		} catch (e) {
			console.error(`campaign ${campaignId}: one-to-one send failed:`, e instanceof Error ? e.message : String(e));
			if (!providerCalled) {
				if (await undoUnsentClaim(db, campaignId, false)) return fail(500, { error: NOTHING_SENT_MESSAGE, values, mode: 'direct' });
				return fail(500, { error: NOTHING_SENT_OPEN_MESSAGE, values, mode: 'direct', openCampaign: campaignId });
			}
			await finishStoppedSend(db, campaignId, e);
			throw redirect(303, `/campaign/${campaignId}`);
		}

		if (!ok) return fail(400, { error: `Postmark error: ${firstError}`, values, mode: 'direct' });
		throw redirect(303, `/campaign/${campaignId}`);
	}
};
