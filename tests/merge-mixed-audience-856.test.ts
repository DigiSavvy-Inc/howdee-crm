// #856: a campaign saved after the merge's early check (and before its batch) that includes one of
// the merged groups and excludes another stops the merge inside its own batch: refused with the
// early check's message, nothing repointed, both groups still there. Real D1 rows. Nothing here
// sends, schedules or enrolls.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { mergeGroups, mixedAudienceCampaigns, mixedAudienceGuard, positiveIdOf } from '../src/lib/server/groups-bulk';
import { saveArchiveSettings } from '../src/lib/server/newsletter-archive';

const db = (env as any).DB as D1Database;
// One clock read for the whole file; Date is pinned to it.
const NOW = new Date();

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	// Children before parents.
	await db.batch([
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM campaign_audiences'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('DELETE FROM topic_optouts'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts')
	]);
});

afterEach(() => {
	vi.useRealTimers();
});

async function one<R>(sql: string, ...binds: unknown[]): Promise<R> {
	return (await db.prepare(sql).bind(...binds).first<R>())!;
}
const idOf = async (sql: string, ...binds: unknown[]) => (await one<{ id: number }>(sql, ...binds)).id;
const contact = (email: string) => idOf('INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id', email);
const group = (name: string, kind = 'list') => idOf('INSERT INTO lists (name, kind) VALUES (?, ?) RETURNING id', name, kind);
const join = (listId: number, c: number) => db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(listId, c).run();

type Side = { include: number; exclude: number };

const STATUSES = ['draft', 'scheduled', 'sending', 'sent', 'failed', 'canceled'];

/** A campaign with one include and one exclude, saved the way Compose saves it. */
async function saveCampaign(subject: string, status: string, side: Side): Promise<number> {
	const id = await idOf(
		"INSERT INTO campaigns (subject, body_md, body_html, from_email, status, list_id) VALUES (?, 'x', 'x', 'alan@ourco.example', ?, ?) RETURNING id",
		subject,
		status,
		side.include
	);
	await db.batch([
		db.prepare("INSERT INTO campaign_audiences (campaign_id, list_id, mode, position) VALUES (?, ?, 'include', 0)").bind(id, side.include),
		db.prepare("INSERT INTO campaign_audiences (campaign_id, list_id, mode, position) VALUES (?, ?, 'exclude', 1)").bind(id, side.exclude)
	]);
	return id;
}

/** `db`, but just before the merge's first batch someone saves a campaign (`save` runs once). */
function savingDuring(save: () => Promise<unknown>): D1Database {
	let done = false;
	return {
		prepare: (sql: string) => db.prepare(sql),
		batch: async (stmts: D1PreparedStatement[]) => {
			if (!done) {
				done = true;
				await save();
			}
			return db.batch(stmts);
		}
	} as unknown as D1Database;
}

const audiences = async (campaign: number) =>
	(
		await db
			.prepare('SELECT list_id, mode FROM campaign_audiences WHERE campaign_id = ? ORDER BY position')
			.bind(campaign)
			.all<{ list_id: number; mode: string }>()
	).results;
const exists = async (id: number) => (await db.prepare('SELECT 1 FROM lists WHERE id = ?').bind(id).first()) !== null;
const memberLists = async (c: number) =>
	(await db.prepare('SELECT list_id FROM list_members WHERE contact_id = ? ORDER BY list_id').bind(c).all<{ list_id: number }>()).results.map((r) => r.list_id);

const refusal = (subject: string, kind: string) =>
	`These can't be merged: “${subject}” sends to one of them and excludes another (directly or through a segment's rules), and the merged ${kind} can't be both. Change that campaign's audience first.`;

