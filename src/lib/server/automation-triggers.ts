// #805: an automation's start triggers (`automation_triggers`, migration 0144). Any one of them
// enrolls a contact. Reads for every trigger source, the editor and the summaries; no engine,
// send or enroll imports (the engine imports this module, never the other way round).
//
// The old `automations.trigger_*` columns keep a copy of the first trigger (`legacyMirror`),
// written after every change, so code that still reads one trigger sees the first one.

import { startSourceText, triggerStartedBy, type StartSource, type TriggerContext, type TriggerRowFields } from '$lib/automation-trigger';
import { isEngagementKind, parseEngagementConfig, triggerConfigForOutput } from '$lib/engagement-trigger';
import { isSubscriptionKind, parseSubscriptionConfig } from '$lib/subscription-trigger';
import { isScoreTriggerKind, parseScoreTriggerConfig } from '$lib/score-trigger';
import { isFormTriggerKind, parseFormTriggerConfig } from '$lib/form-trigger';
import { triggerEmailNames } from './engagement-trigger-read';
import { parseDateTrigger, parseFieldChanged } from '$lib/contact-triggers';

export const TRIGGER_COLUMNS = [
	'trigger_type',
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

export type TriggerColumn = (typeof TRIGGER_COLUMNS)[number];

/** One stored start trigger. */
export type TriggerRow = Required<Omit<TriggerRowFields, 'id'>> & { id: number; automation_id: number; position: number };

/** `t.id, t.automation_id, t.position, t.trigger_type, …` for a SELECT. */
export function triggerSelect(alias = 't'): string {
	return [`${alias}.id`, `${alias}.automation_id`, `${alias}.position`, ...TRIGGER_COLUMNS.map((c) => `${alias}.${c}`)].join(', ');
}

/** One automation's triggers, in order. */
export async function triggersOf(db: D1Database, automationId: number): Promise<TriggerRow[]> {
	const rows = await db
		.prepare(`SELECT ${triggerSelect()} FROM automation_triggers t WHERE t.automation_id = ? ORDER BY t.position, t.id`)
		.bind(automationId)
		.all<TriggerRow>();
	return rows.results;
}

/**
 * #833: trigger rows as they go out (a page, the assistant): open / click configs as parsed
 * (`triggerConfigForOutput`). Never used for rows that are written back.
 */
export function triggersForOutput(rows: TriggerRow[]): TriggerRow[] {
	return rows.map((r) => ({ ...r, trigger_config: triggerConfigForOutput(r.trigger_type, r.trigger_config ?? null) }));
}

/** Several automations' triggers, keyed by automation id (each list in order; none = absent). */
export async function triggersByAutomation(db: D1Database, automationIds: number[]): Promise<Map<number, TriggerRow[]>> {
	const out = new Map<number, TriggerRow[]>();
	const ids = [...new Set(automationIds.filter((n) => Number.isInteger(n) && n > 0))];
	for (let i = 0; i < ids.length; i += 500) {
		const rows = await db
			.prepare(
				`SELECT ${triggerSelect()} FROM automation_triggers t
				 WHERE t.automation_id IN (SELECT value FROM json_each(?)) ORDER BY t.automation_id, t.position, t.id`
			)
			.bind(JSON.stringify(ids.slice(i, i + 500)))
			.all<TriggerRow>();
		for (const r of rows.results) {
			const list = out.get(r.automation_id) ?? [];
			list.push(r);
			out.set(r.automation_id, list);
		}
	}
	return out;
}

/** The active / paused automations' triggers of one type (what a trigger source fires), each
 *  with its automation's status. `where` / `binds` narrow it (columns of `t`). */
export async function liveTriggersOfType(
	db: D1Database,
	type: string,
	where = '',
	binds: unknown[] = []
): Promise<(TriggerRow & { status: string })[]> {
	const rows = await db
		.prepare(
			`SELECT ${triggerSelect()}, a.status FROM automation_triggers t JOIN automations a ON a.id = t.automation_id
			 WHERE a.status IN ('active', 'paused') AND t.trigger_type = ? ${where ? `AND (${where})` : ''}
			 ORDER BY a.id, t.position, t.id`
		)
		.bind(type, ...binds)
		.all<TriggerRow & { status: string }>();
	return rows.results;
}

/** The statement that copies the first trigger into `automations.trigger_*` ('manual' and
 *  NULLs when there is none). Run it after every change to an automation's triggers. */
export function legacyMirror(db: D1Database, automationId: number): D1PreparedStatement {
	const first = (col: TriggerColumn) =>
		`(SELECT ${col} FROM automation_triggers WHERE automation_id = ?1 ORDER BY position, id LIMIT 1)`;
	const sets = TRIGGER_COLUMNS.map((c) => (c === 'trigger_type' ? `${c} = COALESCE(${first(c)}, 'manual')` : `${c} = ${first(c)}`));
	return db.prepare(`UPDATE automations SET ${sets.join(', ')} WHERE id = ?1`).bind(automationId);
}

/** The names the plain-words text of these triggers needs (lists, sites, stages, scores,
 *  forms and the emails an engagement trigger names), loaded only for what they mention. */
export async function triggerContextFor(db: D1Database, rows: TriggerRowFields[]): Promise<TriggerContext> {
	const listIds = new Set<number>();
	const scoreIds = new Set<number>();
	const formIds = new Set<number>();
	// #808: the field / date triggers name a custom field by key.
	const fieldKeys = new Set<string>();
	for (const r of rows) {
		if (r.trigger_type === 'field_changed') {
			const f = parseFieldChanged(r.trigger_config ?? null)?.field;
			if (f) fieldKeys.add(f);
		} else if (r.trigger_type === 'date_arrives') {
			const f = parseDateTrigger(r.trigger_config ?? null)?.field;
			if (f) fieldKeys.add(f);
		}
		if (r.trigger_list_id) listIds.add(r.trigger_list_id);
		const cfg = r.trigger_config ?? null;
		if (isEngagementKind(r.trigger_type)) {
			const l = parseEngagementConfig(r.trigger_type, cfg).list_id;
			if (l) listIds.add(l);
		} else if (isSubscriptionKind(r.trigger_type)) {
			const l = parseSubscriptionConfig(cfg).topic_list_id;
			if (l) listIds.add(l);
		} else if (isScoreTriggerKind(r.trigger_type)) {
			const s = parseScoreTriggerConfig(cfg).score_id;
			if (s) scoreIds.add(s);
		} else if (isFormTriggerKind(r.trigger_type)) {
			const f = parseFormTriggerConfig(cfg).form_id;
			if (f) formIds.add(f);
		}
	}
	const byIds = async <T>(sql: string, ids: Set<number>): Promise<T[]> =>
		ids.size ? (await db.prepare(sql).bind(JSON.stringify([...ids])).all<T>()).results : [];
	return {
		lists: await byIds<{ id: number; name: string; kind: string; dynamic: number }>(
			`SELECT id, name, kind, (kind = 'segment' AND rules IS NOT NULL) AS dynamic FROM lists WHERE id IN (SELECT value FROM json_each(?))`,
			listIds
		),
		sites: (await db.prepare('SELECT id, name FROM tracking_sites').all<{ id: number; name: string }>()).results,
		stages: (await db.prepare('SELECT id, name FROM pipeline_stages').all<{ id: number; name: string }>()).results,
		scores: await byIds<{ id: number; name: string }>('SELECT id, name FROM score_defs WHERE id IN (SELECT value FROM json_each(?))', scoreIds),
		forms: await byIds<{ id: number; name: string }>('SELECT id, name FROM forms WHERE id IN (SELECT value FROM json_each(?))', formIds),
		emails: await triggerEmailNames(db, rows),
		fields: fieldKeys.size
			? (
					await db
						.prepare('SELECT key, label FROM custom_fields WHERE key IN (SELECT value FROM json_each(?))')
						.bind(JSON.stringify([...fieldKeys]))
						.all<{ key: string; label: string }>()
				).results
			: []
	};
}

/** The words after "Started by:" for a pass this trigger created ("clicks any link in any
 *  email"). Null when the trigger no longer exists. Runs on every enroll a trigger makes (the
 *  tracking endpoint, the mail webhook), so it is one query: the trigger row and only the names
 *  its own words need (its group, site, stage, score, form and watched email). */
export async function startedByFor(db: D1Database, triggerId: number): Promise<string | null> {
	const cfg = (path: string) => `CASE WHEN json_valid(t.trigger_config) THEN json_extract(t.trigger_config, '${path}') END`;
	const row = await db
		.prepare(
			`SELECT ${triggerSelect()},
			        l.id AS l_id, l.name AS l_name, l.kind AS l_kind,
			        s.id AS s_id, s.name AS s_name,
			        ps.id AS ps_id, ps.name AS ps_name,
			        sd.id AS sd_id, sd.name AS sd_name,
			        f.id AS f_id, f.name AS f_name,
			        c.id AS c_id, COALESCE(NULLIF(c.subject, ''), 'Campaign #' || c.id) AS c_subject,
			        st.id AS st_id, sa.name || ' › ' || COALESCE(NULLIF(st.subject, ''), 'Untitled email') AS st_label
			 FROM automation_triggers t
			 LEFT JOIN lists l ON l.id = COALESCE(t.trigger_list_id, ${cfg('$.topic_list_id')})
			 LEFT JOIN tracking_sites s ON s.id = COALESCE(t.trigger_site_id, ${cfg('$.site_id')})
			 LEFT JOIN pipeline_stages ps ON ps.id = t.trigger_stage_id
			 LEFT JOIN score_defs sd ON sd.id = ${cfg('$.score_id')}
			 LEFT JOIN forms f ON f.id = ${cfg('$.form_id')}
			 LEFT JOIN campaigns c ON c.id = ${cfg('$.email.campaign_id')}
			 LEFT JOIN automation_steps st ON st.id = ${cfg('$.email.step_id')} AND st.type = 'email'
			 LEFT JOIN automations sa ON sa.id = st.automation_id
			 WHERE t.id = ?`
		)
		.bind(triggerId)
		.first<
			TriggerRow & {
				l_id: number | null;
				l_name: string | null;
				l_kind: string | null;
				s_id: number | null;
				s_name: string | null;
				ps_id: number | null;
				ps_name: string | null;
				sd_id: number | null;
				sd_name: string | null;
				f_id: number | null;
				f_name: string | null;
				c_id: number | null;
				c_subject: string | null;
				st_id: number | null;
				st_label: string | null;
			}
		>();
	if (!row) return null;
	const ctx: TriggerContext = {
		lists: row.l_id ? [{ id: row.l_id, name: row.l_name ?? '', kind: row.l_kind ?? 'list' }] : [],
		sites: row.s_id ? [{ id: row.s_id, name: row.s_name ?? '' }] : [],
		stages: row.ps_id ? [{ id: row.ps_id, name: row.ps_name ?? '' }] : [],
		scores: row.sd_id ? [{ id: row.sd_id, name: row.sd_name ?? '' }] : [],
		forms: row.f_id ? [{ id: row.f_id, name: row.f_name ?? '' }] : [],
		emails: {
			campaigns: row.c_id ? [{ id: row.c_id, subject: row.c_subject ?? '' }] : [],
			steps: row.st_id ? [{ id: row.st_id, label: row.st_label ?? '' }] : []
		}
	};
	return triggerStartedBy(row, ctx).slice(0, 300) || null;
}

/** #805: the words after "Started by:" for any source (a trigger, or one of the ways a person or
 *  another part of the app enrolls). At most one small query. */
export async function startedByOf(db: D1Database, source: StartSource): Promise<string | null> {
	switch (source.kind) {
		case 'trigger':
			return startedByFor(db, source.id);
		case 'automation': {
			const r = await db.prepare('SELECT name FROM automations WHERE id = ?').bind(source.automationId).first<{ name: string }>();
			return startSourceText('automation', r?.name ?? null);
		}
		case 'form': {
			const r = await db.prepare('SELECT name FROM forms WHERE id = ?').bind(source.formId).first<{ name: string }>();
			return startSourceText('form', r?.name ?? null);
		}
		case 'activation': {
			const r = await db.prepare('SELECT name FROM lists WHERE id = ?').bind(source.listId).first<{ name: string }>();
			return startSourceText('activation', r?.name ?? null);
		}
		default:
			return startSourceText(source.kind);
	}
}
