// Event permissions and circle alerts. Run against the local Firestore
// emulator only (see README). Uses its own project id, so it can run at the
// same time as circles.cjs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { initializeTestEnvironment, assertFails } = require('@firebase/rules-unit-testing');
const firebase = require('firebase/compat/app');
require('firebase/compat/firestore');

const root = path.resolve(__dirname, '..');
const projectId = 'demo-enclave-alerts';
const host = '127.0.0.1';
const port = 18391;
process.env.FIRESTORE_EMULATOR_HOST = host + ':' + port;
process.env.GCLOUD_PROJECT = projectId;
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId, storageBucket: projectId + '.appspot.com' });

const DAY = 86400000;
const now = () => firebase.firestore.FieldValue.serverTimestamp();
const inDays = n => new Date(Date.now() + n * DAY);
const email = uid => uid + '@example.test';
const people = {
  ana:  { name: 'Ana', circles: ['family'] },
  ben:  { name: 'Ben', circles: ['family', 'trip'] },
  cleo: { name: 'Cleo', circles: ['trip'] },
  dev:  { name: 'Dev', circles: [], isAdmin: true },
  gone: { name: 'Gone', circles: [] }           // removed from Enclave
};

async function run() {
  const env = await initializeTestEnvironment({
    projectId, firestore: { host, port, rules: fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8') }
  });
  const as = uid => env.authenticatedContext(uid, { email: email(uid), email_verified: true }).firestore();
  try {
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      const writes = Object.entries(people).map(([uid, p]) =>
        db.doc('users/' + uid).set({ uid, email: email(uid), ...p }));
      Object.keys(people).filter(uid => uid !== 'gone').forEach(uid =>
        writes.push(db.doc('allowlist/' + email(uid)).set({ email: email(uid) })));
      writes.push(db.doc('circles/trip').set({ name: 'Travel Crew', ownerId: 'cleo' }));
      await Promise.all(writes);
    });
    await checkRules(as);
    await checkAlerts();
  } finally { await env.cleanup(); }
}

async function checkRules(as) {
  const event = (uid, circle, more) => ({ title: 'Dinner', date: inDays(3), location: 'Home', circle,
    description: '', createdBy: uid, createdAt: now(), rsvpCount: 0, ...more });
  const edit = (uid, more) => ({ updatedAt: now(), updatedBy: uid, ...more });
  const ana = as('ana'), ben = as('ben'), cleo = as('cleo');

  await ana.doc('events/dinner').set(event('ana', 'family'));
  await ben.doc('events/kyoto').set(event('ben', 'trip'));
  await assertFails(ana.doc('events/x').set(event('ana', 'all')));
  await assertFails(ana.doc('events/x').set(event('ana', 'trip')));
  await assertFails(ana.doc('events/x').set(event('ben', 'family')));
  await assertFails(ana.doc('events/x').set(event('ana', 'family', { rsvpCount: 9 })));

  await ana.doc('events/dinner').update(edit('ana', { title: 'Big dinner', date: inDays(4), location: 'Ayala' }));
  await cleo.doc('events/kyoto').update(edit('cleo', { location: 'Osaka' }));  // looks after the circle
  await as('dev').doc('events/dinner').update(edit('dev', { description: 'Bring a dish' }));
  await assertFails(ben.doc('events/dinner').update(edit('ben', { title: 'Mine now' })));
  await assertFails(cleo.doc('events/dinner').update(edit('cleo', { title: 'Outsider' })));
  await assertFails(ana.doc('events/dinner').update({ title: 'Unsigned' }));
  await assertFails(ana.doc('events/dinner').update(edit('ben', { title: 'Blame Ben' })));
  await assertFails(ana.doc('events/dinner').update(edit('ana', { title: '' })));
  await assertFails(ana.doc('events/dinner').update(edit('ana', { title: 'x'.repeat(81) })));
  await assertFails(ana.doc('events/dinner').update(edit('ana', { date: 'tomorrow' })));
  await assertFails(ana.doc('events/dinner').update(edit('ana', { rsvpCount: 9 })));
  await assertFails(ana.doc('events/dinner').update(edit('ana', { createdBy: 'ben' })));
  await assertFails(ben.doc('events/kyoto').update(edit('ben', { circle: 'family' })));
  await ben.doc('events/dinner').update({ rsvpCount: 1 });
  await ben.doc('events/dinner/rsvps/ben').set({ uid: 'ben', going: false });
  await assertFails(ben.doc('events/dinner/rsvps/ana').set({ uid: 'ana', going: false }));
  await assertFails(cleo.doc('events/dinner/rsvps/cleo').set({ uid: 'cleo', going: false }));
  // Muting a circle is your own setting.
  await ana.doc('users/ana').update({ mutedCircles: ['trip'] });
  await assertFails(ben.doc('users/ana').update({ mutedCircles: ['family'] }));
  await ana.doc('users/ana').update({ mutedCircles: [] });
  console.log('Event permission checks passed.');
}

