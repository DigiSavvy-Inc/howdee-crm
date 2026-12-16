import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';

// #805: up to 10 start triggers per automation; any one of them enrolls.

import { autoEnroll, enroll } from '../src/lib/server/automations';
import { processSegmentTriggers } from '../src/lib/server/segment-trigger';
import { pendingTriggerGroups } from '../src/lib/server/automation-flow';
import { triggersOf } from '../src/lib/server/automation-triggers';
import {
	addTrigger,
	createAutomation,
	createFromSpec,
	readSpec,
	removeTrigger,
	setTriggers,
	validateSpec
} from '../src/lib/server/automation-write';
import { startedByPhrase, startedByText, triggersText, MANUAL_ONLY_TEXT } from '../src/lib/automation-trigger';
import type { AutomationSpec } from '../src/lib/automation-spec';

const db = (env as any).DB as D1Database;
const actor = { kind: 'user', id: 1 } as const;
const NOW = new Date('2026-12-01T12:00:00Z');

beforeEach(async () => {
	await db.batch([
		db.prepare('DELETE FROM trigger_segment_members'),
		db.prepare('DELETE FROM trigger_segment_state'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM contacts')
	]);
});

const one = async <T>(sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).first<T>())!;

async function contact(email: string, source = ''): Promise<number> {
	return (await one<{ id: number }>('INSERT INTO contacts (email, subscribed, source) VALUES (?, 1, ?) RETURNING id', email, source)).id;
}
async function list(name: string, kind = 'list', rules: unknown = null): Promise<number> {
	return (
		await one<{ id: number }>(
			'INSERT INTO lists (name, kind, rules) VALUES (?, ?, ?) RETURNING id',
			name,
			kind,
			rules ? JSON.stringify(rules) : null
		)
	).id;
}
async function step(aid: number): Promise<void> {
	await db
		.prepare(
			"INSERT INTO automation_steps (automation_id, position, type, tag_action, tag_name, subject, body_md, from_email, delay_before_seconds) VALUES (?, 0, 'tag', 'add', 'x', '', '', '', 3600)"
		)
		.bind(aid)
		.run();
}
/** An automation with one list_added trigger per list, then the given status. */
async function flow(listIds: number[], status = 'active'): Promise<number> {
	const made = await createAutomation(db, { name: 'Flow', triggers: listIds.map((id) => ({ type: 'list_added', list_id: id })) }, actor);
	if (!made.ok) throw new Error(made.error);
	const aid = made.data.automation_id;
	await step(aid);
	await db.prepare('UPDATE automations SET status = ? WHERE id = ?').bind(status, aid).run();
	return aid;
}
const passes = (aid: number) =>
	db
		.prepare('SELECT contact_id, status, trigger_id, trigger_type, started_by FROM automation_enrollments WHERE automation_id = ? ORDER BY id')
		.bind(aid)
		.all<{ contact_id: number; status: string; trigger_id: number | null; trigger_type: string | null; started_by: string | null }>()
		.then((r) => r.results);

describe('migration + legacy columns', () => {
	it('a row written the old way gets no trigger row: the app is the only writer', async () => {
		// The migration backfills existing rows (tests/automation-triggers-805-migration.test.ts);
		// after it, nothing in SQL copies the old columns over (a backup restore depends on that).
		const lid = await list('Newsletter');
		const aid = (await one<{ id: number }>("INSERT INTO automations (name, status, trigger_type, trigger_list_id) VALUES ('Old', 'draft', 'list_added', ?) RETURNING id", lid)).id;
		expect(await triggersOf(db, aid)).toEqual([]);
		await db.prepare("UPDATE automations SET trigger_type = 'site_visit' WHERE id = ?").bind(aid).run();
		expect(await triggersOf(db, aid)).toEqual([]);
	});

	it('a manual automation has no trigger rows', async () => {
		const aid = (await one<{ id: number }>("INSERT INTO automations (name, status, trigger_type) VALUES ('Hand', 'draft', 'manual') RETURNING id")).id;
		expect(await triggersOf(db, aid)).toEqual([]);
		expect(triggersText([], { lists: [] } as any)).toBe(MANUAL_ONLY_TEXT);
	});

	it('keeps the legacy columns on the first trigger', async () => {
		const a = await list('A');
		const b = await list('B');
		const aid = await flow([a, b], 'draft');
		const row = await one<{ trigger_type: string; trigger_list_id: number }>('SELECT trigger_type, trigger_list_id FROM automations WHERE id = ?', aid);
		expect(row).toEqual({ trigger_type: 'list_added', trigger_list_id: a });
		const [first] = await triggersOf(db, aid);
		expect((await removeTrigger(db, aid, { trigger_id: first.id! }, actor)).ok).toBe(true);
		expect((await one<{ trigger_list_id: number }>('SELECT trigger_list_id FROM automations WHERE id = ?', aid)).trigger_list_id).toBe(b);
		const [second] = await triggersOf(db, aid);
		await removeTrigger(db, aid, { trigger_id: second.id! }, actor);
		expect((await one<{ trigger_type: string }>('SELECT trigger_type FROM automations WHERE id = ?', aid)).trigger_type).toBe('manual');
	});
});

