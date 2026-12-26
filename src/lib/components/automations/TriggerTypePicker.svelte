<script lang="ts">
	import { tick } from 'svelte';
	import Icon from '$lib/components/Icon.svelte';
	import type { IconName } from '$lib/icons/glyphs';
	import { radioKeyTarget } from '$lib/trigger-type-picker';
	import { TRIGGER_SECTIONS } from '$lib/automation-trigger';

	// Trigger type picker (#425): a radio group of small cards (a grid on wide drawers, one column
	// ≤ 640px). Each card is role="radio"; a visually hidden native radio per card carries the
	// form field, so ?/setTrigger still receives `name` (trigger_type) unchanged. #808: cards with
	// a `section` are shown under its heading, in the order the sections first appear (one
	// radio group; arrow keys move through every card in that order).
	let {
		options,
		value = $bindable(),
		name = 'trigger_type',
		label = 'Trigger type',
		sections = TRIGGER_SECTIONS
	}: {
		options: { type: string; label: string; description: string; icon: IconName; section?: string }[];
		value: string;
		name?: string;
		label?: string;
		/** #808: the section order (default the trigger picker's; others follow, in first-appearance order). */
		sections?: readonly string[];
	} = $props();

	// #808: group by section (first appearance order); cards without one form a single group.
	const groups = $derived.by(() => {
		const out: { section: string; items: { o: (typeof options)[number]; i: number }[] }[] = [];
		for (const o of [...options].sort((a, b) => sectionRank(a) - sectionRank(b))) {
			const key = o.section ?? '';
			let g = out.find((x) => x.section === key);
			if (!g) out.push((g = { section: key, items: [] }));
			g.items.push({ o, i: 0 });
		}
		let n = 0;
		for (const g of out) for (const it of g.items) it.i = n++;
		return out;
	});
	const ordered = $derived(groups.flatMap((g) => g.items.map((it) => it.o)));
	function sectionRank(o: { section?: string }): number {
		const listed = sections.indexOf(o.section ?? '');
		if (listed >= 0) return listed;
		return sections.length + Math.max(0, options.findIndex((x) => (x.section ?? '') === (o.section ?? '')));
	}
	let cards: HTMLButtonElement[] = $state([]);
	const uid = $props.id();
	const labelId = `ttp-${uid}`;
	// Roving tabindex: the checked card, else the first one, is the group's single tab stop.
	const tabStop = $derived(Math.max(0, ordered.findIndex((o) => o.type === value)));

	// #892: after a click (or Space / Enter) the chosen trigger's settings, which the drawer renders
	// right after the picker, scroll into view, so the next thing to do is on screen. Arrow keys
	// only move the choice and keep the cards in view.
	let root: HTMLDivElement | undefined = $state();
	function revealFields() {
		void tick().then(() => {
			// Some triggers start with a hidden input: the first element that takes up room is meant.
			let next = root?.nextElementSibling ?? null;
			while (next && next.getClientRects().length === 0) next = next.nextElementSibling;
			if (!(next instanceof HTMLElement)) return;
			// Room above for the drawer's title; aligned to the top, so nothing sits under the Save bar.
			next.style.scrollMarginTop = '5rem';
			const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
			next.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
		});
	}

	function pick(i: number, focus = false, reveal = false) {
		value = ordered[i].type;
		if (focus) cards[i]?.focus();
		if (reveal) revealFields();
	}

	function onkeydown(e: KeyboardEvent, i: number) {
		if (e.key === ' ' || e.key === 'Enter') {
			e.preventDefault();
			pick(i, false, true);
			return;
		}
		const next = radioKeyTarget(e.key, i, ordered.length);
		if (next === null) return;
		e.preventDefault();
		pick(next, true);
	}
</script>

