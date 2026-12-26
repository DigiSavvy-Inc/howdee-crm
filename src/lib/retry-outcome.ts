// #891: the inspector's message after "Retry all failed" or "Retry emails that may have been sent".
// Each button only touches its own kind of failed pass (#887), so each counts only that kind as
// "still failed": after the may-have-been-sent button, ordinary failures are not reported as still
// failed (that button leaves them alone, Retry all failed handles them).

export type RetryOutcome = { retried: number; stillFailed: number; stillMaybeSent?: number };

/**
 * `failedLeft` = failed passes of the automation after the retry, `maybeLeft` = how many of them may
 * have sent their email. `maybeButton` = the may-have-been-sent button was used.
 */
export function retryOutcome(maybeButton: boolean, retried: number, failedLeft: number, maybeLeft: number): RetryOutcome {
	if (maybeButton) return { retried, stillFailed: maybeLeft };
	const ordinary = Math.max(0, failedLeft - maybeLeft);
	return { retried, stillFailed: ordinary, ...(maybeLeft ? { stillMaybeSent: maybeLeft } : {}) };
}
