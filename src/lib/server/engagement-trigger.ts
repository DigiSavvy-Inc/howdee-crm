// #412: the "Opens an email" / "Clicks a link in an email" automation triggers, fired by the
// Postmark webhook right after an open / click event is stored. Kept apart from the engine
// (it only knows how to match and enroll) like site-trigger.ts and pipeline-trigger.ts.

import { enroll } from './automations';
import { liveTriggersOfType } from './automation-triggers';
import { logEvent, recordPendingTriggers } from './automation-flow';
import { classifyProxyOpen } from './engagement';
import { evaluateRules } from './condition-eval';
import { sqliteUtc } from './businessdays';
import { MATCH_STRIP, strippedLinkText } from '$lib/link-strip';
import {
	clickedLinkMatches,
	linkNeedsReview,
	parseEngagementConfig,
	type EmailRef,
	type EngagementTriggerKind,
	type ExcludeEntry
} from '$lib/engagement-trigger';

export type EngagementEvent = {
	type: 'open' | 'click';
	campaignId: number;
	contactId: number;
	recipientId: number | null;
	/** The parsed Postmark payload (OriginalLink, UserAgent, Client, FirstOpen …). */
	detail: Record<string, unknown>;
	now?: Date;
	/** #808: which click triggers act now. `immediate` = the click just arrived: triggers with
	 *  "Count only real people" off; `settled` = the click waited out the settle time and is
	 *  still a real click: triggers with it on; `all` (default) = both (settle time 0, opens). */
	phase?: 'all' | 'immediate' | 'settled';
};

export type EngagementFireSummary = {
	/** Automations whose email / link / list / exclusions matched. */
	matched: number;
	/** Passes created. */
	enrolled: number;
	/** Paused automations that recorded the contact instead. */
	pending: number;
	/** Matched but skipped: an auto-open, or already fired for this email. */
	skipped: number;
};

type CampaignRef = { id: number; automation_step_id: number | null };

export function emailMatches(ref: EmailRef | ExcludeEntry, c: CampaignRef): boolean {
	if (ref === 'any') return true;
	if ('campaign_id' in ref) return ref.campaign_id === c.id;
	if ('step_id' in ref) return c.automation_step_id !== null && ref.step_id === c.automation_step_id;
	return false;
}

/**
 * #833: the timeline line a new pass gets ("clicked <link> in “Subject”"). The link is stored
 * without this app's values (`stripAppValues`); it is shown through `displayLink` when read.
 */
export function engagementNote(kind: EngagementTriggerKind, link: string | null, campaign: { id: number; subject: string | null }): string {
	const email = `“${campaign.subject ?? `email #${campaign.id}`}”`;
	return (kind === 'email_opened' ? `opened ${email}` : `clicked ${link ? strippedLinkText(link, MATCH_STRIP) : 'a link'} in ${email}`).slice(0, 300);
}

/**
 * Enroll the contact into every ACTIVE automation of the matching kind whose config matches
 * this email (any / that campaign / that step email), link (clicks: any or the pattern), list
 * (the contact must be in it) and none of its exclusions. Then:
 * - opens with `ignore_proxy_opens` skip an Apple Mail / prefetch auto-open
 *   (`classifyProxyOpen` with the recipient's first delivery time);
 * - `once_per_email`: a contact this trigger already enrolled for this email is skipped
 *   (`trigger_engagement_fires`, per trigger since #805, stamped when a pass was created);
 * - `enroll()` applies the rest — subscribed, not archived, one active pass, re-entry policy,
 *   entry conditions;
 * - a PAUSED automation records the contact (`automation_pending_triggers`, offered on resume)
 *   and never enrolls; a draft is never looked at.
 * Each new pass gets a `trigger:<kind>` timeline event. Best-effort by design: the webhook
 * catches anything thrown here.
 */
