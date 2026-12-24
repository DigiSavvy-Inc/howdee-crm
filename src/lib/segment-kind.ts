// #844: the one place for a segment's kind chip words. A segment whose members come from rules
// is "Dynamic"; one whose members are picked by hand is "Standard". Used by SegmentKindChip
// (chip + tooltip) and SegmentKindLegend; the help panel and docs say the same sentences.

export type SegmentKind = 'dynamic' | 'standard';

export const SEGMENT_KIND_LABELS: Record<SegmentKind, string> = {
	dynamic: 'Dynamic',
	standard: 'Standard'
};

export const SEGMENT_KIND_HINTS: Record<SegmentKind, string> = {
	dynamic: 'Members are chosen by rules and update by themselves.',
	standard: 'Members are added and removed by hand.'
};

/** A segment row's kind: rules (any truthy `dynamic` / `rules` value) = dynamic. */
export function segmentKind(dynamic: unknown): SegmentKind {
	return dynamic ? 'dynamic' : 'standard';
}

/** "Dynamic: Members are chosen by rules and update by themselves." — the accessible name. */
export function segmentKindText(kind: SegmentKind): string {
	return `${SEGMENT_KIND_LABELS[kind]}: ${SEGMENT_KIND_HINTS[kind]}`;
}
