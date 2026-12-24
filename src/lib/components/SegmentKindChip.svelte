<script lang="ts">
	// #844: a segment's kind chip, "Dynamic" or "Standard", on one line, with its meaning as a
	// tooltip. With `focusable` (off inside a link, which is already the focus stop, and in the
	// legend) the chip is a real `<button type="button">` drawn as the same badge: focus, hover or
	// a tap shows the sentence in a `position: fixed` tip placed from the chip's rectangle (below,
	// or above when there is no room; clamped to the viewport), so a scrolling table never clips
	// it. Blur, Escape, scroll or resize hide it. Without `focusable` it is a plain span with the
	// native `title`. Screen readers: the sentence is in visually hidden text after the label.
	// Words live in `$lib/segment-kind`.
	import { tick } from 'svelte';
	import { SEGMENT_KIND_HINTS, SEGMENT_KIND_LABELS, type SegmentKind } from '$lib/segment-kind';

	// `describe` off (the legend, which prints the sentence beside the chip) drops the hidden text.
	let {
		kind,
		focusable = true,
		describe = true,
		tone = ''
	}: { kind: SegmentKind; focusable?: boolean; describe?: boolean; tone?: string } = $props();
	const label = $derived(SEGMENT_KIND_LABELS[kind]);
	const hint = $derived(SEGMENT_KIND_HINTS[kind]);

	const MARGIN = 8; // px kept clear of the viewport edges
	const GAP = 4; // px between the chip and the tip

	let btn: HTMLButtonElement | undefined = $state();
	let tip: HTMLSpanElement | undefined = $state();
	let hovered = $state(false);
	let focused = $state(false);
	let tapped = $state(false);
	let pos: { top: number; left: number } | null = $state(null);
	const open = $derived(hovered || focused || tapped);

	async function place() {
		pos = null;
		await tick();
		if (!btn || !tip) return;
		const r = btn.getBoundingClientRect();
		const t = tip.getBoundingClientRect();
		const vw = document.documentElement.clientWidth || window.innerWidth;
		const vh = window.innerHeight;
		let top = r.bottom + GAP;
		if (top + t.height > vh - MARGIN && r.top - GAP - t.height >= MARGIN) top = r.top - GAP - t.height;
		const left = Math.max(MARGIN, Math.min(r.left, vw - MARGIN - t.width));
		pos = { top, left };
	}

	function hide() {
		hovered = false;
		focused = false;
		tapped = false;
	}

	$effect(() => {
		if (!open) {
			pos = null;
			return;
		}
		place();
		const onScroll = () => hide();
		document.addEventListener('scroll', onScroll, { capture: true, passive: true });
		window.addEventListener('resize', onScroll);
		return () => {
			document.removeEventListener('scroll', onScroll, { capture: true });
			window.removeEventListener('resize', onScroll);
		};
	});
</script>

{#if focusable}
	<button
		bind:this={btn}
		type="button"
		class="sk-btn"
		onfocus={() => (focused = true)}
		onblur={hide}
		onmouseenter={() => (hovered = true)}
		onmouseleave={() => (hovered = false)}
		onclick={() => (tapped = true)}
		onkeydown={(e) => {
			if (e.key === 'Escape' && open) {
				e.stopPropagation();
				hide();
			}
		}}
		><span class="badge seg-kind {tone}" data-kind={kind}
			>{label}{#if describe}<span class="sk-sr">: {hint}</span>{/if}</span
		></button
	>{#if open}<span
			bind:this={tip}
			class="sk-tip"
			aria-hidden="true"
			style:top={pos ? `${pos.top}px` : '0'}
			style:left={pos ? `${pos.left}px` : '0'}
			style:visibility={pos ? 'visible' : 'hidden'}>{hint}</span
		>{/if}
{:else}
	<span class="badge seg-kind {tone}" data-kind={kind} title={hint}
		>{label}{#if describe}<span class="sk-sr">: {hint}</span>{/if}</span
	>
{/if}

<style>
	.seg-kind {
		position: relative;
		white-space: nowrap;
		flex: none;
	}
	/* The focus stop: no button chrome, the badge inside draws the chip. */
	.sk-btn,
	.sk-btn:hover,
	.sk-btn:active {
		display: inline-block;
		vertical-align: baseline;
		flex: none;
		margin: 0;
		padding: 0;
		border: 0;
		border-radius: var(--radius-full);
		background: none;
		color: inherit;
		font: inherit;
		letter-spacing: inherit;
		line-height: inherit;
		box-shadow: none;
		transform: none;
		cursor: default;
	}
	.sk-btn:focus-visible {
		box-shadow: var(--focus-halo);
	}
	.sk-sr {
		position: absolute;
		width: 1px;
		height: 1px;
		padding: 0;
		margin: -1px;
		overflow: hidden;
		clip: rect(0, 0, 0, 0);
		white-space: nowrap;
		border: 0;
	}
	.sk-tip {
		position: fixed;
		z-index: 1000;
		width: max-content;
		max-width: min(16rem, calc(100vw - 16px));
		white-space: normal;
		padding: var(--space-xxs) var(--space-xs);
		border-radius: var(--radius-xs);
		background: var(--text);
		color: var(--bg);
		font-size: var(--size-xs);
		line-height: var(--line-xs);
		font-weight: normal;
		pointer-events: none;
	}
</style>
