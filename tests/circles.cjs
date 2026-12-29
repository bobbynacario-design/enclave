// Run against local demo-enclave Firestore and Storage emulators only.
// Dependencies: @firebase/rules-unit-testing, firebase. Optional UI: playwright.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { initializeTestEnvironment, assertFails } = require('@firebase/rules-unit-testing');
const { buildDigest, seesCircle } = require('../functions/digest');
const { buildCircleInviteEmail } = require('../functions/emails');
const root = path.resolve(__dirname, '..');
const projectId = 'demo-enclave';
const firestorePort = 18391;
const storagePort = 19391;
const host = '127.0.0.1';
const member = { uid: 'maya', name: 'Maya Lee', email: 'maya@example.test', circles: ['trip','music'] };
const credentials = { email: member.email, email_verified: true };

async function run() {
  const env = await initializeTestEnvironment({
    projectId, firestore: { host, port: firestorePort, rules: fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8') },
    storage: { host, port: storagePort, rules: fs.readFileSync(path.join(root, 'storage.rules'), 'utf8') }
  });
  const as = uid => env.authenticatedContext(uid, { email: uid + '@example.test', email_verified: true });
  try {
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      const now = new Date();
      const data = {
        'allowlist/maya@example.test': member,
        'users/maya': member,
        'projects/private': { createdBy:'lee', memberIds:['lee'],pendingInvites:[] },
        'projects/invited': { createdBy:'lee', name:'Group itinerary', memberIds:['lee'],pendingInvites:[member.email] },
        'users/admin': { uid:'admin', circles:[], isAdmin:true },
        'users/lee': { uid:'lee', circles:['music'] },
        'circles/trip': { name:'Travel Crew', ownerId:'maya' },
        'circles/music': { name:'Listening Room', ownerId:'lee' },
        'posts/one': { circle:'trip', authorId:'maya', authorName:'Maya Lee', timestamp:now, body:'Which weekend works for everyone?', comments:[], reacts:[] },
        'posts/two': { circle:'music', authorId:'lee', authorName:'Alex Lee', timestamp:now, body:'The new track is ready for a listen.' },
        'posts/hidden': { circle:'family', body:'Outside your circles', timestamp:now },
        'events/one': { circle:'trip', title:'Weekend in Kyoto', location:'Kyoto', date:new Date(Date.now()+86400000), rsvpCount:0 },
        'events/past': { circle:'trip', title:'Planning call', location:'Online', date:new Date(Date.now()-86400000), rsvpCount:0, createdBy:'lee' },
        'briefings/one': { date:'Tuesday', circle:'trip', sections:{global:[{headline:'Travel news'}]}, publishedAt:now, markets:{} },
        'briefings/one/reactions/maya': {stories:{}},
        'briefings/hidden': { circle:'family', publishedAt:now },
        'notifications/one': {recipientId:'maya', message:'New comment', read:false, createdAt:now, link:{page:'events',params:{circle:'trip',eventId:'past'}}}
      };
      await Promise.all(Object.entries(data).map(([key, value]) => db.doc(key).set(value)));
    });
    const user = as('maya');
    const db = user.firestore();
    const invites = await db.collection('projects').where('pendingInvites', 'array-contains', member.email).get();
    assert.deepEqual(invites.docs.map(d => d.id), ['invited']);
    await assertFails(db.doc('projects/private').get());
    await assertFails(db.doc('projects/private').update({memberIds:['lee','maya']}));
    await assertFails(db.doc('events/one').update({circle:'all'}));
    const resource = {title:'Map', url:'https://example.test/map', category:'general', addedBy:'maya', createdAt:new Date()};
    await db.doc('circles/trip/resources/map').set(resource);
    await db.doc('resources/map').set(resource);
    for (const key of ['posts/one', 'events/one', 'briefings/one', 'briefings/one/reactions/maya', 'circles/trip/resources/map']) {
      assert.ok((await db.doc(key).get()).exists);
      for (const id of ['lee','admin']) await assertFails(as(id).firestore().doc(key).get());
    }
    assert.ok((await as('lee').firestore().doc('resources/map').get()).exists);
    await assertFails(as('unknown').firestore().doc('resources/map').get());
    await db.doc('posts/one').update({body:'Which weekend works for everyone?'});
    await db.doc('posts/two').update({reacts:['maya']});
    await db.doc('posts/two').update({comments:[]});
    await assertFails(db.doc('posts/one').update({circle:'all'}));
    await assertFails(db.collection('briefings').get());
    const visible = await db.collection('briefings').where('circle','in',['all','trip','music']).orderBy('publishedAt','desc').get();
    assert.deepEqual(visible.docs.map(d=>d.id), ['one']);
    await assertFails(as('lee').firestore().doc('circles/trip/resources/other').set({...resource, addedBy:'lee'}));
    const photo = 'post-images/maya/trip/' + Date.now() + '.jpg';
    await user.storage().ref(photo).put(new Uint8Array([1,2,3]), {contentType:'image/jpeg'});
    await user.storage().ref(photo).getMetadata();
    await assertFails(as('lee').storage().ref(photo).getMetadata());
    assert.ok(buildCircleInviteEmail({circleId:'trip'}).text.includes('?page=feed&circle=trip'));
    assert.equal(seesCircle({isAdmin:true},'trip'), false);
    const week = {posts:[],events:[],newMembers:[],resources:[],briefings:[{circle:'trip'}]};
    assert.equal(buildDigest({circles:[]},week),null);
    assert.ok(buildDigest(member,week).text.includes('1 daily briefing'));
    console.log('Audience, storage, invite and digest checks passed.');
    if (process.argv.includes('--browser')) await browserCheck(env);
    await testCircleLifecycle(env);
  } finally { await env.cleanup(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });

