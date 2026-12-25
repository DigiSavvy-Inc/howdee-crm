// #826: the rule editor's live "N people match". Debounced, and the last request wins: a newer
// request aborts the one before it, and an aborted or superseded request never changes the state.
// Universal (no SvelteKit imports), so tests drive it with fake timers.

export type LiveCountState = { count: number | null; error: string; counting: boolean };

/** One count request. Resolves with the count or a message; the signal is aborted when superseded. */
export type CountFetcher = (body: string, signal: AbortSignal) => Promise<{ count: number } | { error: string }>;

export const LIVE_COUNT_DELAY_MS = 400;
export const COUNT_FAILED = "Couldn't count right now.";

export const IDLE_COUNT: LiveCountState = { count: null, error: '', counting: false };

/** #870: the line while a condition can't be read ("Condition 2 could not be read." in, the full
 *  sentence out). The count route answers 200 `{ count: null, cannotCount }` for it. */
export function cannotCountText(reason: string): string {
	const what = reason.replace(/\.$/, '');
	return `Can't count yet: ${what.charAt(0).toLowerCase()}${what.slice(1)}. Remove it or set it again to see who matches.`;
}

/** The fetcher the page uses: POST the rules (form field `rules`) to `url()`, read `{ count }` or `{ error }`. */
export function postRulesCount(url: () => string, doFetch: typeof fetch = (...a) => fetch(...a)): CountFetcher {
	return async (body, signal) => {
		const fd = new FormData();
		fd.set('rules', body);
		const res = await doFetch(url(), { method: 'POST', body: fd, signal });
		const out = (await res.json().catch(() => null)) as { count?: unknown; error?: unknown; cannotCount?: unknown } | null;
		if (res.ok && typeof out?.count === 'number') return { count: out.count };
		if (res.ok && typeof out?.cannotCount === 'string' && out.cannotCount) return { error: out.cannotCount }; // #870
		return { error: typeof out?.error === 'string' && out.error ? out.error : COUNT_FAILED };
	};
}

export type LiveCounter = {
	/** Count `body` after the delay (a later call replaces it); `null` = no conditions, clear the line. */
	schedule(body: string | null): void;
	/** Drop a scheduled count that hasn't started (an in-flight request keeps going). */
	cancel(): void;
	/** Stop everything: the scheduled count and the request in flight. Nothing changes the state after. */
	dispose(): void;
};

export function createLiveCounter(opts: {
	fetcher: CountFetcher;
	onChange: (s: LiveCountState) => void;
	delay?: number;
}): LiveCounter {
	const delay = opts.delay ?? LIVE_COUNT_DELAY_MS;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let current: AbortController | null = null;

	let state: LiveCountState = IDLE_COUNT;
	const set = (s: LiveCountState) => {
		state = s;
		opts.onChange(s);
	};
	const isCurrent = (ctl: AbortController) => ctl === current && !ctl.signal.aborted;

	function stopRequest() {
		current?.abort();
		current = null;
	}

	async function run(body: string): Promise<void> {
		stopRequest();
		const ctl = new AbortController();
		current = ctl;
		// The last answer stays on screen, marked as updating.
		set({ ...state, counting: true });
		try {
			const out = await opts.fetcher(body, ctl.signal);
			if (!isCurrent(ctl)) return;
			current = null;
			set('count' in out ? { count: out.count, error: '', counting: false } : { count: null, error: out.error, counting: false });
		} catch {
			if (!isCurrent(ctl)) return;
			current = null;
			set({ count: null, error: COUNT_FAILED, counting: false });
		}
	}

	function cancel() {
		if (timer !== null) clearTimeout(timer);
		timer = null;
	}

	return {
		schedule(body) {
			cancel();
			timer = setTimeout(() => {
				timer = null;
				if (body === null) {
					stopRequest();
					set(IDLE_COUNT);
				} else {
					void run(body);
				}
			}, delay);
		},
		cancel,
		dispose() {
			cancel();
			stopRequest();
		}
	};
}
