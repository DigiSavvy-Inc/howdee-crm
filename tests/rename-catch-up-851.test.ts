// #851: a rule created between a rename's / merge's plan and its write still names the old tag or
// group. Right after the write, one extra pass finds and rewrites it; anything still left after
// that is reported, marked as using a deleted tag / list, and shows under Needs attention. Real D1
// rows; matches asserted by exact ids. Nothing here sends, schedules or enrolls.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { compileSegment, type SegmentRules } from '../src/lib/server/segment-query';
import { deleteGroups, hasLeftover, leftoverMessage, mergeGroups, noLeftover, renameGroup, type Leftover } from '../src/lib/server/groups-bulk';
import { contactsMatchingRules, evaluateRules } from '../src/lib/server/condition-eval';
import { load as listLoad } from '../src/routes/lists/[id]/+page.server';
import { brokenAttention } from '../src/lib/server/delete-impact';
import { DELETED_LIST, DELETED_TAG, parseGateRules } from '../src/lib/condition-rules';

const db = (env as any).DB as D1Database;
const NOW = new Date('2026-06-01T12:00:00Z');

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	// Children before parents.
	await db.batch([
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM automation_labels'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM campaign_audiences'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM topic_optouts'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare("DELETE FROM form_submissions WHERE form_id IN (SELECT id FROM forms WHERE slug LIKE 'm851-%')"),
		db.prepare("DELETE FROM forms WHERE slug LIKE 'm851-%'"),
		db.prepare("DELETE FROM webhook_keys WHERE label LIKE 'M851 %'"),
		db.prepare('DELETE FROM contacts')
	]);
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

/** Nothing at all left behind. */
const clean = (l: Leftover) => !hasLeftover(l);

let seq = 0;
async function one<R>(sql: string, ...binds: unknown[]): Promise<R> {
	return (await db.prepare(sql).bind(...binds).first<R>())!;
}
const idOf = async (sql: string, ...binds: unknown[]) => (await one<{ id: number }>(sql, ...binds)).id;
const contact = (email: string) => idOf('INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id', email);
const group = (name: string, kind = 'list') => idOf('INSERT INTO lists (name, kind) VALUES (?, ?) RETURNING id', name, kind);
const segment = (rules: SegmentRules, name = `Seg ${++seq}`) =>
	idOf("INSERT INTO lists (name, kind, rules) VALUES (?, 'segment', ?) RETURNING id", name, JSON.stringify(rules));
const entryAuto = (rules: SegmentRules) =>
	idOf("INSERT INTO automations (name, status, entry_rules) VALUES (?, 'draft', ?) RETURNING id", `Auto ${++seq}`, JSON.stringify(rules));
const join = (listId: number, ...contacts: number[]) =>
	db.batch(contacts.map((c) => db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(listId, c)));

async function matching(rules: SegmentRules): Promise<number[]> {
	const c = compileSegment(rules);
	return (await db.prepare(c.sql).bind(...c.binds).all<{ id: number }>()).results.map((r) => r.id).sort((a, b) => a - b);
}
const segRules = async (id: number) => JSON.parse((await one<{ rules: string }>('SELECT rules FROM lists WHERE id = ?', id)).rules) as SegmentRules;
const entryRules = async (id: number) => parseGateRules((await one<{ entry_rules: string }>('SELECT entry_rules FROM automations WHERE id = ?', id)).entry_rules)!;

/** `db`, except hooks run around the n-th batch (0-based): `before` just before it runs (a rule
 *  saved between the plan and the write), `after` right after it; `fail` makes it throw instead. */
function hooked(hooks: {
	before?: Record<number, () => Promise<unknown>>;
	after?: Record<number, () => Promise<unknown>>;
	fail?: Record<number, string>;
}): D1Database {
	let n = 0;
	return {
		prepare: (sql: string) => db.prepare(sql),
		batch: async (stmts: D1PreparedStatement[]) => {
			const i = n++;
			await hooks.before?.[i]?.();
			if (hooks.fail?.[i]) throw new Error(hooks.fail[i]);
			const res = await db.batch(stmts);
			await hooks.after?.[i]?.();
			return res;
		}
	} as unknown as D1Database;
}

