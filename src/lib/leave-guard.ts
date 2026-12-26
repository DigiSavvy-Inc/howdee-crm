// #891: one unsaved-work guard for the editors (Compose, templates, pages). Leaving with changes asks
// first: a link or Back inside the app gets confirm(), closing the tab or typing another address gets
// the browser's own question (cancel() on a 'leave' navigation). It only ever stops a navigation: it
// never posts anything. What counts as a change is in $lib/unsaved-changes.
import { beforeNavigate } from '$app/navigation';
import { unsavedChanges, type UnsavedChanges } from '$lib/unsaved-changes';

export const LEAVE_UNSAVED_MESSAGE = 'You have unsaved changes. Leave this page and lose them?';

export type LeaveGuard = Omit<UnsavedChanges, 'check'>;

/**
 * Registers the guard on the component being created (call it in a component's script, like
 * beforeNavigate itself). `state` returns what the page would lose, by name: JSON-like values.
 */
export function leaveGuard(state: () => Record<string, unknown>, message: string = LEAVE_UNSAVED_MESSAGE): LeaveGuard {
	const changes = unsavedChanges(state);
	beforeNavigate((nav) => changes.check(nav, () => confirm(message)));
	return changes;
}
