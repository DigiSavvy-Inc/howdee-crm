// #805: tests that write an automation's trigger the old way (`automations.trigger_*` columns,
// straight SQL) call this afterwards. The app is the only writer of `automation_triggers` (no SQL
// trigger copies the old columns over, see migration 0144), so this does what the migration's
// backfill did: the automation's start trigger rows become exactly its old columns (none for
// manual). Pass no id to do it for every automation.

const COLS =
	'trigger_type, trigger_list_id, trigger_metric, trigger_direction, trigger_threshold, trigger_site_id, trigger_path_op, trigger_path, trigger_cooldown_hours, trigger_stage_id, trigger_config';

export async function syncLegacyTrigger(db: D1Database, automationId?: number): Promise<void> {
	const where = automationId === undefined ? '' : 'WHERE id = ?';
	const binds = automationId === undefined ? [] : [automationId];
	await db.batch([
		db.prepare(`DELETE FROM automation_triggers WHERE automation_id IN (SELECT id FROM automations ${where})`).bind(...binds),
		db
			.prepare(
				`INSERT INTO automation_triggers (automation_id, position, ${COLS})
				 SELECT id, 0, ${COLS} FROM automations
				 WHERE trigger_type IS NOT NULL AND trigger_type != 'manual' ${automationId === undefined ? '' : 'AND id = ?'}`
			)
			.bind(...binds)
	]);
}
