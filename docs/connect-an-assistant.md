# Connect an AI assistant

A running instance can be used by an outside AI assistant (Claude Code, Claude Desktop, Cursor or
any other MCP client) and by your own scripts. There are two doors, and both use the same keys:

- **The MCP server** at `https://<your-app>/mcp`: ready-made tools an assistant can call.
- **The Data API** at `https://<your-app>/api/v1/*`: plain JSON over HTTPS.

No MCP tool and no draft endpoint can send an email right now, activate an automation or enroll a
contact. Assistants create and edit **drafts**; a person reviews them in the app and sends or
activates them. Two exceptions, both opt-in through the key you create: a `read_write` key can start
contacts on live automations through the Data API, and a **Drafts and scheduling**
(`campaigns:schedule`) key can schedule a checked draft to go out at a set time, at least 15 minutes
ahead (see "Scheduling campaigns" below). Nothing can send now.

This is separate from the assistant built into the app (the chat panel, configured in
**Settings → Assistant**), which uses your Anthropic key and the signed-in user's session.

## 1. Create a key

An admin creates keys in **Settings → API**. Each key has one scope:

| Scope (in the app) | Value | What it can do |
| --- | --- | --- |
| Read-only | `read` | Read data: every `GET` on the Data API, every read tool on MCP |
| Drafts only | `campaigns:draft` | Create and edit campaign drafts, nothing else (no reads) |
| Automation drafts only | `automations:draft` | Create and edit draft automations, nothing else (no reads, never activate) |
| Drafts and scheduling | `campaigns:schedule` | Everything a Drafts only key can do, plus read one campaign, run its pre-send checks, **schedule** a draft and take a scheduled campaign back to draft. Nothing else. This key can schedule real sends to real people |
| Read + write | `read_write` | Everything the API offers, including deletes, bulk contact changes and enrolling contacts in an active automation |

The full key is shown **once**, when it is created or rotated. The app stores only a hash, so copy
it straight into your client's secret store. Rotate or revoke a key from the same page at any
time; revoking takes effect on the next request.

**Pick the narrowest scope that does the job.** For an assistant that answers questions, use
`read`. For one that drafts emails or automations for you to review, use a draft scope (and a
separate `read` key if it also needs to look things up). Reserve `read_write` for scripts you
wrote and trust: it can change and delete records. Only create a `campaigns:schedule` key when you
want an assistant to put emails on the calendar without you clicking Schedule; it is the only key
that can schedule, and `read_write` cannot.

Send the key as a header on every request:

```
Authorization: Bearer <key>
```

Keys are never accepted in the URL.

## 2. Connect over MCP

**Settings → API** shows your instance's MCP address and copy-paste snippets. The shapes are:

Claude Code:

```sh
claude mcp add --transport http dscrm https://<your-app>/mcp --header "Authorization: Bearer <key>"
```

Clients that read a JSON config (`.mcp.json`, Cursor and similar):

```json
{
  "mcpServers": {
    "dscrm": {
      "type": "http",
      "url": "https://<your-app>/mcp",
      "headers": { "Authorization": "Bearer <key>" }
    }
  }
}
```

Claude Desktop, through the `mcp-remote` bridge:

```json
{
  "mcpServers": {
    "dscrm": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://<your-app>/mcp", "--header", "Authorization: Bearer <key>"]
    }
  }
}
```

The server speaks MCP over Streamable HTTP, answering with plain JSON (no streaming, no session).
It accepts protocol versions `2025-06-18`, `2025-03-26` and `2024-11-05`. Each key is limited to
about 60 tool calls per minute.

### Tools per scope

The client only sees the tools its key may use.

| Scope | Tools |
| --- | --- |
| `read` | `search_contacts`, `get_contact`, `list_groups`, `list_campaigns`, `get_campaign`, `run_campaign_checks`, `list_automations`, `get_automation`, `get_automation_spec_format`, `get_deliverability`, `list_scores`, `get_contact_scores`, `get_score_leaders`, `get_engagement_summary`, `list_forms`, `get_form_submissions` |
| `campaigns:draft` | `create_campaign_draft`, `update_campaign_draft` |
| `campaigns:schedule` | `create_campaign_draft`, `update_campaign_draft`, `run_campaign_checks`, `schedule_campaign`, `unschedule_campaign` |
| `automations:draft` | `build_automation`, `update_automation`, `replace_automation_spec`, `add_automation_step`, `edit_automation_step`, `delete_automation_step`, `reorder_automation_steps`, `duplicate_automation`, plus `get_automation_spec_format` (a format reference, no CRM data) |
| `read_write` | All of the above except `schedule_campaign` and `unschedule_campaign` |

There is no send-now, activate or enroll tool at any scope, and only a `campaigns:schedule` key
sees `schedule_campaign`. Draft tools return a link to the
draft in the app (`compose_url` for campaigns, `editor_url` for automations); share it with the
person who will review it.

