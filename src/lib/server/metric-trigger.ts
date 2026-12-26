// #170: the "Company metric crossed" automation trigger. Separate from ./company-metrics
// because it enrolls through the engine (./automations imports company-metrics for the
// Condition step — keeping this here avoids an import cycle).

import { TRIGGER_METRICS, crossed, type CrossDirection } from '$lib/company-metrics';
import { keepStarts, startOrKeep } from './start-safe';
import { liveTriggersOfType } from './automation-triggers';

const TRIGGER_KEYS = TRIGGER_METRICS.map((m) => m.key);

export type CrossingSummary = { crossings: number; enrolled: number };

/**
 * Run after every integration sync (runProviderSync): for each active `company_metric`
 * automation, find companies whose value crossed the threshold since the previous sync's
 * snapshot (company_metrics_prev) and enroll their contacts (enroll() skips unsubscribed and
 * already-enrolled contacts, so overlapping crossings can't double-enroll). Then snapshot the
 * current values. A company with no snapshot yet is a baseline — nothing fires for it.
 */
export async function evaluateMetricCrossings(db: D1Database): Promise<CrossingSummary> {
	const summary: CrossingSummary = { crossings: 0, enrolled: 0 };
	const current = await db
		.prepare(
			`SELECT m.company_id, ${TRIGGER_KEYS.map((k) => `m.${k}`).join(', ')}, p.metrics AS prev
			 FROM company_metrics m LEFT JOIN company_metrics_prev p ON p.company_id = m.company_id`
		)
		.all<Record<string, number | null> & { company_id: number; prev: string | null }>();

	// #805: one row per "Company metric" trigger (an automation may have several).
	const autos = {
		results: (await liveTriggersOfType(db, 'company_metric')).map((t) => ({
			id: t.automation_id,
			trigger_id: t.id,
			status: t.status,
			trigger_metric: t.trigger_metric,
			trigger_direction: t.trigger_direction,
			trigger_threshold: t.trigger_threshold
		}))
	};

	// #886: every crossing and its contacts are read before anybody is started. A failed read here
	// starts nobody and leaves the snapshot as it was, so the next sync finds the same crossings.
	const starts: { a: (typeof autos.results)[number]; contacts: number[] }[] = [];
	for (const a of autos.results) {
		if (!a.trigger_metric || !TRIGGER_KEYS.includes(a.trigger_metric) || a.trigger_threshold === null) continue;
		const dir: CrossDirection = a.trigger_direction === 'below' ? 'below' : 'above';
		for (const row of current.results) {
			if (!row.prev) continue;
			let prev: Record<string, number | null> = {};
			try {
				prev = JSON.parse(row.prev) ?? {};
			} catch {
				continue;
			}
			if (!crossed(prev[a.trigger_metric], row[a.trigger_metric], dir, a.trigger_threshold)) continue;
			summary.crossings++;
			const contacts = await db
				.prepare('SELECT id FROM contacts WHERE company_id = ? ORDER BY id')
				.bind(row.company_id)
				.all<{ id: number }>();
			starts.push({ a, contacts: contacts.results.map((c) => c.id) });
		}
	}
	// One automation that fails keeps its starts as pending starts; the others go on.
	for (const { a, contacts } of starts) {
		// #397: a paused automation records the contacts (offered on resume), never enrolls.
		if (a.status === 'paused') await keepStarts(db, a.id, contacts, 'company_metric', a.trigger_id);
		else summary.enrolled += (await startOrKeep(db, a.id, contacts, { trigger: { id: a.trigger_id, type: 'company_metric' } }, 'company_metric')).enrolled;
	}

	const upsert = db.prepare(
		`INSERT INTO company_metrics_prev (company_id, metrics, captured_at) VALUES (?, ?, datetime('now'))
		 ON CONFLICT(company_id) DO UPDATE SET metrics = excluded.metrics, captured_at = excluded.captured_at`
	);
	const stmts = current.results.map((row) => {
		const snap: Record<string, number | null> = {};
		for (const k of TRIGGER_KEYS) snap[k] = row[k] ?? null;
		return upsert.bind(row.company_id, JSON.stringify(snap));
	});
	for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
	return summary;
}
