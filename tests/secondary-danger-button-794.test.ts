// #794: a button with both `secondary` and `danger` (or the older `danger-text`) had red
// text on the red `button.danger` background. app.css now styles it once.
import { describe, expect, it } from 'vitest';

const raw = import.meta.glob(['../src/app.css', '../src/**/*.svelte'], {
	query: '?raw',
	import: 'default',
	eager: true
}) as Record<string, string>;
const css = Object.entries(raw).find(([k]) => k.endsWith('src/app.css'))?.[1] ?? '';

/** The declarations of the first rule whose selector list contains `selector`. */
function ruleFor(selector: string): string {
	const re = /([^{}]+)\{([^{}]*)\}/g;
	for (const m of css.matchAll(re)) {
		const selectors = m[1]
			.replace(/\/\*[\s\S]*?\*\//g, '')
			.split(',')
			.map((s) => s.trim());
		if (selectors.includes(selector)) return m[2];
	}
	return '';
}

describe('secondary danger button (#794)', () => {
	it('has its own rule: clear background, danger text', () => {
		for (const sel of ['button.secondary.danger', 'button.secondary.danger-text']) {
			const body = ruleFor(sel);
			expect(body, sel).toMatch(/background:\s*var\(--btn-bg\)/);
			expect(body, sel).toMatch(/color:\s*var\(--danger\)/);
			expect(body, sel).not.toMatch(/var\(--error\)/);
		}
	});

	it('covers hover, active, focus and disabled', () => {
		expect(ruleFor('button.secondary.danger:hover')).toMatch(/background:\s*var\(--btn-hover\)/);
		expect(ruleFor('button.secondary.danger:active')).toMatch(/background:\s*var\(--btn-hover\)/);
		expect(ruleFor('button.secondary.danger:focus-visible')).toMatch(/--focus-halo/);
		const disabled = ruleFor('button.secondary.danger:disabled');
		expect(disabled).toMatch(/background:\s*var\(--neutral-3\)/);
		expect(disabled).toMatch(/color:\s*var\(--neutral-6\)/);
	});

	it('comes after button.danger, so it wins the cascade', () => {
		expect(css.indexOf('button.secondary.danger,')).toBeGreaterThan(css.indexOf('button.danger {'));
	});

	it('no page sets danger text colour on a bare .danger button rule', () => {
		for (const [file, src] of Object.entries(raw)) {
			if (!file.endsWith('.svelte')) continue;
			const style = src.slice(src.indexOf('<style'));
			if (!/class="[^"]*\bsecondary\b[^"]*\bdanger\b/.test(src)) continue;
			expect(style, file).not.toMatch(/(^|[\s}])(button)?\.danger\s*\{[^}]*color:\s*var\(--danger\)/);
		}
	});
});
