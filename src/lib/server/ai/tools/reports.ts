// #389: suggest_report and get_report_preview are read-only and never save a report. suggest_report runs the
// natural-language builder (its own model call, validated like the Reports page; usage is
// stored in a "Report builder" thread so the spend caps see it) and returns the spec, a
// readback and a /reports/new link. get_report_preview runs a spec, capped at 50 rows, with the
// signed-in user's report permissions.

// Report tools (#358): list reports, run one (built-in, saved or an ad-hoc spec), describe
// the metric catalog, and save a spec as a report. All reads go through
// ../../reports/access.ts with the signed-in user's role, so hours, billing and pipeline
// value stay admin-only. Saving a report changes no contacts; it is never pinned.
//
// Deliberately absent: saving results as a segment / list and bulk-tagging from a report
// (a human clicks that on /reports), and anything that sends, schedules or enrolls.

import {
	adminOnlyKeys,
	adminOnlyMessage,
	isReportEntity,
	parseReportSpec,
	ReportError,
	type ReportEntity,
	type ReportSpec,
	type ReportViewer
} from '$lib/report-spec';
import { encodeSpec, folderOf } from '$lib/report-view';
import { compareJson } from '$lib/report-compare';
import { customDatesJson } from '../../reports/local-days';
import { getAssistantConfig, spendCheck } from '../config';
import { loadPickers } from '../../reports/page';
import { runReport, type ReportResult } from '../../reports/engine';
import { buildReportFromText } from '../../reports/nl';
import {
	capRows,
	compareChoice,
	metricCatalog,
	paramSource,
	parseReportRef,
	reportCatalog,
	runAdHoc,
	runReportRef
} from '../../reports/access';
import { createReport, deleteReport, getReport } from '../../reports/store';
import { ToolInputError, UndoRefused, intArg, strArg, type ReadTool, type Tool, type ToolContext, type WriteTool } from './types';

export const RUN_REPORT_MAX_ROWS = 50;

/**
 * #871: list_reports' answer stays under this many characters, below `TOOL_RESULT_MAX` (tools/index.ts,
 * 24,000), which cuts longer results mid-JSON. The full library outgrew it, so the model got broken JSON.
 */
export const LIST_REPORTS_MAX_CHARS = 22_000;

/** Description lengths tried, longest first, when the whole catalog doesn't fit. */
const DESCRIPTION_STEPS = [240, 160, 100, 0];

/** #875: a report name longer than this is shortened in a fitted listing (the id stays exact). */
export const LIST_REPORTS_NAME_MAX = 120;
/** Ends a shortened name, so the model never takes it for the report's real name. */
export const NAME_SHORTENED_MARKER = ' [name shortened]';