describe('#851: a rule created while a rename runs is rewritten', () => {
	for (const op of ['has', 'not'] as const) {
		it(`rename: a "${op}" segment rule and contact condition saved between plan and write follow the new name`, async () => {
			const [a, b] = [await contact('a@catch-up.example'), await contact('b@catch-up.example')];
			const vip = await group('VIP', 'tag');
			await join(vip, a);
			const set: SegmentRules = { match: 'all', rules: [{ field: 'tag', op, value: 'VIP' }] };
			const expected = op === 'has' ? [a] : [b];
			expect((await matching(set)).filter((id) => id === a || id === b)).toEqual(expected);

			let seg = 0;
			let auto = 0;
			const wrapped = hooked({
				before: {
					0: async () => {
						seg = await segment(set);
						auto = await entryAuto(set);
					}
				}
			});
			const r = await renameGroup(wrapped, vip, 'Gold', 'tag');
			expect(r.ok).toBe(true);
			if (!r.ok) return;
			expect(clean(r.leftover)).toBe(true);
			expect(leftoverMessage(r.leftover)).toBe('');

			const s = await segRules(seg);
			expect(s.rules[0].value).toBe('Gold');
			expect((await matching(s)).filter((id) => id === a || id === b)).toEqual(expected);
			const e = await entryRules(auto);
			expect(e.rules[0].value).toBe('Gold');
			expect(await contactsMatchingRules(db, e, [a, b])).toEqual(op === 'has' ? [a] : [b]);
		});

		it(`merge: a "${op}" segment rule saved between plan and write names the kept tag`, async () => {
			const [a, b] = [await contact('a@catch-merge.example'), await contact('b@catch-merge.example')];
			const vip = await group('VIP', 'tag');
			const gold = await group('Gold', 'tag');
			await join(vip, a);
			const set: SegmentRules = { match: 'all', rules: [{ field: 'tag', op, value: 'VIP' }] };
			const expected = op === 'has' ? [a] : [b];

			let seg = 0;
			let auto = 0;
			const wrapped = hooked({
				before: {
					0: async () => {
						seg = await segment(set);
						auto = await entryAuto(set);
					}
				}
			});
			const r = await mergeGroups(wrapped, { intoId: gold }, [vip], 'tag');
			expect(r.ok).toBe(true);
			if (!r.ok) return;
			expect(clean(r.leftover)).toBe(true);

			const s = await segRules(seg);
			expect(s.rules[0].value).toBe('Gold');
			expect((await matching(s)).filter((id) => id === a || id === b)).toEqual(expected);
			const e = await entryRules(auto);
			expect(e.rules[0].value).toBe('Gold');
			expect(await contactsMatchingRules(db, e, [a, b])).toEqual(expected);
		});
	}

	it('merge of lists: an "in" / "not in" rule by id saved between plan and write points at the kept list', async () => {
		const [a, b] = [await contact('a@catch-list.example'), await contact('b@catch-list.example')];
		const keep = await group('Keep');
		const gone = await group('Gone');
		await join(gone, a);
		let segIn = 0;
		let segNot = 0;
		const wrapped = hooked({
			before: {
				0: async () => {
					segIn = await segment({ match: 'all', rules: [{ field: 'list', op: 'in', value: String(gone) }] });
					segNot = await segment({ match: 'all', rules: [{ field: 'list', op: 'not', value: String(gone) }] });
				}
			}
		});
		const r = await mergeGroups(wrapped, { intoId: keep }, [gone], 'list');
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(clean(r.leftover)).toBe(true);
		const sIn = await segRules(segIn);
		const sNot = await segRules(segNot);
		expect(sIn.rules[0].value).toBe(String(keep));
		expect(sNot.rules[0].value).toBe(String(keep));
		expect((await matching(sIn)).filter((id) => id === a || id === b)).toEqual([a]);
		expect((await matching(sNot)).filter((id) => id === a || id === b)).toEqual([b]);
	});

	it('a legacy tag gate added between plan and write follows the rename', async () => {
		const vip = await group('VIP', 'tag');
		let auto = 0;
		let step = 0;
		const wrapped = hooked({
			before: {
				0: async () => {
					auto = await idOf("INSERT INTO automations (name, status) VALUES ('Gate', 'draft') RETURNING id");
					step = await idOf(
						"INSERT INTO automation_steps (automation_id, position, delay_before_seconds, subject, body_md, from_email, type, gate_kind, gate_name) VALUES (?, 1, 0, '', '', '', 'branch', 'tag', 'VIP') RETURNING id",
						auto
					);
				}
			}
		});
		const r = await renameGroup(wrapped, vip, 'Gold', 'tag');
		expect(r.ok && clean(r.leftover)).toBe(true);
		expect((await one<{ gate_name: string }>('SELECT gate_name FROM automation_steps WHERE id = ?', step)).gate_name).toBe('Gold');
	});

	it('a tag created under the old name right after a rename keeps its own rules', async () => {
		const vip = await group('VIP', 'tag');
		let seg = 0;
		const wrapped = hooked({
			after: {
				0: async () => {
					await group('VIP', 'tag');
					seg = await segment({ match: 'all', rules: [{ field: 'tag', op: 'has', value: 'VIP' }] });
				}
			}
		});
		const r = await renameGroup(wrapped, vip, 'Gold', 'tag');
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		// Said in the result, not read as a clean rename.
		expect(r.leftover).toEqual({ ...noLeftover('renamed', 'tag'), held: ['VIP'] });
		expect(leftoverMessage(r.leftover)).toBe('A new tag named “VIP” was made at the same moment, so rules that name “VIP” were left for that new tag.');
		expect((await segRules(seg)).rules[0].value).toBe('VIP');
		expect((await segRules(seg)).rules[0].invalid).toBeUndefined();
	});

	it('a case-only rename reports nothing left behind', async () => {
		const vip = await group('Vip', 'tag');
		const auto = await entryAuto({ match: 'all', rules: [{ field: 'tag', op: 'has', value: 'Vip' }] });
		const r = await renameGroup(db, vip, 'VIP', 'tag');
		expect(r.ok && clean(r.leftover)).toBe(true);
		const e = await entryRules(auto);
		expect(e.rules[0].value).toBe('VIP');
		expect(e.rules[0].invalid).toBeUndefined();
	});
});

