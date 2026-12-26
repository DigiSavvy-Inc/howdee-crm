// #907: an editor posts `loaded_from`, the record its content was loaded from ('new' = none), next to
// the record it is about to write. When the two differ, one record's content would be written (or sent)
// as another, so the save or send is refused. The page itself never gets there ($lib/open-record); this
// is the second, independent check. Pure reading: imports nothing that sends or schedules.
import { draftForKey } from './draft-key';

/** `same`: the content belongs to the target. `other`: it doesn't. `unknown`: the page didn't say
 *  (it was open since before #907) and there is a target it could be mixed up with. */
export type LoadedFrom = { is: 'same' | 'other' | 'unknown'; from: number };

/** `target` = the record about to be written, 0 = a new one. */
export function loadedFrom(data: FormData, target: number): LoadedFrom {
	const raw = data.get('loaded_from');
	if (raw === null) return { is: target ? 'unknown' : 'same', from: 0 };
	const from = raw === 'new' ? 0 : Number(raw);
	if (!Number.isInteger(from) || from < 0 || (from === 0 && raw !== 'new')) return { is: 'other', from: 0 };
	return { is: from === target ? 'same' : 'other', from };
}

const named = (id: number) => (id ? `draft #${id}` : 'a new email');

export const mixedUpMessage = (from: number, target: number): string =>
	`Nothing was saved, scheduled or sent: this page shows ${named(from)}, but it would have been used as ${named(target)}. What you typed is still here. Copy what you need, then open the draft again from Campaigns.`;

export const unknownDraftMessage = (target: number, direct = false): string =>
	`Nothing was scheduled or sent: this page has been open since before an update, so it can't be sure that it shows draft #${target}. ${
		direct ? 'Choose Campaign, then press' : 'Press'
	} Save draft first: your work is kept as its own draft and opens again.`;

/** Send, Schedule, Send test and a 1:1 send: why it is refused, or null to go on. */
export function draftMixUp(data: FormData, direct = false): string | null {
	const target = Number(data.get('draft_id')) || 0;
	const loaded = loadedFrom(data, target);
	if (loaded.is === 'other') return mixedUpMessage(loaded.from, target);
	return loaded.is === 'unknown' ? unknownDraftMessage(target, direct) : null;
}

/** Goes with every mix-up refusal, so the page keeps telling the two apart: the refused target never
 *  becomes "this page's draft", and pressing again is refused again. */
export const mixedUpIds = (data: FormData): { from: number; target: number } => {
	const target = Number(data.get('draft_id')) || 0;
	return { from: loadedFrom(data, target).from, target };
};

export const HELD_STALE_MESSAGE =
	"Not saved: this page has been open since before an update, so it can't be sure which draft it shows, and this draft is on hold. What you typed is still here. Copy what you need, then open the draft again from Campaigns.";

export type SaveTarget = { draftId: number; error?: undefined; separate?: number } | { error: string };

/**
 * Save draft: the draft to write (0 = a new one). A page that can't say where its content came from
 * never writes over the draft in its address: its work is saved as its own new draft (`separate` =
 * the one left alone), so nothing is lost and nothing is overwritten. Only an ordinary draft gets such
 * a copy: a copy of a scheduled or sent campaign could be sent twice, and one of a held draft would
 * get around the hold. (A draft that isn't one any more is refused by the save itself.) `key` = the
 * page's draft key (#904): when it made this very draft, or an earlier copy, that is the one.
 */
export async function saveTarget(db: D1Database, data: FormData, key: string | null): Promise<SaveTarget> {
	const target = Number(data.get('draft_id')) || 0;
	const loaded = loadedFrom(data, target);
	if (loaded.is === 'other') return { error: mixedUpMessage(loaded.from, target) };
	const keyed = key && (!target || loaded.is === 'unknown') ? ((await draftForKey(db, key)) ?? 0) : 0;
	if (loaded.is === 'same') return { draftId: target || keyed };
	if (keyed === target) return { draftId: target };
	const row = await db.prepare('SELECT status, held_at FROM campaigns WHERE id = ?').bind(target).first<{ status: string; held_at: string | null }>();
	if (row?.status !== 'draft') return { draftId: target };
	if (row.held_at) return { error: HELD_STALE_MESSAGE };
	return { draftId: keyed, separate: target };
}

/**
 * Save on a template or hosted page: why it is refused, or null. `is` = the word for it, `name` = the
 * stored name. A page that can't say is allowed when `sure`: what it posted still identifies the record.
 */
export function recordMixUp(data: FormData, target: number, is: string, name: string, sure: boolean, how: string): string | null {
	const loaded = loadedFrom(data, target);
	if (loaded.is === 'same') return null;
	if (loaded.is === 'other') {
		return `Not saved: this page shows another ${is}, but it would have been saved over “${name}”. Nothing was changed and what you typed is still here. Copy what you need, then open the ${is} again.`;
	}
	return sure
		? null
		: `Not saved: this page has been open since before an update, so it can't be sure that it shows “${name}”. Nothing was changed and what you typed is still here. If it is “${name}”, ${how}, press Save, reload the page and change it again. If it isn't, copy what you need and open the right ${is}.`;
}
