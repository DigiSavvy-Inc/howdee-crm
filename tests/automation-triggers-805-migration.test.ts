import { describe, it, expect, beforeAll } from 'vitest';
import { env, applyD1Migrations } from 'cloudflare:test';

// #805: migration 0144's backfill. MIGRATE_DB (its own binding, vitest.config.ts) is built up to
// 0143, seeded with one automation of every trigger type in the old single-trigger shape plus the
// old per-automation state (segment baselines, site cooldowns, once-per-email records), then 0144
// is applied and every value is checked on the new per-trigger rows.

type Migration = { name: string; queries: string[] };
const all = (env as unknown as { TEST_MIGRATIONS: Migration[] }).TEST_MIGRATIONS;
const mdb = (env as unknown as { MIGRATE_DB: D1Database }).MIGRATE_DB;
const M0144 = '0144_automation_triggers.sql';

const one = async <T>(sql: string, ...binds: unknown[]) => (await mdb.prepare(sql).bind(...binds).first<T>())!;
const id = async (sql: string, ...binds: unknown[]) => (await one<{ id: number }>(`${sql} RETURNING id`, ...binds)).id;

type Old = {
	trigger_type: string;
	trigger_list_id?: number | null;
	trigger_metric?: string | null;
	trigger_direction?: string | null;
	trigger_threshold?: number | null;
	trigger_site_id?: number | null;
	trigger_path_op?: string | null;
	trigger_path?: string | null;
	trigger_cooldown_hours?: number | null;
	trigger_stage_id?: number | null;
	trigger_config?: string | null;
};
const COLS = [
	'trigger_list_id',
	'trigger_metric',
	'trigger_direction',
	'trigger_threshold',
	'trigger_site_id',
	'trigger_path_op',
	'trigger_path',
	'trigger_cooldown_hours',
	'trigger_stage_id',
	'trigger_config'
] as const;

const autos = new Map<string, { id: number; old: Old }>();
let listId = 0;
let segId = 0;
let c1 = 0;
let c2 = 0;