describe('#851: a rule that still names the old one after the extra pass is reported', () => {
	it('rename: saved again during the catch-up, it is named, marked as a deleted tag and shows under Needs attention', async () => {
		const vip = await group('VIP', 'tag');
		const set: SegmentRules = { match: 'all', rules: [{ field: 'tag', op: 'not', value: 'VIP' }] };
		let late = 0;
		const wrapped = hooked({
			before: {
				0: async () => {
					await segment(set, 'Early');
				},
				// Just before the catch-up's own write: a rule that pass did not plan either.
				1: async () => {
					late = await segment(set, 'Late');
				}
			}
		});
		const r = await renameGroup(wrapped, vip, 'Gold', 'tag');
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.leftover).toEqual({ ...noLeftover('renamed', 'tag'), marked: ['segment «Late»'] });
		const msg = leftoverMessage(r.leftover);
		expect(msg).toContain('segment «Late»');
		expect(msg).toContain('Needs attention');

		const s = await segRules(late);
		expect(s.rules[0].value).toBe('VIP');
		expect(s.rules[0].invalid).toBe(DELETED_TAG);
		expect(await matching(s)).toEqual([]); // a marked rule matches nobody, never everybody
		expect((await brokenAttention(db)).segments.map((x) => x.id)).toContain(late);
		// The rename itself was kept.
		expect((await one<{ name: string }>('SELECT name FROM lists WHERE id = ?', vip)).name).toBe('Gold');
	});

	it('merge: a list rule left on a merged list id is reported and shows under Needs attention', async () => {
		const keep = await group('Keep');
		const gone = await group('Gone');
		let late = 0;
		const wrapped = hooked({
			before: {
				// Gives the catch-up something to write (batch 1).
				0: async () => {
					await segment({ match: 'all', rules: [{ field: 'list', op: 'in', value: String(gone) }] }, 'Early list');
				},
				1: async () => {
					late = await segment({ match: 'all', rules: [{ field: 'list', op: 'in', value: String(gone) }] }, 'Late list');
				}
			}
		});
		const r = await mergeGroups(wrapped, { intoId: keep }, [gone], 'list');
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.leftover).toEqual({ ...noLeftover('merged', 'list'), marked: ['segment «Late list»'] });
		expect((await segRules(late)).rules[0].invalid).toBe(DELETED_LIST);
		expect((await brokenAttention(db)).segments.map((x) => x.id)).toContain(late);
		expect(await db.prepare('SELECT 1 FROM lists WHERE id = ?').bind(gone).first()).toBeNull();
	});
});

const formSpec = (tag: string) => JSON.stringify({ fields: [], pages: [], outcomes: [{ id: 'o', when: null, actions: [{ type: 'add_tag', tag }] }], settings: {} });
const campaign = (subject: string) =>
	idOf("INSERT INTO campaigns (subject, body_md, body_html, from_email, status) VALUES (?, 'x', 'x', 'alan@ourco.example', 'draft') RETURNING id", subject);
const gateStep = (auto: number, kind: string, name: string | null, ref: number | null) =>
	idOf(
		"INSERT INTO automation_steps (automation_id, position, delay_before_seconds, subject, body_md, from_email, type, gate_kind, gate_name, gate_ref_id) VALUES (?, 1, 0, '', '', '', 'branch', ?, ?, ?) RETURNING id",
		auto,
		kind,
		name,
		ref
	);
const draftAuto = (name: string) => idOf("INSERT INTO automations (name, status) VALUES (?, 'draft') RETURNING id", name);

describe('#851 review: a rule set naming two merged groups is never rewritten by the catch-up', () => {
	const cases: [string, SegmentRules][] = [
		['any of: has VIP / does not have Silver', { match: 'any', rules: [{ field: 'tag', op: 'has', value: 'VIP' }, { field: 'tag', op: 'not', value: 'Silver' }] }],
		['all of: has VIP and does not have Gold', { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'VIP' }, { field: 'tag', op: 'not', value: 'Gold' }] }]
	];
	for (const [label, set] of cases) {
		it(`merge VIP and Silver into Gold: "${label}" saved in the window is kept, marked and reported`, async () => {
			const [a, b] = [await contact('a@both-851.example'), await contact('b@both-851.example')];
			const vip = await group('VIP', 'tag');
			const silver = await group('Silver', 'tag');
			const gold = await group('Gold', 'tag');
			await join(vip, a);
			let seg = 0;
			const wrapped = hooked({ before: { 0: async () => (seg = await segment(set, 'Both')) } });
			const r = await mergeGroups(wrapped, { intoId: gold }, [vip, silver], 'tag');
			expect(r.ok).toBe(true);
			if (!r.ok) return;
			expect(r.leftover).toEqual({ ...noLeftover('merged', 'tag'), changed: ['segment «Both»'] });

			const s = await segRules(seg);
			// Not rewritten: it would read "has Gold or does not have Gold" (everybody).
			expect(s.rules.map((x) => x.value)).toEqual(set.rules.map((x) => x.value));
			// Every rule in the set is marked (second review: the one naming the kept tag too).
			expect(s.rules.map((x) => x.invalid)).toEqual([DELETED_TAG, DELETED_TAG]);
			expect((await matching(s)).filter((id) => id === a || id === b)).toEqual([]);
			expect((await brokenAttention(db)).segments.map((x) => x.id)).toContain(seg);
		});
	}
});

