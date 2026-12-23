# Waits: any activity, changing a wait, and the go-to limit (#809)

Part of the automations work in #804 (step 5 of 9). In the app, the same text is in
Help → Automations.

## Wait until they do something, or N days pass

A wait step can now wait for **any activity**: "Wait until the contact does something, or N days
pass". In the wait editor it is the choice **Until they do any of several things**. Tick what counts:

| Choice | What counts |
| --- | --- |
| Opens an email | A real open of any of our emails. An open from Apple Mail Privacy Protection or a prefetching mail client does not count. |
| Clicks a link | A real click on a link in any of our emails. A security scanner's clicks and clicks on the unsubscribe link do not count, and a click waits the click settle time (Settings → Automations) before it counts, so a scanner can be recognised first. |
| Visits the site | A page view on any tracked site, once it is as old as the click settle time (timed by when the server received it, not the visitor's clock). A page view within 2 minutes before or after a click of the contact that was judged a security scanner does not count, and bots are never stored. |
| Submits a form | A submission of one of our hosted forms that added or updated the contact. |
| Replies | A reply from the contact's own address that is not an automatic reply. |

These are the same "count only real people" rules as the start triggers (see
[automation-triggers.md](automation-triggers.md)).

The step has two lanes: **Did something** (they did one of the ticked things) and **Did
nothing** (the time limit passed first). The time limit is 1 hour to 90 days (3 days for a new
wait). Either lane may be empty; the flow then carries on after the wait.

- **Only what happens after the wait starts, and before its time limit, counts.** It is not a
  rolling "last N days" window. The open or click that started the automation, or anything the
  contact did before they reached the wait, never satisfies it, and neither does anything after
  the time limit, even when the check runs a little late.
- **A real click just before the time limit still counts.** A click (or page view) that is still
  inside its settle time when the time limit arrives holds the contact until it settles; if it
  turns out to be real they go down **Did something**, if a scanner, **Did nothing**.
- **It wakes promptly.** When one of the ticked things is recorded for a contact who is waiting
  here, they move on at the next heartbeat (about a minute), not at the next regular check. A
  click or a page view is first given its settle time. A form submission that waited on a
  double opt-in confirmation counts when it is confirmed, and the confirmation wakes the wait.
  The regular check every 5 minutes stays as a fallback.
- **Changes the automation made don't count.** Only things the contact does count. A tag, field,
  pipeline or score change made by a step of this or any automation never satisfies the wait.

In the whole-flow spec and the API the wait is
`{ "mode": "activity", "activities": ["opened", "clicked", "visited", "form", "replied"],
"timeout_seconds": 259200 }`, with lanes `yes` (did something) and `no` (did nothing).

## Rules waits: "Only count what happens after the wait starts"

A wait **Until specific conditions are met** has a new switch, **Only count what happens after the
wait starts**. With it on, rules that look at what the contact did (opened, clicked, opened in the
last N days, opens in the last 90 days, never opened, replied, submitted a form, visited a page,
did a site event) only see activity after the contact reached the wait, and still inside the
rule's own "last N days" window when it has one. Rules about the contact's state (tags, fields,
lists, score, pipeline, subscription) are unchanged. A form submission that waited on a double
opt-in confirmation counts from when it was confirmed, the same as in a wait for any activity.

Rules about something the contact did **not** do are never limited this way: opened or clicked
"not", replied "no", submitted a form "no", visited a page or did an event "not", never opened,
opens in the last 90 days "at most" / "fewer than" (or exactly 0), and "no open within N days".
Limited to after the wait started they would be true the instant it starts, so the wait would end
at once. They are checked exactly as with the switch off.

A rule about being in something that was deleted ("is in list X") is simply false. A rule about
being outside it ("is not in list X") or any rule on a segment with a Broken rule can't be answered:
the first contact to reach the wait pauses the automation, the contact stays where they were and
no lane is taken (not even "Timed out") until it is fixed and resumed. A Condition step does the
same. See [Contacts and groups](contacts-groups.md) → Rules that use a deleted list, tag, score or
stage.

The switch is **on for new waits** and **off for waits made before this change**, so they keep
working as they did. In the spec and the API it is `since_start` (true / false); a new rules wait
that leaves it out has it on, and an edit that leaves it out keeps the stored value.

## Changing a wait while contacts are in it

A wait's **length** is the period of a "set period of time" wait, or the time limit of a wait
for an event, for any activity or for conditions. Each contact waiting at the step keeps the end
time set when they arrived, until you say otherwise.

When you save a wait with a new length, or a new kind, and contacts are waiting there, the save
asks:

> N contacts are waiting here. Keep their original wait, or apply the new length from when each
> one started waiting?

- **Keep their original wait** (the default): they move on when their original wait ends.
  Contacts who arrive after the save use the new length.
- **Apply the new length**: each waiting contact's wait now ends at the moment they started
  waiting plus the new length. A longer length makes them wait longer; a shorter one moves them
  on sooner. Contacts whose new end time has already passed are released spread out, oldest
  first: at most 200 per heartbeat minute, so a big wait never empties in one burst.

**Changing the kind of wait** (for example from a set period of time to waiting for any
activity) asks: "N contacts are waiting here and the kind of wait is changing. Keep them where
they are until their current wait ends, or move them to the new wait now?"

- **Keep** (the default): nothing moves. Each contact stays where they are until their current
  wait ends (or, for a wait that checks every few minutes, its next check), then this new wait
  starts for them as if they had just arrived at the step. It never looks back over the old
  wait: an open from before that moment does not count for a new activity wait.
- **Move them to the new wait now** (apply): everyone waiting there is moved to the new wait
  spread out, at most 200 per heartbeat minute, and it starts for each of them then.

The new wait and what it means for the contacts waiting are saved together. If the second part
fails, nothing is saved and the editor says so.

Through the API, MCP and the assistant, a change of length or kind always keeps the original
waits. Other changes (what a wait waits for, its conditions, the activities ticked) apply to
everyone waiting at once, as before.

### What changed from before

- **A longer length no longer stretches the waits already running, unless you say so.** Before,
  contacts already waiting followed the step's new length. Now the save asks; with **Keep** they
  move on when their original wait ends, with **Apply** they wait the new, longer time. The API,
  MCP and the assistant always keep.
- **A shorter length or another kind of wait no longer releases waiting contacts by itself.**
  With **Keep** nobody moves until their current wait ends.

**Deleting a step with contacts waiting** works as before: they move on to the step after it, or
finish the automation if it was the last step in its lane. The delete dialog says how many are
waiting and where they go.

**Deleting an email step that a condition names** is refused: a Condition step (or a rules wait)
that asks "opened step 2" or "did not click step 2" would change its answer for everyone once the
step and its sent mail are gone. The message names the step that uses it; change or remove that
condition first. A condition naming an email step that is already gone is false for "opened" or
"clicked" and pauses the automation for "did not open" or "did not click"; the older single opened /
clicked condition on a step that is gone pauses it as well (see
[contacts-groups.md](contacts-groups.md), "Conditions on an automation's email step").

## The go-to limit

A **Go to a step** action jumps at most 25 times in one pass (and 3 times in one heartbeat run).
Past that it does not jump: the contact carries on to the step after the go-to. This used to
happen silently. Now:

- The contact's path says **Go-to limit reached** with the limit, and that they continued to the
  next step.
- Activating warns, without stopping you, when a go-to points back to itself or an earlier step
  with no wait on the way round (a wait inside another branch lane may be skipped, so it does not
  count). The engine runs one step of a contact's pass per heartbeat, so such a loop goes round
  25 times at about one step a minute, repeating every step in it each time, and then the contact
  carries on past the go-to. Add a wait step (or a wait before a step) inside the loop to space
  it out.
