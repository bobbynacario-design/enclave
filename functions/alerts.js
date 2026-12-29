"use strict";

// Tells a circle when something is added to it, reminds people about events
// they're going to, and asks those who haven't answered. Each alert is a doc in
// `notifications`, which sendNotificationPush (index.js) turns into a push
// for members who switched those on.

const {FieldValue} = require("firebase-admin/firestore");
const {seesCircle} = require("./digest");

const ALREADY_EXISTS = 6;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// The original circles can predate their circle record.
const LEGACY_NAMES = {
  "hustle-hub": "Hustle Hub",
  "work-network": "Work Network",
  "family": "Family",
};

const circleName = async (db, circle) => {
  if (circle === "all") return "All members";
  const snap = await db.collection("circles").doc(circle).get();
  return String((snap.exists && snap.data().name) ||
    LEGACY_NAMES[circle] || "a circle");
};

const toMillis = (value) =>
  value && typeof value.toMillis === "function" ? value.toMillis() : NaN;

const manilaTime = (ms) => new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Manila",
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
}).format(new Date(ms)) + " (Manila)";

// Who can see this circle, which of them are `listening` (haven't muted
// it), and the name of whoever acted. A member removed from Enclave keeps a
// user doc but loses their allowlist entry, so both are checked.
const loadAudience = async (db, circle, actorId) => {
  const [usersSnap, allowSnap] = await Promise.all([
    db.collection("users").get(),
    db.collection("allowlist").get(),
  ]);
  const invited = new Set(allowSnap.docs.map((d) => d.id.toLowerCase()));
  let actorName = "";
  const uids = [];
  const listening = [];
  usersSnap.forEach((doc) => {
    const user = doc.data() || {};
    if (doc.id === actorId) {
      actorName = String(user.name || "");
    } else if (invited.has(String(user.email || "").toLowerCase()) &&
        seesCircle(user, circle)) {
      uids.push(doc.id);
      const muted = Array.isArray(user.mutedCircles) ? user.mutedCircles : [];
      if (!muted.includes(circle)) listening.push(doc.id);
    }
  });
  return {
    uids: uids,
    listening: listening,
    actorName: actorName || "A member",
  };
};

// Writes one alert per person. Ids are fixed by `key`, so when a trigger is
// delivered twice the second pass finds them there and nobody hears twice.
const send = async (db, key, uids, alert) => {
  if (!uids.length) return 0;
  // A duplicate must never roll back a different recipient's first delivery.
  const writer = db.bulkWriter();
  const pending = uids.map((uid) => {
    const ref = db.collection("notifications").doc(key + "_" + uid);
    return writer.create(ref, Object.assign({
      recipientId: uid,
      read: false,
      createdAt: FieldValue.serverTimestamp(),
    }, alert)).then(() => 1, (err) => {
      if (err.code !== ALREADY_EXISTS) throw err;
      return 0;
    });
  });
  const [results] = await Promise.all([Promise.all(pending), writer.close()]);
  return results.reduce((sum, n) => sum + n, 0);
};

// Only future events need a cancellation notice. Never link to a deleted
// item or notify former members. Cleanup runs after delivery for retries.
const cancelEvent = async (db, eventId, event, deletionId) => {
  const ref = db.collection("events").doc(eventId);
  if ((await ref.get()).exists) return 0;
  const answers = await ref.collection("rsvps").get();
  let count = 0;
  if (event.circle && toMillis(event.date) > Date.now()) {
    const audience = await loadAudience(db, event.circle, "");
    const involved = new Set([event.createdBy]);
    answers.forEach((d) => {
      if (d.data().going !== false) involved.add(d.id);
    });
    count = await send(db, "cancel_" + deletionId.replace(/\W/g, "-"),
        audience.uids.filter((uid) => involved.has(uid)), {
          type: "event-cancelled",
          message: "Cancelled: " + String(event.title || "Event") +
            " (" + manilaTime(toMillis(event.date)) + ").",
          link: {page: "events", params: {circle: event.circle}},
          actorId: "system",
          actorName: "Enclave",
        });
  }
  // Keep the poll linked to the next remaining date of a series. If the
  // last date was cancelled, the organiser can plan again from the poll.
  if (typeof event.sourcePollId === "string" && event.sourcePollId &&
      !event.sourcePollId.includes("/")) {
    const post = db.collection("posts").doc(event.sourcePollId);
    const remaining = event.series ? await db.collection("events")
        .where("series.first", "==", event.series.first).get() : null;
    const candidates = remaining ? remaining.docs.filter((d) =>
      d.data().circle === event.circle &&
      d.data().createdBy === event.createdBy)
        .sort((a, b) => toMillis(a.data().date) - toMillis(b.data().date)) : [];
    await db.runTransaction(async (tx) => {
      const poll = await tx.get(post);
      if (!poll.exists || poll.data().circle !== event.circle ||
          poll.data().pollEventId !== eventId) return;
      for (const candidate of candidates) {
        if (!(await tx.get(candidate.ref)).exists) continue;
        tx.update(candidate.ref, {sourcePollId: post.id});
        tx.update(post, {pollEventId: candidate.id});
        return;
      }
      tx.update(post, {pollEventId: FieldValue.delete(),
        pollChoice: FieldValue.delete()});
    });
  }
  await Promise.all(answers.docs.map((d) =>
    d.ref.delete({lastUpdateTime: d.updateTime})));
  return count;
};

