// What happens when Enclave opens: who is let in, who is signed out, and who
// is asked to try again because the check itself couldn't be made. Run against
// the local Firestore emulator only (see README). Uses its own project id, so
// it can run at the same time as the other tests.
// Dependencies: @firebase/rules-unit-testing, firebase, playwright, with Chrome.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { initializeTestEnvironment } = require('@firebase/rules-unit-testing');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const sdk = path.dirname(require.resolve('firebase/package.json'));
const projectId = 'demo-enclave-access';
const host = '127.0.0.1';
const port = 18391;
const origin = 'http://' + host + ':' + port;

const maya = { uid: 'maya', email: 'maya@example.test', displayName: 'Maya Lee', emailVerified: true };
const newcomer = { uid: 'ana', email: 'ana@example.test', displayName: 'Ana Cole', emailVerified: true };
const stranger = { uid: 'sam', email: 'sam@example.test', displayName: 'Sam Roe', emailVerified: true };
const noEmail = { uid: 'kit', email: null, displayName: 'Kit Moss', emailVerified: true };

// Stands in for Firebase Auth. The session is kept in localStorage, so a
// reload shows whether the member would really have to sign in again.
const authStub = `
  import {auth} from '${origin}/firebase.js';
  let changed = () => {};
  export function onAuthStateChanged(_, cb){changed = cb; cb(auth.currentUser)}
  export async function signOut(){
    localStorage.setItem('signedOut','1'); auth.currentUser = null; changed(null);
  }
  window.signOutElsewhere = signOut;
  export async function getRedirectResult(){}
  export class GoogleAuthProvider {}
  export const signInWithPopup=null,signInWithRedirect=null,
    signInWithEmailAndPassword=null,createUserWithEmailAndPassword=null,
    sendEmailVerification=null,sendPasswordResetEmail=null,updateProfile=null,reload=null;
`;

// The real Firestore SDK, except that reading a document can cut the connection
// straight afterwards, or be refused until the member's token is refreshed.
const firestoreStub = `
  import * as real from 'https://www.gstatic.com/firebasejs/9.23.0/firebase-firestore.js?real';
  export * from 'https://www.gstatic.com/firebasejs/9.23.0/firebase-firestore.js?real';
  export async function getDoc(ref){
    if (window.staleToken && ref.path.startsWith('allowlist/')) {
      throw Object.assign(new Error('Missing or insufficient permissions.'),{code:'permission-denied'});
    }
    const snap = await real.getDoc(ref);
    if (window.cutAfter && ref.path.startsWith(window.cutAfter)) {
      window.cutAfter = ''; await window.cutConnection();
    }
    return snap;
  }
`;

