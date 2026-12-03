// #731 / #769: when the product tour may open by itself. "First time" is unchanged from #104:
// the DB flag (`tourSeen`) and the localStorage belt (`tour:v1`), both written only when the
// tour is finished or skipped. #769: it auto-opens only on the Dashboard (`/`), never on a setup
// page (`/setup`, Settings → Setup and its wizard), and not while a required setup check still
// needs attention — unless the person skipped setup (`SETUP_DISMISSED_KEY` in localStorage,
// written by the wizard's Done step and its "Skip setup for now" link). "Take the tour" in Help
// and the user menu is not affected.

/** localStorage key: this browser's person reached the end of the setup wizard or skipped it. */
export const SETUP_DISMISSED_KEY = 'setup:dismissed:v1';

/** True when this URL shows the first-run setup wizard. */
export function isSetupWizardUrl(url: URL): boolean {
	if (url.pathname.replace(/\/+$/, '') !== '/settings/setup') return false;
	return url.searchParams.has('wizard') || url.searchParams.get('first') === '1';
}

/** True for every setup page: `/setup` (first admin) and Settings → Setup (checklist + wizard). */
export function isSetupUrl(url: URL): boolean {
	const path = url.pathname.replace(/\/+$/, '');
	return path === '/setup' || path.startsWith('/setup/') || path === '/settings/setup' || path.startsWith('/settings/setup/');
}

/** True when the tour should auto-open on this page. */
export function tourShouldAutoStart(opts: {
	tourSeen: boolean;
	seenLocal: boolean;
	url: URL;
	/** Required setup checks needing attention (the Dashboard's admin count; 0 for members). */
	setupAttention?: number;
	/** The person skipped or finished the setup wizard in this browser. */
	setupDismissed?: boolean;
}): boolean {
	if (opts.tourSeen || opts.seenLocal) return false;
	if (isSetupUrl(opts.url)) return false;
	if (opts.url.pathname.replace(/\/+$/, '') !== '') return false; // the Dashboard only
	if ((opts.setupAttention ?? 0) > 0 && !opts.setupDismissed) return false;
	return true;
}