describe('several triggers', () => {
	it('each trigger enrolls, and records which one started the pass', async () => {
		const a = await list('Customers');
		const b = await list('Webinar');
		const aid = await flow([a, b]);
		const [ta, tb] = await triggersOf(db, aid);
		const c1 = await contact('one@ourco.example');
		const c2 = await contact('two@ourco.example');
		await autoEnroll(db, a, [c1], { added: [c1] });
		await autoEnroll(db, b, [c2], { added: [c2] });
		const rows = await passes(aid);
		expect(rows.map((r) => [r.contact_id, r.trigger_id, r.trigger_type])).toEqual([
			[c1, ta.id, 'list_added'],
			[c2, tb.id, 'list_added']
		]);
		expect(rows[0].started_by).toBe('added to list “Customers”');
		expect(rows[1].started_by).toBe('added to list “Webinar”');
		const ev = await one<{ detail: string }>("SELECT detail FROM automation_enrollment_events WHERE kind = 'enrolled' AND contact_id = ?", c2);
		expect(ev.detail).toBe('Started by: added to list “Webinar”');
	});

	it('two triggers at once make one pass', async () => {
		const a = await list('A');
		const b = await list('B');
		const aid = await flow([a, b]);
		const c = await contact('both@ourco.example');
		await Promise.all([autoEnroll(db, a, [c], { added: [c] }), autoEnroll(db, b, [c], { added: [c] })]);
		expect((await passes(aid)).filter((r) => r.status === 'active')).toHaveLength(1);
	});

	it('a trigger only fires for its own settings', async () => {
		const a = await list('A');
		const other = await list('Other');
		const aid = await flow([a]);
		const c = await contact('elsewhere@ourco.example');
		await autoEnroll(db, other, [c], { added: [c] });
		expect(await passes(aid)).toEqual([]);
	});

	it('manual enroll has no trigger and says added by hand', async () => {
		const aid = await flow([await list('A')]);
		const c = await contact('hand@ourco.example');
		await enroll(db, aid, [c], { now: NOW, source: { kind: 'manual' } });
		const [p] = await passes(aid);
		expect(p.trigger_id).toBeNull();
		expect(startedByText(p.started_by)).toBe('Started by: added by hand');
	});

	it('a pass with no recorded source shows no started-by line', async () => {
		const aid = await flow([await list('A')]);
		const c = await contact('old-pass@ourco.example');
		await enroll(db, aid, [c], { now: NOW });
		const [p] = await passes(aid);
		expect(p.started_by).toBeNull();
		expect(startedByText(p.started_by)).toBeNull();
	});

	it('refuses an eleventh trigger and a manual one', async () => {
		const ids: number[] = [];
		for (let i = 0; i < 10; i++) ids.push(await list(`L${i}`));
		const aid = await flow(ids, 'draft');
		expect((await triggersOf(db, aid)).length).toBe(10);
		const more = await addTrigger(db, aid, { type: 'list_added', list_id: ids[0] }, actor);
		expect(more.ok).toBe(false);
		const manual = await addTrigger(db, aid, { type: 'manual' }, actor);
		expect(manual.ok).toBe(false);
	});
});

describe('paused automations', () => {
	it('records pending triggers per trigger', async () => {
		const a = await list('A');
		const b = await list('B');
		const aid = await flow([a, b], 'paused');
		const [ta, tb] = await triggersOf(db, aid);
		const c1 = await contact('p1@ourco.example');
		const c2 = await contact('p2@ourco.example');
		await autoEnroll(db, a, [c1], { added: [c1] });
		await autoEnroll(db, b, [c2], { added: [c2] });
		expect(await passes(aid)).toEqual([]);
		const groups = await pendingTriggerGroups(db, aid);
		expect(groups).toEqual(
			expect.arrayContaining([
				// #806: each group also keeps the restart rules of its recorded starts.
				{ triggerId: ta.id, contactIds: [c1], restartable: [c1], ownChangeIds: [] },
				{ triggerId: tb.id, contactIds: [c2], restartable: [c2], ownChangeIds: [] }
			])
		);
	});
});

