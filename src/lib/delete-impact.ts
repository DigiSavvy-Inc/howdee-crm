// #836: what deleting a score, list, segment or tag would affect, in words. Universal (no server
// imports): the server collects it (`$lib/server/delete-impact`), the delete dialogs word it.

/** Where an automation uses the deleted thing (or a segment it breaks). */
export type ImpactPart = 'trigger' | 'conditions' | 'condition_step' | 'wait' | 'goal' | 'adjust';

export const IMPACT_PART_LABELS: Record<ImpactPart, string> = {
	trigger: 'start trigger',
	conditions: 'contact conditions',
	condition_step: 'Condition step',
	wait: 'wait step',
	goal: 'exit goal',
	adjust: 'Adjust score step'
};

export type ImpactAutomation = { id: number; name: string; status: string; parts: ImpactPart[] };
export type ImpactCampaign = { id: number; subject: string; status: string; mode: 'include' | 'exclude' };

export type DeleteImpact = {
	/** Rule-based segments that use it, directly or through another segment (they stop matching
	 *  the people that rule selected; a negative use of them matches nobody). */
	segments: { id: number; name: string }[];
	automations: ImpactAutomation[];
	/** Draft and scheduled campaigns whose audience includes or excludes an affected group. */
	campaigns: ImpactCampaign[];
	/** Saved reports whose filters use it; pinned built-in score reports (`key`). */
	reports: { id: number | null; key: string | null; name: string }[];
	/** Scores with a condition that uses it: that condition is frozen (awards and removes nothing).
	 *  `readers` = segments and automations that read the score. */
	scores: { id: number; name: string; readers: string[] }[];
	/** #886: forms whose conditions ("contact has tag", "is in list") use it: marked, they count as false. */
	forms?: { id: number; name: string }[];
};

export function emptyImpact(): DeleteImpact {
	return { segments: [], automations: [], campaigns: [], reports: [], scores: [] };
}

/** An automation the delete pauses: active, and any use but an Adjust score step. */
export function pausesOnImpact(a: Pick<ImpactAutomation, 'status' | 'parts'>): boolean {
	return a.status === 'active' && a.parts.some((p) => p !== 'adjust');
}

/** The typed "delete" gate: an active automation or a scheduled campaign depends on it. */
export function impactNeedsTyped(i: DeleteImpact): boolean {
	return i.automations.some(pausesOnImpact) || i.campaigns.some((c) => c.status === 'scheduled');
}

export function impactIsEmpty(i: DeleteImpact): boolean {
	return !i.segments.length && !i.automations.length && !i.campaigns.length && !i.reports.length && !(i.scores?.length ?? 0) && !(i.forms?.length ?? 0);
}

/** One line per affected campaign: "Spring sale (scheduled, excluded: will be held, not sent)". */
export function impactCampaignText(c: ImpactCampaign): string {
	const how = c.mode === 'exclude' ? 'excluded' : 'audience';
	const held = c.status === 'scheduled' ? ': will be held, not sent' : ': cannot be sent until fixed';
	return `${c.subject || '(no subject)'} (${c.status}, ${how}${held})`;
}

export function impactAutomationText(a: ImpactAutomation): string {
	const how = a.parts.map((p) => IMPACT_PART_LABELS[p]).join(', ');
	return `${a.name} (${how}${pausesOnImpact(a) ? '; will be paused' : ''})`;
}

/** Plain-text lines describing the impact (for a confirm message), empty when nothing depends on it. */
export function impactLines(i: DeleteImpact): string[] {
	const lines: string[] = [];
	if (i.segments.length) lines.push(`Segments that use it: ${i.segments.map((s) => s.name).join(', ')}`);
	if (i.automations.length) lines.push(`Automations that use it: ${i.automations.map(impactAutomationText).join('; ')}`);
	if (i.campaigns.length) lines.push(`Campaigns that use it: ${i.campaigns.map(impactCampaignText).join('; ')}`);
	if (i.reports.length) lines.push(`Reports that use it: ${i.reports.map((r) => r.name).join(', ')}`);
	for (const sc of i.scores ?? []) lines.push(impactScoreText(sc));
	if (i.forms?.length) lines.push(`Forms whose conditions use it (they will count as false): ${i.forms.map((f) => f.name).join(', ')}`);
	return lines;
}

/** "Lead score: a condition uses it and is frozen (read by: VIPs, Nurture)". */
export function impactScoreText(sc: DeleteImpact['scores'][number]): string {
	return `Score ${sc.name}: a condition uses it and is frozen (it awards and removes nothing)${sc.readers.length ? `; read by ${sc.readers.join(', ')}` : ''}`;
}

/** Shared refusal when the typed gate is missing. */
export const TYPED_DELETE_ERROR = 'Type “delete” to confirm.';

/** Several impacts as one (a multi-select delete), each item once. */
export function mergeImpacts(list: (DeleteImpact | null | undefined)[]): DeleteImpact {
	const out = emptyImpact();
	const segs = new Map<number, { id: number; name: string }>();
	const autos = new Map<number, ImpactAutomation>();
	const camps = new Map<number, ImpactCampaign>();
	const reps = new Map<string, DeleteImpact['reports'][number]>();
	const scs = new Map<number, DeleteImpact['scores'][number]>();
	const frm = new Map<number, { id: number; name: string }>();
	for (const i of list) {
		if (!i) continue;
		for (const s of i.segments) segs.set(s.id, s);
		for (const a of i.automations) {
			const prev = autos.get(a.id);
			autos.set(a.id, prev ? { ...a, parts: [...new Set([...prev.parts, ...a.parts])] } : a);
		}
		for (const c of i.campaigns) if (!camps.has(c.id) || c.mode === 'exclude') camps.set(c.id, c);
		for (const r of i.reports) reps.set(`${r.id ?? ''}:${r.key ?? ''}`, r);
		for (const sc of i.scores ?? []) scs.set(sc.id, sc);
		for (const f of i.forms ?? []) frm.set(f.id, f);
	}
	out.segments = [...segs.values()];
	out.automations = [...autos.values()];
	out.campaigns = [...camps.values()];
	out.reports = [...reps.values()];
	out.scores = [...scs.values()];
	if (frm.size) out.forms = [...frm.values()];
	return out;
}

/** Why a group stays: "sent to by 2 campaigns", "left out by 1 campaign", or both. `total` = campaigns
 *  whose audience names it, `leftOut` = of those, the ones that only leave it out. */
export function campaignUseText(total: number, leftOut = 0): string {
	const n = (k: number) => `${k} campaign${k === 1 ? '' : 's'}`;
	const sentTo = total - leftOut;
	return [sentTo > 0 ? `sent to by ${n(sentTo)}` : '', leftOut > 0 ? `left out by ${n(leftOut)}` : ''].filter(Boolean).join(' and ');
}
