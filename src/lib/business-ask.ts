// Ask about your business (#882): the pure, universal parts of the box on Reports and the
// Business review. The example questions and which data each needs, the "Ask why" question for
// a review finding, what the box does with its text after an answer, and the checks run on the
// model's answer before it is shown: every figure is matched against that run's report results
// (`reportFigures` + `checkFigures`), and for a member any money amount is removed (`redactMoney`).
// Links are limited to app pages by the Markdown renderer (`appLinksOnly` in assistant-markdown.ts).
// The server side is ./server/ai/business-ask.ts. User docs: docs/reports.md → Ask about your business.

export const ASK_QUESTION_MAX = 1000;
export const ASK_EXAMPLES_MIN = 4;
export const ASK_EXAMPLES_MAX = 6;

/** What an example question needs to exist in this account before it is offered. */
export type AskDataKey = 'contacts' | 'campaigns' | 'deals' | 'wins' | 'winsDropped' | 'forms' | 'automations' | 'site';
export type AskData = Record<AskDataKey, boolean>;

/** An example is offered only when all it takes for granted is true here (`winsDropped`: fewer wins than before). */
export const ASK_EXAMPLES: readonly { needs: readonly AskDataKey[]; text: string }[] = [
	{ needs: ['winsDropped'], text: 'Why did wins drop in the last 30 days?' },
	{ needs: ['campaigns'], text: 'Which emails got the most clicks in the last 30 days?' },
	{ needs: ['contacts'], text: 'How did my audience grow in the last 30 days, and why?' },
	{ needs: ['campaigns'], text: 'How many people unsubscribed in the last 30 days, and after which emails?' },
	{ needs: ['wins', 'campaigns'], text: 'Which emails came before the deals we won?' },
	{ needs: ['wins'], text: 'How long does it take us to win a deal?' },
	{ needs: ['deals'], text: 'How many deals are in each stage of my pipeline?' },
	{ needs: ['forms'], text: 'Which forms brought in the most sign-ups this month?' },
	{ needs: ['automations'], text: 'Where do people leave my automations early?' },
	{ needs: ['site'], text: 'Which pages on my site get the most visits?' },
	{ needs: ['contacts'], text: 'Which sources bring in the most new contacts?' }
];

/** Questions any account with contacts can ask, used only to reach {@link ASK_EXAMPLES_MIN}. */
export const ASK_GENERAL_EXAMPLES: readonly string[] = [
	'How many of my contacts are subscribed?',
	'Which month brought in the most new contacts?',
	'How do new contacts this month compare with last month?'
];

/** Example questions whose data exists, in catalog order: 4 to 6 for any account that has contacts. */
export function pickExamples(has: AskData): string[] {
	const out = ASK_EXAMPLES.filter((e) => e.needs.every((key) => has[key]))
		.slice(0, ASK_EXAMPLES_MAX)
		.map((e) => e.text);
	if (has.contacts) for (const text of ASK_GENERAL_EXAMPLES) if (out.length < ASK_EXAMPLES_MIN) out.push(text);
	return out;
}

const ASK_SETTINGS = 'Settings → Assistant';

/** A setup message in parts, so an admin gets "Settings → Assistant" as a link. */
export function setupParts(message: string): { text: string; link: boolean }[] {
	return message
		.split(ASK_SETTINGS)
		.flatMap((text, i) => (i === 0 ? [{ text, link: false }] : [{ text: ASK_SETTINGS, link: true }, { text, link: false }]))
		.filter((part) => part.text !== '');
}

/** The question an "Ask why" link puts in the box, for a review finding and its period. */
export function askWhyQuestion(headline: string, period: string): string {
	const h = headline.trim().replace(/[.!?]+$/, '');
	const q = period.trim() ? `Why did this happen: ${h} (${period.trim()})?` : `Why did this happen: ${h}?`;
	return q.slice(0, ASK_QUESTION_MAX);
}

/** The box's link for "Ask why": the same page, the question in `ask`, scrolled to the box. */
export function askWhyHref(question: string, params: Record<string, string> = {}): string {
	const q = new URLSearchParams({ ...params, ask: question });
	return `?${q.toString()}#ask`;
}

/** The box's text and whether the next question starts a new conversation. */
export type AskDraft = { question: string; fresh: boolean };

/** "Ask why" (also while an answer is being written): its text, and the next question is a new conversation. */
export function draftFromAskWhy(question: string): AskDraft {
	return { question: question.slice(0, ASK_QUESTION_MAX), fresh: true };
}

