# Pipeline

The pipeline is a board of deals. Each contact can have one card, sitting in one stage. Open
stages are the board's columns; won and lost stages sit at the end. Every add, move and removal
is written to the card's history.

This page describes the deal fields a card carries and the per-stage settings (#788) and the
read-only insights built from the board's history (#789), the forecast and next-step widgets
(#790), and the pipeline reports and daily pipeline value history (#834). A later part adds more
than one deal per contact (#791). Each section below stands on its own.

## Deal fields

### On a card

| Field | Stored as | Rules |
| --- | --- | --- |
| Value | `pipeline_cards.value`, whole currency units | Empty = not set. |
| Expected close | `pipeline_cards.expected_close_on`, `YYYY-MM-DD` | A real calendar date (`2026-02-30` is refused). Empty = not set. |
| Next step | `pipeline_cards.next_step`, text | At most 200 characters. Empty = none. |
| Next step due | `pipeline_cards.next_step_due_on`, `YYYY-MM-DD` | A real calendar date, and only together with a next step. Clearing the next step (empty or `null`) clears its due date too, whatever due date was sent with it. A due date on a card that ends up with no next step (none stored and none sent) is refused. |
| Lost reason | `pipeline_cards.lost_reason`, text | At most 200 characters. Kept only while the card is in a lost stage (see below). |

Expected close and next step due are **calendar dates in Settings → Timezone** (the app's
display timezone), not UTC instants: "due 2026-03-10" means that day where the team works. They
are stored as plain dates and never converted.

Edits use key-present semantics everywhere (board, contact page, Data API, assistant): a field
that is left out is not touched, an empty value or `null` clears it. Callers that never send the
new fields behave exactly as before. Every path goes through `updateCard` / `addToPipeline` in
`src/lib/server/pipeline.ts`, which check every rule before writing anything: a refused edit that
came with a stage change never leaves the card moved. The assistant runs the same checks when it
plans a change, so a call that would fail is refused before it is shown for approval.

### Lost reason

Moving a card into a lost stage asks for a reason: on the board (the ⋯ menu's **Mark lost**, the
Move to… menu, the list view's stage picker or a drag into a lost column) and on the contact page
(**Mark lost** or **Move** to a lost stage). The picker offers Price, Timing, Chose a competitor,
No response, Not a fit and Other, plus optional free text. Both are optional: a drag can be
confirmed without a reason.

- The reason is stored in `lost_reason` as `Preset: free text` (or either part alone) and is
  appended to that move's history note as `Lost reason: …` on its own line, after the move's own
  note (kept exactly as given). A move with no reason writes the note as before.
- A card that leaves a lost stage by any path loses its `lost_reason`: a move to a stage that is
  not lost, a stage deletion that moves its cards into a stage that is not lost, or an admin
  turning the stage itself from lost into open or won.
- A whitespace-only reason counts as no reason.
- An automation step or an API / assistant move into a lost stage stores no reason unless one is
  given (`lost_reason` in the API body or tool input).
- Setting a lost reason on a card that is not in a lost stage is refused.

### On a stage

| Setting | Stored as | Rules |
| --- | --- | --- |
| Probability | `pipeline_stages.probability`, 0 to 100 | Only open stages use it. A won stage counts as 100 and a lost stage as 0, whatever is stored. Empty = no probability. |
| Stale after | `pipeline_stages.stale_days`, 1 to 365 days | Empty = the default of 30 days, so nothing changes until an admin sets it. |

Admins set both under **Pipeline → Stages** (the gear on the board), for open stages only.
Members can edit cards but not stages.

Migration `0142` backfills a probability only for open stages named exactly Lead, Qualified,
Proposal or Negotiation (any letter case): 10, 25, 50 and 75 %. Nothing else is backfilled.

### Weighted value

The weighted value of an open card is its value × its stage's probability ÷ 100, rounded to whole
units (halves round up). A won card weighs its full value and a lost card 0. A card with no value,
or in an open stage with no probability, has no weighted value.

A weighted total is the sum of the rounded card values. Cards with no weighted value add 0, and
every total that left such cards out says how many (`weighted_excluded`), so "$12,000 weighted"
never hides that three deals were not counted. `loadPipelineSummary` returns `weighted_value` and
`weighted_excluded` over open cards of active contacts; board and API cards carry `weighted`.

### Stalled

An open card is **stalled** when its `entered_stage_at` is more than its stage's limit before now:
`COALESCE(stage.stale_days, 30)` days. Exactly the limit is not stalled. One SQL helper,
`stalledCardSql` in `src/lib/server/pipeline-dashboard.ts`, makes this test; the Sales Dashboard's
Stalled deals tile, the Pipeline summary strip, the suggestions rule and the account brief's stale
deal count all use it.

**Deals needing attention** (Sales Dashboard) ranks open deals by days in stage divided by that
stage's limit, highest first (then the longest in stage), so a deal 20 days into a 14-day stage
comes before one 40 days into a 90-day stage.

The suggestions rule `stalled_deal` uses the stage's limit when it is set, else the rule's own
days setting (see [Suggestions](suggestions.md)).

Only active contacts (`contacts.archived_at IS NULL`) count in every total and list.

## Data API and assistant

- `GET /api/v1/pipeline/stages` returns `probability` and `stale_days` per stage.
- `GET /api/v1/pipeline/cards` and `GET /api/v1/contacts/:id/pipeline` return
  `expected_close_on`, `next_step`, `next_step_due_on`, `lost_reason` and `weighted` per card.
- `POST /api/v1/contacts/:id/pipeline` accepts `expected_close_on`, `next_step`,
  `next_step_due_on` and `lost_reason` with the same validation (400 with the reason). A
  `lost_reason` sent with a move into a lost stage is stored with that move.
- The assistant's `get_pipeline_board` / `get_pipeline_card` return the same fields, and
  `add_pipeline_card`, `move_pipeline_card` (`lost_reason`) and `update_pipeline_card` accept them.
- The MCP server has no pipeline tools, so nothing changed there.

## Insights

#789, part 2 of the Sales pipeline. Read-only, from data the app already keeps: every add, move
and removal of a card is a row in `pipeline_history` (`from_stage_id` NULL = added to the board,
`to_stage_id` NULL = removed). Module: `src/lib/server/pipeline-insights.ts` (no SvelteKit
imports). Every function takes `now`, so a page uses one clock. Only active contacts count
(`contacts.archived_at IS NULL`), except what is history (#888: Win rate, Stage conversion and
Recently won and lost count whatever the contact's state today); a deleted contact's history joins no
contact and drops out too. Windows run from `now` minus the days (inclusive) up to `now`.

- **Win rate** — `winRate(db, now, days = 90)`. Deals closed in the window, by
  `pipeline_stages.kind`, **each deal counted once by its final outcome**. History is kept per
  contact, so each "added to the pipeline" row starts a new deal for that contact. A move into a
  won or lost stage counts only if no later move in the same deal (up to `now`, before the
  contact is added again) takes it to an open stage or to the other closing kind; a move between
  two stages of the same kind (one won stage to another) is not a new close, and neither it nor a
  removal from the board undoes one. So a deal won, reopened and won again is one win; won and
  then moved to Lost is one loss; lost and then moved back to an open stage is not counted. A
  contact won, removed and added again keeps that win: the new deal counts only once it closes
  (won, removed, re-added and then lost is one win and one loss). A stage deletion's system row
  (from = to) is never a move. Rate = won ÷ (won + lost), a whole percentage; null when nothing closed. Average days to
  close = over the counted wins (the latest per deal), from the latest "added to the pipeline"
  row (`from_stage_id IS NULL`) before the win to the win, one decimal; a card removed and added
  again counts from its latest add. A card added straight into a won stage (the add is the win)
  is left out of the average, not counted as 0 days. Null without such a win.
- **Stage conversion** — `stageConversion(db, now, days = 90)`. For each open stage in board
  order: how many contacts' cards entered it in the window, and how many of those later moved to a
  stage further along: an open stage with a higher position, or a won stage. A card that skipped a
  stage (Lead straight to Proposal) still counts as moved on from Lead; a move to a lost stage does
  not. "Later moved" means a real move in the same deal: not an add, and with no add row for the
  contact in between, so a card that entered Lead, was removed and was added again straight into
  Proposal has not moved on from Lead. A stage deletion's system row (from = to) is neither an
  entry nor a move on, so the cards
  a deleted stage hands to another stage do not count as entering it. Shown as a percentage per
  stage (null when nothing entered). Archiving a contact later changes neither number.
- **Hot, not on the board** — `hotNotOnBoard(db, now, limit = 5)`. The Contacts Overview's "Hot,
  no pipeline card" tile, not a second definition: `HOT_NO_PIPELINE_EXTRA` (`tier=hot`,
  `pipeline=none`) over the default `/contacts` filter (active contacts, subscribed or pending).
  The count, the top contacts by engagement score with their tier, the `/contacts` link of that
  filter and the first open stage (for **Add to pipeline**, which posts the Pipeline page's own
  `?/add` with `only_new=1`: if the contact is already on the board by then, say from a stale tab,
  nothing changes and the card says "Already on the board").
- **Replies on open deals** — `repliesOnOpenDeals(db, now, limit = 5)`. Contacts with a card in an
  open stage whose conversation awaits our reply: the Conversations "Awaiting my reply" rule
  (`listedThreads` + `matchesFilter(t, 'awaiting')`, archived threads left out). Per contact, the
  thread waiting longest. Ranked by card value (none = 0), then the longest wait. The Sales
  Dashboard loads the threads once and passes them to this and to its awaiting-reply tile.
- **New deals** — `newDeals(db, now)`. Cards added to the board (an add row in `pipeline_history`)
  in the last 7 days and in the 7 days before, one per contact per period: count and value. The
  value is the card's current value, so a card removed since adds to the count but not the value.
  The Dashboard says the direction in words ("Up 2 from 3 the 7 days before").
- **Recently won and lost** — `recentlyClosed(db, now, limit = 5)`. The last 5 deals won and the
  last 5 lost up to `now` (no window), by the Win rate rule: each deal once, under its final
  outcome only (a deal won then lost is listed under Lost, a deal lost then reopened under
  neither), dated by that close, newest first, with the contact, the stage, the value and the
  date. A repeat customer (removed and added again) can appear once per closed deal. The value is
  the card's value only for the contact's current deal (its add row is the contact's latest and
  the card still exists); a past deal's value was never recorded, so its row says "value not
  recorded". One query: the final closes ranked per kind, split in JS.

**Past numbers follow today's stages.** History rows keep stage ids, not snapshots, so Win rate,
Stage conversion and Recently won and lost read each stage's current kind and position. Changing a
stage's kind (open to won, say), deleting a stage into another (its history rows are rewritten to
the destination) or reordering stages changes these numbers for the past too. Deleting a won stage
into an open one removes its past wins from Win rate, and into a lost stage turns them into
losses; a won or lost stage deleted with no cards leaves its history pointing at no stage, so
those deals drop out. The stage delete confirmation says so for a won or lost stage
(`stageDeleteConfirm` in `$lib/pipeline`); the behaviour is unchanged.

`loadPipelineInsights(db, now)` reads all six in one `Promise.all`; the Dashboard calls it in Sales
mode only (see [`workspace-modes.md`](workspace-modes.md) → Dashboard). Email and CRM mode read
nothing for them.

### On the Pipeline page (every mode)

- Each card (board and list) shows the contact's engagement tier (`TierBadge`; no rollup row =
  New) and a last-contact line from the newest of: an email we sent them (an accepted `recipients`
  row on a campaign Conversations would show, `visibleCampaignSql`, so account mail such as
  invites and password resets is left out), a reply they sent, or a Gmail message either way. A
  send is dated by that recipient's own send time where the app keeps one (the best-time
  `send_after`, set when the send goes out; else the recipient's first delivery event), else the
  campaign's sent time. "Replied 2d ago" when they wrote last, "Emailed 5d ago" when we did
  ("today" under a day), "No contact in 21d" once the newest is more than 14 days old
  (`NO_CONTACT_DAYS`), "No contact yet" with none. The days count from the server's clock at
  load (returned as `now`), so the server render and the browser match. One query for all the cards on the page
  (`lastContacts` in `src/lib/server/pipeline.ts`), never one per card.
- Quick filter chips: **All**, **Mine** (cards owned by the signed-in user) and **Over a value**
  (cards whose value is above the amount typed; a card without a value never matches). URL
  `?quick=mine` / `?quick=over&over=<amount>`; they combine with the owner and search filters.
  The server parses them once and returns the chip actually applied: Mine with nobody signed in,
  or an amount that is not a whole number (`abc`, `1000.5`), filters nothing and leaves All on;
  for the amount the load also returns `filter.overInvalid` and the page shows "Whole amounts
  only" next to the box.
  The amount box follows the URL, so All clears it.
  #790 adds **Stalled**, **Closing this month** and **No next step** (see below).

## Forecast and next steps

#790, part 3 of the Sales pipeline. Read-only widgets over the deal fields (#788). Loaders in
`src/lib/server/pipeline-dashboard.ts`, next to `loadPipelineSummary`; they reuse
`weightedValueSql` and `stalledCardSql`, never a second copy. Only open deals of active contacts
(`contacts.archived_at IS NULL`) count.

### Dates

Expected close and next step due are calendar dates in Settings → Timezone, so every comparison
uses that zone's today, not UTC: `loadDealDates(db, now)` (one settings read) returns `today`, the
current month's first and last day, next month's first and last day, and the end of this week.
Weeks run Monday to Sunday (a Sunday ends its own week). The pure date maths is `dealDatesFor` in
`$lib/pipeline`.

### Closing this month

`closingThisMonth(db, dates)`: open deals whose expected close is on or before the last day of the
current month. A close date already past (an earlier day this month, or an earlier month) still
counts: the deal is open, so it is still expected. Count, value, weighted value (with the number
of deals left out of it), how many are past their date, and up to 5 deals by close date (earliest
first, so the past dates come first and say "was due"), each with its stage, value and date. The
same set is the Pipeline page's **Closing this month** chip (`closingThisMonthSql`).

### Next steps due

`nextStepsDue(db, dates, { mine })`: open deals with a next step due on or before the end of this
week, grouped **Overdue** (before today), **Today** and **This week** (after today, up to Sunday),
earliest first, up to 5 rows per group with each group's full count. Each row: the contact (linked
to its pipeline card), the step, the due date and the owner. **Show mine only** on the Dashboard
card (`?steps=mine`, any signed-in user) keeps the cards they own.

### Forecast

`pipelineForecast(db, dates)` puts every open deal in exactly one bucket by its expected close:
**This month** (on or before the end of this month, the Closing this month set), **Next month**,
**Later** and **No date**, each with count, value and weighted value. The buckets add up to
`loadPipelineSummary`'s open deals, open value and weighted value.

### Sales Dashboard

In Sales mode only (see [`workspace-modes.md`](workspace-modes.md) → Dashboard): a **Weighted
pipeline** tile beside Open value (`loadPipelineSummary`'s `weighted_value`; when some open deals
have no weighted value it says how many), and the cards **Closing this month** and **Next steps
due** after Recently won and lost. **Recently won and lost** shows a lost deal's reason when there
is one: the card's `lost_reason` for the contact's current deal, else the `Lost reason: …` line of
that close's history note (`noteLostReason`).

### On the Pipeline page (every mode)

- Each open column header shows its card count, value and weighted value (the cards' `weighted`
  summed; "(N not counted)" when some cards have none). Won and lost columns show count and value.
  The board still shows archived contacts' cards (it always has: archiving hides a contact from
  day-to-day lists, not from the board), but the weighted value and "(N not counted)" leave them
  out (`columnWeighted` in `$lib/pipeline`; the loader returns them per open stage as `weighted` /
  `weighted_excluded`), so the open columns add up to the forecast strip and the Dashboard's
  Weighted pipeline tile. The count and value beside them are the same as before #790 and still
  include every card shown.
