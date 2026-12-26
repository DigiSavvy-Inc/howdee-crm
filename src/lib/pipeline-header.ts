// #891: the Pipeline page header counts open deals only, by the Dashboard's rule
// (`loadPipelineSummary`): cards in an open stage of contacts that are not archived, and their value
// (null when none has one). Won and lost cards and archived contacts' cards stay on the board but
// are not counted. With no filter on the board the numbers equal the Dashboard's Pipeline tile.
// Universal: the page computes it from the board it shows; tests compare it with the Dashboard.

type HeaderStage = { kind: string; cards: { value: number | null; archived?: number | boolean | null }[] };

export function openDealsHeader(stages: readonly HeaderStage[]): { count: number; value: number | null } {
	let count = 0;
	let value: number | null = null;
	for (const s of stages) {
		if (s.kind !== 'open') continue;
		for (const c of s.cards) {
			if (c.archived) continue;
			count++;
			if (c.value != null) value = (value ?? 0) + c.value;
		}
	}
	return { count, value };
}

/** "12 open deals" / "1 open deal". */
export function openDealsText(count: number): string {
	return `${count.toLocaleString('en-US')} open ${count === 1 ? 'deal' : 'deals'}`;
}
