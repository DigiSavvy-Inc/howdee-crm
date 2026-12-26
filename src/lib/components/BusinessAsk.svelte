<script lang="ts">
	import { afterNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';
	import { onMount, tick } from 'svelte';
	import { renderAssistantMarkdown } from '$lib/assistant-markdown';
	import { openAssistantThread } from '$lib/assistant.svelte';
	import { ASK_QUESTION_MAX, draftAfterAnswer, draftFromAskWhy, setupParts, type AskDraft } from '$lib/business-ask';

	// Ask about your business (#882): a question box answered only from the CRM's own reports
	// (read only, see src/lib/server/ai/business-ask.ts). On Reports and the Business review. An
	// "Ask why" link on a review finding arrives as ?ask=<question>: the box is filled (never sent)
	// and the parameter dropped with a shallow, replacing goto. It starts a new conversation, also when
	// it is clicked while an answer is being written.

	type Status = { available: boolean; message: string | null; canSetUp: boolean; examples: string[] };
	type Asked = { question: string; answer: string; reports: { name: string; href: string }[]; notes: string[] };

	let status = $state<Status | null>(null);
	let loadError = $state('');
	let draft = $state<AskDraft>({ question: '', fresh: false });
	let busy = $state(false);
	let error = $state('');
	let threadId = $state<number | null>(null);
	let asked = $state<Asked[]>([]);
	let inputEl = $state<HTMLTextAreaElement | null>(null);
	let boxEl = $state<HTMLElement | null>(null);
	let controller: AbortController | null = null;

	const canOpen = $derived(Boolean((page.data as { showAssistant?: boolean } | undefined)?.showAssistant));

	/** The question being answered: `draft` may already hold the next one. */
	let sent = $state('');
	const follow = $derived(asked.length > 0 && !draft.fresh);
	const placeholder = $derived(`For example: ${status?.examples[0] ?? 'where do new contacts come from?'}`);
	const render = (text: string) => renderAssistantMarkdown(text, [location.origin], { appLinksOnly: true, plainCode: true });

	onMount(async () => {
		try {
			const res = await fetch('/api/assistant/ask');
			if (!res.ok) throw new Error(String(res.status));
			status = (await res.json()) as Status;
		} catch {
			loadError = 'Asking questions is not available right now. Reload the page to try again.';
		}
	});

	afterNavigate(async (nav) => {
		if (nav.shallow || !nav.to) return;
		const ask = nav.to.url.searchParams.get('ask');
		if (ask == null) return;
		draft = draftFromAskWhy(ask);
		const next = new URL(nav.to.url.href);
		next.searchParams.delete('ask');
		goto(next, { shallow: true, replace: true, state: {} }).catch(() => {});
		await tick();
		boxEl?.scrollIntoView({ block: 'start' });
		inputEl?.focus();
	});

	function useExample(text: string) {
		draft.question = text;
		inputEl?.focus();
	}

	function startOver() {
		if (busy) return;
		threadId = null;
		asked = [];
		error = '';
		draft = { question: '', fresh: false };
		inputEl?.focus();
	}

	async function ask(e: SubmitEvent) {
		e.preventDefault();
		const q = draft.question.trim();
		if (!q || busy || !status?.available) return;
		if (draft.fresh) {
			threadId = null;
			asked = [];
			draft.fresh = false;
		}
		sent = q;
		busy = true;
		error = '';
		controller = new AbortController();
		try {
			const res = await fetch('/api/assistant/ask', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ question: q, thread_id: threadId }),
				signal: controller.signal
			});
			const body = (await res.json().catch(() => ({}))) as {
				error?: string;
				thread_id?: number;
				answer?: string;
				reports?: Asked['reports'];
				notes?: string[];
			};
			if (typeof body.thread_id === 'number') threadId = body.thread_id;
			if (!res.ok || typeof body.answer !== 'string') {
				error = body.error ?? 'The question could not be answered. Try again.';
				return;
			}
			asked.push({ question: q, answer: body.answer, reports: body.reports ?? [], notes: body.notes ?? [] });
			draft = draftAfterAnswer(draft, q);
		} catch {
			if (!controller?.signal.aborted) error = 'The question could not be answered. Try again.';
		} finally {
			busy = false;
			controller = null;
		}
	}

	function stop() {
		controller?.abort();
	}
</script>

