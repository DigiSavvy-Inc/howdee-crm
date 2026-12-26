// #880: marketing spend storage (table `marketing_spend`, migration 0157). Admin-only callers
// (Reports → Marketing spend); the route checks the role. Nothing here sends, schedules, enrolls
// or touches a contact. Rules: docs/reports.md → Marketing spend and return on spend.

import {
	readSpendCsv,
	SEPARATE_COST_TEXT,
	spendIdentity,
	validateSpend,
	type SpendInput,
	type SpendPreviewRow,
	type SpendPreviewStatus
} from '$lib/marketing-spend';
import { sha256Hex } from '$lib/server/api-keys';
import { sourceName } from '$lib/server/reports/attribution';

export type SpendEntry = SpendInput & {
	id: number;
	created_at: string;
	created_by_login: string | null;
	updated_at: string | null;
};

/** A channel the page offers: a stored contact source (or a channel only spend uses) with its plain name. */
export type SpendChannel = { value: string; label: string; contacts: number };

const ENTRY_COLS = `ms.id, ms.start_date, ms.end_date, ms.channel, ms.amount_minor, ms.label, ms.note, ms.created_at, ms.updated_at,
	COALESCE(u.github_login, u.email) AS created_by_login`;

/** Every entry, newest first (by From, then id). */
export async function listSpend(db: D1Database): Promise<SpendEntry[]> {
	const res = await db
		.prepare(`SELECT ${ENTRY_COLS} FROM marketing_spend ms LEFT JOIN users u ON u.id = ms.created_by ORDER BY ms.start_date DESC, ms.id DESC`)
		.all<SpendEntry>();
	return (res.results ?? []).map((r) => ({ ...r, id: Number(r.id), amount_minor: Number(r.amount_minor) }));
}

/** The entries that overlap the calendar days `fromDay`..`toDay` (both included). */
export async function spendOverlapping(db: D1Database, fromDay: string, toDay: string): Promise<SpendInput[]> {
	const res = await db
		.prepare(
			`SELECT start_date, end_date, channel, amount_minor, label, note FROM marketing_spend
			 WHERE start_date <= ?2 AND end_date >= ?1 ORDER BY id`
		)
		.bind(fromDay, toDay)
		.all<SpendInput>();
	return (res.results ?? []).map((r) => ({ ...r, amount_minor: Number(r.amount_minor) }));
}

/** Whether any entry overlaps those days (one cheap read, for the Business review). */
export async function hasSpendBetween(db: D1Database, fromDay: string, toDay: string): Promise<boolean> {
	const row = await db.prepare(`SELECT 1 AS x FROM marketing_spend WHERE start_date <= ?2 AND end_date >= ?1 LIMIT 1`).bind(fromDay, toDay).first<{ x: number }>();
	return !!row;
}

/** Plain names that tell two channels apart when they would read the same ("Import (source: csv)"). */
function labelled(values: { value: string; contacts: number }[]): SpendChannel[] {
	const byLabel = new Map<string, number>();
	for (const v of values) byLabel.set(sourceName(v.value), (byLabel.get(sourceName(v.value)) ?? 0) + 1);
	return values.map((v) => {
		const plain = sourceName(v.value);
		return { value: v.value, contacts: v.contacts, label: (byLabel.get(plain) ?? 0) > 1 ? `${plain} (source: ${v.value})` : plain };
	});
}

/** The channels to offer: every non-empty stored contact source, then channels only spend uses; by name. */
export async function spendChannels(db: D1Database): Promise<SpendChannel[]> {
	const [sources, spent] = await db.batch([
		db.prepare(`SELECT source AS value, COUNT(*) AS contacts FROM contacts WHERE source IS NOT NULL AND source <> '' GROUP BY source`),
		db.prepare(`SELECT DISTINCT channel AS value FROM marketing_spend`)
	]);
	const out = new Map<string, number>();
	for (const r of (sources.results ?? []) as { value: string; contacts: number }[]) out.set(r.value, Number(r.contacts));
	for (const r of (spent.results ?? []) as { value: string }[]) if (!out.has(r.value)) out.set(r.value, 0);
	return labelled([...out].map(([value, contacts]) => ({ value, contacts }))).sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value));
}

