# Contacts: consent and data rules (#884)

These rules keep a person who opted out from getting mail again by accident, and keep stored
contact data from being lost. The rule behind all of them: when it is unclear whether a person
agreed to mail, they do not get mail.

## Unsubscribe links after an address change

An unsubscribe link names the address it was sent to and, inside its signature, the contact.
When no contact has that address any more (the address was changed on the contact page or
through the API), the link unsubscribes the contact it was sent to instead. The page says
"you are unsubscribed" only when that is true: if nobody could be unsubscribed, it says so and
asks the person to reply to the email instead.

A spam complaint that arrives after the address was changed unsubscribes the contact the email
was sent to, the same way. If another contact has that address now, both are unsubscribed.

A person who unsubscribed, resubscribed and then unsubscribes again gets a new unsubscribe
record, also when they use the same link as the first time.

## Someone who opted out, was deleted and is added again

Deleting a contact keeps their unsubscribe records (they are a compliance record). When a
contact who is unsubscribed at that moment has no open record at their current address (their
opt-out never had one, or it names an older address), the delete writes one, with the reason
"opt-out kept when the contact was deleted". That record only keeps the opt-out: reports, rates
and the activity feed don't count it as an unsubscribe.
A contact waiting on a confirmation gets one only when they had unsubscribed before (the record may
name an older address). When the same address is added again, the app reads those records first. If the address's latest record
is an unsubscribe with no later resubscribe, the new contact is created **unsubscribed**. This
applies to:

- CSV import (the result says "N kept unsubscribed: they were unsubscribed before")
- Add contacts by hand on the Contacts page (same note)
- The form webhook (`/api/ingest`) and Luma registrations
- `POST /api/contacts/upsert` and `POST /api/v1/contacts` (the answer has
  `kept_unsubscribed: true`, even when the request asked for `subscribed: true`; resubscribe
  them afterwards with `PATCH` only when you have their consent)
- The assistant's "create contact"

A person's own confirmed sign-up still subscribes them: a double opt-in confirmation (from a
form, the form webhook or the API) is their consent.

A hosted form without double opt-in treats such an address like an unsubscribed contact: when the
person ticks a consent question they get the confirmation email and are subscribed once they
confirm; without consent (or when the provider suppresses the address for a bounce or a spam
complaint) the contact is created unsubscribed, and the submission says so.

A contact who was subscribed when they were deleted (they had resubscribed) is not held back
when added again. The exception is a contact who was itself added back over an older opt-out with
no resubscribe on record: that older opt-out still holds.

**People who came back before this release.** Someone who used Resubscribe on the unsubscribe page
and whose contact was deleted before this release is kept unsubscribed when added again: the app
can't tell any more whether they unsubscribed again later. Resubscribe them if you know they agreed.

### Changing an address to one that was unsubscribed

When a contact's address is changed to one with an earlier opt-out that isn't the contact's own (on
the contact page, by `PATCH /api/v1/contacts/:id`, by `new_email` in `/api/contacts/upsert` or by
the assistant), the contact becomes unsubscribed. The contact page and the assistant say so; the API
answers with `kept_unsubscribed: true`, also when the same request had `subscribed: true`. No
automation starts. Any recorded resubscribe after the change ends it, for example the person's own
confirmed sign-up.

### What counts as a resubscribe

These are recorded, and end every earlier opt-out of the address: the person's own Resubscribe on
the unsubscribe page, a confirmed double opt-in, **Resubscribe** in the app or by the assistant,
the Data API's bulk `resubscribe`, and `PATCH /api/v1/contacts/:id` with `subscribed: true`.

`POST /api/contacts/upsert` is not one of them. Many callers send `subscribed: true` with every
request, so on an unsubscribed contact it is left out: the other fields are saved, the contact
stays unsubscribed, and the answer has `kept_unsubscribed: true`. To record that someone really
agreed again, send one of these. Both need a **read-write** Data API key (a read-only key is refused,
and the webhook key that upsert accepts does not work here):

