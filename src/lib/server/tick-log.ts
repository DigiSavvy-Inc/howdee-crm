// #810: the stored `last_tick` summary. It is kept to LAST_TICK_MAX characters and must always be
// valid JSON: entries are added whole, in order, while they fit (never a cut through the text),
// each error message is shortened and at most LAST_TICK_ERRORS of them are kept.

export const LAST_TICK_MAX = 500;
export const LAST_TICK_ERRORS = 3;
const ERROR_CHARS = 60;

/** `entries` in priority order (the first ones are kept first). `errors` = job name → message. */
export function lastTickJson(entries: Record<string, unknown>, errors: Record<string, string> = {}, max = LAST_TICK_MAX): string {
	const errorList = Object.entries(errors);
	const bounded: Record<string, unknown> = {};
	if (errorList.length) {
		bounded.errors = Object.fromEntries(errorList.slice(0, LAST_TICK_ERRORS).map(([k, v]) => [k.slice(0, 40), String(v ?? '').slice(0, ERROR_CHARS)]));
		if (errorList.length > LAST_TICK_ERRORS) bounded.errors_more = errorList.length - LAST_TICK_ERRORS;
	}
	const ordered: [string, unknown][] = [];
	const [first, ...rest] = Object.entries(entries);
	// The first entry (the skipped-sends marker when there is one) leads, then the errors.
	if (first) ordered.push(first);
	ordered.push(...Object.entries(bounded), ...rest);
	const out: Record<string, unknown> = {};
	for (const [k, v] of ordered) {
		if (v === undefined) continue;
		out[k] = v;
		if (JSON.stringify(out).length > max) delete out[k];
	}
	return JSON.stringify(out);
}
