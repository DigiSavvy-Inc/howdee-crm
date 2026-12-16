// #810: three action steps: Notify someone, Update a field, Send a webhook. Universal (no
// server imports): the config each stores as JSON in `automation_steps.action_config`, its
// checks, and the words the builder, the timeline and the assistant use. The engine side lives
// in `src/lib/server/automation-actions.ts`, the save checks in `automation-action-config.ts`.
//
// Docs: docs/automation-actions.md.

import { webhookUrlProblem } from './webhook-url';
import { isFormProtectedKey } from './custom-fields';

// ── Notify someone ──────────────────────────────────────────────────────────────────────────

export const NOTIFY_LIMITS = { users: 20, emails: 10, subject: 200, body: 5000 } as const;
/** Notify emails per automation: at most this many a minute and a day (the rest wait), and at
 *  most `perTick` in one engine run (the rest run on the next one). */
export const NOTIFY_RATE = { perMinute: 60, perDay: 500, perTick: 20 } as const;

/** An email to team members (`user_ids`) and, from an admin only, addresses outside the team
 *  (`emails`: a typed address that is a team member's is stored as that member's id instead).
 *  Subject and body (Markdown) may use the contact's merge tags. `admin_saved` is written by the
 *  save check only (never taken from input): the outside addresses go out only while it is set. */
export type NotifyConfig = { user_ids: number[]; emails: string[]; subject: string; body: string; admin_saved?: boolean };

/** A team member as the notify words need them: their id and their verified address (see
 *  `notifyPeople`: active users whose address is confirmed; anyone else has `email` null). */
export type NotifyPerson = { id: number; email: string | null };

const EMAIL_RE = /^[^\s@,<>"]+@[^\s@,<>"]+\.[^\s@,<>"]+$/;

export const NOTIFY_OUTSIDE_ADMIN_ONLY =
	'Only an admin can add an address that does not belong to a team member, and only in the builder. Choose team members instead.';
/** A notify step with an outside address is an admin-only step, like a webhook step. */
export const NOTIFY_OUTSIDE_STEP_ADMIN_ONLY =
	'Only admins can change, move, copy or delete a Notify someone step that emails an address outside your team.';
/** A non-admin copying an admin-only step inside an automation that is live. */
export const ASK_ADMIN_TO_COPY = 'Ask an admin to copy this step.';

/** Whether a stored notify step names an address outside the team (its typed list: team
 *  members' addresses are stored as user ids). */
export function notifyHasOutside(json: string | null | undefined): boolean {
	const v = parseJson(json);
	return !!v && Array.isArray(v.emails) && v.emails.some((e) => String(e ?? '').trim());
}

/** #810: steps only an admin in the builder may change, move, copy, delete or restore: a webhook
 *  step (an empty cleared copy excepted: anyone may delete it) and a notify step with an outside
 *  address. Returns the refusal, or null. */
export function adminOnlyStepError(s: { action_kind: string | null; action_config?: string | null }): string | null {
	if (s.action_kind === 'webhook') return WEBHOOK_ADMIN_ONLY;
	if (s.action_kind === 'notify' && notifyHasOutside(s.action_config)) return NOTIFY_OUTSIDE_STEP_ADMIN_ONLY;
	return null;
}

/** #812: `allowEmpty` = no recipient yet, only for a step created unfinished (a template draft
 *  whose team member is still to choose); saving it later needs one. */
export function normalizeNotify(raw: unknown, opts: { allowEmpty?: boolean } = {}): { ok: true; value: NotifyConfig } | { ok: false; error: string } {
	const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
	const ids = Array.isArray(r.user_ids) ? r.user_ids : [];
	const user_ids = [...new Set(ids.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0))];
	if (ids.some((v) => !(Number.isInteger(Number(v)) && Number(v) > 0))) return { ok: false, error: 'Team members are given by their user id.' };
	const rawEmails = Array.isArray(r.emails) ? r.emails : typeof r.emails === 'string' ? r.emails.split(/[\s,;]+/) : [];
	const emails: string[] = [];
	for (const e of rawEmails) {
		const v = String(e ?? '').trim().toLowerCase();
		if (!v) continue;
		if (!EMAIL_RE.test(v) || v.length > 254) return { ok: false, error: `“${v.slice(0, 80)}” isn't an email address.` };
		if (!emails.includes(v)) emails.push(v);
	}
	if (user_ids.length > NOTIFY_LIMITS.users) return { ok: false, error: `Choose at most ${NOTIFY_LIMITS.users} team members.` };
	if (emails.length > NOTIFY_LIMITS.emails) return { ok: false, error: `Type at most ${NOTIFY_LIMITS.emails} addresses.` };
	if (!user_ids.length && !emails.length && !opts.allowEmpty) return { ok: false, error: 'Choose who to notify: a team member or an address.' };
	const subject = String(r.subject ?? '').trim();
	const body = String(r.body ?? '').trim();
	if (!subject) return { ok: false, error: 'Give the notification a subject.' };
	if (subject.length > NOTIFY_LIMITS.subject) return { ok: false, error: `The subject is at most ${NOTIFY_LIMITS.subject} characters.` };
	if (body.length > NOTIFY_LIMITS.body) return { ok: false, error: `The message is at most ${NOTIFY_LIMITS.body} characters.` };
	return { ok: true, value: { user_ids, emails, subject, body } };
}

