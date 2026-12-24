/**
 * #852: what a merge does to the newsletter archive's Auto-publish lists, in words. Universal: the
 * merge action's message and the merge modal's preview both use it.
 *
 * Rules (fail closed: a merge never adds a group an admin did not pick):
 * - into an existing group that is not listed: the merged groups leave the list, the kept one is not added;
 * - into an existing group that is listed: the merged groups leave the list, the kept one stays (no words);
 * - into a new group this merge creates: it takes the merged groups' place.
 */

/** “A”, “A” and “B”, “A”, “B” and “C”. */
export function quotedNames(names: string[]): string {
	const q = names.map((n) => `“${n}”`);
	if (q.length <= 1) return q.join('');
	return `${q.slice(0, -1).join(', ')} and ${q[q.length - 1]}`;
}

const wasWere = (n: number) => (n === 1 ? 'was' : 'were');

/** The merge result's sentence, or '' when there is nothing to say. */
export function mergeAutoPublishMessage(
	intoName: string,
	auto: { removed: { name: string }[]; survivorListed: boolean; survivorAdded: boolean }
): string {
	if (!auto.removed.length) return '';
	const names = quotedNames(auto.removed.map((g) => g.name));
	if (auto.survivorAdded) {
		return `Campaigns sent to “${intoName}” are published to the public newsletter archive, as ${names} ${wasWere(auto.removed.length)}.`;
	}
	if (auto.survivorListed) return '';
	return (
		`${names} ${wasWere(auto.removed.length)} set to auto-publish to the public newsletter archive. “${intoName}” was not added. ` +
		`To publish campaigns sent to “${intoName}”, tick it in Settings, Newsletter archive.`
	);
}

/** The merge modal's line before confirming, or '' when no merged group auto-publishes. `newName`
 *  = a typed name (may be an existing group of that name, which is then kept as it is). */
export function mergeAutoPublishPreview(opts: {
	listedNames: string[];
	keep: { name: string; listed: boolean } | null;
	newName: string;
	kindWord: string;
}): string {
	if (!opts.listedNames.length) return '';
	const names = quotedNames(opts.listedNames);
	const head = `${names} ${opts.listedNames.length === 1 ? 'is' : 'are'} set to auto-publish to the public newsletter archive.`;
	const name = opts.newName.trim();
	if (name) {
		return `${head} If “${name}” is new, campaigns sent to it will be published there too. If a ${opts.kindWord} named “${name}” already exists, it is not added.`;
	}
	if (!opts.keep) return '';
	if (opts.keep.listed) return `${head} “${opts.keep.name}” already is, so nothing changes for it.`;
	return `${head} “${opts.keep.name}” will not be added. To publish campaigns sent to it, tick it in Settings, Newsletter archive after the merge.`;
}

/**
 * The merge modal's line from the selection: `rows` = the selected groups, `intoId` = the picked
 * "Keep" group, `newName` = a typed name. A typed name that matches a selected group (ignoring case
 * and surrounding spaces, as the server's name match does) keeps that group, so it is treated as
 * the kept one here, not as merged away.
 */
export function mergeAutoPublishLine(opts: {
	rows: { id: number; name: string }[];
	listedIds: number[];
	intoId: number | null;
	newName: string;
	kindWord: string;
}): string {
	const listed = new Set(opts.listedIds);
	const typed = opts.newName.trim();
	const norm = (s: string) => s.trim().toLowerCase();
	const keep = typed
		? (opts.rows.find((g) => norm(g.name) === norm(typed)) ?? null)
		: (opts.rows.find((g) => g.id === opts.intoId) ?? null);
	const gone = opts.rows.filter((g) => g.id !== keep?.id);
	return mergeAutoPublishPreview({
		listedNames: gone.filter((g) => listed.has(g.id)).map((g) => g.name),
		keep: keep ? { name: keep.name, listed: listed.has(keep.id) } : null,
		// A typed name that is a selected group is that group, not a new one.
		newName: keep ? '' : typed,
		kindWord: opts.kindWord
	});
}
