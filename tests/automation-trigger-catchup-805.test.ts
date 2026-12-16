import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';

// #805: the deploy-gap catch-up. After migration 0144, an old Worker may still write the old
// single-trigger shape until the new one is live. The tick copies it over for 15 minutes after
// the new code first runs, then never again.

import { CATCHUP_KEY, runTriggerCatchup } from '../src/lib/server/automation-trigger-catchup';
import { createAutomation } from '../src/lib/server/automation-write';
import { triggersOf } from '../src/lib/server/automation-triggers';

const db = (env as any).DB as D1Database;
const actor = { kind: 'user', id: 1 } as const;
const T0 = new Date('2026-12-16T10:00:00Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);

const one = async <T>(sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).first<T>())!;
const id = async (sql: string, ...binds: unknown[]) => (await one<{ id: number }>(`${sql} RETURNING id`, ...binds)).id;

beforeEach(async () => {
	await db.batch([
		db.prepare('DELETE FROM app_state WHERE key = ?').bind(CATCHUP_KEY),
		db.prepare('DELETE FROM segment_trigger_members'),
		db.prepare('DELETE FROM segment_trigger_state'),
		db.prepare('DELETE FROM site_visit_fires'),
		db.prepare('DELETE FROM engagement_trigger_fires'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts')
	]);
});

async function flow(triggers: Parameters<typeof createAutomation>[1]['triggers']): Promise<number> {
	const made = await createAutomation(db, { name: 'New', triggers }, actor);
	if (!made.ok) throw new Error(made.error);
	return made.data.automation_id;
}
const all = async () => ({
	triggers: (await db.prepare('SELECT * FROM automation_triggers ORDER BY id').all()).results,
	site: (await db.prepare('SELECT * FROM trigger_site_fires ORDER BY trigger_id, contact_id').all()).results,
	eng: (await db.prepare('SELECT * FROM trigger_engagement_fires ORDER BY trigger_id, contact_id').all()).results,
	segState: (await db.prepare('SELECT * FROM trigger_segment_state ORDER BY trigger_id').all()).results,
	segMembers: (await db.prepare('SELECT * FROM trigger_segment_members ORDER BY trigger_id, contact_id').all()).results
});

describe('deploy-gap catch-up', () => {
	it('copies what an old Worker wrote, once, without touching newer rows', async () => {
		const a = await id("INSERT INTO lists (name, kind) VALUES ('A', 'list')");
		const gold = await id("INSERT INTO lists (name, kind, rules) VALUES ('Gold', 'segment', '{\"match\":\"all\",\"rules\":[]}')");
		const c1 = await id("INSERT INTO contacts (email, subscribed) VALUES ('c1@ourco.example', 1)");
		const c2 = await id("INSERT INTO contacts (email, subscribed) VALUES ('c2@ourco.example', 1)");

		// The old Worker creates an automation the old way (no trigger row).
		const legacy = await id("INSERT INTO automations (name, status, trigger_type, trigger_list_id) VALUES ('Old', 'active', 'list_added', ?)", a);
		// An automation that already has a trigger row: its old columns are never turned into a row.
		const has = await flow([{ type: 'list_added', list_id: a }]);
		await db.prepare("UPDATE automations SET trigger_type = 'site_visit', trigger_path = '/x' WHERE id = ?").bind(has).run();
		// Old-table state written by the old Worker in the gap.
		const visit = await flow([{ type: 'site_visit', site_id: null, path_op: 'contains', path: '/p', cooldown_hours: 24 }]);
		const twoSites = await flow([
			{ type: 'site_visit', site_id: null, path_op: 'contains', path: '/a', cooldown_hours: 24 },
			{ type: 'site_visit', site_id: null, path_op: 'contains', path: '/b', cooldown_hours: 24 }
		]);
		const opened = await flow([{ type: 'email_opened', email: 'any', once_per_email: true }]);
		const seg = await flow([{ type: 'list_added', list_id: gold }]);
		const [tVisit] = await triggersOf(db, visit);
		await db.batch([
			db.prepare("INSERT INTO site_visit_fires (automation_id, contact_id, fired_at) VALUES (?, ?, '2026-12-16 09:58:00')").bind(visit, c1),
			db.prepare("INSERT INTO site_visit_fires (automation_id, contact_id, fired_at) VALUES (?, ?, '2026-12-16 09:58:00')").bind(visit, c2),
			// c2 already has a newer per-trigger row: it must win.
			db.prepare("INSERT INTO trigger_site_fires (trigger_id, contact_id, fired_at) VALUES (?, ?, '2026-12-16 09:59:30')").bind(tVisit.id, c2),
			db.prepare("INSERT INTO site_visit_fires (automation_id, contact_id, fired_at) VALUES (?, ?, '2026-12-16 09:58:00')").bind(twoSites, c1),
			db.prepare("INSERT INTO engagement_trigger_fires (automation_id, contact_id, campaign_id, kind, fired_at) VALUES (?, ?, 7, 'email_opened', '2026-12-16 09:57:00')").bind(opened, c1),
			db.prepare("INSERT INTO segment_trigger_state (automation_id, list_id, baselined_at) VALUES (?, ?, '2026-12-16 09:56:00')").bind(seg, gold),
			db.prepare("INSERT INTO segment_trigger_members (automation_id, contact_id, seen_at) VALUES (?, ?, '2026-12-16 09:56:00')").bind(seg, c1)
		]);

		const first = await runTriggerCatchup(db, at(0));
		expect(first).toMatchObject({ ran: true, triggers: 1, siteFires: 1, engagementFires: 1, segmentStates: 1, segmentMembers: 1 });

		const [tLegacy] = await triggersOf(db, legacy);
		expect(tLegacy).toMatchObject({ trigger_type: 'list_added', trigger_list_id: a, position: 0 });
		expect((await triggersOf(db, has)).map((t) => t.trigger_type)).toEqual(['list_added']);
		const [tOpened] = await triggersOf(db, opened);
		const [tSeg] = await triggersOf(db, seg);
		const twoIds = (await triggersOf(db, twoSites)).map((t) => t.id);
		const after = await all();
		expect(after.site).toEqual([
			{ trigger_id: tVisit.id, contact_id: c1, fired_at: '2026-12-16 09:58:00' },
			{ trigger_id: tVisit.id, contact_id: c2, fired_at: '2026-12-16 09:59:30' }
		]);
		expect(after.site.some((r: any) => twoIds.includes(r.trigger_id))).toBe(false); // two of that kind: no guess
		expect(after.eng).toEqual([{ trigger_id: tOpened.id, contact_id: c1, campaign_id: 7, kind: 'email_opened', fired_at: '2026-12-16 09:57:00' }]);
		expect(after.segState).toEqual([{ trigger_id: tSeg.id, list_id: gold, baselined_at: '2026-12-16 09:56:00' }]);
		expect(after.segMembers).toEqual([{ trigger_id: tSeg.id, contact_id: c1, seen_at: '2026-12-16 09:56:00' }]);

		// A second run inside the window changes nothing.
		const second = await runTriggerCatchup(db, at(5));
		expect(second).toMatchObject({ ran: true, triggers: 0, siteFires: 0, engagementFires: 0, segmentStates: 0, segmentMembers: 0 });
		expect(await all()).toEqual(after);
	});

	it('stops after the 15-minute window and never runs again', async () => {
		expect((await runTriggerCatchup(db, at(0))).ran).toBe(true);
		expect((await runTriggerCatchup(db, at(14))).ran).toBe(true);
		expect(await runTriggerCatchup(db, at(16))).toMatchObject({ ran: false, done: true });
		// Even an old-style row written later is left alone now, whatever the clock says.
		const late = await id("INSERT INTO automations (name, status, trigger_type, trigger_metric, trigger_direction, trigger_threshold) VALUES ('Late', 'active', 'company_metric', 'hours_30d', 'above', 5)");
		expect(await runTriggerCatchup(db, at(1))).toMatchObject({ ran: false, done: true });
		expect(await triggersOf(db, late)).toEqual([]);
	});
});