describe('#851 review: leftovers are worded by what happened to them', () => {
	it('a form action and a webhook key saved during the catch-up are named as not marked', async () => {
		const vip = await group('VIP', 'tag');
		const wrapped = hooked({
			before: {
				0: async () => {
					await segment({ match: 'all', rules: [{ field: 'tag', op: 'has', value: 'VIP' }] }, 'Early');
				},
				1: async () => {
					await idOf("INSERT INTO forms (name, slug, status, spec) VALUES ('Late form', 'm851-late', 'draft', ?) RETURNING id", formSpec('VIP'));
					await db.prepare("INSERT INTO webhook_keys (label, token, default_tags) VALUES ('M851 key', 'tok851', 'VIP')").run();
				}
			}
		});
		const r = await renameGroup(wrapped, vip, 'Gold', 'tag');
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.leftover.marked).toEqual([]);
		expect(r.leftover.byHand.sort()).toEqual(['the form «Late form»', 'the webhook key «M851 key»']);
		const msg = leftoverMessage(r.leftover);
		expect(msg).toContain('still name the old tag. They are not marked and do not show under Needs attention.');
		expect(msg).not.toContain('marked as using');
		expect(msg).not.toContain('—');
	});

	it('the marked wording says which ones show under Needs attention', () => {
		const msg = leftoverMessage({ ...noLeftover('merged', 'tag'), marked: ['segment «A»'] });
		expect(msg).toBe(
			'segment «A» was saved at the same moment and still names the old tag. It is marked as using a deleted tag, so it matches nobody. A marked segment, or an automation rule that says "does not have" or "is not in", shows under Needs attention on the Dashboard. Open it and pick the right tag again.'
		);
		expect(leftoverMessage(noLeftover('renamed', 'tag'))).toBe('');
	});

	it('a rename leaves an exit goal judged by the tag id unreported (it still works)', async () => {
		const vip = await group('VIP', 'tag');
		const wrapped = hooked({
			before: {
				0: async () => {
					await segment({ match: 'all', rules: [{ field: 'tag', op: 'has', value: 'VIP' }] }, 'Early');
				},
				1: async () => {
					await db
						.prepare("INSERT INTO automations (name, status, exit_rules) VALUES ('Goal', 'draft', ?)")
						.bind(JSON.stringify([{ kind: 'tag', tag: 'VIP', tag_id: vip }]))
						.run();
				}
			}
		});
		const r = await renameGroup(wrapped, vip, 'Gold', 'tag');
		expect(r.ok && clean(r.leftover)).toBe(true);
	});
});

