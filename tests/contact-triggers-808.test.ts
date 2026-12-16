import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';

// #808: the new start triggers (contact is added, tag is removed, contact replies, field
// changes), the click settle time, "Count only real people", the Replied rule and the picker
// sections. "Date arrives" is in date-trigger-808.test.ts. One fixed clock: every call that
// takes `now` gets T0 or a moment derived from it, and rows the database would date with its own
// clock are dated explicitly.

import { createFromSpec } from '../src/lib/server/automation-write';
import type { AutomationSpec, TriggerSpec } from '../src/lib/automation-spec';
import {
	CONTACT_ADDED_SETTLE_SECONDS,
	DATE_CATCHUP_DAYS,
	DATE_RECHECK_MINUTES,
	DEFAULT_TRIGGER_LIMITS,
	FAIL_WARN_AFTER,
	FIELD_CHANGE_INLINE_MAX,
	FIELD_DRAIN_PER_TICK,
	POLL_BATCH,
	RETRY_MINUTES,
	triggerLimits,
	fireReplyTriggers,
	fireTagRemovedTriggers,
	fireWatchedChange,
	pruneTriggerFires,
	removeTagAndFire,
	runPolledContactTriggers,
	watchSnapshot
} from '../src/lib/server/contact-triggers';
import { fieldChangeMatches, normalizeContactAdded, normalizeFieldChanged } from '../src/lib/contact-triggers';
import { ingestMailEvent, processSettledClicks, SETTLED_CLICKS_PER_TICK } from '../src/lib/server/mail-event-ingest';
import { getClickSettleMinutes, setClickSettleMinutes } from '../src/lib/server/click-settle';
import { cleanSettleMinutes, parseEngagementConfig } from '../src/lib/engagement-trigger';
import { evaluateRules } from '../src/lib/server/condition-eval';
import { TRIGGER_SECTIONS, TRIGGER_TYPES, pickerChoice, triggerIcon, triggerTypeSections } from '../src/lib/automation-trigger';
import { isAutoReply } from '../src/lib/server/auto-reply';
import { sqliteUtc } from '../src/lib/server/businessdays';