- `POST /api/v1/contacts/bulk` with `{ "action": "resubscribe", "ids": [42] }`. Preferred: it
  skips addresses with a bounce or a spam complaint and lifts the provider's manual suppression.
- or `PATCH /api/v1/contacts/42` with `{ "subscribed": true }`. This only changes the contact: a
  manual suppression at the provider stays, and the next sync would unsubscribe them again.

### The notice about people added back before these rules

Before these rules, adding a deleted address again subscribed it. The Contacts page shows admins
how many subscribed contacts have an opt-out from before an earlier delete and no recorded
resubscribe since. **See who** lists them (`/contacts/earlier-opt-outs`: the address, when and why
they opted out, when they were added again). Some may have come back on purpose, and the app can't
tell, so it changes nobody. For someone who did not ask to come back, open their page and choose
Unsubscribe. For someone who did, tick them on the Contacts list and choose Resubscribe, which
records it and takes them off the list. **Dismiss** hides the notice for everyone; the list stays
at its address. Archived contacts are left out, since they get no mail.

When the API sets `subscribed` to false on a contact (`PATCH /api/v1/contacts/:id`,
`/api/contacts/upsert`), an unsubscribe record is written (reason `api`), like every other
unsubscribe.

## CSV import and a subscribed column

The import modal has a **Subscribed** column picker. It is picked for you when the file has a
column named `subscribed` (as the app's own export does), `subscription` or `subscription status`.
A column named just `status` can mean anything (an order, a deal), so it is picked only when every
filled cell is one of the clear values below; otherwise the modal points it out and you choose.
Values:

- `1`, `yes`, `true`, `subscribed` mean subscribed
- `0`, `no`, `false`, `unsubscribed` mean unsubscribed
- anything else, or an empty cell, counts as **not clear**, and that person is imported
  unsubscribed

The column only applies to new contacts. An existing contact keeps their status: an import never
turns an opted-out contact back on. **Check addresses** shows how many rows are subscribed,
unsubscribed, not clear, and unsubscribed before.

### Undo a wrong Subscribed column

If the wrong column was picked, people who did agree are imported unsubscribed, and deleting them
and importing again does not help: the app remembers that the address was unsubscribed. Don't
delete them. On Contacts, filter by the file's name as **Source** (or by the list you imported
into), pick the **Unsubscribed** pill, check that these are the right people, tick them and choose
**Resubscribe**. That is recorded, so it lasts. Do the same if you deleted them already: import the
file again with the right column, then resubscribe the ones the result says were kept unsubscribed.
Only do this for people you know agreed; anyone in the same selection who had really unsubscribed
must be left out.

## Data API bulk filters

`POST /api/v1/contacts/bulk` with a `filter` refuses (400) a filter it does not fully
understand, and names the problem:

- a key that is not a Contacts filter
- a value that is a list or an object
- a value the filter does not accept (for example `tier: "lukewarm"`), or one it would ignore
  (for example `visited_days` without `visited`)
- a filter that narrows nothing (for example `{}` or only `archived: "all"`)

Values may be text, numbers or `true` (for the filters that are switched on with `1`, such as
`spam`, `never_opened`, `awaiting`, `no_list`). To act on every contact on purpose, send
`"all_contacts": true` next to the filter (an empty filter is fine then).

Example: `{ "action": "add_tag", "tag": "VIP", "filter": { "company_id": 4, "status": "subscribed" } }`.

### A list name made of digits

`list` (bulk `add_list` / `remove_list`) and the assistant's "create contact" lists take a name
or an id. A **text** value made of digits (`"2026"`) is read as a name first: when a list has
exactly that name (any case), that list is used. Only when no list has that name is it read as
an id. In the Data API a JSON **number** (`2026`) is always an id. The bulk bar in the app is
unchanged: its pickers send ids.

## Topic opt-outs are kept