/** After an answer the box is emptied, unless "Ask why" filled it while the answer was being written. */
export function draftAfterAnswer(draft: AskDraft, sent: string): AskDraft {
	if (draft.fresh || draft.question.trim() !== sent) return draft;
	return { question: '', fresh: false };
}

// ---- money ------------------------------------------------------------------------------------

// Codes that are also everyday words or names (TOP, ALL, TRY, PHP, MAD) are left out on purpose.
const CODE = '(?:USD|EUR|GBP|CAD|AUD|NZD|CHF|JPY|CNY|INR|MXN|BRL|ZAR|SEK|NOK|DKK|PLN|CZK|HUF|SGD|HKD|KRW|THB|AED|SAR|ILS)';
const CURRENCY_WORD =
	'(?:(?:US|Canadian|Australian|New Zealand)\\s)?(?:dollars?|bucks|euros?|pounds?(?:\\ssterling)?|cents?|yen|yuan|rupees?|pesos?|francs?|kron(?:a|or|e|er)|reais)';
const SYMBOL = '(?:(?<![A-Za-z])[A-Za-z]{1,2})?\\p{Sc}';
const NUMBER = '(?:(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?|\\.\\d+)';
const AMOUNT = `${NUMBER}(?:\\s?(?:k|mn?|bn?|thousand|million|billion)(?![A-Za-z0-9]))?`;
const GAP = '[\\s*_]{0,4}'; // a space or Markdown emphasis between the amount and its currency
const RANGE = `${AMOUNT}(?:\\s?(?:-|–|—|to)\\s?(?:\\p{Sc}\\s?)?${AMOUNT})?`;
const NUMBER_WORD =
	'(?:an?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|half|and)';
const MONEY = new RegExp(
	[
		`(?:${SYMBOL}|(?<![A-Za-z0-9])${CODE})${GAP}[-−]?${RANGE}(?:${GAP}(?:${CODE}|${CURRENCY_WORD})(?![A-Za-z]))?`,
		`(?<![A-Za-z0-9.,])${RANGE}${GAP}(?:\\p{Sc}|(?:${CODE}|${CURRENCY_WORD})(?![A-Za-z]))`,
		// Repeats are capped, so a long run of number words can't make this slow.
		`(?<![A-Za-z])${NUMBER_WORD}(?:[\\s-]{1,3}${NUMBER_WORD}){0,15}\\s{1,3}${CURRENCY_WORD}(?![A-Za-z])`
	].join('|'),
	'giu'
);