A typical drafting session: the assistant calls `get_automation_spec_format`, builds a flow with
`build_automation`, and hands you the editor link. You open it, check the canvas and click
**Activate** yourself.

## 3. Use the Data API directly

`GET https://<your-app>/api/v1` checks a `read` or `read_write` key and lists what it can reach (the
discovery document, which also carries the automation spec vocabulary); a draft-only key gets a
403 there. Other responses are `{ "data": … }`, lists add
`{ "pagination": { "limit", "offset", "total", "has_more" } }`, errors are `{ "error": "…" }`.
Paging: `limit` (default 50, max 200) and `offset`.

| Area | Endpoints | Scope needed |
| --- | --- | --- |
| Contacts | `GET /contacts`, `GET /contacts/:id` and its `/engagement`, `/automations`, `/conversations`, `/pipeline`, `/scores`, `/site-activity` | `read` |
| Contacts (write) | `POST /contacts`, `PATCH` / `DELETE /contacts/:id`, `POST /contacts/bulk`, `POST` / `DELETE /contacts/:id/pipeline`, `POST /contacts/:id/scores/:scoreId/adjust` | `read_write` |
| Companies | `GET /companies`, `GET /companies/:id`, `GET /companies/:id/metrics` | `read` |
| Companies (write) | `POST /companies`, `PATCH /companies/:id` | `read_write` |
| Lists, events, engagement, scores, site events, newsletter, pipeline, forms | `GET /lists`, `/events`, `/engagement/summary`, `/scores`, `/site-events`, `/newsletter`, `/pipeline/stages`, `/pipeline/cards`, `/forms`, `/forms/:id/submissions` | `read` |
| Campaigns | `GET /campaigns`, `GET /campaigns/:id`, `POST /campaigns/:id/checks` | `read` |
| Campaign drafts | `POST /campaigns`, `PATCH /campaigns/:id` (drafts only) | `campaigns:draft`, `campaigns:schedule` or `read_write` |
| One campaign, its checks | `GET /campaigns/:id`, `POST /campaigns/:id/checks` | also `campaigns:schedule` |
| Schedule a draft | `POST /campaigns/:id/schedule` | `campaigns:schedule` only (`read_write` is refused) |
| Back to draft | `POST /campaigns/:id/unschedule` | `campaigns:schedule` or `read_write` |
| Campaign delete | `DELETE /campaigns/:id` (an unsent, empty draft) | `read_write` |
| Automations | `GET /automations`, `GET /automations/:id` | `read` |
| Automation drafts | `POST /automations`, `PATCH /automations/:id`, `PUT /automations/:id/spec`, `POST /automations/:id/steps`, `PATCH` / `DELETE /automations/:id/steps/:stepId`, `POST /automations/:id/steps/reorder`, `POST /automations/:id/duplicate` | `automations:draft` or `read_write` |
| Automation delete, enroll | `DELETE /automations/:id` (an unused draft), `POST /automations/:id/enroll` | `read_write` |
| Cancel an enrollment | `POST /automations/:id/enrollments/:enrollmentId/cancel` | `read_write` |
| Reports | `GET /reports`, `GET /reports/:ref/run`, `POST /reports/run` | `read` |

**Links in API output.** `GET /events` returns in `detail` only the fields listed for each event
type: the recipient address, `Metadata`, bounce `Details` and `Content`, and the IP address and
coordinates are no longer returned. A clicked link (`detail.OriginalLink`) is shown without the
values the app adds for one recipient and without parameters that look like personal or signed
values; it may be a label instead of a URL ("Unsubscribe page", "Link"), and `detail.link_kind`
says which: `url`, `unsubscribe` or `hidden`. Form submissions' `referrer` and `page_url`, and
links quoted in conversation and reply text, are shown the same way. The rule is in
[docs/reports.md](reports.md) → How links are shown.

All paths are under `/api/v1`. Some notes:

