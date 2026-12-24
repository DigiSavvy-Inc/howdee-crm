<script lang="ts">
	// #825: the Contacts page's groups rail (docs/contacts-groups.md). Lists · Segments · Tags with
	// their sizes; a row filters the table (`in=`, the active row clears it); a row menu opens,
	// renames, imports into, archives (admins) or deletes the group. At 1024px and up it sits
	// beside the table (foldable, remembered in localStorage); below that it is a drawer the page's
	// "Groups" button opens (`drawerOpen`), closed by Escape / Close / the backdrop with focus back
	// on that button (`onDrawerClosed`). While the drawer is open, Tab stays inside it (focus trap).
	// #846: a group rename / archive / delete, or a saved view's save / update / rename / share /
	// delete, whose result shows in the page's notice area closes the drawer too
	// (`closeForNotice`), so the result is seen; wide screens keep the rail as it is.
	import SegmentKindChip from './SegmentKindChip.svelte';
	import { onMount, tick } from 'svelte';
	import { enhance } from '$app/forms';
	import Icon from '$lib/components/Icon.svelte';
	import Modal from '$lib/components/Modal.svelte';
	import {
		RAIL_KINDS,
		RAIL_LIMIT,
		countLabel,
		groupsPageDeleteHref,
		loadRailCollapsed,
		railSections,
		saveRailCollapsed,
		saveRailCookie,
		type RailGroup,
		type RailKind
	} from '$lib/groups-rail';
	import { VIEW_HELP, VIEW_NAME_MAX, filterViews, viewGroupNote, viewsNaming, type RailView, type ViewGroupRef } from '$lib/contact-views';
	import type { SubmitFunction } from '$app/forms';

	let {
		groups,
		active,
		hrefFor,
		isAdmin = false,
		companies = 0,
		collapsed = $bindable(false),
		drawerOpen = $bindable(false),
		onCreate,
		onImport,
		onDrawerClosed,
		onNoticeDrawerClosed,
		views = [],
		viewSave = 'none',
		openedView = null,
		currentParams = '',
		columns = [],
		activeViewId = null,
		onViewOpened,
		viewGroups = []
	}: {
		/** #835: the view the rail highlights (the opened one first, see `pickViews`). */
		activeViewId?: number | null;
		/** #835: a view was just saved or updated: it is the opened view now. */
		onViewOpened?: (id: number) => void;
		/** #835: per saved view, the groups its filter names (for the archive / delete confirm). */
		viewGroups?: ViewGroupRef[];
		/** #835: saved views (the Views section at the top). */
		views?: RailView[];
		/** #835: which save controls to show (see `viewSaveMode`). */
		viewSave?: 'update' | 'new' | 'none';
		/** #835: the view last opened on this page, for Update view. */
		openedView?: RailView | null;
		/** #835: the page's address (`?…`), posted for the server to parse. */
		currentParams?: string;
		/** #835: the visible table columns, saved with a view. */
		columns?: string[];
		groups: Record<RailKind, RailGroup[]>;
		active: number | null;
		/** The row's link: `in=<id>`, or the group filter cleared when `id` is the active one. */
		hrefFor: (id: number) => string;
		isAdmin?: boolean;
		companies?: number;
		collapsed?: boolean;
		drawerOpen?: boolean;
		onCreate: (kind: RailKind) => void;
		onImport: (id: number) => void;
		/** `notice`: closed because a group action's result is in the page's notice area (#846). */
		onDrawerClosed?: () => void;
		/** #846: the drawer closed so a group / view action's result in the page's notice area can be
		 *  seen. The page puts focus back on its Groups button and reveals the notice. */
		onNoticeDrawerClosed?: () => void;
	} = $props();

	let query = $state('');
	let expanded = $state<RailKind[]>([]);
	const sections = $derived(railSections(groups, query, expanded));
	const SINGULAR: Record<RailKind, string> = { list: 'list', segment: 'segment', tag: 'tag' };

	let narrow = $state(false); // below 1024px: the rail is a drawer
	let searchInput = $state<HTMLInputElement | null>(null);
	let root = $state<HTMLElement | null>(null);

	onMount(() => {
		// The server already rendered the cookie's state. A fold saved only in localStorage (a visit
		// before the cookie existed) still applies, which moves the layout once, and the cookie is
		// written so the next load renders folded. An unreadable localStorage never unfolds it.
		if (!collapsed && loadRailCollapsed(typeof localStorage === 'undefined' ? null : localStorage)) {
			collapsed = true;
			saveRailCookie(document, true);
		}
		const mq = window.matchMedia('(max-width: 1023.98px)');
		const sync = () => (narrow = mq.matches);
		sync();
		mq.addEventListener('change', sync);
		return () => mq.removeEventListener('change', sync);
	});

	function setCollapsed(v: boolean) {
		collapsed = v;
		saveRailCollapsed(typeof localStorage === 'undefined' ? null : localStorage, v);
		saveRailCookie(typeof document === 'undefined' ? null : document, v);
	}

	// The drawer takes focus when it opens.
	let wasOpen = false;
	$effect(() => {
		const open = drawerOpen;
		if (open && !wasOpen) tick().then(() => searchInput?.focus());
		wasOpen = open;
	});
	function closeDrawer() {
		if (!drawerOpen) return;
		drawerOpen = false;
		onDrawerClosed?.();
	}
	/**
	 * #846: a group action's result is shown in the page's notice area (above the drawer). Below
	 * 1024px close the drawer so it can be seen; the page puts focus back on its Groups button and
	 * reveals the notice. Called after the action's own focus step, so on wide screens (the rail
	 * sits beside the content and stays) that focus is kept.
	 */
	function closeForNotice() {
		if (!narrow || !drawerOpen) return;
		drawerOpen = false;
		if (onNoticeDrawerClosed) onNoticeDrawerClosed();
		else onDrawerClosed?.();
	}

	// Row menu: one open at a time.
	let menuFor = $state<number | null>(null);
	let renaming = $state<number | null>(null);
	let renameValue = $state('');
	let renameError = $state('');
	let saving = $state(false);
	function toggleMenu(id: number) {
		menuFor = menuFor === id ? null : id;
	}
	async function startRename(g: RailGroup) {
		menuFor = null;
		renaming = g.id;
		renameValue = g.name;
		renameError = '';
		await tick();
		root?.querySelector<HTMLInputElement>(`#rail-rename-${g.id}`)?.select();
	}

	// Archive / delete confirm (one dialog each).
	let confirm = $state<{ op: 'archive' | 'delete'; group: RailGroup; kind: RailKind } | null>(null);
	let confirmOpen = $state(false);
	// #835: "N saved views filter by this group…" (no query: the page loaded the views).
	const confirmViewsNote = $derived(confirm ? viewGroupNote(viewsNaming(viewGroups, [confirm.group.id]), confirm.op) : null);
	function ask(op: 'archive' | 'delete', group: RailGroup, kind: RailKind) {
		menuFor = null;
		confirm = { op, group, kind };
		confirmOpen = true;
	}

	// #835: saved views — the rows the search shows, the row menu, rename, the save forms.
	const shownViews = $derived(filterViews(views, query));
	let viewMenu = $state<number | null>(null);
	let viewRenaming = $state<number | null>(null);
	let viewRenameValue = $state('');
	let viewError = $state('');
	let viewNaming = $state(false); // the "Save this view" / "Save as new" name field is open
	let viewName = $state('');
	let viewBusy = $state(false);
	let viewDelete = $state<RailView | null>(null);
	let viewDeleteOpen = $state(false);
	const columnsJson = $derived(JSON.stringify(columns));
	async function startViewRename(v: RailView) {
		viewMenu = null;
		viewRenaming = v.id;
		viewRenameValue = v.name;
		viewError = '';
		await tick();
		root?.querySelector<HTMLInputElement>(`#view-rename-${v.id}`)?.select();
	}
	/** The button that opened the name field, to focus again on Cancel or Escape. */
	let viewNamingFrom = 'view-save-new';
	async function startViewSave(from: string) {
		viewNamingFrom = from;
		viewNaming = true;
		viewName = '';
		viewError = '';
		await tick();
		root?.querySelector<HTMLInputElement>('#view-save-name')?.focus();
	}
	/** Close the name field (Cancel, Escape) and put focus back on the button that opened it. */
	async function cancelViewSave() {
		viewNaming = false;
		await tick();
		root?.querySelector<HTMLButtonElement>(`#${viewNamingFrom}`)?.focus();
	}
	/** Close the rename field (Cancel, Escape) and put focus back on the row's menu button. */
	async function cancelViewRename() {
		const id = viewRenaming;
		viewRenaming = null;
		await tick();
		if (id !== null) root?.querySelector<HTMLButtonElement>(`#view-more-${id}`)?.focus();
	}
	/**
	 * One `use:enhance` for every view form. A failure shows its message in the section. On
	 * success the page reloads its data where it is (`navigate: false`: the form's action address
	 * has no filters, and following it would drop the filter just saved), then focus moves to
	 * `focus(id)`. `open`: the saved / updated view becomes the opened one.
	 */
	function viewEnhance(opts: { done?: () => void; open?: boolean; focus?: (id: number | null) => string | null } = {}): SubmitFunction {
		return () => {
			viewBusy = true;
			viewError = '';
			return async ({ result, update }) => {
				viewBusy = false;
				if (result.type === 'failure') {
					viewError = String(result.data?.viewError ?? 'Not saved.');
					return;
				}
				const id = result.type === 'success' && typeof result.data?.viewId === 'number' ? result.data.viewId : null;
				opts.done?.();
				if (opts.open && id !== null) onViewOpened?.(id);
				await update({ navigate: false, reset: false });
				await tick();
				// #846: the success message (viewMessage) is in the page's notice area: on a phone
				// the drawer closes so it is seen. A failure (viewError) stays inline, drawer open.
				const sel = opts.focus?.(id);
				if (sel) root?.querySelector<HTMLElement>(sel)?.focus();
				if (result.type === 'success') closeForNotice();
			};
		};
	}
	const focusViewLink = (id: number | null) => (id !== null ? `#view-link-${id}` : null);
	const focusViewMore = (id: number | null) => (id !== null ? `#view-more-${id}` : null);

	// Focus trap for the drawer (a modal dialog under 1024px). The rail's own confirm dialog is a
	// separate Modal, so the trap stands down while it is open.
	const trapping = $derived(narrow && drawerOpen && !confirmOpen && !viewDeleteOpen);
	function focusables(): HTMLElement[] {
		return [
			...(root?.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select, textarea') ?? [])
		].filter((el) => el.offsetParent !== null || el === document.activeElement);
	}
	function trapTab(e: KeyboardEvent) {
		const els = focusables();
		if (!els.length) return;
		const first = els[0];
		const last = els[els.length - 1];
		const at = document.activeElement as HTMLElement | null;
		const inside = !!at && !!root?.contains(at);
		if (!inside || (e.shiftKey && at === first)) {
			e.preventDefault();
			(e.shiftKey ? last : first).focus();
		} else if (!e.shiftKey && at === last) {
			e.preventDefault();
			first.focus();
		}
	}
	function onWindowFocusIn(e: FocusEvent) {
		if (!trapping || !root) return;
		const t = e.target as Node | null;
		if (t && !root.contains(t)) focusables()[0]?.focus();
	}

	function onWindowClick(e: MouseEvent) {
		const inRow = !!(e.target as HTMLElement | null)?.closest?.('.rail-row');
		if (menuFor !== null && !inRow) menuFor = null;
		if (viewMenu !== null && !inRow) viewMenu = null;
	}
	function onWindowKey(e: KeyboardEvent) {
		if (e.key === 'Tab' && trapping) {
			trapTab(e);
			return;
		}
		if (e.key !== 'Escape' || e.defaultPrevented) return;
		if (menuFor !== null) {
			const id = menuFor;
			menuFor = null;
			root?.querySelector<HTMLButtonElement>(`#rail-more-${id}`)?.focus();
			e.preventDefault();
			return;
		}
		if (viewMenu !== null) {
			const id = viewMenu;
			viewMenu = null;
			root?.querySelector<HTMLButtonElement>(`#view-more-${id}`)?.focus();
			e.preventDefault();
			return;
		}
		if (viewRenaming !== null || viewNaming) {
			if (viewRenaming !== null) void cancelViewRename();
			if (viewNaming) void cancelViewSave();
			e.preventDefault();
			return;
		}
		if (renaming !== null) {
			renaming = null;
			e.preventDefault();
			return;
		}
		if (drawerOpen && narrow && !confirmOpen && !viewDeleteOpen) {
			e.preventDefault();
			closeDrawer();
		}
	}
</script>

<svelte:window onclick={onWindowClick} onkeydown={onWindowKey} onfocusin={onWindowFocusIn} />

{#if drawerOpen && narrow}
	<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
	<div class="rail-backdrop" onclick={closeDrawer}></div>
{/if}

<aside
	class="rail"
	class:collapsed={collapsed && !narrow}
	class:open={drawerOpen}
	bind:this={root}
	aria-label="Lists, segments and tags"
	role={narrow && drawerOpen ? 'dialog' : undefined}
	aria-modal={narrow && drawerOpen ? 'true' : undefined}
	id="contacts-groups-rail"
>
	{#if collapsed && !narrow}
		<button type="button" class="rail-show secondary" onclick={() => setCollapsed(false)} aria-expanded="false" aria-controls="contacts-groups-rail">
			<Icon name="chevron-right" size={16} /> Show groups
		</button>
	{:else}
		<div class="rail-head">
			<strong>Groups</strong>
			{#if narrow}
				<button type="button" class="secondary small" onclick={closeDrawer}>Close</button>
			{:else}
				<button type="button" class="rail-icon" onclick={() => setCollapsed(true)} aria-expanded="true" title="Hide groups" aria-label="Hide groups">
					<Icon name="chevron-left" size={16} />
				</button>
			{/if}
		</div>
		<input
			class="rail-search"
			type="search"
			bind:this={searchInput}
			bind:value={query}
			placeholder="Find a view, list, segment or tag"
			aria-label="Find a view, list, segment or tag"
			autocomplete="off"
			spellcheck="false"
		/>
		<div class="rail-scroll">
			<!-- #835: saved views, above Lists. Hidden while a search matches none of them. -->
			{#if !query.trim() || shownViews.length}
				<section class="rail-sec rail-views" aria-label="Views">
					<div class="rail-sec-head">
						<span class="rail-title">Views</span>
					</div>
					{#if views.length === 0}
						<p class="rail-empty muted">{VIEW_HELP}</p>
					{/if}
					<ul>
						{#each shownViews as v (v.id)}
							<li class="rail-row" class:cur={v.id === activeViewId}>
								{#if viewRenaming === v.id}
									<form
										method="POST"
										action="?/renameContactView"
										class="rail-rename"
										use:enhance={viewEnhance({ done: () => (viewRenaming = null), focus: focusViewMore })}
									>
										<input type="hidden" name="id" value={v.id} />
										<label class="sr-only" for="view-rename-{v.id}">New name for {v.name}</label>
										<input id="view-rename-{v.id}" name="name" bind:value={viewRenameValue} maxlength={VIEW_NAME_MAX} required autocomplete="off" />
										<span class="rail-rename-actions">
											<button type="submit" class="small" disabled={viewBusy}>Save</button>
											<button type="button" class="secondary small" onclick={cancelViewRename}>Cancel</button>
										</span>
									</form>
								{:else}
									<a
										class="rail-pick"
										href={v.href}
										data-sveltekit-reset="false"
										id="view-link-{v.id}"
										aria-current={v.id === activeViewId ? 'true' : undefined}
										title={v.id === activeViewId ? `Showing the view ${v.name}` : `Open the view ${v.name}`}
										onclick={() => {
											if (narrow) drawerOpen = false;
										}}
									>
										<span class="rail-name">{v.name}</span>
										{#if v.shared}<span class="rail-rules" title="Everyone on the team sees this view">Shared</span>{/if}
									</a>
									{#if v.canEdit || isAdmin}
										<button
											type="button"
											class="rail-icon rail-more"
											id="view-more-{v.id}"
											aria-expanded={viewMenu === v.id}
											aria-controls="view-menu-{v.id}"
											aria-label="More for the view {v.name}"
											onclick={() => (viewMenu = viewMenu === v.id ? null : v.id)}
										>
											<Icon name="more" size={16} />
										</button>
									{/if}
									{#if viewMenu === v.id}
										<div class="rail-menu" id="view-menu-{v.id}">
											{#if v.canEdit}
												<button type="button" onclick={() => startViewRename(v)}>Rename</button>
											{/if}
											{#if isAdmin}
												<form method="POST" action="?/shareContactView" class="rail-menu-form" use:enhance={viewEnhance({ done: () => (viewMenu = null), focus: focusViewMore })}>
													<input type="hidden" name="id" value={v.id} />
													<input type="hidden" name="shared" value={v.shared ? '0' : '1'} />
													<button type="submit" disabled={viewBusy}>{v.shared ? 'Make private' : 'Share with the team'}</button>
												</form>
											{/if}
											{#if v.canEdit}
												<button
													type="button"
													class="danger-text"
													onclick={() => {
														viewMenu = null;
														viewDelete = v;
														viewDeleteOpen = true;
													}}>Delete</button
												>
											{/if}
										</div>
									{/if}
								{/if}
							</li>
						{/each}
					</ul>
					{#if viewSave !== 'none' && !query.trim()}
						<div class="view-save">
							{#if viewNaming}
								<form
									method="POST"
									action="?/saveContactView"
									class="rail-rename"
									use:enhance={viewEnhance({ done: () => (viewNaming = false), open: true, focus: focusViewLink })}
								>
									<input type="hidden" name="params" value={currentParams} />
									<input type="hidden" name="columns" value={columnsJson} />
									<label class="sr-only" for="view-save-name">Name for this view</label>
									<input id="view-save-name" name="name" bind:value={viewName} maxlength={VIEW_NAME_MAX} required autocomplete="off" placeholder="View name" />
									<span class="rail-rename-actions">
										<button type="submit" class="small" disabled={viewBusy}>Save</button>
										<button type="button" class="secondary small" onclick={cancelViewSave}>Cancel</button>
									</span>
								</form>
							{:else if viewSave === 'update' && openedView}
								<span class="view-save-actions">
									{#if openedView.canEdit}
										<form method="POST" action="?/updateContactView" class="view-update" use:enhance={viewEnhance({ open: true, focus: focusViewLink })}>
											<input type="hidden" name="id" value={openedView.id} />
											<input type="hidden" name="params" value={currentParams} />
											<input type="hidden" name="columns" value={columnsJson} />
											<button type="submit" class="small" disabled={viewBusy} title="Store the current filters, sort and columns in “{openedView.name}”">Update view</button>
										</form>
									{/if}
									<button type="button" class="secondary small" id="view-save-as-new" onclick={() => startViewSave('view-save-as-new')}>Save as new</button>
								</span>
							{:else}
								<button type="button" class="secondary small" id="view-save-new" onclick={() => startViewSave('view-save-new')}>Save this view</button>
							{/if}
						</div>
					{/if}
					{#if viewError}<p class="rail-err" role="alert">{viewError}</p>{/if}
				</section>
			{/if}
			{#each sections as s (s.kind)}
				<section class="rail-sec" aria-label={s.title}>
					<div class="rail-sec-head">
						<span class="rail-title">{s.title}</span>
						<button type="button" class="rail-icon" onclick={() => {
								if (narrow) drawerOpen = false; // the New dialog takes focus, not the trap
								onCreate(s.kind);
							}} title="New {SINGULAR[s.kind]}" aria-label="New {SINGULAR[s.kind]}">
							<Icon name="add" size={16} />
						</button>
						<a class="rail-manage" href={s.manageHref}>Manage all</a>
					</div>
					{#if s.total === 0}
						<p class="rail-empty muted">None yet.</p>
					{/if}
					<ul>
						{#each s.items as g (g.id)}
							<li class="rail-row" class:cur={active === g.id}>
								{#if renaming === g.id}
									<form
										method="POST"
										action="?/renameGroup"
										class="rail-rename"
										use:enhance={() => {
											saving = true;
											return async ({ result, update }) => {
												saving = false;
												if (result.type === 'success') {
													// #835: refresh in place (the ?/action address has no filters);
													// focus back on the row's menu button. #846: on a phone the
													// drawer closes so the result notice is seen. A failure stays
													// inline (renameError) and keeps the drawer open.
													renaming = null;
													await update({ navigate: false });
													await tick();
													root?.querySelector<HTMLButtonElement>(`#rail-more-${g.id}`)?.focus();
													closeForNotice();
												} else if (result.type === 'failure') {
													renameError = String(result.data?.groupError ?? 'Not renamed.');
												} else {
													await update({ navigate: false });
												}
											};
										}}
									>
										<input type="hidden" name="id" value={g.id} />
										<label class="sr-only" for="rail-rename-{g.id}">New name for {g.name}</label>
										<input id="rail-rename-{g.id}" name="name" bind:value={renameValue} maxlength="60" required autocomplete="off" />
										<span class="rail-rename-actions">
											<button type="submit" class="small" disabled={saving}>Save</button>
											<button type="button" class="secondary small" onclick={() => (renaming = null)}>Cancel</button>
										</span>
										{#if renameError}<p class="rail-err" role="alert">{renameError}</p>{/if}
									</form>
								{:else}
									<a
										class="rail-pick"
										id="rail-link-{g.id}"
										href={hrefFor(g.id)}
										data-sveltekit-reset="false"
										aria-current={active === g.id ? 'true' : undefined}
										title={active === g.id ? `Showing ${g.name}. Click to show everyone.` : `Show contacts in ${g.name}`}
										onclick={() => {
											if (narrow) drawerOpen = false;
										}}
									>
										<span class="rail-name">{g.name}</span>
										{#if g.dynamic}<SegmentKindChip kind="dynamic" focusable={false} />{/if}
										<span class="rail-count" title={g.count === null ? 'Not counted yet' : undefined}>{countLabel(g.count)}</span>
									</a>
									<button
										type="button"
										class="rail-icon rail-more"
										id="rail-more-{g.id}"
										aria-expanded={menuFor === g.id}
										aria-controls="rail-menu-{g.id}"
										aria-label="More for {g.name}"
										onclick={() => toggleMenu(g.id)}
									>
										<Icon name="more" size={16} />
									</button>
									{#if menuFor === g.id}
										<div class="rail-menu" id="rail-menu-{g.id}">
											<a href="/lists/{g.id}">Open</a>
											<button type="button" onclick={() => startRename(g)}>Rename</button>
											{#if s.kind !== 'tag' && !g.dynamic}
												<button
													type="button"
													onclick={() => {
														menuFor = null;
														drawerOpen = false;
														onImport(g.id);
													}}>Import CSV into it</button
												>
											{/if}
											{#if isAdmin && s.kind !== 'tag'}
												<button type="button" onclick={() => ask('archive', g, s.kind)}>Archive</button>
											{/if}
											{#if g.quickDelete}
												<button type="button" class="danger-text" onclick={() => ask('delete', g, s.kind)}>Delete</button>
											{:else}
												<a href={groupsPageDeleteHref(s.kind, g.name)} title="More than 100 members, starts an automation, used by other rules or conditions, or sent a campaign: see the full warning on the {s.title} page"
													>Delete on the {s.title} page</a
												>
											{/if}
										</div>
									{/if}
								{/if}
							</li>
						{/each}
					</ul>
					{#if s.more || (expanded.includes(s.kind) && !query.trim() && s.total > RAIL_LIMIT)}
						<button
							type="button"
							class="rail-toggle linkish"
							onclick={() => (expanded = expanded.includes(s.kind) ? expanded.filter((k) => k !== s.kind) : [...expanded, s.kind])}
						>
							{s.more ? `Show all ${s.total}` : 'Show fewer'}
						</button>
					{/if}
				</section>
			{/each}
			{#if query.trim() && sections.length === 0 && shownViews.length === 0}
				<p class="rail-empty muted">No list, segment or tag matches “{query.trim()}”.</p>
			{/if}
			<a class="rail-companies" href="/companies">
				<Icon name="companies" size={16} /> Companies {#if companies}<span class="rail-count">{companies.toLocaleString('en-US')}</span>{/if}
			</a>
		</div>
	{/if}
</aside>

<Modal title={confirm ? `${confirm.op === 'archive' ? 'Archive' : 'Delete'} “${confirm.group.name}”?` : 'Confirm'} bind:open={confirmOpen}>
	{#if confirm}
		<form
			method="POST"
			action={confirm.op === 'archive' ? '?/archiveGroup' : '?/deleteGroup'}
			class="rail-confirm"
			use:enhance={() =>
				async ({ result, update }) => {
					// #835: refresh in place, keeping the filters (a filter on the group just deleted
					// or archived then shows its note); focus goes to the rail's search box.
					// #846: success and failure both land in the page's notice area; on a phone the
					// drawer closes so it is seen (focus then goes to the page's Groups button).
					confirmOpen = false;
					await update({ navigate: false });
					await tick();
					searchInput?.focus();
					if (result.type === 'success' || result.type === 'failure') closeForNotice();
				}}
		>
			<input type="hidden" name="id" value={confirm.group.id} />
			{#if confirm.op === 'archive'}
				<p>
					It disappears from pickers and from this rail. Members, campaign history and reports stay as they were, and Restore on the
					{RAIL_KINDS.find((k) => k.kind === confirm?.kind)?.title} page brings it back.
				</p>
			{:else}
				<p>The {SINGULAR[confirm.kind]} is deleted; its contacts are kept. This can't be undone.</p>
			{/if}
			<!-- #835: saved views (visible to this user) that filter by the group. -->
			{#if confirmViewsNote}<p class="warn-text">{confirmViewsNote}</p>{/if}
			<div class="rail-confirm-actions">
				<button type="button" class="secondary" onclick={() => (confirmOpen = false)}>Cancel</button>
				<button type="submit" class={confirm.op === 'delete' ? 'danger' : ''}>{confirm.op === 'archive' ? 'Archive' : 'Delete'}</button>
			</div>
		</form>
	{/if}
</Modal>

<Modal title={viewDelete ? `Delete the view “${viewDelete.name}”?` : 'Delete view'} bind:open={viewDeleteOpen}>
	{#if viewDelete}
		<form
			method="POST"
			action="?/deleteContactView"
			class="rail-confirm"
			use:enhance={() =>
				async ({ result, update }) => {
					viewDeleteOpen = false;
					if (result.type === 'failure') viewError = String(result.data?.viewError ?? 'Not deleted.');
					else {
						// Stay on the filtered page; focus goes back to the rail's search box.
						// #846: on a phone the drawer closes so the result notice is seen.
						await update({ navigate: false });
						await tick();
						searchInput?.focus();
						if (result.type === 'success') closeForNotice();
					}
				}}
		>
			<input type="hidden" name="id" value={viewDelete.id} />
			<p>
				Only the saved view is deleted. Contacts, lists, segments and tags stay as they are.{#if viewDelete.shared}{' '}It is shared, so it
					disappears for the whole team.{/if}
			</p>
			<div class="rail-confirm-actions">
				<button type="button" class="secondary" onclick={() => (viewDeleteOpen = false)}>Cancel</button>
				<button type="submit" class="danger">Delete</button>
			</div>
		</form>
	{/if}
</Modal>

<style>
	.view-save { padding: var(--space-xxs) var(--space-xs) 0; }
	.rail-confirm .warn-text { color: var(--warn); }
	.view-save-actions { display: flex; flex-wrap: wrap; gap: var(--space-xxs); }
	.rail-menu-form { margin: 0; display: block; }
	.rail-menu-form > button {
		display: block; text-align: left; width: 100%; padding: var(--space-xs) var(--space-s); border: 0; box-shadow: none; background: none;
		color: var(--text); font: inherit; font-size: var(--size-s); line-height: var(--line-s); border-radius: var(--radius-s); cursor: pointer;
	}
	.rail-menu-form > button:hover { background: var(--neutral-muted); }
	.view-update { margin: 0; }
	.rail {
		display: flex; flex-direction: column; gap: var(--space-s); min-width: 0; box-sizing: border-box;
		padding: var(--space-s); background: var(--surface); border-radius: var(--radius-m);
		box-shadow: 0 0 0 var(--border-s) var(--border);
	}
	/* Wide screens: a column beside the table with its own scroll bar. */
	@media (min-width: 1024px) {
		.rail {
			position: sticky; top: calc(var(--header-h, 0px) + var(--space-s)); align-self: start;
			max-height: calc(100vh - var(--header-h, 0px) - 2 * var(--space-s));
		}
		.rail.collapsed { padding: var(--space-xs); box-shadow: none; background: transparent; }
	}
	/* Narrow screens: a drawer from the left. */
	@media (max-width: 1023.98px) {
		.rail {
			position: fixed; top: 0; bottom: 0; left: 0; z-index: 60; width: min(340px, calc(100vw - var(--space-xl)));
			border-radius: 0 var(--radius-m) var(--radius-m) 0; box-shadow: var(--shadow-m);
			transform: translateX(-105%); visibility: hidden; transition: transform 150ms ease, visibility 0s linear 150ms;
		}
		.rail.open { transform: none; visibility: visible; transition: transform 150ms ease; }
		.rail-backdrop { position: fixed; inset: 0; z-index: 59; background: color-mix(in srgb, var(--neutral-10, #000) 35%, transparent); }
	}
	@media (prefers-reduced-motion: reduce) {
		.rail, .rail.open { transition: none; }
	}
	.rail-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-xs); }
	.rail-search { width: 100%; box-sizing: border-box; }
	.rail-scroll { overflow: auto; min-height: 0; flex: 1 1 auto; display: flex; flex-direction: column; gap: var(--space-s); }
	.rail-sec-head { display: flex; align-items: center; gap: var(--space-xxs); padding: 0 var(--space-xxs); }
	.rail-title {
		flex: 1; font-size: var(--size-xs); line-height: var(--line-xs); color: var(--muted); font-weight: var(--weight-ui-medium);
		text-transform: uppercase; letter-spacing: var(--tracking-l, 0.04em);
	}
	.rail-manage { font-size: var(--size-xs); line-height: var(--line-xs); white-space: nowrap; }
	ul { list-style: none; margin: 0; padding: 0; }
	.rail-row { position: relative; display: flex; align-items: center; border-radius: var(--radius-s); }
	.rail-row:hover, .rail-row.cur { background: var(--neutral-muted); }
	.rail-row.cur { box-shadow: inset 2px 0 0 var(--color-1); }
	.rail-pick {
		flex: 1; min-width: 0; display: flex; align-items: center; gap: var(--space-xs);
		padding: var(--space-xxs) var(--space-xs); color: var(--text); font-size: var(--size-s); line-height: var(--line-s);
	}
	.rail-pick:hover { text-decoration: none; }
	.rail-row.cur .rail-pick { font-weight: var(--weight-ui-medium); }
	.rail-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.rail-count { color: var(--muted); font-variant-numeric: tabular-nums; font-size: var(--size-xs); line-height: var(--line-xs); }
	.rail-rules {
		font-size: var(--size-xs); line-height: var(--line-xs); padding: 0 var(--space-xs); border-radius: var(--radius-full);
		background: var(--neutral-3); color: var(--text); flex: none;
	}
	.rail-icon {
		display: inline-flex; align-items: center; justify-content: center; min-width: 28px; min-height: 28px; padding: 0;
		background: transparent; color: var(--muted); border: 0; box-shadow: none; border-radius: var(--radius-s); cursor: pointer;
	}
	.rail-icon:hover { color: var(--text); background: var(--neutral-muted); }
	.rail-menu {
		position: absolute; right: 0; top: calc(100% + 2px); z-index: 30; min-width: 12rem; max-width: calc(100vw - 2 * var(--space-m));
		display: flex; flex-direction: column; padding: var(--space-xxs); background: var(--surface); border-radius: var(--radius-m);
		box-shadow: var(--border-shadow-s, 0 0 0 1px var(--border)), var(--shadow-m);
	}
	.rail-menu > a, .rail-menu > button {
		display: block; text-align: left; width: 100%; padding: var(--space-xs) var(--space-s); border: 0; box-shadow: none; background: none;
		color: var(--text); font: inherit; font-size: var(--size-s); line-height: var(--line-s); border-radius: var(--radius-s); cursor: pointer;
	}
	.rail-menu > a:hover, .rail-menu > button:hover { background: var(--neutral-muted); text-decoration: none; }
	.danger-text { color: var(--danger) !important; }
	.rail-rename { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-xxs); padding: var(--space-xxs); width: 100%; margin: 0; }
	.rail-rename input[name='name'] { flex: 1 1 8rem; min-width: 0; }
	.rail-rename-actions { display: inline-flex; gap: var(--space-xxs); }
	.rail-err { color: var(--danger); margin: 0; font-size: var(--size-xs); line-height: var(--line-xs); width: 100%; }
	.rail-empty { margin: 0; padding: 0 var(--space-xs); font-size: var(--size-s); line-height: var(--line-s); }
	.rail-toggle { align-self: flex-start; margin: var(--space-xxs) var(--space-xs) 0; font-size: var(--size-s); line-height: var(--line-s); }
	.linkish { background: none; border: 0; padding: 0; min-height: 0; color: var(--text); font: inherit; text-decoration: underline; text-decoration-color: var(--link-underline); cursor: pointer; box-shadow: none; }
	.rail-companies {
		display: flex; align-items: center; gap: var(--space-xs); padding: var(--space-xs); color: var(--text);
		font-size: var(--size-s); line-height: var(--line-s); box-shadow: inset 0 var(--border-s) 0 var(--border);
	}
	.rail-companies .rail-count { margin-left: auto; }
	.rail-show { display: inline-flex; align-items: center; gap: var(--space-xxs); white-space: nowrap; }
	.rail-confirm { display: flex; flex-direction: column; gap: var(--space-s); margin: 0; }
	.rail-confirm p { margin: 0; }
	.rail-confirm-actions { display: flex; gap: var(--space-xs); justify-content: flex-end; }
	.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
	@media (max-width: 768px) {
		.rail-pick, .rail-menu > a, .rail-menu > button { min-height: 40px; }
		.rail-icon { min-width: 40px; min-height: 40px; }
	}
</style>
