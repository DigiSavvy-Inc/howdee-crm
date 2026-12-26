// #891: what the leave guard ($lib/leave-guard) knows about the page: which parts changed since they
// were last saved. No SvelteKit import, so tests read it as it is.
import { fingerprint } from './automation-editor';

type Result = { type: string; location?: string; status?: number; error?: { status?: number } };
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
	/** #907: run a navigation that is never asked about (to the draft this page was just saved as). */
	follow(go: () => Promise<void>): Promise<void>;
	/** The answer to a navigation: stops it when the person wants to stay. */
	check(nav: LeavingNavigation, ask: () => boolean): void;
};

/**
 * #904: what a post is. A `save` (Save draft, Save on a template or page) can be pressed again
 * safely: a second one changes the same record. A `send` (Send, Schedule, Send test) can't: the
 * first may have been accepted, so a second press could send another copy.
 */
export type PostKind = 'save' | 'send';

/** The request was answered with a refusal (403, 404, …), so trying again changes nothing. 408 and 429 ask for another try. */
export function refused(result: Result): boolean {
	const status = result.status ?? result.error?.status ?? 500;
	return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * #904: whether the page stays as it is instead of applying the result. Only a save that got no
 * usable answer (`error`: the connection dropped, or the server failed) stays: SvelteKit would
 * otherwise show its error page and the typed work would be gone. A refusal shows as it always did.
 * A send keeps the error page, so nobody presses it a second time without first checking whether it
 * went out.
 */
export function staysOnPage(kind: PostKind, result: Result): boolean {
	return kind === 'save' && result.type === 'error' && !refused(result);
}

/** #904: the line shown when a save stays on the page. `button` = the button to press again. */
export function notSavedMessage(button: string): string {
	return `Not saved: the server could not be reached or did not answer. Your work is still on this page. Press ${button} again.`;
}

/** #904: a new draft's key: 32 random hex characters. (crypto.randomUUID is missing on plain http.) */
export function newDraftKey(): string {
	return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** #904: whether a navigation stayed on the same address (a #link on the page): the draft on it is the same one. */
export function samePage(from: { url: URL } | null | undefined, to: { url: URL } | null | undefined): boolean {
	return !!from && !!to && from.url.pathname + from.url.search === to.url.pathname + to.url.search;
}

/** Nothing was saved: the session ended, so the post was sent to the sign-in (or first password) page. */
export function signedOut(location: string | undefined): boolean {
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
		async follow(go) {
			following = true;
			try {
				await go();
			} finally {
				following = false;
			}
		},
		check(nav, ask) {
			if (following || !dirty()) return;
			// Closing the tab or leaving the app: the browser asks its own question.
			if (nav.type === 'leave' || !ask()) nav.cancel();
		}
	};
}
