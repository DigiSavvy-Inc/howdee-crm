// The one place a mail event (open, click, delivery, bounce, spam, unsubscribe) becomes an
// `events` row and its side effects: scanner-click reclassification (#518), the engagement
// dirty flag, tag-on-open / -click, the engagement triggers (#412) and suppression. Used by the
// Postmark webhook (/api/webhook) and, since #701, by the CRM's own open pixel and click links
// (/t/o, /t/c), so CRM-tracked opens and clicks land in exactly the same rows.
//
// The payload is Postmark-shaped (RecordType, MessageID, Recipient, ReceivedAt, OriginalLink,
// UserAgent, Geo, …): every reader of `events.detail` (proxy-open rule, click links, client /
// country) was built on those field names.

import { clearPending } from './pending-clear';
import { addTag, autoEnroll, markOwnChange } from './automations';
import { classifyProxyOpen, clickTypeFor, getEngagementConfig, markDirty, reclassifyScannerClicks } from './engagement';
import { emailMatches, fireEngagementTriggers } from './engagement-trigger';
import { parseEngagementConfig } from '$lib/engagement-trigger';
import { compactEventDetail } from './event-detail';
import { subscriptionChanged } from './subscription-trigger';
import { webhookDedupeKey } from './webhook-dedupe';
import { getClickSettleMinutes } from './click-settle';
import { wakeActivityWaits, wakeActivityWaitsForClick } from './activity-wait';
import { sqliteUtc } from './businessdays';

export type EventRecipient = { id: number; campaign_id: number; contact_id: number | null; email: string };

/**
 * Store one event and run its processing. `type` = our event type (open, click, …). Returns
 * `{ duplicate: true }` when the same record was already stored and processed (a retry);
 * throws when processing fails — the row keeps `processed_at` NULL so a retry runs it again
 * (#570). `label` names the source in the failure log.
 */
export async function ingestMailEvent(
	db: D1Database,
	input: {
		payload: Record<string, any>;
		type: string;
		messageId: string | null;
		email: string | null;
		recipient: EventRecipient | null;
		label: string;
		/** Extra words for the failure log, e.g. `RecordType Bounce`. Never an address. */
		context?: string;
		/** #702: the provider named in the unsubscribe audit row (`via <name>`). Default Postmark. */
		via?: string;
		/** #808: the clock for the click settle time (tests). */
		now?: Date;
		/** #811: the stored `recorded_at` (the test tools' simulated events, on their clock). Left
		 *  out = the database's own clock, as for every real event. */
		recordedAt?: string;
	}
): Promise<{ duplicate: boolean; eventId?: number }> {
	const { payload, type, messageId, email, recipient } = input;
	// #518: a click on our own unsubscribe link is stored as `unsubscribe_click` — a page view,
	// never engagement.
	const storedType = type === 'click' ? clickTypeFor(payload.OriginalLink) : type;
	const dedupeKey = await webhookDedupeKey(payload);
	const inserted = await db
		.prepare(
			`INSERT OR IGNORE INTO events (campaign_id, recipient_id, contact_id, type, message_id, detail, dedupe_key, recorded_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now'))) RETURNING id`
		)
		.bind(
			recipient?.campaign_id ?? null,
			recipient?.id ?? null,
			recipient?.contact_id ?? null,
			storedType,
			messageId,
			// #412: valid JSON even for long payloads (was a 4,000-character slice).
			compactEventDetail(payload),
			dedupeKey,
			input.recordedAt ?? null
		)
		.first<{ id: number }>();
	// #542: already stored = a retry of the same record. #570: it is a no-op only when that row
	// finished processing. A row left unprocessed (processEvent failed, the request died) is
	// processed again on the retry instead of hiding behind the dedupe key.
	let eventId: number;
	if (inserted) {
		eventId = inserted.id;
	} else {
		const existing = dedupeKey
			? await db
					.prepare('SELECT id, processed_at FROM events WHERE dedupe_key = ?')
					.bind(dedupeKey)
					.first<{ id: number; processed_at: string | null }>()
			: null;
		if (!existing || existing.processed_at) return { duplicate: true };
		eventId = existing.id;
	}

	const step: StepRef = { name: 'start' };
	try {
		await processEvent(db, { payload, type, storedType, email, recipient, eventId, via: input.via, now: input.now }, step);
		step.name = 'mark processed';
		await db.prepare("UPDATE events SET processed_at = datetime('now') WHERE id = ?").bind(eventId).run();
	} catch (e) {
		// #570: never the address. The label + MessageID identify the record.
		console.error(
			`${input.label} processing failed at "${step.name}" (${input.context ? `${input.context}, ` : ''}MessageID ${messageId ?? 'none'}):`,
			(e instanceof Error ? e.message : String(e)).slice(0, 200)
		);
		// The row keeps processed_at NULL, so a retry runs the processing again.
		throw e;
	}
	return { duplicate: false, eventId };
}

