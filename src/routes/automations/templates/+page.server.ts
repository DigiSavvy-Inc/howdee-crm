import type { PageServerLoad } from './$types';
import { TEMPLATES, templateStepCount } from '$lib/automation-templates';

// #812: Automations → Templates, the gallery. One card per template file.
export const load: PageServerLoad = async () => {
	return {
		templates: TEMPLATES.map((t) => ({
			key: t.key,
			name: t.name,
			summary: t.summary,
			companion: t.companion ?? null,
			steps: templateStepCount(t)
		}))
	};
};
