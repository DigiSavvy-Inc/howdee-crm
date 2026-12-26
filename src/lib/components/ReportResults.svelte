<script lang="ts">
	import EngagementHeatmap from '$lib/components/EngagementHeatmap.svelte';
	import ReportChart from '$lib/components/ReportChart.svelte';
	import ReportStat from '$lib/components/ReportStat.svelte';
	import SortCaret from '$lib/components/SortCaret.svelte';
	import StatCell from '$lib/components/StatCell.svelte';
	import StatGroup from '$lib/components/StatGroup.svelte';
	import {
		alignText,
		cellBetter,
		changeSentence,
		changeText,
		changeTone,
		compareLabel,
		comparisonLine,
		NOTHING_COMPARABLE,
		notComparableText,
		type CompareCell,
		type CompareMetric,
		type ReportComparison
	} from '$lib/report-compare';
	import type { MetricFormat } from '$lib/report-metrics';
	import { reportAnswer } from '$lib/report-answer';
	import { firstTouchGroups } from '$lib/report-groups';
	import { chartView, formatCell, headerText, heatmapGrid, periodLabel, recordHref, scrollHint, statusBox, tableLayout } from '$lib/report-view';
	import { overflowWatch } from '$lib/overflow-watch';
	import type { ReportSpec } from '$lib/report-spec';
	import type { ReportResult } from '$lib/server/reports/engine';

	let {
		spec,
		result,
		error,
		tz,
		builtIn = null,
		onSort
	}: {
		spec: ReportSpec;
		result: ReportResult | null;
		error: string | null;
		/** Settings → Timezone for date-time cells (#456). */
		tz?: string;
		/** #892: the built-in's key, for the sentence at the top (null = a builder or saved report). */
		builtIn?: string | null;
		onSort?: (key: string) => void;
	} = $props();

	const chart = $derived(spec.chart ?? 'table');
	const linkKey = $derived(
		result?.columns.find((column) => column.format === 'text')?.key ?? result?.columns[0]?.key ?? null
	);
	// #827: the previous period. Grouped and by-period results get a previous + change column after
	// each compared number; a list of records gets a summary above the table instead.
	const cmp = $derived(result?.compare ?? null);
	const perRow = $derived(cmp && cmp.mode !== 'summary' ? cmp : null);
	// #892: the answer first. The previous and change columns (and the rows only in the previous
	// period) are hidden until the reader switches them on; the line above the table still says
	// what is compared with what. The CSV export always has every column.
	let showCompare = $state(false);
	const tableCmp = $derived(showCompare ? perRow : null);
	// #892: Revenue by first touch: one line per source, its rows on demand. The rows themselves (and
	// the CSV, the API and the assistant) stay as they are.
	const sources = $derived(result ? firstTouchGroups(builtIn, result, showCompare) : null);
	// #892: one plain sentence first, written from the rows below it (null = none).
	const answer = $derived(result && !error ? reportAnswer(builtIn, spec, result) : null);
	const view = $derived(
		result && chart !== 'table' && chart !== 'stat'
			? chartView(sources ? { ...result, rows: sources.map((group) => group.row) } : result, { chart: chart === 'line' ? 'line' : 'bar', sort: spec.sort })
			: null
	);
	// #454: weekday × hour rows; until a report returns them, a heatmap falls back to bars.
	const heat = $derived(chart === 'heatmap' && result ? heatmapGrid(result.rows) : null);

	// Which sources are open, and the previous-only rows a source line already holds.
	let openSources = $state<string[]>([]);
	const toggleSource = (source: string) =>
		(openSources = openSources.includes(source) ? openSources.filter((item) => item !== source) : [...openSources, source]);
	const absorbed = $derived(new Set(sources?.flatMap((group) => group.previous) ?? []));
	const onlyPrevious = $derived(tableCmp?.onlyPrevious.filter((_, index) => !absorbed.has(index)) ?? []);
	type Cell =
		| { kind: 'value'; key: string; format: MetricFormat; label: string; short?: string; cents?: boolean; sortable: boolean }
		| { kind: 'previous' | 'change'; key: string; metric: CompareMetric; label: string; sortable: false };
	const cells = $derived.by((): Cell[] => {
		if (!result) return [];
		const out: Cell[] = [];
		for (const column of result.columns) {
			out.push({ kind: 'value', key: column.key, format: column.format, label: column.label, short: column.short, cents: column.cents, sortable: true });
			const metric = tableCmp?.metrics.find((item) => item.key === column.key);
			if (metric) {
				out.push({ kind: 'previous', key: `${column.key}:previous`, metric, label: compareLabel(metric, 'previous'), sortable: false });
				out.push({ kind: 'change', key: `${column.key}:change`, metric, label: compareLabel(metric, 'change'), sortable: false });
			}
		}
		return out;
	});
	// #850: a wide table gets tighter spacing; one that still doesn't fit scrolls in its own box
	// with a line saying so, a sticky first column and a focusable, labelled region.
	const layout = $derived(tableLayout(cells.length));
	// #849: a built-in's notes sorted by kind (status box above the table, method notes in the glossary).
	const notes = $derived(result?.noticeLayout ?? null);
	let statusOpen = $state(false);
	const secondaryLayout = $derived(tableLayout(result?.secondary?.columns.length ?? 0));
	let mainScrolls = $state(false);
	let secondaryScrolls = $state(false);
	const numeric = (cell: Cell) => (cell.kind === 'value' ? cell.format !== 'text' && cell.format !== 'date' : true);

	function dirOf(key: string): 'asc' | 'desc' | null {
		if (spec.sort?.key !== key) return null;
		return spec.sort.dir;
	}

	function hrefFor(index: number): string | null {
		const id = result?.recordIds?.[index];
		return recordHref(spec.entity, id);
	}
