// One-line trigger summary for the automation editor's Trigger tile (#220). Universal —
// pure over the automation row + the pickers the page already loads.
import type { IconName } from '$lib/icons/glyphs';
import { triggerLabel } from '$lib/company-metrics';
import { DEFAULT_COOLDOWN_HOURS, siteVisitRealPeople } from '$lib/site-trigger';
import { engagementTriggerText, isEngagementKind, parseEngagementConfig } from '$lib/engagement-trigger';
import { isSiteActivityKind, parseSiteActivityConfig, siteActivityTriggerText } from '$lib/site-activity-trigger';
import { isSubscriptionKind, parseSubscriptionConfig, subscriptionTriggerText } from '$lib/subscription-trigger';
import { isScoreTriggerKind, parseScoreTriggerConfig, scoreTriggerText } from '$lib/score-trigger';
import { formTriggerText, isFormTriggerKind, parseFormTriggerConfig } from '$lib/form-trigger';
import {
	contactAddedText,
	dateTriggerText,
	fieldChangedText,
	parseContactAdded,
	parseDateTrigger,
	parseFieldChanged,
	parseReplyTrigger,
	replyTriggerText,
	tagRemovedText,
	STANDARD_WATCH_FIELDS
} from '$lib/contact-triggers';

export type TriggerFields = {
	trigger_type: string;
	trigger_list_id: number | null;
	trigger_metric: string | null;
	trigger_direction: string | null;
	trigger_threshold: number | null;
	trigger_site_id: number | null;
	trigger_path_op: string | null;
	trigger_path: string | null;
	trigger_cooldown_hours: number | null;
	trigger_stage_id: number | null;
	/** #412: JSON config of email_opened / email_clicked, #434 site_activity, #444 subscription_changed (NULL for the older kinds). */
	trigger_config?: string | null;
	reentry: string;
};

/** #805: one start trigger (an `automation_triggers` row): the trigger columns without re-entry. */
export type TriggerRowFields = Omit<TriggerFields, 'reentry'> & { id?: number };

/** #805: at most this many start triggers per automation. */
export const MAX_TRIGGERS = 10;

/** #805: what an automation with no start trigger says. */
export const MANUAL_ONLY_TEXT = 'Only when someone is added by hand';

export type TriggerContext = {
	/** #413: `dynamic` = a rule-based segment (polled each heartbeat, not added to). */
	lists: { id: number; name: string; kind: string; dynamic?: number | boolean }[];
	sites: { id: number; name: string }[];
	stages: { id: number; name: string }[];
	/** #412: titles of the campaigns / email steps an engagement trigger names. */
	emails?: { campaigns: { id: number; subject: string }[]; steps: { id: number; label: string }[] };
	/** #467: score names for the score_changed trigger. */
	scores?: { id: number; name: string }[];
	/** #516: form names for the form_submitted trigger. */
	forms?: { id: number; name: string }[];
	/** #808: custom field labels for the field / date triggers (by key). */
	fields?: { key: string; label: string }[];
};

/** #808: the warning on an automation whose start trigger keeps failing (the heartbeat backs
 *  off: 1, 5, 15, then 60 minutes between tries). */
export function triggerFailingWarning(count: number, at: string | null): string {
	return `${count === 1 ? 'A start trigger' : `${count} start triggers`} of this automation could not start contacts several times in a row${at ? ` (last on ${at})` : ''}. ${count === 1 ? 'It is' : 'They are'} being tried again, less often each time, and nobody is lost: the contacts it should start are started once it works again.`;
}

/** #808: the trigger picker's sections, in order (each card names its own). */
export const TRIGGER_SECTIONS = [
	'People',
	'Email activity',
	'Site activity',
	'Forms',
	'Tags and lists',
	'Dates and fields',
	'Pipeline and scores'
] as const;
export type TriggerSection = (typeof TRIGGER_SECTIONS)[number];

/** #808: the picker's "Tag is added" card. Not a stored type: it saves as `list_added` with a
 *  tag (the "Added to a list or segment" card saves `list_added` with a list or segment). */
export const TAG_ADDED_CHOICE = 'tag_added';