describe('#856: a campaign saved while a merge runs', () => {
	// [label, which side gets which group]: A and B are merged into a separate survivor S, or one of
	// them is kept.
	const cases: { label: string; into: 'S' | 'A' | 'B'; from: ('A' | 'B')[]; side: (g: Record<'A' | 'B' | 'S', number>) => Side }[] = [
		{ label: 'include A, exclude B, into S', into: 'S', from: ['A', 'B'], side: (g) => ({ include: g.A, exclude: g.B }) },
		{ label: 'include B, exclude A, into S', into: 'S', from: ['A', 'B'], side: (g) => ({ include: g.B, exclude: g.A }) },
		{ label: 'survivor excluded: include A, exclude S', into: 'S', from: ['A'], side: (g) => ({ include: g.A, exclude: g.S }) },
		{ label: 'survivor included: include S, exclude A', into: 'S', from: ['A'], side: (g) => ({ include: g.S, exclude: g.A }) },
		{ label: 'kept B excluded: include A, exclude B, into B', into: 'B', from: ['A'], side: (g) => ({ include: g.A, exclude: g.B }) },
		{ label: 'kept A included: include A, exclude B, into A', into: 'A', from: ['B'], side: (g) => ({ include: g.A, exclude: g.B }) }
	];

	// Every status blocks: a canceled campaign can be reopened, a sent or failed one duplicated with its audience.
	for (const status of STATUSES) {
		for (const c of cases) {
			it(`${status}, ${c.label}: refused, nothing repointed, both groups kept`, async () => {
				const g = { A: await group('A'), B: await group('B'), S: await group('S') };
				const person = await contact('pat@merge.example');
				await join(g.A, person);
				let campaign = 0;
				const side = c.side(g);
				const r = await mergeGroups(
					savingDuring(async () => (campaign = await saveCampaign('Mid merge', status, side))),
					{ intoId: g[c.into] },
					c.from.map((k) => g[k]),
					'list'
				);
				expect(r).toEqual({ ok: false, error: refusal('Mid merge', 'list') });
				expect(await audiences(campaign)).toEqual([
					{ list_id: side.include, mode: 'include' },
					{ list_id: side.exclude, mode: 'exclude' }
				]);
				expect((await one<{ list_id: number }>('SELECT list_id FROM campaigns WHERE id = ?', campaign)).list_id).toBe(side.include);
				for (const k of ['A', 'B', 'S'] as const) expect(await exists(g[k])).toBe(true);
				expect(await memberLists(person)).toEqual([g.A]);
			});
		}
	}

	it('through a segment it excludes ("is not in B"): refused', async () => {
		const a = await group('A');
		const b = await group('B');
		const notInB = await idOf(
			"INSERT INTO lists (name, kind, rules) VALUES ('Not B', 'segment', ?) RETURNING id",
			JSON.stringify({ match: 'all', rules: [{ field: 'list', op: 'not', value: String(b) }] })
		);
		let campaign = 0;
		const r = await mergeGroups(
			savingDuring(async () => (campaign = await saveCampaign('Through rules', 'scheduled', { include: a, exclude: notInB }))),
			{ intoId: b },
			[a],
			'list'
		);
		expect(r).toEqual({ ok: false, error: refusal('Through rules', 'list') });
		expect(await exists(a)).toBe(true);
		expect(await audiences(campaign)).toEqual([
			{ list_id: a, mode: 'include' },
			{ list_id: notInB, mode: 'exclude' }
		]);
	});

	it('tags merged into a new name: refused and no new tag is left behind', async () => {
		const vip = await group('VIP', 'tag');
		const gold = await group('Gold', 'tag');
		let campaign = 0;
		const r = await mergeGroups(
			savingDuring(async () => (campaign = await saveCampaign('Tag mix', 'scheduled', { include: gold, exclude: vip }))),
			{ newName: 'Fresh' },
			[vip, gold],
			'tag'
		);
		expect(r).toEqual({ ok: false, error: refusal('Tag mix', 'tag') });
		expect(await db.prepare("SELECT 1 FROM lists WHERE name = 'Fresh'").first()).toBeNull();
		expect(await exists(vip)).toBe(true);
		expect(await exists(gold)).toBe(true);
		expect((await audiences(campaign)).map((x) => x.list_id)).toEqual([gold, vip]);
	});

	it('a campaign saved meanwhile with only one of the groups does not stop the merge', async () => {
		const a = await group('A');
		const b = await group('B');
		const other = await group('Other');
		let campaign = 0;
		const r = await mergeGroups(
			savingDuring(async () => (campaign = await saveCampaign('Fine', 'scheduled', { include: a, exclude: other }))),
			{ intoId: b },
			[a],
			'list'
		);
		expect(r.ok).toBe(true);
		expect(await exists(a)).toBe(false);
		expect(await audiences(campaign)).toEqual([
			{ list_id: b, mode: 'include' },
			{ list_id: other, mode: 'exclude' }
		]);
	});
});