export type SpendWrite = { ok: true; id: number } | { ok: false; status: number; error: string };

export const DUPLICATE_SPEND_ERROR = `An entry with the same dates, channel, amount and label is already entered. ${SEPARATE_COST_TEXT}`;

/** Loose form fields; `exactChannel` = the channel was picked from the list, so it is kept exactly as stored. */
export type SpendFields = Parameters<typeof validateSpend>[0] & { exactChannel?: boolean };

/** Add one entry from loose form fields. The unique index decides whether it is already entered. */
export async function createSpend(db: D1Database, raw: SpendFields, userId: number | null): Promise<SpendWrite> {
	const v = validateSpend(raw, { exactChannel: raw.exactChannel === true });
	if (!v.ok) return { ok: false, status: 400, error: v.error };
	const e = v.entry;
	const row = await db
		.prepare(
			`INSERT INTO marketing_spend (start_date, end_date, channel, amount_minor, label, note, created_by)
			 VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id`
		)
		.bind(e.start_date, e.end_date, e.channel, e.amount_minor, e.label, e.note, userId)
		.first<{ id: number }>();
	if (!row) return { ok: false, status: 409, error: DUPLICATE_SPEND_ERROR };
	return { ok: true, id: Number(row.id) };
}

/** Change one entry. */
export async function updateSpend(db: D1Database, id: number, raw: SpendFields, userId: number | null): Promise<SpendWrite> {
	if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, status: 404, error: 'That entry no longer exists.' };
	const v = validateSpend(raw, { exactChannel: raw.exactChannel === true });
	if (!v.ok) return { ok: false, status: 400, error: v.error };
	const e = v.entry;
	let changes: number;
	try {
		const res = await db
			.prepare(
				`UPDATE marketing_spend SET start_date = ?, end_date = ?, channel = ?, amount_minor = ?, label = ?, note = ?,
				   updated_by = ?, updated_at = datetime('now') WHERE id = ?`
			)
			.bind(e.start_date, e.end_date, e.channel, e.amount_minor, e.label, e.note, userId, id)
			.run();
		changes = res.meta.changes;
	} catch (err) {
		if (/UNIQUE constraint failed/i.test(err instanceof Error ? err.message : String(err))) return { ok: false, status: 409, error: DUPLICATE_SPEND_ERROR };
		throw err;
	}
	if (!changes) return { ok: false, status: 404, error: 'That entry no longer exists.' };
	return { ok: true, id };
}

/** Delete one entry; false when it was already gone. */
export async function deleteSpend(db: D1Database, id: number): Promise<boolean> {
	if (!Number.isSafeInteger(id) || id <= 0) return false;
	const res = await db.prepare(`DELETE FROM marketing_spend WHERE id = ?`).bind(id).run();
	return !!res.meta.changes;
}

/** A channel name as matched against plain names: any case, spaces collapsed. */
function plainKey(name: string): string {
	return name.replace(/\s+/g, ' ').trim().toLowerCase();
}

export type SpendCsvPreview = {
	rows: SpendPreviewRow[];
	add: number;
	duplicate: number;
	repeat: number;
	/** Rows that can't be added (status `error`). Not named `error`: that key means the file was refused. */
	problems: number;
	/** A hash of the entries that will be added: the confirm step must match it. */
	addHash: string;
	/** Every valid row is already entered: the file looks like one loaded before. */
	loadedBefore: boolean;
};

/**
 * Read a CSV against the saved entries: what each row will do. Saves nothing. A channel is the
 * stored source, else a plain name that matches exactly one known channel (any case), else a new
 * channel (the row says no contact has it yet).
 */
