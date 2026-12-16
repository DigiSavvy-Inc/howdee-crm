<script lang="ts">
	// #812: one template — a read-only picture of the flow, what it needs, and "Use this template"
	// (the settings that matter, then a draft). Nothing is activated, enrolled or sent.
	import { enhance } from '$app/forms';
	import Breadcrumbs from '$lib/components/Breadcrumbs.svelte';
	import Modal from '$lib/components/Modal.svelte';
	let { data, form } = $props();

	let open = $state(false);
	let busy = $state(false);
	$effect(() => {
		if (form?.error) open = true;
	});
	const t = $derived(data.template);
	// Tag settings typed in the dialog, to warn while typing when no automation adds the tag.
	let tagInputs = $state<Record<string, string>>({});
	const added = $derived(new Set(data.addedTags.map((n: string) => n.toLowerCase())));
	function tagValue(key: string, fallback: unknown): string {
		return tagInputs[key] ?? String(fallback ?? '');
	}
</script>

<svelte:head><title>{t.name} · Automation templates</title></svelte:head>

<Breadcrumbs items={[{ label: 'Automations', href: '/automations' }, { label: 'Templates', href: '/automations/templates' }, { label: t.name }]} />

<div class="head">
	<h1>{t.name}</h1>
	{#if !form?.created}<button type="button" onclick={() => (open = true)}>Use this template</button>{/if}
</div>
<p class="summary">{t.summary}</p>
{#if t.companion}<p class="muted small">{t.companion}</p>{/if}

{#if form?.created}
	{@const c = form.created}
	<section class="card result" role="status" aria-labelledby="created-h">
		<h2 id="created-h">Draft created: {c.name}</h2>
		<p class="muted small">It is a draft: nothing is active, nobody is enrolled and nothing is sent.</p>
		{#if c.created_tags.length}
			<p><strong>Tags created:</strong> {c.created_tags.map((n) => `“${n}”`).join(', ')}</p>
		{:else}
			<p class="muted small">No tags were created: the ones it uses already existed.</p>
		{/if}
		{#if c.created_fields?.length}
			<p><strong>Date fields created:</strong> {c.created_fields.map((n) => `“${n}”`).join(', ')}</p>
		{/if}
		{#if c.to_finish.length}
			<p><strong>To finish</strong> before you can activate it{c.unfinished_steps ? ` (${c.unfinished_steps} steps are marked Unfinished)` : ''}:</p>
			<ul>
				{#each c.to_finish as item, i (i)}<li>{item}</li>{/each}
			</ul>
		{:else}
			<p>Nothing left to finish. Review it, then activate it when you are ready.</p>
		{/if}
		<p><a class="button" href="/automations/{c.automation_id}">Open the draft</a></p>
	</section>
{/if}

<section class="card" aria-labelledby="about-h">
	<h2 id="about-h">What it does</h2>
	<p>{t.about}</p>
	<h3>Starts when</h3>
	{#if data.startsWhen.length}
		<ul>
			{#each data.startsWhen as line, i (i)}<li>{line}</li>{/each}
		</ul>
	{:else}
		<p class="muted">Only when you enroll someone by hand.</p>
	{/if}
	<p class="small"><strong>Re-entry:</strong> {data.reentry}</p>
	{#if data.exitGoals.length}<p class="small"><strong>Ends early when:</strong> {data.exitGoals.join(' · ')}</p>{/if}
	<h3>Steps ({t.steps})</h3>
	<ol class="outline">
		{#each data.outline as line, i (i)}
			<li style="padding-left: {(line.length - line.trimStart().length) * 0.6}em">{line.trim()}</li>
		{/each}
	</ol>
</section>

{#if t.afterOn.length}
	<section class="card" aria-labelledby="after-h">
		<h2 id="after-h">After you switch it on</h2>
		<ul>
			{#each t.afterOn as line, i (i)}<li>{line}</li>{/each}
		</ul>
	</section>
{/if}

{#if data.toFinish.length}
	<section class="card" aria-labelledby="finish-h">
		<h2 id="finish-h">To finish after creating the draft</h2>
		<ul>
			{#each data.toFinish as line, i (i)}<li>{line}</li>{/each}
		</ul>
	</section>
{/if}

<section class="card" aria-labelledby="needs-h">
	<h2 id="needs-h">What it needs</h2>
	<ul class="needs">
		{#each data.needs as n, i (i)}
			<li>
				<span>{n.text}</span>
				<span class="badge" class:ok={n.ok}>{n.status}</span>
			</li>
		{/each}
	</ul>
	<p class="muted small">
		Every email comes with starter copy marked “Edit me”: each starts as an unfinished step you read, edit and save.
	</p>
</section>

<Modal title="Use “{t.name}”" bind:open>
	<form
		method="POST"
		action="?/use"
		class="settings"
		use:enhance={() => {
			busy = true;
			return async ({ update, result }) => {
				await update({ reset: false });
				busy = false;
				if (result.type === 'success') open = false;
			};
		}}
	>
		<label>
			<span>Name</span>
			<input name="name" type="text" value={t.name} maxlength="200" />
		</label>
		{#each data.settings as s (s.key)}
			<label>
				<span>{s.label}</span>
				{#if s.type === 'days' || s.type === 'hours'}
					<input name="s_{s.key}" type="number" min={s.min ?? 1} max={s.max ?? (s.type === 'days' ? 365 : 168)} step="1" value={s.value} required />
				{:else if s.type === 'time'}
					<input name="s_{s.key}" type="time" value={s.value ?? ''} required />
				{:else if s.type === 'tag'}
					<input
						name="s_{s.key}"
						type="text"
						maxlength="60"
						value={s.value ?? ''}
						required={!s.optional}
						oninput={(e) => (tagInputs[s.key] = (e.currentTarget as HTMLInputElement).value)}
					/>
					{#if s.needs_adder && tagValue(s.key, s.value).trim() && !added.has(tagValue(s.key, s.value).trim().toLowerCase())}
						<small class="warn" role="status">{data.noAdderWarning}</small>
					{/if}
				{:else if s.type === 'choice'}
					<select name="s_{s.key}">
						{#each s.options ?? [] as o (o.value)}
							<option value={o.value} selected={String(s.value) === o.value}>{o.label}</option>
						{/each}
					</select>
				{:else}
					<select name="s_{s.key}">
						<option value="" selected={s.value === null}
							>{s.type === 'date_field' && s.create_label ? `Use “${s.create_label}” (created if missing)` : 'Choose later'}</option
						>
						{#each s.options ?? [] as o (o.value)}
							<option value={o.value} selected={String(s.value) === o.value}>{o.label}</option>
						{/each}
					</select>
				{/if}
				{#if s.help}<small class="muted">{s.help}</small>{/if}
				{#if s.type === 'time'}<small class="muted">Workspace timezone: {data.timezone}</small>{/if}
			</label>
		{/each}
		<p class="muted small">Creates a draft. Tags it needs are created if missing. Nothing is activated or sent.</p>
		{#if form?.error}<p class="err" role="alert">{form.error}</p>{/if}
		<button type="submit" disabled={busy}>{busy ? 'Creating…' : 'Create draft'}</button>
	</form>
</Modal>

<style>
	.head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-s);
	}
	.head h1 {
		margin: 0;
	}
	.summary {
		margin: var(--space-xs) 0;
	}
	.card {
		margin-top: var(--card-gap);
	}
	.outline {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.outline li {
		margin: 2px 0;
	}
	.needs {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.needs li {
		display: flex;
		justify-content: space-between;
		gap: var(--space-s);
		padding: var(--space-xs) 0;
		border-bottom: var(--border-s) solid var(--border);
	}
	.badge {
		font-size: var(--size-s);
		white-space: nowrap;
	}
	.badge:not(.ok) {
		color: var(--muted, inherit);
	}
	.settings {
		display: flex;
		flex-direction: column;
		gap: var(--space-s);
	}
	.settings label {
		display: flex;
		flex-direction: column;
		gap: 2px;
	}
	.err {
		color: var(--danger);
	}
	.warn {
		color: var(--warning, var(--danger));
	}
</style>
