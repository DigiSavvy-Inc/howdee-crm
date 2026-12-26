// #891: what the leave guard ($lib/leave-guard) knows about the page: which parts changed since they
// were last saved. No SvelteKit import, so tests read it as it is.
import { fingerprint } from './automation-editor';

type Result = { type: string; location?: string };
export type LeavingNavigation = { type: string; cancel(): void };

export type UnsavedChanges = {
	/** Whether anything differs from what was last saved (or from how the page opened). */
	dirty(): boolean;
	/**
	 * The editor has loaded and may have tidied `keys` (its blocks): that is not a change. Only those
	 * keys, and only the first time, so a subject typed while the editor was loading still counts, and
	 * so do changes made before an editor that was hidden comes back.
	 */
	loaded(...keys: string[]): void;
	/**
	 * Call when a save, send or delete is posted; call what it returns with the result and what the
	 * form does next (`update`). On success exactly what was posted counts as saved: something typed
	 * while the answer was on its way still counts as a change. The redirect that follows is never
	 * asked about, so a sent campaign can't stay open in Compose and be sent again. A redirect to the
	 * sign-in page means nothing was saved.
	 */
	posting(): (result: Result, next: () => Promise<void>) => Promise<void>;
	/** The answer to a navigation: stops it when the person wants to stay. */
	check(nav: LeavingNavigation, ask: () => boolean): void;
};

/** Nothing was saved: the session ended, so the post was sent to the sign-in (or first password) page. */
function signedOut(location: string | undefined): boolean {
	const path = String(location ?? '').replace(/^https?:\/\/[^/]+/, '');
	return /^\/(login|account\/password)(\/|\?|#|$)/.test(path);
}

export function unsavedChanges(state: () => Record<string, unknown>): UnsavedChanges {
	const snapshot = () => new Map(Object.entries(state()).map(([k, v]) => [k, fingerprint(v)]));
	let saved = snapshot();
	let ready = false;
	let following = false;
	const dirty = () => [...snapshot()].some(([k, v]) => saved.get(k) !== v);
	return {
		dirty,
		loaded(...keys) {
			if (ready) return;
			ready = true;
			const now = snapshot();
			for (const k of keys) saved.set(k, now.get(k)!);
		},
		posting() {
			const posted = snapshot();
			return async (result, next) => {
				const kept = result.type === 'success' || (result.type === 'redirect' && !signedOut(result.location));
				if (kept) saved = posted;
				following = kept && result.type === 'redirect';
				try {
					await next();
				} finally {
					following = false;
				}
			};
		},
		check(nav, ask) {
			if (following || !dirty()) return;
			// Closing the tab or leaving the app: the browser asks its own question.
			if (nav.type === 'leave' || !ask()) nav.cancel();
		}
	};
}
