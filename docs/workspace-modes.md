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
  (`{ label, href }`), and the per-screen defaults: `pipelineSummary`, `companiesSort`,
  `companiesTiles`, `conversationsFilter`, `searchGroups`, `tourWelcome` (#777).
- `modeOfUser(user)`: a session user's mode (no user / missing column → Email). Page loads that
  read it call `event.depends('app:user')`, so switching modes re-runs them.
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

Filled in issue by issue. A screen still marked "To be specified" is the same in every mode.

### Dashboard

Issue #775. `MODE_CONFIG[mode].dashboard` = `{ actions, tiles, layout }`; `src/routes/+page.svelte`
renders all three from those lists, with one Svelte snippet per tile and per card (no markup per
mode). The alert banners at the top come first, unchanged, in every mode. Nothing is removed in any
mode.

**Header buttons** (`DASHBOARD_ACTIONS`): the mode's main action first, the only primary-styled
button; the rest keep their order.

| Email | CRM | Sales |
|---|---|---|
| Start a campaign, Add contacts, New automation | Add contacts, Start a campaign, New automation, Add to pipeline | Add to pipeline, Start a campaign, Add contacts, New automation |

**Overview tiles** (`DASHBOARD_TILES`):

- Email: Subscribers, Sent 7d, Opens 7d, Awaiting reply, Automations active, Pipeline, Going quiet
  (when present) — as before.
- CRM: Subscribers, Awaiting reply, Going quiet (when present), Pipeline, Automations active, Sent 7d,
  Opens 7d.
- Sales: Open deals, Open value, Weighted pipeline (#790), Won this month, Stalled deals, Awaiting reply, Going quiet (when
  present), Subscribers, Sent 7d, Opens 7d, Automations active. The first three split the Pipeline
  tile; they and **Stalled deals** come from `loadPipelineSummary` (see "One pipeline summary"
  below), the same numbers as the Pipeline page's strip. Stalled deals = cards in an open stage
  whose contact is not archived and whose `entered_stage_at` is older than the stage's limit
  (#788: its Stale after days, else `STALLED_DAYS` 30; `stalledCardSql`); it links to `/pipeline`.
  **Weighted pipeline** (#790) is `loadPipelineSummary`'s `weighted_value`; when some open deals
  have no weighted value (no value, or a stage with no probability) it says how many.

**Sections** (`layout`, a list of blocks: `row` = cards in auto-fit columns, `grid` = full-width
cards, then the main column beside a side column, one column at 900px and below):

- Email: row (Engagement tiers, When people engage, Going cold this month); grid (Last campaign;
  Activity | Accounts to look at, Deliverability this week, Recent campaigns, Upcoming, Recent
  unsubscribes) — as before.
- CRM: grid (Activity | Accounts to look at, Recent unsubscribes); row (Going cold this month,
  Engagement tiers, When people engage); row (Last campaign, Deliverability this week, Recent
  campaigns, Upcoming).
- Sales: row (**Pipeline by stage**, **Deals needing attention**, **Win rate**, **Stage conversion**,
  **Hot, not on the board**, **Replies on open deals**, **New deals this week**, **Recently won and
  lost**, **Closing this month**, **Next steps due**, Accounts to look at); grid
  (Activity | Going cold this month); row (Last campaign, Recent campaigns, Upcoming, Deliverability
  this week, Engagement tiers, When people engage, Recent unsubscribes).

Sales-only cards (`src/lib/server/pipeline-dashboard.ts`, read-only, loaded only in Sales mode by
`salesDashboardFor`):

- **Pipeline by stage**: each open stage in board order with its colour dot (StagePill), card count,
  total value and a bar; links to `/pipeline`. #782: the bar is proportional to the stage's open
  value, or to its card count when every stage's value is 0 (`stageBars` in `$lib/pipeline`); a
  line in the card says which ("Bars show open value per stage." / "Bars show the number of deals
  per stage (no deal has a value yet).").
- **Deals needing attention**: up to 5 open cards longest in their stage: contact name (to the
  contact's Pipeline card), stage pill, value, days in stage.

#789: six insight cards follow Deals needing attention (`src/lib/server/pipeline-insights.ts`,
`loadPipelineInsights`, read in Sales mode only, in the same `Promise.all` as `salesDashboardFor`;
definitions in [`pipeline.md`](pipeline.md) → Insights):

- **Win rate**: the rate, won, lost and the average days to close, "last 90 days"; each deal
  counted once by its final outcome (see pipeline.md).
- **Stage conversion**: a row per open stage with "N% moved on · X of Y" and a bar of that share.
- **Hot, not on the board**: the Contacts Overview's "Hot, no pipeline card" count (link "All N")
  and the top 5 with their tier badge, each with **Add to pipeline** (posts the Pipeline page's
  `?/add` with the first open stage and `only_new=1`: a contact already on the board is left as it
  is and the card says "Already on the board").
- **Replies on open deals**: open deals whose conversation awaits our reply, ranked by value then
  wait; each links to the conversation.
- **New deals this week**: count and value added in the last 7 days, and the direction against the
  7 days before in words ("Up 2 from 3 the 7 days before", "Same as the 7 days before").
- **Recently won and lost**: the last 5 deals won and the last 5 lost, each deal once under its
  final outcome, with value and date; #790: a lost deal also shows its lost reason when there is one.

#790: two more cards follow Recently won and lost (`closingThisMonth` and `nextStepsDue` in
`src/lib/server/pipeline-dashboard.ts`, read by `salesDashboardFor`, Sales mode only; dates in
Settings → Timezone; definitions in [`pipeline.md`](pipeline.md) → Forecast and next steps):

- **Closing this month**: open deals expected to close by the end of this month: count, value and
  weighted value, and up to 5 by close date, each with stage, value and date. A close date already
  past is listed first and says "was due". Links to the Pipeline page's Closing this month chip.
- **Next steps due**: open deals with a next step due by the end of this week (Monday to Sunday),
  grouped Overdue, Today and This week; each row has the contact (linked to its pipeline card),
  the step, the due date and the owner. **Show mine only** (`?steps=mine`) keeps the signed-in
  user's cards.

In Sales mode the load threads the conversations once (`listedThreads`) and passes them to both
the awaiting-reply tile (`loadTiles`) and Replies on open deals.

Both, and the Sales tiles, leave out cards whose contact is archived (`contacts.archived_at`);
the two cards and the open / stalled numbers count open stages only. #782: the single Pipeline
tile of Email and CRM mode (`loadPipelineTile`) now reads `loadPipelineSummary` too, so it also
leaves archived contacts' cards out and takes the month from the page's clock. In Email mode that
tile's numbers can be lower than before #782 when archived contacts hold cards; nothing else on
the Email Dashboard changed.

**One pipeline summary** (#777): `loadPipelineSummary(db, now)` in
`src/lib/server/pipeline-dashboard.ts` is the only place Open deals, Open value, Won this month
and Stalled deals are computed. Active contacts only; open = stages of kind `open`; Won this month
= cards sitting in a `won` stage whose `entered_stage_at` is on or after the first of the current
UTC month (the `loadPipelineTile` rule, with the month taken from `now`); Stalled = open-stage
cards whose `entered_stage_at` is more than the stage's limit before `now` (UTC; #788: `stale_days`,
else 30 days, `stalledCardSql`). #788 also adds `weighted_value` / `weighted_excluded` (see
[pipeline.md](pipeline.md)); no tile shows them yet. The Sales Dashboard tiles
(`salesDashboardFor` → `summary`), the Email / CRM Pipeline tile (`loadPipelineTile`, #782) and
the Pipeline page's strip all call it, so they always agree.

**Pipeline page header** (#782): the line next to the title counts every card on the board (open,
won and lost, with the owner / search filter applied) and their value. In Sales mode, where the
strip below counts open cards of the whole pipeline, it reads "N cards on the board, all stages ·
$X"; in Email and CRM mode its text is unchanged ("N · $X"), with a tooltip saying what it counts.

The page's load calls `depends('app:user')`, so switching the mode re-runs it and the page
re-orders without a reload.

### Contacts

Issue #776. `/contacts` (`src/routes/contacts/+page.svelte`). Key lists in `MODE_CONFIG[mode]`:
`contactColumns`, `contactsTiles`, `contactFilterSections`.

- **Default columns** (when the person hasn't picked their own in that mode; Email is always
  shown, and the table keeps its column order):

  | Email | CRM | Sales |
  |---|---|---|
  | Name, Company, Status, Source, Added | Name, Company, Tier, Status, Added | Name, Company, Stage, Score, Tier |

- **Saved choice per mode:** `contactColumnsStorageKey(mode)` — Email keeps `contacts.columns`;
  CRM `contacts.columns.crm`, Sales `contacts.columns.sales`. Switching mode loads that mode's
  choice (or its defaults) and never writes another mode's key. (`contacts.columns.score`, which
  score the Score column shows, is shared by all modes.) The loader already returns the Stage and
  Score values for the visible rows whatever is shown, so no loader change was needed.
- **Overview tiles** (`ContactsOverview`, ordered client-side with `orderByKeys`; a tile that is
  hidden today stays hidden):
  - Email: as before (Contacts, Subscribed, New in period, Unsubscribed in period, Never opened,
    Going cold, Awaiting our reply, In pipeline, Hot no pipeline card).
  - CRM: Contacts, Subscribed, New in period, Awaiting our reply, Going cold, Never opened,
    Unsubscribed in period, In pipeline, Hot no pipeline card.
  - Sales: Contacts, In pipeline, Hot no pipeline card, Awaiting our reply, Going cold,
    Subscribed, New in period, Never opened, Unsubscribed in period.
  - The Contacts (total) tile stays first in every mode.
- **Filters panel sections** (`ContactFilters` prop `sectionOrder`; each section is a snippet
  rendered in that order, so keyboard order follows; the first section with an active filter in
  that order starts open):
  - Email: People, Engagement, Deliverability, Website, Pipeline and company data (as before).
  - CRM: People, Pipeline and company data, Engagement, Website, Deliverability.
  - Sales: Pipeline and company data, Engagement, People, Website, Deliverability.
  - `/lists/[id]` (dynamic segment members) doesn't pass it and keeps the Email order.

### Contact page

Issue #776. `/contacts/[id]`: every card below the header is a snippet, rendered from
`MODE_CONFIG[mode].contactCards`. No card's markup, data, actions, anchors or ids changed, and
cards that are conditional stay conditional. Keys: `company`, `details` (the Edit details form,
shown only while editing), `groups` (memberships and tags), `fields` (Custom fields), `summary`
(Email summary), `automations`, `pipeline`, `unsubscribed`, `engagement`, `scores`, `ratings`,
`forms`, `site` (Site activity), `activity`, `conversations`.

- Email: as before — Company, (Edit details), memberships and tags, Custom fields, Email summary,
  Automations, Pipeline, Unsubscribed, Engagement, Scores, Ratings, Forms, Site activity,
  Activity, Conversations.
- CRM: (Edit details), Company, memberships and tags, Custom fields, Conversations, Activity,
  Pipeline, Engagement, Scores, Ratings, Forms, Email summary, Automations, Site activity,
  Unsubscribed.
- Sales: (Edit details), Pipeline, Company, Conversations, Scores, Engagement, Activity, Site
  activity, memberships and tags, Custom fields, Forms, Ratings, Email summary, Automations,
  Unsubscribed.
- **Header:** the same buttons in every mode. In Sales, when the contact isn't on the board (and
  a stage exists), **Add to pipeline** appears in the header as the primary-styled button: it
  posts the page's existing `?/pipelineAdd` with the first open stage (else the first stage).
  "Email this person" stays, secondary, after it. Email and CRM headers are unchanged.

### Companies

#777. The companies list (`/companies`):

- **Default sort** when the URL has no `sort`: Email = the filter's own default (as before: Name
  for All); CRM and Sales = `last_touch` (`MODE_CONFIG[mode].companiesSort`, read through
  `companyDefaultSort(filter, mode)` in `$lib/company-overview.ts`). An explicit `?sort=` always
  wins; the page's links leave `sort` out only when it equals that default, so a picked sort stays
  in the URL.