beforeAll(async () => {
	const at = all.findIndex((m) => m.name === M0144);
	expect(at).toBeGreaterThan(0);
	await applyD1Migrations(mdb, all.slice(0, at));
	// The harness stopped right before 0144: the new table isn't there yet.
	expect(await mdb.prepare("SELECT name FROM sqlite_master WHERE name = 'automation_triggers'").first()).toBeNull();

	listId = await id("INSERT INTO lists (name, kind) VALUES ('Customers', 'list')");
	segId = await id(
		"INSERT INTO lists (name, kind, rules) VALUES ('Gold', 'segment', ?)",
		JSON.stringify({ match: 'all', rules: [{ field: 'source', op: 'is', value: 'gold' }] })
	);
	c1 = await id("INSERT INTO contacts (email, subscribed, source) VALUES ('m1@ourco.example', 1, 'gold')");
	c2 = await id("INSERT INTO contacts (email, subscribed) VALUES ('m2@ourco.example', 1)");

	const cases: [string, Old][] = [
		['manual', { trigger_type: 'manual' }],
		['list', { trigger_type: 'list_added', trigger_list_id: listId }],
		['segment', { trigger_type: 'list_added', trigger_list_id: segId }],
		['metric', { trigger_type: 'company_metric', trigger_metric: 'hours_30d', trigger_direction: 'above', trigger_threshold: 12.5 }],
		['visit', { trigger_type: 'site_visit', trigger_site_id: 7, trigger_path_op: 'wildcard', trigger_path: '/blog/*', trigger_cooldown_hours: 6 }],
		['stage', { trigger_type: 'pipeline_stage_entered', trigger_stage_id: 3 }],
		['opened', { trigger_type: 'email_opened', trigger_config: '{"email":"any","once_per_email":true,"ignore_proxy_opens":true}' }],
		['clicked', { trigger_type: 'email_clicked', trigger_config: '{"email":{"campaign_id":44},"link":{"op":"contains","value":"/pricing"}}' }],
		['activity', { trigger_type: 'site_activity', trigger_config: '{"measure":"visits","threshold":4,"days":14,"site_id":null,"path_op":"contains","path":"","cooldown_hours":72}' }],
		['subscription', { trigger_type: 'subscription_changed', trigger_config: '{"events":["unsubscribed"],"topic_list_id":null,"sources":[]}' }],
		['score', { trigger_type: 'score_changed', trigger_config: '{"score_id":2,"mode":"crosses_above","threshold":50,"band":null}' }],
		['form', { trigger_type: 'form_submitted', trigger_config: '{"form_id":null,"filter":null}' }]
	];
	for (const [key, old] of cases) {
		const cols = ['trigger_type', ...COLS.filter((c) => old[c] !== undefined)];
		const aid = await id(
			`INSERT INTO automations (name, status, ${cols.join(', ')}) VALUES (?, 'active', ${cols.map(() => '?').join(', ')})`,
			`Flow ${key}`,
			...cols.map((c) => old[c as keyof Old])
		);
		autos.set(key, { id: aid, old });
	}
	const a = (k: string) => autos.get(k)!.id;
	await mdb.batch([
		// The rule-based segment's baseline (#413): its state and the members already seen.
		mdb.prepare("INSERT INTO segment_trigger_state (automation_id, list_id, baselined_at) VALUES (?, ?, '2026-11-01 08:00:00')").bind(a('segment'), segId),
		mdb.prepare("INSERT INTO segment_trigger_members (automation_id, contact_id, seen_at) VALUES (?, ?, '2026-11-01 08:00:00')").bind(a('segment'), c1),
		mdb.prepare("INSERT INTO segment_trigger_members (automation_id, contact_id, seen_at) VALUES (?, ?, '2026-11-02 09:00:00')").bind(a('segment'), c2),
		// Live cooldowns: one site_visit, one site_activity.
		mdb.prepare("INSERT INTO site_visit_fires (automation_id, contact_id, fired_at) VALUES (?, ?, '2026-11-30 10:00:00')").bind(a('visit'), c1),
		mdb.prepare("INSERT INTO site_visit_fires (automation_id, contact_id, fired_at) VALUES (?, ?, '2026-11-29 11:00:00')").bind(a('activity'), c2),
		// Once-per-email records.
		mdb
			.prepare("INSERT INTO engagement_trigger_fires (automation_id, contact_id, campaign_id, kind, fired_at) VALUES (?, ?, 44, 'email_opened', '2026-11-28 12:00:00')")
			.bind(a('opened'), c1),
		mdb
			.prepare("INSERT INTO engagement_trigger_fires (automation_id, contact_id, campaign_id, kind, fired_at) VALUES (?, ?, 44, 'email_clicked', '2026-11-27 13:00:00')")
			.bind(a('clicked'), c2)
	]);

	// A dangling list must not abort the migration. With foreign keys enforced it can't be built
	// beforehand, so 0144 runs in one batch with deferred checks: the list goes, 0144 runs while
	// the old row still points at it, then the old row is cleared before the commit. Without
	// 0144's guard the new trigger row would keep the dead id and the commit would fail.
	const goneList = await id("INSERT INTO lists (name, kind) VALUES ('Gone', 'list')");
	const dangling = await id("INSERT INTO automations (name, status, trigger_type, trigger_list_id) VALUES ('Dangling', 'active', 'list_added', ?)", goneList);
	autos.set('dangling', { id: dangling, old: { trigger_type: 'list_added', trigger_list_id: null } });
	await mdb.batch([
		mdb.prepare('PRAGMA defer_foreign_keys = true'),
		mdb.prepare('DELETE FROM lists WHERE id = ?').bind(goneList),
		...all[at].queries.map((q) => mdb.prepare(q)),
		mdb.prepare('UPDATE automations SET trigger_list_id = NULL WHERE id = ?').bind(dangling)
	]);
});

