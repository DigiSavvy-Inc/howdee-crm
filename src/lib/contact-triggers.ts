// #808: the start triggers about the contact itself — "Contact is added", "Tag is removed",
// "Contact replies", "Field changes" and "Date arrives". Universal (no server imports): the config
// stored in `automation_triggers.trigger_config`, its validation and the one-line summary. Firing
// lives in `src/lib/server/contact-triggers.ts`; the user guide is docs/automation-triggers.md.
//
// Configs (JSON in trigger_config; "Tag is removed" keeps its tag in `trigger_list_id`, like
// "Tag is added", so group merge / delete handle it the same way):
//   contact_added  { added_via: ContactSource[] }         [] = any way in (never `sources`: that key
//                  is the subscription trigger's)
//   replied        { email: 'any' | { campaign_id } | { step_id } }  (a spec: { step_ref })
//   field_changed  { field: string, to: string | null }   null = any real change; '' = changes to
//                  blank; else only a change to this value (trimmed, not case-sensitive). `field`
//                  = a defined custom field key or one of STANDARD_WATCH_FIELDS.
//   date_arrives   { field, relation on|before|after, days, time 'HH:MM', yearly }

import { configEmailIds, isEngagementKind, parseEngagementConfig, type EmailRef } from './engagement-trigger';

export const CONTACT_TRIGGER_KINDS = ['contact_added', 'tag_removed', 'replied', 'field_changed', 'date_arrives'] as const;
export type ContactTriggerKind = (typeof CONTACT_TRIGGER_KINDS)[number];

/** How a contact came into the CRM (`contacts.added_via`). */
export const CONTACT_SOURCES = [
	{ value: 'form', label: 'A form', help: 'a hosted form or the form webhook' },
	{ value: 'import', label: 'An import', help: 'a CSV import' },
	{ value: 'api', label: 'The API', help: 'the Data API or the contact upsert API' },
	{ value: 'manual', label: 'By hand', help: 'Add contacts on the Contacts page' },
	{ value: 'integration', label: 'An integration', help: 'for example Luma event sign-ups' }
] as const;
export type ContactSource = (typeof CONTACT_SOURCES)[number]['value'];

export function isContactSource(v: unknown): v is ContactSource {
	return CONTACT_SOURCES.some((s) => s.value === v);
}

/** `contacts.added_via` of a contact the in-app assistant created. Not a choice: "Contact is
 *  added" never starts these contacts, whatever its source filter (the assistant never causes an
 *  enrollment). */
export const ASSISTANT_ADDED_VIA = 'assistant';

/** #808: the standard contact fields "Field changes" may watch, besides custom fields. Email and
 *  the subscription status are left out on purpose (they have their own triggers and rules). The
 *  `contact:` keys can't clash with a custom field key in practice; `phone` is the built-in
 *  custom field the contact page and forms write. */
export const STANDARD_WATCH_FIELDS: readonly { key: string; label: string; column?: 'first_name' | 'last_name' | 'name' | 'company' }[] = [
	{ key: 'contact:first_name', label: 'First name', column: 'first_name' },
	{ key: 'contact:last_name', label: 'Last name', column: 'last_name' },
	{ key: 'contact:name', label: 'Full name', column: 'name' },
	{ key: 'contact:company', label: 'Company', column: 'company' },
	{ key: 'phone', label: 'Phone' }
];
export function isStandardWatchField(key: string): boolean {
	return STANDARD_WATCH_FIELDS.some((f) => f.key === key);
}
/** Keys "Field changes" never watches, even if a custom field has that key. */
export const UNWATCHABLE_FIELDS: readonly string[] = ['email', 'subscribed', 'contact:email', 'contact:subscribed'];

export type ContactAddedConfig = { added_via: ContactSource[] };
export type ReplyTriggerConfig = { email: EmailRef };
export type FieldChangedConfig = { field: string; to: string | null };
export type DateRelation = 'on' | 'before' | 'after';
export type DateTriggerConfig = { field: string; relation: DateRelation; days: number; time: string; yearly: boolean };

export const DATE_DAYS_MAX = 3650;
export const DEFAULT_DATE_TIME = '09:00';
const FIELD_MAX = 50;
const VALUE_MAX = 300;

export function isContactTriggerKind(type: unknown): type is ContactTriggerKind {
	return (CONTACT_TRIGGER_KINDS as readonly unknown[]).includes(type);
}

/** The kinds whose settings live in `trigger_config` (all but tag_removed). */
export function usesContactConfig(type: unknown): boolean {
	return type === 'contact_added' || type === 'replied' || type === 'field_changed' || type === 'date_arrives';
}

