// #887: an automation email step is never sent twice when its outcome is unknown.
//
// Right before the provider call the engine claims this visit of the step in
// `automation_step_runs` (kind `email`, the table the notify / webhook steps use, #810): one row
// per (pass, step, visit), inserted only while the pass is still active and at the step.
//   done = 0  claimed, the call is in flight (or the Worker died: the outcome is unknown)
//             (written by `claimedProvider` at the call itself, so an error before it leaves no claim)
//   done = 1  the provider took it and its recipient row is saved
//   done = 2  the outcome is unknown and the pass was stopped (Retry deletes the row)
// A clear refusal (the provider answered: not sent) deletes the claim, so the usual retries go on.
// Nothing here sends.

import { NO_RESULT_ERROR } from './mail/allowlist';
import { RESEND_MAYBE_SENT_ERROR, RESEND_NO_ID_ERROR, RESEND_STILL_PROCESSING_ERROR, RESEND_UNMATCHED_ERROR } from './mail/resend';
import { neverLeftWorker, toMailResult, type MailProvider, type MailResult } from './mail/provider';

export { EMAIL_MAYBE_SENT, EMAIL_SEND_UNFINISHED } from './email-outcome';

/** Provider answers that mean the email may have gone out (never proven "not sent"). */
const MAYBE_SENT_TEXTS = new Set<string>([
	RESEND_MAYBE_SENT_ERROR,
	RESEND_STILL_PROCESSING_ERROR,
	RESEND_UNMATCHED_ERROR,
	RESEND_NO_ID_ERROR,
	NO_RESULT_ERROR,
	'No response'
]);

/** The runtime stopped the request before it left the Worker, and no earlier try is in doubt. */
export function neverCalledOut(r: MailResult | undefined | null): boolean {
	return !!r && r.ErrorCode !== 0 && r.MaybeSent !== true && r.Transport === true && neverLeftWorker(r.Message);
}

/** True when a failed result does not prove the email was not sent: no result at all, the request
 *  itself failed (`Transport`), the provider said it may have gone out, an earlier try of the same
 *  call is in doubt (`MaybeSent`), or a server error (500 to 599: neither Postmark nor Resend says
 *  such a request was not accepted, a 503 included). A refusal (4xx, a rate limit, a quota, a
 *  Postmark error code) is a clear "not sent". */
export function outcomeUnknown(r: MailResult | undefined | null): boolean {
	if (!r) return true;
	if (r.ErrorCode === 0) return false;
	if (r.MaybeSent === true) return true;
	if (neverCalledOut(r)) return false;
	return r.Transport === true || (r.ErrorCode >= 500 && r.ErrorCode <= 599) || MAYBE_SENT_TEXTS.has(String(r.Message ?? ''));
}

/** What happened at the provider call of one email step. */
export type SendAttempt = {
	/** The claim's answer (null: the call was never reached, or writing the claim failed). */
	claim: EmailClaim | null;
	/** Writing the claim failed (so the provider was not called). */
	claimFailed: boolean;
	/** The provider was really called. */
	called: boolean;
	/** Its answer (null: it threw or gave none). */
	result: MailResult | null;
};

/**
 * The provider, with the visit claimed at the last moment before its call: `claim` runs first and
 * the provider is called only when it says `claimed`. An error before the call therefore leaves no
 * claim behind (the step is retried as usual), and `attempt` says whether the provider was called
 * and what it answered, even when saving the answer failed. For one message (an automation step).
 */
export function claimedProvider(provider: MailProvider, claim: () => Promise<EmailClaim>): { provider: MailProvider; attempt: SendAttempt } {
	const attempt: SendAttempt = { claim: null, claimFailed: false, called: false, result: null };
	const wrapped: MailProvider = Object.create(provider, {
		sendBatch: {
			value: async (messages: Parameters<MailProvider['sendBatch']>[0]) => {
				try {
					attempt.claim = await claim();
				} catch (err) {
					console.error('automation email claim failed:', String(err).slice(0, 200));
					attempt.claimFailed = true;
				}
				if (attempt.claim !== 'claimed') return messages.map(() => ({ ok: false as const, error: 'Not sent: the sending service was not called.', permanent: false }));
				attempt.called = true;
				const out = await provider.sendBatch(messages);
				attempt.result = toMailResult(out?.[0]) ?? null;
				return out;
			}
		}
	});
	return { provider: wrapped, attempt };
}

export type EmailClaim = 'claimed' | 'done' | 'unfinished' | 'gone';

/**
 * Claim this visit of an email step. `claimed` = go ahead and send; `done` = an earlier try sent
 * it and saved that (move on); `unfinished` = an earlier try claimed it and never finished, or
 * stopped on an unknown outcome (never send again); `gone` = the pass is no longer active at the
 * step (cancelled, or a step delete moved it).
 */
export async function claimEmailVisit(
	db: D1Database,
	p: { enrollmentId: number; stepId: number; visit: number; automationId: number; at: string }
): Promise<EmailClaim> {
	const ins = await db
		.prepare(
			`INSERT OR IGNORE INTO automation_step_runs (enrollment_id, step_id, visit, automation_id, kind, ran_at, done)
			 SELECT ?1, ?2, ?3, ?4, 'email', ?5, 0
			 WHERE EXISTS (SELECT 1 FROM automation_enrollments WHERE id = ?1 AND status = 'active' AND current_step_id = ?2)`
		)
		.bind(p.enrollmentId, p.stepId, p.visit, p.automationId, p.at)
		.run();
	if (ins.meta?.changes) return 'claimed';
	const row = await db
		.prepare('SELECT done FROM automation_step_runs WHERE enrollment_id = ? AND step_id = ? AND visit = ?')
		.bind(p.enrollmentId, p.stepId, p.visit)
		.first<{ done: number }>();
	if (!row) return 'gone';
	return row.done === 1 ? 'done' : 'unfinished';
}

function key(db: D1Database, sql: string, p: { enrollmentId: number; stepId: number; visit: number }): D1PreparedStatement {
	return db.prepare(sql).bind(p.enrollmentId, p.stepId, p.visit);
}

/** The send was accepted and its recipient row saved. */
export function emailClaimDone(db: D1Database, p: { enrollmentId: number; stepId: number; visit: number }): D1PreparedStatement {
	return key(db, 'UPDATE automation_step_runs SET done = 1 WHERE enrollment_id = ? AND step_id = ? AND visit = ?', p);
}

/** The provider clearly refused it (nothing was sent): give the claim back, so a retry may send. */
export function emailClaimRelease(db: D1Database, p: { enrollmentId: number; stepId: number; visit: number }): D1PreparedStatement {
	return key(db, 'DELETE FROM automation_step_runs WHERE enrollment_id = ? AND step_id = ? AND visit = ? AND done = 0', p);
}

/** The outcome is unknown: the claim stays, marked stopped (only Retry clears it). */
export function emailClaimStopped(db: D1Database, p: { enrollmentId: number; stepId: number; visit: number }): D1PreparedStatement {
	return key(db, 'UPDATE automation_step_runs SET done = 2 WHERE enrollment_id = ? AND step_id = ? AND visit = ? AND done = 0', p);
}
