<script lang="ts">
	// #788: the lost-reason picker — a preset (Price, Timing, …) and optional free text, both
	// optional. Posts `lost_preset` + `lost_detail`; the server joins them (lostReasonText).
	import { DEAL_TEXT_MAX, LOST_REASONS } from '$lib/pipeline';

	let { idPrefix = 'lost' }: { idPrefix?: string } = $props();
	// Room for the longest preset plus ": " in the 200-character reason.
	const detailMax = DEAL_TEXT_MAX - Math.max(...LOST_REASONS.map((r) => r.length)) - 2;
</script>

<div class="lost-fields">
	<label for="{idPrefix}-preset">
		Reason <span class="muted">(optional)</span>
	</label>
	<select id="{idPrefix}-preset" name="lost_preset">
		<option value="">No reason</option>
		{#each LOST_REASONS as r (r)}<option value={r}>{r}</option>{/each}
	</select>
	<label for="{idPrefix}-detail">
		Details <span class="muted">(optional)</span>
	</label>
	<input id="{idPrefix}-detail" name="lost_detail" maxlength={detailMax} autocomplete="off" placeholder="e.g. went with a cheaper plan" />
</div>

<style>
	.lost-fields { display: flex; flex-direction: column; gap: var(--space-xxs); font-size: var(--size-s); line-height: var(--line-s); letter-spacing: var(--letter-spacing-s); }
	.lost-fields select, .lost-fields input { width: 100%; max-width: 100%; min-width: 0; }
	.lost-fields label + select, .lost-fields label + input { margin-bottom: var(--space-xs); }
</style>
