// #833: the two link rules, `stripAppValues` ($lib/link-strip: matching and storing) and
// `displayLink` ($lib/link-display: output), and every surface that outputs, stores or matches a
// clicked link or a stored address. Nothing here sends, schedules or enrolls.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { stripAppValues, MATCH_STRIP, UNSUBSCRIBE_PAGE_LABEL } from '../src/lib/link-strip';
import { displayLink, displayLinkHref, displayLinksInText, excerptLinksShown, looksLikeValue } from '../src/lib/link-display';
import { publicEventDetail } from '../src/lib/server/link-display';
import { campaignLinks } from '../src/lib/server/campaign-read';
import { recentActivity } from '../src/lib/server/activity';
import { feedExportCsv } from '../src/lib/server/contacts-overview';
import { triggerLinkOptions } from '../src/lib/server/engagement-trigger-read';
import { engagementNote } from '../src/lib/server/engagement-trigger';
import { timelineDetail } from '../src/lib/server/automation-flow';
import { storedTriggerProblem } from '../src/lib/server/automation-write';
import { triggersForOutput, triggersOf } from '../src/lib/server/automation-triggers';
import { ruleMatches } from '../src/lib/server/scoring/engine';
import {
	BARE_ORIGIN_PATTERN_ERROR,
	clickedLinkMatches,
	linkNeedsReview,
	normalizeEngagementConfig,
	parseEngagementConfig,
	PATTERN_REVIEW_PROBLEM,
	PLAIN_BARE_ORIGIN_ERROR,
	UNSUBSCRIBE_PATTERN_ERROR,
	triggerConfigForOutput,
	type LinkPattern
} from '../src/lib/engagement-trigger';
import { clearDomainCache, SEEN_BASE_URL_KEY } from '../src/lib/server/public-url';
import { generateApiKey } from '../src/lib/server/api-keys';
import { runTool } from '../src/lib/server/ai/tools';
import { createForm, getForm, submissionsCsv } from '../src/lib/server/forms';
import { handleSubmission } from '../src/lib/server/form-submit';
import { emptyForm } from '../src/lib/forms';
import { GET as eventsGET } from '../src/routes/api/v1/events/+server';
import { GET as submissionsGET } from '../src/routes/api/v1/forms/[id]/submissions/+server';
import { GET as conversationsGET } from '../src/routes/api/v1/contacts/[id]/conversations/+server';
import { load as contactLoad } from '../src/routes/contacts/[id]/+page.server';
import { actions as automationActions } from '../src/routes/automations/[id]/+page.server';
import { PUT as specPUT } from '../src/routes/api/v1/automations/[id]/spec/+server';
import { addTrigger, HELD_PATTERN_ERROR, readSpec, removeTrigger, replaceSpec, setTrigger, setTriggers, storedTriggerId, updateTrigger } from '../src/lib/server/automation-write';
import { previewText } from '../src/lib/server/conversations';
import { urlContains } from '../src/lib/server/scoring/engine';

const db = (env as { DB: D1Database }).DB;
const APP = 'crm.myapp.example';
const opts = { appHosts: [APP] };

/** Long values built from short parts (no literal of 40 or more base64-like characters). */
const join = (...parts: string[]) => parts.join('');
const B64 = join('aZ3kQ9', 'mP2xW7', 'bN4c'); // 16: upper, lower, digits
const B64_SHORT = B64.slice(0, 15);
const HEX = join('0f3a9c', '7d2e4b', '1c5a'); // 16 hex
const HEX_SHORT = HEX.slice(0, 15);
const CASES20 = join('aBcDeF', 'gHiJkL', 'mNoPqR', 'sT'); // 20, both cases, no digit
const UUID = ['3f2a9c1e', '7d2e', '4b1c', '9a5f', '0c6e8b2d4f1a'].join('-');
/** The app's link token shape: <base36>.<base36>.<22 base64url>. */
const LINK_TOKEN = ['k3x9', 'm1q2z7', join('Zq8Lw2', 'Pr5Tt0', 'Xy4Ab1', 'Cd9f')].join('.');
/** The app's unsubscribe token shape: eyJ… . signature. */
const SIG43 = join('Sfl0KxwR', 'JSMeKKF2', 'QT4fwpMe', 'Jf36POk6', 'aB3dE5f', 'Gh7j');
const UNSUB_TOKEN = [join('eyJjIjox', 'LCJrIjoy'), SIG43].join('.');
/** 32 random bytes in base64url (confirm, invite, reset, verify). */
const RANDOM43 = join('q7Xk2Lm9', 'Pz4Rt1Vw', '8Yb3Nc6D', 'fH0Js5Gu', 'Ae2Wo9Ki', 'L1x');
const ID22 = join('Tk3Lp9', 'Qz2Wx7', 'Rm4Nb8', 'Cv9q');
const SNAP_TOKEN = [join('eyJqIjox', 'LCJrIjoy'), SIG43].join('.');
const OPEN_TOKEN = [ID22, join('Hs8Jd3', 'Kf6Lg1', 'Mn5Bv2', 'Cx3w')].join('.');
const CLICK_TOKEN = [ID22, join('aHR0cHM6', 'Ly9leGFt'), join('Hs8Jd3', 'Kf6Lg1', 'Mn5Bv2', 'Cx3w')].join('.');
const TWO_PART = [join('abc123de'), join('fgh456ij')].join('.'); // 17, two parts mixing letters and digits

// --- stripAppValues ------------------------------------------------------------------------

