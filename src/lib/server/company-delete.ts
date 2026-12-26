// #886: deleting a company without leaving rules that name it looking healthy. Lives outside
// companies.ts so that module keeps its small import graph (the rule walker is in groups-bulk).
//
// What names a company by id: `company_id` "is" rules (segments, scoring conditions, Condition
// steps, an automation's contact conditions, "until conditions are met" waits). After a delete
// such a rule can only match nobody (no contact is linked to a company that is gone), so it is
// marked `DELETED_COMPANY`: the rule editor shows "Deleted company", the segment is Broken rule
// (its sends are held), and the Condition step check names it. "Company is X" has no "not" form,
// so nothing becomes undecidable and no automation is paused.
// Nothing here sends, schedules, activates or enrolls.

import { DELETED_COMPANY } from '$lib/condition-rules';
import { changedMeanwhile, ruleMarkStatements, type StoredRule } from './groups-bulk';
import { deleteImpact } from './delete-impact';

function namesCompany(r: StoredRule, id: number): boolean {
	if (r.invalid || r.field !== 'company_id' || r.op !== 'is') return false;
	const v = typeof r.value === 'string' || typeof r.value === 'number' ? Number(String(r.value).trim()) : NaN;
	return v === id;
}

/** The segments and automations that name the company, in words, for the delete confirmation. */
export async function companyUsageLines(db: D1Database, id: number): Promise<string[]> {
	const impact = await deleteImpact(db, { companyIds: [id] });
	const lines: string[] = [];
	if (impact.segments.length) lines.push(`Segments that name it (they will match nobody and show a Broken rule): ${impact.segments.map((s) => s.name).join(', ')}`);
	if (impact.automations.length) lines.push(`Automations that name it (that condition will be false): ${impact.automations.map((a) => a.name).join(', ')}`);
	if (impact.reports.length) lines.push(`Reports that use it: ${impact.reports.map((r) => r.name).join(', ')}`);
	return lines;
}

/**
 * Delete a company and, in the same batch, mark every rule naming it. Linked contacts keep their
 * `company` text; `company_id` is nulled (as `deleteCompany`). A batch that fails because a marked
 * row was saved meanwhile is built again and tried once more; a final failure changes nothing and
 * returns false with `failed`.
 */
export async function deleteCompanyWithRules(db: D1Database, id: number): Promise<{ deleted: boolean; marked: number; failed?: string }> {
	for (let attempt = 1; ; attempt++) {
		const marks = await ruleMarkStatements(db, (r) => namesCompany(r, id), DELETED_COMPANY);
		const stmts = [
			...marks.stmts,
			db.prepare('UPDATE contacts SET company_id = NULL WHERE company_id = ?').bind(id),
			db.prepare('DELETE FROM company_repos WHERE company_id = ?').bind(id), // #169, also ON DELETE CASCADE
			db.prepare('DELETE FROM companies WHERE id = ?').bind(id)
		];
		try {
			const res = await db.batch(stmts);
			return { deleted: (res[res.length - 1].meta.changes ?? 0) > 0, marked: marks.segmentRules + marks.conditions };
		} catch (e) {
			const changed = await changedMeanwhile(db, marks.planned ?? []);
			if (changed.length && attempt < 2) continue;
			console.error('company delete failed:', e instanceof Error ? e.message : String(e));
			return { deleted: false, marked: 0, failed: 'The company was not deleted: something that names it was saved at the same moment. Try again.' };
		}
	}
}
