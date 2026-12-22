<script lang="ts">
	// #822: the Contacts page header's "Lists and segments" menu. New segment / list / tag open
	// the page's create modal; the Manage entries link to /groups/<kind>. Keyboard: Enter / Space /
	// ArrowDown opens on the first item, ArrowUp / ArrowDown / Home / End move, Escape closes and
	// returns focus to the button, Tab closes. Space on a Manage link follows it, as Enter does.
	// On open the menu is shifted sideways, if needed, so it stays inside the viewport (phones).
	import { tick } from 'svelte';
	import Icon from '$lib/components/Icon.svelte';

	type Kind = 'list' | 'segment' | 'tag';
	let { onCreate }: { onCreate: (kind: Kind) => void } = $props();

	const GROUP_MENU_ITEMS = [
		{ label: 'New segment', create: 'segment' },
		{ label: 'New list', create: 'list' },
		{ label: 'New tag', create: 'tag' },
		{ label: 'Manage segments', href: '/groups/segment' },
		{ label: 'Manage lists', href: '/groups/list' },
		{ label: 'Manage tags', href: '/groups/tag' }
	] as const;

	let open = $state(false);
	let root = $state<HTMLElement | undefined>();
	let button = $state<HTMLButtonElement | undefined>();
	let menu = $state<HTMLElement | undefined>();
	let shift = $state(0); // px the menu is moved sideways to stay on screen
	const GUTTER = 16; // keep in step with the max-width in the style block
	const menuId = `gm-${Math.random().toString(36).slice(2, 9)}`;

	function items(): HTMLElement[] {
		return root ? [...root.querySelectorAll<HTMLElement>('[role="menuitem"]')] : [];
	}
	function focusAt(i: number) {
		const list = items();
		if (!list.length) return;
		list[(i + list.length) % list.length].focus();
	}
	/** Move the open menu sideways so it sits between the viewport's gutters. */
	function place() {
		if (!menu) return;
		// The box as measured includes the shift already applied; work from the unshifted box.
		const r = menu.getBoundingClientRect();
		const left = r.left - shift;
		const right = r.right - shift;
		const vw = document.documentElement.clientWidth || window.innerWidth;
		let dx = 0;
		if (right > vw - GUTTER) dx = vw - GUTTER - right;
		if (left + dx < GUTTER) dx = GUTTER - left;
		shift = Math.round(dx);
	}
	async function openMenu(at = 0) {
		open = true;
		await tick();
		place();
		focusAt(at);
	}
	function close(refocus: boolean) {
		open = false;
		shift = 0;
		if (refocus) queueMicrotask(() => button?.focus());
	}
	function onButtonKey(e: KeyboardEvent) {
		if (e.key === 'ArrowDown') {
			e.preventDefault();
			openMenu(0);
		} else if (e.key === 'ArrowUp') {
			e.preventDefault();
			openMenu(-1);
		}
	}
	function onMenuKey(e: KeyboardEvent) {
		const list = items();
		const at = list.indexOf(document.activeElement as HTMLElement);
		if (e.key === 'ArrowDown') {
			e.preventDefault();
			focusAt(at + 1);
		} else if (e.key === 'ArrowUp') {
			e.preventDefault();
			focusAt(at - 1);
		} else if (e.key === 'Home') {
			e.preventDefault();
			focusAt(0);
		} else if (e.key === 'End') {
			e.preventDefault();
			focusAt(-1);
		} else if (e.key === 'Escape') {
			e.preventDefault();
			e.stopPropagation();
			close(true);
		} else if (e.key === 'Tab') {
			close(false);
		} else if (e.key === ' ' && document.activeElement instanceof HTMLAnchorElement) {
			e.preventDefault();
			document.activeElement.click();
		}
	}
	function onWindowClick(e: MouseEvent) {
		if (open && root && !root.contains(e.target as Node)) close(false);
	}
	function pick(kind: Kind) {
		close(false);
		onCreate(kind);
	}
</script>

<svelte:window onclick={onWindowClick} onresize={() => open && place()} />

<span class="gm" bind:this={root}>
	<button
		type="button"
		class="secondary gm-btn"
		bind:this={button}
		aria-haspopup="menu"
		aria-expanded={open}
		aria-controls={open ? menuId : undefined}
		onclick={() => (open ? close(false) : openMenu(0))}
		onkeydown={onButtonKey}
	>
		Lists and segments
		<Icon name="chevron-down" size={16} />
	</button>
	{#if open}
		<!-- svelte-ignore a11y_interactive_supports_focus -->
		<div
			class="gm-menu"
			role="menu"
			id={menuId}
			aria-label="Lists and segments"
			tabindex="-1"
			bind:this={menu}
			style:transform={shift ? `translateX(${shift}px)` : undefined}
			onkeydown={onMenuKey}
		>
			{#each GROUP_MENU_ITEMS as item, i (item.label)}
				{#if i === 3}<div class="gm-sep" role="separator"></div>{/if}
				{#if 'create' in item}
					<button type="button" role="menuitem" tabindex="-1" class="gm-item" onclick={() => pick(item.create)}>
						<Icon name="add" size={16} />
						{item.label}
					</button>
				{:else}
					<a role="menuitem" tabindex="-1" class="gm-item" href={item.href} onclick={() => close(false)}>
						<Icon name="settings" size={16} />
						{item.label}
					</a>
				{/if}
			{/each}
		</div>
	{/if}
</span>

<style>
	.gm { position: relative; display: inline-flex; }
	.gm-btn { display: inline-flex; align-items: center; gap: var(--space-xxs); }
	.gm-menu {
		position: absolute;
		right: 0;
		top: calc(100% + 4px);
		z-index: 30;
		background: var(--surface);
		box-shadow: var(--border-shadow-s), 0 8px 24px rgb(0 0 0 / 0.12);
		border-radius: var(--radius);
		padding: var(--space-xxs);
		min-width: 200px;
		max-width: calc(100vw - 32px); /* 2 x GUTTER */
		display: flex;
		flex-direction: column;
	}
	.gm-item {
		display: flex;
		align-items: center;
		gap: var(--space-xs);
		width: 100%;
		text-align: left;
		background: none;
		border: 0;
		color: var(--text);
		text-decoration: none;
		padding: var(--space-xs) var(--space-s);
		border-radius: var(--radius-xs);
		cursor: pointer;
		font-size: var(--size-s);
		min-height: 36px;
	}
	.gm-item:hover,
	.gm-item:focus-visible { background: var(--surface-subtle); }
	.gm-sep { height: 1px; margin: var(--space-xxs) 0; background: var(--border-muted); }
	@media (max-width: 640px) {
		.gm-menu { right: auto; left: 0; }
	}
</style>
