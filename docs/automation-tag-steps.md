# Tag steps: several tags at once, and starting other automations (#807)

Part of the automations work in #804 (step 3 of 9).

## Several tags in one step

A tag step has two lists:

- **Add these tags**: up to 10 tag names. A name that doesn't exist yet is created.
- **Remove these tags**: up to 10 tag names.

When a contact reaches the step, every remove and every add is written together in one database
write. Either all of them land or none do, so a contact never holds an old tag and its replacement
at the same moment. Example for a lifecycle flow: add *Engaged*, remove *Stale* and *Disengaged*.

The same name can't be in both lists. Names are matched without regard to upper and lower case.

The contact's path (the automation's enrollment inspector and the contact page) lists only the
tags that really changed, for example `Added tag “Engaged” · Removed tag “Stale”`. A tag the
contact already had, or a tag to remove they didn't have, isn't listed. When nothing changed it
says `No tag changed (they already matched)`.

Steps made before this change had one tag. They keep working and read as a step with one change.

## Let this change start other automations

Each tag step has the switch **Let this change start other automations**.

- **On** (the default for every new step): a tag the step really adds starts the other automations
  that start on *added to tag* for that tag. If the automation is paused, the contact is kept for
  **Enroll pending**, like any other start.
- **Off**: the step's tags don't start other automations directly. Every tag step that existed
  before this change has the switch off, so no running automation behaves differently after the
  update. The changed tags can still make the contact enter a rule-based segment, or earn points on a
  score, and an automation that starts on that segment or on that score change still starts. The
  limits below hold those starts too.

Rules, all checked by the engine:

1. **Real changes only.** Adding a tag the contact already has starts nothing.
2. **Never itself.** A step never starts its own automation.
3. **A change can pass through at most 5 automations within 24 hours.** Every pass remembers how
   many automations in a row led to it (0 for a pass started any other way) and when that chain
   began. These starts count one more than the pass that caused them and keep its chain start:
   - a tag step with the switch on,
   - a **Start an automation** action step,
   - a contact entering a rule-based segment, or a score change, caused by a step of an automation
     set to **Every time, and restart if they are already in it** (only those automations record
     which change was theirs, and only when that change was in the last 10 minutes; a contact the
     segment check had to leave for its next round may start at 0, and the daily limit covers it).

   Automation A starts B (1), B starts C (2), and so on. When the chain began more than 24 hours
   before the start, the new pass begins a fresh chain (0) instead, so the limit stops fast loops
   and never a slow cycle (two automations that hand a contact back and forth every few weeks). A
   start that would be the sixth in a row within 24 hours doesn't happen. The contact's path says
   `Did not start other automations: the change had already passed through 5 automations` (on an
   action step: `skipped: the change had already passed through 5 automations`), and the automation
   whose change was stopped shows a warning in the editor with how often it happened and when, with a
   **Dismiss** button. The automations list marks it **Chain stopped** until then. Nothing is
   counted when nothing would have started anyway (the other automation takes each contact once and
   they've been through it, or they're in it now).
4. **At most 20 starts of one automation per contact in 24 hours.** This holds for every
   automation and every start that isn't by hand: page visits, visiting often, email opened,
   email clicked, form submitted, added to a list or tag, segments, scores, other automations. Some
   loops can't be followed
   from one automation to the next: a segment or score change caused by an automation that isn't set
   to restart, a tag on open or click, a score rule. So whatever the path, a contact can begin the
   same automation at most 20 times in any 24 hours through starts that aren't by hand. Past that the
   start is ignored: the automation's Performance counts it under *Starts ignored* as
   "too many starts today", and the contact's latest pass in it says
   `Did not start this automation again: this contact already started it 20 times in the last 24 hours`
   (once). It is checked only when the start would really create a pass, so a start that does
   nothing anyway (they're in it now, they've done a once-only automation, inside the restart
   limit) is not counted as too many. Starting by hand is never limited, and doesn't count toward
   the 20: the Enroll dialog, bulk enroll, the contact page ("Enroll again"), the Data API, Enroll
   pending and a manual restart.
5. **At most 5 starts per contact per engine run** (next to the daily limit above). The engine runs about once a minute. Starts
   made by tag steps and by *Start an automation* action steps share this limit. Past it the path
   says so, and the next change can start automations again.
