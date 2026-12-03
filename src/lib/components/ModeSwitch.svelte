<script lang="ts">
	// #774: the workspace-mode switch (Email · CRM · Sales). A radiogroup of three icon + label
	// buttons; Left / Right move and select. The layout owns the state and the save (optimistic,
	// reverted on failure); this component only draws it and reports a pick.
	import Icon from '$lib/components/Icon.svelte';
	import { MODE_CONFIG, WORKSPACE_MODES, stepMode, type WorkspaceMode } from '$lib/workspace-mode';

	let {
		mode,
		error = '',
		onpick
	}: { mode: WorkspaceMode; error?: string; onpick: (mode: WorkspaceMode) => void } = $props();

	let groupEl = $state<HTMLElement | null>(null);

	function focusMode(m: WorkspaceMode) {
		groupEl?.querySelector<HTMLButtonElement>(`button[data-mode="${m}"]`)?.focus();
	}

	function onKey(e: KeyboardEvent) {
		if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
		e.preventDefault();
		const next = stepMode(mode, e.key === 'ArrowRight' ? 1 : -1);
		onpick(next);
		focusMode(next);
	}
</script>

<div class="mode-switch">
	{#if error}<span class="mode-error" role="alert">{error}</span>{/if}
	<div class="mode-group" role="radiogroup" aria-label="Workspace mode" tabindex="-1" bind:this={groupEl} onkeydown={onKey}>
		{#each WORKSPACE_MODES as m (m)}
			{@const cfg = MODE_CONFIG[m]}
			<button
				type="button"
				role="radio"
				class="mode-btn"
				data-mode={m}
				aria-checked={mode === m}
				tabindex={mode === m ? 0 : -1}
				title={`${cfg.label} mode`}
				onclick={() => {
					if (mode !== m) onpick(m);
				}}
			>
				<Icon name={cfg.icon} size={16} />
				<span class="mode-label">{cfg.label}</span>
			</button>
		{/each}
	</div>
</div>

<style>
	.mode-switch {
		display: flex;
		align-items: center;
		justify-content: flex-end;
		gap: var(--space-s);
	}
	.mode-group {
		display: inline-flex;
		gap: var(--space-xxs);
		padding: var(--space-xxs);
		border-radius: var(--radius-s);
		background: var(--neutral-2);
		box-shadow: inset 0 0 0 var(--border-s) var(--border);
	}
	.mode-group:focus {
		outline: none;
	}
	.mode-btn {
		display: inline-flex;
		align-items: center;
		gap: var(--space-xxs);
		min-height: 28px;
		padding: var(--space-xxs) var(--space-xs);
		border: 0;
		border-radius: var(--radius-s);
		background: var(--color-none);
		box-shadow: none;
		color: var(--muted);
		font-family: var(--font-ui);
		font-size: var(--size-xs);
		line-height: var(--line-xs);
		font-weight: var(--weight-ui-regular);
		cursor: pointer;
	}
	.mode-btn:hover {
		color: var(--text);
		background: var(--neutral-3);
		box-shadow: none;
	}
	.mode-btn:focus-visible {
		box-shadow: var(--focus-halo);
	}
	/* Selected: filled background, heavier label and an edge — never colour alone. */
	.mode-btn[aria-checked='true'] {
		color: var(--navigation-active-foreground);
		background: var(--navigation-active-background);
		font-weight: var(--weight-ui-medium);
		box-shadow: inset 0 0 0 var(--border-s) var(--border);
	}
	.mode-btn[aria-checked='true']:focus-visible {
		box-shadow: inset 0 0 0 var(--border-s) var(--border), var(--focus-halo);
	}
	.mode-btn :global(svg) {
		display: block;
		flex: 0 0 auto;
	}
	.mode-error {
		color: var(--danger);
		font-size: var(--size-xs);
		line-height: var(--line-xs);
	}
	/* ≤ 768px: icons only; the label stays for assistive technology, `title` is the tooltip. */
	@media (max-width: 768px) {
		.mode-label {
			position: absolute;
			width: 1px;
			height: 1px;
			margin: -1px;
			overflow: hidden;
			clip: rect(0, 0, 0, 0);
			white-space: nowrap;
		}
		.mode-btn {
			min-width: 32px;
			min-height: 32px;
			justify-content: center;
		}
	}
</style>
