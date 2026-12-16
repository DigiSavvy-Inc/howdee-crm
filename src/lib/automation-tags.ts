// #807: a tag step changes several tags at once — up to TAG_CHANGES_MAX added and as many removed,
// in one write — and may start other automations ("Let this change start other automations").
// Universal (client + server): the drawer, the write layer, the spec, the engine and the labels
// all read a step's changes through `stepTagChanges`.
//
// Storage: `automation_steps.tag_changes` = JSON `{ "add": [...], "remove": [...] }`. NULL = a step
// from before #807, read from its one `tag_action` / `tag_name` (one change). The write layer keeps
// `tag_action` / `tag_name` set to the first change so older readers still see something sensible.

export const TAG_CHANGES_MAX = 10;
/** Same limit as a tag name anywhere else (TAG_MAX in automation-spec). */
export const TAG_CHANGE_NAME_MAX = 60;

/** How many automation-to-automation hops a change may travel within CHAIN_WINDOW_HOURS before it
 *  stops starting others. A pass another automation started has `chain_hops` = the starting
 *  pass's + 1 (see `nextChain`). */
export const TAG_CHAIN_MAX_HOPS = 5;

/** A chain only counts hops within this many hours of its first pass: a start caused by a pass
 *  whose chain began longer ago begins a fresh chain (hops 0). So the cap stops fast loops, never
 *  a slow cycle (two automations handing a contact back and forth every few weeks). */
export const CHAIN_WINDOW_HOURS = 24;

/** A stored UTC time ('YYYY-MM-DD HH:MM:SS' or ISO) in ms, or NaN. */
function utcMs(s: string): number {
	const iso = s.includes('T') ? s : s.replace(' ', 'T');
	return Date.parse(/Z|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : `${iso}Z`);
}

/**
 * The chain a start caused by `acting` (the pass whose change or step caused it) carries: within
 * CHAIN_WINDOW_HOURS of that chain's start (`chain_started_at`, NULL = the pass began the chain, so
 * its `enrolled_at`), hops + 1 and the same start; later, a fresh chain (hops 0, no start). The
 * caller refuses a start past TAG_CHAIN_MAX_HOPS.
 */
export function nextChain(
	acting: { chain_hops?: number | null; chain_started_at?: string | null; enrolled_at?: string | null },
	now: Date
): { hops: number; startedAt: string | null } {
	const start = acting.chain_started_at ?? acting.enrolled_at ?? null;
	const ms = start ? utcMs(start) : NaN;
	if (!Number.isNaN(ms) && now.getTime() - ms > CHAIN_WINDOW_HOURS * 3_600_000) return { hops: 0, startedAt: null };
	return { hops: (acting.chain_hops ?? 0) + 1, startedAt: start };
}

/** Starts per contact in one run of the engine (shared with "Start an automation" action steps). */
export const STARTS_PER_CONTACT_PER_TICK = 5;

/** The backstop for loops whose cause can't be traced (polled segments, score rules, tag on open /
 *  click): one contact may begin the same automation at most this many times in any 24 hours
 *  through starts that aren't by hand. Past it the start is ignored ("too many starts today"). */
export const DAILY_STARTS_PER_CONTACT = 20;

export type TagChanges = { add: string[]; remove: string[] };

/** Trim, drop blanks, keep the first spelling of each name (case-insensitive). Only a list is
 *  read: a string is never split (a tag name may hold a comma), see `tagListProblem`. */
export function cleanTagNames(raw: unknown): string[] {
	const list = Array.isArray(raw) ? raw : [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const v of list) {
		if (typeof v !== 'string') continue;
		const name = String(v).trim();
		const key = name.toLowerCase();
		if (!name || seen.has(key)) continue;
		seen.add(key);
		out.push(name);
	}
	return out;
}

/** A step's changes: the JSON column when set, else the one legacy `tag_action` / `tag_name`. */
export function stepTagChanges(s: { tag_changes?: string | null; tag_action?: string | null; tag_name?: string | null }): TagChanges {
	if (s.tag_changes) {
		try {
			const v = JSON.parse(s.tag_changes) as { add?: unknown; remove?: unknown };
			if (v && typeof v === 'object') return { add: cleanTagNames(v.add), remove: cleanTagNames(v.remove) };
		} catch {
			// unreadable → fall back to the legacy columns
		}
	}
	const name = (s.tag_name ?? '').trim();
	if (!name) return { add: [], remove: [] };
	return s.tag_action === 'remove' ? { add: [], remove: [name] } : { add: [name], remove: [] };
}

/** A step's fields (drawer, spec, API, assistant) → its changes. `tag_add` / `tag_remove` win when
 *  either is given; otherwise the one-tag form `tag_action` + `tag_name` (specs from before #807). */
export function fieldsTagChanges(f: { tag_add?: unknown; tag_remove?: unknown; tag_action?: unknown; tag_name?: unknown }): TagChanges {
	if (f.tag_add !== undefined || f.tag_remove !== undefined) return { add: cleanTagNames(f.tag_add ?? []), remove: cleanTagNames(f.tag_remove ?? []) };
	return stepTagChanges({ tag_action: f.tag_action === 'remove' ? 'remove' : 'add', tag_name: typeof f.tag_name === 'string' ? f.tag_name : '' });
}

/** Why `tag_add` / `tag_remove` as given (spec, API, assistant) can't be read, or null. Each must
 *  be left out or be a list of tag names; a single string is refused, never split on commas. */
export function tagListProblem(f: { tag_add?: unknown; tag_remove?: unknown }): string | null {
	for (const key of ['tag_add', 'tag_remove'] as const) {
		const v = f[key];
		if (v === undefined || v === null) continue;
		if (!Array.isArray(v) || v.some((n) => typeof n !== 'string'))
			return `${key} must be a list of tag names, like ["Engaged", "VIP"]. One text with commas is not split into tags.`;
	}
	return null;
}