describe('#851 review: a failure after the write never undoes or hides the rename', () => {
	it('the catch-up write fails for another reason: logged, and what is left is marked and reported', async () => {
		const err = vi.spyOn(console, 'error').mockImplementation(() => {});
		const vip = await group('VIP', 'tag');
		let seg = 0;
		const wrapped = hooked({
			before: { 0: async () => (seg = await segment({ match: 'all', rules: [{ field: 'tag', op: 'not', value: 'VIP' }] }, 'Window')) },
			fail: { 1: 'disk full' }
		});
		const r = await renameGroup(wrapped, vip, 'Gold', 'tag');
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.leftover).toEqual({ ...noLeftover('renamed', 'tag'), marked: ['segment «Window»'] });
		expect((await segRules(seg)).rules[0].invalid).toBe(DELETED_TAG);
		expect(err.mock.calls.some((c) => String(c[0]).includes('catch-up write failed'))).toBe(true);
	});

	it('the marking fails: the item is reported as not marked, and the error is logged', async () => {
		const err = vi.spyOn(console, 'error').mockImplementation(() => {});
		const vip = await group('VIP', 'tag');
		let late = 0;
		const set: SegmentRules = { match: 'all', rules: [{ field: 'tag', op: 'not', value: 'VIP' }] };
		const wrapped = hooked({
			before: {
				0: async () => segment(set, 'Early'),
				1: async () => (late = await segment(set, 'Late'))
			},
			fail: { 2: 'disk full' }
		});
		const r = await renameGroup(wrapped, vip, 'Gold', 'tag');
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.leftover).toEqual({ ...noLeftover('renamed', 'tag'), notMarked: ['segment «Late»'] });
		expect(leftoverMessage(r.leftover)).toContain('Marking it did not work, so it is not marked and does not show under Needs attention.');
		expect((await segRules(late)).rules[0].invalid).toBeUndefined();
		expect(err.mock.calls.some((c) => String(c[0]).includes('marking failed'))).toBe(true);
	});

	it('the marking fails on its own guard twice (saved again before each try): not marked, not logged as an error', async () => {
		const err = vi.spyOn(console, 'error').mockImplementation(() => {});
		const vip = await group('VIP', 'tag');
		let late = 0;
		const set: SegmentRules = { match: 'all', rules: [{ field: 'tag', op: 'not', value: 'VIP' }] };
		const wrapped = hooked({
			before: {
				0: async () => segment(set, 'Early'),
				1: async () => (late = await segment(set, 'Late')),
				2: async () =>
					db
						.prepare('UPDATE lists SET rules = ? WHERE id = ?')
						.bind(JSON.stringify({ match: 'all', rules: [{ field: 'tag', op: 'not', value: 'VIP' }, { field: 'subscribed', op: 'yes' }] }), late)
						.run(),
				// The one retry is refused the same way.
				3: async () =>
					db
						.prepare('UPDATE lists SET rules = ? WHERE id = ?')
						.bind(JSON.stringify({ match: 'all', rules: [{ field: 'tag', op: 'not', value: 'VIP' }, { field: 'subscribed', op: 'no' }] }), late)
						.run()
			}
		});
		const r = await renameGroup(wrapped, vip, 'Gold', 'tag');
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.leftover.notMarked).toEqual(['segment «Late»']);
		expect(r.leftover.marked).toEqual([]);
		expect((await segRules(late)).rules[0].invalid).toBeUndefined();
		expect(err).not.toHaveBeenCalled();
	});

	for (const op of ['rename', 'merge'] as const) {
		it(`${op}: a read that throws after the write still returns ok and says the check did not finish`, async () => {
			const err = vi.spyOn(console, 'error').mockImplementation(() => {});
			const vip = await group('VIP', 'tag');
			const gold = op === 'merge' ? await group('Gold', 'tag') : 0;
			let committed = false;
			const flaky = {
				prepare: (sql: string) => {
					if (committed && sql.startsWith('SELECT id, name, spec FROM reports')) throw new Error('read failed');
					return db.prepare(sql);
				},
				batch: async (stmts: D1PreparedStatement[]) => {
					const res = await db.batch(stmts);
					committed = true;
					return res;
				}
			} as unknown as D1Database;
			const r = op === 'rename' ? await renameGroup(flaky, vip, 'Gold', 'tag') : await mergeGroups(flaky, { intoId: gold }, [vip], 'tag');
			expect(r.ok).toBe(true);
			if (!r.ok) return;
			expect(r.leftover.unfinished).toBe(true);
			expect(leftoverMessage(r.leftover)).toBe(
				`${op === 'rename' ? 'Renamed' : 'Merged'}, but the check for rules saved at the same moment did not finish. A rule saved while this ran may still name the old tag.`
			);
			expect(err).toHaveBeenCalled();
			if (op === 'rename') expect((await one<{ name: string }>('SELECT name FROM lists WHERE id = ?', vip)).name).toBe('Gold');
			else expect(await db.prepare('SELECT 1 FROM lists WHERE id = ?').bind(vip).first()).toBeNull();
		});
	}
});

