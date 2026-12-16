<script lang="ts">
	// #808: the trigger drawer's fields for "Contact is added", "Contact replies", "Field changes"
	// and "Date arrives". Posted as one hidden `trigger_config` JSON; the write layer validates it
	// ($lib/contact-triggers). "Tag is removed" uses the page's tag picker (trigger_list_id).
	import { untrack } from 'svelte';
	import SearchSelect from '$lib/components/SearchSelect.svelte';
	import EmailPicker from './EmailPicker.svelte';
	import {
		CONTACT_SOURCES,
		DEFAULT_DATE_TIME,
		DATE_DAYS_MAX,
		STANDARD_WATCH_FIELDS,
		parseContactAdded,
		parseDateTrigger,
		parseFieldChanged,
		parseReplyTrigger,
		type ContactSource,
		type DateRelation
	} from '$lib/contact-triggers';
	import type { EmailRef } from '$lib/engagement-trigger';

	type Field = { key: string; label: string; type: string };
	type Names = { campaigns: { id: number; subject: string }[]; steps: { id: number; label: string }[] };

	let {
		kind,
		config,
		automationId,
		fields,
		names
	}: {
		kind: 'contact_added' | 'replied' | 'field_changed' | 'date_arrives';
		/** The stored trigger_config of this kind (null = a new trigger). */
		config: string | null;
		automationId: number;
		fields: Field[];
		names: Names;
	} = $props();

	// The drawer mounts this fresh each time it opens, so the saved config is the start state.
	const raw = untrack(() => config);
	const added = parseContactAdded(raw);
	const reply = parseReplyTrigger(raw);
	const changed = parseFieldChanged(raw);
	const date = parseDateTrigger(raw);

	let sources = $state<ContactSource[]>([...added.added_via]);
	let email = $state<EmailRef>(reply.email);
	let emailLabel = $state(nameOf(reply.email));
	let field = $state(kind === 'date_arrives' ? (date?.field ?? '') : (changed?.field ?? ''));
	// #808: any change, a change to a value, or a change to blank ('' stored).
	let toMode = $state<'any' | 'value' | 'blank'>(changed?.to === null || changed?.to === undefined ? 'any' : changed.to === '' ? 'blank' : 'value');
	let to = $state(changed?.to ?? '');
	let relation = $state<DateRelation>(date?.relation ?? 'on');
	let days = $state(date?.days || 1);
	let time = $state(date?.time ?? DEFAULT_DATE_TIME);
	let yearly = $state(date?.yearly ?? false);

	function nameOf(ref: EmailRef): string {
		if (ref === 'any') return 'Any email';
		if ('campaign_id' in ref) return names.campaigns.find((c) => c.id === ref.campaign_id)?.subject ?? '(deleted email)';
		if ('step_id' in ref) return names.steps.find((s) => s.id === ref.step_id)?.label ?? '(deleted email step)';
		return 'Choose an email…';
	}
	function toggleSource(s: ContactSource, on: boolean) {
		sources = on ? [...sources.filter((x) => x !== s), s] : sources.filter((x) => x !== s);
	}

	const dateFields = $derived(fields.filter((f) => f.type === 'date'));
	// "Field changes": the standard contact fields it may watch, then the defined custom fields
	// (a key both lists have shows once). A saved field that's gone shows so the save names it.
	const watchFields = $derived([
		...STANDARD_WATCH_FIELDS.map((f) => ({ key: f.key, label: f.label })),
		...fields.filter((f) => !STANDARD_WATCH_FIELDS.some((s) => s.key === f.key)).map((f) => ({ key: f.key, label: f.label }))
	]);
	const choices = $derived(kind === 'date_arrives' ? dateFields : watchFields);
	const fieldOptions = $derived(
		choices
			.map((f) => ({ value: f.key, label: f.label }))
			.concat(field && !choices.some((f) => f.key === field) ? [{ value: field, label: `${field} (not defined)` }] : [])
	);
	const json = $derived.by(() => {
		if (kind === 'contact_added') return JSON.stringify({ added_via: sources });
		if (kind === 'replied') return JSON.stringify({ email });
		if (kind === 'field_changed') return JSON.stringify({ field, to: toMode === 'blank' ? '' : toMode === 'value' ? to.trim() || null : null });
		return JSON.stringify({ field, relation, days: relation === 'on' ? 0 : days, time, yearly });
	});