/** What a tag list picker does with text typed in its search but not picked: `add` = posted with
 *  the chosen tags on Save (shown as "will be added when you save"), `refused` = why it won't be
 *  (shown). Never silently dropped. */
export function pendingTagText(typed: string, values: string[], max: number): { add: string | null; refused: string | null } {
	const name = typed.trim();
	if (!name || values.some((v) => v.toLowerCase() === name.toLowerCase())) return { add: null, refused: null };
	if (name.length > TAG_CHANGE_NAME_MAX) return { add: null, refused: `“${name.slice(0, 20)}…” won't be saved: a tag name has ${TAG_CHANGE_NAME_MAX} characters at most.` };
	if (values.length >= max) return { add: null, refused: `“${name}” won't be saved: this list already has ${max} tags.` };
	return { add: name, refused: null };
}

/** Why these changes can't be saved, or null. */
export function tagChangesProblem(c: TagChanges): string | null {
	if (!c.add.length && !c.remove.length) return 'Choose a tag for this step.';
	if (c.add.length > TAG_CHANGES_MAX) return `Add at most ${TAG_CHANGES_MAX} tags in one step.`;
	if (c.remove.length > TAG_CHANGES_MAX) return `Remove at most ${TAG_CHANGES_MAX} tags in one step.`;
	if ([...c.add, ...c.remove].some((n) => n.length > TAG_CHANGE_NAME_MAX)) return `Tag is too long (${TAG_CHANGE_NAME_MAX} chars max).`;
	const adds = new Set(c.add.map((n) => n.toLowerCase()));
	const both = c.remove.find((n) => adds.has(n.toLowerCase()));
	if (both) return `“${both}” can't be both added and removed in the same step.`;
	return null;
}

const quoted = (names: string[]) => names.map((n) => `“${n}”`).join(', ');

/** Plain words for a step's changes: `Add tag “A”`, `Add tags “A”, “B” · Remove tag “C”`. */
export function tagChangesText(c: TagChanges): string {
	const parts: string[] = [];
	if (c.add.length) parts.push(`Add ${c.add.length === 1 ? 'tag' : 'tags'} ${quoted(c.add)}`);
	if (c.remove.length) parts.push(`Remove ${c.remove.length === 1 ? 'tag' : 'tags'} ${quoted(c.remove)}`);
	return parts.join(' · ') || 'Add tag';
}

/** The short title for a canvas node, the step lists and the stats: one tag each way keeps the
 *  names (`Add tag “A” · Remove tag “B”`), more reads as counts (`Add 3 tags, remove 2`).
 *  `tagChangesText` has every name (tooltip, drawer). */
export function tagChangesShort(c: TagChanges): string {
	if (c.add.length <= 1 && c.remove.length <= 1) return tagChangesText(c);
	const count = (verb: string, n: number) => `${verb} ${n} ${n === 1 ? 'tag' : 'tags'}`;
	if (!c.add.length) return count('Remove', c.remove.length);
	if (!c.remove.length) return count('Add', c.add.length);
	return `${count('Add', c.add.length)}, remove ${c.remove.length}`;
}

/** The legacy columns mirrored from the changes (the first add, else the first remove). */
export function legacyTagColumns(c: TagChanges): { tag_action: 'add' | 'remove'; tag_name: string } {
	return c.add.length ? { tag_action: 'add', tag_name: c.add[0] } : { tag_action: 'remove', tag_name: c.remove[0] ?? '' };
}

/** Timeline words for what a tag step really did (only real changes are listed). */
export function tagAppliedText(added: string[], removed: string[]): string {
	const parts: string[] = [];
	if (added.length) parts.push(`Added ${added.length === 1 ? 'tag' : 'tags'} ${quoted(added)}`);
	if (removed.length) parts.push(`Removed ${removed.length === 1 ? 'tag' : 'tags'} ${quoted(removed)}`);
	return parts.join(' · ') || 'No tag changed (they already matched)';
}

/** Timeline line when a tag change was not allowed to start other automations. */
export function chainStoppedText(reason: 'hops' | 'tick'): string {
	return reason === 'hops'
		? `Did not start other automations: the change had already passed through ${TAG_CHAIN_MAX_HOPS} automations in 24 hours`
		: `Did not start other automations: this contact already started ${STARTS_PER_CONTACT_PER_TICK} automations in this run of the engine (the next change can)`;
}

/** Timeline line when a step's change reached the chain limit (any way of starting). */
export const CHAIN_STOPPED_LABEL = `skipped: the change had already passed through ${TAG_CHAIN_MAX_HOPS} automations in 24 hours`;

/** The start limits in plain words, for trigger hints and the help (#807). */
export const START_LIMITS_TEXT = `A contact can start the same automation at most ${DAILY_STARTS_PER_CONTACT} times in 24 hours unless someone enrolls them by hand, and other automations can start at most ${STARTS_PER_CONTACT_PER_TICK} automations for one contact in one run of the engine.`;

/** Timeline line (once per pass) when the daily limit ignored a start. */
export const DAILY_LIMIT_TEXT = `Did not start this automation again: this contact already started it ${DAILY_STARTS_PER_CONTACT} times in the last 24 hours`;

/** Editor warning on an automation whose changes hit the chain limit. `at` is already in the
 *  workspace timezone (`YYYY-MM-DD HH:MM`). */
export function chainCappedWarning(count: number, at: string | null): string {
	return `A change made by this automation was stopped from starting other automations ${count === 1 ? 'once' : `${count} times`}, because the chain of automations starting each other was too long${at ? ` (last on ${at})` : ''}. Check for automations that keep starting each other.`;
}