describe('#851 review: a list rename and the stores a merge repoints by id', () => {
	it('a new list that took the old name meanwhile keeps its webhook key', async () => {
		const old = await group('Newsletter');
		// Batch 0 is the target-name check's read; 1 the rename.
		const wrapped = hooked({
			after: {
				1: async () => {
					await group('Newsletter');
					await db.prepare("INSERT INTO webhook_keys (label, token, default_list) VALUES ('M851 list key', 'tok851b', 'Newsletter')").run();
				}
			}
		});
		const r = await renameGroup(wrapped, old, 'Weekly', 'list');
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.leftover).toEqual({ ...noLeftover('renamed', 'list'), held: ['Newsletter'] });
		expect((await one<{ default_list: string }>("SELECT default_list FROM webhook_keys WHERE label = 'M851 list key'")).default_list).toBe('Newsletter');
	});

	it('a campaign topic set to a merged list meanwhile is repointed', async () => {
		const keep = await group('Keep');
		const gone = await group('Gone');
		const c = await campaign('Topic window');
		const wrapped = hooked({ after: { 0: async () => db.prepare('UPDATE campaigns SET topic_list_id = ? WHERE id = ?').bind(gone, c).run() } });
		const r = await mergeGroups(wrapped, { intoId: keep }, [gone], 'list');
		expect(r.ok && clean(r.leftover)).toBe(true);
		expect((await one<{ topic_list_id: number }>('SELECT topic_list_id FROM campaigns WHERE id = ?', c)).topic_list_id).toBe(keep);
	});

	it('when that repoint fails, the campaign is reported, never a clean merge', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const keep = await group('Keep');
		const gone = await group('Gone');
		const c = await campaign('Topic window');
		const wrapped = hooked({ after: { 0: async () => db.prepare('UPDATE campaigns SET topic_list_id = ? WHERE id = ?').bind(gone, c).run() }, fail: { 1: 'disk full' } });
		const r = await mergeGroups(wrapped, { intoId: keep }, [gone], 'list');
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.leftover).toEqual({ ...noLeftover('merged', 'list'), byHand: ['the campaign “Topic window”'] });
	});

	it('a legacy list-member Condition added meanwhile is repointed', async () => {
		const keep = await group('Keep');
		const gone = await group('Gone');
		let step = 0;
		const wrapped = hooked({ after: { 0: async () => (step = await gateStep(await draftAuto('List gate'), 'list-member', null, gone)) } });
		const r = await mergeGroups(wrapped, { intoId: keep }, [gone], 'list');
		expect(r.ok && clean(r.leftover)).toBe(true);
		expect((await one<{ gate_ref_id: number }>('SELECT gate_ref_id FROM automation_steps WHERE id = ?', step)).gate_ref_id).toBe(keep);
	});

	it('a legacy "has no tag" Condition added meanwhile follows a tag merge', async () => {
		const vip = await group('VIP', 'tag');
		const gold = await group('Gold', 'tag');
		let step = 0;
		const wrapped = hooked({ after: { 0: async () => (step = await gateStep(await draftAuto('No tag gate'), 'no-tag', 'VIP', null)) } });
		const r = await mergeGroups(wrapped, { intoId: gold }, [vip], 'tag');
		expect(r.ok && clean(r.leftover)).toBe(true);
		expect((await one<{ gate_name: string }>('SELECT gate_name FROM automation_steps WHERE id = ?', step)).gate_name).toBe('Gold');
	});
});

const condAuto = async (name: string, rules: SegmentRules) => {
	const auto = await draftAuto(name);
	const step = await idOf(
		"INSERT INTO automation_steps (automation_id, position, delay_before_seconds, subject, body_md, from_email, type, gate_rules) VALUES (?, 1, 0, '', '', '', 'branch', ?) RETURNING id",
		auto,
		JSON.stringify(rules)
	);
	return { auto, step };
};
const entryAutoNamed = (name: string, rules: SegmentRules) =>
	idOf("INSERT INTO automations (name, status, entry_rules) VALUES (?, 'draft', ?) RETURNING id", name, JSON.stringify(rules));

describe('#851 second review: a set naming a merged tag and the kept one matches nobody, in every store', () => {
	it('merge VIP into Gold: "any of: has VIP / does not have Gold" in a segment, a Condition step and contact conditions', async () => {
		const [a, b] = [await contact('a@survivor-851.example'), await contact('b@survivor-851.example')];
		const vip = await group('VIP', 'tag');
		const gold = await group('Gold', 'tag');
		await join(vip, a);
		const set: SegmentRules = { match: 'any', rules: [{ field: 'tag', op: 'has', value: 'VIP' }, { field: 'tag', op: 'not', value: 'Gold' }] };
		let seg = 0;
		let cond = { auto: 0, step: 0 };
		let entry = 0;
		const wrapped = hooked({
			before: {
				0: async () => {
					seg = await segment(set, 'Any both');
					cond = await condAuto('Cond both', set);
					entry = await entryAutoNamed('Entry both', set);
				}
			}
		});
		const r = await mergeGroups(wrapped, { intoId: gold }, [vip], 'tag');
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect([...r.leftover.changed].sort()).toEqual(['a Condition step of «Cond both»', 'segment «Any both»', 'the contact conditions of «Entry both»']);
		expect(r.leftover.marked).toEqual([]);
		expect(r.leftover.changedHidden).toEqual([]);

		const s = await segRules(seg);
		expect(s.rules.map((x) => [x.value, x.invalid])).toEqual([
			['VIP', DELETED_TAG],
			['Gold', DELETED_TAG]
		]);
		expect((await matching(s)).filter((id) => id === a || id === b)).toEqual([]);
		const gate = parseGateRules((await one<{ gate_rules: string }>('SELECT gate_rules FROM automation_steps WHERE id = ?', cond.step)).gate_rules)!;
		expect(gate.rules.every((x) => x.invalid === DELETED_TAG)).toBe(true);
		const e = await entryRules(entry);
		expect(e.rules.every((x) => x.invalid === DELETED_TAG)).toBe(true);
		expect(await contactsMatchingRules(db, e, [a, b])).toEqual([]);

		const attention = await brokenAttention(db);
		expect(attention.segments.map((x) => x.id)).toContain(seg);
		expect(attention.automations.map((x) => x.id).sort((x, y) => x - y)).toEqual([cond.auto, entry].sort((x, y) => x - y));
		const msg = leftoverMessage(r.leftover);
		expect(msg).toContain('named two of the merged tags in one set of conditions, so the merge changed what they mean.');
		expect(msg).not.toContain('—');
	});

	it('only the place naming two groups is held back: a same-named automation is still rewritten', async () => {
		const vip = await group('VIP', 'tag');
		const gold = await group('Gold', 'tag');
		let twinA = 0;
		let twinB = 0;
		const wrapped = hooked({
			before: {
				0: async () => {
					twinA = await entryAutoNamed('Twin', { match: 'any', rules: [{ field: 'tag', op: 'has', value: 'VIP' }, { field: 'tag', op: 'not', value: 'Gold' }] });
					twinB = await entryAutoNamed('Twin', { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'VIP' }] });
				}
			}
		});
		const r = await mergeGroups(wrapped, { intoId: gold }, [vip], 'tag');
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.leftover).toEqual({ ...noLeftover('merged', 'tag'), changed: ['the contact conditions of «Twin»'] });
		const bRules = await entryRules(twinB);
		expect(bRules.rules[0]).toEqual({ field: 'tag', op: 'has', value: 'Gold' });
		expect((await entryRules(twinA)).rules.every((x) => x.invalid === DELETED_TAG)).toBe(true);
	});

	it('a name a new tag took meanwhile is left out of the check too', async () => {
		const vip = await group('VIP', 'tag');
		const gold = await group('Gold', 'tag');
		let seg = 0;
		const set: SegmentRules = { match: 'any', rules: [{ field: 'tag', op: 'has', value: 'VIP' }, { field: 'tag', op: 'not', value: 'Gold' }] };
		const wrapped = hooked({
			after: {
				0: async () => {
					await group('VIP', 'tag');
					seg = await segment(set, 'New VIP');
				}
			}
		});
		const r = await mergeGroups(wrapped, { intoId: gold }, [vip], 'tag');
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.leftover).toEqual({ ...noLeftover('merged', 'tag'), held: ['VIP'] });
		expect(await segRules(seg)).toEqual(set);
	});
});