/** A rule-based segment; `rules` is stored exactly as given (malformed on purpose in some tests). */
const segment = (name: string, rules: string, id?: number) =>
	id === undefined
		? idOf("INSERT INTO lists (name, kind, rules) VALUES (?, 'segment', ?) RETURNING id", name, rules)
		: idOf("INSERT INTO lists (id, name, kind, rules) VALUES (?, ?, 'segment', ?) RETURNING id", id, name, rules);
const ruleSet = (...rules: unknown[]) => JSON.stringify({ match: 'all', rules });

/** `db`, but `before` runs ahead of the first batch, and `after` when a batch first fails (before its error goes on). */
function aroundBatches(before: () => Promise<unknown>, after: () => Promise<unknown>): D1Database {
	let started = false;
	let failed = false;
	return {
		prepare: (sql: string) => db.prepare(sql),
		batch: async (stmts: D1PreparedStatement[]) => {
			if (!started) {
				started = true;
				await before();
			}
			try {
				return await db.batch(stmts);
			} catch (e) {
				if (!failed) {
					failed = true;
					await after();
				}
				throw e;
			}
		}
	} as unknown as D1Database;
}

describe('#856 review: every status blocks in the early check too', () => {
	for (const status of STATUSES) {
		it(`${status}: a campaign saved before the merge, include A, exclude B: refused, nothing changed`, async () => {
			const a = await group('A');
			const b = await group('B');
			const campaign = await saveCampaign('Before', status, { include: a, exclude: b });
			const before = await one<{ status: string; list_id: number }>('SELECT status, list_id FROM campaigns WHERE id = ?', campaign);
			const r = await mergeGroups(db, { intoId: b }, [a], 'list');
			expect(r).toEqual({ ok: false, error: refusal('Before', 'list') });
			expect(await exists(a)).toBe(true);
			expect(await audiences(campaign)).toEqual([
				{ list_id: a, mode: 'include' },
				{ list_id: b, mode: 'exclude' }
			]);
			expect(await one('SELECT status, list_id FROM campaigns WHERE id = ?', campaign)).toEqual(before);
		});
	}
});

describe('#856 review: malformed saved segment rules never make the merge fail', () => {
	// Each is what a campaign excludes; none is a rule list either check can read, so the merge goes through.
	const shapes: { label: string; rules: (b: number) => string }[] = [
		{ label: 'rules holds a plain string in its list', rules: () => '{"rules":["x"]}' },
		{ label: 'rules is a plain string', rules: () => '{"rules":"x"}' },
		{ label: 'not JSON at all', rules: () => 'not json {' },
		{ label: 'rules is an object, not a list', rules: (b) => JSON.stringify({ rules: { one: { field: 'list', op: 'not', value: String(b) } } }) },
		{ label: 'the whole value is a list', rules: (b) => JSON.stringify([{ field: 'list', op: 'not', value: String(b) }]) },
		{ label: 'a null rule', rules: () => '{"rules":[null]}' },
		{ label: 'numbers, booleans and lists as rules', rules: () => '{"rules":[5, true, [1], "list"]}' }
	];
	for (const when of ['before the merge', 'while it runs'] as const) {
		for (const shape of shapes) {
			it(`${shape.label}, saved ${when}: merged`, async () => {
				const a = await group('A');
				const b = await group('B');
				const seg = await segment('Odd', shape.rules(b));
				let campaign = 0;
				const save = async () => (campaign = await saveCampaign('Odd rules', 'scheduled', { include: a, exclude: seg }));
				if (when === 'before the merge') await save();
				const r = await mergeGroups(when === 'before the merge' ? db : savingDuring(save), { intoId: b }, [a], 'list');
				expect(r.ok).toBe(true);
				expect(await exists(a)).toBe(false);
				expect(await audiences(campaign)).toEqual([
					{ list_id: b, mode: 'include' },
					{ list_id: seg, mode: 'exclude' }
				]);
			});
		}
	}
});

