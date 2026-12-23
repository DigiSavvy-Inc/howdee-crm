<script lang="ts">
	import EngagementHeatmap from '$lib/components/EngagementHeatmap.svelte';
	import ReportChart from '$lib/components/ReportChart.svelte';
	import ReportStat from '$lib/components/ReportStat.svelte';
	import SortCaret from '$lib/components/SortCaret.svelte';
	import StatCell from '$lib/components/StatCell.svelte';
	import StatGroup from '$lib/components/StatGroup.svelte';
	import {
		alignText,
		changeSentence,
		changeText,
		changeTone,
		compareLabel,
		comparisonLine,
		NOTHING_COMPARABLE,
		notComparableText,
		type CompareCell,
		type CompareMetric
	} from '$lib/report-compare';
	import type { MetricFormat } from '$lib/report-metrics';
	import { chartView, formatCell, heatmapGrid, recordHref } from '$lib/report-view';
	import type { ReportSpec } from '$lib/report-spec';
	import type { ReportResult } from '$lib/server/reports/engine';

	let {
		spec,
		result,
		error,
		tz,
		onSort
	}: {
		spec: ReportSpec;
		result: ReportResult | null;
		error: string | null;
		/** Settings → Timezone for date-time cells (#456). */
		tz?: string;
		onSort?: (key: string) => void;
	} = $props();

	const chart = $derived(spec.chart ?? 'table');
	const linkKey = $derived(
		result?.columns.find((column) => column.format === 'text')?.key ?? result?.columns[0]?.key ?? null
	);
	const view = $derived(
		result && chart !== 'table' && chart !== 'stat'
			? chartView(result, { chart: chart === 'line' ? 'line' : 'bar', sort: spec.sort })
			: null
	);
	// #454: weekday × hour rows; until a report returns them, a heatmap falls back to bars.
	const heat = $derived(chart === 'heatmap' && result ? heatmapGrid(result.rows) : null);

	// #827: the previous period. Grouped and by-period results get a previous + change column after
	// each compared number; a list of records gets a summary above the table instead.
	const cmp = $derived(result?.compare ?? null);
	const perRow = $derived(cmp && cmp.mode !== 'summary' ? cmp : null);
	type Cell =
		| { kind: 'value'; key: string; format: MetricFormat; label: string; sortable: boolean }
		| { kind: 'previous' | 'change'; key: string; metric: CompareMetric; label: string; sortable: false };
	const cells = $derived.by((): Cell[] => {
		if (!result) return [];
		const out: Cell[] = [];
		for (const column of result.columns) {
			out.push({ kind: 'value', key: column.key, format: column.format, label: column.label, sortable: true });
			const metric = perRow?.metrics.find((item) => item.key === column.key);
			if (metric) {
				out.push({ kind: 'previous', key: `${column.key}:previous`, metric, label: compareLabel(metric, 'previous'), sortable: false });
				out.push({ kind: 'change', key: `${column.key}:change`, metric, label: compareLabel(metric, 'change'), sortable: false });
			}
		}
		return out;
	});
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

