# Enclave

Enclave is an invite-only private community app.

Built with vanilla HTML, CSS, and JavaScript — no frameworks, no build tools. Deployable directly to GitHub Pages.

## Structure

```
enclave/
├── index.html        # Entry point
├── app.js            # App init, router, page stubs
├── style.css         # Global styles
├── firebase.js       # Firebase config + db/auth refs
├── pages/            # Page modules (feed, events, members, messages)
├── components/       # Reusable UI snippets
└── assets/           # Images, icons, fonts
```

## Setup

1. Replace the placeholder values in `firebase.js` with your Firebase project credentials.
2. Deploy the repo root to GitHub Pages.
3. For real invite emails, install Firebase's `Trigger Email` extension and point it at the `mail` collection. The admin invite flow now writes outbound email jobs there automatically.

## Circle-first release (v174)

Home opens by default. Existing feed, saved-post, member, message and project links still work.
A circle link such as `?page=feed&circle=family` opens its Posts tab. The same circle
parameter works with `events`, `resources`, `briefings` and `circles` (People).
Projects keep their own membership. Joining a circle grants no project access.

### Rollout

1. Build the new Firestore index on `briefings` by circle and publication date. Wait for it to be ready.
2. Update the `circles`, `announceBriefing`, `weeklyDigest` and `sendTestDigest` functions.
3. Publish Firestore and Storage rules before releasing the static app. Storage needs permission to read Firestore membership. Coordinate this with the static release because the old client uses unfiltered briefing queries and the old upload path.
4. Refresh installed clients. Check a circle invite, an RSVP, a private resource and a photo upload with two separate test accounts.

Existing resources remain in the all-member library. New private resources use
`circles/{circleId}/resources` and stay out of the network digest. Existing briefings
follow their saved circle, including editions previously tagged `work-network`.
Editions missing a circle are excluded until an admin assigns an audience in Firestore.
The three original circles retain admin access.

New feed photos use `post-images/{uid}/{circle}/{file}`. Storage access checks do
not revoke existing Firebase download URLs. Anyone given such a URL may still
use it. Drive links retain the file owner's permissions.

## Circle alerts and event editing (v175)

New posts and events alert everyone else who can see the circle. Changing an
event's time or place alerts the people going and whoever added it. Members can
add events to any circle they're in, including the original three. Events for All
members stay with admins. Whoever added an event, the circle's owner and admins
can edit it.

`sw.js` shows pushes and opens the item they're about. `firebase-messaging-sw.js`
is no longer used.

Release in this order, because the new app relies on the new rules:

1. Publish the Firestore rules.
2. Deploy the `announcePost`, `announceEvent` and `announceEventChange` functions.
3. Push the static app.

## Circle polls (v178)

Any post can ask a poll with two to six options. The post's text is the question.
Everyone who can see the post can vote, change or take back their vote, and see
who picked what. Whoever asked, the circle's owner and admins can close or reopen
it. Options can't change once posted, and nobody can change someone else's vote.

Release in this order, because voting relies on the new rules:

1. Publish the Firestore rules.
2. Deploy the `announcePost` function, which now says when a post is a poll.
3. Push the static app.

## "Can't go" and event reminders (v179)

People can answer an event with RSVP or "Can't go", and tapping the same answer
again takes it back. Everyone who can see the event sees both lists. `rsvpCount`
still counts only people going. A "can't go" is an RSVP with `going: false`;
older RSVPs have no `going` field and mean going.

`eventReminders` runs every 15 minutes. It reminds the people going, and whoever
added the event, a day before it starts and again within the last hour. The day
before, it also asks everyone who hasn't answered "Can you make it?", once, unless
the event was added within the day before that. People who can't go aren't reminded
or asked. A new time alerts people who couldn't make the old one.

Deploy the `eventReminders` and `announceEventChange` functions, then push the
static app. The Firestore rules don't change.

## Muting a circle (v180)

Anyone can mute a circle from its People tab. The choice is saved in `mutedCircles`
on their own user doc. A muted circle sends them no alerts for new posts, polls or
events, and no "Can you make it?". Reminders and changes for events they're going to
or added still arrive, and so do replies to their posts. Briefing alerts aren't
affected. All members can't be muted.

Deploy the `announcePost`, `announceEvent`, `announceEventChange` and
`eventReminders` functions, then push the static app. The Firestore rules don't
change.

## Alerts card on Home (v181)

Home offers "Get alerts on this device" to anyone whose device could get pushes but
isn't registered. "No thanks" hides it for that person on that device, and so does
turning notifications off in Edit Profile. Turning them on clears that, so the card
comes back if signing out stops the pushes. It stays hidden where notifications are
blocked or the browser can't do them.

