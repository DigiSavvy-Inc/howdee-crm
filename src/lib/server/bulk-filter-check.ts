// #884: `POST /api/v1/contacts/bulk` acts only on a filter it fully understands. The Contacts
// filter parser quietly drops what it doesn't know (an unknown key, a value it refuses, a key that
// needs another key), which in a bulk action means a wider selection than the caller asked for.
// So every key is read back through the parser and the canonical form (`contactsFilterParams`):
// a key whose value doesn't come back as given is refused, and so is a filter that narrows
// nothing, unless the caller says `all_contacts: true`. No database access.
import { contactsFilterParams, parseContactsFilter } from './contacts-query';

export type FilterCheck = { ok: true; params: URLSearchParams } | { ok: false; error: string };

/** Keys whose value is "on" with `1` (the API also takes `true`). */
const SWITCHES = new Set(['spam', 'never_opened', 'awaiting', 'no_list']);
/** Values that select everybody on that key, so they narrow nothing by themselves. */
const WIDE: Record<string, string> = { status: 'all', archived: 'all' };

export const FILTER_NARROWS_NOTHING =
	'filter narrows nothing, so it would act on every contact. Add a filter, or send "all_contacts": true to act on every contact on purpose.';

function valueText(key: string, v: unknown): string | { error: string } {
	if (typeof v === 'string') return v.trim();
	if (typeof v === 'number' && Number.isFinite(v)) return String(v);
	if (typeof v === 'boolean') {
		if (v && (SWITCHES.has(key) || key === 'archived')) return '1';
		return { error: `filter.${key}: ${v ? 'true' : 'false'} is not a value this filter takes${v ? '' : '; leave the key out instead'}.` };
	}
	if (Array.isArray(v) || (v !== null && typeof v === 'object')) return { error: `filter.${key} must be text or a number, not a list or an object.` };
	return { error: `filter.${key} must be text or a number.` };
}

/** Same meaning when the canonical form reorders a list value (`cm`: conditions, `tier`: tiers, any order). */
function sameValue(key: string, given: string, canonical: string | undefined): boolean {
	if (canonical === undefined) return false;
	if (canonical === given) return true;
	if (key === 'archived' && canonical === '1') return ['1', 'true', 'archived'].includes(given.toLowerCase());
	if (key === 'cm' || key === 'tier') {
		const norm = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean).sort().join(',');
		return norm(given) === norm(canonical);
	}
	return false;
}

/**
 * Check a bulk request's `filter` object. `allContacts` = the request's explicit
 * `all_contacts: true`. Returns the query params to run, or the first problem (named).
 */
export function checkBulkFilter(filter: Record<string, unknown>, allContacts = false): FilterCheck {
	const params = new URLSearchParams();
	for (const [k, v] of Object.entries(filter)) {
		if (v === null || v === undefined) return { ok: false, error: `filter.${k} has no value; leave the key out instead.` };
		const text = valueText(k, v);
		if (typeof text !== 'string') return { ok: false, error: text.error };
		if (text === '') return { ok: false, error: `filter.${k} is empty; leave the key out instead.` };
		params.set(k, text);
	}
	// The API's own default: no `status` means every status.
	const parsed = parseContactsFilter(params, { defaultStatus: 'all' });
	const canonical = contactsFilterParams(parsed);
	for (const [k, given] of [...params.entries()]) {
		// `status` equal to what the parser settled on is understood even when the canonical form
		// leaves it out as a default.
		if (k === 'status' && parsed.status === given) continue;
		if (!sameValue(k, given, canonical[k])) {
			return {
				ok: false,
				error:
					k in canonical || isKnownKey(k)
						? `filter.${k}: “${given.slice(0, 80)}” is not a value this filter accepts, or it needs another filter key with it.`
						: `filter.${k} is not a Contacts filter.`
			};
		}
	}
	const narrows = [...params.entries()].some(([k, v]) => WIDE[k] !== v);
	if (!narrows && !allContacts) return { ok: false, error: FILTER_NARROWS_NOTHING };
	return { ok: true, params };
}

/** A key the Contacts filter knows (`parseContactsFilter` reads these). */
function isKnownKey(k: string): boolean {
	return KNOWN_KEYS.has(k);
}

const KNOWN_KEYS = new Set([
	'q', 'status', 'source', 'company', 'company_id', 'added_from', 'added_to', 'in', 'notin', 'visited',
	'visited_days', 'site', 'has_company', 'cm', 'tier', 'opened_days', 'never_opened', 'opened_n',
	'opened_of', 'pipeline', 'archived', 'bounced', 'spam', 'campaign', 'campaign_who', 'hygiene',
	'unsub_from', 'cooled_days', 'awaiting', 'awaiting_days', 'no_list', 'topic_out', 'created_days',
	'form', 'form_days', 'score', 'band'
]);
