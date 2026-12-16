// #346: what the assistant writes for an automation → the write layer's vocabulary
// ($lib/automation-spec, #345). The model may name lists, tags, segments, pipeline stages,
// sites and other automations instead of giving ids; they resolve case-insensitively here,
// and an unknown or ambiguous name comes back as a problem listing the candidates. Waits can
// be given as days / hours / minutes; email bodies as Markdown or blocks (./draft-body.ts).
// Also: the card's outline of a whole flow, and readable problem lines.
//
// Read-only: nothing here writes. The tools in ./write-automations.ts call the write layer.

import { getSettings } from '../../settings';
import { validateSpec } from '../../automation-write';
import { DEFAULT_WAIT, type WaitSpec } from '$lib/automation-flow';
import { specHasLanes, walkSpec, type ActionSpec, type AutomationSpec, type BranchCondition, type SpecProblem, type StepSpec, type TriggerSpec } from '$lib/automation-spec';
import type { ConditionRule } from '$lib/condition-rules';
import { fieldsTagChanges, tagListProblem } from '$lib/automation-tags';
import { blocksArg, bodyOf } from './draft-body';
import { ToolInputError } from './types';
import { containsSql } from '../../sql-match';

const WAIT_MAX_SECONDS = 365 * 86400;
const SUGGEST_MAX = 5;

type Named = { id: number; name: string; kind?: string };

type Lookup = {
	what: string; // "list, segment or tag"
	byId: (db: D1Database, id: number) => Promise<Named | null>;
	byName: (db: D1Database, name: string) => Promise<Named[]>;
	like: (db: D1Database, name: string) => Promise<Named[]>;
};

// #485: "names like this" is instr, not LIKE (D1 caps LIKE patterns at 50 bytes).
const NAME_CONTAINS = containsSql('name');

function groups(kinds: string[], what: string): Lookup {
	const inKinds = kinds.map(() => '?').join(', ');
	return {
		what,
		byId: (db, id) => db.prepare(`SELECT id, name, kind FROM lists WHERE id = ? AND kind IN (${inKinds})`).bind(id, ...kinds).first<Named>(),
		byName: async (db, name) =>
			(await db.prepare(`SELECT id, name, kind FROM lists WHERE name = ? COLLATE NOCASE AND kind IN (${inKinds}) ORDER BY id`).bind(name, ...kinds).all<Named>()).results,
		like: async (db, name) =>
			(
				await db
					.prepare(`SELECT id, name, kind FROM lists WHERE ${NAME_CONTAINS} AND kind IN (${inKinds}) ORDER BY name LIMIT ${SUGGEST_MAX}`)
					.bind(name, ...kinds)
					.all<Named>()
			).results
	};
}

function table(sql: { table: string; what: string; extraName?: string }): Lookup {
	const match = sql.extraName ? `(name = ? COLLATE NOCASE OR ${sql.extraName} = ? COLLATE NOCASE)` : 'name = ? COLLATE NOCASE';
	const binds = (name: string) => (sql.extraName ? [name, name] : [name]);
	return {
		what: sql.what,
		byId: (db, id) => db.prepare(`SELECT id, name FROM ${sql.table} WHERE id = ?`).bind(id).first<Named>(),
		byName: async (db, name) => (await db.prepare(`SELECT id, name FROM ${sql.table} WHERE ${match} ORDER BY id`).bind(...binds(name)).all<Named>()).results,
		like: async (db, name) =>
			(await db.prepare(`SELECT id, name FROM ${sql.table} WHERE ${NAME_CONTAINS} ORDER BY name LIMIT ${SUGGEST_MAX}`).bind(name).all<Named>()).results
	};
}

