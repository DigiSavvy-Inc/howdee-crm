# Testing an automation end to end

This guide is for a tester working on a **separate test install**. It shows how to prove that an
automation does what it should, without waiting days and without mailing real people. Follow it
from the top the first time.

You get three tools:

- **Skip this wait** (every install, admins only): end the wait of one contact who is parked in a
  wait step. The wait still checks what already happened, exactly as when its time runs out.
- **The test tools** (test installs only, admins and API keys): simulate what a contact does, move
  time forward, run the engine now, and read back every step a contact took.
- **The test allowlist** (test installs only): mail is delivered only to the addresses and domains
  you list. Every other email is recorded as sent, so flows carry on, but it never leaves.

## 1. Setup

Apply the database migrations first (`0150` adds what the tools store), then deploy the code: the
code expects them. The test tools' **Move time forward** makes one large write per use; it needs the
query limits of Cloudflare's paid Workers plan, and on the free plan it can be refused for a big
automation.

Set both variables on the test install (as Worker variables or secrets, then deploy):

```
MAIL_RECIPIENT_ALLOWLIST = "tester@example.test, qa.example.test"
AUTOMATION_TEST_TOOLS = "1"
```

**The allowlist** (`MAIL_RECIPIENT_ALLOWLIST`):

- An address (`tester@example.test`) allows exactly that address. Upper and lower case don't matter.
- A domain (`qa.example.test` or `@qa.example.test`) allows every address at that exact domain, not
  its subdomains.
- Separate entries with commas, semicolons or spaces.
- Unset, or set to an empty value: off, nothing changes. Set to only separators (for example `,,`):
  it allows **nobody**, so every email is held. It never falls back to "off".
- What is checked, for every message on every send path (campaigns, scheduled and resent campaigns,
  automation emails, test sends, notify steps, reply forwards, double opt-in confirmations, system
  mail such as invitations and password resets): the message's To, its Cc, its Bcc, and whether it
  carries a To, Cc or Bcc header of its own. A message is delivered only when every one of those
  recipients is on the list and it carries no such header.
- Any other message is **held**: the sending provider is never called for it, but the app records it
  as accepted for testing. Its send row is marked accepted with a message id that starts with
  `test-held-`, the send time is stamped, and an automation carries on as if it had been sent. The
  contact's path in the automation says **Not really sent: outside the test allowlist. Recorded as
  sent for testing.** A notify step's line says how many were held. A campaign's page shows
  **Held for testing: N** under its numbers (held emails are counted in Sent). A held email is never
  a bounce and never suppresses anyone.
- Whenever the allowlist is set, on any install and whatever the test tools switch says, admins see
  a banner on every page: **Email is limited to a test list. Other email is held, not sent.** with
  the entries, or **The test list is set but empty, so all email is held.** If the setting can't be
  read, every email is held and the banner says the app could not read the test list setting. The
  dashboard shows the same notice, and Settings → Setup shows a **Test recipient list** row in a
  warning state. A test send (Settings → Sending's "Send a test to me", the setup wizard, Compose's
  "Send test") to an address outside the list says **Held, not sent** and names
  `MAIL_RECIPIENT_ALLOWLIST`; it never says it was sent.

**The test tools** (`AUTOMATION_TEST_TOOLS`) turn on only when it is exactly `1` **and** the
allowlist lists at least one address or domain. With the switch on and no allowlist, the tools stay
off and admins see a notice on the dashboard explaining why.

While the tools are on:

- Every signed-in page shows a banner: **Test tools are on**, with the allowlist in force.
- On each automation's **Enrollment inspector**, admins see **Move time forward**.
- On each contact's **Automations** card, admins see **Test tools: simulate an event, move time
  forward**.
- The test endpoints of the Data API answer (section 8).

With the tools off, the buttons don't show and their routes and endpoints answer 404. Never turn
them on for a live install.

For the API examples, create a Data API key with the **read_write** scope (Settings → API) and keep
it in a shell variable:

```
export CRM=https://crm.example.test
export KEY=your-read-write-key
```

## 2. How long things really take

Everything runs on the heartbeat, about once a minute. Nothing happens between heartbeats.