</script>

{#snippet heading(cell: { label: string; short?: string })}
	{@const text = headerText(cell)}
	{#if text !== cell.label}<span aria-hidden="true" title={cell.label}>{text}</span><span class="sr-only">{cell.label}</span>{:else}{text}{/if}
{/snippet}

{#snippet compareCell(kind: 'previous' | 'change', metric: CompareMetric, value: CompareCell | null)}
	{#if kind === 'previous'}
		<td class="num prev-col">{formatCell(value?.previous ?? null, metric.format, tz, metric.cents)}</td>
	{:else}
		{@const tone = changeTone(value?.change ?? null, cellBetter(metric, value))}
		<td class="num prev-col" class:better={tone === 'better'} class:worse={tone === 'worse'} title={tone ?? undefined}>
			{changeText(value?.change ?? null, metric.unit)}{#if tone}<span class="tone-word"> {tone}</span>{/if}
		</td>
	{/if}
{/snippet}

{#snippet dataRow(index: number, part = false)}
	{@const row = result!.rows[index]!}
	<tr class:part>
		{#each cells as cell (cell.key)}
			{#if cell.kind === 'value'}
				{@const text = cell.format === 'text' ? periodLabel(formatCell(row[cell.key], cell.format, tz), result!.currentPeriod) : formatCell(row[cell.key], cell.format, tz, cell.cents)}
				{@const href = result!.links?.[cell.key]?.[index] ?? (cell.key === linkKey ? hrefFor(index) : null)}
				<td class:num={numeric(cell)}>
					{#if href}<a {href}>{text}</a>{:else}{text}{/if}
				</td>
			{:else}
				{@render compareCell(cell.kind, cell.metric, tableCmp?.rows[index]?.[cell.metric.key] ?? null)}
			{/if}
		{/each}
	</tr>
{/snippet}

{#snippet previousRow(only: ReportComparison['onlyPrevious'][number], part = false)}
	<tr class:part>
		{#each cells as cell (cell.key)}
			{#if cell.kind === 'value'}
				<td class:num={numeric(cell)}>{cell.key === tableCmp!.key ? only.label || 'n/a' : cell.key in only.current ? formatCell(only.current[cell.key] ?? null, cell.format, tz, cell.cents) : formatCell(only.fields[cell.key] ?? null, cell.format, tz)}</td>
			{:else}
				{@render compareCell(cell.kind, cell.metric, only.cells[cell.metric.key] ?? null)}
			{/if}
		{/each}
	</tr>
{/snippet}

{#if error}
	<p class="err" role="alert">{error}</p>
{:else if result?.setup}
	<p class="setup">{result.setup.text} <a href={result.setup.href}>{result.setup.link}</a></p>
{:else if result}
	{#if answer}<p class="answer">{answer}</p>{/if}
	{#if notes}
		<!-- #849: status notes in one short box; method notes are under How these are calculated. -->
		{#if notes.status.length}
			{@const box = statusBox(notes.status, statusOpen)}
			<div class="notice report-status">
				<ul id="report-status-lines">
					{#each box.shown as line, i (i)}<li>{line}</li>{/each}
				</ul>
				{#if box.toggle}
					<button type="button" class="status-toggle" aria-expanded={statusOpen} aria-controls="report-status-lines" onclick={() => (statusOpen = !statusOpen)}>
						{statusOpen ? 'Show fewer' : `Show all (${box.hidden} more)`}
					</button>
				{/if}
			</div>
		{/if}
	{:else}
		{#each result.notices ?? [] as notice (notice)}<p class="notice">{notice}</p>{/each}
	{/if}
	<p class="count">
		{#if sources && sources.length < result.rows.length}{sources.length} {sources.length === 1 ? 'source' : 'sources'} ·{' '}{/if}{result.total} {result.total === 1 ? (result.rowLabel?.one ?? 'row') : (result.rowLabel?.many ?? 'rows')}
		{#if result.note}· {result.note}{:else if result.truncated}· showing first {result.rows.length}{/if}
	</p>
	{#if notes?.today}
		<p class="count today-stat"><strong>{notes.today.value}</strong> · {notes.today.note}</p>
	{/if}
	{#each result.warnings ?? [] as warning, i (i)}<p class="count warning" role="note">{warning}</p>{/each}

	{#if cmp}
		<div class="compare-info">
			{#if cmp.nothing}
				<!-- Nothing to compare: say so first, with no "Compared with" line. -->
				<p class="count note">{NOTHING_COMPARABLE}</p>
			{:else}
				<p class="count">{comparisonLine(cmp)} {alignText(cmp)}</p>
			{/if}
			{#each cmp.notes as note (note)}<p class="count note">{note}.</p>{/each}
			{#if cmp.mode === 'summary' && cmp.partial}
				<p class="count">Totals need every row, and this report shows only some of them, so only the count is compared.</p>
			{/if}
			{#if cmp.incomplete}
				<p class="count">Some rows have no known previous value: the previous period has more rows than it returned.</p>
			{/if}
			{#if perRow && perRow.metrics.length > 0}
				<label class="compare-switch">
					<input type="checkbox" bind:checked={showCompare} />
					Show the comparison (previous period and change columns)
				</label>
			{/if}
			{#if cmp.notComparable.length}
				<details class="not-compared">
					<summary>Not compared ({cmp.notComparable.length})</summary>
					<ul>
						{#each cmp.notComparable as item (item.key)}<li>{notComparableText(item)}</li>{/each}
					</ul>
				</details>
			{/if}
		</div>
	{:else if result.compareUnavailable}
		<p class="count">{result.compareUnavailable}</p>
	{/if}
	{#if cmp?.mode === 'summary' && cmp.summary.length}
		<StatGroup label="Compared with the previous period">
			{#each cmp.summary as item (item.key)}
				<StatCell
					label={item.label}
					value={formatCell(item.current, item.format)}
					sub={changeSentence(item, { previous: item.previous, change: item.change })}
					tone={changeTone(item.change, item.better) === 'worse' ? 'warn' : undefined}
				/>
			{/each}
		</StatGroup>
	{/if}

	{#if result.emptyText && result.rows.length === 0 && !tableCmp?.onlyPrevious.length}
		<!-- #871: nothing in this period: a sentence, not an empty table. -->
		<p class="setup">{result.emptyText}</p>
	{:else}
	{#if chart === 'stat'}
		<ReportStat columns={result.columns} row={result.rows[0] ?? null} compare={tableCmp ? { metrics: tableCmp.metrics, cells: tableCmp.rows[0] ?? null } : null} />
	{:else if heat}
		<EngagementHeatmap
			heat={{ ...heat, total: result.heatmap?.total ?? heat.total, tz: result.heatmap?.tz ?? '', days: result.heatmap?.days ?? 0, proxySkipped: result.heatmap?.proxySkipped ?? 0, truncated: result.heatmap?.truncated ?? false }}
		/>
	{:else if view}
		<ReportChart kind={chart === 'line' ? 'line' : 'bar'} {view} />
	{/if}

	{#if mainScrolls}<p class="scroll-hint" id="report-table-hint">{scrollHint(cells.length)}</p>{/if}
	<!-- svelte-ignore a11y_no_noninteractive_tabindex (focusable region only while the table overflows, so keyboard users can scroll it, WCAG 2.1.1) -->
	<div
		class="table-wrap"
		class:scrolls={mainScrolls}
		use:overflowWatch={(value) => (mainScrolls = value)}
		role={mainScrolls ? 'region' : undefined}
		aria-label={mainScrolls ? 'Report table' : undefined}
		aria-describedby={mainScrolls ? 'report-table-hint' : undefined}
		tabindex={mainScrolls ? 0 : undefined}
	>
		<table class:compact={layout.compact}>
			<thead>
				<tr>
					{#each cells as cell (cell.key)}
						<th class:num={numeric(cell)} class:prev-col={cell.kind !== 'value'}>
							{#if onSort && cell.sortable}
								<button type="button" class="sort" onclick={() => onSort(cell.key)}>
									{@render heading(cell)}<SortCaret dir={dirOf(cell.key)} />
								</button>
							{:else}
								{@render heading(cell)}
							{/if}
						</th>
					{/each}
				</tr>
			</thead>
			<tbody>
				{#if result.rows.length === 0 && !tableCmp?.onlyPrevious.length}
					<tr><td class="empty" colspan={cells.length}>No rows match this report.</td></tr>
				{:else}
					{#if sources}
						{#each sources as group (group.source)}
							{@const parts = group.rows.length + group.previous.length}
							{#if parts === 1}
								{@render dataRow(group.rows[0]!)}
							{:else}
								{@const open = openSources.includes(group.source)}
								<tr>
									{#each cells as cell (cell.key)}
										{#if cell.kind !== 'value'}
											{@render compareCell(cell.kind, cell.metric, group.cells?.[cell.metric.key] ?? null)}
										{:else if cell.format === 'text'}
											<td>
												<button type="button" class="source-toggle" aria-expanded={open} onclick={() => toggleSource(group.source)}>
													<span class="source-caret" class:open aria-hidden="true"></span>{group.source} <span class="muted">({parts} rows)</span>
												</button>
											</td>
										{:else}
											<td class="num">{formatCell(group.row[cell.key], cell.format, tz, cell.cents)}</td>
										{/if}
									{/each}
								</tr>
								{#if open}
									{#each group.rows as index (index)}{@render dataRow(index, true)}{/each}
									{#each group.previous as index (index)}{@render previousRow(tableCmp!.onlyPrevious[index]!, true)}{/each}
								{/if}
							{/if}
						{/each}
					{:else}
						{#each result.rows as _, index (index)}{@render dataRow(index)}{/each}
					{/if}
					{#if onlyPrevious.length}
						<tr><td class="only-head" colspan={cells.length}>Only in the previous period</td></tr>
						{#each onlyPrevious as only (only.rowKey ?? only.label)}{@render previousRow(only)}{/each}
					{/if}
				{/if}
			</tbody>
		</table>
	</div>
	{/if}

	{#if result.secondary}
		<h3 class="secondary-title">{result.secondary.title}</h3>
		{#if secondaryScrolls}<p class="scroll-hint">{scrollHint(result.secondary.columns.length)}</p>{/if}
		<!-- svelte-ignore a11y_no_noninteractive_tabindex (focusable region only while the table overflows, so keyboard users can scroll it, WCAG 2.1.1) -->
		<div
			class="table-wrap"
			class:scrolls={secondaryScrolls}
			use:overflowWatch={(value) => (secondaryScrolls = value)}
			role={secondaryScrolls ? 'region' : undefined}
			aria-label={secondaryScrolls ? result.secondary.title : undefined}
			tabindex={secondaryScrolls ? 0 : undefined}
		>
			<table class:compact={secondaryLayout.compact}>
				<thead>
					<tr>
						{#each result.secondary.columns as column (column.key)}
							<th class:num={column.format !== 'text' && column.format !== 'date'}>{@render heading(column)}</th>
						{/each}
					</tr>
				</thead>
				<tbody>
					{#each result.secondary.rows as row, index (index)}
						<tr>
							{#each result.secondary.columns as column (column.key)}
								{@const href = result.secondary.links?.[column.key]?.[index] ?? null}
								{@const text = formatCell(row[column.key], column.format)}
								<td class:num={column.format !== 'text' && column.format !== 'date'}>{#if href}<a {href}>{text}</a>{:else}{text}{/if}</td>
							{/each}
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{/if}

	<details class="glossary">
		<summary>How these are calculated</summary>
		<dl>
			{#each result.columns as column (column.key)}
				<div>
					<dt>{column.label}</dt>
					<dd>{column.definition}</dd>
				</div>
			{/each}
			{#if sources?.some((group) => group.rows.length > 1)}
				<div>
					<dt>One line per source</dt>
					<dd>
						Rows with the same source are added together on this page; click a source to see its rows. The totals are the same. Shares and averages are worked
						out from the added numbers. The CSV lists every row.
					</dd>
				</div>
			{/if}
			{#if notes?.method.length}
				<div class="about-notes">
					<dt>About these numbers</dt>
					{#each notes.method as line, i (i)}<dd>{line}</dd>{/each}
				</div>
			{/if}
			{#if cmp}
				<div>
					<dt>Previous period and change</dt>
					<dd>
						The same report for the previous window, for the numbers that belong to the period. Counts change in percent, rates in percentage points.
						New = none the period before; No earlier data = no value then; Partial = a week or month not whole in one of the periods, so no change is given;
						n/a = not known. Better and worse follow which way is good for each number.
					</dd>
				</div>
			{/if}
		</dl>
	</details>
{/if}

<style>
	.err {
		color: var(--error);
		margin: 0 0 var(--space-s);
	}
	.setup,
	.notice {
		margin: 0 0 var(--space-s);
		font-size: var(--size-s);
		line-height: var(--line-s);
		letter-spacing: var(--letter-spacing-s);
	}
	/* #849: one box of short status lines; wraps at any width (never widens the page). */
	.report-status {
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.report-status ul {
		margin: 0;
		padding-left: var(--space-m);
	}
	.report-status li + li {
		margin-top: var(--space-xxs);
	}
	.status-toggle {
		margin-top: var(--space-xxs);
		padding: 0;
		background: none;
		border: none;
		box-shadow: none;
		font: inherit;
		color: var(--text);
		text-decoration: underline;
		text-decoration-color: var(--accent);
		cursor: pointer;
	}
	/* #892: the answer, before anything else. */
	.answer {
		margin: 0 0 var(--space-s);
		color: var(--text);
		font-size: var(--size-m);
		line-height: var(--line-m);
		letter-spacing: var(--letter-spacing-m);
		font-weight: var(--weight-ui-heavy);
		overflow-wrap: anywhere;
	}
	.source-toggle {
		display: inline-flex;
		align-items: center;
		gap: var(--space-xs);
		min-height: 2.75rem;
		padding: 0;
		background: none;
		border: none;
		box-shadow: none;
		font: inherit;
		color: var(--text);
		text-align: left;
		cursor: pointer;
	}
	.source-caret {
		width: 0.45rem;
		height: 0.45rem;
		border-right: 1.5px solid currentColor;
		border-bottom: 1.5px solid currentColor;
		transform: rotate(-45deg);
	}
	.source-caret.open {
		transform: rotate(45deg);
	}
	tr.part td:first-child {
		padding-left: var(--space-l);
	}
	.today-stat {
		overflow-wrap: anywhere;
	}
	.today-stat strong {
		color: var(--text);
		font-weight: var(--weight-ui-medium);
	}
	.about-notes dd + dd {
		margin-top: var(--space-xxs);
	}
	.count {
		margin: 0 0 var(--space-s);
		color: var(--muted);
		font-size: var(--size-s);
		line-height: var(--line-s);
		letter-spacing: var(--letter-spacing-s);
	}
	.table-wrap {
		/* Containing block for the .sr-only header text, so it stays inside the scroll box
		   instead of widening the page. Set here, not on th: the sticky first column keeps sticky. */
		position: relative;
		max-width: 100%;
		overflow-x: auto;
	}
	/* #850: a table that doesn't fit scrolls inside its own box (never the page). */
	.scroll-hint {
		margin: 0 0 var(--space-xxs);
		color: var(--muted);
		font-size: var(--size-xs);
		line-height: var(--line-xs);
		letter-spacing: var(--letter-spacing-xs);
	}
	.table-wrap.scrolls {
		/* Edge shadows that show there is more to the side (they move with the scroll). */
		background:
			linear-gradient(to left, var(--surface) 30%, transparent) right center / 2rem 100% no-repeat local,
			radial-gradient(farthest-side at 100% 50%, color-mix(in srgb, var(--text) 18%, transparent), transparent) right center / 0.75rem 100% no-repeat scroll;
	}
	.table-wrap.scrolls:focus-visible {
		outline: 2px solid var(--color-1);
		outline-offset: 2px;
	}
	.table-wrap.scrolls th:first-child,
	.table-wrap.scrolls td:first-child:not([colspan]) {
		position: sticky;
		left: 0;
		z-index: 1;
		box-shadow:
			inset 0 calc(-1 * var(--border-s)) 0 var(--border),
			inset calc(-1 * var(--border-s)) 0 0 var(--border);
	}
	.table-wrap.scrolls td:first-child:not([colspan]) {
		background: var(--surface);
	}
	table.compact th,
	table.compact td {
		padding: var(--space-xxs) var(--space-xs);
	}
	.sr-only {
		position: absolute;
		width: 1px;
		height: 1px;
		padding: 0;
		margin: -1px;
		overflow: hidden;
		clip: rect(0, 0, 0, 0);
		white-space: nowrap;
		border: 0;
	}
	.secondary-title {
		margin: var(--space-m) 0 var(--space-s);
		font-size: var(--size-s);
	}
	table {
		width: max-content;
		min-width: 100%;
	}
	th,
	td {
		white-space: nowrap;
	}
	.num {
		text-align: right;
		font-variant-numeric: tabular-nums;
	}
	button.sort {
		background: none;
		border: none;
		box-shadow: none;
		padding: 0;
		font: inherit;
		font-weight: var(--weight-ui-heavy);
		color: inherit;
		cursor: pointer;
		white-space: nowrap;
	}
	button.sort:hover {
		background: none;
		box-shadow: none;
		color: var(--link-hover);
	}
	.empty {
		color: var(--muted);
		white-space: normal;
	}
	.prev-col {
		color: var(--muted);
	}
	td.better {
		color: var(--success);
	}
	td.worse {
		color: var(--danger);
	}
	.tone-word {
		font-size: var(--size-xs);
	}
	.compare-info .note {
		color: var(--text);
	}
	/* #833: the period's own numbers are incomplete; plain text, not colour alone. */
	.count.warning {
		color: var(--text);
		font-weight: 600;
	}
	.compare-switch {
		display: inline-flex;
		align-items: center;
		gap: var(--space-xs);
		min-height: 2.75rem;
		font-size: var(--size-s);
		line-height: var(--line-s);
	}
	.not-compared {
		margin: 0 0 var(--space-s);
		font-size: var(--size-s);
		line-height: var(--line-s);
		letter-spacing: var(--letter-spacing-s);
		color: var(--muted);
	}
	.not-compared ul {
		margin: var(--space-xxs) 0 0;
		padding-left: var(--space-m);
	}
	.only-head {
		color: var(--muted);
		font-weight: var(--weight-ui-medium);
	}
	.glossary {
		margin-top: var(--space-m);
	}
	summary {
		cursor: pointer;
		font-weight: var(--weight-ui-medium);
	}
	dl {
		margin: var(--space-s) 0 0;
	}
	dl div {
		margin: 0 0 var(--space-xs);
	}
	dt {
		font-weight: var(--weight-ui-medium);
	}
	dd {
		margin: 0;
		color: var(--muted);
		font-size: var(--size-s);
		line-height: var(--line-s);
		letter-spacing: var(--letter-spacing-s);
	}
</style>