iPhones and iPads (16.4 or later) only allow pushes when Enclave is opened from the
Home Screen. In a browser there, the card shows how to add it instead (v182).

App only: push the static app. No functions or rules change.

## Phase 1.5 (v183)

Home shows pending project invitations with direct acceptance, unread conversations,
unanswered polls and unanswered invitations among the next 12 events. It keeps
the next four events on the calendar. First-time members can go directly to their
invited circle or project list, or return to setup from Home after deferring it.

Admin shows joined and pending members from the current allowlist, unfinished
setup, and 7- and 30-day activity based on lastSeen. Posts and briefings cover
the past 30 days. Event counts cover upcoming events. Content totals use only
the audiences visible to the administrator. Refresh re-reads the counts.

Push previews are generic by default. Edit Profile can enable detailed previews
on all devices for the account. The notification toggle verifies this device's
token against the signed-in account. Failed verification offers a retry.
Delivery records use independent create operations so a duplicate recipient
does not block another. Deleting a future event notifies its organiser and
attendees who said yes and still have access, then clears orphaned RSVPs.

Deploy Firestore indexes and rules before publishing the app. Wait for the
posts index on circle and poll.multiple to become ready. The affected functions
are sendNotificationPush, announcePost, announceEvent, announceEventChange,
eventReminders and announceEventCancellation. The cancellation trigger retries
failed invocations with a stable notification ID for each recipient.

## Phase 2 (v184)

- From a poll with votes, the author, circle owner or an admin can plan an event. All-member events require an admin. Choose between tied leaders and confirm the date, time and place. Saving rechecks the result, links the event and closes voting in one transaction. Voting never sends an RSVP.
- Schedule 2–12 weekly, fortnightly or monthly dates. Short months use their last day before returning to the original day. Members receive one creation alert for the series. Each date has independent edits, RSVPs, reminders and cancellation. Cancelling the linked date moves the poll link to the earliest remaining date. With no dates left the poll stays closed and can be used again.
- Circle owners and admins can pin posts as announcements. Discussions are searchable by topic, message, author and reply, ordered by most recent activity.
- Albums group contributions by name within a circle, ignoring case. Each upload creates one post of up to four photos. Delete the post to remove that contribution. Anyone with a copied download URL can open the image.
- Home includes a rolling in-app catch-up by audience for the past seven days of posts and briefings and the next seven days of events. Email preferences are unchanged.

Deploy Firestore rules and the announcePost, announceEvent and announceEventCancellation functions before publishing the client. Existing indexes and Storage rules support these features.

## Messages (v186)

A chat opens at its newest message and scrolls inside the page, with the compose box
always in view. "Load older messages" keeps the reader's place. Messages already seen
are kept until sign-out, so going back to a chat shows it at once. Below 900px the
people list and the open chat take turns, and a chat is only marked read once it is on
screen.

A message shows as "Sending…" straight away. It is written in one batch with the
conversation's preview and unread count. A refused message gives its text back.

App only: push the static app. No functions, rules or indexes change.

## Update prompts (v190)

Members are told about every release that raises `ASSET_VERSION`, and about any change
to `sw.js`. Enclave compares its own version with the one on the server when it opens,
when someone comes back to it or reconnects, and every ten minutes while it is on
screen. Refresh fetches the app's scripts again before reloading, because browsers may
reuse them for ten minutes. Later hides the prompt until the next release or reload.

App only: push the static app. No functions, rules or indexes change.

### Local checks

Install the functions dependencies with `npm ci --prefix functions`.
Use a disposable `demo-enclave` project. The test clears that emulator's Firestore
data. It needs Node 22, Firebase CLI, Java 21, `firebase` and
`@firebase/rules-unit-testing`. The browser pass also needs Playwright and Chrome.
From the repository root, start the emulators in one terminal and run the second
command in another.

```sh
firebase emulators:start --project demo-enclave --only firestore,storage --config firebase.test.json
node tests/circles.cjs --browser
node tests/alerts.cjs
node tests/polls.cjs
node tests/push.cjs
node tests/messages.cjs
node tests/feed.cjs
node tests/access.cjs
node tests/update.cjs
```

All eight can run at the same time. `push.cjs` and `update.cjs` need Playwright and
Chrome but no emulator, and use the real `sw.js`. `messages.cjs`, `feed.cjs` and
`access.cjs` need both. `access.cjs` covers opening Enclave on a dropped connection,
without an invite and without permission. `feed.cjs` covers loading more posts while
others arrive and go. `update.cjs` covers releases that go out while Enclave is open.

Omit `--browser` for the rules, digest and invitation checks alone. Browser checks
use local SDK files, a simulated signed-in account and real emulator rules. They
do not send invitations, and only `push.cjs` and `update.cjs` register the service
worker.
