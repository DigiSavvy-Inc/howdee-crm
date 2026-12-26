<script lang="ts">
	// #880: the channel of a marketing spend entry. Offers the contact sources that exist, by their
	// plain names, and "Another channel" for one no contact has yet (a text field then appears).
	// Starts from the entry's own channel (or nothing for a new entry) when it mounts, and then keeps
	// what was picked while the page refreshes its data; mount it again to start over.
	import { untrack } from 'svelte';

	let {
		channels,
		value = '',
		id
	}: { channels: { value: string; label: string; contacts: number }[]; value?: string; id: string } = $props();

	const start = untrack(() => ({ value, known: channels.some((c) => c.value === value) }));
	let choice = $state(start.value === '' || start.known ? start.value : '__other');
	let other = $state(start.known ? '' : start.value);
</script>

<label for="{id}-channel">Channel</label>
<select id="{id}-channel" name="channel" bind:value={choice} required>
	<option value="" disabled>Pick a channel</option>
	{#each channels as c (c.value)}
		<option value={c.value}>{c.label}{c.contacts === 0 ? ' (no contacts yet)' : ''}</option>
	{/each}
	<option value="__other">Another channel</option>
</select>
{#if choice === '__other'}
	<label for="{id}-other">Channel name, as the source will be stored on contacts</label>
	<input id="{id}-other" name="channel_other" bind:value={other} maxlength="100" required />
{/if}