/** The step processEvent is in, for the failure log (#570). */
export type StepRef = { name: string };

export async function processEvent(
	db: D1Database,
	ctx: {
		payload: Record<string, any>;
		type: string;
		storedType: string;
		email: string | null;
		recipient: EventRecipient | null;
		eventId: number;
		via?: string;
		/** #808: the clock for the settle time (tests). */
		now?: Date;
	},
	step: StepRef = { name: 'start' }
): Promise<void> {
	// #570: every step below is safe to run twice — a retry of an unprocessed event repeats them.
	const { payload, type, storedType, email, recipient } = ctx;

	// #518: security-scanner bursts. Re-check this recipient's clicks BEFORE tags / triggers run,
	// so the 2nd+ click of a burst (and any click paired with the unsubscribe link) never fires
	// them. The first click of a burst can't be known as one yet — it is a real `click` until a
	// later click reclassifies it, so its tag-on-click / trigger may already have run (gap).
	step.name = 'scanner clicks';
	let isRealClick = storedType === 'click';
	if (type === 'click' && recipient?.id) {
		try {
			const changed = await reclassifyScannerClicks(db, recipient.id, await getEngagementConfig(db));
			if (changed.includes(ctx.eventId)) isRealClick = false;
		} catch (e) {
			console.error('scanner click classification failed:', e);
		}
	}

	// Contact engagement rollup (#111/#113): flag the contact for recompute on the
	// next heartbeat tick. Best-effort — never let a logging-adjacent failure here
	// fail the webhook itself.
	step.name = 'engagement dirty';
	if (recipient?.contact_id) {
		try {
			await markDirty(db, [recipient.contact_id]);
		} catch (e) {
			console.error('engagement markDirty failed:', e);
		}
	}

	// Engagement auto-tagging (#42/#12) and the engagement triggers (#412). #808: "Count only
	// real people": an auto-open never tags a step that has it on, and a click waits out the
	// settle time (pending_click_events, drained by the heartbeat) before the parts with it on act.
	if ((type === 'open' || (type === 'click' && isRealClick)) && recipient?.contact_id && recipient?.campaign_id) {
		const settle = type === 'click' ? await getClickSettleMinutes(db) : 0;
		const phase = type === 'click' && settle > 0 ? 'immediate' : 'all';
		step.name = 'engagement tag';
		await engagementTag(db, type, { id: recipient.id, contact_id: recipient.contact_id, campaign_id: recipient.campaign_id }, payload, phase, ctx.now);

		// #412: the "Opens an email" / "Clicks a link in an email" triggers. Best-effort: a
		// trigger failure never fails the webhook (Postmark would retry the whole event).
		step.name = 'engagement triggers';
		try {
			await fireEngagementTriggers(db, {
				type,
				campaignId: recipient.campaign_id,
				contactId: recipient.contact_id,
				recipientId: recipient.id,
				detail: payload,
				now: ctx.now,
				phase
			});
		} catch (e) {
			console.error('engagement triggers failed:', e);
		}
		// Queued only when something reads it later: a live click trigger or this email's tag on
		// click with "Count only real people" on. Idempotent: a retry finds its row already there.
		if (phase === 'immediate' && (await clickNeedsSettle(db, recipient.campaign_id))) {
			step.name = 'click settle';
			const now = ctx.now ?? new Date();
			await db
				.prepare('INSERT OR IGNORE INTO pending_click_events (event_id, due_at, queued_at) VALUES (?, ?, ?)')
				.bind(ctx.eventId, sqliteUtc(new Date(now.getTime() + settle * 60_000)), sqliteUtc(now))
				.run();
		}
	}

	// #809: wake this contact's passes waiting "until they do anything" for an open / click. The
	// engine still judges it (an auto-open parks the pass again); a click is due once it settled.
	if ((type === 'open' || (type === 'click' && isRealClick)) && recipient?.contact_id) {
		step.name = 'activity wait wake';
		try {
			if (type === 'open') await wakeActivityWaits(db, recipient.contact_id, 'opened', ctx.now ?? new Date());
			else await wakeActivityWaitsForClick(db, recipient.contact_id, ctx.now ?? new Date());
		} catch (e) {
			console.error('activity wait wake failed:', e);
		}
	}

	// Suppress the contact on hard unsubscribe / spam / hard bounce.
	const suppress =
		type === 'spam' ||
		(type === 'unsubscribe' && payload.SuppressSending !== false) ||
		(type === 'bounce' && (payload.Type === 'HardBounce' || payload.Inactive === true));

	// #542: only for an address we actually sent this message to — a payload naming any other
	// address (or no / an unknown MessageID) is stored as an event and changes nobody.
	const matchesSend = !!email && !!recipient && recipient.email.trim().toLowerCase() === email.trim().toLowerCase();
	if (suppress && email && !matchesSend) {
		console.warn('webhook: suppression ignored, MessageID does not match a send to that address');
	}

	if (suppress && email && matchesSend) {
		// Unsubscribe the contact and record why (Postmark-originated, reason from its payload).
		// #285: a hard bounce gets its audit row too (reason `HardBounce`). #570: one row per
		// email, campaign and reason — a retry (or a second record for the same send) never adds
		// another — and both writes go in one batch, so a failure leaves neither behind.
		step.name = 'unsubscribe contact';
		const reason =
			type === 'spam'
				? 'Marked as spam'
				: type === 'bounce'
					? 'HardBounce'
					: String(payload.SuppressionReason ?? 'Unsubscribed via email client');
		const address = email.trim().toLowerCase();
		const campaignId = recipient?.campaign_id ?? null;
		const detail = `via ${ctx.via || 'Postmark'}`;
		const [flipped, inserted] = await db.batch<{ id: number }>([
			// #884: the contact the email was sent to (its address may have changed since), and anyone
			// who has the address now.
			db
				.prepare('UPDATE contacts SET subscribed = 0 WHERE subscribed = 1 AND (email = ? OR id = ?) RETURNING id')
				.bind(address, recipient?.contact_id ?? -1),
			db
				.prepare(
					`INSERT INTO unsubscribes (contact_id, campaign_id, email, reason, detail)
					 SELECT ?, ?, ?, ?, ?
					 WHERE NOT EXISTS (
					   SELECT 1 FROM unsubscribes
					   WHERE email = ? AND campaign_id IS ? AND reason = ? AND detail = ?
					     AND resubscribed_at IS NULL
					 )
					 RETURNING id`
				)
				.bind(recipient?.contact_id ?? null, campaignId, address, reason, detail, address, campaignId, reason, detail)
		]);
		const added = inserted.results.length > 0;
		// #884: everyone this is about: the contact the email was sent to and whoever has the
		// address now (two contacts when the address moved to another one since).
		const holder = await db.prepare('SELECT id FROM contacts WHERE email = ?').bind(address).first<{ id: number }>();
		const affected = [...new Set([...flipped.results.map((r) => r.id), recipient?.contact_id, holder?.id].filter((x): x is number => !!x))];
		// A pending confirmation ends with the unsubscribe.
		await clearPending(db, affected);

		// #444: "Subscription changes" trigger — `unsubscribed` (source postmark) when it flipped
		// `subscribed`, bounced / complained for a hard bounce / spam complaint. #570: those two
		// fire only with a new audit row, so a reprocessed retry never fires them twice.
		// Best-effort inside subscriptionChanged.
		step.name = 'subscription triggers';
		if (affected.length) {
			if (flipped.results.length) await subscriptionChanged(db, flipped.results.map((r) => r.id), 'unsubscribed', { source: 'postmark' });
			if (added && type === 'bounce') await subscriptionChanged(db, affected, 'bounced', { source: 'postmark' });
			if (added && type === 'spam') await subscriptionChanged(db, affected, 'complained', { source: 'postmark' });
		}
	}
}

