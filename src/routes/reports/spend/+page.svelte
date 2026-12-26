<script lang="ts">
	// Reports → Marketing spend (#880). Admins only. Every form refreshes this page in place.
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { tick } from 'svelte';
	import Breadcrumbs from '$lib/components/Breadcrumbs.svelte';
	import Modal from '$lib/components/Modal.svelte';
	import SpendChannelField from '$lib/components/SpendChannelField.svelte';
	import { formatMinor, minorInput, SEPARATE_COST_TEXT, SPEND_STATUS_TEXT, type SpendPreviewRow } from '$lib/marketing-spend';
	import type { SubmitFunction } from '$app/forms';

	let { data, form } = $props();

	type Preview = { rows: SpendPreviewRow[]; add: number; duplicate: number; repeat: number; problems: number; addHash: string; loadedBefore: boolean };
	type Result = { op?: string; ok?: string; error?: string; id?: number; preview?: Preview; csv?: string };
	const r = $derived((form ?? null) as Result | null);
	const preview = $derived(r?.op === 'csv' && r.preview ? r.preview : null);

	type Entry = (typeof data.entries)[number];
	let editing = $state<Entry | null>(null);
	let editOpen = $state(false);
	let deleting = $state<Entry | null>(null);
	let deleteOpen = $state(false);

	// One submit at a time: every submit button is off until the answer is in.
	let busy = $state<string | null>(null);
	// Mounts a form's fields afresh: each time Edit opens, after an add is saved, and
	// the file field after each preview (a file still picked there would win over the corrected box).
	// Never a form reset, which would blank an edited entry and drop what is typed in another form.
	let opened = $state(0);
	let addRound = $state(0);
	let fileRound = $state(0);
	/** The box of CSV rows: after a preview it holds the text that was read, from the box or the file. */
	let csvText = $state('');
	// The last answer belongs to the dialog that is open now, not to an earlier opening of it.
	let answered = $state(false);
	/** What a screen reader hears after a change; refusals are alerts beside their form. */
	let said = $state('');
	let deletedEl = $state<HTMLElement | null>(null);

	const submit =
		(op: 'add' | 'edit' | 'delete' | 'preview' | 'import'): SubmitFunction =>
		({ cancel }) => {
			if (busy) return cancel();
			busy = op;
			said = '';
			return async ({ update, result }) => {
				try {
					// The entry may already be gone: refresh the list behind the dialog, then show why.
					if (op === 'delete' && result.type === 'failure') await invalidateAll();
					await update({ reset: false, navigate: false });
					answered = true;
					if (op === 'preview') {
						fileRound++;
						if ((result.type === 'success' || result.type === 'failure') && typeof result.data?.csv === 'string') csvText = result.data.csv;
					}
					if (result.type === 'success') {
						if (op === 'add') addRound++;
						if (op === 'import') csvText = '';
						if (op === 'edit') editOpen = false;
						if (op === 'delete') deleteOpen = false;
						said = typeof result.data?.ok === 'string' ? result.data.ok : '';
					}
					// Each answer shows beside its form or row: bring it into view, clear of the sticky bars.
					await tick();
					document.querySelector('[data-answer]')?.scrollIntoView({ block: 'nearest' });
					// The deleted row's button is gone, so the focus goes to the answer.
					if (op === 'delete' && result.type === 'success') deletedEl?.focus({ preventScroll: true });
				} finally {
					busy = null;
				}
			};
		};

	function openEdit(e: Entry) {
		editing = e;
		opened++;
		answered = false;
		editOpen = true;
	}

	function openDelete(e: Entry) {
		deleting = e;
		answered = false;
		deleteOpen = true;
	}

	const rowsText = (n: number) => `${n} ${n === 1 ? 'row' : 'rows'}`;

	function dateRange(e: { start_date: string; end_date: string }): string {
		return e.start_date === e.end_date ? e.start_date : `${e.start_date} to ${e.end_date}`;
	}
</script>

<svelte:head><title>Marketing spend</title></svelte:head>

<Breadcrumbs items={[{ label: 'Reports', href: '/reports' }, { label: 'Marketing spend' }]} />

<div class="head">
	<h1>Marketing spend</h1>
	<a class="report-link" href="/reports/b/return-on-spend">Open Return on spend</a>
