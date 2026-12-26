// #880: marketing spend, the client-and-server-safe part: validation of one entry, money in minor
// units, day sharing across a range and the CSV reader. Storage is in
// `$lib/server/marketing-spend.ts`, the report in `$lib/server/reports/spend-report.ts`.
// Rules: docs/reports.md → Marketing spend and return on spend.

import { isCalendarDate } from '$lib/pipeline';

export const SPEND_LIMITS = {
	channel: 100,
	label: 80,
	note: 500,
	/** The longest entry, in days (both ends included). */
	days: 3660,
	/** The largest amount, in minor units (1,000,000,000.00). */
	amountMinor: 100_000_000_000,
	csvRows: 1000,
	csvBytes: 200_000
} as const;

export type SpendInput = {
	start_date: string;
	end_date: string;
	channel: string;
	amount_minor: number;
	label: string | null;
	note: string | null;
};

/** Ends every refusal of an entry like a saved one: how to enter a second cost that really is separate. */
export const SEPARATE_COST_TEXT = 'If this is a separate cost, give it a different label.';

const DAY_MS = 86_400_000;

function dayNumber(day: string): number {
	const [y, m, d] = day.split('-').map(Number) as [number, number, number];
	return Date.UTC(y, m - 1, d) / DAY_MS;
}

/** Days from `from` to `to`, both included (0 when `to` is before `from`). */
export function daysInclusive(from: string, to: string): number {
	return Math.max(0, dayNumber(to) - dayNumber(from) + 1);
}

/** How many of an entry's days fall in the range (both ends of both included). */
export function overlapDays(entry: { start_date: string; end_date: string }, range: { fromDay: string; toDay: string }): number {
	const lo = entry.start_date > range.fromDay ? entry.start_date : range.fromDay;
	const hi = entry.end_date < range.toDay ? entry.end_date : range.toDay;
	return hi < lo ? 0 : daysInclusive(lo, hi);
}

/**
 * The part of an entry's amount (minor units, not rounded) that counts in the range: its days in
 * the range ÷ all its days. 0 when it doesn't overlap.
 */
export function spendShare(entry: { start_date: string; end_date: string; amount_minor: number }, range: { fromDay: string; toDay: string }): number {
	const all = daysInclusive(entry.start_date, entry.end_date);
	if (all <= 0) return 0;
	return (entry.amount_minor * overlapDays(entry, range)) / all;
}

/**
 * An amount typed by a person, in minor units: digits with optional thousands commas and at most
 * two decimals ("1250", "1,250.5", "0.99"). `{ error }` says why it was refused.
 */
export function parseAmount(raw: string): { minor: number } | { error: string } {
	const text = raw.trim().replace(/\s+/g, '');
	if (text === '') return { error: 'Enter the amount spent.' };
	if (text.startsWith('-')) return { error: 'The amount can’t be below zero.' };
	if (/\p{Sc}/u.test(text)) return { error: 'Leave out the currency sign: enter only the number, like 1,200 or 1,200.00.' };
	const m = /^(\d{1,3}(?:,\d{3})+|\d+)?(?:\.(\d*))?$/.exec(text);
	if (!m || (m[1] == null && (m[2] == null || m[2] === ''))) return { error: 'Enter the amount as a number, like 1250 or 1,250.00.' };
	const decimals = m[2] ?? '';
	if (decimals.length > 2) return { error: 'Use at most two decimal places.' };
	const whole = Number((m[1] ?? '0').replaceAll(',', ''));
	const minor = whole * 100 + Number(decimals.padEnd(2, '0') || '0');
	if (!Number.isSafeInteger(minor) || minor > SPEND_LIMITS.amountMinor) return { error: 'That amount is too large (at most 1,000,000,000.00).' };
	return { minor };
}

