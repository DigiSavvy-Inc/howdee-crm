# Automation steps: notify, update a field, send a webhook

Three action steps for an automation (#810). To add one, use the **+** button on the canvas and
pick **Action**. The new step opens in the side panel: choose **Notify someone**, **Update a
field** or **Send a webhook** there (only admins see the webhook choice), fill it in and save.
A step that was never saved is unfinished, and the automation can't be activated until it is.

## Notify someone

Sends an email about the contact to people on your team when the contact reaches the step.

- **Who:** pick team members. At most 20 team members and 10 typed addresses.
- **A team member's address** is the address on an active (not disabled) user's account once it
  is **verified**: the first admin's address typed at setup, the address an invite was accepted
  from, or an address whose verify link was opened. Changing an account's address (by the user
  or an admin) makes it unverified until its new link is opened, so a changed address is never
  emailed by this step; a GitHub sign-in brings no address of its own. A chosen member without a
  verified address, or disabled or removed, is left out when the step runs (the timeline says how
  many); the step's other recipients still get it. Such a member stays on the step (shown with
  "Not emailed until they confirm their address") and is emailed once their address is verified;
  activating names them and asks first, and is refused when nobody on the step can be emailed.
- **Recipients are kept by user.** A typed address that is a team member's verified address is
  saved as that member, so it follows them if their address changes (once verified). Whatever
  stays typed is an address outside the team.
- **Addresses outside the team:** only an admin, in the builder, can add one, and such an address
  is only emailed while the step was last saved by an admin with it. A notify step with an
  outside address is an **admin-only step**, like a webhook step: changing anything in it (its
  recipients, subject, message or wait), moving it, copying it, deleting it and undoing a delete
  need an admin. The assistant, the Data API, MCP and whole-flow specs only take team members:
  an outside address from them is refused.
- **Every address is shown in full:** the step's title on the canvas (up to three, then "and N
  more", with every address in the tooltip), the side panel, the activation check, Simulate,
  the contact's timeline and the assistant's approval outline. "Notify the team" is only said
  when every address belongs to a team member; otherwise it says "Email to" and names them.
- **Activating** an automation whose notify step emails an address outside the team asks first,
  the same way a loop warning does, and lists the addresses.
- **Subject and message:** the message is Markdown. Both may use the contact's merge tags:
  `{{first_name}}`, `{{name}}`, `{{email}}`, `{{company}}`, `{{field:key}}`, and `{{#if …}}`.
  A link to the contact's page is added at the end.
- **It is system mail.** It goes out on the transactional stream with no open or click tracking
  and no unsubscribe line. It never counts toward the contact's frequency cap, it doesn't show
  in the send log, Conversations or reports, and it is never sent to the contact: an address
  equal to the contact's own is left out. An address that hard bounced, complained of spam or
  that the sending provider suppressed is left out too.
- **Sending must be set up.** With no sending provider, or no From address (Settings → General →
  Default From), the contact waits at the step the way an email step does, and the pass fails
  after 24 hours of waiting.
- **Limits:** at most 60 notify emails per automation in any minute and 500 in any 24 hours,
  and at most 20 in one run of the engine. The rest wait at the step (the timeline says why) and
  go out when there is room again.
- It runs once per visit of the step and a pass that was cancelled or restarted while the engine
  was picking it up sends nothing. See "Once per visit, and retries" below.
- Nobody to send to (every chosen user disabled or without an address, or every address left
  out): the timeline says "skipped: no one to notify" and the flow continues.
- A send the provider refuses is written on the timeline ("notify failed: …") and the flow
  continues; it isn't sent again.

## Update a field

Sets one field on the contact.

- **Fields:** First name, Last name, Company, Phone, and every active custom field. The email
  address, the subscription status and fields the app keeps itself can't be changed by this
  step, however the key is written (`Email`, `E-mail`, `email_address`, `Subscription status`
  and so on are all refused) and the field pickers don't offer them.
- **What to set:** a typed value (merge tags allowed, for example `{{field:plan}}` or
  `{{company.hours_30d}}`), today's date (in Settings → Timezone), or **Nothing (clear it)**. A
  typed value for a custom field of type number, date, yes / no or choice must fit that type; a
  value made from merge tags is checked when the step runs, and one that doesn't fit is skipped
  with the reason on the timeline.
