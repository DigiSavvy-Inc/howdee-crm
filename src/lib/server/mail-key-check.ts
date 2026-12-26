// #891: Settings → Setup checks MAIL_TOKEN_KEY the way Settings → Integrations does: set is not
// enough, it must decode to a 32-byte key (`isValidKey`). A key that is set but unusable used to read
// "MAIL_TOKEN_KEY is set." while every in-app token stayed off. The key itself is never shown, nor
// any part of it.
import { isValidKey } from './crypto-box';
import type { SetupCheck } from './setup-checks';

export const MAIL_KEY_INVALID_DETAIL =
	'MAIL_TOKEN_KEY is set but is not a usable key (it must be 32 random bytes, base64url). In-app tokens, Zoho and Gmail stay off until it is replaced.';

/** The `mail_token_key` Setup row. */
export function mailTokenKeyCheck(raw: unknown, fix: string): SetupCheck {
	const key = typeof raw === 'string' ? raw : '';
	const base = {
		id: 'mail_token_key',
		group: 'optional' as const,
		label: 'Encryption key for saved tokens',
		name: 'MAIL_TOKEN_KEY',
		href: '/settings/integrations'
	};
	const usable: boolean = isValidKey(key);
	if (usable) return { ...base, state: 'ready', detail: 'MAIL_TOKEN_KEY is set.' };
	if (key.trim()) return { ...base, state: 'attention', detail: MAIL_KEY_INVALID_DETAIL, fix };
	return { ...base, state: 'optional', detail: 'Not set: in-app tokens, Zoho and Gmail are off.', fix };
}
