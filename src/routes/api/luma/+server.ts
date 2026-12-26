import { json, type RequestHandler } from '@sveltejs/kit';
import { fireTagRemovedTriggers, fireWatchedChange, watchSnapshot, type WatchValues } from '$lib/server/contact-triggers';
import { hygieneOnEntry } from '$lib/server/hygiene';
import { getDB } from '$lib/server/db';
import { isEmail } from '$lib/csv';
import { addTag, autoEnroll } from '$lib/server/automations';
import { droppedFieldsNote, fitMeta, parseStoredMeta } from '$lib/server/meta';
import { hasPriorOptOut } from '$lib/server/prior-optout';
import { lumaAnswerTags } from '$lib/server/luma-tags';
import { snapshot } from '$lib/server/snapshot';
import { guardReportUrl } from '$lib/server/report-url';
import { getSettings } from '$lib/server/settings';
import { lumaSecretFor } from '$lib/server/luma-secret';
import { verifyLumaSignature, extractGuest, STATUS_TAGS } from '$lib/server/luma';
import { NO_DEFAULT_LIST_ERROR, defaultListName } from '$lib/server/default-list';

// Human-readable, mutually-exclusive status tags (kind='tag'). An update reconciles to
// exactly one of these.
const STATUS_TAG_NAME: Record<(typeof STATUS_TAGS)[number], string> = {
	going: 'Luma: Going',
	pending: 'Luma: Pending',
	'not-going': 'Luma: Not Going'
};

/**
 * Inbound Luma webhook (#70). Adds event registrants to a configured newsletter list and
 * keeps them tagged as their status (Going/Pending/Not Going) and interests (registration
 * answers) change. Public route (PUBLIC_PREFIXES) but gated by Luma's HMAC signature, not
 * the session cookie. Mirrors /api/ingest for the contact-upsert + tag + autoEnroll path.
 *
 * Order matters: read the RAW body first (the signature covers it byte-for-byte), verify,
 * THEN parse JSON. Dedupe by Webhook-Id (Luma retries 3x). Respond <5s with 2xx.
 */