- A merge tag with no value is empty: there is no greeting stand-in such as "there". When the
  whole value comes out empty, the step writes nothing and the timeline says so.
- The timeline and Simulate name the field by its label; an archived field is shown as archived
  (and a step on one does nothing).
- A change can start automations that use the **Field changes** start, and marks **Date
  arrives** starts on a written date field for their same-day check. Like a tag step, it never
  starts its own automation, and chains stop after 5 automations in 24 hours: past that, nothing
  starts, the contact's path says why and the automation shows the chain warning (the date mark
  is still written). Activating warns when two automations can start each other through field
  changes, the same as through tags.
- A field that already had the value is not a change: it starts nothing and doesn't count as
  "done" in the step's numbers.

## Send a webhook

Posts JSON about the contact and the automation to a URL. **Only admins, in the builder, can
add, change, delete, restore (Undo) or copy a webhook step**; members see it read-only and get
"Only admins can add, change, delete or copy a webhook step." when they try. The assistant, the
Data API and MCP can't do any of these.

- **URL:** `https://` only, a host name (not an IP address), the standard port (443), never
  `localhost`, `.local`, `.internal`, a private, link-local or cloud metadata range, or this
  app's own address (Settings → Domain and `PUBLIC_BASE_URL`). Trailing dots on the name are
  ignored for these checks. Checked when you save and again before every call. Redirects are not
  followed: a 3xx answer counts as a failure, whatever it points at.
- **A name that resolves to a private address can't be checked here.** The app never resolves
  the name itself; Cloudflare's `fetch` does. Low risk on this platform: a Worker's outgoing
  requests go out through Cloudflare's network, which doesn't reach private addresses inside
  your own network or the Worker's host, and there is no cloud metadata service to reach.
- **Body:**

  ```json
  {
    "event": "automation.step",
    "delivery_id": "301-87-0",
    "automation": { "id": 12, "name": "Trial follow-up" },
    "step_id": 87,
    "sent_at": "2026-12-16T09:30:00Z",
    "contact": { "id": 4, "email": "jane@ourco.example", "name": "Jane Doe", "tags": ["trial"], "fields": { "plan": "pro" } }
  }
  ```

  The contact part never holds more than the id, email, name, tags (one entry per tag, even when
  a tag name has a comma) and the fields you tick.
- **`delivery_id`** (also the `X-DSV-Delivery` header) is the pass, the step and the visit joined:
  the same on every attempt of one visit, new when a go-to brings the contact back to the step or
  the contact starts the automation again.
- **Signing:** with a signing secret, every call carries
  `X-DSV-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`. The secret is stored
  encrypted (it needs `MAIL_TOKEN_KEY`) and is never shown again: admins see its last 4
  characters, members only "set" or "not set". You can replace or remove it.
- **Timeout:** 10 seconds. There is no retry inside the step. A failed call (timeout, network
  error, any answer other than 2xx) is written on the contact's timeline and the flow continues,
  unless **Stop on failure** is ticked: then the pass fails at the step.
- **Limits:** at most 60 calls per automation in any 60 seconds, and at most 60 calls to one host
  in any 60 seconds across all automations. Every call really made counts, failed ones included,
  so a failing address followed by **Retry all failed** still gets no more than the limit; a
  contact waiting for room is not a call. One run of the engine makes at most 20 webhook
  calls and spends at most 25 seconds on them: a call that could run past that waits for the next
  run. Waiting contacts stay at the step, the timeline says why, and they go when there is room.
- It runs once per visit of the step and a pass that was cancelled or restarted while the engine
  was picking it up calls nothing. See "Once per visit, and retries" below.
- **Undo** of a deleted webhook step that had a signing secret brings it back unfinished: the
  secret was not kept, so enter it again and save the step.

## Once per visit, and retries

