// #802: POST /api/v1/campaigns/:id/schedule (unschedule lives in campaign-drafts.ts). It goes
// through the same helper as Compose's Schedule button (campaign-schedule.ts: validation, the
// pre-send checks and "is sending set up") and never sends: there is no send-now here and no
// "Send anyway". The extra rules for an agent: a strict time (15 minutes to 90 days ahead, as
// stored), a list under a deliverability hold is refused, and the draft must be unchanged between
// the read and the write (a PATCH in between → 409, a delete → 404).
import { auditStatement, type ApiAuditCtx } from './api-audit';
import { applyWeekdayOnly } from './businessdays';
import { existingGroups } from './campaign-audience';
import { AUDIENCE_DEAD_MESSAGE } from './rule-health';
import { prepareBroadcast, storeScheduled } from './campaign-schedule';
import { sendingStatus } from './mail/configured';
import { presendInputForCampaign } from './presend-checks';
import { getTimezone } from './settings';
import { visibleCampaignSql } from './system-mail';

export const MIN_LEAD_MINUTES = 15;
export const MAX_AHEAD_DAYS = 90;
const HOUR = 60 * 60 * 1000;
const MAX_AHEAD_MS = MAX_AHEAD_DAYS * 24 * HOUR;
// Upper-case T and Z only; an offset is ±HH:MM.
const ISO_WITH_ZONE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?(?:(Z)|([+-])(\d{2}):(\d{2}))$/;
const RESEND_DELAYS = ['24h', '3d', 'custom'];

export const DRAFT_CHANGED = 'The draft changed while it was being checked. Run the schedule again.';
export const CREDENTIALS_UNREADABLE = "The saved sending credentials can't be read. An admin needs to save them again in Settings → Sending.";
export const HOLD_NOTICE =
	'Scheduled, but this campaign is under a deliverability hold, so it will not go out until an admin releases the hold in Deliverability.';

const utc = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');
const fromUtc = (s: string) => new Date(`${s.replace(' ', 'T')}Z`);

/** The ISO string as an instant, or null when it isn't one (rolled-over dates and hours too). */
function parseStrictIso(v: string): Date | null {
	const m = ISO_WITH_ZONE.exec(v);
	if (!m) return null;
	const [y, mo, d, h, mi, s] = [1, 2, 3, 4, 5, 6].map((i) => Number(m[i] ?? 0));
	const ms = m[7] ? Math.floor(Number(`0${m[7]}`) * 1000) : 0;
	const local = new Date(Date.UTC(y, mo - 1, d, h, mi, s, ms));
	// `new Date` rolls 2030-02-30 over to March and T24:00 to the next day: the parts must survive.
	if (
		local.getUTCFullYear() !== y ||
		local.getUTCMonth() !== mo - 1 ||
		local.getUTCDate() !== d ||
		local.getUTCHours() !== h ||
		local.getUTCMinutes() !== mi ||
		local.getUTCSeconds() !== s
	) {
		return null;
	}
	if (m[8]) return local;
	const oh = Number(m[10]);
	const om = Number(m[11]);
	if (oh > 23 || om > 59) return null;
	const offsetMs = (oh * 60 + om) * 60_000 * (m[9] === '-' ? -1 : 1);
	return new Date(local.getTime() - offsetMs);
}

/**
 * `{ "scheduled_at": "<ISO 8601 with Z or ±HH:MM>" }`. The time is cut to whole seconds (as it is
 * stored), then must be at least 15 minutes after `now` and at most 90 days. ("Weekdays only" may
 * move it later: scheduleDraft checks the 90 days again on the moved time.)
 */
export function parseScheduleBody(raw: unknown, now: Date): { at: Date } | { error: string } {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'Body must be a JSON object: { "scheduled_at": "<ISO 8601>" }.' };
	const r = raw as Record<string, unknown>;
	for (const k of Object.keys(r)) if (k !== 'scheduled_at') return { error: `Unknown field "${k}". Only scheduled_at is accepted.` };
	const v = r.scheduled_at;
	if (typeof v !== 'string' || !ISO_WITH_ZONE.test(v.trim())) {
		return { error: 'scheduled_at must be an ISO 8601 date-time with an upper-case T and Z or an offset like +01:00, e.g. 2030-05-01T09:00:00Z.' };
	}
	const parsed = parseStrictIso(v.trim());
	if (!parsed) return { error: 'scheduled_at is not a real date and time (check the day of the month and the hour).' };
	const at = new Date(Math.floor(parsed.getTime() / 1000) * 1000); // stored to the second
	if (at.getTime() <= now.getTime()) return { error: 'scheduled_at is in the past.' };
	if (at.getTime() < now.getTime() + MIN_LEAD_MINUTES * 60_000) return { error: `scheduled_at must be at least ${MIN_LEAD_MINUTES} minutes from now.` };
	if (at.getTime() > now.getTime() + MAX_AHEAD_MS) return { error: `scheduled_at must be at most ${MAX_AHEAD_DAYS} days from now.` };
	return { at };
}

