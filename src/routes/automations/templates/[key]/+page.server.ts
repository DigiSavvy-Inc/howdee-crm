import { error, fail, type Actions } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { getDB } from '$lib/server/db';
import { reentryText, templateByKey, templateNeeds, templateStepCount, type TemplateValues } from '$lib/automation-templates';
import { createDraftFromTemplate, planFromTemplate, settingsView, templateDefaultFrom, templateInstall, NO_ADDER_WARNING } from '$lib/server/automation-templates';
import { sendingSetupMissing } from '$lib/server/mail/configured';

// #812: one template — the flow in plain words, what it needs (and whether this install has it),
// what to know once it is on, and "Use this template" (the settings, then a draft). Nothing is
// activated or enrolled.
export const load: PageServerLoad = async (event) => {
	const t = templateByKey(event.params.key);
	if (!t) throw error(404, 'No such template.');
	const db = getDB(event);
	const userId = event.locals?.user?.id ?? null;
	const inst = await templateInstall(db);
	const settings = settingsView(t, inst, userId);
	const values: TemplateValues = Object.fromEntries(settings.map((s) => [s.key, s.value]));
	// The steps in words and what is left to finish: the template with this install's defaults.
	const plan = await planFromTemplate(db, t.key, {}, { userId, install: inst });

	const existingTags = new Set(inst.groups.filter((g) => g.kind === 'tag').map((g) => g.name.toLowerCase()));
	const sendingMissing = await sendingSetupMissing(db, event.platform?.env);
	const sites = await db.prepare('SELECT COUNT(*) AS n FROM tracking_sites WHERE enabled = 1').first<{ n: number }>();
	const counts: Record<string, number> = {
		group: inst.groups.length,
		form: inst.forms.length,
		stage: inst.stages.length,
		date_field: inst.dateFields.length,
		user: inst.users.filter((u) => u.verified).length
	};
	const needs = templateNeeds(t).map((n) => {
		let status: string;
		let ok = true;
		if (n.kind === 'tag') {
			const v = String(values[n.setting ?? ''] ?? '');
			ok = existingTags.has(v.toLowerCase());
			status = ok ? 'Exists' : 'Created for you';
		} else if (n.kind === 'sending') {
			ok = !sendingMissing;
			status = ok ? 'Set up' : 'Not set up yet (Settings → Sending)';
		} else if (n.kind === 'site') {
			ok = (sites?.n ?? 0) > 0;
			status = ok ? 'Set up' : 'Not set up (Settings → Tracking)';
		} else if (n.kind === 'finish') {
			ok = false;
			status = 'You add this after creating the draft';
		} else if (n.kind === 'date_field') {
			ok = (counts.date_field ?? 0) > 0;
			status = ok ? `${counts.date_field} to choose from` : 'Created for you';
		} else {
			ok = (counts[n.kind] ?? 0) > 0;
			status = ok ? `${counts[n.kind]} to choose from` : 'None yet: create one first, or finish it later';
		}
		return { ...n, ok, status };
	});

	return {
		template: { key: t.key, name: t.name, summary: t.summary, about: t.about, companion: t.companion ?? null, steps: templateStepCount(t), afterOn: t.after_on ?? [] },
		startsWhen: plan.ok ? plan.plan.starts_when : [],
		reentry: reentryText(t, values),
		exitGoals: plan.ok ? plan.plan.exit_goals : [],
		outline: plan.ok ? plan.plan.outline : [],
		toFinish: plan.ok ? plan.plan.to_finish : [],
		needs,
		settings,
		timezone: inst.timezone,
		// The tag names some automation's tag step adds (for the "will not start" warning).
		addedTags: [...inst.adders],
		noAdderWarning: NO_ADDER_WARNING
	};
};

export const actions: Actions = {
	use: async (event) => {
		const db = getDB(event);
		const data = await event.request.formData();
		const raw: Record<string, unknown> = {};
		for (const [k, v] of data.entries()) if (k.startsWith('s_')) raw[k.slice(2)] = String(v);
		const env = event.platform?.env as Record<string, string> | undefined;
		const r = await createDraftFromTemplate(db, event.params.key ?? '', raw, { kind: 'user', id: event.locals?.user?.id ?? null }, {
			defaultFrom: await templateDefaultFrom(db, env?.POSTMARK_FROM),
			userId: event.locals?.user?.id ?? null,
			name: String(data.get('name') ?? ''),
			form: true
		});
		if (!r.ok) return fail(r.status, { error: r.error });
		return { created: r.data };
	}
};
