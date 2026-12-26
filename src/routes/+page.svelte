<script lang="ts">
	import { IMPACT_PART_LABELS } from '$lib/delete-impact';
	import { TEST_TOOLS_NEED_ALLOWLIST } from '$lib/test-tools';
	import { enhance } from '$app/forms';
	import type { SubmitFunction } from '$app/forms';
	import { page } from '$app/state';
	import Avatar from '$lib/components/Avatar.svelte';
	import ActivityFeed from '$lib/components/ActivityFeed.svelte';
	import Icon from '$lib/components/Icon.svelte';
	import { relTime } from '$lib/reltime';
	import { viewEmailHref } from '$lib/view-email-href';
	import { TIER_LABELS, isTier } from '$lib/engagement-view';
	import TierTrend from '$lib/components/TierTrend.svelte';
	import ScoresOverview from '$lib/components/ScoresOverview.svelte';
	import EngagementHeatmap from '$lib/components/EngagementHeatmap.svelte';
	import { formatValue, stageBars, STALLED_DAYS } from '$lib/pipeline';
	import DeliverabilityAlerts from '$lib/components/DeliverabilityAlerts.svelte';
	import StatGroup from '$lib/components/StatGroup.svelte';
	import StatCell from '$lib/components/StatCell.svelte';
	import { formatRate, LEVEL_LABELS, trendDirection } from '$lib/deliverability-alerts';
	import { deltaText, deltaWarn, passText, plural, rateText, resendBadge, unsubWarn } from '$lib/last-campaign';
	import StagePill from '$lib/components/StagePill.svelte';
	import TierBadge from '$lib/components/TierBadge.svelte';
	import { DASHBOARD_ACTIONS, MODE_CONFIG, parseWorkspaceMode, type DashboardSectionKey, type DashboardTileKey } from '$lib/workspace-mode';

	let { data, form } = $props();
	// #775: header buttons, tiles and sections in the signed-in user's workspace mode's order.
	const dash = $derived(MODE_CONFIG[parseWorkspaceMode(data.mode)].dashboard);
	const tierLabel = (t: string) => (isTier(t) ? TIER_LABELS[t] : t);
	// Going cold (#116): "new segment…" reveals the name field.
	let coldSegment = $state('');

	// #305: digest trend, "↑ from 1.2%" — up = the rate got worse.
	function trendText(cur: number, prev: number): string {
		const d = trendDirection(cur, prev);
		return d === 'flat' ? `flat vs ${formatRate(prev)} last week` : `${d === 'up' ? 'up' : 'down'} from ${formatRate(prev)} last week`;
	}

	function feedUrl(key: string): string {
		const p = new URLSearchParams(page.url.searchParams.toString());
		if (key === 'all') p.delete('feed');
		else p.set('feed', key);
		const q = p.toString();
		return q ? `?${q}` : '/';
	}
	// #789: New deals this week — the direction in words, never by colour alone.
	function dealsDirection(cur: number, prev: number): string {
		if (cur === prev) return 'Same as the 7 days before';
		const d = cur - prev;
		return `${d > 0 ? 'Up' : 'Down'} ${Math.abs(d)} from ${prev} the 7 days before`;
	}
	// #789: "Add to pipeline" on a hot contact posts the Pipeline page's own `?/add` action with
	// `only_new=1`: a contact already on the board (a stale tab) is left alone, with a note.
	let hotMsg = $state<{ text: string; error: boolean } | null>(null);
	const hotAddEnhance: SubmitFunction = () => async ({ result, update }) => {
		if (result.type === 'failure') hotMsg = { text: String(result.data?.pipelineError ?? 'Could not add.'), error: true };
		else if (result.type === 'success' && result.data?.pipelineAlready) hotMsg = { text: 'Already on the board.', error: false };
		else hotMsg = null;
		await update();
	};
	const pctWidth = (n: number | null) => `${Math.max(0, Math.min(100, n ?? 0))}%`;
	const CLOSED_GROUPS = [
		{ key: 'won', label: 'Won', icon: 'stage-won' },
		{ key: 'lost', label: 'Lost', icon: 'stage-lost' }
	] as const;
	// #790: Next steps due's groups and its "Mine only" toggle (`?steps=mine`, other params kept).
	const STEP_GROUP_LABELS = { overdue: 'Overdue', today: 'Today', week: 'This week' } as const;
	function stepsUrl(mine: boolean): string {
		const p = new URLSearchParams(page.url.searchParams.toString());
		if (mine) p.set('steps', 'mine');
		else p.delete('steps');
		const s = p.toString();
		return s ? `?${s}` : '?';
	}
	// One clock per load so every relative time on the page agrees.
	const now = $derived.by(() => {
		void data;
		return new Date();
	});
</script>

<svelte:head><title>Dashboard</title></svelte:head>

