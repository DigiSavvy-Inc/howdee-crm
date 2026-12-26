import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import {
	automationDeleteQuestion,
	contactFieldRemoveQuestion,
	pageDeleteQuestion,
	pipelineRemoveQuestion,
	revokedKeyDeleteQuestion,
	storedSecretQuestion,
	templateDeleteQuestion,
	webhookRevokeQuestion
} from '../src/lib/delete-question';
import { templateUses } from '../src/lib/server/template-uses';
import { articleFor, reportAnswer } from '../src/lib/report-answer';
import { issueContentHtml, issueTeaser } from '../src/lib/server/newsletter-archive';
import { columnCount } from '../src/lib/pipeline';
import { openDealsHeader } from '../src/lib/pipeline-header';
import type { ReportSpec } from '../src/lib/report-spec';
import type { ReportResult } from '../src/lib/server/reports/engine';
import reviewSrc from '../src/lib/server/reports/review.ts?raw';
import contactSrc from '../src/routes/contacts/[id]/+page.svelte?raw';
import pipelineSrc from '../src/routes/pipeline/+page.svelte?raw';

// #905: a delete that can't be undone asks first. Spec: docs/first-time-use.md → Deleting asks first.

const db = (env as any).DB as D1Database;
const raw = import.meta.glob('../src/**/*.svelte', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

/** Comments blanked out (same length, so positions hold): a comment never counts as asking. */
const blank = (s: string) => s.replace(/[^\n]/g, ' ');
const noComments = (src: string) =>
	src.replace(/<!--[\s\S]*?-->/g, blank).replace(/\/\*[\s\S]*?\*\//g, blank).replace(/(^|\s)\/\/[^\n]*/g, blank);
const sources = Object.fromEntries(Object.entries(raw).map(([f, s]) => [f.replace(/^\.\.\/src\/(routes\/)?/, ''), noComments(s)]));

type Tag = { name: string; index: number; end: number; tag: string };
/** Every opening tag (or only `<name>`), quotes and {…} respected. */
function openTags(src: string, name = '[A-Za-z][\\w.]*'): Tag[] {
	const out: Tag[] = [];
	for (const m of src.matchAll(new RegExp(`<(${name})(?=[\\s>/])`, 'g'))) {
		let depth = 0;
		let quote = '';
		let i = m.index + m[0].length;
		for (; i < src.length; i++) {
			const c = src[i];
			if (quote) {
				if (c === quote && src[i - 1] !== '\\') quote = '';
			} else if (c === '{') depth++;
			else if (c === '}') depth--;
			else if (depth === 0 && (c === '"' || c === "'")) quote = c;
			else if (depth === 0 && c === '>') break;
		}
		out.push({ name: m[1]!, index: m.index, end: i + 1, tag: src.slice(m.index, i + 1) });
	}
	return out;
}

/** An action whose name says it takes something away. */
const TAKES_AWAY = /delete|remove|clear|revoke|discard|reset|disconnect|detach|unlink|purge|erase|wipe|forget|destroy/i;

/**
 * Acts on one click on purpose (file + action): nothing is lost that can't be put back on the same
 * page in one step.
 */
const PUT_BACK: Record<string, string> = {
	'settings/newsletter/+page.svelte remove': 'unpublishes an issue; Publish brings it back at the same address',
	'campaign/[id]/+page.svelte archiveRemove': 'the same, from the campaign',
	'contacts/[id]/+page.svelte removeTag': 'takes one tag off; the add box is beside it',
	'automations/[id]/+page.svelte removeLabel': 'takes one tag off; the add box is beside it',
	'automations/+page.svelte bulkRemoveLabel': 'takes one typed tag off; Add tag is the same box',
	'settings/reports/+page.svelte removeRecipient': 'stops one person’s email; Add me brings it back',
	'settings/deliverability/+page.svelte reset': 'thresholds back to the defaults shown on the page',
	'settings/+page.svelte resetEngagementConfig': 'thresholds back to the defaults',
	'settings/newsletter/+page.svelte clearPublicHost': 'empties one address, typed again in the same box',
	'settings/setup/+page.svelte clearAddress': '“Use this address for links” records it again'
};
/** Forms and buttons whose action is a prop: looked at by hand (a new one has to be added here). */
const BY_PROP = [
	'lib/components/AppSecretField.svelte action={setAction}',
	'lib/components/AppSecretField.svelte formaction={removeAction}', // asks: see "component" below
	'lib/components/ContactsOverview.svelte action={saveAction}', // saves a view
	'lib/components/FormRenderer.svelte action={preview ? undefined : action}' // a public form
];

const ASKS = /\b(?:confirmed|askFirst|confirm)\(/;

/** The text between the braces of `attr={…}` in a tag ('' when it isn't there). */
function braces(tag: string, attr: RegExp): string {
	const m = new RegExp(`${attr.source}=\\{`).exec(tag);
	if (!m) return '';
	let depth = 1;
	let i = m.index + m[0].length;
	for (; i < tag.length && depth; i++) {
		if (tag[i] === '{') depth++;
		else if (tag[i] === '}') depth--;
	}
	return tag.slice(m.index + m[0].length, i - 1);
}
/** What the form's submit function says; a named one is followed to its own definition, and no further. */
function submitSource(tag: string, src: string): string {
	const expr = braces(tag, /\buse:\w*enhance/);
	const named = /^\s*(\w+)\s*(?:\(|$)/.exec(expr)?.[1];
	if (!named || named === 'confirmed' || named === 'askFirst') return expr;
	const def = new RegExp(`(?:function\\s+${named}\\b|\\b(?:const|let)\\s+${named}\\b[^=]*=(?!=|>))`).exec(src);
	if (!def) return expr;
	let depth = 0;
	for (let i = def.index; i < src.length; i++) {
		if ('({['.includes(src[i]!)) depth++;
		else if (')}]'.includes(src[i]!)) depth--;
		if (depth || i <= def.index + def[0].length) continue;
		const ends = src[i] === ';' || (src[i] === '}' && !/^\s*(?:=>|\{)/.test(src.slice(i + 1))) || (src[i] === '\n' && !/(?:=>|[=:|,])\s*$/.test(src.slice(def.index, i)));
		if (ends) return src.slice(def.index, i + 1);
	}
	return src.slice(def.index);
}

/** Inside a dialog that is itself the question: a `<Modal>` whose title says what it takes away. */
function inQuestion(src: string, at: number): boolean {
	const open = openTags(src.slice(0, at), 'Modal').filter((t) => !t.tag.endsWith('/>')).pop();
	return !!open && src.lastIndexOf('</Modal>', at) < open.index && /\btitle=(?:"[^"]*|\{[\s\S]*)(?:delete|remove|discard)/i.test(open.tag);
}

/** Every way of taking something away that neither asks nor is on the list. */
function unasked(all: Record<string, string>): string[] {
	const out: string[] = [];
	for (const [file, src] of Object.entries(all)) {
		const line = (at: number) => src.slice(0, at).split('\n').length;
		const tags = openTags(src);
		// Every `?/name` in the file, wherever it is: a form's action, a button's formaction, a
		// component's prop, or a request made in code.
		for (const m of src.matchAll(/\?\/(\w+)/g)) {
			const name = m[1]!;
			if (!TAKES_AWAY.test(name) || `${file} ${name}` in PUT_BACK) continue;
			const at = `${file}:${line(m.index)} ${name}`;
			const own = tags.filter((t) => t.index < m.index && m.index < t.end).pop();
			if (own?.name === 'form') {
				if (!inQuestion(src, own.index) && !ASKS.test(submitSource(own.tag, src))) out.push(at);
			} else if (own && /\bformaction=/.test(own.tag)) {
				// The button's own click may stop it; else the form it is in must ask for this very action.
				if (/\bonclick=\{[\s\S]*\bconfirm\([\s\S]*preventDefault\(\)/.test(own.tag)) continue;
				const form = tags.filter((t) => t.name === 'form' && t.index < own.index).pop();
				const says = form && src.lastIndexOf('</form>', own.index) < form.index ? submitSource(form.tag, src) : '';
				if (!ASKS.test(says) || !says.includes(m[0])) out.push(`${at} (formaction)`);
			} else if (own) {
				// component: its own form must ask, comparing with the prop that carries the action.
				const prop = new RegExp(`(\\w+)=["{'\`]+\\?/${name}`).exec(own.tag)?.[1] ?? '';
				const comp = Object.entries(all).find(([f]) => f.endsWith(`/${own.name}.svelte`))?.[1] ?? '';
				const asks = openTags(comp, 'form').some((t) => {
					const says = submitSource(t.tag, comp);
					return ASKS.test(says) && !!prop && says.includes(prop);
				});
				if (!asks) out.push(`${at} (${own.name})`);
			} else out.push(`${at} (in code)`);
		}
		for (const m of src.matchAll(/\bmethod:\s*['"`]DELETE\b|\bpost\(\s*['"`](\w+)/gi)) {
			if (!m[1] || TAKES_AWAY.test(m[1])) out.push(`${file}:${line(m.index)} ${m[1] ?? 'DELETE'} (in code)`);
		}
		for (const t of tags) {
			for (const m of t.tag.matchAll(/\s(?:form)?action=\{/g)) {
				const text = `${m[0].trim()}${braces(t.tag.slice(m.index), /\s(?:form)?action/)}}`;
				if (['form', 'button', 'input'].includes(t.name) && !text.includes('?/') && !BY_PROP.includes(`${file} ${text}`)) out.push(`${file}:${line(t.index)} ${text}`);
			}
		}
	}
	return out;
}

describe('every delete asks first', () => {
	it('the scan catches each way of not asking', () => {
		const one = (src: string, extra: Record<string, string> = {}) => unasked({ 'x/+page.svelte': noComments(src), ...extra }).length;
		const form = (enhance: string, action = '"?/delete"') => `<form method="POST" action=${action} ${enhance} class="x"><button>Delete</button></form>`;
		// Asks.
		expect(one(form("use:enhance={confirmed('Sure?')}"))).toBe(0);
		expect(one(`<script>const del = () => confirmed('Sure?');</script>${form('use:enhance={del}')}`)).toBe(0);
		expect(one(`<script>\nfunction del(s: string) {\n\treturn (e: { cancel: () => void }) => {\n\t\tif (!confirm(s)) e.cancel();\n\t};\n}\n</script>${form('use:enhance={del(u.name)}')}`)).toBe(0);
		expect(one(`<Modal title="Delete it?" bind:open={x}>${form('use:enhance')}</Modal>`)).toBe(0);
		// Doesn't.
		expect(one(form('use:enhance'))).toBe(1);
		expect(one(form(''))).toBe(1);
		expect(one(form('use:enhance', "'?/delete'"))).toBe(1);
		expect(one(form('use:enhance', '{`?/delete${suffix}`}'))).toBe(1);
		expect(one(form('use:enhance', "{on ? '?/archiveGroup' : '?/deleteGroup'}"))).toBe(1);
		expect(one(form('use:enhance', '"/conversations?/delete"'))).toBe(1);
		for (const name of ['removeField', 'removeLogo', 'revoke', 'removeToken', 'clear', 'pipelineRemove']) expect(one(form('use:enhance', `"?/${name}"`)), name).toBe(1);
		// A question in the next function, in a comment or in another attribute isn't this form's.
		expect(one(`<script>\nconst keep = () => async ({ update }) => {\n\tawait update();\n};\nconst other = () => confirmed('Sure?');\n</script>${form('use:enhance={keep}')}`)).toBe(1);
		expect(one(`<!-- confirmed('x') -->${form("use:enhance={() => { // confirm('x')\n }}")}`)).toBe(1);
		expect(one(form("use:enhance onsubmit={() => confirm('x')}"))).toBe(1);
		// A one-click delete inside a dialog for something else, or after a closed one.
		expect(one(`<Modal title="Edit job" bind:open={x}>${form('use:enhance')}</Modal>`)).toBe(1);
		expect(one(`<Modal title="Delete it?"></Modal>${form('use:enhance')}`)).toBe(1);
		// A second button in another form.
		const two = (enhance: string, click = '') => `<form method="POST" action="?/save" use:enhance${enhance}><button formaction="?/removeToken" ${click}>Clear</button></form>`;
		expect(one(two(''))).toBe(1);
		expect(one(two("={confirmed('Save?')}"))).toBe(1);
		expect(one(two("={askFirst(({ action }) => action.search !== '?/removeToken' || confirm('Sure?'), submit)}"))).toBe(0);
		expect(one(two('', "onclick={(e) => { if (!confirm('Sure?')) e.preventDefault(); }}"))).toBe(0);
		// An action that is only a variable, a request in code, a component's prop.
		expect(one(form('use:enhance', '{del}'))).toBe(1);
		expect(one("<script>await fetch(`/automations/${id}?/deleteStep`, { method: 'POST' });</script>")).toBe(1);
		expect(one("<script>await fetch('/api/x', { method: 'DELETE' });</script>")).toBe(1);
		expect(one("<script>await post('deleteForm');</script>")).toBe(1);
		const field = (enhance: string) => ({ 'lib/components/Field.svelte': `<form method="POST" action="?/set" use:enhance${enhance}></form>` });
		expect(one('<Field removeAction="?/removeKey" />', field(''))).toBe(1);
		expect(one('<Field removeAction="?/removeKey" />', field("={askFirst(({ action }) => action.search !== removeAction || confirm('Sure?'))}"))).toBe(0);
	});

	it('the scan reads the app', () => {
		const found = Object.entries(sources).flatMap(([file, src]) => [...src.matchAll(/\?\/(\w+)/g)].filter((m) => TAKES_AWAY.test(m[1]!)).map((m) => `${file} ${m[1]}`));
		expect(new Set(found).size).toBeGreaterThan(50);
		// Nothing on the list is out of date.
		for (const key of Object.keys(PUT_BACK)) expect(found).toContain(key);
	});

	it('no .svelte file has a delete that asks nothing', () => {
		expect(unasked(sources)).toEqual([]);
	});

	it('the ones found in the release check now ask', () => {
		const src = (p: string) => sources[p]!;
		expect(src('templates/[id]/+page.svelte')).toContain('templateDeleteQuestion(data.template.name, data.use)');
		expect(src('templates/+page.svelte')).toContain('templateDeleteQuestion(t.name, data.uses[t.id])');
		expect(src('pages/[id]/+page.svelte')).toContain('pageDeleteQuestion(');
		expect(src('pages/+page.svelte')).toContain('pageDeleteQuestion(p.title, p.slug, p.published === 1)');
		expect(src('automations/[id]/+page.svelte')).toContain('automationDeleteQuestion(a.name, data.activeEnrollments)');
		expect(src('settings/api/+page.svelte')).toContain('revokedKeyDeleteQuestion(k.label)');
		expect(src('settings/webhooks/+page.svelte')).toContain('revokedKeyDeleteQuestion(k.label)');
		expect(src('settings/webhooks/+page.svelte')).toContain('webhookRevokeQuestion(k.label)');
		expect(pipelineSrc).toContain('pipelineRemoveQuestion(c.name)');
		expect(contactSrc).toContain('pipelineRemoveQuestion(');
	});
});

describe('the questions name the thing and what stops working', () => {
	it('template', () => {
		expect(templateDeleteQuestion('Monthly newsletter')).toBe('Delete the template “Monthly newsletter”? This can\'t be undone.');
		const all = templateDeleteQuestion('Monthly', { drafts: 2, scheduled: 3, archive: true });
		expect(all).toContain('2 drafts use it. They keep their text but lose this design.');
		expect(all).toContain('3 scheduled campaigns use it. They still go out with this design, unless you take them back to draft.');
		expect(all).toContain('The newsletter archive uses it: it goes back to the built-in design.');
		const one = templateDeleteQuestion('Monthly', { drafts: 1, scheduled: 1, archive: false });
		expect(one).toContain('1 draft uses it. It keeps its text but loses this design.');
		expect(one).toContain('1 scheduled campaign uses it. It still goes out with this design, unless you take it back to draft.');
		expect(one).not.toContain('archive');
		expect(templateDeleteQuestion('Monthly', { drafts: 0, scheduled: 1, archive: false })).not.toContain('draft uses');
	});

	it('page: a published page says its address stops working', () => {
		expect(pageDeleteQuestion('How you got here', 'how-you-got-here', false)).toBe('Delete the page “How you got here”? This can\'t be undone.');
		expect(pageDeleteQuestion('How you got here', 'how-you-got-here', true)).toContain('its address /p/how-you-got-here stops working');
	});

	it('automation, revoked key, pipeline card', () => {
		expect(automationDeleteQuestion('Welcome series')).toContain('“Welcome series”? Its steps and enrollment history go with it.');
		expect(automationDeleteQuestion('Welcome series')).not.toContain('contact');
		expect(automationDeleteQuestion('Welcome series', 1)).toContain('1 contact is in it now and leaves it.');
		expect(automationDeleteQuestion('Welcome series', 1200)).toContain('1,200 contacts are in it now and leave it.');
		expect(webhookRevokeQuestion('Site form')).toBe("Revoke the webhook “Site form”? Forms and tools that post to its address stop working. This can't be undone.");
		expect(contactFieldRemoveQuestion('Plan')).toBe("Remove “Plan” from this contact? Its value is deleted. This can't be undone.");
		expect(storedSecretQuestion('Postmark server token', 'X.')).toBe("Remove the Postmark server token saved in the app? It can't be shown again, so you would have to paste it again. X.");
		expect(revokedKeyDeleteQuestion('Site form')).toContain('“Site form” for good? It already stopped working');
		expect(pipelineRemoveQuestion('Ann Lee')).toBe("Remove Ann Lee from the pipeline? The card's value, note and next step are removed. The history is kept.");
	});

	it('no question has an em-dash', () => {
		const all = [
			templateDeleteQuestion('a', { drafts: 3, scheduled: 3, archive: true }),
			pageDeleteQuestion('a', 'a', true),
			automationDeleteQuestion('a', 2),
			webhookRevokeQuestion('a'),
			contactFieldRemoveQuestion('a'),
			storedSecretQuestion('a', 'b'),
			revokedKeyDeleteQuestion('a'),
			pipelineRemoveQuestion('a')
		];
		for (const q of all) expect(q).not.toMatch(/\u2014/);
	});
});

describe('templateUses', () => {
	it('counts draft and scheduled campaigns per template and the archive template', async () => {
		const t = (name: string) =>
			db.prepare("INSERT INTO templates (name, kind) VALUES (?, 'builder') RETURNING id").bind(name).first<{ id: number }>();
		const a = (await t('Uses 905 a'))!.id;
		const b = (await t('Uses 905 b'))!.id;
		const c = (await t('Uses 905 c'))!.id;
		const camp = (status: string, template: number) =>
			db
				.prepare("INSERT INTO campaigns (subject, body_md, body_html, from_email, status, template_id) VALUES ('S', 'x', 'x', 'a@b.example.net', ?, ?)")
				.bind(status, template)
				.run();
		await camp('draft', a);
		await camp('draft', a);
		await camp('scheduled', a);
		await camp('sent', a);
		await camp('sent', b);
		await db.prepare("INSERT INTO app_state (key, value) VALUES ('archive_template_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(c)).run();
		const uses = await templateUses(db);
		expect(uses[a]).toEqual({ drafts: 2, scheduled: 1, archive: false });
		expect(uses[b]).toBeUndefined();
		expect(uses[c]).toEqual({ drafts: 0, scheduled: 0, archive: true });
		await db.prepare("DELETE FROM app_state WHERE key = 'archive_template_id'").run();
	});

	it('an issue sent from a raw-HTML template looks the same once the template is deleted', () => {
		const issue = { body_blocks: null, body_md: '[HTML template: Old design]', body_html: '<h1>The real issue</h1>', from_email: 'a@b.example.net' };
		const before = issueContentHtml({ ...issue, template_kind: 'html' });
		expect(before).toContain('The real issue');
		expect(issueContentHtml({ ...issue, template_kind: null })).toBe(before);
		expect(issueTeaser({ ...issue, template_kind: null })).toBe('');
		// Written text is still text.
		expect(issueContentHtml({ ...issue, body_md: 'Hello [there]', template_kind: null })).toContain('Hello');
	});
});

describe('Pipeline: archived cards', () => {
	const cards = [
		{ value: 100, archived: 0 },
		{ value: 50, archived: 1 },
		{ value: null, archived: 0 }
	];

	it('a column counts like the header: archived contacts left out', () => {
		expect(columnCount(cards)).toEqual({ count: 2, total: 100 });
		expect(openDealsHeader([{ kind: 'open', cards }] as any)).toEqual({ count: 2, value: 100 });
		// The open columns add up to the header; won and lost columns follow the same rule but aren't in it.
		const board = [
			{ kind: 'open', cards },
			{ kind: 'open', cards: [{ value: 7, archived: 1 }, { value: 30, archived: 0 }] },
			{ kind: 'won', cards }
		];
		const open = board.filter((s) => s.kind === 'open').map((s) => columnCount(s.cards));
		expect(openDealsHeader(board)).toEqual({ count: open.reduce((n, c) => n + c.count, 0), value: open.reduce((n, c) => n + c.total, 0) });
		expect(columnCount([])).toEqual({ count: 0, total: 0 });
	});

	it('the card says Archived, and the contact page shows the result line', () => {
		expect(pipelineSrc).toContain('columnCount(s.cards)');
		expect(pipelineSrc).toMatch(/\{#if c\.archived\}<span class="badge"[^>]*>Archived<\/span>/);
		expect(contactSrc).toContain('{form.pipelineOk}');
	});
});

describe('report sentences say "an" where it is read with a vowel sound', () => {
	it('articleFor', () => {
		for (const s of ['8%', '8.5%', '80%', '85%', '89.9%', '11%', '11.5%', '18%', '800', '8', '8,000', '80', '89', '11', '18', '11,000', '18,000,000']) expect(articleFor(s)).toBe('an');
		for (const s of ['1%', '10%', '40%', '100%', '110%', '180%', '1,100', '12%', '0%', '1.8', '1.8%', '7.8%', '118%', '1,800', '']) expect(articleFor(s)).toBe('a');
	});

	const spec = { entity: 'pipeline', columns: [] } as unknown as ReportSpec;
	const result = (columns: string[], rows: Record<string, unknown>[]) =>
		({ columns: columns.map((key) => ({ key, label: key, format: key.endsWith('rate') ? 'pct' : 'int' })), rows, total: rows.length, truncated: false }) as unknown as ReportResult;

	it('win rate and the open / click rate trend', () => {
		expect(reportAnswer('win-rate', spec, result(['scope', 'won', 'lost', 'win_rate'], [{ scope: 'x', won: 17, lost: 3, win_rate: 85 }]))).toBe('17 won and 3 lost: an 85% win rate.');
		expect(reportAnswer('win-rate', spec, result(['scope', 'won', 'lost', 'win_rate'], [{ scope: 'x', won: 4, lost: 6, win_rate: 40 }]))).toBe('4 won and 6 lost: a 40% win rate.');
		const trend = reportAnswer('rate-trend', spec, result(['week', 'open_rate', 'click_rate'], [{ week: '2026-12-14', open_rate: 80, click_rate: 11 }]));
		expect(trend).toContain('have an 80% open rate and an 11% click rate');
	});

	it('the business review picks it too', () => {
		expect(reviewSrc).not.toMatch(/\ban? \$\{pctText\(/);
		expect(reviewSrc.match(/withArticle\(pctText\(rate\)\)/g)?.length).toBe(3);
	});
});