function shortDescription(text: unknown, max: number): string | undefined {
	const t = typeof text === 'string' ? text : '';
	if (!max || !t) return undefined;
	return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

function shortName(name: unknown): unknown {
	if (typeof name !== 'string' || name.length <= LIST_REPORTS_NAME_MAX) return name;
	return `${name.slice(0, LIST_REPORTS_NAME_MAX - NAME_SHORTENED_MARKER.length - 1).trimEnd()}…${NAME_SHORTENED_MARKER}`;
}

/**
 * #871 / #875: the catalog as valid JSON within {@link LIST_REPORTS_MAX_CHARS}, never cut mid-JSON. Each
 * step gives up less useful detail before any report is left out, so the model never takes a saved report
 * for one that doesn't exist: (1) descriptions shortened, (2) params and links left out, descriptions
 * shortened further and then left out, (3) only each report's id, name and kind, (4) only when even that
 * doesn't fit, as many as fit, saved reports first (a note gives the total). From step 1 on, a name over
 * {@link LIST_REPORTS_NAME_MAX} characters is shortened and ends with {@link NAME_SHORTENED_MARKER}; the id
 * is never changed. The notes ask for a folder only when no folder was given.
 */
export function fitCatalog<T extends { description?: string | null }>(reports: T[], folder: string | null): Record<string, unknown> {
	const fits = (o: unknown) => JSON.stringify(o).length <= LIST_REPORTS_MAX_CHARS;
	const full = { total: reports.length, reports };
	if (fits(full)) return full;
	const withDescription = (r: Record<string, unknown>, max: number) => {
		const { description, ...rest } = r;
		const d = shortDescription(description, max);
		return d == null ? rest : { ...rest, description: d };
	};
	let namesShortened = false;
	const rows = (reports as unknown as Record<string, unknown>[]).map((r) => {
		const name = shortName(r.name);
		if (name === r.name) return r;
		namesShortened = true;
		return { ...r, name };
	});
	const nameNote = namesShortened ? ` Names over ${LIST_REPORTS_NAME_MAX} characters are shortened and end with "${NAME_SHORTENED_MARKER.trim()}"; the id is exact.` : '';
	// 1. Descriptions shortened; params and links kept.
	for (const max of DESCRIPTION_STEPS.filter((m) => m > 0)) {
		const out = {
			total: reports.length,
			reports: rows.map((r) => withDescription(r, max)),
			note: (folder ? 'Descriptions shortened to fit.' : 'Descriptions shortened to fit; pass "folder" for full descriptions.') + nameNote
		};
		if (fits(out)) return out;
	}
	// 2. Params and links left out as well; every report still listed.
	const bare = rows.map((r) => {
		const rest = { ...r };
		delete rest.params;
		delete rest.url;
		return rest;
	});
	const lean = (max: number) => {
		const what = max > 0 ? 'params and links left out and descriptions shortened to fit' : 'params, links and descriptions left out to fit';
		return folder
			? `Every report is listed; ${what}. Run one with get_report_results by its id.${nameNote}`
			: `Every report is listed; ${what}. Run one with get_report_results by its id, or pass "folder" to see ${max > 0 ? 'params and links' : 'params, links and descriptions'}.${nameNote}`;
	};
	for (const max of DESCRIPTION_STEPS) {
		const out = { total: reports.length, reports: bare.map((r) => withDescription(r, max)), note: lean(max) };
		if (fits(out)) return out;
	}
	// 3. Only the id, name and kind of every report.
	const minimal = rows.map((r) => {
		const m: Record<string, unknown> = { id: r.id };
		if (r.name != null) m.name = r.name;
		if (r.kind != null) m.kind = r.kind;
		return m;
	});
	const idsOnly = folder
		? `Every report is listed by id and name only, to fit. Run one with get_report_results by its id.${nameNote}`
		: `Every report is listed by id and name only, to fit. Run one with get_report_results by its id, or pass "folder" for details.${nameNote}`;
	const ids = { total: reports.length, reports: minimal, note: idsOnly };
	if (fits(ids)) return ids;
	// 4. Even that is too long: as many as fit, saved reports first (the built-in library is the same everywhere).
	const ordered = [...minimal.filter((m) => m.kind === 'saved'), ...minimal.filter((m) => m.kind !== 'saved')];
	const kept: Record<string, unknown>[] = [];
	for (const r of ordered) {
		if (JSON.stringify({ total: reports.length, reports: [...kept, r] }).length > LIST_REPORTS_MAX_CHARS - 600) break;
		kept.push(r);
	}
	const rest = reports.length - kept.length;
	return {
		total: reports.length,
		reports: kept,
		note:
			(folder
				? `Showing ${kept.length} of ${reports.length} reports in this folder by id and name only; ${rest} more did not fit. A report not listed here may still exist: ask the user for its name or id.`
				: `Showing ${kept.length} of ${reports.length} reports by id and name only; ${rest} more did not fit; pass "folder" to list the rest. A report not listed here may still exist.`) + nameNote
	};
}

/** #882: a report run's answer stays under this many characters (below `TOOL_RESULT_MAX`), so it is never cut mid-JSON. */
export const REPORT_RESULT_MAX_CHARS = 22_000;
/** A text cell longer than this is shortened, only when not even one full row fits. */
const LONG_CELL_MAX = 200;

function shortenText(value: unknown): unknown {
	if (typeof value === 'string') return value.length > LONG_CELL_MAX ? `${value.slice(0, LONG_CELL_MAX - 1)}…` : value;
	if (Array.isArray(value)) return value.map(shortenText);
	if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shortenText(v)]));
	return value;
}

