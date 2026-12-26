// Reports → Marketing spend (#880), admins only (load and every action). List, add, edit and delete
// spend entries, and load a CSV after a preview. Nothing here sends, schedules or enrolls; only
// `marketing_spend` is written. Rules: docs/reports.md → Marketing spend and return on spend.
import { error, fail, type Actions } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { getDB } from '$lib/server/db';
import { SPEND_LIMITS } from '$lib/marketing-spend';
import {
	createSpend,
	deleteSpend,
	importSpendCsv,
	listSpend,
	previewSpendCsv,
	spendChannels,
	updateSpend,
	type SpendFields
} from '$lib/server/marketing-spend';
import { sourceName } from '$lib/server/reports/attribution';

function requireAdmin(event: { locals: App.Locals }): number | null {
	const user = event.locals?.user ?? null;
	if (user?.role !== 'admin') throw error(403, 'Admins only.');
	return typeof user.id === 'number' ? user.id : null;
}

export const load: PageServerLoad = async (event) => {
	requireAdmin(event);
	const db = getDB(event);
	const [entries, channels] = await Promise.all([listSpend(db), spendChannels(db)]);
	const labelOf = new Map(channels.map((c) => [c.value, c.label]));
	return {
		entries: entries.map((e) => ({ ...e, channelLabel: labelOf.get(e.channel) ?? sourceName(e.channel) })),
		channels
	};
};

/** The form's channel: the picked source, or the typed one when "Another channel" is picked. */
function channelOf(data: FormData): string {
	const picked = String(data.get('channel') ?? '');
	return picked === '__other' ? String(data.get('channel_other') ?? '') : picked;
}

function fieldsOf(data: FormData): SpendFields {
	return {
		start_date: data.get('start_date'),
		end_date: data.get('end_date'),
		channel: channelOf(data),
		exactChannel: data.get('channel') !== '__other',
		amount: data.get('amount'),
		label: data.get('label'),
		note: data.get('note')
	};
}

/** The CSV text: an uploaded file wins over the pasted text. */
async function csvText(data: FormData): Promise<{ text: string } | { error: string }> {
	const file = data.get('file');
	if (file && typeof file === 'object' && 'size' in file && file.size > 0) {
		if (file.size > SPEND_LIMITS.csvBytes) return { error: 'The file is larger than 200 KB. Split it into smaller files.' };
		return { text: await file.text() };
	}
	const text = String(data.get('csv') ?? '');
	if (!text.trim()) return { error: 'Paste the rows or choose a CSV file first.' };
	return { text };
}

export const actions: Actions = {
	add: async (event) => {
		const userId = requireAdmin(event);
		const data = await event.request.formData();
		const res = await createSpend(getDB(event), fieldsOf(data), userId);
		if (!res.ok) return fail(res.status, { op: 'add', error: res.error });
		return { op: 'add', ok: 'Entry added.' };
	},
	edit: async (event) => {
		const userId = requireAdmin(event);
		const data = await event.request.formData();
		const id = Number(data.get('id'));
		const res = await updateSpend(getDB(event), id, fieldsOf(data), userId);
		if (!res.ok) return fail(res.status, { op: 'edit', id, error: res.error });
		return { op: 'edit', id, ok: 'Entry saved.' };
	},
	delete: async (event) => {
		requireAdmin(event);
		const data = await event.request.formData();
		const id = Number(data.get('id'));
		const gone = await deleteSpend(getDB(event), id);
		if (!gone) return fail(404, { op: 'delete', id, error: 'That entry no longer exists.' });
		return { op: 'delete', ok: 'Entry deleted.' };
	},
	preview: async (event) => {
		requireAdmin(event);
		const data = await event.request.formData();
		const csv = await csvText(data);
		if ('error' in csv) return fail(400, { op: 'csv', error: csv.error });
		const preview = await previewSpendCsv(getDB(event), csv.text);
		// The text goes back too, so a file with a problem can be corrected in the box.
		if ('error' in preview) return fail(400, { op: 'csv', error: preview.error, csv: csv.text });
		return { op: 'csv', preview, csv: csv.text };
	},
	import: async (event) => {
		const userId = requireAdmin(event);
		const data = await event.request.formData();
		if (data.get('confirm') !== '1') return fail(400, { op: 'csv', error: 'Preview the file first, then confirm.' });
		const text = String(data.get('csv') ?? '');
		const res = await importSpendCsv(getDB(event), text, String(data.get('expected') ?? ''), userId);
		if (!res.ok) return fail(409, { op: 'csv', error: res.error, ...(res.preview ? { preview: res.preview, csv: text } : {}) });
		const left = res.preview.add - res.added;
		return {
			op: 'csv',
			ok: `Added ${res.added} ${res.added === 1 ? 'entry' : 'entries'}.${left > 0 ? ` ${left} ${left === 1 ? 'was' : 'were'} already entered and skipped.` : ''}`
		};
	}
};