When a person unticks a topic on the preference page, the app remembers it (an opt-out). An
import, a bulk add, the form webhook, a form or Luma can put them back on that topic's list,
but the opt-out still holds:

- the preference page shows the topic ticked only when they are on the list **and** have not
  opted out, so saving the page keeps the opt-out
- a send to that list skips them
- automations that start when someone is added to that list do not start for them, and enrolling
  the whole list from an automation skips them
- the recipient count shown before a send leaves them out, so it matches who is mailed

A form that adds a topic is the exception: the person ticked it themselves, so it clears their
opt-out from that topic.

## Tags: capitals and Luma answers

- `remove_tags` in the API removes a tag whatever its capitals, as adding a tag already does.
- A tag from a webhook key, the form webhook, Luma or "tag on open / click" starts the
  automations for that tag whatever its capitals.
- A Luma registration answer becomes a tag named `Luma answer: <answer>`, so free text a
  registrant typed can never match another tag and start its automations. Protected tags (the
  ones the app manages itself, such as `hygiene:invalid`) are refused. The answers are still
  stored on the contact as custom fields. See the release note at the end of this page.

## Custom fields are never lost on save

Saving custom fields never deletes the ones already stored. When the fields would grow past
the size limit, only the new values that do not fit are left out, and the caller is told:

- the contact page refuses the save ("This contact's custom fields are full…")
- `POST /api/contacts/upsert` answers with `fields_dropped` (the keys not saved)
- the form webhook, Luma and forms keep every stored field and leave out only new ones; the
  delivery's log row, or the submission's note, names the ones that were not saved
- the assistant's result names them too
- everywhere else (automation steps, a confirmed double opt-in) it is written to the server log

## Resubscribe by an operator lasts

**Resubscribe** (contact page, bulk bar, Data API, the assistant) also lifts the sending
provider's manual suppressions of that address, on every stream that has one, as the person's own
resubscribe does, so the next suppression sync does not unsubscribe them again. A bounce or a spam
complaint is never lifted: those addresses are not resubscribed at all.

The result says how many addresses the provider confirmed as lifted. One resubscribe asks for at
most 5,000 (100 requests of 50); when some are left, or the provider refused some, the result says
how many are still suppressed. The next sync unsubscribes those again; choose Resubscribe for them
after that. Nothing is lifted for people who are subscribed already, because a manual suppression of
theirs can be a new opt-out the app has not picked up yet; when you ticked them by hand, it is only
recorded that they agreed. Undoing the assistant's unsubscribe ends only the record that action
wrote, and lifts nothing. With Resend the app
neither reads nor changes the provider's own suppression list, and the result says that.

## Double opt-in after an earlier unsubscribe

A person who unsubscribed and then signs up again through double opt-in is checked for bounces
and spam complaints when they confirm, and the provider's manual suppression is lifted then.
This now also holds for a second sign-up after the first link expired, and for an address that
was deleted and added again.

## "Pending confirmation" is cleared

When a pending person is unsubscribed or resubscribed by any path (the unsubscribe page, the
contact page, the bulk bar, the API), "Pending confirmation" is cleared and the open
confirmation link stops working.

## Release note (December 2026)

Check these after the update:

- **Luma answers get new tag names.** A registration answer used to become a tag of that name; it
  is now `Luma answer: <answer>`. The app doesn't record which tags came from Luma, so it can't
  list what is affected: if an automation, segment or form uses a tag that only Luma answers
  created, open it and choose the new tag. Contacts keep the tags they have.
- **`POST /api/contacts/upsert` no longer resubscribes anyone.** See "What counts as a
  resubscribe" for the two calls that do.
- **`POST /api/v1/contacts/bulk` needs `"all_contacts": true` to act on everybody**, and refuses a
  filter it does not fully understand.
- **Admins may see a notice on Contacts** about people who opted out, were deleted and were added
  again before these rules.
- **Changing a contact's address to one that was unsubscribed before unsubscribes the contact.** The
  page says so, and the API answers with `kept_unsubscribed: true`.