6. **Loop warning.** Activating an automation warns, without stopping you, when it can start
   another automation through tags that can start it back (A adds a tag B starts on, and B adds a
   tag A starts on). The editor shows the same warning while the loop exists.

Removing a tag starts nothing yet. A *removed from tag* start comes in a later step of #804.

Enrolling paused starts by hand (**Enroll pending**) begins a new chain: those passes count 0.

The tag change and its starts belong together: the starts are made straight after the tags are
written, before the timeline line. If the step is retried after that (an error later in the step),
the retry finds the tags already as the step wants them, so it changes nothing and starts nothing
again.

## Tags added outside automation steps (today's behaviour, unchanged)

The "real change only" rule above applies to tag steps. Other ways of adding a tag behave as they
did before this change:

| Where the tag is added | Starts *added to tag* automations when the contact already had the tag? |
| --- | --- |
| Bulk bar **Add tag** on Contacts and list pages | No. Only contacts who newly got the tag. |
| Address checks (`hygiene:invalid`) | No. Only newly tagged contacts. |
| Contact page, by hand | Yes, the start is called again. |
| Forms (tags in the form's outcomes) | Yes. |
| Data API and contact upsert (`tags`) | Yes. |
| Form webhook `/api/ingest` (`tags` and the key's default tags) | Yes. |
| Luma registrations | Yes. |
| Tag on open / tag on click of an email | Yes. |
| Double opt-in confirmation (tags kept for when the person confirms, with enrolling on) | Yes. Without enrolling on, nothing starts. |
| The assistant's tag writes (`add_tag`, a new contact's tags) | No, never: the assistant never starts automations. |
| CSV import and Add contacts into a list (a list, not a tag) | Yes, for every row, also people already on the list. |
| Removing a tag anywhere | Nothing starts (there is no *removed from tag* start yet). |

"The start is called again" means: an automation that takes each contact **once** ignores it; one
that runs **every time, after they finish** starts them again once their last pass has ended; one
that **restarts** ignores a re-add. These paths are not changed here.

## Where the new fields show up

- **Editor**: the tag step drawer has the two pickers and the switch.
- **Whole-flow spec, Data API, MCP, assistant `build_automation`**: a tag step takes
  `tag_add: [names]`, `tag_remove: [names]` and `tag_fires_triggers: true | false`. Each list must
  be a list of names: one text such as `"Engaged, VIP"` is refused with a 400, never split (a tag
  name may hold a comma). The one-tag form `tag_action` + `tag_name` is still accepted when neither
  list is given. A step a spec creates without `tag_fires_triggers` gets it on. Editing a step
  without `tag_fires_triggers` keeps its value. Reading a spec always gives `tag_action` +
  `tag_name` set to the step's first change, so an older client still sees a tag; a step with more
  than one change also has `tag_add` and `tag_remove`, which are the full picture (a write that
  sends them ignores `tag_action` / `tag_name`). `tag_fires_triggers: false` is written out only
  when the switch is off.
- **Canvas, step lists, stats**: one tag each way shows the names; more shows counts, for example
  *Add 3 tags, remove 2*. Point at the step for every name, or open it.
- **Editor pickers**: a name typed in a picker but not chosen is kept and saved with the others
  (the picker says so), or the picker says why it can't be.
- **Duplicate** (a step or a whole automation) and **Undo** of a deleted step copy both.
- **Simulate** shows which tags would change for the contact today, which automations that
  would start, and which paused ones would record the start for when they resume.
- **Renaming or merging tags** rewrites the names inside multi-tag steps too. When that puts the
  same tag in both lists, it stays in Add and leaves Remove. The engine also never removes a tag the
  same step adds, whatever is stored.

## Storage

Migration `0146_tag_step_changes.sql`:

- `automation_steps.tag_changes`: JSON `{ "add": [...], "remove": [...] }`. Empty for steps from
  before; those are read from `tag_action` / `tag_name`, which the app keeps set to the first change.
- `automation_steps.tag_fires_triggers`: 1 = the switch is on. 0 for every step that existed.
- `automation_enrollments.chain_hops`: how many automations the change that started this pass had
  passed through (0 = started any other way), set when the pass is created.
- `automations.chain_capped_count` / `chain_capped_at`: the editor warning (Dismiss clears both).
- The daily limit adds no column: it counts passes in `automation_enrollments` and records ignored
  starts in `automation_ignored_starts` with the reason `daily_limit`.
