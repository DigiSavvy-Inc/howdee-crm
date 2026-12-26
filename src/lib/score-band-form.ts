// #886: the band rows of the score form (Settings, Scoring, one score). Universal.

import { parseBands, type Band } from '$lib/scoring';

/** A row as typed. `from` = the label this band is stored under now (none = added on the page). */
export type BandRow = { label: string; min: string; from?: string };

/** The stored bands as form rows. Used when the page opens and again after every save, so `from` is
 *  always the stored label. */
export function bandRows(stored: string | null | undefined): BandRow[] {
	return parseBands(stored).map((b) => ({ label: b.label, min: String(b.min), from: b.label }));
}

/** The rows as posted: highest first, empty rows left out. */
export function bandsPayload(rows: BandRow[]): string {
	return JSON.stringify(
		rows
			.map((b): Band & { from?: string } => ({ label: b.label.trim(), min: Number(b.min), ...(b.from ? { from: b.from } : {}) }))
			.filter((b) => b.label || Number.isFinite(b.min))
			.sort((a, b) => b.min - a.min)
	);
}