- Each open card shows its age in the stage against the stage's limit (`stale_days`, else 30):
  "12d" in the normal style, "23d, near limit" from 75 % of the limit, "40d, past limit" after
  the limit (the stalled test: exactly the limit is not past). The words carry the state; the
  heavier text and colour only add to it (`ageMarker` in `$lib/pipeline`). The list view's In
  stage column shows the same.
- The next step line shows its due date; on an open card a date before today reads "overdue, was
  due …", today "due today". A won or lost card just shows the date, never overdue (as in Next
  steps due and the suggestion rule). An open card without a next step says "No next step" in
  muted text.
- Quick filter chips **Stalled** (`stalledCardSql` at the load's clock), **Closing this month**
  and **No next step** (open cards of active contacts only, the same sets the Dashboard and the
  strip count), next to All, Mine and Over a value. One chip at a time
  (`?quick=stalled|closing|nonext`); each combines with the owner and search filters.
- Sales mode: the summary strip's Open value becomes the forecast: **This month**, **Next month**,
  **Later** and **No date**, each with its value, weighted value and deal count, beside Open deals,
  Won this month and Stalled deals.

### Suggestion

The rule `next_step_overdue` (see [Suggestions](suggestions.md)) suggests doing an open deal's
next step once its due date is before today by at least the rule's days (default 0: any date
before today; a step due today never fires), today in Settings → Timezone.

