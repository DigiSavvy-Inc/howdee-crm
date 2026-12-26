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
