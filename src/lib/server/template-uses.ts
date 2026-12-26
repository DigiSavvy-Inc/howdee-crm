// #905: what uses each template, for the delete question (`$lib/delete-question`). Read-only.
import type { TemplateUse } from '$lib/delete-question';

/** Per template id: drafts and scheduled campaigns that started from it, and whether the newsletter
 *  archive is set to it. Templates nothing uses are left out. Nothing else points at a template:
 *  automation steps, forms and test sends hold their own content. */
export async function templateUses(db: D1Database): Promise<Record<number, TemplateUse>> {
	const [campaigns, archive] = await db.batch([
		db.prepare(
			`SELECT template_id AS id, SUM(status = 'draft') AS drafts, SUM(status = 'scheduled') AS scheduled,
			        (SELECT t.kind = 'html' FROM templates t WHERE t.id = template_id) AS html
			 FROM campaigns WHERE template_id IS NOT NULL AND status IN ('draft', 'scheduled') GROUP BY template_id`
		),
		db.prepare(`SELECT value FROM app_state WHERE key = 'archive_template_id'`)
	]);
	const out: Record<number, TemplateUse> = {};
	for (const r of campaigns.results as { id: number; drafts: number; scheduled: number; html: number | null }[]) {
		out[r.id] = { drafts: Number(r.drafts), scheduled: Number(r.scheduled), archive: false, ...(r.html ? { html: true } : {}) };
	}
	const archiveId = Number((archive.results[0] as { value: string | null } | undefined)?.value);
	if (Number.isInteger(archiveId) && archiveId > 0) {
		out[archiveId] = { ...(out[archiveId] ?? { drafts: 0, scheduled: 0 }), archive: true };
	}
	return out;
}