// `description` is the one-liner under each card in the Trigger drawer's picker (#425). The
// array order is kept (older code and tests index it); the picker groups by `section` (#808).
export const TRIGGER_TYPES: { type: string; label: string; description: string; icon: IconName; section: TriggerSection }[] = [
	{ type: 'manual', label: 'Manual', description: 'You or the API enroll contacts', icon: 'automations', section: 'People' },
	{ type: 'list_added', label: 'Added to a list or segment', description: 'When a contact joins the chosen list or segment', icon: 'list', section: 'Tags and lists' },
	{ type: 'company_metric', label: 'Company metric', description: "When a company's metric crosses a threshold", icon: 'companies', section: 'Pipeline and scores' },
	{ type: 'site_visit', label: 'Visits a page', description: 'From site tracking', icon: 'site-visit', section: 'Site activity' },
	{ type: 'pipeline_stage_entered', label: 'Enters pipeline stage', description: 'When a card lands in a stage', icon: 'pipeline', section: 'Pipeline and scores' },
	{ type: 'email_opened', label: 'Opens an email', description: 'When a contact opens a chosen email, or any email', icon: 'eye', section: 'Email activity' },
	{ type: 'email_clicked', label: 'Clicks a link in an email', description: 'When a contact clicks a link in a chosen email, or any email', icon: 'link', section: 'Email activity' },
	{ type: 'site_activity', label: 'Visits the site often', description: '10 pages or 10 visits in 30 days — you set the numbers', icon: 'site-visit', section: 'Site activity' },
	{
		type: 'subscription_changed',
		label: 'Subscription changes',
		description: 'When a contact unsubscribes, resubscribes, bounces, complains or opts out of a topic',
		icon: 'mail',
		section: 'People'
	},
	{ type: 'score_changed', label: 'Score changes', description: 'When a score crosses a value, enters a band or changes', icon: 'reports', section: 'Pipeline and scores' },
	{ type: 'form_submitted', label: 'Form submitted', description: 'When a contact submits a chosen form, or any form', icon: 'forms', section: 'Forms' },
	// #808
	{ type: 'contact_added', label: 'Contact is added', description: 'Once for each new contact, from any source or the ones you pick', icon: 'contacts', section: 'People' },
	{ type: TAG_ADDED_CHOICE, label: 'Tag is added', description: 'When a contact gets the chosen tag', icon: 'tag', section: 'Tags and lists' },
	{ type: 'tag_removed', label: 'Tag is removed', description: 'When the chosen tag is taken off a contact who had it', icon: 'tag', section: 'Tags and lists' },
	{ type: 'replied', label: 'Contact replies', description: 'When a contact replies to any email, or a chosen one', icon: 'reply', section: 'Email activity' },
	{ type: 'field_changed', label: 'Field changes', description: 'When a custom field really changes, or changes to a value', icon: 'edit', section: 'Dates and fields' },
	{ type: 'date_arrives', label: 'Date arrives', description: 'On, before or after a date field, at a time of day; once or every year', icon: 'schedule', section: 'Dates and fields' }
];

/** #808: the picker's cards grouped by section, in section order. */
export function triggerTypeSections(): { section: TriggerSection; types: (typeof TRIGGER_TYPES)[number][] }[] {
	return TRIGGER_SECTIONS.map((section) => ({ section, types: TRIGGER_TYPES.filter((t) => t.section === section) })).filter((g) => g.types.length);
}

/** #808: the picker card a stored trigger shows as ("Tag is added" for a list_added on a tag). */
export function pickerChoice(type: string, listKind: string | null | undefined): string {
	return type === 'list_added' && listKind === 'tag' ? TAG_ADDED_CHOICE : type;
}

/** #808: `listKind` = the kind of a `list_added` trigger's group: a tag (or unknown) keeps the
 *  tag glyph, a list or segment shows the list glyph. */
export function triggerIcon(type: string, listKind?: string | null): IconName {
	if (type === 'list_added') return listKind && listKind !== 'tag' ? 'list' : 'tag';
	return TRIGGER_TYPES.find((t) => t.type === type)?.icon ?? 'automations';
}

export function reentryText(reentry: string): string {
	// #806: the editor's three choices, in its words.
	if (reentry === 'restart') return 'every time, and restart if they are already in it';
	return reentry === 'multiple' ? 'every time, after they finish' : 'once only';
}

const PATH_VERB: Record<string, string> = { contains: 'containing', equals: 'exactly', wildcard: 'matching' };