The engine notes each run of these steps (pass, step, visit) before doing the work and marks it
finished after. A finished run is never repeated for that visit. A step that waits (a limit, the
engine run's budget, sending not set up) or fails the pass (Stop on failure) gives its note back,
so the next run, or **Retry** on a failed contact, does the work again. A run whose note was
never finished (the Worker stopped between noting it and finishing) is tried again 5 minutes
after it started: in that rare case a webhook or notify may arrive twice. **Receivers should
dedupe on `delivery_id`**: it is identical on every attempt of one visit (the signed time `t` and
`sent_at` are the time of each attempt, so they differ). A step that failed the pass (Stop on
failure) keeps its note as failed until **Retry** clears it. Calls are counted for the limits in
a record of their own, so clearing a note never removes a call from the counts. Notes older than
2 days whose contact moved on, and calls older than 2 days, are deleted by the heartbeat (at
most 1,000 of each a run).

## Admin-only steps

A webhook step and a notify step with an outside address are admin-only steps. For anyone else:

- **Change, delete, Undo:** refused with "Only admins can …". An empty cleared copy of a webhook
  step (no URL, no fields, no secret, not finished) can be deleted by anyone who can edit the
  automation.
- **Move:** moving the step, swapping a neighbour with it, changing its wait, or a reorder that
  changes its place in its lane is refused. Moving other steps before or after it (without
  crossing it) stays allowed. A whole-flow spec write must keep its entry under the same
  conditions (the same lane of the same condition steps, which a spec read names with refs) and
  with the same wait; steps may be added or removed before or after it, as in the builder. A spec
  carries no ids for the other steps, so its order among them can't be checked there.

### What members can and cannot do around an admin-only step

Members **can** change when or whether it runs: the steps before it, the rules of a condition it
sits under, the trigger, the entry conditions, re-entry, and activating or pausing the automation.

Members **cannot** change its content, recipients, URL, secret or its own wait; cannot move it;
cannot move or delete a condition it sits under; and cannot wrap it in a new condition.
- **Copy:** inside an automation that is active, or paused with contacts in it, copying the step
  (or a step whose lanes hold one) is refused: "Ask an admin to copy this step." In a draft the
  copy is made, cleared (below).
- **Bulk Activate** on the automations list leaves alone any automation the builder's Activate
  would ask about first (a loop of automations, a go-to loop, a notify step emailing outside the
  team or with team members who can't be emailed yet, contacts already overdue, the first offer
  to enroll a segment's current members) and lists it with "Open it to check and activate". The
  others activate as before. A webhook step is not a question: both the builder's confirm and the
  Bulk Activate result say "This automation sends contact data to <host>".
- **Restoring a backup** never brings a webhook step back live and unsigned. Backups hold no part
  of a signing secret: only the word `set` where a step had one. A step marked that way comes
  back unfinished, with no secret, until an admin enters it again.

## Everywhere else

- **Activation checks:** Notify needs at least one active team member with a verified address
  or one typed address; Update a field needs a field that still exists; Send a webhook needs an allowed
  URL. Activation is refused until each is fixed. Outside notify addresses ask first (above).
- **Simulate** says what each step would do (every address, the field's label, the webhook's
  host) without sending, writing or calling anything.
- **Duplicate** (the automation, one step, or a condition with its lanes): an admin in the
  builder gets a whole copy, the webhook's settings and signing secret included. Anyone else (a
  member in the builder, the Data API, MCP, the assistant) gets the webhook step in its place but
  unfinished, with no URL, no ticked fields and no secret, and a notify step without its outside
  addresses (unfinished when no team member is left), so the copy can't be activated until an
  admin sets it up; the builder says so and the API returns `cleared_steps`.
- **Deleting a whole automation** removes its webhook steps with it, secrets included, for
  anyone who may delete the automation (as before).
- **Whole-flow spec, Data API, MCP and the assistant's `build_automation`:** `action` kinds
  `notify` (`notify: { user_ids, emails, subject, body }`, team members only) and `update_field`
  (`update_field: { field, mode: value | today | clear, value? }`). A spec read shows a webhook
  step as an opaque entry `{ "kind": "webhook", "id": 87 }` and nothing else, and a notify step
  with an outside address as `{ "kind": "notify", "id": 88 }`; what follows applies to both. Writing the spec
  back (`PUT /api/v1/automations/:id/spec`) with that entry unchanged keeps the stored step
  exactly as it is, secret included, for any key allowed to write the spec. Changing anything in
  the entry, adding a webhook step, or leaving a stored one out (which deletes it) is refused with
  the admin-only message. Creating a new automation from a read (`POST /api/v1/automations`,
  `build_automation`) brings each webhook entry over unfinished and empty, listed in
  `cleared_steps`.
