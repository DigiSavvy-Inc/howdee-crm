// #769: split text on backticks into plain text and inline code, so Settings → Setup can show
// `npx wrangler …` as <code> without {@html}. Each part is rendered as a text node by Svelte, so
// nothing in the text can become markup. An unmatched backtick stays as a literal character.

export type InlinePart = { code: boolean; text: string };

/** `a \`b\` c` → [{text:'a '}, {code:true,text:'b'}, {text:' c'}]. Empty parts are dropped. */
export function splitInlineCode(text: string): InlinePart[] {
	const parts: InlinePart[] = [];
	const push = (code: boolean, t: string) => {
		if (!t) return;
		const last = parts[parts.length - 1];
		if (last && !last.code && !code) last.text += t;
		else parts.push({ code, text: t });
	};
	let rest = String(text ?? '');
	for (;;) {
		const open = rest.indexOf('`');
		if (open < 0) break;
		const close = rest.indexOf('`', open + 1);
		if (close < 0) break;
		push(false, rest.slice(0, open));
		const inner = rest.slice(open + 1, close);
		if (inner) push(true, inner);
		else push(false, '``');
		rest = rest.slice(close + 1);
	}
	push(false, rest);
	return parts;
}
