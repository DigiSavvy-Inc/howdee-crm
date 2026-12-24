// #866: the weekly Business review email: subject, HTML and plain text, built from one
// `BusinessReview` (#862). Universal and pure (no server imports, no clock): the same figures,
// words and order as the page, with every link made absolute on the app's public address.
// No images, no tracking pixel, no click tracking (the send path is told not to add any).
// The shapes mirror `BusinessReview` / `ReviewFinding` in $lib/server/reports/review.ts.

import { changeText, periodText, valueText } from '$lib/business-review-view';

type Level = 'act' | 'watch' | 'good' | 'info';

export type EmailFinding = {
	key: string;
	level: Level;
	headline: string;
	detail: string;
	figureText?: string;
	note?: string;
	figure: number;
	previous: number | null;
	change: number | null;
	format: 'count' | 'pct' | 'currency';
	changeUnit: 'pct' | 'points' | 'diff' | null;
	today: boolean;
	currency?: string | null;
	report: { href: string; label: string };
	action?: { href: string; label: string };
};

export type EmailReview = {
	range: { fromDay: string; toDay: string };
	previous: { fromDay: string; toDay: string };
	findings: EmailFinding[];
	skipped: { key: string; text: string }[];
};

/** The page's group order and headings (LEVEL_HEADINGS in review.ts). */
export const EMAIL_LEVELS: { level: Level; heading: string }[] = [
	{ level: 'act', heading: 'Needs action' },
	{ level: 'watch', heading: 'Worth watching' },
	{ level: 'good', heading: 'Going well' },
	{ level: 'info', heading: 'For the record' }
];

/** Where the setting lives (linked at the bottom of every email). */
export const REVIEW_EMAIL_SETTINGS_PATH = '/settings/reports';

/** "Your week in Howdee CRM: 2 things need action" / "1 thing needs action" / "nothing needs action". */
export function reviewEmailSubject(appName: string, actCount: number): string {
	const tail = actCount === 0 ? 'nothing needs action' : actCount === 1 ? '1 thing needs action' : `${actCount.toLocaleString('en-US')} things need action`;
	return `Your week in ${appName}: ${tail}`;
}

function escapeHtml(s: string): string {
	return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * The send path fills {{merge}} tags and %%UNSUB_URL%%; a campaign subject or a segment name quoted in
 * a finding must stay as written (a zero-width space breaks the token, as in the job emails, #390).
 */
export function inert(s: string): string {
	return s.replace(/\{\{/g, '{\u200b{').replace(/%%/g, '%\u200b%');
}

/** An app path made absolute on `baseUrl`; anything that isn't an app path is dropped (null). */
export function absoluteLink(baseUrl: string, href: string): string | null {
	if (!href.startsWith('/') || href.startsWith('//')) return null;
	return `${baseUrl.replace(/\/+$/, '')}${href}`;
}

/** The figure line in words, as the page shows it: "12 · previous period 9 · change +33.3%". */
export function figureLine(f: EmailFinding): string {
	const parts = [f.figureText ?? valueText(f.figure, f)];
	if (f.today) parts[0] += ' today';
	if (f.previous != null) parts.push(`previous period ${valueText(f.previous, f)}`);
	const change = changeText(f);
	if (change) parts.push(`change ${change}`);
	return parts.join(' · ');
}

/** Findings grouped as on the page: act, watch, good, info, keeping the review's order within a group. */
export function groupFindings(findings: EmailFinding[]): { level: Level; heading: string; items: EmailFinding[] }[] {
	return EMAIL_LEVELS.map((l) => ({ ...l, items: findings.filter((f) => f.level === l.level) })).filter((g) => g.items.length > 0);
}

/**
 * The whole message. `zone` is Settings → Timezone (said next to the dates); `baseUrl` the app's
 * public address (links); `appName` Settings → Branding's name.
 */
export function renderReviewEmail(
	review: EmailReview,
	ctx: { appName: string; baseUrl: string; zone: string }
): { subject: string; html: string; text: string } {
	const actCount = review.findings.filter((f) => f.level === 'act').length;
	const subject = reviewEmailSubject(ctx.appName, actCount);
	const dates = `${periodText(review.range)} compared with ${periodText(review.previous)}, in ${ctx.zone}.`;
	const settings = absoluteLink(ctx.baseUrl, REVIEW_EMAIL_SETTINGS_PATH)!;
	const groups = groupFindings(review.findings);

	const text: string[] = [`Business review for the last 7 days`, dates, 'Email findings use their own dates, given with each one.'];
	const html: string[] = [
		`<h1>Business review for the last 7 days</h1>`,
		`<p>${escapeHtml(dates)} Email findings use their own dates, given with each one.</p>`
	];
	if (actCount === 0) {
		text.push('Nothing needs action this week.');
		html.push('<p>Nothing needs action this week.</p>');
	}
	for (const g of groups) {
		text.push(`== ${g.heading} ==`);
		html.push(`<h2>${escapeHtml(g.heading)}</h2>`);
		for (const f of g.items) {
			const report = absoluteLink(ctx.baseUrl, f.report.href);
			const action = f.action ? absoluteLink(ctx.baseUrl, f.action.href) : null;
			const lines = [f.headline, figureLine(f), f.detail];
			if (f.note) lines.push(f.note);
			if (report) lines.push(`See ${f.report.label}: ${report}`);
			if (action && f.action) lines.push(`${f.action.label}: ${action}`);
			text.push(lines.join('\n'));
			const links = [
				report ? `<a href="${escapeHtml(report)}">See ${escapeHtml(f.report.label)}</a>` : '',
				action && f.action ? `<a href="${escapeHtml(action)}">${escapeHtml(f.action.label)}</a>` : ''
			].filter(Boolean);
			html.push(
				[
					`<h3>${escapeHtml(f.headline)}</h3>`,
					`<p><strong>${escapeHtml(figureLine(f))}</strong></p>`,
					`<p>${escapeHtml(f.detail)}</p>`,
					f.note ? `<p>${escapeHtml(f.note)}</p>` : '',
					links.length ? `<p>${links.join(' &middot; ')}</p>` : ''
				]
					.filter(Boolean)
					.join('\n')
			);
		}
	}
	if (review.skipped.length) {
		text.push('== Not shown, and why ==');
		text.push(review.skipped.map((s) => `- ${s.text}`).join('\n'));
		html.push('<h2>Not shown, and why</h2>');
		html.push(`<ul>${review.skipped.map((s) => `<li>${escapeHtml(s.text)}</li>`).join('')}</ul>`);
	}
	const footer = `You get this email because an admin listed you in Settings, Reports, Weekly business review. To change or stop it: ${settings}`;
	text.push(footer);
	html.push(
		`<p>You get this email because an admin listed you in Settings, Reports, Weekly business review. <a href="${escapeHtml(settings)}">Change or stop this email</a>.</p>`
	);
	return { subject: inert(subject), html: inert(html.join('\n')), text: inert(text.join('\n\n')) };
}
