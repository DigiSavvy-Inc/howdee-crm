// #812: shared by the template tests: finish a draft made from a template the way a person does in
// the builder (open each unfinished step, write real text in place of the starter notes, save
// it, choose a start when one was left), then switch it on once the activation checks pass.
import { readSpec, updateStep, type Actor } from '../src/lib/server/automation-write';
import { activationProblems } from '../src/lib/server/automation-bulk';
import { walkSpec, type StepSpec } from '../src/lib/automation-spec';

const MARKER = /\[\[\s*EDIT ME\s*:[^\]]*\]\]/gi;

/** Step ids in the depth-first order readSpec walks (lane order: yes then no). */
export async function stepIdsInSpecOrder(db: D1Database, aid: number): Promise<number[]> {
	const rows = (
		await db.prepare('SELECT id, parent_step_id, branch_label, position FROM automation_steps WHERE automation_id = ?').bind(aid).all<{
			id: number;
			parent_step_id: number | null;
			branch_label: string | null;
			position: number;
		}>()
	).results;
	const out: number[] = [];
	const lane = (parent: number | null, label: string | null) => {
		for (const r of rows.filter((x) => x.parent_step_id === parent && x.branch_label === label).sort((a, b) => a.position - b.position)) {
			out.push(r.id);
			lane(r.id, 'yes');
			lane(r.id, 'no');
		}
	};
	lane(null, null);
	return out;
}

/** A stored step's fields as the drawer would save them, with every starter note replaced. */
export async function finishedFields(db: D1Database, aid: number, stepId: number, notifyUser?: number): Promise<StepSpec> {
	const spec = await readSpec(db, aid);
	if (!spec.ok) throw new Error(spec.error);
	const walked = walkSpec(spec.data.steps);
	const byId = await stepIdsInSpecOrder(db, aid);
	const step = walked[byId.indexOf(stepId)].step;
	const out: StepSpec = JSON.parse(JSON.stringify(step).replace(MARKER, 'https://ourco.example/page'));
	delete out.yes;
	delete out.no;
	delete out.ref;
	if (out.action?.kind === 'notify' && out.action.notify && notifyUser) out.action.notify.user_ids = [notifyUser];
	return out;
}

/** Save every unfinished step (starter notes replaced), so the draft can be switched on. */
export async function finishDraft(db: D1Database, aid: number, actor: Actor, notifyUser = 1): Promise<void> {
	const unfinished = (await db.prepare('SELECT id FROM automation_steps WHERE automation_id = ? AND ready = 0').bind(aid).all<{ id: number }>()).results;
	for (const { id } of unfinished) {
		const saved = await updateStep(db, aid, { step_id: id, fields: await finishedFields(db, aid, id, notifyUser) }, actor);
		if (!saved.ok) throw new Error(`step ${id}: ${saved.error}`);
	}
}

/** Finish, check, switch on. */
export async function finishAndActivate(db: D1Database, aid: number, actor: Actor, notifyUser = 1): Promise<void> {
	await finishDraft(db, aid, actor, notifyUser);
	const problems = await activationProblems(db, aid);
	if (problems.length) throw new Error(problems.map((p) => p.message).join(' | '));
	await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();
}