async function checkAlerts() {
  // The deployed triggers themselves, called with emulator snapshots.
  const triggers = require('../functions/index.js');
  const fromFunctions = require('node:module').createRequire(path.join(root, 'functions', 'index.js'));
  const { getFirestore } = fromFunctions('firebase-admin/firestore');
  const { getApp, deleteApp } = fromFunctions('firebase-admin/app');
  const db = getFirestore();
  const alerts = async () => (await db.collection('notifications').get()).docs.map(d => d.data());
  const heard = list => list.map(n => n.recipientId).sort();
  const reset = () => db.recursiveDelete(db.collection('notifications'));
  const add = async (trigger, param, key, data) => {
    await db.doc(key).set(data);
    const event = { id: 'e1', params: { [param]: key.split('/')[1] }, data: await db.doc(key).get() };
    await trigger.run(event);
    await trigger.run(event); // redelivery must not alert anyone twice
    return alerts();
  };
  const change = async (id, key, data) => {
    const before = await db.doc(key).get();
    await db.doc(key).update(data);
    const event = { id, params: { eventId: key.split('/')[1] }, data: { before, after: await db.doc(key).get() } };
    await triggers.announceEventChange.run(event);
    await triggers.announceEventChange.run(event);
    return alerts();
  };
  const party = { title: 'Family dinner', circle: 'family', date: inDays(3), location: 'Home', createdBy: 'ana', rsvpCount: 0 };

  const checkReminders = async () => {
    const MINUTE = 60000;
    const inMinutes = n => new Date(Date.now() + n * MINUTE);
    const remind = async () => {
      await triggers.eventReminders.run({});
      await triggers.eventReminders.run({}); // the next run must not repeat them
      const list = await alerts();
      await reset();
      return list;
    };
    const plan = async (minutes, answers, more) => {
      await db.recursiveDelete(db.collection('events'));
      await db.doc('events/trip').set({ title: 'Beach day', circle: 'trip', date: inMinutes(minutes), location: 'Subic',
        createdBy: 'cleo', createdAt: inDays(-9), rsvpCount: 0, ...more });
      await Promise.all(Object.entries(answers).map(([uid, a]) =>
        db.doc('events/trip/rsvps/' + uid).set({ uid, timestamp: inDays(-5), ...a })));
      return remind();
    };
    const DAY_MIN = 24 * 60;

    // A day ahead: people going (Ben's RSVP predates "can't go") and Cleo, who added it.
    let list = await plan(DAY_MIN - 5, { ben: {} });
    assert.deepEqual(heard(list), ['ben', 'cleo']);
    assert.match(list[0].message, /^Reminder: "Beach day" is .+ \(Manila\) at Subic\.$/);
    assert.equal(list[0].type, 'event-reminder');
    assert.deepEqual(list[0].link, { page: 'events', params: { circle: 'trip', eventId: 'trip' } });
    // The last hour.
    list = await plan(50, { ben: { going: true } });
    assert.deepEqual(heard(list), ['ben', 'cleo']);
    assert.match(list[0].message, /^Starting soon: "Beach day", .+ \(Manila\) at Subic\.$/);

    // Quiet at any other time, or once it has started.
    for (const minutes of [DAY_MIN + 5, DAY_MIN - 61, 12 * 60, 61, -1]) {
      assert.deepEqual(await plan(minutes, { ben: {} }), [], minutes + ' minutes ahead');
    }
    // Not people who can't go, haven't answered, or can no longer see the circle.
    assert.deepEqual(await plan(50, { ben: { going: false }, cleo: { going: false }, ana: {} }), []);
    // Not someone who only just answered, or added it.
    assert.deepEqual(heard(await plan(50, { ben: { timestamp: new Date() } })), ['cleo']);
    assert.deepEqual(heard(await plan(50, { ben: {} }, { createdAt: new Date() })), ['ben']);
    // The day before, Ben is asked if he hasn't answered. Cleo added it, so she's just reminded.
    list = await plan(DAY_MIN - 5, {});
    assert.deepEqual(heard(list), ['ben', 'cleo']);
    const to = uid => list.find(n => n.recipientId === uid);
    assert.match(to('ben').message, /^Can you make it\? "Beach day" is .+ \(Manila\) at Subic\.$/);
    assert.match(to('cleo').message, /^Reminder: /);
    assert.deepEqual(to('ben').link, { page: 'events', params: { circle: 'trip', eventId: 'trip' } });
    // Not if he said no, in the last hour, or if he heard about it within the last day.
    assert.deepEqual(heard(await plan(DAY_MIN - 5, { ben: { going: false } })), ['cleo']);
    assert.deepEqual(heard(await plan(50, {})), ['cleo']);
    assert.deepEqual(heard(await plan(DAY_MIN - 5, {}, { createdAt: inMinutes(-10 * 60) })), ['cleo']);
    assert.deepEqual(heard(await plan(DAY_MIN - 5, {}, { createdAt: inMinutes(-25 * 60) })), ['ben', 'cleo']);
    // All members: everyone but people removed from Enclave.
    assert.deepEqual(heard(await plan(DAY_MIN - 5, { ana: { going: false } }, { circle: 'all', createdBy: 'dev' })),
      ['ben', 'cleo', 'dev']);
    // Moving it to another time that day doesn't ask twice.
    const manilaDay = n => new Date(inMinutes(n).getTime() + 8 * 60 * MINUTE).toISOString().slice(0, 10);
    const [first, second] = [[5, 20], [25, 40]].map(pair => pair.map(n => DAY_MIN - n))
      .find(([a, b]) => manilaDay(a) === manilaDay(b));
    await plan(first, {});
    await triggers.eventReminders.run({});
    await db.doc('events/trip').update({ date: inMinutes(second) });
    await triggers.eventReminders.run({});
    list = await alerts();
    assert.equal(list.filter(n => n.recipientId === 'ben').length, 1);
    assert.equal(list.filter(n => n.recipientId === 'cleo').length, 2);
    await reset();
    // Ben mutes Travel Crew: nobody asks him, but he's still reminded of what he's going to.
    await db.doc('users/ben').update({ mutedCircles: ['trip'] });
    assert.deepEqual(heard(await plan(DAY_MIN - 5, {})), ['cleo']);
    assert.deepEqual(heard(await plan(DAY_MIN - 5, { ben: {} })), ['ben', 'cleo']);
    assert.deepEqual(heard(await plan(50, { ben: {} })), ['ben', 'cleo']);
    await db.doc('users/ben').update({ mutedCircles: [] });
    // Moving an event reminds people again, about the new time.
    await plan(50, { ben: {} });
    await triggers.eventReminders.run({});
    await db.doc('events/trip').update({ date: inMinutes(55) });
    await triggers.eventReminders.run({});
    assert.equal((await alerts()).filter(n => n.recipientId === 'ben').length, 2);
    console.log('Event reminder checks passed.');
  };

  try {
    let list = await add(triggers.announceEvent, 'eventId', 'events/party', party);
    assert.deepEqual(heard(list), ['ben', 'dev']);
    assert.match(list[0].message, /^Ana added "Family dinner" to Family: .+ \(Manila\)\.$/);
    assert.deepEqual(list[0].link, { page: 'events', params: { circle: 'family', eventId: 'party' } });
    assert.equal(list[0].read, false);

    await reset();
    assert.deepEqual(await add(triggers.announceEvent, 'eventId', 'events/old', { ...party, date: inDays(-1) }), []);
    list = await add(triggers.announcePost, 'postId', 'posts/p1', { circle: 'trip', authorId: 'cleo', body: 'Secret plan' });
    assert.deepEqual(heard(list), ['ben']);       // private: not even admins
    assert.equal(list[0].message, 'Cleo posted in Travel Crew.');
    assert.deepEqual(list[0].link, { page: 'feed', params: { circle: 'trip', postId: 'p1' } });

    await reset();
    list = await add(triggers.announcePost, 'postId', 'posts/p3', { circle: 'trip', authorId: 'cleo', body: 'When?',
      poll: { options: ['May', 'June'], multiple: false } });
    assert.equal(list[0].message, 'Cleo started a poll in Travel Crew.');

    await reset();
    list = await add(triggers.announcePost, 'postId', 'posts/p2', { circle: 'all', authorId: 'dev', body: 'Hi' });
    assert.deepEqual(heard(list), ['ana', 'ben', 'cleo']); // not Gone

    await reset();
    // Ben and Cleo are going; Cleo can no longer see the circle.
    await Promise.all(['ben', 'cleo'].map(uid => db.doc('events/party/rsvps/' + uid).set({ uid })));
    assert.deepEqual(await change('c1', 'events/party', { rsvpCount: 2 }), []);
    assert.deepEqual(await change('c2', 'events/party', { title: 'Reunion', updatedBy: 'ana' }), []);
    list = await change('c3', 'events/party', { location: 'Ayala', updatedBy: 'ana' });
    assert.deepEqual(heard(list), ['ben']);
    assert.match(list[0].message, /^Ana changed "Reunion": now .+ at Ayala\.$/);
    await reset();
    list = await change('c4', 'events/party', { date: inDays(5), updatedBy: 'dev' });
    assert.deepEqual(heard(list), ['ana', 'ben']); // whoever added it hears too
    await reset();
    assert.deepEqual(await change('c5', 'events/party', { date: inDays(-2), updatedBy: 'ana' }), []);

    // Ben can't go: a new place is no news to him, a new time might be.
    await db.doc('events/party/rsvps/ben').set({ uid: 'ben', going: false });
    await db.doc('events/party').update({ date: inDays(3) });
    list = await change('c6', 'events/party', { location: 'Makati', updatedBy: 'dev' });
    assert.deepEqual(heard(list), ['ana']);
    await reset();
    list = await change('c7', 'events/party', { date: inDays(6), updatedBy: 'dev' });
    assert.deepEqual(heard(list), ['ana', 'ben']);
    await reset();

    // Ben mutes Family: nothing new from there, unless he's going to it.
    await db.doc('users/ben').update({ mutedCircles: ['family'] });
    assert.deepEqual(heard(await add(triggers.announcePost, 'postId', 'posts/m1',
      { circle: 'family', authorId: 'ana', body: 'Hi' })), ['dev']);
    await reset();
    assert.deepEqual(heard(await add(triggers.announcePost, 'postId', 'posts/m2',
      { circle: 'family', authorId: 'ana', body: 'When?', poll: { options: ['May', 'June'], multiple: false } })), ['dev']);
    await reset();
    assert.deepEqual(heard(await add(triggers.announceEvent, 'eventId', 'events/muted', party)), ['dev']);
    await reset();
    assert.deepEqual(heard(await change('c8', 'events/party', { date: inDays(7), updatedBy: 'dev' })), ['ana']);
    await reset();
    await db.doc('events/party/rsvps/ben').set({ uid: 'ben', going: true });
    assert.deepEqual(heard(await change('c9', 'events/party', { date: inDays(8), updatedBy: 'dev' })), ['ana', 'ben']);
    await reset();
    assert.deepEqual(heard(await add(triggers.announcePost, 'postId', 'posts/m3',
      { circle: 'trip', authorId: 'cleo', body: 'Hi' })), ['ben']);   // his other circle still gets through
    await reset();
    await db.doc('users/ben').update({ mutedCircles: [] });
    await checkReminders();
    const {sendEventReminders, pushPreview} = require('../functions/alerts');
    const notice = {message:'Private event in Manila'};
    assert.ok(!pushPreview({}, notice).includes('Manila'));
    assert.equal(pushPreview({detailedPushPreviews:true}, notice),notice.message);
    await reset();
    await db.recursiveDelete(db.collection('events'));
    const ev = db.doc('events/changed');
    await ev.set({...party,date:new Date(Date.now()+23.6*3600000),createdAt:inDays(-5)});
    await db.doc('users/ben').update({mutedCircles:['family']});
    assert.equal(await sendEventReminders(db),2);
    await db.doc('users/ben').update({mutedCircles:[]});
    assert.equal(await sendEventReminders(db),1);
    assert.equal(await sendEventReminders(db),0);
    assert.deepEqual(heard(await alerts()),['ana','ben','dev']);
    await reset();
    await db.doc('users/ben').update({mutedCircles:['family']});
    await ev.collection('rsvps').doc('ben').set({going:true});
    await ev.collection('rsvps').doc('dev').set({going:false});
    await ev.collection('rsvps').doc('cleo').set({going:true});
    const deletion = {id:'cancel-1',params:{eventId:'changed'},data:await ev.get()};
    await ev.delete();
    await triggers.announceEventCancellation.run(deletion);
    await triggers.announceEventCancellation.run(deletion);
    assert.deepEqual(heard(await alerts()),['ana','ben']);
    assert.ok((await alerts()).every(a=>a.type==='event-cancelled' && !a.link.params.eventId));
    assert.equal((await ev.collection('rsvps').get()).size,0);
    await reset();
    const first = db.doc('events/week1');
    const next = db.doc('events/week2');
    const poll = db.doc('posts/converted');
    const series = {repeat:'weekly',total:2,index:1,first:first.id};
    await poll.set({circle:'family',pollEventId:first.id,pollClosed:true,pollChoice:0});
    await first.set({...party,series,sourcePollId:poll.id});
    await next.set({...party,series:{...series,index:2},date:inDays(10)});
    const {announceEvent,cancelEvent} = require('../functions/alerts');
    const firstData = (await first.get()).data();
    assert.equal(await announceEvent(db,first.id,firstData),1);
    assert.equal(await announceEvent(db,next.id,(await next.get()).data()),0);
    await first.delete();
    await cancelEvent(db,first.id,firstData,'deleted-first');
    assert.equal((await poll.get()).data().pollEventId,next.id);
    const last = (await next.get()).data();
    await next.delete();
    await cancelEvent(db,next.id,last,'deleted-last');
    assert.equal((await poll.get()).data().pollEventId,undefined);
    console.log('Circle alerts, series and cancelled poll links passed.');
  } finally { await deleteApp(getApp()); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