type Result<T> = { ok: true; config: T } | { ok: false; error: string };

function positiveInt(v: unknown): number | null {
	const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
	return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null;
}

function cleanField(v: unknown): string {
	return typeof v === 'string' ? v.trim().slice(0, FIELD_MAX) : '';
}

/** 'H:MM' / 'HH:MM' → 'HH:MM', or null. */
export function cleanTime(v: unknown): string | null {
	const m = /^(\d{1,2}):(\d{2})$/.exec(String(v ?? '').trim());
	if (!m) return null;
	const h = Number(m[1]);
	const mi = Number(m[2]);
	if (h > 23 || mi > 59) return null;
	return `${String(h).padStart(2, '0')}:${m[2]}`;
}

export function normalizeContactAdded(raw: Record<string, unknown> | null | undefined): Result<ContactAddedConfig> {
	const src = raw && typeof raw === 'object' ? raw : {};
	// `sources` is the subscription trigger's key: refuse it here rather than read it as "any way".
	if (src.sources !== undefined && src.added_via === undefined) return { ok: false, error: 'Use added_via (not sources) to choose how the contact came in.' };
	const list = src.added_via ?? [];
	if (!Array.isArray(list)) return { ok: false, error: 'added_via must be a list.' };
	const sources: ContactSource[] = [];
	for (const s of list) {
		if (s === 'any') continue;
		if (!isContactSource(s)) return { ok: false, error: `Unknown source “${String(s).slice(0, 40)}”. Use ${CONTACT_SOURCES.map((x) => x.value).join(', ')}.` };
		if (!sources.includes(s)) sources.push(s);
	}
	return { ok: true, config: { added_via: sources } };
}

export function normalizeReplyTrigger(raw: Record<string, unknown> | null | undefined, opts: { allowRefs?: boolean } = {}): Result<ReplyTriggerConfig> {
	const src = raw && typeof raw === 'object' ? raw : {};
	const e = src.email;
	if (e === undefined || e === null || e === 'any') return { ok: true, config: { email: 'any' } };
	if (typeof e === 'object') {
		const o = e as Record<string, unknown>;
		if (o.campaign_id !== undefined) {
			const id = positiveInt(o.campaign_id);
			if (id) return { ok: true, config: { email: { campaign_id: id } } };
		} else if (o.step_id !== undefined) {
			const id = positiveInt(o.step_id);
			if (id) return { ok: true, config: { email: { step_id: id } } };
		} else if (opts.allowRefs && typeof o.step_ref === 'string' && o.step_ref.trim()) {
			return { ok: true, config: { email: { step_ref: o.step_ref.trim() } } };
		}
	}
	return { ok: false, error: 'Choose “any email”, a campaign or an email step for the reply trigger.' };
}