async function triggerOf(key: string) {
	const rows = await mdb
		.prepare(`SELECT id, position, trigger_type, ${COLS.join(', ')} FROM automation_triggers WHERE automation_id = ?`)
		.bind(autos.get(key)!.id)
		.all<Record<string, unknown> & { id: number }>();
	return rows.results;
}

describe('migration 0144 backfill', () => {
	it('moves every trigger type over with every value; manual gets no row', async () => {
		expect(await triggerOf('manual')).toEqual([]);
		for (const [key, { old }] of autos) {
			if (old.trigger_type === 'manual') continue;
			const rows = await triggerOf(key);
			expect(rows, key).toHaveLength(1);
			const [r] = rows;
			expect(r.position).toBe(0);
			expect(r.trigger_type, key).toBe(old.trigger_type);
			for (const c of COLS) expect(r[c], `${key}.${c}`).toEqual(old[c] ?? null);
		}
	});

	it('carries the segment baseline to the trigger', async () => {
		const [t] = await triggerOf('segment');
		expect(await mdb.prepare('SELECT trigger_id, list_id, baselined_at FROM trigger_segment_state').all()).toMatchObject({
			results: [{ trigger_id: t.id, list_id: segId, baselined_at: '2026-11-01 08:00:00' }]
		});
		const members = await mdb.prepare('SELECT trigger_id, contact_id, seen_at FROM trigger_segment_members ORDER BY contact_id').all();
		expect(members.results).toEqual([
			{ trigger_id: t.id, contact_id: c1, seen_at: '2026-11-01 08:00:00' },
			{ trigger_id: t.id, contact_id: c2, seen_at: '2026-11-02 09:00:00' }
		]);
	});

	it('carries site cooldowns and once-per-email records to the trigger', async () => {
		const [visit] = await triggerOf('visit');
		const [activity] = await triggerOf('activity');
		const site = await mdb.prepare('SELECT trigger_id, contact_id, fired_at FROM trigger_site_fires ORDER BY trigger_id').all();
		expect(site.results).toEqual(
			[
				{ trigger_id: visit.id, contact_id: c1, fired_at: '2026-11-30 10:00:00' },
				{ trigger_id: activity.id, contact_id: c2, fired_at: '2026-11-29 11:00:00' }
			].sort((x, y) => x.trigger_id - y.trigger_id)
		);
		const [opened] = await triggerOf('opened');
		const [clicked] = await triggerOf('clicked');
		const eng = await mdb.prepare('SELECT trigger_id, contact_id, campaign_id, kind, fired_at FROM trigger_engagement_fires ORDER BY trigger_id').all();
		expect(eng.results).toEqual(
			[
				{ trigger_id: opened.id, contact_id: c1, campaign_id: 44, kind: 'email_opened', fired_at: '2026-11-28 12:00:00' },
				{ trigger_id: clicked.id, contact_id: c2, campaign_id: 44, kind: 'email_clicked', fired_at: '2026-11-27 13:00:00' }
			].sort((x, y) => x.trigger_id - y.trigger_id)
		);
	});

	it('leaves no SQL trigger copying the old columns', async () => {
		expect((await mdb.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'automations'").all()).results).toEqual([]);
		const aid = await id("INSERT INTO automations (name, status, trigger_type, trigger_list_id) VALUES ('Later', 'draft', 'list_added', ?)", listId);
		expect((await mdb.prepare('SELECT COUNT(*) AS n FROM automation_triggers WHERE automation_id = ?').bind(aid).first<{ n: number }>())!.n).toBe(0);
	});

	it('adds what-started-the-pass columns to passes', async () => {
		const cols = (await mdb.prepare("SELECT name FROM pragma_table_info('automation_enrollments')").all<{ name: string }>()).results.map((r) => r.name);
		expect(cols).toEqual(expect.arrayContaining(['start_source', 'trigger_id', 'trigger_type', 'started_by']));
	});
});