export async function previewSpendCsv(db: D1Database, text: string): Promise<SpendCsvPreview | { error: string }> {
	const read = readSpendCsv(text);
	if ('error' in read) return { error: read.error };
	const [channels, saved] = await Promise.all([
		spendChannels(db),
		db.prepare(`SELECT start_date, end_date, channel, amount_minor, label FROM marketing_spend`).all<SpendInput>()
	]);
	const savedIds = new Set((saved.results ?? []).map((r) => spendIdentity({ ...r, amount_minor: Number(r.amount_minor) })));
	const byValue = new Map(channels.map((c) => [c.value, c]));
	const byPlain = new Map<string, SpendChannel[]>();
	for (const c of channels) {
		for (const name of new Set([plainKey(c.label), plainKey(sourceName(c.value))])) byPlain.set(name, [...(byPlain.get(name) ?? []), c]);
	}
	const seen = new Set<string>();
	const rows: SpendPreviewRow[] = read.rows.map(({ line, raw }) => {
		const typed = raw.channel.replace(/\s+/g, ' ').trim();
		const plain = byPlain.get(plainKey(typed)) ?? [];
		const known = byValue.get(raw.channel) ?? byValue.get(typed) ?? (plain.length === 1 ? plain[0]! : null);
		const v = validateSpend({ ...raw, channel: known ? known.value : typed }, { exactChannel: known != null });
		if (!v.ok) return { line, status: 'error', reason: v.error, entry: null, channelLabel: known?.label ?? typed, raw };
		const id = spendIdentity(v.entry);
		const channelLabel = known?.label ?? sourceName(v.entry.channel);
		if (savedIds.has(id)) return { line, status: 'duplicate', reason: `The same dates, channel, amount and label are already entered. ${SEPARATE_COST_TEXT}`, entry: v.entry, channelLabel, raw };
		if (seen.has(id)) return { line, status: 'repeat', reason: `The same as an earlier row of this file. ${SEPARATE_COST_TEXT}`, entry: v.entry, channelLabel, raw };
		seen.add(id);
		const reason = known
			? null
			: plain.length > 1
				? `More than one channel is called “${typed}”, so this is a new channel. Use the stored source to pick one.`
				: 'No contact has this source yet: it will be a new channel.';
		return { line, status: 'add', reason, entry: v.entry, channelLabel, raw };
	});
	const counts: Record<SpendPreviewStatus, number> = { add: 0, duplicate: 0, repeat: 0, error: 0 };
	for (const r of rows) counts[r.status]++;
	const addHash = await sha256Hex(rows.filter((r) => r.status === 'add').map((r) => spendIdentity(r.entry!)).join('\n'));
	return { rows, addHash, add: counts.add, duplicate: counts.duplicate, repeat: counts.repeat, problems: counts.error, loadedBefore: counts.duplicate > 0 && counts.add === 0 && counts.repeat === 0 };
}

/** Rows per INSERT statement (7 bound values each, under D1's 100). */
const INSERT_CHUNK = 14;

/**
 * Add the CSV rows a fresh preview marks Will be added. `expected` = the `addHash`
 * of the preview the person saw: when other entries would be added now, nothing is. `added` is how
 * many were really saved (a row another submit saved at the same moment is left out).
 */
export async function importSpendCsv(
	db: D1Database,
	text: string,
	expected: string,
	userId: number | null
): Promise<{ ok: true; added: number; preview: SpendCsvPreview } | { ok: false; error: string; preview?: SpendCsvPreview }> {
	const preview = await previewSpendCsv(db, text);
	if ('error' in preview) return { ok: false, error: preview.error };
	if (preview.addHash !== expected) return { ok: false, error: 'The entries changed since the preview. Check the new preview, then add again.', preview };
	if (preview.add === 0) return { ok: false, error: 'Nothing to add: no row of this file is marked Will be added.', preview };
	const entries = preview.rows.filter((r) => r.status === 'add').map((r) => r.entry!);
	const statements: D1PreparedStatement[] = [];
	for (let i = 0; i < entries.length; i += INSERT_CHUNK) {
		const part = entries.slice(i, i + INSERT_CHUNK);
		statements.push(
			db
				.prepare(
					`INSERT INTO marketing_spend (start_date, end_date, channel, amount_minor, label, note, created_by) VALUES ${part.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ')}
					 ON CONFLICT DO NOTHING RETURNING id`
				)
				.bind(...part.flatMap((e) => [e.start_date, e.end_date, e.channel, e.amount_minor, e.label, e.note, userId]))
		);
	}
	const saved = await db.batch<{ id: number }>(statements);
	const added = saved.reduce((n, r) => n + (r.results?.length ?? 0), 0);
	if (added === 0) return { ok: false, error: 'Nothing was added: every row was already entered by the time you confirmed.' };
	return { ok: true, added, preview };
}
