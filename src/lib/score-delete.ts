// #836: what depends on a score, in words, for the Settings → Scoring delete confirm. Universal (no
// server imports): the server collects it (`$lib/server/score-delete`, via `deleteImpact`), the page
// words it.

import { impactAutomationText, impactCampaignText, type DeleteImpact } from '$lib/delete-impact';

/** The confirm text for deleting a score: what depends on it and what will happen. */
export function scoreDeleteConfirm(name: string, usage: DeleteImpact | null | undefined): string {
	const lines = [`Delete the score "${name}" and every point it holds? This can't be undone.`];
	if (!usage) return lines.join('\n');
	if (usage.segments.length) {
		lines.push('', `Segments that use it (their score conditions will match nobody): ${usage.segments.map((s) => s.name).join(', ')}`);
	}
	if (usage.automations.length) lines.push('', `Automations that use it: ${usage.automations.map(impactAutomationText).join('; ')}`);
	if (usage.campaigns.length) lines.push('', `Campaigns that use it: ${usage.campaigns.map(impactCampaignText).join('; ')}`);
	const saved = usage.reports.filter((r) => !r.key);
	const pinned = usage.reports.filter((r) => r.key);
	if (saved.length) lines.push('', `Reports that use it: ${saved.map((r) => r.name).join(', ')}`);
	if (pinned.length) lines.push('', `Pinned reports that show it (they will be unpinned): ${pinned.map((r) => r.name).join(', ')}`);
	return lines.join('\n');
}