export async function fireEngagementTriggers(db: D1Database, ev: EngagementEvent): Promise<EngagementFireSummary> {
	const summary: EngagementFireSummary = { matched: 0, enrolled: 0, pending: 0, skipped: 0 };
	const kind: EngagementTriggerKind = ev.type === 'open' ? 'email_opened' : 'email_clicked';
	// #805: one row per start trigger of this kind (an automation may have several).
	const autos = { results: (await liveTriggersOfType(db, kind)).map((t) => ({ id: t.automation_id, status: t.status, trigger_config: t.trigger_config, trigger_id: t.id })) };
	if (autos.results.length === 0) return summary;

	const campaign = await db
		.prepare('SELECT id, automation_step_id, subject FROM campaigns WHERE id = ?')
		.bind(ev.campaignId)
		.first<CampaignRef & { subject: string | null }>();
	if (!campaign) return summary;
	const link = typeof ev.detail.OriginalLink === 'string' ? ev.detail.OriginalLink : null;
	const now = ev.now ?? new Date();

	let proxy: boolean | null = null;
	const isProxy = async (): Promise<boolean> => {
		if (proxy !== null) return proxy;
		const d = ev.recipientId
			? await db
					.prepare(`SELECT MIN(recorded_at) AS at FROM events WHERE recipient_id = ? AND type = 'delivery'`)
					.bind(ev.recipientId)
					.first<{ at: string | null }>()
			: null;
		proxy = classifyProxyOpen(ev.detail, d?.at ?? null, sqliteUtc(now));
		return proxy;
	};

	const detailText = engagementNote(kind, link, campaign);

	for (const a of autos.results) {
		const cfg = parseEngagementConfig(kind, a.trigger_config);
		if (kind === 'email_clicked') {
			const phase = ev.phase ?? 'all';
			if (phase === 'immediate' && cfg.real_people) continue;
			if (phase === 'settled' && !cfg.real_people) continue;
		} else if (ev.phase === 'settled') continue;
		if (!emailMatches(cfg.email, campaign)) continue;
		// #833: a link condition that needs review: this trigger enrolls nobody until it is set again.
		if (kind === 'email_clicked' && linkNeedsReview(cfg)) continue;
		if (kind === 'email_clicked' && cfg.link !== 'any' && !clickedLinkMatches(link, cfg.link)) continue;
		const excluded = cfg.exclude.some((x) =>
			'link' in x ? kind === 'email_clicked' && clickedLinkMatches(link, x.link) : emailMatches(x, campaign)
		);
		if (excluded) continue;
		if (cfg.list_id) {
			const inList = await evaluateRules(db, ev.contactId, { match: 'all', rules: [{ field: 'list', op: 'in', value: String(cfg.list_id) }] });
			if (!inList.pass) continue;
		}
		summary.matched++;
		if (kind === 'email_opened' && cfg.ignore_proxy_opens && (await isProxy())) {
			summary.skipped++;
			continue;
		}
		if (cfg.once_per_email) {
			const fired = await db
				.prepare('SELECT 1 FROM trigger_engagement_fires WHERE trigger_id = ? AND contact_id = ? AND campaign_id = ? AND kind = ?')
				.bind(a.trigger_id, ev.contactId, campaign.id, kind)
				.first();
			if (fired) {
				summary.skipped++;
				continue;
			}
		}
		if (a.status === 'paused') {
			// #887: the email is kept, so enrolling the pending start writes its "once per email" record.
			await recordPendingTriggers(db, a.id, [ev.contactId], kind, a.trigger_id, { campaignId: campaign.id });
			summary.pending++;
			continue;
		}
		const r = await enroll(db, a.id, [ev.contactId], { now, trigger: { id: a.trigger_id, type: kind }, campaignId: campaign.id });
		if (r.created.length === 0) continue;
		summary.enrolled++;
		await db
			.prepare(
				`INSERT INTO trigger_engagement_fires (trigger_id, contact_id, campaign_id, kind, fired_at) VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT(trigger_id, contact_id, campaign_id, kind) DO UPDATE SET fired_at = excluded.fired_at`
			)
			.bind(a.trigger_id, ev.contactId, campaign.id, kind, sqliteUtc(now))
			.run();
		for (const id of r.created) {
			await logEvent(db, { id, automation_id: a.id, contact_id: ev.contactId }, null, `trigger:${kind}`, detailText);
		}
	}
	return summary;
}
