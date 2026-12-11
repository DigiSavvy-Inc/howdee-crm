// #802: the audit trail for what a Data API key did that changes when mail goes out: schedule
// and unschedule a campaign, cancel an automation enrollment. Table `api_audit_log` (migration
// 0143): one row per accepted action, inserted, never rewritten, no count cap. Callers put
// `auditStatement(…)` in the SAME `db.batch` as the conditional UPDATE it records, right after
// it: the INSERT carries `WHERE changes() > 0`, so a refused action (the UPDATE changed nothing)
// writes no row and an accepted one always does — both land or neither. Never holds the token:
// the key's id and label only. Admins read it on Settings → API.
import type { ApiKeyRow } from './api-keys';

export type ApiAuditAction = 'campaign.schedule' | 'campaign.unschedule' | 'enrollment.cancel';

export type ApiAuditCtx = { key: Pick<ApiKeyRow, 'id' | 'label'>; now: Date };

type Detail = { scheduled_at?: string | null; automation_id?: number; contact_id?: number | null };

export type ApiAuditEvent = {
	id: number;
	at: string;
	action: ApiAuditAction;
	key_id: number;
	key_label: string;
	campaign_id?: number;
	enrollment_id?: number;
} & Detail;

const utc = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');

/**
 * The INSERT for one action, written only when the statement just before it in the same batch
 * changed a row (`changes() > 0`). Put it straight after the UPDATE it records.
 */
export function auditStatement(
	db: D1Database,
	ctx: ApiAuditCtx,
	action: ApiAuditAction,
	target: { type: 'campaign' | 'enrollment'; id: number },
	detail: Detail
): D1PreparedStatement {
	return db
		.prepare(
			`INSERT INTO api_audit_log (created_at, key_id, key_label, action, target_type, target_id, detail)
			 SELECT ?, ?, ?, ?, ?, ?, ? WHERE changes() > 0`
		)
		.bind(utc(ctx.now), ctx.key.id, ctx.key.label, action, target.type, target.id, JSON.stringify(detail));
}

type AuditRow = { id: number; created_at: string; key_id: number; key_label: string; action: ApiAuditAction; target_type: string; target_id: number; detail: string | null };

/** "no such table: api_audit_log" (code live before migration 0143), in the error or its causes. */
export function isMissingAuditTable(err: unknown): boolean {
	const seen = new Set<unknown>();
	let current: unknown = err;
	while (current != null && !seen.has(current)) {
		seen.add(current);
		const message = typeof current === 'string' ? current : current instanceof Error ? current.message : '';
		if (/no such table:\s*(?:main\.)?api_audit_log\b/i.test(message)) return true;
		current = current instanceof Error ? current.cause : null;
	}
	return false;
}

/** The latest entries, newest first (by id). Before migration 0143 there are none: an empty
 *  list, never a 500 on Settings → API. Any other error is thrown. */
export async function recentApiActions(db: D1Database, limit = 20): Promise<ApiAuditEvent[]> {
	let results: AuditRow[];
	try {
		results = (
			await db
				.prepare('SELECT id, created_at, key_id, key_label, action, target_type, target_id, detail FROM api_audit_log ORDER BY id DESC LIMIT ?')
				.bind(limit)
				.all<AuditRow>()
		).results;
	} catch (e) {
		if (isMissingAuditTable(e)) return [];
		throw e;
	}
	return results.map((r) => {
		let detail: Detail = {};
		try {
			const parsed = r.detail ? JSON.parse(r.detail) : {};
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) detail = parsed;
		} catch {
			/* a malformed detail shows without it */
		}
		return {
			...detail,
			id: r.id,
			at: r.created_at,
			action: r.action,
			key_id: r.key_id,
			key_label: r.key_label,
			...(r.target_type === 'campaign' ? { campaign_id: r.target_id } : { enrollment_id: r.target_id })
		};
	});
}