describe('#856 review: the guard reads list and topic ids as the early check does', () => {
	// Every value is stored as the `value` of an "is not in" rule. Groups have fixed ids so the
	// expected id is plain; none of the values reads as 3 (the included group).
	const values: unknown[] = [
		'12', ' 12 ', '\t12\n', ' 12', '﻿12', '12abc', '12.5', '12.0', '12.', '.12e2', '120e-1', '1e1', '1E1', '1e+1', '10e0',
		'+12', '-12', '012', '0x10', '0X10', '0x0010', '+0x10', '0x1g', '0o20', '0b101', '0b', '0x', '', '0', 'Infinity', '1_2', '1 2',
		'１２', '12]', '5e', 'e5', '1e400', 12, 12.5, 1e1, -12, 0, 1e300, true, false, null, [12], ['12'], [[12]], [' 12 '], [12, 13],
		[], [null], { a: 12 }, '16', 16, '5', 5
	];
	const targets = [5, 10, 12, 16];
	const A = 3;

	async function guardFires(ids: number[], tags: { name: string; key: string }[] = []): Promise<boolean> {
		try {
			await mixedAudienceGuard(db, ids, tags).first();
			return false;
		} catch (e) {
			if (!String(e).includes('merge-guard-856')) throw e;
			return true;
		}
	}

	it('the same values, the same answers (guard, early check, positiveIdOf)', async () => {
		await db.prepare("INSERT INTO lists (id, name, kind) VALUES (?, 'A', 'list')").bind(A).run();
		for (const t of targets) await db.prepare("INSERT INTO lists (id, name, kind) VALUES (?, ?, 'list')").bind(t, `T${t}`).run();
		const seg = await segment('Not in', ruleSet({ field: 'list', op: 'not' }), 40);
		await saveCampaign('Ids', 'draft', { include: A, exclude: seg });
		const disagree: string[] = [];
		const cases = [...values.map((v) => ({ label: JSON.stringify(v), rule: { field: 'list', op: 'not', value: v } as Record<string, unknown> })), { label: 'no value', rule: { field: 'list', op: 'not' } }];
		for (const c of cases) {
			await db.prepare('UPDATE lists SET rules = ? WHERE id = ?').bind(ruleSet(c.rule), seg).run();
			const js = positiveIdOf(c.rule.value);
			for (const t of targets) {
				const expected = js === t;
				const sql = await guardFires([A, t]);
				const early = (await mixedAudienceCampaigns(db, [A, t], [])).length > 0;
				if (sql !== expected || early !== expected) disagree.push(`${c.label} as ${t}: positiveIdOf ${js}, guard ${sql}, early check ${early}`);
			}
		}
		expect(disagree).toEqual([]);
		// The table means something: these are read as ids.
		expect([' 12 ', '0x10', '1e1', '0b101', [12], 12].map(positiveIdOf)).toEqual([12, 16, 10, 5, 12, 12]);
	});

	it('topic rules are read the same way', async () => {
		await db.prepare("INSERT INTO lists (id, name, kind) VALUES (?, 'A', 'list')").bind(A).run();
		await db.prepare("INSERT INTO lists (id, name, kind) VALUES (16, 'T16', 'list')").run();
		const seg = await segment('Topic', ruleSet({ field: 'topic', op: 'out', value: '0x10' }), 41);
		await saveCampaign('Topic ids', 'draft', { include: A, exclude: seg });
		expect(await guardFires([A, 16])).toBe(true);
		expect((await mixedAudienceCampaigns(db, [A, 16], [])).length).toBe(1);
	});

	it('tag rules: only a text value, trimmed, names a tag (both checks)', async () => {
		const vip = await group('VIP', 'tag');
		const five = await group('5', 'tag');
		const seg = await segment('Tag rule', ruleSet({ field: 'tag', op: 'is', value: 'x' }));
		await saveCampaign('Tags', 'draft', { include: vip, exclude: seg });
		const tags = [
			{ name: 'VIP', key: `i:${vip}` },
			{ name: '5', key: `i:${five}` }
		];
		const disagree: string[] = [];
		for (const value of [' 5 ', '5', ' 5\t', 5, true, ['5'], null, 'Five']) {
			await db.prepare('UPDATE lists SET rules = ? WHERE id = ?').bind(ruleSet({ field: 'tag', op: 'is', value }), seg).run();
			const expected = typeof value === 'string' && value.trim() === '5';
			const sql = await guardFires([vip, five], tags);
			const early = (await mixedAudienceCampaigns(db, [vip, five], tags)).length > 0;
			if (sql !== expected || early !== expected) disagree.push(`${JSON.stringify(value)}: expected ${expected}, guard ${sql}, early check ${early}`);
		}
		expect(disagree).toEqual([]);
	});
});