// Details stay inside Enclave unless this member explicitly opted in.
const pushPreview = (user, notif) => user.detailedPushPreviews === true ?
  String(notif.message || "New activity in Enclave") :
  "Open Enclave to see your update.";

/**
 * Alerts a circle to a new post. The post's text stays in the app.
 *
 * @param {Object} db Firestore instance.
 * @param {string} postId Post doc id.
 * @param {Object} post Post data.
 * @return {Promise<number>} How many people were alerted.
 */
const announcePost = async (db, postId, post) => {
  if (!post.circle || !post.authorId) return 0;
  const [name, audience] = await Promise.all([
    circleName(db, post.circle),
    loadAudience(db, post.circle, post.authorId),
  ]);
  let action = post.poll ? " started a poll in " : " posted in ";
  if (post.kind === "album") action = " shared photos in ";
  if (post.kind === "discussion") action = " started a discussion in ";
  return send(db, "post_" + postId, audience.listening, {
    type: "circle-post",
    message: audience.actorName + action + name + ".",
    link: {page: "feed", params: {circle: post.circle, postId: postId}},
    actorId: post.authorId,
    actorName: audience.actorName,
  });
};

/**
 * Alerts a circle to a new event. Events added after the fact stay quiet.
 *
 * @param {Object} db Firestore instance.
 * @param {string} eventId Event doc id.
 * @param {Object} event Event data.
 * @return {Promise<number>} How many people were alerted.
 */
const announceEvent = async (db, eventId, event) => {
  const starts = toMillis(event.date);
  if (!event.circle || !(starts > Date.now())) return 0;
  if (event.series && event.series.index > 1) return 0;
  const series = event.series ? " · " + event.series.total + " dates" : "";
  const [name, audience] = await Promise.all([
    circleName(db, event.circle),
    loadAudience(db, event.circle, event.createdBy),
  ]);
  return send(db, "event_" + eventId, audience.listening, {
    type: "circle-event",
    message: audience.actorName + " added \"" +
      String(event.title || "an event") + "\" to " + name + ": " +
      manilaTime(starts) + series + ".",
    link: {page: "events", params: {circle: event.circle, eventId: eventId}},
    actorId: event.createdBy || "system",
    actorName: audience.actorName,
  });
};

/**
 * Alerts the people going, and whoever added the event, when its time or
 * place changes, even if they've muted the circle. A new time also goes to
 * people who couldn't make the old one, unless they've muted it. RSVPs and
 * wording edits stay quiet.
 *
 * @param {Object} db Firestore instance.
 * @param {string} eventId Event doc id.
 * @param {Object} before Event data before the edit.
 * @param {Object} after Event data after the edit.
 * @param {string} changeId Id of this change, the same if redelivered.
 * @return {Promise<number>} How many people were alerted.
 */
