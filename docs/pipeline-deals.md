# Pipeline: more than one deal per contact (design)

Status: **design only** (#791, part 4 of 4 of the sales pipeline work). Nothing here is built.
The owner reviews this document before any build issue is filed. When a build issue changes a
decision below, it updates this document in the same PR.

## Why

Today a pipeline card *is* the contact: `pipeline_cards.contact_id` is `UNIQUE`
(`migrations/0062_pipeline.sql`), so a contact can be on the board once. That fails three
common cases:

- **A repeat customer.** The first project is in Won. A new enquiry arrives and someone drags
  the card back to Lead: the won deal disappears from "Won this month" and from history-based
  reports, and its value is overwritten.
- **Two projects at once.** A website rebuild in Proposal and a care plan in Negotiation for the
  same person can't both be on the board.
- **A deal has no name.** The board shows the contact's name, so "Acme: rebuild" and "Acme: SEO"
  can't be told apart even across contacts.

## Terms

- **Deal** = one row of `pipeline_cards`. The UI already says "deal" in Sales mode (Open deals,
  Stalled deals, Deals needing attention); this design makes the word true.
- **Open deal** = a deal whose stage has `kind = 'open'`. Won / lost deals are **closed**.
- **Primary deal** of a contact = its open deal with the newest `updated_at`; when it has no open
  deal, its deal with the newest `updated_at`; ties by the higher `id`. Used only where one value
  per contact is unavoidable (a table column, a back-compatible API field). Defined once, as
  `primaryDealSql(contactExpr)` in `src/lib/server/pipeline-query.ts`.
- **The pass's deal** = the deal an automation pass was started for (see Automations).

## Data model

### `pipeline_cards` (kept, not renamed)

Keep the table name. Renaming to `deals` would touch every query listed below, the backups
manifest, the Suggestions `subject_type = 'deal'` rows (they already store `pipeline_cards.id`)
and the export scan for no behaviour gain. The code and UI call a row a deal.

| Column | Change |
| --- | --- |
| `contact_id` | **`UNIQUE` removed.** Still `NOT NULL REFERENCES contacts(id) ON DELETE CASCADE`: a deal always belongs to one contact, and deleting the contact deletes their deals (as today). Plain index `idx_pipeline_cards_contact (contact_id)`. |
| `title` | **New**, `TEXT`, nullable, ≤ 120 characters. NULL = no title: displays fall back to the contact's name (today's look). When a contact has more than one deal, an untitled one is shown as "<name> · deal <n>" where n is its order by `created_at` among that contact's deals. |
| `company_id` | **New**, `INTEGER REFERENCES companies(id) ON DELETE SET NULL`, nullable. Set from `contacts.company_id` when the deal is created; editable later. NULL = follow the contact's company. Company views match `COALESCE(pc.company_id, c.company_id)`. |
| everything else | Unchanged: `stage_id`, `value`, `note`, `owner_user_id`, `position`, `entered_stage_at`, timestamps, and the per-deal columns #788 added (they are per row already, so they move with the row). |

**#788 (deal fields).** Shipped; see [Pipeline](pipeline.md). It added `expected_close_on`,
`next_step`, `next_step_due_on` and `lost_reason` to `pipeline_cards`, and stage probability
and `stale_days` to `pipeline_stages`. Rule for the build: every column #788 added to
`pipeline_cards` is copied by the rebuild migration below, column for column. #788 added no
deal name, so `title` stays.

### `pipeline_history`

Today it is keyed by `contact_id` only, with no FK, so it outlives the card and the contact
(index `idx_pipeline_history_contact`). With several deals a row must say which deal moved.

- **Add `card_id INTEGER`**, nullable, **no FK** (history outlives the deal, same reason as
  today). Index `idx_pipeline_history_card (card_id, id)`.
- **Keep `contact_id`** and keep writing it. Every contact-level reader (contact timeline,
  activity feed, scoring ingest, exit goal, account brief, reports by contact) keeps working
  unchanged, and a deleted deal's history still shows on the contact.