type RowsPayload = {
	rows: unknown[];
	total: number;
	record_ids?: unknown[];
	compare?: Record<string, unknown> | null;
};

/**
 * #882: a report run as valid JSON within {@link REPORT_RESULT_MAX_CHARS} (the idea of `fitCatalog`).
 * Rows are dropped from the end, the record ids and compared rows with them, until it fits, and
 * `rows_left_out` and `note` say how many are missing. The total and the summary are kept as they are.
 */
export function fitRows<T extends RowsPayload>(payload: T): T | (T & { rows_left_out: number; note: string }) {
	const fits = (o: unknown) => JSON.stringify(o).length <= REPORT_RESULT_MAX_CHARS;
	if (fits(payload)) return payload;
	const cut = (from: T, keep: number) => {
		const onlyPrevious = Array.isArray(from.compare?.only_previous) ? (from.compare.only_previous as unknown[]) : [];
		const left = Math.max(0, from.rows.length - keep);
		const leftPrevious = Math.max(0, onlyPrevious.length - keep);
		const missing = [
			...(left ? [`${left} of the ${from.rows.length} rows this run returned`] : []),
			...(leftPrevious ? [`${leftPrevious} groups found only in the previous period`] : [])
		];
		const note = missing.length
			? `Left out to fit: ${missing.join(' and ')}. "total" (${from.total}) still counts every row. Do not describe the rows shown as all of them; use a narrower range, a group or fewer columns to see the rest.`
			: 'Long text was shortened to fit.';
		return {
			...from,
			rows: from.rows.slice(0, keep),
			truncated: left > 0 || Boolean((from as { truncated?: unknown }).truncated),
			...(from.record_ids ? { record_ids: from.record_ids.slice(0, keep) } : {}),
			...(from.compare
				? {
						compare: {
							...from.compare,
							...(Array.isArray(from.compare.rows) ? { rows: from.compare.rows.slice(0, keep) } : {}),
							...(onlyPrevious.length ? { only_previous: onlyPrevious.slice(0, keep) } : {})
						}
					}
				: {}),
			rows_left_out: left,
			note
		};
	};
	const best = (from: T) => {
		let low = 0;
		let high = Math.max(from.rows.length, Array.isArray(from.compare?.only_previous) ? from.compare.only_previous.length : 0);
		while (low < high) {
			const mid = Math.ceil((low + high) / 2);
			if (fits(cut(from, mid))) low = mid;
			else high = mid - 1;
		}
		return cut(from, low);
	};
	const out = best(payload);
	if (fits(out) && (out.rows.length || !payload.rows.length)) return out;
	return best({
		...payload,
		rows: payload.rows.map(shortenText),
		...(payload.compare ? { compare: { ...payload.compare, only_previous: shortenText(payload.compare.only_previous) } } : {})
	});
}

const suggestReport: ReadTool = {
	name: 'suggest_report',
	tier: 'read',
	description:
		'Turn a plain-English report request ("open rate by campaign for Q3, worst first") into a validated report spec. ' +
		'Returns the spec, a one-line readback and a link that opens it in the report builder (nothing is saved). ' +
		'May return clarifying questions instead — ask the user them. Pass `current_spec` to refine a spec you built earlier.',
	input_schema: {
		type: 'object',
		properties: {
			description: { type: 'string', description: 'What the report should show, in the user’s words.' },
			current_spec: { type: 'object', description: 'Optional: a spec from an earlier suggest_report call to refine.' }
		},
		required: ['description']
	},
	summarize: (input) => String(input.description ?? '').slice(0, 80),
	async handler(ctx, input) {
		const description = strArg(input, 'description', 1000);
		if (!description) throw new ToolInputError('"description" is required.');
		if (!ctx.ai) throw new ToolInputError('suggest_report is only available in chat.');
		const spend = await spendCheck(ctx.db, await getAssistantConfig(ctx.db), ctx.user.id, ctx.now);
		if (!spend.ok) throw new ToolInputError(spend.message);
		let current: ReportSpec | null = null;
		if (input.current_spec && typeof input.current_spec === 'object') {
			try {
				current = parseReportSpec(input.current_spec);
			} catch {
				current = null;
			}
		}
		const out = await buildReportFromText(ctx.db, {
			user: { id: ctx.user.id, role: ctx.user.role },
			description,
			current,
			records: await loadPickers(ctx.db),
			provider: ctx.ai.provider,
			model: ctx.ai.model,
			effort: ctx.ai.effort,
			audit: false // a read tool: no ai_actions row (usage still lands in the "Report builder" thread)
		});
		if (out.kind === 'questions') return { questions: out.questions };
		if (out.kind === 'error') throw new ToolInputError([out.error, ...(out.understood.length ? [`Understood: ${out.understood.join('; ')}`] : [])].join(' '));
		return { spec: out.spec, readback: out.readback, url: out.href, saved: false };
	}
};

