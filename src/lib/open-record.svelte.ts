// #907: the one place that decides when a page starts again for another record (logic and reasons in
// $lib/open-record). The root layout wraps the page in `{#key openRecordKey()}`. Browser state only:
// nothing here is written while rendering on the server.
import { page } from '$app/state';
import { abandonedAt, arrivedAt, keepFor, NOTHING_KEPT, recordId, recordKey, type Kept } from '$lib/open-record';
import { samePage } from '$lib/unsaved-changes';
import { LEAVE_UNSAVED_MESSAGE } from '$lib/leave-guard';

let kept = $state.raw<Kept>(NOTHING_KEPT);

const here = () => recordId(page.url, page.params);

export const openRecordKey = (): string => recordKey(kept, here());

/** What the kept page can still do when the way to its own address is given up. */
type KeptPage = { unsaved(): boolean; resume(): void };
let keptPage: KeptPage | null = null;

/** Compose's first save of a new email: the redirect to `url` is the same email, so the page stays. */
export function keepPageFor(url: URL, by: KeptPage): void {
	kept = keepFor(kept, here(), recordId(url));
	keptPage = by;
}

/** The root layout calls it after every navigation. A #link on the same page is not one. */
export function recordArrived(nav: { from: { url: URL } | null; to: { url: URL } | null }): void {
	if (nav.to?.url.hash && samePage(nav.from, nav.to)) return;
	const id = here();
	// New campaign pressed while the redirect after a first save was loading. SvelteKit asks no guard
	// while another navigation runs, so what was typed since that save is asked about here; Cancel goes on
	// to the saved draft with this same page.
	if (abandonedAt(kept, id) && keptPage?.unsaved() && !confirm(LEAVE_UNSAVED_MESSAGE)) return keptPage.resume();
	keptPage = null;
	kept = arrivedAt(kept, id);
}