const announceEventChange = async (db, eventId, before, after, changeId) => {
  const starts = toMillis(after.date);
  const moved = toMillis(before.date) !== starts;
  const relocated = before.location !== after.location;
  if (!after.circle || (!moved && !relocated) || !(starts > Date.now())) {
    return 0;
  }

  const [rsvps, audience] = await Promise.all([
    db.collection("events").doc(eventId).collection("rsvps").get(),
    loadAudience(db, after.circle, after.updatedBy),
  ]);
  const answered = (going) => rsvps.docs
      .filter((d) => (d.data().going !== false) === going)
      .map((d) => d.id);
  const involved = new Set(answered(true));
  involved.add(after.createdBy);
  if (moved) {
    answered(false).filter((uid) => audience.listening.includes(uid))
        .forEach((uid) => involved.add(uid));
  }

  return send(db, "change_" + String(changeId).replace(/\W/g, "-"),
      audience.uids.filter((uid) => involved.has(uid)), {
        type: "event-change",
        message: audience.actorName + " changed \"" +
          String(after.title || "an event") + "\": now " +
          manilaTime(starts) + " at " + String(after.location || "TBD") + ".",
        link: {page: "events",
          params: {circle: after.circle, eventId: eventId}},
        actorId: after.updatedBy || "system",
        actorName: audience.actorName,
      });
};

// A day before, and again within the last hour.
const REMINDERS = [
  {key: "day", before: DAY, text: (title, when, place) =>
    "Reminder: \"" + title + "\" is " + when + " at " + place + "."},
  {key: "soon", before: HOUR, text: (title, when, place) =>
    "Starting soon: \"" + title + "\", " + when + " at " + place + "."},
];

const ASK = (title, when, place) =>
  "Can you make it? \"" + title + "\" is " + when + " at " + place + ".";

/**
 * Reminds the people going, and whoever added the event, that it's coming
 * up. Runs every few minutes. Anyone who answered, or added the event,
 * after a reminder was due already knows, so they don't get that one.
 *
 * The day before, it also asks everyone who hasn't answered, unless they
 * only heard about the event in the last day or have muted the circle.
 *
 * @param {Object} db Firestore instance.
 * @return {Promise<number>} How many reminders are due right now.
 */
const sendEventReminders = async (db) => {
  const now = Date.now();
  const events = await db.collection("events")
      .where("date", ">", new Date(now))
      .where("date", "<=", new Date(now + DAY))
      .get();

  let reminded = 0;
  for (const doc of events.docs) {
    const event = doc.data();
    const starts = toMillis(event.date);
    for (const reminder of REMINDERS) {
      // An hour's grace lets a missed run catch up. Past that, the event
      // was added or moved at short notice and the reminder is stale.
      const due = starts - reminder.before;
      if (!event.circle || due > now || due <= now - HOUR) continue;

      const rsvps = await doc.ref.collection("rsvps").get();
      const answered = new Set(rsvps.docs.map((d) => d.id));
      const going = new Set(rsvps.docs
          .filter((d) => d.data().going !== false &&
            !(toMillis(d.data().timestamp) > due))
          .map((d) => d.id));
      if (!answered.has(event.createdBy) &&
          !(toMillis(event.createdAt) > due)) {
        going.add(event.createdBy);
      }

      const audience = await loadAudience(db, event.circle, "");
      const details = [String(event.title || "an event"),
        manilaTime(starts), String(event.location || "TBD")];
      const alert = (text) => ({
        type: "event-reminder",
        message: text(...details),
        link: {page: "events",
          params: {circle: event.circle, eventId: doc.id}},
        actorId: "system",
        actorName: "Event reminder",
      });

      // The start time is in the key, so a moved event reminds again.
      reminded += await send(db,
          "remind-" + reminder.key + "_" + doc.id + "_" + starts,
          audience.uids.filter((uid) => going.has(uid)),
          alert(reminder.text));

      // Asked once for each day the event is set for, so moving it by an
      // hour doesn't ask again. Manila is UTC+8 all year.
      if (reminder.key === "day" &&
          !(toMillis(event.createdAt) > due - DAY)) {
        const day = new Date(starts + 8 * HOUR).toISOString().slice(0, 10);
        reminded += await send(db, "ask_" + doc.id + "_" + day,
            audience.listening.filter((uid) =>
              !answered.has(uid) && uid !== event.createdBy),
            alert(ASK));
      }
    }
  }
  return reminded;
};

module.exports = {
  cancelEvent,
  pushPreview,
  announcePost,
  announceEvent,
  announceEventChange,
  sendEventReminders,
};