const getReportPreview: ReadTool = {
	name: 'get_report_preview',
	tier: 'read',
	description: `Run a report spec (from suggest_report) and return up to ${RUN_REPORT_MAX_ROWS} rows. Read-only; uses the user's report permissions. compare "previous" also returns the previous period and the change for the numbers that belong to the period; compare.not_comparable lists the others with the reason (running totals, values as of today), compare.notes carries caveats, and compare_unavailable says why no comparison ran.`,
	input_schema: {
		type: 'object',
		properties: {
			spec: { type: 'object', description: 'A report spec, as suggest_report returns it.' },
			compare: { type: 'string', enum: ['previous', 'off'], description: 'Optional: turn comparison to the previous period on or off (needs a time range other than all).' }
		},
		required: ['spec']
	},
	summarize: (input) => {
		const spec = input.spec as { entity?: unknown } | undefined;
		return typeof spec?.entity === 'string' ? spec.entity : 'report';
	},
	async handler(ctx, input) {
		if (!input.spec || typeof input.spec !== 'object' || Array.isArray(input.spec)) throw new ToolInputError('"spec" must be an object.');
		try {
			const raw = input.spec as Record<string, unknown>;
			const asked = typeof raw.limit === 'number' && Number.isInteger(raw.limit) && raw.limit > 0 ? raw.limit : RUN_REPORT_MAX_ROWS;
			const spec = parseReportSpec(withCompare({ ...raw, limit: Math.min(asked, RUN_REPORT_MAX_ROWS) }, input.compare));
			const result = await runReport(ctx.db, spec, { role: ctx.user.role }, { now: ctx.now });
			return fitRows({
				columns: result.columns.map((c) => ({ key: c.key, label: c.label, format: c.format })),
				rows: result.rows,
				total: result.total,
				truncated: result.truncated,
				compare: compareJson(result.compare),
				...(result.compareUnavailable ? { compare_unavailable: result.compareUnavailable } : {}),
				...(result.customDates ? { custom_dates: customDatesJson(result.customDates) } : {}),
				url: `/reports/new?spec=${encodeSpec(spec)}`
			});
		} catch (e) {
			if (e instanceof ReportError) throw new ToolInputError(e.message);
			throw e;
		}
	}
};

/** #827: a spec with the tool's `compare` choice applied (absent = as the spec says). */
function withCompare(spec: Record<string, unknown>, raw: unknown): Record<string, unknown> {
	const choice = compareChoice(raw);
	if (choice == null) return spec;
	const out = { ...spec };
	if (choice === 'previous') out.compare = 'previous';
	else delete out.compare;
	return out;
}

const ROWS_DEFAULT = 50;
const ROWS_MAX = 200;

function viewerOf(ctx: ToolContext): ReportViewer {
	return { role: ctx.user.role === 'admin' ? 'admin' : 'member' };
}

function rowsOut(result: ReportResult, max: number) {
	const capped = capRows(result, max);
	return {
		columns: capped.columns.map((c) => ({ key: c.key, label: c.label, format: c.format })),
		rows: capped.rows,
		total: result.total,
		truncated: capped.truncated,
		...(capped.recordIds ? { record_ids: capped.recordIds } : {}),
		...(capped.compare ? { compare: compareJson(capped.compare) } : {}),
		...(result.warnings?.length ? { warnings: result.warnings } : {}),
		...(result.compareUnavailable ? { compare_unavailable: result.compareUnavailable } : {}),
		// #895: the time zone a custom range's dates were read in.
		...(result.customDates ? { custom_dates: customDatesJson(result.customDates) } : {}),
		// #834: what the numbers hold and how fresh they are; a report waiting on an integration says so.
		...(result.notices?.length ? { notices: result.notices } : {}),
		...(result.setup ? { setup: result.setup.text } : {})
	};
}