describe('#856 review: the guard fired but no campaign can be named', () => {
	it('changed back between the guard and the re-read: the plain refusal, nothing merged, no new group', async () => {
		const a = await group('A');
		const b = await group('B');
		let campaign = 0;
		const r = await mergeGroups(
			aroundBatches(
				async () => (campaign = await saveCampaign('Flip', 'scheduled', { include: a, exclude: b })),
				() => db.prepare("DELETE FROM campaign_audiences WHERE campaign_id = ? AND mode = 'exclude'").bind(campaign).run()
			),
			{ newName: 'Brand new' },
			[a, b],
			'list'
		);
		expect(r).toEqual({ ok: false, error: 'A campaign saved at the same moment includes one of these groups and excludes another. Nothing was merged. Try again.' });
		expect(await db.prepare("SELECT 1 FROM lists WHERE name = 'Brand new'").first()).toBeNull();
		expect(await exists(a)).toBe(true);
		expect(await exists(b)).toBe(true);
		expect(await audiences(campaign)).toEqual([{ list_id: a, mode: 'include' }]);
	});

	it('any other batch failure is not taken for the guard: it still throws, and no new group is left', async () => {
		const a = await group('A');
		const b = await group('B');
		const failing = {
			prepare: (sql: string) => db.prepare(sql),
			batch: async () => {
				throw new Error('boom');
			}
		} as unknown as D1Database;
		await expect(mergeGroups(failing, { newName: 'Never' }, [a, b], 'list')).rejects.toThrow('boom');
		expect(await db.prepare("SELECT 1 FROM lists WHERE name = 'Never'").first()).toBeNull();
		expect(await exists(a)).toBe(true);
		expect(await exists(b)).toBe(true);
	});
});

describe('#856 review: more shapes saved while the merge runs', () => {
	it('tags: a segment tag rule ("has Gold") excluded, VIP included: refused', async () => {
		const vip = await group('VIP', 'tag');
		const gold = await group('Gold', 'tag');
		let campaign = 0;
		let seg = 0;
		const r = await mergeGroups(
			savingDuring(async () => {
				seg = await segment('Has Gold', ruleSet({ field: 'tag', op: 'is', value: 'Gold' }));
				campaign = await saveCampaign('Tag rule', 'scheduled', { include: vip, exclude: seg });
			}),
			{ intoId: gold },
			[vip],
			'tag'
		);
		expect(r).toEqual({ ok: false, error: refusal('Tag rule', 'tag') });
		expect(await exists(vip)).toBe(true);
		expect(await audiences(campaign)).toEqual([
			{ list_id: vip, mode: 'include' },
			{ list_id: seg, mode: 'exclude' }
		]);
	});

	it('three groups merged into a fourth: include C, exclude A: refused, every group kept', async () => {
		const g = { A: await group('A'), B: await group('B'), C: await group('C'), S: await group('S') };
		const person = await contact('lee@merge.example');
		await join(g.B, person);
		let campaign = 0;
		const r = await mergeGroups(
			savingDuring(async () => (campaign = await saveCampaign('Three', 'sent', { include: g.C, exclude: g.A }))),
			{ intoId: g.S },
			[g.A, g.B, g.C],
			'list'
		);
		expect(r).toEqual({ ok: false, error: refusal('Three', 'list') });
		for (const k of ['A', 'B', 'C', 'S'] as const) expect(await exists(g[k])).toBe(true);
		expect(await memberLists(person)).toEqual([g.B]);
		expect(await audiences(campaign)).toEqual([
			{ list_id: g.C, mode: 'include' },
			{ list_id: g.A, mode: 'exclude' }
		]);
	});

	it('three groups into a new name, include B, exclude C: refused, no new group', async () => {
		const a = await group('A');
		const b = await group('B');
		const c = await group('C');
		const r = await mergeGroups(
			savingDuring(() => saveCampaign('Three new', 'draft', { include: b, exclude: c })),
			{ newName: 'All three' },
			[a, b, c],
			'list'
		);
		expect(r).toEqual({ ok: false, error: refusal('Three new', 'list') });
		expect(await db.prepare("SELECT 1 FROM lists WHERE name = 'All three'").first()).toBeNull();
		for (const id of [a, b, c]) expect(await exists(id)).toBe(true);
	});

	it('a segment whose rules change mid-merge (the campaign unchanged): refused', async () => {
		const a = await group('A');
		const b = await group('B');
		const other = await group('Other');
		const seg = await segment('Not other', ruleSet({ field: 'list', op: 'not', value: String(other) }));
		const campaign = await saveCampaign('Steady', 'scheduled', { include: a, exclude: seg });
		const newRules = ruleSet({ field: 'list', op: 'not', value: String(b) });
		const r = await mergeGroups(
			savingDuring(() => db.prepare('UPDATE lists SET rules = ? WHERE id = ?').bind(newRules, seg).run()),
			{ intoId: b },
			[a],
			'list'
		);
		expect(r).toEqual({ ok: false, error: refusal('Steady', 'list') });
		expect(await exists(a)).toBe(true);
		expect((await one<{ rules: string }>('SELECT rules FROM lists WHERE id = ?', seg)).rules).toBe(newRules);
		expect(await audiences(campaign)).toEqual([
			{ list_id: a, mode: 'include' },
			{ list_id: seg, mode: 'exclude' }
		]);
	});
});

