<script lang="ts">
	// #785 (docs/in-app-settings.md): one in-app setting that stands in for a Worker secret. Shows
	// where the value in effect comes from, a password input with Save, and Remove while a value is
	// saved in the app. Never receives the value itself: only `info` (source, last 4, who, when).
	import { enhance } from '$app/forms';
	import { askFirst } from '$lib/confirmed';
	import { storedSecretQuestion } from '$lib/delete-question';

	type Info = {
		source: 'worker' | 'app' | 'none';
		last4: string | null;
		setByLogin: string | null;
		setAt: string | null;
		keyReady: boolean;
		stored: boolean;
		unreadable: boolean;
	};

	let {
		info,
		label,
		envName,
		hint = '',
		setAction,
		removeAction,
		error = '',
		saved = false,
		removed = null
	}: {
		info: Info;
		label: string;
		/** The Worker secret this setting stands in for. */
		envName: string;
		hint?: string;
		/** Form action paths, e.g. `?/setAccountToken`. */
		setAction: string;
		removeAction: string;
		error?: string;
		saved?: boolean;
		/** After Remove: true = removed, false = nothing was saved, null = not this form. */
		removed?: boolean | null;
	} = $props();

	const fieldId = $derived(`app-secret-${envName.toLowerCase()}`);
	let busy = $state(false);
	const submit = () => {
		busy = true;
		return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => {
			await update({ reset: true });
			busy = false;
		};
	};

	const day = (at: string | null) => (at ? at.slice(0, 10) : '');
	const sourceText = $derived(
		info.source === 'worker'
			? 'Set as a Worker secret in Cloudflare.'
			: info.source === 'app'
				? `Set in the app${info.last4 ? `, ends in ${info.last4}` : ''}${info.setByLogin ? `, by @${info.setByLogin}` : ''}${info.setAt ? ` on ${day(info.setAt)}` : ''}.`
				: info.unreadable
					? `Saved in the app${info.setAt ? ` on ${day(info.setAt)}` : ''}, but it can't be read. Check MAIL_TOKEN_KEY, or save it again.`
					: 'Not set.'
	);
	const disabled = $derived(info.source === 'worker' || !info.keyReady);
</script>

<div class="app-secret">
	<form method="POST" action={setAction} use:enhance={askFirst(({ action }) => action.search !== removeAction || confirm(storedSecretQuestion(label, `The Worker secret ${envName} is used if it is set.`)), submit)}>
		<p class="small">{label}: {sourceText}</p>
		<label class="field" for={fieldId}>
			<span>{label}{#if hint} <span class="muted">({hint})</span>{/if}</span>
			<input id={fieldId} type="password" name="value" autocomplete="off" {disabled} />
		</label>
		{#if info.source === 'worker'}
			<p class="muted small">
				The {envName} value set in Cloudflare is in use. To manage it here instead, delete the {envName} secret in Cloudflare
				(Workers &amp; Pages, this Worker, Settings, Variables and Secrets), then save it on this page.
			</p>
		{:else if !info.keyReady}
			<p class="muted small">
				MAIL_TOKEN_KEY is not set, so this can't be saved in the app. Set MAIL_TOKEN_KEY in Cloudflare, or set {envName} there as
				a Worker secret.
			</p>
		{/if}
		{#if error}<p class="notice err" role="alert">{error}</p>{/if}
		{#if saved}<p class="notice ok" role="status">Saved.</p>{/if}
		{#if removed !== null}<p class="notice ok" role="status">{removed ? 'Removed.' : 'Nothing was saved in the app.'}</p>{/if}
		<div class="actions">
			<button type="submit" disabled={busy || disabled}>Save</button>
			{#if info.stored}
				<button type="submit" class="secondary" formaction={removeAction} formnovalidate disabled={busy}>Remove</button>
			{/if}
		</div>
	</form>
</div>

<style>
	form { display: flex; flex-direction: column; gap: var(--space-s); }
	p { margin: 0; max-width: 70ch; }
	.small { font-size: var(--size-xs); line-height: var(--line-xs); letter-spacing: var(--letter-spacing-xs); }
	.field { display: flex; flex-direction: column; gap: var(--space-xxs); font-size: var(--size-s); line-height: var(--line-s); letter-spacing: var(--letter-spacing-s); max-width: 32rem; }
	.actions { display: flex; flex-wrap: wrap; gap: var(--space-s); }
</style>