describe('stripAppValues', () => {
	it('leaves a link without app values byte for byte', () => {
		for (const raw of [
			'https://ourco.example/pricing',
			'HTTPS://Shop.Example/Item?id=42',
			'https://shop.example/item?id=42&amp;color=red',
			'https://site.example/?page_id=45',
			'https://ourco.example/a%20b?q=1#frag',
			'https://ourco.example/a?',
			`https://ourco.example/a?key=${HEX_SHORT}`,
			`https://vendor.example/unsubscribe?t=${B64}`,
			`https://vendor.example/f/x?c=short`,
			`https://ourco.example/a?email=ann@corp.test`,
			// dsv in the middle without the app token's shape: untouched.
			`https://shop.example/item?id=42&dsv=plain&key=${HEX}`,
			// Third-party token-route look-alikes: untouched.
			'https://x.example/reset/b',
			'https://x.example/verify/step-3',
			'https://x.example/t/c/topic-b',
			'https://x.example/confirm/abc',
			'https://x.example/t/o/pixel.gif',
			'https://x.example/snapshot/approve/yes'
		]) {
			expect(stripAppValues(raw, opts), raw).toEqual({ kind: 'link', text: raw, changed: false });
		}
	});

	const cases: [string, string, string][] = [
		['dsv alone', `https://ourco.example/a?dsv=${LINK_TOKEN}`, 'https://ourco.example/a'],
		['dsv last, before a hash', `https://ourco.example/a?plan=pro&dsv=${LINK_TOKEN}#faq`, 'https://ourco.example/a?plan=pro#faq'],
		['dsv as &amp;', `https://ourco.example/a?plan=pro&amp;dsv=${LINK_TOKEN}`, 'https://ourco.example/a?plan=pro'],
		['dsv first', `https://ourco.example/a?dsv=${LINK_TOKEN}&plan=pro`, 'https://ourco.example/a?plan=pro'],
		['dsv with the token shape, mid-query', `https://site.example/a?x=1&dsv=${LINK_TOKEN}&utm_source=news`, 'https://site.example/a?x=1&utm_source=news'],
		['dsv with the token shape, mid-query, &amp;', `https://site.example/a?x=1&amp;dsv=${LINK_TOKEN}&amp;utm_source=news`, 'https://site.example/a?x=1&amp;utm_source=news'],
		['form link c with the token shape, mid-query', `https://old.example/f/signup?x=1&c=${LINK_TOKEN}&y=2`, 'https://old.example/f/signup?x=1&y=2'],
		['form link c on the app host', `https://${APP}/f/signup?c=${LINK_TOKEN}`, `https://${APP}/f/signup`],
		['form link c on an old host, app token shape', `https://old.example/f/signup?c=${LINK_TOKEN}`, 'https://old.example/f/signup'],
		['any token-route segment on the app host', `https://${APP}/confirm/${B64_SHORT}`, `https://${APP}/confirm/[hidden]`],
		['confirm token, unlisted host', `https://old.example/confirm/${RANDOM43}`, 'https://old.example/confirm/[hidden]'],
		['invite token, unlisted host', `https://old.example/invite/${RANDOM43}`, 'https://old.example/invite/[hidden]'],
		['reset token, unlisted host', `https://old.example/reset/${RANDOM43}`, 'https://old.example/reset/[hidden]'],
		['verify token, unlisted host', `https://old.example/verify/${RANDOM43}`, 'https://old.example/verify/[hidden]'],
		['snapshot token, unlisted host', `https://old.example/snapshot/approve/${SNAP_TOKEN}`, 'https://old.example/snapshot/approve/[hidden]'],
		['open token, unlisted host', `https://old.example/t/o/${OPEN_TOKEN}`, 'https://old.example/t/o/[hidden]'],
		['click token, unlisted host', `https://old.example/t/c/${CLICK_TOKEN}`, 'https://old.example/t/c/[hidden]']
	];
	it.each(cases)('%s', (_what, raw, out) => {
		expect(stripAppValues(raw, opts)).toEqual({ kind: 'link', text: out, changed: true });
	});

	it('in matching mode, only token shapes count: app tokens stripped, look-alikes untouched', () => {
		for (const [raw, out] of [
			[`https://old.example/reset/${RANDOM43}`, 'https://old.example/reset/[hidden]'],
			[`https://old.example/t/o/${OPEN_TOKEN}`, 'https://old.example/t/o/[hidden]'],
			[`https://${APP}/t/c/${CLICK_TOKEN}`, `https://${APP}/t/c/[hidden]`]
		]) {
			expect(stripAppValues(raw, MATCH_STRIP).text).toBe(out);
			expect(displayLink(raw, opts).text).toBe(out);
		}
		for (const raw of [`https://${APP}/reset/b`, 'https://x.example/t/c/topic-a', `https://${APP}/verify/step-2`]) {
			expect(stripAppValues(raw, MATCH_STRIP)).toEqual({ kind: 'link', text: raw, changed: false });
		}
	});

	it('collapses the app’s unsubscribe links; another site’s stays a link', () => {
		for (const raw of [`https://${APP}/unsubscribe?t=${B64}`, `https://${APP}/unsubscribe/one-click?t=${B64}`, `https://${APP}/unsubscribe`, `https://old.example/unsubscribe?t=${UNSUB_TOKEN}`]) {
			expect(stripAppValues(raw, opts).kind, raw).toBe('unsubscribe');
		}
		expect(stripAppValues(`https://vendor.example/unsubscribe?t=${B64}`, opts).kind).toBe('link');
	});

	it('leaves anything that is not an http(s) link alone, and never throws', () => {
		for (const raw of ['id=42', '/pricing', 'mailto:ann@corp.test', 'https://']) expect(stripAppValues(raw, opts)).toMatchObject({ kind: 'other', text: raw });
		expect(stripAppValues(null)).toEqual({ kind: 'other', text: '', changed: false });
	});
});

// --- displayLink ---------------------------------------------------------------------------