describe('#851 second review: a legacy gate edited while it is marked', () => {
	it('delete: a "has no tag" step turned into a rule set at that moment is still marked (rebuilt, never skipped)', async () => {
		const vip = await group('VIP', 'tag');
		const auto = await draftAuto('Legacy race');
		const step = await gateStep(auto, 'no-tag', 'VIP', null);
		let n = 0;
		const racing = {
			prepare: (sql: string) => db.prepare(sql),
			batch: async (stmts: D1PreparedStatement[]) => {
				if (n++ === 0)
					await db
						.prepare('UPDATE automation_steps SET gate_rules = ?, gate_kind = NULL, gate_name = NULL WHERE id = ?')
						.bind(JSON.stringify({ match: 'all', rules: [{ field: 'tag', op: 'not', value: 'VIP' }] }), step)
						.run();
				return db.batch(stmts);
			}
		} as unknown as D1Database;
		const r = await deleteGroups(racing, [vip], 'tag');
		expect(r.failed).toBeUndefined();
		expect(r.deleted).toBe(1);
		const set = parseGateRules((await one<{ gate_rules: string }>('SELECT gate_rules FROM automation_steps WHERE id = ?', step)).gate_rules)!;
		expect(set.rules[0]).toMatchObject({ field: 'tag', op: 'not', value: 'VIP', invalid: DELETED_TAG });
	});

	it('catch-up: a legacy gate whose mark wrote nothing, on both tries, is reported as not marked', async () => {
		const err = vi.spyOn(console, 'error').mockImplementation(() => {});
		const vip = await group('VIP', 'tag');
		let step = 0;
		const wrapped = hooked({
			before: {
				0: async () => segment({ match: 'all', rules: [{ field: 'tag', op: 'has', value: 'VIP' }] }, 'Early'),
				2: async () =>
					db
						.prepare('UPDATE automation_steps SET gate_rules = ?, gate_kind = NULL, gate_name = NULL WHERE id = ?')
						.bind(JSON.stringify({ match: 'all', rules: [{ field: 'tag', op: 'not', value: 'VIP' }] }), step)
						.run(),
				// Edited again before the one retry.
				3: async () =>
					db
						.prepare('UPDATE automation_steps SET gate_rules = ? WHERE id = ?')
						.bind(JSON.stringify({ match: 'any', rules: [{ field: 'tag', op: 'not', value: 'VIP' }] }), step)
						.run()
			},
			after: { 1: async () => (step = await gateStep(await draftAuto('Late gate'), 'no-tag', 'VIP', null)) }
		});
		const r = await renameGroup(wrapped, vip, 'Gold', 'tag');
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.leftover).toEqual({ ...noLeftover('renamed', 'tag'), notMarked: ['a Condition step of «Late gate»'] });
		expect(err).not.toHaveBeenCalled();
	});
});

