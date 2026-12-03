# Workspace modes (#774)

Three per-user workspace modes arrange every signed-in screen for the way a person works:
**Email** (`email`), **CRM** (`crm`) and **Sales** (`sales`). Issue #774 (1/4) builds the
foundation: storage, the switch, the navigation order and this spec. Later issues fill in the
"Screens" section below.

## What a mode is

A mode is a lens. It changes **order and emphasis** on signed-in screens. It never hides a
feature, never changes data, permissions, sending or automation behaviour, and never changes
what an API, MCP or the assistant returns.

- Each person picks their own mode. It is stored on the user (`users.workspace_mode`, migration
  `0141`) and follows them across devices.
- The default for everyone, including users who existed before #774, is `email`.
- **Email mode equals today.** In `email` mode every screen renders exactly as it did before
  workspace modes existed. A later issue that adds a per-screen order must keep the Email order
  identical to the current one.

## The switch

A segmented control with three buttons, each a custom icon plus a label: Email (`mode-email`),
CRM (`mode-crm`), Sales (`mode-sales`). Component: `src/lib/components/ModeSwitch.svelte`,
mounted by `src/routes/+layout.svelte`.

- **Top navigation layout:** a slim strip directly below the nav tabs, inside the sticky header;
  the control is right-aligned to the same max width as the nav (1000px).
- **Left sidebar layout (≥ 769px):** a slim sticky strip at the top of the page area, control
  right-aligned. Its height becomes `--header-h` there, so sticky page UI (StickyActions, the
  editor's toolbars) clears it.
- **≤ 768px (either layout):** the strip stays in the header bar, right-aligned, icons only. The
  label stays available to assistive technology and as a tooltip (`title`).
- **Write mode:** hidden, like the rest of the header.
- **Accessibility:** `role="radiogroup"` labelled "Workspace mode"; each button `role="radio"`
  with `aria-checked` and a roving `tabindex`; Left and Right arrow keys move and select (they
  wrap); visible focus ring. The selected button differs by more than colour: filled
  background, heavier label weight and an edge.
- **Behaviour:** a click switches at once (optimistic): `<html data-mode>` and
  `localStorage.mode` are set, the nav re-orders, and the choice is POSTed to
  `/settings?/setWorkspaceMode` in the background without navigating, then `app:user` is
  invalidated so loads that depend on it re-run. If the save fails, the control reverts and shows
  a short inline error.
- **First paint:** `hooks.server.ts` stamps `<html data-mode>` on signed-in pages in the same pass
  as `data-nav`; `src/app.html` falls back to `localStorage.mode` only when the server did not
  stamp it.
- **Settings:** Settings → General → **Workspace mode** card (next to Navigation layout) offers the
  same three choices, one sentence each. The action `?/setWorkspaceMode` is open to every
  signed-in role (401 without a user, 400 for an unknown value).

## Per mode

| | Email | CRM | Sales |
|---|---|---|---|
| Nav order | Dashboard, Campaigns, Contacts, Companies, Pipeline, Automations, Conversations, Deliverability, Reports, Creative | Dashboard, Contacts, Companies, Conversations, Pipeline, Campaigns, Automations, Reports, Deliverability, Creative | Dashboard, Pipeline, Contacts, Companies, Conversations, Campaigns, Automations, Reports, Deliverability, Creative |
| Home | `/` Dashboard, arranged for email | `/` Dashboard, arranged for contacts | `/` Dashboard, arranged for deals |
| Main action | Start a campaign | Add contacts | Add to pipeline |

- Companies stays indented under Contacts in every order (it always directly follows Contacts).
- Creative is a separate group and is always last; it is not part of `navOrder`.
- `/` stays home in every mode. There are no redirects.
- The same items, labels, hrefs and `data-tour` attributes render in every mode, in the top
  tabs, the sidebar and the phone drawer.

## One source of truth

Universal module `src/lib/workspace-mode.ts`:

- `WORKSPACE_MODES`, `DEFAULT_WORKSPACE_MODE = 'email'`, `isWorkspaceMode`,
  `parseWorkspaceMode(raw)` (anything unknown becomes the default), `MODE_STORAGE_KEY = 'mode'`,
  `withWorkspaceModeAttr(html, mode)`.
- `PRIMARY_NAV_HREFS`: the primary nav in its pre-#774 order (= Email).
- `MODE_CONFIG[mode]`: `label`, `icon`, `summary`, `navOrder` (list of hrefs), `mainAction`
  (`{ label, href }`), and the per-screen orders that later issues add.
- `orderByKeys(items, keyOf, order)` and `navForMode(items, mode)`: order items by a mode's key
  list; an item whose key isn't listed keeps its relative place after the listed ones, so nothing
  is ever dropped.

Pages never branch on the mode with scattered `if`s for ordering; they read ordered key lists
from `MODE_CONFIG`.

Server: `SessionUser.workspaceMode` (from `findActiveUserById`), `setWorkspaceMode(db, userId,
mode)` in `src/lib/server/users.ts`. `workspace_mode` is one of the optional user columns: a
Worker running before migration `0141` retries without that column (only) and reads `email`.
The synthetic API user (`src/lib/server/mcp/tools.ts`) is `email`.

## Screens

Placeholders, filled in by later issues. Until then every screen is the same in every mode.

### Dashboard

To be specified.

### Contacts

To be specified.

### Contact page

To be specified.

### Companies

To be specified.

### Pipeline

To be specified.

### Conversations

To be specified.

### Tour

The welcome tour's nav steps (Dashboard, Contacts, Campaigns, Pipeline, Automations,
Conversations, Deliverability) visit the nav items in the current mode's nav order
(`tourStepsFor(mode)` in `src/lib/tour-steps.ts`); every other step keeps its place. In Email mode
the tour is exactly the tour from before workspace modes (its order is unchanged, Contacts before
Campaigns), so Email mode equals today.

### Help

Help → **Workspace modes** explains the three modes and the switch. Later issues add what each
screen emphasises.