export const POST: RequestHandler = async (event) => {
	const db = getDB(event);
	const rawBody = await event.request.text();
	const webhookId = event.request.headers.get('webhook-id');

	const settings = await getSettings(db);
	// #750: the stored secret may be sealed with MAIL_TOKEN_KEY; env LUMA_WEBHOOK_SECRET is the fallback.
	const secret = await lumaSecretFor(db, event.platform?.env);
	// #605: no signing secret = the integration isn't set up. Answer quietly, store nothing.
	if (!secret) return json({ error: 'Luma integration is not set up' }, { status: 404 });

	// Best-effort audit row; webhook_id is UNIQUE so a retry of an already-handled delivery
	// is deduped. We claim the row first (status 'processing') and delete it on error so a
	// crashed delivery can be safely retried by Luma.
	const logFinal = async (id: number, status: string, email: string | null, detail: string | null) => {
		try {
			await db.batch([
				db
					.prepare('UPDATE luma_events SET status = ?, email = ?, detail = ? WHERE id = ?')
					.bind(status, email, detail, id),
				db.prepare('DELETE FROM luma_events WHERE id < (SELECT MAX(id) FROM luma_events) - 1000')
			]);
		} catch (e) {
			console.error('luma event log failed:', e);
		}
	};
	const logStandalone = async (status: string, detail: string | null) => {
		try {
			await db
				.prepare('INSERT INTO luma_events (webhook_id, type, status, detail, payload) VALUES (?, ?, ?, ?, ?)')
				.bind(null, null, status, detail, rawBody.slice(0, 1000))
				.run();
		} catch (e) {
			console.error('luma event log failed:', e);
		}
	};

	// 1. Verify signature + freshness (replay guard).
	const verdict = await verifyLumaSignature(
		secret,
		event.request.headers.get('webhook-signature'),
		rawBody,
		Math.floor(Date.now() / 1000)
	);
	// #750: a request that fails the check is not stored, and the answer doesn't say why.
	if (!verdict.ok) return json({ error: 'invalid signature' }, { status: 401 });

	// 2. Parse the (now-trusted) payload.
	let payload: Record<string, unknown>;
	try {
		payload = JSON.parse(rawBody);
	} catch {
		await logStandalone('rejected', 'invalid JSON');
		return json({ error: 'invalid body' }, { status: 400 });
	}
	const type = typeof payload.type === 'string' ? payload.type : null;

	// 3. Idempotency: claim the webhook_id. A second delivery of the same id finds the row
	// already present → no insert → treat as duplicate and 200 immediately.
	let rowId: number | null = null;
	const claim = await db
		.prepare(
			'INSERT OR IGNORE INTO luma_events (webhook_id, type, status, payload) VALUES (?, ?, ?, ?) RETURNING id'
		)
		.bind(webhookId, type, 'processing', rawBody.slice(0, 1000))
		.first<{ id: number }>();
	if (webhookId && !claim) {
		return json({ ok: true, status: 'duplicate' });
	}
	rowId = claim?.id ?? null;

	try {
		const guest = extractGuest(payload);

		if (!isEmail(guest.email)) {
			if (rowId) await logFinal(rowId, 'ignored', guest.email || null, 'no usable email in payload');
			return json({ ok: true, status: 'ignored', reason: 'no email' });
		}

		// #596: Settings → Luma list, else the DEFAULT_LIST_NAME var; neither → rejected
		// before anything is written.
		const listName = settings.luma_list?.trim() || defaultListName(event.platform?.env);
		if (!listName) {
			if (rowId) await logFinal(rowId, 'rejected', guest.email, 'no list configured');
			return json({ error: NO_DEFAULT_LIST_ERROR }, { status: 422 });
		}

		// Upsert the contact (same shape as /api/ingest).
		const existing = await db
			.prepare('SELECT id FROM contacts WHERE email = ?')
			.bind(guest.email)
			.first<{ id: number }>();
		// #884: a new contact whose address opted out before (and was deleted) stays unsubscribed.
		const keptUnsubscribed = !existing && (await hasPriorOptOut(db, guest.email));
		// #808: an existing contact's watched values before this write ("Field changes").
		const before: WatchValues = existing ? await watchSnapshot(db, existing.id) : {};
		await db
			.prepare(
				`INSERT INTO contacts (email, name, first_name, last_name, source, added_via, subscribed)
				 VALUES (?, ?, ?, ?, 'luma', 'integration', ?)
				 ON CONFLICT(email) DO UPDATE SET
				   name = COALESCE(NULLIF(excluded.name, ''), contacts.name),
				   first_name = COALESCE(NULLIF(excluded.first_name, ''), contacts.first_name),
				   last_name = COALESCE(NULLIF(excluded.last_name, ''), contacts.last_name),
				   archived_at = NULL` // #280: a new registration = re-engaged → restore
			)
			.bind(guest.email, guest.name, guest.first, guest.last, keptUnsubscribed ? 0 : 1)
			.run();
		const contact = (await db
			.prepare('SELECT id FROM contacts WHERE email = ?')
			.bind(guest.email)
			.first<{ id: number }>())!;

		// Always ensure newsletter-list membership (idempotent) — a registrant should land on
		// the list even if we only ever see an update. Fires list_added automations.
		let list = await db
			.prepare("SELECT id FROM lists WHERE name = ? AND kind = 'list'")
			.bind(listName)
			.first<{ id: number }>();
		if (!list) {
			list = (await db
				.prepare("INSERT INTO lists (name, kind) VALUES (?, 'list') RETURNING id")
				.bind(listName)
				.first<{ id: number }>())!;
		}
		const joined = await db
			.prepare('INSERT OR IGNORE INTO list_members (list_id, contact_id) VALUES (?, ?)')
			.bind(list.id, contact.id)
			.run();

		const appliedTags: string[] = [];
		// #806: tags the contact did not have yet (a re-add never restarts anyone).
		const newTags = new Set<string>();

		// Status — reconcile to exactly one of the three (remove the stale two).
		if (guest.status) {
			const keep = STATUS_TAG_NAME[guest.status];
			const drop = STATUS_TAGS.filter((s) => s !== guest.status).map((s) => STATUS_TAG_NAME[s]);
			const dropped = await db
				.prepare(
					`DELETE FROM list_members WHERE contact_id = ? AND list_id IN
					   (SELECT id FROM lists WHERE kind = 'tag' AND name IN (?, ?)) RETURNING list_id`
				)
				.bind(contact.id, drop[0], drop[1])
				.all<{ list_id: number }>();
			// #808: a status tag really taken off → "Tag is removed".
			for (const r of dropped.results) await fireTagRemovedTriggers(db, r.list_id, [contact.id]);
			if (await addTag(db, keep, contact.id)) newTags.add(keep);
			appliedTags.push(keep);
		}

		// Event tag (segment per event).
		if (guest.eventName) {
			const ev = `Luma: ${guest.eventName}`.slice(0, 60);
			if (await addTag(db, ev, contact.id)) newTags.add(ev);
			appliedTags.push(ev);
		}

		// Interests — each registration answer becomes a tag. #884: named `Luma answer: <answer>`
		// (free text a registrant typed can never match another tag and start its automations),
		// protected tags refused, at most 10. All answers are also stored on the contact's meta.
		const interestTags = lumaAnswerTags(guest.answers, 10, snapshot.protectedTag);
		for (const t of interestTags) {
			if (await addTag(db, t, contact.id)) newTags.add(t);
			appliedTags.push(t);
		}

		// Persist status + event + answers into contacts.meta (merged, newest wins).
		const extras: Record<string, unknown> = {};
		let droppedFields: string[] = [];
		if (guest.rawStatus) extras['luma_status'] = guest.rawStatus;
		if (guest.eventName) extras['luma_event'] = guest.eventName;
		for (const a of guest.answers) extras[`luma: ${a.label}`.slice(0, 50)] = a.answer.slice(0, 500);
		if (Object.keys(extras).length) {
			const prev = await db
				.prepare('SELECT meta FROM contacts WHERE id = ?')
				.bind(contact.id)
				.first<{ meta: string | null }>();
			// #884: unreadable stored fields are left alone; over the size limit only new values drop.
			const stored = parseStoredMeta(prev?.meta);
			if (stored) {
				const merged: Record<string, unknown> = { ...stored, ...extras };
				guardReportUrl(merged);
				const fit = fitMeta(stored, merged);
				droppedFields = fit.dropped;
				await db.prepare('UPDATE contacts SET meta = ? WHERE id = ?').bind(fit.json, contact.id).run();
			} else droppedFields = Object.keys(extras);
		}
		await fireWatchedChange(db, contact.id, before, { created: !existing });

		// Address hygiene (#306) for a new contact: `meta.hygiene` + `hygiene:invalid`, never a reject.
		if (!existing) await hygieneOnEntry(db, contact.id, guest.email);

		// Fire list_added automations for the list + every tag (idempotent, best-effort).
		try {
			await autoEnroll(db, list.id, [contact.id], { added: (joined.meta?.changes ?? 0) > 0 ? [contact.id] : [] });
			for (const name of appliedTags) {
				const tag = await db
					.prepare("SELECT id FROM lists WHERE name = ? COLLATE NOCASE AND kind = 'tag'") // #884: any capitals
					.bind(name)
					.first<{ id: number }>();
				if (tag) await autoEnroll(db, tag.id, [contact.id], { added: newTags.has(name) ? [contact.id] : [] });
			}
		} catch (e) {
			console.error('luma auto-enroll failed:', e);
		}

		const outcome = existing ? 'updated' : 'added';
		const kept = keptUnsubscribed ? ' · kept unsubscribed: was unsubscribed before' : '';
		// #884: the notes come before the tags, so a long tag list never cuts them off.
		const dropped = droppedFields.length ? ` · ${droppedFieldsNote(droppedFields)}` : '';
		const detail = `${listName}${kept}${dropped}${appliedTags.length ? ` · ${appliedTags.join(', ')}` : ''}`.slice(0, 300);
		if (rowId) await logFinal(rowId, outcome, guest.email, detail);
		return json({ ok: true, status: outcome, list: listName, tags: appliedTags, ...(keptUnsubscribed ? { kept_unsubscribed: true } : {}) });
	} catch (e) {
		// Release the idempotency claim so Luma's retry can re-process this delivery.
		if (rowId) {
			try {
				await db.prepare('DELETE FROM luma_events WHERE id = ?').bind(rowId).run();
			} catch {
				/* ignore */
			}
		}
		console.error('luma webhook processing failed:', e);
		return json({ error: 'processing failed' }, { status: 500 });
	}
};
