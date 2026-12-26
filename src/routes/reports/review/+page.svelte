<script lang="ts">
	import Breadcrumbs from '$lib/components/Breadcrumbs.svelte';
	import BusinessAsk from '$lib/components/BusinessAsk.svelte';
	import { actionNotes, changeText, periodText, valueText } from '$lib/business-review-view';
	import { askWhyHref, askWhyQuestion } from '$lib/business-ask';

	let { data } = $props();

	const review = $derived(data.review);
	const groups = $derived(
		data.levels
			.map((l) => ({ ...l, items: review.findings.filter((f) => f.level === l.level) }))
			.filter((g) => g.items.length > 0)
	);
	const hasAct = $derived(review.findings.some((f) => f.level === 'act'));
	const labelOf = $derived(new Map(data.levels.map((l) => [l.level, l.label])));
</script>

<svelte:head><title>Business review</title></svelte:head>

<Breadcrumbs items={[{ label: 'Reports', href: '/reports' }, { label: 'Business review' }]} />

<h1>Business review</h1>

<div class="bar">
	<nav class="ranges" aria-label="Time range">
		{#each data.ranges as r (r.key)}
			<a href="?range={r.key}" aria-current={r.key === review.range.key ? 'page' : undefined} data-sveltekit-reset="false">{r.label}</a>
		{/each}
	</nav>
	<p class="dates">
		<strong>{periodText(review.range)}</strong> compared with {periodText(review.previous)}, in {data.zone}. Email findings
		use their own dates, shown on each card.
	</p>
</div>

<!-- #882: ask a business question; each finding's Ask why fills it. -->
<BusinessAsk />

{#if review.unreadable > 0}
	<p class="notice warn" role="status">
		Some reports could not be read, so findings that depend on them are missing. The list at the bottom says which.
	</p>
{/if}
{#if review.findings.length === 0}
	{#if review.unreadable === 0}
		<p class="notice" role="status">
			There isn’t enough activity yet for a review of this period. Each finding needs a minimum, such as 200 campaign sends,
			10 form submissions or 5 closed deals in the period; the list below says what each one is missing.
		</p>
	{/if}
{:else if !hasAct}
	<p class="notice ok" role="status">Nothing needs action for this period.</p>
{/if}

{#each groups as g (g.level)}
	<section class="group" aria-labelledby="group-{g.level}">
		<h2 id="group-{g.level}">{g.heading}</h2>
		<ul class="cards">
			{#each g.items as f (f.key)}
				{@const change = changeText(f)}
				<li class="card finding level-{f.level}">
					<span class="level">{labelOf.get(f.level)}</span>
					<h3>{f.headline}</h3>
					{#if f.actions?.length}
						<!-- #872: at most two next steps, each only opens a page (nothing is saved, sent or started). -->
						<p class="next">
							{#each f.actions as a, i (i)}
								{#if a.kind === 'main'}
									<a class="btn" href={a.href}>{a.label}</a>
								{:else}
									<a class="quiet" href={a.href}>{a.label}</a>
								{/if}
							{/each}
						</p>
						<!-- #872: a next step whose page is not exactly the counted set says so, one line each. -->
						{#each actionNotes(f.actions) as line (line)}<p class="next-note muted">{line}</p>{/each}
					{/if}
					<p class="figure">
						<strong>{f.figureText ?? valueText(f.figure, f)}</strong>
						{#if f.today}<span class="muted">today</span>{/if}
						{#if f.previous != null}<span class="muted">previous period {valueText(f.previous, f)}</span>{/if}
						{#if change}<span class="muted">change {change}</span>{/if}
					</p>
					<p class="detail">{f.detail}</p>
					{#if f.note}<p class="note muted">{f.note}</p>{/if}
					<p class="links">
						<a href={f.report.href}>See {f.report.label}</a>
						<!-- #882: fills the Ask box with a question about this finding; it does not send. -->
						<a
							href={askWhyHref(askWhyQuestion(f.headline, periodText(review.range)), { range: review.range.key })}
							data-sveltekit-reset="false">Ask why</a
						>
					</p>
				</li>
			{/each}
		</ul>
	</section>
{/each}

{#if review.skipped.length}
	<details class="skipped">
		<summary>Not shown, and why ({review.skipped.length})</summary>
		<ul>
			{#each review.skipped as s, i (i)}
				<li>{s.text}</li>
			{/each}
		</ul>
	</details>
{/if}

<style>
	h1 {
		margin: 0 0 var(--space-s);
	}
	.bar {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-s) var(--space-m);
		margin-bottom: var(--space-m);
		min-width: 0;
	}
	.ranges {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-xs);
	}
	.ranges a {
		padding: var(--space-xxs) var(--space-s);
		border: 1px solid var(--border);
		border-radius: var(--radius);
		font-size: var(--size-s);
		line-height: var(--line-s);
		text-decoration: none;
		color: var(--text);
	}
	.ranges a[aria-current='page'] {
		font-weight: var(--weight-ui-medium);
		border-color: var(--text);
	}
	.dates {
		margin: 0;
		min-width: 0;
		overflow-wrap: anywhere;
		font-size: var(--size-s);
		line-height: var(--line-s);
	}
	.group {
		margin-top: var(--space-l);
	}
	h2 {
		font-size: var(--size-m);
		line-height: var(--line-m);
		letter-spacing: var(--letter-spacing-m);
		margin: 0 0 var(--space-s);
	}
	.cards {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(min(100%, 22rem), 1fr));
		gap: var(--card-gap);
		min-width: 0;
	}
	.finding {
		display: flex;
		flex-direction: column;
		gap: var(--space-xs);
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.level {
		align-self: flex-start;
		font-size: var(--size-s);
		line-height: var(--line-s);
		font-weight: var(--weight-ui-medium);
		padding: 0 var(--space-xs);
		border: 1px solid var(--border);
		border-radius: var(--radius);
	}
	.level-act .level {
		border-color: var(--error);
	}
	.level-watch .level {
		border-color: var(--warn);
	}
	.level-good .level {
		border-color: var(--success);
	}
	h3 {
		margin: 0;
		font-size: var(--size-m);
		line-height: var(--line-m);
	}
	.figure {
		margin: 0;
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: var(--space-xxs) var(--space-s);
	}
	.figure strong {
		font-size: var(--size-l);
		line-height: var(--line-l);
		font-variant-numeric: tabular-nums;
	}
	.muted {
		color: var(--muted);
		font-size: var(--size-s);
	}
	.detail,
	.note {
		margin: 0;
	}
	/* #872: the next steps, right under the headline: one main button, one quiet link. */
	.next {
		margin: 0;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-xs) var(--space-m);
		min-width: 0;
	}
	.next .btn {
		display: inline-block;
		max-width: 100%;
		padding: var(--space-xxs) var(--space-s);
		border-radius: var(--radius);
		background: var(--btn-primary-bg);
		color: var(--btn-primary-text);
		font-size: var(--size-s);
		line-height: var(--line-s);
		font-weight: var(--weight-ui-medium);
		text-decoration: none;
	}
	.next-note {
		margin: 0;
		font-size: var(--size-s);
		line-height: var(--line-s);
	}
	.next .quiet {
		font-size: var(--size-s);
		line-height: var(--line-s);
	}
	.links {
		margin: 0;
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-xs) var(--space-m);
	}
	.skipped {
		margin-top: var(--space-l);
	}
	.skipped ul {
		margin: var(--space-s) 0 0;
		padding-left: var(--space-m);
		overflow-wrap: anywhere;
	}
</style>
