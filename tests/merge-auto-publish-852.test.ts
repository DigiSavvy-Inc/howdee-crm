import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { mergeGroups, renameGroup } from '../src/lib/server/groups-bulk';
import { autoPublishOnSent, getArchiveSettings, saveArchiveSettings } from '../src/lib/server/newsletter-archive';
import { actions } from '../src/routes/groups/[kind]/+page.server';
import { mergeAutoPublishLine, mergeAutoPublishPreview } from '../src/lib/merge-auto-publish';

// #852: merging groups and the newsletter archive's Auto-publish lists. Fail closed: a merge never
// adds a group an admin did not pick, except a new group this merge creates (it takes the place of
// the listed ones). Nothing here sends, schedules or enrolls; nothing already sent is published.
const db = (env as any).DB as D1Database;
const NOW = new Date('2026-10-20T12:00:00Z');

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
	// Children before parents.
	await db.batch([
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM campaign_audiences'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts'),
		db.prepare("DELETE FROM app_state WHERE key LIKE 'archive_%'")
	]);
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

async function list(name: string): Promise<number> {
	return (await db.prepare("INSERT INTO lists (name, kind) VALUES (?, 'list') RETURNING id").bind(name).first<{ id: number }>())!.id;
}

async function setAuto(ids: number[]) {
	expect(
		await saveArchiveSettings(db, { enabled: true, title: 'Newsletter', intro: '', subscribeUrl: '', templateId: null, indexable: true, autoGroups: ids })
	).toBeNull();
}

async function rawAuto(): Promise<string | null> {
	return (await db.prepare("SELECT value FROM app_state WHERE key = 'archive_auto_groups'").first<{ value: string | null }>())?.value ?? null;
}

async function autoGroups(): Promise<number[]> {
	return (await getArchiveSettings(db)).autoGroups;
}

async function sentCampaign(listId: number, subject: string): Promise<number> {
	return (await db
		.prepare(
			`INSERT INTO campaigns (subject, body_md, body_html, list_id, from_email, status, sent_at)
			 VALUES (?, 'Some news.', '<p>Some news.</p>', ?, 'alan@ourco.example', 'sent', '2026-10-14 15:00:00') RETURNING id`
		)
		.bind(subject, listId)
		.first<{ id: number }>())!.id;
}

async function publishedAt(id: number): Promise<string | null> {
	return (await db.prepare('SELECT archive_published_at FROM campaigns WHERE id = ?').bind(id).first<{ archive_published_at: string | null }>())!.archive_published_at;
}

function formEvent(kind: string, action: string, fields: [string, string][]) {
	const fd = new FormData();
	for (const [k, v] of fields) fd.append(k, v);
	const url = new URL(`https://app.test/groups/${kind}?/${action}`);
	return {
		platform: { env },
		params: { kind },
		url,
		locals: { user: { id: 2, role: 'member' } },
		request: new Request(url, { method: 'POST', body: fd })
	} as any;
}

/** `db`, except `after` runs right after the n-th batch (0-based; 0 = the merge's own batch). */
function hooked(after: Record<number, () => Promise<unknown>>): D1Database {
	let n = 0;
	return {
		prepare: (sql: string) => db.prepare(sql),
		batch: async (stmts: D1PreparedStatement[]) => {
			const i = n++;
			const res = await db.batch(stmts);
			await after[i]?.();
			return res;
		}
	} as unknown as D1Database;
}