/** Every address a notify step names, in order: the chosen team members' addresses, then the
 *  typed ones. `team` = the address belongs to a team member. A chosen member who is gone or has
 *  no address adds nothing. */
export function notifyAddresses(c: NotifyConfig, people: NotifyPerson[]): { email: string; team: boolean }[] {
	const teamEmails = new Set(people.map((p) => (p.email ?? '').trim().toLowerCase()).filter(Boolean));
	const out: { email: string; team: boolean }[] = [];
	const add = (email: string, team: boolean) => {
		if (email && !out.some((x) => x.email === email)) out.push({ email, team });
	};
	for (const id of c.user_ids) add((people.find((p) => p.id === id)?.email ?? '').trim().toLowerCase(), true);
	for (const e of c.emails) add(e.toLowerCase(), teamEmails.has(e.toLowerCase()));
	return out;
}

/** The typed addresses that don't belong to a team member. */
export function notifyOutsideAddresses(c: NotifyConfig, people: NotifyPerson[]): string[] {
	return notifyAddresses(c, people)
		.filter((a) => !a.team)
		.map((a) => a.email);
}

/** "a, b, c and 2 more" (every address when `max` is omitted). */
export function addressList(emails: string[], max = Infinity): string {
	if (!emails.length) return 'no one';
	const shown = emails.slice(0, max);
	const rest = emails.length - shown.length;
	const head = rest > 0 ? shown.join(', ') : shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}` : shown[0];
	return rest > 0 ? `${head} and ${rest} more` : head;
}

/** Who a notify step emails, in words. "the team" only when every address is a team member's;
 *  otherwise "email to" and the addresses. `max` shortens the list (the canvas shows 3). */
export function notifyWho(c: NotifyConfig, people: NotifyPerson[], max = Infinity): string {
	// #812: a step created with no recipient yet (a template draft): the operator chooses.
	if (!c.user_ids.length && !c.emails.length) return NOTIFY_CHOOSE_TEXT;
	const all = notifyAddresses(c, people);
	const list = addressList(
		all.map((a) => a.email),
		max
	);
	if (!all.length) return 'Notify: no one with an address yet';
	return all.every((a) => a.team) ? `Notify the team: ${list}` : `Email to ${list}`;
}

/** The step's title. Without `people` (no team list to hand) the chosen members are counted. */
export const NOTIFY_CHOOSE_TEXT = 'Notify the person you choose';

export function notifyTitle(c: NotifyConfig | null, people?: NotifyPerson[], max = 3): string {
	if (!c) return 'Notify someone';
	if (!c.user_ids.length && !c.emails.length) return `${NOTIFY_CHOOSE_TEXT} · ${c.subject}`;
	if (people) return `${notifyWho(c, people, max)} · ${c.subject}`;
	const parts: string[] = [];
	if (c.user_ids.length) parts.push(`${c.user_ids.length} team member${c.user_ids.length === 1 ? '' : 's'}`);
	if (c.emails.length) parts.push(addressList(c.emails, max));
	return `Email to ${parts.join(' and ')} · ${c.subject}`;
}

// ── Update a field ──────────────────────────────────────────────────────────────────────────

/** Contact fields the step may write besides defined custom fields. Email and subscription
 *  status are never among them. `phone` is the custom field key the forms write. */
export const STANDARD_UPDATE_FIELDS = [
	{ key: 'first_name', label: 'First name' },
	{ key: 'last_name', label: 'Last name' },
	{ key: 'company', label: 'Company' },
	{ key: 'phone', label: 'Phone' }
] as const;

/** Keys the step refuses whatever is defined: identity, subscription and keys the app writes,
 *  compared without case, spaces, dashes or underscores (so `E-mail`, `Email_Address` and
 *  `Subscription status` are refused too). */
export const BLOCKED_UPDATE_FIELDS = [
	'email',
	'emailaddress',
	'mail',
	'subscribed',
	'subscription',
	'subscriptionstatus',
	'status',
	'unsubscribed',
	'unsubscribe',
	'confirmpending',
	'archived',
	'archivedat',
	'hygiene',
	'reporturl',
	'trackingoptout'
];
export const BLOCKED_FIELD_ERROR = "This step can't change the email address, the subscription status or a field the app keeps itself.";

const squash = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, '');

/** A key no Update a field step may write (and the field pickers hide). */
export function isBlockedUpdateField(key: string): boolean {
	const k = squash(key);
	return BLOCKED_UPDATE_FIELDS.includes(k) || isFormProtectedKey(key) || isFormProtectedKey(key.toLowerCase());
}

export const UPDATE_FIELD_MODES = ['value', 'today', 'clear'] as const;
export type UpdateFieldMode = (typeof UPDATE_FIELD_MODES)[number];
export const UPDATE_FIELD_VALUE_MAX = 500;

/** `value`: typed text, merge tags allowed ({{first_name}}, {{field:key}}); `today`: today's
 *  date (YYYY-MM-DD in Settings → Timezone); `clear`: empty the field. */
export type UpdateFieldConfig = { field: string; mode: UpdateFieldMode; value?: string };

export function isStandardUpdateField(key: string): boolean {
	return STANDARD_UPDATE_FIELDS.some((f) => f.key === key);
}

export function normalizeUpdateField(raw: unknown): { ok: true; value: UpdateFieldConfig } | { ok: false; error: string } {
	const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
	const field = String(r.field ?? '').trim();
	if (!field) return { ok: false, error: 'Choose the field to update.' };
	if (isBlockedUpdateField(field)) return { ok: false, error: BLOCKED_FIELD_ERROR };
	const mode = String(r.mode ?? 'value') as UpdateFieldMode;
	if (!(UPDATE_FIELD_MODES as readonly string[]).includes(mode)) return { ok: false, error: 'Choose what to set: A value, Today’s date, or Nothing (clear it).' };
	if (mode !== 'value') return { ok: true, value: { field, mode } };
	const value = String(r.value ?? '').trim();
	if (!value) return { ok: false, error: 'Type the value to set, or choose Nothing (clear it).' };
	if (value.length > UPDATE_FIELD_VALUE_MAX) return { ok: false, error: `The value is at most ${UPDATE_FIELD_VALUE_MAX} characters.` };
	return { ok: true, value: { field, mode, value } };
}

export function hasMergeTag(s: string): boolean {
	return /\{\{[^}]+\}\}/.test(s);
}

/** The field's name in words: its label, "(archived)" after an archived custom field. */
export function updateFieldName(key: string, label?: string | null, archived?: boolean): string {
	const name = label || STANDARD_UPDATE_FIELDS.find((f) => f.key === key)?.label || key;
	return archived ? `${name} (archived)` : name;
}

export function updateFieldTitle(c: UpdateFieldConfig | null, label?: string | null, archived?: boolean): string {
	if (!c) return 'Update a field';
	const name = updateFieldName(c.field, label, archived);
	if (c.mode === 'clear') return `Clear “${name}”`;
	if (c.mode === 'today') return `Set “${name}” to today’s date`;
	return `Set “${name}” to “${(c.value ?? '').slice(0, 60)}”`;
}

// ── Send a webhook ──────────────────────────────────────────────────────────────────────────

export const WEBHOOK_TIMEOUT_MS = 10_000;
/** At most this many webhook calls per automation in any 60 seconds; the rest wait. */
export const WEBHOOK_PER_MINUTE = 60;
/** One engine run makes at most this many webhook calls and spends at most this long on them
 *  (a call that could run past it waits for the next run). */
export const WEBHOOK_TICK_BUDGET = { calls: 20, ms: 25_000 } as const;
export const WEBHOOK_SIGNATURE_HEADER = 'X-DSV-Signature';
/** The same on every attempt of one visit of one pass at one step, new for the next visit:
 *  receivers dedupe on it. */
export const WEBHOOK_DELIVERY_HEADER = 'X-DSV-Delivery';
export const webhookDeliveryId = (enrollmentId: number, stepId: number, visit: number) => `${enrollmentId}-${stepId}-${visit}`;
export const WEBHOOK_FIELDS_MAX = 20;
export const WEBHOOK_SECRET_MIN = 16;
export const WEBHOOK_SECRET_MAX = 200;
export const WEBHOOK_ADMIN_ONLY = 'Only admins can add, change, delete or copy a webhook step.';
export const WEBHOOK_RATE_HELD = 'Waiting: this automation made 60 webhook calls in the last minute';
export const WEBHOOK_HOST_RATE_HELD = 'Waiting: 60 webhook calls went to this address in the last minute';
export const WEBHOOK_TICK_HELD = 'Waiting: the webhook calls of this engine run are used up, so it runs on the next one';
export const NOTIFY_RATE_HELD_MINUTE = 'Waiting: this automation sent 60 notify emails in the last minute';
export const NOTIFY_RATE_HELD_DAY = 'Waiting: this automation sent 500 notify emails in the last 24 hours';
export const NOTIFY_TICK_HELD = 'Waiting: the notify emails of this engine run are used up, so it runs on the next one';
/** Every "Waiting" reason a step of this kind writes (released by the step's next run). */
export const STEP_RUN_PENDING = 'Waiting: an earlier try of this step did not finish, so it runs again 5 minutes after that try';
export const ACTION_RATE_HOLDS = [WEBHOOK_RATE_HELD, WEBHOOK_HOST_RATE_HELD, WEBHOOK_TICK_HELD, NOTIFY_RATE_HELD_MINUTE, NOTIFY_RATE_HELD_DAY, NOTIFY_TICK_HELD, STEP_RUN_PENDING];
/** A claim of a step run that never finished may be taken over after this many seconds. */
export const STEP_RUN_RECLAIM_SECONDS = 300;
/** A webhook step copied by someone who may not copy its settings: it keeps its place, unfinished. */
export const WEBHOOK_CLEARED_NOTE = 'A webhook step was copied without its URL, fields or signing secret: only an admin can set them.';

/** What is stored in `action_config`. The secret itself is sealed in `automation_steps.action_secret`
 *  and never read back out (its last 4 characters are in `action_secret_hint`, for admins). */
export type WebhookConfig = {
	url: string;
	/** Contact fields added to the body (standard keys or custom field keys). */
	fields: string[];
	/** On a failed call the pass fails here instead of carrying on. */
	stop_on_failure: boolean;
};

/** What a write sends. `secret`: a new signing secret; '' or null removes it; left out keeps it. */
export type WebhookSpec = {
	url: string;
	fields?: string[];
	stop_on_failure?: boolean;
	secret?: string | null;
};

/** Hosts a webhook may never call: the app's own (its public address and the configured one). */
export type UrlCheckOpts = { ownHosts?: string[] };

/** A host name as compared: lowercased, every trailing dot gone. */
export function bareHost(host: string): string {
	return host.toLowerCase().replace(/\.+$/, '');
}

/** The step's URL check: `webhookUrlProblem` (https, no credentials, no local names, no private
 *  or metadata ranges), no IP literal at all, no port but 443, never the app itself. The name is
 *  compared with every trailing dot removed. Checked on save and again before every call. A
 *  host name that resolves to a private address can't be seen from here (see the docs). */
export function webhookActionUrlProblem(raw: string, opts: UrlCheckOpts = {}): string | null {
	const s = raw.trim();
	let url: URL;
	try {
		url = new URL(s);
	} catch {
		return webhookUrlProblem(s) ?? "That isn't a valid URL.";
	}
	const host = bareHost(url.hostname);
	if (!host) return "That isn't a valid URL.";
	// Recheck with the bare host, so "localhost..." or "box.internal.." can't slip past the names.
	const p = webhookUrlProblem(s) ?? (host.startsWith('[') ? null : webhookUrlProblem(`https://${host}/`));
	if (p) return p;
	if (host.startsWith('[') || host.includes(':') || /^\d+(\.\d+){3}$/.test(host)) return 'Use a host name, not an IP address.';
	if (url.port && url.port !== '443') return 'Use the standard https port (443).';
	const own = (opts.ownHosts ?? []).map(bareHost).filter(Boolean);
	if (own.includes(host)) return "A webhook can't call this app itself.";
	return null;
}