- Every writer sets both: `historyStmt` in `pipeline.ts` gains a `cardId` argument, and
  `deleteStage`'s bulk `INSERT … SELECT` selects `id` too.
- Old rows: see the backfill in the migration plan. A row that can't be tied to a deal keeps
  `card_id = NULL` and reads as "an earlier deal".

### `automation_enrollments`

- **Add `deal_id INTEGER`**, nullable, **no FK** (a deleted deal leaves a dangling id that
  matches nothing, the same pattern as `trigger_stage_id`). Set only when the pass was started
  by the `pipeline_stage_entered` trigger. See Automations.

### What does not change

- `pipeline_stages` (one board, `pipeline_id` 1).
- `suggestions.subject_id` for `subject_type = 'deal'` already holds `pipeline_cards.id`
  (`migrations/0133_suggestions.sql`), and `ux_suggestions_live` is per (subject, rule), so a
  `stalled_deal` suggestion per deal already works.

## Every place that assumes one card per contact

Found by searching `src/` for `pipeline_cards`, `pipeline_history`, the `pipeline.ts` write
functions, `pipelineClause`, `stagesForContacts`, `pipeline_stage`, `pipeline-stage`,
`pipeline_move`, `pipeline_remove` and `pipeline_stage_entered`. "Keyed by contact" means the
code finds the card with `WHERE contact_id = ?` and expects at most one row.

### Data layer

| File | What it assumes today | What it must do with several deals |
| --- | --- | --- |
| `src/lib/server/pipeline.ts` `getCard` | `SELECT … WHERE contact_id = ?` → one card | Replaced by `getDeal(db, cardId)`. A new `dealsFor(db, contactId)` lists a contact's deals (open first, board order). |
| `pipeline.ts` `addToPipeline` | `INSERT … ON CONFLICT(contact_id) DO NOTHING`; "already on the board" turns into a move + edit | `createDeal(db, contactId, stageId, actor, opts)` always inserts a new deal (with `title`, `company_id`). The "already there → move" behaviour moves to the callers that still address a contact (API back-compat, automation step), through the target rules below. The `ON CONFLICT(contact_id)` clause must go **before** the UNIQUE is dropped (it errors without a matching unique index). |
| `pipeline.ts` `moveCard`, `updateCard`, `removeFromPipeline` | Take `contactId`, look the card up by contact | Take `cardId`. History rows carry `card_id` + `contact_id`. `stageEntered` passes the deal id to the trigger. |
| `pipeline.ts` `deleteStage` | History `INSERT … SELECT contact_id FROM pipeline_cards` | Also selects `id` into `card_id`. |
| `pipeline.ts` `historyFor` | Contact's history | Unchanged query; rows gain `card_id` and the deal's title (LEFT JOIN, NULL when the deal is gone). New `historyForDeal(db, cardId)`. |
| `pipeline.ts` `cardFor` | `WHERE pc.contact_id = ?` → one card + history | Becomes `dealsFor` + `historyFor`; returns `{ deals, history }`. |
| `pipeline.ts` `boardData` / `CARD_SELECT` | One card per contact; nothing breaks, but the board can't tell two cards of one contact apart | Select `pc.title`, `pc.company_id`; board search also matches the title. |
| `src/lib/server/pipeline-form.ts` `runPipelineAction` | Every action takes `contact_id` from the form or the route | `add` takes `contact_id` (+ `title`) and creates a deal; `move` / `mark` / `edit` / `remove` take `card_id`. The contact page passes `card_id` per deal. |
| `src/lib/server/pipeline-trigger.ts` `firePipelineStageTriggers` | `(contactId, stageId)` | `(contactId, cardId, stageId)`; passes `{ dealId: cardId }` to `enroll()` so the new pass records its deal. |
| `src/lib/server/pipeline-query.ts` `pipelineClause` | Header comment: "One card per contact, so 'in stage X' is a plain EXISTS" | The SQL stays as it is and now means **has any deal in stage X** / **has no deal in stage X** / **has any deal** / **has no deal**. Comment updated. Add `primaryDealSql`. |
| `pipeline-query.ts` `stagesForContacts` | `contact id → { name, color }` (the last row wins silently) | `contact id → { stages: { name, color }[] }`, open deals first. The `/contacts` Stage column shows the first pill and "+N". |
| `src/lib/server/pipeline-api.ts` `apiCardFor`, `contactPipeline` | `WHERE pc.contact_id = ?` → one card | See Data API. `apiCards` rows gain `deal_id` (= `id`), `title`, `company_id`; `apiHistoryFor` rows gain `deal_id`. |
| `src/lib/server/pipeline-dashboard.ts` | `loadPipelineSummary`, `pipelineStageSummary` count rows of `pipeline_cards` | Already per deal — the numbers become what their labels say. No change, and no second copy of these sums anywhere. |
| `pipeline-dashboard.ts` `dealsNeedingAttention` | Returns `contact_id` per row as the row's identity | Add `card_id`, `title`; key rows on `card_id`; link to `/contacts/<id>#deal-<card_id>`. A contact may appear twice. |
| `src/routes/pipeline/stages/+page.server.ts` | `COUNT(*) … GROUP BY stage_id` | Already per deal. No change. |