export const MONEY_REMOVED = '(admin only)';
export const MONEY_NOTE = 'Money amounts are for admins only, so they were removed from this answer.';

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `labels` found in `text` as whole words, longest first, each replaced by `put(label, index)`. */
function replaceLabels(text: string, labels: readonly string[], put: (found: string) => string): string {
	const list = [...new Set(labels.map((l) => l.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
	const lower = text.toLowerCase();
	for (const label of list) {
		if (!lower.includes(label.toLowerCase())) continue;
		text = text.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(label)}(?![\\p{L}\\p{N}])`, 'giu'), put);
	}
	return text;
}

/**
 * For a member: every amount written with a currency sign, code or word replaced by
 * {@link MONEY_REMOVED}. `labels` are names from this run's results (a campaign called "Save $50
 * today"): those are not amounts and stay as they are.
 */
export function redactMoney(text: string, labels: readonly string[] = []): { text: string; removed: number } {
	const kept: string[] = [];
	// A name counts only when it says something besides the amount.
	const names = labels.filter((l) => {
		const rest = l.replace(MONEY, '');
		return rest !== l && /\p{L}{3}/u.test(rest);
	});
	// Each name becomes one private-use character while the amounts are looked for.
	const masked = replaceLabels(text.replace(/[-]/g, ''), names, (found) => {
		if (kept.length >= 6000) return found;
		kept.push(found);
		return String.fromCharCode(0xe000 + kept.length - 1);
	});
	let removed = 0;
	const out = masked
		.replace(MONEY, () => {
			removed++;
			return MONEY_REMOVED;
		})
		.replace(/[-]/g, (c) => kept[c.charCodeAt(0) - 0xe000] ?? '');
	return { text: out, removed };
}

// ---- what a report result says ------------------------------------------------------------------

export type ValueKind = 'number' | 'percent' | 'points' | 'money';
/** `change`: the change since the previous period, the only percentage an answer writes with a + or -. */
export type ReportValue = { value: number; kind: ValueKind; change?: boolean };
/** One report run: the values an answer may quote, and the names in it (whose digits are not figures). */
export type ReportFigures = { values: ReportValue[]; labels: string[] };

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function kindOf(format: unknown): ValueKind {
	return format === 'pct' ? 'percent' : format === 'currency' ? 'money' : 'number';
}

/** A text cell that is only amounts with their currency codes ("EUR 500.00, GBP 20.00"). */
const MONEY_LIST = new RegExp(`^${CODE}\\s[\\d,]+(?:\\.\\d+)?(?:,\\s${CODE}\\s[\\d,]+(?:\\.\\d+)?)*$`);

/**
 * What a `get_report_results` answer lets an answer quote: numbers in the rows, the total, the
 * comparison (previous values and changes, the summary, groups found only before, the previous total)
 * and figures written in the report's own warnings and notices. Record ids, dates, links, names and
 * the length of a list are never values.
 */
export function reportFigures(result: unknown): ReportFigures {
	const values: ReportValue[] = [];
	const labels: string[] = [];
	const r = obj(result);
	if (!r) return { values, labels };
	const add = (v: unknown, kind: ValueKind) => {
		const n = typeof v === 'number' ? v : typeof v === 'string' && /^-?\d+(?:\.\d+)?$/.test(v.trim()) ? Number(v) : NaN;
		if (Number.isFinite(n)) values.push({ value: n, kind });
	};
	const name = (v: unknown) => {
		if (typeof v === 'string' && v.trim()) labels.push(v.trim());
	};
	const prose = (v: unknown) => {
		if (typeof v === 'string') for (const f of figuresIn(v)) values.push({ value: f.value, kind: f.kind === 'ratio' ? 'number' : f.kind });
	};

	name(r.name);
	const formats = new Map<string, unknown>();
	for (const c of list(r.columns).map(obj)) {
		if (!c || typeof c.key !== 'string') continue;
		formats.set(c.key, c.format);
		name(c.label);
	}
	const isId = (key: string) => /(?:^|_)ids?$/.test(key);
	for (const row of list(r.rows).map(obj)) {
		for (const [key, cell] of Object.entries(row ?? {})) {
			const format = formats.get(key);
			if (isId(key) || format === undefined || format === 'date') continue;
			if (format !== 'text') add(cell, kindOf(format));
			else if (typeof cell === 'number') add(cell, 'number');
			else if (typeof cell === 'string' && MONEY_LIST.test(cell)) prose(cell);
			else name(cell);
		}
	}
	add(r.total, 'number');

	const compare = obj(r.compare);
	if (compare) {
		const metrics = new Map<string, Record<string, unknown>>();
		for (const m of list(compare.metrics).map(obj)) if (m && typeof m.key === 'string') metrics.set(m.key, m);
		const change = (v: unknown, unit: unknown) => {
			if (typeof v === 'number') values.push({ value: v, kind: unit === 'points' ? 'points' : 'percent', change: true });
		};
		const cells = (v: unknown) => {
			for (const [key, raw] of Object.entries(obj(v) ?? {})) {
				const cell = obj(raw);
				const format = metrics.get(key)?.format ?? formats.get(key);
				add(cell?.previous, kindOf(format));
				change(cell?.change, metrics.get(key)?.unit ?? (format === 'pct' ? 'points' : 'percent'));
			}
		};
		for (const row of list(compare.rows)) cells(row);
		for (const group of list(compare.only_previous).map(obj)) {
			if (!group) continue;
			name(group.label);
			for (const v of Object.values(obj(group.fields) ?? {})) name(v);
			for (const [key, v] of Object.entries(obj(group.current) ?? {})) add(v, kindOf(metrics.get(key)?.format ?? formats.get(key)));
			cells(group.cells);
		}
		for (const s of list(compare.summary).map(obj)) {
			if (!s) continue;
			name(s.label);
			add(s.current, kindOf(s.format));
			add(s.previous, kindOf(s.format));
			change(s.change, s.unit);
		}
		add(compare.previous_total, 'number');
		for (const n of list(compare.notes)) prose(n);
	}
	for (const n of [...list(r.warnings), ...list(r.notices), r.compare_unavailable]) prose(n);
	return { values, labels: [...new Set(labels)] };
}

// ---- the figure check -----------------------------------------------------------------------

export type Figure = {
	/** As written, for the note. */
	raw: string;
	value: number;
	/** Half of the last digit written: 12.4k stands for 12,350 to 12,450. */
	tolerance: number;
	kind: ValueKind | 'ratio';
	/** Written with "about", "around", "nearly" or "roughly" in front. */
	approx: boolean;
	/** An explicit + or - in front. */
	sign: '+' | '-' | null;
	line: number;
};

const MONTH =
	'(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\b\\.?';
const DAY = '\\d{1,2}(?:st|nd|rd|th)?(?![\\w%]|[.,]\\d)';
const YEAR = '(?:19|20)\\d{2}(?![\\w%]|[.,]\\d)';
/** "In December 12 deals were won": the 12 counts deals, it is not a day. */
const COUNTED =
	'(?!\\s+(?:new|more|fewer|of|out|wins?|won|deals?|contacts?|people|persons?|emails?|sends?|opens?|clicks?|campaigns?|forms?|submissions?|sign-?ups?|unsubscrib\\w*|subscribers?|visits?|visitors?|leads?|customers?|companies|company|replies|reply|bounces?|removals?|hours?|invoices?|payments?|percent)\\b)';
const RANGE_JOIN = '\\s?(?:-|–|—|to|through|and)\\s?';
const DATES: readonly RegExp[] = [
	/\b\d{4}-\d{2}(?:-\d{2})?(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?(?!\d)/g,
	/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g,
	new RegExp(`\\b${MONTH}\\s+${DAY}(?:${RANGE_JOIN}${DAY}(?!\\s+${MONTH}))?,?\\s+${YEAR}`, 'g'),
	new RegExp(`\\b${MONTH}\\s+${DAY}${COUNTED}(?:${RANGE_JOIN}${DAY}(?!\\s+${MONTH})${COUNTED})?`, 'g'),
	new RegExp(`(?<![\\d.,$])\\b(?:${DAY}${RANGE_JOIN})?${DAY}\\s+${MONTH}(?:,?\\s+${YEAR})?`, 'g'),
	new RegExp(`\\b${MONTH},?\\s+${YEAR}`, 'g'),
	/\b\d{1,2}(?::\d{2}){1,2}(?:\s?[ap]\.?m\b\.?)?/gi,
	/\b\d{1,2}\s?[ap]m\b/gi,
	// A year only where the words around it make it one.
	new RegExp(
		`\\b(?:in|since|during|year|early|mid|late|spring|summer|autumn|fall|winter|FY|Q[1-4]|(?:end|start|beginning|half|rest|quarter) of)[\\s-]+${YEAR}${COUNTED}`,
		'gi'
	)
];
const UNIT = '(?:days?|weeks?|months?|quarters?|years?|hours?|minutes?|d|w|m|mo|y)';
/** "the last 30 days", "previous 12m": how long a period is, not a figure. "45 days to win" is one. */
const PERIOD_BEFORE = /\b(?:last|past|previous|prior|preceding|next|first|earlier|same|these|those|recent|full|every|(?:within|over)(?:\s+(?:the|a))?)\s+$/i;
/** "over 45 days to win" is a duration, not a period. */
const DURATION = new RegExp(`^[\\s-]?${UNIT}\\s+to\\s+(?!date\\b)[a-z]`);
const APPROX = /\b(?:about|around|nearly|roughly)\s+$/i;
const PERIOD_AFTER = new RegExp(`^[\\s-]?${UNIT}(?![A-Za-z0-9])`, 'i');
const PERIOD_NOUN = new RegExp(`^[\\s-]?${UNIT}\\s+(?:periods?|windows?|ranges?|trends?|views?|comparisons?|stretch|before|earlier|prior|ago)\\b`, 'i');
const SCALES: Record<string, number> = { k: 1e3, thousand: 1e3, m: 1e6, mn: 1e6, million: 1e6, b: 1e9, bn: 1e9, billion: 1e9 };
const TOKEN = new RegExp(`(?<![A-Za-z0-9]|\\d\\.)${NUMBER}`, 'g');
const MONEY_LEAD = new RegExp(`(?:${SYMBOL}|(?<![A-Za-z0-9])${CODE})\\s?$`, 'iu');
const MONEY_TAIL = new RegExp(`^\\s?(?:\\p{Sc}|(?:${CODE}|${CURRENCY_WORD})(?![A-Za-z]))`, 'iu');

/** The text as a reader sees it, without the parts whose digits are not figures: names, link targets, dates, times, list numbering. */
function figureText(text: string, labels: readonly string[]): string {
	let t = text
		.replace(/^[ \t]*\[[^\]\n]+\]:[ \t]*\S.*$/gm, ' ')
		.replace(/\]\([^)\n]*\)/g, '] ')
		.replace(/\bhttps?:\/\/[^\s<>)]+/gi, ' ');
	t = replaceLabels(
		t,
		labels.filter((l) => l.length >= 3 && /\d/.test(l) && /\p{L}/u.test(l)),
		() => ' '
	);
	t = t
		.replace(/(?<![\w.])\/[A-Za-z][\w\-./?=&%#+:]*/g, ' ')
		.replace(/[*`~]/g, '')
		.replace(/(?<![A-Za-z0-9])_+|_+(?![A-Za-z0-9])/g, '')
		.replace(/^[ \t>]*\d{1,2}[.)][ \t]/gm, ' ');
	for (const re of DATES) t = t.replace(re, ' ');
	return t.replace(new RegExp(`(?<![A-Za-z0-9])(${CODE})(?=\\d)`, 'gi'), '$1 ');
}

