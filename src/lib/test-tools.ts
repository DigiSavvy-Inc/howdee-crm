// #811: vocabulary for the automation test tools (client- and server-safe). Spec and tester's
// guide: docs/automation-testing.md.
import { allowlistStatus } from './recipient-allowlist';

/** The simulated events, in the order the picker lists them. `needsEmail` = attached to one of the
 *  contact's sends. The last two exist to prove they do NOT count. */
export const SIMULATED_EVENTS = [
	{ value: 'delivered', label: 'Email delivered', needsEmail: true },
	{ value: 'opened', label: 'Opened an email', needsEmail: true },
	{ value: 'opened_proxy', label: 'Opened through a privacy proxy (Apple Mail)', needsEmail: true },
	{ value: 'opened_fast', label: 'Opened within a minute of delivery (an automatic open)', needsEmail: true },
	{ value: 'clicked', label: 'Clicked a link', needsEmail: true },
	{ value: 'clicked_scanner', label: 'Clicked as a security scanner', needsEmail: true },
	{ value: 'bounced', label: 'Hard bounce', needsEmail: true },
	{ value: 'spam', label: 'Marked as spam', needsEmail: true },
	{ value: 'unsubscribed', label: 'Unsubscribed through the email link', needsEmail: true },
	{ value: 'visited', label: 'Visited a page', needsEmail: false },
	{ value: 'submitted_form', label: 'Submitted a form', needsEmail: false },
	{ value: 'replied', label: 'Replied', needsEmail: false },
	{ value: 'auto_reply', label: 'Automatic reply (out of office)', needsEmail: false },
	{ value: 'reply_other', label: 'Reply from a different address', needsEmail: false }
] as const;

export type SimulatedEventType = (typeof SIMULATED_EVENTS)[number]['value'];

export function isSimulatedEventType(v: unknown): v is SimulatedEventType {
	return SIMULATED_EVENTS.some((e) => e.value === v);
}

export function simulatedEventLabel(v: string): string {
	return SIMULATED_EVENTS.find((e) => e.value === v)?.label ?? v;
}

/** Move time forward (ageing): one minute to 365 days. */
export const SHIFT_MIN_SECONDS = 60;
export const SHIFT_MAX_SECONDS = 365 * 86400;

export const SHIFT_UNITS = [
	{ value: 'minutes', label: 'minutes', seconds: 60 },
	{ value: 'hours', label: 'hours', seconds: 3600 },
	{ value: 'days', label: 'days', seconds: 86400 }
] as const;

/** Seconds for an amount and unit, or null when the result is outside the allowed range or not a
 *  whole number of seconds. */
export function shiftSeconds(amount: unknown, unit: unknown): number | null {
	const n = Number(amount);
	const u = SHIFT_UNITS.find((x) => x.value === unit);
	if (!u || !Number.isFinite(n) || n <= 0) return null;
	const s = n * u.seconds;
	if (!Number.isInteger(s) || s < SHIFT_MIN_SECONDS || s > SHIFT_MAX_SECONDS) return null;
	return s;
}

export const SHIFT_RANGE_ERROR = 'Choose an amount from one minute to 365 days.';

/** "3 days", "90 minutes" — whole units only, else minutes / seconds. */
export function durationText(seconds: number): string {
	const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
	if (seconds % 86400 === 0) return plural(seconds / 86400, 'day');
	if (seconds % 3600 === 0) return plural(seconds / 3600, 'hour');
	if (seconds % 60 === 0) return plural(seconds / 60, 'minute');
	return plural(seconds, 'second');
}

export const TEST_TOOLS_BANNER = 'Test tools are on';
export { SKIP_SETTLING_TEXT } from './automation-flow';

/** The admin notice while the switch is on but the tools stay off for want of an allowlist. */
export const TEST_TOOLS_NEED_ALLOWLIST =
	'AUTOMATION_TEST_TOOLS is set to 1, but the test tools stay off: they only turn on when MAIL_RECIPIENT_ALLOWLIST lists at least one address or domain, so a test can never mail real people. Set the allowlist and deploy again.';

function switchOn(env: unknown): boolean {
	try {
		const v = (env as Record<string, unknown> | null | undefined)?.AUTOMATION_TEST_TOOLS;
		return typeof v === 'string' && v.trim() === '1';
	} catch {
		return false;
	}
}

/** The install turned the test tools on: AUTOMATION_TEST_TOOLS is exactly `1` AND
 *  MAIL_RECIPIENT_ALLOWLIST lists at least one address or domain. Pass the Worker env. */
export function testToolsOn(env: unknown): boolean {
	return switchOn(env) && allowlistStatus(env).state === 'list';
}

/** The switch is on but the tools are off (no allowlist entries): admins see a notice. */
export function testToolsNeedAllowlist(env: unknown): boolean {
	return switchOn(env) && !testToolsOn(env);
}

/** The allowlist entries the banner lists (empty when off). */
export function testAllowlistEntries(env: unknown): string[] {
	const st = allowlistStatus(env);
	return st.state === 'list' ? st.entries : [];
}
