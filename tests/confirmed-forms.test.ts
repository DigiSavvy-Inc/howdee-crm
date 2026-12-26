import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SubmitFunction } from '$app/forms';
import { askFirst, confirmed } from '../src/lib/confirmed';
import { campaignUseText } from '../src/lib/delete-impact';

// `use:enhance` ignores preventDefault(), so a form that asked in `onsubmit` was posted even after
// Cancel. Every question goes through $lib/confirmed, which stops the form with cancel().

// Sources are bundled at build time: the Workers test runtime has no repo filesystem.
const sources = import.meta.glob('../src/**/*.svelte', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

/** Every opening <form> tag, with quotes and {…} respected (an arrow function holds a `>`). */
function formTags(src: string): { line: number; tag: string }[] {
	const out: { line: number; tag: string }[] = [];
	for (const m of src.matchAll(/<form\b/g)) {
		let depth = 0;
		let quote = '';
		let i = m.index + 5;
		for (; i < src.length; i++) {
			const c = src[i];
			if (quote) {
				if (c === quote && src[i - 1] !== '\\') quote = '';
			} else if (c === '{') depth++;
			else if (c === '}') depth--;
			else if (depth === 0 && (c === '"' || c === "'")) quote = c;
			else if (depth === 0 && c === '>') break;
		}
		out.push({ line: src.slice(0, m.index).split('\n').length, tag: src.slice(m.index, i + 1) });
	}
	return out;
}
/** An enhanced form with its own submit handler: whatever it calls, it can't stop the post. */
const broken = (tag: string) => /\buse:\w*enhance\b/i.test(tag) && /\bon:?submit\b/.test(tag);

describe('no enhanced form relies on onsubmit to stop it', () => {
	it('the scan sees what it must', () => {
		const one = (s: string) => formTags(s).map((f) => broken(f.tag));
		expect(one(`<form method="POST" use:enhance onsubmit={(e) => { if (!confirm('x > y')) e.preventDefault(); }}>`)).toEqual([true]);
		expect(one(`<form use:enhance={() => done} class="a"\n onsubmit={ask}>`)).toEqual([true]);
		expect(one(`<form onsubmit={(e) => e.preventDefault()}><form use:enhance={confirmed('Sure?')}>`)).toEqual([false, false]);
	});

	it('no .svelte file has one', () => {
		const all = Object.entries(sources).flatMap(([file, src]) => formTags(src).map((f) => ({ file, ...f })));
		expect(all.filter((f) => /use:enhance/.test(f.tag)).length).toBeGreaterThan(300); // the scan reads the app
		expect(all.filter((f) => broken(f.tag)).map((f) => `${f.file}:${f.line}`)).toEqual([]);
	});
});

// #891: what a submit function can still get wrong, and wrapper actions that call enhance().
const libSources = import.meta.glob('../src/**/*.ts', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

/** The text inside the first `use:<action>={…}` of a form tag ('' when it has none). */
function enhanceExpr(tag: string): string {
	const m = /\buse:(\w+)=\{/.exec(tag);
	if (!m) return '';
	let depth = 1;
	let i = m.index + m[0].length;
	for (; i < tag.length && depth; i++) {
		if (tag[i] === '{') depth++;
		else if (tag[i] === '}') depth--;
	}
	return tag.slice(m.index + m[0].length, i - 1);
}
/**
 * What a form's submit function says, also when the tag only names it: `use:enhance={del}` or
 * `use:enhance={track('clear')}` is followed to `function del` / `const del =` in the same file.
 */
function submitSource(tag: string, src: string): string {
	const expr = enhanceExpr(tag);
	const named = /^\s*(\w+)\s*(?:\([^)]*\))?\s*$/.exec(expr)?.[1];
	if (!named || named === 'confirmed' || named === 'askFirst') return expr;
	const def = new RegExp(`(?:function\\s+${named}\\b|\\b(?:const|let)\\s+${named}\\b[^=]*=(?!=|>))`).exec(src);
	if (!def) return expr;
	// Up to where its own brackets close: the end of a function body, or of a const's expression.
	let depth = 0;
	for (let i = def.index; i < src.length; i++) {
		if ('({['.includes(src[i])) depth++;
		else if (')}]'.includes(src[i])) depth--;
		if (depth === 0 && (src[i] === '}' || src[i] === ';' || (src[i] === '\n' && !/(=>|=)\s*$/.test(src.slice(def.index, i)))) && i > def.index + def[0].length) return src.slice(def.index, i + 1);
	}
	return src.slice(def.index);
}
/** Asks with confirm() and never calls cancel(): Cancel posts the form anyway. */
const asksWithoutCancel = (expr: string) => /\bconfirm\(/.test(expr) && !/\bcancel\(\)/.test(expr) && !/\b(askFirst|confirmed)\(/.test(expr);
/**
 * Work after cancel() (a busy flag, a call that sets one): cancel() stops the post but not the code
 * after it. Fine after it: `return;`, the end of the block, or returning a callback (never run).
 */
function workAfterCancel(expr: string): string | null {
	for (const m of expr.matchAll(/\bcancel\(\)/g)) {
		if (/return\s*$/.test(expr.slice(Math.max(0, m.index - 7), m.index))) continue;
		const rest = expr.slice(m.index + 'cancel()'.length).replace(/^\s*;?\s*/, '');
		if (/^(return\s*;?\s*(\}|$)|return\s+(async\s+)?(\([^)]*\)|\w+)\s*=>|\}|\)|$)/.test(rest)) continue;
		return rest.slice(0, 60);
	}
	return null;
}
/** A spread on an enhanced form can carry an `onsubmit` the scan can't see. */
const spreads = (tag: string) => /\{\s*\.\.\./.test(tag);
/** Functions whose first parameter is passed to enhance(): actions that enhance the form they are on. */
function wrapperActions(srcs: Record<string, string>): Set<string> {
	const out = new Set<string>();
	for (const src of Object.values(srcs)) {
		for (const m of src.matchAll(/(?:function\s+(\w+)\s*\(\s*(\w+)|const\s+(\w+)\s*=\s*\(\s*(\w+))/g)) {
			const name = m[1] ?? m[3];
			const param = m[2] ?? m[4];
			if (new RegExp(`\\benhance\\(\\s*${param}\\b`).test(src.slice(m.index, m.index + 600))) out.add(name);
		}
	}
	return out;
}
const enhancedBy = (tag: string, wrappers: Set<string>) => /\buse:\w*enhance\b/i.test(tag) || [...wrappers].some((w) => new RegExp(`\\buse:${w}\\b`).test(tag));

describe('enhanced forms ask the right way (#891)', () => {
	it('the checks see what they must', () => {
		expect(asksWithoutCancel(`() => { if (!confirm('Sure?')) return; busy = true; }`)).toBe(true);
		expect(asksWithoutCancel(`confirmed('Sure?')`)).toBe(false);
		expect(asksWithoutCancel(`askFirst(() => confirm('Sure?'))`)).toBe(false);
		expect(asksWithoutCancel(`({ cancel }) => { if (!confirm('Sure?')) cancel(); }`)).toBe(false);
		// The Settings → Domain Clear form before #891: Cancel left `busy` set.
		expect(workAfterCancel(`({ cancel }) => {\n if (!confirm('Clear?')) cancel();\n return track('clear')();\n }`)).not.toBeNull();
		expect(workAfterCancel(`({ cancel }) => { if (!confirm('x')) cancel(); busy = true; }`)).not.toBeNull();
		expect(workAfterCancel(`({ cancel }) => { if (!confirm('x')) { cancel(); return; } busy = true; }`)).toBeNull();
		expect(workAfterCancel(`({ cancel }) => { if (!confirm('x')) cancel();\n return async ({ update }) => update(); }`)).toBeNull();
		expect(workAfterCancel(`({ cancel }) => { if (!confirm('x')) return cancel(); busy = true; }`)).toBeNull();
		const page = `<script>\nconst del = () => {\n\tif (!confirm('Sure?')) return;\n\tbusy = true;\n};\nfunction ok() { return 1; }\n</script><form use:enhance={del}>`;
		expect(asksWithoutCancel(submitSource('<form use:enhance={del}>', page))).toBe(true);
		expect(submitSource('<form use:enhance={ok}>', page)).toBe('function ok() { return 1; }');
		expect(spreads(`<form {...rest} use:enhance>`)).toBe(true);
		const w = wrapperActions({ a: `function submit(node: HTMLFormElement, fn?: SubmitFunction) { return enhance(node, fn); }` });
		expect(w.has('submit')).toBe(true);
		expect(enhancedBy(`<form use:submit onsubmit={x}>`, w)).toBe(true);
		expect(wrapperActions({ a: `const md = (text: string) => render(text); enhance(form)` }).has('md')).toBe(false);
	});

	it('no .svelte file asks without cancel(), works after cancel(), spreads props or puts onsubmit on a wrapper action', () => {
		const wrappers = wrapperActions({ ...libSources, ...sources });
		const forms = Object.entries(sources).flatMap(([file, src]) => formTags(src).map((f) => ({ file, src, ...f })));
		const enhanced = forms.filter((f) => enhancedBy(f.tag, wrappers));
		// It really follows named functions (not an empty scan).
		expect(enhanced.filter((f) => submitSource(f.tag, f.src) !== enhanceExpr(f.tag)).length).toBeGreaterThan(20);
		const where = (f: { file: string; line: number }) => `${f.file}:${f.line}`;
		expect(enhanced.filter((f) => asksWithoutCancel(submitSource(f.tag, f.src))).map(where)).toEqual([]);
		expect(enhanced.filter((f) => workAfterCancel(submitSource(f.tag, f.src)) !== null).map(where)).toEqual([]);
		expect(enhanced.filter((f) => spreads(f.tag)).map(where)).toEqual([]);
		expect(enhanced.filter((f) => /\bon:?submit\b/.test(f.tag)).map(where)).toEqual([]);
	});
});

describe('confirmed / askFirst', () => {
	afterEach(() => vi.unstubAllGlobals());

	/** What `use:enhance` does with a submit function: call it, and post unless cancel() was called. */
	async function submit(fn: SubmitFunction, fields: Record<string, string> = {}) {
		const formData = new FormData();
		for (const [k, v] of Object.entries(fields)) formData.set(k, v);
		const cancel = vi.fn();
		const post = vi.fn();
		const callback = await fn({ formData, cancel } as unknown as Parameters<SubmitFunction>[0]);
		if (!cancel.mock.calls.length) post(Object.fromEntries(formData));
		return { cancel, post, callback };
	}
	const answer = (yes: boolean) => {
		const ask = vi.fn((_: string) => yes);
		vi.stubGlobal('confirm', ask);
		return ask;
	};

	it('Cancel: cancel() is called, nothing is posted, `after` does not run', async () => {
		const ask = answer(false);
		const after = vi.fn();
		const r = await submit(confirmed('Delete it?', after));
		expect(ask).toHaveBeenCalledWith('Delete it?');
		expect(r.cancel).toHaveBeenCalledTimes(1);
		expect(r.post).not.toHaveBeenCalled();
		expect(after).not.toHaveBeenCalled();
	});

	it('OK: posted, and the form does what it did before', async () => {
		answer(true);
		const done = async () => {};
		const r = await submit(confirmed('Delete it?', () => done), { id: '4' });
		expect(r.cancel).not.toHaveBeenCalled();
		expect(r.post).toHaveBeenCalledWith({ id: '4' });
		expect(r.callback).toBe(done);
		// Without `after`, undefined = SvelteKit's normal behaviour.
		expect((await submit(confirmed('Delete it?'))).callback).toBeUndefined();
	});

	it('the message is read at the click; null asks nothing', async () => {
		const ask = answer(true);
		let n: number | null = 1;
		const fn = confirmed(() => (n === null ? null : `Retry ${n}?`));
		n = 5;
		await submit(fn);
		expect(ask).toHaveBeenLastCalledWith('Retry 5?');
		n = null;
		const r = await submit(fn);
		expect(ask).toHaveBeenCalledTimes(1);
		expect(r.post).toHaveBeenCalledTimes(1);
	});

	it('askFirst may add to what is posted (a typed confirmation)', async () => {
		const fn = askFirst(({ formData }) => {
			formData.set('confirm', 'delete');
			return true;
		});
		expect((await submit(fn, { id: '1' })).post).toHaveBeenCalledWith({ id: '1', confirm: 'delete' });
		expect((await submit(askFirst(() => false))).post).not.toHaveBeenCalled();
	});
});

describe('campaignUseText', () => {
	it('a campaign that only leaves the group out is not called a send', () => {
		expect(campaignUseText(1)).toBe('sent to by 1 campaign');
		expect(campaignUseText(1, 1)).toBe('left out by 1 campaign');
		expect(campaignUseText(3, 1)).toBe('sent to by 2 campaigns and left out by 1 campaign');
	});
});