/**
 * #808: an email's tag on open / tag on click for one real open or click. Step-level tags win;
 * campaign-level (#12, broadcasts) fill in otherwise. With the step's "Count only real people"
 * (`tag_real_people`) on, an auto-open (Apple Mail / prefetch) tags nobody and a click tags only
 * once it settled. `phase`: `immediate` = a click that just arrived (only a step with the option
 * off tags now), `settled` = after the settle time (only a step with it on), `all` = both.
 * Idempotent: addTag is INSERT OR IGNORE and enroll() dedupes.
 */
async function engagementTag(
	db: D1Database,
	type: string,
	recipient: { id: number; campaign_id: number; contact_id: number },
	payload: Record<string, any>,
	phase: 'all' | 'immediate' | 'settled',
	now: Date = new Date()
): Promise<void> {
	const stepTags = await db
		.prepare(
			`SELECT COALESCE(s.tag_on_open, c.tag_on_open) AS tag_on_open,
			        COALESCE(s.tag_on_click, c.tag_on_click) AS tag_on_click, c.automation_id,
			        COALESCE(s.tag_real_people, 0) AS real_people,
			        (SELECT a.reentry FROM automations a WHERE a.id = c.automation_id) AS reentry
			 FROM campaigns c
			 LEFT JOIN automation_steps s ON s.id = c.automation_step_id
			 WHERE c.id = ?`
		)
		.bind(recipient.campaign_id)
		.first<{ tag_on_open: string | null; tag_on_click: string | null; automation_id: number | null; real_people: number; reentry: string | null }>();
	const tagName = type === 'open' ? stepTags?.tag_on_open : stepTags?.tag_on_click;
	if (!tagName || !tagName.trim()) return;
	const realPeople = stepTags?.real_people === 1;
	if (type === 'click') {
		if (phase === 'immediate' && realPeople) return;
		if (phase === 'settled' && !realPeople) return;
	} else if (realPeople) {
		const d = await db
			.prepare(`SELECT MIN(recorded_at) AS at FROM events WHERE recipient_id = ? AND type = 'delivery'`)
			.bind(recipient.id)
			.first<{ at: string | null }>();
		// The open's own time (Postmark's ReceivedAt, else now), so the "first open within a minute of
		// delivery" prefetch rule runs too, not just the Apple Mail one.
		const openedAt = typeof payload?.ReceivedAt === 'string' && payload.ReceivedAt ? payload.ReceivedAt : sqliteUtc(now);
		if (classifyProxyOpen(payload, d?.at ?? null, openedAt)) return;
	}
	// #806: `added` = the contact did not have the tag yet (a repeat open re-adds nothing), and
	// an automation's own email carries that automation: its own start is not fired by it
	// (directly, or through a rule-based segment that reads the tag).
	const added = await addTag(db, tagName.trim(), recipient.contact_id);
	const actor = stepTags?.automation_id ?? null;
	// The marker only matters to a restart automation (the others never skip own starts).
	if (actor && added && stepTags?.reentry === 'restart') await markOwnChange(db, actor, recipient.contact_id);
	try {
		// #884: the tag whatever its capitals (addTag matches it the same way).
		const tag = await db.prepare("SELECT id FROM lists WHERE name = ? COLLATE NOCASE AND kind = 'tag'").bind(tagName.trim()).first<{ id: number }>();
		if (tag) await autoEnroll(db, tag.id, [recipient.contact_id], { added: added ? [recipient.contact_id] : [], actorAutomationId: actor });
	} catch (e) {
		console.error('engagement auto-enroll failed:', e);
	}
}

