<script lang="ts">
	// #807: pick several contact tags (a tag step's "Add" or "Remove" list). The shared searchable
	// picker (#431) chooses one at a time; chosen tags show as removable chips and post as repeated
	// hidden inputs named `name`. Text typed in the search but not picked is never dropped: it shows
	// under the picker as "will be added when you save" and posts with the chosen tags.
	import SearchSelect from '$lib/components/SearchSelect.svelte';
	import Icon from '$lib/components/Icon.svelte';
	import type { SearchOption } from '$lib/search-select';
	import { pendingTagText } from '$lib/automation-tags';

	let {
		name,
		values = $bindable<string[]>([]),
		options,
		max,
		ariaLabel,
		placeholder = 'Add a tag…'
	}: { name: string; values?: string[]; options: SearchOption[]; max: number; ariaLabel: string; placeholder?: string } = $props();

	let pickValue = $state<string | number>('');
	// Typed in the search, not picked (yet).
	let typed = $state('');
	const chosen = $derived(new Set(values.map((v) => v.toLowerCase())));
	const left = $derived(options.filter((o) => !chosen.has(String(o.value).toLowerCase())));
	const pending = $derived(pendingTagText(typed, values, max));

	function add(v: string | number | '') {
		const n = String(v).trim();
		if (n && !chosen.has(n.toLowerCase()) && values.length < max) values = [...values, n];
		typed = '';
		queueMicrotask(() => (pickValue = ''));
	}
	function remove(n: string) {
		values = values.filter((v) => v !== n);
	}
</script>

<div class="tag-list">
	{#each values as v (v)}
		<span class="tag-chip">
			{v}
			<button type="button" class="x" aria-label={`Remove “${v}” from ${ariaLabel}`} onclick={() => remove(v)}><Icon name="close" size={16} /></button>
			<input type="hidden" {name} value={v} />
		</span>
	{/each}
	{#if values.length < max}
		<SearchSelect
			bind:value={pickValue}
			options={left}
			allowCreate
			maxlength={60}
			{placeholder}
			{ariaLabel}
			onpick={(val) => add(val)}
			onquery={(q) => (typed = q)}
		/>
	{:else}
		<span class="muted small">{max} tags at most</span>
	{/if}
</div>
{#if pending.add}
	<p class="muted small pending">
		“{pending.add}” will be added when you save.
		<button type="button" class="linklike" onclick={() => add(pending.add ?? '')}>Add it now</button>
		<button type="button" class="linklike" onclick={() => (typed = '')}>Clear</button>
	</p>
	<input type="hidden" {name} value={pending.add} />
{:else if pending.refused}
	<p class="small refused" role="status">{pending.refused}</p>
{/if}

<style>
	.tag-list {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-xs, 0.25rem);
		align-items: center;
	}
	.tag-chip {
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
		padding: 0.125rem 0.25rem 0.125rem 0.5rem;
		border: 1px solid var(--border);
		border-radius: 999px;
		font-size: 0.875rem;
	}
	.x {
		display: inline-flex;
		background: none;
		border: 0;
		padding: 0.125rem;
		cursor: pointer;
		color: inherit;
	}
	.small {
		font-size: 0.875rem;
	}
	.pending,
	.refused {
		margin: var(--space-xs, 0.25rem) 0 0;
	}
	.refused {
		color: var(--danger);
	}
	.linklike {
		background: none;
		border: 0;
		padding: 0;
		font: inherit;
		color: inherit;
		text-decoration: underline;
		cursor: pointer;
	}
</style>