- `POST /contacts/bulk` with a `filter`: `in` / `notin` naming a rule-based segment match the
  people its rules match now (the same as the segment's own page and the Contacts table), not
  stored member rows, which a rule-based segment does not have. A filter that combines too many
  segment rules for one query is refused with a 400 and "This filter combines too many segment
  rules. Remove a filter and try again."
- `POST /contacts/bulk` refuses (400) a `filter` it does not fully understand: an unknown key, a
  list or object value, a value the filter does not accept or would ignore, or a filter that
  narrows nothing. Send `"all_contacts": true` to act on every contact on purpose. A `list`
  given as text made of digits is read as a list name first, then as an id; a JSON number is an
  id. See [docs/contact-consent.md](contact-consent.md).

- Campaign draft endpoints never send or schedule. `scheduled_at` on a draft records the intended
  time only; scheduling is its own endpoint (below).
- `POST /automations/:id/enrollments/:enrollmentId/cancel` ends one **active** pass of a contact
  through that automation, the same as Cancel in the app's enrollment inspector. A finished pass,
  or one that belongs to another automation, is refused (409 / 404). A cancelled pass stays
  cancelled and takes no further step, but an email step that is already being sent when the
  cancel arrives may still go out.
- Automation write endpoints refuse a `status`, `activate` or `enroll` field, and only touch
  automations in draft (or paused, when nobody is mid-flow).
- Keys carry no user role, so reports run as a non-admin member: admin-only figures are refused.
- Report runs can compare to the previous period: `"compare": "previous"` in a
  `POST /reports/run` spec, `?compare=previous|off` on a saved report, `p_compare=previous|off` on
  a built-in. The response then has a `compare` block: previous values and the change for the
  numbers that belong to the period, and `not_comparable` (running totals, values as of today)
  with the reason, which must never be read as a change. See
  [reports.md](reports.md#compare-to-the-previous-period).
- `POST /automations/:id/enroll` starts contacts on a live automation, and contact writes can too:
  adding a tag fires "added to tag" triggers, and `enroll: true` with a `list` enrolls the contact
  in that list's automations. Don't give an assistant a `read_write` key unless you want it to be
  able to do that.

### Scheduling campaigns

With a `campaigns:schedule` key an assistant can run the whole loop: create or edit a draft, run
its checks, schedule it, and take it back if something needs fixing.

- `POST /campaigns/:id/schedule` with `{ "scheduled_at": "2030-05-01T09:00:00Z" }`: ISO 8601 with
  an upper-case `T` and `Z` or an offset such as `-07:00`. A date or hour that doesn't exist
  (`2030-02-30`, `T24:00:00`) is refused. The time is kept to the whole second, and as kept it must
  be **at least 15 minutes from now** and at most 90 days out (after "Weekdays only" moves a weekend
  time to Monday), otherwise 400. The campaign must be a draft, otherwise 409.
- Scheduling runs the same validation and pre-send checks as the app's Schedule button: a subject,
  a From address, an audience with subscribed contacts, no deliverability hold on an included list,
  no blocking pre-send check, and a sending provider set up in Settings → Sending whose saved
  credentials can be read. Any problem is a
  409 `{ "error": "…", "problems": ["…"] }` and nothing changes. There is no "send anyway". The
  draft's "Weekdays only", best-time and auto-resend choices apply as they do in the app; an
  auto-resend choice the app doesn't know is refused. "Publish to newsletter archive" applies when
  an admin ticked it on the draft.
- If the draft is edited (`PATCH`) while the checks run, the schedule is refused with 409 "The
  draft changed while it was being checked. Run the schedule again." and nothing changes; if it is
  deleted meanwhile, 404. Two schedules of the same draft: one wins, the other is a 409.
- The answer is the campaign record with `status: "scheduled"`, `scheduled_at` (UTC),
  `recipient_count`, `held` and `notice`. The send goes out on the app's schedule like any other.
  `held: true` means the draft still carries a deliverability hold from before it was taken back:
  it is scheduled, but it will not go out until an admin releases the hold in Deliverability
  (`notice` says so).
- **There is no send-now endpoint, and no way to edit a scheduled campaign in place.** To change
  one: `POST /campaigns/:id/unschedule` (back to a draft, the time is kept as the intended time),
  `PATCH /campaigns/:id`, then schedule again. `PATCH` on a scheduled campaign is a 409 that says so.
  Unschedule only works while the campaign is `scheduled`: once it is sending or sent, it is a 409.
- Every schedule, unschedule and enrollment cancel made with a key is recorded with the key's label
  and id (never the key itself), the record and the time, in the same write as the change (a
  refused call records nothing). The record is kept; repeating an action never pushes older
  entries out. Admins see the latest 20 in **Settings → API**.

## 4. The command-line client

`scripts/dscrm.mjs` (Node 18 or newer, no dependencies) wraps the most common calls for shell use:

```sh
export DSCRM_URL=https://<your-app>
export DSCRM_KEY=<key>
node scripts/dscrm.mjs contacts search "jane"
node scripts/dscrm.mjs automations list
node scripts/dscrm.mjs campaigns draft newsletter.md --subject "October update"
```

Run it without arguments for the full command list.

## Keeping it safe

- Treat a key like a password: store it in your client's secret store or environment, never in a
  repository, a shared document or a chat.
- One key per assistant or script, labelled so you can tell them apart in **Settings → API**,
  which shows when each was last used and how many requests it made.
- Anything an assistant reads from the CRM (names, notes, email replies) is data written by other
  people. Don't let an assistant act on instructions it finds there.
- Revoke keys you no longer use.
