<script lang="ts">
	// #812: the template gallery. A card per template; opening one shows the flow and its settings.
	import Breadcrumbs from '$lib/components/Breadcrumbs.svelte';
	let { data } = $props();
</script>

<svelte:head><title>Automation templates</title></svelte:head>

<Breadcrumbs items={[{ label: 'Automations', href: '/automations' }, { label: 'Templates' }]} />

<h1>Templates</h1>
<p class="muted intro">
	Ready-made flows. Using one creates a draft you read, finish and activate yourself: nothing is activated, nobody is
	enrolled and nothing is sent.
</p>

<ul class="grid">
	{#each data.templates as t (t.key)}
		<li>
			<a class="tpl" href="/automations/templates/{t.key}">
				<h2>{t.name}</h2>
				<p class="summary">{t.summary}</p>
				{#if t.companion}<p class="companion small">{t.companion}</p>{/if}
				<p class="muted small meta">{t.steps} steps</p>
			</a>
		</li>
	{/each}
</ul>

<style>
	.intro {
		margin: 0 0 var(--space-m);
	}
	.grid {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
		gap: var(--space-s);
	}
	.tpl {
		display: flex;
		flex-direction: column;
		gap: var(--space-xs);
		height: 100%;
		padding: var(--card-pad);
		border: var(--border-s) solid var(--border);
		border-radius: var(--radius);
		background: var(--surface, transparent);
		color: inherit;
		text-decoration: none;
	}
	.tpl:hover,
	.tpl:focus-visible {
		border-color: var(--accent);
	}
	.tpl h2 {
		margin: 0;
		font-size: var(--size-m, 1.05rem);
	}
	.summary {
		margin: 0;
		flex: 1;
	}
	.companion {
		margin: 0;
	}
	.meta {
		margin: 0;
	}
</style>