describe('#851 second review: a case-only rename', () => {
	it('a rule saved during the catch-up whose reader ignores capital letters still works and is not reported', async () => {
		const vip = await group('Vip', 'tag');
		let auto = 0;
		const wrapped = hooked({
			before: { 0: async () => segment({ match: 'all', rules: [{ field: 'tag', op: 'has', value: 'Vip' }] }, 'Early') },
			after: { 1: async () => (auto = await entryAuto({ match: 'all', rules: [{ field: 'tag', op: 'has', value: 'Vip' }] })) }
		});
		const r = await renameGroup(wrapped, vip, 'VIP', 'tag');
		expect(r.ok && clean(r.leftover)).toBe(true);
		const e = await entryRules(auto);
		expect(e.rules[0]).toEqual({ field: 'tag', op: 'has', value: 'Vip' });
	});
});

describe('#851 confirmation pass', () => {
	it('catch-up marks: a legacy gate turned into a rule set before the marks batch is rebuilt once, and the window segment is still marked', async () => {
		const err = vi.spyOn(console, 'error').mockImplementation(() => {});
		const vip = await group('VIP', 'tag');
		let late = 0;
		let step = 0;
		const notVip = { match: 'all', rules: [{ field: 'tag', op: 'not', value: 'VIP' }] };
		const wrapped = hooked({
			before: {
				0: async () => segment({ match: 'all', rules: [{ field: 'tag', op: 'has', value: 'VIP' }] }, 'Early'),
				2: async () =>
					db.prepare('UPDATE automation_steps SET gate_rules = ?, gate_kind = NULL, gate_name = NULL WHERE id = ?').bind(JSON.stringify(notVip), step).run()
			},
			after: {
				1: async () => {
					late = await segment(notVip as SegmentRules, 'Late');
					step = await gateStep(await draftAuto('Late gate'), 'no-tag', 'VIP', null);
				}
			}
		});
		const r = await renameGroup(wrapped, vip, 'Gold', 'tag');
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect([...r.leftover.marked].sort()).toEqual(['a Condition step of «Late gate»', 'segment «Late»']);
		expect(r.leftover.notMarked).toEqual([]);
		expect((await segRules(late)).rules[0].invalid).toBe(DELETED_TAG);
		expect(await matching(await segRules(late))).toEqual([]);
		const gate = parseGateRules((await one<{ gate_rules: string }>('SELECT gate_rules FROM automation_steps WHERE id = ?', step)).gate_rules)!;
		expect(gate.rules[0]).toMatchObject({ op: 'not', value: 'VIP', invalid: DELETED_TAG });
		expect(err).not.toHaveBeenCalled();
	});

	it('/lists/[id]: a rule heal that fails does not stop the page', async () => {
		const err = vi.spyOn(console, 'error').mockImplementation(() => {});
		const seg = await segment({ match: 'all', rules: [{ field: 'list', op: 'in', value: '987654' }] }, 'Dangling');
		// The heal's mark writes `lists.rules`; any batch carrying one fails.
		const marking = new WeakSet<object>();
		const flaky = {
			prepare: (sql: string) => {
				const st = db.prepare(sql);
				if (!sql.startsWith('UPDATE lists SET rules')) return st;
				return {
					bind: (...args: unknown[]) => {
						const b = st.bind(...args);
						marking.add(b);
						return b;
					}
				};
			},
			batch: async (stmts: D1PreparedStatement[]) => {
				if (stmts.some((x) => marking.has(x))) throw new Error('heal failed');
				return db.batch(stmts);
			}
		} as unknown as D1Database;
		const event = { platform: { env: { ...(env as object), DB: flaky } }, params: { id: String(seg) }, url: new URL(`https://app.test/lists/${seg}`) } as any;
		const page = (await listLoad(event)) as any;
		expect(page).toBeTruthy();
		expect(err.mock.calls.some((c) => String(c[0]).includes('segment rule heal failed'))).toBe(true);
		// Not marked yet: the next load tries again.
		expect((await segRules(seg)).rules[0].invalid).toBeUndefined();
	});

	it('evaluateRules: a marked form answer rule counts as false, like the other marked rules', async () => {
		const c = await contact('a@form-851.example');
		const form = await idOf("INSERT INTO forms (name, slug, status, spec) VALUES ('Quote', 'm851-quote', 'draft', ?) RETURNING id", formSpec('x'));
		await db.prepare("INSERT INTO form_submissions (form_id, contact_id, status, answers) VALUES (?, ?, 'added', ?)").bind(form, c, JSON.stringify({ budget: 'big' })).run();
		const answer = { field: 'form_answer', op: 'eq', value: 'big', value2: `${form}:budget` };
		expect((await evaluateRules(db, c, { match: 'all', rules: [answer] })).pass).toBe(true);
		const marked = await evaluateRules(db, c, {
			match: 'any',
			rules: [
				{ field: 'list', op: 'in', value: '987654', invalid: DELETED_LIST },
				{ ...answer, invalid: DELETED_TAG }
			]
		});
		expect(marked).toEqual({ pass: false, results: [false, false] });
	});
});
