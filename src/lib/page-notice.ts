/**
 * #846: a page's notice area (the result of an action, under the page heading) must be seen.
 * After a form result arrives, `revealNotice` scrolls the area into view when it is off screen.
 * It never moves keyboard focus, and it jumps instead of gliding under prefers-reduced-motion.
 */

/** True when an element whose top edge is at `top` (viewport px) can't be seen: above the
 *  sticky header (`topInset`) or below the bottom of the viewport. */
export function noticeOffScreen(top: number, viewportHeight: number, topInset = 0): boolean {
	return top < topInset || top >= viewportHeight;
}

/** True when `form` carries one of `keys` with a value (a result the notice area shows). */
export function hasNoticeResult(form: unknown, keys: readonly string[]): boolean {
	if (!form || typeof form !== 'object') return false;
	const f = form as Record<string, unknown>;
	return keys.some((k) => k in f && f[k] !== undefined && f[k] !== null && f[k] !== false && f[k] !== '');
}

/** Scroll `el` into view when it holds a notice and is off screen. Browser only; no focus change. */
export function revealNotice(el: HTMLElement | null | undefined): void {
	if (!el || typeof window === 'undefined' || !el.firstElementChild) return;
	// The area's scroll-margin-top is the sticky header's height (--header-h) plus a gap, as the
	// layout resolves it, so the top layout and the sidebar layout both read right.
	const inset = parseFloat(getComputedStyle(el).scrollMarginTop) || 0;
	if (!noticeOffScreen(el.getBoundingClientRect().top, window.innerHeight, Math.max(0, inset))) return;
	const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
	el.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
}
