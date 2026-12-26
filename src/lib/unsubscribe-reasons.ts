// #833 / #888: which `unsubscribes` rows record a choice to unsubscribe and which record a
// removal. One place, so the Unsubscribe reasons report, the campaign page, the send log, the
// Dashboard, the automation Performance tab, the campaign reports and the Business review all
// count the same people. Universal (the report catalog reads it): SQL fragments only.
//
// Two rules live here. The report "Unsubscribe reasons" and Audience growth ask "did the person
// choose to leave?" (`removalSql` / `unsubChoiceSql`: everything that isn't a removal). A
// campaign's Unsubscribes ask "did this campaign make them leave?" (`campaignUnsubSql`): the record
// names the campaign and isn't a removal, an operator's, the assistant's, the API's or a delete's.

/**
 * Rows that record a removal, not a choice to unsubscribe: the webhook writes one for a hard
 * bounce (`HardBounce`) and for a spam complaint (`Marked as spam`), the Postmark suppression sync
 * one per suppressed address (`postmark:HardBounce`, `postmark:SpamComplaint`). Compared in lower
 * case. Any other `postmark:` reason but `postmark:ManualSuppression` (such as `postmark:Unknown`)
 * is a removal too. Everything else (the unsubscribe page, one-click, preferences, the provider's
 * own unsubscribe, `postmark:ManualSuppression`, an operator or bulk action) is an unsubscribe.
 */
export const BOUNCE_REASONS = ['hardbounce', 'postmark:hardbounce'] as const;
export const SPAM_REASONS = ['marked as spam', 'spamcomplaint', 'postmark:spamcomplaint'] as const;

function reasonExpr(alias: string): string {
	return `LOWER(TRIM(COALESCE(${alias}.reason, '')))`;
}
function reasonIn(alias: string, list: readonly string[]): string {
	return `${reasonExpr(alias)} IN (${list.map((r) => `'${r}'`).join(', ')})`;
}

/** A hard bounce row of `unsubscribes` aliased `alias`. */
export function bounceReasonSql(alias = 'u'): string {
	return reasonIn(alias, BOUNCE_REASONS);
}
/** A spam complaint row. */
export function spamReasonSql(alias = 'u'): string {
	return reasonIn(alias, SPAM_REASONS);
}
/** Another Postmark suppression (`postmark:Unknown` and the like). */
export function otherRemovalSql(alias = 'u'): string {
	const r = reasonExpr(alias);
	return `(${r} LIKE 'postmark:%' AND ${r} != 'postmark:manualsuppression' AND NOT ${bounceReasonSql(alias)} AND NOT ${spamReasonSql(alias)})`;
}
/** Any removal: a bounce, a spam complaint or another suppression. */
export function removalSql(alias = 'u'): string {
	return `(${bounceReasonSql(alias)} OR ${spamReasonSql(alias)} OR ${otherRemovalSql(alias)})`;
}
/** A choice to unsubscribe. */
export function unsubChoiceSql(alias = 'u'): string {
	return `NOT ${removalSql(alias)}`;
}

/**
 * #888: reasons of records nobody made by using an email, in lower case: an operator's bulk
 * unsubscribe and the contact page's default, the Data API, and the record a delete keeps (#884).
 * The assistant's (`assistant (@login)`) is matched by its start. A new writer of `unsubscribes`
 * that isn't the person's own act must be added here; a test holds the list to the writers' constants.
 */
export const NOT_BY_EMAIL_REASONS: readonly string[] = ['operator (bulk)', 'operator request', 'api', 'opt-out kept when the contact was deleted'];
export const ASSISTANT_REASON_START = 'assistant (';

/**
 * An `unsubscribes` row that a campaign caused: it names the campaign, and its reason isn't a
 * removal (bounce, complaint, other suppression) or one of the reasons above. Any other reason
 * counts: the unsubscribe page stores what the person's form sent, so wording this list has never
 * seen is still someone leaving because of the email.
 */
export function campaignUnsubSql(alias = 'u'): string {
	return `(${alias}.campaign_id IS NOT NULL AND NOT ${removalSql(alias)} AND NOT ${reasonIn(alias, NOT_BY_EMAIL_REASONS)}
		AND ${reasonExpr(alias)} NOT LIKE '${ASSISTANT_REASON_START}%')`;
}

/**
 * #888: who a `recipients` or `unsubscribes` row is about, as one text key: the contact (so an
 * old and a new address are one person), else the contact that has the address now, else the
 * address (a contact deleted since).
 */
export function personKeySql(alias: string): string {
	const email = `LOWER(TRIM(${alias}.email))`;
	return `COALESCE('c' || ${alias}.contact_id, (SELECT 'c' || pk.id FROM contacts pk WHERE pk.email = ${email}), ${email})`;
}

/**
 * #888: the Unsubscribes of one campaign: the people it made leave (`campaignUnsubSql`), each
 * once, a contact deleted since included. `campaignExpr` is an SQL expression for the campaign id.
 */
export function campaignUnsubCountSql(campaignExpr: string): string {
	return `(SELECT COUNT(DISTINCT ${personKeySql('uu')}) FROM unsubscribes uu WHERE uu.campaign_id = ${campaignExpr} AND ${campaignUnsubSql('uu')})`;
}

/**
 * #888: what a campaign's unsubscribe rate divides by: the people it was sent to, each once over
 * the original and a resend. Someone who unsubscribed and was deleted since still counts (their
 * send record went with the contact), so the rate never passes 100 %.
 */
export function campaignPeopleSql(campaignExpr: string): string {
	return `(SELECT COUNT(*) FROM (
		SELECT ${personKeySql('pr')} AS person FROM recipients pr WHERE pr.campaign_id = ${campaignExpr} AND pr.status = 'accepted'
		UNION
		SELECT ${personKeySql('uu')} AS person FROM unsubscribes uu WHERE uu.campaign_id = ${campaignExpr} AND ${campaignUnsubSql('uu')}))`;
}
