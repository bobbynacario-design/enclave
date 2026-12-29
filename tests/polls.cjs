// Who can post, answer and close a poll. Run against the local Firestore
// emulator only (see README). Uses its own project id, so it can run at the
// same time as the other tests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { initializeTestEnvironment, assertFails } = require('@firebase/rules-unit-testing');
const firebase = require('firebase/compat/app');
require('firebase/compat/firestore');

const root = path.resolve(__dirname, '..');
const remove = firebase.firestore.FieldValue.delete();
const people = {
  ana:  { circles: ['family'] },
  ben:  { circles: ['family', 'trip'] },
  cleo: { circles: ['trip'] },                  // looks after trip
  dev:  { circles: [], isAdmin: true },
  eve:  { circles: ['trip'], isAdmin: true }
};

async function run() {
  const {occurrences,results} = await import('../src/util/planning.js');
  const start = new Date(2028,0,31,19);
  assert.deepEqual(occurrences(start,'monthly',4).map(d=>d.getDate()),[31,29,31,30]);
  assert.equal(occurrences(start,'fortnightly',2)[1].getDate(),14);
  for (const n of [1,13,2.5]) assert.throws(()=>occurrences(start,'weekly',n));
  const tally = {poll:{options:['Friday','Saturday']},pollVotes:{}};
  assert.deepEqual(results(tally),[]);
  tally.pollVotes={a:{choices:[1,1]},b:{choices:[0,1]}};
  assert.deepEqual(results(tally),[{label:'Saturday',index:1,count:2}]);
  const env = await initializeTestEnvironment({
    projectId: 'demo-enclave-polls',
    firestore: { host: '127.0.0.1', port: 18391, rules: fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8') }
  });
  const as = uid => env.authenticatedContext(uid, { email: uid + '@example.test', email_verified: true }).firestore();
  try {
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      await Promise.all(Object.entries(people).map(([uid, p]) => db.doc('users/' + uid).set({ uid, ...p })));
      await db.doc('circles/trip').set({ name: 'Travel Crew', ownerId: 'cleo' });
    });
    const [ana, ben, cleo, dev, eve] = Object.keys(people).map(as);
    const post = (uid, circle, poll, more) => ({ authorId: uid, circle, body: 'When?', reacts: [], comments: [],
      ...(poll && { poll }), ...more });
    const poll = (options, multiple = false) => ({ options, multiple });
    const vote = (uid, ...choices) => ({ ['pollVotes.' + uid]: { choices, name: uid } });

    // Posting one
    const six = ['1', '2', '3', '4', '5', '6'];
    await ana.doc('posts/plain').set(post('ana', 'family'));
    await ana.doc('posts/one').set(post('ana', 'family', poll(['Fri', 'Sat', 'Sun'])));
    await ben.doc('posts/many').set(post('ben', 'trip', poll(six, true)));
    await ana.doc('posts/everyone').set(post('ana', 'all', poll(['Yes', 'No'])));
    await dev.doc('posts/admin').set(post('dev', 'family', poll(['Yes', 'No'])));
    const refused = [
      poll(['Only one']), poll([...six, '7']), poll(['Fri', '']), poll(['Fri', 'x'.repeat(81)]), poll(['Fri', 7]),
      poll([...six.slice(0, 5), '']), poll('Fri'), { options: ['Fri', 'Sat'] },
      { ...poll(['Fri', 'Sat']), extra: true }, poll(['Fri', 'Sat'], 'yes')
    ].map(bad => post('ana', 'family', bad)).concat([
      post('ana', 'trip', poll(['Fri', 'Sat'])),
      post('ana', 'family', poll(['Fri', 'Sat']), { pollVotes: { ben: { choices: [0], name: 'Ben' } } }),
      post('ana', 'family', poll(['Fri', 'Sat']), { pollClosed: true })
    ]);
    for (const bad of refused) await assertFails(ana.doc('posts/x').set(bad));
    await assertFails(dev.doc('posts/x').set(post('dev', 'family', poll(['Only one']))));

    // Voting: cast, change, take back
    await ben.doc('posts/one').update(vote('ben', 1));
    await ana.doc('posts/one').update(vote('ana', 0));
    await ben.doc('posts/one').update(vote('ben', 2));
    await dev.doc('posts/one').update(vote('dev', 2));
    await cleo.doc('posts/everyone').update(vote('cleo', 0));
    await cleo.doc('posts/many').update(vote('cleo', 0, 3, 5));
    assert.deepEqual(Object.keys((await ana.doc('posts/one').get()).data().pollVotes).sort(), ['ana', 'ben', 'dev']);
    await ben.doc('posts/one').update({ 'pollVotes.ben': remove });
    await ben.doc('posts/one').update(vote('ben', 1));

    // Not outsiders, not for someone else, not nonsense
    await assertFails(cleo.doc('posts/one').update(vote('cleo', 0)));
    await assertFails(dev.doc('posts/many').update(vote('dev', 0)));
    await assertFails(ben.doc('posts/one').update(vote('zoe', 0)));
    await assertFails(ben.doc('posts/one').update({ ...vote('ben', 0), ...vote('ana', 1) }));
    await assertFails(ben.doc('posts/one').update(vote('ben', 0, 1)));
    await assertFails(ben.doc('posts/one').update(vote('ben', 3)));
    await assertFails(ben.doc('posts/one').update(vote('ben', '0')));
    await assertFails(ben.doc('posts/one').update(vote('ben')));
    await assertFails(cleo.doc('posts/many').update(vote('cleo', 0, 1, 2, 3, 4, 5, 5)));
    await assertFails(ben.doc('posts/one').update({ 'pollVotes.ben': { choices: [0], name: 'x'.repeat(101) } }));
    await assertFails(ben.doc('posts/one').update({ 'pollVotes.ben': { choices: [0], name: 'Ben', more: 1 } }));
    await assertFails(ben.doc('posts/one').update({ ...vote('ben', 0), body: 'Edited' }));
    await assertFails(ben.doc('posts/plain').update(vote('ben', 0)));

    // Whoever asked, and admins, can't rig it either
    for (const db of [ana, dev]) {
      await assertFails(db.doc('posts/one').update({ 'pollVotes.ben': remove }));
      await assertFails(db.doc('posts/one').update(vote('ben', 0)));
      await assertFails(db.doc('posts/one').update({ pollVotes: {} }));
      await assertFails(db.doc('posts/one').update({ pollVotes: remove }));
      await assertFails(db.doc('posts/one').update({ poll: poll(['Mon', 'Sat', 'Sun']) }));
      await assertFails(db.doc('posts/one').update({ poll: remove }));
    }
    await assertFails(ana.doc('posts/plain').update({ poll: poll(['Fri', 'Sat']) }));

    const topic = post('ben','trip',null,{kind:'discussion',topic:'Weekend'});
    await ben.doc('posts/topic').set(topic);
    await assertFails(ben.doc('posts/topic').update({isPinned:true}));
    await cleo.doc('posts/topic').update({isPinned:true});
    await assertFails(ben.doc('posts/invalid').set({...topic,circle:'all'}));
    await assertFails(ben.doc('posts/invalid').set({...topic,topic:''}));
    const album = post('ben','trip',null,{kind:'album',albumName:'Weekend',images:[]});
    await assertFails(ben.doc('posts/invalid').set(album));
    album.images = [0,1,2,3].map(i=>({url:'https://example.test/image',path:'post-images/ben/trip/'+i+'.jpg'}));
    await ben.doc('posts/photos').set(album);
    await assertFails(ben.doc('posts/invalid').set({...album,circle:'family'}));
    await assertFails(ben.doc('posts/photos').update({images:[]}));

    // Closing and reopening
    await assertFails(ben.doc('posts/one').update({ pollClosed: true }));
    await assertFails(ana.doc('posts/one').update({ pollClosed: 'yes' }));
    await assertFails(ana.doc('posts/plain').update({ pollClosed: true }));
    await ana.doc('posts/one').update({ pollClosed: true });
    await assertFails(ben.doc('posts/one').update(vote('ben', 0)));
    await assertFails(ben.doc('posts/one').update({ 'pollVotes.ben': remove }));
    await assertFails(ben.doc('posts/one').update({ ...vote('ben', 0), pollClosed: false }));
    await dev.doc('posts/one').update({ pollClosed: false });
    await ben.doc('posts/one').update(vote('ben', 0));
    await cleo.doc('posts/many').update({ pollClosed: true });      // the circle's owner
    await eve.doc('posts/many').update({ pollClosed: false });
    await assertFails(dev.doc('posts/many').update({ pollClosed: true }));

    // Everything else about a post still works, with a poll or without
    for (const id of ['one', 'plain']) {
      await ben.doc('posts/' + id).update({ reacts: ['ben'] });
      await ben.doc('posts/' + id).update({ comments: [{ uid: 'ben', body: 'Hi' }] });
      await ana.doc('posts/' + id).update({ body: 'Which day?' });
      await dev.doc('posts/' + id).update({ isPinned: true });
      await assertFails(ana.doc('posts/' + id).update({ isPinned: false }));
      await assertFails(ben.doc('posts/' + id).update({ body: 'Not mine' }));
      await assertFails(ana.doc('posts/' + id).update({ circle: 'all' }));
    }
    // A poll link and its event are atomic, unique and scoped to the same audience.
    const link = (db, user, id, circle='family', total=1) => {
      const batch = db.batch();
      batch.update(db.doc('posts/one'),{pollClosed:true,pollChoice:0,pollEventId:id});
      for (let i=0;i<total;i++) batch.set(db.doc('events/'+(i ? id+i : id)),{
        title:'Dinner',date:new Date(),location:'Cafe',circle,createdBy:user,
        createdAt:firebase.firestore.FieldValue.serverTimestamp(),rsvpCount:0,
        ...(!i && {sourcePollId:'one'}),
        ...(total>1 && {series:{index:i+1,repeat:'weekly',total,first:id}})
      });
      return batch.commit();
    };
    await assertFails(ana.doc('posts/one').update({pollClosed:true,pollChoice:0,pollEventId:'absent'}));
    await assertFails(link(ben,'ben','other'));
    await assertFails(link(dev,'dev','wrongcircle','all'));
    await assertFails(link(ana,'ana','long','family',13));
    await link(ana,'ana','series','family',12);
    await assertFails(link(ana,'ana','duplicate'));
    await assertFails(ana.doc('posts/one').update({pollClosed:false}));
    await assertFails(ben.doc('posts/one').update(vote('ben',1)));
    await ana.doc('posts/one').delete();
    console.log('Poll permission checks passed.');
  } finally { await env.cleanup(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