### Automations

| File | What it assumes today | What it must do with several deals |
| --- | --- | --- |
| `src/lib/server/automations.ts` `runPipelineStep` (`pipeline_move`) | `SELECT stage_id FROM pipeline_cards WHERE contact_id = ?`; no card → `addToPipeline` | Pick the target deal with `targetDeal(e)` (below). Only-from guard checks **that** deal. No target and no open deal → create a new deal. Several open deals and no pass deal → `skipped: <n> open deals`. Labels name the deal when the contact has more than one: `moved «Acme rebuild» to «Proposal»`. |
| `automations.ts` `runPipelineStep` (`pipeline_remove`) | `removeFromPipeline(contactId)` | Remove the target deal only; several open deals and no pass deal → `skipped: <n> open deals`. Never removes closed deals unless it is the pass's deal. |
| `automations.ts` branch `gate_kind = 'pipeline-stage'` | `SELECT stage_id … WHERE contact_id = ?` → `in` / `any` / `none` | `in` = any deal of the contact in that stage; `any` = has any deal; `none` = has no deal (see Automations, "is in stage"). |
| `src/lib/server/automation-flow.ts` exit goal `stage` | `pipeline_history WHERE contact_id = ? AND to_stage_id = ?` since enrollment | With a pass deal: that deal's history (`card_id = ?`). Without: any deal of the contact (today's query). |
| `src/lib/server/automation-write.ts`, `automation-spec.ts`, `automations-api.ts`, `automation-labels.ts`, `src/lib/automation-action-labels.ts`, `src/lib/automation-trigger.ts` | Vocabulary, validation, titles | No new fields in phase 1. Help and descriptions say "the deal" instead of "the card". `pipelineActionTitle` unchanged. |
| `src/lib/server/automation-simulate.ts` | Shows the move step's title | Simulate states which deal the step would act on (or that it would skip / create). |
| Template "Proposal sent follow-up" (`src/lib/automation-templates/templates/06-proposal-follow-up.json`, was the "Pipeline stage nudge" recipe) | `pipeline-stage` condition `in` / `any` | Works as is with the "any deal" meaning; the recipe's trigger gives its passes a deal, so its move steps act on that deal. |
| `src/lib/server/automations.ts` `enroll()` | One active pass per contact per automation (`ux_enrollments_active`) | Unchanged. A second deal entering the trigger stage while the contact has an active pass is skipped like any other re-trigger; `reentry = 'multiple'` lets a later deal start a new pass once the first ends. Documented as a known limit (open question 5). |

### Filters, segments, conditions