| What | When it moves | How to get past it now |
| --- | --- | --- |
| A step after the previous one | At the next heartbeat | Run the engine now |
| A set period wait (3 days) | When the period has passed | Move time forward, or Skip this wait |
| An activity wait ("until they do something") | At the next heartbeat after a counted open, reply or form; a click or visit first waits its settle time (Settings → Automations, 2 minutes by default) | Run the engine now; Move time forward past the settle time |
| An event wait ("until they open / click / reply") | Re-checked every 5 minutes | Run the engine now after 5 minutes; Move time forward; or Skip this wait |
| A rules wait ("until they match") | Re-checked every 5 minutes | As for an event wait |
| A click trigger or tag on click with **Count only real people** | After the settle time | Move time forward past the settle time, then run the engine |
| A day and time wait ("next Tuesday at 9:00") | That time, computed from when the wait started | Move time forward (the day and time move with it) |
| A fixed date wait, a send window, a date field wait | The real date and time | Set the date, or Skip this wait (see section 7) |
| Polled triggers (contact added, segments, dates) | The next heartbeat, a contact at least a minute old | Run the engine now after a minute |

**Run the engine now** is `POST /api/v1/test/tick` (section 8): one run of the heartbeat, at once.

## 3. Skip this wait

On the automation's Enrollment inspector and on the contact's Automations card, an admin can press
**Skip this wait** on a contact who is parked **in a wait step**. It is not offered for a delay
before a step, a retry after an error, a best time slot, a frequency cap or setup hold, or an action
held by a rate limit: those are not waits.

At the next heartbeat the waiting ends at the moment you pressed it, but the wait first runs its own
check, exactly as when its time runs out:

- **Event wait**: if they already did it before you pressed it (for example a reply the 5-minute
  check hadn't seen yet), they take **Did it**; otherwise **Timed out**. What happens after the press
  doesn't count.
- **Rules wait**: if they match now, **Did it**; otherwise **Timed out**.
- **Activity wait**: what they did before you pressed it counts. If they did one of the ticked
  things, **Did something**; otherwise **Did nothing**. A click or visit made before you pressed it
  that is still inside its settle time holds them until it settles, then decides (a security
  scanner's click doesn't count). Meanwhile their path says **Skip is waiting for a recent click to
  be checked**, and so does the button.
- **Date field wait**: they continue (a wait with the "Too late" path takes **On time**). If the date
  is now missing or unreadable, the wait's "if the date has passed" choice applies (continue, end
  their path, or take **Too late**).
- **Set period, fixed date, day and time, send window**: they continue.

The contact's path says who pressed it (`Skip this wait pressed by @jdoe`) and then which lane they
took (`skipped by @jdoe, took «Timed out» (not replied)`). It is safe on any install: it changes one
contact's waiting only. It is refused while the heartbeat is working on that contact (try again a
moment later) and when it was already pressed. A skip pressed just as the heartbeat reaches the
contact is never lost: it is done at that run or the next.

## 4. Simulate an event

On a contact's Automations card, under **Test tools**, pick an event and press **Simulate**. It goes
through the same code a real event does, with a payload shaped like the real one, so start
triggers, waits, tag on open and click, engagement, scores and the path react exactly as they would.
Nothing is sent.

