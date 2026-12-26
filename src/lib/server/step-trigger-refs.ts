// #887: start triggers that name an email step ("Opens an email" / "Clicks a link" with that step
// picked, or that step under "is not"). Deleting such a step would quietly change who starts: the
// start would match nobody (its sent mail is detached from the step), or stop leaving people out.
// So a step delete is refused while any start names one of its email steps, and an Undo of a step
// delete re-points such references at the restored step. Read-only except `repointTriggerRefs`.

import { configEmailIds, parseEngagementConfig, type EngagementTriggerKind } from '$lib/engagement-trigger';

const KINDS: EngagementTriggerKind[] = ['email_opened', 'email_clicked'];

type TriggerRow = { id: number; automation_id: number; name: string; trigger_type: EngagementTriggerKind; trigger_config: string | null };

async function engagementTriggers(db: D1Database): Promise<TriggerRow[]> {
	return (
		await db
			.prepare(
				`SELECT t.id, t.automation_id, a.name, t.trigger_type, t.trigger_config
				 FROM automation_triggers t JOIN automations a ON a.id = t.automation_id
				 WHERE t.trigger_type IN ('email_opened', 'email_clicked') AND t.trigger_config IS NOT NULL
				 ORDER BY a.id, t.position, t.id`
			)
			.all<TriggerRow>()
	).results.filter((t) => KINDS.includes(t.trigger_type));
}

/** The email step ids a start trigger names. */
function namedSteps(t: TriggerRow): number[] {
	return configEmailIds(parseEngagementConfig(t.trigger_type, t.trigger_config)).steps;
}

/** Why the email steps `stepIds` can't be deleted, or null: a start trigger (of this automation or
 *  another one) names one of them. Names the automation. */
export async function stepTriggerRefProblem(db: D1Database, automationId: number, stepIds: number[]): Promise<string | null> {
	if (!stepIds.length) return null;
	const doomed = new Set(stepIds);
	for (const t of await engagementTriggers(db)) {
		if (!namedSteps(t).some((id) => doomed.has(id))) continue;
		// Only under "is not": the start leaves this email out, it doesn't start on it.
		const { email } = parseEngagementConfig(t.trigger_type, t.trigger_config);
		if (!(typeof email === 'object' && 'step_id' in email && doomed.has(email.step_id))) {
			const start = t.automation_id === automationId ? 'A start of this automation' : `A start of “${t.name}”`;
			return `${start} leaves this email out (“is not”). Change that start first, then delete this step.`;
		}
		const who = t.automation_id === automationId ? 'This automation starts' : `“${t.name}” starts`;
		return `${who} when someone opens or clicks this email. Change that start first, then delete this step.`;
	}
	return null;
}

export type TriggerStepRef = { trigger_id: number; step_id: number };

/** The (trigger, step) pairs naming any of `stepIds` (kept in a step delete's undo snapshot). */
export async function triggerStepRefs(db: D1Database, stepIds: number[]): Promise<TriggerStepRef[]> {
	const want = new Set(stepIds);
	const out: TriggerStepRef[] = [];
	for (const t of await engagementTriggers(db)) {
		for (const id of new Set(namedSteps(t))) if (want.has(id)) out.push({ trigger_id: t.id, step_id: id });
	}
	return out;
}

/** Rewrite every `step_id` in a stored config (`email` and `exclude` entries) through `map`;
 *  other keys are kept exactly. Null when nothing changed. */
export function remapConfigSteps(raw: string | null, map: Map<number, number>): string | null {
	if (!raw) return null;
	let cfg: Record<string, unknown>;
	try {
		cfg = JSON.parse(raw) as Record<string, unknown>;
	} catch {
		return null;
	}
	if (!cfg || typeof cfg !== 'object') return null;
	let changed = false;
	const fix = (entry: unknown): unknown => {
		if (!entry || typeof entry !== 'object' || !('step_id' in entry)) return entry;
		const now = map.get(Number((entry as { step_id: unknown }).step_id));
		if (!now) return entry;
		changed = true;
		return { ...(entry as object), step_id: now };
	};
	if ('email' in cfg) cfg.email = fix(cfg.email);
	if (Array.isArray(cfg.exclude)) cfg.exclude = cfg.exclude.map(fix);
	return changed ? JSON.stringify(cfg) : null;
}

/** Point the starts recorded in `refs` at the restored steps (`ids`: old step id → new one), only
 *  where the start still names the old id. */
export async function repointTriggerRefs(db: D1Database, refs: TriggerStepRef[] | undefined, ids: Map<number, number>): Promise<void> {
	if (!refs?.length) return;
	const triggerIds = [...new Set(refs.map((r) => r.trigger_id))];
	for (const id of triggerIds) {
		const map = new Map<number, number>();
		for (const r of refs) if (r.trigger_id === id && ids.has(r.step_id)) map.set(r.step_id, ids.get(r.step_id)!);
		if (!map.size) continue;
		const row = await db.prepare('SELECT trigger_config FROM automation_triggers WHERE id = ?').bind(id).first<{ trigger_config: string | null }>();
		const next = remapConfigSteps(row?.trigger_config ?? null, map);
		if (next === null || !row) continue;
		await db.batch([
			db.prepare('UPDATE automation_triggers SET trigger_config = ? WHERE id = ? AND trigger_config IS ?').bind(next, id, row.trigger_config),
			// The legacy copy of the first start on the automation row (#805), when it is this one.
			db
				.prepare('UPDATE automations SET trigger_config = ? WHERE id = (SELECT automation_id FROM automation_triggers WHERE id = ?) AND trigger_config IS ?')
				.bind(next, id, row.trigger_config)
		]);
	}
}