| File | What it assumes today | What it must do with several deals |
| --- | --- | --- |
| `src/lib/server/segment-query.ts` rule `pipeline_stage` | `pipelineClause` EXISTS | No SQL change; meaning is "any deal". RuleBuilder labels: "Has a deal in stage", "Has no deal in stage", "Has any deal", "Has no deal". |
| `src/lib/server/contacts-query.ts` `?pipeline=` | `pipelineClause` | Same as segments. Filter chip text "Deal in Proposal". |
| `src/lib/condition-rules.ts`, `src/lib/components/RuleBuilder.svelte` | Labels "Pipeline stage" | Labels as above. |
| `src/lib/server/contacts-overview.ts` "In pipeline", "Hot with no pipeline card" | `pipeline=any` / `none` | Unchanged (any / no deal). Tile wording "Hot, no deal" is optional (#776 owns the copy). |
| `src/lib/server/ai/tools/trigger-guard.ts` | `pipeline_stage` rules read what a stage write changes | Unchanged: a new deal or a move can make a contact newly match "has a deal in X". |

### Data API, assistant, MCP

| File | What it assumes today | What it must do with several deals |
| --- | --- | --- |
| `src/routes/api/v1/contacts/[id]/pipeline/+server.ts` GET / POST / DELETE | `SELECT id FROM pipeline_cards WHERE contact_id = ?`; POST adds or moves+edits; DELETE removes the card | See Data API compatibility. |
| `src/routes/api/v1/pipeline/cards` | Rows per card (already) | Rows gain `deal_id`, `title`, `company_id`. Kept as an alias of `/api/v1/deals`. |
| `src/lib/server/ai/tools/pipeline.ts` `get_pipeline_card` | `contact_id` → `card` | Returns `card` (primary deal, unchanged shape) **and** `deals` (all). |
| `src/lib/server/ai/tools/write-pipeline.ts` `add_pipeline_card`, `move_pipeline_card`, `update_pipeline_card` (+ `cardState` undo snapshots keyed by contact) | `contact_id` addresses the card; undo compares the contact's card | Optional `deal_id`. See Assistant compatibility. Undo snapshots store `card_id`. |
| `src/lib/server/ai/tools/contacts.ts` (history), `insights.ts` (pipeline tile) | Contact history / summary | History rows gain `deal_id` + title. Tile unchanged. |
| `src/lib/server/ai/tools/write-contact-manage.ts` delete reference check | "is on the pipeline" if any card exists | Unchanged. |
| `src/lib/server/ai/draft-reply.ts` | `.first()` of the contact's card → `facts.pipeline` | `facts.deals`: up to 3 open deals (title, stage, value, note). |
| `src/lib/server/mcp/tools.ts` | No pipeline tools; only the automation spec text names `pipeline_move` / `pipeline_stage_entered` | Spec text: "acts on the deal that started the pass". No new MCP tool in this work. |

### Reads, reports, surfaces

| File | What it assumes today | What it must do with several deals |
| --- | --- | --- |
| `src/routes/pipeline/+page.svelte` | Every card keyed by `c.contact_id`: drag id, `{#each … (c.contact_id)}`, menu state, hidden `contact_id` inputs, optimistic move | Key on `c.id`; forms post `card_id`; the card shows the title (contact name under it). List view gets a Deal column. |
| `src/routes/pipeline/+page.server.ts` | `boardData`, `loadPipelineSummary` | No change beyond the board data. Header count already counts cards. |
| `src/routes/contacts/[id]/+page.server.ts` / `+page.svelte` `card_pipeline` | `data.pipeline.card` (one), Sales header "Add to pipeline" only when `!pc` | `data.pipeline.deals`: the Pipeline card lists deals (open first), each with its stage pill, value, owner, days in stage, actions and an anchor `id="deal-<id>"`; **Add deal** below. With 0 or 1 deal it renders as today, so Email and CRM mode look unchanged for every existing contact. Sales header "Add to pipeline" shows when the contact has **no open deal** (a contact with only a won deal can get a new one). |
| `src/routes/contacts/+page.server.ts` Stage column | `stagesForContacts` one stage | First stage + "+N" (see above). |
| `src/lib/report-metrics.ts` contacts `pipeline_stage` / `pipeline_value` | Scalar subqueries `(SELECT … WHERE pc.contact_id = c.id)` — with two rows SQLite silently takes one | `pipeline_stage` = the **primary deal's** stage (`primaryDealSql`); `pipeline_value` = **sum of open deals**. Column definitions say so. Companies `pipeline_value` = sum over deals by `COALESCE(pc.company_id, c.company_id)`. |
| `src/lib/server/reports/engine.ts` contacts `groupBy: 'pipeline_stage'` | `LEFT JOIN pipeline_cards gpc ON gpc.contact_id = c.id` — would multiply contact rows | Join the primary deal only. |
| `reports/engine.ts` pipeline entity (`runPipeline`, history metrics) | Rows from `pipeline_cards` (already per card); history `stageMatch` by stage | Rows are deals; add `title` column. History counts unchanged. |
| `src/lib/server/reports/builtins.ts` pipeline movement | Value subquery `pc.contact_id IN (SELECT h2.contact_id …)` | `pc.id IN (SELECT h2.card_id …)`, so a contact's other deals don't add value. Rows with `card_id NULL` (old history) count moves but no value. |
| `src/lib/server/company-dashboard.ts` open deals + deal count | `pipeline_cards JOIN contacts … WHERE c.company_id = ?` (already per card) | Match `COALESCE(pc.company_id, c.company_id) = ?`; select `title`. |
| `src/lib/server/account-brief-sources.ts` | Cards and history by `c.company_id` | Same company match; deal titles in the source text; history rows name the deal. |
| `src/lib/server/ai/account-brief.ts` activity check | `pipeline_history JOIN contacts` by company | Unchanged (contact-level is fine here). |
| `src/lib/server/activity.ts` type `pipeline` | `pipeline_history JOIN contacts` | Unchanged join; add the deal title to `detail` when the contact has several deals ("Ann Lee moved «SEO» to Proposal"). |
| `src/lib/server/scoring/engine.ts` source `pipeline_history` | One row per move, awarded per contact | Unchanged. Two deals entering a stage the same day award twice unless the rule has `once` / `max_per_day` — documented in Help. |
| `src/lib/server/suggestions/rules.ts` `stalledDeal` | Already one candidate per card (`subject_id = pc.id`); wording "the deal with <name>"; links `#pipeline` | Use the title ("Move «Acme rebuild» along"); evidence and action URL `#deal-<id>`. |
| `src/lib/server/suggestions/visibility.ts`, `panel.ts` | Deal subject = card id; `dealContacts` maps card → contact | No change. |
| `src/lib/components/HelpPanel.svelte` Pipeline section | "each contact can have **one card**" | Rewritten when the UI ships (build issue 3), not before. |

## Automations: what "move to stage" and "is in stage" mean

An automation pass belongs to a contact, not to a deal. That stays. The question is which deal a
pipeline step reads or writes.

### Recommendation

1. **A pass can carry a deal.** When `pipeline_stage_entered` starts a pass, `enroll()` stores the
   deal that entered the stage in `automation_enrollments.deal_id`. Every other trigger leaves it
   NULL.
2. **One targeting rule for action steps** (`targetDeal(e)`, used by `pipeline_move` and
   `pipeline_remove`):
   1. the pass's deal, if it still exists;
   2. else the contact's only **open** deal;
   3. else, with **no** open deal: `pipeline_move` **creates a new deal** in the target stage
      (title empty); `pipeline_remove` records `skipped: not in pipeline`;
   4. else (several open deals): skip with `skipped: <n> open deals`.
   The only-from guard (`only_from_stage_id`) is checked against the chosen deal.
3. **"Is in stage" (Condition step `pipeline-stage`, segment / entry / wait rule `pipeline_stage`,
   `/contacts?pipeline=`)** means **the contact has any deal in that stage**; `not` = no deal in
   that stage; `any` = at least one deal; `none` = no deal. This is today's SQL unchanged.
4. **Exit goal "reaches stage"**: the pass's deal when it has one, else any deal of the contact.

Behaviour changes for flows that exist today, to state in the release note:

- A contact whose only deal is won or lost now gets a **new** deal from a move step instead of
  having the closed one dragged back into an open stage. (This is the repeat-customer fix.)
- A contact with several open deals and a pass from any trigger other than "Enters pipeline stage"
  is skipped by move / remove steps instead of moving the one card. Existing contacts all have at
  most one deal, so nothing changes until someone adds a second.

### Alternatives considered

- **Act on every open deal.** "Move to Proposal" moves all of them. Simple to explain, but a
  welcome drip would drag an unrelated second project around. Rejected.
- **Act on the primary deal (newest open).** Never skips, but which deal moves depends on who
  last edited a value. Kept as the fallback answer to open question 3 if the owner dislikes skips.
- **Make conditions follow the pass's deal too.** More precise for "Enters stage" flows, but the
  same Condition step would mean different things in different automations, and segments / entry
  rules can't have a pass. Can be added later as an explicit option on the Condition step ("this
  pass's deal") without changing the default.
- **Allow several active passes per contact (one per deal).** Needs `ux_enrollments_active` to
  include `deal_id` and touches every engine guard. Out of scope; open question 5.

## Backwards compatibility

### Data API

Existing callers address a deal by contact. They keep working for every contact that has zero or
one deal — which is every contact until someone creates a second deal.

- `GET /api/v1/contacts/:id/pipeline` → `{ card, deals, history }`. `card` = the primary deal in
  today's shape (plus `deal_id`, `title`); `deals` = all of them; history rows gain `deal_id`.
- `POST /api/v1/contacts/:id/pipeline` without `deal_id`: no deal → create (201, as today); exactly
  one deal → move + key-present edit of that deal (200, as today); **several → 409** `{ error:
  "Contact has 3 deals. Pass deal_id, or use /api/v1/deals.", deal_ids: [...] }`. With `deal_id`:
  acts on that deal (404 when it isn't this contact's). A body with `"new_deal": true` always
  creates.
- `DELETE /api/v1/contacts/:id/pipeline`: same rule (one deal → removed; several → 409 unless
  `?deal_id=`).
- New, read_write unless noted: `GET /api/v1/deals` (read; = today's `/pipeline/cards` filters plus
  `?contact_id=`, `?company_id=`), `POST /api/v1/deals` `{ contact_id, stage_id | stage_name,
  title?, value?, note?, owner?, company_id? }`, `GET /api/v1/deals/:id` (read, with history),
  `PATCH /api/v1/deals/:id` (key-present; a stage change is a move), `DELETE /api/v1/deals/:id`.
  Actor stays `{ kind: 'api', id: <key id> }`, so stage triggers fire as today.
- `GET /api/v1/pipeline/cards` stays, now an alias of `/api/v1/deals`. Discovery (`GET /api/v1`)
  lists `deals`.

### Assistant tools

- Names stay (`add_pipeline_card`, `move_pipeline_card`, `update_pipeline_card`,
  `get_pipeline_card`) so stored `ai_actions` rows and evals still resolve.
- `move_pipeline_card` / `update_pipeline_card`: optional `deal_id`. Without it, the same rule as
  the API: one deal → that one; several → a tool error listing the deals (id, title, stage) so the
  model asks or picks. Undo snapshots key on `card_id`.
- `add_pipeline_card`: optional `title`. It now **always creates** a deal (description changes from
  "Fails if they are already on it"); when the contact already has an open deal the plan note says
  so ("Ann Lee already has 1 open deal: Acme rebuild (Proposal)") and the call needs Approve.
  Undo deletes only the deal it created, while unchanged.
- All writes keep `triggers: false`; `trigger-guard.ts` notes are unchanged.
- MCP: no pipeline tools exist; only the spec help text changes. Run the assistant eval suite
  (`docs/assistant-evals.md`) after the tool descriptions change.

## Migration plan

One migration, next free number at build time (written here as `NNNN_pipeline_deals.sql`). D1
migrations are forward-only and applied only with `wrangler d1 migrations apply`.

```sql
-- #791: more than one deal per contact. Keeps every card id and every history row.
PRAGMA defer_foreign_keys = true;

CREATE TABLE pipeline_cards_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  title TEXT,
  company_id INTEGER REFERENCES companies(id) ON DELETE SET NULL,
  stage_id INTEGER NOT NULL REFERENCES pipeline_stages(id),
  value INTEGER,
  note TEXT,
  owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  position INTEGER NOT NULL DEFAULT 0,
  entered_stage_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  -- + every column #788 added, same definition
);
INSERT INTO pipeline_cards_new (id, contact_id, title, company_id, stage_id, value, note,
  owner_user_id, position, entered_stage_at, created_at, updated_at)
SELECT pc.id, pc.contact_id, NULL, c.company_id, pc.stage_id, pc.value, pc.note,
  pc.owner_user_id, pc.position, pc.entered_stage_at, pc.created_at, pc.updated_at
FROM pipeline_cards pc LEFT JOIN contacts c ON c.id = pc.contact_id;
DROP TABLE pipeline_cards;
ALTER TABLE pipeline_cards_new RENAME TO pipeline_cards;
CREATE INDEX idx_pipeline_cards_stage ON pipeline_cards(stage_id, position);
CREATE INDEX idx_pipeline_cards_contact ON pipeline_cards(contact_id);

ALTER TABLE pipeline_history ADD COLUMN card_id INTEGER;
-- A contact's current card began at its newest "added" row (from NULL → a stage); that row and
-- every later row of the contact belong to it. Earlier rows (a card removed before) stay NULL.
UPDATE pipeline_history SET card_id = (
  SELECT pc.id FROM pipeline_cards pc
  WHERE pc.contact_id = pipeline_history.contact_id
    AND pipeline_history.id >= COALESCE((
      SELECT MAX(h2.id) FROM pipeline_history h2
      WHERE h2.contact_id = pc.contact_id AND h2.from_stage_id IS NULL AND h2.to_stage_id IS NOT NULL), 0)
);
CREATE INDEX idx_pipeline_history_card ON pipeline_history(card_id, id);

ALTER TABLE automation_enrollments ADD COLUMN deal_id INTEGER;
```

Notes for the build worker:

- `sqlite_sequence` keeps the highest id after the rename only if the new table is
  `AUTOINCREMENT` (it is) and the copy inserts the old ids (it does); add a test that a new deal
  gets an id above every old one.
- Copying ids keeps every `suggestions.subject_id`, `ai_actions` snapshot and saved URL valid.
- A pipeline card of a contact that no longer exists can't exist (CASCADE), so the LEFT JOIN only
  guards against a NULL `company_id`.
- Backups: no new secret column; nothing to add to `EXCLUDED_TABLES` / `REDACTED_COLUMNS`. Restore
  of an older backup into the new schema works with `--mode replace` (columns are a superset).
- `title` gets no backfill: NULL renders as the contact's name, which is today's look.

### Rollback

- **Before the migration:** build issues 1 and 2 (below) ship code that no longer relies on
  `ON CONFLICT(contact_id)` and that reads and writes by card id while still keeping one deal per
  contact. Rolling the Worker back across those is safe.
- **After the migration, before anyone creates a second deal:** rolling the Worker back to a build
  from before build issue 1 breaks adding a card (`ON CONFLICT(contact_id)` without a matching
  unique index is an SQL error). Roll back only to builds from issue 1 on.
- **After a contact has two deals:** the old one-card code would pick one at random. Rolling back
  needs D1 Time Travel to a point before the migration (and loses later writes), or a hand-written
  down migration that keeps the primary deal per contact and deletes the rest — not provided,
  because it destroys data.

## Build issues, in order

Each is sized for one worker. "Migration" marks the ones that add a numbered file.

1. **Card-id refactor, no behaviour change (no migration).** `pipeline.ts` writes take a card id;
   `getDeal`, `dealsFor`, `primaryDealSql`; `addToPipeline` checks for an existing card in code
   instead of `ON CONFLICT(contact_id)`; `pipeline-form.ts` + board + contact page post `card_id`;
   board keyed on `c.id`. Still at most one card per contact. Tests: existing pipeline suites pass
   unchanged plus a card-id test.
2. **Schema (migration).** The migration above; `historyStmt` / `deleteStage` write `card_id`;
   `enroll()` accepts `{ dealId }` and `firePipelineStageTriggers` passes it. Still one deal per
   contact (the app refuses a second). Tests: migration keeps ids, history backfill cases (current
   card, removed-then-readded contact, stage-deletion rows), id sequence.
3. **More than one deal in the app (no migration).** `createDeal` always creates; title +
   company on add / edit; contact page deal list + Add deal; board title; Sales header rule; Help
   Pipeline section; CLAUDE.md Pipeline sections. Email / CRM mode unchanged for 0–1 deals.
4. **Automations (no migration).** `targetDeal`, move / remove labels and skips, exit goal by pass
   deal, Condition / rule labels ("has a deal in"), simulate, spec help. Depends on 2 and 3.
5. **Data API (no migration).** `/api/v1/deals*`, back-compat rules on the contact route, discovery,
   `docs/connect-an-assistant.md`. Depends on 3.
6. **Assistant (no migration).** Tool args and descriptions, undo by card id, draft-reply facts,
   eval run. Depends on 3 (and 5 for shared readers).
7. **Reads and reports (no migration).** `stagesForContacts`, `/contacts` Stage column, report
   metrics (primary stage, open value sum), contacts group-by join, movement built-in by `card_id`,
   company dashboard / brief by deal company, activity titles, Suggestions wording + anchors,
   Dashboard attention rows. Depends on 2; can run beside 4–6.

Order: 1 → 2 → 3 → (4, 5, 6, 7 in any order; 7 may start after 2).

## Open questions for the owner

1. **Keep the table name `pipeline_cards`?** Recommended: yes; "deal" in code and UI only.
2. **Is a deal title required?** Recommended: no. Empty shows the contact's name; with two or more
   deals the contact page and board show "<name> · deal 2" until one is named.
3. **A move step for a contact with several open deals and no pass deal:** skip, or move the newest
   one? Recommended: skip with `skipped: 2 open deals`, visible in the inspector; revisit if skips
   show up in practice.
4. **A move step for a contact whose deals are all closed:** create a new deal (recommended; the
   repeat-customer case) or reopen the latest closed one (today's behaviour)?
5. **One active pass per contact per automation stays**, so a second deal entering a stage while the
   first deal's pass is running doesn't start a second pass. Recommended: accept for now; a
   per-deal pass is a separate, larger change.
6. **Should a contact be limited to one *open* deal** (closed deals unlimited)? That would keep
   every "is in stage" and move step unambiguous. Recommended: no — two parallel projects is one of
   the cases this work exists for — but it is the fallback if issue 4 proves too confusing.
7. **Link a deal to a company now?** Recommended: add `company_id` in the migration (defaulted from
   the contact), show and edit it in build issue 3; company views use it from build issue 7.
8. **Data API without `deal_id` on a contact with several deals:** 409 (recommended, never guesses)
   or act on the primary deal?
9. **Reports: a contact's "pipeline stage" column** — the primary deal's stage (recommended) or a
   comma list of all stages?
