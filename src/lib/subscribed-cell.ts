// #884: a CSV import's "Subscribed" column. Universal (the import modal guesses the column, the
// server reads each cell). When a cell doesn't clearly say subscribed, the person is imported
// unsubscribed: when it is unclear whether a person agreed to mail, they do not get mail.

export type SubscribedCell = 'yes' | 'no' | 'unclear';

const YES = new Set(['1', 'yes', 'y', 'true', 'subscribed']);
const NO = new Set(['0', 'no', 'n', 'false', 'unsubscribed']);

export function parseSubscribedCell(v: unknown): SubscribedCell {
	const s = String(v ?? '').trim().toLowerCase();
	if (YES.has(s)) return 'yes';
	if (NO.has(s)) return 'no';
	return 'unclear';
}

const isStatus = (h: string) => /^status$/i.test(h.trim());

/**
 * The header to pick for the column, when the file has one (the app's own export has `subscribed`).
 * A column named just `status` can mean anything (a deal, an order), so it is picked only when
 * `rows` shows every filled cell to be a clear yes or no, and at least one is filled.
 */
export function guessSubscribedColumn(headers: string[], rows: Record<string, unknown>[] = []): string | null {
	const named = headers.find((h) => /^(subscribed|subscription|subscription[\s_-]?status)$/i.test(h.trim()));
	if (named) return named;
	const status = headers.find(isStatus);
	if (!status) return null;
	const filled = rows.map((r) => String(r[status] ?? '').trim()).filter(Boolean);
	return filled.length && filled.every((v) => parseSubscribedCell(v) !== 'unclear') ? status : null;
}

/** The `status` column the guess left alone, so the import can ask about it. */
export function unpickedStatusColumn(headers: string[], picked: string): string | null {
	return picked ? null : (headers.find(isStatus) ?? null);
}

export type SubscribedCounts = { subscribed: number; unsubscribed: number; unclear: number; priorOptOut: number };
