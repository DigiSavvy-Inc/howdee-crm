<script lang="ts">
	import { enhance } from '$app/forms';
	import { untrack } from 'svelte';
	import type { SubmitFunction } from '$app/forms';
	let { data, form } = $props();

	// #866: the switch starts from what is stored.
	let on = $state(untrack(() => data.cfg.on));
	const hours = Array.from({ length: 24 }, (_, h) => h);
	const hourText = (h: number) => `${String(h).padStart(2, '0')}:00`;
	const dayName = $derived(data.weekdays.find((w) => w.value === data.cfg.weekday)?.name ?? '');
	const keep: SubmitFunction = () =>
		async ({ update }) => {
			await update({ reset: false });
		};
</script>

<svelte:head><title>Report settings</title></svelte:head>

<h1>Reports</h1>

<section class="card" aria-labelledby="weekly-review">
	<h2 id="weekly-review">Weekly business review</h2>
	<p class="small">
		Once a week, email the Business review of the last 7 days to the admins listed below. It holds the same findings and figures
		as Reports, Business review with the 7-day range, including deal value and money owed, because everyone who gets it is an
		admin. It goes only to users of this app who are admins, not disabled, with a verified email address (checked again when it
		is sent), at most {data.max}, and never to a contact. A week with no findings sends nothing. Off until you turn it on.
	</p>
	<p class="small">
		Once a week means on the chosen day, and never less than {data.minGapDays} days after the last one, so changing the day or
		the time zone can't send two in one week. A bounce or a spam report on this email counts like any other for that
		address: an admin who is also a contact would be unsubscribed from marketing mail.
	</p>
	<p class="small">
		{#if data.cfg.on}
			Now: on, every {dayName} at {hourText(data.cfg.hour)} or the first check after it that day, in {data.zone}.
		{:else}
			Now: off. Nothing is sent.
		{/if}
	</p>

	<form method="POST" action="?/save" use:enhance={keep}>
		<input type="hidden" name="version" value={data.version} />
		<label class="check">
			<input type="checkbox" name="on" value="1" bind:checked={on} />
			Send the weekly business review by email
		</label>
		<div class="when">
			<label>
				Day
				<select name="weekday" value={data.cfg.weekday}>
					{#each data.weekdays as w (w.value)}
						<option value={w.value}>{w.name}</option>
					{/each}
				</select>
			</label>
			<label>
				Hour ({data.zone})
				<select name="hour" value={data.cfg.hour}>
					{#each hours as h (h)}
						<option value={h}>{hourText(h)}</option>
					{/each}
				</select>
			</label>
		</div>
		<div class="actions">
			<button type="submit">Save</button>
			{#if form && 'saved' in form && form.saved}<span class="ok" role="status">Saved.</span>{/if}
			{#if form && 'error' in form && typeof form.error === 'string'}<span class="err" role="alert">{form.error}</span>{/if}
		</div>
	</form>

	<h3>Who receives it</h3>
	{#if data.recipients.length === 0}
		<p class="small muted">Nobody yet. Turning the email on lists you.</p>
	{:else}
		<ul class="people">
			{#each data.recipients as r (r.id)}
				<li>
					<span class="who">
						{r.label}{#if r.email}<span class="muted"> ({r.email})</span>{/if}
						{#if r.problem}<span class="err small"> Skipped: {r.problem}.</span>{/if}
					</span>
					<form method="POST" action="?/removeRecipient" use:enhance={keep}>
						<input type="hidden" name="user_id" value={r.id} />
						<input type="hidden" name="version" value={data.version} />
						<button type="submit" class="secondary">{r.id === data.me ? 'Remove me' : 'Remove'}</button>
					</form>
				</li>
			{/each}
		</ul>
	{/if}
	<div class="actions">
		{#if !data.meListed}
			<form method="POST" action="?/addMe" use:enhance={keep}>
				<input type="hidden" name="version" value={data.version} />
				<button type="submit" class="secondary">Add me</button>
			</form>
		{/if}
		<form method="POST" action="?/test" use:enhance={keep}>
			<button type="submit" class="secondary" disabled={!!data.meProblem}>Send me a test now</button>
		</form>
	</div>
	<p class="small muted">
		You can add only yourself; you can remove anyone. The test goes to you alone and doesn't count as this week's email. One test a minute.
		{#if data.meProblem}You can't receive it: {data.meProblem}.{/if}
	</p>
	{#if form && 'tested' in form && typeof form.tested === 'string'}<p class="ok small" role="status">{form.tested}</p>{/if}
	{#if form && 'testError' in form && typeof form.testError === 'string'}<p class="err small" role="alert">{form.testError}</p>{/if}

	{#if data.run}
		<p class="small muted">
			{#if data.runState === 'done'}
				Last weekly run: {data.run.day}. Sent {data.run.sent}, skipped {data.run.skipped}, failed {data.run.failed}.
				{#if data.run.reason}{data.run.reason}{/if}
			{:else if data.runState === 'running'}
				This week's run ({data.run.day}) is in progress.
			{:else}
				Last weekly run: {data.run.day}. It did not finish, so some admins may not have got it. It is not tried again
				that week.
			{/if}
		</p>
	{/if}
</section>

<style>
	h1 {
		margin: 0 0 var(--space-m);
	}
	h2 {
		margin-top: 0;
	}
	h3 {
		font-size: var(--size-m);
		line-height: var(--line-m);
		margin: var(--space-m) 0 var(--space-xs);
	}
	.small {
		font-size: var(--size-s);
		line-height: var(--line-s);
	}
	.check {
		display: flex;
		align-items: center;
		gap: var(--space-xs);
	}
	.when {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-s);
		margin-top: var(--space-s);
	}
	.when label {
		display: flex;
		flex-direction: column;
		gap: var(--space-xxs);
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-s);
		margin-top: var(--space-s);
	}
	.people {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: var(--space-xs);
	}
	.people li {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: var(--space-xs);
		min-width: 0;
	}
	.who {
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.muted {
		color: var(--muted);
	}
	section {
		overflow-wrap: anywhere;
	}
</style>
