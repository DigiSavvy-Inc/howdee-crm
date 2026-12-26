// #907: what the root layout says above the page when something that was pressed on a page the person
// has left since did not work, or got no answer: a Send, Schedule, 1:1 send or Send test, or an
// automation's trigger Save. The error page or the form's own message would be lost, or would replace the
// page open now with what is typed there. It says where to look: nothing here can send or save again.
import { refused, signedOut } from '$lib/unsaved-changes';

export type LostSend = { id: number; text: string; href: string; link: string };
export type LeftNotice = Omit<LostSend, 'id'>;

let lost = $state.raw<LostSend[]>([]);
let last = 0;

export const lostSends = (): LostSend[] => lost;
export const dismissLostSend = (id: number): void => {
	lost = lost.filter((l) => l.id !== id);
};
export const reportLeft = (n: LeftNotice | null): void => {
	if (n) lost = [...lost, { id: ++last, ...n }];
};

type Answer = { type: string; status?: number; location?: string; error?: { status?: number; message?: string }; data?: Record<string, unknown> };
/** `ask` = what was pressed. `draft` = the draft it was for, or null when it had none. */
export type LeftSend = { ask: 'send' | 'schedule' | 'test'; subject: string; draft: number | null; testTo?: string; /** 1:1: logged as its own campaign, so an unknown one is looked up in Campaigns. */ direct?: boolean };

const WORDS = {
	send: { not: 'Not sent', the: 'your send of', again: 'Look before you send it again, so nobody gets it twice.', was: 'was sent' },
	schedule: { not: 'Not scheduled', the: 'your schedule of', again: 'Look before you schedule it again, so nobody gets it twice.', was: 'was scheduled' },
	test: { not: 'Test not sent', the: 'your test of', again: '', was: '' }
};

/** Why the answer is a definite no, or null when it isn't one (it worked, or nobody knows). */
export function refusalReason(r: Answer): string | null {
	if (r.type === 'failure') return String(r.data?.error ?? r.data?.testError ?? 'The server gave no reason.');
	if (r.type === 'redirect' && signedOut(r.location)) return 'You were signed out. Sign in again first.';
	if (r.type === 'error' && refused(r)) return r.error?.message || 'You may not have access.';
	return null;
}

/** The line for an answer to a send that came after the page was left; null = nothing to say (it worked). */
export function leftSendNotice(s: LeftSend, r: Answer): LeftNotice | null {
	const w = WORDS[s.ask];
	const name = `“${s.subject.trim() || 'Untitled'}”`;
	const reason = refusalReason(r);
	const draft = s.draft ? { href: `/compose?draft=${s.draft}`, link: 'Open the draft' } : { href: '/campaigns', link: 'Open Campaigns' };
	if (reason !== null) return { text: `${w.not}: ${w.the} ${name} was refused. ${reason}`, ...draft };
	if (r.type !== 'error') return null;
	if (s.ask === 'test') return { text: `We don't know whether the test of ${name} was sent: the server could not be reached or did not answer. Look in the inbox of ${s.testTo?.trim() || 'the test address'}.`, ...draft };
	return {
		text: `We don't know whether ${name} ${w.was}: the server could not be reached or did not answer. ${w.again}`,
		href: s.draft && !s.direct ? `/campaign/${s.draft}` : '/campaigns',
		link: s.draft && !s.direct ? 'Open this campaign' : 'Open Campaigns'
	};
}

/** An automation's trigger Save: `failed` = the part that did not work, `after` = the parts not tried any more. */
export function leftTriggerNotice(automation: { id: number; name: string }, failed: string, why: { reason: string } | 'unknown', saved: string[], after: string[]): LeftNotice {
	const list = (l: string[]) => l.join(' and ');
	const told = [
		why === 'unknown' ? `We don't know whether ${failed} was saved: the server could not be reached or did not answer.` : `${failed[0]!.toUpperCase()}${failed.slice(1)} was not saved. ${why.reason}`,
		saved.length ? `Saved before that: ${list(saved)}.` : '',
		after.length ? `Not tried: ${list(after)}.` : ''
	];
	return { text: `“${automation.name.trim() || 'Untitled'}”: ${told.filter(Boolean).join(' ')}`, href: `/automations/${automation.id}`, link: 'Open the automation' };
}
