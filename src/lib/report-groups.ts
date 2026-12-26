// #892: Revenue by first touch on its page: one line per source, its rows on demand. Page only: the
// result's rows, the CSV, the API and the assistant stay as they are. Rules: docs/reports.md →
// Revenue by first touch: one line per source on the page.

import { changeBetween, type CompareCell, type ReportComparison } from '$lib/report-compare';
import { reportPct } from '$lib/report-metrics';
import { sourceName, UNKNOWN_SOURCE_LABEL } from '$lib/source-names';
import type { ReportResult } from '$lib/server/reports/engine';

export const FIRST_TOUCH_KEY = 'revenue-by-first-touch';

type Row = Record<string, unknown>;

export type SourceGroup = {
	source: string;
	/** The line: the row itself for a source with one row, else the sums of its rows. */
	row: Row;
	/** Indexes into `result.rows`. */
	rows: number[];
	/** Indexes into `compare.onlyPrevious`. */
	previous: number[];
	/** The line's comparison cells, when the run compared row by row. */
	cells: Record<string, CompareCell> | null;
};

/** The columns that add up over rows. */
const SUMS = ['won_deals', 'value', 'value_known', 'new_contacts', 'new_won'] as const;

/** The source name in a first-touch row key: `s:<source>` or `s:<source>|f:<form id>`. */
function sourceOf(key: string | undefined): string | null {
	const m = /^s:([\s\S]*?)(?:\|f:\d+)?$/.exec(key ?? '');
	return m ? sourceName(m[1]!) : null;
}

const cents = (n: number) => Math.round(n * 100) / 100;

function numberOf(value: unknown): number | null {
	if (value == null || value === '') return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}

/** The sum, or null when a part is not known. */
function total(values: (number | null | undefined)[]): number | null {
	let sum = 0;
	for (const v of values) {
		if (v == null) return null;
		sum += v;
	}
	return sum;
}

/**
 * The lines of Revenue by first touch, or null when the rows are shown as they are: another report,
 * no row keys, or rows folded into Other sources (a line could miss the part folded there).
 * `compared` false = the comparison is hidden, so rows only in the previous period play no part.
 */
export function firstTouchGroups(reportKey: string | null, result: ReportResult, compared = true): SourceGroup[] | null {
	const keys = result.rowKeys;
	if (reportKey !== FIRST_TOUCH_KEY || !keys || keys.length !== result.rows.length || result.truncated) return null;
	const compare = compared && result.compare?.mode === 'keyed' ? result.compare : null;
	const byName = new Map<string, { rows: number[]; previous: number[] }>();
	const groupFor = (name: string) => {
		let g = byName.get(name);
		if (!g) byName.set(name, (g = { rows: [], previous: [] }));
		return g;
	};
	for (let i = 0; i < keys.length; i++) {
		const name = sourceOf(keys[i]);
		if (name == null) return null;
		groupFor(name).rows.push(i);
	}
	for (const [i, only] of (compare?.onlyPrevious ?? []).entries()) {
		const name = sourceOf(only.rowKey);
		if (name == null) return null;
		// A source with nothing this period stays under "Only in the previous period".
		byName.get(name)?.previous.push(i);
	}
	const allWon = result.rows.reduce((n, row) => n + (numberOf(row.won_deals) ?? 0), 0);
	const before = compare ? previousWon(compare) : null;
	const groups = [...byName].map(([source, g]): SourceGroup => {
		if (g.rows.length === 1 && !g.previous.length) {
			const i = g.rows[0]!;
			return { source, row: result.rows[i]!, ...g, cells: compare?.rows[i] ?? null };
		}
		const row = lineOf(source, g.rows.map((i) => result.rows[i]!), allWon);
		return { source, row, ...g, cells: compare ? cellsOf(compare, g, row, before) : null };
	});
	const n = (g: SourceGroup, key: string) => numberOf(g.row[key]) ?? 0;
	const last = (g: SourceGroup) => (g.source === UNKNOWN_SOURCE_LABEL ? 1 : 0);
	return groups.sort(
		(a, b) => last(a) - last(b) || n(b, 'won_deals') - n(a, 'won_deals') || n(b, 'new_contacts') - n(a, 'new_contacts') || a.source.localeCompare(b.source)
	);
}

/** One line's cells. Only columns the rows have are set, so a member's line has no money either. */
function lineOf(source: string, rows: Row[], allWon: number): Row {
	const line: Row = { channel: source };
	for (const key of SUMS) {
		if (rows.some((row) => key in row)) line[key] = cents(rows.reduce((n, row) => n + (numberOf(row[key]) ?? 0), 0));
	}
	line.share = reportPct(Number(line.won_deals ?? 0), allWon);
	if ('new_contacts' in line) line.new_rate = reportPct(Number(line.new_won ?? 0), Number(line.new_contacts));
	if ('value_known' in line) line.avg_value = line.value_known ? cents(Number(line.value) / Number(line.value_known)) : null;
	return line;
}

/** Every deal won in the previous period, or null when a part of it isn't known. */
function previousWon(compare: ReportComparison): number | null {
	if (compare.incomplete) return null;
	return total([...compare.rows, ...compare.onlyPrevious.map((only) => only.cells)].map((cells) => cells.won_deals?.previous));
}

function cellsOf(compare: ReportComparison, g: { rows: number[]; previous: number[] }, row: Row, allWonBefore: number | null): Record<string, CompareCell> {
	const parts = [...g.rows.map((i) => compare.rows[i] ?? {}), ...g.previous.map((i) => compare.onlyPrevious[i]!.cells)];
	const sum = (key: string) => (compare.incomplete ? null : total(parts.map((cells) => cells[key]?.previous)));
	const out: Record<string, CompareCell> = {};
	for (const metric of compare.metrics) {
		let previous: number | null;
		if (metric.key === 'share') {
			const won = sum('won_deals');
			previous = won == null || allWonBefore == null ? null : reportPct(won, allWonBefore);
		} else if (metric.key === 'new_rate') {
			const won = sum('new_won');
			const added = sum('new_contacts');
			previous = won == null || added == null ? null : reportPct(won, added);
		} else previous = sum(metric.key);
		out[metric.key] = { previous, change: changeBetween(numberOf(row[metric.key]), previous, metric.unit) };
	}
	return out;
}