export type ScheduleResult =
	| { ok: true; hold: { reason: string; message: string } | null }
	| { ok: false; status: 400 | 404 | 409; error: string; problems?: string[] };

type DraftRow = {
	status: string;
	from_email: string;
	tag_on_open: string | null;
	tag_on_click: string | null;
	weekday_only: number;
	best_time: number;
	resend_delay: string | null;
	resend_at: string | null;
	resend_subject: string | null;
	archive_after_send: number;
	held_at: string | null;
	held_reason: string | null;
	snapshot: string;
};

/**
 * Everything about the draft this helper reads, as one string: the content columns, the choices
 * it carries over and its audience rows. The final UPDATE requires it unchanged, so a PATCH that
 * lands while the checks run is never overwritten with the older copy. `t` is the table or alias.
 */
const snapshotSql = (t: string) =>
	`json_array(${t}.subject, ${t}.body_md, ${t}.body_blocks, ${t}.preheader, ${t}.list_id, ${t}.from_email, ${t}.template_id,
	            ${t}.topic_list_id, ${t}.tag_on_open, ${t}.tag_on_click, ${t}.weekday_only, ${t}.best_time, ${t}.resend_delay,
	            ${t}.resend_at, ${t}.resend_subject, ${t}.archive_after_send, ${t}.scheduled_at, ${t}.held_at,
	            (SELECT json_group_array(a.mode || ':' || a.list_id)
	             FROM (SELECT mode, list_id FROM campaign_audiences WHERE campaign_id = ${t}.id ORDER BY mode, list_id) a))`;

/** Included groups that have a scheduled send held by a deliverability alert (#305). */
async function heldGroups(db: D1Database, include: number[]): Promise<string[]> {
	if (!include.length) return [];
	const rows = await db
		.prepare(
			`SELECT l.name FROM lists l
			 WHERE l.id IN (SELECT value FROM json_each(?1))
			   AND EXISTS (SELECT 1 FROM campaigns c
			       WHERE c.status = 'scheduled' AND c.held_at IS NOT NULL AND COALESCE(c.held_reason, 'deliverability') = 'deliverability'
			         AND (c.list_id = l.id OR EXISTS (SELECT 1 FROM campaign_audiences ca
			              WHERE ca.campaign_id = c.id AND ca.list_id = l.id AND ca.mode = 'include')))
			 ORDER BY l.name`
		)
		.bind(JSON.stringify(include))
		.all<{ name: string }>();
	return rows.results.map((r) => r.name);
}

const refuse = (problems: string[]): ScheduleResult => ({
	ok: false,
	status: 409,
	error: problems.length === 1 ? problems[0] : `This campaign can't be scheduled: ${problems.length} problems.`,
	problems
});