/** "When added to tag “opened-launch”", "Visits a page containing “/pricing” on any site · 24h cooldown", … */
export function triggerText(a: TriggerRowFields, ctx: TriggerContext): string {
	if (isEngagementKind(a.trigger_type)) {
		const cfg = parseEngagementConfig(a.trigger_type, a.trigger_config ?? null);
		return engagementTriggerText(a.trigger_type, cfg, {
			campaign: (id) => ctx.emails?.campaigns.find((c) => c.id === id)?.subject ?? null,
			step: (id) => ctx.emails?.steps.find((s) => s.id === id)?.label ?? null,
			list: (id) => ctx.lists.find((l) => l.id === id) ?? null
		});
	}
	if (isSubscriptionKind(a.trigger_type)) {
		return subscriptionTriggerText(parseSubscriptionConfig(a.trigger_config ?? null), (id) => ctx.lists.find((l) => l.id === id)?.name ?? null);
	}
	if (isScoreTriggerKind(a.trigger_type)) {
		return scoreTriggerText(parseScoreTriggerConfig(a.trigger_config ?? null), (id) => ctx.scores?.find((s) => s.id === id)?.name ?? null);
	}
	if (isFormTriggerKind(a.trigger_type)) {
		return formTriggerText(parseFormTriggerConfig(a.trigger_config ?? null), (id) => ctx.forms?.find((f) => f.id === id)?.name ?? null);
	}
	if (isSiteActivityKind(a.trigger_type)) {
		const cfg = parseSiteActivityConfig(a.trigger_config ?? null);
		const text = siteActivityTriggerText(cfg, (id) => ctx.sites.find((s) => s.id === id)?.name ?? null);
		return cfg.real_people ? `${text} · real people only` : text;
	}
	// #808: the triggers about the contact itself.
	const fieldLabel = (k: string) => ctx.fields?.find((f) => f.key === k)?.label ?? STANDARD_WATCH_FIELDS.find((f) => f.key === k)?.label ?? k;
	switch (a.trigger_type) {
		case 'contact_added':
			return contactAddedText(parseContactAdded(a.trigger_config));
		case 'tag_removed':
			return tagRemovedText(ctx.lists.find((l) => l.id === a.trigger_list_id)?.name ?? null, !!a.trigger_list_id);
		case 'replied':
			return replyTriggerText(parseReplyTrigger(a.trigger_config), {
				campaign: (id) => ctx.emails?.campaigns.find((c) => c.id === id)?.subject ?? null,
				step: (id) => ctx.emails?.steps.find((s) => s.id === id)?.label ?? null
			});
		case 'field_changed':
			return fieldChangedText(parseFieldChanged(a.trigger_config), fieldLabel);
		case 'date_arrives':
			return dateTriggerText(parseDateTrigger(a.trigger_config), fieldLabel);
	}
	switch (a.trigger_type) {
		case 'list_added': {
			if (!a.trigger_list_id) return 'When added to a list (choose one)';
			const l = ctx.lists.find((x) => x.id === a.trigger_list_id);
			if (l?.dynamic) return `When enters segment “${l.name}” (checked every heartbeat)`;
			return l ? `When added to ${l.kind} “${l.name}”` : 'When added to (deleted list)';
		}
		case 'company_metric':
			return `Company metric ${triggerLabel(a.trigger_metric, a.trigger_direction, a.trigger_threshold)}`;
		case 'site_visit': {
			const verb = PATH_VERB[a.trigger_path_op ?? 'contains'] ?? 'containing';
			const site =
				a.trigger_site_id === null
					? 'any tracked site' // #853: NULL = every tracked site, named as such
					: (ctx.sites.find((s) => s.id === a.trigger_site_id)?.name ?? '(deleted site)');
			const cd = a.trigger_cooldown_hours ?? DEFAULT_COOLDOWN_HOURS;
			const people = siteVisitRealPeople(a.trigger_config) ? ' · real people only' : ''; // #808, like clicks
			// #808: 'any' = every page.
			if (a.trigger_path_op === 'any') return `Visits any page on ${site} · ${cd}h cooldown${people}`;
			return `Visits a page ${verb} “${a.trigger_path ?? ''}” on ${site} · ${cd}h cooldown${people}`;
		}
		case 'pipeline_stage_entered': {
			const st = a.trigger_stage_id ? ctx.stages.find((s) => s.id === a.trigger_stage_id) : null;
			return st ? `Enters pipeline stage “${st.name}”` : 'Enters pipeline stage (deleted stage)';
		}
		default:
			return 'Manual enrollment';
	}
}

/** The tile's one line: trigger text + re-entry policy. */
export function triggerSummary(a: TriggerFields, ctx: TriggerContext): string {
	return `${triggerText(a, ctx)} · ${reentryText(a.reentry)}`;
}

/** #805: every start trigger in plain words, joined with "or"; past `max` the rest are counted
 *  ("… or 2 more"). None = `MANUAL_ONLY_TEXT`. Manual rows are left out. */
export function triggersText(rows: TriggerRowFields[], ctx: TriggerContext, max = 3): string {
	const real = rows.filter((r) => r.trigger_type && r.trigger_type !== 'manual');
	if (real.length === 0) return MANUAL_ONLY_TEXT;
	const shown = real.slice(0, Math.max(1, max)).map((r) => triggerText(r, ctx));
	const more = real.length - shown.length;
	return shown.join(' or ') + (more > 0 ? ` or ${more} more` : '');
}

