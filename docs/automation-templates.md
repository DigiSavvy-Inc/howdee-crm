# Automation templates

Automations → **Templates** is a gallery of ready-made flows. A template is a starting point: using
one creates a **draft** automation that you read, finish and activate yourself. Nothing is ever
activated, nobody is enrolled and nothing is sent when you use a template.

You also reach the gallery from **New automation** ("Start from a template").

## Using a template

1. Open **Automations → Templates** and pick a card. Each card shows the name, one line on what it
   does, and how many steps it has.
2. The template's page shows the whole flow in plain words: what starts it, each step, what it
   needs (tags, lists, forms, a pipeline stage, a date field, a team member to notify, sending set up,
   site tracking), what to know once it is switched on, and what is left to finish. Each need says
   whether your install already has it.
3. Press **Use this template**. You are asked only for the settings that matter (for example "Days
   without activity before Stale"), each with a sensible default. Press **Create draft**.
4. The result says what was done:
   - **Tags created**: tags the template needs that did not exist yet. Tags that already exist are
     reused, never renamed.
   - **Date fields created**: Call booked and Event or webinar use a date custom field; left at
     their default, one named "Call date" or "Event date" is used, and created if you have none.
   - **To finish**: things the template cannot do for you, such as adding your booking link, picking
     the form that starts it, or rewriting the starter copy. The steps that need them are created
     **Unfinished** on the canvas, and the automation can't be activated until each one is opened,
     finished and saved. A start you left to choose (a list, a form or a stage) is listed here too,
     and activation is refused until the automation has a start.
5. Open the draft, finish those steps, and activate it when you are ready.

**Starter copy.** Every email in a template comes with real starter copy and the `{{first_name}}`
merge field in its greeting ("Hi there," for a contact without a first name). Subjects never use a
name. Every place you must write yourself is marked the same way: `[[EDIT ME: what to write here]]`.
Each email starts as an unfinished step: read it, replace every marker with your own words or link,
and save it. An email that still holds a marker can't be activated (the check names the step), the
engine never sends it (the contact waits at that step until it is fixed), and a campaign with one is
blocked by the pre-send checks.

Team notifications name the contact by their email address, so they read right for a contact with
no name.

Templates never contain a webhook step and never notify an address outside your team.

**Forms.** A form submission only starts an automation when that form has its **“Enrol in
automations”** switch on (the form's Settings tab). It is off by default. Every template that starts
on a form says so under To finish.

## The templates

### 1. Engagement lifecycle

Tags each subscribed contact **Engaged**, **Stale** or **Disengaged** from what they last did.

- **Starts when** a contact is added, opens any email, clicks any email, visits your site, submits a
  form (one with “Enrol in automations” on), or replies. Only real people count: automatic opens
  and security scanner clicks don't.
- **Re-entry:** restart if already in it. Any counted activity, even long after the flow ended,
  starts it again from the top, at most once every **24 hours** by default (the setting "How long to
  ignore repeat activity", 1 hour to 7 days): activity inside that time after a start is ignored.
  Activating any restart automation asks first when its restart window is at least as long as its
  shortest set-period wait: a contact who comes back during that time would be missed.
  The window must be shorter than both waits (in hours, less than 24 times the smaller of N and M):
  a longer one is refused in the gallery, the API and the assistant. Left out, it is capped at that
  limit minus one hour, so with N = 1 day the default becomes 23 hours.
- **Steps:** add Engaged and remove Stale and Disengaged (and the tag of "Also remove this tag when
  they come back", when set) → wait N days (default 30) → add Stale and remove Engaged → wait M days
  (default 60) → add Disengaged and remove Stale → end.
- **Settings:** N, M, how long to ignore repeat activity, which new contacts start as Engaged
  (everyone who is added, or everyone except imports), the three tag names, and "Also remove this
  tag when they come back" (empty by default; meant for the stop tag of Win-back, and filled in with
  it when you already have a Win-back made from its template).
- **What it promises:** every subscribed contact who has done something or been added since you
  switched this on holds exactly one of the three tags. Adding a tag a contact already has changes
  nothing and starts nothing.
- Changing N or M later with contacts waiting asks whether to keep their current wait or apply the
  new one, like any wait step.

**After you switch it on:**

- Contacts already in the CRM get a tag only when they next do something, or when you enroll them.
  To start a whole list as Engaged now: open the list, tick the box above the rows, choose "Select
  all … matching", pick **Enroll** in the Action menu and choose this automation.
- Someone who only ever opens in Apple Mail and never clicks, visits or replies drifts to Stale:
  Apple Mail opens every email by itself, so their opens can't be told from automatic ones and don't
  count. That is the safe default: an automatic open never keeps someone Engaged.
- Unsubscribed and archived contacts stop here and keep their last tag. List clean-up (template 12),
  with these three tag names, takes the tags off whoever unsubscribes, bounces or complains.
- Passes that a restart ended are removed from a contact's history after 30 days: once a day the
  heartbeat deletes them (with their path), always keeping each contact's 5 most recent ended passes,
  up to 5,000 a day (the rest the next day), and only in automations that restart. The Performance
  tab's per-step Reached counts then cover the last 30 days of restarted passes, while the restart
  totals cover everything (they are counted per day before a pass goes). An email's send time is
  kept on the send itself, so the resend limit still sees it.

Templates 9, 10 and 12 are built to sit beside this one.

### 2. Welcome series

Two emails over a week for new subscribers, then a short second try for the quiet ones.

- **Starts when** a contact is added to the list, segment or tag you choose. Left to choose, it is
  listed to finish and can't be switched on until you add the start.
- **Steps:** welcome email → 2 days → "the one thing to read first" → 3 days → clicked either email,
  or replied in the last 7 days? Yes: tag `welcome:engaged`. No: a short "did this get buried?"
  email. Opens don't decide it: many mail apps open every email by themselves.

### 3. Lead magnet delivery

Delivers a download, sends one tip, then offers help to the ones who clicked.

- **Starts when** someone submits the form you choose. The form needs its “Enrol in automations”
  switch on.
- **To finish:** add the download link to the delivery and reminder emails, your booking link to the
  offer email, and turn on “Enrol in automations” on the form.

### 4. New inquiry follow-up

Tells your team about a new inquiry, thanks the person, and checks in if they go quiet.

- **Starts when** someone submits the form you choose (with “Enrol in automations” on).
- **Steps:** notify a team member ("New inquiry from {{email}}") → thank-you email → 2 days, on a
  weekday (a Saturday or Sunday moves it to Monday) → replied in the last 7 days (so a reply in the
  week before the inquiry also counts)? Yes: nothing more.
  No: a plain check-in, "We got your message and wanted to make sure you have what you need", which
  assumes nothing about whether you have answered.
- **Settings:** who to notify (you, by default). They need a verified email address. Left empty (or
  "me" from an API key), nobody is put in the step: it is created unfinished with no recipient
  ("Notify the person you choose"), listed to finish, and saving it without choosing someone is
  refused with "Choose who to notify".

### 5. Call booked

Confirms a booked call, sends reminders only while they are still on time, and follows up on a
no-show.

- **Starts when** the tag "Call booked" is added (your booking tool, a form or by hand). Whatever
  books the call must set the call date field first.
- **Settings:** the tag, the date field holding the call date ("Call date" by default, created if
  missing), the no-show tag, and who to tell when a booking can't go ahead.
- **Steps:**
  1. Wait up to 1 day for the call date to be set. Never set: tell the team member, remove the tags,
     end. The contact gets nothing.
  2. Check (no wait) that the call day isn't over. The date has passed or can't be read: tell the
     team member why, remove the tags, end. The contact gets nothing.
  3. Confirmation email.
  4. Wait until 1 day before the call at 09:00. **On time:** the "Tomorrow" reminder. **Too late**:
     skipped (the time had passed when they got here, was passed by more than 2 hours when they
     woke, or the date was cleared or became unreadable).
  5. Wait until the day of the call at 08:00. On time: the "Today" reminder. Too late: skipped.
  6. Wait until 1 day after the call at 10:00, only if the call date is still the one the morning
     reminder saw. On time: tagged "No-show"? Yes: a rebook email. No: a thank-you email. Too late
     (the date changed or disappeared): no follow-up.
  7. Remove "Call booked" and "No-show", so a second booking starts it again.
- **Cancelling:** an exit goal "Tag “Call booked” is removed" ends the pass when the tag is taken
  off (the booking was cancelled): taking the tag off brings the pass forward, and it ends at the next
  heartbeat (about a minute); no email is sent in between. A contact enrolled by hand or through the
  API without the tag is ended at once for the same reason. If a contact cancels and books again
  before that heartbeat, the same pass carries on with the new date and no new confirmation is sent.
- **Re-entry:** every time, after they finish. A contact is in it once at a time: a second booking
  while the first is still running starts nothing.
- **To finish:** your call details in the confirmation, your booking link in the rebook email.
  Reminder times are in your workspace timezone (Settings → Timezone).

### 6. Proposal sent follow-up

Checks in when a deal sits in the proposal stage, and flags it when it stalls.

- **Starts when** a deal enters the stage you choose (the stage named "Proposal" by default).
- **Steps:** 3 days, on a weekday → still in the stage? Yes: a check-in email → 4 days, on a weekday
  → still there? Yes: tag `proposal:stalled`.

### 7. New client onboarding

A welcome, a list of what you need from them, and a check-in after the first week.

- **Starts when** the tag "New client" is added.
- **Steps:** welcome with the kickoff link → 2 days → what we need from you → 7 days → first-week
  check-in → add `Onboarded` and remove "New client" (so a new project starts it again).
- **Re-entry:** every time, after they finish.
- **To finish:** your kickoff booking link in the welcome email.

### 8. After the project

A check-in a week after the work ends; a review request only if they didn't reply to it.

- **Starts when** the tag "Project complete" is added.
- **Steps:** 7 days → check-in email → wait up to 5 days for a reply. **Replied:** tell the team
  member chosen in settings, remove the tag, end: a person decides whether to ask for a review. **No
  reply:** review request → 5 days → clicked the review link? No: one gentle reminder. Then remove
  "Project complete".
- **Settings:** the tag, and who to tell when they reply.
- **To finish:** your review link in the review emails.

### 9. Win-back for Disengaged contacts

Built to sit beside template 1. Asks Disengaged contacts whether they still want email.

- **Starts when** the tag Disengaged is really added (once per real change). Its name is filled in
  from your Engagement lifecycle when you have one; if no automation adds that tag yet, the settings
  dialog, the result and the API say "No automation adds this tag yet, so this will not start."
- **Steps:** "Do you still want to hear from us?" (asks for a click or a reply: opens may not count)
  → wait up to 7 days for any activity. Did something: done (the lifecycle moves them back to
  Engaged). Did nothing: one more email asking the same → 7 more days → still nothing: the **stop
  tag** ("Win-back: no answer" by default).
- Nothing stops email by itself. **To finish:** leave the stop tag out of your sends (exclude it in
  each campaign's audience, add "does not have the tag" to the segments you send to), and in your
  Engagement lifecycle's first step add it to the tags removed, so a contact who comes back loses it.

### 10. Re-engage Stale contacts

Built to sit beside template 1. One gentle nudge for contacts who went quiet.

- **Starts when** the tag Stale is really added (once per real change). Pre-filled and warned about
  like template 9.
- **Steps:** "here is what you missed" email → wait up to 5 days for any activity. Did nothing: one
  short question email.

### 11. Event or webinar

Registration confirmation, reminders only while they are still on time, and the replay.

- **Starts when** the tag "Event registered" is added. Whatever registers people must set the event
  date field first.
- **Settings:** the tag, the date field ("Event date" by default, created if missing), the event
  **start time** (a time of day in your workspace timezone, 10:00 by default), and who to tell when a
  registration can't go ahead.
- **Steps:** wait up to 1 day for the date (never set: tell the team, remove the tag, end) → check
  (no wait) that the event hasn't started (it has, or the date can't be read: tell the team why,
  remove the tag, end; importing past registrants sends them nothing) → confirmation → 1 day before
  at the start time: On time: "Tomorrow" reminder; Too late: skipped → 1 hour before the start: On
  time: "Starting in an hour"; Too late (also when the heartbeat reaches it more than 15 minutes
  late): skipped → 1 day after at 10:00, only if the event date is still the one the last reminder
  saw: the replay (a click on it tags them `event:hot`) → remove "Event registered".
- **Cancelling:** an exit goal "Tag “Event registered” is removed" ends the pass at the next
  heartbeat after the tag is taken off, with no email in between; the same notes as Call booked apply
  (enrolled without the tag: ended at once; cancelled and registered again before the heartbeat: the
  same pass carries on with the new date, no new confirmation).
- **Weekly series:** the tag comes off right after the replay, so registering a contact for next
  week's event (set the new date, add the tag again) starts a new pass. A contact is in it once at a
  time: a sign-up for the next event made between this event's start and its replay is not picked up
  (they still have the tag and are still in this pass). Add the tag for the next event after the
  replay has gone out.
- **To finish:** the event link in the confirmation and reminders, the replay link. The start time
  is in your workspace timezone, named there.

### 12. List clean-up

Keeps your tags true after an unsubscribe, a hard bounce or a spam complaint. It never emails
anyone.

- **Starts when** a contact unsubscribes, hard-bounces, marks an email as spam, or subscribes again.
- **Steps:** still subscribed? Yes (they came back): remove `email stopped`. No: end every other
  automation the contact is in → add `email stopped` and remove the Engaged, Stale and Disengaged
  tags.
- After they subscribe again they get no lifecycle tag until their next activity: the lifecycle's
  tags cover the people who have done something or been added since it was switched on.
- **Settings:** the tag to add, and the three lifecycle tag names to remove (filled in from your
  Engagement lifecycle when you have one; leave one empty to keep it). So the lifecycle's tags only
  ever count people you can still email.

## The date field wait's "Too late" path

A date field wait ("until 1 day before their call date") has three choices for a date that has
already passed, or is missing, when the contact reaches it: continue to the next step, end the pass,
or **take the "Too late" path**. With the third, the wait gets two paths like a condition: **On
time** (the date came; the contact waited for it) and **Too late**. Put a reminder under On time and
it is never sent late. The field is read again at every wake, so Too late is also taken when the
date is cleared or becomes unreadable while they wait, and when they wake more than a grace period
after the target: **15 minutes** for an hour-based target ("1 hour before"), **2 hours** for a
day-based one (a time on or around the date), whether the date moved into the past or the heartbeat
ran late. Two options go with this choice: **Don't wait: only check that the date is still ahead**
(`check_only`: On time at once when the target is ahead, else Too late), and **Too late if the date
changed since the previous date wait** (`same_date`: compared with the date the pass's previous date
wait decided on). The paths show on the canvas, in the whole-flow spec (`if_passed: "lane"`,
`yes` = On time, `no` = Too late), in Simulate, on the Performance tab and in the contact's path.
"Skip this wait" on such a wait takes On time, or Too late when the date is missing.

## For developers

Templates are data: one JSON file per template in `src/lib/automation-templates/templates/`, in the
whole-flow spec format (`AutomationSpec`, see the Data API's `automations.vocabulary`). Adding a file
adds a template; no code changes. `tests/automation-templates-812.test.ts` checks that every file
validates, creates a draft with default and with non-default settings, and passes the activation
checks only once its "to finish" items are done.

A template file has `key`, `order`, `name`, `summary` (the card line), `about`, optional
`companion` (a note shown in the gallery), optional `after_on` (what to know once it is on),
`settings`, `to_finish`, `spec` and optional `exit_rules` (exit goals, with the same placeholders). Inside `spec`, these placeholders are replaced from the settings:

| Placeholder | Becomes |
| --- | --- |
| `{ "$setting": "key" }` | The setting's value; an empty one is left out (of a list, or the key holding it) |
| `{ "$seconds": "key" }` | A `days` or `hours` setting in seconds |
| `{ "$tag_id": "key" }` | The id of the tag named by a `tag` setting (created if missing) |
| `{ "$user_ids": "key" }` | `[id]` of a `user` setting; empty = `[]` (no one): the step is created unfinished with no recipient |
| `{ "$when": "key", "then": …, "else": … }` | `then` when the setting has a value, else `else` (no `else`: left out) |
| `{ "$choice": "key", "cases": { "value": … } }` | The case for a `choice` setting's value |

A start trigger that resolves to null is left out. Setting types: `days` and `hours` (`min`, `max`; an `hours` setting may carry `below_days`: it must be shorter than those days settings),
`time` (HH:MM, workspace timezone), `choice` (`options`), `tag` (`optional`, `prefill` = `{ template,
setting }` read from the newest automation made from that template, `needs_adder` = warn when no
automation's tag step adds it), `group` (a list, segment or tag), `form`, `stage` (`default_match` = a
stage name), `date_field` (`create_label` = the field used, and created, when left empty), `user`
(default `me` = whoever uses the template; nobody for an API key). `trigger: true` on a group, form or
stage setting: left empty, its `if_empty.to_finish` text blocks activation until the automation has a
start. An optional setting may carry `if_empty: { "to_finish": "…", "steps": ["ref"] }`: when left
empty, that text is listed to finish and those steps are created unfinished. `to_finish` entries are
`{ "text", "steps" }`; `{timezone}` and `{<setting key>}` in a text are filled in.

The draft stores `automations.template_key`, `template_settings` and `exit_rules` in the same INSERT
as the automation (migration `0151`), read for the pre-fills and the start check. Every email step and every step a "to finish" entry names is created
with `ready = 0` in its own INSERT (`createFromSpec`'s `unfinished` option), so a draft is never
ready for a moment.

Rules: no `webhook` action, no `notify` with typed addresses (team members only, by the `user`
setting), and every instruction to the author written as `[[EDIT ME: …]]`.

### Behaviour changes for existing automations

- A **"they reply"** event wait no longer counts an automatic reply (out of office) or a reply from
  another address, like the "Contact replies" trigger and the Replied rule. Live automations with such
  a wait now take "Timed out" for those contacts where they used to take "Did it": fewer false
  positives.
- The `[[EDIT ME: …]]` check reads the rendered text of an email (subject, preview text, body, A/B
  variant), so bold, a link or a non-breaking space inside the marker can't hide it, in any letter
  case. A contact reaching such an email is held there with the reason "An email still has an EDIT
  ME note" (one line on their path, shown on the automation like the other holds), released when the
  step is saved, and the pass fails after 24 hours of it.
- A new exit goal, **Tag is removed**, ends a pass once the contact no longer has the tag (taking
  the tag off brings their pass forward to the next heartbeat).
- The **Replies to an email** exit goal uses the same test as the "they reply" wait, the reply
  trigger and the Replied rule: an automatic reply or a reply from another address no longer ends
  the pass. That includes a reply from the contact's old address after their email changed, and
  from a plus alias (name+news@…) of their address: only their current address counts.
- Exit goals that name a tag ("Tag is added", "Tag is removed") are kept by the tag's id: renaming
  or merging the tag keeps them working (the name shown follows), a typo is refused when saving,
  and deleting the tag leaves the goal inert (never met), pauses the automation if it was active,
  labels it "goal tag deleted", shows a warning naming the tag, and the activation check reports
  it. Goals saved before this have only the name; it is looked up when they are checked.

### Data API, MCP and the assistant

- `GET /api/v1/automation-templates`: every template (key, name, summary, steps, what starts it, the
  settings schema). Read, read_write and `automations:draft` keys.
- `GET /api/v1/automation-templates/:key`: one template in full: about, after-on notes, needs, the
  flow in words, what is left to finish. What else a key sees depends on its scope:
  - `automations:draft`: only the template (its description and settings schema). Nothing of the
    install is read.
  - `read`: also this install's defaults and pickable `choices` per setting (lists, segments, tags,
    forms, stages, date fields, pre-filled tag names) and any "will not start" warnings. Not the team
    members: a team member setting shows `default: "me"` and no choices.
  - `read_write`: also the team members.
- `POST /api/v1/automation-templates/:key` `{ "settings": { … }, "name"?: "…" }` (`automations:draft`
  or read_write) → 201 with the draft, `created_tags`, `created_fields`, `to_finish`, `warnings` and
  `unfinished_steps`. Settings left out take their defaults. An unknown setting is refused (400,
  naming it). A value of the wrong type is refused, never coerced: days, hours and ids are whole
  numbers; tags, times, choices and date field keys are text. `null` or `""` = choose later for a
  picker. `"me"` for a team member means nobody for a key: it is then listed to finish.
- MCP: `list_automation_templates` (with `key`: one in full, through the same endpoint, so the key's
  scope decides what it shows) and `create_automation_from_template` (`automations:draft` keys).
- The assistant: `list_automation_templates` and `create_automation_from_template`. The approval card
  shows exactly what Approve creates, built from the settings asked for: the template, every
  setting's value, the tags and date fields it creates, the chosen list, form, stage and people, what
  starts it and each step with the real names, and what is left to finish.
