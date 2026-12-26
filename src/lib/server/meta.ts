/** Serialize a contact's custom-field meta to JSON within a size cap — by dropping the
 *  largest values until it fits, never by slicing the JSON string (a sliced string is
 *  invalid JSON: the next parse would throw and silently wipe every field).
 *  #884: a save over stored fields uses `fitMeta`, which never drops a stored field. */
export function safeMetaJson(meta: Record<string, unknown>, cap = 8000): string | null {
	return fitMeta({}, meta, cap).json;
}

/** #884: a contact's stored meta as an object; `{}` when empty, `null` when it can't be read
 *  (a save must then not overwrite it, or every stored field would be lost). */
export function parseStoredMeta(raw: string | null | undefined): Record<string, unknown> | null {
	if (raw == null || raw.trim() === '') return {};
	try {
		const v: unknown = JSON.parse(raw);
		return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

/** #884: what a log row or a result says when custom fields could not be saved. */
export function droppedFieldsNote(keys: string[], opts: { sentence?: boolean } = {}): string {
	const shown = keys.slice(0, 5).map((k) => k.slice(0, 50)).join(', ');
	const text = `custom fields not saved, the contact's fields are full: ${shown}${keys.length > 5 ? ` and ${keys.length - 5} more` : ''}`;
	return opts.sentence ? `${text[0].toUpperCase()}${text.slice(1)}.` : text;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * #884: fit `next` (the stored fields with this save's changes applied) within `cap`. Only what is
 * coming in is ever left out: a value this save adds or changes goes back to its stored value
 * (or away, when it is new), largest first, until it fits. A stored field is never dropped.
 * `dropped` = the keys whose new value was not saved. Removing a field always fits.
 */
export function fitMeta(
	stored: Record<string, unknown>,
	next: Record<string, unknown>,
	cap = 8000
): { json: string | null; dropped: string[] } {
	const out: Record<string, unknown> = { ...next };
	const dropped: string[] = [];
	const changed = Object.keys(out).filter((k) => !(k in stored) || !same(stored[k], out[k]));
	let json = JSON.stringify(out);
	while (json.length > cap && changed.length) {
		// Revert the incoming value contributing the most bytes.
		let at = 0;
		let biggest = -1;
		changed.forEach((k, i) => {
			const len = JSON.stringify(out[k])?.length ?? 0;
			if (len > biggest) {
				biggest = len;
				at = i;
			}
		});
		const [k] = changed.splice(at, 1);
		if (k in stored) out[k] = stored[k];
		else delete out[k];
		dropped.push(k);
		json = JSON.stringify(out);
	}
	return { json: Object.keys(out).length ? json : null, dropped };
}
