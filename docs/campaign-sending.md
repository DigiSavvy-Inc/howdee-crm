# Sending a campaign safely

This page explains what the app does when a campaign is saved, scheduled, sent or resent, and
what it does when something goes wrong part-way. The rule behind every item: when the app can't
be sure, nobody is mailed and you are told. A campaign where everything works behaves exactly as
before.

## Duplicating a campaign

**Duplicate** makes a new draft with the same content and the same audience. The copy also keeps
the email's **topic** ("This email belongs to topic …"), so people who opted out of that topic
are still left out when the copy is sent.

The copy is written in one step together with its audience: you never get a copy that has the
first list but not the groups it should leave out.

What the copy does not take over, on purpose:

| Left out | Why |
| --- | --- |
| Status, schedule time, sent time, recipient count, errors | The copy is a new draft that has never been sent. |
| Auto-resend state (time, status, how many it reached) | That belongs to the original's send. The 24 hour / 3 day resend choice is kept; a custom resend time is not. |
| Pre-send check results, and a hold for failed checks or a broken audience | They describe the original's send. The copy is checked again when you send or schedule it. |
| Newsletter archive settings (the web version, issue number, "publish after sending") | The copy is a new issue. An admin turns publishing on for it if wanted. |
| Automation links, reply links, system markers | A duplicate is always a plain broadcast. |
| Recipients, opens, clicks, unsubscribes, replies | History of the original. |

A **deliverability hold** is copied: see the next section.

## When a list is under a deliverability hold

A critical deliverability alert holds the campaigns scheduled to that list. The hold stays with
the campaign when it is edited, canceled or duplicated, until an admin releases it in
**Deliverability** (or with **Release** on the campaign page).

- **Send now** on a held draft is refused. "Send anyway" does not lift a hold.
- A held draft can be **scheduled**, in Compose and through the Data API, but it does not go out
  until the hold is released. The campaign page says so.
- Another campaign to the same list can be neither sent nor scheduled while any scheduled, draft
  or canceled campaign holds that list. A copy counts, and so does an old
  canceled one: an admin releases each one. The refusal names the campaigns that hold the list and
  links to Deliverability.
- Only an admin can **delete** a held campaign or **change who it goes to**. Everyone else can still
  edit its content. This holds in Compose, on the campaign page, through the Data API (a key is
  never an admin) and for the assistant, which acts with the role of the person using it.
- The campaign page and Compose show the hold and link to Deliverability.

## How many lists and segments an email can use

An email can go to **at most 20 lists or segments**, and **leave out at most 20**. Picking more is
refused with a clear message in Compose (the line under the audience says so instead of the
count, and the pre-send checks block), and when you save a draft, schedule or send. Nothing is cut quietly: an exclusion that was cut would mean more people get
the email.

## Saving a draft when a list was deleted

If a list or segment in the audience is deleted while you are editing, **Save draft** stops and
says so. The deleted group is taken out of the audience shown on the page and everything else you
typed stays as it was. You keep editing the same draft. Check the audience and save again.

A save writes the content, the audience and the topic together, and only while the campaign is
still a draft. If someone scheduled it meanwhile, nothing about it is changed; if someone deleted
it, the message says so. The Data API and
the assistant follow the same rule.

## One draft's content never goes out as another (#907)

Compose says, with every Save draft, Send, Schedule, Send test and 1:1 send, which draft the text and
audience on the page were loaded from. When that is not the draft being written, the server refuses:
nothing is saved, scheduled or sent, and the message names both drafts. What you typed stays on the
page, and pressing the button again is refused again. This is checked before anything else and changes no other rule: holds, pre-send checks, approved
senders and the "still a draft" check all apply as before.

A page that was **open since before this change** can't say where its content came from:

- **Save draft** on an existing draft keeps your work as its own new draft and opens it. The draft in
  the address is not changed. The page says so, with both numbers: compare them and delete the one
  you don't need. When that draft was scheduled, sent or deleted meanwhile, or is under a hold, the
  save is refused instead, as a copy would get around that.
- **Send, Schedule, Send test and a 1:1 send** from an existing draft are refused, and say to press
  Save draft first.
- A **new** email (no draft yet) works as before: there is no draft it could overwrite.

**A template's name where the content should be.** A campaign made from a raw HTML template keeps the
words "[HTML template: name]" as its text ("[Template: name]" for a builder template with no text of its
own). In older drafts those words could end up saved as the email itself. The pre-send checks block an
email with a paragraph that is exactly that and nothing else, in Compose, in the Data API and when a
scheduled campaign is due: replace the paragraph with your own text, or delete it and pick a template
under Start from. A sentence that mentions it is fine, and so is a scheduled campaign whose stored email
has the template's real design. A due campaign is held at once, since waiting can't fix it: choose Edit,
fix it and schedule it again. The check also applies under Warn only; an admin can still use Send anyway
where overrides are allowed.

**Send anyway, ticked while scheduling, holds when the campaign is due.** Who ticked it, when, and the
checks it was for are kept with the scheduled campaign. When it is due, those checks don't stop it.
Everything else does: a link that fails then, a deliverability hold, a list that was deleted. It is
kept only when a blocking check was really let through, and only for an admin while overrides are
allowed; it stops counting when that person is no longer an active admin or overrides are turned off.
Failing links are only a warning while scheduling, so it never covers them. It is cleared:

