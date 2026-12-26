# First-time use: no lost work, no dead ends (#891)

On 2026-12-25 every page was used as a first-time marketer would, on a wide screen and on a phone
(390px), for eight jobs from start to finish. These are the changes that came out of it. Each one is
a place where work was lost, a page contradicted itself, or a step led nowhere.

## Unsaved changes ask before they are lost

Compose, an email or web template (`/templates/<id>`) and a hosted page (`/pages/<id>`) now ask
"You have unsaved changes. Leave this page and lose them?" when you leave with changes: a link or
Back inside the app asks in the page, closing the tab or typing another address gets the browser's
own question. The forms builder and the automation editor already did this.

Nothing is asked when nothing changed, right after Save, after Save draft, after Send or Schedule,
or after Delete. The editor tidies the blocks it loads; that never counts as a change. Anything you
type while a save is still on its way counts as a new change, and so does anything typed before the
editor has finished loading. A save that was refused, or that found you signed out, keeps the question.

**A save that gets no answer keeps your work (#904).** If the connection drops while Save draft
(Compose) or Save (a template or a hosted page) is on its way, or the server fails to answer, you
stay on the page with everything you typed, and it says "Not saved: the server could not be reached
or did not answer. Your work is still on this page. Press Save draft again." (Save, on a template or
page). Compose says it under the Save draft button. Press it again when you are back online. A second
Save draft after such a failure updates the same draft: if the first one did reach the server, you
never end up with two copies. If someone scheduled, sent or deleted that draft in the meantime, the
save is refused and says so. A refusal (a missing subject, no permission) shows as it always did.
Should the first save reach the server late, after a newer one, the newer one stays (#907).

If you press Send or Schedule instead of Save draft after such a failure, the email goes out as its
own campaign. Look under Campaigns for a leftover draft of it and delete it.

Send, Schedule and Send test work as before: when one of those gets no answer, the error page
shows. Staying on the page could let you press it again while the first one may already have gone
out. Open Campaigns to see whether it was sent or scheduled.

## The tour

The tour shows plain text. One step showed the HTML tags around "New campaign".

## Contacts

- **Overview tiles stay inside the filter.** A tile adds its own conditions to the page's filter. It
  used to replace the filter's own value: "Hot, no pipeline card" on a page filtered to Warm counted
  hot contacts the page doesn't show. Now the two are joined: a tile keeps the narrower of the two,
  and a tile that can't match together with the filter shows 0 and no link. The same goes for "In
  pipeline" (a stage in the filter stays), "Hot contacts with no company", a status you picked, and
  the day counts (the shorter period wins). With archived contacts shown, "Active" is a status you
  picked too. The one exception: with no status picked, Contacts hides
  unsubscribed people, and "Unsubscribed in period" still counts them.
- **Several tiers at once.** The tier filter takes more than one tier: `tier=cool,cold`. The chip
  reads "Tier: Cool or Cold" and the Filters panel keeps the choice. Save as segment saves such a
  filter as a hand-picked snapshot, because segment rules can't say "either of".
- **An import says first who came in unsubscribed, and why.** The result starts with, for example,
  "3 new contacts came in unsubscribed: 2 have no mail server or a throwaway address, 1 was
  unsubscribed before. Nothing is sent to them." Each contact is counted once, under the first
  reason that applies (no mail server, then unsubscribed before, then the file's Subscribed column).
- **Adding by hand treats an address with no mail server like an import does.** "No mail server" means
  the domain has no mail record and no server address either (IPv4 or IPv6). When the check fails or
  takes too long nobody is unsubscribed for it. A new address
  whose domain has no mail server, or a throwaway address, is added unsubscribed and tagged
  `hygiene:invalid`. Before, adding by hand added it subscribed. Existing contacts keep their status
  either way.
- **After adding someone who is kept unsubscribed, the result links to them** (up to 10, then "and N
  more"), because Contacts hides unsubscribed people. That includes someone who was already in the
  CRM and unsubscribed: "1 was already in the CRM and unsubscribed, and stays unsubscribed."
- **The import preview counts new and existing contacts apart:** "40 new, 12 already in the CRM
  (they keep their status)".
- Counts read "1 was" and "3 were".
- **Resubscribe on the "Subscribed again after opting out" list** records that those people agreed
  to come back. They are subscribed already, so the result says "Recorded that 2 people agreed to be
  subscribed again (already subscribed, so nothing else changed)" instead of "Resubscribed 0".

## Segments and groups

- **New segment on the Segments page asks "By rules" or "By hand"** and opens the new segment: with
  its rule editor open for By rules, ready to import into or tick contacts for By hand. (Contacts' own
  New segment already asked.)
- **A segment page says its rules in words** while the editor is closed: "Everyone who matches all
  of:" and one line per condition, such as "has tag “vip”" or "opened an email in the last 30 days".
- **With the rules open**, a segment whose rules use something deleted (a company, say) still says
  that campaigns sending to it are held and automations using it are paused.
- **Email this group.** A list, segment or tag page has an **Email this group** button at the top. It
  opens Compose with that group chosen as the audience, as a new unsaved campaign. It sends nothing,
  saves nothing and schedules nothing: you review it and send from Compose. A tag can't be an
  audience; Compose then says so and how to make a segment from it. An archived group, or a segment
  whose rules use something deleted, shows why it can't be emailed instead of the button.
- **After "Saved dynamic segment"** on Contacts, the message links **Email this group** too.
- **On the Business review**, the Needs attention card that opens a segment says that segment can't
  be emailed until its rules are fixed.

## Business review

"30 of 139 subscribers are cool or cold today" used to open the cold contacts only (9). Its next step
is now **See cool and cold subscribers** (`/contacts?status=subscribed&tier=cool,cold`), the very
people the number counts, and **Save them as a segment**.

## Pipeline

- **Mark won asks for the value** when the deal has none: "What is this deal worth?", with **Skip, no
  value** to go on without one (add it later with Edit). The same question comes when a card without
  a value is dragged into a won stage, moved there from its menu ("Move to"), or picked in the list. A
  card that already has a value is marked won at once. On a contact's page Mark won, and Move to a won
  stage, have an optional value box beside them. The value is saved before the move, so an automation
  that starts from the won stage sees it. If the move then fails, the message says that the value was
  saved and the deal was not moved. Skipping leaves the deal without a value, never at 0.
- **The result says who was won:** "Won: Ann Lee. The value is saved." or "Won: Ann Lee. No value
  yet: add one with Edit when you know it." It never repeats the amount.
- **The Pipeline header counts open deals only:** "12 open deals · $48,000". Won and lost cards and
  archived contacts' cards stay on the board but are not counted, the same rule as the Dashboard's
  Pipeline tile. The board's owner, search and quick filters apply; with none set the header equals
  the Dashboard.

## Sign in

The username box on the sign-in page takes the email address too ("Username or email"), also for
someone whose username is a GitHub login. A wrong username, a wrong email address and a wrong
password all get the same answer. Failed tries count under the person's username whichever one is
typed, so the email address gives no extra tries; the lockout rules are unchanged.

## Forms

A submission whose contact was kept unsubscribed says so in the Submissions table, under its status,
for example "Kept unsubscribed: no consent was given on the form." It used to show only on hover.

## Assistant

A waiting assistant card (one that asks you to Approve) can be cancelled even when no model key is
set, the assistant is switched off for you, or a spending cap is reached. The card says Cancelled and
nothing was changed; the assistant doesn't answer, since it can't run.

## Settings

- **Setup checks the encryption key for saved tokens** (`MAIL_TOKEN_KEY`) the way Settings →
  Integrations does: it must be a usable key (32 random bytes, base64url), not only set. A key that
  is set but can't be used is listed as needing attention. The key is never shown.
- **Settings → Domain:** pressing Clear and then Cancel in the question leaves the buttons working.
  Before, they stayed disabled until the page was reloaded.

## Automations

After **Retry emails that may have been sent**, the message no longer counts ordinary failed passes
as "still failed": that button leaves them alone (Retry all failed handles them). It counts only the
may-have-been-sent passes it couldn't retry.

## Behind the scenes

- The Groups pages count "left out by N campaigns" from each group's own audience rows instead of
  scanning every campaign once per group. The numbers are the same.
- The forms test also catches an enhanced form whose submit function asks and returns without
  `cancel()`, work (such as a busy flag) after `cancel()`, spread props on an enhanced form, and
  `onsubmit` on a form using an action that wraps `enhance`.

# First-time use: what each page is for (#892)

The aim: someone new to the app knows within a few seconds what a page is for and what to do
next. Nothing here changes a figure, a send, an automation or who can see what. It only changes
how things are shown and worded.

## Contacts

- **The table comes first.** The Overview above the table now opens as one row of tiles (the
  first four in your workspace mode's order; in Email mode Active contacts, Subscribed, New in
  period, Unsubscribed in period). **Show charts and
  activity** under the tiles opens the rest (more tiles, Growth, By source, By list, Engagement
  mix, Needs attention and the Activity feed). The app remembers your choice in this browser.
- **Active contacts** is the first tile: subscribed contacts plus people still confirming their
  sign-up, not archived. When unsubscribed or archived contacts are hidden, the tile says how
  many ("12 hidden: unsubscribed or archived"). With a search or filter on, the tile is
  **Contacts**, "matching the filter".
- **New in period** says the window it counts ("added in the last 30 days, since 2026-11-26
  (UTC)"). The **Growth** chart says its own: "Added since 2026-11-23, by week." The chart groups by
  whole days, weeks or months in the account's time zone, so its first bar can start a few days
  before the tile's date and the bars can add up to a different number; the line under its title
  says so. Neither figure changed.
- **The Growth chart's Unsubscribed line counts the people "Unsubscribed in period" counts (#895).**
  It used to count only the contacts the table shows, and with no status picked the table hides
  unsubscribed people, so the tile could read 1 while the chart read 0. Both now count everyone
  matching the page's other filters who unsubscribed, whatever their status today, each person once:
  someone who left, came back and left again is on the day they last left. Archived contacts are out
  of both unless the page shows them. The Added line
  still counts the contacts the table shows, like "New in period", and
  the card says so. The chart's days are still your
  time zone's and the tile's UTC days, as above.
- On a list, segment or tag page, **Contacts** stays highlighted in the menu.
- **Lists**, **Segments** and **Tags** each say in one sentence what they are, at the top of
  their page and in the empty state:
  - A list is people you imported or added together, such as a newsletter audience.
  - A segment is a group you build, by hand or from rules, to send to or look at.
  - A tag is a short label on a contact, such as "customer" or "met at event".

- A segment's own page: while you build its rules, a condition that isn't filled in yet only
  asks you to finish it; the exact problem shows once, when you save.
- **Compose**: a segment whose rules use something deleted is marked "broken" in the audience
  picker (a send to it is held anyway).

## One word for a rule-based group

A segment whose members come from rules is a **Dynamic segment** everywhere: the chip, the
segment page header, Save as segment on Contacts and on reports. ("Live" and "Auto-updating"
are gone.) A segment you fill by hand is a **Standard** segment.

## Automations

- The summary strip at the top of an automation (Starts when, Enrollments, Activity) uses body
  text size and normal contrast, so it can be read at a glance.
- Choosing a trigger type in the trigger drawer scrolls that trigger's settings into view. The
  drawer's **Save** and **Cancel** stay at the bottom of the drawer while you scroll, for the
  trigger and for every step.
- A draft automation that already has steps and a trigger no longer says "Add steps and a
  trigger"; it says they are in place and to activate it. With steps and no trigger it says to
  add a trigger or enroll people by hand.

## Pipeline

- **Pipeline by stage** (Reports, Pipeline folder) lists the stages in the board's order, so it
  reads like a funnel. A builder report grouped by stage uses the same order unless you sort it.
- In the stage editor, the colour dots wrap inside their card on a phone.

## Times

The contact and campaign pages show times in the account's time zone (Settings → Timezone), as
`YYYY-MM-DD HH:MM`, like the rest of the app: the activity, the cards and the tooltips on them, and a
campaign's newsletter archive version. They used to say UTC. Only the display changed: what is
stored, scheduled or sent is the same moment.

## Reports

- **Compared with the earlier period**: the "previous period" and "change" columns are hidden
  until you switch on **Show the comparison** above the table. The summary line above the table
  still says how the period compares. The CSV export always has every column.
- **The answer comes first.** A report starts with one plain sentence that states its result, for
  example "“Form” has the most won deals: 4 (40% of all won)." It is worked out from the rows on the
  page, so it can't disagree with them. A report with no single honest answer shows no sentence.
  The rules are in [reports.md](reports.md) → The sentence at the top.
- **Revenue by first touch** lists each source once. A source with several rows (Form, split by
  each form) is one line with its totals; click it to see its rows. The totals are the same, and
  the CSV, the API and the assistant still list every row.
- How the numbers are worked out is under **How these are calculated**, below the table.
- The Reports page keeps its search and folder when you come back with the browser's Back
  button.

## Plain words on everyday pages

Technical names (secret names, configuration keys, HTTP status codes) stay on the setup pages
(Settings → Setup, Settings → Sending and the first-run page). Everyday pages say what it means
and who can fix it:

- Dashboard, background clock stopped: "The app's background clock looks stopped. ... Scheduled
  sends, automation emails and background jobs are not running. An admin can check it in Settings →
  Setup."
- Company and contact pages: "No Timing project linked yet." (Admins link one under Manage
  integrations.)
- Settings → Reply forwarding: the sender of forwarded replies is described in words, not by
  variable name. When reply capture isn't set up, the page points to Settings → Setup, which has the
  steps.
- Campaign and contact pages say "within about a minute" instead of "on the next heartbeat".
- Forms and Pages lists: "Drafts are not visible to the public."
- The first-run setup page says where the setup token comes from: the setup link the install
  printed (it fills the box for you), or the `SETUP_TOKEN` value you set in Cloudflare.

## Setup on the Dashboard

The Dashboard notice no longer gives a number (it could differ from Settings → Setup, which also
checks the sending provider). It says "Setup isn't finished" and links to Settings → Setup, which
has the full list and the count.

## New accounts

A brand new install (no contacts and no campaigns yet) gets:

- **Lead score** bands that don't reuse the engagement tier words: Sales-ready (50 and up),
  Interested (20 and up), Aware (1 and up). Existing installs keep their bands as they are.
- A plain, unbranded starter email template, **Simple letter**: "Hi {{first_name}},",
  your email content, and a short sign-off, in the neutral colours. Nothing in it has to be replaced
  before it can be sent.

# First-time use: deletes ask first (#905)

A browser check of the release found deletes that acted on one click, with no question and no
undo, and a few small faults. No migration; nothing here sends, schedules, activates or enrolls.

## Deleting asks first

Every delete that can't be undone now asks before anything is posted, and the question names what
is being deleted and what stops working. Cancel posts nothing.

- **Delete template** (on the template's page, and Delete on the Templates list): "Delete the
  template “Monthly newsletter”? This can't be undone." Then what uses it:
  - drafts that started from it: "2 drafts use it. They keep their text but lose this design." A
    draft is put together with its template when it is sent. A **raw HTML template** is the whole
    email, so there the question says "2 drafts use it. They are left without their content: this
    template is the whole email." (#907);
  - scheduled campaigns: "1 scheduled campaign uses it. It still goes out with this design, unless
    you take it back to draft." Its email was put together when it was scheduled. For a raw HTML
    template it goes on: "A campaign taken back to draft has no content left.";
  - for a web template, the newsletter archive: "The newsletter archive uses it: it goes back to the
    built-in design."

  Automations and forms don't use templates, so none are named. A newsletter issue that was sent from
  a raw HTML template still shows in the archive as it was sent (it used to show only the template's
  name once the template was gone).
- **Delete page** (on the page's own screen, and Delete on the Pages list): "Delete the page “How
  you got on this list”? This can't be undone." A published page adds "It is published: its
  address /p/how-you-got-on-this-list stops working. Any link to it, in an email already sent or on
  a website, will show a not found page." Someone who opened it in the last five minutes may still
  see it from their browser's own copy.
- **Delete an automation** (the ⋯ menu on an automation): "Delete the automation “Welcome
  series”? Its steps and enrollment history go with it. This can't be undone." With people in it:
  "12 contacts are in it now and leave it." The app still refuses once the automation has sent an
  email; pause it instead.
- **Revoke a webhook key** (Settings → Webhooks): forms and tools that post to its address stop
  working. (Revoking a Data API key already asked.)
- **Delete permanently** on a revoked Data API key (Settings → API) and a revoked webhook key
  (Settings → Webhooks) ask first. The key already stopped working when it was revoked; deleting
  removes it from the list for good.
- **Remove from the pipeline** (the card's menu on the board, and Remove on a contact's Pipeline
  card) asks first: the card's value, note and next step are removed. The history is kept.
- **Remove a field from a contact** asks first: its value is deleted.
- **Remove a secret saved in the app** (the Postmark, account and Resend secrets under Settings →
  Sending, the assistant's keys, an integration's token, the newsletter archive's proxy secret). A
  saved secret is never shown again, so the question says that, and what the app uses without it.
- **Remove a logo or a colour** (Settings → Branding, Settings → Brand kit) and **Remove signature**
  ask first.

Deletes that already asked, or that offer Undo, are unchanged. A test (`tests/delete-asks-905.test.ts`)
scans every page for anything that takes something away (forms, a second button in a form, requests
made in code) and fails when it neither asks (through `$lib/confirmed`, `confirm()` or a dialog that is
the question) nor is on its short list of things put back in one step on the same page: a tag taken
off a contact or an automation, an issue taken out of the newsletter archive (Publish again brings it
back at the same address), a person taken off the weekly review email, and settings that go back to
their defaults or empty one address.

## Pipeline

- **The contact page says who was won** after Mark won (or a move into a won stage): "Won: Ann
  Lee. The value is saved." or "Won: Ann Lee. No value yet: add one with Edit when you know it.",
  the board's message, never the amount. Other pipeline actions on that card say what happened
  too ("Moved.", "Saved.", "Removed from the pipeline.").
- **A column's count and total match the header.** An archived contact's card stays on the board,
  now marked **Archived**, but it is left out of its column's count and total, as it already was
  from the header and the weighted value. Won and lost columns follow the same rule. The card can
  still be moved, dragged, edited and removed.

## Reports

The sentence at the top of a report, and the Business review, say "an" before a figure read with a vowel sound: "an 80%
open rate", "an 85% win rate", "an 8% click rate", "an 11% open rate", "an 18% win rate". Other
figures keep "a": "a 40% win rate".

# One page, one draft (#907)

Compose read the draft once, when it opened. When the address changed to another draft in the same
tab (the assistant's "Open in composer", a search result, or Back held down to jump over a page), the
page kept the first draft's text and audience but saved, scheduled and sent them as the second one.
No migration; nothing here sends, schedules, activates or enrolls by itself.

## Compose shows the draft in its address

- **Another draft, another page.** When the address names another draft, or a new email, Compose
  starts again with that draft's own subject, text, audience and settings. The same goes for a link
  that fills something in (Email this group, a suggestion).
- **It asks first.** With unsaved changes, the same question as for any other page comes up: "You have
  unsaved changes. Leave this page and lose them?" Cancel keeps the draft and what you typed.
- **Saving never starts the page again.** After the first save of a new email, a refused save or a
  save that got no answer, everything on the page stays as it is, also what you typed while the save
  was on its way.
- **Save, then Back, then New.** Going back to New campaign after a first save gives an empty email.
  It used to show the saved text again, and saving that made a second copy.
- **An answer that comes late is for the page that asked.** If you moved to another draft while a save
  was on its way, its answer changes nothing on the draft you are looking at.
- **A send that gets no answer after you moved on** leaves the page you are on, and what you typed there,
  alone. A line at the top names the email and says that the app doesn't know whether it was sent (or
  scheduled), with a link to where to look. It has no button that sends again. When the email itself is
  still open, the error page shows, as before.
- **A send that is refused after you moved on** says so in the same place: "Not sent: your send of
  “March news” was refused.", the reason, and a link to the draft ("Not scheduled", "Test not sent").
  The same goes for a Send test, and when you were signed out in the meantime. A send that worked shows
  its campaign page, as before.
- **An automation's trigger Save** has up to three parts: the trigger, the re-entry setting and the
  topic. When one fails after you left the page, the line says which part was not saved and why, what
  was saved before it and what was not tried.
- **New campaign pressed while a first save is finishing** gives an empty email. If you typed something
  after pressing Save draft, it asks first.
- **A draft that is no longer a draft** (sent, scheduled or deleted) opens as an empty email, and the
  page says so.
- **A draft whose template was deleted** says so. A scheduled campaign made from a raw HTML template
  and taken back to draft after the template was deleted opens empty. It used to show, and could
  send, the words "[HTML template: name]". A draft where those words were already saved as text is
  stopped by the pre-send checks: see `docs/campaign-sending.md`.

The server checks this as well: see `docs/campaign-sending.md`, One draft's content never goes out as
another.

## The same for every page that shows one record

Templates, hosted pages, forms, automations, lists and segments, scores, assistant skills, contacts,
companies, campaigns, archive versions and reports start again when the address changes to another
record in the same tab. On most of these the editor kept the first record's fields, so Save wrote them
over the second one; for a segment that was its rules, which decide who gets an email.

**Publish** on a form saves first and then publishes. Leaving for another form in between no longer
publishes that other one: nothing is published. The Save of an automation's trigger settings goes to
the automation it was pressed on in the same way.

Save on a template and on a hosted page also says which one its content was loaded from. When that is
not the one being saved, the save is refused, nothing is written and your work stays on the page. A
page that was open since before this change can't say it: the save goes through when its name (a
template, and no other template has that name) or its address (a hosted page) is still the saved one.
Otherwise it is refused and says what to do.
