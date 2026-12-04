import type { Actions } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { getDB } from '$lib/server/db';
import { boardData, ownerOptions } from '$lib/server/pipeline';
import { runPipelineAction } from '$lib/server/pipeline-form';
import { parseOver, parseQuick, parseView, VIEW_COOKIE } from '$lib/pipeline';
import { loadDealDates, loadPipelineSummary, pipelineForecast } from '$lib/server/pipeline-dashboard';
import { MODE_CONFIG, modeOfUser } from '$lib/workspace-mode';

export const load: PageServerLoad = async (event) => {
	const db = getDB(event);
	const sp = event.url.searchParams;

	// Kanban / list: ?view= wins and is remembered (like #200); else the cookie; else null —
	// the page then picks by viewport (list ≤ 768px).
	const fromParam = parseView(sp.get('view'));
	if (fromParam) {
		event.cookies.set(VIEW_COOKIE, fromParam, {
			path: '/pipeline',
			httpOnly: true,
			sameSite: 'lax',
			secure: event.url.protocol === 'https:',
			maxAge: 60 * 60 * 24 * 365
		});
	}
	const view = fromParam ?? parseView(event.cookies.get(VIEW_COOKIE));

	const ownerRaw = sp.get('owner') ?? '';
	const owner = ownerRaw === 'none' ? 'none' : Number(ownerRaw) > 0 ? Number(ownerRaw) : null;
	const q = (sp.get('q') ?? '').trim().slice(0, 100);
	// #789 quick filters (`?quick=mine|over`, `?over=<amount>`), ANDed with owner and search,
	// parsed once here. Mine with nobody signed in, or Over without a whole amount (`abc`,
	// `1000.5`), filters nothing, so the page gets `quick: 'all'` and shows no chip as on.
	const me = event.locals?.user?.id ?? null;
	const asked = parseQuick(sp.get('quick'));
	const over = parseOver(sp.get('over'));
	const mine = asked === 'mine' && me ? me : null;
	const overValue = asked === 'over' ? over : null;
	// One clock for every card's "Replied 2d ago" line, age marker and due date, so server and
	// browser render the same.
	const now = new Date();
	// #790: today, the month's end, … in Settings → Timezone (overdue next steps, Closing this month).
	const dates = await loadDealDates(db, now);
	const stalledAt = asked === 'stalled' ? now.toISOString().slice(0, 19).replace('T', ' ') : null;
	const closingBy = asked === 'closing' ? dates.month_end : null;
	const noNextStep = asked === 'nonext';
	const quick =
		mine != null ? 'mine' : overValue != null ? 'over' : asked === 'stalled' || asked === 'closing' || asked === 'nonext' ? asked : 'all';

	// #777: the summary strip only in a workspace mode that asks for it (Sales); else null and
	// the page renders exactly as before. Same function as the Sales Dashboard tiles. #790: the
	// forecast buckets come with it.
	event.depends?.('app:user');
	const withSummary = MODE_CONFIG[modeOfUser(event.locals?.user)].pipelineSummary;
	const [board, owners, summary, forecast] = await Promise.all([
		boardData(db, { owner, q, mine, over: overValue, stalledAt, closingBy, noNextStep }),
		ownerOptions(db),
		withSummary ? loadPipelineSummary(db, now) : Promise.resolve(null),
		withSummary ? pipelineForecast(db, dates) : Promise.resolve(null)
	]);
	return {
		board,
		summary,
		forecast,
		dates,
		owners,
		view,
		filter: {
			owner: ownerRaw === 'none' ? 'none' : owner ? String(owner) : '',
			q,
			quick,
			over: overValue == null ? '' : String(overValue),
			// The amount was given but is not a whole number: the page says "Whole amounts only".
			overInvalid: (sp.get('over') ?? '').trim() !== '' && over == null
		},
		isAdmin: event.locals?.user?.role === 'admin',
		me,
		now: now.toISOString()
	};
};

const act =
	(action: 'add' | 'move' | 'mark' | 'edit' | 'remove'): NonNullable<Actions[string]> =>
	async (event) =>
		runPipelineAction(getDB(event), event.locals, action, await event.request.formData());

export const actions: Actions = {
	add: act('add'),
	move: act('move'),
	mark: act('mark'),
	edit: act('edit'),
	remove: act('remove')
};