/** Every figure in an answer. `labels` are names from the results, whose own digits are not figures. */
export function figuresIn(text: string, labels: readonly string[] = []): Figure[] {
	const t = figureText(text, labels);
	const out: Figure[] = [];
	for (const m of t.matchAll(TOKEN)) {
		const at = m.index ?? 0;
		let before = t.slice(Math.max(0, at - 40), at);
		let after = t.slice(at + m[0].length, at + m[0].length + 60);
		if (/^(?:st|nd|rd|th)\b/.test(after)) continue;
		if (/#\s?$/.test(before)) continue; // "Campaign #47" is a name
		if (PERIOD_NOUN.test(after) || (PERIOD_BEFORE.test(before) && PERIOD_AFTER.test(after) && !DURATION.test(after))) continue;
		const digits = m[0].replaceAll(',', '');
		// "the top 5 pages" is how many the answer lists, not a figure.
		if (/\btop\s+$/i.test(before) && /^\d{1,2}$/.test(digits) && !/^\s?(?:%|percent)/i.test(after)) continue;

		let raw = m[0];
		let scale = 1;
		const s = /^(?:\s?(thousand|million|billion)|(k|mn?|bn?))(?![A-Za-z0-9])/i.exec(after);
		if (s) {
			scale = SCALES[(s[1] ?? s[2]).toLowerCase()];
			raw += s[0];
			after = after.slice(s[0].length);
		} else if (/^[A-Z]{1,3}(?![A-Za-z0-9])/.test(after) && !MONEY_TAIL.test(after)) continue; // 2FA, 3D

		let sign: Figure['sign'] = null;
		const readSign = () => {
			const g = /(^|[\s(|:])([+\-−])$/.exec(before);
			if (!g || sign) return;
			sign = g[2] === '+' ? '+' : '-';
			before = before.slice(0, -1);
			raw = `${g[2]}${raw}`;
		};
		// "$-5" and "-$5".
		const inner = /(\p{Sc}\s?)[-−]$/u.exec(before);
		if (inner) {
			sign = '-';
			before = before.slice(0, -1);
			raw = `-${raw}`;
		} else readSign();
		let kind: Figure['kind'] = 'number';
		const lead = MONEY_LEAD.exec(before);
		if (lead) {
			kind = 'money';
			raw = `${lead[0]}${raw}`;
			before = before.slice(0, -lead[0].length);
			readSign();
		}
		const tails: [RegExp, Figure['kind']][] = [
			[/^\s?(?:%|percent\b|per cent\b)/i, 'percent'],
			[/^[\s-]?(?:percentage points?|points?|pts?|pp)\b/i, 'points'],
			[/^\s?(?:x|×|times)(?![A-Za-z0-9])/i, 'ratio'],
			[MONEY_TAIL, 'money']
		];
		for (const [re, k] of tails) {
			const tail = re.exec(after);
			if (!tail) continue;
			if (kind !== 'money') kind = k;
			if (k !== 'points' && k !== 'ratio') raw += tail[0];
			break;
		}
		const decimals = digits.includes('.') ? digits.length - digits.indexOf('.') - 1 : 0;
		out.push({
			raw: raw.trim(),
			value: Number(digits) * scale * (sign === '-' ? -1 : 1),
			tolerance: 0.5 * 10 ** -decimals * scale + 1e-9,
			kind,
			approx: APPROX.test(before),
			sign,
			line: t.slice(0, at).split('\n').length
		});
	}
	return out;
}

const SAME_KIND: Record<Figure['kind'], readonly ValueKind[]> = {
	number: ['number', 'money'], // an amount may be written without its currency
	money: ['money'],
	percent: ['percent'],
	points: ['points', 'number'], // "85 points" is a score
	ratio: ['number']
};

/**
 * The figure as written is this value: the same kind, the same digits, and the same sign when one is
 * written. After "about" (and the like) the value rounded to 2 significant figures also matches.
 */
export function figureMatches(f: Figure, v: ReportValue): boolean {
	if (!SAME_KIND[f.kind].includes(v.kind)) return false;
	if (f.sign && f.kind === 'percent' && !v.change) return false;
	if (f.sign && v.value !== 0 && v.value < 0 !== (f.sign === '-')) return false;
	if (Math.abs(Math.abs(v.value) - Math.abs(f.value)) <= f.tolerance) return true;
	return f.approx && v.value !== 0 && Math.abs(Number(Math.abs(v.value).toPrecision(2)) - Math.abs(f.value)) <= 1e-9 * Math.abs(f.value);
}

type Shown = ReportValue & { line: number; figure: number };

/**
 * A figure the model worked out: accepted only as the difference or sum of two figures that are both
 * in the answer and both confirmed by the same report, or as their ratio (a percentage, a percent
 * change or "2x") when all three are in the same line.
 */
function derivedFrom(f: Figure, shown: readonly Shown[]): boolean {
	const near = (n: number) => Number.isFinite(n) && n !== 0 && Math.abs(Math.abs(n) - Math.abs(f.value)) <= f.tolerance;
	for (let i = 0; i < shown.length; i++) {
		for (let j = 0; j < shown.length; j++) {
			const [a, b] = [shown[i], shown[j]];
			if (a.figure === b.figure) continue;
			if (a.kind !== b.kind) continue;
			if (a.kind === 'percent') {
				if (f.kind === 'points' && near(a.value - b.value)) return true;
				continue;
			}
			if (a.kind === 'points') continue;
			if (f.kind === a.kind || (f.kind === 'number' && a.kind === 'money')) {
				if (near(a.value - b.value) || near(a.value + b.value)) return true;
			} else if (a.line === f.line && b.line === f.line && b.value !== 0) {
				if (f.kind === 'ratio' && near(a.value / b.value)) return true;
				if (f.kind === 'percent' && (near((a.value / b.value) * 100) || near(((a.value - b.value) / Math.abs(b.value)) * 100))) return true;
			}
		}
	}
	return false;
}

export type FigureCheck = {
	figures: number;
	/** The figures that match nothing, each written form once, in order. */
	unchecked: string[];
	/** Per report, only the values this answer quoted: what a follow-up in the same thread may repeat. */
	confirmed: ReportFigures[];
};

export function checkFigures(text: string, reports: readonly ReportFigures[]): FigureCheck {
	const figures = figuresIn(
		text,
		reports.flatMap((r) => r.labels)
	);
	const shown: Shown[][] = reports.map(() => []);
	const direct = figures.map((f, figure) => {
		let found = false;
		reports.forEach((r, i) => {
			const seen = new Set<string>();
			for (const v of r.values) {
				const id = `${v.kind}:${v.value}:${v.change ?? false}`;
				if (seen.has(id) || !figureMatches(f, v)) continue;
				seen.add(id);
				shown[i].push({ ...v, line: f.line, figure });
				found = true;
			}
		});
		return found;
	});
	const unchecked: string[] = [];
	figures.forEach((f, i) => {
		if (direct[i] || unchecked.includes(f.raw) || shown.some((s) => derivedFrom(f, s))) return;
		unchecked.push(f.raw);
	});
	const confirmed = reports
		.map((r, i) => ({ values: shown[i].map(({ value, kind, change }) => ({ value, kind, ...(change ? { change } : {}) })), labels: r.labels }))
		.filter((r) => r.values.length || r.labels.length);
	return { figures: figures.length, unchecked, confirmed };
}

export function uncheckedNote(unchecked: readonly string[]): string | null {
	if (!unchecked.length) return null;
	return `These figures could not be checked against the reports used: ${unchecked.join(', ')}. Treat them as unconfirmed.`;
}
