<script lang="ts">
	// #844: one short legend for a table of segments: both chips and what they mean.
	import SegmentKindChip from './SegmentKindChip.svelte';
	import { SEGMENT_KIND_HINTS } from '$lib/segment-kind';
</script>

<p class="seg-legend muted">
	<span class="sl-item"><SegmentKindChip kind="dynamic" focusable={false} describe={false} /> {SEGMENT_KIND_HINTS.dynamic}</span>
	<span class="sl-item"><SegmentKindChip kind="standard" focusable={false} describe={false} /> {SEGMENT_KIND_HINTS.standard}</span>
</p>

<style>
	.seg-legend {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-xxs) var(--space-m);
		margin: 0 0 var(--space-s);
		font-size: var(--size-s);
		line-height: var(--line-s);
		letter-spacing: var(--letter-spacing-s);
		max-width: 100%;
	}
	.sl-item {
		display: inline-flex;
		align-items: baseline;
		gap: var(--space-xs);
		min-width: 0;
	}
</style>
