// #891: marking a deal won (Mark won, or a move into a won stage) asks for its value when the card
// has none, with a way to skip, and the result says who was won. The form sends `won_value`
// (blank = no value) and `skip_value=1` for "Skip". The message names the person, never an amount.
import { parseValue } from './pipeline';

export const WON_VALUE_ERROR = 'The deal value must be a whole amount, e.g. 1200. Or skip it.';

/** The value the form gives for a won deal: a number, null (nothing to save), or an error. */
export function wonValueFrom(data: FormData): { value: number | null } | { error: string } {
	if (data.get('skip_value') === '1' || !data.has('won_value')) return { value: null };
	const v = parseValue(data.get('won_value'));
	if (v === undefined) return { error: WON_VALUE_ERROR };
	return { value: v };
}

/** The stage's kind (null when it's gone). */
export async function stageKind(db: D1Database, stageId: number): Promise<string | null> {
	const row = await db.prepare('SELECT kind FROM pipeline_stages WHERE id = ?').bind(stageId).first<{ kind: string }>();
	return row?.kind ?? null;
}

/** "Won: Ann Lee." plus whether the deal has a value now. */
export async function wonMessage(db: D1Database, contactId: number): Promise<string> {
	const row = await db
		.prepare(
			`SELECT COALESCE(NULLIF(TRIM(c.name), ''), NULLIF(TRIM(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, '')), ''), c.email) AS who,
			        pc.value AS value
			 FROM contacts c LEFT JOIN pipeline_cards pc ON pc.contact_id = c.id WHERE c.id = ?`
		)
		.bind(contactId)
		.first<{ who: string | null; value: number | null }>();
	const who = row?.who || 'the deal';
	return row?.value == null ? `Won: ${who}. No value yet: add one with Edit when you know it.` : `Won: ${who}. The value is saved.`;
}