<div class="ttp" bind:this={root}>
	<span class="ttp-label" id={labelId}>{label}</span>
	<div class="ttp-sections" role="radiogroup" aria-labelledby={labelId}>
		{#each groups as g (g.section)}
			<div class="ttp-section" role="group" aria-label={g.section || undefined}>
				{#if g.section}<span class="ttp-heading" aria-hidden="true">{g.section}</span>{/if}
				<div class="ttp-grid">
					{#each g.items as { o, i } (o.type)}
						<button
							type="button"
							class="ttp-card"
							class:on={value === o.type}
							role="radio"
							aria-checked={value === o.type}
							tabindex={i === tabStop ? 0 : -1}
							bind:this={cards[i]}
							onclick={() => pick(i, false, true)}
							onkeydown={(e) => onkeydown(e, i)}
						>
							<span class="ttp-icon"><Icon name={o.icon} size={16} /></span>
							<span class="ttp-text">
								<span class="ttp-name">{o.label}</span>
								<span class="ttp-desc">{o.description}</span>
							</span>
						</button>
						<input class="ttp-native" type="radio" {name} value={o.type} bind:group={value} tabindex="-1" aria-hidden="true" />
					{/each}
				</div>
			</div>
		{/each}
	</div>
</div>

<style>
	.ttp {
		display: flex;
		flex-direction: column;
		gap: var(--space-xs);
	}
	.ttp-label {
		font-size: var(--size-s);
		line-height: var(--line-s);
		letter-spacing: var(--letter-spacing-s);
		color: var(--muted);
	}
	.ttp-sections {
		display: flex;
		flex-direction: column;
		gap: var(--space-s);
	}
	.ttp-section {
		display: flex;
		flex-direction: column;
		gap: var(--space-xxs);
	}
	.ttp-heading {
		font-size: var(--size-xs);
		line-height: var(--line-xs);
		letter-spacing: var(--letter-spacing-xs);
		font-weight: var(--weight-ui-medium);
		color: var(--muted);
	}
	.ttp-grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
		gap: var(--card-gap);
	}
	@media (max-width: 640px) {
		.ttp-grid {
			grid-template-columns: 1fr;
		}
	}
	/* Reset the global primary-button look: a card, not a button. */
	.ttp-card {
		display: flex;
		align-items: flex-start;
		gap: var(--space-xs);
		min-height: 44px;
		width: 100%;
		margin: 0;
		padding: var(--space-s);
		text-align: left;
		font-weight: inherit;
		color: var(--neutral-10);
		background: transparent;
		border: 0;
		border-radius: var(--radius);
		box-shadow: 0 0 0 var(--border-s) var(--border);
		cursor: pointer;
		transform: none;
	}
	.ttp-card:hover {
		background: color-mix(in srgb, var(--accent) 4%, transparent);
		box-shadow: 0 0 0 var(--border-s) var(--muted);
	}
	.ttp-card:active {
		background: color-mix(in srgb, var(--accent) 12%, transparent);
		transform: none;
	}
	.ttp-card.on {
		background: color-mix(in srgb, var(--accent) 8%, transparent);
		box-shadow: 0 0 0 var(--border-s) var(--accent);
	}
	.ttp-card:focus-visible {
		outline: 2px solid var(--color-1);
		outline-offset: 2px;
	}
	.ttp-icon {
		display: inline-flex;
		flex-shrink: 0;
		padding-top: 2px;
		color: var(--muted);
	}
	.ttp-card.on .ttp-icon {
		color: var(--neutral-10);
	}
	.ttp-text {
		display: flex;
		flex-direction: column;
		gap: var(--space-xxs);
		min-width: 0;
	}
	.ttp-name {
		font-size: var(--size-s);
		line-height: var(--line-s);
		letter-spacing: var(--letter-spacing-s);
		font-weight: var(--weight-ui-medium);
	}
	.ttp-desc {
		font-size: var(--size-xs);
		line-height: var(--line-xs);
		letter-spacing: var(--letter-spacing-xs);
		color: var(--muted);
	}
	/* Kept in the DOM (and the form) but out of sight and out of the tab order. */
	.ttp-native {
		position: absolute;
		width: 1px;
		height: 1px;
		margin: -1px;
		padding: 0;
		overflow: hidden;
		clip: rect(0 0 0 0);
		white-space: nowrap;
		border: 0;
		opacity: 0;
		pointer-events: none;
	}
</style>