export function webhookSecretProblem(s: string): string | null {
	if (s.length < WEBHOOK_SECRET_MIN || s.length > WEBHOOK_SECRET_MAX) return `A signing secret is ${WEBHOOK_SECRET_MIN} to ${WEBHOOK_SECRET_MAX} characters.`;
	if (!/^[\x21-\x7E]+$/.test(s)) return 'A signing secret has no spaces or special characters.';
	return null;
}

export function normalizeWebhookFields(raw: unknown): { ok: true; value: string[] } | { ok: false; error: string } {
	const list = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : null;
	if (!list) return { ok: false, error: 'The fields to include are a list.' };
	const out: string[] = [];
	for (const v of list) {
		const k = String(v ?? '').trim();
		if (!k) continue;
		// The address is always sent; other blocked keys never are.
		if (['email', 'emailaddress', 'mail'].includes(squash(k))) continue;
		if (isBlockedUpdateField(k)) return { ok: false, error: `“${k}” can't be sent in a webhook.` };
		if (!out.includes(k)) out.push(k);
	}
	if (out.length > WEBHOOK_FIELDS_MAX) return { ok: false, error: `Include at most ${WEBHOOK_FIELDS_MAX} fields.` };
	return { ok: true, value: out };
}

// ── Stored config ───────────────────────────────────────────────────────────────────────────

