// #887: the words for an automation email whose outcome is not known, and how a stopped pass is
// recognised by them. No imports, so any reader (the inspector, the API) can use it.

export const EMAIL_MAYBE_SENT =
	'This email may have been sent: the sending service did not confirm it. Nothing was sent again. Check the email log of your sending service, then use Retry only if it did not go out.';
export const EMAIL_SEND_UNFINISHED =
	'This email may have been sent: an earlier try stopped before it finished. Nothing was sent again. Check the email log of your sending service, then use Retry only if it did not go out.';
/** The timeline line when the pass was cancelled, or a step delete moved it, during that send. */
export const EMAIL_MAYBE_SENT_MOVED =
	'This email may have been sent: the sending service did not confirm it, and the contact left this step while it was being sent. Check the email log of your sending service.';
/** The claim could not be saved, so the sending service was never called. */
export const EMAIL_NOT_STARTED = 'This email was not sent: the app could not save that it was about to send it, so the sending service was not called.';

/** The app's own texts about an email step's outcome (the API shows them as they are). */
export const EMAIL_OUTCOME_TEXTS: readonly string[] = [EMAIL_MAYBE_SENT, EMAIL_SEND_UNFINISHED, EMAIL_MAYBE_SENT_MOVED, EMAIL_NOT_STARTED];

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** SQL (no binds): the email of the failed pass `alias` may have been sent. Either it was stopped with
 *  one of the reasons above, or its claim of this visit never finished (another error text can hide
 *  that, e.g. when the database failed too). "Retry all failed" leaves these out. */
export const maybeSentSql = (alias: string) =>
	`(COALESCE(${alias}.last_error, '') IN (${lit(EMAIL_MAYBE_SENT)}, ${lit(EMAIL_SEND_UNFINISHED)})
	  OR EXISTS (SELECT 1 FROM automation_step_runs sr WHERE sr.enrollment_id = ${alias}.id AND sr.step_id = ${alias}.current_step_id
	    AND sr.visit = COALESCE(${alias}.jump_count, 0) AND sr.kind = 'email' AND sr.done IN (0, 2)))`;
