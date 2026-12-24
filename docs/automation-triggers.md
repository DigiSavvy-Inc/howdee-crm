# Start triggers and engagement signals (#808)

Part of the automations work in #804 (step 4 of 9). This page explains the start triggers added
in this step and what does and does not count as engagement. In the app, the same text is in
Help → Automations.

## The trigger picker

The trigger panel groups its choices under plain headings:

| Section | Choices |
| --- | --- |
| People | Manual, Subscription changes, Contact is added |
| Email activity | Opens an email, Clicks a link in an email, Contact replies |
| Site activity | Visits a page, Visits the site often |
| Forms | Form submitted |
| Tags and lists | Added to a list or segment, Tag is added, Tag is removed |
| Dates and fields | Field changes, Date arrives |
| Pipeline and scores | Company metric, Enters pipeline stage, Score changes |

"Tag is added" and "Added to a list or segment" are the same trigger as before (`list_added`),
shown as two plainer choices. Nothing about stored automations changes.

## New start triggers

All of them go through the same rules as every other start: the automation's contact conditions,
its re-entry setting, the one-running-pass rule and the limits on starts. Unsubscribed and archived
contacts are never started. While the automation is paused, a start is kept for **Enroll pending**.

### Contact is added

Starts once for each new contact. Choose where they came from, or leave it on **any way**:

- **A form**: a hosted form, or the form webhook (`/api/ingest`), double opt-in included.
- **An import**: a CSV import.
- **The API**: the Data API or the contact upsert API.
- **By hand**: Add contacts on the Contacts page.
- **An integration**: for example Luma event sign-ups.

A contact the in-app assistant creates is never started, whatever the choice, **any way**
included: the assistant never causes an enrollment.

New contacts are picked up by the heartbeat (once a minute), in batches of 500, and only once a
contact is at least a minute old, so the request that added it (an import adds lists and tags
after the contacts) has finished and the automation's contact conditions see them. A 5,000-row
import makes one pass per new contact, never two, however many minutes it takes. A contact who
already existed before the import is not "added". Contacts added before the automation was turned
on are not started (a resume from paused is not a new start). Someone added through double opt-in
starts when they confirm.

Contacts that were in the CRM before this change have no recorded way in, so a source filter never
matches them; "any way" does not matter for them either, since they are not new.

### Tag is removed

Starts when a chosen tag is taken off a contact who had it. Taking off a tag the contact did not
have starts nothing. It counts removals from the contact page, the bulk bar, the API, forms,
integrations and tag steps (with **Let this change start other automations** on). Deleting,
emptying or merging a tag on the Tags page does not count, and neither does the assistant removing a
tag.

### Contact replies

Starts when a reply arrives through reply capture (the reply address on our emails). Choose any
email, or one broadcast campaign or automation email. Three rules:

- **Automatic replies don't count.** Out of office, auto-responders and bounce notices (by their
  headers, the sender, and subjects like "Automatic reply") are stored but start nothing.
