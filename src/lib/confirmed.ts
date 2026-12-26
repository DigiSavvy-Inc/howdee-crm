// Asking before a form is posted. `use:enhance` never looks at preventDefault(): a form whose
// `onsubmit` calls confirm() and preventDefault() is posted even when the person pressed Cancel.
// The only thing that stops an enhanced form is `cancel()` inside its submit function, so every
// question goes through here: `use:enhance={confirmed(() => 'Delete this?')}`.
// tests/confirmed-forms.test.ts fails on an enhanced form with an `onsubmit`.
import type { SubmitFunction } from '$app/forms';

type SubmitInput = Parameters<SubmitFunction>[0];

/**
 * A submit function that asks first. `ask` runs at the moment of the click and returns whether to go
 * on; it may change `formData` (it is what gets posted). When it says no, nothing is posted and
 * `after` is not called. `after` = what the form does once posted (its own submit function); left
 * out = SvelteKit's normal behaviour.
 */
export function askFirst(ask: (input: SubmitInput) => boolean, after?: SubmitFunction): SubmitFunction {
	return (input) => {
		if (!ask(input)) {
			input.cancel();
			return;
		}
		return after?.(input);
	};
}

/**
 * `askFirst` with the browser's confirm(). `message` is a function so that what it says is read at
 * the moment of the click (a form's submit function is made once, when the form appears); it returns
 * null when there is nothing to ask.
 */
export function confirmed(message: string | (() => string | null), after?: SubmitFunction): SubmitFunction {
	return askFirst(() => {
		const text = typeof message === 'function' ? message() : message;
		return text === null || confirm(text);
	}, after);
}