// Opens Enclave as `user` in its own browser profile. net.mode is 'up',
// 'down' (requests fail) or 'stalled' (requests never answer). `cutAfter` goes
// down once a document under that path has been read. `staleToken` is a token
// from before the email was verified; `refresh: 'fails'` can't replace it.
async function open(browser, user, { mode = 'up', verifiedToken = true, cutAfter = '', staleToken = false, refresh = '' } = {}) {
  const context = await browser.newContext({ viewport: { width: 375, height: 812 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const net = { mode, checks: 0 };
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.exposeFunction('cutConnection', () => { net.mode = 'down'; });
  await page.addInitScript(o => Object.assign(window, o), { cutAfter, staleToken, refresh, refreshes: 0 });
  const token = { sub: user.uid, email: user.email || undefined, email_verified: verifiedToken };
  await page.route('**/*', async route => {
    const u = new URL(route.request().url());
    const js = body => route.fulfill({ body, contentType: 'text/javascript', headers: { 'Access-Control-Allow-Origin': '*' } });
    if (u.origin === origin && u.pathname.startsWith('/google.firestore.')) {
      net.checks++;
      if (net.mode === 'down') return route.abort('internetdisconnected');
      if (net.mode === 'stalled') return;
      return route.continue();
    }
    if (u.hostname === 'www.gstatic.com') {
      const name = path.basename(u.pathname);
      if (name === 'firebase-auth.js') return js(authStub);
      if (name === 'firebase-messaging.js') return js('export async function getToken(){} export async function deleteToken(){}');
      if (name === 'firebase-firestore.js' && !u.search) return js(firestoreStub);
      return js(fs.readFileSync(path.join(sdk, name), 'utf8').replaceAll(/firebasejs\/[^/]+\//g, 'firebasejs/9.23.0/'));
    }
    if (u.origin !== origin) return route.fulfill({ body: '' });
    if (u.pathname === '/firebase.js') return js(`
      import {initializeApp} from 'https://www.gstatic.com/firebasejs/9.23.0/firebase-app.js';
      import {getFirestore,connectFirestoreEmulator} from 'https://www.gstatic.com/firebasejs/9.23.0/firebase-firestore.js';
      const app = initializeApp({projectId:'${projectId}',apiKey:'demo'});
      export const db = getFirestore(app);
      connectFirestoreEmulator(db,'${host}',${port},{mockUserToken:${JSON.stringify(token)}});
      export const auth = {currentUser: localStorage.getItem('signedOut') ? null : ${JSON.stringify(user)}};
      if (auth.currentUser) auth.currentUser.getIdToken = async () => {
        window.refreshes++;
        if (window.refresh === 'fails') throw Object.assign(new Error('offline'),{code:'auth/network-request-failed'});
        window.staleToken = false;
      };
      export const storage={},functions={},googleProvider={},messagingPromise=Promise.resolve(null);
    `);
    if (u.pathname === '/') return route.fulfill({ contentType: 'text/html', body: fs.readFileSync(path.join(root, 'index.html'), 'utf8').replace("if ('serviceWorker' in navigator)", 'if (false)') });
    const file = path.join(root, u.pathname);
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) return route.abort();
    return route.fulfill({ path: file });
  });
  await page.goto(origin + '/');
  return {
    page, net,
    find: selector => page.locator(selector),
    circles: () => page.evaluate(async () => (await import('/src/state.js')).state.circles),
    signedIn: () => page.evaluate(() => !localStorage.getItem('signedOut')),
    close: async () => { assert.deepEqual(errors, []); await context.close(); }
  };
}

const heldTitle = "Couldn't check your access";

// The member is kept signed in, told what happened and shown nothing private.
async function assertHeld(app) {
  await app.find('#accessRetryBtn, #googleSignInBtn, .shell').first().waitFor();
  assert.ok(await app.signedIn(), 'the member was signed out');
  assert.equal(await app.find('.shell').count(), 0, 'the app opened without a finished check');
  await app.find('h2').getByText(heldTitle).waitFor();
}

async function assertSignedOut(app, title) {
  await app.find('.login-error-title').getByText(title).waitFor();
  assert.equal(await app.signedIn(), false);
  assert.equal(await app.find('.shell').count(), 0);
  assert.equal(await app.find('#accessRetryBtn').count(), 0);
  await app.page.reload();
  await app.find('#googleSignInBtn').waitFor();
}

const checks = {
  async 'offline at open, then Try again'(browser) {
    const app = await open(browser, maya, { mode: 'down' });
    await assertHeld(app);
    if (process.env.ENCLAVE_SCREENSHOTS) {
      await app.page.screenshot({ path: path.join(process.env.ENCLAVE_SCREENSHOTS, 'access-check.png') });
    }
    // Still down: the same answer, and still signed in.
    const before = app.net.checks;
    await app.find('#accessRetryBtn').click();
    await app.page.waitForFunction(() => !document.getElementById('loading'));
    await assertHeld(app);
    assert.ok(app.net.checks > before, 'Try again did not check again');
    // A reload keeps the session too.
    await app.page.reload();
    await assertHeld(app);
    app.net.mode = 'up';
    await app.find('#accessRetryBtn').click();
    await app.find('.shell').waitFor();
    assert.ok(await app.signedIn());
    await app.close();
  },

  async 'back online by itself'(browser) {
    const app = await open(browser, maya, { mode: 'down' });
    await assertHeld(app);
    app.net.mode = 'up';
    await app.page.evaluate(() => window.dispatchEvent(new Event('online')));
    await app.find('.shell').waitFor();
    assert.ok(await app.signedIn());
    await app.close();
  },

  async 'connection that never answers'(browser) {
    const app = await open(browser, maya, { mode: 'stalled' });
    await assertHeld(app);
    await app.close();
  },

  async 'connection lost before the member record loads'(browser) {
    const app = await open(browser, maya, { cutAfter: 'allowlist/' });
    await assertHeld(app);
    app.net.mode = 'up';
    await app.find('#accessRetryBtn').click();
    await app.find('.shell').waitFor();
    assert.deepEqual(await app.circles(), ['family']);
    await app.close();
  },

  async 'connection lost on a first visit'(browser, record) {
    const app = await open(browser, newcomer, { cutAfter: 'allowlist/' });
    await assertHeld(app);
    app.net.mode = 'up';
    await app.find('#accessRetryBtn').click();
    await app.find('.shell').waitFor();
    assert.deepEqual((await record(newcomer.uid)).circles, ['family']);
    await app.close();
  },

  // Everything needed to open is loaded, so saving "last seen" can wait.
  async 'connection lost after the member record loads'(browser) {
    const app = await open(browser, maya, { cutAfter: 'users/' });
    await app.find('.shell').waitFor();
    assert.deepEqual(await app.circles(), ['family']);
    await app.close();
  },

  async 'email verified since the token was issued'(browser) {
    const app = await open(browser, maya, { staleToken: true });
    await app.find('.shell, #googleSignInBtn').first().waitFor();
    assert.ok(await app.signedIn(), 'the member was signed out');
    await app.find('.shell').waitFor();
    await app.close();
  },

  async 'offline while refreshing the token'(browser) {
    const app = await open(browser, maya, { staleToken: true, refresh: 'fails' });
    await assertHeld(app);
    await app.close();
  },

  async 'signing out from the retry screen'(browser) {
    const app = await open(browser, maya, { mode: 'down' });
    await assertHeld(app);
    await app.find('#accessSignOutBtn').click();
    await app.find('#googleSignInBtn').waitFor();
    assert.equal(await app.signedIn(), false);
    // Coming back online must not reopen a check for the member who left.
    app.net.mode = 'up';
    await app.page.evaluate(() => window.dispatchEvent(new Event('online')));
    await app.page.waitForTimeout(300);
    assert.equal(await app.find('#googleSignInBtn').count(), 1);
    await app.close();
  },

  async 'signed out in another tab while checking'(browser) {
    const app = await open(browser, maya, { mode: 'stalled' });
    await app.find('#loading').waitFor();
    await app.page.evaluate(() => window.signOutElsewhere());
    await app.find('#googleSignInBtn').waitFor();
    await app.page.waitForTimeout(11000); // Firestore gives up after 10 seconds
    assert.equal(await app.find('#googleSignInBtn').count(), 1);
    assert.equal(await app.find('#accessRetryBtn').count(), 0);
    await app.close();
  },

  async 'invited member'(browser) {
    const app = await open(browser, maya);
    await app.find('.shell').waitFor();
    assert.ok(await app.signedIn());
    await app.close();
  },

  async 'no invite'(browser) {
    const app = await open(browser, stranger);
    await assertSignedOut(app, 'No invite found');
    await app.close();
  },

  async 'no email'(browser) {
    const app = await open(browser, noEmail);
    await assertSignedOut(app, 'Email required');
    await app.close();
  },

  async 'refused by the rules'(browser) {
    const app = await open(browser, maya, { verifiedToken: false });
    await app.find('.login-error-title').waitFor();
    assert.equal(await app.page.evaluate(() => window.refreshes), 1, 'the token should be refreshed once');
    await assertSignedOut(app, "Couldn't verify access");
    await app.close();
  }
};

async function run() {
  const env = await initializeTestEnvironment({
    projectId, firestore: { host, port, rules: fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8') }
  });
  let browser;
  try {
    await env.clearFirestore();
    await env.withSecurityRulesDisabled(async context => {
      const db = context.firestore();
      for (const { email } of [maya, newcomer]) await db.doc('allowlist/' + email).set({ email, circles: ['family'] });
      await db.doc('users/maya').set({ uid: 'maya', name: 'Maya Lee', email: maya.email, circles: ['family'] });
    });
    const record = async uid => {
      let data;
      await env.withSecurityRulesDisabled(async c => { data = (await c.firestore().doc('users/' + uid).get()).data(); });
      return data || {};
    };
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    // Each has its own browser profile, so they can run side by side.
    const results = await Promise.allSettled(Object.values(checks).map(check => check(browser, record)));
    let failed = 0;
    Object.keys(checks).forEach((name, i) => {
      const { status, reason } = results[i];
      if (status === 'rejected') failed++;
      console.log((status === 'rejected' ? 'FAILED  ' : 'ok      ') + name +
        (reason ? ': ' + String(reason.message || reason).split('\n')[0] : ''));
    });
    assert.equal(failed, 0, failed + ' access checks failed');
    console.log('Access checks passed.');
  } finally {
    if (browser) await browser.close();
    await env.cleanup();
  }
}

run().catch(error => { console.error(error.message); process.exitCode = 1; });
