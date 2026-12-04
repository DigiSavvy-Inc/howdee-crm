# In-app settings

Some settings could only be set as a Worker secret or a config var. A person who installed with the
Deploy to Cloudflare button has no terminal and no config file, so those settings were out of reach.
This document describes the shared way to set such a value inside the app (#767). The first part
(#785) builds the module and the settings field, and moves the Postmark account token.

## The rule

Every setting moved into the app follows one rule:

1. The Worker secret (or var) wins when it is set. No existing install changes behaviour.
2. When it is not set, the value saved in the app is used.
3. When neither is set, the feature is off, as before.

A value saved in the app that can't be read (for example after `MAIL_TOKEN_KEY` changed) counts as
not set. It never stops anything from working that worked before.

While the Worker secret is set (non-empty), the app refuses to save a value for that setting: it would
never be used. The refusal says the Cloudflare value is in use and must be removed there first. This
is checked on the server (`setAppSecret`), not only in the form.

## Storage

Secret values are sealed with `MAIL_TOKEN_KEY` (AES-256-GCM, `src/lib/server/crypto-box.ts`) and
stored as rows of `integration_secrets`, through the generic helpers in
`src/lib/server/integrations/secrets.ts` (`secretRow`, `openSecret`, and the statement helpers
`storeSealedSecretStatement`, `auditSecretStatement`, `auditSecretRemovalStatement`), like the
Anthropic and OpenAI-compatible keys. No new table, no migration.

Set and remove are audited the same way: an `integration_syncs` row with trigger `token` and detail
`{ action, last4 }`. The value itself is never logged, returned to a page or put in an error message.
Pages see the source, the last 4 characters, who saved it and when.

**Atomic writes.** Set seals the value first, then runs ONE `db.batch` with the upsert and its audit
row. Remove runs ONE `db.batch` with the removal audit (which reads `last4` from the row about to go,
so it runs first) and the delete. A batch is one transaction: it writes both rows or neither. When the
batch call fails, the admin is told the value "may not have been saved" (or removed) and to reload
the page to check, because a lost response can hide a commit. Removing when nothing is saved writes
no audit row and reports "nothing to remove".

**Provider names.** `integration_secrets.provider` (and `integration_syncs.provider`) is shared with
other features: `timing`, `github`, `zoho_books`, `anthropic`, `openai_compat`, `mail_postmark`,
`mail_resend`, `mail_resend_webhook`. Every entry here uses the prefix `app:` (the Postmark account
token is `app:postmark_account`), so it can never collide with one of them. A test checks the prefix
and that providers are unique. The Integrations sync log shows the entry's label, not the raw name.

Without a valid `MAIL_TOKEN_KEY` nothing can be saved in the app; the Worker secret still works.

## The module

`src/lib/server/app-secrets.ts` (no SvelteKit imports):

- `APP_SECRETS`: a registry keyed by a stable id. Each entry has `provider` (the
  `integration_secrets.provider` value, prefix `app:`), `envName` (the Worker secret it stands in
  for), `label`, `min` and `max` (length bounds; `min` is at least 16, so the last 4 shown is a small
  share of the value) and `clean(raw)`, a validator returning `{ ok: true, value }` or
  `{ ok: false, error }`. The value is trimmed, then must be printable ASCII without spaces
  (`/^[\x21-\x7E]+$/`: no control characters such as NUL, CR or LF, no DEL, no whitespace, no
  zero-width or other invisible Unicode), then between `min` and `max` characters. The error never
  echoes the value or any part of it.
- `resolveAppSecret(db, env, id)`: the Worker secret when it is a non-empty string, else the opened
  in-app value, else `''`. Never throws; a missing key or an unreadable blob resolves to `''`.
- `appSecretInfo(db, env, id)`: `{ source: 'worker' | 'app' | 'none', last4, setByLogin, setAt,
  keyReady, stored, unreadable }` for a settings page. `last4`, `setByLogin` and `setAt` describe the
  value saved in the app (null when none). `stored` = a value is saved in the app (so Remove applies,
  even while the Worker secret wins); `unreadable` = it is saved but can't be opened. Never the value.
  It opens the row it just read and never reads or writes the memo, so a page right after a save is
  not misled by another isolate's cached "none".
- `setAppSecret(db, env, id, raw, user)`: refuses while the Worker secret is set, refuses when
  `MAIL_TOKEN_KEY` is missing or invalid, validates, seals, then stores and audits in one batch.
  Returns `{ ok: true, last4 }` or `{ ok: false, error }`; never throws. Admin callers only: the route
  checks the role.
- `removeAppSecret(db, id)`: deletes the saved value and audits it in one batch. True when a value
  was removed, false when none was saved; throws when the database call fails (the route answers
  "may not have been removed. Reload the page to check."). Works without `MAIL_TOKEN_KEY`, so a value saved under an old
  key can still be cleared. Admin callers only.
- A per-isolate memo (30 seconds, `APP_SECRET_CACHE_MS`) of the opened app value, keyed by database
  and id. It caches negative answers too; an entry read under another `MAIL_TOKEN_KEY` is not used.
  An entry found expired is deleted before the database is read again, so plaintext is not kept past
  its lifetime. Set and remove clear it and bump a per-id generation counter; a read that started
  before a clear does not store its result. A database read that throws is not cached (that call
  resolves to `''`), so one transient D1 error doesn't turn the setting off for 30 seconds; a missing
  row or a blob that won't open is cached. The Worker secret is read fresh every time.

To move another setting: add an entry to `APP_SECRETS` (provider `app:<id>`, `min` of 16 or more), make every reader call
`resolveAppSecret`, add the field to its settings page with the shared component, and update its
Settings → Setup row.

## Limits

The memo is per isolate: set and remove clear it only in the copy of the app that handled the
request. After a change, another running copy may keep using the previous value (or the previous
"none") for up to 30 seconds. That is acceptable for the Postmark account token (it only feeds the
DKIM and Return-Path status). It must be reconsidered for each later setting: a revoked sign-in key
or Cloudflare API token that keeps working for 30 seconds may not be acceptable, and such a setting
may need a shorter lifetime or no memo.

## Settings UI pattern

`src/lib/components/AppSecretField.svelte`, one small shared component:

- A source line: "Set in the app, ends in 1a2b, by @login on 2026-12-03", "Set as a Worker secret in
  Cloudflare", or "Not set".
- A password input with **Save**, and **Remove** while a value is saved in the app.
- When the Worker secret is set, the input is disabled with one sentence: the Cloudflare value is in
  use; to manage it here, delete the secret in Cloudflare.
- When `MAIL_TOKEN_KEY` is missing, the input is disabled and says why.

Props: `info` (from `appSecretInfo`), `label`, `envName`, `hint`, `setAction` / `removeAction` (form
action paths), and the action result (`error`, `saved`, `removed`). The input is named `value`.

## Settings in scope (#767)

| Setting | Worker secret / var | Status |
| --- | --- | --- |
| Postmark account token | `POSTMARK_ACCOUNT_TOKEN` | **Done (#785).** Settings → Sending → Account token. |
| GitHub sign-in keys | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | Planned. |
| Google sign-in keys (Gmail sync) | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Planned. |
| Cloudflare API token and account id | `CF_API_TOKEN`, `CF_ACCOUNT_ID` | Planned. |
| Reply capture | `INBOUND_KEY`, `POSTMARK_INBOUND_ADDRESS` | Planned. |
| Default ingest list | `DEFAULT_LIST_NAME` | Planned. |
| Break-glass server password | `APP_PASSWORD` | Stays in Cloudflare on purpose: it must work when the app's own settings can't be reached. |
| Newsletter archive routes | `ARCHIVE_ROUTE_HOSTS` + `routes` | Stays in Cloudflare on purpose: it needs a Cloudflare route. |

## Postmark account token (#785)

- Readers: `resolveMailCredentials` (`mail/config.ts`, `postmark.accountToken`, used by the Postmark
  adapter's `domainStatus`) and `runDomainAuthCheck` (`domain-auth.ts`) both call
  `resolveAppSecret(db, env, 'postmark_account')`.
- Provider `app:postmark_account`. Validation: trimmed, printable ASCII without spaces, 20 to 200
  characters.
- Settings → Sending: the **Account token** field, actions `?/setAccountToken` and
  `?/removeAccountToken` (admin only, in the load and in every action). Saving is refused while the
  `POSTMARK_ACCOUNT_TOKEN` Worker secret is set. The page shows the source and, for a value saved in
  the app, its last 4 characters.
- Settings → Setup: the `postmark_account` row is ready when either source is set and says which; its
  fix points to Settings → Sending first. It is no longer a Cloudflare-only row.
- The Domains API refuses the server token, so there is no fallback to `POSTMARK_TOKEN` (#605): with
  no account token, no Domains request is made and the DKIM row says what to set.