/** Trigger lists and list-member conditions: a list, segment or tag. */
const GROUPS = groups(['list', 'segment', 'tag'], 'list, segment or tag');
/** `list` rules (#224/#221) also take a company group. */
const RULE_GROUPS = groups(['list', 'segment', 'tag', 'company'], 'list, segment, tag or company');
/** #444: a "Subscription changes" trigger's topic (a list). */
const TOPIC_LISTS = groups(['list'], 'list');
const STAGES = table({ table: 'pipeline_stages', what: 'pipeline stage' });
const SITES = table({ table: 'tracking_sites', what: 'tracking site', extraName: 'domain' });
const AUTOMATIONS = table({ table: 'automations', what: 'automation' });

const has = (o: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function candidate(n: Named): string {
	return `“${n.name}” (${n.kind ? `${n.kind} ` : ''}#${n.id})`;
}

/** Wait in seconds from `wait_seconds` or `wait_days` / `wait_hours` / `wait_minutes`; null when none given. */
export function waitArg(o: Record<string, unknown>): number | null {
	const parts = ['wait_days', 'wait_hours', 'wait_minutes'];
	if (!has(o, 'wait_seconds') && !parts.some((k) => has(o, k))) return null;
	const n = (k: string) => {
		const v = Number(o[k] ?? 0);
		if (!Number.isFinite(v) || v < 0 || !Number.isInteger(v)) throw new ToolInputError(`"${k}" must be a whole number, 0 or more.`);
		return v;
	};
	const s = has(o, 'wait_seconds') ? n('wait_seconds') : n('wait_days') * 86400 + n('wait_hours') * 3600 + n('wait_minutes') * 60;
	if (s > WAIT_MAX_SECONDS) throw new ToolInputError('A wait can be at most 365 days.');
	return s;
}

/** Collects problems and tag names while turning the model's input into spec objects. */
export class AutomationInput {
	problems: SpecProblem[] = [];
	private tags = new Map<string, string>();

	constructor(private db: D1Database) {}

	private problem(path: string, message: string) {
		this.problems.push({ path, message });
	}

	private tag(name: unknown) {
		const n = String(name ?? '').trim().slice(0, 60);
		if (n && !this.tags.has(n.toLowerCase())) this.tags.set(n.toLowerCase(), n);
	}

	/** A reference by id or by name → the id, or null (a problem is recorded when it doesn't resolve). */
	private async ref(path: string, lookup: Lookup, value: unknown): Promise<number | null> {
		if (value === undefined || value === null || value === '') return null;
		if (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value.trim()))) {
			const id = Number(value);
			if (await lookup.byId(this.db, id)) return id;
			this.problem(path, `No ${lookup.what} with id ${id}.`);
			return null;
		}
		const name = String(value).trim().slice(0, 200);
		const hits = await lookup.byName(this.db, name);
		if (hits.length === 1) return hits[0].id;
		if (hits.length > 1) {
			this.problem(path, `“${name}” matches several: ${hits.slice(0, SUGGEST_MAX).map(candidate).join(', ')}. Give the id.`);
			return null;
		}
		const near = await lookup.like(this.db, name);
		this.problem(path, `No ${lookup.what} named “${name}”.${near.length ? ` Did you mean ${near.map(candidate).join(', ')}?` : ''}`);
		return null;
	}

	async trigger(raw: unknown, legacy: Record<string, unknown> = {}, base = 'trigger'): Promise<TriggerSpec> {
		const t: Record<string, unknown> = isObj(raw)
			? { ...raw }
			: legacy.trigger_type !== undefined
				? { type: legacy.trigger_type, list_id: legacy.trigger_list_id }
				: { type: 'manual' };
		const out = { ...t } as TriggerSpec & Record<string, unknown>;
		delete out.list;
		delete out.stage;
		delete out.site;
		if (t.type === 'list_added') out.list_id = await this.ref(`${base}.list`, GROUPS, t.list_id ?? t.list);
		if (t.type === 'pipeline_stage_entered') out.stage_id = await this.ref(`${base}.stage`, STAGES, t.stage_id ?? t.stage);
		// #808: "Tag is removed" — the tag by id or name.
		if (t.type === 'tag_removed') {
			delete out.tag;
			out.list_id = await this.ref(`${base}.tag`, GROUPS, t.list_id ?? t.tag ?? t.list);
		}
		// #412: opens / clicks — the optional list by id or name; emails stay ids (campaign_id / step_id / step_ref).
		if ((t.type === 'email_opened' || t.type === 'email_clicked') && (t.list_id ?? t.list) !== undefined && (t.list_id ?? t.list) !== null) {
			out.list_id = await this.ref(`${base}.list`, GROUPS, t.list_id ?? t.list);
		}
		// #444: the optional topic of a "Subscription changes" trigger, by id or name.
		if (t.type === 'subscription_changed') {
			delete out.topic;
			const topic = t.topic_list_id ?? t.topic;
			if (topic !== undefined && topic !== null && topic !== 'any') out.topic_list_id = await this.ref('trigger.topic', TOPIC_LISTS, topic);
		}
		if (t.type === 'site_visit' || t.type === 'site_activity') {
			const site = t.site_id ?? t.site;
			out.site_id = site === 'any' ? null : await this.ref('trigger.site', SITES, site);
		}
		return out;
	}

	async condition(raw: unknown, path: string): Promise<BranchCondition> {
		if (!isObj(raw)) return raw as BranchCondition;
		const c = { ...raw } as BranchCondition & Record<string, unknown>;
		delete c.list;
		delete c.stage;
		if (c.kind === 'tag' || c.kind === 'no-tag') this.tag(c.name);
		if (c.kind === 'list-member') c.list_id = await this.ref(`${path}.list`, GROUPS, raw.list_id ?? raw.list);
		if (c.kind === 'pipeline-stage' && (c.mode === undefined || c.mode === 'in')) c.stage_id = await this.ref(`${path}.stage`, STAGES, raw.stage_id ?? raw.stage);
		if (c.kind === 'rules' && Array.isArray(raw.rules)) {
			const rules: ConditionRule[] = [];
			for (let i = 0; i < raw.rules.length; i++) {
				const r = raw.rules[i];
				if (!isObj(r)) {
					rules.push(r as ConditionRule);
					continue;
				}
				const rule = { ...r } as ConditionRule;
				const at = `${path}.rules[${i}]`;
				if (r.field === 'tag') this.tag(r.value);
				if (r.field === 'list') rule.value = String((await this.ref(at, RULE_GROUPS, r.value)) ?? '');
				if (r.field === 'pipeline_stage' && (r.op === 'is' || r.op === 'not')) rule.value = String((await this.ref(at, STAGES, r.value)) ?? '');
				rules.push(rule);
			}
			c.rules = rules;
		}
		return c;
	}

	async action(raw: unknown, path: string): Promise<ActionSpec> {
		if (!isObj(raw)) return raw as ActionSpec;
		const a = { ...raw } as ActionSpec & Record<string, unknown>;
		delete a.automation;
		delete a.stage;
		delete a.only_from_stage;
		if (a.kind === 'enroll_automation' || a.kind === 'end_automation') a.automation_id = await this.ref(`${path}.automation`, AUTOMATIONS, raw.automation_id ?? raw.automation);
		if (a.kind === 'pipeline_move') {
			a.stage_id = await this.ref(`${path}.stage`, STAGES, raw.stage_id ?? raw.stage);
			a.only_from_stage_id = await this.ref(`${path}.only_from_stage`, STAGES, raw.only_from_stage_id ?? raw.only_from_stage);
		}
		return a;
	}

	/** One step. `lanes` = a whole-flow spec (a branch may carry yes / no); else a single step. */
	async step(raw: unknown, path: string, lanes: boolean): Promise<StepSpec> {
		if (!isObj(raw)) return raw as StepSpec;
		const type = (raw.type === undefined ? 'email' : String(raw.type)) as StepSpec['type'];
		const out: StepSpec = { type };
		if (raw.ref !== undefined) out.ref = raw.ref as string;
		try {
			out.wait_seconds = waitArg(raw) ?? 0;
		} catch (e) {
			if (!(e instanceof ToolInputError)) throw e;
			this.problem(path, e.message);
		}
		out.weekday_only = raw.weekday_only === true;
		if (type === 'email') {
			for (const k of ['subject', 'preheader', 'tag_on_open', 'tag_on_click'] as const) if (has(raw, k)) out[k] = raw[k] as string;
			if (typeof raw.from_email === 'string' && raw.from_email.trim()) out.from_email = raw.from_email;
			this.tag(raw.tag_on_open);
			this.tag(raw.tag_on_click);
			try {
				const blocks = blocksArg({ body_blocks: raw.body_blocks, body_markdown: raw.body_markdown ?? raw.body_md });
				if (blocks) {
					const body = bodyOf(blocks);
					out.body_blocks = body.blocks;
					out.body_md = body.md;
				}
			} catch (e) {
				if (!(e instanceof ToolInputError)) throw e;
				this.problem(path, e.message);
			}
		} else if (type === 'tag') {
			// #807: tag_add / tag_remove lists (the one-tag form still works); the write layer validates.
			const listProblem = tagListProblem(raw);
			if (listProblem) this.problem(path, listProblem);
			const c = fieldsTagChanges(raw);
			out.tag_add = c.add;
			out.tag_remove = c.remove;
			if (typeof raw.tag_fires_triggers === 'boolean') out.tag_fires_triggers = raw.tag_fires_triggers;
			for (const n of c.add) this.tag(n);
		} else if (type === 'branch') {
			out.condition = await this.condition(raw.condition, `${path}.condition`);
		} else if (type === 'action') {
			out.action = await this.action(raw.action, `${path}.action`);
		} else if (type === 'wait') {
			// #625: the WaitSpec as given (the write layer validates it); none = the default delay.
			const wait = (isObj(raw.wait) ? { ...raw.wait } : { ...DEFAULT_WAIT }) as WaitSpec;
			// #626: a rules wait's list / stage names resolve like a Condition step's rules.
			const set = wait.rules as unknown;
			if (wait.mode === 'rules' && isObj(set) && Array.isArray(set.rules)) {
				const c = await this.condition({ kind: 'rules', match: set.match, rules: set.rules }, `${path}.wait.rules`);
				wait.rules = { match: set.match === 'any' ? 'any' : 'all', rules: c.kind === 'rules' ? (c.rules ?? []) : [] };
			}
			out.wait = wait;
		}
		if (raw.yes !== undefined || raw.no !== undefined) {
			if (!lanes) this.problem(path, 'Add the branch first, then add steps to its lanes with parent_step_id + branch_label.');
			else if (!specHasLanes(out)) this.problem(path, 'Only a branch step, or a wait for an event, for conditions or for any activity, or a date field wait with if_passed "lane" (On time / Too late), has yes / no lanes.');
			else {
				for (const lane of ['yes', 'no'] as const) {
					const steps = raw[lane];
					if (steps === undefined) continue;
					out[lane] = Array.isArray(steps) ? await this.steps(steps, `${path}.${lane}`) : (steps as StepSpec[]);
				}
			}
		}
		return out;
	}

	async steps(raw: unknown[], base: string): Promise<StepSpec[]> {
		const out: StepSpec[] = [];
		for (let i = 0; i < raw.length; i++) out.push(await this.step(raw[i], `${base}[${i}]`, true));
		return out;
	}

	/** A whole flow: `{ name, triggers | trigger, reentry, labels, steps }` (plus the older
	 *  `trigger_type` / `trigger_list_id` of create_automation_draft). #805: `triggers` (a list
	 *  of start triggers) wins; a single `trigger` is read as a list of one. */
	async spec(input: Record<string, unknown>): Promise<AutomationSpec> {
		const spec: AutomationSpec = {
			name: typeof input.name === 'string' ? input.name.trim() : '',
			steps: Array.isArray(input.steps) ? await this.steps(input.steps, 'steps') : (input.steps as StepSpec[])
		};
		// #805: both kept when both are given, so validateSpec applies the same rule as the API
		// (they must agree; `triggers` is used).
		if (Array.isArray(input.triggers)) {
			spec.triggers = [];
			for (const [i, raw] of input.triggers.entries()) spec.triggers.push(await this.trigger(raw, {}, `triggers[${i}]`));
			if (input.trigger !== undefined) spec.trigger = await this.trigger(input.trigger, {});
		} else spec.trigger = await this.trigger(input.trigger, input);
		if (input.reentry !== undefined) spec.reentry = input.reentry as AutomationSpec['reentry'];
		if (input.restart_window_seconds !== undefined) spec.restart_window_seconds = input.restart_window_seconds as number; // #806
		if (input.resend_guard_days !== undefined) spec.resend_guard_days = input.resend_guard_days as number; // #806
		if (input.labels !== undefined) spec.labels = input.labels as string[];
		if (input.entry_rules !== undefined) spec.entry_rules = input.entry_rules as AutomationSpec['entry_rules']; // #412
		return spec;
	}

	/** Tag names used (added, tested, tag-on-open / click) that don't exist yet. */
	async missingTags(): Promise<string[]> {
		const out: string[] = [];
		for (const name of this.tags.values()) {
			const hit = await this.db.prepare("SELECT id FROM lists WHERE kind = 'tag' AND name = ? COLLATE NOCASE").bind(name).first();
			if (!hit) out.push(name);
		}
		return out;
	}
}

