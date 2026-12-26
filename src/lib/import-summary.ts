// #891: what an import or a manual add tells first: how many new contacts came in unsubscribed and
// why. One reason per contact, in the order `newContactSubscribed` decides: an address with no mail
// server or a throwaway domain, then an earlier opt-out, then the file's Subscribed column.
// Universal: the server counts, the page words it, tests read both.

export type UnsubscribedWhy = {
	/** New contacts that came in unsubscribed. */
	total: number;
	/** The address has no mail server, or is a throwaway (disposable) address. */
	noMailServer: number;
	/** The address unsubscribed before (and was deleted). */
	optedOut: number;
	/** The file's Subscribed column didn't clearly say subscribed. */
	byColumn: number;
};

/** One reason per new row: `invalid` (hygiene), `prior` (opted out before), `columnNo` (the column said no / unclear). */
export function unsubscribedWhy(rows: { invalid: boolean; prior: boolean; columnNo: boolean }[]): UnsubscribedWhy {
	const why: UnsubscribedWhy = { total: 0, noMailServer: 0, optedOut: 0, byColumn: 0 };
	for (const r of rows) {
		if (r.invalid) why.noMailServer++;
		else if (r.prior) why.optedOut++;
		else if (r.columnNo) why.byColumn++;
		else continue;
		why.total++;
	}
	return why;
}

/** "1 was" / "3 were". */
export function wasWere(n: number): string {
	return `${n.toLocaleString('en-US')} ${n === 1 ? 'was' : 'were'}`;
}

/**
 * The first line of the result: "3 new contacts came in unsubscribed: 2 have no mail server or a
 * throwaway address, 1 unsubscribed before." Null when nobody did.
 */
export function unsubscribedWhyText(why: UnsubscribedWhy): string | null {
	if (!why.total) return null;
	const parts: string[] = [];
	if (why.noMailServer) parts.push(`${why.noMailServer.toLocaleString('en-US')} ${why.noMailServer === 1 ? 'has' : 'have'} no mail server or a throwaway address`);
	if (why.optedOut) parts.push(`${wasWere(why.optedOut)} unsubscribed before`);
	if (why.byColumn) parts.push(`${why.byColumn.toLocaleString('en-US')} ${why.byColumn === 1 ? 'is' : 'are'} not marked subscribed in the Subscribed column`);
	const who = `${why.total.toLocaleString('en-US')} new ${why.total === 1 ? 'contact' : 'contacts'}`;
	return `${who} came in unsubscribed: ${parts.join(', ')}. Nothing is sent to them.`;
}
