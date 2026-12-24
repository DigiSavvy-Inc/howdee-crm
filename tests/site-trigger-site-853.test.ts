// #853: a "Visits a page" trigger names its site or Any tracked site on purpose; the pattern is a
// path; matching compares the visit's site with the trigger's site exactly.
import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { fireSiteVisitTriggers } from '../src/lib/server/site-trigger';
import { createAutomation, createFromSpec, readSpec, replaceSpec, setTrigger, setTriggers, storedTriggerProblem, updateTrigger } from '../src/lib/server/automation-write';
import { triggersOf } from '../src/lib/server/automation-triggers';
import { triggerText } from '../src/lib/automation-trigger';
import {
	SITE_ANY_VALUE,
	SITE_CHOICE_REQUIRED,
	SITE_PATH_HOST_ERROR,
	initialSiteChoice,
	parseSiteChoice,
	sitePathProblem
} from '../src/lib/site-trigger';
import { actions as autoActions } from '../src/routes/automations/[id]/+page.server';
import type { TriggerSpec } from '../src/lib/automation-spec';

const db = (env as any).DB as D1Database;
const actor = { kind: 'user', id: 1 } as const;
const NOW = new Date('2026-12-01T12:00:00Z');

let siteA: number;
let siteB: number;

async function site(name: string, domain: string, key: string): Promise<number> {
	return (await db
		.prepare(`INSERT INTO tracking_sites (name, domain, origins, site_key) VALUES (?, ?, '[]', ?) RETURNING id`)
		.bind(name, domain, key)
		.first<{ id: number }>())!.id;
}

