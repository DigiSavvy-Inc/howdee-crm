// #883: what a broadcast ends as when something throws after the sending provider may already have
// been called. The rule: never back to a state that sends again by itself, the status follows what
// was recorded as accepted, and the error line says plainly that only part was sent, or that some
// emails may have been sent without a record.
// Imports send.ts for its error class only; nothing here sends.
import { SendRecordError } from './send';

/** Run a write once more when it fails (a short database error). Only for writes that end in the
 *  same state when they run twice. */
export async function twice<T>(write: () => Promise<T>): Promise<T> {
	try {
		return await write();
	} catch {
		return await write();
	}
}

/** Accepted recipients rows of a campaign, every pass. */
export async function acceptedRows(db: D1Database, campaignId: number): Promise<number> {
	const row = await db
		.prepare(`SELECT COUNT(*) AS n FROM recipients WHERE campaign_id = ? AND status = 'accepted'`)
		.bind(campaignId)
		.first<{ n: number }>();
	return row?.n ?? 0;
}

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);

/** The campaign error line for a send that stopped part-way, `recorded` = accepted rows. */
export function stoppedSendMessage(recorded: number, e: unknown): string {
	const sent = `${recorded} email${recorded === 1 ? '' : 's'} recorded as sent`;
	if (e instanceof SendRecordError) return (recorded > 0 ? `Only part of this campaign went out (${sent}). ${e.message}` : e.message).slice(0, 700);
	return `Something failed after sending started (${sent}). It will not be retried by itself. Error: ${reason(e)}`.slice(0, 500);
}

/**
 * A broadcast (or a one-to-one email) whose send threw after the provider was called: 'sent' when
 * at least one email is recorded as accepted, else 'failed', never back to 'scheduled' or 'draft'.
 * `note` is added to the error line. Never throws: when even this can't be written the row stays
 * 'sending' (never sent again by itself) and the Dashboard lists it; then it returns null.
 * A campaign that ends here is not published to the newsletter archive by itself: the owner looks
 * at what went out first and can publish it from the campaign page.
 */
export async function finishStoppedSend(db: D1Database, campaignId: number, e: unknown, note = ''): Promise<'sent' | 'failed' | null> {
	try {
		return await twice(async () => {
			const recorded = await acceptedRows(db, campaignId);
			const status = recorded > 0 ? 'sent' : 'failed';
			await db
				.prepare(`UPDATE campaigns SET status = ?, recipient_count = ?, error = ?, sent_at = COALESCE(sent_at, datetime('now')) WHERE id = ?`)
				.bind(status, recorded, `${stoppedSendMessage(recorded, e)}${note ? ` ${note}` : ''}`, campaignId)
				.run();
			return status;
		});
	} catch (err) {
		console.error(`campaign ${campaignId}: could not record a stopped send:`, err instanceof Error ? err.message : String(err));
		return null;
	}
}