describe('segment triggers', () => {
	it('keeps a baseline per trigger', async () => {
		const vip = await list('VIPs', 'segment', { match: 'all', rules: [{ field: 'source', op: 'is', value: 'vip' }] });
		const gold = await list('Gold', 'segment', { match: 'all', rules: [{ field: 'source', op: 'is', value: 'gold' }] });
		const before = await contact('early@ourco.example', 'vip');
		const aid = await flow([vip]);
		await processSegmentTriggers(db);
		expect(await passes(aid)).toEqual([]);

		// A second segment trigger added later baselines on its own: its current members aren't "added".
		const goldEarly = await contact('gold-early@ourco.example', 'gold');
		expect((await addTrigger(db, aid, { type: 'list_added', list_id: gold }, actor)).ok).toBe(true);
		await processSegmentTriggers(db);
		expect(await passes(aid)).toEqual([]);

		const late = await contact('late@ourco.example', 'gold');
		await processSegmentTriggers(db);
		const rows = await passes(aid);
		expect(rows.map((r) => r.contact_id)).toEqual([late]);
		expect(rows[0].started_by).toBe('added to segment “Gold”');
		expect([before, goldEarly]).not.toContain(rows[0].contact_id);
		const states = await db.prepare('SELECT COUNT(*) AS n FROM trigger_segment_state').first<{ n: number }>();
		expect(states!.n).toBe(2);
	});
});

describe('spec', () => {
	const steps: AutomationSpec['steps'] = [{ type: 'tag', tag_action: 'add', tag_name: 'x' }];

	it('accepts the old single trigger', async () => {
		const a = await list('Old');
		const spec: AutomationSpec = { name: 'Single', trigger: { type: 'list_added', list_id: a }, reentry: 'once', steps };
		expect(await validateSpec(db, spec)).toEqual([]);
		const made = await createFromSpec(db, spec, actor);
		if (!made.ok) throw new Error(made.error);
		expect((await triggersOf(db, made.data.automation_id)).map((t) => t.trigger_list_id)).toEqual([a]);
		const back = await readSpec(db, made.data.automation_id);
		if (!back.ok) throw new Error(back.error);
		const [row] = await triggersOf(db, made.data.automation_id);
		expect(back.data.trigger).toEqual({ id: row.id, type: 'list_added', list_id: a });
		expect(back.data.triggers).toEqual([{ id: row.id, type: 'list_added', list_id: a }]);
	});

	it('round-trips a list of triggers', async () => {
		const a = await list('A');
		const b = await list('B');
		const spec: AutomationSpec = {
			name: 'Many',
			triggers: [
				{ type: 'list_added', list_id: a },
				{ type: 'list_added', list_id: b }
			],
			reentry: 'once',
			steps
		};
		const made = await createFromSpec(db, spec, actor);
		if (!made.ok) throw new Error(made.error);
		const back = await readSpec(db, made.data.automation_id);
		if (!back.ok) throw new Error(back.error);
		const ids = (await triggersOf(db, made.data.automation_id)).map((t) => t.id);
		expect(back.data.triggers).toEqual(spec.triggers!.map((t, i) => ({ id: ids[i], ...t })));
		expect(back.data.trigger).toEqual(back.data.triggers![0]);
	});

	it('names the bad trigger by its path', async () => {
		const spec = { name: 'Bad', triggers: [{ type: 'list_added', list_id: 999999 }], steps } as AutomationSpec;
		const problems = await validateSpec(db, spec);
		expect(problems.some((p) => p.path.startsWith('triggers[0]'))).toBe(true);
	});

	it('setTriggers replaces the whole list', async () => {
		const a = await list('A');
		const b = await list('B');
		const aid = await flow([a], 'draft');
		expect((await setTriggers(db, aid, { triggers: [{ type: 'list_added', list_id: b }, { type: 'list_added', list_id: a }] }, actor)).ok).toBe(true);
		expect((await triggersOf(db, aid)).map((t) => t.trigger_list_id)).toEqual([b, a]);
	});
});

describe('started-by text', () => {
	it('turns a trigger sentence into the started-by words', () => {
		expect(startedByPhrase('When added to tag “launch”')).toBe('added to tag “launch”');
		expect(startedByPhrase('Visits a page containing “/pricing”')).toBe('visits a page containing “/pricing”');
		expect(startedByText('added to tag “launch”')).toBe('Started by: added to tag “launch”');
		expect(startedByText(null)).toBeNull();
		expect(startedByPhrase('When enters segment “Gold” (checked every heartbeat)')).toBe('enters segment “Gold”');
		expect(startedByPhrase('Visits a page containing “/pricing” on any site · 24h cooldown')).toBe('visits a page containing “/pricing” on any site');
	});
});
