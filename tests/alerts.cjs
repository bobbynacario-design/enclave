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
    console.log('Circle alert checks passed.');
  } finally { await deleteApp(getApp()); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
