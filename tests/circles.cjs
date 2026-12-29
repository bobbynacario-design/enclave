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
        'events/one': { circle:'trip', title:'Weekend in Kyoto', location:'Kyoto', date:new Date(Date.now()+86400000), rsvpCount:0, createdBy:'lee' },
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
    await assertFails(db.doc('projects/invited').update({
      memberIds:['lee','maya'],memberNames:{lee:'Changed',maya:'Maya'},pendingInvites:[]
    }));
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
    // Chrome treats the intercepted page as public. Grant only this demo origin
    // access to the loopback Storage emulator on its separate port.
    const cdp = await page.context().newCDPSession(page);
    const {targetInfo} = await cdp.send('Target.getTargetInfo');
    await cdp.send('Browser.setPermission',{origin:new URL(url).origin,permission:{name:'loopback-network'},
      setting:'granted',browserContextId:targetInfo.browserContextId});
    page.setDefaultTimeout(12000);
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text().slice(0,650)); });
    // Route the actual app files and browser SDK locally. Only auth and the
    // production Firebase bootstrap are stubbed. Firestore uses real rules.
    await page.route('**/*', async route => {
      const u = new URL(route.request().url());
      const js = body => route.fulfill({body,contentType:'text/javascript', headers:{'Access-Control-Allow-Origin':'*'}});
      if (u.hostname === host && Number(u.port) === storagePort) return route.continue();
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
        import {getStorage,connectStorageEmulator} from 'https://www.gstatic.com/firebasejs/9.23.0/firebase-storage.js';
        const app = initializeApp({projectId:'${projectId}',apiKey:'demo',storageBucket:'${projectId}.appspot.com'});
        export const db = getFirestore(app);
        export const storage = getStorage(app);
        connectStorageEmulator(storage,'${host}',${storagePort},{mockUserToken:${JSON.stringify({...credentials,sub:member.uid})}});
        connectFirestoreEmulator(db,'${host}',${firestorePort},{mockUserToken:${JSON.stringify({...credentials,sub:member.uid})}});
        export const auth={currentUser:${JSON.stringify({...member,displayName:member.name,emailVerified:true})}},
          functions={},googleProvider={},messagingPromise=Promise.resolve({});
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
    if (process.argv.includes('--phase2')) {
      await page.setViewportSize({width:375,height:812});
      await page.goto(url+'?page=feed&circle=trip');
      await phaseTwo({env,page,find,click,checkWidth,capture});
      assert.deepEqual(errors,[]);
      return;
    }
    await page.goto(url);
    await find('#homePosts .home-row').first().waitFor();
    await find('#homeEvents .home-row').first().waitFor();
    await find('.home-inbox').getByText('1 new notification').waitFor();
    assert.ok(!(await find('#homePosts').innerText()).includes('Outside your circles'));
    await checkWidth();
    await find('#homeInvites .home-row').waitFor();
    await find('#homeAnswers [data-event="one"]').waitFor();
    await env.withSecurityRulesDisabled(c => c.firestore().doc('conversations/lee_maya').set({
      members:['lee','maya'],updatedAt:new Date(),unreadCount:{maya:2}
    }));
    await find('#homeUnread [data-peer="lee"]').getByText('2 unread messages').waitFor();
    await capture('home');
    await env.withSecurityRulesDisabled(c => c.firestore().doc('conversations/lee_maya/messages/demo').set({
      authorId:'lee',body:'See you in Kyoto',createdAt:new Date()
    }));
    await click('#homeUnread [data-peer="lee"]');
    await find('.messages-shell').getByText('See you in Kyoto',{exact:true}).first().waitFor();
    await click('.sidebar-nav [data-page="home"]');
    await find('#homeInvites .home-row').waitFor();
    assert.equal(await find('#homeUnread [data-peer="lee"]').count(),0);
    await click('#homeInvites .home-row');
    await find('#pendingInvitationsBanner').waitFor();
    await click('.sidebar-nav [data-page="home"]');
    await click('#homeInvites [data-go="accept"]');
    await find('#projectDetail').getByText('Group itinerary',{exact:true}).first().waitFor();
    await click('.sidebar-nav [data-page="home"]');
    await find('#homeEvents').getByText('RSVP').waitFor();
    assert.equal(await find('#homeInvites [data-go="accept"]').count(),0);
    await click('#homeEvents .home-row');
    await find('[data-rsvp="one"]').waitFor();
    await click('[data-rsvp="one"]');
    await find('[data-rsvp="one"].rsvped').waitFor();
    await click('.sidebar-nav [data-page="home"]');
    await find('#homeEvents').getByText('Going').waitFor();
    assert.equal(await find('#homeAnswers [data-event="one"]').count(),0);
    await rsvpCheck({env, page, find, click, checkWidth, capture});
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
    await pollCheck({env, page, find, click, checkWidth, capture});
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
    await env.withSecurityRulesDisabled(c => c.firestore().doc('projects/second').set({
      name:'Second invitation',createdBy:'lee',memberIds:['lee'],pendingInvites:[member.email]
    }));
    await click('[data-tab="projects"]');
    await find('#createProjectBtn').waitFor();
    await find('#pendingInvitationsBanner').waitFor();
    await click('.mobile-nav [data-page="circles"]');
    await find('[data-circle-card="trip"]').waitFor();
    await click('[data-circle-card="trip"] [data-circle-action="people"]');
    await find('[data-invite-form="trip"]').waitFor();
    const muted = async () => {
      let data;
      await env.withSecurityRulesDisabled(async c => { data = (await c.firestore().doc('users/maya').get()).data(); });
      return data.mutedCircles;
    };
    await click('[data-circle-action="mute"]');
    await find('[data-circle-action="unmute"]').waitFor();
    await find('.circle-card').getByText("You won't get alerts for new posts, polls or events here.").waitFor();
    assert.deepEqual(await muted(),['trip']);
    assert.equal(await page.evaluate(() => document.activeElement.dataset.circleAction),'unmute');
    await checkWidth();
    await capture('mute-mobile');
    await click('.mobile-nav [data-page="circles"]');
    await find('[data-circle-card="trip"]').getByText('Muted').waitFor();
    assert.ok(!(await find('[data-circle-card="music"]').innerText()).includes('Muted'));
    await checkWidth();
    await capture('mute-list');
    await click('[data-circle-card="trip"] [data-circle-action="people"]');
    await click('[data-circle-action="unmute"]');
    await find('[data-circle-action="mute"]').waitFor();
    assert.deepEqual(await muted(),[]);
    await phaseTwo({env,page,find,click,checkWidth,capture});
    await env.withSecurityRulesDisabled(c => c.firestore().doc('users/maya').update({onboardingCompleted:false}));
    await page.goto(url+'?page=feed&circle=trip');
    await click('#onboardingSkip');
    await click('.mobile-nav [data-page="home"]');
    await click('#homeSetup button');
    await find('#onboardingBackdrop').waitFor();
    await page.goto(url+'?page=feed&circle=trip');
    await click('#onboardingQuick');
    await find('#onboardingBackdrop').waitFor({state:'detached'});
    await find('[data-post-id="one"]').waitFor();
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
    await page.goto('about:blank');
    await env.withSecurityRulesDisabled(c => c.firestore().doc('users/maya').update({isAdmin:true}));
    await page.goto(url+'?page=admin');
    await find('#memberMetrics strong').first().waitFor();
    await find('#activityMetrics strong').first().waitFor();
    assert.equal(await find('#memberMetrics strong').first().innerText(),'1');
    await click('#refreshEngagement');
    await find('#metricsUpdated').getByText('Includes All members',{exact:false}).waitFor();
    await checkWidth();
    await capture('engagement');
    await env.withSecurityRulesDisabled(c => c.firestore().doc('users/maya').update({isAdmin:false}));
    await find('#memberMetrics').waitFor({state:'detached'});
    await find('#homePosts > *').first().waitFor();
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
    // Home's alerts card. Reads the push state after the card has, so a hidden card is its answer.
    const card = find('.home-alerts');
    const openHome = async (support, shown) => {
      await page.evaluate(() => window.enclaveGoPage('you'));
      await find('[data-personal="profile"]').waitFor();
      await page.evaluate(() => window.enclaveGoPage('home'));
      await find('#homePosts > *').first().waitFor();
      assert.equal(await page.evaluate(() => import('/src/util/push.js').then(m => m.getPushSupport())),support);
      assert.equal(await card.isVisible(),shown);
    };
    // In an iPhone or iPad browser, which has no Notification, the card explains the Home Screen instead.
    const steps = find('[data-alerts="steps"]'), turnOn = find('[data-alerts="on"]');
    const pretend = device => page.evaluate(({userAgent, touch = 0, standalone, push = false, old = false}) => {
      window.realApis ??= {Notification, CompressionStream};
      const set = (target, name, value) => Object.defineProperty(target,name,{value,configurable:true,writable:true});
      set(navigator,'userAgent',userAgent);
      set(navigator,'maxTouchPoints',touch);
      set(navigator,'standalone',standalone);
      for (const [name, here] of [['Notification',push],['CompressionStream',!old]]) {
        if (here) set(window,name,window.realApis[name]);
        else delete window[name];
      }
    }, device);
    const iPhone = {userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) Safari/604.1',touch:5};
    const mac = {userAgent:'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15'};
    const showsSteps = async () => assert.deepEqual([await steps.isVisible(),await turnOn.isVisible()],[true,false]);
    await pretend({...mac,touch:5});   // an iPad asking for desktop sites
    await openHome('unsupported',true);
    await showsSteps();
    await pretend(mac);
    await openHome('unsupported',false);
    await pretend({userAgent:'Mozilla/5.0 (Linux; Android 15) SomeBrowser/1',touch:5});
    await openHome('unsupported',false);
    await pretend({...iPhone,old:true});   // before iOS 16.4 the steps wouldn't help
    await openHome('unsupported',false);
    await pretend({...iPhone,standalone:true,push:true});   // opened from the Home Screen
    await openHome('off',true);
    assert.deepEqual([await steps.isVisible(),await turnOn.isVisible()],[false,true]);
    await pretend(iPhone);
    await openHome('unsupported',true);
    await showsSteps();
    await page.locator('.toast').first().waitFor({state:'detached'});
    await checkWidth();
    await capture('alerts-iphone');
    await page.setViewportSize({width:1024,height:768});
    await checkWidth();
    await capture('alerts-ipad');
    await page.setViewportSize({width:375,height:812});
    await card.getByText('No thanks').click();
    await card.waitFor({state:'hidden'});
    assert.equal(await page.locator('.toast').count(),0);   // Edit Profile can't turn them on here
    await openHome('unsupported',false);
    await page.evaluate(() => {
      for (const name of ['userAgent','maxTouchPoints','standalone']) delete navigator[name];
      Object.assign(window,window.realApis);
      return import('/src/util/push.js').then(m => m.setAlertsDeclined(false));
    });
    await page.evaluate(() => Object.defineProperty(Notification,'permission',{value:'denied',configurable:true}));
    await openHome('denied',false);
    await page.evaluate(() => { delete Notification.permission; });
    await page.evaluate(() => Object.defineProperty(Notification,'permission',{value:'granted',configurable:true}));
    await openHome('off',true);
    // Home resets its plain buttons; these two keep the shared button style.
    const look = button => button.evaluate(el => {
      const style = getComputedStyle(el);
      return [style.backgroundColor !== 'rgba(0, 0, 0, 0)', style.borderStyle];
    });
    assert.deepEqual(await look(turnOn),[true,'none']);
    assert.deepEqual(await look(find('[data-alerts="no"]')),[false,'solid']);
    await page.locator('.toast').first().waitFor({state:'detached'});
    await checkWidth();
    await capture('alerts-card-mobile');
    await page.setViewportSize({width:1380,height:920});
    await capture('alerts-card');
    await page.setViewportSize({width:375,height:812});
    await card.getByText('No thanks').click();
    await card.waitFor({state:'hidden'});
    await openHome('off',false);
    assert.deepEqual(await tokens(),[]);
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
    assert.equal(await find('#editPushPreview').isChecked(),false);
    await capture('push-button');
    await find('#editPushPreview').check();
    await click('#editSaveBtn');
    await click('#profileEditBtn');
    assert.equal(await find('#editPushPreview').isChecked(),true);
    await page.keyboard.press('Escape');
    // On, so nothing to offer. If signing out stops it, the card is back despite the earlier "No thanks".
    await openHome('on',false);
    await page.evaluate(() => { window.subscription = null; });
    await openHome('off',true);
    // A failed try leaves the card up to try again.
    await page.evaluate(() => { Notification.requestPermission = async () => 'default'; });
    await turnOn.click();
    await find('body').getByText('Notification permission denied.').waitFor();
    await turnOn.getByText('Turn on', {exact:true}).waitFor();
    await page.evaluate(() => { Notification.requestPermission = async () => 'granted'; });
    await env.withSecurityRulesDisabled(c => c.firestore().doc('users/maya').update({fcmTokens:[]}));
    await turnOn.click();
    await card.waitFor({state:'hidden'});
    assert.deepEqual(await tokens(),['this-device']);
    await openHome('on',false);
    // A browser subscription without a matching saved token must offer repair.
    await env.withSecurityRulesDisabled(c => c.firestore().doc('users/maya').update({fcmTokens:[]}));
    await openHome('off',true);
    await turnOn.click();
    await card.waitFor({state:'hidden'});
    assert.deepEqual(await tokens(),['this-device']);
    // Turning alerts off in the profile counts as a no.
    await page.evaluate(() => import('/src/util/push.js').then(m => m.disablePush()));
    await openHome('off',false);
    await page.evaluate(() => import('/src/util/push.js').then(m => m.enablePush()));
    await openHome('on',false);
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

// Starts and ends on Home, with Maya going to the Kyoto weekend.
async function rsvpCheck({env, page, find, click, checkWidth, capture}) {
  const stored = async () => {
    let data;
    await env.withSecurityRulesDisabled(async c => {
      const db = c.firestore();
      const [event, mine, told] = await Promise.all([db.doc('events/one').get(), db.doc('events/one/rsvps/maya').get(),
        db.collection('notifications').where('recipientId','==','lee').get()]);
      data = {count:event.data().rsvpCount, mine:mine.data(), told:told.docs.map(d => d.data().message)};
    });
    return data;
  };
  const card = find('[data-event-card="one"]');
  const answer = async (button, pressed) => {
    await click('[' + button + '="one"]');
    await find('[' + button + '="one"][aria-pressed="' + pressed + '"]:enabled').waitFor();
    return stored();
  };
  // Alex answered no, and Sam said yes before "can't go" existed.
  await env.withSecurityRulesDisabled(async c => {
    const db = c.firestore();
    await db.doc('events/one/rsvps/alex').set({uid:'alex', name:'Alex Lee', going:false});
    await db.doc('events/one/rsvps/sam').set({uid:'sam', name:'Sam Cruz'});
    await db.doc('events/one').update({rsvpCount:2});
  });
  await click('#homeEvents .home-row');
  await card.getByText('You and 1 other are going').waitFor();
  await card.getByText("Can't go: Alex Lee").waitFor();

  let now = await answer('data-decline', true);              // going, then can't
  assert.equal(await find('[data-rsvp="one"]').getAttribute('aria-pressed'),'false');
  assert.equal(now.count,1);
  assert.equal(now.mine.going,false);
  await card.getByText("Can't go: You, Alex Lee").waitFor();
  await card.getByText('Sam Cruz is going').waitFor();
  await capture('rsvp');
  await click('.sidebar-nav [data-page="home"]');
  await find('#homeEvents').getByText("Can't go").waitFor();
  await page.setViewportSize({width:375,height:812});
  await click('#homeEvents .home-row');
  await find('[data-decline="one"].declined').waitFor();
  await card.getByText("Can't go: You, Alex Lee").waitFor();
  await checkWidth();
  await capture('rsvp-mobile');
  now = await answer('data-decline', false);                 // takes it back
  assert.equal(now.count,1);
  assert.equal(now.mine,undefined);
  now = await answer('data-decline', true);
  now = await answer('data-rsvp', true);                     // can, after all
  assert.equal(now.count,2);
  assert.equal(now.mine.going,true);
  assert.equal(await find('[data-decline="one"]').getAttribute('aria-pressed'),'false');
  await page.waitForFunction(() => !document.querySelector('.event-attendees-declined').textContent.includes('You'));
  assert.deepEqual([...new Set((await stored()).told)].sort(),
    ["Maya Lee RSVPed to your event", "Maya Lee can't make it to your event", "Maya Lee joined Group itinerary"]);
  await page.setViewportSize({width:1380,height:920});
  await click('.sidebar-nav [data-page="home"]');
  await find('#homeEvents').getByText('Going').waitFor();
}

// Starts in the trip circle, and leaves the page on it with its poll gone.
async function pollCheck({env, page, find, click, checkWidth, capture}) {
  const option = n => find('#pollOptions input').nth(n);
  const toast = text => find('.toast').getByText(text).first().waitFor();
  const post = async change => {
    let found;
    await env.withSecurityRulesDisabled(async c => {
      const snap = (await c.firestore().collection('posts').where('body','==','Which weekend for Kyoto?').get()).docs[0];
      if (change) await snap.ref.update(change);
      found = {id:snap.id, ...(await snap.ref.get()).data()};
    });
    return found;
  };
  const poll = page.locator('.post-card', {hasText:'Which weekend for Kyoto?'}).first();
  const choice = n => poll.locator('[data-poll-choice="' + n + '"]');
  const picked = (n, yes) => page.waitForFunction(([n, yes]) =>
    document.querySelector('.poll [data-poll-choice="' + n + '"]')?.getAttribute('aria-pressed') === String(yes) &&
    !document.querySelector('.poll-saving'), [n, yes]);

  await find('#composeBody').fill('');
  await click('#pollBtn');
  await option(0).fill('First "weekend"');
  await click('#composeSubmit');
  await toast('Write the question your poll is asking.');
  await find('#composeBody').fill('Which weekend for Kyoto?');
  await click('#composeSubmit');
  await toast('Add at least two options.');
  await option(1).fill('first "WEEKEND"');
  await click('#composeSubmit');
  await toast('Two of the options are the same.');
  await option(1).fill('Second <b>weekend</b>');
  for (let n = 2; n < 6; n++) await click('#pollAddOption');
  assert.ok(await find('#pollAddOption').isHidden());
  await option(4).fill('Not this month');           // blanks in between are left out
  await find('#pollMultiple').check();
  // Leaving and coming back keeps the whole poll.
  await click('[data-tab="events"]');
  await find('[data-rsvp]').first().waitFor();
  await click('.sidebar-link[data-circle="trip"]');
  await find('#composePoll').waitFor();
  assert.equal(await option(2).inputValue(),'Not this month');
  assert.ok(await find('#pollMultiple').isChecked());
  await capture('poll-compose');
  await click('#composeSubmit');
  await poll.waitFor();
  await find('#composePoll').waitFor({state:'hidden'});   // once the server confirms
  let saved = await post();
  assert.deepEqual(saved.poll,{options:['First "weekend"','Second <b>weekend</b>','Not this month'],multiple:true});
  assert.match(await choice(1).innerText(),/Second <b>weekend<\/b>/);

  await choice(0).focus();
  await page.keyboard.press('Enter');
  await picked(0, true);
  assert.equal(await page.evaluate(() => document.activeElement.dataset.pollChoice),'0'); // keyboard keeps its place
  await choice(1).click();
  await picked(1, true);
  assert.deepEqual((await post()).pollVotes,{maya:{choices:[0,1],name:'Maya Lee'}});
  await choice(1).click();
  await picked(1, false);

  // Someone else votes while Maya is writing a comment.
  await poll.locator('[data-toggle-comments-post]').click();
  await poll.locator('[data-comment-input]').fill('I can do either');
  await post({'pollVotes.lee':{choices:[0,2],name:'Alex Lee'}});
  await poll.getByText('You, Alex Lee').waitFor();
  await poll.getByText('2 people voted').waitFor();
  await page.keyboard.type(' one');
  assert.equal(await poll.locator('[data-comment-input]').inputValue(),'I can do either one');
  await capture('poll');

  // Home asks for a vote until there is one.
  await click('.sidebar-nav [data-page="home"]');
  const row = page.locator('#homePosts .home-row', {hasText:'Which weekend for Kyoto?'});
  await row.getByText('Voted', {exact:true}).waitFor();
  await page.setViewportSize({width:375,height:812});
  await row.click();
  await choice(0).click();
  await picked(0, false);
  await checkWidth();
  await poll.scrollIntoViewIfNeeded();
  await capture('poll-mobile');
  await click('#pollBtn');
  await checkWidth();
  await capture('poll-compose-mobile');
  await click('#pollBtn');
  await click('.mobile-nav [data-page="home"]');
  await row.getByText('Vote', {exact:true}).waitFor();
  await checkWidth();
  await find('#homeVotes .home-row').getByText('Which weekend for Kyoto?').click();

  await poll.getByText('Close poll').click();
  await poll.getByText('Reopen poll').waitFor();
  assert.ok(await choice(0).isDisabled());
  await toast('Poll closed.');
  await click('#mobileThemeToggle');
  await poll.scrollIntoViewIfNeeded();
  await capture('poll-closed');
  await click('#mobileThemeToggle');
  await poll.getByText('Reopen poll').click();
  await poll.getByText('Close poll').waitFor();
  // Two quick taps count once.
  await choice(2).dblclick();
  await picked(2, true);
  saved = await post();
  assert.deepEqual(saved.pollVotes.maya.choices,[2]);

  // The same poll on a profile.
  await page.setViewportSize({width:1380,height:920});
  await page.evaluate(() => window.enclaveGoPage('you'));
  await click('[data-personal="profile"]');
  const profile = page.locator('#profilePosts .post-card', {hasText:'Which weekend for Kyoto?'});
  await profile.locator('[data-poll-choice="1"]').click();
  await profile.locator('[data-poll-choice="1"][aria-pressed="true"]').waitFor();
  assert.deepEqual((await post()).pollVotes.maya.choices,[2,1]);
  await page.keyboard.press('Escape');
  await env.withSecurityRulesDisabled(c => c.firestore().doc('posts/' + saved.id).delete());
}

async function phaseTwo({env,page,find,click,checkWidth,capture}) {
  await click('[data-tab="threads"]');
  await click('[data-new]');
  await find('[name="title"]').fill('Where should we meet?');
  await find('[name="caption"]').fill('Let’s plan a walk');
  await click('.collection-form [type="submit"]');
  await find('.post-card-target .post-topic').waitFor();
  await find('.post-card-target [data-comment-input]').fill('Garden entrance');
  await click('.post-card-target .post-comment-submit');
  await find('.post-card-target .post-comments-list').getByText('Garden entrance').waitFor();
  await click('.post-card-target [data-pin-post]');
  await find('[data-announcement]').getByText('Where should we meet?').waitFor();
  await checkWidth();
  await capture('announcement');
  await click('[data-tab="threads"]');
  await find('.circle-collection [type=search]').fill('Garden entrance');
  await find('.topic-row').getByText('Garden entrance').waitFor();
  await checkWidth();
  await capture('threads');
  await click('.topic-row');
  await find('.post-card-target .post-comments-list').getByText('Garden entrance').waitFor();
  await click('.post-card-target [data-pin-post]');
  await find('#circleAnnouncements').waitFor({state:'hidden'});
  await click('[data-tab="albums"]');
  await click('[data-new]');
  await find('[name=title]').fill('Travel pictures');
  for (let i = 0; i < 2; i++) {
    if (i) await click('[data-add]');
    await find('#photoFileInput').setInputFiles(path.join(root,'icon-192.png'));
    await find('.photo-preview-thumb img').waitFor();
    await click('.collection-form [type=submit]');
    await find('.album-grid img').nth(i).waitFor();
  }
  assert.equal(await find('.album').count(),1);
  await checkWidth();
  await capture('album');
  await click('[data-photo="0"]');
  await find('#imageLightbox').waitFor();
  await page.keyboard.press('Escape');
  await env.withSecurityRulesDisabled(c => c.firestore().doc('posts/plan').set({
    authorId:'maya',authorName:'Maya',circle:'trip',body:'Dinner date',timestamp:new Date(),
    poll:{multiple:false,options:['Friday','Saturday']},pollVotes:{lee:{name:'Lee',choices:[1]},maya:{name:'Maya',choices:[0]}}
  }));
  await click('[data-tab="feed"]');
  await click('[data-plan-poll="plan"]');
  await find('#pollWinner').waitFor();
  assert.ok(await find('#inlineEvCircle').isDisabled());
  assert.equal(await find('#inlineEvCircle').inputValue(),'trip');
  assert.equal(await find('#pollWinner').inputValue(),'');
  await find('#pollWinner').selectOption('1');
  assert.ok((await find('#inlineEvDesc').inputValue()).includes('Saturday'));
  await find('#inlineEvLocation').fill('Market');
  await click('#inlineEvDateTrigger');
  await click('[data-calendar-nav=next]');
  await find('[data-calendar-date]').nth(12).click();
  await find('#repeatEvent').selectOption('weekly');
  await find('#repeatCount').fill('3');
  await checkWidth();
  await capture('convert');
  await click('#inlineEvSaveBtn');
  await find('.event-card').getByText('Weekly · 3 of 3',{exact:false}).waitFor();
  await capture('series');
  await env.withSecurityRulesDisabled(async c => {
    const db = c.firestore();
    const p = (await db.doc('posts/plan').get()).data();
    assert.ok(p.pollClosed && p.pollEventId && p.pollChoice === 1);
    const snap = await db.collection('events').where('series.first','==',p.pollEventId).get();
    assert.equal(snap.size,3);
    assert.ok(snap.docs.every(d=>d.data().circle==='trip' && d.data().rsvpCount===0));
  });
  await click('[data-tab=feed]');
  await click('[data-poll-event]');
  await find('.event-card').getByText('Dinner date').first().waitFor();
  await click('.mobile-nav [data-page=home]');
  await click('#weeklyCatchup summary');
  await find('#weekDetails').getByText('Where should we meet?').waitFor();
  assert.ok(!(await find('#weekDetails').innerText()).includes('Outside your circles'));
  await checkWidth();
  await capture('catchup');
  await click('#weekDetails [data-post=plan]');
  await find('[data-post-id=plan].post-card-target').waitFor();
  await click('[data-tab=albums]');
  await find('.album').waitFor();
  await click('.mobile-nav [data-page=home]');
  await find('#homePosts .home-row').first().waitFor();
  console.log('Circle albums, discussions, announcements, poll conversion, recurrence and weekly recap passed.');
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