/** Schedule the draft `id` for `at` (already checked by parseScheduleBody against `ctx.now`). */
export async function scheduleDraft(
	db: D1Database,
	id: number,
	at: Date,
	ctx: ApiAuditCtx & { env: unknown; media?: R2Bucket }
): Promise<ScheduleResult> {
	const d = await db
		.prepare(
			`SELECT status, from_email, tag_on_open, tag_on_click, weekday_only, best_time, resend_delay, resend_at, resend_subject,
			        archive_after_send, held_at, held_reason, ${snapshotSql('c')} AS snapshot
			 FROM campaigns c WHERE id = ? AND automation_id IS NULL AND automation_step_id IS NULL AND ${visibleCampaignSql('c')}`
		)
		.bind(id)
		.first<DraftRow>();
	const input = d ? await presendInputForCampaign(db, id) : null;
	if (!d || !input) return { ok: false, status: 404, error: 'No campaign with that id.' };
	if (d.status !== 'draft') return { ok: false, status: 409, error: `Only a draft can be scheduled (this one is ${d.status}).` };

	const problems: string[] = [];
	const { audience, missing } = await existingGroups(db, input.audience ?? { include: [], exclude: [] });
	// #836: a group of the audience that no longer exists is never dropped (an exclusion dropped
	// would widen the send); prepareBroadcast refuses a broken segment the same way.
	if (missing.length) problems.push(AUDIENCE_DEAD_MESSAGE);
	const held = await heldGroups(db, audience.include);
	if (held.length) problems.push(`Deliverability hold on ${held.map((n) => `“${n}”`).join(', ')}: an admin releases it in Deliverability first.`);

	// #119: "Weekdays only" moves a Sat/Sun time to Monday, as Compose does; the stored time is
	// the real send time, so the 90 day limit applies to it (a shift only moves a time later, so
	// the 15 minute rule checked on the requested time still holds).
	const weekdayOnly = !!d.weekday_only;
	const tz = weekdayOnly ? await getTimezone(db) : null;
	const shift = (t: Date) => (tz ? applyWeekdayOnly(t, tz) : t);
	const scheduledAt = utc(shift(at));
	if (fromUtc(scheduledAt).getTime() > ctx.now.getTime() + MAX_AHEAD_MS) {
		return { ok: false, status: 400, error: `"Weekdays only" moves this send to ${scheduledAt} UTC, more than ${MAX_AHEAD_DAYS} days from now.` };
	}
	// Auto-resend (#82), as Compose computes it from the stored choice; an unknown stored choice
	// is refused as Compose refuses it, never written back.
	let resendAt: string | null = null;
	const resendDelay = d.resend_delay || null;
	if (resendDelay && !RESEND_DELAYS.includes(resendDelay)) problems.push('Invalid auto-resend option.');
	else if (resendDelay === '24h' || resendDelay === '3d') {
		resendAt = utc(shift(new Date(fromUtc(scheduledAt).getTime() + (resendDelay === '24h' ? 24 : 72) * HOUR)));
	} else if (resendDelay === 'custom') {
		if (!d.resend_at) problems.push('Choose an auto-resend time.');
		else if (fromUtc(d.resend_at).getTime() < fromUtc(scheduledAt).getTime() + HOUR) {
			problems.push('Auto-resend time must be at least 1 hour after the scheduled send.');
		} else resendAt = utc(shift(fromUtc(d.resend_at)));
	}
	if (problems.length) return refuse(problems);

	const content = {
		subject: input.subject,
		from: d.from_email,
		body: input.body,
		preheader: input.preheader,
		audience,
		topic: input.topicId ?? null,
		templateId: input.templateId ?? 0,
		bestTime: !!d.best_time,
		scheduledAt
	};
	// The same validation, pre-send checks and "is sending set up" as Compose; no "Send anyway".
	const prepared = await prepareBroadcast(db, content, { env: ctx.env, media: ctx.media });
	if (!prepared.ok) {
		const blocking = prepared.checks?.checks.filter((c) => c.level === 'block').map((c) => (c.detail ? `${c.title}: ${c.detail}` : c.title));
		return { ok: false, status: 409, error: prepared.error, problems: blocking?.length ? blocking : [prepared.error] };
	}
	// A saved secret that can't be decrypted: Compose fails before storing (mailToken); the API
	// refuses too, so it never stores a scheduled row that can only fail when it fires.
	if ((await sendingStatus(db, ctx.env)) === 'unreadable') return refuse([CREDENTIALS_UNREADABLE]);
	// The promotion is guarded on the snapshot read above, and the audit row is written in the
	// same batch only when the promotion changed the row.
	const stored = await storeScheduled(
		db,
		id,
		content,
		prepared,
		{
			tagOnOpen: d.tag_on_open,
			tagOnClick: d.tag_on_click,
			resendAt,
			resendSubject: d.resend_subject,
			resendDelay,
			weekdayOnly,
			// #481: the stored flag is always an admin's choice (Compose's Save draft stores it from
			// an admin only), so the API honours it.
			archiveAfterSend: !!d.archive_after_send
		},
		{
			where: `${snapshotSql('campaigns')} = ?`,
			binds: [d.snapshot],
			also: [auditStatement(db, ctx, 'campaign.schedule', { type: 'campaign', id }, { scheduled_at: scheduledAt })]
		}
	);
	if (!stored) {
		const now = await db.prepare('SELECT status FROM campaigns WHERE id = ?').bind(id).first<{ status: string }>();
		if (!now) return { ok: false, status: 404, error: 'No campaign with that id.' };
		if (now.status !== 'draft') return { ok: false, status: 409, error: 'This draft was already sent or scheduled.' };
		return { ok: false, status: 409, error: DRAFT_CHANGED };
	}
	// A draft still carrying a hold (taken back from a held send) is scheduled but never claimed
	// by the scheduler until the hold is released: say so.
	return { ok: true, hold: d.held_at ? { reason: d.held_reason ?? 'deliverability', message: HOLD_NOTICE } : null };
}
