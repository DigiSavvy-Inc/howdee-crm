// #883: the state of a resend to non-openers. "Resend now" on the campaign page claims it before
// anything is sent, the way the tick claims a scheduled one (claimScheduledResend): resend_status →
// 'sending' with resend_claimed_at, in one conditional UPDATE, so a double click, a second tab or
// the tick can't send it twice. A pending scheduled resend is used up by it. While a resend is
// 'sending' none is started (nor scheduled). One that stopped part-way stays 'sending': it is
// listed on the Dashboard, never retried, and an admin marks it as finished.
// Imports send.ts and resend.ts for their error classes only; nothing here sends.
import { SendRecordError } from './send';
import { ResendBookkeepingError } from './resend';
import { resendRowsSql, resendStaleSql } from './resend-read';
import { twice } from './send-outcome';

export const RESEND_RUNNING_MESSAGE =
	'A resend to non-openers is already running for this campaign, or it stopped part-way. It is not started again. See the Dashboard if it stopped.';
export const RESEND_CHANGED_MESSAGE = 'The resend for this campaign changed meanwhile. Reload the page and try again.';
export const RESEND_NOT_SENT_MESSAGE = 'The resend was not sent: something failed before any email was handed over. Try again.';
export const RESEND_NOT_STOPPED_MESSAGE = 'There is no stopped resend to mark as finished. A resend can be marked 30 minutes after it started.';

export type ResendClaim = { ok: true; before: string | null } | { ok: false; reason: 'running' | 'changed' | 'not_pending' };

/**
 * Claim the resend of sent campaign `id`. `resentAt` is the campaign's resent_at as the page
 * showed it (null = never resent): when a resend went out since, the page is out of date and the
 * claim is refused. `pendingOnly` (Edit → Now on a scheduled resend) claims only a pending one.
 * Returns the resend_status it replaced (a finished resend puts it back, or 'sent' for a pending one).
 */
export async function claimManualResend(
	db: D1Database,
	id: number,
	opts: { resentAt: string | null; pendingOnly?: boolean }
): Promise<ResendClaim> {
	const cur = await db
		.prepare(`SELECT resend_status, resent_at FROM campaigns WHERE id = ? AND status = 'sent'`)
		.bind(id)
		.first<{ resend_status: string | null; resent_at: string | null }>();
	if (!cur) return { ok: false, reason: 'changed' };
	if (opts.pendingOnly && cur.resend_status !== 'pending') return { ok: false, reason: 'not_pending' };
	if (cur.resend_status === 'sending') return { ok: false, reason: 'running' };
	const res = await db
		.prepare(
			`UPDATE campaigns SET resend_status = 'sending', resend_claimed_at = datetime('now')
			 WHERE id = ? AND status = 'sent' AND resend_status IS ? AND resent_at IS ?`
		)
		.bind(id, cur.resend_status, opts.resentAt)
		.run();
	if (!res.meta?.changes) {
		const now = await db.prepare('SELECT resend_status FROM campaigns WHERE id = ?').bind(id).first<{ resend_status: string | null }>();
		if (now?.resend_status === 'sending') return { ok: false, reason: 'running' };
		return { ok: false, reason: opts.pendingOnly && now?.resend_status !== 'pending' ? 'not_pending' : 'changed' };
	}
	return { ok: true, before: cur.resend_status };
}

/** What a finished resend leaves in resend_status: a pending one is used up, else as it was. */
export const resendEndStatus = (before: string | null) => (before === 'pending' ? 'sent' : before);

/**
 * A claimed resend threw. `providerCalled` = the provider was asked at least once.
 *  - not called: nothing went out; resend_status goes back to `before` ('waiting').
 *  - the send itself finished and only the campaign's row could not be updated, or the provider
 *    refused every email: finished like any other resend ('finished').
 *  - else some of it may have gone out without a record: it stays 'sending' ('stopped'), with a
 *    plain error line, returned as `message`.
 */
export async function settleThrownResend(
	db: D1Database,
	id: number,
	s: { before: string | null; providerCalled: boolean },
	e: unknown
): Promise<{ state: 'waiting' | 'finished' } | { state: 'stopped'; message: string }> {
	if (!s.providerCalled) {
		await twice(() =>
			db.prepare(`UPDATE campaigns SET resend_status = ?, resend_claimed_at = NULL WHERE id = ? AND resend_status = 'sending'`).bind(s.before, id).run()
		);
		return { state: 'waiting' };
	}
	const accepted = e instanceof ResendBookkeepingError ? e.result.accepted : e instanceof SendRecordError && !e.mayHaveSent ? 0 : null;
	if (accepted !== null) {
		await twice(() =>
			db
				.prepare(
					`UPDATE campaigns SET resend_status = ?, resent_at = datetime('now'), resend_recipients = ?, error = COALESCE(error, ?),
					        recipient_count = MAX(recipient_count, (SELECT COUNT(*) FROM recipients r WHERE r.campaign_id = campaigns.id AND r.status = 'accepted'))
					 WHERE id = ? AND resend_status = 'sending'`
				)
				.bind(resendEndStatus(s.before), accepted, e instanceof ResendBookkeepingError ? e.errorLine : (e as Error).message, id)
				.run()
		);
		return { state: 'finished' };
	}
	const n = (await db.prepare(`SELECT ${resendRowsSql('campaigns')} AS n FROM campaigns WHERE id = ?`).bind(id).first<{ n: number }>())?.n ?? 0;
	const message = stoppedResendMessage(n, e);
	await db
		.prepare(`UPDATE campaigns SET error = CASE WHEN error IS NULL THEN ?1 ELSE substr(error || ' ' || ?1, 1, 1000) END WHERE id = ?2`)
		.bind(message, id)
		.run();
	return { state: 'stopped', message };
}

/** The campaign error line for a resend that stopped part-way; `recorded` = its own rows. */
export function stoppedResendMessage(recorded: number, e: unknown): string {
	const head = `A resend to non-openers stopped part-way (${recorded} resend email${recorded === 1 ? '' : 's'} recorded as sent). It will not be retried by itself, and some people may have received it.`;
	return `${head} ${e instanceof SendRecordError ? e.message : `Error: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`}`.slice(0, 700);
}

/**
 * "Mark as finished" (admins): close a resend left 'sending' for over 30 minutes, or from before
 * its start time was kept. Sends nothing. It records what this resend is known to have sent, and
 * its time as resent_at, so a page opened before this can't start another one.
 */
export async function markResendFinished(db: D1Database, id: number): Promise<boolean> {
	const res = await db
		.prepare(
			`UPDATE campaigns SET resend_status = 'sent', resent_at = COALESCE(resend_claimed_at, datetime('now')), resend_recipients = ${resendRowsSql('campaigns')},
			        recipient_count = MAX(recipient_count, (SELECT COUNT(*) FROM recipients r WHERE r.campaign_id = campaigns.id AND r.status = 'accepted'))
			 WHERE id = ? AND status = 'sent' AND ${resendStaleSql('campaigns')}`
		)
		.bind(id)
		.run();
	return (res.meta?.changes ?? 0) > 0;
}