describe('displayLink', () => {
	const cases: [string, string, string, boolean][] = [
		['plain', 'https://ourco.example/pricing', 'https://ourco.example/pricing', false],
		['utm kept', 'https://ourco.example/a?utm_source=news&utm_medium=email&utm_campaign=spring&utm_term=x&utm_content=hero&ref=nav', 'https://ourco.example/a?utm_source=news&utm_medium=email&utm_campaign=spring&utm_term=x&utm_content=hero&ref=nav', false],
		['content ids kept', 'https://shop.example/item?id=42&page_id=45&product_id=7', 'https://shop.example/item?id=42&page_id=45&product_id=7', false],
		['a 12-digit content id kept', 'https://shop.example/p?id=123456789012', 'https://shop.example/p?id=123456789012', false],
		['dotted file name kept', 'https://ourco.example/files/annual-report-2025.pdf', 'https://ourco.example/files/annual-report-2025.pdf', false],
		['version path kept', 'https://ourco.example/docs/v2.10.4/guide', 'https://ourco.example/docs/v2.10.4/guide', false],
		['dsv', `https://ourco.example/a?dsv=${LINK_TOKEN}`, 'https://ourco.example/a', true],
		['custom field link with key', `https://portal.example/login?key=${HEX_SHORT}&lang=en`, 'https://portal.example/login?lang=en', true],
		['person parameters', 'https://ourco.example/a?contact_id=12&subscriber_id=3&user_id=4&mc_eid=9&e=1', 'https://ourco.example/a', true],
		['email in a value', 'https://ourco.example/a?who=ann%40corp.test', 'https://ourco.example/a', true],
		['email as a bare part', 'https://site.example/?person@example.test', 'https://site.example/', true],
		['email as a name', 'https://site.example/?ann@corp.test=1&x=2', 'https://site.example/?x=2', true],
		['email in a utm value', 'https://ourco.example/a?utm_source=ann@corp.test', 'https://ourco.example/a', true],
		['long utm value', `https://ourco.example/a?utm_campaign=${'spring-sale-'.repeat(10)}`, 'https://ourco.example/a', true],
		['UUID in a path', `https://ourco.example/cancellations/${UUID}`, 'https://ourco.example/cancellations/[hidden]', true],
		['UUID in utm_content', `https://ourco.example/a?utm_content=${UUID}`, 'https://ourco.example/a', true],
		['hex at 16', `https://ourco.example/a?x=${HEX}`, 'https://ourco.example/a', true],
		['hex at 15', `https://ourco.example/a?x=${HEX_SHORT}`, `https://ourco.example/a?x=${HEX_SHORT}`, false],
		['base64url at 16', `https://ourco.example/a?x=${B64}`, 'https://ourco.example/a', true],
		['base64url at 15', `https://ourco.example/a?x=${B64_SHORT}`, `https://ourco.example/a?x=${B64_SHORT}`, false],
		['20 characters, both cases, no digit', `https://ourco.example/doc/${CASES20}`, 'https://ourco.example/doc/[hidden]', true],
		['two-part dotted value', `https://ourco.example/a?x=${TWO_PART}`, 'https://ourco.example/a', true],
		['16 digits', 'https://ourco.example/a?n=4111111111111111', 'https://ourco.example/a', true],
		['matrix parameter', `https://ourco.example/shop;jsessionid=${HEX}/cart`, 'https://ourco.example/shop/cart', true],
		['fragment parameters', 'https://ourco.example/a#access=1', 'https://ourco.example/a', true],
		['third-party unsubscribe kept as a link', `https://vendor.example/unsubscribe?t=${B64}`, 'https://vendor.example/unsubscribe', true],
		['third-party unsubscribe, plain', 'https://vendor.example/unsubscribe?list=news', 'https://vendor.example/unsubscribe?list=news', false],
		['a slug with a version number', 'https://ourco.example/blog/whats-new-in-v2.0.1', 'https://ourco.example/blog/whats-new-in-v2.0.1', false],
		['an @ encoded twice in the path', 'https://ourco.example/p/person%2540example.test', 'https://ourco.example/p/[hidden]', true],
		['an encoded = in a name', 'https://ourco.example/a?email%3Dperson=1&x=2', 'https://ourco.example/a?x=2', true],
		['third-party token-route look-alike', 'https://x.example/reset/b', 'https://x.example/reset/b', false]
	];
	it.each(cases)('%s', (_what, raw, shown, changed) => {
		expect(displayLink(raw, opts)).toEqual({ kind: 'link', text: shown, changed });
	});

	it('the app’s unsubscribe page is the label; unreadable is "Link"; never throws', () => {
		expect(displayLink(`https://${APP}/unsubscribe?t=${B64}`, opts)).toEqual({ kind: 'unsubscribe', text: UNSUBSCRIBE_PAGE_LABEL, changed: true });
		for (const raw of ['not a link', 'mailto:ann@corp.test', 'https://', '', null, 42, `javascript:alert(${LINK_TOKEN})`]) {
			expect(displayLink(raw, opts)).toEqual({ kind: 'unreadable', text: 'Link', changed: true });
		}
	});

	it('links only an unchanged link, and cleans links inside text', () => {
		expect(displayLinkHref('https://ourco.example/a', opts)).toBe('https://ourco.example/a');
		expect(displayLinkHref(`https://ourco.example/a?dsv=${LINK_TOKEN}`, opts)).toBeNull();
		expect(displayLinksInText(`see https://${APP}/unsubscribe?t=${B64} or https://ourco.example/a?dsv=${LINK_TOKEN}`, opts)).toBe('see Unsubscribe page or https://ourco.example/a');
	});

	it('a link over 4,000 characters in text is one label, with nothing after it left raw', () => {
		const long = `https://ourco.example/a?pad=${'x'.repeat(4100)}&t=${UNSUB_TOKEN}`;
		expect(displayLinksInText(`go ${long} now`, opts)).toBe('go Link now');
	});

	it('changes only the characters of a link or an app-shaped value: every other character comes back', () => {
		const L = 'https://ourco.example/pricing-and-plans/enterprise-annual-billing-options';
		const U = `https://${APP}/unsubscribe?t=${UNSUB_TOKEN}`;
		const replies = [
			`See ${L}\n&nbsp;Thanks`,
			`See ${L}\n??Really`,
			`See ${L}\n=====\nSig`,
			`See ${L}\n#launch`,
			`${L}\nThanks-again\nAlex`,
			`${L}\nAlternatively call me.`,
			'https://a.example/?q=\nanotherword here',
			`> On Monday you wrote:\n> Unsubscribe: ${U}\n> Thanks\n\nSure.`,
			`>> nested ${L}\n>> ?dsv=${LINK_TOKEN}\n> end`,
			`Best,\n--\nAlex\nhttps://ourco.example/about?ref=sig`,
			`Divider\n-----\n${U}\n-----`,
			`Loving #launch and #spring\n${L}#launch`,
			`- item one ${L}\n- item two\n* item three`,
			`1. first\n2. second ${U}`,
			`At the end ${L}`,
			'No links here at all.\nJust two lines.',
			'Tabs\tand  double  spaces\r\nand CRLF\r\n',
			`Token on its own line:\nutm=1&dsv=${LINK_TOKEN}\nnext`,
			`Form: https://${APP}/f/signup\n?c=${LINK_TOKEN}\nThanks`,
			`Quoted value\n> t=${UNSUB_TOKEN}\n> bye`,
			`Emoji-free punctuation (${L}), [${L}] and "${L}".`,
			''
		];
		expect(replies.length).toBeGreaterThanOrEqual(20);
		const links = /(?<![A-Za-z0-9])https?:\/\/[^\s"“”<>]+/gi;
		const runs = [
			/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g,
			/(?<![A-Za-z0-9_.-])[0-9a-z]{1,13}\.[0-9a-z]{1,13}\.[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/g,
			/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/g,
			/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g
		];
		const bare = (text: string, output: boolean) => {
			let t = text.replace(links, '');
			if (output) t = t.replace(/\[hidden\]|Unsubscribe page|\bLink\b/g, '');
			else for (const re of runs) t = t.replace(re, '');
			return t;
		};
		for (const reply of replies) {
			const out = displayLinksInText(reply, opts)!;
			expect(bare(out, true), reply).toBe(bare(reply, false));
			for (const v of [UNSUB_TOKEN, LINK_TOKEN]) expect(out, reply).not.toContain(v);
		}
	});

	it('a wrapped continuation carrying an app value on its own line is masked', () => {
		expect(displayLinksInText(`See https://ourco.example/pricing?x=1\n&utm=1&dsv=${LINK_TOKEN}\nbye`, opts)).toBe('See https://ourco.example/pricing?x=1\n&utm=1&dsv=[hidden]\nbye');
		expect(displayLinksInText(`https://${APP}/f/signup\n?c=${LINK_TOKEN}`, opts)).toBe(`https://${APP}/f/signup\n?c=[hidden]`);
		expect(displayLinksInText(`https://${APP}/unsubscribe\n?t=${UNSUB_TOKEN}`, opts)).toBe('Unsubscribe page\n?t=[hidden]');
		// An excerpt never cleans a link cut at its end.
		const late = `${'word '.repeat(4)}https://ourco.example/a?dsv=${LINK_TOKEN}`;
		expect(excerptLinksShown(`${late}${'x'.repeat(5000)}`, 10, opts)).toBe('word word ');
	});

	it('an excerpt of text with no space at all is a hard cut of the cleaned text, never raw', () => {
		// One unbroken run of value characters: it may be part of a value, so nothing is shown.
		expect(excerptLinksShown('x'.repeat(20000), 10, opts)).toBe('');
		expect(excerptLinksShown(`${'x'.repeat(30)}.${'y'.repeat(20000)}`, 50, opts)).toBe('');
		// A value whose first part has no length limit, longer than the window: none of it is shown.
		const longValue = `eyJ${'A'.repeat(4100)}.${'S'.repeat(43)}`;
		const longOut = excerptLinksShown(`${longValue}/${'z'.repeat(5000)}`, 50, opts)!;
		expect(longOut).toBe('');
		expect(longOut).not.toContain('eyJ');
		expect(longOut).not.toContain('AAAA');
		// A link that runs to the window's end is dropped, the text before it kept.
		const linkTail = `${'w'.repeat(20)}"https://site.example/p?dsv=${LINK_TOKEN}${'y'.repeat(5000)}`;
		expect(excerptLinksShown(linkTail, 30, opts)).toBe(`${'w'.repeat(20)}"`);
		// One link that is the whole window is over the link cap: the label, never its text.
		expect(excerptLinksShown(`https://site.example/p?dsv=${LINK_TOKEN}${'y'.repeat(9000)}`, 30, opts)).toBe('Link');
		// A value cut by the window's end, after enough hidden values that the cleaned text would
		// bring it inside `max`: left out.
		const max = 1088;
		const text = `${`${RANDOM43}&`.repeat(115)}=${LINK_TOKEN}&${'z'.repeat(5000)}`;
		expect(displayLinksInText(text.slice(0, max + 4000), opts)).toContain(LINK_TOKEN.slice(0, 12));
		const out = excerptLinksShown(text, max, opts)!;
		expect(out).toBe(`${'[hidden]&'.repeat(115)}=`);
		expect(out).not.toContain(LINK_TOKEN.slice(0, 4));
		expect(out).not.toContain(RANDOM43);
	});

	it('stays fast on hostile input (capped and linear)', () => {
		const time = (f: () => unknown) => {
			const t = performance.now();
			f();
			return Math.round(performance.now() - t);
		};
		const shapes = (n: number) => ({
			eyJ: 'eyJ'.repeat(Math.ceil(n / 3)).slice(0, n),
			soft: Array.from({ length: Math.ceil(n / 22) }, () => 'https://a.example/q=x=').join('\n').slice(0, n),
			longLines: Array.from({ length: Math.ceil(n / 70) }, (_, i) => (i === 0 ? 'https://ourco.example/' + 'p'.repeat(48) : '/' + 'q'.repeat(68))).join('\n').slice(0, n)
		});
		const timings: Record<string, number> = {};
		for (const n of [20_000, 200_000]) {
			for (const [name, text] of Object.entries(shapes(n))) timings[`${name}@${n}`] = time(() => displayLinksInText(text, opts));
		}
		console.log('hostile text timings (ms)', JSON.stringify(timings));
		for (const ms of Object.values(timings)) expect(ms).toBeLessThan(1000);
		const hostile = 'https://ourco.example/a?x=' + 'a.'.repeat(100_000);
		expect(displayLink(hostile, opts)).toEqual({ kind: 'unreadable', text: 'Link', changed: true });
		expect(time(() => looksLikeValue('a.'.repeat(100_000)))).toBeLessThan(1000);
		// Past the cap, the rest is a fixed marker, never returned as it was.
		const over = displayLinksInText(`${'word '.repeat(10_001)}${UNSUB_TOKEN}`, opts)!;
		expect(over.endsWith('[text cut]')).toBe(true);
		expect(over).not.toContain(UNSUB_TOKEN);
	});
});

// --- matching: the click trigger and the scoring rule --------------------------------------

describe('matching uses stripAppValues only', () => {
	const stored = (link: LinkPattern) => parseEngagementConfig('email_clicked', JSON.stringify({ link })).link as LinkPattern;

	it('content parameters are never dropped: patterns match exactly what they matched before', () => {
		const item = stored({ op: 'equals', value: 'https://shop.example/item?id=42' });
		expect(item).toEqual({ op: 'equals', value: 'https://shop.example/item?id=42' });
		expect(clickedLinkMatches('https://shop.example/item?id=42', item)).toBe(true);
		expect(clickedLinkMatches('https://shop.example/item?id=43', item)).toBe(false);
		const page = stored({ op: 'equals', value: 'https://site.example/?page_id=45' });
		expect(page.value).toBe('https://site.example/?page_id=45');
		expect(clickedLinkMatches('https://site.example/?page_id=46', page)).toBe(false);
		const partial = stored({ op: 'contains', value: 'id=42' });
		expect(clickedLinkMatches('https://shop.example/item?id=42', partial)).toBe(true);
		const start = stored({ op: 'starts_with', value: 'https://shop.example/item?id=4' });
		expect(clickedLinkMatches('https://shop.example/item?id=42', start)).toBe(true);
		expect(clickedLinkMatches('https://shop.example/other', start)).toBe(false);
	});

	it('a pattern stored with one person’s dsv matches every clicker of that link and no other link', () => {
		const p = stored({ op: 'equals', value: `https://shop.example/item?id=42&dsv=${LINK_TOKEN}` });
		expect(p).toEqual({ op: 'equals', value: 'https://shop.example/item?id=42' });
		const other = ['k9', 'z1', join('Ab3Cd5', 'Ef7Gh9', 'Ij1Kl3', 'Mn7p')].join('.');
		expect(clickedLinkMatches(`https://shop.example/item?id=42&dsv=${other}`, p)).toBe(true);
		expect(clickedLinkMatches(`https://shop.example/item?id=43&dsv=${other}`, p)).toBe(false);
	});

	it('a pattern that strips to a bare origin is refused, and one stored before needs review and enrolls nobody', () => {
		const saved = normalizeEngagementConfig('email_clicked', { link: { op: 'equals', value: `https://shop.example/?dsv=${LINK_TOKEN}` } });
		expect(saved).toEqual({ ok: false, error: BARE_ORIGIN_PATTERN_ERROR });
		// Typed exactly: allowed.
		expect(normalizeEngagementConfig('email_clicked', { link: { op: 'starts_with', value: 'https://shop.example/' } }).ok).toBe(true);
		const json = JSON.stringify({ link: { op: 'starts_with', value: `https://shop.example/?dsv=${LINK_TOKEN}` } });
		const cfg = parseEngagementConfig('email_clicked', json);
		expect(cfg.link).toEqual({ op: 'starts_with', value: 'https://shop.example/', review: true });
		expect(linkNeedsReview(cfg)).toBe(true);
		expect(clickedLinkMatches('https://shop.example/anything', cfg.link as LinkPattern)).toBe(false);
		expect(JSON.stringify(cfg)).not.toContain(LINK_TOKEN);
	});

	it('a pattern on the unsubscribe page is refused, and one stored before needs review', () => {
		expect(normalizeEngagementConfig('email_clicked', { link: { op: 'equals', value: 'Unsubscribe page' } })).toEqual({ ok: false, error: UNSUBSCRIBE_PATTERN_ERROR });
		expect(normalizeEngagementConfig('email_clicked', { link: { op: 'equals', value: `https://old.example/unsubscribe?t=${UNSUB_TOKEN}` } })).toEqual({ ok: false, error: UNSUBSCRIBE_PATTERN_ERROR });
		const old = parseEngagementConfig('email_clicked', JSON.stringify({ link: { op: 'equals', value: `https://old.example/unsubscribe?t=${UNSUB_TOKEN}` } }));
		expect(old.link).toEqual({ op: 'equals', value: 'Unsubscribe page', review: true });
	});

	it('a review pattern is an activation problem', async () => {
		const json = JSON.stringify({ link: { op: 'equals', value: `https://shop.example/?dsv=${LINK_TOKEN}` } });
		expect(await storedTriggerProblem(db, { trigger_type: 'email_clicked', trigger_config: json } as any)).toBe(PATTERN_REVIEW_PROBLEM);
	});

	it('the scoring rule url_contains: as before, plus a click carrying one recipient’s value', () => {
		const row = (url: string) => ({ id: 1, contact_id: 1, at: '2026-06-01T00:00:00.000Z', types: ['email_click' as const], url });
		// As before: the stored link contains the value.
		expect(ruleMatches('email_click', { url_contains: 'dsv=' }, row(`https://ourco.example/a?dsv=${LINK_TOKEN}`))).toBe(true);
		expect(ruleMatches('email_click', { url_contains: 'id=42' }, row('https://shop.example/item?id=42'))).toBe(true);
		// The one change: a click carrying one recipient's value matches a rule on the link without it.
		expect(ruleMatches('email_click', { url_contains: 'https://ourco.example/a#faq' }, row(`https://ourco.example/a?dsv=${LINK_TOKEN}#faq`))).toBe(true);
		// Neighbours are never joined.
		expect(ruleMatches('email_click', { url_contains: 'a=1&b=2' }, row(`https://ourco.example/p?a=1&dsv=${LINK_TOKEN}&b=2`))).toBe(false);
	});

	it('the timeline line stores the link without app values and is shown through displayLink', () => {
		const note = engagementNote('email_clicked', `https://portal.example/login?key=${HEX_SHORT}&dsv=${LINK_TOKEN}`, { id: 1, subject: 'June' });
		expect(note).toBe(`clicked https://portal.example/login?key=${HEX_SHORT} in “June”`);
		expect(timelineDetail('trigger:email_clicked', note)).toBe('clicked https://portal.example/login in “June”');
	});
});

// --- every surface ---------------------------------------------------------------------------

/** Per-person values on the surfaces; none may appear in any output. */
const VALUES = [0, 1, 2].map((i) => ['k' + i, 'm' + i + 'q', join('Zq8Lw2', 'Pr5Tt0', 'Xy4Ab', String(i), 'Cd9f')].join('.'));

async function one(sql: string, ...binds: unknown[]): Promise<number> {
	return (await db.prepare(sql).bind(...binds).first<{ id: number }>())!.id;
}

async function cleanup() {
	const campaigns = `(SELECT id FROM campaigns WHERE subject LIKE 'l833%')`;
	await db.batch([
		db.prepare(`DELETE FROM events WHERE campaign_id IN ${campaigns}`),
		db.prepare(`DELETE FROM replies WHERE from_email LIKE '%@l833.test'`),
		db.prepare(`DELETE FROM recipients WHERE campaign_id IN ${campaigns}`),
		db.prepare(`DELETE FROM campaigns WHERE subject LIKE 'l833%'`),
		db.prepare(`DELETE FROM lists WHERE name LIKE 'l833%'`),
		db.prepare(`DELETE FROM form_submissions WHERE form_id IN (SELECT id FROM forms WHERE name LIKE 'l833%')`),
		db.prepare(`DELETE FROM forms WHERE name LIKE 'l833%'`),
		db.prepare(`DELETE FROM automation_triggers WHERE automation_id IN (SELECT id FROM automations WHERE name LIKE 'l833%')`),
		db.prepare(`DELETE FROM automations WHERE name LIKE 'l833%'`),
		db.prepare(`DELETE FROM contacts WHERE email LIKE '%@l833.test'`),
		db.prepare(`DELETE FROM api_keys WHERE label = 'l833'`),
		db.prepare(`DELETE FROM users WHERE github_login = 'l833-member'`),
		db.prepare(`DELETE FROM app_state WHERE key = ? AND value = ?`).bind(SEEN_BASE_URL_KEY, `https://${APP}`)
	]);
	clearDomainCache();
}

beforeEach(cleanup);
afterEach(cleanup);

async function appHost() {
	await db.prepare(`INSERT OR REPLACE INTO app_state (key, value) VALUES (?, ?)`).bind(SEEN_BASE_URL_KEY, `https://${APP}`).run();
	clearDomainCache();
}

async function readKey(): Promise<string> {
	const k = await generateApiKey();
	await db.prepare(`INSERT INTO api_keys (label, token_hash, token_prefix, token_last4, scope) VALUES ('l833', ?, ?, ?, 'read')`).bind(k.tokenHash, k.prefix, k.last4).run();
	return k.token;
}

function apiEvent(path: string, token: string, params: Record<string, string> = {}) {
	const url = new URL(`https://app.test${path}`);
	return { request: new Request(url, { headers: { authorization: `Bearer ${token}` } }), platform: { env }, url, params, locals: {} } as any;
}

async function assistant(name: string, input: Record<string, unknown>) {
	await db.prepare(`INSERT OR IGNORE INTO users (github_login, role) VALUES ('l833-member', 'member')`).run();
	const member = await one(`SELECT id FROM users WHERE github_login = 'l833-member'`);
	const ctx = { db, user: { id: member, github_login: 'l833-member', role: 'member' } as any, baseUrl: 'https://app.test', now: new Date() } as any;
	const r = await runTool(ctx, name, input);
	expect(r.ok, r.content).toBe(true);
	return r.content;
}

/** Three people who each clicked the same links with their own values, and the unsubscribe link. */
async function seed() {
	await appHost();
	const list = await one(`INSERT INTO lists (name, kind) VALUES ('l833 list', 'list') RETURNING id`);
	const campaign = await one(
		`INSERT INTO campaigns (subject, body_md, body_html, list_id, from_email, status, sent_at)
		 VALUES ('l833 June', 'x', '<a href="https://ourco.example/pricing">Pricing</a>', ?, 'news@ourco.example', 'sent', datetime('now')) RETURNING id`,
		list
	);
	const people: { contact: number; recipient: number }[] = [];
	for (let i = 0; i < 3; i++) {
		const contact = await one(`INSERT INTO contacts (email, subscribed) VALUES (?, 1) RETURNING id`, `p${i}@l833.test`);
		const recipient = await one(`INSERT INTO recipients (campaign_id, contact_id, email, status) VALUES (?, ?, ?, 'accepted') RETURNING id`, campaign, contact, `p${i}@l833.test`);
		people.push({ contact, recipient });
		const event = (type: string, link: string) =>
			db
				.prepare(`INSERT INTO events (campaign_id, recipient_id, contact_id, type, detail, recorded_at) VALUES (?, ?, ?, ?, ?, datetime('now'))`)
				.bind(campaign, recipient, contact, type, JSON.stringify({ RecordType: 'Click', OriginalLink: link, Geo: { City: 'Lyon', IP: '203.0.113.9' }, Metadata: { contactId: contact } }))
				.run();
		await event('click', `https://ourco.example/pricing?dsv=${VALUES[i]}`);
		await event('click', `https://${APP}/f/signup?c=${VALUES[i]}`);
		await event('click', `https://portal.example/login?key=${VALUES[i]}`);
		await event('unsubscribe_click', `https://${APP}/unsubscribe?t=${VALUES[i]}`);
		await event('scanner_click', `https://${APP}/unsubscribe/one-click?t=${VALUES[i]}`);
	}
	return { campaign, people };
}

function expectClean(output: string) {
	for (const value of VALUES) expect(output).not.toContain(value);
	expect(output).not.toContain('dsv=');
	expect(output).not.toContain('?t=');
	expect(output).not.toContain('203.0.113.9');
}

describe('output surfaces go through displayLink', () => {
	it('the campaign page link table groups on the stripped link and merges what shows the same', async () => {
		const { campaign } = await seed();
		const links = await campaignLinks(db, campaign);
		// portal.example/login?key=<three values> strips to three links (key isn't the app's) and
		// shows as one: merged with set unions, so People counts each person once.
		expect(links).toEqual([
			{ url: `https://${APP}/f/signup`, unique_clicks: 3, total_clicks: 3 },
			{ url: 'https://ourco.example/pricing', unique_clicks: 3, total_clicks: 3 },
			{ url: 'https://portal.example/login', unique_clicks: 3, total_clicks: 3 },
			{ url: UNSUBSCRIBE_PAGE_LABEL, unique_clicks: 3, total_clicks: 3, unsubscribe: true }
		]);
		expectClean(JSON.stringify(links));
	});

	it('a third-party link that merely contains /unsubscribe stays a link of its own', async () => {
		const { campaign, people } = await seed();
		await db
			.prepare(`INSERT INTO events (campaign_id, recipient_id, contact_id, type, detail, recorded_at) VALUES (?, ?, ?, 'unsubscribe_click', ?, datetime('now'))`)
			.bind(campaign, people[0]!.recipient, people[0]!.contact, JSON.stringify({ OriginalLink: `https://vendor.example/unsubscribe?t=${VALUES[0]}` }))
			.run();
		const links = await campaignLinks(db, campaign);
		expect(links).toContainEqual({ url: 'https://vendor.example/unsubscribe', unique_clicks: 1, total_clicks: 1 });
		expect(links.at(-1)).toEqual({ url: UNSUBSCRIBE_PAGE_LABEL, unique_clicks: 3, total_clicks: 3, unsubscribe: true });
		expectClean(JSON.stringify(links));
	});

	it('the Data API events: only the listed fields, the link shown, link_kind beside it', async () => {
		const { campaign } = await seed();
		const res = await eventsGET(apiEvent(`/api/v1/events?campaign_id=${campaign}&limit=200`, await readKey()));
		expect(res.status).toBe(200);
		const text = await res.text();
		expectClean(text);
		const body = JSON.parse(text);
		const click = body.data.find((e: any) => e.type === 'click' && String(e.detail.OriginalLink).includes('pricing'));
		expect(click.detail).toEqual({ RecordType: 'Click', OriginalLink: 'https://ourco.example/pricing', link_kind: 'url', Geo: { City: 'Lyon' } });
		const unsub = body.data.filter((e: any) => e.type === 'unsubscribe_click').map((e: any) => [e.detail.OriginalLink, e.detail.link_kind]);
		expect(unsub).toEqual([0, 1, 2].map(() => [UNSUBSCRIBE_PAGE_LABEL, 'unsubscribe']));
		expect(publicEventDetail('click', JSON.stringify({ OriginalLink: 'nope' }))).toEqual({ OriginalLink: 'Link', link_kind: 'hidden' });
		expect(publicEventDetail('bounce', JSON.stringify({ Type: 'HardBounce', Content: 'dump', Email: 'p0@l833.test' }))).toEqual({ Type: 'HardBounce' });
	});

	it('the contact page timeline shows links through displayLink and links only an unchanged one', async () => {
		const { people } = await seed();
		const user = { id: 1, login: 'admin-l833', role: 'admin' };
		const url = new URL(`https://app.test/contacts/${people[0]!.contact}`);
		const data = (await contactLoad({ platform: { env }, params: { id: String(people[0]!.contact) }, url, locals: { user }, request: new Request(url), setHeaders: () => {}, depends: () => {} } as any)) as any;
		const clicks = data.activity.filter((a: any) => a.url);
		expect(clicks.map((a: any) => [a.url, a.href]).sort()).toEqual(
			[
				['https://ourco.example/pricing', null],
				[`https://${APP}/f/signup`, null],
				['https://portal.example/login', null],
				[UNSUBSCRIBE_PAGE_LABEL, null],
				[UNSUBSCRIBE_PAGE_LABEL, null]
			].sort()
		);
		expectClean(JSON.stringify(data.activity));
	});

	it('the activity feed and its CSV export', async () => {
		const { people } = await seed();
		const feed = await recentActivity(db, { contactIds: people.map((p) => p.contact), types: ['click'], limit: 50 });
		expect(new Set(feed.map((item) => item.detail))).toEqual(new Set(['https://ourco.example/pricing', `https://${APP}/f/signup`, 'https://portal.example/login']));
		expectClean(JSON.stringify(feed));
		const { csv } = await feedExportCsv(db, new URLSearchParams('feed_types=click'));
		expectClean(String(csv));
	});

	it('the assistant’s get_campaign_links and reply text', async () => {
		const { campaign, people } = await seed();
		await db
			.prepare(`INSERT INTO replies (contact_id, campaign_id, from_email, subject, text, received_at) VALUES (?, ?, 'p0@l833.test', 'Re: June', ?, datetime('now'))`)
			.bind(people[0]!.contact, campaign, `Stop. > Unsubscribe: https://${APP}/unsubscribe?t=${VALUES[0]}`)
			.run();
		const links = await assistant('get_campaign_links', { campaign_id: campaign });
		expect(links).toContain('https://ourco.example/pricing');
		expectClean(links);
		const replies = await assistant('get_campaign_replies', { campaign_id: campaign });
		expect(replies).toContain(UNSUBSCRIBE_PAGE_LABEL);
		expectClean(replies);
	});

	it('the Data API conversations show quoted links through displayLink', async () => {
		const { campaign, people } = await seed();
		await db
			.prepare(`INSERT INTO replies (contact_id, campaign_id, from_email, subject, text, received_at) VALUES (?, ?, 'p0@l833.test', 'Re: June', ?, datetime('now'))`)
			.bind(people[0]!.contact, campaign, `Stop. > Unsubscribe: https://${APP}/unsubscribe?t=${VALUES[0]}`)
			.run();
		const res = await conversationsGET(apiEvent(`/api/v1/contacts/${people[0]!.contact}/conversations`, await readKey(), { id: String(people[0]!.contact) }));
		expect(res.status).toBe(200);
		const text = await res.text();
		expect(text).toContain(UNSUBSCRIBE_PAGE_LABEL);
		expectClean(text);
	});
});

describe('stored and matched surfaces go through stripAppValues', () => {
	it('the trigger link options and the configs a page or the assistant reads', async () => {
		const { campaign } = await seed();
		const options = await triggerLinkOptions(db, { campaign_id: campaign });
		// portal.example/login?key=… shows differently once masked: not offered.
		expect(options).toEqual(['https://ourco.example/pricing', `https://${APP}/f/signup`]);
		expectClean(JSON.stringify(options));
		const auto = await one(`INSERT INTO automations (name, status, trigger_type) VALUES ('l833 Clicks', 'draft', 'email_clicked') RETURNING id`);
		await db
			.prepare(`INSERT INTO automation_triggers (automation_id, position, trigger_type, trigger_config) VALUES (?, 0, 'email_clicked', ?)`)
			.bind(auto, JSON.stringify({ link: { op: 'equals', value: `https://ourco.example/pricing?dsv=${VALUES[0]}` } }))
			.run();
		const triggers = triggersForOutput(await triggersOf(db, auto));
		expect(JSON.parse(triggers[0]!.trigger_config!).link).toEqual({ op: 'equals', value: 'https://ourco.example/pricing' });
		const out = await assistant('get_automation', { automation_id: auto });
		expect(out).toContain('https://ourco.example/pricing');
		expectClean(out);
	});

	it('form submissions: stored without app values, every output through displayLink', async () => {
		await appHost();
		const id = await createForm(db, 'l833 Signup', null);
		const spec = emptyForm('l833 Signup');
		spec.settings.notify_webhook = 'https://hooks.example.com/form';
		await db.prepare(`UPDATE forms SET spec = ?, status = 'published' WHERE id = ?`).bind(JSON.stringify(spec), id).run();
		const form = (await getForm(db, id))!;
		const sent: string[] = [];
		const fetchStub = (async (_url: string, init: RequestInit) => {
			sent.push(String(init.body));
			return new Response('ok');
		}) as unknown as typeof fetch;
		const r = await handleSubmission(
			db,
			{ SESSION_SECRET: 'test-secret' },
			form,
			{ answers: { email: 'p9@l833.test' }, referrer: `https://${APP}/f/${form.slug}?c=${VALUES[0]}&x=1` },
			{ origin: `https://${APP}`, crmOrigins: [`https://${APP}`], ip: '10.8.33.1', mxLookup: async () => 'ok', fetch: fetchStub }
		);
		expect(r.ok).toBe(true);
		// Stored: the app's own page without query.
		const row = await db.prepare('SELECT referrer, page_url FROM form_submissions WHERE id = ?').bind(r.submissionId).first<{ referrer: string; page_url: string | null }>();
		expect(row).toEqual({ referrer: `https://${APP}/f/${form.slug}`, page_url: null });
		// A row stored before this change.
		await db
			.prepare(`INSERT INTO form_submissions (form_id, status, referrer, page_url, created_at) VALUES (?, 'anonymous', ?, ?, datetime('now'))`)
			.bind(id, `https://${APP}/f/${form.slug}?c=${VALUES[1]}`, `https://site.example/join?dsv=${VALUES[2]}&key=${VALUES[1]}`)
			.run();

		expect(sent).toHaveLength(1);
		expect(JSON.parse(sent[0]!).page_url).toBe(`https://${APP}/f/${form.slug}?x=1`);
		expectClean(sent.join('\n'));
		const api = await (await submissionsGET(apiEvent(`/api/v1/forms/${id}/submissions`, await readKey(), { id: String(id) }))).text();
		expect(api).toContain(`https://${APP}/f/${form.slug}`);
		expect(api).toContain('https://site.example/join');
		expectClean(api);
		expectClean(await submissionsCsv(db, form));
		expectClean(await assistant('get_form_submissions', { form_id: id }));
	});
});

// --- a link held for review can't be saved back as the site's address ------------------------

describe('held for review', () => {
	const SITE = 'https://site.example/';
	const heldConfig = () => JSON.stringify({ email: 'any', link: { op: 'starts_with', value: `https://site.example/?dsv=${LINK_TOKEN}` } });

	async function heldAutomation(): Promise<{ id: number; triggerId: number }> {
		const id = await one(`INSERT INTO automations (name, status, trigger_type, trigger_config) VALUES ('l833 Held', 'draft', 'email_clicked', ?) RETURNING id`, heldConfig());
		const triggerId = await one(`INSERT INTO automation_triggers (automation_id, position, trigger_type, trigger_config) VALUES (?, 0, 'email_clicked', ?) RETURNING id`, id, heldConfig());
		await db
			.prepare(
				`INSERT INTO automation_steps (automation_id, position, delay_before_seconds, subject, body_md, from_email, type, tag_action, tag_name, ready)
				 VALUES (?, 0, 0, '', 'x', 'news@ourco.example', 'tag', 'add', 'l833', 1)`
			)
			.bind(id)
			.run();
		return { id, triggerId };
	}

	function formEvent(id: number, fields: Record<string, string>) {
		const fd = new FormData();
		for (const [k, v] of Object.entries(fields)) fd.append(k, v);
		const url = new URL(`https://app.test/automations/${id}`);
		return { platform: { env }, params: { id: String(id) }, url, locals: { user: { id: 1, role: 'admin' } }, request: new Request(url, { method: 'POST', body: fd }) } as any;
	}

	const storedLink = async (id: number) =>
		JSON.parse((await db.prepare('SELECT trigger_config FROM automation_triggers WHERE automation_id = ?').bind(id).first<{ trigger_config: string }>())!.trigger_config).link;

	it('the editor round trip (the stripped value posted back) is refused; another link, or the drawer’s confirm box, is accepted', async () => {
		const { id, triggerId } = await heldAutomation();
		const echoed = JSON.stringify({ email: 'any', link: { op: 'starts_with', value: SITE } });
		const refused = (await automationActions.setTrigger(formEvent(id, { trigger_type: 'email_clicked', trigger_id: String(triggerId), trigger_config: echoed }))) as any;
		expect(refused.status).toBe(400);
		expect(refused.data.error).toBe(HELD_PATTERN_ERROR);
		expect((await storedLink(id)).value).toContain('dsv=');
		// The same echo with a confirm value smuggled inside the config: still refused.
		const smuggled = JSON.stringify({ email: 'any', link: { op: 'starts_with', value: SITE }, confirm_site_link: SITE, confirmSiteLinks: [SITE] });
		expect(((await automationActions.setTrigger(formEvent(id, { trigger_type: 'email_clicked', trigger_id: String(triggerId), trigger_config: smuggled }))) as any).status).toBe(400);
		// The drawer's own box.
		const confirmed = await automationActions.setTrigger(
			formEvent(id, { trigger_type: 'email_clicked', trigger_id: String(triggerId), trigger_config: echoed, confirm_site_link: SITE })
		);
		expect((confirmed as any)?.status).toBeUndefined();
		expect(await storedLink(id)).toEqual({ op: 'starts_with', value: SITE });

		const other = await heldAutomation();
		const page = JSON.stringify({ email: 'any', link: { op: 'starts_with', value: 'https://site.example/pricing' } });
		const ok = await automationActions.setTrigger(formEvent(other.id, { trigger_type: 'email_clicked', trigger_id: String(other.triggerId), trigger_config: page }));
		expect((ok as any)?.status).toBeUndefined();
		expect(await storedLink(other.id)).toEqual({ op: 'starts_with', value: 'https://site.example/pricing' });
	});

	it('the API spec write and the assistant cannot save it back by echoing what they read', async () => {
		const { id } = await heldAutomation();
		const read = await readSpec(db, id);
		expect(read.ok).toBe(true);
		if (!read.ok) return;
		const spec = read.data as any;
		const trigger = spec.trigger ?? spec.triggers?.[0];
		expect(trigger.link).toEqual({ op: 'starts_with', value: SITE, review: true });
		const k = await generateApiKey();
		await db.prepare(`INSERT INTO api_keys (label, token_hash, token_prefix, token_last4, scope) VALUES ('l833', ?, ?, ?, 'automations:draft')`).bind(k.tokenHash, k.prefix, k.last4).run();
		const put = (body: unknown) => {
			const url = new URL(`https://app.test/api/v1/automations/${id}/spec`);
			return specPUT({
				request: new Request(url, { method: 'PUT', headers: { authorization: `Bearer ${k.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }),
				platform: { env },
				url,
				params: { id: String(id) },
				locals: {}
			} as any);
		};
		// As read (review kept), and with review dropped, and with a confirm value added: all refused.
		expect((await put(spec)).status).toBe(400);
		const dropped = { ...trigger, link: { op: 'starts_with', value: SITE } };
		const withTrigger = (t: unknown) => (spec.triggers ? { ...spec, triggers: [t] } : { ...spec, trigger: t });
		const r2 = await put(withTrigger(dropped));
		expect(r2.status).toBe(400);
		expect(JSON.parse(await r2.text()).error).toContain('needs to be set again');
		expect((await put({ ...withTrigger(dropped), confirm_site_link: SITE, confirmSiteLinks: [SITE] })).status).toBe(400);
		expect(String((await storedLink(id)).value)).toContain('dsv=');
		// The assistant creates a draft from the spec it read: refused too.
		const out = await (async () => {
			await db.prepare(`INSERT OR IGNORE INTO users (github_login, role) VALUES ('l833-member', 'member')`).run();
			const member = await one(`SELECT id FROM users WHERE github_login = 'l833-member'`);
			const ctx = { db, user: { id: member, github_login: 'l833-member', role: 'member' } as any, baseUrl: 'https://app.test', now: new Date() } as any;
			return runTool(ctx, 'create_automation_draft', { ...spec, name: 'l833 Copy' });
		})();
		expect(out.ok).toBe(false);
	});
});

describe('held for review: refused by meaning, not by text', () => {
	const held = JSON.stringify({ email: 'any', link: { op: 'starts_with', value: `https://site.example/?dsv=${LINK_TOKEN}` } });
	async function heldRow(): Promise<{ id: number; triggerId: number }> {
		const id = await one(`INSERT INTO automations (name, status, trigger_type, trigger_config) VALUES ('l833 Held table', 'draft', 'email_clicked', ?) RETURNING id`, held);
		const triggerId = await one(`INSERT INTO automation_triggers (automation_id, position, trigger_type, trigger_config) VALUES (?, 0, 'email_clicked', ?) RETURNING id`, id, held);
		return { id, triggerId };
	}
	const cases: [string, string, boolean][] = [
		// [op, value, refused]
		['starts_with', 'https://site.example/', true],
		['starts_with', 'https://site.example', true],
		['starts_with', 'HTTPS://SITE.EXAMPLE', true],
		['starts_with', 'http://site.example/', true],
		['contains', 'site.example', true],
		['contains', 'https://site.example', true],
		['contains', 'example', true],
		['starts_with', 'https://', true],
		['equals', 'https://site.example/', false],
		['equals', 'https://site.example', false],
		['starts_with', 'https://site.example/pricing', false],
		['contains', '/pricing', false],
		['contains', 'site.example/pricing', false],
		['starts_with', 'https://other.example/', false]
	];
	it.each(cases)('%s %s → refused %s', async (op, value, refused) => {
		const { id, triggerId } = await heldRow();
		const r = await updateTrigger(db, id, { trigger_id: triggerId, trigger: { type: 'email_clicked', email: 'any', link: { op: op as any, value } } as any }, { kind: 'user', id: 1 });
		if (refused) expect(r).toEqual({ ok: false, error: HELD_PATTERN_ERROR });
		else expect(r.ok, JSON.stringify(r)).toBe(true);
	});
	it('the drawer’s confirm keeps the site-wide link; removing the trigger and adding a new one is not checked', async () => {
		const { id, triggerId } = await heldRow();
		const site = { type: 'email_clicked', email: 'any', link: { op: 'contains', value: 'site.example' } } as any;
		expect((await updateTrigger(db, id, { trigger_id: triggerId, trigger: site }, { kind: 'user', id: 1 }, { confirmSiteLinks: ['https://site.example/'] })).ok).toBe(true);
		const other = await heldRow();
		expect((await removeTrigger(db, other.id, { trigger_id: other.triggerId }, { kind: 'user', id: 1 })).ok).toBe(true);
		expect((await addTrigger(db, other.id, site, { kind: 'user', id: 1 })).ok).toBe(true);
	});
});

describe('held for review: only the row being written', () => {
	const held = JSON.stringify({ email: 'any', link: { op: 'starts_with', value: `https://site.example/?dsv=${LINK_TOKEN}` } });
	const siteWide = { type: 'email_clicked', email: 'any', link: { op: 'contains', value: 'site.example' } } as any;
	async function twoRows() {
		const id = await one(`INSERT INTO automations (name, status, trigger_type, trigger_config) VALUES ('l833 Two', 'draft', 'email_clicked', ?) RETURNING id`, held);
		const a = await one(`INSERT INTO automation_triggers (automation_id, position, trigger_type, trigger_config) VALUES (?, 0, 'email_clicked', ?) RETURNING id`, id, held);
		const b = await one(
			`INSERT INTO automation_triggers (automation_id, position, trigger_type, trigger_config) VALUES (?, 1, 'email_clicked', ?) RETURNING id`,
			id,
			JSON.stringify({ email: 'any', link: { op: 'contains', value: '/pricing' } })
		);
		await db
			.prepare(
				`INSERT INTO automation_steps (automation_id, position, delay_before_seconds, subject, body_md, from_email, type, tag_action, tag_name, ready)
				 VALUES (?, 0, 0, '', 'x', 'news@ourco.example', 'tag', 'add', 'l833', 1)`
			)
			.bind(id)
			.run();
		return { id, a, b };
	}
	const actor = { kind: 'user' as const, id: 1 };
	it('A held: editing B to contains site.example is accepted; saving A that way is refused', async () => {
		const { id, a, b } = await twoRows();
		expect((await updateTrigger(db, id, { trigger_id: b, trigger: siteWide }, actor)).ok).toBe(true);
		expect(await updateTrigger(db, id, { trigger_id: a, trigger: siteWide }, actor)).toEqual({ ok: false, error: HELD_PATTERN_ERROR });
	});
	it('replaceSpec: dropping A and adding a site-wide row is accepted; keeping A with a site-wide pattern is refused', async () => {
		const { id, a } = await twoRows();
		const read = await readSpec(db, id);
		if (!read.ok) throw new Error('read');
		const { trigger: _first, ...spec } = read.data as any;
		void _first;
		const kept = { ...spec, triggers: spec.triggers.map((t: any) => (t.id === a ? { ...t, link: { op: 'contains', value: 'site.example' } } : t)) };
		expect(await replaceSpec(db, id, kept, actor)).toMatchObject({ ok: false, error: HELD_PATTERN_ERROR });
		const dropped = { ...spec, triggers: [...spec.triggers.filter((t: any) => t.id !== a), { type: 'email_clicked', email: 'any', link: { op: 'contains', value: 'site.example' } }] };
		const r = await replaceSpec(db, id, dropped, actor);
		expect(r.ok, JSON.stringify(r)).toBe(true);
	});
	it('a held row named by a string id is checked like a number id (setTriggers, setTrigger, replaceSpec)', async () => {
		expect(storedTriggerId('12')).toBe(12);
		expect(storedTriggerId(12)).toBe(12);
		for (const bad of [undefined, null, '', '0', '-3', '1.5', 'abc']) expect(storedTriggerId(bad)).toBeUndefined();
		const { id, a, b } = await twoRows();
		const r = await setTriggers(db, id, { triggers: [{ ...siteWide, id: String(a) }, { ...siteWide, id: b }] }, actor);
		expect(r).toEqual({ ok: false, error: HELD_PATTERN_ERROR });
		expect(await setTrigger(db, id, { ...siteWide, id: String(a) }, actor)).toEqual({ ok: false, error: HELD_PATTERN_ERROR });
		const read = await readSpec(db, id);
		if (!read.ok) throw new Error('read');
		const { trigger: _first, ...spec } = read.data as any;
		void _first;
		const kept = { ...spec, triggers: spec.triggers.map((t: any) => (t.id === a ? { ...t, id: String(a), link: { op: 'contains', value: 'site.example' } } : t)) };
		expect(await replaceSpec(db, id, kept, actor)).toMatchObject({ ok: false, error: HELD_PATTERN_ERROR });
		// The held row still holds its stored value.
		const row = await db.prepare('SELECT trigger_config FROM automation_triggers WHERE id = ?').bind(a).first<{ trigger_config: string }>();
		expect(row!.trigger_config).toContain('dsv=');
	});
	it('a scheme-less pattern without an app-shaped value gets the plain message', () => {
		expect(normalizeEngagementConfig('email_clicked', { link: { op: 'contains', value: 'site.example/?dsv=hello' } })).toEqual({ ok: false, error: PLAIN_BARE_ORIGIN_ERROR });
		expect(normalizeEngagementConfig('email_clicked', { link: { op: 'contains', value: `site.example/?dsv=${LINK_TOKEN}` } })).toEqual({ ok: false, error: BARE_ORIGIN_PATTERN_ERROR });
	});
});

describe('a token-shaped dsv anywhere is out of every config output', () => {
	it('triggerConfigForOutput, readSpec and the assistant', async () => {
		const value = `https://site.example/a?x=1&dsv=${LINK_TOKEN}&utm_source=news`;
		const cfg = JSON.stringify({ email: 'any', link: { op: 'equals', value } });
		const id = await one(`INSERT INTO automations (name, status, trigger_type, trigger_config) VALUES ('l833 Mid', 'draft', 'email_clicked', ?) RETURNING id`, cfg);
		await db.prepare(`INSERT INTO automation_triggers (automation_id, position, trigger_type, trigger_config) VALUES (?, 0, 'email_clicked', ?)`).bind(id, cfg).run();
		const out = triggerConfigForOutput('email_clicked', cfg)!;
		expect(JSON.parse(out).link).toEqual({ op: 'equals', value: 'https://site.example/a?x=1&utm_source=news' });
		const spec = await readSpec(db, id);
		expect(JSON.stringify(spec)).not.toContain(LINK_TOKEN);
		expect(await assistant('get_automation', { automation_id: id })).not.toContain(LINK_TOKEN);
		expect(await assistant('get_automation_spec', { automation_id: id })).not.toContain(LINK_TOKEN);
		// A pattern typed without its scheme.
		const bare = parseEngagementConfig('email_clicked', JSON.stringify({ link: { op: 'contains', value: `site.example/a?dsv=${LINK_TOKEN}` } }));
		expect(bare.link).toEqual({ op: 'contains', value: 'site.example/a' });
		// Display of the same link.
		expect(displayLink(value, opts).text).toBe('https://site.example/a?x=1&utm_source=news');
		// Neighbours never join for the scoring rule.
		expect(urlContains(`https://ourco.example/p?a=1&dsv=${LINK_TOKEN}&b=2`, 'a=1&b=2')).toBe(false);
	});
});

describe('conversation previews', () => {
	it('are made once per thread, from the last message, through a bounded window', () => {
		const src = sources['src/lib/server/conversations.ts']!;
		const body = src.slice(src.indexOf('export function threadMessages('), src.indexOf('return threads.sort'));
		expect(body.match(/previewText\(/g)).toHaveLength(1);
		expect(body).not.toMatch(/displayLinksInText|excerptLinksShown/);
		expect(src).toMatch(/excerptLinksShown\(text, PREVIEW_MAX \* 4/);
	});
	it('keep the text, show the link, and a third-party /reset/ link stays as it is', () => {
		const text = `Hi,\nsee https://${APP}/unsubscribe?t=${UNSUB_TOKEN}\nor https://vendor.example/reset/password\nAlex`;
		expect(previewText(text, opts)).toBe('Hi, see Unsubscribe page or https://vendor.example/reset/password Alex');
		const many = `${'word '.repeat(5000)}https://${APP}/unsubscribe?t=${UNSUB_TOKEN}`;
		expect(previewText(many, opts)).not.toContain(UNSUB_TOKEN);
	});
});

// --- the two functions are not confused --------------------------------------------------------

// Sources are bundled at build time (no fs in workerd), like tests/no-emoji.test.ts.
const sources = Object.fromEntries(
	Object.entries(import.meta.glob('../src/**/*.{svelte,ts}', { query: '?raw', import: 'default', eager: true }) as Record<string, string>).map(([path, text]) => [
		path.replace(/^\.\.\//, ''),
		text
	])
);

const importsDisplay = (text: string) => /from '(\$lib|\.\.?(\/\.\.)*)\/link-display'/.test(text) || /from '\$lib\/server\/link-display'/.test(text);
const importsStrip = (text: string) => /from '\$lib\/link-strip'/.test(text);

describe('every surface calls the right rule', () => {
	it('each file that reads a stored clicked link goes through one of the two rules', () => {
		const readOnly = new Set([
			'src/lib/server/event-detail.ts', // defines the expression
			'src/lib/server/engagement.ts', // scanner classification
			'src/lib/server/mail-event-ingest.ts', // ingest
			'src/lib/server/webhook-dedupe.ts',
			'src/lib/server/crm-tracking-events.ts',
			'src/lib/server/mail/postmark.ts',
			'src/lib/server/mail/resend.ts',
			// Only name the field in API documentation text.
			'src/routes/api/v1/+server.ts',
			'src/routes/settings/api/+page.svelte'
		]);
		const readers = Object.keys(sources).filter((path) => /CLICK_LINK_SQL|OriginalLink/.test(sources[path]!));
		expect(readers.length).toBeGreaterThan(5);
		const unchecked = readers.filter((path) => !readOnly.has(path) && !importsDisplay(sources[path]!) && !importsStrip(sources[path]!));
		expect(unchecked).toEqual([]);
	});

	it('matching code imports stripAppValues and never displayLink; output code the reverse', () => {
		const matching = ['src/lib/engagement-trigger.ts', 'src/lib/server/engagement-trigger.ts', 'src/lib/server/scoring/engine.ts'];
		for (const path of matching) {
			expect(importsStrip(sources[path]!), path).toBe(true);
			expect(importsDisplay(sources[path]!), path).toBe(false);
		}
		const output = [
			'src/lib/server/activity.ts',
			'src/routes/contacts/[id]/+page.server.ts',
			'src/routes/api/v1/events/+server.ts',
			'src/routes/api/v1/contacts/[id]/conversations/+server.ts',
			'src/lib/server/automation-flow.ts',
			'src/lib/server/forms.ts',
			'src/lib/server/ai/tools/campaigns.ts',
			'src/lib/server/ai/tools/conversations.ts',
			'src/lib/server/ai/tools/contacts.ts'
		];
		for (const path of output) {
			expect(importsDisplay(sources[path]!), path).toBe(true);
			expect(importsStrip(sources[path]!), path).toBe(false);
		}
		// Both, on purpose: grouping (strip) and showing (display); storing and sending addresses.
		for (const path of ['src/lib/server/campaign-read.ts', 'src/lib/server/engagement-trigger-read.ts', 'src/lib/server/form-submit.ts']) {
			expect(importsStrip(sources[path]!) && importsDisplay(sources[path]!), path).toBe(true);
		}
	});
});