- when the campaign goes out (it is for that one send);
- by Edit, or taking it back to draft in any other way. Scheduling again starts without it, also
  when nothing was changed: tick Send anyway again;
- when the campaign is held for any reason, and when a hold is released;
- by scheduling again. A schedule through the Data API can't give one and never keeps one.

A duplicate starts without it. Waiting for a failing link to recover keeps it. "Send anyway" on a campaign
that is already held works as before: it is for everything in that report, for the next try only.

A repeated Save draft after a lost connection updates the same draft (#904). The saves of one page are
numbered, so when the first one arrives late, after the repeated one, it is not written.

## Scheduling

When you schedule a campaign, its status, its audience (included and left-out groups) and its
topic are written together. A scheduled campaign never exists, even for a moment, without the
groups it should leave out.

## Best time sends

A best-time send first builds a queue: one entry per person, at their best hour. The queue is
built completely before anyone in it is sent the email, and the campaign is only marked as sent
when the whole queue has gone out.

- Someone who opts out of the email's topic, or of any topic list the email goes to, after the
  queue was built is not sent the email, just like someone who unsubscribes or is archived.
- If building the queue stops part-way, nobody in that queue is sent the email and the campaign
  is not marked as sent. The Dashboard shows it under **campaigns that need a look** after
  30 minutes, or it is marked **failed** when the reason is known. It does not finish on its own.
  The campaign page offers **Duplicate as new draft**: schedule the copy to send it.

## Resend to non-openers

- **Resend now** can only run once at a time. While a resend is running the button is hidden
  and the page says a resend is running. A scheduled resend that was still waiting is used up by
  a Resend now, so it does not go out a second time.
- A page opened before the last resend can't start another one: it says to reload. After a reload
  you can resend again on purpose.
- If a resend stops part-way (for example the app could not record what was sent), it is **not
  retried by itself**. The Dashboard lists it under **campaigns that need a look** after
  30 minutes, with how many emails of that resend were recorded. Some people may have received it.
- An admin can then choose **Mark as finished** on the campaign page. It sends nothing; it records
  what is known and makes Resend available again. A resend left unfinished before this was
  tracked is listed too, without a start time.
- If something fails before any email is handed over, an automatic resend waits for the next
  minute's run, and Resend now says nothing was sent.

- A resend, by hand or automatic, leaves out anyone who has opted out of the email's topic or of any
  topic list it went to since it was sent. The number on the Resend button counts the same people.

## When a send stops part-way

The sending provider may accept an email and the app may then fail to record that. When that
happens:

- The app never sends that campaign again by itself, so nobody gets it twice. Send now and a
  one-to-one email take you to the campaign, not back to the form.
- The campaign's status follows what was recorded as accepted: **sent** when at least one email
  was recorded, **failed** when none was. The campaign's error line says plainly that only part
  was sent, or that some emails may have been sent but could not be recorded.
- A person deleted from Contacts while their email was being sent does not stop the rest of the
  send from being recorded.

The app says "not sent" only when it knows an email was not handed to the provider. When the
provider may have accepted it, the app says it may have been sent.

- A campaign that stopped this way is not published to the newsletter archive by itself, even with
  "Publish to newsletter archive after sending" ticked, and an auto-resend chosen with Send now is
  not set up. Look at what went out first; an admin can publish it from the campaign page. A send
  that finished with some refused addresses is published as usual.
- If Send now fails before any email is handed over, it says so and the draft is still a draft. If
  even that can't be put back, it says to open the campaign instead of trying again.

Sometimes the provider never confirms an email (a timeout, a server error at the provider, an
answer without a result for that email, or a refusal after an earlier try that ended without a clear
answer). The error line then ends
with **"N may have been sent: the provider did not confirm."**, and the error next to each of
those people says the same. Check with the provider before you email them again.

## A held send whose audience is broken

**Re-check now** on a send held by its pre-send checks: if a list or score used by the audience
was deleted meanwhile, the page shows that reason instead of an error page. Fix the audience,
then schedule the campaign again.

## Rolling back

If you have to put the previous version of the app back after this release:

1. **Stop the clock first**, so nothing is sent while you switch: remove the app's cron trigger in the
   Cloudflare dashboard (Workers & Pages, your Worker, Settings, Triggers), and the heartbeat Worker's
   too if you run one. A deploy can put the trigger back, so check again after it.
2. **Keep the database as it is.** Leave the migrations in place. The previous version ignores the new
   columns.
3. Put the previous Worker version back (`npx wrangler rollback`).

While the previous version is running, it does not know everything this one recorded. So:

- Do not use **Retry** or **Resend now** for emails that may have been sent.
- Do not send drafts that are held.
- Do not import or delete contacts.
- Keep the clock stopped if you can. Turn it on only when scheduled sends and automations have to run.

Before you deploy this version again, clear one column, so that report figures are worked out again for
everyone:

```sql
UPDATE contact_engagement SET marketing_sent = NULL;
```

Then deploy, turn the clock back on, and look at the Dashboard for campaigns that need a look.