- **Only the contact's own address counts.** The reply must come from the contact's email address
  (upper and lower case don't matter). A reply forwarded from a colleague's address is still stored
  and shown in Conversations, but starts nothing.
- **A reply counts once.** A webhook delivered twice (the same inbound message id) is stored once and
  starts the automation once. If the first delivery was cut short before it finished (starting
  automations, forwarding to your inbox), the repeat finishes that work instead.

Replies synced from Gmail do not count.

### Field changes

Starts when a field really changes: the new value differs from the old one. It can watch a custom
field (defined, not archived; checked when you save and when you turn the automation on) or one of
the contact's own fields: **First name**, **Last name**, **Full name**, **Company** and **Phone**.
Email and the subscription status are not offered: they have their own triggers and rules.

Choose **any change**, **changes to** a value, or **is cleared**. "Changes to" compares trimmed
and not case-sensitive, and starts only when the old value was something else. Setting a field to
the value it already has starts nothing; neither does an import or a bulk edit that writes the same
value. A new contact's first values are not a change (use **Contact is added**). Changes from the
contact page, the API, forms, imports and integrations count; changes made by the assistant don't.
Renaming a company (on the company's page) rewrites the Company of its contacts but does not start
**Field changes** for them.

A big import or bulk write starts at most 2,000 contacts per automation in the same request; the
rest are started by the heartbeat (at most 2,000 a minute, shared fairly between automations),
each once. Before starting one, the heartbeat checks again: the trigger's settings must still match
the change, and the field must still hold the new value. So reverting a bad import, or editing the
trigger (any edit empties what was waiting), stops the rest. A paused automation keeps them waiting
until it is resumed. If starting them fails, the import itself still finishes (lists, tags, address
checks and company groups).

Changing what an existing trigger watches (another trigger type, another field, or for **Date
arrives** another field, before / after or every-year setting) makes it start over as if it had
just been turned on: nothing from before the change is started. Changing only the time of day or
the number of days keeps its history.

### Date arrives

Uses a date field on the contact (a custom field of type date, `YYYY-MM-DD`). Choose **on the day**,
**N days before** or **N days after**, a time of day in Settings → Timezone, and optionally
**every year** (birthdays, renewals; 29 February is the 28th in other years). The time of day is
required.

How it is checked:

- **Once a day, at its time.** At the chosen time each day the heartbeat starts everyone whose
  date is due then. One scan of the contacts per evaluation, in pages.
- **Late or down.** A heartbeat that runs late still starts them, once. After downtime it catches up
  every day it missed, up to 7 days back, as soon as it runs again. Dates older than that are not
  started, and the app log says so.
- **New dates are never late.** A date that is entered, imported or corrected after its day and time
  have passed starts nobody: an import of birthdays from three days ago sends nothing. A date entered
  today, after today's time, is picked up within 15 minutes (a date entered late in the evening is
  still started for that day if the check runs just after midnight).
- **Once per date.** A start is recorded per contact and per year (every year) or once (one time)
  before the contact is enrolled, so two heartbeats at the same moment never start anyone twice, and
  correcting the date after it fired never fires it again that year.
- **Daylight saving.** A time that doesn't exist on the day clocks go forward lands within the hour
  around it on the same day; a time that happens twice when clocks go back fires once.
- **Turning it on.** Dates that passed before the automation was turned on are not started.

The assistant setting a date field that such an automation watches asks for your approval first, and
says so: when that date comes, the contact can be started.

### Visits a page: any page

**Visits a page** can now match **any page**: leave the path out and pick "any page".

### Visits a page: which site (#853)

A **Visits a page** trigger names the site it watches, or **Any tracked site**, chosen on purpose.

- **More than one tracked site:** a new trigger starts with no site picked. Saving asks you to pick
  a site or **Any tracked site**; it never falls back to every site by itself.
- **One tracked site:** it is picked for you. You can still choose **Any tracked site**.
- **Triggers saved before this** without a site keep working exactly as before: they show as
  **Any tracked site**, with a hint that they match a visit on every tracked site.
- **Path only.** The pattern is the page path, such as `/pricing`. A pattern with a scheme or a
  host (`https://example.com/pricing`, `example.com/pricing`, `//example.com/pricing`,
  `www.example.com`) is refused: "Enter the path only, such as /pricing. Pick the site in the
  site list." A path such as `index.php/checkout`, `feed.xml` or `step:2` is a path and is
  kept. A trigger already stored with a host in its pattern keeps working. Saving the
  automation or its other triggers leaves it as it is when the save writes that trigger back
  with its id (the editor and a spec read and written back do; through the API, keep its `id`).
  On purpose, its site, match type and cooldown can still be changed while its path text stays
  the same. Changing the path text needs a path only.
- **Matching** compares the visit's site with the trigger's site exactly (the same tracking site).
  There is no host, substring or subdomain match. **Any tracked site** matches every site.
- The API, the MCP tools and the assistant are unchanged: leaving `site_id` (or `site`) out still
  means any tracked site, and a host in the path is refused there too.

### When a start trigger keeps failing

If the heartbeat's work for "Contact is added", "Date arrives" or the waiting "Field changes"
starts fails, it is tried again after 1, 5, 15 and then every 60 minutes, and nobody is lost: a
contact is only counted as started once their pass exists. After 5 failures in a row the automation
page shows a warning (Dismiss hides it); the next success clears it. A date trigger's check of newly
written dates keeps running even while its daily check is failing.

## Engagement: what counts

### Count only real people

Opens, clicks and page visits are sometimes made by software, not the person. The open, click and
visit triggers have one option, **Count only real people**, on by default:

- **Opens**: an open from Apple Mail Privacy Protection or a prefetching mail client (the pixel
  loads by itself, often within a minute of delivery) does not count.
- **Clicks**: a security scanner that follows every link in an email does not count. See the
  settle time below.
- **Visits**: a page view that comes right after a security scanner fetched the contact's email
  links (a scanner click in the last 2 minutes and no real click) does not count. Known bots,
  headless browsers and prefetches are never stored at all.

With the option off, every open, click or visit counts.

Triggers made before this change keep working as they did: a click, page visit or site activity
trigger reads as off until you tick it, and an open trigger keeps its auto-open setting, which is
the same switch. A new trigger has it on, also through the API, MCP and the assistant when they
leave it out. When a flow is saved again through the API (`PUT …/spec`) and a trigger keeps its id,
leaving `real_people` out keeps the stored value.

Email steps have the same option for **tag on open** and **tag on click** (`tag_real_people`). It is
on for new steps and off for steps made before this change, so they behave as they did.

### Click settle time

A scanner usually opens every link of an email within a few seconds. The first link it fetches
looks like a real click until the next ones arrive. So a click trigger (and tag on click) with
**Count only real people** on waits a short **settle time** before it acts: by default 2 minutes.
After the wait it acts only if the click was not judged a scanner's.

The settle time is set under **Settings → Automations**: 0 (no wait) or 2 to 30 minutes. A scanner
burst can take up to 2 minutes to be recognised, so 1 minute is not offered. 0 means a click acts at
once, and the first click of a scanner burst may still count. The wait is checked by the heartbeat,
so a real click acts between the settle time and about a minute after it.

A click waits only when something will act on it later: a live click trigger with **Count only real
people** on whose email choice takes that email (any email, that campaign or that step), or that
email's tag on click with its step's option on. The heartbeat takes at most 100 waiting clicks
at a time, acts on each, and only then lets it go; if acting fails, the click is taken again a few
minutes later (adding a tag or starting a pass twice changes nothing). Clicks still waiting after a
day are dropped, and the app log says how many.

### What does not count, ever

- Clicks on our own unsubscribe link.
- Clicks judged as a security scanner (`scanner_click`).
- Page views from bots, headless browsers or prefetches, and from contacts who opted out of
  tracking or sent Do Not Track.

## Replied condition

Branches, waits and contact conditions can test **Replied**: the contact has (or has not) replied
to any of our emails, ever or in the last N days. It reads captured replies with the trigger's
rules: automatic replies and replies from another address don't count.

## Where else these work

The new triggers work in the whole-flow spec (`triggers[]` with `type` `contact_added` with
`added_via`, `tag_removed` with `list_id` = the tag's id, `replied` with `email`, `field_changed`
with `field` and `to`, `date_arrives` with `field`, `relation`, `days`, `time`, `yearly`),
Duplicate, the Data API, the MCP tools, the assistant's `build_automation`, Simulate, the
activation checks and the contact's timeline ("Started by: …"). The click, visit and site activity
triggers take `real_people` (true / false); the open trigger keeps `ignore_proxy_opens`, and
`real_people` sets it. Email steps take `tag_real_people`.