/** #808: will anything act on this click after the settle time? A live (active or paused)
 *  click trigger with "Count only real people" on whose email filter takes THIS email (any
 *  email, this campaign, or this step), or this email's tag on click (the step's, else the
 *  campaign's) with its step's "Count only real people" on. */
async function clickNeedsSettle(db: D1Database, campaignId: number): Promise<boolean> {
	const c = await db
		.prepare(
			`SELECT c.id, c.automation_step_id, COALESCE(s.tag_real_people, 0) AS real_people,
			        TRIM(COALESCE(s.tag_on_click, c.tag_on_click, '')) AS tag_on_click
			 FROM campaigns c LEFT JOIN automation_steps s ON s.id = c.automation_step_id WHERE c.id = ?`
		)
		.bind(campaignId)
		.first<{ id: number; automation_step_id: number | null; real_people: number; tag_on_click: string }>();
	if (!c) return false;
	if (c.real_people === 1 && c.tag_on_click !== '') return true;
	const live = await db
		.prepare(
			`SELECT t.trigger_config FROM automation_triggers t JOIN automations a ON a.id = t.automation_id
			 WHERE a.status IN ('active', 'paused') AND t.trigger_type = 'email_clicked'
			   AND json_valid(t.trigger_config) AND json_extract(t.trigger_config, '$.real_people') = 1`
		)
		.all<{ trigger_config: string }>();
	return live.results.some((t) => emailMatches(parseEngagementConfig('email_clicked', t.trigger_config).email, { id: c.id, automation_step_id: c.automation_step_id }));
}