export function normalizeFieldChanged(raw: Record<string, unknown> | null | undefined): Result<FieldChangedConfig> {
	const src = raw && typeof raw === 'object' ? raw : {};
	const field = cleanField(src.field);
	if (!field) return { ok: false, error: 'Choose the field to watch.' };
	if (/["\\\x00-\x1f]/.test(field)) return { ok: false, error: 'That field name is not valid.' };
	if (UNWATCHABLE_FIELDS.includes(field.toLowerCase())) return { ok: false, error: 'Email and the subscription status have their own triggers. Choose another field.' };
	// null / absent = any real change; '' = changes to blank; else that value.
	const to = src.to === undefined || src.to === null ? null : String(src.to).trim().slice(0, VALUE_MAX);
	return { ok: true, config: { field, to } };
}

export function normalizeDateTrigger(raw: Record<string, unknown> | null | undefined): Result<DateTriggerConfig> {
	const src = raw && typeof raw === 'object' ? raw : {};
	const field = cleanField(src.field);
	if (!field) return { ok: false, error: 'Choose the date field.' };
	if (/["\\\x00-\x1f]/.test(field)) return { ok: false, error: 'That field name is not valid.' };
	const relation = src.relation === undefined || src.relation === null ? 'on' : String(src.relation);
	if (relation !== 'on' && relation !== 'before' && relation !== 'after') return { ok: false, error: 'Choose on the day, days before or days after.' };
	let days = 0;
	if (relation !== 'on') {
		const n = typeof src.days === 'string' ? Number(src.days) : src.days;
		if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > DATE_DAYS_MAX) {
			return { ok: false, error: `Days must be a whole number from 1 to ${DATE_DAYS_MAX}.` };
		}
		days = n;
	}
	// Absent = the default; given but blank (a cleared time field) is a mistake, not 09:00.
	const time = src.time === undefined || src.time === null ? DEFAULT_DATE_TIME : cleanTime(src.time);
	if (!time) return { ok: false, error: String(src.time ?? '').trim() === '' ? 'Set the time of day.' : 'Time of day must look like 09:00.' };
	const yearly = src.yearly === true || src.yearly === 'true' || src.yearly === 1 || src.yearly === '1';
	return { ok: true, config: { field, relation, days, time, yearly } };
}

function parseJson(json: string | null | undefined): Record<string, unknown> | null {
	if (!json) return null;
	try {
		const v = JSON.parse(json);
		return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
	} catch {
		return null;
	}
}

/** Stored JSON → config; junk reads as the defaults (any source / any email). */
export function parseContactAdded(json: string | null | undefined): ContactAddedConfig {
	const r = normalizeContactAdded(parseJson(json));
	return r.ok ? r.config : { added_via: [] };
}
export function parseReplyTrigger(json: string | null | undefined, opts: { allowRefs?: boolean } = {}): ReplyTriggerConfig {
	const r = normalizeReplyTrigger(parseJson(json), opts);
	return r.ok ? r.config : { email: 'any' };
}
/** Null when the stored config has no usable field (such a trigger never fires). */
export function parseFieldChanged(json: string | null | undefined): FieldChangedConfig | null {
	const r = normalizeFieldChanged(parseJson(json));
	return r.ok ? r.config : null;
}
export function parseDateTrigger(json: string | null | undefined): DateTriggerConfig | null {
	const r = normalizeDateTrigger(parseJson(json));
	return r.ok ? r.config : null;
}

/** Does a field change match? Real changes only (before ≠ after, compared as trimmed text). With
 *  `to` set ('' = blank), only a change to that value, compared trimmed and not case-sensitive,
 *  and only when the old value did not already match it. */
export function fieldChangeMatches(cfg: FieldChangedConfig, before: unknown, after: unknown): boolean {
	const b = before === undefined || before === null ? '' : String(before).trim();
	const a = after === undefined || after === null ? '' : String(after).trim();
	if (a === b) return false;
	if (cfg.to === null) return true;
	const want = cfg.to.trim().toLowerCase();
	return a.toLowerCase() === want && b.toLowerCase() !== want;
}

/** The keys whose value differs between two meta objects (a removed key changes to ''). */
export function changedKeys(before: Record<string, unknown>, after: Record<string, unknown>): { key: string; from: unknown; to: unknown }[] {
	const out: { key: string; from: unknown; to: unknown }[] = [];
	const text = (v: unknown) => (v === undefined || v === null ? '' : String(v).trim());
	for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
		if (text(before[key]) !== text(after[key])) out.push({ key, from: before[key] ?? null, to: after[key] ?? null });
	}
	return out;
}

/** A stored date value → [y, m, d], or null (YYYY-MM-DD, an ISO date-time's date part). */
export function dateParts(value: unknown): [number, number, number] | null {
	const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(String(value ?? '').trim());
	if (!m) return null;
	const y = Number(m[1]);
	const mo = Number(m[2]);
	const d = Number(m[3]);
	const probe = new Date(Date.UTC(y, mo - 1, d, 12));
	if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return null;
	return [y, mo, d];
}

/** 'YYYY-MM-DD' shifted by n calendar days. */
export function shiftDate(ymd: string, n: number): string {
	const [y, m, d] = ymd.split('-').map(Number);
	const t = new Date(Date.UTC(y, m - 1, d, 12));
	t.setUTCDate(t.getUTCDate() + n);
	return t.toISOString().slice(0, 10);
}

/** The signed day shift from the field's date to the day the trigger fires. */
export function dateShift(cfg: DateTriggerConfig): number {
	return cfg.relation === 'before' ? -cfg.days : cfg.relation === 'after' ? cfg.days : 0;
}

/** The field's date in `year` for a yearly trigger: Feb 29 becomes Feb 28 in other years. */
export function anniversary(parts: [number, number, number], year: number): string {
	const [, m, d] = parts;
	const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
	const day = m === 2 && d === 29 && !leap ? 28 : d;
	return `${year}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** The occurrence a stored field value fires for on local fire day `day` ('YYYY-MM-DD'), or
 *  null when it doesn't fire that day. The occurrence is what a fire is recorded under: the year
 *  of the date it is for (every year), or '' (once), so correcting the date after it fired never
 *  fires it again that year (or ever, for a one-time trigger). Every year: 29 February is the
 *  28th in other years, and a date in the future (a year after this one) never fires early. */
export function occurrenceOn(cfg: DateTriggerConfig, value: unknown, day: string): string | null {
	const parts = dateParts(value);
	if (!parts) return null;
	const fieldDay = shiftDate(day, -dateShift(cfg));
	if (!cfg.yearly) {
		const exact = `${parts[0]}-${String(parts[1]).padStart(2, '0')}-${String(parts[2]).padStart(2, '0')}`;
		return exact === fieldDay ? '' : null;
	}
	const year = Number(fieldDay.slice(0, 4));
	if (year < parts[0]) return null;
	return anniversary(parts, year) === fieldDay ? String(year) : null;
}

/** The stored-value keys that can fire on any of `days` (SQL prefilter): the field dates (once)
 *  or their 'MM-DD' (every year, plus '02-29' when a non-leap year's 28 February is in it). */
export function dateKeysFor(cfg: DateTriggerConfig, days: string[]): string[] {
	const shift = dateShift(cfg);
	const keys = new Set<string>();
	for (const d of days) {
		const fieldDay = shiftDate(d, -shift);
		if (!cfg.yearly) keys.add(fieldDay);
		else {
			keys.add(fieldDay.slice(5));
			const y = Number(fieldDay.slice(0, 4));
			const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
			if (fieldDay.slice(5) === '02-28' && !leap) keys.add('02-29');
		}
	}
	return [...keys];
}

// ── Plain words ────────────────────────────────────────────────────────────────────────────

export function contactAddedText(cfg: ContactAddedConfig): string {
	if (!cfg.added_via.length) return 'When a contact is added';
	const words = cfg.added_via.map((s) => CONTACT_SOURCES.find((x) => x.value === s)?.label.toLowerCase() ?? s);
	return `When a contact is added through ${words.join(' or ')}`;
}

export function replyTriggerText(cfg: ReplyTriggerConfig, names: { campaign: (id: number) => string | null; step: (id: number) => string | null }): string {
	const e = cfg.email;
	if (e === 'any') return 'When a contact replies to any email';
	if ('campaign_id' in e) {
		const n = names.campaign(e.campaign_id);
		return `When a contact replies to ${n !== null ? `“${n}”` : '(deleted email)'}`;
	}
	if ('step_id' in e) {
		const n = names.step(e.step_id);
		return `When a contact replies to ${n !== null ? `“${n}”` : '(deleted email step)'}`;
	}
	return `When a contact replies to step “${e.step_ref}”`;
}

export function fieldChangedText(cfg: FieldChangedConfig | null, label: (key: string) => string = (k) => k): string {
	if (!cfg) return 'When a field changes (choose a field)';
	const f = `“${label(cfg.field)}”`;
	if (cfg.to === null) return `When ${f} changes`;
	return cfg.to === '' ? `When ${f} is cleared` : `When ${f} changes to “${cfg.to}”`;
}

export function dateTriggerText(cfg: DateTriggerConfig | null, label: (key: string) => string = (k) => k): string {
	if (!cfg) return 'When a date arrives (choose a date field)';
	const f = `“${label(cfg.field)}”`;
	const day = cfg.days === 1 ? '1 day' : `${cfg.days} days`;
	const when = cfg.relation === 'on' ? `On the day of ${f}` : cfg.relation === 'before' ? `${day} before ${f}` : `${day} after ${f}`;
	return `${when} at ${cfg.time}${cfg.yearly ? ', every year' : ''}`;
}

export function tagRemovedText(tagName: string | null | undefined, hasTag: boolean): string {
	if (!hasTag) return 'When a tag is removed (choose a tag)';
	return tagName ? `When tag “${tagName}” is removed` : 'When a tag is removed (deleted tag)';
}

/** #808: the campaign / step ids a trigger config names: the engagement kinds and "Contact
 *  replies" (same `email` shape). Null for every other kind. */
export function triggerConfigEmailIds(type: string, json: string | null): { campaigns: number[]; steps: number[] } | null {
	if (isEngagementKind(type)) return configEmailIds(parseEngagementConfig(type, json));
	if (type !== 'replied') return null;
	const e = parseReplyTrigger(json).email;
	if (e === 'any' || 'step_ref' in e) return { campaigns: [], steps: [] };
	return 'campaign_id' in e ? { campaigns: [e.campaign_id], steps: [] } : { campaigns: [], steps: [e.step_id] };
}