const db = (env as any).DB as D1Database;
const actor = { kind: 'system' } as const;
const TZ = 'America/Los_Angeles';
const T0 = new Date('2026-12-01T12:00:00Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);
/** When the triggers were made: well before every contact below. */
const MADE = '2026-11-01 00:00:00';
/** A new contact's creation time, old enough for the poller at T0. */
const ADDED = sqliteUtc(at(-10));

beforeEach(async () => {
	await db.batch([
		db.prepare('DELETE FROM pending_click_events'),
		db.prepare('DELETE FROM trigger_once_fires'),
		db.prepare('DELETE FROM trigger_contact_queue'),
		db.prepare('DELETE FROM trigger_poll_state'),
		db.prepare('DELETE FROM trigger_engagement_fires'),
		db.prepare('DELETE FROM automation_pending_triggers'),
		db.prepare('DELETE FROM automation_enrollment_events'),
		db.prepare('DELETE FROM automation_branch_hits'),
		db.prepare('DELETE FROM automation_enrollments'),
		db.prepare('DELETE FROM events'),
		db.prepare('DELETE FROM recipients'),
		db.prepare('DELETE FROM replies'),
		db.prepare('DELETE FROM campaigns'),
		db.prepare('UPDATE automation_steps SET parent_step_id = NULL, target_step_id = NULL, target_automation_id = NULL'),
		db.prepare('DELETE FROM automation_steps'),
		db.prepare('DELETE FROM automation_triggers'),
		db.prepare('DELETE FROM automations'),
		db.prepare('DELETE FROM list_members'),
		db.prepare('DELETE FROM lists'),
		db.prepare('DELETE FROM custom_fields'),
		db.prepare('DELETE FROM contacts'),
		db.prepare("DELETE FROM app_state WHERE key IN ('automation_click_settle_minutes', 'trigger_once_fires_prune_at')")
	]);
});

const one = async <T>(sql: string, ...binds: unknown[]) => (await db.prepare(sql).bind(...binds).first<T>())!;

async function contact(email: string, extra: { meta?: object; added_via?: string | null; created_at?: string; first_name?: string } = {}): Promise<number> {
	return (
		await one<{ id: number }>(
			`INSERT INTO contacts (email, subscribed, meta, added_via, created_at, first_name) VALUES (?, 1, ?, ?, ?, ?) RETURNING id`,
			email,
			extra.meta ? JSON.stringify(extra.meta) : null,
			extra.added_via ?? null,
			extra.created_at ?? ADDED,
			extra.first_name ?? null
		)
	).id;
}
async function tag(name: string): Promise<number> {
	return (await one<{ id: number }>(`INSERT INTO lists (name, kind) VALUES (?, 'tag') RETURNING id`, name)).id;
}
async function automation(trigger: TriggerSpec, status = 'active', steps?: AutomationSpec['steps']): Promise<number> {
	const r = await createFromSpec(db, { name: 'Flow', trigger, steps: steps ?? [{ type: 'tag', tag_action: 'add', tag_name: 'started' }] }, actor);
	if (!r.ok) throw new Error(JSON.stringify(r));
	await db.prepare('UPDATE automations SET status = ? WHERE id = ?').bind(status, r.data.automation_id).run();
	await db.prepare('UPDATE automation_triggers SET created_at = ? WHERE automation_id = ?').bind(MADE, r.data.automation_id).run();
	return r.data.automation_id;
}
const passes = async (aid: number, cid?: number) =>
	(
		await one<{ n: number }>(
			`SELECT COUNT(*) AS n FROM automation_enrollments WHERE automation_id = ?${cid ? ' AND contact_id = ?' : ''}`,
			...(cid ? [aid, cid] : [aid])
		)
	).n;

// ── Contact is added ──────────────────────────────────────────────────────────────────────

describe('Contact is added (#808)', () => {
	it('starts new contacts once, from the chosen sources only; contacts from before it never start', async () => {
		const old = await contact('old@ourco.example', { added_via: 'form', created_at: '2020-01-01 00:00:00' });
		const anySource = await automation({ type: 'contact_added' });
		const formsOnly = await automation({ type: 'contact_added', added_via: ['form'] } as TriggerSpec);
		const viaForm = await contact('form@ourco.example', { added_via: 'form' });
		const viaImport = await contact('import@ourco.example', { added_via: 'import' });
		await runPolledContactTriggers(db, T0, TZ);
		await runPolledContactTriggers(db, at(1), TZ); // a second tick starts nobody again
		expect([await passes(anySource, old), await passes(anySource, viaForm), await passes(anySource, viaImport)]).toEqual([0, 1, 1]);
		expect([await passes(formsOnly, viaForm), await passes(formsOnly, viaImport)]).toEqual([1, 0]);
	});

	it('`sources` is the subscription trigger key: refused here, `added_via` is the key', () => {
		expect(normalizeContactAdded({ sources: ['form'] }).ok).toBe(false);
		expect(normalizeContactAdded({ added_via: ['form', 'api', 'any'] })).toEqual({ ok: true, config: { added_via: ['form', 'api'] } });
		expect(normalizeContactAdded({ added_via: ['assistant'] }).ok).toBe(false);
	});

	it('never starts a contact the assistant created, whatever the source filter (any included)', async () => {
		const anySource = await automation({ type: 'contact_added' });
		const manual = await automation({ type: 'contact_added', added_via: ['manual'] } as TriggerSpec);
		const c = await contact('made-by-assistant@ourco.example', { added_via: 'assistant' });
		await runPolledContactTriggers(db, T0, TZ);
		expect([await passes(anySource, c), await passes(manual, c)]).toEqual([0, 0]);
	});

	it('waits until a contact is a minute old; the batch stops at the first younger one', async () => {
		const aid = await automation({ type: 'contact_added' });
		const ready = await contact('ready@ourco.example', { added_via: 'import', created_at: sqliteUtc(at(-2)) });
		const young = await contact('young@ourco.example', { added_via: 'import', created_at: sqliteUtc(at(-0.5)) });
		await runPolledContactTriggers(db, T0, TZ);
		expect([await passes(aid, ready), await passes(aid, young)]).toEqual([1, 0]);
		// The import's later statements (a tag the entry conditions read) are in place by then.
		await runPolledContactTriggers(db, new Date(T0.getTime() + CONTACT_ADDED_SETTLE_SECONDS * 1000), TZ);
		expect(await passes(aid, young)).toBe(1);
	});

	it('entry conditions see the tags an import adds after the contact row', async () => {
		const vip = await tag('vip');
		const r = await createFromSpec(
			db,
			{
				name: 'VIP welcome',
				trigger: { type: 'contact_added' },
				entry_rules: { match: 'all', rules: [{ field: 'tag', op: 'has', value: 'vip' }] },
				steps: [{ type: 'tag', tag_action: 'add', tag_name: 'welcomed' }]
			} as AutomationSpec,
			actor
		);
		expect(r.ok).toBe(true);
		const aid = r.ok ? r.data.automation_id : 0;
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();
		await db.prepare('UPDATE automation_triggers SET created_at = ? WHERE automation_id = ?').bind(MADE, aid).run();
		const c = await contact('racer@ourco.example', { added_via: 'import', created_at: sqliteUtc(at(-0.2)) });
		await runPolledContactTriggers(db, T0, TZ); // a tick in the middle of the import: too young
		await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(vip, c).run();
		await runPolledContactTriggers(db, at(1), TZ);
		expect(await passes(aid, c)).toBe(1);
	});

	it('a paused automation records the start instead of enrolling', async () => {
		const aid = await automation({ type: 'contact_added' }, 'paused');
		const c = await contact('paused@ourco.example', { added_via: 'manual' });
		await runPolledContactTriggers(db, T0, TZ);
		expect(await passes(aid, c)).toBe(0);
		const pend = await one<{ n: number }>('SELECT COUNT(*) AS n FROM automation_pending_triggers WHERE automation_id = ? AND contact_id = ?', aid, c);
		expect(pend.n).toBe(1);
	});

	it('turned on again from off: contacts added while it was off are not started', async () => {
		const aid = await automation({ type: 'contact_added' });
		await runPolledContactTriggers(db, T0, TZ);
		await db.prepare("UPDATE automations SET status = 'draft' WHERE id = ?").bind(aid).run();
		const whileOff = await contact('off@ourco.example', { added_via: 'api', created_at: sqliteUtc(at(10)) });
		await db.prepare("UPDATE automations SET status = 'active' WHERE id = ?").bind(aid).run();
		await db
			.prepare("INSERT INTO automation_status_history (automation_id, from_status, to_status, at) VALUES (?, 'draft', 'active', ?)")
			.bind(aid, sqliteUtc(at(20)))
			.run();
		const afterOn = await contact('on@ourco.example', { added_via: 'api', created_at: sqliteUtc(at(25)) });
		await runPolledContactTriggers(db, at(30), TZ);
		expect([await passes(aid, whileOff), await passes(aid, afterOn)]).toEqual([0, 1]);
	});

	it('a big batch makes one pass each, one batch per tick, no duplicates (batch of 50 here)', async () => {
		const aid = await automation({ type: 'contact_added', added_via: ['import'] } as TriggerSpec);
		const limits = { contactAddedBatch: 50 }; // production: POLL_BATCH (500), see the defaults test
		await db
			.prepare(
				`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300)
				 INSERT INTO contacts (email, subscribed, added_via, created_at) SELECT 'p' || i || '@import.example', 1, 'import', ? FROM n`
			)
			.bind(ADDED)
			.run();
		await runPolledContactTriggers(db, at(0), TZ, limits);
		expect(await passes(aid)).toBe(50);
		for (let i = 1; i < 6; i++) await runPolledContactTriggers(db, at(i), TZ, limits);
		await Promise.all([runPolledContactTriggers(db, at(6), TZ, limits), runPolledContactTriggers(db, at(6), TZ, limits)]);
		const r = await one<{ n: number; d: number }>('SELECT COUNT(*) AS n, COUNT(DISTINCT contact_id) AS d FROM automation_enrollments WHERE automation_id = ?', aid);
		expect(r).toEqual({ n: 300, d: 300 });
	});

	it('the production caps are the documented numbers', () => {
		expect({ ...DEFAULT_TRIGGER_LIMITS }).toEqual({
			fieldChangeInline: 2000,
			fieldDrainPerTick: 2000,
			startChunk: 500,
			contactAddedBatch: 500,
			datePage: 500,
			datePagesPerTick: 10
		});
		expect([POLL_BATCH, FIELD_CHANGE_INLINE_MAX, FIELD_DRAIN_PER_TICK, CONTACT_ADDED_SETTLE_SECONDS, DATE_RECHECK_MINUTES, DATE_CATCHUP_DAYS]).toEqual([500, 2000, 2000, 60, 15, 7]);
		expect([...RETRY_MINUTES, FAIL_WARN_AFTER, SETTLED_CLICKS_PER_TICK]).toEqual([1, 5, 15, 60, 5, 100]);
		expect(triggerLimits()).toEqual({ ...DEFAULT_TRIGGER_LIMITS });
	});

	it('fire records go with their trigger or contact; the daily prune catches any left', async () => {
		const aid = await automation({ type: 'contact_added' });
		const c = await contact('pruned@ourco.example', { added_via: 'form' });
		await contact('kept@ourco.example', { added_via: 'form' });
		await runPolledContactTriggers(db, T0, TZ);
		const fires = async () => (await one<{ n: number }>('SELECT COUNT(*) AS n FROM trigger_once_fires')).n;
		expect(await fires()).toBe(2);
		await db.prepare('DELETE FROM automation_enrollments WHERE contact_id = ?').bind(c).run();
		await db.prepare('DELETE FROM contacts WHERE id = ?').bind(c).run();
		expect(await fires()).toBe(1);
		await db.prepare('DELETE FROM automation_triggers WHERE automation_id = ?').bind(aid).run();
		expect(await fires()).toBe(0);
		expect(await pruneTriggerFires(db, T0)).toBe(0); // nothing left over; stamped
		const stamp = await one<{ value: string }>("SELECT value FROM app_state WHERE key = 'trigger_once_fires_prune_at'");
		expect(stamp.value).toBe(sqliteUtc(T0));
		expect(await pruneTriggerFires(db, at(60))).toBe(0); // once a day
	});
});

// ── Tag is removed ────────────────────────────────────────────────────────────────────────

describe('Tag is removed (#808)', () => {
	it('starts only when the tag was really taken off, never for the automation that took it off', async () => {
		const vip = await tag('vip');
		const aid = await automation({ type: 'tag_removed', list_id: vip } as TriggerSpec);
		const had = await contact('had@ourco.example');
		const never = await contact('never@ourco.example');
		await db.prepare('INSERT INTO list_members (list_id, contact_id) VALUES (?, ?)').bind(vip, had).run();
		expect(await removeTagAndFire(db, 'VIP', never, { now: T0 })).toBe(false);
		expect(await passes(aid, never)).toBe(0);
		expect(await removeTagAndFire(db, 'vip', had, { now: T0 })).toBe(true);
		expect(await passes(aid, had)).toBe(1);
		const self = await contact('self@ourco.example');
		await fireTagRemovedTriggers(db, vip, [self], { now: T0, actorAutomationId: aid });
		expect(await passes(aid, self)).toBe(0);
	});

	it('refuses a trigger that names a list instead of a tag', async () => {
		const list = await one<{ id: number }>(`INSERT INTO lists (name, kind) VALUES ('Newsletter', 'list') RETURNING id`);
		const r = await createFromSpec(db, { name: 'X', trigger: { type: 'tag_removed', list_id: list.id } as TriggerSpec, steps: [{ type: 'tag', tag_action: 'add', tag_name: 'x' }] }, actor);
		expect(r.ok).toBe(false);
	});
});

// ── Contact replies ───────────────────────────────────────────────────────────────────────

describe('Contact replies (#808)', () => {
	async function campaign(subject: string): Promise<number> {
		return (await one<{ id: number }>(`INSERT INTO campaigns (subject, body_md, body_html, from_email, status) VALUES (?, '', '', 'a@ourco.example', 'sent') RETURNING id`, subject)).id;
	}
	it('any email, or only the chosen campaign; only from the contact’s own address (any case)', async () => {
		const launch = await campaign('Launch');
		const other = await campaign('Other');
		const anyEmail = await automation({ type: 'replied' } as TriggerSpec);
		const onlyLaunch = await automation({ type: 'replied', email: { campaign_id: launch } } as TriggerSpec);
		const a = await contact('a@reply.example');
		const b = await contact('b@reply.example');
		const c = await contact('c@reply.example');
		await fireReplyTriggers(db, { contactId: a, campaignId: other, fromEmail: 'A@Reply.example', now: T0 });
		await fireReplyTriggers(db, { contactId: b, campaignId: launch, fromEmail: 'b@reply.example', now: T0 });
		await fireReplyTriggers(db, { contactId: c, campaignId: launch, fromEmail: 'colleague@reply.example', now: T0 });
		expect([await passes(anyEmail, a), await passes(anyEmail, b), await passes(anyEmail, c)]).toEqual([1, 1, 0]);
		expect([await passes(onlyLaunch, a), await passes(onlyLaunch, b)]).toEqual([0, 1]);
	});

	it('automatic replies are recognised by the shared isAutoReply', () => {
		expect(isAutoReply([{ Name: 'Auto-Submitted', Value: 'auto-replied' }], 'Re: hi', 'a@reply.example')).toBe(true);
		expect(isAutoReply([], 'Out of office: back Monday', 'a@reply.example')).toBe(true);
		expect(isAutoReply([{ Name: 'Auto-Submitted', Value: 'no' }], 'Re: hi', 'a@reply.example')).toBe(false);
	});
});

// ── Field changes ─────────────────────────────────────────────────────────────────────────

describe('Field changes (#808)', () => {
	async function plan() {
		await db.prepare(`INSERT INTO custom_fields (key, label, type) VALUES ('plan', 'Plan', 'text')`).run();
	}
	it('fires on a real change only, and only to the chosen value when set', async () => {
		await plan();
		const anyChange = await automation({ type: 'field_changed', field: 'plan' } as TriggerSpec);
		const toGold = await automation({ type: 'field_changed', field: 'plan', to: 'gold' } as TriggerSpec);
		const cleared = await automation({ type: 'field_changed', field: 'plan', to: '' } as TriggerSpec);
		await db.prepare("UPDATE automations SET reentry = 'multiple'").run();
		const c = await contact('field@ourco.example', { meta: { plan: 'silver' } });
		const write = async (meta: object) => {
			const before = await watchSnapshot(db, c);
			await db.prepare('UPDATE contacts SET meta = ? WHERE id = ?').bind(JSON.stringify(meta), c).run();
			await fireWatchedChange(db, c, before, { now: T0 });
			await db.prepare("UPDATE automation_enrollments SET status = 'completed'").run();
		};
		await write({ plan: 'silver', city: 'Oslo' }); // the same value: nothing
		expect([await passes(anyChange, c), await passes(toGold, c), await passes(cleared, c)]).toEqual([0, 0, 0]);
		await write({ plan: ' Gold ' });
		expect([await passes(anyChange, c), await passes(toGold, c), await passes(cleared, c)]).toEqual([1, 1, 0]);
		await write({ plan: 'GOLD' }); // a real change, but it already matched "gold"
		expect([await passes(anyChange, c), await passes(toGold, c)]).toEqual([2, 1]);
		await write({});
		expect([await passes(anyChange, c), await passes(cleared, c)]).toEqual([3, 1]);
	});

	it('watches the standard contact fields too', async () => {
		const aid = await automation({ type: 'field_changed', field: 'contact:first_name', to: 'ann' } as TriggerSpec);
		const c = await contact('ann@ourco.example', { first_name: 'Annie' });
		const before = await watchSnapshot(db, c);
		await db.prepare("UPDATE contacts SET first_name = 'Ann' WHERE id = ?").bind(c).run();
		await fireWatchedChange(db, c, before, { now: T0 });
		expect(await passes(aid, c)).toBe(1);
	});

	it('refuses an unknown, archived, email or subscription field at save', async () => {
		await plan();
		await db.prepare(`INSERT INTO custom_fields (key, label, type, archived_at) VALUES ('old', 'Old', 'text', '2026-01-01 00:00:00')`).run();
		const make = (field: string) =>
			createFromSpec(db, { name: 'X', trigger: { type: 'field_changed', field } as TriggerSpec, steps: [{ type: 'tag', tag_action: 'add', tag_name: 'x' }] }, actor);
		expect((await make('nope')).ok).toBe(false);
		expect((await make('old')).ok).toBe(false);
		expect((await make('email')).ok).toBe(false);
		expect((await make('subscribed')).ok).toBe(false);
		expect((await make('plan')).ok).toBe(true);
		expect((await make('contact:company')).ok).toBe(true);
	});

	it('pure: changes to a value, to blank, any change', () => {
		const to = (v: string | null) => normalizeFieldChanged({ field: 'plan', to: v });
		expect(to(null)).toEqual({ ok: true, config: { field: 'plan', to: null } });
		expect(to('')).toEqual({ ok: true, config: { field: 'plan', to: '' } });
		const gold = { field: 'plan', to: 'Gold' };
		expect(fieldChangeMatches(gold, 'silver', ' gold ')).toBe(true);
		expect(fieldChangeMatches(gold, 'gold', 'GOLD')).toBe(false);
		expect(fieldChangeMatches({ field: 'plan', to: '' }, 'x', '')).toBe(true);
		expect(fieldChangeMatches({ field: 'plan', to: null }, 'x', 'x ')).toBe(false);
	});
});

// ── Click settle time + Count only real people ───────────────────────────────────────────

describe('Click settle time (#808)', () => {
	let msg = 0;
	async function sent(email: string) {
		const cid = await contact(email);
		const camp = (await one<{ id: number }>(`INSERT INTO campaigns (subject, body_md, body_html, from_email, status) VALUES ('News', '', '', 'a@ourco.example', 'sent') RETURNING id`)).id;
		const messageId = `m-808-${++msg}`;
		const rid = (await one<{ id: number }>("INSERT INTO recipients (campaign_id, contact_id, email, message_id, status) VALUES (?, ?, ?, ?, 'accepted') RETURNING id", camp, cid, email, messageId)).id;
		return { cid, recipient: { id: rid, campaign_id: camp, contact_id: cid, email }, messageId };
	}
	function click(s: Awaited<ReturnType<typeof sent>>, link: string, now: Date) {
		return ingestMailEvent(db, {
			payload: { RecordType: 'Click', MessageID: s.messageId, ReceivedAt: now.toISOString(), OriginalLink: link, Recipient: s.recipient.email },
			type: 'click',
			messageId: s.messageId,
			email: s.recipient.email,
			recipient: s.recipient,
			label: 'test',
			now
		});
	}
	const queued = async () => (await one<{ n: number }>('SELECT COUNT(*) AS n FROM pending_click_events')).n;

	it('the default is 2 minutes; 0 or 2 to 30 are accepted, 1 never', async () => {
		expect(await getClickSettleMinutes(db)).toBe(2);
		expect(await setClickSettleMinutes(db, 99)).toBe(false);
		expect(await setClickSettleMinutes(db, 1)).toBe(false);
		expect(await getClickSettleMinutes(db)).toBe(2);
		expect([cleanSettleMinutes('0'), cleanSettleMinutes('1'), cleanSettleMinutes('2'), cleanSettleMinutes('30'), cleanSettleMinutes('31')]).toEqual([0, null, 2, 30, null]);
		expect(await setClickSettleMinutes(db, 0)).toBe(true);
		expect(await getClickSettleMinutes(db)).toBe(0);
	});

	it('a real click starts the automation after the settle time, not before, and once', async () => {
		const aid = await automation({ type: 'email_clicked', email: 'any' } as TriggerSpec);
		const s = await sent('real@click.example');
		await click(s, 'https://ourco.example/pricing', T0);
		expect(await passes(aid, s.cid)).toBe(0);
		await processSettledClicks(db, at(1));
		expect(await passes(aid, s.cid)).toBe(0);
		await processSettledClicks(db, at(2));
		expect(await passes(aid, s.cid)).toBe(1);
		await processSettledClicks(db, at(3));
		expect([await passes(aid, s.cid), await queued()]).toEqual([1, 0]);
	});

	it('a security scanner burst never starts it', async () => {
		const aid = await automation({ type: 'email_clicked', email: 'any' } as TriggerSpec);
		const s = await sent('scanner@click.example');
		for (const p of ['a', 'b', 'c', 'd']) await click(s, `https://ourco.example/${p}`, T0);
		const r = await processSettledClicks(db, at(5));
		expect(r.scanner).toBeGreaterThan(0);
		expect(await passes(aid, s.cid)).toBe(0);
	});

	it('nothing is queued when nothing reads it later', async () => {
		const aid = await automation({ type: 'email_clicked', email: 'any', real_people: false } as TriggerSpec);
		const s = await sent('nobody-waits@click.example');
		await click(s, 'https://ourco.example/pricing', T0);
		expect(await queued()).toBe(0);
		expect(await passes(aid, s.cid)).toBe(1); // "Count only real people" off acts at once
	});

	it('a click trigger stored before #808 (no real_people key) still fires at once', async () => {
		expect(parseEngagementConfig('email_clicked', '{}').real_people).toBe(false);
		expect(parseEngagementConfig('email_clicked', '{"real_people":true}').real_people).toBe(true);
		const aid = await automation({ type: 'email_clicked', email: 'any' } as TriggerSpec);
		await db.prepare(`UPDATE automation_triggers SET trigger_config = '{"email":"any"}' WHERE automation_id = ?`).bind(aid).run();
		const s = await sent('old@click.example');
		await click(s, 'https://ourco.example/pricing', T0);
		expect(await passes(aid, s.cid)).toBe(1);
	});

	it('the queue survives a failed drain: the click is taken again later and acts once', async () => {
		const aid = await automation({ type: 'email_clicked', email: 'any' } as TriggerSpec);
		const s = await sent('retry@click.example');
		await click(s, 'https://ourco.example/pricing', T0);
		// A drain that claimed the row and died before acting (claimed_until set, row still there).
		await db.prepare('UPDATE pending_click_events SET claimed_until = ?').bind(sqliteUtc(at(6))).run();
		expect((await processSettledClicks(db, at(3))).taken).toBe(0); // still claimed
		expect(await passes(aid, s.cid)).toBe(0);
		const r = await processSettledClicks(db, at(7));
		expect(r).toMatchObject({ taken: 1, acted: 1 });
		await processSettledClicks(db, at(20));
		expect([await passes(aid, s.cid), await queued()]).toEqual([1, 0]);
	});

	it('one drain takes at most SETTLED_CLICKS_PER_TICK; the rest follow; rows over a day old go', async () => {
		await automation({ type: 'email_clicked', email: 'any' } as TriggerSpec);
		const s = await sent('many@click.example');
		const ev = await one<{ id: number }>(
			"INSERT INTO events (recipient_id, campaign_id, contact_id, type, detail) VALUES (?, ?, ?, 'click', '{}') RETURNING id",
			s.recipient.id,
			s.recipient.campaign_id,
			s.cid
		);
		// 150 queued rows pointing at copies of one real click event.
		await db
			.prepare(
				`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 150)
				 INSERT INTO events (recipient_id, campaign_id, contact_id, type, detail) SELECT ?, ?, ?, 'click', '{}' FROM n`
			)
			.bind(s.recipient.id, s.recipient.campaign_id, s.cid)
			.run();
		await db.prepare('INSERT INTO pending_click_events (event_id, due_at, queued_at) SELECT id, ?, ? FROM events WHERE id > ?').bind(sqliteUtc(T0), sqliteUtc(T0), ev.id).run();
		await db.prepare('INSERT INTO pending_click_events (event_id, due_at, queued_at) VALUES (?, ?, ?)').bind(ev.id, sqliteUtc(at(-2000)), sqliteUtc(at(-2000))).run();
		const first = await processSettledClicks(db, at(1));
		expect(first).toMatchObject({ taken: SETTLED_CLICKS_PER_TICK, expired: 1 });
		const second = await processSettledClicks(db, at(2));
		expect(second.taken).toBe(150 - SETTLED_CLICKS_PER_TICK);
		expect(await queued()).toBe(0);
	});

	it('tag on click with "Count only real people" tags only after the settle time', async () => {
		const flow = await automation({ type: 'manual' } as TriggerSpec, 'active', [
			{ type: 'email', subject: 'Hi', body_md: 'Hello', from_email: 'a@ourco.example', tag_on_click: 'clicker' } as AutomationSpec['steps'][number]
		]);
		const step = await one<{ id: number; tag_real_people: number }>('SELECT id, tag_real_people FROM automation_steps WHERE automation_id = ?', flow);
		expect(step.tag_real_people).toBe(1); // on for new steps
		const s = await sent('tag@click.example');
		await db.prepare('UPDATE campaigns SET automation_id = ?, automation_step_id = ? WHERE id = ?').bind(flow, step.id, s.recipient.campaign_id).run();
		const hasTag = async () =>
			(await one<{ n: number }>("SELECT COUNT(*) AS n FROM list_members m JOIN lists l ON l.id = m.list_id WHERE l.name = 'clicker' AND m.contact_id = ?", s.cid)).n;
		await click(s, 'https://ourco.example/pricing', T0);
		expect(await hasTag()).toBe(0);
		await processSettledClicks(db, at(2));
		expect(await hasTag()).toBe(1);
	});
});

// ── Replied rule ──────────────────────────────────────────────────────────────────────────

describe('Replied condition rule (#808)', () => {
	it('yes / no, ever or within N days; automatic replies and other senders do not count', async () => {
		const a = await contact('recent@reply.example');
		const b = await contact('long-ago@reply.example');
		const c = await contact('never@reply.example');
		const d = await contact('ooo@reply.example');
		const e = await contact('other@reply.example');
		const reply = (cid: number, from: string, when: string, auto = 0) =>
			db.prepare('INSERT INTO replies (contact_id, from_email, received_at, auto_reply) VALUES (?, ?, ?, ?)').bind(cid, from, when, auto).run();
		// The rule's window is the database's own "now" (like every segment rule); dates are relative to it.
		const recent = (await one<{ t: string }>("SELECT datetime('now', '-2 days') AS t")).t;
		await reply(a, 'Recent@Reply.example', recent);
		await reply(b, 'long-ago@reply.example', '2020-01-01 00:00:00');
		await reply(d, 'ooo@reply.example', recent, 1);
		await reply(e, 'someone-else@reply.example', recent);
		const check = async (cid: number, op: string, value = '') => (await evaluateRules(db, cid, { match: 'all', rules: [{ field: 'replied', op, value }] })).pass;
		expect([await check(a, 'yes'), await check(b, 'yes'), await check(c, 'yes'), await check(d, 'yes'), await check(e, 'yes')]).toEqual([true, true, false, false, false]);
		expect([await check(a, 'yes', '30'), await check(b, 'yes', '30')]).toEqual([true, false]);
		expect([await check(a, 'no'), await check(c, 'no'), await check(d, 'no')]).toEqual([false, true, true]);
	});
});

// ── Picker sections and glyphs ────────────────────────────────────────────────────────────

describe('Trigger picker sections (#808)', () => {
	it('every card has a known section, and every section has a card', () => {
		for (const t of TRIGGER_TYPES) expect(TRIGGER_SECTIONS).toContain(t.section);
		expect(triggerTypeSections().map((g) => g.section)).toEqual([...TRIGGER_SECTIONS]);
	});
	it('"Added to tag or list" is two choices; a tag trigger opens as "Tag is added" and keeps the tag glyph', () => {
		const labels = TRIGGER_TYPES.map((t) => t.label);
		expect(labels).toContain('Tag is added');
		expect(labels).toContain('Added to a list or segment');
		expect(pickerChoice('list_added', 'tag')).toBe('tag_added');
		expect(pickerChoice('list_added', 'list')).toBe('list_added');
		expect([triggerIcon('list_added'), triggerIcon('list_added', 'tag'), triggerIcon('list_added', 'segment'), triggerIcon('list_added', 'list')]).toEqual([
			'tag',
			'tag',
			'list',
			'list'
		]);
	});
});
