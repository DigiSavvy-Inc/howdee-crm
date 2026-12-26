// #886: starting an automation from a trigger without losing anybody. The pollers (score changes,
// rule-based segments, company metrics) loop over several automations; since a failed read of an
// automation's contact conditions is an error and no longer "does not match", one failing automation
// must not stop the others or lose its own starts. `startOrKeep` never throws: when enroll() fails,
// the contacts it had not started yet are kept as pending starts (as while an automation is paused),
// offered to the owner on the automation's page. Nobody who did get a pass is kept, so nobody is
// started twice.

import { enroll } from './automations';
import { recordPendingTriggers } from './automation-flow';

type EnrollOpts = NonNullable<Parameters<typeof enroll>[3]>;
type KeepRules = NonNullable<Parameters<typeof recordPendingTriggers>[5]>;

const text = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Keep these contacts as pending starts (tried twice). False when that failed too. */
export async function keepStarts(db: D1Database, automationId: number, contactIds: number[], source: string, triggerId: number | null, rules: KeepRules = {}): Promise<boolean> {
	if (!contactIds.length) return true;
	for (let attempt = 1; ; attempt++) {
		try {
			await recordPendingTriggers(db, automationId, contactIds, source, triggerId, rules);
			return true;
		} catch (e) {
			if (attempt < 2) continue;
			console.error(`automation ${automationId}: ${contactIds.length} start(s) could not be kept:`, text(e));
			return false;
		}
	}
}

/** The newest pass's id, read before starting somebody (see `passesSince`). */
export async function lastPassId(db: D1Database): Promise<number> {
	return (await db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM automation_enrollments').first<{ n: number }>())?.n ?? 0;
}

/** The passes these contacts got in this automation since `before`: who enroll() did start before it
 *  failed. */
export async function passesSince(db: D1Database, before: number, automationId: number, contactIds: number[]): Promise<{ id: number; contact_id: number }[]> {
	const rows = await db
		.prepare('SELECT id, contact_id FROM automation_enrollments WHERE id > ? AND automation_id = ? AND contact_id IN (SELECT value FROM json_each(?))')
		.bind(before, automationId, JSON.stringify(contactIds))
		.all<{ id: number; contact_id: number }>();
	return rows.results;
}

export type StartResult = {
	enrolled: number;
	/** The passes made. */
	created: number[];
	/** Kept as pending starts because starting them failed. */
	kept: number;
	/** Neither started nor kept (the database can't be written): the caller tries these again. */
	unsaved: number[];
};

/** enroll() for a trigger's contacts; see the top of this file. `source` = the pending start's source
 *  string, the one the trigger records while the automation is paused. */
export async function startOrKeep(db: D1Database, automationId: number, contactIds: number[], opts: EnrollOpts, source: string): Promise<StartResult> {
	let before: number | null = null;
	try {
		before = await lastPassId(db);
		const r = await enroll(db, automationId, contactIds, opts);
		return { enrolled: r.enrolled, created: r.created, kept: r.undecided?.length ?? 0, unsaved: [] };
	} catch (e) {
		console.error(`automation ${automationId}: starting ${contactIds.length} contact(s) failed:`, text(e));
	}
	// Who got a pass before it failed: they are not kept, so nobody is offered a second start.
	let made: { id: number; contact_id: number }[] = [];
	if (before !== null) {
		try {
			made = await passesSince(db, before, automationId, contactIds);
		} catch (e) {
			console.error(`automation ${automationId}: who was started could not be read:`, text(e));
			return { enrolled: 0, created: [], kept: 0, unsaved: contactIds };
		}
	}
	// (enroll() takes the ones it started off the pending list.)
	const started = new Set(made.map((m) => m.contact_id));
	const rest = contactIds.filter((id) => !started.has(id));
	const ok = await keepStarts(db, automationId, rest, source, opts.trigger?.id ?? null, {
		restartable: opts.restartable,
		actorAutomationId: opts.actorAutomationId ?? null,
		ownChangeIds: opts.ownChangeIds,
		campaignId: opts.campaignId ?? null
	});
	return { enrolled: started.size, created: made.map((m) => m.id), kept: ok ? rest.length : 0, unsaved: ok ? [] : rest };
}
