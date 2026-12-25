# Reports

Reports turn contacts, companies, campaigns, segments, pipeline cards and site pages into a table,
a bar or line chart, or a row of summary numbers. Build your own at **Reports → New report**, or
open one of the built-in reports in the library.

This page covers two things added in #827: the **question** each report answers, and
**comparing to the previous period**; the built-in reports added in #833 for forms,
automations, unsubscribes and links; and the pipeline and money reports added in #834. The rest of Reports is described in the in-app
Help (Help → Reports) and, for developers, in `CLAUDE.md` → Reports.

## The question a report answers

Every built-in report has a short question in plain words, for example "Which campaigns earned
the most clicks?". It shows:

- on the Reports home page, under the report's name in the library and on its pinned card;
- at the top of the report, under its title.

A saved report may have its own question. In the builder, fill in **Question this report
answers** (optional, up to 160 characters). It is saved with the report. Leave it blank and
nothing is shown.

## Compare to the previous period

A number on its own says little. With comparison on, a report also runs for the previous
window and shows, for each number that belongs to the period, its previous value and the
change. Numbers that don't belong to a period are never given a change: the report lists them
as **Not compared**, each with a one-line reason.

### Turning it on

- **In the builder:** tick **Compare to previous period**, next to Time range. Under it the
  builder shows the previous window's dates (UTC) and which of your chosen numbers will be
  compared, and why the others won't. The box is off for every report that doesn't set it, so
  saved reports work as before.
- **On a built-in report:** use **Compare to** (Previous period / No comparison) above the
  results, then **Update**.

It needs a time range. It is not offered for **All time** or the **Default** range, and not for
segment reports (they have no time range). Picking All time turns it off. A built-in report
that doesn't offer it says so when asked for one (for example through the API).

### What "previous period" means

All times are UTC, like the rest of Reports' ranges. Both periods come from one clock reading.

- **Not grouped by time** (a table by source, page or stage, a list of records): the previous
  window has the same length and ends one second before this one starts. Last 30 days is
  compared with the 30 days before them; 1 to 30 April is compared with the 30 days before,
  2 to 31 March.
- **Grouped by week:** the window is moved back by whole weeks, so every week lines up with a
  whole week: by 7 days for Last 7 days, 28 days for Last 30 days, 84 days for Last 90 days and
  364 days (52 weeks) for Last 12 months. Each week is compared with the week that many weeks
  earlier. Because 30 days is not a whole number of weeks, the two windows can share a few
  days. Each compared pair is two different weeks the same number of weeks apart, so no
  compared pair counts a day twice; a week that holds shared days in one window is partial in
  the other and gets no change (below).
- **Grouped by month:** the window is moved back by whole calendar months (its length in months,
  rounded, at least one), so each month is compared with a calendar month. A window of whole
  months (starting on the 1st and ending on a month's last day) is compared with whole months:
  1 to 30 April with the whole of March, 1 to 28 February with the whole of January. Those can
  differ in length (30 and 31 days), and the report says so. A window that doesn't start on the
  1st is moved back by the same number of months, day for day.
- **A custom range that ends in the future** is cut off at now, and the previous window is sized
  from what is left, so a part-finished period is never set against a whole one. The report
  says so above the results.

The line above the results names both periods in plain dates (UTC, both ends included). A
preset says its own length: "Compared with the 90 days before: 25 Jun to 23 Sep 2026. This
period: 23 Sep to 22 Dec 2026." (or "an earlier 90 days" when the windows were moved back by
whole weeks or months, followed by the sentence saying how). A custom range of whole days shows
dates only: "Compared with 1 to 31 Mar 2026. This period: 1 to 30 Apr 2026." Only a custom range
that doesn't cover whole days shows times, with "UTC". The extra sentences (moved back by whole
weeks, periods of different length, cut off at now) follow. The CSV's trailing rows use the same
line; the API's `current` and `previous` keep the exact `from` and `to` times.

Which date a row is placed by is the same as for the time range itself: when a contact was
created, when a campaign was sent, when a card entered its stage, when a page was viewed, when a
stage move happened.

### Partial weeks and months

A week or month that isn't wholly inside its window in either period (the week still in
progress, or the first few days of a window that starts mid-week) is **partial**. It keeps its
value and its previous value, but its change reads **Partial** and no percentage is given:
setting three days against seven would read as a fall that never happened.

### What is compared and what is not

A report's range picks which rows are in it. Some numbers are then measured inside that range,
and some are not. Only the first kind is compared.

