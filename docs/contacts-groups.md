# Contacts: lists, segments and tags

Lists, segments, tags and companies share one table (`lists`, with a `kind`) and one member
table (`list_members`). A list, a tag, a company and a hand-picked segment have stored members.
A rule-based segment has rules (`lists.rules`) and no stored members: who is in it is worked out
from the rules every time.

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
  segment, the view can't be a live segment (a segment rule about a group only sees stored
  members, and a rule-based segment has none), so it is saved as a hand-picked snapshot of
  exactly the people the table shows. **Create report** is not offered for such a view; a note
  says to remove that filter first.
- **Add to segment** in the bulk bar still takes hand-picked segments only. A rule-based segment
  fills itself from its rules.

### Managing a group from the rail

Each row has a **More** menu (the three dots):

| Item | Who | What |
| --- | --- | --- |
| Open | everyone | The group's own page, `/lists/<id>`. |
| Rename | everyone | Renames in place. Same rules as the Groups pages: unique per kind (any case), 60 characters, name references (tag rules, steps, webhook keys) follow the rename. |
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
- Saving a segment's rules (the segment page, "Save as segment" in the Overview, "Exclude these" /
  "Require this", "Exclude from this segment", a report saved as a live segment, the assistant's segment
  tools) recounts that
  segment at once.

### The other ways in

- The toolbar's **Lists and tags** picker filters the table the same way as the rail.
- The Overview no longer has a **Groups** card: the rail (or, on small screens, the **Groups**
  button) is the one place for lists, segments and tags.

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
- a condition is not finished or not valid (the message names it: "Condition 2 is not finished").

A condition marked as using a deleted list (shown as "Deleted list") is kept as it is and ignored,
as before; at least one other condition must work.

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
  used elsewhere (segment rules, automation steps, webhook keys) follow the new name.
- **Delete**: removes the group and its memberships, never the contacts. A group a campaign was
  sent to can't be deleted. You must type `delete` to confirm when it has more than 100 members or
  an automation starts from it. An active automation that starts from it is paused; a draft or
  paused one just loses that trigger. Rules and conditions that used it are marked as using a
  deleted list. The delete dialog lists those automations and says which will be paused. A
  rule-based segment has no stored members, so its dialog says only that contacts are kept.
  After deleting you land on the Lists, Segments or Tags page with a "Deleted" note.