</script>

<input type="hidden" name="trigger_config" value={json} />

{#if kind === 'contact_added'}
	<fieldset class="ctf">
		<legend>Came in through</legend>
		<label class="checkbox"><input type="checkbox" checked={sources.length === 0} onchange={(e) => e.currentTarget.checked && (sources = [])} /> Any way</label>
		{#each CONTACT_SOURCES as s (s.value)}
			<label class="checkbox">
				<input type="checkbox" checked={sources.includes(s.value)} onchange={(e) => toggleSource(s.value, e.currentTarget.checked)} />
				{s.label} <span class="muted">({s.help})</span>
			</label>
		{/each}
	</fieldset>
	<p class="hint muted">
		Starts once for each new contact, a minute or two after it was added (so its lists and tags are in place first), in batches: a big
		import makes one pass per new contact. Contacts added before this automation was turned on are not started, and neither are contacts
		the assistant creates. Someone added through double opt-in starts when they confirm.
	</p>
{:else if kind === 'replied'}
	<div class="field">
		<span>Replies to</span>
		<EmailPicker {automationId} value={email} label={emailLabel} ariaLabel="Email they reply to" onpick={(ref, label) => ((email = ref), (emailLabel = label))} />
	</div>
	<p class="hint muted">
		Starts when a reply arrives through reply capture (the reply address on our emails) from the contact's own address. Out-of-office and
		other automatic replies don't count, and neither do replies synced from Gmail.
	</p>
{:else if kind === 'field_changed'}
	<div class="field">
		<span>Field</span>
		<SearchSelect bind:value={() => field, (v) => (field = String(v))} options={fieldOptions} placeholder="Choose a field…" ariaLabel="Field" />
	</div>
	<div class="ctf-row">
		<select bind:value={toMode} aria-label="Which change">
			<option value="any">Any change</option>
			<option value="value">Changes to</option>
			<option value="blank">Is cleared</option>
		</select>
		{#if toMode === 'value'}<input bind:value={to} maxlength="300" placeholder="a value" aria-label="New value" />{/if}
	</div>
	<p class="hint muted">
		Starts only when the value really changes: setting the value it already has starts nothing, and so does an import or bulk edit that
		writes the same value. “Changes to” ignores upper and lower case and spaces at either end, and starts only when the old value was
		something else. Changes made by the assistant don't start it. A new contact's first values don't count: use “Contact is added”.
	</p>
{:else}
	<div class="field">
		<span>Date field</span>
		<SearchSelect bind:value={() => field, (v) => (field = String(v))} options={fieldOptions} placeholder="Choose a date field…" ariaLabel="Date field" />
	</div>
	{#if !dateFields.length}<p class="hint muted">No date fields yet. Add one in Settings → Custom fields (type Date).</p>{/if}
	<div class="ctf-row">
		<select bind:value={relation} aria-label="When">
			<option value="on">On the day</option>
			<option value="before">Days before</option>
			<option value="after">Days after</option>
		</select>
		{#if relation !== 'on'}
			<input type="number" min="1" max={DATE_DAYS_MAX} step="1" bind:value={days} aria-label="Days" />
			<span>days</span>
		{/if}
		<label>at <input type="time" bind:value={time} aria-label="Time of day" /></label>
	</div>
	<label class="checkbox"><input type="checkbox" bind:checked={yearly} /> Every year (birthdays, renewals)</label>
	<p class="hint muted">
		The time is in Settings → Timezone. Checked once a day at that time; a date entered today after that time is picked up within 15
		minutes. Each contact starts once per date (once a year, every year), even if the date is corrected afterwards. A date that had already
		passed when it was entered or imported starts nobody, and neither do dates that passed before the automation was turned on.
	</p>
{/if}

<style>
	.ctf {
		display: flex;
		flex-direction: column;
		gap: var(--space-xxs);
		border: 0;
		padding: 0;
		margin: 0;
	}
	.ctf legend {
		font-size: var(--size-s);
		color: var(--muted);
		padding: 0;
	}
	.ctf-row {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-xs);
	}
	.ctf-row input[type='number'] {
		width: 6em;
	}
</style>
