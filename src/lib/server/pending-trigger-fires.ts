// #887: starts recorded while an automation was paused (`automation_pending_triggers`) and enrolled
// when the owner turns it back on count like live starts:
//   - opens / clicks starts write the "once per email" record (`trigger_engagement_fires`) for the
//     email that fired them, so the same email does not start the contact again;
//   - "Visits a page" / "Visits the site often" starts write the cooldown record
//     (`trigger_site_fires`), so the cooldown begins when they are enrolled.
// Only for the passes the resume really created. Never enrolls or sends.

import { sqliteUtc } from './businessdays';

const SITE_KINDS = new Set(['site_visit', 'site_activity']);
const EMAIL_KINDS = new Set(['email_opened', 'email_clicked']);

/** The email each pending opens / clicks start fired on (contact id → campaign id). */
export async function pendingTriggerCampaigns(db: D1Database, automationId: number): Promise<Map<number, number>> {
	const rows = await db
		.prepare('SELECT contact_id, campaign_id FROM automation_pending_triggers WHERE automation_id = ? AND campaign_id IS NOT NULL')
		.bind(automationId)
		.all<{ contact_id: number; campaign_id: number }>();
	return new Map(rows.results.map((r) => [r.contact_id, r.campaign_id]));
}

/** The highest pass id now: passes the resume creates have a higher one. */
export async function lastEnrollmentId(db: D1Database): Promise<number> {
	const row = await db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM automation_enrollments').first<{ id: number }>();
	return row?.id ?? 0;
}

/**
 * Write the records a live start of `trigger` would have written, for the contacts of `contactIds`
 * that got a new pass in `automationId` (id above `afterId`). Returns how many were written.
 */
export async function stampPendingFires(
	db: D1Database,
	p: {
		automationId: number;
		trigger: { id: number; trigger_type: string } | null;
		contactIds: number[];
		afterId: number;
		campaigns: Map<number, number>;
		now: Date;
	}
): Promise<number> {
	const t = p.trigger;
	if (!t || !p.contactIds.length) return 0;
	const at = sqliteUtc(p.now);
	let written = 0;
	for (let i = 0; i < p.contactIds.length; i += 500) {
		const part = p.contactIds.slice(i, i + 500);
		if (SITE_KINDS.has(t.trigger_type)) {
			const r = await db
				.prepare(
					`INSERT INTO trigger_site_fires (trigger_id, contact_id, fired_at)
					 SELECT DISTINCT ?, e.contact_id, ? FROM automation_enrollments e
					 WHERE e.automation_id = ? AND e.id > ? AND e.contact_id IN (SELECT value FROM json_each(?))
					 ON CONFLICT(trigger_id, contact_id) DO UPDATE SET fired_at = excluded.fired_at`
				)
				.bind(t.id, at, p.automationId, p.afterId, JSON.stringify(part))
				.run();
			written += r.meta?.changes ?? 0;
		} else if (EMAIL_KINDS.has(t.trigger_type)) {
			const pairs = part.filter((c) => p.campaigns.has(c)).map((c) => ({ c, m: p.campaigns.get(c) }));
			if (!pairs.length) continue;
			const r = await db
				.prepare(
					`INSERT INTO trigger_engagement_fires (trigger_id, contact_id, campaign_id, kind, fired_at)
					 SELECT DISTINCT ?, e.contact_id, json_extract(j.value, '$.m'), ?, ? FROM json_each(?) j
					 JOIN automation_enrollments e ON e.contact_id = json_extract(j.value, '$.c')
					 WHERE e.automation_id = ? AND e.id > ?
					 ON CONFLICT(trigger_id, contact_id, campaign_id, kind) DO UPDATE SET fired_at = excluded.fired_at`
				)
				.bind(t.id, t.trigger_type, at, JSON.stringify(pairs), p.automationId, p.afterId)
				.run();
			written += r.meta?.changes ?? 0;
		}
	}
	return written;
}
