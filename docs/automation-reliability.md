# How automations keep contacts safe (#887)

This page explains what the automation engine does when something goes wrong in the middle of a
step: a sending service that does not answer, a step or a pipeline stage deleted while contacts are
in the flow, a paused automation that is turned back on, or a very busy heartbeat. A healthy
automation behaves exactly as before. The only thing that changes is the order in which the
heartbeat takes contacts: steps that are due run before contacts that are only being re-checked in a
wait (see "Busy automations" below).

## An email step is never sent twice

Before an automation email goes to the sending service, the engine writes down "this contact, this
step, this visit is being sent". When the service answers that it took the email, the note is marked
done and the contact moves on.

When the outcome is not known, the email is **not sent again**. That happens when:

- the sending service did not answer in time, or the connection dropped;
- the service answered in a way that says the email may have gone out (for example Resend's "may
  have been sent" answers, or a success with no message id);
- the service answered with a server error (500 to 599), because such an answer does not say whether
  the email was taken;
- the service took the email but the app could not save that it did;
- an earlier try stopped half way (the Worker was cut off) and left its note unfinished.

The contact's pass then stops at that step as **Failed**, with this reason in the Enrollment
inspector and on the contact page:

> This email may have been sent: the sending service did not confirm it. Nothing was sent again.
> Check the email log of your sending service, then use Retry only if it did not go out.

or, for an earlier try that stopped half way:

> This email may have been sent: an earlier try stopped before it finished. Nothing was sent again.
> Check the email log of your sending service, then use Retry only if it did not go out.

**Retry sends the email again.** Use it only after you checked that the email did not go out.
**Retry all failed** leaves these contacts out and says how many there are. **Retry emails that may
have been sent** retries only them, after a warning that people may get a second copy. A contact
whose send never finished counts here too, also when the reason shown is another error. **Retry** on one
such contact asks first as well.

If you cancel the contact, or delete the step, while such an email is being sent, the contact is not
Failed; their path gets a line saying that the email may have been sent.

When nothing was sent, the engine retries or fails the pass exactly as before. That is the case when
the sending service clearly refused the email (a bad address, a rate limit, a full quota) and when
an error happened before the sending service was called.

**An outage stops at most two contacts per heartbeat, not all of them.** After one email with an
unknown outcome, the other contacts at that same step wait for the next heartbeat (a minute later). They
stay Active and keep their place; other steps go on. When a second, different email step also has an
unknown outcome, every automation email waits for the next heartbeat.

A connection error usually does not say whether the request arrived, so it counts as unknown. The one
exception is Cloudflare's own limit on requests per run ("Too many subrequests"): the request never
left, so the email waits for the next heartbeat.

## Deleting an email step another start uses

An automation can start when someone opens or clicks a particular email step (Starts when → "Opens
an email" / "Clicks a link", with that step picked, or with that step under "is not"). Deleting that
step would quietly change who starts: the start would match nobody, or stop leaving people out.

So the delete is refused while any start names the step, and the message names the automation:

> “Welcome series” starts when someone opens or clicks this email. Change that start first, then
> delete this step.

When the step is only named under "is not":

> A start of “Welcome series” leaves this email out (“is not”). Change that start first, then delete
> this step.

When it is the automation's own start, the message says "This automation starts when …" instead.
Undo of a step delete, in the builder and in the assistant, also puts those starts back on the
restored email step.

## Starts recorded while an automation was paused

While an automation is paused, its starts are kept and offered as **Enroll pending** when you turn it
back on. Starts enrolled that way now count like live ones:

- **Once per email** (opens / clicks starts): the email that started the pass is remembered, so
  the same contact opening the same email later does not start them again.
- **Visit cooldowns** ("Visits a page", "Visits the site often"): the cooldown starts when they are
  enrolled from the pending list, and a visit inside the cooldown is not recorded as a pending start
  in the first place.

- **Opted out in the meantime:** someone who has since opted out of the list or topic the start is about
  is not enrolled. They leave the pending list, and the page says how many were left out.

## Busy automations: due steps run first

Every heartbeat (once a minute) takes up to 50 contacts whose next step is due. Contacts parked in a
wait that re-checks itself ("until they open", "until they match", "until they do
something") are now taken separately, after the due steps, with their own share (at least 10, and
whatever the due steps left of the 50). A large number of waiting contacts can no longer push due
emails back. A wait that is over counts as a due step and is not in that second group: a set period of
time, a date or a send window whose time came, a wait that reached its time limit, and a skipped wait.
A wait "until a date field" always runs with the due steps, because its date may have come.

A heartbeat also stops taking contacts before it reaches Cloudflare's limit on database queries per
run (1,000 on the Workers Free plan, 10,000 on Workers Paid; the engine uses at most about 900). The
contacts it did not take stay due and run at the next heartbeat. No contact is stopped because of this.

The Dashboard warns when automations are falling behind:

> 3 automation steps are running late. The oldest was due 22 minutes ago.

It shows when the oldest due step of an active automation is more than 15 minutes late. Paused
automations are not counted (their contacts are not due), and after you turn an automation back on its
steps count as late only 15 minutes after that.

## Bulk enrolls that are queued

Enrolling a large list or segment enrolls the first 2,000 contacts at once and queues the rest for the
heartbeat. Starting a second large enroll while the first is still being worked through no longer
loses either of them: each heartbeat writes back only the queued enrolls it worked on, and keeps any
that were added or changed in the meantime.

## Deleting a pipeline stage

Deleting a stage moves its cards to another stage. That move is not a real move, so it never meets an
exit goal "Moved to a pipeline stage". Earlier moves into the deleted stage, which now read as the
stage the cards went to, do not meet it either. A real move into the stage, by a person, the API or an
automation step, still does, also when it came from the stage that was deleted later.

## Deleting a step while a contact is at it

When you delete a step, the contacts waiting at it move to the step that follows (or finish, at the
end of the flow). If the heartbeat was working on one of those contacts at that moment, it now leaves
them where the delete put them, instead of ending their pass.

## An error just after a jump

When a "Go to a step" jump has moved a contact and an error happens just after, the contact keeps the
wait of the step they jumped to. Before, the error could put them on a 10 minute retry and so
shorten that wait.
