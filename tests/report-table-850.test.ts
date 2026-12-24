// #850: wide report tables fit their card, or scroll inside their own box with a visible cue.
import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import { builtInByKey, resolveParams, runBuiltIn } from '../src/lib/server/reports/builtins';
import { pageColumns } from '../src/lib/server/reports/page';
import { reportCsv, COMPACT_TABLE_COLUMNS, headerText, scrollHint, tableLayout } from '../src/lib/report-view';
import resultsSource from '../src/lib/components/ReportResults.svelte?raw';
import builderSource from '../src/lib/components/ReportBuilder.svelte?raw';
import watchSource from '../src/lib/overflow-watch.ts?raw';

const db = (env as { DB: D1Database }).DB;
const NOW = new Date('2026-06-15T12:00:00Z');

describe('table layout helpers', () => {
	it('uses tighter spacing above the column limit only', () => {
		expect(COMPACT_TABLE_COLUMNS).toBe(8);
		expect(tableLayout(8)).toEqual({ compact: false });
		expect(tableLayout(9)).toEqual({ compact: true });
		expect(tableLayout(15)).toEqual({ compact: true });
	});

	it('says how many columns there are when the table scrolls', () => {
		expect(scrollHint(15)).toBe('Scroll sideways to see all 15 columns.');
	});

	it('shows the short header when there is one, else the label', () => {
		expect(headerText({ label: 'Month 3', short: 'M3' })).toBe('M3');
		expect(headerText({ label: 'Sent' })).toBe('Sent');
		expect(headerText({ label: 'Sent', short: '  ' })).toBe('Sent');
	});
});

describe('Engagement by signup month headers', () => {
	it('has short page headers, and the export keeps the full names', async () => {
		const def = builtInByKey('signup-cohorts')!;
		const result = await runBuiltIn(db, def, resolveParams(def, new URLSearchParams(), NOW), { role: 'admin' }, NOW);
		const page = pageColumns(result);
		expect(page.columns.map(headerText)).toEqual([
			'Added in',
			'Added',
			...Array.from({ length: 12 }, (_, k) => `M${k}`),
			'Subscribed today'
		]);
		expect(page.columns.map((c) => c.label)).toContain('Month 11');
		expect(page.columns.map((c) => c.label)).toContain('Still subscribed today');
		expect(tableLayout(page.columns.length).compact).toBe(true);
		const csv = reportCsv(result.columns, result.rows);
		expect(csv).toContain('Month 0');
		expect(csv).toContain('Still subscribed today');
		expect(csv).not.toMatch(/(^|,)M0(,|$)/m);
	});
});

describe('ReportResults markup', () => {
	it('watches every table box and gives a scrolling one its cue', () => {
		expect(resultsSource.match(/use:overflowWatch=/g)?.length).toBe(2);
		expect(resultsSource).toContain('class:scrolls={mainScrolls}');
		expect(resultsSource).toContain('{scrollHint(cells.length)}');
		expect(resultsSource).toContain("role={mainScrolls ? 'region' : undefined}");
		expect(resultsSource).toContain('tabindex={mainScrolls ? 0 : undefined}');
		expect(resultsSource).toContain('class:compact={layout.compact}');
	});

	it('keeps the first column in view and the full header name for screen readers', () => {
		expect(resultsSource).toMatch(/\.table-wrap\.scrolls th:first-child[\s\S]*position: sticky;/);
		expect(resultsSource).toContain('<span class="sr-only">{cell.label}</span>');
		expect(resultsSource).toContain('title={cell.label}');
	});

	it('scrolls inside its own box, never the page', () => {
		expect(resultsSource).toMatch(/\.table-wrap \{[^}]*overflow-x: auto;/);
		expect(builderSource).toMatch(/\.results \{\s*overflow: hidden;/);
		expect(builderSource).toMatch(/grid-template-columns: minmax\(0, 1fr\);/);
	});

	it('keeps the hidden header text inside the scroll box', () => {
		// .sr-only is absolute; its containing block must be the scroll wrapper (positioned),
		// or the off-screen spans escape overflow-x and widen the page.
		expect(resultsSource).toMatch(/\.sr-only \{[^}]*position: absolute;/);
		expect(resultsSource).toMatch(/\.table-wrap \{[^}]*position: relative;[^}]*overflow-x: auto;/);
		// The header cells are inside that wrapper, and no rule turns the sticky first column relative.
		expect(resultsSource).toMatch(/<div\s+class="table-wrap"[\s\S]*?<th[\s\S]*?<\/div>/);
		expect(resultsSource).not.toMatch(/th[^{]*\{[^}]*position: relative;/);
		expect(resultsSource).toMatch(/\.table-wrap\.scrolls th:first-child[\s\S]*?position: sticky;/);
	});

	it('the watcher compares content width with the box and follows resizes', () => {
		expect(watchSource).toContain('node.scrollWidth > node.clientWidth');
		expect(watchSource).toContain('new ResizeObserver(check)');
		expect(watchSource).toContain('observer.disconnect()');
	});
});