/** ReportError (validation, admin-only) goes back to the model as the message. */
async function guarded<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (e) {
		if (e instanceof ReportError) throw new ToolInputError(e.message);
		throw e;
	}
}

function specArg(input: Record<string, unknown>): unknown {
	const raw = input.spec;
	if (typeof raw === 'string') {
		try {
			return JSON.parse(raw);
		} catch {
			throw new ToolInputError('"spec" is not valid JSON.');
		}
	}
	if (!raw || typeof raw !== 'object') throw new ToolInputError('"spec" is required.');
	return raw;
}

const readTools: Tool[] = [
	{
		name: 'list_reports',
		tier: 'read',
		description:
			'Reports: the built-in library (id "builtin:<key>", with its params) and saved reports (numeric id). Optional folder filter (Email, Automations, Contacts, Forms, Site, Segments, Pipeline, Clients & integrations).',
		input_schema: { type: 'object', properties: { folder: { type: 'string' } } },
		summarize: (input) => (input.folder ? String(input.folder) : 'all reports'),
		handler: async (ctx, input) => {
			const folder = strArg(input, 'folder', 80);
			const all = await reportCatalog(ctx.db, viewerOf(ctx));
			const reports = (folder ? all.filter((r) => r.folder.toLowerCase() === folder.toLowerCase()) : all).map((r) => ({
				...r,
				// Compact params for the model: allowed values only, no labels.
				...(r.params
					? { params: r.params.map((p) => ({ key: p.key, default: p.default, ...(p.options ? { options: p.options.map((o) => o.value) } : { kind: p.kind }) })) }
					: {}),
				url: r.kind === 'builtin' ? `${ctx.baseUrl}/reports/b/${r.id.slice('builtin:'.length)}` : `${ctx.baseUrl}/reports/${r.id}`
			}));
			return fitCatalog(reports, folder);
		}
	},
	{
		name: 'get_report_results',
		tier: 'read',
		description:
			'Run a report and return its rows. Give "report" (a built-in "builtin:<key>" or a saved report id from list_reports, with optional "params" for a built-in) or an ad-hoc "spec" (see get_report_metrics). "compare": "previous" also returns the previous period and the change for each number that belongs to the period ("off" turns it off; absent = as the report is set). Numbers in compare.not_comparable are running totals or values as of today: never describe them as a change. Read compare.notes and compare_unavailable when present. custom_dates says which time zone the dates of a custom range were read in: name it with the figures. Read-only; hours, billing and pipeline value are admins only.',
		input_schema: {
			type: 'object',
			properties: {
				report: { type: 'string', description: '"builtin:<key>" or a saved report id.' },
				params: { type: 'object', description: 'Built-in params by key, e.g. { "range": "30d" }.' },
				spec: { type: 'object', description: 'An ad-hoc report spec instead of "report".' },
				compare: { type: 'string', enum: ['previous', 'off'], description: 'Compare to the previous period: on ("previous") or off. Absent = as the report is set.' },
				limit: { type: 'integer', minimum: 1, maximum: ROWS_MAX, description: `Max rows returned (default ${ROWS_DEFAULT}).` }
			}
		},
		summarize: (input) => (input.report ? String(input.report) : 'ad-hoc report'),
		handler: async (ctx, input) => {
			const max = intArg(input, 'limit', { min: 1, max: ROWS_MAX }) ?? ROWS_DEFAULT;
			const viewer = viewerOf(ctx);
			if (input.report != null && input.report !== '') {
				const ref = parseReportRef(input.report);
				if (!ref) throw new ToolInputError('"report" must be "builtin:<key>" or a saved report id.');
				const p: Record<string, unknown> =
					input.params && typeof input.params === 'object' && !Array.isArray(input.params) ? { ...(input.params as Record<string, unknown>) } : {};
				const choice = compareChoice(input.compare);
				if (choice != null) p.p_compare = choice; // a built-in reads it like its other params
				const ran = await guarded(() =>
					runReportRef(ctx.db, ref, viewer, paramSource((name) => (p[name] == null ? null : String(p[name]))), ctx.now, {
						compare: ref.kind === 'saved' ? choice : null
					})
				);
				if (!ran) throw new ToolInputError(`No report "${String(input.report)}". Use list_reports.`);
				const url = ref.kind === 'builtin' ? `${ctx.baseUrl}/reports/b/${ref.key}` : `${ctx.baseUrl}/reports/${ref.id}`;
				return fitRows({ report: ran.id, name: ran.name, url, ...rowsOut(ran.result, max) });
			}
			const raw = specArg(input);
			const spec = raw && typeof raw === 'object' && !Array.isArray(raw) ? withCompare(raw as Record<string, unknown>, input.compare) : raw;
			const result = await guarded(() => runAdHoc(ctx.db, spec, viewer));
			return fitRows({ report: null, ...rowsOut(result, max) });
		}
	},
	{
		name: 'get_report_metrics',
		tier: 'read',
		description:
			'The report spec vocabulary: entities, their columns with definitions, group-by keys, filter rule fields/ops, time presets, charts and an example spec. Optional "entity" (contacts, companies, campaigns, segments, pipeline, site_pages).',
		input_schema: { type: 'object', properties: { entity: { type: 'string' } } },
		summarize: (input) => (input.entity ? String(input.entity) : 'report catalog'),
		handler: async (ctx, input) => {
			const raw = strArg(input, 'entity', 40);
			if (raw && !isReportEntity(raw)) throw new ToolInputError(`Unknown entity "${raw}".`);
			return metricCatalog(viewerOf(ctx), (raw || undefined) as ReportEntity | undefined);
		}
	}
];