beforeEach(async () => {
	await db.batch([
		db.prepare('DELETE FROM trigger_site_fires'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM site_events'),
		db.prepare('DELETE FROM tracking_sites'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM contacts')
	]);
	siteA = await site('Shop', 'shop.example', 'sk_a');
	siteB = await site('Docs', 'docs.example', 'sk_b');
});

async function flow(trigger: TriggerSpec): Promise<number> {
	const made = await createAutomation(db, { name: 'Visit', triggers: [trigger] }, actor);
	if (!made.ok) throw new Error(made.error);
	const id = made.data.automation_id;
	await db
		.prepare(
			`INSERT INTO automation_steps (automation_id, position, type, tag_action, tag_name, subject, body_md, from_email, delay_before_seconds)
			 VALUES (?, 0, 'tag', 'add', 'visited', '', '', '', 3600)`
		)
		.bind(id)
		.run();
	await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(id).run();
	return id;
}

async function contact(email: string): Promise<number> {
	return (await db.prepare('INSERT INTO contacts (email) VALUES (?) RETURNING id').bind(email).first<{ id: number }>())!.id;
}

const passCount = async (aid: number) =>
	(await db.prepare('SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?').bind(aid).first<{ n: number }>())!.n;

function formEvent(aid: number, fields: [string, string][]) {
	const fd = new FormData();
	for (const [k, v] of fields) fd.append(k, v);
	return {
		platform: { env: { ...(env as any) } },
		params: { id: String(aid) },
		locals: { user: { id: 1, role: 'admin' } },
		url: new URL('https://app.test/automations/x'),
		request: new Request('https://app.test/automations/x', { method: 'POST', body: fd })
	} as any;
}

const visit = (siteId: number, contactId: number) => fireSiteVisitTriggers(db, { siteId, contactId, path: '/pricing' }, NOW);

describe('matching by site (#853)', () => {
	it('two sites, same path: a sited trigger fires for its own site only', async () => {
		const aid = await flow({ type: 'site_visit', site_id: siteA, path_op: 'contains', path: '/pricing', cooldown_hours: 0, real_people: false });
		const c1 = await contact('one@ourco.example');
		const c2 = await contact('two@ourco.example');
		await visit(siteB, c1);
		expect(await passCount(aid)).toBe(0);
		await visit(siteA, c2);
		expect(await passCount(aid)).toBe(1);
	});

	it('an any-site trigger fires for both sites', async () => {
		const aid = await flow({ type: 'site_visit', site_id: null, path_op: 'contains', path: '/pricing', cooldown_hours: 0, real_people: false });
		const c1 = await contact('one@ourco.example');
		const c2 = await contact('two@ourco.example');
		await visit(siteA, c1);
		await visit(siteB, c2);
		expect(await passCount(aid)).toBe(2);
	});

	it('an existing row with no site is unchanged and reads Any tracked site', async () => {
		const aid = await flow({ type: 'site_visit', site_id: null, path_op: 'contains', path: '/pricing', cooldown_hours: 24 });
		const [t] = await triggersOf(db, aid);
		expect(t.trigger_site_id).toBeNull();
		expect(triggerText(t, { lists: [], sites: [], stages: [] })).toContain('on any tracked site');
		expect(initialSiteChoice(t, [{ id: siteA }, { id: siteB }])).toBe(SITE_ANY_VALUE);
	});
});

describe('the pattern is a path (#853)', () => {
	it('refuses a scheme or host in the pattern', () => {
		for (const p of [
			'https://shop.example/pricing',
			'https:/shop.example/pricing',
			'http:shop.example',
			'ftp:shop.example',
			'//shop.example/pricing',
			'shop.example/pricing',
			'www.shop.example',
			'shop.example:8080/x',
			'shop.example',
			'example.com',
			'shop.example?x=1',
			'shop.example#top',
			'example.com:443',
			'localhost',
			'localhost:8080/x'
		]) {
			expect(sitePathProblem(p)).toBe(SITE_PATH_HOST_ERROR);
		}
	});

	it('accepts real paths: file names, colons without a scheme', () => {
		for (const p of [
			'/pricing',
			'pricing',
			'pricing.html',
			'/blog/*',
			'v1.2/docs',
			'2026.12/post',
			'*pricing*',
			'index.php/checkout',
			'feed.xml/',
			'about.html/x',
			'step:2',
			'page:3/',
			'/shop.example/pricing'
		]) {
			expect(sitePathProblem(p)).toBeNull();
		}
	});

	it('a wildcard that starts with * or dots is still checked for a host', () => {
		for (const p of ['*.shop.example/pricing', '*shop.example/*', '*.shop.example', '*https://shop.example/*']) {
			expect(sitePathProblem(p)).toBe(SITE_PATH_HOST_ERROR);
		}
		for (const p of ['*/pricing', '*.pdf', '*pricing.html', '*/blog/*']) {
			expect(sitePathProblem(p)).toBeNull();
		}
	});

	it('setTrigger refuses a host in the path and stores nothing', async () => {
		const aid = await flow({ type: 'site_visit', site_id: siteA, path_op: 'contains', path: '/pricing' });
		const r = await setTrigger(db, aid, { type: 'site_visit', site_id: siteA, path_op: 'contains', path: 'https://shop.example/pricing' }, actor);
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.error).toBe(SITE_PATH_HOST_ERROR);
		const [t] = await triggersOf(db, aid);
		expect(t.trigger_path).toBe('/pricing');
	});

	it('a stored row with a host in its path is not refused at activation', async () => {
		const aid = await flow({ type: 'site_visit', site_id: siteA, path_op: 'contains', path: '/pricing' });
		await db.prepare("UPDATE automation_triggers SET trigger_path = 'shop.example/pricing' WHERE automation_id = ?").bind(aid).run();
		const [t] = await triggersOf(db, aid);
		expect(await storedTriggerProblem(db, t as any)).toBeNull();
	});
});

describe('a stored host-in-path trigger does not block other writes (#853)', () => {
	const steps = [{ type: 'tag', tag_action: 'add', tag_name: 'visited' }] as any;

	/** A draft whose first trigger was saved before #853 with a host in its path. */
	async function legacyDraft(extra: TriggerSpec[] = []): Promise<number> {
		const made = await createFromSpec(db, { name: 'Legacy', triggers: [{ type: 'site_visit', site_id: siteA, path_op: 'contains', path: '/pricing' }, ...extra], steps }, actor);
		if (!made.ok) throw new Error(made.error);
		const aid = made.data.automation_id;
		const [first] = await triggersOf(db, aid);
		await db.prepare("UPDATE automation_triggers SET trigger_path = 'shop.example/pricing' WHERE id = ?").bind(first.id).run();
		return aid;
	}

	it('a spec read and written back unchanged, with a step renamed, succeeds', async () => {
		const aid = await legacyDraft();
		const read = await readSpec(db, aid);
		if (!read.ok) throw new Error(read.error);
		const spec = read.data;
		(spec.steps[0] as any).tag_name = 'visited-pricing';
		const r = await replaceSpec(db, aid, spec, actor);
		expect(r.ok).toBe(true);
		const [t] = await triggersOf(db, aid);
		expect(t.trigger_path).toBe('shop.example/pricing');
	});

	it('setTriggers editing only another trigger succeeds', async () => {
		const aid = await legacyDraft([{ type: 'site_visit', site_id: siteB, path_op: 'contains', path: '/docs' }]);
		const read = await readSpec(db, aid);
		if (!read.ok) throw new Error(read.error);
		const [one, two] = read.data.triggers!;
		const r = await setTriggers(db, aid, { triggers: [one, { ...two, path: '/guides' }] }, actor);
		expect(r.ok).toBe(true);
		const rows = await triggersOf(db, aid);
		expect(rows.map((x) => x.trigger_path)).toEqual(['shop.example/pricing', '/guides']);
	});

	it('changing the host path to another host path is refused', async () => {
		const aid = await legacyDraft();
		const read = await readSpec(db, aid);
		if (!read.ok) throw new Error(read.error);
		const [one] = read.data.triggers!;
		const viaSet = await setTriggers(db, aid, { triggers: [{ ...one, path: 'docs.example/pricing' }] }, actor);
		expect(viaSet.ok).toBe(false);
		if (!viaSet.ok) expect(viaSet.error).toBe(SITE_PATH_HOST_ERROR);
		const viaUpdate = await updateTrigger(db, aid, { trigger_id: one.id!, trigger: { ...one, path: 'docs.example/pricing' } }, actor);
		expect(viaUpdate.ok).toBe(false);
		const spec = { ...read.data, trigger: { ...one, path: 'docs.example/pricing' }, triggers: [{ ...one, path: 'docs.example/pricing' }] };
		const viaSpec = await replaceSpec(db, aid, spec, actor);
		expect(viaSpec.ok).toBe(false);
		if (!viaSpec.ok) expect(viaSpec.error).toContain(SITE_PATH_HOST_ERROR);
		const [t] = await triggersOf(db, aid);
		expect(t.trigger_path).toBe('shop.example/pricing');
	});

	it('a repeated id does not let a second host-in-path row through', async () => {
		const aid = await legacyDraft();
		const read = await readSpec(db, aid);
		if (!read.ok) throw new Error(read.error);
		const [one] = read.data.triggers!;
		const twice = [one, { ...one, site_id: siteB }];
		const viaSet = await setTriggers(db, aid, { triggers: twice }, actor);
		expect(viaSet.ok).toBe(false);
		if (!viaSet.ok) expect(viaSet.error).toBe(`Trigger 2: ${SITE_PATH_HOST_ERROR}`);
		const { trigger: _single, ...rest } = read.data;
		void _single;
		const viaSpec = await replaceSpec(db, aid, { ...rest, triggers: twice }, actor);
		expect(viaSpec.ok).toBe(false);
		if (!viaSpec.ok) expect(viaSpec.error).toContain(SITE_PATH_HOST_ERROR);
		const rows = await triggersOf(db, aid);
		expect(rows).toHaveLength(1);
		expect(rows[0].trigger_site_id).toBe(siteA);
	});

	it('updateTrigger may change the site, match type and cooldown while the path text stays', async () => {
		const aid = await legacyDraft();
		const read = await readSpec(db, aid);
		if (!read.ok) throw new Error(read.error);
		const [one] = read.data.triggers!;
		const r = await updateTrigger(db, aid, { trigger_id: one.id!, trigger: { ...one, site_id: siteB, path_op: 'equals', cooldown_hours: 48 } }, actor);
		expect(r.ok).toBe(true);
		const [t] = await triggersOf(db, aid);
		expect(t.id).toBe(one.id);
		expect(t.trigger_path).toBe('shop.example/pricing');
		expect(t.trigger_site_id).toBe(siteB);
		expect(t.trigger_path_op).toBe('equals');
		expect(t.trigger_cooldown_hours).toBe(48);
	});
});

describe('the editor choice (#853)', () => {
	it('defaults: stored choice, else the only site, else nothing', () => {
		expect(initialSiteChoice(null, [{ id: 4 }])).toBe('4');
		expect(initialSiteChoice(null, [{ id: 4 }, { id: 5 }])).toBe('');
		expect(initialSiteChoice({ trigger_type: 'site_visit', trigger_site_id: 5 }, [{ id: 4 }, { id: 5 }])).toBe('5');
		expect(initialSiteChoice({ trigger_type: 'manual', trigger_site_id: null }, [{ id: 4 }, { id: 5 }])).toBe('');
		expect(parseSiteChoice(SITE_ANY_VALUE)).toBeNull();
		expect(parseSiteChoice('')).toBe('missing');
		expect(parseSiteChoice('7')).toBe(7);
	});

	it('with two sites, saving without a choice is refused; Any tracked site on purpose is kept', async () => {
		const made = await createAutomation(db, { name: 'Draft' }, actor);
		if (!made.ok) throw new Error(made.error);
		const aid = made.data.automation_id;
		const base: [string, string][] = [
			['trigger_type', 'site_visit'],
			['trigger_path_op', 'contains'],
			['trigger_path', '/pricing'],
			['trigger_cooldown_hours', '24']
		];
		const refused = await autoActions.setTrigger(formEvent(aid, [...base, ['trigger_site_id', '']]));
		expect((refused as any).status).toBe(400);
		expect((refused as any).data.error).toBe(SITE_CHOICE_REQUIRED);
		expect(await triggersOf(db, aid)).toHaveLength(0);

		const ok = await autoActions.setTrigger(formEvent(aid, [...base, ['trigger_site_id', SITE_ANY_VALUE]]));
		expect(ok).toEqual({ ok: true });
		const [t] = await triggersOf(db, aid);
		expect(t.trigger_site_id).toBeNull();
	});

	it('with one site, the preset site from the editor saves', async () => {
		await db.prepare('DELETE FROM tracking_sites WHERE id = ?').bind(siteB).run();
		const made = await createAutomation(db, { name: 'Draft' }, actor);
		if (!made.ok) throw new Error(made.error);
		const aid = made.data.automation_id;
		const r = await autoActions.setTrigger(
			formEvent(aid, [
				['trigger_type', 'site_visit'],
				['trigger_site_id', String(siteA)],
				['trigger_path_op', 'contains'],
				['trigger_path', '/pricing']
			])
		);
		expect(r).toEqual({ ok: true });
		const [t] = await triggersOf(db, aid);
		expect(t.trigger_site_id).toBe(siteA);
	});
});
