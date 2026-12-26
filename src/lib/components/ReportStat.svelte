<script lang="ts">
	import StatCell from '$lib/components/StatCell.svelte';
	import StatGroup from '$lib/components/StatGroup.svelte';
	import type { MetricFormat } from '$lib/report-metrics';
	import { cellBetter, changeSentence, changeTone, type CompareCell, type CompareMetric } from '$lib/report-compare';
	import { formatCell, numericColumns } from '$lib/report-view';

	let {
		columns,
		row,
		compare = null
	}: {
		columns: { key: string; label: string; format: MetricFormat }[];
		row: Record<string, unknown> | null;
		/** #827: the previous period for this row: its compared metrics and their cells. */
		compare?: { metrics: CompareMetric[]; cells: Record<string, CompareCell> | null } | null;
	} = $props();

	const cells = $derived(numericColumns(columns));

	/** The change in words ("Up 3 pts from 20% the period before (worse)"), never colour alone. */
	function subFor(key: string): string | undefined {
		const metric = compare?.metrics.find((item) => item.key === key);
		const cell = compare?.cells?.[key];
		return metric && cell ? changeSentence(metric, cell) : undefined;
	}

	function toneFor(key: string): 'warn' | undefined {
		const metric = compare?.metrics.find((item) => item.key === key);
		const cell = compare?.cells?.[key];
		return metric && cell && changeTone(cell.change, cellBetter(metric, cell)) === 'worse' ? 'warn' : undefined;
	}
</script>

{#if row && cells.length}
	<StatGroup label="Summary">
		{#each cells as column (column.key)}
			<StatCell label={column.label} value={formatCell(row[column.key], column.format)} sub={subFor(column.key)} tone={toneFor(column.key)} />
		{/each}
	</StatGroup>
{/if}
