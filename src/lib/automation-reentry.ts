// #806: the automation re-entry choices, shared by the editor, the write layer, the spec, the
// Data API, the assistant and the engine. Universal: no imports.

export const REENTRY_MODES = ['once', 'multiple', 'restart'] as const;
export type ReentryMode = (typeof REENTRY_MODES)[number];

/** The editor's three choices, in order. */
export const REENTRY_CHOICES: { value: ReentryMode; label: string; help: string }[] = [
	{ value: 'once', label: 'Once', help: 'A contact goes through one time only.' },
	{
		value: 'multiple',
		label: 'Every time, after they finish',
		help: 'A contact can go through again once their last pass has ended.'
	},
	{
		value: 'restart',
		label: 'Every time, and restart if they are already in it',
		help: 'A start while they are in it sends them back to the first step.'
	}
];

export function isReentryMode(v: unknown): v is ReentryMode {
	return typeof v === 'string' && (REENTRY_MODES as readonly string[]).includes(v);
}

/** Unknown / missing → 'once' (the column default). */
export function parseReentry(v: unknown): ReentryMode {
	return isReentryMode(v) ? v : 'once';
}

/** Whether a finished pass lets the contact in again ('multiple' and 'restart'). */
export function reentersAfterFinish(v: unknown): boolean {
	return v === 'multiple' || v === 'restart';
}

/** A whole number, from a number or a string of digits; anything else (decimals, "1e3", "") → null. */
function wholeNumber(v: unknown): number | null {
	if (typeof v === 'number') return Number.isInteger(v) ? v : null;
	if (typeof v === 'string' && /^\s*-?\d+\s*$/.test(v)) return Number(v.trim());
	return null;
}

/** "Do not restart more often than every …": default 1 hour, at least 1 minute, at most 30 days. */
export const RESTART_WINDOW_DEFAULT = 3600;
export const RESTART_WINDOW_MIN = 60;
export const RESTART_WINDOW_MAX = 30 * 86400;
export const RESTART_WINDOW_ERROR = 'The restart limit must be a whole number of seconds between 1 minute (60) and 30 days (2592000).';

/** A whole number of seconds inside the range, else null. */
export function cleanRestartWindow(v: unknown): number | null {
	const n = wholeNumber(v);
	return n !== null && n >= RESTART_WINDOW_MIN && n <= RESTART_WINDOW_MAX ? n : null;
}

/** "Do not send the same email to a contact again within …" days: default 30, 0 = always send. */
export const RESEND_GUARD_DEFAULT = 30;
export const RESEND_GUARD_MAX = 365;
export const RESEND_GUARD_ERROR = 'The resend limit must be a whole number of days from 0 to 365.';

/** Whole days 0 – 365, else null. */
export function cleanResendGuard(v: unknown): number | null {
	const n = wholeNumber(v);
	return n !== null && n >= 0 && n <= RESEND_GUARD_MAX ? n : null;
}

/** The two restart settings only belong to a restart automation. */
export const RESTART_ONLY_ERROR =
	'restart_window_seconds and resend_guard_days only apply when reentry is restart.';

/** Activation refuses 'restart' with no start trigger: nothing could ever restart anyone. */
export const RESTART_NEEDS_TRIGGER =
	'“Every time, and restart if they are already in it” needs a start trigger. Add one, or choose another option under “Contacts can go through this automation”.';

/** `completed_reason` of a pass a restart ended. */
export const RESTARTED_REASON = 'restarted';

/** Most passes one call restarts; the rest of the call's starts are ignored as "too many at once". */
export const RESTART_CAP = 1000;

/** Why a start trigger in a restart automation was ignored (`automation_ignored_starts.reason`).
 *  #807: `daily_limit` counts for every automation. */
export const IGNORED_REASONS = ['window', 'own_change', 'too_many', 'lost', 'daily_limit'] as const;
export type IgnoredReason = (typeof IGNORED_REASONS)[number];
export const IGNORED_REASON_LABELS: Record<IgnoredReason, string> = {
	window: 'inside the restart limit',
	own_change: 'its own change',
	too_many: 'too many at once',
	lost: 'another restart got there first',
	// #807: any automation (not only restart), see DAILY_STARTS_PER_CONTACT.
	daily_limit: 'too many starts today'
};

/** "Restarted by: opened any email": the new pass's first timeline line. */
export function restartedByText(startedBy: string | null | undefined): string {
	const s = startedBy?.trim();
	return s ? `Restarted by: ${s}` : 'Restarted from the first step';
}

/** "Skipped: they got this email 3 days ago" (the resend limit). */
export function resendSkippedText(days: number): string {
	if (days < 1) return 'Skipped: they got this email today';
	return `Skipped: they got this email ${days} day${days === 1 ? '' : 's'} ago`;
}
export const RESEND_SKIPPED_PREFIX = 'Skipped: they got this email';

/** "1 hour", "15 minutes", "2 days" for the summary line. */
export function windowText(seconds: number): string {
	const unit = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
	if (seconds % 86400 === 0) return unit(seconds / 86400, 'day');
	if (seconds % 3600 === 0) return unit(seconds / 3600, 'hour');
	return unit(Math.round(seconds / 60), 'minute');
}

/** "30 days", "1 day"; 0 = never skipped. */
export function resendGuardText(days: number): string {
	return days === 0 ? 'always send it again' : `${days} day${days === 1 ? '' : 's'}`;
}

/**
 * #806: the one check of the two restart settings, run before anything is saved (spec, API,
 * assistant, editor). `reentry` = the choice that will be stored. A setting given with any other
 * choice is refused; `strict` (the spec and the API) takes JSON integers only, not strings.
 */
export function restartSettingsProblem(
	reentry: unknown,
	s: { restart_window_seconds?: unknown; resend_guard_days?: unknown },
	opts: { strict?: boolean } = {}
): { path: 'restart_window_seconds' | 'resend_guard_days'; message: string } | null {
	const has = (k: 'restart_window_seconds' | 'resend_guard_days') => s[k] !== undefined;
	for (const k of ['restart_window_seconds', 'resend_guard_days'] as const) {
		if (!has(k)) continue;
		if (reentry !== 'restart') return { path: k, message: RESTART_ONLY_ERROR };
		const v = s[k];
		if (opts.strict && (typeof v !== 'number' || !Number.isInteger(v))) {
			return { path: k, message: k === 'restart_window_seconds' ? RESTART_WINDOW_ERROR : RESEND_GUARD_ERROR };
		}
		if (k === 'restart_window_seconds' && cleanRestartWindow(v) === null) return { path: k, message: RESTART_WINDOW_ERROR };
		if (k === 'resend_guard_days' && cleanResendGuard(v) === null) return { path: k, message: RESEND_GUARD_ERROR };
	}
	return null;
}

/** #806: the editor asks before an ACTIVE automation switches to restart. */
export function restartSwitchConfirm(inItNow: number): string {
	const who = inItNow === 1 ? '1 contact is' : `${inItNow.toLocaleString('en-US')} contacts are`;
	return `${who} in this automation now. From now on a start while they are in it sends them back to the first step (at most once every restart limit), and an email they got within the resend limit is skipped. Switch to “Every time, and restart if they are already in it”?`;
}
