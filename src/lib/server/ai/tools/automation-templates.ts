// #812: the automation template gallery for the assistant. A read tool to suggest one
// (list_automation_templates) and an approve-tier write that creates a DRAFT from one
// (create_automation_from_template): the card shows exactly what Approve creates (built from the
// requested settings: the template, every setting, the tags and date fields it creates, what
// starts it and each step with the real names, what is left to finish) and the user approves
// first. It never activates, never enrolls and sends nothing; Undo deletes the draft (and the
// tags it created) while untouched, like build_automation's.

import { TEMPLATES, templateByKey } from '$lib/automation-templates';
import { createDraftFromTemplate, planFromTemplate, templateDefaultFrom, templateDetail, templateSummary, type TemplatePlan } from '../../automation-templates';
import { readSpec, type Actor } from '../../automation-write';
import { undoCreated, type CreatedAfter } from './write-automations';
import { ToolInputError, type Tool, type ToolContext } from './types';

const actorOf = (ctx: ToolContext): Actor => ({ kind: 'assistant', id: ctx.user.id });

function templateArg(input: Record<string, unknown>) {
	const t = templateByKey(String(input.key ?? ''));
	if (!t) throw new ToolInputError(`No template “${String(input.key ?? '')}”. Call list_automation_templates for the keys.`);
	return t;
}

function settingsArg(input: Record<string, unknown>): Record<string, unknown> {
	const s = input.settings ?? {};
	if (!s || typeof s !== 'object' || Array.isArray(s)) throw new ToolInputError('"settings" must be an object.');
	return s as Record<string, unknown>;
}

function nameArg(input: Record<string, unknown>): string | null {
	if (input.name === undefined || input.name === null) return null;
	if (typeof input.name !== 'string') throw new ToolInputError('"name" must be text.');
	return input.name;
}

/** The approval card's lines: everything Approve creates, with the real names. */
export function planCardNotes(p: TemplatePlan): string[] {
	return [
		`Template: ${p.template.name}`,
		...p.settings.map((l) => `Setting: ${l}`),
		...(p.new_tags.length ? [`New tags created: ${p.new_tags.map((n) => `“${n}”`).join(', ')}`] : ['New tags created: none']),
		...(p.new_fields.length ? [`New date fields created: ${p.new_fields.map((n) => `“${n}”`).join(', ')}`] : []),
		...(p.starts_when.length ? p.starts_when.map((l) => `Starts when: ${l}`) : ['Starts when: only when someone is enrolled by hand']),
		`Re-entry: ${p.reentry}`,
		...p.exit_goals.map((g) => `Ends early when: ${g}`),
		...p.outline,
		...p.to_finish.map((l) => `To finish: ${l}`),
		'Created as a draft. Review, finish and activate it in Automations.'
	];
}

export const automationTemplateTools: Tool[] = [
	{
		name: 'list_automation_templates',
		tier: 'read',
		description:
			'The automation template gallery (Automations → Templates): ready-made flows such as an engagement lifecycle (Engaged / Stale / Disengaged tags), a welcome series, lead magnet delivery, inquiry follow-up, call booked, proposal follow-up, onboarding, after the project, win-back, re-engage, event or webinar, and list clean-up. Without `key`: every template (key, name, summary, step count, what starts it, settings). With `key`: one in full (the flow in words, what it needs, what is left to finish, each setting with this install\'s default and choices). Suggest one when it fits, then create_automation_from_template.',
		input_schema: { type: 'object', properties: { key: { type: 'string', description: 'A template key for the full detail.' } } },
		summarize: (input) => (input.key ? String(input.key) : 'all templates'),
		handler: async (ctx, input) => {
			if (input.key) return templateDetail(ctx.db, templateArg(input), { userId: ctx.user.id, choices: true, people: true });
			return { templates: TEMPLATES.map(templateSummary) };
		}
	},
	{
		name: 'create_automation_from_template',
		tier: 'approve',
		description:
			'Create a DRAFT automation from a template (list_automation_templates). settings = { <setting key>: value }: left out = the default; days / hours / ids are whole numbers, tags / times / choices / date field keys are text, null = choose later; "me" for a team member = the user. An unknown key or a wrong type is refused. The user approves on a card first. It is created as a draft — never activated, nobody enrolled, nothing sent; missing tags are created. Steps the user must finish (links, the starter copy) are marked unfinished, so it can only be activated in the app once they are done.',
		input_schema: {
			type: 'object',
			properties: {
				key: { type: 'string' },
				settings: { type: 'object', additionalProperties: true },
				name: { type: 'string', description: 'The draft’s name (default: the template’s).' }
			},
			required: ['key']
		},
		summarize: (input) => String(input.key ?? ''),
		plan: async (ctx, input) => {
			const t = templateArg(input);
			const r = await planFromTemplate(ctx.db, t.key, settingsArg(input), {
				userId: ctx.user.id,
				name: nameArg(input),
				defaultFrom: await templateDefaultFrom(ctx.db, ctx.envFrom)
			});
			if (!r.ok) throw new ToolInputError(`Nothing was created: ${r.error}`);
			const steps = r.plan.outline.filter((l) => /^\s*\d+\./.test(l)).length;
			return {
				count: 0,
				sample: [],
				summary: `Create draft automation “${r.plan.name}” from the template “${t.name}” · ${steps} steps`,
				notes: planCardNotes(r.plan)
			};
		},
		apply: async (ctx, input) => {
			const t = templateArg(input);
			const r = await createDraftFromTemplate(ctx.db, t.key, settingsArg(input), actorOf(ctx), {
				defaultFrom: await templateDefaultFrom(ctx.db, ctx.envFrom),
				userId: ctx.user.id,
				name: nameArg(input)
			});
			if (!r.ok) throw new ToolInputError(`Nothing was created: ${r.error}`);
			const id = r.data.automation_id;
			const snapshot = await readSpec(ctx.db, id);
			const notes = [
				...(r.data.created_tags.length ? [`New tags created: ${r.data.created_tags.map((n) => `“${n}”`).join(', ')}`] : []),
				...(r.data.created_fields.length ? [`New date fields created: ${r.data.created_fields.map((n) => `“${n}”`).join(', ')}`] : []),
				...r.data.to_finish.map((l) => `To finish: ${l}`),
				'Review, finish and activate it in Automations.'
			];
			return {
				summary: `Created draft automation “${r.data.name}” from the template “${t.name}”`,
				before: null,
				after: { automation_id: id, snapshot: snapshot.ok ? JSON.stringify(snapshot.data) : undefined, created_tags: r.data.created_tag_rows } satisfies CreatedAfter,
				url: `${ctx.baseUrl}/automations/${id}`,
				notes,
				result: {
					automation_id: id,
					status: 'draft',
					to_finish: r.data.to_finish,
					warnings: r.data.warnings,
					next: 'Tell the user what is left to finish, then to activate it in Automations (Open automation). You cannot activate it.'
				}
			};
		},
		undo: (ctx, _before, after) => undoCreated(ctx, after)
	}
];
