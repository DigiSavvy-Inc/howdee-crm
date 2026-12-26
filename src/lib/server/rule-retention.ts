// #886: how far back the records behind a "did not" rule go, and the save-time refusal of a
// window longer than that. Reads only. Nothing here sends, schedules, activates or enrolls.
//
// "Did not submit form X in the last N days" and "site event / page NOT in the last N days" are
// true for everyone whose activity was deleted by retention: a form keeps its submissions for its
// own retention setting (`forms.retention_days`; `forms.pruned_before` once a prune ran), and site
// events are kept 180 days (`SITE_EVENTS_MAX_AGE_DAYS`). A window longer than that would match
// people who did act, so saving one is refused. A blank window ("ever") is allowed and means "as
// far back as records go"; the rule editor says so beside the rule (`ruleRetentionDays`).

import { SITE_EVENTS_MAX_AGE_DAYS } from './site-tracking';
import { formRetentionNote, siteRetentionNote, type RuleRetention } from '$lib/rule-retention';

export type { RuleRetention };

const DAY_MS = 86_400_000;

/** One read: every form's records window, and the shortest of them ("any form"). #886: "any form"
 *  only counts forms that are published, hold submissions or have had some deleted: a draft or an
 *  archived form nobody ever filled in takes nothing away from "did not submit any form". */
export async function loadRuleRetention(db: D1Database, now: Date = new Date()): Promise<RuleRetention> {
	const forms: Record<string, number> = {};
	let anyForm: number | null = null;
	try {
		const rows = await db
			.prepare(
				`SELECT f.id, f.retention_days, f.pruned_before,
					(f.status = 'published' OR f.pruned_before IS NOT NULL OR EXISTS (SELECT 1 FROM form_submissions s WHERE s.form_id = f.id)) AS counts
				 FROM forms f`
			)
			.all<{ id: number; retention_days: number | null; pruned_before: string | null; counts: number }>();
		for (const f of rows.results) {
			let days = Number.isInteger(f.retention_days) && (f.retention_days ?? 0) > 0 ? (f.retention_days as number) : 365;
			// Raised after a prune: the records still only go back to that prune.
			const cut = f.pruned_before ? Date.parse(f.pruned_before.replace(' ', 'T') + (f.pruned_before.endsWith('Z') ? '' : 'Z')) : NaN;
			if (Number.isFinite(cut)) days = Math.max(1, Math.min(days, Math.floor((now.getTime() - cut) / DAY_MS)));
			forms[String(f.id)] = days;
			if (f.counts) anyForm = anyForm === null ? days : Math.min(anyForm, days);
		}
	} catch {
		// before the forms tables exist: no form records at all, no limit to state
	}
	return { forms, anyForm, site: SITE_EVENTS_MAX_AGE_DAYS };
}

function text(v: unknown): string {
	return typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : '';
}

/**
 * The first rule of `rules` whose "did not" window is longer than its records go back, worded
 * ("Condition 2: ..."), or null. `noun` = "Condition" (segments) or "Rule" (automations).
 */
export function retentionProblem(rules: readonly unknown[], retention: RuleRetention, noun = 'Condition'): string | null {
	for (let i = 0; i < rules.length; i++) {
		const r = rules[i];
		if (!r || typeof r !== 'object') continue;
		const o = r as { field?: unknown; op?: unknown; value?: unknown; value2?: unknown; invalid?: unknown };
		if (o.invalid) continue;
		if (o.field === 'form_submitted' && o.op === 'no') {
			const days = Number(text(o.value2));
			const formId = text(o.value);
			const limit = formId ? (retention.forms[formId] ?? null) : retention.anyForm;
			if (limit !== null && Number.isInteger(days) && days > limit) return `${noun} ${i + 1}: ${formRetentionNote(limit)} Use ${limit} days or fewer.`;
		}
		if ((o.field === 'event' || o.field === 'visited') && o.op === 'not') {
			const days = Number(text(o.value2));
			if (Number.isInteger(days) && days > retention.site) return `${noun} ${i + 1}: ${siteRetentionNote(retention.site)} Use ${retention.site} days or fewer.`;
		}
	}
	return null;
}

/** `retentionProblem` with its own read (save paths). */
export async function retentionProblemIn(db: D1Database, rules: readonly unknown[], noun = 'Condition'): Promise<string | null> {
	const needs = rules.some((r) => {
		const o = r && typeof r === 'object' ? (r as { field?: unknown; op?: unknown }) : null;
		return !!o && ((o.field === 'form_submitted' && o.op === 'no') || ((o.field === 'event' || o.field === 'visited') && o.op === 'not'));
	});
	return needs ? retentionProblem(rules, await loadRuleRetention(db), noun) : null;
}