export type SettledClicksSummary = { taken: number; acted: number; scanner: number; failed: number; expired: number };

/** At most this many settled clicks per heartbeat, so the stages after it always run. */
export const SETTLED_CLICKS_PER_TICK = 100;
/** How long a drain holds the clicks it took; a drain that failed lets them go after this. */
export const SETTLE_CLAIM_MINUTES = 5;

/**
 * #808: the heartbeat's half of the click settle time. Claims due rows of `pending_click_events`
 * (`claimed_until`, a conditional UPDATE, so two heartbeats never take the same click; at most
 * `limit`, set-based reads), and for each click still judged real (a `click`, not re-judged a
 * security scanner's, #518) runs the parts with "Count only real people" on: tag on click and
 * the click triggers. Then deletes the row. A click whose work failed keeps its row and is taken
 * again once the claim runs out (both parts are idempotent: the tag is added once, a pass is
 * started once). Rows queued more than a day ago are deleted.
 */
export async function processSettledClicks(db: D1Database, now: Date = new Date(), limit = SETTLED_CLICKS_PER_TICK): Promise<SettledClicksSummary> {
	const summary: SettledClicksSummary = { taken: 0, acted: 0, scanner: 0, failed: 0, expired: 0 };
	const nowText = sqliteUtc(now);
	const old = await db.prepare('DELETE FROM pending_click_events WHERE queued_at < ?').bind(sqliteUtc(new Date(now.getTime() - 86_400_000))).run();
	summary.expired = old.meta.changes ?? 0;
	if (summary.expired) console.warn(`click settle: ${summary.expired} waiting click(s) were over a day old and were dropped without acting`);
	const claimed = await db
		.prepare(
			`UPDATE pending_click_events SET claimed_until = ?1
			 WHERE event_id IN (SELECT event_id FROM pending_click_events
			                    WHERE due_at <= ?2 AND (claimed_until IS NULL OR claimed_until <= ?2)
			                    ORDER BY due_at, event_id LIMIT ?3)
			   AND (claimed_until IS NULL OR claimed_until <= ?2)
			 RETURNING event_id`
		)
		.bind(sqliteUtc(new Date(now.getTime() + SETTLE_CLAIM_MINUTES * 60_000)), nowText, limit)
		.all<{ event_id: number }>();
	const ids = claimed.results.map((r) => r.event_id);
	summary.taken = ids.length;
	if (!ids.length) return summary;
	const events = await db
		.prepare('SELECT id, type, campaign_id, recipient_id, contact_id, detail FROM events WHERE id IN (SELECT value FROM json_each(?))')
		.bind(JSON.stringify(ids))
		.all<{ id: number; type: string; campaign_id: number | null; recipient_id: number | null; contact_id: number | null; detail: string | null }>();
	const byId = new Map(events.results.map((e) => [e.id, e]));
	const done: number[] = [];
	for (const id of ids) {
		const ev = byId.get(id);
		if (!ev || ev.type !== 'click' || !ev.campaign_id || !ev.contact_id || !ev.recipient_id) {
			if (ev && ev.type !== 'click') summary.scanner++;
			done.push(id);
			continue;
		}
		let payload: Record<string, any> = {};
		try {
			const v = JSON.parse(ev.detail ?? '{}');
			if (v && typeof v === 'object') payload = v;
		} catch {
			payload = {};
		}
		try {
			await engagementTag(db, 'click', { id: ev.recipient_id, campaign_id: ev.campaign_id, contact_id: ev.contact_id }, payload, 'settled', now);
			await fireEngagementTriggers(db, {
				type: 'click',
				campaignId: ev.campaign_id,
				contactId: ev.contact_id,
				recipientId: ev.recipient_id,
				detail: payload,
				now,
				phase: 'settled'
			});
			summary.acted++;
			done.push(id);
		} catch (e) {
			summary.failed++;
			console.error('settled click failed:', e instanceof Error ? e.message : e);
		}
	}
	if (done.length) await db.prepare('DELETE FROM pending_click_events WHERE event_id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(done)).run();
	return summary;
}