describe('merge and the Auto-publish lists', () => {
	it('a listed group merged into an unlisted existing one: the survivor is NOT added, the merged one is removed, and the message says so', async () => {
		const other = await list('Other');
		const a = await list('Alpha');
		const b = await list('Beta');
		await setAuto([other, a]);
		const res = (await actions.merge!(formEvent('list', 'merge', [['id', String(a)], ['id', String(b)], ['into', String(b)]]))) as any;
		expect(res.bulkMessage).toContain('Merged Alpha into “Beta”');
		expect(res.bulkMessage).toContain(
			'“Alpha” was set to auto-publish to the public newsletter archive. “Beta” was not added. To publish campaigns sent to “Beta”, tick it in Settings, Newsletter archive.'
		);
		expect(await autoGroups()).toEqual([other]);
		expect(JSON.parse((await rawAuto())!)).toEqual([other]);
		// The settings page saves cleanly (no "no longer exists").
		expect(await saveArchiveSettings(db, { enabled: true, title: 'Newsletter', intro: '', subscribeUrl: '', templateId: null, indexable: true, autoGroups: await autoGroups() })).toBeNull();
	});

	it('the result names the listed merged groups', async () => {
		const a = await list('Alpha');
		const b = await list('Beta');
		await setAuto([a]);
		const r = await mergeGroups(db, { intoId: b }, [a], 'list');
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.autoPublish).toEqual({ removed: [{ id: a, name: 'Alpha' }], survivorListed: false, survivorAdded: false });
		expect(await autoGroups()).toEqual([]);
	});

	it('an unlisted group merged into a listed one: the setting is unchanged and the message says nothing', async () => {
		const a = await list('Alpha');
		const b = await list('Beta');
		const other = await list('Other');
		await setAuto([b, other]);
		const before = await rawAuto();
		const res = (await actions.merge!(formEvent('list', 'merge', [['id', String(a)], ['id', String(b)], ['into', String(b)]]))) as any;
		expect(res.bulkMessage).toContain('Merged Alpha into “Beta”');
		expect(res.bulkMessage).not.toContain('archive');
		expect(await rawAuto()).toBe(before);
		const c = await sentCampaign(b, 'Still listed');
		expect(await autoPublishOnSent(db, c)).toBe(true);
	});

	it('both listed: the merged one is removed, the survivor stays once, no message', async () => {
		const a = await list('Alpha');
		const other = await list('Other');
		const b = await list('Beta');
		await setAuto([a, other, b]);
		const res = (await actions.merge!(formEvent('list', 'merge', [['id', String(a)], ['id', String(b)], ['into', String(b)]]))) as any;
		expect(res.bulkMessage).not.toContain('archive');
		expect(JSON.parse((await rawAuto())!)).toEqual([other, b]);
		const r2 = await mergeGroups(db, { intoId: b }, [other], 'list');
		expect(r2.ok && r2.autoPublish).toEqual({ removed: [{ id: other, name: 'Other' }], survivorListed: true, survivorAdded: false });
		expect(JSON.parse((await rawAuto())!)).toEqual([b]);
	});

	it('neither listed: nothing is written and the message says nothing', async () => {
		const a = await list('Alpha');
		const b = await list('Beta');
		const other = await list('Other');
		await setAuto([other]);
		const before = await rawAuto();
		const res = (await actions.merge!(formEvent('list', 'merge', [['id', String(a)], ['id', String(b)], ['into', String(b)]]))) as any;
		expect(res.bulkMessage).not.toContain('archive');
		expect(await rawAuto()).toBe(before);
		const c = await sentCampaign(b, 'Not listed');
		expect(await autoPublishOnSent(db, c)).toBe(false);
		expect(await publishedAt(c)).toBeNull();
	});

	it('a listed group merged into a brand-new name: the new group takes its place, and the message says so', async () => {
		const other = await list('Other');
		const a = await list('Alpha');
		const b = await list('Beta');
		await setAuto([a, other]);
		const res = (await actions.merge!(formEvent('list', 'merge', [['id', String(a)], ['id', String(b)], ['new_name', 'Gamma']]))) as any;
		expect(res.bulkMessage).toContain('Campaigns sent to “Gamma” are published to the public newsletter archive, as “Alpha” was.');
		const g = (await db.prepare("SELECT id FROM lists WHERE name = 'Gamma'").first<{ id: number }>())!.id;
		expect(JSON.parse((await rawAuto())!)).toEqual([g, other]);
	});

	it('two listed merged into a brand-new name: listed once, in the first one’s place', async () => {
		const a = await list('Alpha');
		const other = await list('Other');
		const b = await list('Beta');
		await setAuto([a, other, b]);
		const r = await mergeGroups(db, { newName: 'Gamma' }, [a, b], 'list');
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.into.created).toBe(true);
		expect(r.autoPublish.survivorAdded).toBe(true);
		expect(JSON.parse((await rawAuto())!)).toEqual([r.into.id, other]);
	});

	it('two listed merged into an unlisted existing one: both removed, the survivor not added, one sentence naming both', async () => {
		const a = await list('Alpha');
		const c = await list('Cedar');
		const b = await list('Beta');
		const other = await list('Other');
		await setAuto([a, other, c]);
		const res = (await actions.merge!(formEvent('list', 'merge', [['id', String(a)], ['id', String(c)], ['id', String(b)], ['into', String(b)]]))) as any;
		expect(res.bulkMessage).toContain('“Alpha” and “Cedar” were set to auto-publish to the public newsletter archive. “Beta” was not added.');
		expect(JSON.parse((await rawAuto())!)).toEqual([other]);
	});

	it('other entries keep their order and form', async () => {
		const a = await list('Alpha');
		const b = await list('Beta');
		await db.prepare("INSERT INTO app_state (key, value) VALUES ('archive_auto_groups', ?)").bind(JSON.stringify([905, '906', a, 904])).run();
		const r = await mergeGroups(db, { intoId: b }, [a], 'list');
		expect(r.ok).toBe(true);
		expect(JSON.parse((await rawAuto())!)).toEqual([905, '906', 904]);
	});

	it('a setting that is not a JSON array is left alone and does not block the merge', async () => {
		for (const bad of ['not json', '{"a":1}']) {
			const a = await list(`Alpha ${bad.length}`);
			const b = await list(`Beta ${bad.length}`);
			await db.prepare("INSERT INTO app_state (key, value) VALUES ('archive_auto_groups', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(bad).run();
			const r = await mergeGroups(db, { intoId: b }, [a], 'list');
			expect(r.ok && r.autoPublish.removed).toEqual([]);
			expect(await rawAuto()).toBe(bad);
		}
	});

	it('catch-up: a settings write that puts the merged id back right after the merge is undone, and the unlisted survivor is not added', async () => {
		const a = await list('Alpha');
		const b = await list('Beta');
		const other = await list('Other');
		await setAuto([a, other]);
		let putBack = false;
		const wrapped = hooked({
			0: async () => {
				// The merge's own batch: Alpha is gone.
				expect(await db.prepare('SELECT 1 FROM lists WHERE id = ?').bind(a).first()).toBeNull();
				await db.prepare("UPDATE app_state SET value = ? WHERE key = 'archive_auto_groups'").bind(JSON.stringify([other, a])).run();
				putBack = true;
			}
		});
		const r = await mergeGroups(wrapped, { intoId: b }, [a], 'list');
		expect(r.ok).toBe(true);
		expect(putBack).toBe(true);
		if (!r.ok) return;
		expect(JSON.parse((await rawAuto())!)).toEqual([other]);
		expect(r.autoPublish).toEqual({ removed: [{ id: a, name: 'Alpha' }], survivorListed: false, survivorAdded: false });
	});

	it('catch-up into a brand-new name: the merged id put back becomes the new group, once', async () => {
		const a = await list('Alpha');
		const other = await list('Other');
		await setAuto([a, other]);
		let gamma = 0;
		// Right after the batch that deleted Alpha (the merge's own; a merge into a new name reads
		// in batches before it).
		const afterMerge = async () => {
			if (gamma || (await db.prepare('SELECT 1 FROM lists WHERE id = ?').bind(a).first())) return;
			gamma = (await db.prepare("SELECT id FROM lists WHERE name = 'Gamma'").first<{ id: number }>())!.id;
			await db.prepare("UPDATE app_state SET value = ? WHERE key = 'archive_auto_groups'").bind(JSON.stringify([gamma, other, a])).run();
		};
		const wrapped = hooked(Object.fromEntries([0, 1, 2, 3, 4, 5].map((i) => [i, afterMerge])));
		const r = await mergeGroups(wrapped, { newName: 'Gamma' }, [a], 'list');
		expect(r.ok).toBe(true);
		expect(gamma).toBeGreaterThan(0);
		expect(JSON.parse((await rawAuto())!)).toEqual([gamma, other]);
	});

	it('autoPublishOnSent: no publish to the survivor after a merge into an existing group, a publish after a merge into a new name', async () => {
		const a = await list('Alpha');
		const b = await list('Beta');
		await setAuto([a]);
		await mergeGroups(db, { intoId: b }, [a], 'list');
		const toB = await sentCampaign(b, 'To Beta');
		expect(await autoPublishOnSent(db, toB)).toBe(false);
		expect(await publishedAt(toB)).toBeNull();

		const c = await list('Cedar');
		await setAuto([c]);
		const r = await mergeGroups(db, { newName: 'Gamma' }, [c], 'list');
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		const toG = await sentCampaign(r.into.id, 'To Gamma');
		expect(await autoPublishOnSent(db, toG)).toBe(true);
		expect(await publishedAt(toG)).not.toBeNull();
	});

	it('nothing already sent is published by the merge', async () => {
		const a = await list('Alpha');
		await setAuto([a]);
		const before = await sentCampaign(a, 'Sent before the merge');
		await mergeGroups(db, { newName: 'Gamma' }, [a], 'list');
		expect(await publishedAt(before)).toBeNull();
	});

	it('a rename keeps the setting (it stores ids)', async () => {
		const a = await list('Alpha');
		await setAuto([a]);
		const r = await renameGroup(db, a, 'Alpha news', 'list');
		expect(r.ok).toBe(true);
		expect(await autoGroups()).toEqual([a]);
	});

	it('the merge modal line says what will happen', () => {
		expect(mergeAutoPublishPreview({ listedNames: [], keep: { name: 'Beta', listed: false }, newName: '', kindWord: 'list' })).toBe('');
		expect(mergeAutoPublishPreview({ listedNames: ['Alpha'], keep: { name: 'Beta', listed: false }, newName: '', kindWord: 'list' })).toContain(
			'“Beta” will not be added.'
		);
		expect(mergeAutoPublishPreview({ listedNames: ['Alpha'], keep: { name: 'Beta', listed: true }, newName: '', kindWord: 'list' })).toContain('already is');
		expect(mergeAutoPublishPreview({ listedNames: ['Alpha'], keep: null, newName: 'Gamma', kindWord: 'list' })).toContain('If “Gamma” is new');
	});

	it('the merge modal line: a typed name that is a selected group keeps that group', () => {
		const rows = [
			{ id: 1, name: 'Gold' },
			{ id: 2, name: 'Silver' }
		];
		// Gold listed, typed " gold ": Gold is kept and stays listed; Silver is not listed, so nothing to say.
		expect(mergeAutoPublishLine({ rows, listedIds: [1], intoId: 2, newName: ' gold ', kindWord: 'list' })).toBe('');
		// Both listed, typed "GOLD": Silver leaves, Gold already is.
		const both = mergeAutoPublishLine({ rows, listedIds: [1, 2], intoId: 2, newName: 'GOLD', kindWord: 'list' });
		expect(both).toContain('“Silver” is set to auto-publish');
		expect(both).toContain('“Gold” already is');
		expect(both).not.toContain('“Gold” is set');
		// Silver listed, typed "gold": Silver leaves and Gold is not added.
		expect(mergeAutoPublishLine({ rows, listedIds: [2], intoId: 1, newName: 'gold', kindWord: 'list' })).toContain('“Gold” will not be added.');
		// A typed name that matches no selected group: the new-name wording, every listed one named.
		const fresh = mergeAutoPublishLine({ rows, listedIds: [1], intoId: 1, newName: 'Platinum', kindWord: 'list' });
		expect(fresh).toContain('“Gold” is set to auto-publish');
		expect(fresh).toContain('If “Platinum” is new');
		// No typed name: the picked Keep group.
		expect(mergeAutoPublishLine({ rows, listedIds: [2], intoId: 1, newName: '', kindWord: 'list' })).toContain('“Gold” will not be added.');
	});

	it('four entries, the second and third merged away: the rest keep their order, and a new name sits where the first merged one was', async () => {
		const w = await list('West');
		const a = await list('Alpha');
		const c = await list('Cedar');
		const z = await list('Zinc');
		const b = await list('Beta');
		await setAuto([w, a, c, z]);
		const r = await mergeGroups(db, { intoId: b }, [a, c], 'list');
		expect(r.ok).toBe(true);
		expect(JSON.parse((await rawAuto())!)).toEqual([w, z]);

		const a2 = await list('Alpha two');
		const c2 = await list('Cedar two');
		await setAuto([w, a2, c2, z]);
		const r2 = await mergeGroups(db, { newName: 'Gamma' }, [a2, c2], 'list');
		expect(r2.ok).toBe(true);
		if (!r2.ok) return;
		expect(JSON.parse((await rawAuto())!)).toEqual([w, r2.into.id, z]);
	});
});