/** Minor units as an amount with two decimals and thousands commas ("1,250.00"). */
export function formatMinor(minor: number): string {
	return (minor / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Minor units as a plain amount for an input ("1250.00"). */
export function minorInput(minor: number): string {
	return (minor / 100).toFixed(2);
}

/** Collapse spaces; '' = none. */
function clean(raw: unknown): string {
	return String(raw ?? '')
		.replace(/\s+/g, ' ')
		.trim();
}

/**
 * One entry from loose fields (a form or a CSV row). Every refusal says why, in plain words; the
 * first problem found is returned. `exactChannel` = the channel is a stored contact source that was
 * picked: it is kept exactly as stored (its spaces and length too), so it still matches its contacts.
 */
export function validateSpend(
	raw: { start_date?: unknown; end_date?: unknown; channel?: unknown; amount?: unknown; label?: unknown; note?: unknown },
	opts: { exactChannel?: boolean } = {}
):
	| { ok: true; entry: SpendInput }
	| { ok: false; error: string } {
	const start = clean(raw.start_date);
	const end = clean(raw.end_date);
	if (!start) return { ok: false, error: 'Enter the first day the money covers (From).' };
	if (!isCalendarDate(start)) return { ok: false, error: `“${start}” is not a date. Use YYYY-MM-DD, like 2026-03-01.` };
	if (!end) return { ok: false, error: 'Enter the last day the money covers (To). For one day, use the same date twice.' };
	if (!isCalendarDate(end)) return { ok: false, error: `“${end}” is not a date. Use YYYY-MM-DD, like 2026-03-31.` };
	if (end < start) return { ok: false, error: 'To is before From. The last day must be on or after the first day.' };
	if (daysInclusive(start, end) > SPEND_LIMITS.days) return { ok: false, error: 'An entry can cover at most 10 years. Split it into smaller entries.' };
	const channel = opts.exactChannel ? String(raw.channel ?? '') : clean(raw.channel);
	if (!channel) return { ok: false, error: 'Pick the channel the money went to.' };
	if (!opts.exactChannel && channel.length > SPEND_LIMITS.channel) return { ok: false, error: `The channel can be at most ${SPEND_LIMITS.channel} characters.` };
	const amount = parseAmount(String(raw.amount ?? ''));
	if ('error' in amount) return { ok: false, error: amount.error };
	const label = clean(raw.label);
	if (label.length > SPEND_LIMITS.label) return { ok: false, error: `The label can be at most ${SPEND_LIMITS.label} characters.` };
	// A form sends a line break as CRLF: stored as LF, so saving an untouched note changes nothing.
	const note = String(raw.note ?? '')
		.replace(/\r\n?/g, '\n')
		.trim();
	if (note.length > SPEND_LIMITS.note) return { ok: false, error: `The note can be at most ${SPEND_LIMITS.note} characters.` };
	return { ok: true, entry: { start_date: start, end_date: end, channel, amount_minor: amount.minor, label: label || null, note: note || null } };
}

/** Two entries are the same when dates, channel, amount and label all match (the note is ignored). */
export function spendIdentity(e: { start_date: string; end_date: string; channel: string; amount_minor: number; label: string | null }): string {
	return JSON.stringify([e.start_date, e.end_date, e.channel, e.amount_minor, e.label ?? '']);
}

/**
 * Rows of a CSV text (RFC 4180 quotes, CRLF or LF, a leading byte order mark dropped), each with the
 * line of the file it starts on. Blank lines are skipped but counted. `openQuote` = the line of a
 * quote that is never closed (everything after it was read as one cell), else null.
 */
export function parseCsvRows(text: string): { rows: { line: number; cells: string[] }[]; openQuote: number | null } {
	const src = text.startsWith('\uFEFF') ? text.slice(1) : text;
	const rows: { line: number; cells: string[] }[] = [];
	let line = 1;
	let rowLine = 1;
	let quoteLine = 1;
	let row: string[] = [];
	let cell = '';
	let quoted = false;
	let i = 0;
	const endRow = () => {
		row.push(cell);
		if (row.some((c) => c.trim() !== '')) rows.push({ line: rowLine, cells: row });
		row = [];
		cell = '';
		rowLine = line;
	};
	while (i < src.length) {
		const ch = src[i]!;
		// A line ends at LF, or at a CR with no LF after it.
		if (ch === '\n' || (ch === '\r' && src[i + 1] !== '\n')) line++;
		if (quoted) {
			if (ch === '"') {
				if (src[i + 1] === '"') {
					cell += '"';
					i += 2;
					continue;
				}
				quoted = false;
			} else cell += ch;
			i++;
			continue;
		}
		if (ch === '"' && cell === '') {
			quoted = true;
			quoteLine = line;
		} else if (ch === ',') {
			row.push(cell);
			cell = '';
		} else if (ch === '\n') endRow();
		else if (ch === '\r') {
			// CRLF: the LF that follows ends the row.
			if (src[i + 1] !== '\n') endRow();
		} else cell += ch;
		i++;
	}
	if (cell !== '' || row.length) endRow();
	return { rows, openQuote: quoted ? quoteLine : null };
}

const HEADER_NAMES: Record<string, keyof RawSpendRow> = {
	from: 'start_date',
	start: 'start_date',
	start_date: 'start_date',
	'start date': 'start_date',
	to: 'end_date',
	end: 'end_date',
	end_date: 'end_date',
	'end date': 'end_date',
	channel: 'channel',
	source: 'channel',
	amount: 'amount',
	spend: 'amount',
	label: 'label',
	note: 'note'
};

export type RawSpendRow = { start_date: string; end_date: string; channel: string; amount: string; label: string; note: string };

/**
 * A CSV of spend entries: the header row names the columns (any order, any case). `{ error }` when
 * the file can't be read as entries at all; otherwise each data row with its line number.
 */
export function readSpendCsv(text: string): { rows: { line: number; raw: RawSpendRow }[] } | { error: string } {
	if (new TextEncoder().encode(text).length > SPEND_LIMITS.csvBytes) return { error: 'The file is larger than 200 KB. Split it into smaller files.' };
	const { rows: all, openQuote } = parseCsvRows(text);
	if (openQuote != null) return { error: `The file ends inside quotes that start on line ${openQuote}. Add the closing quote (") there, then preview again.` };
	if (!all.length) return { error: 'The file is empty. The first line names the columns: from, to, channel, amount, and optionally label and note.' };
	const header = all[0]!.cells.map((h) => h.trim().toLowerCase());
	const index = new Map<keyof RawSpendRow, number>();
	header.forEach((h, i) => {
		const key = HEADER_NAMES[h];
		if (key && !index.has(key)) index.set(key, i);
	});
	const missing = (['start_date', 'end_date', 'channel', 'amount'] as const).filter((k) => !index.has(k));
	if (missing.length) {
		const names = { start_date: 'from', end_date: 'to', channel: 'channel', amount: 'amount' } as const;
		return { error: `The first line must name the columns. Missing: ${missing.map((k) => names[k]).join(', ')}.` };
	}
	const data = all.slice(1);
	if (!data.length) return { error: 'The file has a header line but no entries.' };
	if (data.length > SPEND_LIMITS.csvRows) return { error: `The file has ${data.length} entries; at most ${SPEND_LIMITS.csvRows} can be loaded at once.` };
	const get = (cells: string[], key: keyof RawSpendRow) => {
		const i = index.get(key);
		return i == null ? '' : (cells[i] ?? '').trim();
	};
	return {
		rows: data.map(({ line, cells }) => ({
			line,
			raw: {
				start_date: get(cells, 'start_date'),
				end_date: get(cells, 'end_date'),
				// Untrimmed: a stored source can hold extra spaces and is matched exactly first.
				channel: cells[index.get('channel')!] ?? '',
				amount: get(cells, 'amount'),
				label: get(cells, 'label'),
				note: get(cells, 'note')
			}
		}))
	};
}

/** What a CSV row will do: added, already saved, repeated earlier in the file, or refused. */
export type SpendPreviewStatus = 'add' | 'duplicate' | 'repeat' | 'error';

export type SpendPreviewRow = {
	line: number;
	status: SpendPreviewStatus;
	/** Why it won't be added (status other than `add`), or a note on a row that will be. */
	reason: string | null;
	entry: SpendInput | null;
	/** The channel's plain name, for the table. */
	channelLabel: string;
	raw: RawSpendRow;
};

export const SPEND_STATUS_TEXT: Record<SpendPreviewStatus, string> = {
	add: 'Will be added',
	duplicate: 'Already entered',
	repeat: 'Repeated in this file',
	error: 'Not added'
};
