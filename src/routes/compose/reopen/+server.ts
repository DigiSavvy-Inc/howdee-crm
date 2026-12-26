// #907: where Save draft sends a page that was open since before an update. This address has no page,
// so the browser loads the draft in full instead of keeping the old page (which can't say what it
// shows). Only a redirect back into Compose; nothing is read or written.
import { redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

const idOf = (url: URL, name: string) => {
	const n = Number(url.searchParams.get(name));
	return Number.isInteger(n) && n > 0 ? n : 0;
};

export const GET: RequestHandler = ({ url }) => {
	const [draft, separate] = [idOf(url, 'draft'), idOf(url, 'separate')];
	redirect(303, draft ? `/compose?draft=${draft}&saved=1${separate ? `&separate=${separate}` : ''}` : '/compose');
};