async function browserCheck(env) {
  const {chromium} = require('playwright');
  const browser = await chromium.launch({channel:'chrome',headless:true});
  const sdk = path.dirname(require.resolve('firebase/package.json'));
  const url = 'http://' + host + ':' + firestorePort + '/';
  const errors = [];
  let page;
  try {
    page = await browser.newPage({viewport:{width:1380,height:920}, serviceWorkers:'block'});
    page.setDefaultTimeout(7000);
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text().slice(0,650)); });
    // Route the actual app files and browser SDK locally. Only auth and the
    // production Firebase bootstrap are stubbed. Firestore uses real rules.
    await page.route('**/*', async route => {
      const u = new URL(route.request().url());
      const js = body => route.fulfill({body,contentType:'text/javascript', headers:{'Access-Control-Allow-Origin':'*'}});
      if (u.hostname === host && (u.pathname.startsWith('/google.firestore.') || u.pathname.startsWith('/v1/projects/demo-enclave/'))) return route.continue();
      if (u.hostname === 'www.gstatic.com') {
        const name = path.basename(u.pathname);
        if (name === 'firebase-auth.js') return js(`
          export function onAuthStateChanged(auth, cb){cb(auth.currentUser)}
          export async function getRedirectResult(){}
          export class GoogleAuthProvider {}
          export async function signOut(){window.signedOut=true}
          export const signInWithPopup=null,signInWithRedirect=null,
            signInWithEmailAndPassword=null,createUserWithEmailAndPassword=null,
            sendEmailVerification=null,sendPasswordResetEmail=null,updateProfile=null,reload=null;
        `);
        // A stand-in for FCM: a token exists while the device is subscribed.
        if (name === 'firebase-messaging.js') return js(`
          export async function getToken(){window.subscription={unsubscribe:async()=>{window.subscription=null}};return 'this-device'}
          export async function deleteToken(){window.subscription=null}
        `);
        return js(fs.readFileSync(path.join(sdk,name),'utf8').replaceAll(/firebasejs\/[^/]+\//g, 'firebasejs/9.23.0/'));
      }
      if (u.origin !== new URL(url).origin) return route.fulfill({body:''});
      if (u.pathname === '/firebase.js') return js(`
        import {initializeApp} from 'https://www.gstatic.com/firebasejs/9.23.0/firebase-app.js';
        import {getFirestore,connectFirestoreEmulator} from 'https://www.gstatic.com/firebasejs/9.23.0/firebase-firestore.js';
        export const db = getFirestore(initializeApp({projectId:'${projectId}',apiKey:'demo'}));
        connectFirestoreEmulator(db,'${host}',${firestorePort},{mockUserToken:${JSON.stringify({...credentials,sub:member.uid})}});
        export const auth={currentUser:${JSON.stringify({...member,displayName:member.name,emailVerified:true})}},
          functions={}, storage={},googleProvider={},messagingPromise=Promise.resolve({});
      `);
      if (u.pathname === '/') return route.fulfill({contentType:'text/html',body:fs.readFileSync(path.join(root,'index.html'),'utf8').replace("if ('serviceWorker' in navigator)", 'if (false)')});
      const file = path.join(root,u.pathname);
      if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) {
        console.log('Unexpected request', u.pathname);
        return route.abort();
      }
      return route.fulfill({path:file});
    });
    const find = selector => page.locator(selector);
    const click = selector => find(selector).click();
    const checkWidth = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), page.url());
    const capture = async name => {
      if (process.env.ENCLAVE_SCREENSHOTS) await page.screenshot({path:path.join(process.env.ENCLAVE_SCREENSHOTS,name+'.png')});
    };
    await page.goto(url);
    await find('#homePosts .home-row').first().waitFor();
    await find('#homeEvents .home-row').first().waitFor();
    await find('.home-inbox').getByText('1 new notification').waitFor();
    assert.ok(!(await find('#homePosts').innerText()).includes('Outside your circles'));
    await checkWidth();
    await find('#homeInvites .home-row').waitFor();
    await capture('home');
    await click('#homeInvites .home-row');
    await find('#pendingInvitationsBanner').waitFor();
    await click('.sidebar-nav [data-page="home"]');
    await find('#homeEvents').getByText('RSVP').waitFor();
    await click('#homeEvents .home-row');
    await find('[data-rsvp="one"]').waitFor();
    await click('[data-rsvp="one"]');
    await find('[data-rsvp="one"].rsvped').waitFor();
    await click('.sidebar-nav [data-page="home"]');
    await find('#homeEvents').getByText('Going').waitFor();
    await click('.home-circles [data-room="trip"]');
    await find('[data-post-id="one"]').waitFor();
    assert.equal(await find('#composeCircle').inputValue(),'trip');
    assert.ok(await find('#composeCircle').isDisabled());
    await find('#composeBody').fill('Draft in travel');
    await click('[data-tab="resources"]');
    await find('.resource-title').waitFor();
    await click('#resourceFormToggle');
    await find('#resourceTitle').fill('Trip guide');
    await find('#resourceUrl').fill('https://example.test/guide');
    await click('#resourceAddBtn');
    await find('#resourceAddForm').waitFor({state:'hidden'});
    await find('#resourceList').getByText('Trip guide').waitFor();
    await click('[data-tab="events"]');
    await find('[data-rsvp]').first().waitFor();
    assert.equal(await find('#inlineEvCircle').inputValue(),'trip');
    const saved = async () => {
      let data;
      await env.withSecurityRulesDisabled(async c => { data = (await c.firestore().doc('events/one').get()).data(); });
      return data;
    };
    const before = await saved();
    await click('[data-edit-event="one"]');
    assert.equal(await find('#editEvTitle').inputValue(),'Weekend in Kyoto');
    await find('#editEvTitle').fill('Discard me');
    await click('#editEvCancel');
    await find('.event-title').getByText('Weekend in Kyoto').waitFor();
    await click('[data-edit-event="one"]');
    await find('#editEvLocation').fill('');
    await click('#editEvSave');
    await find('.toast').getByText('Location is required.').waitFor();
    await find('#editEvLocation').fill('Osaka "Umeda"');
    await capture('edit-event');
    await click('#editEvSave');
    await find('.event-card').getByText('Osaka "Umeda"').waitFor();
    let after = await saved();
    assert.equal(after.updatedBy,'maya');
    assert.equal(after.date.toMillis(),before.date.toMillis()); // untouched time stays exact
    await click('[data-edit-event="one"]');
    await find('#editEvTime').selectOption('09:30');
    await click('#editEvSave');
    await find('.event-card').getByText(/9:30/).waitFor();
    after = await saved();
    assert.equal(after.date.toDate().getHours()*60 + after.date.toDate().getMinutes(),570);
    assert.equal(after.title,'Weekend in Kyoto');
    await click('[data-tab="briefings"]');
    await find('.briefing-card').waitFor();
    await click('[data-tab="circles"]');
    await find('[data-circle-card="trip"]').waitFor();
    assert.equal(await find('[data-circle-card]').count(),1);
    await click('.sidebar-link[data-circle="music"]');
    await find('[data-post-id="two"]').waitFor();
    assert.equal(await find('#composeBody').inputValue(),'');
    await click('.sidebar-link[data-circle="trip"]');
    await find('[data-post-id="one"]').waitFor();
    assert.equal(await find('#composeBody').inputValue(),'Draft in travel');
    await click('#composeSubmit');
    await page.locator('.post-body',{hasText:'Draft in travel'}).first().waitFor();
    await click('.sidebar-library [data-page="feed"]');
    await find('#composeCircle').waitFor();
    assert.equal(await find('#composeCircle').inputValue(),'');
    await find('#composeBody').fill('Cancel a broad share');
    await find('#composeCircle').selectOption('all');
    page.once('dialog', d => d.dismiss());
    await click('#composeSubmit');
    assert.equal(await find('#composeBody').inputValue(),'Cancel a broad share');
    // Alerts open their own item, from the list and from a tapped push.
    await click('.sidebar-library [data-page="notifications"]');
    await click('[data-open-notif="one"]');
    await find('[data-event-card="past"]').waitFor();
    assert.ok(page.url().includes('eventId=past'));
    const tapPush = (target, params) => page.evaluate(data => navigator.serviceWorker.dispatchEvent(
      new MessageEvent('message', {data})), {type:'OPEN_PAGE', page:target, params});
    await tapPush('feed', {circle:'music', postId:'two'});
    await find('[data-post-id="two"].post-card-target').waitFor();
    assert.ok(!page.url().includes('eventId'));
    await tapPush('events', {circle:'trip', eventId:'deleted'});
    await find('.toast').getByText('That event is no longer available.').waitFor();
    await page.goto(url + '?page=events&circle=trip&eventId=past');
    await find('[data-event-card="past"]').waitFor();
    await page.setViewportSize({width:375,height:812});
    await click('.mobile-nav [data-page="events"]');
    await find('[data-edit-event="one"]').waitFor();
    await checkWidth();
    await click('[data-edit-event="one"]');
    await click('#editEvDateTrigger');
    await checkWidth();
    await capture('edit-mobile');
    await click('#editEvCancel');
    await click('.mobile-nav [data-page="home"]');
    await find('#homePosts .home-row').first().waitFor();
    await click('#mobileThemeToggle');
    await checkWidth();
    await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished)));
    await capture('mobile');
    await click('.home-circles [data-room="trip"]');
    await find('[data-post-id="one"]').waitFor();
    await checkWidth();
    await capture('room');
    await click('.mobile-nav [data-page="messages"]');
    await find('.messages-shell').waitFor();
    await click('.mobile-nav [data-page="you"]');
    await click('[data-personal="saved"]');
    await find('.feed-empty-state').waitFor();
    await click('.mobile-nav [data-page="events"]');
    await click('[data-tab="projects"]');
    await find('#createProjectBtn').waitFor();
    await find('#pendingInvitationsBanner').waitFor();
    await click('.mobile-nav [data-page="circles"]');
    await find('[data-circle-card="trip"]').waitFor();
    await click('[data-circle-card="trip"] [data-circle-action="people"]');
    await find('[data-invite-form="trip"]').waitFor();
    await env.withSecurityRulesDisabled(c => c.firestore().doc('users/maya').update({onboardingCompleted:false}));
    await page.goto(url+'?page=feed&circle=trip');
    await click('#onboardingNext');
    await click('#onboardingNext');
    assert.equal(await find('.onboarding-destination.selected').getAttribute('data-onboarding-destination'),'circle-trip');
    await click('#onboardingFinish');
    await find('#onboardingBackdrop').waitFor({state:'detached'});
    await find('[data-post-id="one"]').waitFor();
    await env.withSecurityRulesDisabled(c => c.firestore().doc('users/maya').update({circles:['music']}));
    await find('.home-view').waitFor();
    await find('#homePosts .home-row').first().waitFor();
    assert.equal(await find('[data-room="trip"]').count(),0);
    await env.withSecurityRulesDisabled(c => c.firestore().doc('users/maya').update({circles:[]}));
    await find('.home-circles [data-room]').waitFor({state:'detached'});
    await click('[data-go="create"]');
    await find('#circlesCreateName').waitFor();
    await page.goto(url + '?page=feed&circle=trip');
    await find('.home-view').waitFor();
    await env.withSecurityRulesDisabled(c => c.firestore().doc('users/maya').update({onboardingCompleted:false}));
    await page.goto(url);
    await click('#onboardingNext');
    await click('#onboardingNext');
    assert.equal(await find('.onboarding-destination.selected').getAttribute('data-onboarding-destination'),'home');
    await click('#onboardingFinish');
    await find('#onboardingBackdrop').waitFor({state:'detached'});
    await find('.home-view').waitFor();
    // The notifications button follows this device's registration, not the
    // browser permission, which stays granted after Disable or a sign-out.
    await page.context().grantPermissions(['notifications']);
    await page.evaluate(() => {
      const reg = {pushManager:{getSubscription:async () => window.subscription || null}};
      navigator.serviceWorker.register = navigator.serviceWorker.getRegistration = async () => reg;
      Object.defineProperty(navigator.serviceWorker,'ready',{value:Promise.resolve(reg)});
    });
    assert.equal(await page.evaluate(() => Notification.permission),'granted');
    const tokens = async () => {
      let data;
      await env.withSecurityRulesDisabled(async c => { data = (await c.firestore().doc('users/maya').get()).data(); });
      return data.fcmTokens || [];
    };
    const button = find('#notificationsToggleBtn');
    await click('.mobile-nav [data-page="you"]');
    await click('[data-personal="profile"]');
    await click('#profileEditBtn');
    await button.getByText('Enable notifications').waitFor();
    for (let round = 0; round < 2; round++) {
      await button.click();
      await button.getByText('Disable notifications').waitFor();
      assert.deepEqual(await tokens(),['this-device']);
      if (round) break;
      await button.click();
      await button.getByText('Enable notifications').waitFor();
      assert.deepEqual(await tokens(),[]);
    }
    // Reopening the editor shows the same thing.
    await click('#editCancelBtn');
    await click('#profileEditBtn');
    await button.getByText('Disable notifications').waitFor();
    await capture('push-button');
    await page.keyboard.press('Escape');
    // Signing out drops this device's push subscription.
    await page.evaluate(() => window.enclaveGoPage('you'));
    await click('[data-personal="logout"]');
    await page.waitForFunction(() => window.signedOut && window.subscription === null);
    assert.deepEqual(errors,[]);
    console.log('Desktop, mobile, drafts, navigation, audience, onboarding and live revocation passed.');
  } catch(error) {
    console.error(errors, page?.url(), await page?.locator('body').innerText().catch(()=>null));
    throw error;
  } finally { await browser.close(); }
}

async function testCircleLifecycle(env) {
  // Use a fresh circle in the disposable emulator, independent of the UI fixtures.
  process.env.FIRESTORE_EMULATOR_HOST = host + ':' + firestorePort;
  const fromFunctions = require('node:module').createRequire(path.join(root,'functions','index.js'));
  const {initializeApp, deleteApp} = fromFunctions('firebase-admin/app');
  const app = initializeApp({projectId});
  try {
    const {circles} = require('../functions/circles');
    const call = data => circles.run({auth:{uid:member.uid, token:credentials},data});
    const {id} = await call({action:'create', name:'Temporary group'});
    const entries = ['circles/' + id + '/resources/item', 'briefings/test-edition', 'briefings/test-edition/reactions/maya'];
    await env.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      for (const key of entries) await db.doc(key).set({circle:id});
    });
    await call({action:'delete', circleId:id});
    await env.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      for (const key of entries) assert.equal((await db.doc(key).get()).exists,false);
      assert.equal((await db.doc('resources/map').get()).exists,true);
      assert.equal((await db.doc('briefings/one').get()).exists,true);
    });
    console.log('Circle creation and scoped cleanup passed.');
  } finally { await deleteApp(app); }
}
