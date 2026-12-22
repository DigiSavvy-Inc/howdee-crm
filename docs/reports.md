# Reports

Reports turn contacts, companies, campaigns, segments, pipeline cards and site pages into a table,
a bar or line chart, or a row of summary numbers. Build your own at **Reports → New report**, or
open one of the built-in reports in the library.

This page covers two things added in #827: the **question** each report answers, and
**comparing to the previous period**. The rest of Reports is described in the in-app Help
(Help → Reports) and, for developers, in `CLAUDE.md` → Reports.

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

New contacts by week and by source count every contact created in the range that still exists,
including those who unsubscribed or were archived since; otherwise the older period would lose
everyone who left after joining. The Contacts page's **New in period** tile counts active contacts
only, so it can read lower than these reports. Because a saved report counts this way only with
comparison on, these two can't be duplicated.

Pipeline movement matches rows by stage, even after a rename. For a lost stage, fewer moves is
better.

It is **not offered** where it has no meaning or the report isn't a time window: Campaign
comparison (the last 10 campaigns), Open & click rate trend (already 12 months of weeks),
Automation email performance, Best send times (heatmap), every contact list (most and least
active, below an open-rate threshold, clients not opening, never opened, going cold), Engagement
tier mix, the scoring reports, Breakdown by custom field, High-intent visitors, Visiting but not
opening, Segment health, List and segment growth, Pipeline by stage, Stage aging and the client
reports. With **All time** picked, a built-in that offers it says there is no earlier period.

Pinned cards on the Reports home page show this period only; open the report to see the
comparison.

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
