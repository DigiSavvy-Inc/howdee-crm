// #812: the `[[EDIT ME: …]]` check on an email step, on what a reader would see: the subject, the
// preview text and the rendered body (A/B variant B too), as text. Shared by the activation check
// and the engine's hold, so formatting inside the marker never hides it.
import { findEditMarker, htmlText } from '$lib/edit-marker';
import { renderBody, storedBlocks } from './compose-body';

export type MarkerStep = {
	subject?: string | null;
	preheader?: string | null;
	body_md?: string | null;
	body_blocks?: string | null;
	ab_subject?: string | null;
	ab_preheader?: string | null;
	ab_body_md?: string | null;
};

export function emailStepMarker(s: MarkerStep): string | null {
	const body = renderBody({ blocks: storedBlocks(s.body_blocks ?? null), md: s.body_md ?? '' });
	const texts = [s.subject, s.preheader, s.ab_subject, s.ab_preheader, htmlText(body.html), body.text];
	if ((s.ab_body_md ?? '').trim()) {
		const b = renderBody({ blocks: null, md: s.ab_body_md ?? '' });
		texts.push(htmlText(b.html), b.text);
	}
	return findEditMarker(...texts);
}