</div>
<p class="intro muted">
	Enter what you spend on each channel, like ads or events. The Return on spend report sets it against the new contacts, won
	deals and value each channel brought. Only admins see this page and that report.
</p>

<p class="sr" role="status">{said}</p>

{#if data.entries.length === 0}
	<section class="card empty">
		<h2>No spend entered yet</h2>
		<p>
			Start with one channel you pay for. Enter the first and last day the money covers, the channel (the source your contacts
			from it carry), and the amount. A whole month of ads is one entry: From the 1st, To the last day.
		</p>
		<p>Then open Return on spend to see the cost per new contact and per won deal for that channel.</p>
	</section>
{/if}

<section class="card" aria-labelledby="add-h">
	<h2 id="add-h">Add an entry</h2>
	<form method="POST" action="?/add" use:enhance={submit('add')} class="entry">
		{#key addRound}{@render fields('add', null)}{/key}
		<div class="actions"><button type="submit" disabled={busy !== null}>{busy === 'add' ? 'Adding…' : 'Add entry'}</button></div>
		{#if r?.op === 'add' && r.error}
			<p class="notice err" role="alert" data-answer>{r.error}</p>
		{:else if r?.op === 'add' && r.ok}
			<p class="notice ok" data-answer>{r.ok}</p>
		{/if}
	</form>
</section>

<section class="card" aria-labelledby="csv-h">
	<h2 id="csv-h">Load a CSV</h2>
	<p class="muted">
		The first line names the columns: from, to, channel, amount, and optionally label and note. Dates are YYYY-MM-DD. Nothing is
		saved until you confirm.
	</p>
	<form method="POST" action="?/preview" enctype="multipart/form-data" use:enhance={submit('preview')} class="csv">
		<label for="csv-text">Paste the rows</label>
		<textarea id="csv-text" name="csv" rows="5" bind:value={csvText} placeholder="from,to,channel,amount,label&#10;2026-03-01,2026-03-31,ads,1250.00,March ads"></textarea>
		<label for="csv-file">Or choose a file (after Preview its rows appear in the box above, to correct there)</label>
		{#key fileRound}<input id="csv-file" type="file" name="file" accept=".csv,text/csv" />{/key}
		<div class="actions">
			<button type="submit" class="secondary" disabled={busy !== null}>{busy === 'preview' ? 'Reading…' : 'Preview'}</button>
		</div>
	</form>
	{#if r?.op === 'csv' && r.error}
		<p class="notice err" role="alert" data-answer>{r.error}</p>
	{:else if r?.op === 'csv' && r.ok}
		<p class="notice ok" data-answer>{r.ok}</p>
	{/if}
	{#if preview}
		<div class="preview" aria-live="polite">
			{#if preview.loadedBefore}
				<p class="notice warn" role="status" data-answer={r?.error ? undefined : ''}>
					Every valid row of this file is already entered: it looks like a file you loaded before. Nothing will be added.
					{#if preview.problems}{rowsText(preview.problems)} can’t be added because of a problem (see Why).{/if}
					{SEPARATE_COST_TEXT}
				</p>
			{:else}
				<p class="notice" role="status" data-answer={r?.error ? undefined : ''}>
					{preview.add} will be added{preview.duplicate ? `, ${preview.duplicate} already entered` : ''}{preview.repeat
						? `, ${preview.repeat} repeated in this file`
						: ''}{preview.problems ? `, ${preview.problems} not added because of a problem` : ''}.
					{#if preview.duplicate}Rows already entered have the same dates, channel, amount and label as a saved entry, and are skipped. {SEPARATE_COST_TEXT}{/if}
				</p>
			{/if}
			<div class="table-wrap">
				<table>
					<thead>
						<tr><th>Line</th><th>What happens</th><th>Why</th><th>Dates</th><th>Channel</th><th class="num">Amount</th></tr>
					</thead>
					<tbody>
						{#each preview.rows as row (row.line)}
							<tr class="st-{row.status}">
								<td data-label="Line">{row.line}</td>
								<td data-label="What happens">{SPEND_STATUS_TEXT[row.status]}</td>
								<td data-label="Why" class="why" class:blank={!row.reason}>{row.reason ?? ''}</td>
								<td data-label="Dates">{row.entry ? dateRange(row.entry) : `${row.raw.start_date} ${row.raw.end_date}`.trim()}</td>
								<td data-label="Channel" class:blank={!row.channelLabel}>{row.channelLabel}</td>
								<td data-label="Amount" class="num">{row.entry ? formatMinor(row.entry.amount_minor) : row.raw.amount}</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
			{#if preview.add > 0}
				<form method="POST" action="?/import" use:enhance={submit('import')}>
					<input type="hidden" name="csv" value={r?.csv ?? ''} />
					<input type="hidden" name="expected" value={preview.addHash} />
					<input type="hidden" name="confirm" value="1" />
					<button type="submit" disabled={busy !== null}>{busy === 'import' ? 'Adding…' : `Add ${preview.add} ${preview.add === 1 ? 'entry' : 'entries'}`}</button>
				</form>
			{/if}
		</div>
	{/if}
</section>

{#if r?.op === 'delete' && r.ok}
	<p class="notice ok" data-answer tabindex="-1" bind:this={deletedEl}>{r.ok}</p>
{/if}
{#if data.entries.length}
	<section class="card" aria-labelledby="list-h">
		<h2 id="list-h">Entries</h2>
		<div class="table-wrap">
			<table>
				<thead>
					<tr><th>Dates</th><th>Channel</th><th>Label</th><th class="num">Amount</th><th>Added</th><th><span class="sr">Actions</span></th></tr>
				</thead>
				<tbody>
					{#each data.entries as e (e.id)}
						<tr>
							<td data-label="Dates">{dateRange(e)}</td>
							<td data-label="Channel">{e.channelLabel}</td>
							<td data-label="Label" class:blank={!e.label && !e.note}>{e.label ?? ''}{#if e.note}<span class="muted note">{e.note}</span>{/if}</td>
							<td data-label="Amount" class="num">{formatMinor(e.amount_minor)}</td>
							<td data-label="Added" class="muted">{e.created_at.slice(0, 10)}{e.created_by_login ? ` by ${e.created_by_login}` : ''}</td>
							<td>
								<div class="row-actions">
									<button type="button" class="secondary small" aria-label="Edit {e.channelLabel}, {dateRange(e)}" onclick={() => openEdit(e)}>Edit</button>
									<button type="button" class="secondary small danger" aria-label="Delete {e.channelLabel}, {dateRange(e)}" onclick={() => openDelete(e)}>Delete</button>
								</div>
								{#if r?.op === 'edit' && r.ok && r.id === e.id}<p class="notice ok" data-answer>{r.ok}</p>{/if}
							</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	</section>
{/if}

<Modal title="Edit entry" bind:open={editOpen}>
	{#if editing}
		{#key opened}
			<form method="POST" action="?/edit" use:enhance={submit('edit')} class="entry">
				<input type="hidden" name="id" value={editing.id} />
				{@render fields(`edit-${editing.id}`, editing)}
				{#if answered && r?.op === 'edit' && r.error && r.id === editing.id}<p class="notice err" role="alert" data-answer>{r.error}</p>{/if}
				<div class="actions"><button type="submit" disabled={busy !== null}>{busy === 'edit' ? 'Saving…' : 'Save'}</button></div>
			</form>
		{/key}
	{/if}
</Modal>

<Modal title="Delete entry" bind:open={deleteOpen}>
	{#if deleting}
		<p class="ask">
			Delete {formatMinor(deleting.amount_minor)} for {deleting.channelLabel}, {dateRange(deleting)}? It leaves Return on spend.
			This can’t be undone.
		</p>
		<form method="POST" action="?/delete" use:enhance={submit('delete')}>
			<input type="hidden" name="id" value={deleting.id} />
			{#if answered && r?.op === 'delete' && r.error && r.id === deleting.id}<p class="notice err" role="alert" data-answer>{r.error}</p>{/if}
			<div class="actions">
				<button type="button" class="secondary" onclick={() => (deleteOpen = false)}>Keep it</button>
				<button type="submit" class="danger" disabled={busy !== null}>{busy === 'delete' ? 'Deleting…' : 'Delete entry'}</button>
			</div>
		</form>
	{/if}
</Modal>

{#snippet fields(id: string, e: Entry | null)}
	<div class="grid">
		<div class="field">
			<label for="{id}-from">From</label>
			<input id="{id}-from" name="start_date" type="date" value={e?.start_date ?? ''} required />
		</div>
		<div class="field">
			<label for="{id}-to">To</label>
			<input id="{id}-to" name="end_date" type="date" value={e?.end_date ?? ''} required />
		</div>
		<div class="field">
			<SpendChannelField channels={data.channels} value={e?.channel ?? ''} {id} />
		</div>
		<div class="field">
			<label for="{id}-amount">Amount</label>
			<input id="{id}-amount" name="amount" inputmode="decimal" value={e ? minorInput(e.amount_minor) : ''} placeholder="1250.00" required />
		</div>
		<div class="field">
			<label for="{id}-label">Label (optional)</label>
			<input id="{id}-label" name="label" maxlength="80" value={e?.label ?? ''} />
		</div>
		<div class="field wide">
			<label for="{id}-note">Note (optional)</label>
			<textarea id="{id}-note" name="note" rows="2" maxlength="500" value={e?.note ?? ''}></textarea>
		</div>
	</div>
	<p class="muted hint">Dates are calendar days in Settings → Timezone; both days count. Use the currency you price deals in.</p>
{/snippet}

<style>
	.head {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		justify-content: space-between;
		gap: var(--space-s);
	}
	.intro {
		max-width: 60rem;
	}
	section.card {
		margin-top: var(--card-gap);
		min-width: 0;
	}
	h2 {
		margin-top: 0;
	}
	.grid {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(min(100%, 14rem), 1fr));
		gap: var(--space-s);
	}
	.field {
		display: flex;
		flex-direction: column;
		gap: var(--space-xxs);
		min-width: 0;
	}
	.field :global(select),
	.field :global(input),
	.field textarea {
		width: 100%;
		min-width: 0;
	}
	.field :global(label) {
		font-weight: 600;
	}
	.field.wide {
		grid-column: 1 / -1;
	}
	.csv {
		display: flex;
		flex-direction: column;
		gap: var(--space-xxs);
	}
	.csv textarea {
		width: 100%;
		box-sizing: border-box;
	}
	.csv input {
		max-width: 100%;
	}
	/* A long channel name wraps instead of widening the page or the dialog. */
	.ask,
	.notice {
		overflow-wrap: anywhere;
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-s);
		margin-top: var(--space-s);
	}
	.hint {
		margin-bottom: 0;
	}
	.table-wrap {
		/* Holds the hidden Actions heading, which would otherwise widen the page on a phone. */
		position: relative;
		overflow-x: auto;
		max-width: 100%;
	}
	table {
		width: 100%;
		border-collapse: collapse;
	}
	th,
	td {
		text-align: left;
		padding: var(--space-xxs) var(--space-xs);
		border-bottom: 1px solid var(--border);
		vertical-align: top;
	}
	.num {
		text-align: right;
		white-space: nowrap;
	}
	.note {
		display: block;
		white-space: pre-line;
	}
	.row-actions {
		white-space: nowrap;
		display: flex;
		gap: var(--space-xxs);
	}
	tr.st-error td,
	tr.st-duplicate td,
	tr.st-repeat td {
		color: var(--muted);
	}
	.preview {
		margin-top: var(--space-s);
	}
	[data-answer] {
		scroll-margin: calc(var(--header-h, 64px) + var(--space-s)) 0 var(--sticky-actions-bottom, 4rem);
	}
	/* Phones: each row is a small block, one line per filled field, so nothing is off to the side. */
	@media (max-width: 640px) {
		.table-wrap thead {
			position: absolute;
			width: 1px;
			height: 1px;
			overflow: hidden;
			clip: rect(0 0 0 0);
		}
		.table-wrap table,
		.table-wrap tbody,
		.table-wrap tr,
		.table-wrap td {
			display: block;
		}
		.table-wrap tr {
			padding: var(--space-xs) 0;
			border-bottom: 1px solid var(--border);
		}
		.table-wrap td {
			padding: var(--space-xxs) 0;
			border-bottom: 0;
			box-shadow: none;
			text-align: left;
			overflow-wrap: anywhere;
		}
		.table-wrap td.blank {
			display: none;
		}
		.table-wrap td[data-label]::before {
			content: attr(data-label) ': ';
			color: var(--muted);
			font-weight: 600;
		}
	}
	.sr {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip: rect(0 0 0 0);
		white-space: nowrap;
	}
</style>