type Created = { report_id: number; updated_at: string };

const createReportDraft: WriteTool = {
	name: 'create_report_draft',
	tier: 'write',
	description:
		'Save a report spec as a new report (not pinned) in the Reports library, so the user can open, adjust and pin it. Changes no contacts. Check the spec with get_report_results first. A spec may set compare "previous" (compare to the previous period) and an optional question.',
	input_schema: {
		type: 'object',
		properties: {
			name: { type: 'string' },
			description: { type: 'string' },
			spec: { type: 'object' }
		},
		required: ['name', 'spec']
	},
	summarize: (input) => String(input.name ?? ''),
	plan: async (ctx, input) => {
		const name = strArg(input, 'name', 200);
		if (!name) throw new ToolInputError('"name" is required.');
		const spec = specArg(input);
		// Validate (and refuse admin-only keys for members) without saving.
		await guarded(async () => {
			const parsed = parseReportSpec(spec);
			const blocked = viewerOf(ctx).role === 'admin' ? [] : adminOnlyKeys(parsed);
			if (blocked.length) throw new ReportError(adminOnlyMessage(blocked));
		});
		return { count: 0, sample: [], summary: `Save report “${name}”` };
	},
	apply: async (ctx, input) => {
		const name = strArg(input, 'name', 200);
		const description = strArg(input, 'description', 2000) || null;
		const spec = specArg(input);
		const saved = await guarded(() =>
			createReport(
				ctx.db,
				{ name, description, spec, createdBy: ctx.user.id, pinned: false, folder: null },
				viewerOf(ctx)
			)
		);
		return {
			summary: `Saved report “${saved.name}”`,
			before: null,
			after: { report_id: saved.id, updated_at: saved.updated_at } satisfies Created,
			url: `${ctx.baseUrl}/reports/${saved.id}`,
			result: { report_id: saved.id, folder: folderOf(saved.folder, saved.spec.entity) }
		};
	},
	undo: async (ctx, _before, after) => {
		const created = after as Created | null;
		if (!created?.report_id) throw new UndoRefused('Nothing to undo.');
		const current = await getReport(ctx.db, created.report_id);
		if (!current) return; // already gone
		if (current.updated_at !== created.updated_at || current.pinned) {
			throw new UndoRefused('The report was changed since, so it was kept.');
		}
		await deleteReport(ctx.db, created.report_id);
	}
};

export const reportTools: Tool[] = [suggestReport, getReportPreview, ...readTools, createReportDraft];