{#snippet setupText(message: string)}
	{#each setupParts(message) as part, i (i)}{#if part.link && status?.canSetUp}<a href="/settings/assistant">{part.text}</a>{:else}{part.text}{/if}{/each}
{/snippet}

{#snippet kept()}
	<!-- Ask why with nothing to ask it: the question stays readable, to copy or ask later. -->
	{#if draft.question.trim()}
		<div class="kept" role="status">
			<p class="muted">This question can’t be asked until then:</p>
			<p>{draft.question}</p>
		</div>
	{/if}
{/snippet}

<section class="card ask" id="ask" bind:this={boxEl} aria-labelledby="ask-heading">
	<h2 id="ask-heading">Ask about your business</h2>
	<p class="muted intro">Answers come only from your own reports, with a link to each report used. Nothing is changed or sent.</p>

	{#if loadError}
		<p class="notice warn" role="status">{loadError}</p>
		{@render kept()}
	{:else if !status}
		<p class="muted">Loading…</p>
	{:else if !status.available}
		<p class="notice" role="status">{@render setupText(status.message ?? '')}</p>
		{@render kept()}
	{:else}
		{#each asked as a, i (i)}
			<article class="answer" aria-label="Answer">
				<p class="q"><strong>{a.question}</strong></p>
				<div class="md">{@html render(a.answer)}</div>
				{#each a.notes as n (n)}<p class="notice warn">{n}</p>{/each}
				{#if a.reports.length}
					<div class="used">
						<h3>Reports used</h3>
						<ul>
							{#each a.reports as r (r.href)}<li><a href={r.href}>{r.name}</a></li>{/each}
						</ul>
					</div>
				{/if}
			</article>
		{/each}

		<form onsubmit={ask}>
			<label for="ask-question">{follow ? 'Ask a follow-up' : 'Your question'}</label>
			<textarea
				id="ask-question"
				bind:this={inputEl}
				bind:value={draft.question}
				rows="2"
				maxlength={ASK_QUESTION_MAX}
				{placeholder}
				readonly={busy}
			></textarea>
			{#if busy && draft.question.trim() !== sent}<p class="muted waiting" role="status">Still answering: {sent}</p>{/if}
			<div class="actions">
				<button type="submit" disabled={busy || !draft.question.trim()}>{busy ? 'Working on it…' : 'Ask'}</button>
				{#if busy}<button type="button" class="secondary" onclick={stop}>Stop</button>{/if}
				{#if threadId && !busy}
					{#if canOpen}<button type="button" class="secondary" onclick={() => threadId && openAssistantThread(threadId)}>Open in the assistant</button>{/if}
					<button type="button" class="secondary" onclick={startOver}>Start over</button>
				{/if}
			</div>
			{#if error}<p class="notice err" role="alert">{@render setupText(error)}</p>{/if}
		</form>

		{#if !asked.length && status.examples.length}
			<div class="examples">
				<p class="muted">Try one of these:</p>
				<ul>
					{#each status.examples as ex (ex)}
						<li><button type="button" class="link" onclick={() => useExample(ex)}>{ex}</button></li>
					{/each}
				</ul>
			</div>
		{/if}
	{/if}
</section>

<style>
	.ask {
		display: flex;
		flex-direction: column;
		gap: var(--space-s);
		min-width: 0;
		overflow-wrap: anywhere;
		margin-bottom: var(--card-gap);
		scroll-margin-top: var(--header-h, 0px);
	}
	h2 {
		margin: 0;
		font-size: var(--size-m);
		line-height: var(--line-m);
	}
	h3 {
		margin: 0;
		font-size: var(--size-s);
		line-height: var(--line-s);
	}
	.intro,
	.kept p,
	.waiting,
	.q {
		margin: 0;
	}
	.muted {
		color: var(--muted);
		font-size: var(--size-s);
	}
	form {
		display: flex;
		flex-direction: column;
		gap: var(--space-xs);
		min-width: 0;
	}
	label {
		font-size: var(--size-s);
		font-weight: var(--weight-ui-medium);
	}
	textarea {
		width: 100%;
		max-width: 100%;
		box-sizing: border-box;
		resize: vertical;
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-xs);
	}
	.answer {
		display: flex;
		flex-direction: column;
		gap: var(--space-xs);
		padding-bottom: var(--space-s);
		border-bottom: 1px solid var(--border);
		min-width: 0;
	}
	.md :global(p),
	.md :global(ul),
	.md :global(ol) {
		margin: 0 0 var(--space-xs);
	}
	.md :global(table) {
		display: block;
		max-width: 100%;
		overflow-x: auto;
	}
	.used ul,
	.examples ul {
		margin: var(--space-xxs) 0 0;
		padding-left: var(--space-m);
	}
	.examples p {
		margin: 0;
	}
	.examples li {
		margin: var(--space-xxs) 0;
	}
	button.link {
		background: none;
		border: none;
		padding: 0;
		color: inherit;
		text-decoration: underline;
		text-decoration-color: var(--accent, currentColor);
		cursor: pointer;
		text-align: left;
		font: inherit;
	}
</style>
