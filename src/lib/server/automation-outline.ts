// The whole flow of an automation spec as indented lines, in plain words: the start triggers,
// then each step (number, wait, what it does) with the YES / NO lanes of a branch or a wait under
// it. Used by the assistant's plan and applied cards (#346) and (#812) the template gallery, its
// API and the assistant's template card. Read-only.

import { notifyTitle, updateFieldTitle, webhookTitle } from '$lib/automation-actions';
import { notifyPeople } from './automation-action-config';
import { triggerSummary, triggersSummary, type TriggerRowFields } from '$lib/automation-trigger';
import { isEngagementKind } from '$lib/engagement-trigger';
import { STANDARD_WATCH_FIELDS } from '$lib/contact-triggers';
import { triggerEmailNames } from './engagement-trigger-read';
import { ruleText, tierActionTitle } from '$lib/automation-action-labels';
import { waitLaneLabels, waitText as flowWaitText } from '$lib/automation-flow';
import { specHasLanes, specTriggers, walkSpec, type ActionSpec, type AutomationSpec, type BranchCondition, type StepSpec } from '$lib/automation-spec';
import { fieldsTagChanges, tagChangesText } from '$lib/automation-tags';

type Named = { id: number; name: string; kind?: string };

export function waitText(sec: number): string {
	if (!sec) return 'no wait';
	const d = Math.floor(sec / 86400);
	const h = Math.floor((sec % 86400) / 3600);
	const m = Math.floor((sec % 3600) / 60);
	const part = (n: number, unit: string) => (n ? `${n} ${unit}${n === 1 ? '' : 's'}` : '');
	return [part(d, 'day'), part(h, 'hour'), part(m, 'minute')].filter(Boolean).join(' ');
}

type Names = { lists: Map<number, Named>; stages: Map<number, string>; sites: Map<number, string>; automations: Map<number, string> };

async function namesFor(db: D1Database, ids: { lists: number[]; stages: number[]; sites: number[]; automations: number[] }): Promise<Names> {
	const load = async (sql: string, list: number[]) =>
		list.length ? (await db.prepare(sql).bind(JSON.stringify([...new Set(list)])).all<Named>()).results : [];
	const [lists, stages, sites, automations] = await Promise.all([
		load('SELECT id, name, kind FROM lists WHERE id IN (SELECT value FROM json_each(?))', ids.lists),
		load('SELECT id, name FROM pipeline_stages WHERE id IN (SELECT value FROM json_each(?))', ids.stages),
		load('SELECT id, name FROM tracking_sites WHERE id IN (SELECT value FROM json_each(?))', ids.sites),
		load('SELECT id, name FROM automations WHERE id IN (SELECT value FROM json_each(?))', ids.automations)
	]);
	return {
		lists: new Map(lists.map((l) => [l.id, l])),
		stages: new Map(stages.map((s) => [s.id, s.name])),
		sites: new Map(sites.map((s) => [s.id, s.name])),
		automations: new Map(automations.map((a) => [a.id, a.name]))
	};
}

/** #805: a flow with no start trigger reads as manual on the plan card. */
const MANUAL_ROW: TriggerRowFields = {
	trigger_type: 'manual',
	trigger_list_id: null,
	trigger_metric: null,
	trigger_direction: null,
	trigger_threshold: null,
	trigger_site_id: null,
	trigger_path_op: null,
	trigger_path: null,
	trigger_cooldown_hours: null,
	trigger_stage_id: null,
	trigger_config: null
};

function stepTitle(s: StepSpec, fieldLabel?: (key: string) => string | undefined): string {
	if (s.type === 'email') return `Email “${s.subject ?? ''}”`;
	if (s.type === 'tag') return tagChangesText(fieldsTagChanges(s)); // #807
	if (s.type === 'end') return 'End';
	if (s.type === 'branch') return 'Condition';
	// #625; #812: a date field wait names the field by its label.
	if (s.type === 'wait') return flowWaitText(s.wait ?? null, { fieldLabel: s.wait?.mode === 'field_date' ? (fieldLabel?.(s.wait.field ?? '') ?? null) : null });
	return 'Action';
}

