<script lang="ts">
	// #836: everything that depends on a score, list, segment or tag about to be deleted (traced
	// through segments), for the delete dialogs. Renders nothing when nothing depends on it.
	import { IMPACT_PART_LABELS, impactIsEmpty, pausesOnImpact, type DeleteImpact } from '$lib/delete-impact';

	let { impact }: { impact: DeleteImpact | null | undefined } = $props();
</script>

{#if impact && !impactIsEmpty(impact)}
	<div class="impact">
		<p><strong>These depend on it.</strong> A rule that used it matches nobody afterwards.</p>
		{#if impact.segments.length}
			<p class="head">Segments</p>
			<ul>
				{#each impact.segments as s (s.id)}<li><a href="/lists/{s.id}">{s.name}</a> <span class="muted">(will show a Broken rule)</span></li>{/each}
			</ul>
		{/if}
		{#if impact.automations.length}
			<p class="head">Automations</p>
			<ul>
				{#each impact.automations as a (a.id)}
					<li>
						<a href="/automations/{a.id}">{a.name}</a>
						<span class="muted">({a.parts.map((p) => IMPACT_PART_LABELS[p]).join(', ')}; {pausesOnImpact(a) ? 'active, will be paused' : a.status})</span>
					</li>
				{/each}
			</ul>
		{/if}
		{#if impact.campaigns.length}
			<p class="head">Campaigns</p>
			<ul>
				{#each impact.campaigns as c (c.id)}
					<li>
						<a href="/campaign/{c.id}">{c.subject || '(no subject)'}</a>
						<span class="muted">({c.status}, {c.mode === 'exclude' ? 'as an exclusion' : 'as its audience'}; {c.status === 'scheduled' ? 'will be held, not sent' : 'cannot be sent until fixed'})</span>
					</li>
				{/each}
			</ul>
		{/if}
		{#if impact.scores?.length}
			<p class="head">Scores</p>
			<ul>
				{#each impact.scores as sc (sc.id)}
					<li>
						<a href="/settings/scoring/{sc.id}">{sc.name}</a>
						<span class="muted">(a condition uses it and is frozen: it awards and takes back nothing{sc.readers.length ? `; read by ${sc.readers.join(', ')}` : ''})</span>
					</li>
				{/each}
			</ul>
		{/if}
		{#if impact.forms?.length}
			<p class="head">Forms</p>
			<ul>
				{#each impact.forms as f (f.id)}<li><a href="/forms/{f.id}">{f.name}</a> <span class="muted">(a condition uses it and will count as false)</span></li>{/each}
			</ul>
		{/if}
		{#if impact.reports.length}
			<p class="head">Reports</p>
			<ul>
				{#each impact.reports as r (`${r.id ?? ''}:${r.key ?? ''}`)}
					<li>{#if r.id}<a href="/reports/{r.id}">{r.name}</a>{:else}{r.name} <span class="muted">(pinned, will be unpinned)</span>{/if}</li>
				{/each}
			</ul>
		{/if}
	</div>
{/if}

<style>
	.impact { border-left: 3px solid var(--warn, currentColor); padding-left: var(--space-s, 12px); margin: var(--space-s, 12px) 0; }
	.impact p { margin: 0 0 4px; }
	.head { font-weight: 600; margin-top: 8px; }
	ul { margin: 0 0 4px; padding-left: 20px; }
	li { overflow-wrap: anywhere; }
</style>
