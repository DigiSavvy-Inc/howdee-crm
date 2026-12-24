// #844: a segment's kind chip reads "Dynamic" or "Standard", stays on one line, carries its
// meaning as a tooltip (title, focus, hidden text), and a legend sits with the segments table.
import { describe, it, expect } from 'vitest';
import { SEGMENT_KIND_HINTS, SEGMENT_KIND_LABELS, segmentKind, segmentKindText } from '../src/lib/segment-kind';
import chipSrc from '../src/lib/components/SegmentKindChip.svelte?raw';
import legendSrc from '../src/lib/components/SegmentKindLegend.svelte?raw';
import groupsPage from '../src/routes/groups/[kind]/+page.svelte?raw';
import railSrc from '../src/lib/components/GroupsRail.svelte?raw';
import pickerSrc from '../src/lib/components/GroupPicker.svelte?raw';
import listPage from '../src/routes/lists/[id]/+page.svelte?raw';
import helpSrc from '../src/lib/components/HelpPanel.svelte?raw';

describe('segment kind words', () => {
	it('labels and sentences', () => {
		expect(SEGMENT_KIND_LABELS).toEqual({ dynamic: 'Dynamic', standard: 'Standard' });
		expect(SEGMENT_KIND_HINTS.dynamic).toBe('Members are chosen by rules and update by themselves.');
		expect(SEGMENT_KIND_HINTS.standard).toBe('Members are added and removed by hand.');
		expect(segmentKindText('standard')).toBe('Standard: Members are added and removed by hand.');
	});

	it('rules (any truthy value) = dynamic, none = standard', () => {
		expect(segmentKind(1)).toBe('dynamic');
		expect(segmentKind(true)).toBe('dynamic');
		expect(segmentKind(0)).toBe('standard');
		expect(segmentKind(null)).toBe('standard');
		expect(segmentKind(undefined)).toBe('standard');
	});
});

describe('the chip', () => {
	it('never wraps and has a tooltip for mouse, keyboard and screen readers', () => {
		expect(chipSrc).toContain('white-space: nowrap');
		expect(chipSrc).toContain('title={hint}');
		expect(chipSrc).toContain('class="sk-sr"');
		// The focus stop is a real button that never submits a form; no tabindex on a span.
		expect(chipSrc).toContain('type="button"');
		expect(chipSrc).not.toContain('tabindex');
		expect(chipSrc).not.toContain('svelte-ignore');
	});

	it('the tip is fixed, placed from the chip, and hides on blur, Escape and scroll', () => {
		expect(chipSrc).toContain('position: fixed');
		expect(chipSrc).toContain('getBoundingClientRect()');
		expect(chipSrc).toContain('onblur={hide}');
		expect(chipSrc).toContain("e.key === 'Escape'");
		expect(chipSrc).toContain("addEventListener('scroll'");
		expect(chipSrc).toContain('onmouseenter');
		// The custom tip replaces `title` on the button: only the plain span keeps it.
		expect(chipSrc.match(/title=\{hint\}/g)?.length).toBe(1);
	});

	it('the groups table uses it for segments only, with the legend; other kinds keep their word', () => {
		expect(groupsPage).not.toContain("'dynamic segment'");
		expect(groupsPage).toContain('<SegmentKindChip kind={segmentKind(g.dynamic)} />');
		expect(groupsPage).toContain("{#if data.kind === 'segment'}<SegmentKindLegend />{/if}");
		expect(groupsPage).toContain('{kindWord}');
		expect(legendSrc).toContain('kind="dynamic"');
		expect(legendSrc).toContain('kind="standard"');
	});

	it('the rail, the picker and the segment page use the same chip', () => {
		for (const src of [railSrc, pickerSrc, listPage]) expect(src).toContain('<SegmentKindChip kind="dynamic"');
		expect(railSrc).not.toContain('>Rules</span>');
		expect(pickerSrc).not.toContain('>Rules</span>');
	});

	it('help says what both mean', () => {
		expect(helpSrc).toContain(SEGMENT_KIND_HINTS.dynamic);
		expect(helpSrc).toContain(SEGMENT_KIND_HINTS.standard);
	});
});