## Reports and history (#834)

The Win rate, Stage conversion, Forecast, Next steps due and Recently won and lost data is also in
**Reports** (Pipeline folder), with a time range, CSV, the API and, where the numbers belong to a
period, comparison with the previous period. Full list and rules: [`reports.md`](reports.md) →
Pipeline and money reports.

- The reports call the same functions as the Dashboard. `winRateBetween(db, from, to)` and
  `stageConversionBetween(db, from, to)` take a window; `winRate(db, now, days)` and
  `stageConversion(db, now, days)` are those with the last `days` days up to now, so the Dashboard
  is unchanged (the Dashboard's call skips the lost and still-there subqueries: `outcomes: false`,
  one query as before). A close or a move counts as it stood at the end of the window: a deal won
  in March and lost in May is a win for a March window and a loss for a May window.
- Stage conversion also reports, per stage, how many entrants were **lost** without moving forward
  first (a later move in the same deal into a lost stage, counted up to the end of the window) and
  how many are **still there today**. Each entrant is in at most one of moved forward, lost and
  still there; the rest moved back or left the board. "Still there" is today's card, not the end
  of the window: a card that entered in March and moved forward in May is in none of the three
  for a March window (moved forward and lost stop at the end of March, and it isn't there today).
  A contact archived since counts in entered, moved forward and lost, never in still there (#888).
- `closedDealsBetween(db, from, to)` lists the deals whose final outcome falls in the window, with
  the same lost reason and value rules as Recently won and lost (value only for the contact's
  current deal).
- `nextStepsDue(db, dates, { until })` takes the last due date to include; the Dashboard keeps the
  end of this week, the report uses today plus 7 days.

**Known limit.** One deal per contact, and a card's value is only kept as it is today. Past deals'
values were never recorded, so a report never shows them; pipeline value history starts on the
first day the daily snapshot runs.

**Daily pipeline value** (`pipeline_value_daily`, migration `0153`): one row per UTC day and open
stage with open deals, total value and weighted value (`weightedValueSql`), active contacts only,
so a day's rows add up to that day's Open deals, Open value and Weighted pipeline. Written by the
daily report-history snapshot, once per UTC day (a second run that day changes nothing), kept 3
years. The stage's name is stored with the row, so a deleted stage keeps its history. The
Pipeline value over time report reads each week or month from its newest snapshot day only (every
stage and the total from that one day, `pivotHistory(…, { sameDay: true })`), and a day, week or
month with no snapshot is a blank row and a break in the line, never 0, up to the current period:
when the snapshots stopped, the periods since are blank too, so a stale line doesn't look current.

## Archived contacts in closed-deal figures (#888)

Archiving a contact does not change history. Every closed-deal figure reads closes from
`pipeline_history` whether or not the contact is archived today: Win rate, Stage conversion (all
but Still there today), Recently won and lost,
`closedDealsBetween` (Lost reasons, Deals by owner, Wins by email, revenue attribution, Return on
spend), Sales cycle and Won this month. A deleted contact still drops out (its history joins no contact). Open-deal figures keep the
archived limit: Open deals, Open value, Weighted value, Stalled, Forecast, Closing this month, Next
steps due, Pipeline by stage and Stage aging. **Won this month** now uses `closedDealsBetween` over
the current month in Settings → Timezone, so a deal won and then moved back to an open stage is no
longer counted, and a deal won into one won stage and moved to another still counts once.

## Sales cycle, velocity and stuck deals (#881)

Four more reports in the Pipeline folder: **Sales cycle**, **Pipeline velocity**, **Expected value
by month** and **Stuck deals**. Rules and a worked example: [`reports.md`](reports.md) → Sales
cycle, velocity, expected value by month and stuck deals.

- A deal starts at the "added to the pipeline" row in `pipeline_history`; a contact re-added after
  a close starts a new deal. In the sales cycle, a card moved back from a won or lost stage to an
  open one starts again at that move; Win rate's average days to close keeps counting from the
  add, so the two can differ. A card that was on the board before stage history was kept has no
  entry: its wins are left out of the sales cycle and counted as left out. Its creation date is
  never used instead.
- Wins are Win rate's wins (`finalClosesSql`, the rule behind `closedDealsBetween`), so the
  counts agree, archived contacts' wins included (#888).
- **Usual days in a stage** = the number of days within which about three in four past deals moved
  forward from that stage, over the last 12 months, each deal once per stage (its last such stay)
  and never under 1 day; with fewer than 5 such deals, the stage's Stale
  after setting (else 30 days). Stuck deals lists open deals past it, and the Business review
  counts them. This is a separate test from **Stalled** (the stage's Stale after setting alone),
  which the board's Stalled chip and the Dashboard keep using unchanged.
- Expected value by month splits Pipeline forecast's buckets by month; its rows add up to the
  forecast's. Pipeline forecast itself is unchanged.
