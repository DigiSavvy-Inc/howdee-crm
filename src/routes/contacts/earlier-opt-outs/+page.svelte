<script lang="ts">
	let { data } = $props();
</script>

<svelte:head><title>Subscribed again after opting out</title></svelte:head>

<div class="pagehead"><h1>Subscribed again after opting out</h1></div>
<p><a href="/contacts">Back to Contacts</a></p>

<section class="card">
	<p>
		These people were unsubscribed, their contact was deleted, and the same address was added again as
		subscribed. Nothing on record says they asked to come back. Some may have come back on purpose,
		for example by filling in a form.
	</p>
	<p class="muted">
		Nothing changes from this page. If someone did not ask to come back, open their page and choose
		Unsubscribe. If they did, tick them on the Contacts list and choose Resubscribe: that records it
		and takes them off this list.
	</p>
	{#if data.rows.length === 0}
		<p class="muted">Nobody.</p>
	{:else}
		<div class="table-wrap">
			<table>
				<thead><tr><th>Email</th><th>Name</th><th>Opted out</th><th>Reason</th><th>Added again</th></tr></thead>
				<tbody>
					{#each data.rows as r (r.id)}
						<tr>
							<td><a href="/contacts/{r.id}">{r.email}</a></td>
							<td>{r.name ?? ''}</td>
							<td class="muted">{r.opted_out_at.slice(0, 10)}</td>
							<td class="muted">{r.reason ?? 'No reason given'}</td>
							<td class="muted">{r.added_at.slice(0, 10)}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
		{#if data.more}<p class="muted">Showing the latest {data.cap}.</p>{/if}
	{/if}
</section>