<div class="head">
	<h1>Dashboard</h1>
	<div class="actions">
		<!-- #775: the mode's main action first and the only primary button. -->
		{#each dash.actions as key, i (key)}
			<a href={DASHBOARD_ACTIONS[key].href}><button class={i === 0 ? undefined : 'secondary'}>{DASHBOARD_ACTIONS[key].label}</button></a>
		{/each}
	</div>
</div>

<!-- #325: every banner sits in one stack, spaced from the header, each other and the tiles. -->
<div class="banners">
	{#if data.domainAlert.length}
		<!-- #304: a DMARC/SPF/DKIM/Return-Path check went from pass to fail. -->
		<div class="notice err" role="alert">
			{#each data.domainAlert as d (d.domain + d.key)}
				<div><strong><Icon name="alert" size={16} /> {d.text}.</strong> {d.summary}</div>
			{/each}
			<a href="/deliverability#domain-auth">Check domain authentication →</a>
		</div>
	{/if}
	{#if data.authBounces > 0}
		<div class="notice warn">
			<strong><Icon name="alert" size={16} /> {data.authBounces} bounce{data.authBounces === 1 ? '' : 's'} in the last 24 hours cite DMARC or a 5.7.x policy error.</strong>
			<a href="/deliverability#domain-auth">Check domain authentication →</a>
		</div>
	{/if}

	<!-- #305: post-send deliverability alerts (after #304's domain-auth banners). -->
	<DeliverabilityAlerts alerts={data.alerts} thresholds={data.digest.thresholds} />

	{#if data.preflightHolds?.length}
		<!-- #479: scheduled sends held because their pre-send checks failed at the send time. -->
		<div class="notice err" role="alert">
			<strong>{data.preflightHolds.length === 1 ? 'A scheduled send is held' : `${data.preflightHolds.length} scheduled sends are held`}</strong>
			— its pre-send checks failed when it was due. Nothing was sent.
			<ul class="held-list">
				{#each data.preflightHolds as h (h.id)}
					<li><a href="/campaign/{h.id}">{h.subject}</a>: Held: {h.summary}</li>
				{/each}
			</ul>
		</div>
	{/if}

	{#if data.brokenAttention && (data.brokenAttention.segments.length || data.brokenAttention.campaigns.length || data.brokenAttention.automations.length)}
		<!-- #836: things that use a deleted list, tag or score. #870: or a condition that could not be
		     read, or one that is not finished (#864, #867). Each links to where it is fixed. -->
		{@const ba = data.brokenAttention}
		<div class="notice err" role="alert">
			<strong>Needs attention: something uses a deleted list, tag or score, a condition that could not be read, or one that is not finished.</strong> A rule like that matches nobody, so
			these are held or paused until fixed. Nothing was sent to the people it left out.
			<ul class="held-list">
				{#each ba.campaigns as c (c.id)}
					<li>Campaign <a href="/campaign/{c.id}">{c.subject || '(no subject)'}</a>: {c.held ? 'held, not sent' : c.status === 'scheduled' ? 'will be held at its send time' : 'cannot be sent'}. Fix the audience.</li>
				{/each}
				{#each ba.automations as a (a.id)}
					<li>Automation <a href="/automations/{a.id}">{a.name}</a> ({a.status}): fix its {a.parts.map((p) => IMPACT_PART_LABELS[p]).join(', ')}.</li>
				{/each}
				{#each ba.segments as sg (sg.id)}
					<li>Segment <a href="/lists/{sg.id}">{sg.name}</a>: {sg.why || 'Broken rule.'} Remove or re-pick that rule.</li>
				{/each}
			</ul>
			{#if ba.segments.length}<a href="/groups/segment?broken=1">All segments with a Broken rule</a>{/if}
		</div>
	{/if}

	{#if data.formSendHolds?.length}
		<!-- #744: admins only; one line per form whose daily send limit held submissions. -->
		<div class="notice warn" role="status">
			<strong>A form reached its daily send limit.</strong> Its submissions are saved but nothing was sent for them.
			<ul class="held-list">
				{#each data.formSendHolds as f (f.form_id)}
					<li><a href="/forms/{f.form_id}?tab=submissions&status=held">{f.name}</a>: {f.held.toLocaleString()} held since {f.first_held_at.slice(0, 10)}</li>
				{/each}
			</ul>
		</div>
	{/if}

	{#if data.mailAllowlist}
		<p class="notice warn" role="status">{data.mailAllowlist}</p>
	{/if}

	{#if data.testToolsNeedAllowlist}
		<p class="notice warn" role="status">{TEST_TOOLS_NEED_ALLOWLIST}</p>
	{/if}

	{#if data.setupAttention > 0}
		<!-- #609: admins only (the load returns 0 for members). -->
		<!-- #892: no number here. Settings → Setup also checks the sending provider over the network,
		     so a count from this quick local check could differ from the count on that page. -->
		<p class="notice warn" role="status">
			Setup isn't finished: some required steps are still open.
			<a href="/settings/setup">Open Settings → Setup</a> to see them.
		</p>
	{/if}

	{#if data.health.heartbeatStale}
		<div class="notice err">
			<strong><Icon name="alert" size={16} /> The app's background clock looks stopped.</strong>
			{#if data.health.last_tick_at}
				It last ran at {data.health.last_tick_at} UTC ({data.health.tick_age_min} min ago); it should run every minute.
			{:else}
				It has never run, but {data.health.active_automations} automation{data.health.active_automations === 1 ? ' is' : 's are'} active.
			{/if}
			Scheduled sends, automation emails and background jobs are not running. An admin can check it in <a href="/settings/setup">Settings → Setup</a>.
		</div>
	{:else if data.automationLag}
		<!-- #887: the oldest due step of an active automation is more than 15 minutes late. -->
		<div class="notice warn" role="status">
			<strong><Icon name="alert" size={16} /> {data.automationLag}</strong>
			The background clock is running{#if data.health.last_tick_at} (last at {data.health.last_tick_at} UTC){/if}, but automations are falling behind. Check the automations for contacts that are stuck.
		</div>
	{/if}

	<!-- #536: a broadcast left mid-send, or a scheduled one the tick never picked up. -->
	{#if data.stuck.length > 0}
		<div class="notice warn" role="alert">
			<strong><Icon name="alert" size={16} /> {data.stuck.length} campaign{data.stuck.length === 1 ? '' : 's'} need{data.stuck.length === 1 ? 's' : ''} a look.</strong>
			<ul class="stuck">
				{#each data.stuck as s (s.kind + s.id)}
					<li>
						<a href="/campaign/{s.id}">{s.subject}</a>
						{#if s.kind === 'sending'}
							— still sending since {s.at} UTC ({s.accepted} sent so far); the send was interrupted.
						{:else if s.kind === 'queue'}
							<!-- #883: a best-time queue is only sent once it is complete. -->
							: its best-time queue stopped while it was being built ({s.at} UTC), so nobody in it has been sent this email. It will not finish on its own: open it and duplicate it to send it.
						{:else if s.kind === 'resend'}
							<!-- #883: a claimed resend is never retried by itself. -->
							: a resend to non-openers was left unfinished{#if s.at}{' '}({s.at} UTC), {s.accepted} email{s.accepted === 1 ? '' : 's'} of it recorded as sent{/if}. It will not be retried by itself, and some people may have received it. An admin can mark it as finished on the campaign page.
						{:else}
							— scheduled for {s.at} UTC and not sent yet. An admin can check the background clock in <a href="/settings/setup">Settings → Setup</a>.
						{/if}
					</li>
				{/each}
			</ul>
		</div>
	{/if}
</div>

{#snippet tile(key: DashboardTileKey)}
	{#if key === 'subscribers'}
		<StatCell href="/contacts" label="Subscribers" value={data.tiles.subscribers} subTitle="Last 30 days: new subscribed contacts, and people who left (unsubscribed, bounced, marked an email as spam or were suppressed)">
			<span class="up">+{data.tiles.new_subscribed_30d} new</span>
			<span class="down">−{data.tiles.unsubscribes_30d} left</span>
			<span>in 30d</span>
		</StatCell>
	{:else if key === 'sent_7d'}
		<StatCell label="Sent 7d" value={data.tiles.sent_7d} sub="emails sent in the last 7 days" />
	{:else if key === 'opens_7d'}
		<StatCell
			label="Opens 7d (incl. automatic)"
			value={data.tiles.opens_7d}
			sub={data.tiles.open_rate_7d === null ? 'no sends' : `${data.tiles.open_rate_7d}% unique open rate, automatic opens included`}
		/>
	{:else if key === 'awaiting_reply'}
		<StatCell
			href="/conversations?filter=awaiting"
			label="Awaiting reply"
			value={data.tiles.awaiting_reply}
			sub="conversation{data.tiles.awaiting_reply === 1 ? '' : 's'} where they wrote last"
		/>
	{:else if key === 'automations'}
		<StatCell
			href="/automations?status=active"
			label="Automations active"
			value={data.tiles.active_automations}
			sub="{data.tiles.active_enrollments} contact{data.tiles.active_enrollments === 1 ? '' : 's'} in flow"
		/>
	{:else if key === 'pipeline'}
		<StatCell
			href="/pipeline"
			label="Pipeline"
			value={data.pipeline.open_count}
			subTitle="Open cards' total value; cards that reached a won stage this month"
			sub="{formatValue(data.pipeline.open_value)} open · {data.pipeline.won_month_count} won this month{data.pipeline.won_month_value ? ` (${formatValue(data.pipeline.won_month_value)})` : ''}"
		/>
	{:else if key === 'going_quiet'}
		{#if data.goingQuiet !== null}
			<StatCell
				href={data.goingQuietHref}
				label="Going quiet"
				value={data.goingQuiet}
				sub="compan{data.goingQuiet === 1 ? 'y' : 'ies'} with hours in 90d, none in 30d"
			/>
		{/if}
	{:else if key === 'open_deals'}
		{@const p = data.sales?.summary ?? data.pipeline}
		<!-- #777: the split tiles read the Sales summary (loadPipelineSummary), the same numbers as the Pipeline strip. -->
		<StatCell href="/pipeline" label="Open deals" value={p.open_count} sub="cards in open stages" />
	{:else if key === 'open_value'}
		{@const p = data.sales?.summary ?? data.pipeline}
		<StatCell href="/pipeline" label="Open value" value={formatValue(p.open_value)} sub="total of open cards" />
	{:else if key === 'weighted_value'}
		<!-- #790: loadPipelineSummary's weighted value; says how many open deals it left out. -->
		{@const s = data.sales?.summary}
		<StatCell
			href="/pipeline"
			label="Weighted pipeline"
			value={formatValue(s?.weighted_value ?? 0)}
			sub={s?.weighted_excluded
				? `value × stage probability · ${plural(s.weighted_excluded, 'deal')} not counted (no value or probability)`
				: 'value × stage probability'}
		/>
	{:else if key === 'won_month'}
		{@const p = data.sales?.summary ?? data.pipeline}
		<StatCell
			href="/pipeline"
			label="Won this month"
			value={p.won_month_count}
			sub={p.won_month_value ? `${formatValue(p.won_month_value)} won` : 'cards that reached a won stage'}
		/>
	{:else if key === 'stalled_deals'}
		{@const stalled = data.sales?.stalled ?? 0}
		<StatCell
			href="/pipeline"
			label="Stalled deals"
			value={stalled}
			sub="open deal{stalled === 1 ? '' : 's'} past the stage's limit ({STALLED_DAYS} days unless set)"
			tone={stalled > 0 ? 'warn' : undefined}
		/>
	{/if}
{/snippet}

{#snippet engagementTiers()}
	<section class="card">
		<div class="cardhead"><h2>Engagement tiers</h2></div>
		<TierTrend tiers={data.tiers} trend={data.trend} />
		{#if data.scores.length}
			<div class="scores-module">
				<h3>Scores</h3>
				<ScoresOverview scores={data.scores} moveDays={data.scoreMoveDays} />
			</div>
		{/if}
	</section>
{/snippet}

{#snippet whenEngage()}
	<section class="card">
		<div class="cardhead"><h2>When people engage</h2></div>
		<EngagementHeatmap heat={data.heatmap} />
	</section>
{/snippet}

{#snippet goingCold()}
	<section class="card cold">
		<div class="cardhead">
			<h2>Going cold this month</h2>
			<span class="muted count">{data.cold.total}</span>
		</div>
		{#if data.cold.total === 0}
			<p class="muted">Nobody has slipped into a cooler tier in the last 30 days.</p>
		{:else}
			<ul class="items">
				{#each data.cold.contacts as c (c.id)}
					<li class="item">
						<Avatar contactId={c.id} name={c.name ?? c.email} size={20} />
						<span class="what"><a href="/contacts/{c.id}">{c.name || c.email}</a></span>
						<span class="muted when" title="{c.tier_changed_at}">{tierLabel(c.prev_tier)} → {tierLabel(c.tier)}</span>
					</li>
				{/each}
			</ul>
			{#if data.cold.total > data.cold.contacts.length}
				<p class="muted more-note">+ {data.cold.total - data.cold.contacts.length} more</p>
			{/if}
			<div class="cold-actions">
				<form method="POST" action="?/coldToSegment" use:enhance={() => async ({ update }) => update({ reset: false })}>
					<select name="segment_id" bind:value={coldSegment} aria-label="Segment">
						<option value="">New segment…</option>
						{#each data.segments as sg (sg.id)}<option value={String(sg.id)}>{sg.name}</option>{/each}
					</select>
					{#if coldSegment === ''}
						<input name="new_segment" placeholder="Segment name" value="Going cold" aria-label="New segment name" required />
					{/if}
					<button type="submit" class="secondary">Add all to segment</button>
				</form>
				<form method="POST" action="?/coldEnroll" use:enhance={() => async ({ update }) => update({ reset: false })}>
					<select name="automation_id" aria-label="Automation" required disabled={data.automations.length === 0}>
						{#if data.automations.length === 0}
							<option value="">No active automations</option>
						{:else}
							{#each data.automations as a (a.id)}<option value={a.id}>{a.name}</option>{/each}
						{/if}
					</select>
					<button type="submit" class="secondary" disabled={data.automations.length === 0}>Enroll all</button>
				</form>
			</div>
		{/if}
		{#if form?.coldError}<p class="err">{form.coldError}</p>{/if}
		{#if form?.coldOk}
			<p class="ok">
				{form.coldOk}
				{#if form.coldListId}<a href="/lists/{form.coldListId}">View →</a>{/if}
				{#if form.coldAutomationId}<a href="/automations/{form.coldAutomationId}">View →</a>{/if}
			</p>
		{/if}
	</section>
{/snippet}

{#snippet lastCampaign()}
	<!-- #451: how the newest sent broadcast did. A resend is the same campaign row, so every
	     link goes to the primary campaign. Spans the full grid width;
	     hidden until something was sent. -->
	{#if data.last}
		{@const l = data.last}
		{@const badge = resendBadge(l, l.resend_scheduled)}
		{@const openD = deltaText(l.open_delta)}
		{@const clickD = deltaText(l.click_delta)}
		<section class="card last-campaign">
			<div class="cardhead">
				<h2>Last campaign</h2>
				<a class="more" href="/campaign/{l.id}">Full report →</a>
			</div>
			<p class="last-subj">
				<a href="/campaign/{l.id}" title={l.subject}>{l.subject}</a>
				{#if badge}<span class="badge type resent">{badge}</span>{/if}
			</p>
			<p class="muted last-meta">
				Sent <time title="{l.sent_at} UTC">{relTime(l.sent_at, now)}</time> · to {l.audience}{#if l.audience_kind === 'segment'}&nbsp;(segment){/if}
				· {plural(l.recipient_count, 'recipient')}
			</p>
			<StatGroup label="Last campaign stats">
				<StatCell
					href="/campaign/{l.id}?who=sent"
					label="Sent"
					value={l.sent}
					sub={l.errored > 0 ? `${l.errored} failed` : undefined}
				/>
				<StatCell href="/campaign/{l.id}?who=opens" label="Opened (incl. automatic opens)" value={rateText(l.open_rate)} tone={deltaWarn(l.open_delta) ? 'warn' : undefined}>
					{plural(l.opens, 'contact')}{#if openD}<br />{openD}{/if}
				</StatCell>
				<StatCell href="/campaign/{l.id}?who=clicks" label="Clicked" value={rateText(l.click_rate)} tone={deltaWarn(l.click_delta) ? 'warn' : undefined}>
					{plural(l.clicks, 'contact')}{#if clickD}<br />{clickD}{/if}
				</StatCell>
				<StatCell
					href="/campaign/{l.id}?who=unsubs"
					label="Unsubscribed"
					value={l.unsubs}
					sub={rateText(l.unsub_rate)}
					tone={unsubWarn(l.unsub_rate) ? 'warn' : undefined}
				/>
				<StatCell
					href="/campaign/{l.id}?who=bounces"
					label="Bounced"
					value={l.bounces + l.spam}
					sub="{l.spam} spam"
					tone={l.spam > 0 ? 'warn' : undefined}
				/>
				<StatCell href="/campaign/{l.id}" label="Replied" value={l.replies} />
			</StatGroup>
			{#if l.passes}
				<ul class="passes muted">
					<li><strong>Original:</strong> {passText(l.passes.original)}</li>
					<li>
						<strong>Resend:</strong> {passText(l.passes.resend)}{#if l.resend_subject && l.resend_subject !== l.subject}&nbsp;· “{l.resend_subject}”{/if}
					</li>
				</ul>
			{/if}
		</section>
	{/if}
{/snippet}

{#snippet activity()}
	<section class="card feed">
		<div class="cardhead">
			<h2>Activity</h2>
			<form
				method="POST"
				action="?/feedSize"
				use:enhance={() =>
					async ({ update }) => {
						await update({ reset: false });
					}}
			>
				<label class="muted size">
					Show
					<select name="size" onchange={(e) => e.currentTarget.form?.requestSubmit()}>
						{#each data.feedSizes as n (n)}
							<option value={n} selected={n === data.feedSize}>{n}</option>
						{/each}
					</select>
				</label>
			</form>
		</div>
		<nav class="chips">
			{#each data.feedFilters as f (f.key)}
				<a class="chip" class:on={data.feed === f.key} href={feedUrl(f.key)} data-sveltekit-reset="false">{f.label}</a>
			{/each}
		</nav>
		{#if data.activity.length === 0}
			<p class="muted">Nothing here yet.</p>
		{:else}
			<ActivityFeed items={data.activity} {now} />
		{/if}
	</section>
{/snippet}

{#snippet accounts()}
	<!-- #388: top 5 companies by open items in their latest account brief. -->
	{#if data.accounts.length}
		<section class="card">
			<div class="cardhead">
				<h2>Accounts to look at</h2>
				<a class="more" href="/companies">Companies →</a>
			</div>
			<ul class="items">
				{#each data.accounts as a (a.company_id)}
					<li class="item">
						<span class="what">
							<a href="/companies/{a.company_id}#brief">{a.name}</a>
							{#if a.one_liner}<span class="muted detail">{a.one_liner}</span>{/if}
						</span>
						<span class="muted when">{a.open_items} open</span>
					</li>
				{/each}
			</ul>
		</section>
	{/if}
{/snippet}

{#snippet deliverability()}
	<!-- #305: last 7 days against the 7 before; arrows point at the rate's direction. -->
	<section class="card digest">
		<div class="cardhead">
			<h2>Deliverability this week</h2>
			<a class="more" href="/deliverability">Details →</a>
		</div>
		{#if data.digest.current.sent === 0}
			<p class="muted">Nothing delivered or bounced in the last 7 days.</p>
		{:else}
			{@const d = data.digest}
			<ul class="items">
				<li class="item">
					<span class="what">Sends</span>
					<span class="when"><strong>{d.current.sent}</strong> <span class="muted">({d.previous.sent} last week)</span></span>
				</li>
				<li class="item">
					<span class="what">
						Hard bounces
						<span class="badge lvl-{d.hardLevel}">{LEVEL_LABELS[d.hardLevel]}</span>
					</span>
					<span class="when" title="Warning {formatRate(d.thresholds.hardWarn)}, critical {formatRate(d.thresholds.hardCrit)}">
						<strong>{formatRate(d.current.hardRate)}</strong>
						<span class="trend t-{trendDirection(d.current.hardRate, d.previous.hardRate)}"><Icon name="arrow-up" size={16} /></span>
						<span class="muted">{trendText(d.current.hardRate, d.previous.hardRate)}</span>
					</span>
				</li>
				<li class="item">
					<span class="what">All bounces</span>
					<span class="when"><strong>{formatRate(d.current.bounceRate)}</strong> <span class="muted">({d.current.bounces})</span></span>
				</li>
				<li class="item">
					<span class="what">
						Complaints
						<span class="badge lvl-{d.complaintLevel}">{LEVEL_LABELS[d.complaintLevel]}</span>
					</span>
					<span class="when" title="Warning {formatRate(d.thresholds.complaintWarn)}, critical {formatRate(d.thresholds.complaintCrit)}">
						<strong>{formatRate(d.current.complaintRate)}</strong>
						<span class="trend t-{trendDirection(d.current.complaintRate, d.previous.complaintRate)}"><Icon name="arrow-up" size={16} /></span>
						<span class="muted">{trendText(d.current.complaintRate, d.previous.complaintRate)}</span>
					</span>
				</li>
			</ul>
			<p class="muted more-note">
				Thresholds: hard bounces {formatRate(d.thresholds.hardWarn)} / {formatRate(d.thresholds.hardCrit)},
				complaints {formatRate(d.thresholds.complaintWarn)} / {formatRate(d.thresholds.complaintCrit)} (warning / critical).
			</p>
		{/if}
	</section>
{/snippet}

{#snippet recentCampaigns()}
	<section class="card">
		<div class="cardhead">
			<h2>Recent campaigns</h2>
			<a class="more" href="/campaigns">View all →</a>
		</div>
		{#if data.recent.length === 0}
			<p class="muted">Nothing sent yet. <a href="/compose">Start a campaign →</a></p>
		{:else}
			<div class="table-wrap">
				<table class="mini">
					<thead><tr><th>Subject</th><th>Sent</th><th>Open</th><th>Click</th></tr></thead>
					<tbody>
						{#each data.recent as c (c.id)}
							<tr>
								<td class="subj">
									<a href="/campaign/{c.id}" title={c.subject}>{c.subject}</a>
									{#if c.direct}<span class="badge type">direct</span>{/if}
								</td>
								<td>{c.recipient_count}</td>
								<td>{c.open_pct === null ? '—' : `${c.open_pct}%`}</td>
								<td>{c.click_pct === null ? '—' : `${c.click_pct}%`}</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}
	</section>
{/snippet}

{#snippet upcoming()}
	<section class="card">
		<div class="cardhead"><h2>Upcoming</h2></div>
		{#if data.upcoming.length === 0}
			<p class="muted">Nothing scheduled.</p>
		{:else}
			<ul class="items">
				{#each data.upcoming as u (u.kind + u.id)}
					<li class="item">
						<span class="what">
							<a href="/campaign/{u.id}">{u.subject}</a>
							{#if u.kind === 'resend'}<span class="badge type resent">resend</span>{/if}
						</span>
						<time class="muted when" title="{u.at} UTC">
							<Icon name="schedule" size={16} /> {u.at.slice(0, 16)} UTC{#if u.weekday_only}&nbsp;· weekdays only{/if}
						</time>
					</li>
				{/each}
			</ul>
		{/if}
	</section>
{/snippet}

{#snippet unsubscribes()}
	<section class="card">
		<div class="cardhead"><h2>Recent unsubscribes</h2></div>
		{#if data.unsubscribes.length === 0}
			<p class="muted">No unsubscribes yet.</p>
		{:else}
			<ul class="items">
				{#each data.unsubscribes as u (u.id)}
					<li class="item unsub">
						<span class="what">
							{#if u.contact_id}<a href="/contacts/{u.contact_id}">{u.email}</a>{:else}<span>{u.email}</span>{/if}
							<span class="muted detail">
								{u.reason || 'no reason given'}{#if u.campaign_id}&nbsp;· <a href={viewEmailHref(u.campaign_id, { contactId: u.contact_id })}>{u.subject ?? 'campaign'}</a>{/if}
							</span>
						</span>
						<time class="muted when" title="{u.created_at} UTC">{relTime(u.created_at, now)}</time>
					</li>
				{/each}
			</ul>
		{/if}
	</section>
{/snippet}

{#snippet pipelineStages()}
	<!-- #775 (Sales): open stages with their active cards' count and value. #782: the bar is by
	     value, or by count when every value is 0; the card says which. -->
	{@const stages = data.sales?.stages ?? []}
	{@const bars = stageBars(stages)}
	<section class="card stages">
		<div class="cardhead">
			<h2>Pipeline by stage</h2>
			<a class="more" href="/pipeline">Pipeline →</a>
		</div>
		{#if stages.length === 0}
			<p class="muted">No open stages.</p>
		{:else}
			<p class="muted basis">{bars.basis === 'value' ? 'Bars show open value per stage.' : 'Bars show the number of deals per stage (no deal has a value yet).'}</p>
			<ul class="items">
				{#each stages as st, i (st.id)}
					<li class="item stage-row">
						<a class="what" href="/pipeline"><StagePill name={st.name} color={st.color} /></a>
						<span class="when">{plural(st.count, 'deal')} · {formatValue(st.total)}</span>
						<span class="bar" aria-hidden="true"><span style="width: {bars.widths[i]}%"></span></span>
					</li>
				{/each}
			</ul>
		{/if}
	</section>
{/snippet}

{#snippet dealsAttention()}
	<!-- #775 (Sales): up to 5 open deals; #788: ranked by days in stage ÷ the stage's limit. -->
	{@const deals = data.sales?.attention ?? []}
	<section class="card">
		<div class="cardhead">
			<h2>Deals needing attention</h2>
			<a class="more" href="/pipeline">Pipeline →</a>
		</div>
		{#if deals.length === 0}
			<p class="muted">No open deals.</p>
		{:else}
			<ul class="items">
				{#each deals as d (d.contact_id)}
					<li class="item">
						<span class="what"><a href="/contacts/{d.contact_id}#pipeline">{d.name || d.email}</a></span>
						<StagePill name={d.stage_name} color={d.stage_color} />
						<span class="muted when">{formatValue(d.value)} · {plural(d.days, 'day')} in stage (limit {d.limit})</span>
					</li>
				{/each}
			</ul>
		{/if}
	</section>
{/snippet}

{#snippet winRateCard()}
	<!-- #789 (Sales): moves into a won vs a lost stage in the last 90 days. -->
	{@const w = data.insights?.winRate}
	<section class="card">
		<div class="cardhead">
			<h2>Win rate</h2>
			<span class="muted more">last {w?.days ?? 90} days</span>
		</div>
		{#if !w || w.rate == null}
			<p class="muted">No deals won or lost in the last {w?.days ?? 90} days.</p>
		{:else}
			<p class="big"><span class="count">{w.rate}%</span> of closed deals won</p>
			<p class="muted sub">
				{w.won} won · {w.lost} lost{#if w.avg_days_to_close != null} · {w.avg_days_to_close} days to close on average{/if}
			</p>
		{/if}
	</section>
{/snippet}

{#snippet stageConversionCard()}
	<!-- #789 (Sales): per open stage, cards that entered it in 90 days and how many moved further. -->
	{@const rows = data.insights?.conversion ?? []}
	<section class="card">
		<div class="cardhead">
			<h2>Stage conversion</h2>
			<span class="muted more">last 90 days</span>
		</div>
		{#if rows.length === 0}
			<p class="muted">No open stages.</p>
		{:else}
			<p class="muted basis">Of the cards that entered each stage, the share that moved further along.</p>
			<ul class="items">
				{#each rows as r (r.id)}
					<li class="item stage-row">
						<span class="what"><StagePill name={r.name} color={r.color} /></span>
						<span class="when">{r.rate == null ? 'none entered' : `${r.rate}% moved on · ${r.moved_on} of ${r.entered}`}</span>
						<span class="bar" aria-hidden="true"><span style="width: {pctWidth(r.rate)}"></span></span>
					</li>
				{/each}
			</ul>
		{/if}
	</section>
{/snippet}

{#snippet hotNotOnBoardCard()}
	<!-- #789 (Sales): the Contacts Overview's "Hot, no pipeline card", each with an add button. -->
	{@const h = data.insights?.hot}
	<section class="card">
		<div class="cardhead">
			<h2>Hot, not on the board</h2>
			{#if h && h.count > 0}<a class="more" href={h.href}>All {h.count} →</a>{/if}
		</div>
		{#if !h || h.count === 0}
			<p class="muted">No hot contacts without a pipeline card.</p>
		{:else}
			<ul class="items">
				{#each h.top as c (c.contact_id)}
					<li class="item">
						<span class="what"><a href="/contacts/{c.contact_id}">{c.name || c.email}</a></span>
						{#if c.tier && isTier(c.tier)}<TierBadge tier={c.tier} score={c.score} />{/if}
						{#if h.stage}
							<form method="POST" action="/pipeline?/add" use:enhance={hotAddEnhance} class="hot-add">
								<input type="hidden" name="contact_id" value={c.contact_id} />
								<input type="hidden" name="stage_id" value={h.stage.id} />
								<input type="hidden" name="only_new" value="1" />
								<button type="submit" class="secondary" aria-label="Add {c.name || c.email} to the pipeline in {h.stage.name}">Add to pipeline</button>
							</form>
						{/if}
					</li>
				{/each}
			</ul>
			{#if hotMsg?.error}<p class="err-line" role="alert">{hotMsg.text}</p>
			{:else if hotMsg}<p class="muted more-note" role="status">{hotMsg.text}</p>{/if}
		{/if}
	</section>
{/snippet}

{#snippet repliesOpenDealsCard()}
	<!-- #789 (Sales): open deals whose conversation is waiting on our reply. -->
	{@const r = data.insights?.replies}
	<section class="card">
		<div class="cardhead">
			<h2>Replies on open deals</h2>
			<a class="more" href="/conversations?filter=awaiting">Conversations →</a>
		</div>
		{#if !r || r.count === 0}
			<p class="muted">No open deal is waiting on a reply.</p>
		{:else}
			<ul class="items">
				{#each r.top as d (d.contact_id)}
					<li class="item">
						<span class="what"><a href="/conversations/{d.conv_key}">{d.name || d.email}</a></span>
						<StagePill name={d.stage_name} color={d.stage_color} />
						<span class="muted when">{formatValue(d.value)} · waiting {d.days === 0 ? 'since today' : plural(d.days, 'day')}</span>
					</li>
				{/each}
			</ul>
			{#if r.count > r.top.length}<p class="muted more-note">{r.count - r.top.length} more waiting.</p>{/if}
		{/if}
	</section>
{/snippet}

{#snippet newDealsCard()}
	<!-- #789 (Sales): cards added in the last 7 days vs the 7 before, the direction in words. -->
	{@const n = data.insights?.newDeals}
	<section class="card">
		<div class="cardhead">
			<h2>New deals this week</h2>
			<a class="more" href="/pipeline">Pipeline →</a>
		</div>
		{#if n}
			<p class="big"><span class="count">{n.current.count}</span> {n.current.count === 1 ? 'deal' : 'deals'} added · {formatValue(n.current.value)}</p>
			<p class="muted sub">{dealsDirection(n.current.count, n.previous.count)} ({formatValue(n.previous.value)} then).</p>
		{/if}
	</section>
{/snippet}

{#snippet recentlyClosedCard()}
	<!-- #789 (Sales): the last wins and the last losses. -->
	{@const c = data.insights?.closed}
	<section class="card">
		<div class="cardhead">
			<h2>Recently won and lost</h2>
			<a class="more" href="/pipeline">Pipeline →</a>
		</div>
		{#if !c || (c.won.length === 0 && c.lost.length === 0)}
			<p class="muted">No deals won or lost yet.</p>
		{:else}
			{#each CLOSED_GROUPS as g (g.key)}
				{@const rows = g.key === 'won' ? c.won : c.lost}
				<h3 class="closed-head"><Icon name={g.icon} size={16} /> {g.label}</h3>
				{#if rows.length === 0}
					<p class="muted sub">None yet.</p>
				{:else}
					<ul class="items">
						{#each rows as d, i (i)}
							<li class="item">
								<span class="what"><a href="/contacts/{d.contact_id}#pipeline">{d.name || d.email}</a></span>
								<span class="muted when">{d.value_known ? formatValue(d.value) : 'value not recorded'} · <time title="{d.at} UTC">{d.at.slice(0, 10)}</time>{#if d.lost_reason} · {d.lost_reason}{/if}</span>
							</li>
						{/each}
					</ul>
				{/if}
			{/each}
		{/if}
	</section>
{/snippet}

{#snippet closingMonthCard()}
	<!-- #790 (Sales): open deals expected to close by the end of this month (display timezone);
	     a close date already past still counts and is listed first, saying "was due". -->
	{@const c = data.sales?.closing}
	<section class="card">
		<div class="cardhead">
			<h2>Closing this month</h2>
			<a class="more" href="/pipeline?quick=closing">Pipeline →</a>
		</div>
		{#if !c || c.count === 0}
			<p class="muted">No open deal is expected to close this month.</p>
		{:else}
			<p class="big"><span class="count">{c.count}</span> {c.count === 1 ? 'deal' : 'deals'} · {formatValue(c.value)}</p>
			<p class="muted sub">
				{formatValue(c.weighted)} weighted{#if c.weighted_excluded} ({plural(c.weighted_excluded, 'deal')} not counted){/if}{#if c.overdue} · {c.overdue} past {c.overdue === 1 ? 'its' : 'their'} close date{/if}
			</p>
			<ul class="items">
				{#each c.deals as d (d.contact_id)}
					<li class="item">
						<span class="what"><a href="/contacts/{d.contact_id}#pipeline">{d.name || d.email}</a></span>
						<StagePill name={d.stage_name} color={d.stage_color} />
						<span class="when" class:muted={!d.was_due} class:was-due={d.was_due}>{formatValue(d.value)} · {d.was_due ? 'was due' : 'closes'} {d.expected_close_on}</span>
					</li>
				{/each}
			</ul>
			{#if c.count > c.deals.length}<p class="muted more-note">{c.count - c.deals.length} more.</p>{/if}
		{/if}
	</section>
{/snippet}

{#snippet nextStepsDueCard()}
	<!-- #790 (Sales): next steps due by the end of this week (Monday to Sunday, display timezone),
	     grouped Overdue, Today, This week. "Mine only" = `?steps=mine`. -->
	{@const n = data.sales?.nextSteps}
	<section class="card">
		<div class="cardhead">
			<h2>Next steps due</h2>
			{#if data.me}
				<a class="more" href={stepsUrl(!data.stepsMine)} data-sveltekit-noscroll>{data.stepsMine ? 'Mine only · Show everyone' : 'Show mine only'}</a>
			{/if}
		</div>
		{#if !n || n.total === 0}
			<p class="muted">{data.stepsMine ? 'None of your deals has a next step due this week.' : 'No next step is due this week.'}</p>
		{:else}
			{#each n.groups as g (g.key)}
				{#if g.count > 0}
					<h3 class="closed-head">{STEP_GROUP_LABELS[g.key]} <span class="muted">({g.count})</span></h3>
					<ul class="items">
						{#each g.rows as r (r.contact_id)}
							<li class="item">
								<span class="what"><a href="/contacts/{r.contact_id}#pipeline">{r.name || r.email}</a></span>
								<span class="when"><span class="step-text">{r.next_step}</span> <span class="muted">· {g.key === 'overdue' ? 'was due' : 'due'} {r.next_step_due_on}{#if r.owner_login} · @{r.owner_login}{:else} · unassigned{/if}</span></span>
							</li>
						{/each}
					</ul>
					{#if g.count > g.rows.length}<p class="muted more-note">{g.count - g.rows.length} more.</p>{/if}
				{/if}
			{/each}
		{/if}
	</section>
{/snippet}

{#snippet section(key: DashboardSectionKey)}
	{#if key === 'engagement_tiers'}{@render engagementTiers()}
	{:else if key === 'when_engage'}{@render whenEngage()}
	{:else if key === 'going_cold'}{@render goingCold()}
	{:else if key === 'last_campaign'}{@render lastCampaign()}
	{:else if key === 'activity'}{@render activity()}
	{:else if key === 'accounts'}{@render accounts()}
	{:else if key === 'deliverability'}{@render deliverability()}
	{:else if key === 'recent_campaigns'}{@render recentCampaigns()}
	{:else if key === 'upcoming'}{@render upcoming()}
	{:else if key === 'unsubscribes'}{@render unsubscribes()}
	{:else if key === 'pipeline_stages'}{@render pipelineStages()}
	{:else if key === 'deals_attention'}{@render dealsAttention()}
	{:else if key === 'win_rate'}{@render winRateCard()}
	{:else if key === 'stage_conversion'}{@render stageConversionCard()}
	{:else if key === 'hot_not_on_board'}{@render hotNotOnBoardCard()}
	{:else if key === 'replies_open_deals'}{@render repliesOpenDealsCard()}
	{:else if key === 'new_deals'}{@render newDealsCard()}
	{:else if key === 'recently_closed'}{@render recentlyClosedCard()}
	{:else if key === 'closing_month'}{@render closingMonthCard()}
	{:else if key === 'next_steps_due'}{@render nextStepsDueCard()}
	{/if}
{/snippet}

<StatGroup label="Overview">
	{#each dash.tiles as key (key)}{@render tile(key)}{/each}
</StatGroup>

<!-- #775: the sections in the mode's order; `row` = auto-fit cards, `grid` = main + side columns. -->
{#each dash.layout as block, bi (bi)}
	{#if block.kind === 'row'}
		<div class="insights">
			{#each block.sections as key (key)}{@render section(key)}{/each}
		</div>
	{:else}
		<div class="grid">
			{#each block.wide as key (key)}{@render section(key)}{/each}
			{@render section(block.main)}
			<div class="side">
				{#each block.side as key (key)}{@render section(key)}{/each}
			</div>
		</div>
	{/if}
{/each}

<style>
	.held-list {
		margin: var(--space-xs) 0 0;
		padding-left: var(--space-m);
	}
	.stuck {
		margin: var(--space-xs) 0 0;
		padding-left: 1.2em;
	}
	/* #325: one stack for every banner — space-m below the header, space-s between banners
	   (DeliverabilityAlerts' own margin is zeroed so the gap is the only spacing). The tiles'
	   top margin spaces the stack from them; an empty stack takes no room. */
	.banners {
		display: flex;
		flex-direction: column;
		gap: var(--space-s);
		margin-top: var(--space-m);
	}
	.banners:empty {
		display: none;
	}
	.banners > :global(.notice) {
		margin: 0;
	}
	.head {
		display: flex;
		align-items: center;
		justify-content: space-between;
	}
	.head a:hover {
		text-decoration: none;
	}
	h1 {
		margin: 0;
	}
	.actions {
		display: flex;
		gap: var(--space-xs);
		flex-wrap: wrap;
	}
	/* Mobile (#144): title above the actions. */
	@media (max-width: 640px) {
		.head {
			flex-direction: column;
			align-items: flex-start;
			gap: var(--space-s);
		}
		.actions button {
			padding: var(--space-xxs) var(--space-s);
		}
	}
	/* Tiles = StatGroup / StatCell (#340; 2-up on phones, #331). The Subscribers sub-line: */
	.up {
		color: var(--success);
	}
	.down {
		color: var(--danger);
	}
	.grid {
		display: grid;
		grid-template-columns: minmax(0, 3fr) minmax(0, 2fr);
		gap: var(--space-m);
		margin-bottom: var(--space-l);
		align-items: start;
	}
	@media (max-width: 900px) {
		.grid {
			grid-template-columns: minmax(0, 1fr);
		}
	}
	/* #331: on phones the help button (bottom-left) and the assistant bubble (bottom-right,
	   48px + 16px gap) float over the page — leave room so the last card scrolls clear. */
	@media (max-width: 768px) {
		.grid {
			margin-bottom: calc(48px + var(--space-m) + env(safe-area-inset-bottom, 0px));
		}
	}
	.side {
		display: flex;
		flex-direction: column;
		gap: var(--space-m);
		min-width: 0;
	}
	.cardhead {
		display: flex;
		align-items: center;
		gap: var(--space-s);
		margin-bottom: var(--space-s);
	}
	.cardhead h2 {
		margin: 0;
		margin-right: auto;
		font-size: var(--size-m);
		line-height: var(--line-m);
		letter-spacing: var(--letter-spacing-m);
	}
	.scores-module {
		margin-top: var(--space-m);
		padding-top: var(--space-s);
		box-shadow: inset 0 var(--border-s) 0 var(--border-muted);
	}
	.scores-module h3 {
		margin: 0 0 var(--space-xs);
		font-size: var(--size-s);
		line-height: var(--line-s);
	}
	.more {
		font-size: var(--size-s);
		line-height: var(--line-s);
		letter-spacing: var(--letter-spacing-s);
	}
	.size {
		display: inline-flex;
		align-items: center;
		gap: var(--space-xs);
		font-size: var(--size-s);
		line-height: var(--line-s);
		letter-spacing: var(--letter-spacing-s);
	}
	.chips {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-xs);
		margin-bottom: var(--space-s);
	}
	.chip {
		padding: 0 var(--space-s);
		border: 0;
		box-shadow: 0 0 0 var(--border-s) var(--border);
		border-radius: var(--radius-full);
		font-size: var(--size-xs);
		line-height: var(--line-xs);
		letter-spacing: var(--letter-spacing-xs);
		color: var(--muted);
	}
	.chip:hover {
		text-decoration: none;
		color: var(--text);
		background: var(--neutral-muted);
	}
	.chip.on {
		color: var(--text);
		box-shadow: 0 0 0 var(--border-s) var(--accent);
		background: color-mix(in srgb, var(--accent) 10%, transparent);
	}
	.items {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.item {
		display: flex;
		align-items: center;
		gap: var(--space-xs);
		padding: var(--space-xs) 0;
		box-shadow: inset 0 calc(-1 * var(--border-s)) 0 var(--border-muted);
		font-size: var(--size-s);
		line-height: var(--line-s);
		letter-spacing: var(--letter-spacing-s);
	}
	.item:last-child {
		box-shadow: none;
	}
	.what {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.when {
		font-size: var(--size-xs);
		line-height: var(--line-xs);
		letter-spacing: var(--letter-spacing-xs);
		white-space: nowrap;
		flex-shrink: 0;
	}
	/* Phones: the full verb phrase wraps; the time drops to its own line under the text. */
	@media (max-width: 480px) {
		.item {
			flex-wrap: wrap;
			row-gap: 0;
		}
		.what {
			white-space: normal;
			overflow-wrap: anywhere;
			flex-basis: calc(100% - 28px);
		}
		.when {
			flex-basis: 100%;
			padding-left: var(--space-xl);
		}
		.side .what {
			flex-basis: 100%;
		}
		.side .when {
			padding-left: 0;
			white-space: normal;
		}
	}
	table.mini td,
	table.mini th {
		font-size: var(--size-s);
		line-height: var(--line-s);
		letter-spacing: var(--letter-spacing-s);
	}
	.subj {
		max-width: 14rem;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.insights {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
		gap: var(--space-m);
		margin-bottom: var(--space-l);
		align-items: start;
	}
	.insights .card {
		min-width: 0;
		overflow-x: auto;
	}
	.count {
		font-weight: var(--weight-ui-heavy);
	}
	.more-note {
		margin: var(--space-xxs) 0 0;
		font-size: var(--size-xs);
		line-height: var(--line-xs);
		letter-spacing: var(--letter-spacing-xs);
	}
	.cold-actions {
		display: flex;
		flex-direction: column;
		gap: var(--space-xs);
		margin-top: var(--space-s);
	}
	.cold-actions form {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-xs);
		align-items: center;
	}
	.cold-actions select,
	.cold-actions input {
		min-width: 0;
		max-width: 12rem;
	}
	.cold .err {
		color: var(--danger);
		margin: var(--space-xs) 0 0;
		font-size: var(--size-s);
		line-height: var(--line-s);
		letter-spacing: var(--letter-spacing-s);
	}
	.cold .ok {
		margin: var(--space-xs) 0 0;
		font-size: var(--size-s);
		line-height: var(--line-s);
		letter-spacing: var(--letter-spacing-s);
	}
	.badge.type {
		margin-left: var(--space-xs);
		color: var(--text);
		background: color-mix(in srgb, var(--accent) 10%, transparent);
		box-shadow: 0 0 0 var(--border-s) color-mix(in srgb, var(--accent) 35%, var(--border));
	}
	/* #305: Deliverability this week — level badges + trend arrows (up = worse). */
	.digest .badge { margin-left: var(--space-xs); }
	.badge.lvl-ok {
		color: var(--text);
		background: var(--success-transparent);
		box-shadow: inset 0 0 0 var(--border-s) var(--success);
	}
	.badge.lvl-warning {
		color: var(--text);
		background: var(--warning-transparent);
		box-shadow: inset 0 0 0 var(--border-s) var(--warning);
	}
	.badge.lvl-critical {
		color: var(--text);
		background: var(--error-transparent);
		box-shadow: inset 0 0 0 var(--border-s) var(--error);
	}
	.trend { display: inline-flex; vertical-align: middle; }
	.trend.t-down { transform: rotate(180deg); }
	.trend.t-flat { transform: rotate(90deg); }
	/* #451: Last campaign card. */
	.last-campaign {
		grid-column: 1 / -1;
	}
	.last-subj {
		margin: 0;
		font-weight: 600;
		overflow-wrap: anywhere;
	}
	.last-meta {
		margin: var(--space-xxs) 0 var(--space-s);
		font-size: var(--size-s);
		line-height: var(--line-s);
		letter-spacing: var(--letter-spacing-s);
	}
	.passes {
		list-style: none;
		margin: var(--space-s) 0 0;
		padding: 0;
		font-size: var(--size-s);
		line-height: var(--line-s);
		letter-spacing: var(--letter-spacing-s);
	}
	/* #775 (Sales): Pipeline by stage — one bar per open stage (one hue; the count and value are in
	   the text beside it). #782: length by value, else by count (`stageBars`). */
	.basis {
		margin: var(--space-xs) 0 0;
		font-size: var(--size-s);
		line-height: var(--line-s);
		letter-spacing: var(--letter-spacing-s);
	}
	.stage-row {
		flex-wrap: wrap;
		row-gap: var(--space-xxs);
	}
	.stage-row a.what:hover {
		text-decoration: none;
	}
	.bar {
		display: block;
		flex-basis: 100%;
		height: 6px;
		border-radius: var(--radius-full);
		background: var(--neutral-3);
		overflow: hidden;
	}
	.bar > span {
		display: block;
		height: 100%;
		border-radius: var(--radius-full);
		background: var(--viz-1);
	}
	/* #789 (Sales): insight cards. */
	.big {
		margin: 0;
		font-size: var(--size-m);
		line-height: var(--line-m);
		letter-spacing: var(--letter-spacing-m);
	}
	.sub {
		margin: var(--space-xxs) 0 0;
		font-size: var(--size-s);
		line-height: var(--line-s);
		letter-spacing: var(--letter-spacing-s);
	}
	.hot-add {
		margin: 0;
		flex-shrink: 0;
	}
	.hot-add button {
		padding: var(--space-xxs) var(--space-xs);
		font-size: var(--size-xs);
		line-height: var(--line-xs);
		letter-spacing: var(--letter-spacing-xs);
	}
	.err-line {
		color: var(--danger);
		margin: var(--space-xs) 0 0;
		font-size: var(--size-s);
		line-height: var(--line-s);
		letter-spacing: var(--letter-spacing-s);
	}
	.closed-head {
		display: flex;
		align-items: center;
		gap: var(--space-xxs);
		margin: var(--space-s) 0 0;
		font-size: var(--size-s);
		line-height: var(--line-s);
		letter-spacing: var(--letter-spacing-s);
	}
	/* #790: "was due" is in the words; the heavier danger text only adds to it. */
	.was-due {
		color: var(--danger);
		font-weight: var(--weight-ui-heavy);
	}
	.step-text {
		overflow-wrap: anywhere;
	}
	.badge.type.resent {
		color: var(--text);
		background: color-mix(in srgb, var(--warning) 12%, transparent);
		box-shadow: 0 0 0 var(--border-s) color-mix(in srgb, var(--warning) 35%, var(--border));
	}
</style>
