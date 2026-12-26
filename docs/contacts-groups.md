# Contacts: lists, segments and tags

Lists, segments, tags and companies share one table (`lists`, with a `kind`) and one member
table (`list_members`). A list, a tag, a company and a hand-picked segment have stored members.
A rule-based segment has rules (`lists.rules`) and no stored members: who is in it is worked out
from the rules every time.

Segment chips (#844): **Dynamic** = members are chosen by rules and update by themselves;
**Standard** = members are added and removed by hand.

## Groups rail on the Contacts page

Issue #825.

The Contacts page has a **Groups** rail beside the table. Every list, segment and tag is listed
with its size; one click filters the table to it, and the common changes (rename, import, archive,
delete) happen in place.

### The rail

- **Where:** on screens 1024px wide and up the page has two columns. The rail is the left one and
  starts right under the page title row, level with the top of the Overview; the right column
  holds the Overview and then the contacts table. The rail stays in view as you scroll (it sits
  just under the app's top bar), is never taller than the window, and scrolls on its own. The
  page is wider here than other pages so the right column keeps about its usual width.
- **Smaller screens** (under 1024px): a **Groups** button in the page's title row, beside
  **Import CSV**, opens the rail as a drawer. Escape (or the Close button, or a click outside it)
  closes the drawer and puts focus back on the button. While the drawer is open, Tab and
  Shift+Tab stay inside it. The title row's buttons wrap at 390px; nothing scrolls sideways.
- **Sections:** Lists, Segments, Tags. Each row shows the name and the member count (active
  contacts: subscribed or pending, not archived). A rule-based segment carries a small **Rules**
  marker. Archived groups are not shown (find them on `/groups/list` or `/groups/segment` under
  Archived). Below the sections, **Companies** links to `/companies`.
- **Search:** the box at the top filters rows in all three sections as you type (any part of the
  name, any case). A section with no match is hidden while you search.
- **Long sections** show the 8 largest groups first, then **Show all N** (and **Show fewer**).
  While you search, every match is shown.
- **Section header:** **+** opens the New list / New segment / New tag dialog; **Manage all**
  opens `/groups/<kind>`. (This replaced the old **Lists and segments** menu in the title row.)
- **Collapse:** the rail's **Hide groups** button folds it to a slim strip in the same place
  with a **Show groups** button; the right column takes the freed width. The choice is remembered
  in this browser (a cookie, `contacts_rail`, so the page loads already folded, and the
  localStorage key `contacts.groups-rail`); without either the rail simply starts open.
- Clicking a row (or the active row, to clear it) keeps your place on the page: it does not jump
  back to the top.
- The rail has its own scroll bar; the page does not grow with the number of groups.

### Filtering

- Clicking a row filters the table to that group (`?in=<id>`) and keeps every other filter in the
  URL (search, status, Filters, sort, page size). The page goes back to page 1. The row shows as
  active.
- Clicking the active row clears the group filter (`in=` is dropped, the rest is kept).
- **Rule-based segments work as filters** everywhere on Contacts: the rail, the toolbar's
  **Lists and tags** picker and the Filters panel's **In group** / **Not in group**. `in=` and
  `notin=` with a rule-based segment use the segment's own rules, so the table, its count, paging,
  the Overview, the feed export and the bulk bar's "select all N matching" all agree. Archived
  contacts are never members of a rule-based segment, so in the Archived view such a filter shows
  nobody.
- A rule-based segment whose rules ask about subscription (for example "Subscribed is no")
  counts unsubscribed people too. Its rail and picker links therefore also set **Status: All**,
  as the segment's own page does, so the table matches its count. A status of Subscribed or
  Pending you already picked is kept. Other group links never change the status, so an All
  stays until you pick another Status pill. The Filters panel has no In group choice on this
  page (the rail and the picker are where you choose it); its Not in group choice needs no
  status change.
- The same group as both **In group** and **Not in group** shows nobody; a short note under the
  filters says so.
- Two large rule-based segments together (one in **In group**, one in **Not in group**) can need
  more values than one database query may carry. The table then shows nobody and says "This
  filter combines too many segment rules. Remove a filter and try again." Bulk "all matching"
  refuses with the same message and changes nothing.
- **Save as segment** in the Overview: when **In group** or **Not in group** is a rule-based
  segment, the view can't be a dynamic segment (a segment rule about a group only sees stored
  members, and a rule-based segment has none), so it is saved as a hand-picked snapshot of
  exactly the people the table shows. **Create report** is not offered for such a view; a note
  says to remove that filter first.
- **Save as segment** keeps you on the filtered list: after a refusal (for example a name that is
  taken) the filter, the count, the typed name and the live or snapshot choice stay as they were;
  after a save the list stays filtered and the box closes.
- **A segment name is always a name** (#875). A name of digits only (such as `42`) is refused for
  every Save as segment, with "Use a name with letters in it, not only digits.", and a name typed
  into Save as segment or into the bulk bar's new list / new segment box is only ever looked up as
  a name, never as a group's id: it can't add people to the group whose id is that number or start
  its automations.
- **A tag name is always a name** (#875). Remove tag in the bulk bar, the Data API's `remove_tag`
  and a report's Remove tag look the tag up by its name only (ignoring case), never as a tag's id.
  Removing the tag named `2025` takes off only that tag, even when another tag's id is 2025, and
  only the removed tag's "Tag is removed" automations start. A name that matches no tag changes
  nothing and says no tag has that name. Add tag works the same way: a tag named `2025` is used,
  or created when there is none, never the tag whose id is 2025.
- **Every form on the Contacts page keeps the filter** (#875): the bulk bar's actions, Import a
  CSV, Add contacts, the Activity size picker, Save as segment and the groups rail. After a refusal
  or a success the list, the count and the filter stay as they were; nothing jumps back to every
  contact, so the next "all matching" action still covers only the filtered people.
- **Save as segment**, snapshot, with a name an existing list, segment or tag already has (ignoring
  case): the people are added to that existing group, and any automation that starts when someone
  is added to it starts for the new members. **Except from a Business review next step** (#872):
  when the box was opened from the review, a name any existing group has is refused with "A group
  named … already exists. Pick a different name", even if you edited the name, and nothing is
  created and nobody is added or enrolled. A save from
  the review only ever creates a new segment under that exact name. The review fills in a name with
  the period's dates, so it is new each period.
- **Add to segment** in the bulk bar still takes hand-picked segments only. A rule-based segment
  fills itself from its rules.

### Managing a group from the rail

Each row has a **More** menu (the three dots):

| Item | Who | What |
| --- | --- | --- |
| Open | everyone | The group's own page, `/lists/<id>`. |
| Rename | everyone | Renames in place. Same rules as the Groups pages: unique per kind (any case), 60 characters, name references (tag rules, steps, forms, reports, webhook keys) follow the rename, all in one step. |
| Import CSV into it | everyone | Lists and hand-picked segments only. Opens Import CSV already pointed at the group (the same as `/contacts?import=<id>`). |
| Archive | admins | Lists and segments only, after a confirm step. Same checks as the Groups pages: not a public topic, not the audience of a scheduled or sending campaign, not the trigger of an active automation. A refused archive says why. |
| Delete | everyone | Deletes the group (never its contacts) after a confirm step, only for a small group nothing else uses: at most 100 member rows, no automation starts from it, no other segment's rules and no automation condition use it, and no campaign was sent to it. Otherwise the item reads **Delete on the Lists page** (or Segments, Tags) and opens `/groups/<kind>` filtered to it, where the full warning lives; if the group changed since the page loaded, the action refuses and links there. |

The menu is a short list of plain buttons and links (Tab moves through them, Escape closes it
and returns focus to the three dots). Results show in a banner above the table; a delete shows
the same banner text as the Lists, Segments and Tags pages.

### Counts

- Hand-picked lists, segments and tags are counted together in one grouped query. The number of
  database queries the Contacts page makes does not grow with the number of groups.
- A rule-based segment's count is **cached** on the segment (`lists.member_count`, counted at
  `lists.member_count_at`, migration `0152`). Counts refresh when a page loads and the count is
  more than **10 minutes** old: each load of `/contacts` or `/groups/segment` recounts at most
  **3** such segments (never counted first, then the oldest) and shows the cached number for the
  rest. The Archived view of `/groups/segment` recounts archived segments the same way. A count
  that was never computed shows a dash, not 0. If recounting fails, the page still loads with the
  cached numbers. A segment whose count failed shows a dash and is tried again after 10 minutes,
  like any other, so it never holds up the others.
- A **broken** segment (see "Rules that use a deleted list, tag, score or stage") never shows a number
  cached before it broke. Its number is the contacts its rules match now (what you see when you open
  it): a count taken while it was broken is shown for up to 10 minutes; after that, or when there is
  none, `/contacts` and `/groups/segment` count it again, at most 10 broken segments per load (those
  counted longest ago first, apart from the 3 above). One not counted on that load shows a dash.
  Archived segments are counted only in the Archived view. When a segment's rules are saved or it
  is turned into a hand-picked one, every segment that names it (at any depth) is counted again on
  the next load, so a count taken while one of them was broken is not shown once it is fixed.
- Saving a segment's rules (the segment page, "Save as segment" in the Overview, "Exclude these" /
  "Require this", "Exclude from this segment", a report saved as a dynamic segment, the assistant's segment
  tools) recounts that
  segment at once.

### The other ways in

- The toolbar's **Lists and tags** picker filters the table the same way as the rail.
- The Overview no longer has a **Groups** card: the rail (or, on small screens, the **Groups**
  button) is the one place for lists, segments and tags.

## Saved views

Issue #835.

A **view** is a named set of filters, a sort and the visible columns of the contacts table, kept
in the groups rail and opened with one click. It is a way of looking at your contacts. A
**segment** is a group you can send to; a view is not, and saving one never changes who is in
any group.

### Where they are

- A **Views** section at the top of the groups rail, above Lists. Each row is the view's name;
  a shared view carries a small **Shared** marker.
- Clicking a row opens `/contacts` with that view's filters, sort and columns. The row shows as
  active while the page's filters and sort match the view (search, status, every Filters choice,
  In group, Not in group, Archived, sort and its direction). Paging (page, page size) and the
  Overview's own options (period, feed) are not part of a view. Like the other rail rows, a view
  link keeps your place on the page.
- The rail's search box filters views too.
- While you have no views, the section shows one line of help: "A view remembers your filters.
  A segment is a group you can send to."
- Under 1024px the section is in the Groups drawer like the rest of the rail; at 390px nothing
  scrolls sideways.

### Saving and updating

- When at least one filter or a search is set (the Archived view alone counts) and the page
  matches no saved view, the section shows **Save this view**. It asks for a name (1 to 60
  characters) and saves the current filters, sort and visible columns as a private view.
- After you open a view and change a filter, the sort or the columns yourself, the section shows
  **Update view** (stores the current filters, sort and columns in that view) and **Save as new**
  (asks for a name). Update view is offered only when you may change that view. Opening a view
  never offers it by itself.
- Names: one person can't have two views with the same name. Spaces at either end are removed,
  runs of spaces inside count as one, and capital letters don't count as a difference, accented
  ones included ("Été" and "été" are the same name). Other people may use the same name. When an
  admin renames someone else's shared view to a name its owner already uses, the message says the
  owner already has a view with that name.
- After **Save this view**, **Update view**, **Save as new**, **Rename**, **Share with the team**,
  **Make private** or **Delete**, you stay on the same filtered page. A saved or updated view is
  shown as the active view, and focus moves to its row (to the row's menu button after Rename or
  sharing, to the rail's search box after Delete).
- When two views have the same filters and sort, the one you opened is the one highlighted and
  the one Update view writes to. Switching workspace mode loads that mode's columns and does not
  count as a change to the view.
- Limits: one person keeps at most 100 views, and at most 100 views are shared with the team.
  Saving past a limit is refused with a plain message; nothing is replaced.
- An address too long to store (over 4,000 characters) is refused with "This filter is too long
  to save as a view. Remove a filter and try again." It is never cut short, so a view never
  stores fewer filters than you see.
- The same company metric conditions in another order are the same view.
- What is stored: the page address is read through the same filter parser the table uses, and
  only the parameters it recognises are kept, in a fixed (canonical) form. Anything else in the
  address is dropped, and no raw query string is ever stored or replayed. The sort is kept only
  when it is one of the table's sortable columns. Columns are kept only when they are known table
  columns.

### Row menu

| Item | Who | What |
| --- | --- | --- |
| Rename | the owner, or an admin for a shared view | Renames the view (1 to 60 characters). |
| Share with the team | admins | Everyone signed in sees the view, with the **Shared** marker. |
| Make private | admins | Only the owner sees it again. |
| Delete | the owner, or an admin for a shared view | Deletes the view after a confirm step. Contacts and groups are not touched. |

- A private view is seen only by the person who made it; nobody else, admins included, sees it
  or can change it.
- A shared view shows for everyone. Only its owner or an admin can rename, update or delete it.
- The server checks every change: a hand-made request for someone else's private view answers
  "View not found.", and a member changing someone else's shared view is refused. The same
  permission is part of every write, so a view that changed hands after it was read is not
  written ("View not found.").
- Deleting a user deletes their private views. Their shared views stay (with no owner), and
  admins can still change or delete them.

### When a view no longer fits

A saved view never opens wider than it was saved. Its link carries the stored filter exactly as
saved; nothing is dropped from it.

- **In group names a deleted group:** the filter stays, so the table shows nobody (as the same
  address typed by hand does; group ids are never reused). A note above the table says: "This
  view filters by a group that was deleted, so it shows nobody. Change the filter or delete the
  view."
- **In group or Not in group names an archived group:** the filter still works and a note says
  the group is archived (unless it is also a broken segment, below).
- **Not in group names a deleted group:** who is outside a deleted group can't be known, so the
  table shows nobody (#836, as for a broken segment), and a bulk action on "all matching" reaches
  nobody. The filter stays in the view and a note says so.
- **Not in group names a broken segment** (one that still exists, archived or not): the table shows
  nobody, the same as for a deleted group, and the note says the segment's rule is broken: fix the
  segment's rule or change the filter.
- **In group names a broken segment:** the table shows who the segment matches now, the same as
  the segment's own page (its broken rule matches nobody), and the note says the view may not show
  the contacts it should: fix the segment's rule or change the filter.
- The Overview's tiles and Needs attention rows use the same filter, so with Not in a deleted group
  or a broken segment every number there is 0 too.
- **Anything else a view can name** (a company, a pipeline stage, a form, a campaign, a score in
  Score or Band): when it was deleted, the filter matches nobody and a note says which kind it
  was. A score filter on a deleted score matches nobody even though a missing score otherwise
  reads as 0. A topic no longer on the preference page keeps matching the opt-outs still on
  record, with a note.
- The note comes from the filter on screen, not from the link, so it stays while that filter is
  shown: after a sort, a new page or another load. The same filter typed by hand gets the same
  note, worded for a filter instead of a view.
- A view in this state is still shown as the active view (what is on screen is what it stores),
  and Update view is not offered until you change something.
- **Before it happens:** deleting or archiving a list, segment or tag (rail menu, the Lists,
  Segments and Tags pages, a group's own page) says how many saved views you can see use it. For
  Delete the two kinds are counted apart: "N saved views filter by this group and will show
  nobody. M saved views leave this group out and will leave nobody out." For Archive: "N saved
  views filter by this group. They will keep working and show a note."
- **Rail actions keep your place:** renaming, archiving or deleting a list, segment or tag from the
  rail, and creating one with the rail's +, keep the current filters, sort and scroll position.
  Focus returns to the row's menu after Rename, to the rail's search box after Delete or Archive,
  and to the new row after creating one. **Build with rules** still opens the new segment's page.
  If the group you just deleted or archived is in the filter on screen, its note appears at once. The Contacts page counts them from the views it already
  loaded; the Groups pages and a group's page read the views with one query.
- **A filter too large for one query** (two big rule-based segments): the view opens and the
  table shows the usual message, "This filter combines too many segment rules. Remove a filter
  and try again.", never an error page.

### Columns and workspace modes

Column choices are saved in this browser, per workspace mode (`contactColumnsStorageKey`:
`contacts.columns` in Email, `contacts.columns.<mode>` in CRM and Sales). Views are **not** per
mode: a view is stored on the server, so it is the same in every mode and on every device. Its
columns are applied when you open it, and saved into the current mode's column choice, exactly as
if you had picked them in the column menu. A view saved with no column list leaves your columns
as they are. Saving with no column ticked stores no column list.

### Storage

Migration `0154`: table `contact_views` (`owner_user_id` → users, `name`, `filter` = the canonical
parameters as a JSON object, `sort`, `dir`, `columns` = a JSON array or NULL, `shared` 0/1,
`position` = order in the rail, oldest first, `created_at`, `updated_at`). The Contacts page reads
every view it may show in one query, so the number of queries does not grow with the number of
views or groups.

## Segment rules

Issue #826.

### Starting a segment with rules

On Contacts, **New segment** (the **+** on the rail's Segments section) asks how to fill it:

- **Pick people by hand** (the default): an empty hand-picked segment, as before. Fill it by
  importing a CSV into it or by ticking contacts in the table.
- **Build with rules**: the segment is created and you land on its page with the rule editor
  already open. Until you save rules it is an empty hand-picked segment.

Filtering the table and choosing **Save as segment** in the Overview still works too.

### Editing rules and the live count

On a segment's page, **Add rules** (hand-picked) or **Edit rules** (rule-based) opens the rule
editor. While you edit, a line under the conditions says **N people match**. It updates a moment
after each change; only the answer to the latest change is shown, and it reads *Counting…* while
it waits. When a condition is not finished (no tag picked, no number typed), the line says which
condition and why instead of a number.

The number is counted exactly like the segment's own member count at the top of the page (active
contacts: subscribed or pending, not archived; when a rule asks about subscription, the rules
decide), so it does not change when you save.

The count comes from `POST /lists/<id>/count` (form field `rules`, the rules as JSON). It changes
nothing, needs a signed-in user (a signed-out request is sent to the sign-in page before it
reaches the count; the count's own 401 is only a fallback), refuses a cross-site request like every other
signed-in POST, and checks the rules the same way as saving: an unusable rule set gets a 400 with
the reason. A request body much larger than the rules limit is refused with a 413 before it is
read.

### Saving rules safely

**Save rules** checks every condition with the same code that builds the segment
(`compileRule`). It is refused, with a message, and the stored rules are left exactly as they were
when:

- the rules can't be read (not valid JSON, or not a rule set);
- there are no conditions (to stop using rules, see below);
- there are more than 30 conditions;
- the saved rules would be longer than 8,000 characters (nothing is ever cut short);
- a condition is not finished or not valid (the message names it: "Condition 2 is not finished");
- an **is in / is not in** condition names a segment built from rules (see "A segment inside
  another segment's rules" below).

A condition marked as using a deleted list, tag or score (shown as "Deleted list", "Deleted tag" or
"Deleted score") is kept as it is and matches nobody (see below); at least one other condition must
work.

The shortcuts that add a condition for you (Exclude or Require from a filter, and **Exclude from
this segment** in the bulk bar) follow the same 30-condition and 8,000-character limits and say so
instead of adding one, so the segment can always be saved in the editor.

Saving never turns a rule-based segment into a hand-picked one, and never the other way round
except when you add rules to a hand-picked segment.

### Turning a rule-based segment back into a hand-picked one

The rule editor of a rule-based segment has **Turn into a hand-picked segment**. It asks first:
the people who match now (the number at the top of the page) become the segment's hand-picked
members, the rules are removed, and from then on nobody joins or leaves unless you add or remove
them. Members it had stored from before it had rules are replaced by that list. Nothing is sent
and nobody is enrolled in an automation by this.

### Rename and delete on the group's page

A list, segment or tag page has **Rename** and **Delete** next to Edit details (companies are
renamed from the company page and can't be deleted). They do exactly what the Lists, Segments and
Tags pages do, with the same code:

- **Rename**: unique per kind (case does not matter), 60 characters at most; tag and list names
  used elsewhere follow the new name. For a tag that is every condition that names it: segment
  rules, Condition steps, an automation's contact conditions, "Until specific conditions are met"
  waits, scoring conditions, saved reports' filters, forms' conditions and their Add tag / Remove
  tag actions, and exit goals, and also tag steps, auto-tags on open and click, and webhook keys.
  "Has tag" and "does not have tag" match the same people before and after. A condition is
  rewritten only when it names the tag the way it is read: segment rules, scoring conditions and
  report filters compare tag names exactly (a rule on "vip" while the tag is "VIP" matches nobody,
  and still names "vip" afterwards); automation conditions, forms, steps and webhook keys ignore
  capital letters. The rename and every rewrite happen in one step: if anything fails, nothing is
  renamed. If someone saves one of those items at the same moment, the rename starts again from what
  was saved; if that happens twice in a row, nothing is renamed and the message names the item.
  A condition created while the rename runs, still naming the old tag or list, is caught right
  after: the rename looks once more and rewrites it the same way. If a new tag or list took the old
  name in that moment, rules naming that name are left for the new one, and the message says so.
  If something still names the old one after that (it was saved again at that very moment), the
  rename is kept and the message names where, split by what happened to it:
  - Segment rules, scoring conditions, Condition steps, an automation's contact conditions and
    "until conditions are met" waits (older single tag and list conditions too) are **marked** as
    using a deleted tag or list, so they match nobody. Of those, segments and automation rules that
    say "does not have" or "is not in" show under **Needs attention** on the Dashboard (such an
    automation pauses at that rule); a marked "has" rule in an automation, and a scoring condition,
    simply match nobody and are not listed there.
  - Forms, saved reports, saved contact views, webhook keys, exit goals, start triggers, steps that
    change several tags and campaigns are **not marked** and do not show under Needs attention: the
    message names them, and they need fixing by hand.
  - If the marking itself fails, the message says those items were not marked.
  - If the check itself can't finish, the rename is still kept and the message says the check did
    not finish.
  An exit goal on the renamed tag still works (goals go by the tag itself, not its name) and is not
  reported; nor is, on a rename that only changes capital letters, anything whose reader ignores
  capital letters (it still works). Open what the message names and pick the tag or list again.
- A tag or list can't be renamed to a name that rules, steps, forms, webhook keys or the Luma setting
  already use for a group that doesn't exist (matched the way each one reads names, as above):
  "has tag Customer" with no Customer tag matches nobody, and would start matching once a tag is
  renamed to Customer. The message lists where; change those first or pick another name. The same
  goes for merging into a new name.
- A tag can't be renamed or merged while another tag has the same name apart from capital letters
  (automation conditions and forms can't tell the two apart). Merge those two first.
- **Merge** (tags or lists, on the Tags and Lists pages) moves the members into the group you keep
  and points everything at it, in one step that either all happens or not at all: start triggers,
  older list conditions, campaigns and their audiences, the email topic of campaigns and automations
  and who opted out of that topic, every condition that names a merged group by id or a merged tag
  by name (the same places as a rename), forms' list conditions and Add to list actions, saved
  reports' audience filters, saved contact views' In group, Not in group and topic filters,
  "Opens an email" triggers limited to a group, topic triggers and exit goals. A contact already in
  the kept group is kept once.
- **Merge and the newsletter archive's Auto-publish lists.** A campaign sent to an Auto-publish list
  is published on the public newsletter archive, and only an admin picks those lists, so a merge never
  adds one:
  - Merged into a group you already had that is **not** picked: the merged lists are taken out of
    Auto-publish and the kept one is **not** added. The message says so, for example "“A” was set to
    auto-publish to the public newsletter archive. “B” was not added. To publish campaigns sent to
    “B”, tick it in Settings, Newsletter archive."
  - Merged into a group that is already picked: the merged lists are taken out, the kept one stays
    (once). Nothing more is said.
  - Merged into a **new name** (a new group made by the merge): the new group takes the merged
    lists' place, because it has no earlier use of its own. The message says "Campaigns sent to
    “New” are published to the public newsletter archive, as “A” was."
  - No merged list picked: the setting is not touched.
  Other picked lists stay, in their order. Campaigns already sent are never published by a merge.
  The Merge window says what will happen before you confirm when a selected list is picked.
  Rename, delete and archive do not change the setting.
- An item saved at the same moment as a merge is handled as for a rename, and so is anything
  created while the merge runs: looked for once more after the merge (the conditions, and the start
  triggers, older list conditions, campaigns, audiences, topics, opt-outs and Auto-publish lists
  above; a merged list put back in Auto-publish meanwhile is taken out again, or replaced by the new
  group after a merge into a new name, under the same rules),
  rewritten or repointed, and anything still left is named in the message and marked or not exactly
  as for a rename. A set of conditions saved in that moment that names two of the merged groups
  (including the one you keep, such as "has VIP or does not have Gold" when VIP is merged into Gold)
  is never rewritten: the merge changed what it means. In a segment, a scoring condition, a Condition
  step, an automation's contact conditions or a rules wait, every condition in that set is marked as
  using a deleted tag or list, so it matches nobody, or its automation pauses at it. Segments, and
  automation sets with a "does not have" or "is not in" condition, then show under **Needs
  attention**; a scoring condition, or an automation set with only "has" or "is in" conditions, is
  marked but not listed there, and the message says so. In a form, a saved report, a saved view or
  exit goals such a set is not marked and does not show under Needs attention: the message names it
  as changed in meaning, to fix by hand. A condition on a merged group now means the kept group: "has VIP"
  merged into Gold matches everyone with Gold, including people who had Gold before.
- A merge is refused while one set of conditions (a segment's rules, a scoring condition, an
  automation's contact conditions, a Condition step, a wait, an automation's exit goals, a report
  filter, a form's conditions or a saved view) names two of the groups being merged: "has VIP or does not have Gold" would match
  everyone once they are one tag, and "has VIP and does not have Gold" nobody. The message names
  where; change those conditions first.
- A merge is also refused when a campaign, whatever its status, sends to one of the groups and
  excludes another (a canceled campaign can be reopened as a draft and a sent one duplicated with its
  audience, and either would then mail the people it excluded), directly or through the rules of a segment it
  sends to or excludes; and when a list that is a topic on the preference page would be merged into
  a list that is not a topic (its opt-outs and its place on that page would be lost). The campaign
  check is made again inside the merge itself: a campaign saved like that while the merge runs stops
  it with the same message, and nothing is merged: every group stays as it was, and no new group is
  made. If that campaign was changed back before it can be named, the message says a campaign saved
  at the same moment stopped the merge; nothing was merged, and you can try again.
- **Delete**: removes the group and its memberships, never the contacts. A group a campaign was
  sent to can't be deleted. The dialog lists everything that depends on it (see "Deleting a list,
  segment, tag or score" below). You must type `delete` to confirm when it has more than 100
  members, an automation starts from it, or an active automation or a scheduled campaign depends
  on it; the server checks this again when you confirm. An active automation that starts from it
  is paused; a draft or paused one just loses that trigger. Rules and conditions that used it are
  marked as using a deleted list or tag. A rule-based segment has no stored members, so its dialog
  says only that contacts are kept. After deleting you land on the Lists, Segments or Tags page
  with a "Deleted" note.

### Rules that use a deleted list, tag, score or stage

A condition can name a list or segment (**is in / is not in**), a tag, a topic, a score (**Score
value**, **Score band**) or a pipeline stage (**is / is not**). When that thing is deleted:

- **In a segment** the condition matches nobody. It is never left out of its segment: a segment that
  matches **all** conditions then matches nobody (its count is 0, nothing is sent to it, nobody is
  enrolled from it); one that matches **any** condition keeps its other conditions. This holds for
  "is" and "is not" alike.
- **In an automation** it depends on where the condition is and how it reads. In one list:
  - **Contact conditions, Condition steps and "Until specific conditions are met" waits.** A
    condition about being **in** the thing ("is in list X", "has tag X", "score is above 20",
    "stage is S") is simply **false**: a Condition step takes its NO lane, as before. A condition
    about being **outside** it ("is not in list X", "does not have tag X", "score is not in band",
    "stage is not S", "opted out of topic X") can't be answered any more, because nobody can say
    who was outside something that is gone. It counts as false, and the first time a contact
    reaches it the automation is **paused** and tagged **uses deleted list**; the contact stays
    where they were and nothing is sent. Contacts who start while it is paused wait as pending
    starts, and so does the contact whose start found the problem. Each pending start keeps the
    rules its live start would have had: for a "Restart if they are already in it" automation, a
    start the automation caused itself (its own tag step, say) never restarts a running pass, and a
    contact who was already a member is not restarted, when you later choose **Enroll pending**.
  - **Exit goals.** A goal on a list, segment, tag or stage that no longer exists can never be met,
    which would remove the automation's stop condition, so the automation can't be activated or
    resumed until the goal is changed or removed (the activation check names it). A goal on a
    segment with a Broken rule pauses the automation the first time a contact is checked.
  - **"Added to segment" starts** on a broken segment are not checked at all while it is broken
    (nobody starts, nobody is paused by it); see below for what happens on repair.
  - Fix or remove the condition, then resume the automation; the activation check names what to
    fix.

**Broken segments.** A rule-based segment with such a condition, or one whose condition names a
segment that has one (at any depth), shows **Broken rule** on the Segments page and on its own page.
The Segments page can show only those (**Show only those**, `?broken=1`). A broken segment is never
used as if it were whole:

- **In automation conditions** any use of it ("is in segment X" or "is not in segment X") can't be
  answered: it counts as false and the automation is paused the first time a contact reaches it.
  Exit goals and starts on it work as described above.
- **In the Contacts and segment member filters**, "not in" a deleted group or a broken segment
  matches nobody, so a bulk action on "all matching" can't reach everyone.
- **Inside another segment's rules** a rule-based segment can't be named at all (see "A segment
  inside another segment's rules" below).
- **Campaigns**: a campaign whose audience includes or excludes a broken segment, or a group that no
  longer exists, is not sent. Sending or scheduling it (Compose or the Data API) is refused with
  "Not sent: the audience uses a deleted list or score. Fix the audience and send again." A
  campaign already scheduled is held at its send time: it stays scheduled, nobody is sent to, and it
  shows "Held, not sent. Fix the audience, then open the campaign and schedule it again." on the
  campaign, the Campaigns page, the activity feed and the Dashboard's Needs attention notice. Nothing
  releases it by itself: choose **Edit**, fix the audience, then schedule or send it again. An
  exclusion is never dropped to let a send go ahead.
- **"Added to segment" starts** on a broken segment are not checked while it is broken: the people
  already in it stay recorded, so fixing it does not start them again. Someone who started matching
  while it was broken is new when it is fixed and starts then (as a pending start if the automation
  is paused, which a delete does).
- **Turn into a hand-picked segment** is refused while the segment is broken (it would keep nobody
  and silently empty any campaign exclusion that uses it). Remove or fix the condition first; the
  segment is then whatever its remaining conditions say, and the page shows the count.

**Scoring conditions.** A score condition (Settings → Scoring) that names a deleted list, tag, topic
or stage, or a broken segment, is **frozen**: it awards nothing new and takes back nothing, so a
delete never moves people across score-based audiences. **Rebuild** keeps a frozen condition's
points too. Fixing the condition starts it again: it is re-checked at once, in chunks over the next
few heartbeats, and that can move many people across bands at the same moment (which can start
"Score changes" automations). Saving the fix says roughly how many contacts will gain or lose its
points.

**Tags deleted before this release.** Tag conditions name the tag, so a tag deleted before this
release looks exactly like a tag nobody has used yet: "does not have tag X" for it still matches
everyone, as it always did. To check, open the segment or automation and look for a tag that no
longer appears in the Tags list; remove or re-pick that condition. Deleting a tag from now on marks
every condition that names it (**Deleted tag**), matched the way each place matches tags: exactly in
segments and scoring, ignoring case in automation rules.

**Company groups.** A company group is derived from contacts' company and is removed when its last
member leaves, unless a condition, a campaign audience, a start trigger or an exit goal names it.
Then it is kept, empty, so "is not in <company>" stays true for everyone, as for any empty group.
Company groups removed this way before this release are gone: a condition that still names one
reads as naming a group that no longer exists (it matches nobody, and in an automation "is not in"
it pauses the automation), and the editor marks it. To fix it, remove the condition, or pick the
company again (its group comes back as soon as a contact has that company). In a segment, removing
the condition gives exactly the behaviour from before this release: an emptied company group
excluded nobody, and a segment without the condition doesn't either.

**In the rule editor** such a condition shows **Deleted list**, **Deleted tag**, **Deleted score** or
**Deleted stage**. Remove it, or pick another one to clear the mark. Data from before this existed
needs no step: a stored condition already marked as using a deleted list matches nobody from the
first load (so a segment like "tag is customer AND is in list VIP" whose VIP was deleted earlier now
matches nobody rather than everyone tagged customer), and it is listed under Needs attention.

### A condition whose value isn't text

A stored condition whose value is not text (a number, a yes / no, a list), written by hand or
restored from an old backup, no longer causes an error.

- In a segment, such a condition matches nobody, and so does an empty (`null`) entry in the
  segment's list of conditions. Either one marks the segment **Broken rule** ("A rule here has a
  value that could not be read"), and its sends are held. The segment's page still opens: an empty
  entry shows as **Could not be read** with a Remove button.
- Renaming, merging or deleting a list or tag now completes where it used to fail. A condition
  whose value is not text is left as stored, with two exceptions that work as before or as their
  text would: a number naming a list in a segment's conditions is still rewritten by a merge, and a
  number in a scoring condition or an "until conditions are met" wait is treated as its text.
- A number in an automation's conditions was always read as its text.

### A condition that isn't finished

A condition is **not finished** when it can't be turned into a question about a contact: "does not
have tag" with no tag picked, "is in list" with no list, a custom field condition with no field
name, a kind or operator the app doesn't know, or an entry in the list of conditions that isn't a
condition at all (a bare word or number). Saving refuses one everywhere segment rules are stored
("Condition 2 is not finished (Tag). Fill in every box, or remove it."), but one can still be
stored by hand, restored from an old backup, or written by an older version.

Before, such a condition was left out of its segment. A segment that matches **all** of its
conditions then lost one of them, and a segment whose only conditions were unfinished had none left
and matched **every contact**: a campaign to it would have mailed everybody. Now:

- **In a segment** an unfinished condition matches nobody. It is never left out. A segment that
  matches **all** conditions then matches nobody, whatever its other conditions say. A segment
  that matches **any** keeps its other conditions: it still matches the people they match, and only
  the unfinished condition adds nobody. Either way the segment shows **Broken rule** ("A
  condition here is not finished"), it is listed under the Dashboard's **Needs attention**, its
  count is taken the way a broken segment's is (above), and it gets every protection a broken
  segment has: campaigns that send to it
  or exclude it are held or refused, automations that use it are paused, and scoring conditions
  that name it are frozen. Open the segment, finish the condition or remove it, and save.
- **In an automation** (contact conditions, Condition steps, "until conditions are met" waits) an
  unfinished condition was already counted as false, and still is. An entry that isn't a
  condition at all used to be dropped before the check. Now it can't be decided, the same way a
  "not" rule on a deleted list can't (above): the automation is **paused** at that point and
  labelled **condition not readable**. A Condition step takes neither lane and a wait is neither
  met nor timed out: the pass stays at that step. Contact conditions let nobody in, and a start
  that came from a trigger, a form or another automation is kept as a pending start, decided on
  resume like every start while paused. The pass says "Paused: a condition could not be read",
  the automation is listed under **Needs attention** with the part (Condition step, wait step or
  contact conditions), Simulate stops at that step, and the enroll count shows nobody as
  eligible. The editor doesn't show the entry; open the step (or the contact conditions), check
  them, save, and resume the automation. Saving writes only the conditions you see.
- **In a scoring condition** an unfinished condition already made the whole rule match nobody, and
  still does. An entry that isn't a condition at all, beside real conditions, now **freezes** the
  rule, the way a condition on a deleted list does: it awards no new points and takes none back,
  so nobody's score moves because of it. Save the rule again in Settings, Scoring to unfreeze it.
  A rule made only of such entries matched nobody before and still does.
- **In a report** the filters are read the same way as a segment's. A filter the report builder
  accepts but that doesn't compile (a "field contains" filter with no field name, "last opened
  within N days" with 0 or a value that isn't a number, "opens in the last 90 days" with a
  negative number or one that isn't a number) used to be left out, so the report showed everyone. It now shows nobody. A report is
  never sent to, so nothing is held.

How an owner finds out: the segment's page and the Segments page show **Broken rule**, the
Dashboard lists it under **Needs attention**, and a campaign held for it says "Held, not sent. Fix
the audience, then open the campaign and schedule it again."

A segment with **no conditions at all** (an empty list, which no save path writes) is unchanged:
it matches every contact that isn't archived, as it always has. It isn't broken, because nothing in
it failed to compile; saving one is refused ("Add at least one condition").

### Closing the remaining gaps (#870)

Each of these only makes a broken rule do less, or stop. Nothing healthy changes.

- **Enrolling from a segment by hand.** The automation's **Enroll contacts** dialog, its count and the
  queued rest refuse a segment that is broken (the same check that holds a campaign to it): "Not
  enrolled: this segment uses a deleted list, tag or score, or a condition that could not be read
  or is not finished. Fix the segment, then enroll again." A queued enroll from such a segment is
  dropped; nobody is enrolled.
- **Enrolling from the bulk bar.** **Add to automation** with "Select all matching" is refused the
  same way, with the same message, when the selection comes from a broken segment's rules: on that
  segment's own page, or on Contacts filtered to it ("In group"), including a Contacts link opened
  from a report. Contacts you tick one by one are still enrolled, as before. A healthy segment, a
  list and every other bulk action work as before.
- **Enrolling at Activate.** When a segment you ticked in the Activate confirm can't be used any
  more by the time contacts are enrolled, nobody is enrolled from it and the page says so: "Skipped
  “Name”." followed by the reason. The automation is still turned on.
- **A deleted-thing mark that isn't text.** A stored condition carrying a deleted mark that is not
  text already matched nobody. Its segment is now **Broken rule** ("A rule here has a value that
  could not be read"), so a campaign that sends to it or excludes it is held.
- **A list stored as a list of ids.** A condition whose list is stored as a list (`[12]`) instead of
  one id names nothing when it runs. A merge used to turn it into the survivor's id, so it suddenly
  named a real list. A merge now leaves it as stored, naming nothing, in every place rules are kept.
- **The assistant's trigger notes** skip an entry in a trigger segment's conditions that isn't a
  condition, instead of failing every contact change the assistant makes.
- **The live count** in the rule editor says "Can't count yet: condition N could not be read.
  Remove it or set it again to see who matches." while an entry can't be read, instead of failing.
- **Turning such a segment into a hand-picked one** is refused with "condition N could not be
  read" (or "is not finished"), no longer "uses something that was deleted".
- **Resuming an automation.** Activating (or resuming) an automation whose Condition step, or
  "until conditions are met" wait, holds an entry that isn't a condition is refused for that step:
  "A condition here could not be read. Open the step, check its conditions and save."
- **The enroll counts** (the list preview's "don't match the contact conditions", and the reason a
  contact page gives) now say nobody gets in when the contact conditions hold such an entry,
  matching what an enroll does (nobody gets in and the automation pauses).
- **Needs attention** on the Dashboard is headed "something uses a deleted list, tag or score, a
  condition that could not be read, or one that is not finished".
- **A frozen scoring rule** shows "Frozen: a condition here could not be read." on its row in
  Settings, Scoring. It awards and takes back nothing until it is saved again (unchanged).

### Closing the widening gaps (#886)

An audit found more places where a rule could quietly match more people than it says. Each fix below
makes a rule match fewer people, or stop, or be refused when saved. Two of them (number fields and
Yes / No fields) change which contacts a healthy rule matches, on purpose: they now match what the
contact page shows. See "What changes for rules you already have" at the end of this section.

- **Save as segment and Create report keep the score filters.** A Contacts filter on a score value
  ("Lead score is at least 50") or a score band ("Lead score band is Hot") now becomes the same
  condition in the saved segment or report. Before, those two filters were dropped, so the saved
  segment matched everyone the other filters matched. Every Contacts filter is now either turned
  into a condition or named in the note that says it can't be (and the view is saved as a
  hand-picked snapshot instead). **Create report** is refused, with the filters named, when the view
  uses one a report can't: a score or score band, a rule-based segment in In group or Not in group,
  the search box, company name, site activity, "opened N of the last M emails", a campaign, the
  address check, archived contacts, unsubscribed since, going cold, awaiting reply, in no list, or
  the pending status, or a form. Before, the report opened without them and showed more people than the table.
- **Renaming or removing a score band.** On a score's page in Settings, Scoring:
  - **Renaming a band** (changing its label in place) rewrites every condition that names it:
    segment rules, Condition steps, an automation's contact conditions, "until conditions are met"
    waits, "Score changes" start triggers set to "enters band", and saved contact views filtered by
    that band. The contacts in the band move to the new label in the same step, so every condition
    matches the same people right away. A rename is not a change of band: nobody counts as entering
    or leaving one, and no automation starts because of it. Two bands can swap labels in one save.
    If anything fails, nothing is saved.
  - **Removing a band** marks every condition that names it as using a deleted band (the rule editor
    shows **Deleted band**). Such a condition matches nobody, "is in band" and "is not in band"
    alike. In a segment it makes the segment **Broken rule**, so campaigns to it are held. In an
    automation "is not in band" pauses the automation the first time a contact reaches it, as for a
    deleted score. A "Score changes" start set to a removed band simply never starts anyone.
  - A band label that no longer exists on its score (removed before this release, or by hand) is
    read the same way even when the condition was never marked.
  - Removing a band and giving its label to another band in the same save counts as a removal and a
    rename: conditions on the removed band are marked, and a start trigger or a saved view on it is
    moved to "(deleted) label", so none of them picks up the other band's people.
  - Removing a band can move its people into another band. A "Score changes" start set to "enters band"
    on that band then starts for them, as for any other move. (A rename moves nobody.)
  - If the bands were changed after you opened the page (in another tab, or by someone else), your
    save is refused and nothing changes. Reload the page and make your change again.
- **Day counts and dates must be filled in.** "Opened any email", "Clicked any email" and "Contact
  created within the last N days" need a whole number of days, 1 or more. "Contact created before"
  and "after" need a real date (YYYY-MM-DD). A blank, 0 or text used to be read as 0 days
  (so "opened in the last 0 days" matched nobody and "NOT in the last 0 days" matched everyone), and a
  date like "soon" compared as text. Now such a condition is **not finished**: saving refuses it, and
  one already stored matches nobody and marks its segment **Broken rule** (see "A condition that
  isn't finished" above). The editor uses a number box or a date box for these, with the right hint.
  - A stored "2.5" days is still read as 2 days, and a stored date of only a year or a month ("2026",
    "2026-01") still compares as before. They can't be saved again: the next save asks for a whole
    number of days or a full date.
  - Values that already worked keep working: "30.0" and "+30" are whole numbers, and a date may have a
    time, a time zone or single digits ("2026-01-15T10:00:00Z", "2026-1-5"). A date without a time
    zone is read as UTC, as before.
  - A day count can be at most 36,500 (100 years) when you save. A longer one that is already stored is
    still read, unless it is so long that no date can be worked out from it: that one matches nobody.
    ("NOT in the last 99999999999 days" used to match everybody.)
  - A scoring condition with a missing day count or date is frozen: it gives and takes back no points
    until you fill it in and save.
- **Number comparisons on a custom field ignore text.** "Custom field age > 30" used to read a
  value that isn't a number as 0, or as the number it starts with: "n/a" counted as 0 and "100 Main
  St" as 100. Now only a value that is a number takes part (it may have a sign, a decimal point or an
  exponent, like "1e3"); any other value matches neither "=", "≠", ">" nor "<". This changes results
  on purpose. People whose field holds text such as "n/a" or "1,000" are no longer matched by a number
  condition. **If you exclude a segment with such a condition from a campaign** ("exclude age < 18"),
  those people used to be excluded and now are not, so they get the campaign. To keep them out, add a
  condition for the text value (age = n/a, with "Match any") or fix the values.
- **Yes / No custom fields compare the way they are shown.** A Yes / No field shows Yes for yes,
  true, 1 and on (any capital letters), and No for no, false, 0 and off. A condition "is Yes" or
  "is not Yes" now reads the value the same way: before, only the exact word "yes" matched. A field
  that is not a Yes / No field compares as before.
- **More than 10 conditions are refused, never cut.** An automation's contact conditions, a
  Condition step, an "until conditions are met" wait and a scoring condition hold at most 10
  conditions. Saving more used to keep the first 10 silently, which could drop a narrowing
  condition. Now saving is refused ("At most 10 rules per condition."), also when some of the
  conditions could not be read. Rules already stored are read as before.
- **Deleting a company marks the conditions that name it.** "Company is Acme" in a segment, a
  Condition step, contact conditions or a wait is marked as using a deleted company: it matches
  nobody, and a segment holding it is **Broken rule**. The company's Delete confirmation lists the
  segments and automations that name it. A condition naming a company that is already gone is read
  the same way.
- **A segment whose stored rules can't be read is broken.** If a segment's stored rules are damaged
  (not valid rules), the segment used to be treated as hand-picked and sent to whatever members it
  had stored. Now it matches nobody, shows **Broken rule** ("A rule here has a value that could not
  be read"), and campaigns to it or excluding it are held. Open the segment and save its rules again.
- **Deleting a tag or list covers forms.** A form outcome condition "contact has tag X" or "is in
  list X" naming a deleted tag or list is marked and counts as false, so "does not have tag X" no
  longer becomes true for everyone. The delete dialog lists the forms.
- **Renaming and merging cover more places**: a form question that adds a tag or a list (Maps to),
  the "Added to a list, segment or tag" scoring rule's list, and sign-ups still waiting for their
  confirmation email to be clicked (the lists and tags they asked for). Before, a rename left them
  naming the old name, so confirming could create a new list with the old name.
- **Picking a new tag, stage or topic clears the deleted mark**, as picking a new list or score
  already did, in form conditions too (which now show **Deleted tag** or **Deleted list**). Before, the
  condition kept matching nobody after you fixed it. Changing the comparison ("has" to "does not
  have") clears the mark and the deleted value, so you pick again.
- **"Did not submit" and "did not happen" say how far back records go.** Form submissions are kept
  as long as each form's retention setting says (365 days unless changed), and site visits and
  events for 180 days. A "did not submit" condition (and "NOT path contains" or "did NOT happen" on
  site activity) shows that limit beside it. A window longer than the records is refused when saved
  ("Form submissions only go back 90 days. Use 90 days or fewer."), because older activity is gone
  and the condition would match people who did act. With "any form" the shortest retention of all
  forms that are published or have had submissions counts; a draft nobody filled in does not. A blank
  window ("ever") is still allowed and means "as far back as records go". This is only checked when
  you save. A longer window that is already stored reads the same records as a shorter one would, so
  an automation holding it can still be activated and resumed.
- **A failed read is not "does not match".** When a Condition step, a wait or contact conditions
  can't be read from the database (a passing error), the pass is retried later instead of being sent
  down the NO lane or kept out. Passing errors only add up when they follow each other: once a wait has
  read well, the count starts again. One contact's failure never holds up other contacts. A contact
  whose contact conditions could not be read when a trigger fired is not lost: they are listed on the
  automation's page with the contacts who triggered it while it was paused, for you to enroll or
  discard. When you enroll them, anyone who still can't be read stays on that list. Someone who starts
  the automation another way in the meantime leaves the list, so nobody is started twice. The same happens to an automation's contacts when starting them fails, and every other
  automation goes on as usual.
- **Contact conditions run one question per condition.** Two large segments named in contact
  conditions used to be combined into one database question that could pass the database's limit, so
  nobody got in. Each condition is now its own question.
- **A deleted mark that isn't text (#878).** A stored automation or scoring condition carrying a
  deleted mark that is not text now pauses the automation ("is not" uses) or freezes the scoring rule,
  exactly like a text mark. Before, that mark was dropped when the rules were read, so "does not have
  tag X" for a deleted X matched everyone.

#### What changes for rules you already have

- Number conditions on a custom field skip values that are text (see above, also for exclusions).
- "Is Yes" and "is not Yes" on a Yes / No field also count true, 1 and on as Yes.
- A stored "created before / after" that is no date ("soon", "01/15/2026") and a stored day count that is
  blank, 0 or text match nobody, and their segment shows **Broken rule** until you fill in a real value.
- "Created before / after" with a "T" or a time zone in the stored value is now read as the moment it
  names. The old text comparison put people created earlier or later that same day on the wrong side.

### A segment inside another segment's rules

Inside a segment's rules (and a scoring condition's), **is in / is not in** reads the named group's
stored members: a list, a tag, a company or a hand-picked segment. A segment built from rules has no
stored members, so "is not in VIPs" with VIPs built from rules would match everyone. That is why a
rule-based segment can't be named there:

- the segment rule editor and the scoring condition editor don't offer rule-based segments in the
  **List / group** picker, and neither does the report builder's filter picker;
- saving refuses it with "Condition 2 names «VIPs», a segment built from rules. ..." wherever rules
  are stored: **Save rules** and the live count on a segment's page, **Save as dynamic segment** on a
  report, **Save as segment** on the Contacts page, a scoring condition, and the assistant's create
  and edit segment tools.

Copy the named segment's conditions into this one instead, or turn the named segment into a
hand-picked one first.

The other way round is refused too: a hand-picked segment that another segment's rules, a scoring
condition, a saved report's filters or a form's "is in list" condition name can't be given rules
(they read its stored members). Saving its first rules says which
segments and scoring conditions name it ("«Picked» can't be given rules while the segment «Uses
picked» names it ..."); change those first.

A condition of this shape saved before is never read as "everyone": it matches nobody ("is in" and
"is not in" alike), the rule shows **Broken rule** in the editor, the segment is **Broken** ("It
names «VIPs», a segment built from rules"), and it is listed under the Dashboard's **Needs attention**
until you change the condition. A broken segment gets every protection above: campaigns that send to
it or exclude it are held, automations that use it are paused, scoring conditions that use it are
frozen.

**Automation conditions are different**: an automation's contact conditions, Condition steps and
waits may name a rule-based segment, and there "is in segment X" follows X's own rules.

### Conditions on an automation's email step

A Condition step can ask whether the contact **opened** or **clicked** one of the automation's email
steps ("opened step 2", "did not click step 2"), and so can the older single opened / clicked
condition (one question with a YES and a NO lane). Deleting that email step would detach the mail it sent and change the answer for
everyone, so the delete is refused while a condition outside what you are deleting names it: "Step 4
uses this email in a condition. Change or remove that condition first, then delete this step."
This holds for the builder, the Data API and the assistant. Deleting a branch together with the
conditions inside it that name its own emails is allowed.

A condition that already names an email step that no longer exists (deleted before this release)
follows the rules for deleted things above: a rule "opened step X" or "clicked step X" is simply
false; "did not open step X" or "did not click step X" can't be answered, so the automation is paused
the first time a contact reaches it. The older single opened / clicked condition can't be answered
either way (its NO lane means "did not open"), so it pauses the automation too. The activation check
names each of these ("that email step no longer exists"), and the Dashboard's Needs attention lists
the automation.

### Deleting a list, segment, tag, score or stage

The delete dialog (the Lists, Segments and Tags pages, a group's own page, Settings → Scoring, the
pipeline stage editor) lists everything that depends on it, traced through segments: rule-based
segments that use it directly or through another segment, automations with the part that uses it
(and whether they will be paused), draft and scheduled campaigns that send to or exclude such a
segment (a scheduled one is named as "will be held, not sent"), saved reports whose filters use it,
and scores with a condition that uses it (frozen, with what reads each score). The typed `delete`
gate is required when an active automation or a scheduled campaign depends on it; the server checks
it again when you confirm.

Some deletes are refused: a group a campaign was sent to, and a list that is the email topic of a
draft, scheduled or sending campaign or of any automation (deleting a topic would drop its opt-outs,
so a later send on it would reach people who unticked it; pick another topic there first). A merge
is refused when a campaign of any status sends to one of the groups and excludes another, and
when one set of conditions names two of them (see "Rename and delete on the group's page").

When you confirm:

1. in one step that either all happens or not at all: every automation that depends on it and is
   active at that moment is paused (one turned on just before is paused too), and each one that uses
   it gets a tag (**uses deleted list** or **score deleted**); the
   conditions that name it are marked (segments, Condition steps, contact conditions, waits, scoring
   conditions); the cached counts of the segments that depend on it are refreshed; and it is
   deleted. Deleting a score also clears its queued score changes and the starts waiting for a
   paused "Score changes" automation. A pipeline stage's delete (its cards moved) is part of the
   same step;
2. a pinned score report set to that score is unpinned.

If someone saves one of those conditions at the same moment, step 1 starts again from what was
saved. If it fails, nothing is deleted, marked or paused, and the message says so (naming the item
edited at the same moment, when that is why). Nothing is sent, scheduled or enrolled by a delete.

**Score specifics.** An **Adjust score** step on a deleted score is skipped, so on its own it pauses
nothing. The /contacts Score and Score band filters fail closed for a deleted score. Saved reports
can't filter by a score directly, but can by a segment that uses one.

**A paused score is not a deleted one.** Pausing keeps the score and every contact's value; it
only stops new points. Conditions on a paused score keep matching on the values as they stood
when it was paused.