{#snippet compareCell(kind: 'previous' | 'change', metric: CompareMetric, value: CompareCell | null)}
	{#if kind === 'previous'}
		<td class="num prev-col">{formatCell(value?.previous ?? null, metric.format, tz)}</td>
	{:else}
		{@const tone = changeTone(value?.change ?? null, value?.better ?? metric.better)}
		<td class="num prev-col" class:better={tone === 'better'} class:worse={tone === 'worse'} title={tone ?? undefined}>
			{changeText(value?.change ?? null, metric.unit)}{#if tone}<span class="tone-word"> {tone}</span>{/if}
		</td>
	{/if}
{/snippet}

{#if error}
	<p class="err" role="alert">{error}</p>
{:else if result?.setup}
	<p class="setup">{result.setup.text} <a href={result.setup.href}>{result.setup.link}</a></p>
{:else if result}
	{#each result.notices ?? [] as notice (notice)}<p class="notice">{notice}</p>{/each}
	<p class="count">
		{result.total} {result.total === 1 ? (result.rowLabel?.one ?? 'row') : (result.rowLabel?.many ?? 'rows')}
		{#if result.note}· {result.note}{:else if result.truncated}· showing first {result.rows.length}{/if}
	</p>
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

	{#if chart === 'stat'}
		<ReportStat columns={result.columns} row={result.rows[0] ?? null} compare={perRow ? { metrics: perRow.metrics, cells: perRow.rows[0] ?? null } : null} />
	{:else if heat}
		<EngagementHeatmap
			heat={{ ...heat, total: result.heatmap?.total ?? heat.total, tz: result.heatmap?.tz ?? '', days: result.heatmap?.days ?? 0, proxySkipped: result.heatmap?.proxySkipped ?? 0, truncated: result.heatmap?.truncated ?? false }}
		/>
	{:else if view}
		<ReportChart kind={chart === 'line' ? 'line' : 'bar'} {view} />
	{/if}

	<div class="table-wrap">
		<table>
			<thead>
				<tr>
					{#each cells as cell (cell.key)}
						<th class:num={numeric(cell)} class:prev-col={cell.kind !== 'value'}>
							{#if onSort && cell.sortable}
								<button type="button" class="sort" onclick={() => onSort(cell.key)}>
									{cell.label}<SortCaret dir={dirOf(cell.key)} />
								</button>
							{:else}
								{cell.label}
							{/if}
						</th>
					{/each}
				</tr>
			</thead>
			<tbody>
				{#if result.rows.length === 0 && !perRow?.onlyPrevious.length}
					<tr><td class="empty" colspan={cells.length}>No rows match this report.</td></tr>
				{:else}
					{#each result.rows as row, index (index)}
						<tr>
							{#each cells as cell (cell.key)}
								{#if cell.kind === 'value'}
									{@const text = formatCell(row[cell.key], cell.format, tz)}
									{@const href = result.links?.[cell.key]?.[index] ?? (cell.key === linkKey ? hrefFor(index) : null)}
									<td class:num={numeric(cell)}>
										{#if href}<a {href}>{text}</a>{:else}{text}{/if}
									</td>
								{:else}
									{@render compareCell(cell.kind, cell.metric, perRow?.rows[index]?.[cell.metric.key] ?? null)}
								{/if}
							{/each}
						</tr>
					{/each}
					{#if perRow?.onlyPrevious.length}
						<tr><td class="only-head" colspan={cells.length}>Only in the previous period</td></tr>
						{#each perRow.onlyPrevious as only (only.label)}
							<tr>
								{#each cells as cell (cell.key)}
									{#if cell.kind === 'value'}
										<td class:num={numeric(cell)}>{cell.key === perRow.key ? only.label || 'n/a' : cell.key in only.current ? formatCell(only.current[cell.key] ?? null, cell.format, tz) : formatCell(only.fields[cell.key] ?? null, cell.format, tz)}</td>
									{:else}
										{@render compareCell(cell.kind, cell.metric, only.cells[cell.metric.key] ?? null)}
									{/if}
								{/each}
							</tr>
						{/each}
					{/if}
				{/if}
			</tbody>
		</table>
	</div>

	{#if result.secondary}
		<h3 class="secondary-title">{result.secondary.title}</h3>
		<div class="table-wrap">
			<table>
				<thead>
					<tr>
						{#each result.secondary.columns as column (column.key)}
							<th class:num={column.format !== 'text' && column.format !== 'date'}>{column.label}</th>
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
	.count {
		margin: 0 0 var(--space-s);
		color: var(--muted);
		font-size: var(--size-s);
		line-height: var(--line-s);
		letter-spacing: var(--letter-spacing-s);
	}
	.table-wrap {
		max-width: 100%;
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