- **Overview tile order** (`companiesTiles`, `companyTileOrder(mode)`): Email = Companies, Active
  30d, Going quiet, Open issues, Outstanding, Invoiced 12m (as before); CRM = Companies, Active 30d,
  Going quiet, then the rest; Sales = Going quiet, Active 30d, Companies, then the rest. Which tiles
  show is unchanged (Timing / GitHub sources, billing access).

The company page is the same in every mode.

### Pipeline

#777. In Sales mode (`MODE_CONFIG.sales.pipelineSummary`) a summary strip sits above the board:
Open deals, Open value, Won this month and Stalled deals (open cards longer in their stage than
its limit, 30 days unless set, #788), the same numbers as the Sales Dashboard tiles. Loader: `loadPipelineSummary`
in `src/lib/server/pipeline-dashboard.ts` (see Dashboard → "One pipeline summary"; contacts that are
archived are left out); it covers the whole pipeline, not the owner / search filter. Other modes:
no strip, nothing extra is read. #790: in that strip Open value is replaced by the forecast
(`pipelineForecast`): This month, Next month, Later and No date, each with value, weighted value and
deal count; they add up to the open total.

#789 (every mode, so no mode difference): each card shows the contact's tier badge and a
last-contact line, and quick filter chips (All, Mine, Over a value) sit under the owner / search
filters. See [`pipeline.md`](pipeline.md).

### Conversations

#777. The tab when the URL has no `filter` (`conversationsFilter`): Email = All (as before); CRM
and Sales = Awaiting my reply. The tab is marked as the current one (`aria-current`) like any
other, and All stays the first tab: list links leave out only the mode's default tab
(`listQuery` with `defaultFilter`), so in CRM / Sales "All" is `?filter=all`. Thread pages read a
missing filter as All (thread links always spell out a non-All tab); their back link uses the
mode's default the same way.

### Search palette

#777. Result group order (`searchGroups`, `searchGroupsFor(mode)` in `$lib/site-search.ts`): Email
and CRM = Contacts, Companies, Campaigns, Automations (Email unchanged); Sales = Contacts,
Companies, Automations, Campaigns. The layout passes the current mode to `SearchPalette`.

### Not changed by any mode

Campaigns, Automations, Deliverability, Reports, Creative and the company page.

### Tour

The welcome tour's nav steps (Dashboard, Contacts, Campaigns, Pipeline, Automations,
Conversations, Deliverability) visit the nav items in the current mode's nav order
(`tourStepsFor(mode)` in `src/lib/tour-steps.ts`); every other step keeps its place. In Email mode
the tour is exactly the tour from before workspace modes (its order is unchanged, Contacts before
Campaigns), so Email mode equals today.

#777: the welcome step adds one sentence per mode (`MODE_CONFIG[mode].tourWelcome`, via
`tourWelcomeSentence(mode)`, appended by `Tour.svelte` as text) naming what the mode puts first and
saying the switch is at the upper right. This sentence also shows in Email mode; it is the one
place Email differs from before (the issue asks for a sentence per mode).

### Help

Help → **Workspace modes** explains the three modes and the switch, plus (#775) that the Dashboard
follows the mode (details in Help → Dashboard), (#776) what changes on
Contacts and the contact page, and (#777) what each mode puts first on Pipeline, Companies,
Conversations, search and the tour.