function parseJson(json: string | null | undefined): Record<string, unknown> | null {
	if (!json) return null;
	try {
		const v = JSON.parse(json);
		return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
	} catch {
		return null;
	}
}

export function parseNotify(json: string | null | undefined, opts: { allowEmpty?: boolean } = {}): NotifyConfig | null {
	const v = parseJson(json);
	const n = normalizeNotify(v, opts);
	return n.ok ? { ...n.value, ...(v?.admin_saved === true ? { admin_saved: true } : {}) } : null;
}

export function parseUpdateField(json: string | null | undefined): UpdateFieldConfig | null {
	const n = normalizeUpdateField(parseJson(json));
	return n.ok ? n.value : null;
}

export function parseWebhook(json: string | null | undefined): WebhookConfig | null {
	const v = parseJson(json);
	if (!v || typeof v.url !== 'string') return null;
	const f = normalizeWebhookFields(v.fields);
	return { url: v.url, fields: f.ok ? f.value : [], stop_on_failure: v.stop_on_failure === true };
}

// ── Words ───────────────────────────────────────────────────────────────────────────────────

export function webhookHost(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return url.slice(0, 60);
	}
}

export function webhookTitle(c: Pick<WebhookConfig, 'url'> | null): string {
	return c ? `Send a webhook to ${webhookHost(c.url)}` : 'Send a webhook';
}

/** Stored decision labels (automation_branch_hits + the timeline). Done labels start with
 *  `notified `, `field updated` or `webhook sent` (the per-step stats count those). */
export const notifiedLabel = (emails: string[], skipped = 0) =>
	`notified ${addressList(emails)}${skipped ? ` (left out ${skipped} team member${skipped === 1 ? '' : 's'} with no verified address)` : ''}`.slice(0, 300);
export const NOTIFY_NO_ONE = 'skipped: no one to notify';
export const fieldSetLabel = (name: string) => `field updated: “${name}”`.slice(0, 300);
export const fieldUnchangedLabel = (name: string) => `skipped: “${name}” already had that value`.slice(0, 300);
export const fieldEmptyLabel = (name: string) => `skipped: the value for “${name}” came out empty, so nothing was written`.slice(0, 300);
export const webhookSentLabel = (status: number) => `webhook sent (HTTP ${status})`;
export const webhookFailedLabel = (why: string) => `webhook failed: ${why}`.slice(0, 300);

export function isWebhookFailure(label: string): boolean {
	return label.startsWith('webhook failed');
}