/** #805: the tile's line for every trigger + the re-entry policy. */
export function triggersSummary(rows: TriggerRowFields[], reentry: string, ctx: TriggerContext, max = 3): string {
	return `${triggersText(rows, ctx, max)} · ${reentryText(reentry)}`;
}

/** #805: "When added to tag “x”" → "added to tag “x”": the words after "Started by:" on a
 *  pass. Editor-only details are dropped: anything after " · " (a cooldown, "incl.
 *  auto-opens") and a trailing note in brackets ("(checked every heartbeat)", "(2 answer
 *  conditions)"). */
export function startedByPhrase(text: string): string {
	let t = text.trim().replace(/^when\s+/i, '');
	const dot = t.indexOf(' · ');
	if (dot >= 0) t = t.slice(0, dot);
	t = t.replace(/\s*\((checked every heartbeat|\d+ answer conditions?)\)$/, '').trim();
	return t ? t.charAt(0).toLowerCase() + t.slice(1) : t;
}

/** #805: the words after "Started by:" for a pass one start trigger created. Plain: what the
 *  contact did, never how the trigger is checked. A rule-based segment reads like any other
 *  group ("added to segment “Gold”"); an engagement trigger names only the email it watches. */
export function triggerStartedBy(row: TriggerRowFields, ctx: TriggerContext): string {
	if (row.trigger_type === 'list_added' && row.trigger_list_id) {
		const l = ctx.lists.find((x) => x.id === row.trigger_list_id);
		return l ? `added to ${l.kind} “${l.name}”` : 'added to a group that no longer exists';
	}
	if (isEngagementKind(row.trigger_type)) {
		const cfg = { ...parseEngagementConfig(row.trigger_type, row.trigger_config ?? null), exclude: [], list_id: null, ignore_proxy_opens: true };
		return startedByPhrase(
			engagementTriggerText(row.trigger_type, cfg, {
				campaign: (id) => ctx.emails?.campaigns.find((c) => c.id === id)?.subject ?? null,
				step: (id) => ctx.emails?.steps.find((s) => s.id === id)?.label ?? null,
				list: () => null
			})
		);
	}
	return startedByPhrase(triggerText(row, ctx));
}

/** #805: how a pass was started, when no start trigger did it (or a start trigger did). */
export type StartSource =
	| { kind: 'trigger'; id: number; type: string }
	| { kind: 'manual' }
	| { kind: 'bulk' }
	| { kind: 'api' }
	| { kind: 'automation'; automationId: number }
	| { kind: 'form'; formId: number }
	| { kind: 'activation'; listId: number }
	| { kind: 'job' }
	| { kind: 'restart' }
	| { kind: 'pending' };

export type StartSourceKind = StartSource['kind'];

/** #805: the words after "Started by:" for the sources that need no lookup. `name` = the other
 *  automation, the form or the segment for the three kinds that name one. */
export function startSourceText(kind: Exclude<StartSourceKind, 'trigger'>, name: string | null = null): string {
	switch (kind) {
		case 'manual':
			return 'added by hand';
		case 'bulk':
			return 'bulk enroll';
		case 'api':
			return 'the Data API';
		case 'automation':
			return name ? `the automation “${name}”` : 'another automation';
		case 'form':
			return name ? `the form “${name}”` : 'a form';
		case 'activation':
			return name ? `already in segment “${name}” when the automation was turned on` : 'already in the segment when the automation was turned on';
		case 'job':
			return 'bulk enroll (queued)';
		case 'restart':
			return 'restarted by hand';
		case 'pending':
			return 'a start trigger while the automation was paused';
	}
}

/** #805: the inspector / timeline line for a pass, or null when the pass has no recorded
 *  source (it was created before sources were recorded): then no line is shown at all. */
export function startedByText(startedBy: string | null | undefined): string | null {
	const s = startedBy?.trim();
	return s ? `Started by: ${s}` : null;
}

/** #805: the question before a start is removed from an ACTIVE automation. `text` = the start in
 *  plain words (triggerText); `last` = it is the only one left. */
export function removeStartConfirm(text: string, last: boolean): string {
	const what = startedByPhrase(text) || 'this start';
	return (
		`This automation is on. Remove this start: ${what}? From now on it will no longer enroll anyone this way. ` +
		(last ? 'It will then only start when someone is added by hand. ' : '') +
		'Contacts already in the automation carry on.'
	);
}
