// #891: Resubscribe on people who are already subscribed (the "Subscribed again after opting out"
// list, #884) changes no status, it records that they agreed to come back. The bulk bar used to
// answer "Resubscribed 0", which reads as a failure. This counts those people so the message can
// say what happened.

/** Of `ids`, the contacts subscribed now that still have an open opt-out record (by id or address). */
export async function subscribedWithOpenOptOut(db: D1Database, ids: number[]): Promise<number> {
	let n = 0;
	for (let i = 0; i < ids.length; i += 500) {
		const json = JSON.stringify(ids.slice(i, i + 500));
		const row = await db
			.prepare(
				`SELECT COUNT(*) AS n FROM contacts c
				 WHERE c.id IN (SELECT value FROM json_each(?)) AND c.subscribed = 1
				   AND EXISTS (SELECT 1 FROM unsubscribes u WHERE u.resubscribed_at IS NULL
				               AND (u.contact_id = c.id OR u.email = LOWER(TRIM(c.email))))`
			)
			.bind(json)
			.first<{ n: number }>();
		n += Number(row?.n) || 0;
	}
	return n;
}

/** "Recorded that 2 agreed to be subscribed again (they already were)". */
export function recordedText(n: number): string {
	return `Recorded that ${n.toLocaleString('en-US')} ${n === 1 ? 'person agreed' : 'people agreed'} to be subscribed again (already subscribed, so nothing else changed)`;
}