/**
 * The whole flow as indented lines: the trigger, then each step (number, wait, what it does),
 * a branch's YES / NO lanes under it. For the plan card and the applied card.
 */
export async function outlineLines(db: D1Database, spec: AutomationSpec, opts: { people?: boolean } = {}): Promise<string[]> {
	const all = walkSpec(spec.steps);
	const ids = { lists: [] as number[], stages: [] as number[], sites: [] as number[], automations: [] as number[] };
	const triggers = specTriggers(spec).map((x) => x.trigger); // #805
	for (const t of triggers) {
		if (t.list_id) ids.lists.push(Number(t.list_id));
		if (t.stage_id) ids.stages.push(Number(t.stage_id));
		if (t.site_id) ids.sites.push(Number(t.site_id));
	}
	for (const { step } of all) {
		const c = step.condition;
		if (c?.list_id) ids.lists.push(Number(c.list_id));
		if (c?.stage_id) ids.stages.push(Number(c.stage_id));
		for (const r of c?.rules ?? []) {
			if (r.field === 'list' && Number(r.value)) ids.lists.push(Number(r.value));
			if (r.field === 'pipeline_stage' && Number(r.value)) ids.stages.push(Number(r.value));
		}
		const a = step.action;
		if (a?.automation_id) ids.automations.push(Number(a.automation_id));
		if (a?.stage_id) ids.stages.push(Number(a.stage_id));
		if (a?.only_from_stage_id) ids.stages.push(Number(a.only_from_stage_id));
	}
	const names = await namesFor(db, ids);

	// Step numbers in depth-first order (the order readSpec numbers refs in).
	const number = new Map<StepSpec, number>();
	const byRef = new Map<string, number>();
	const titles = new Map<number, string>();
	all.forEach(({ step }, i) => {
		number.set(step, i + 1);
		titles.set(i + 1, `${i + 1}. ${stepTitle(step)}`);
		if (step.ref) byRef.set(step.ref, i + 1);
	});
	const stepName = (ref: string | null | undefined) => (ref && byRef.has(ref) ? `«${titles.get(byRef.get(ref)!)}»` : '«(choose a step)»');
	const stage = (id: number | null | undefined) => (id ? (names.stages.get(Number(id)) ?? `#${id}`) : '(choose a stage)');

	const condText = (c: BranchCondition | undefined): string => {
		if (!c) return 'has tag “”';
		if (c.kind === 'rules') {
			const rules = (c.rules ?? []).map((r) => {
				const rule = { ...r };
				if ((r.field === 'step_opened' || r.field === 'step_clicked') && byRef.has(String(r.value ?? ''))) rule.value = String(byRef.get(String(r.value)));
				return ruleText(rule, {
					list: (id) => names.lists.get(id)?.name,
					stage: (id) => names.stages.get(id),
					step: (n) => titles.get(n)
				});
			});
			return rules.join(c.match === 'any' ? ' OR ' : ' AND ');
		}
		const name = c.name ?? '';
		switch (c.kind) {
			case 'tag':
				return `has tag “${name}”`;
			case 'no-tag':
				return `does not have tag “${name}”`;
			case 'field-exists':
				return `field “${name}” is set`;
			case 'field-not-exists':
				return `field “${name}” is empty`;
			case 'field-eq':
				return `field “${name}” = “${c.value ?? ''}”`;
			case 'field-contains':
				return `field “${name}” contains “${c.value ?? ''}”`;
			case 'field-not-contains':
				return `field “${name}” does not contain “${c.value ?? ''}”`;
			case 'list-member': {
				const l = c.list_id ? names.lists.get(Number(c.list_id)) : null;
				return `is in ${l ? `${l.kind} “${l.name}”` : '(choose a list)'}`;
			}
			case 'opened':
				return `opened ${stepName(c.step_ref)}`;
			case 'clicked':
				return `clicked ${stepName(c.step_ref)}`;
			case 'split':
				return `random split, ${Math.min(100, Math.max(0, Math.floor(Number(c.pct) || 50)))}% to YES`;
			case 'company-metric':
				return `company ${c.metric ?? ''} ${c.op ?? ''} ${c.value ?? ''}`;
			case 'visited': {
				const days = Number(c.days) > 0 ? ` in the last ${c.days} days` : '';
				return c.mode === 'event' ? `did «${name}»${days}` : `visited a page containing “${name}”${days}`;
			}
			case 'pipeline-stage':
				return c.mode === 'any' ? 'is in the pipeline' : c.mode === 'none' ? 'is not in the pipeline' : `is in pipeline stage “${stage(c.stage_id)}”`;
			default:
				return String(c.kind);
		}
	};

	// #810: every notify address in full (team or not) and field labels, read once.
	// #812: `people: false` (a template's outline for an API key without that scope) names no one.
	const people = opts.people === false ? undefined : await notifyPeople(db);
	const fieldInfo = new Map(
		(await db.prepare('SELECT key, label, archived_at FROM custom_fields').all<{ key: string; label: string; archived_at: string | null }>()).results.map((f) => [f.key, f])
	);
	const actionText = (a: ActionSpec | undefined): string => {
		const auto = (id: number | null | undefined) => (id ? `“${names.automations.get(Number(id)) ?? `#${id}`}”` : '(choose an automation)');
		switch (a?.kind) {
			case 'end_automation':
				return `End automation ${auto(a.automation_id)}`;
			case 'end_all_automations':
				return 'End all other automations';
			case 'goto_step':
				return `Go to ${stepName(a.step_ref)}`;
			case 'pipeline_move':
				return `Move to pipeline stage “${stage(a.stage_id)}”${a.only_from_stage_id ? ` (only from “${stage(a.only_from_stage_id)}”)` : ''}`;
			case 'pipeline_remove':
				return 'Remove from pipeline';
			case 'set_tier':
				return tierActionTitle(a.tier, a.days);
			case 'adjust_score': // #467
				return `Adjust score #${a.score_id ?? '?'} by ${(a.points ?? 0) > 0 ? '+' : ''}${a.points ?? 0}${a.expires_days ? ` (expires in ${a.expires_days} days)` : ''}`;
			case 'notify': // #810: "the team" only when every address is a team member's
				return a.notify ? (people ? notifyTitle(a.notify, people, Infinity) : `Notify a team member · ${a.notify.subject}`) : 'Notify someone';
			case 'update_field': {
				const f = a.update_field ? fieldInfo.get(a.update_field.field) : undefined;
				return updateFieldTitle(a.update_field ?? null, f?.label ?? null, !!f?.archived_at);
			}
			case 'webhook':
				return a.id ? `Send a webhook (step ${a.id}, unchanged)` : webhookTitle(a.webhook ?? null);
			default:
				return `Start automation ${auto(a?.automation_id)}`;
		}
	};

	const lines: string[] = [];
	const lists = [...names.lists.values()].map((l) => ({ id: l.id, name: l.name, kind: l.kind ?? 'list' }));
	const rows = triggers.map((t) => ({
		trigger_type: t.type,
		trigger_list_id: t.list_id ?? null,
		trigger_metric: t.metric ?? null,
		trigger_direction: t.direction ?? null,
		trigger_threshold: t.threshold ?? null,
		trigger_site_id: t.site_id ?? null,
		trigger_path_op: t.path_op ?? null,
		trigger_path: t.path ?? null,
		trigger_cooldown_hours: t.cooldown_hours ?? null,
		trigger_stage_id: t.stage_id ?? null,
		// #412: the engagement kinds' fields, as stored. #808: the contact triggers too, and "Count
		// only real people" as a new trigger stores it (on unless the spec says false).
		trigger_config:
			t.type === 'site_visit'
				? JSON.stringify({ real_people: t.real_people !== false })
				: isEngagementKind(t.type) || t.type === 'site_activity'
					? JSON.stringify({ ...t, real_people: t.real_people ?? (t.type === 'email_opened' ? t.ignore_proxy_opens !== false : true) })
					: t.type === 'subscription_changed' ||
						  t.type === 'score_changed' ||
						  t.type === 'form_submitted' ||
						  t.type === 'contact_added' ||
						  t.type === 'replied' ||
						  t.type === 'field_changed' ||
						  t.type === 'date_arrives'
						? JSON.stringify(t)
						: null
	}));
	// #808: field labels for "Field changes" / "Date arrives" (custom fields; the standard ones
	// carry their own label).
	const fieldKeys = triggers.map((t) => (t.type === 'field_changed' || t.type === 'date_arrives' ? String(t.field ?? '') : '')).filter(Boolean);
	const fields = [
		...STANDARD_WATCH_FIELDS.map((f) => ({ key: f.key, label: f.label })),
		...(fieldKeys.length
			? (
					await db
						.prepare('SELECT key, label FROM custom_fields WHERE key IN (SELECT value FROM json_each(?))')
						.bind(JSON.stringify(fieldKeys))
						.all<{ key: string; label: string }>()
				).results
			: [])
	];
	const ctx = {
		lists,
		sites: [...names.sites].map(([id, name]) => ({ id, name })),
		stages: [...names.stages].map(([id, name]) => ({ id, name })),
		emails: await triggerEmailNames(db, rows),
		fields
	};
	// #805: one line for one trigger (as before); several are joined with "or".
	lines.push(
		rows.length > 1
			? `Starts when: ${triggersSummary(rows, spec.reentry ?? 'once', ctx, rows.length)}`
			: `Trigger: ${triggerSummary({ ...(rows[0] ?? MANUAL_ROW), reentry: spec.reentry ?? 'once' }, ctx)}`
	);
	// #808: say so when a trigger counts machines too ("Count only real people" off).
	const machines = triggers.filter(
		(t) =>
			['email_clicked', 'site_visit', 'site_activity', 'email_opened'].includes(t.type) &&
			(t.real_people === false || (t.type === 'email_opened' && t.real_people === undefined && t.ignore_proxy_opens === false))
	);
	for (const t of machines) {
		const what = t.type === 'email_opened' ? 'automatic opens' : t.type === 'email_clicked' ? 'security scanner clicks' : 'page views right after a security scanner';
		lines.push(`  Count only real people is off for “${triggerSummary({ ...rows[triggers.indexOf(t)], reentry: spec.reentry ?? 'once' }, ctx)}”: ${what} count too.`);
	}
	const pad = (level: number) => '  '.repeat(level);
	const lane = (steps: StepSpec[] | undefined, level: number) => {
		for (const s of steps ?? []) {
			const wait = s.wait_seconds ? `Wait ${waitText(s.wait_seconds)}${s.weekday_only ? ' (weekdays)' : ''} → ` : '';
			const what =
				s.type === 'branch'
					? `If ${condText(s.condition)}?`
					: s.type === 'action'
						? actionText(s.action)
						: s.type === 'wait' && s.wait?.mode === 'rules' && s.wait.rules
							? flowWaitText(s.wait, { rulesText: condText({ kind: 'rules', match: s.wait.rules.match, rules: s.wait.rules.rules }) })
							: stepTitle(s, (k) => fieldInfo.get(k)?.label);
			lines.push(`${pad(level)}${number.get(s)}. ${wait}${what}`);
			if (specHasLanes(s)) {
				for (const l of ['yes', 'no'] as const) {
					lines.push(`${pad(level + 1)}${s.type === 'wait' ? waitLaneLabels(s.wait)[l].toUpperCase() : l.toUpperCase()}:`);
					if (!s[l]?.length) lines.push(`${pad(level + 2)}(continues below)`);
					lane(s[l], level + 2);
				}
			}
		}
	};
	lane(spec.steps, 0);
	return lines;
}