| Event | What is recorded | You pick |
| --- | --- | --- |
| Email delivered | A delivery of the email | The email |
| Opened an email | An open by a person (it is that email's first open, or a later one) | The email |
| Opened through a privacy proxy | An Apple Mail Privacy Protection open: never counts as a person | The email |
| Opened within a minute of delivery | A first open 20 seconds after the delivery (a delivery is recorded first if there was none): classed as automatic by the timing rule, not by the mail app | The email |
| Clicked a link | A click on a link of the email | The email and the link |
| Clicked as a security scanner | In the same second, the email's unsubscribe link and its other links, as a scanner fetches them: all are recognised as scanner fetches | The email |
| Hard bounce | A hard bounce: the contact is unsubscribed and the bounce is recorded | The email |
| Marked as spam | A spam complaint: the contact is unsubscribed | The email |
| Unsubscribed through the email link | A click on the email's unsubscribe link and the unsubscribe page's own unsubscribe. The sending provider's suppression list is not touched | The email |
| Visited a page | A page view on a tracking site that is turned on | The site and the path |
| Submitted a form | A submission of a published form with the contact's address | The form, other answers |
| Replied | A reply from the contact's own address | The email, subject, text |
| Automatic reply (out of office) | A reply with out-of-office headers: stored, starts and wakes nothing | The email, subject, text |
| Reply from a different address | A reply from another address: stored, starts nothing | The address, subject, text |

The email list shows the contact's sends, newest first, including held ones. A simulated reply is
not forwarded to your inbox. A simulated form submission runs the whole submission: it can update
the contact, add tags, ask for confirmation and notify people, like a real one.

```
curl -X POST "$CRM/api/v1/test/contacts/42/events" -H "Authorization: Bearer $KEY" \
  -H "content-type: application/json" \
  -d '{ "type": "clicked", "campaign_id": 7, "url": "https://example.test/pricing" }'
```

Body fields: `type` (one of `delivered`, `opened`, `opened_proxy`, `opened_fast`, `clicked`,
`clicked_scanner`, `bounced`, `spam`, `unsubscribed`, `visited`, `submitted_form`, `replied`,
`auto_reply`, `reply_other`), and as needed `campaign_id`, `url`, `site_id`, `path`, `form_id`,
`answers`, `subject`, `text`, `from_email`. Without `campaign_id` the newest send is used.

## 5. Move time forward

**Move time forward by N** makes everything that has happened to some contacts N older: on the
automation's inspector, every contact currently in that automation; on a contact's page (or the API),
that one contact. N is one minute to 365 days.

It subtracts N from every stored time that belongs to those contacts, in one step, so their order is
kept and every window ages together: when they started each automation, their wait starts and wake
times, the chain of automations that started them, their sends, opens, clicks, deliveries and
bounces, waiting clicks, site visits, form submissions and confirmations, replies, tag and list
memberships, unsubscribes, trigger fire and cooldown records, score points and expiries, tier
overrides, pipeline history, and when the contact was created. On the inspector it also ages the
automation's webhook and notify rate windows.

So a click made 5 minutes into a 3 day activity wait, followed by **Move time forward 3 days**, sends
the contact down **Did something** at the next heartbeat: the click is still 5 minutes after the wait
started. The open that started the automation still came before the wait, so it still doesn't count.
The restart window, the resend limit, the frequency cap, page visit cooldowns, the 24 hour chain
window, the 20 starts a day limit and "opened in the last 7 days" all behave as if the time had
really passed.

After the move, contacts whose wait has now ended are due at once (a test install: they are not
spread out) and move on at the next heartbeat, or when you run the engine now. A contact the
heartbeat is working on at that moment is skipped whole (the inspector says how many); move again.
Each contact's path says who moved time and by how much. Every move is logged (section 9).

```
curl -X POST "$CRM/api/v1/test/automations/12/time" -H "Authorization: Bearer $KEY" \
  -H "content-type: application/json" -d '{ "seconds": 259200 }'
curl -X POST "$CRM/api/v1/test/contacts/42/time" -H "Authorization: Bearer $KEY" \
  -H "content-type: application/json" -d '{ "seconds": 3600 }'
```

## 6. Worked examples

In each example: build and activate the automation, use contacts whose addresses are on the
allowlist when you want to see the email (others are held), then follow the steps. After each
action, run the engine now and read the contact's passes (section 8) or open the inspector.

### Every start trigger

| Trigger | How to cause it |
| --- | --- |
| Manual | `POST /api/v1/automations/:id/enroll` with `{ "contact_ids": [42] }`, or Enroll on the contact page |
| Added to a list or segment, Tag is added | Add the tag or list on the contact page, or `POST /api/v1/contacts/bulk` with `{ "ids": [42], "action": "add_tag", "tag": "trial" }`. A rule-based segment is checked by the heartbeat: run the engine now |
| Tag is removed | Remove it on the contact page, or the bulk action `remove_tag` |
| Contact is added | `POST /api/v1/contacts` with `{ "email": "new@qa.example.test" }`, an import, or a form. Wait a minute (the contact must be a minute old), then run the engine now |
| Field changes | `PATCH /api/v1/contacts/42` with `{ "fields": { "plan": "pro" } }`. Writing the same value starts nothing |
| Date arrives | Set the date field to today and the trigger's time a few minutes ahead (Settings → Timezone). At that time, run the engine now. It reads the real date: Move time forward does not make a date arrive |
| Score changes | `POST /api/v1/contacts/42/scores/3/adjust` with `{ "points": 50 }`, then run the engine now (score changes are processed by the heartbeat) |
| Subscription changes | Simulate **Unsubscribed through the email link**, **Hard bounce** or **Marked as spam**, or use the contact page's subscription menu |
| Enters pipeline stage | `POST /api/v1/contacts/42/pipeline` with `{ "stage_name": "Proposal" }` |
| Opens an email, Clicks a link in an email | Simulate **Opened an email** or **Clicked a link**. With **Count only real people**, a proxy or fast open starts nothing, and a click starts after the settle time |
| Contact replies | Simulate **Replied**. **Automatic reply** and **Reply from a different address** must start nothing |
| Visits a page | Simulate **Visited a page** with a matching path. A second visit inside the cooldown starts nothing until you move time forward past it |
| Visits the site often | Simulate as many page views as the threshold. When it counts visits, page views less than 30 minutes apart are one visit: move time forward 31 minutes between them |
| Form submitted | Simulate **Submitted a form** |
| Company metric | Fires after an integration sync; the test tools can't cause it |

### Re-entry

- **Once**: enroll, let the pass finish, start again: nothing.
- **Every time, after they finish**: start while the pass runs: nothing. Let it finish, start again:
  a new pass.
- **Every time, and restart if they are already in it**: start while the pass runs: inside the
  restart window (1 hour by default) nothing happens; **Move time forward** past the window and start
  again: the running pass ends ("restarted") and a new one begins. An email the automation already
  sent the contact within the resend limit (30 days by default) is skipped on the new pass; move
  time forward past the limit and it is sent again.

### Each wait

- **Set period**: Move time forward by the period, run the engine now.
- **Until an event** (opens, clicks, replies): simulate the event, wait 5 minutes or move time
  forward 5 minutes, run the engine now: **Did it**. Without it, move time forward past the time
  limit: **Timed out**.
- **Until they match rules**: change the contact so they match (a tag, a field), then as above.
- **Until they do something**: simulate an open or a reply and run the engine now: **Did
  something**. A click or visit: move time forward past the settle time first. With nothing, move
  past the time limit: **Did nothing**.
- **Day and time**: Move time forward; the target moves with the wait's start.
- **Fixed date, send window, date field**: see section 7.

### Tag chains

Automation A's tag step adds a tag that starts B, B's starts C, and so on. A change passes through
at most 5 automations within 24 hours: the sixth start doesn't happen and the step's line says so.
Move time forward more than 24 hours and a new change starts a fresh chain. A contact can start the
same automation at most 20 times in 24 hours through starts that aren't by hand; the 21st is ignored
("too many starts today") until you move time forward. The passes API shows each pass's
`hop_count`.

### Bots and proxies

Simulate **Opened through a privacy proxy** and **Opened within a minute of delivery**: neither
starts an open trigger with "ignore automatic opens", and neither counts for an activity wait.
Simulate **Clicked as a security scanner**: every fetch is recognised as a scanner's, nothing
starts, and a page view within 2 minutes of it doesn't count either.

### A burst of events

Simulate several events quickly (five opens, three clicks, two visits). An open or click trigger
starts a contact once per email by default, a page visit trigger keeps its cooldown, a running pass
is never started twice, and a contact can begin the same automation at most 20 times in 24 hours
through starts that aren't by hand. Read the passes to see that each started exactly once.

### A larger import

Import a CSV of a few hundred contacts at a domain that is not on the allowlist into a list that
starts an automation with an email step. Run the engine a few times: every email is held, every
pass carries on, and the campaign page of that step shows **Held for testing** with the count.
Keep test imports to a few hundred rows.

### Each action step

| Step | What to check |
| --- | --- |
| Tag (add / remove several) | The contact's tags; with "Let this change start other automations", the started automation |
| Start an automation / End an automation / End all others | The contact's passes in the other automation |
| Go to a step | The path shows the jump; the jump limit stops loops |
| Move in pipeline / Remove from pipeline | The contact's pipeline card |
| Set tier | The contact's Engagement card |
| Adjust a score | The contact's Scores card |
| Notify someone | Held unless the team address is on the allowlist; the step line says so |
| Update a field | The contact's field |
| Send a webhook | The call goes out for real: point it at a test receiver |
| Email | Held unless the contact is on the allowlist; the path says so |

### The engagement lifecycle

A lifecycle flow tags contacts Engaged, Stale and Disengaged by activity. To walk one contact from
the start to Disengaged and back: enroll them, then repeatedly **Move time forward** by each wait's
length and run the engine, with no activity: they move through Stale to Disengaged. Then simulate
an open (or a click, then move past the settle time) and run the engine: the flow that watches
activity takes them back to Engaged. Read the passes after each step.

## 7. What stays on the real calendar

These read the real date and are not moved by **Move time forward**:

- **Fixed date waits** ("until 1 March at 9:00"): edit the wait's date, or Skip this wait.
- **Send windows** ("only between 9:00 and 17:00"): Skip this wait, or test inside the window.
- **Date field waits** ("until 3 days before their renewal date"): set the contact's date field.
- **Date arrives** triggers: set the date field to today with the time a few minutes ahead.
- Counters for the whole workspace, not tied to the aged contacts (for example the daily totals on
  the dashboard and reports).

## 8. The Data API for scripted tests

Every endpoint takes `Authorization: Bearer <key>`. The test endpoints answer 404 unless the test
tools are on (checked before the key) and need a **read_write** key.

```
# Run the engine now: one heartbeat run, returns its summary
curl -X POST "$CRM/api/v1/test/tick" -H "Authorization: Bearer $KEY"

# Skip this wait for one pass (enrollment id from the passes read below)
curl -X POST "$CRM/api/v1/test/enrollments/88/skip" -H "Authorization: Bearer $KEY"

# Simulate an event, move time forward: see sections 4 and 5

# Read a contact's passes with their full path (any install, a read_write key)
curl "$CRM/api/v1/contacts/42/automations?timeline=1" -H "Authorization: Bearer $KEY"
curl "$CRM/api/v1/contacts/42/automations?timeline=1&before=88" -H "Authorization: Bearer $KEY"
```

Without `timeline=1` the passes read takes any key and returns, per pass: `enrollment_id`,
`automation_id`, `automation_name`, `status`, `current_step_id`, `next_run_at`, `enrolled_at`,
`last_step_at`, `ended_at`, `end_reason`. With `timeline=1` it needs a **read_write** key and returns
`{ "data": [...], "passes_more": n, "before": id }`: the 20 most recent passes (pass `before` back to
get the older ones; `passes_more` says how many are left), each with also `timeline` (its 200 most
recent lines, oldest first, each with `at`, `kind`, `step_id` and `text`; `events_more` says how many
were left out), `current_step` (in words), `lanes` (the lane taken at each condition, wait or action
step: `lane` is the step's own name for it, such as "Did something" or "Timed out"), `last_error`,
`hold_reason` (a frequency cap, unfinished setup or an action's rate limit holding the pass),
`hop_count` and `started_by`. It shows no more than the app's own reasons: a webhook step is only
"Send a webhook", a notify step names team members (never an outside address, and its lines say
only "notified the team"), and an error from the sending provider reads "the provider refused it",
any other unexpected error "an internal error" (the detail is in the app).

**Run the engine now** is recorded as a test run, so Settings → Setup's clock row says the last tick
came from a test run, not from the built-in clock.

Answers: `200` with `{ "data": … }`, or `{ "error": "…" }` with:

| Status | Meaning |
| --- | --- |
| 400 | Something in the request is wrong: an unknown event type, an amount outside one minute to 365 days, an email that wasn't sent to this contact, a pass that isn't parked in a wait step |
| 401 | No key, or an unknown one |
| 403 | The key doesn't have the read_write scope |
| 404 | The test tools are off, or the contact, automation or pass doesn't exist |
| 409 | Not possible right now: no email was sent to the contact yet, no tracking site or published form, the heartbeat is working on that contact, the wait was already skipped |
| 429 | Too many requests (a simulated form submission hit the form's limit) |
| 502 | Run the engine now: the heartbeat run itself failed |

## 9. The log

Every simulated event, every move of time and every engine run from the API is written to the test
tools log (table `test_tool_log`) with who did it (`@login` for a signed-in admin, `key:<label>` for
an API key) and when. Admins see the latest entries under the tools on the inspector and on the
contact's card.

## 10. What the tools cannot do

- They don't send anything a real send wouldn't, and they never call the sending provider for a held
  email, so its real delivery, opens and clicks never happen: simulate them.
- They can't cause a company metric to cross, a Gmail sync, or an integration's events.
- **Move time forward** doesn't move the real calendar (section 7) and doesn't age other contacts.
- A webhook step calls its URL for real.
- They are not available to the in-app assistant or the MCP tools.
