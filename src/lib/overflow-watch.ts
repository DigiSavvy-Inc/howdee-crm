/**
 * #850: a Svelte action that reports whether a box's content is wider than the box (it scrolls
 * sideways). Re-checked when the box or its content changes size. No-op without ResizeObserver.
 */
export function overflowWatch(node: HTMLElement, onChange: (overflowing: boolean) => void) {
	let last: boolean | null = null;
	let callback = onChange;
	const check = () => {
		const overflowing = node.scrollWidth > node.clientWidth + 1;
		if (overflowing !== last) {
			last = overflowing;
			callback(overflowing);
		}
	};
	check();
	if (typeof ResizeObserver === 'undefined') return { update(next: typeof onChange) { callback = next; }, destroy() {} };
	const observer = new ResizeObserver(check);
	observer.observe(node);
	for (const child of Array.from(node.children)) observer.observe(child);
	return {
		update(next: typeof onChange) {
			callback = next;
			check();
		},
		destroy() {
			observer.disconnect();
		}
	};
}