describe('#856 with #852: the guard and the Auto-publish setting in one batch', () => {
	const autoRaw = async () => (await db.prepare("SELECT value FROM app_state WHERE key = 'archive_auto_groups'").first<{ value: string }>())?.value ?? null;

	it('listed groups merged into a new name: carried to the new id; a guard refusal leaves the setting and no new group', async () => {
		await db.prepare("DELETE FROM app_state WHERE key LIKE 'archive_%'").run();
		const a = await group('A');
		const other = await group('Other');
		const b = await group('B');
		const person = await contact('pat@merge.example');
		await join(a, person);
		await join(b, person);
		await join(b, await contact('kim@merge.example'));
		const settings = { enabled: true, title: 'Newsletter', intro: '', subscribeUrl: '', templateId: null, indexable: true };
		expect(await saveArchiveSettings(db, { ...settings, autoGroups: [a, other, b] })).toBeNull();
		const before = await autoRaw();

		// Refused: a campaign saved meanwhile includes A and excludes B. Nothing written, the setting included.
		let campaign = 0;
		const refused = await mergeGroups(
			savingDuring(async () => (campaign = await saveCampaign('Mid merge', 'draft', { include: a, exclude: b }))),
			{ newName: 'Gamma' },
			[a, b],
			'list'
		);
		expect(refused).toEqual({ ok: false, error: refusal('Mid merge', 'list') });
		expect(await autoRaw()).toBe(before);
		expect(JSON.parse(before!)).toEqual([a, other, b]);
		expect(await db.prepare("SELECT 1 FROM lists WHERE name = 'Gamma'").first()).toBeNull();
		for (const id of [a, b, other]) expect(await exists(id)).toBe(true);

		// Without the mixed campaign the same merge goes through, the guard still first in the batch.
		await db.batch([db.prepare('DELETE FROM campaign_audiences WHERE campaign_id = ?').bind(campaign), db.prepare('DELETE FROM campaigns WHERE id = ?').bind(campaign)]);
		const sendsToA = await saveCampaign('Only A', 'draft', { include: a, exclude: other });
		const r = await mergeGroups(db, { newName: 'Gamma' }, [a, b], 'list');
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.into.created).toBe(true);
		// Each result index read right with the guard at [0] and the #852 statements at the end.
		expect(r.membersAdded).toBe(2);
		expect(r.duplicates).toBe(1);
		expect(r.campaigns).toBe(1);
		expect(r.branches).toBe(0);
		expect(r.autoPublish).toEqual({ removed: [{ id: a, name: 'A' }, { id: b, name: 'B' }], survivorListed: false, survivorAdded: true });
		expect(JSON.parse((await autoRaw())!)).toEqual([r.into.id, other]);
		expect((await one<{ list_id: number }>('SELECT list_id FROM campaigns WHERE id = ?', sendsToA)).list_id).toBe(r.into.id);
		expect(await exists(a)).toBe(false);
		expect(await exists(b)).toBe(false);
	});
});