| Report | Compared | Not compared, and why |
| --- | --- | --- |
| Contacts (rows = contacts created in the range) | Contacts (how many) and the row count, ungrouped or grouped by source or by created week or month, with filters only on source or on the created date before or after a fixed date; Site visits (page views in the range) under the same conditions, and only while the previous period is inside the site-data limit | Grouped by tag, list, company, engagement tier, pipeline stage or a custom field ("Groups show where people stand today, not where they stood then."); filtered by anything else, subscription included ("The filters pick people by where they stand today, not where they stood then."); "created within N days" ("A filter counted back from today ("within N days") stays fixed to today, so it cuts each period differently."); with a minimum-sends threshold ("The minimum-sends threshold counts sends over all time, not where people stood then."); Sent, Delivered, Opens, Unique opens, Clicks, Replies (running totals over all time); Open rate, Click rate (over each contact's whole history); Engagement score and Pipeline value (as they stand today); Days since engagement (counted back from today) |
| Companies (rows = companies created in the range) | The row count (how many companies), with no filter other than the company name | Opens, Clicks ("Counts only contacts linked to the company and not archived today, so earlier activity by people who left is missing."); Contacts, Avg and median open rate, Pipeline value (as they stand today); Hours (Timing totals counted back from today); GitHub issues and billing (as of the last sync); everything when filtered by contacts or a company metric (present-day filter reason) |
| Campaigns (rows = campaigns sent in the range) | Every number, with no contact filter and no "sent within N days" filter | Everything when filtered by the contacts they went to (those are read as they are today: present-day filter reason) or by "sent within N days" (relative filter reason) |
| Pipeline (rows = cards that entered their stage in the range) | Nothing | Moves, Won, Lost ("Rows are cards as they stand today, so an earlier period can't be rebuilt here. Use the Pipeline movement report to compare periods."); Cards (only cards still where they landed); Avg days in stage (counted back from today); Value (as it stands today) |
| Site pages | Views, Unique contacts, with no contact filter, while the previous period is inside the site-data limit | Everything when the previous period starts more than 180 days ago ("Site visits are kept for 180 days, so the earlier period is incomplete."), or when filtered by contacts (present-day filter reason) |
| Segments | Not offered | No time range |

**Campaigns are a cohort comparison.** A campaign's opens, clicks and rates are its lifetime
figures, and the range picks which campaigns are in the report by when they were sent. So the
comparison is "campaigns sent in this period" against "campaigns sent in the period before":
fair, as long as the newest campaigns have had time to collect their opens. When this period
holds a campaign sent in the last 3 days, the report says **Recent sends are still collecting
opens and clicks**: its numbers will still rise.

**Contacts are counted the same way in both periods.** With comparison on, a contacts report
counts everyone created in each window who still exists, including people who have since
unsubscribed or been archived, in both periods, and says so: "Counts everyone who joined in each
period, including people who have since unsubscribed or been archived." Counting today's
audience instead would drop everyone who left after joining, and more of them from the older
period, so growth would look higher than it was. The current number can therefore be higher
than the same report without comparison. This happens only when a contacts number is actually
compared; a report whose numbers can't be compared keeps today's active audience. A filter on
subscription is today's state, so a report that uses one is not compared.

The **Save contacts as** panel always takes today's active contacts. When the compared table
counts everyone who joined, the panel says so next to its actions and gives the count it would
save; unsubscribed and archived people are never saved into a segment or list this way.

**Site data is kept for 180 days.** Page views older than that are deleted nightly (and a contact
with more than 5,000 loses the oldest first). The prune counts 180 days back from when it runs, so
everything since now minus 180 days is always there. When the previous period starts more than a
minute before that (Last 90 days' previous period starts one second before it, so it is
compared; Last 12 months' is not), page views and site visits are not compared.

If none of a report's numbers can be compared, the report says so first, with no "Compared with"
line, instead of showing empty
columns.

### How the change is shown

- **Counts** (contacts, opens, views, moves, sent) show the change in **percent**: 40 to 50 is
  **+25%**.
- **Rates** (open rate, click rate, bounce rate) show the change in **percentage points**:
  20% to 23% is **+3 pts**, not +15%.
- When the previous value is **0** and the current one isn't, the change reads **New** (summary
  numbers: "None in the earlier period"), never a misleading 100% or a division by zero. 0 to 0
  is 0%. A previous period that ran in full and found nothing is a real 0.
- When a rate had nothing to divide by then (nothing sent), the change reads **No earlier
  data**.
- **Partial** marks a week or month that isn't whole in one of the periods (above).
- **n/a** means the previous value isn't known (below).

Each number knows which direction is good. More opens is better; a higher bounce, unsubscribe
or complaint rate, more rejected sends or more lost deals is worse. Hours tracked and open GitHub
issues have no good direction. In tables the change cell shows the word "better" or "worse"
next to the change, as well as the colour; summary numbers say it in words ("Up 3 pts from 20% the period
before (worse)").

### Per report shape

- **Table or bar, grouped by something other than time** (source, page, stage, referrer): rows
  are matched by their group, and each compared number gets a **previous period** and a
  **change** column. The previous values are read for exactly this period's groups, so a page
  that ranked 80th now and 120th before still gets its real previous value, even with a row
  limit of 100. Comparison is offered only where a group's previous value can be rebuilt (source,
  page, referrer, UTM, country, and the Pipeline movement stages), so a group missing from a
  previous period that ran in full truly had none: it counts as 0 there (a rate is blank).
  A group that only appears in the previous period is listed under the table as "Only in the
  previous period", but only when neither period was cut by the row limit; otherwise that list
  would be guesswork. If the previous values can't be read in full, the missing ones read
  **n/a**, never 0 or New.
- **Grouped by week or month:** buckets are matched by position on the aligned windows above. A
  **line chart** draws the previous period as a second, muted dashed line.
- **Summary numbers** (stat chart) grouped by something: the change sits under each number.
- **A list of records** (one row per campaign or contact, no grouping, including a stat chart
  with no grouping): the rows of the two periods are different records, so the comparison is a
  summary above the table: how many rows, the totals of the counts, and rates pooled over the
  rows (summed opens or clicks over summed sent when those columns are in the report, else each
  row's rate weighted by its sent). Values per row (an engagement score, days in stage, a
  stage-wide move count) aren't added up and are listed as not compared. When either period has
  more rows than the report shows, only the row count is compared, because the totals would be
  of the rows shown.

### Built-in reports

Comparison is **on by default** for these, whose numbers belong to the period:

- Campaign performance (cohort of campaigns sent, summary above the table, recent-sends note)
- New contacts by week (52 weeks earlier, as a muted line)
- New contacts by source
- Top pages
- Traffic sources
- Pipeline movement (Value is not compared: it is the cards' value today)
- Win rate, Stage conversion and Lost reasons (see "Pipeline and money reports" below)
- Invoiced and paid by month (by calendar month, one currency at a time)
- Form results and Form submissions by source (#833; Held now is not compared, and nothing is
  when the earlier period reaches past what a form keeps)
- Automation results and Automation step drop-off (#833; In it now is not compared, and a restart
  automation's starts, restarts and path counts are not compared past the 30-day prune)
- Unsubscribe reasons (#833; more unsubscribes, bounces and spam complaints is worse)
- Revenue by first touch and Revenue by last touch (#871; the value columns are not compared)

New contacts by week and by source count every contact created in the range that still exists,
including those who unsubscribed or were archived since; otherwise the older period would lose
everyone who left after joining. The Contacts page's **New in period** tile counts active contacts
only, so it can read lower than these reports. Because a saved report counts this way only with
comparison on, these two can't be duplicated.

Pipeline movement matches rows by stage, even after a rename. For a lost stage, fewer moves is
better.

It is **not offered** where it has no meaning or the report isn't a time window: Campaign
comparison (the last 10 campaigns), Open & click rate trend (already 12 months of weeks),
Automation email performance, Link clicks (#833, below), Best send times (heatmap), every contact list (most and least
active, below an open-rate threshold, clients not opening, never opened, going cold), Engagement
tier mix, the scoring reports, Breakdown by custom field, High-intent visitors, Visiting but not
opening, Segment health, List and segment growth, Pipeline by stage, Stage aging, the client
reports, and the "as of today" pipeline and money reports: Pipeline forecast, Deals by owner, Next
steps due, Pipeline value over time and Money owed. With **All time** picked, a built-in that offers it says there is no earlier period.

Pinned cards on the Reports home page show this period only; open the report to see the
comparison. Pins are shared: only an admin can pin, unpin or change the pin of an admin-only
built-in or of Pipeline value over time (a member's copy of that pin shows deal counts), and the
server refuses a member's request to. A pinned report a member may not run (a saved report naming
admin-only columns, or a built-in they can't open) is left off their Reports home, never shown as
an "Admins only" card.

### Who sees what

Comparison never shows more than the report does. Hours, billing and pipeline value stay
admin-only in both periods: a member, or an API key, that can't run the report can't run its
comparison either.

### Export, API and the assistant

- **Export CSV** adds, after the report's own columns, "<metric>, previous period" and
  "<metric>, change" for each compared number, with the unit in the header ("Open rate, change
  (pts)", "Contacts, change (%)"), and "<metric>, change" reading "not comparable" for each
  number that isn't compared. New, No earlier data and Partial are written as words, and an unknown change as n/a. Groups only
  in the previous period follow as extra rows. A list of records gets no extra columns (its
  comparison is the summary). After the table, a blank row, then one-cell rows explain the
  comparison: both windows, how they line up, the notes (who is counted, recent sends) and each
  number not compared with its reason. This is in every mode, list summaries included. The same
  formula guard applies as for every cell.
- **The assistant's report list** (`list_reports`, #875): when the whole library does not fit one
  answer, it first shortens descriptions, then leaves out params and links (shortening descriptions
  further, then leaving them out; the note says which), then lists only each report's id, name and
  kind. A report name over 120 characters is shortened and ends with "[name shortened]"; its id is
  never changed. So every report, saved ones included, is still listed. Only if even
  that is too long are some left out (saved reports are kept first), and the note says how many and
  that a report not listed may still exist. The note suggests passing a folder only when none was
  given.
- **API** (`/api/v1`, read scope):
  - `POST /reports/run`: put `"compare": "previous"` in the spec.
  - `GET /reports/{id}/run` (a saved report): `?compare=previous` (or `true`) turns it on,
    `?compare=off` turns it off; without it the saved setting is used.
  - `GET /reports/builtin:<key>/run`: `p_compare=previous` or `p_compare=off` (or `compare=…`,
    `true` / `false` work too); without it the built-in's default is used. Asking a built-in
    that doesn't offer comparison returns `compare_unavailable` with the reason.
  - The response adds `compare`: `null`, or `{ current: { from, to }, previous: { from, to },
    align, shift, clamped, mode, key, metrics, not_comparable, rows, only_previous, summary,
    previous_total, partial, incomplete, notes, nothing }`. `metrics` are the compared numbers;
    `not_comparable` lists the others as `{ key, label, reason }` (`__rows` = the row count).
    `only_previous` rows carry `fields`, their other text columns (Pipeline movement's Kind). `rows` is parallel to `rows`:
    for each compared column `{ previous, change }` (plus `better` when that row's good
    direction differs, a lost stage). `change` is a number (percent for counts, points for
    rates), `"new"`, `"no_data"`, `"partial"` or `null` (not known). `align` is `before`,
    `weeks` or `months` (moved back by `shift` weeks or months); `clamped` is true when a range
    past now was cut off. `notes` carries caveats such as the recent-sends note. `nothing` is
    true when no number could be compared. `compare_unavailable` explains a run that was asked
    to compare and couldn't (All time, a range that hasn't started, a built-in without it).
  - A spec that asks for comparison with All time, no range or a segment report is 400.
- **Assistant:** `get_report_results` and `get_report_preview` take `compare: "previous"` (or a
  spec with it) and return the same `compare` block and `compare_unavailable`;
  `create_report_draft` saves a spec with comparison on. `get_report_metrics` marks each
  column `windowed` (compared) or gives its `not_comparable` reason. They stay read-only or draft-only, and
  are told never to describe a not-comparable number as a change.
- **Describe it** understands "compared to last month", "vs the previous quarter" and similar,
  and turns comparison on.

## Forms, automations, unsubscribes and links (#833)

Six built-in reports read data that no other report did. Each states its question, can be
exported as CSV, pinned, and run through the API (`builtin:<key>`) and the assistant like every
built-in. None of them shows hours, billing or pipeline value, so members and API keys see them
in full. They only read: nothing here sends, schedules, activates or enrolls.

All times are UTC. A preset range ends now; a custom range covers whole UTC days, unless the link
asks for local days (`p_localdays=1`, below).

**Local days in a link (`p_localdays=1`, #862).** Any built-in with a custom range reads `p_from` /
`p_to` as whole days in Settings → Timezone when its link carries `p_localdays=1`: from local
midnight on the first day to one second before local midnight after the last, the comparison
window included, through the same rule Audience growth and Score band changes use. The report then
says above the table which dates it shows and that they are local days, and the CSV and pin keep
the parameter while the range is custom (a preset range never carries it): pinning that view saves
the flag, and the pin is "pinned here" for it. A pin saved without the flag reads UTC days, as before. No built-in may have a
param named `localdays`. It is opt-in: without it a custom range means what it always meant (UTC days).
Audience growth and Score band changes already read local days and ignore it. The Business
review's report links carry it, so a linked report counts exactly what the finding counted.

**Warnings.** When data a report reads has already been deleted for part of the range, the
report says so in plain words above the table ("Signup keeps submissions for 30 days, so this
period is incomplete."), whether or not it compares. The CSV repeats each warning after the
table ("Warning: …") and the API returns them as `warnings`.

**Test tools.** Events recorded with the automation test tools (#811, "Simulate an event") go
through the same code as real ones and are stored the same way, so these reports count them like
real events; "Move time forward" moves their dates too. Nothing in the stored rows tells them
apart.

### Form results (`form-results`, Forms folder)

**Which forms bring in people?** One row per form with a submission in the range (by when it was
submitted, `form_submissions.created_at`). Every column counts submissions:

- **Submissions**: every submission received, whatever happened to it.
- **Created a contact**: the submission created a contact (`added`).
- **Updated a contact**: it updated a contact that already existed (`updated`). One contact
  updated twice counts twice.
- **No contact**: accepted without a contact (`anonymous`, not held).
- **Held now**: held by the form's daily send limit and not yet released, **today**. Releasing a
  held submission moves it into Created a contact or Updated a contact, so Held now is never
  compared ("Held is how things stand today…"), and with comparison on the report notes that
  Created a contact and Updated a contact include held submissions released since, in both periods.
- **Spam or rejected**: caught by the spam trap, or refused (an origin the form doesn't allow).

The five parts add up to Submissions. The form's name links to its Submissions tab.

**Retention.** Each form keeps its submissions for its own number of days (Settings tab,
default 365, 1 to 3650); the heartbeat deletes older ones and records, per form, how far it has
deleted (`forms.pruned_before`, migration 0155; it only ever moves forward). A form's
submissions are complete from its **horizon** on: the later of that recorded point and now minus
its retention. So a retention raised recently (30 days for a year, 365 since yesterday) is still
seen: everything before the old cut-off is already gone. Until the first prune after this was
deployed, the recorded point is empty and now minus the retention is used. Every form that
existed during the period counts, including one with no submission left in it, but only if it
was created before its horizon (nothing of a younger form can have been deleted). So:

- When the **previous** window starts before a form's horizon, nothing in the report is
  compared, with the reason "Form submissions are kept for N days, so the earlier period is
  incomplete." (N = the shortest retention among those forms), or, when the recorded point is
  more than a day later than the retention explains, "Form submissions from before <date> have
  been deleted, so the earlier period is incomplete." Last 12 months against the 12 months before
  is therefore not compared for a form older than a year that keeps the default 365 days.
- When the **current** window starts before it (All time included), the report warns: "Signup
  keeps submissions for 30 days, so this period is incomplete." or "Signup has deleted its
  submissions from before <date>, so this period is incomplete." A window that starts exactly at
  the horizon is complete.

### Form submissions by source (`form-sources`, Forms folder)

**Where do form sign-ups come from?** Accepted submissions in the range (created a contact,
updated a contact and no contact; held, spam and rejected left out), grouped by **UTM source**,
**UTM campaign** or **Referrer** (the setting). UTM values are the ones the form recorded with
the submission, grouped without regard to case and shown in lower case ("News" and "news" are one
row); the referrer is shown as its host name. Submissions without one are one row ("No UTM
source", "No referrer"). Columns: **Submissions** and **Created a contact**. The retention rule
and warnings above apply here too, over every form with a submission in either period.

### Automation results (`automation-results`, Automations folder)

**Are my automations finishing the job?** One row per automation with something in the range or
people in it now, from `automation_enrollments` (one row per pass: a person going through once).
Only the enrollment rows that can count are read: active ones, and those started or ended in the
range.

- **Starts**: passes that began in the range (`enrolled_at`). A person who restarts or comes back
  starts again, so this counts starts, not people.
- **Finished**: passes that reached the end in the range (`ended_at`, status completed).
- **Reached a goal**: passes that ended in the range because the person met an exit goal.
- **Left early**: passes that ended in the range any other way, split into **Cancelled**
  (unsubscribed, archived, ended by hand, by another automation or the API), **Restarted**
  (ended by a restart start trigger), **Failed** (a send that kept failing) and **Date passed**
  (a date field wait whose date had passed; shown only when there is one).
- **In it now**: people in the automation today. This is a value as of today, not a figure for
  the period, so it is never compared. It links to those people in the automation's enrollment
  inspector.

Starts, Finished and the ways of leaving count different passes: a pass that started before the
range can finish inside it.

**Restart automations.** In an automation set to restart passes ("Every time, and restart if
they are already in it"), the heartbeat deletes the passes a restart ended once they are more than
30 days old (keeping each person's 5 latest), with their timeline and path decisions (#812). It
keeps a daily tally of how many it deleted, by the UTC day each pass ended. So:

- **Restarted** adds the tally only for the UTC days wholly inside the range: a day the range cuts
  is left out, so no day is counted in two periods, and no hours outside the range are counted.
- When the previous window starts more than 30 days ago (every comparison of Last 30 days and
  longer), **Starts**, **Restarted** and **Left early** read **n/a** for restart automations, with a
  note naming them; the other automations and columns are compared as usual. Rows are matched by
  automation, never by name, so two automations with the same name stay apart.
- When the current window starts more than 30 days ago, those three numbers are left blank for
  restart automations (they would be short), and the report says so.

Pinned cards on Reports home run this period only (no comparison pass).

### Automation step drop-off (`automation-dropoff`, Automations folder)

**Where do people drop out of this automation?** Pick one automation. Each step, in the order the
canvas draws it (numbered like the canvas), with:

- **Reached**: passes that arrived at the step in the range, from the automation timeline
  (`automation_enrollment_events`, the same count as the automation's Performance tab). The
  timeline exists since #397; earlier passes are not in it.
- **First path** and **Second path**: for a condition, or a wait with two paths, how many went
  each way in the range (`automation_branch_hits`). **Paths** names them ("Yes · No", "Did it ·
  Timed out"); a step with one path leaves them blank. Each pass keeps only its **latest**
  decision at a step, dated when it was made: a pass that comes back through a "Go to" counts once,
  in the range of its latest decision. A wait decides after the arrival, sometimes in a later
  range, so First path plus Second path can be more than Reached. The column help says both.

Each step links to it on the automation's canvas. Steps that have been deleted are not listed. The
line above the table names the automation and how many starts it had in the range.

Compared: Reached, First path and Second path, except:

- an automation with a **Go to** step: the two path columns are not compared ("This automation
  has a Go to step…"), because an earlier decision was overwritten;
- a **restart automation** whose previous window starts more than 30 days ago: none of the three
  is compared, because deleted passes took their arrivals and decisions with them. When the
  current window starts that far back, the report warns that Reached and the path counts are
  incomplete.

### Unsubscribe reasons (`unsubscribe-reasons`, Email folder)

**Why are people unsubscribing?** From the `unsubscribes` records in the range (by when),
counted once per email address:

- **People who unsubscribed**: real unsubscribes only: the unsubscribe page's choices,
  one-click, preferences, Postmark's own unsubscribe (including `postmark:ManualSuppression`), an
  operator, bulk or assistant action.
- **Bounced, spam or other removal**: people a hard bounce, a spam complaint or another Postmark
  suppression took off the list (the webhook's `HardBounce` and `Marked as spam` records, the
  suppression sync's `postmark:HardBounce` and `postmark:SpamComplaint`, and any other
  `postmark:` reason such as `postmark:Unknown`). These are not unsubscribes: they are never in
  the first column or its total.

By **Reason** (blank reads "No reason given"), these are three rows of their own, "Hard bounce
(not an unsubscribe)", "Spam complaint (not an unsubscribe)" and "Other Postmark suppression (not
an unsubscribe)", with 0 people who unsubscribed. By **Campaign**, each campaign has both columns; unsubscribes not tied to a
campaign, and those from system mail (a confirmation or notification email, whose subject is never
shown), are one row, "No campaign, or system mail". Someone who unsubscribed twice with two reasons
counts under each. The line above the table gives the totals over the range, once per address.
A campaign links to its page. More of either is worse.

**How this differs from the campaign page.** The campaign page's **Unsubscribes** tile counts the
`unsubscribe` events Postmark reported for that campaign, over all time and once per event, and
its reasons list counts every `unsubscribes` record of the campaign, bounces included. This report
counts people in the range, from the app's own records, with bounces and spam complaints apart.
The numbers can therefore differ.

### Link clicks (`link-clicks`, Email folder)

**Which links do people click?** For the broadcasts sent in the range, or one campaign you pick
(the range is then ignored): each link with **People**, **Clicks** (every click) and **Scanner
fetches** (fetches by mail security scanners, stored as `scanner_click`, which are **not**
counted as clicks; the column is there so you can see what was left out). With every campaign in
the range, **Campaigns** says how many of them the link was clicked in.

The report reads the same campaigns its picker offers: sent broadcasts to a list or segment. A
draft, a 1:1 send, an automation email step, system mail (a confirmation or notification) or a
review send is never read: picked by id it reads "Campaign #N not found", never every campaign.
The picker lists the newest 200; one picked from a link that isn't among them is added to the
list, so the choice always shows.

Links are shown as described in **How links are shown** below and grouped on what is shown, so
a link that 40 people clicked, each with their own value added to it, is one row with People 40.
This app's unsubscribe page, clicked or fetched by a scanner, is one row, **Unsubscribe page**, as
on the campaign page; a link to another site that merely contains `/unsubscribe` stays a link.

**People** counts the contact on the click, or the contact on the recipient row it came from;
a click with neither counts once per recipient row (that is, once per campaign).

A campaign's clicks are its lifetime clicks, so the report is not compared with a previous period
(the links differ from one set of campaigns to the next).

### How links are shown

Two rules, used everywhere a clicked link (or a stored page address) is matched, stored or
shown.

**1. Without the app's own values** (`stripAppValues`, `src/lib/link-strip.ts`). Takes out exactly
what this app adds to links or signs, and nothing else:

- `dsv` (the site-tracking parameter the send path appends), on every host: from any position when
  its value has the exact shape of the app's link token (with its own separator, so
  `?x=1&dsv=…&utm_source=news` becomes `?x=1&utm_source=news`), otherwise only as the first or
  the last query part (where the app writes it);
- `c` on a form link (`/f/<slug>`), the same way, on the app's own hosts, and on any host when the
  value has the shape of the app's link token;
- the unsubscribe page (`/unsubscribe`, `/unsubscribe/one-click`): the whole link becomes the
  label **Unsubscribe page**, on the app's own hosts, and on any host when its `t` has the shape of
  the app's unsubscribe token; another site's unsubscribe link is left as it is;
- the value segment of the app's token routes (shown as `[hidden]`): `/confirm/`, `/invite/`,
  `/reset/`, `/verify/`, `/snapshot/approve/`, `/t/c/`, `/t/o/`, on the app's own hosts, and on any
  other host only when the segment has the exact shape of the token that route takes (32 random
  bytes in base64url for confirm, invite, reset and verify; a signed value of the app's own shape
  for snapshot approve and tracked opens and clicks). A word, slug or number there is never
  touched, so `https://x.example/reset/a` and `/reset/b` stay two links. Another product's
  43-character random token after `/reset/`, `/verify/`, `/confirm/` or `/invite/` has the same
  shape and is treated like the app's own.

A link with none of these comes back exactly as stored. This rule is used for **matching and
storing**: the "Clicks a link" trigger's pattern (on save and when read) and every click compared
with it, the scoring rule "link contains", the key reports and the campaign page group links on,
the trigger's timeline line, and form submission addresses on the way in. The app's own hosts are
Settings → Domain, `PUBLIC_BASE_URL` and the address seen at setup. Report and campaign-page
grouping use that host list; the trigger and the scoring rule do not (they count no host as the
app's own and go by the token shapes alone), so they read every link the same way whatever the
host settings.

**2. As shown** (`displayLink`, `src/lib/link-display.ts`): rule 1 first, then, for output only:

1. A link longer than 4,000 characters, not an http(s) link, or unreadable is shown as **Link**,
   with none of its text. A user name or password is dropped.
2. A path segment's matrix part (`;jsessionid=…`) is dropped; a segment that looks like a value
   (below) is shown as `[hidden]`.
3. Query parts are dropped when the name looks like a value or names a person or a secret
   (`email`, `e`, `uid`, `contact_id`, `subscriber_id`, `user_id`, `member_id`, `customer_id`,
   `recipient_id`, `lead_id`, `mc_eid`, and any name containing token, sig, auth, key, secret,
   session, pass or hash). `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`
   and `ref` are kept when the value is at most 100 characters and doesn't look like a value. Any
   other part, a bare one without `=` included, is kept when its value is at most 32 characters of
   letters, digits, space and `. _ ~ + -` and doesn't look like a value. So `id=42`, `page_id=45`
   and `product_id=7` are kept.
4. The fragment (`#…`) is dropped when it holds `=` or `&`, or looks like a value.

A value **looks like a value** when it contains `@`; is a UUID (8-4-4-4-12 hex); has 16 or more hex
characters, or 16 or more digits, in a row; has a run of 16 or more letters, digits, `-` and `_`
with an upper-case letter, a lower-case letter and a digit, or a run of 20 or more with both cases,
or an unbroken part of 16 or more letters and digits with a digit; or has two or more
dot-separated parts, 16 or more characters in all, with a part of 8 or more characters mixing
letters and digits or both cases, unless the last part is a file extension (1 to 5 letters). File
names (`annual-report-2025.pdf`) and version strings (`v2.10.4`) are not values. Links people build
themselves (with merge tags, for example) go through the same rule.

Rule 2 is used for **output**: this report, the campaign page's link table, the contact page's
activity (a link something was taken out of is shown as text, not linked), the dashboard and
contacts feeds and their CSV export, the company timeline, the assistant's campaign links,
replies and conversations, the Data API's `GET /api/v1/events`, form submissions (`referrer`,
`page_url`) on the Submissions tab, in the CSV, the API, the assistant and the form webhook, links
quoted in reply and conversation text returned by the API and the assistant, the trigger's
timeline line, and the test tools' simulated click. Report rows whose links differ under rule 1
but show the same under rule 2 are one row, with each person counted once.

**Data API events.** `GET /api/v1/events` returns, in `detail`, only these payload fields:
`RecordType`, `MessageStream`, `Tag` for every event, plus per type: delivery `DeliveredAt`; open
`FirstOpen`, `ReadSeconds`, `ReceivedAt`, `Platform`, `UserAgent`; click, scanner click and
unsubscribe click `OriginalLink` (shown by rule 2) and `link_kind` (`url`, `unsubscribe` or
`hidden`), `ClickLocation`, `ReceivedAt`, `Platform`, `UserAgent`; open and clicks also `Client` and
`OS` (name, family, company) and `Geo` (country, region, city); bounce `Type`, `TypeCode`, `Name`,
`Description`, `Inactive`, `CanActivate`, `BouncedAt`; spam `Type`, `TypeCode`, `BouncedAt`;
unsubscribe `SuppressSending`, `SuppressionReason`, `ChangedAt`, `Origin`. No longer returned: the
recipient address, `Metadata`, bounce `Details` and `Content`, the IP address and coordinates.

**Form submissions.** A submission's referrer and page are stored without the app's values
(rule 1); a referrer on the app's own host is stored without its query and fragment (reports
read only its host). Rows stored before are shown through rule 2 on every output.

**The "Clicks a link" trigger.** A link pattern loses only the app's values (rule 1, by token
shape), on save and when read. A pattern and a click with no app-minted value in them are compared
exactly as before (a test checks this against the old logic for more than 40 cases); the one
change is that a pattern stored with one person's value now matches **everyone who clicked that
same link** and no other link. Its link list offers links that way, and leaves out a clicked link
that would show differently under rule 2.

- A pattern that, without the app's values, is only a site's address is refused on save
  ("…would match every click on it"), unless it was typed exactly that way. One stored before is
  marked **needs review**: the trigger enrolls nobody and activation reports it.
- While a trigger's main link is held for review, that trigger can't be rewritten in place with a
  link that matches every click to that site. "In place" means a save of the same trigger: the
  drawer, or a spec or trigger list that sends it under its own id (a number, or the same number
  written as text). The server refuses any link other than `equals` that matches the site's own
  address (http or https, with or without the trailing slash), whatever its text
  (`starts_with https://site.example`, `contains site.example`, `contains example` are all
  refused; `equals https://site.example/` and narrower links such as `/pricing` are accepted).
  Other triggers of the automation are not affected, and a held exclusion never refuses anything.
  The editor shows the field empty with "This link needs to be set again. It was saved with a
  value that belongs to one recipient, and without it the link is just the site's home address."
  To keep a site-wide link on the held trigger itself, tick the drawer's **Match every click to
  <site>** box; the API and the assistant have no such box.
- What is not refused: replacing the held trigger with a new one. Removing it and adding a new
  trigger in the editor, adding a trigger (add trigger call), or a spec or trigger list that sends
  a trigger without an id is a deliberate new trigger and is saved as any other, site-wide link included. This holds for
  the API and the assistant too.
- A pattern typed without its scheme (`site.example/a?dsv=…`) is stripped the same way.
- A trigger on text such as `contains "dsv="` no longer matches tracked clicks: the click is
  compared without the app's value. (The scoring rule below still matches it.)
- A pattern on this app's unsubscribe page is refused (unsubscribe clicks never start this
  trigger); one stored before needs review.
- The editor says so when a typed link carried such a value. Its timeline line stores the link by
  rule 1 and is shown by rule 2, lines stored before included.

**The scoring rule "link contains".** It matches when the stored link contains the rule's text, as
before, and also when the link without the app's values contains the text without them. So the
only intended change is that a click carrying one recipient's value matches a rule on the link
without it; a rule on text such as `dsv=` keeps matching as before.

**Text.** In reply, message and note text, every link is replaced by its rule 2 form, however long
(over 4,000 characters it is the label "Link"), and any loose run with the shape of a value the app
signs is shown as `[hidden]`. Nothing else changes: every other character of the text, line breaks
included, comes back as it was. Lines are never joined; a link wrapped onto the next line keeps its
value part on that line, where the loose-run rule masks it (`&dsv=[hidden]`). Stored text is
already MIME-decoded (Postmark Inbound's text, Gmail's decoded snippet). At most 50,000 characters are read; past that the rest is replaced by `[text cut]`.
Previews and excerpts (the Conversations list, the assistant's message text) read a bounded window
(the excerpt length plus the longest link, cut back to a space), clean it whole, then cut; a
conversation's preview is made once, from its last message.

### Something to act on

Where a row stands for a set of people and an existing filter picks **exactly** that set, the row
links to it: Automation results' **In it now** opens the automation's enrollment inspector on its
active passes. No Contacts page filter can pick the others exactly (a form's new contacts in a
range, the people who clicked one link, or who left an automation early in a range), so those rows
link to the form, automation, step or campaign instead, never to a list of different people.

**Local and UTC periods.** Audience growth and Engagement by signup month use local days, weeks
and months (Settings → Timezone, daylight saving included), while reports built in the builder
group by UTC weeks and months, so the same contact can sit in a different week or month in each.

### Where the data comes from, and what differs from the issue

- Step drop-off counts arrivals from the automation timeline, not `automation_step_runs`: that
  table only records notify, update-a-field and webhook steps, and the heartbeat deletes its rows
  after 2 days.
- **Score band changes was left out.** `contact_scores` keeps one previous value per contact,
  updated on every change of value, not of band: a move from Cold to Warm followed a day later by
  +5 inside Warm no longer shows, and decaying scores hide almost every move. A report built on it
  would undercount, so it is not shipped; a proper band history comes first (`score_change_events`
  is a queue the heartbeat empties, so it can't serve either).
## Pipeline and money reports (#834)

Built-in reports in the **Pipeline** folder, and the money reports in **Clients &
integrations**. Each one reads the same functions as the Dashboard and the Pipeline page
(`pipeline-dashboard.ts`, `pipeline-insights.ts`), so the numbers agree.

**Known limit.** A contact has one deal (one card) at a time, and a card's value is only kept as
it is today: what a past deal was worth was never recorded. Wherever a report shows the value of
closed deals, it counts only deals that are still the contact's current deal and says so. The
history of pipeline value starts on the day the daily snapshot first runs; there is nothing
before it.

### Pipeline

| Report | Question | What it shows | Compared |
| --- | --- | --- | --- |
| Pipeline forecast | What is likely to close, and when? | Open deals by expected close date: This month (an overdue date included), Next month, Later, No date. Deals per bucket; admins also see value, weighted value (value × stage probability) and how many deals have no weighted value. Dates in Settings → Timezone. | No: as of today. |
| Win rate | How many deals do we win, and how long does it take? | Deals closed in the range, each counted once by its outcome at the end of the range (the Dashboard's Win rate rule): won, lost, win rate (won ÷ won and lost, whole percent), average days from the deal's latest add to the board to the win (a card added straight into a won stage is left out). | Yes, on by default. Fewer lost deals and fewer days to close are better. |
| Stage conversion | Where do deals stall? | Per open stage: contacts whose card entered it in the range; of those, how many moved forward (to a later open stage or a won stage) and how many were lost without moving forward first, both counted up to the end of the range, and how many are **still there today**; conversion rate = moved forward ÷ entered. "Still there today" is today, not the end of the range: for a past range, a card that entered in March and moved forward in May is in none of the three for a March range. | Entered, moved forward, lost and the rate. "Still there today" is today's state and is not compared. |
| Lost reasons | Why do we lose deals? | Deals lost in the range (final outcome, as in Win rate) by reason: the picker's reason (Price, Timing, Chose a competitor, No response, Not a fit, Other), a reason typed without one as "Written in", none as "No reason given". Admins also see the value of the deals that are still the contact's current deal and have a value, and how many deals that is (Deals with a value). A deal whose card value is empty is left out of both, never counted as 0 (#875). | Deals. Value and that count are not compared (they depend on the cards today). |
| Deals by owner | Who is carrying what? | Per owner on the contact's card today: open deals today, and deals won and lost in the range. A close whose contact has no card today is under "No card today". Admins also see open value today. | No: owners are read as they are today. |
| Next steps due | What needs a follow-up? | Open deals whose next step is due before today or within the next 7 days (Settings → Timezone): contact, step, due date, Overdue / Today / Upcoming, owner, stage. | No: as of today. |
| Pipeline value over time | Is the pipeline growing? | From the daily snapshot: open deals, value or weighted value per open stage and in total. Each day, week or month is read from its newest snapshot day only: every stage and the total come from that one day, so a stage deleted midweek whose cards moved to another stage is not counted twice. A day, week or month with no snapshot, from the first one up to the current period, is a blank row and a break in the line, never 0 (so snapshots that stopped don't look current). The report says the date its history starts. Members see deal counts only; a pin an admin made with a value measure shows members the deal counts. | No: each point is a value as it stood that day. |

**Daily pipeline value.** Once per UTC day the heartbeat writes one row per open stage: open deals,
total value and weighted value, counting only active contacts (the same rule as Open deals, Open
value and Weighted pipeline on the Dashboard). A second run on the same day changes nothing. Rows
are kept 3 years, like the other daily report history. A stage deleted later keeps its rows under
the name it had.

### Money (Zoho Books)

Admins only. When Zoho Books isn't connected (Settings → Integrations), these reports (and
Revenue per hour) stay listed for admins and show a plain "Connect Zoho Books to see this report."
with a link to Settings → Integrations, never an error. A member is never shown them and gets the
same answer whether Zoho is connected or not: not found for the page and the CSV, and 403 "Admins
only" for an API key.

| Report | Question | What it shows | Compared |
| --- | --- | --- | --- |
| Invoiced and paid by month | Is money coming in? | Invoices (by invoice date, the invoice total) and customer payments (by payment date) per month, in one currency: pick the currency, blank = the organization's base currency (with no base currency, the current range's first currency, used for both compared periods). Every invoice status except draft and void counts as invoiced (sent, viewed, partially paid, paid, overdue, pending approval and so on), the same rule as the company Billing panel. Different currencies are never added together; a second table, Totals by currency, lists each currency's totals for the range. A row stored without a currency shows as "Unknown currency". An invoice or payment dated on a day counts from the start of that day (UTC). **Days covered** says whether each month is whole or which days of it are in the range and in the history. | Yes, on by default, month by month, unless the previous period reaches before the history starts (then it says why). |
| Money owed | Who owes us, and how late? | Per company with something unpaid: outstanding and overdue in the base currency as of that company's last Zoho sync (overdue = past its due date on that sync's day, not today), the oldest unpaid invoice and its age in days today, the last payment date in any currency, and unpaid balances in other currencies, listed by currency and never added. Rows are companies (their ids are the record ids in the API and the assistant). | No: as of the last sync. |

**What the mirror holds, stated on the report.** Only customers linked to a company are mirrored.
The sync reads each customer from 24 months before the run that first read it (its backfill) and
records that day on the link (`company_zoho_contacts.mirror_from`, migration `0153`); switching the
Zoho organization empties the mirror and clears it, and a new or re-made link starts without one.
Unlinking or deleting a company deletes its invoices and payments. Invoiced and paid by month says
so on the report: "Customers linked to a company only. History starts on <date>: <Company>, the
most recently added customer, is mirrored from then. Unlinking a company removes its invoices from
past months." The history start is the latest of the included customers' starts (the first day
every one of them is in the mirror), and the report names the customer it comes from, so it is
clear why older months went blank after linking someone. A customer whose first full sync
(invoices and payments read to the end) hasn't finished is left out, its invoices and payments
included, and the report says "N linked customers are not synced yet and are not included." A link
synced before `mirror_from` existed counts from its last successful sync minus 24 months (later
than its real start, never earlier); its next sync freezes that day. A month before the start is
**no data**: blank, never 0, and nothing dated before it is counted (an older invoice the sync
picked up later included). Days covered also stops at the oldest included customer's last sync
day: the current month reads up to that day, not today. Comparison is refused when the previous
period starts before the history start, and the reason names the start and its customer. With no
company linked, or none synced yet, there are no rows.

**Freshness.** Both reports say "Zoho last synced <date and time> UTC", from the customers' last
successful syncs (an unlink is not a sync). When the newest and the oldest are more than a day
apart they say "Newest Zoho sync <time>. Oldest: <time> (<Company>)." so a company whose sync is
failing isn't hidden. Money owed adds that Outstanding, Overdue and Last payment are as of each
company's latest sync, with Overdue worked out against that sync's day, and also says how many
linked customers are not synced yet.

**CSV.** The money CSVs end, after a blank row, with these sentences (one cell each, formula
guarded), the same way comparison notes do. A report waiting for Zoho to be connected exports just
its Connect sentence. Admin only, like the reports.

**Revenue per hour** follows the same currency rules: only the organization's base currency is
summed (other currencies and invoices with no currency code are left out), with no base currency
nothing is summed and the report says so, and the 90 days count back from the run's own clock.

The API run (`GET /api/v1/reports/builtin:<key>/run`) and the assistant's report results carry
these sentences as `notices`, and a report waiting for a connection as `setup` (the sentence).

**Days to pay is not built.** A payment's invoice numbers are stored as one text list (cut at 500
characters) with no amount per invoice; an invoice can also be settled by a credit note or a
write-off with no payment, and the mirror reaches only 24 months back. So the day an invoice was
paid in full can't be read exactly, and a report would guess.

**Zoho columns in the builder.** Companies reports can show **Outstanding (Zoho)**, **Invoiced, 12
months** and **Paid, 12 months**: admins only, from the company's billing roll-up in the
organization's base currency, as of the last sync. Running a report with one of them while Zoho
Books isn't connected says to connect it. They are never compared (billing figures from the last
sync).

### Who sees what

Members and API keys never see value, billing or hours: not in rows, summaries, CSV, comparison
values or the Not compared list. The money reports are admin only (a member gets "Admins only";
an API key gets 403). Pipeline forecast, Lost reasons and Deals by owner leave their value columns
out for them, and Pipeline value over time refuses its value measures.

## Funnel, wins by email, cohorts and audience growth (#843)

Four built-ins that connect email to outcomes. Each states its question, compares where the
comparison is honest, and says what it can't know. None of them sends, schedules, enrolls or
writes anything. Deleted contacts leave no record and are in none of them.

| Report | Question | What it shows | Compared |
| --- | --- | --- | --- |
| Email to won (`email-to-won`, Email) | Does our email turn into deals? | People, not messages, at six steps: Sent, Delivered, Opened, Clicked, Deal opened, Deal won. Each step is a subset of the one before, with its share of the step before. No value column. Optional: one campaign. Ranges: 7 days to 12 months (no All time). | Yes, on by default: people per step and the step rates. |
| Wins by email (`wins-by-email`, Pipeline) | Which campaign or automation do our won deals come from? | Deals won in the range (the Win rate rule) per campaign or automation that got the contact's last email click before the win, plus one "One-to-one email" row, "Other campaigns and automations" when more sources than the row limit earned wins, and "No email click before the win". Won deals and share of all won; admins also see value of the deals still current, and how many deals that value covers. Each campaign or automation row links to it. | Won deals and the share. Value and its count are not compared. |
| Engagement by signup month (`signup-cohorts`, Contacts) | Do new contacts stay engaged? | One row per month a contact was added (the last 12, Settings → Timezone): Contacts added, then Month 0 to Month 11 = the share of that cohort who clicked an email, replied or submitted a form in that month, then Still subscribed today. Whole percent; the CSV also has the count per month. | No: each row is already compared with the others. |
| Audience growth (`audience-growth`, Contacts) | Is our audience growing, and who are we losing? | Per day, week or month in the range: Added as subscribers, Lost (Unsubscribed, Hard bounced, Spam complaint, Other suppression, and a total), Net = added − lost total, and (once the daily tier record has started, #854) Went quiet and Came back. A small stat line under the row count, labelled as today's figure: "Cool or cold today: N of M subscribed contacts". Ranges: 7 days to 12 months (no All time). | Added, each Lost column and the total, Went quiet and Came back. Net is not compared (a signed value), nor the today line. |

### Email to won: the counting rules

- **Sent.** Contacts with an accepted send of a campaign or an automation email whose send time
  is in the range. Send time = the recipient row's `sent_at`. A row from before that column existed
  uses, for a broadcast, its best-time send slot (`send_after`, restamped to the moment the send was
  claimed, so a send held up to a day for its best hour is dated when it went) else the
  broadcast's sent time, and for an automation email its first delivery or bounce event.
  An old automation email with neither is **left out**: the campaign row's times are when the step
  first sent (or was created), not when this person got it, and a creation date is never used as a
  send time. One-to-one emails (no list, no automation) and system mail (account emails) don't
  count. Only contacts that still exist and are not archived count, as in Win rate.
- **Delivered.** Of those, a delivery event on one of those sends, or a human open or a click on
  one of them (a person who opened or clicked got the mail, even when the delivery event is
  missing). So nobody who clicked drops out at Delivered.
- **Opened.** Of the delivered, a human open (not an automatic open by Apple Mail or a prefetcher,
  the app's usual rule) or a click on one of those sends. A click proves the open.
- **Clicked.** Of the opened, a real click (never a security scanner's fetch) on one of those sends.
  Events are counted up to now, so a click after the range ends still counts for a send in the
  range. The contact's **first click** is the earliest such click.
- **Deal opened.** Of the clicked, the contact's card was added to the board (a `pipeline_history`
  add row: no stage before, a stage after) after their first click and no later than 30 days after
  it. The same history Win rate and Stage conversion read.
- **Deal won.** Of those, the card reached a won stage (a real move into a won stage, or the add
  row itself into a won stage) at or after that add and no later than 30 days after the first
  click. It counts **reaching** won within the window, even if the deal was lost later. Win rate
  counts each deal by its final outcome instead, so the two can differ for the same deal; the
  report says so.
- **The 30-day window** is stated on the report. A deal won exactly 30 days after the first click
  counts; one second later does not.
- **A period that is still open.** Opens and clicks are counted up to now, and deals for 30 days
  after a click, so a recent period has had less time than an older one. The report says so above
  the table, and the comparison says so next to the change, when either holds: the range ends
  less than 30 days before now ("some sends are less than 30 days old and can still be opened and
  clicked"), or a clicker's window has not closed yet ("deals can still arrive until <date>",
  Settings → Timezone). Then Opened, Clicked, Deal opened and Deal won can all still grow: an
  earlier period whose sends have settled against a current one still open is not a fair fight.
  The comparison's note comes from the current period's own run (it is not run twice).
- **Share of the step before** = people ÷ the previous step's people, one decimal. Sent has none.
- **Range.** A custom range's dates are UTC days, as in the builder: the funnel has no local
  periods.
- **One campaign.** The campaign picker (broadcasts) narrows every step to that campaign's sends in
  the range. A system email's id (account mail) matches no sends and its subject is never shown:
  the report says the campaign was not found. There is no automation picker: the automation picker has no "every automation"
  choice, and no new filter shape was added for it.

### Wins by email: the counting rules

- **Which wins.** The deals Win rate counts as won for the same range: each deal once, by its
  outcome at the end of the range (`closedDealsBetween`, the function behind Win rate). So the rows
  add up to Win rate's Won for the same range (a test checks it). The window is exactly Win rate's:
  a custom range's dates are UTC days, as there.
- **Credit.** Each win credits one row: the email of the contact's **last real click before the
  win**, no more than 90 days before it. The 90 days are inclusive: a click exactly 90 days before
  the win gets the credit, one a second earlier does not. A click in the same second as the win is
  not before it and gets none. A click on an automation's email credits the automation; a
  broadcast credits its campaign; an email with no list and no automation (a one-to-one email, a
  conversation reply, review mail) credits the single row **One-to-one email** (no link), never one
  row per message. Security scanner fetches, clicks on the unsubscribe link and system mail never
  credit, and never take the credit from an earlier real click. **Opens never give credit**,
  because mail apps open mail by themselves. A win with no such click is "No email click before
  the win".
- **Row limit.** When more campaigns and automations earned wins than fit in the report's rows,
  they are sorted by won deals and the ones with the fewest are added together in one row,
  **Other campaigns and automations** (the report says so). One-to-one email and No email click
  are never folded. So the rows always add up to every win. In a comparison, the previous period
  folds the same way: it keeps the sources this period shows and adds the rest into its Other.
- **Value (admins only).** The card value of the won deals that are still the contact's current
  deal and have a value, and how many deals that is (Deals with a value): a past deal's value was
  never recorded (the Lost reasons rule). A win whose card value is empty is left out of both,
  never counted as 0 (#875; the Revenue attribution rule): wins valued 1,000 and empty show Value
  1,000 and Deals with a value 1. The Business review's wins finding reads only won deals, never
  these two.
  Members never see value: not on the page, in the CSV, the API or the assistant.
- **Not in this report: Zoho invoices or payments.** A payment belongs to a company, not to the
  contact who clicked, so any figure crediting an email with money would be a guess.

### Engagement by signup month: the counting rules

- **Cohort.** The calendar month a contact was added, in Settings → Timezone. Each month's start
  and end are taken at the zone's offset at that moment, so across a daylight-saving change a
  contact added at 00:30 on the 1st is in that month. The last 12 months, this month included.
- **Contacts added** counts contacts that still exist, unsubscribed and archived included, so a
  cohort doesn't shrink when people leave. The report says "counts contacts that still exist".
- **Month N** = the calendar month N after the cohort month (local edges, as above). A contact is active in it when they
  made a real click on any email (never a scanner fetch), sent a reply (not one marked automatic),
  or submitted a hosted form that added or updated them. Activity at or before the moment they
  were added (usually the sign-up form itself) doesn't count.
- **Blank, never 0:** a month that has not started yet, and a month that ended before the history
  starts. History starts at the earliest tracked event, reply or form submission the app holds;
  the report states that date. No job prunes events or replies, but some are deleted: deleting a
  contact deletes its events (the contact is then in no cohort anyway), and deleting a
  conversation deletes its replies, so a deleted conversation's replies no longer count and can
  move the history start later. Form submissions are pruned per form, so a form whose kept
  submissions start inside the 12 months gets a warning (its earlier submissions are missing;
  clicks and replies still count).
- **The month in progress** counts so far.
- **Still subscribed today** is today's state, labelled as today: subscribed and not archived (the
  app's active-contact rule; a contact still waiting on double opt-in is not subscribed yet).
- **No link** to a list of people: no Contacts filter picks exactly a cohort's active people.
- **On the page** the headers are short so the 15 columns fit a normal screen: Added in, Added,
  M0 to M11 (Month 0 to Month 11) and Subscribed today. Hover a header for its full name;
  screen readers hear the full name. The CSV and the API keep the full names.

### Wide report tables

Every report table on the page fits its card when it can. A table with more than 8 columns uses
tighter spacing. When it still doesn't fit (on a phone, say), the table scrolls sideways inside
its own box, never the page: a line above it says "Scroll sideways to see all N columns.", the
first column stays in view while you scroll, and the box can be focused and scrolled with the
arrow keys.

### Where the notes sit on the page (#849)

Email to won, Wins by email, Engagement by signup month, Audience growth and Score band changes
sort their notes in two kinds:

- **Status notes** say how to read a figure on screen right now: the first day of the daily tier
  record and from when a range of this length is complete, "Counted through" a day, a named gap and
  its reason, a last nightly pass that ran late, a week the range cuts short, a period with no day
  recorded yet, the activity history's first day, the one campaign picked, and the sources added
  together in "Other campaigns and automations". They sit in **one box** above the table, one short
  sentence each. With more than three, the box shows the first three and a **Show all** button (Show
  fewer folds it again). With no status note there is no box.
- **Method notes** say how figures are counted: deleted contacts are in none of the columns,
  whether a contact was still subscribed when a bounce or unsubscribe was recorded is not kept, how a
  tier move is dated, why a period before the record shows blank, the 30-day deal window, how a win
  is credited. They sit under **How these are calculated**, as "About these numbers".

Audience growth's **Cool or cold today: N of M subscribed contacts** is a figure, not a note: it is a
small stat line under the row count, labelled as today's figure (not a period figure, never
compared).

The page only moves sentences; every fact is still on the page. The CSV, the API run and the
assistant's report results keep all the sentences in one `notices` list, word for word as before.
Every other report shows its notices as it did.

### Audience growth: the counting rules

- **Periods.** Day, week (Monday) or month in Settings → Timezone. Each period's start and end are
  taken at the zone's offset at that moment, so a daylight-saving change never moves anyone into
  the wrong day, week or month. The comparison matches periods and marks a period that isn't whole
  in its window as Partial by the same local edges. A custom range's dates are local days too: 1 to
  30 April by month is the whole local April, from its local midnight to the last second before
  1 May, and the previous period is shifted on the local calendar.
- **Added as subscribers.** Contacts added in the period who were subscribed at some point after
  being added: subscribed today, or with a recorded unsubscribe, hard bounce or spam complaint
  dated after they were added (so they had been subscribed). The app doesn't record whether a
  contact was subscribed at the moment it was added, so this is the closest knowable rule: a
  contact imported as unsubscribed, or still waiting on double opt-in, is not added. Archived
  contacts count (they still exist).
- **Lost.** People who left in the period, by cause, each read from where it is recorded:
  **Unsubscribed** (an `unsubscribes` row that is a choice to unsubscribe, the Unsubscribe reasons
  rule), **Hard bounced** (a hard bounce event, or the `HardBounce` row the webhook and the
  suppression sync write), **Spam complaint** (a spam event or its `Marked as spam` row),
  **Other suppression** (any other Postmark suppression the sync recorded). **Total** counts a
  person once per period; the causes can add up to more when one person has two.
- **A known limit of Lost.** Whether a contact was still subscribed when a bounce, complaint or
  unsubscribe was recorded is not kept. So Lost can count someone who had already left (a bounce
  on mail to a contact who unsubscribed earlier), and a hard bounce whose event and suppression
  row fall on either side of a period edge counts in both periods' totals. The report says so.
- **Net** = Added − Lost total, in people. It can be 0 or below 0, so a percent change of it means
  nothing: Net is listed under Not compared (compare Added and Lost instead).
- **Went quiet and Came back (#854).** Read from the daily tier record (see "Engagement tier
  history" below), so they appear only once that record has started. **Went quiet** = contacts
  whose net move in the period took them from hot or warm to cool or cold; **Came back** = the
  reverse (cool or cold to hot or warm). The **net** move is from the tier before the first change
  recorded in the period to the tier after the last one: hot, cool, warm, cool in one period is
  Went quiet once; hot, cool, hot is neither, and so is a contact who went quiet and came back in
  the same period. Each contact counts at most once per period.
- **Unsubscribes are not moves here.** Unsubscribing makes a contact cold (#444) and resubscribing
  gives the tier back, so each change row also keeps whether the contact was subscribed before and
  after it. A net move where the contact was unsubscribed at either end is neither Went quiet nor
  Came back (unsubscribes are counted in Lost). On top of that, only contacts still subscribed
  today and not archived count (the active-contact rule). That second rule on its own would not
  have been enough: it leaves out people who are unsubscribed now, but not someone who unsubscribed
  and later resubscribed. Because of it, a past period's Went quiet or Came back can drop later
  when one of its contacts unsubscribes or is archived after the period.
- **Every tier move counts**, whatever caused it: engagement arriving or fading, a tier override
  (set by hand, by an automation, by the assistant or over the API, and the override ending), or a
  change to Settings → Engagement scoring that moves many tiers at once.
- **Whole local days.** A period counts the days of the range it covers, by the day the change
  was recorded. The record is kept by whole local days, so when the range starts part way through
  a day (the 7, 30 and 90 day and 12 month ranges start at the current time of day, and so do their
  comparison periods), the first period's Went quiet and Came back count that whole local day,
  while Added and Lost start at the range's time. That row is a part period for every column
  anyway; Added and Lost keep their bounds. A custom range starts and ends at local midnight, so a
  period it cuts is counted over the same days as Added and Lost.
- **Still in progress: a count so far.** A period that includes today, or days the record has not
  reached yet, is counted through the last recorded day, the way Added and Lost show the current
  period so far. The report says "Went quiet and Came back are counted through <day>; today is
  added after tonight's pass" (or that the pass fell behind, when it did). A period none of whose
  days is recorded yet (the day row for today, a week on its Monday, a month on its 1st) has
  nothing to count so far and is blank until the next nightly pass.
- **Blank, never 0, otherwise only** for a period that starts before the first recorded day (the
  report names that day, and says from which day a range of this length is counted in full) or
  that touches a gap the report names (see "Missed passes" below).
- **Comparison.** A comparison period follows the same rules. A period that is cut or still in
  progress in either window already gets no change (#843 marks it Partial, as for Added). A period
  that is over but counted short because the pass fell behind (for example last week, recorded
  only through Saturday) reads n/a for Went quiet and Came back, and the comparison says why. When
  the two windows meet on one local day (the 7, 30 and 90 day ranges compared with the stretch
  just before), that day counts in the current window only. A blank earlier period reads "No
  earlier data".
- **Cool or cold today** stays as one clearly labelled line, computed live: **"Cool or cold today:
  N of M subscribed contacts"**, where M = contacts subscribed today and not archived (the
  active-contact rule; pending double opt-ins are not subscribed yet) and N = those of them in the
  cool or cold tier now (the Dashboard's Going cold tiers). It is today's figure, never a period
  figure, and never compared. Before the tier record starts the line also says who went quiet in
  each period is not recorded, and there are no Went quiet or Came back columns.
- **The Dashboard's subscriber change** counts only contacts still subscribed today and
  unsubscribes by address (deleted contacts included), so it can differ from Net.
- **List and segment growth** (`list-growth`) stays as it is: it shows each group's member count
  from the daily `list_size_daily` snapshot, a level per group. Audience growth counts joins and
  leaves of the whole audience, not group levels, so it doesn't read that table and the two never
  show the same figure.

**Local and UTC periods.** Audience growth and Engagement by signup month use local days, weeks
and months (Settings → Timezone, daylight saving included), while reports built in the builder
group by UTC weeks and months, so the same contact can sit in a different week or month in each.

### Where the data comes from, and what differs from the issue

- **Gone quiet** was not shown per period in #843: the daily tier snapshot holds totals only and
  counts unsubscribed and archived contacts too. Since #854 it comes from the daily tier record
  (Went quiet, Came back), over subscribed contacts only. "Quiet" is the cool and cold tiers, the
  Dashboard's Going cold definition.
- **Net** is not compared: a percent change of a signed difference means nothing.
- **All time** is not offered on Email to won or Audience growth: their windows are read from the
  range presets, and All time had no bounds of its own.
- **Gained** is "Added as subscribers", the rule above: whether a contact was subscribed when added
  is not recorded.
- **Email to won** has a campaign filter only (see above).
- **Cohort counts in the CSV**: the page shows whole percent; the CSV adds a count column per month
  (columns shown only in the export).

## Engagement tier history (#854)

The app keeps each contact's engagement tier (hot, warm, cool, cold, never, new) and, since #854, a
daily record of who moved from one tier to another. History exists only from the day this record
started; the reports that read it say so and never show a partial count as a whole one.

### How it is recorded

- **Once per local day** (Settings → Timezone), in the heartbeat's engagement job, after the
  engagement backlog is drained (the same moment the daily tier totals are written). The tier
  compared is the effective tier every reader uses (a tier override included). The pass has its
  own error handling: if it fails, the error is logged and the engagement job, the daily tier
  totals, sending and automations carry on; the next tick tries again.
- **One row per change**: contact, day, from tier, to tier, and whether the contact was subscribed
  before and after. The pass compares each contact's tier now with the tier it had at the last
  pass; only a real change writes a row. A contact seen for the first time is only remembered, not
  recorded. Running the pass twice on one day, a retried tick or two overlapping ticks write
  nothing new. A contact who moved twice between two passes (warm, then cool, then cold) is one
  row, warm to cold.
- **A move is dated by the day the nightly pass recorded it.** The pass normally runs minutes
  after local midnight, so its rows are dated with the day before the pass: the last whole day it
  covers. A move in the hours after midnight before the pass ran carries the day before. That is
  allowed until 03:00 on the local clock: a pass whose clock time is after 03:00 is **late** (on a
  daylight-saving day too, judged by the clock, not by hours since midnight), its rows also hold
  that morning's moves, and the next pass's rows miss them, so the days involved are stored as a
  gap (below). The pass keeps its time and the timezone in its state.
- **If the nightly pass regularly finishes after 3:00** (a very large list, or a long send running
  overnight that keeps the engagement backlog from draining), those days are blank in Went quiet,
  Came back and Score band changes. The report's notice names them, says when the last pass ran
  and that the figures stay blank until a pass runs by 3:00.
- **The timezone setting can't be read**: the pass is skipped for that tick and runs on a later
  one. It never records with the default zone after a failed read (that would look like a
  timezone change). A timezone that was never set is the default zone, and the pass runs.
- **The first pass records nothing**: it only remembers every contact's tier and subscription as
  the starting point. The day it ran is covered only from that moment, so the **first recorded
  day** is the day after the first pass.
- **Gaps: days whose moves cannot be placed on an exact day.** A pass stores a gap when:
  - days were never recorded (the heartbeat was down, or the engagement backlog did not drain for
    a whole day): every move since the last pass lands on one day, so the gap runs from the first
    day without its own pass to the day the rows carry;
  - the pass is late (above): the gap runs from the day after the last recorded day (the day its
    rows carry, when nothing was skipped) through the pass's own day;
  - the timezone changed since the last pass: the days no longer line up, so the gap runs the same
    way, through the pass's own day. Days recorded before the change were cut at the old zone's
    midnight and are read as days in the new zone; only the change itself is blanked.

  Each gap keeps why it was stored (the pass did not run, ran after 3:00 with the time it ran, or
  the timezone was changed), and the report's notice says so in those words. A gap that touches
  the one before is merged with it, keeping every reason. At most 20 are kept; past that the oldest
  goes and the first recorded day moves after it. Any period that touches a gap, a comparison
  period or a cut week included, shows the tier figures blank, and the report names the gap:
  "Moves from 6 June to 8 June cannot be placed on an exact day because the nightly pass did not
  run". The next pass after a late one is
  on time and continues normally.
- **A resubscribe not yet recomputed.** A contact whose engagement row is still marked for
  recompute when the pass reads it keeps its remembered subscription until it is computed, so a
  resubscribe next to the old cold tier is not mistaken for coming back the next day. One window
  stays open: a resubscribe whose recompute runs in the same request, landing in the moment
  between its subscription write and its recompute, can still pair the new subscription with the
  old tier.
- **Kept 400 days**, pruned in the same pass. Pruning moves the first recorded day forward and
  drops gaps that end before it.
- **Deleting a contact deletes its rows.** Nothing here sends, schedules, enrolls or changes a
  contact.
- **Cost.** Per day: two small reads (the record's state and the timezone), then one batch of four
  set-based writes, no per-contact loop: insert the changes (over `contact_engagement`), upsert the
  remembered tiers and subscriptions (writing only new or changed rows), delete rows past 400 days,
  and save the state. For 10,000 contacts expect roughly 100 to 300 change rows a day (1 to 3% of
  contacts crossing a tier line as scores decay and engagement arrives) and about as many
  remembered-tier updates, so about 40,000 to 120,000 change rows over 400 days. A scoring change
  in Settings can move many contacts at once and write that many rows on one day.

### Score band changes (`score-band-changes`, Contacts)

Question: **How are contacts moving between engagement tiers?** One row per week (Monday, Settings →
Timezone) in the range (30 days, 90 days, 12 months or custom local dates), counts only:

- **Moves**: tier changes recorded that week (a contact at most once a day), every contact that
  still exists. A move where the contact was unsubscribed before or after it (an unsubscribe or a
  resubscribe) is left out; unsubscribes are counted on Audience growth. Tier overrides and
  scoring changes count, as on Audience growth.
- **Contacts**: distinct contacts with a move counted in Moves that week.
- **Moved up / Moved down**: moves up or down the Hot > Warm > Cool > Cold ladder, with the same
  unsubscribe rule. A move into or out of New or Never is in neither.
- **Went quiet / Came back**: the Audience growth rule above (net move of the week, subscribed at
  both ends, still subscribed today and not archived, so a past week can drop later).
- Below the table, **Moves by tier**: from tier, to tier and moves, over the weeks that have
  numbers, with the same unsubscribe rule.

A week the range cuts short (the first week of a 30 or 90 day range, or a custom range that starts
or ends mid-week) counts the days inside the range, and a notice names them: "The week of
2026-06-01 is partial: it counts 2026-06-03 to 2026-06-07, the days inside the range." A week in
progress counts through the last recorded day, as on Audience growth, and a week none of whose days
is recorded yet (on its Monday) is blank until the next nightly pass. A week that starts before the
first recorded day or touches a gap is blank; the report names the first recorded day and any
gap.

### What the default views show after the record starts

Both reports default to 90 days by week. Say the first pass runs on a Wednesday, so the first
recorded day is the Thursday:

- **The next day:** every row is blank. The current week started before the first recorded day,
  and so did every earlier one. The notice names the first recorded day and the day, 90 days after
  it, from which every period of the default range has numbers.
- **A week later:** one row has numbers, the current week, counted so far (from its Monday, which
  is after the first recorded day, through yesterday). Every earlier row is still blank.
- **60 days later:** every week from the first Monday after the first recorded day has numbers,
  the current one so far; the weeks before it are blank. The whole default range has numbers once
  it no longer reaches back before the first recorded day, 90 days after it.

Neither report shows a figure for the whole range (no total or card for these columns), so there is
no headline number to be blank. Before the record has
started the report has no rows and says so. Not compared, no contact list, no Save as contacts:
access is the same as Audience growth (every signed-in user). The name keeps the issue's wording;
the bands are the engagement tiers, not a named score's bands.

## Revenue attribution (#871)

Two built-ins in the **Pipeline** folder answer "where do our won deals and revenue come from?".
They sit beside Wins by email (which credits email only) and change nothing it, Email to won or
Win rate return. Neither sends, schedules, enrolls or writes anything.

| Report | Question | What it shows | Compared |
| --- | --- | --- | --- |
| Revenue by first touch (`revenue-by-first-touch`, Pipeline) | What first brought in the people who became customers? | One row per channel the contact first arrived through: Won deals, Share of all won, then New contacts in range, Of them, won a deal, and % of them won. Admins also see Value (current deals), Deals with a value and Average deal value. | Won deals, the share and the three new-contact columns. The value columns are not compared. |
| Revenue by last touch (`revenue-by-last-touch`, Pipeline) | What was the last thing a customer did before they bought? | One row per last counted touch before the win: an email (campaign, automation, or one "One-to-one email" row), a form, or a site visit with a known traffic source, plus "No recorded touch". Won deals and Share of all won; admins also see Value (current deals), Deals with a value and Average deal value. | Won deals and the share. The value columns are not compared. |

Ranges: 30 days, 90 days (the default), 12 months, or custom dates; a custom range's dates are
UTC days, exactly as in Win rate.

### The rules both reports share

- **Which wins.** The deals Win rate counts as Won for the same range: each deal once, by its
  outcome at the end of the range (`closedDealsBetween`, the function behind Win rate and Wins by
  email). Archived contacts are left out, as there. So the Won deals column adds up to Win rate's
  Won for the same range (a test checks it).
- **Rows that would read the same.** Two rows never share a label: when two groups would show the
  same name (stored `import` and `csv` are both "Import"; stored "Form" and "form"; two forms,
  campaigns or automations with one name), each also shows its stored source, "Import (source:
  csv)", or its id, "Form: Contact (#12)". The groups themselves are unchanged.
- **Every win is in exactly one row.** A win with no known channel goes to **Unknown** (first
  touch); a win with no counted touch goes to **No recorded touch** (last touch).
- **Row limit.** When more channels or touches have rows than fit in the report's rows, they are
  sorted by won deals (then new contacts, then name) and the smallest are added together in one
  row, **Other sources** (first touch) or **Other touches** (last touch); the report says so.
  Unknown, One-to-one email and No recorded touch are never folded. So the rows always add up. In
  a comparison the previous period folds the same way: it keeps the rows this period shows and
  adds the rest into its Other row, so the previous period's Other holds every row not kept this
  period; the comparison says so.
- **Value (admins only).** Value (current deals) = the sum of the card values of the won deals that
  are still the contact's current deal and have a value; Deals with a value = how many deals that
  is; Average deal value = Value ÷ Deals with a value. A win whose card value is empty is left out
  of all three, never counted as 0: wins valued 1,000, 2,000 and empty show Deals with a value 2
  and an average of 1,500. When no win has a value the average is blank, not 0. A past deal's value was never recorded (the Wins
  by email and Lost reasons rule), so these are today's values and never compared. Members never
  see value: not on the page, in the CSV, the API or the assistant.
- **Small samples.** With fewer than 5 won deals in the range the rows are shown with the note
  "Only N won deals in this range: too few to tell channels apart."
- **No wins.** The report says "No deals were won in this range." instead of showing an empty
  table. Revenue by first touch still lists its new-contact columns when contacts arrived in the
  range.
- **Not in these reports: Zoho invoices or payments.** A payment belongs to a company, not to one
  contact, so crediting a channel with money would be a guess.

### Revenue by first touch: the counting rules

- **Channel.** The contact's stored source, the same field **New contacts by source** groups by,
  matched exactly (so the two reports agree, and "Form" and "form" stay two rows there and here).
  It is shown with a plain name: `form` → Form, `import` and `csv` → Import, `api` → API, `manual`
  → Added by hand, `luma` → Event (Luma), `assistant` → Added by the assistant; any other source
  is shown as stored. An empty source is **Unknown**. Most paths set the source once, when the
  contact is created; an edit or an API write can change it, and the report reads it as it is
  today.
- **The form's name.** When a hosted form created the contact (their earliest form submission
  that added them), the source's row is split by that form: "Form: Spring sign-up". The split
  rows of one source add up to that source's count. A deleted form takes its submissions with it,
  so its contacts fall back to the plain source row. The split depends on that stored submission,
  and each form deletes its submissions after its own retention, so a contact whose submission
  has been pruned also falls back to the plain "Form" row: older wins are the most likely to show
  as plain "Form".
- **New contacts in range.** Contacts created in the range that still exist, unsubscribed and
  archived included: New contacts by source's count for the same range, split the same way.
- **Of them, won a deal.** Of those new contacts, how many have a deal won after they arrived that
  is one of the range's Won deals: the same final-outcome rule, judged at the end of the range
  (`closedDealsBetween`). A deal won and then lost by the end of the range is not counted, and an
  archived contact's deals are never counted (Win rate leaves archived contacts out), though the
  contact is still in New contacts in range. It is a conversion figure for the contacts who
  arrived in the range, **not** a count of the period's wins: a deal won in the range by someone
  who arrived earlier is in Won deals, not here.
- **% of them won** = Of them, won a deal ÷ New contacts in range, one decimal. Blank when no
  contact arrived.
- **No credit window**: the first touch is how the contact arrived, however long ago.

### Revenue by last touch: the counting rules

- **Counted touches**, each strictly before the win and no more than 90 days before it (the
  window Wins by email uses, `CREDIT_DAYS`; exactly 90 days still counts, a touch in the same
  second as the win does not):
  - **An email click**, exactly as in Wins by email: a real click (never a security scanner's
    fetch, never the unsubscribe link, never system mail). A click on an automation's email
    credits the automation; a broadcast credits its campaign; an email with no list and no
    automation (a one-to-one email, a conversation reply) credits the single row **One-to-one
    email**.
  - **A hosted form submission** that added or updated the contact, credited to the form: "Form:
    Spring sign-up". Spam, rejected, anonymous and held submissions don't count. Submissions that
    arrive through the form webhook (`/api/ingest`) are not stored per contact as form
    submissions, so they are not counted.
  - **A site visit with a known traffic source**: a page view by the contact whose address had a
    UTM source, else whose referrer host is not the tracking site itself: not its own domain, not
    one of its subdomains, and not a host in its allowed origins list (Settings → Tracking).
    Credited "Site visit: <UTM source>" or "Site visit: <referrer host>", in lower case. A visit
    with neither (typed in, a bookmark, a click inside the site) is not a touch.
  - **A visit right after an email click is that click.** A site visit within 30 minutes after a
    counted email click by the same contact (`CLICK_LANDING_MINUTES`; the click is in the credit
    window and at or before the visit) is the click landing on the site, not a touch of its own:
    the click keeps the credit, even though the page view is stored a second or two later. A
    visit with no counted click in the 30 minutes before it still counts, so a visit 31 minutes
    after a click takes the credit.
  - **Opens never count**: mail apps open mail by themselves.
- **The last touch wins.** The latest touch in the window gets the credit; touches in the same
  second go to the email click, then the form, then the visit.
- **No recorded touch**: none of those in the 90 days before the win.
- **Deleted records.** Deleting a campaign or a form deletes its clicks or submissions with it,
  so that touch is gone and an earlier touch in the window may get the credit instead. A deleted
  automation's row reads "Automation: #<id>".
- **Kept history.** Site visits are kept for 180 days and form submissions for each form's own
  retention, so a touch older than that can't be credited. When the credit windows of the range
  (or, in a comparison, of the previous period) reach past the site visit history, the report
  says so.

### Where the data comes from, and what differs from the issue

- **Plain channel names** are labels on New contacts by source's own groups (the stored source),
  not a new grouping, so the two reports always agree. The newer `added_via` field (form, import,
  API, by hand, integration) is not used: contacts created before it existed have none.
- **Site visits** are counted: page views store a referrer host and UTM values per contact.
- No migration.

## Business review (#862)

**Reports → Business review** (`/reports/review`) reads the built-in reports for you. For the last
30 days (or 7 or 90) against the same number of days just before, it lists short findings in plain
words: what changed, why it matters and what to do, each with a link to the report that backs it
and, where there is one, a link to the place to act. No AI model writes them: every finding is a
fixed rule over a number a built-in report already computes, and the page changes nothing (it
sends, schedules, activates and enrolls nothing).

### The two periods

Both periods are whole days in Settings → Timezone and end **yesterday**, so neither is still in
progress: with the 30-day range on 15 June, this period is 16 May to 14 June and the previous one
16 April to 15 May. The page states both date ranges next to the range picker. A day is a whole
local day across a clock change too (the day the clocks move is 23 or 25 hours long).

### How a finding gets its number

Each finding runs the built-in report it links to, over the period's exact local days, through the
same server function the report page uses, and reads its figure from the report's own rows (the
email click and unsubscribe rates pool the rows' rates weighted by Sent, exactly as the report's
summary line does, so the card equals that line; the bounce and complaint counts come from the
per-contact counts behind the rows). Nothing
is counted a second way. The report link opens that report on the same dates, read as the same
local days: the link carries `p_localdays=1` (see Local days in a link, above), so the figure the
finding shows is the figure the linked report shows, whatever Settings → Timezone is.

**Email findings leave out the last 3 days.** Campaign performance credits a campaign with every
click it ever got, so a campaign sent yesterday has had hours to collect clicks and one sent a month
ago a month. Every email finding (click rate, best and weakest campaign, bounce, complaint and
unsubscribe rates) therefore counts the campaigns sent in the period minus its last 3 days
(`EMAIL_SETTLE_DAYS`), so each campaign counted has had at least 3 days. Their previous period is
not the page's: it is as many days, ending the day before the email dates start, which is exactly
the window Campaign performance compares with when its link is opened (comparison is on there by
default). With the 30-day range on 15 June that is 16 May to 11 June, against 19 April to 15 May; a
7-day range leaves 4 days, against the 4 before. Each email card states its own two date ranges,
the page's date line says the email findings use their own dates, and the report link opens
Campaign performance on those dates, showing the same previous figure and change. When no campaign was sent in them, the email findings show
nothing and **Not shown, and why** says so.

**The previous period needs the minimum too.** A finding shows the previous period's figure and
the change, and lets the change decide a level, only when the previous period meets the same
minimum as this one. Otherwise the card says there was too little in the period before to
compare (or, for the email cards, that the period before had too many campaigns to add up here),
and a level that depends on the change is `info`. "Up from none" is never `good`.

**Load guards.** The email findings first count each period's sends with one cheap statement that
reads no events (it counts recipient rows, so resends count twice); with more than 200,000 sends
(`MAX_REVIEW_SENDS`) now, neither period is loaded and the email findings say so; with more before,
the period before is not loaded and the cards say there were too many sends before. Campaign performance then runs with its own row limit of 100 campaigns per period
(`REVIEW_CAMPAIGN_ROWS`); a period with more says "Too many campaigns in this period to add up
here. Open Campaign performance." (the report shows no summary line then either). When only the
period before has more than 100, the report's summary line shows only the row count, so the click
rate and unsubscribe rate cards are left out with a line naming Campaign performance; the bounce and
complaint cards stay, without a previous figure.

**A report that can't be read.** When a report fails, its findings are left out, **Not shown, and
why** says "This report could not be read: <report>." (the error itself goes to the server log),
and the page says some reports could not be read instead of "not enough activity".

### Levels, and the order of the page

Findings are grouped, in this order, and an empty group is left out:

- **Needs action** (`act`): something is over a limit, or broken now, and worth fixing.
- **Worth watching** (`watch`): moving the wrong way, not over a limit.
- **Going well** (`good`).
- **For the record** (`info`): a figure worth knowing, no judgement.

Each group has its heading and each card says its level in words, so colour is never the only
signal. Within a group, findings keep the order of the table below. With no **Needs action**
finding the page says so in one line at the top. With no finding at all it says what is needed
before a review can be shown.

### Not shown, and why

Every rule has a minimum: below it the rule shows nothing and the folded **Not shown, and why**
list says so, with the numbers ("Not enough form submissions to judge: 4 in this period, 10
needed"). A figure that can't be known for a period (the tier record hasn't started, has a gap or
hasn't recorded yesterday yet; a form's submissions were deleted by its retention; Zoho Books isn't
connected) is never shown as 0: the rule shows nothing and the list says why. A reason shared by several
findings is listed once: when one cause stops every email finding (no campaign in the dates, too
many campaigns or sends, Campaign performance unreadable) the list has one line naming them ("Email
findings (click rate, best and weakest campaign, hard bounces, complaints, unsubscribes): …"), and
too few sends gives one line for the four email rates.

### The findings

Thresholds are named constants at the top of `src/lib/server/reports/review.ts`.

| Finding | Figure, from which report | Minimum | Level | Links |
| --- | --- | --- | --- | --- |
| Audience | Added as subscribers and Lost (total) from **Audience growth** by day, the days of the period added up: the report's own total over the days it shows. The card calls Lost "removals" (unsubscribes, hard bounces, spam complaints and other suppressions) and says that, added up day by day, a person can be counted on more than one day. Net = added − removals | 10 additions and removals, counted day by day (`MIN_AUDIENCE_MOVES`), in each period for a comparison | a net loss is `watch`; it is `act` only when the net loss is at least 2% (`AUDIENCE_ACT_LOSS_PCT`) of the subscribers at the start of the period (today's subscribers minus the period's net change) and at least 10 people (`AUDIENCE_ACT_MIN_LOSS`); the card says "about 2% or more of your subscribers"; `good` when added exceeds removals, else `info` | Audience growth · Contacts |
| Went quiet | Went quiet and Came back from **Audience growth** by day, added up: the card says "moves into cool or cold" and "moves back to hot or warm, added up day by day" (someone who went quiet, came back and went quiet again counts twice) | the tier record covers every day of both periods; 10 moves either way (`MIN_TIER_MOVES`), in each period for a comparison | `watch` when Went quiet exceeds Came back by 5 or more (`QUIET_GAP`), `good` when Came back exceeds Went quiet, else `info` | Audience growth · Contacts whose tier dropped into cool or cold in the last days of the range (the Contacts "going cold" filter, range + 1 days) |
| Cool or cold today | Audience growth's today line (read once, by the same run): subscribed contacts cool or cold ÷ subscribed contacts. **Today's figure**, never compared | 50 subscribed contacts (`MIN_SUBSCRIBED`) | `info` | Audience growth · "See cold contacts only" (Contacts filters one tier at a time) |
| Click rate | Campaign performance's summary line for click rate (the rows' click rates pooled by Sent) over the campaigns sent in the email dates (the period minus its last 3 days), against the report's own comparison window. Opens are not the headline: Apple Mail and other privacy features open mail by themselves | 200 sent (`MIN_PERIOD_SENDS`), in each period for a comparison | `watch` when down 0.5 points or more (`CLICK_RATE_MOVE_POINTS`), `good` when up as much, else `info` | Campaign performance (email dates) |
| Best campaign, weakest campaign | Click rate of each **Campaign performance** row with at least 100 sent (`MIN_CAMPAIGN_SENDS`), email dates. A tie reads "tied for", naming the campaign sent to more people | two such campaigns, with different click rates | best `good`, weakest `info` | Campaign performance (email dates) · that campaign |
| Campaign bounce rate | Hard bounces ÷ sent over the same campaigns, once per contact, by the Deliverability rule for a hard bounce (`hardBounceSql`). No page shows this rate, so the headline gives the counts ("6 hard bounces of 400 sent, 1.5%"), and a note on every level says Campaign performance's Bounce rate also counts soft bounces and Deliverability counts per message | 200 sent | the admin's saved Deliverability alert levels (Settings on Deliverability; defaults 2% and 5%): at or over the warning level `watch`, at or over the critical level `act`, else `good` | "Campaign performance, all bounces" · Deliverability |
| Campaign complaint rate | The card's figure is the counts the report shows ("3 complaints of 4,200 sent"), with the previous count and its change as in the report's summary line; the rate (complaints ÷ sent) is supporting text in the headline and note, since the report doesn't show it | 200 sent | the saved Deliverability alert levels (defaults 0.05% and 0.1%): at or over the warning level `watch`; at or over the critical level `act`, but only with at least 2 complaints (`COMPLAINT_ACT_MIN`) and 1,000 sent (`COMPLAINT_ACT_MIN_SENDS`), else at most `watch`; else `good`. Google's 0.1% is measured in Postmaster Tools (Gmail complaints over Gmail inbox deliveries), not complaint events over every recipient | Campaign performance (email dates) · Deliverability |
| Unsubscribe rate | Campaign performance's summary line for unsubscribe rate (pooled like click rate) | 200 sent | `watch` at or over 0.5% (`UNSUB_HIGH_PCT`) or up 0.2 points or more (`UNSUB_RISE_POINTS`), else `info` | Campaign performance (email dates) |
| Top unsubscribe reason | The **Unsubscribe reasons** row (by reason) with the most email addresses, over the whole period; the headline says "given by N email addresses" | 5 email addresses with that reason (`MIN_REASON_UNSUBS`) | `info` | Unsubscribe reasons |
| Form submissions | Submissions over every form of **Form results**; the top form named | 10 submissions (`MIN_FORM_SUBMISSIONS`), in each period for a comparison; no form's retention cuts either period | `watch` when down 25% or more (`FORM_MOVE_PCT`), `good` when up as much, else `info` | Form results · Forms |
| Held submissions | Held now over every form of **Form results** for the period. **Today's figure** | 1 held | `act` | Form results · Forms |
| Failed automation passes | Failed over every automation of **Automation results** | 1 failed pass (`MIN_FAILED_PASSES`) | `watch` | Automation results · Automations |
| Needs attention | Exactly what the Dashboard's **Needs attention** notice lists, held campaigns included, with the same limit of 10 of each kind (`ATTENTION_LIMIT`): campaigns, automations and segments that use something deleted (a list, tag, score or stage) or a rule that can no longer be read (such as a rule-based segment inside a segment's rules). When a kind reaches the limit the card says "at least". **Today's figure** | 1 | `act` | Dashboard · the first campaign (else automation, else segment) it lists |
| Deals won | Won and Win rate from **Win rate** (each deal once, by its outcome at the end of the period) | 5 deals closed (`MIN_CLOSED_DEALS`), in each period for a comparison | `watch` when the win rate is down 10 points or more (`WIN_RATE_MOVE_POINTS`), `good` when up as much, else `info` | Win rate · Pipeline |
| Wins from email | Won deals credited to an email in **Wins by email** (every row but "No email click before the win") | 3 deals won (`MIN_WINS`), in each period for a comparison | `good` when at least one, else `info` | Wins by email · Pipeline |
| Money owed (admins) | Overdue and Outstanding added up over **Money owed**, in the base currency, as of each company's last Zoho sync (the card says so; it is not today's figure) | Zoho Books connected; a company owing | `act` when anything is overdue, else `info` | Money owed · Companies |

Levels are decided on the rate as the card shows it (rounded like the reports: one decimal, two
below 1%), so a card can never read "2%, under 2%". A rate's change is in percentage points, a
count's in percent. Failed or paused automations: only failed passes are counted (Automation
results has no column for an automation paused in the period). Wins from email counts deals only,
never their value. Money owed is admins only: a member gets neither that finding nor any line about
it under **Not shown, and why**, nor anything about it in the page data, and the rule doesn't run
for them.

Wording rule: a headline or detail says what the numbers show, never a cause they can't show
("It had the highest click rate. Look at what was different about it.", not "its subject worked").

### Acting on a finding (#872)

A finding can offer **at most two next steps**: one main button and one quiet link, shown right under
its headline (so they are reachable at the top of the card, wide and on a phone). The link to the
report behind the number stays at the bottom of the card. **No next step sends, schedules, activates
or enrolls anything, and none creates anything by itself**: each one only opens a page where you
look and decide. A draft email is the furthest any of them goes, and even that is only saved when you
click Save draft.

- **See …** contacts links open Contacts with the existing Contacts filters only (no new filter).
  Each label says what the list holds, and where that is not exactly the people the finding counts,
  the card says so in one short line under its next steps.
- **Save … as a segment** opens the same filtered Contacts list with its **Save as segment** box open
  and a name filled in. The name carries the review period's own days (for example "Quiet now (review
  of 24 Nov to 23 Dec 2026)"), so each period gets a new name. You check the people and the name, pick
  live or snapshot where both are offered, and click Save segment yourself. Filters a segment rule
  can't express (such as "going cold") can only be saved as a snapshot of today's contacts; the box
  says so.
- **A save opened from the review never joins an existing group.** If the name (as filled in, or as
  you edited it) is already used by any list, segment or tag, ignoring case, the save is refused with
  "A group named … already exists. Pick a different name: this save only creates a new segment."
  Nothing is created and nobody is added, so no automation that starts on "added to a list" starts.
  A name made only of digits is refused too ("Use a name with letters in it, not only digits."). A
  save that passes only ever creates a brand new segment under exactly that name and adds the
  people to it; it never adds them to an existing group, by name or by number.
  A save from the review that arrives with no filter at all (it would take every contact) is
  refused too, with "This save has lost its filter, so it would take every contact."
- After a refused save you stay on the same filtered list with the same count, and the box keeps
  the name you typed and your live or snapshot choice, so you can fix the name and save again.
  After a save the list stays filtered and the box closes.
  An ordinary Save as segment on the Contacts page (not opened from the review) is unchanged: a
  snapshot with an existing name still adds to that group.
- **Draft a win-back email** (only on Went quiet, and only when its level is Act or Watch, not
  Good) opens a new campaign in Compose with a suggested subject and **no audience chosen**: you
  pick the audience. Nothing is scheduled.
- A member only sees next steps they may take: admin-only pages (Settings → Deliverability, Settings →
  Unsubscribe page) are offered to admins only, and admin-only findings stay admin-only.
- The weekly email (#866) is unchanged: it keeps the links it had, and gets no next-step buttons.

| Finding | Main next step | Quiet link |
| --- | --- | --- |
| Audience, removals outnumbered new subscribers | **See recent unsubscribes** (`/contacts?status=all&unsub_from=<first day>`: every unsubscribe from the period's first day to today, not only the counted ones) | none |
| Audience, new subscribers outnumbered removals, or level | **See contacts added in this period** (`/contacts?added_from=<first day>&added_to=<last day>`: contacts created on those days by UTC day, with their status today). Card note: "The list shows contacts added on these days (UTC days) with their status today, so it can differ from the count." | **Save them as a segment**, named "Contacts added &lt;period&gt;" |
| Went quiet | **Save contacts who are quiet now as a segment** (the Contacts "going cold" filter, range + 1 days: people cool or cold today whose last tier change was a recent drop; a snapshot, since the filter isn't a segment rule), named "Quiet now (review of &lt;period&gt;)". Card note: "The list shows who is quiet today, so it can differ from the count." The finding counts moves into cool or cold per day, so one person can count more than once. | **Draft a win-back email** (Act or Watch only) |
| Cool or cold today | **See cold contacts only** (Contacts filters one tier at a time) | **Save cold contacts as a segment** (live: the tier is a segment rule; cold only, while the finding counts cool or cold), named "Cold contacts (review of &lt;period&gt;)" |
| Click rate | none: the report link is enough | none |
| Best campaign, weakest campaign | Open the campaign | none |
| Campaign bounce rate | **Open the suppressed list** (Deliverability, Suppressed contacts) | Admins: **Alert settings** (Settings → Deliverability) |
| Campaign complaint rate | **Open the suppressed list** | Admins: **Alert settings** |
| Unsubscribe rate | **See recent unsubscribes** (from the email dates' first day to today, every unsubscribe) | none |
| Top unsubscribe reason | **See recent unsubscribes** (from the period's first day to today, every unsubscribe) | Admins: **Unsubscribe page settings** (where the reasons are asked) |
| Held submissions | **Open “&lt;form&gt;” submissions**: the form with the most held (its Submissions tab, where they are released or discarded); "Open this form’s submissions" when the form has no name | **Open Forms** |
| Form submissions | **Open “&lt;form&gt;”**: the form that got the most ("Open this form" when it has no name) | **Open Forms** |
| Failed automation passes | **See all failed passes in “&lt;automation&gt;”**: the automation with the most (its enrollment inspector, filtered to failed: every failed pass it ever had, not only this period's); "in this automation" when it has no name | **Open Automations** |
| Needs attention | Open the first campaign (else automation, else segment) it lists | none |
| Deals won | Open Pipeline (these findings are about the whole board: no stage or owner to filter by) | none |
| Wins from email | Open Pipeline | none |
| Money owed (admins) | **See overdue companies** (`/companies?filter=overdue`) when anything is overdue, else **Open Companies** | none |

&lt;period&gt; is the review's period in its own time zone, short, for example "24 Nov to 23 Dec 2026"
("25 Oct 2025 to 22 Jan 2026" across a year end). Names stay within the box's 60 characters.

Contact sets the review has no finding for (moved down a score band, never opened, came back on its
own) get no next step here.

### Cost of one page load

One load runs about 41 D1 statements for the 30-day range and about 37 for the 90-day range with a
few campaigns (measured in `tests/business-review-862.test.ts`), plus 3 more per 80 campaigns in each
email period (at most 100 campaigns per period) and a few per resent campaign. Campaign performance
runs twice (the email dates and the window before, uncompared): the same work as one compared run of
the Campaign performance report on those dates. Like that report, it loads every delivery, open,
click, unsubscribe, bounce and complaint event of every campaign it reads into the Worker to count
them per contact; the send count before it keeps a period over 200,000 sends from being loaded.

### Weekly email (#866)

An admin can have the Business review emailed once a week, so the owner reads it without opening the
app. **It is off until an admin turns it on.**

**Where:** Settings → Reports → **Weekly business review** (admins only).

**Controls**

- **Send the weekly business review by email**: on or off. Off by default; a fresh install never sends it.
- **Day** and **Hour**: the weekday and the local hour it is sent, in Settings → Timezone.
- **Who receives it**: a list of admins. When an admin turns the email on and nobody is listed, that
  admin is listed. Any admin can add **themselves** (Add me) and remove themselves; an admin may remove
  anyone. Nobody can add another person.
- **Send me a test now**: sends this week's review to the admin who clicks it, and nobody else. It does
  not count as this week's email: the weekly one still goes out at its time. One test per admin per
  minute; a second click within the minute sends nothing and says so.
- Save, Add me and Remove each change the stored setting only if it is still what the page showed. If
  someone else changed it since the page was loaded (for example switched the email off), nothing is
  changed and the page says it was changed by someone else; reload and try again.

**What is sent, to whom, when**

- The review of the **last 7 days** against the 7 days before, exactly as Reports → Business review
  shows it with the 7-day range, for that recipient: the same findings, figures, previous figures and
  changes, the same "Not shown, and why" lines. Because every recipient is an admin, it includes the
  admin-only findings, such as deal value and money owed from Zoho Books.
- Only to people who are **users of this app, admins, not disabled, with a verified email address**.
  Just before **each** message is sent, the setting and that recipient are read again: if the email
  was switched off, nothing more is sent; anyone removed from the list, or who no longer passes (made a
  member, disabled, address changed and not yet verified, or whose role changed since the review was
  built), is skipped and the skip is logged. It never goes to a
  contact. At most **20** recipients per week (`REVIEW_EMAIL_MAX_RECIPIENTS`); the rest are skipped and logged.
- On the chosen weekday, at the first heartbeat tick at or after the chosen hour, in
  Settings → Timezone. If the heartbeat was down at that hour, it goes at the next tick **the same
  local day**; it is never sent on a later day, so a week can be missed but never doubled. Across a clock
  change the hour is the local hour of that day (a skipped hour sends at the next local hour that exists).
- "Once a week" means: on the chosen day, and never less than 6 days after the last weekly run.
- Before anything is sent, the week is claimed with one compare-and-set on the stored "last sent"
  record, so two heartbeats at the same moment send it once. A week is also never sent less than 6 days
  after the last one, so changing the time zone or the day can't send a second one in the same week.
- When the review has no findings at all, nothing is sent that week and the reason is recorded (shown
  under the setting as the last run).
- A failure for one recipient (the provider refused it, or the review could not be built) is logged
  and recorded; the others are still sent, and the week stays claimed, so nobody gets it twice.
- While a run is going, the setting shows it as in progress. If it stops part way (the Worker died),
  after 10 minutes the setting shows that the last run did not finish. Nothing more is sent that week;
  the next week sends as usual.
- If no sending provider is set up, the job doesn't run (the week isn't claimed).

**The message**

- From the Default From address (else `POSTMARK_FROM`), on the transactional stream of the sending
  provider in use, exactly like invitations and password resets: stored as account mail
  (`campaigns.system_kind = 'account'`), so it never appears in the send log, campaign lists,
  Conversations, reports, search, the API or the review's own email figures.
- A bounce or a spam report on this email is treated like any other for that address. So if an admin's
  address is also a contact, a bounce or a spam report on the weekly email unsubscribes that contact from
  marketing mail.
- The links use the app's configured address only: Settings → Domain, else `PUBLIC_BASE_URL`, else the
  address saved at first-run setup. Never the address a request came in on (the heartbeat reaches the
  app at an internal address). Only the address's origin is used, and it must be http(s) with a dotted
  host name: no user name or password, not `localhost`, not a single-word host. With no such address,
  nothing is sent: the week is used up and the reason is recorded. The test button follows the same
  rule and says to set the site address first.
- Subject: "Your week in <app name>: N things need action" (or "1 thing needs action", or "nothing
  needs action"). The app name is Settings → Branding's.
- Body: the two date ranges; the findings grouped as on the page (Needs action, Worth watching, Going
  well, For the record), each with its sentence, figure, previous figure and change, detail and note,
  and its two links as full addresses on the app's public address (Settings → Domain, else
  `PUBLIC_BASE_URL`); then "Not shown, and why"; then a line with a link to the setting, to change or
  stop the email.
- HTML and plain text. No tracking pixel, no click tracking, no remote images.