/** The default From for email steps that omit one: Settings → Default From. */
export async function defaultFrom(db: D1Database): Promise<string> {
	return (await getSettings(db)).default_from ?? '';
}

export type PreparedSpec = { spec: AutomationSpec; problems: SpecProblem[]; newTags: string[] };

/** Resolve names, then validate the whole flow (nothing is written). A write-layer problem at
 *  a path that already has a resolution problem is dropped (it is the same mistake). */
export async function prepareSpec(db: D1Database, input: Record<string, unknown>): Promise<PreparedSpec> {
	const r = new AutomationInput(db);
	const spec = await r.spec(input);
	const checked = await validateSpec(db, spec, { defaultFrom: await defaultFrom(db) });
	const covered = (p: SpecProblem) => !!p.path && r.problems.some((q) => q.path === p.path || q.path.startsWith(`${p.path}.`));
	const problems = [...r.problems, ...checked.filter((p) => !covered(p))];
	return { spec, problems, newTags: problems.length ? [] : await r.missingTags() };
}

/** `steps[2].yes[0].condition` → "Step 3 › YES step 1". */
export function humanPath(path: string): string {
	const parts: string[] = [];
	for (const m of path.matchAll(/(steps|yes|no)\[(\d+)\]/g)) {
		const n = Number(m[2]) + 1;
		parts.push(m[1] === 'steps' ? `Step ${n}` : `${m[1].toUpperCase()} step ${n}`);
	}
	if (!parts.length) return path ? path.charAt(0).toUpperCase() + path.slice(1) : 'Spec';
	return parts.join(' › ');
}

/** Problems as lines for the model ("Step 1 (steps[0]): Step body is empty."). */
export function problemLines(problems: SpecProblem[]): string {
	return problems.map((p) => `- ${humanPath(p.path)}${p.path && /\[/.test(p.path) ? ` (${p.path})` : ''}: ${p.message}`).join('\n');
}

// ── Outline (the plan card): src/lib/server/automation-outline.ts (#812: shared with the
// template gallery, which must not import an assistant tool module). Re-exported here. ──────
export { outlineLines, waitText } from '../../automation-outline';

/** "7 steps · 3 emails". */
export function stepCountText(spec: AutomationSpec): string {
	const all = walkSpec(spec.steps);
	const emails = all.filter((s) => s.step.type === 'email').length;
	return `${all.length} step${all.length === 1 ? '' : 's'} · ${emails} email${emails === 1 ? '' : 's'}`;
}
