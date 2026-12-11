// #802: a mail-free "is a sending provider configured?" read. Compose's Schedule / Send and
// POST /api/v1/campaigns/:id/schedule both refuse with FINISH_SETUP_SENDING (#731) when it says
// no. It reads the credentials only (./config) and never builds a provider, so the API's import
// graph stays clear of send code (tests/api-v1-campaigns-252.test.ts). Must agree with
// `providerFor` in ./index.ts (tests/api-v1-schedule-802.test.ts checks that).
import { sendingUnconfigured } from '../db';
import { resolveMailCredentials, type MailCredentials } from './config';

/** True when `providerFor(env, creds)` would return a provider (Postmark: a token; Resend: a key). */
export function providerConfigured(creds: MailCredentials): boolean {
	return creds.provider === 'resend' ? !!creds.resend?.apiKey : !!creds.postmark.token;
}

/** The active provider's saved secret can't be decrypted (MAIL_TOKEN_KEY missing or changed). */
export function credentialsUnreadable(creds: MailCredentials): boolean {
	return !!(creds.provider === 'resend' ? creds.resend?.apiKeyError : creds.postmark.tokenError);
}

/**
 * `missing`: no provider configured (`sendingUnconfigured(mailSetup(…))`, Compose's 409);
 * `unreadable`: a saved secret can't be read (Compose fails at `mailToken`; the API schedule
 * refuses with 409 so it never stores a send that can only fail); `ok`: a provider is set.
 */
export async function sendingStatus(db: D1Database, env: unknown): Promise<'ok' | 'missing' | 'unreadable'> {
	const creds = await resolveMailCredentials(db, env);
	if (sendingUnconfigured(providerConfigured(creds), creds)) return 'missing';
	return credentialsUnreadable(creds) ? 'unreadable' : 'ok';
}

/** `sendingUnconfigured(mailSetup(…))` without building the provider. */
export async function sendingSetupMissing(db: D1Database, env: unknown): Promise<boolean> {
	return (await sendingStatus(db, env)) === 'missing';
}
