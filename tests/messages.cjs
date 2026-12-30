// Opens, scrolls and sends in long chats in Chrome. Run against the local
// Firestore emulator only (see README). Uses its own project id, so it can run
// at the same time as the other tests.
// Dependencies: @firebase/rules-unit-testing, firebase, playwright.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { initializeTestEnvironment } = require('@firebase/rules-unit-testing');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const projectId = 'demo-enclave-messages';
const host = '127.0.0.1';
const port = 18391;
const url = 'http://' + host + ':' + port + '/';
const member = { uid: 'maya', name: 'Maya Lee', email: 'maya@example.test', circles: ['trip'] };
const people = { lee: 'Alex Lee', kim: 'Kim Tan', noa: 'Noa Cruz' };
// The first 251 span about five days. Any after that arrive during the test.
const start = Date.now() - 260 * 1800000;
const numbered = n => ({ authorId: n % 3 ? 'lee' : 'maya', body: 'Message ' + n + ' ' + 'and more '.repeat(n % 7),
  createdAt: new Date(n <= 251 ? start + n * 1800000 : Date.now() - 400 + n) });

async function run() {
  const env = await initializeTestEnvironment({
    projectId, firestore: { host, port, rules: fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8') }
  });
  let browser;
  try {
    await env.clearFirestore();
    const admin = work => env.withSecurityRulesDisabled(c => work(c.firestore()));
    const read = async ref => {
      let data;
      await admin(async db => { data = (await db.doc(ref).get()).data(); });
      return data;
    };
    const chat = 'conversations/lee__maya';
    const addLee = (from, to) => admin(async db => {
      const batch = db.batch();
      for (let n = from; n <= to; n++) batch.set(db.doc(chat + '/messages/n' + String(n).padStart(4, '0')), numbered(n));
      await batch.commit();
    });
    await admin(async db => {
      const batch = db.batch();
      batch.set(db.doc('allowlist/' + member.email), member);
      batch.set(db.doc('users/maya'), member);
      Object.entries(people).forEach(([uid, name]) => batch.set(db.doc('users/' + uid), { uid, name, circles: ['trip'] }));
      batch.set(db.doc('circles/trip'), { name: 'Travel Crew', ownerId: 'maya' });
      batch.set(db.doc(chat), { members: ['lee', 'maya'], updatedAt: new Date(start), lastMessage: 'Earlier',
        unreadCount: { maya: 0, lee: 0 } });
      batch.set(db.doc('conversations/kim__maya'), { members: ['kim', 'maya'], updatedAt: new Date(), lastMessage: 'Hello from Kim',
        unreadCount: { maya: 1, kim: 0 } });
      batch.set(db.doc('conversations/kim__maya/messages/a'), { authorId: 'kim', body: 'Hello from Kim', createdAt: new Date() });
      await batch.commit();
    });
    await addLee(1, 250);

    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const page = await browser.newPage({ viewport: { width: 1380, height: 900 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(12000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await serve(page);
    // Every state the chat pane passes through, however briefly.
    await page.addInitScript(() => {
      window.seen = [];
      new MutationObserver(() => {
        const list = document.getElementById('messagesThreadList');
        if (!list) return;
        const rows = list.querySelectorAll('[data-message-id]').length;
        const now = rows ? rows + ' messages' : list.textContent.trim().slice(0, 40);
        if (window.seen.at(-1) !== now) window.seen.push(now);
      }).observe(document, { childList: true, subtree: true });
    });

    const find = selector => page.locator(selector);
    const older = find('#loadOlderMessagesBtn');
    const input = find('#messagesComposeInput');
    const rows = n => page.waitForFunction(n => document.querySelectorAll('[data-message-id]').length === n, n);
    const seen = () => page.evaluate(() => window.seen.splice(0));
    // Which messages are on the page and on screen, and where the reader is.
    const view = () => page.evaluate(() => {
      const list = document.getElementById('messagesThreadList');
      const box = list.getBoundingClientRect();
      const composer = document.getElementById('messagesComposer').getBoundingClientRect();
      const all = [...list.querySelectorAll('[data-message-id]')];
      const shown = all.filter(r => { const b = r.getBoundingClientRect(); return b.bottom > box.top && b.top < box.bottom; });
      const number = r => Number(r.querySelector('.message-bubble-body').textContent.match(/^Message (\d+)/)?.[1]);
      return { numbers: all.map(number), first: number(shown[0]), last: number(shown.at(-1)),
        lastText: shown.at(-1).textContent,
        atEnd: list.scrollHeight - list.scrollTop - list.clientHeight < 2,
        composerInView: composer.top > 0 && composer.bottom <= innerHeight,
        pageScrolls: document.documentElement.scrollHeight > innerHeight + 1 };
    });
    const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

    // A long chat opens at its newest message, and never claims to be empty.
    await page.goto(url + '?page=messages&peer=lee');
    await rows(100);
    let now = await view();
    assert.deepEqual(now.numbers, range(151, 250));
    assert.equal(now.last, 250);
    assert.ok(now.atEnd && now.composerInView && !now.pageScrolls, JSON.stringify(now));
    assert.deepEqual(await seen(), ['Loading messages…', '100 messages']);

    // Older messages load above the reader, who stays where they were.
    await find('#messagesThreadList').evaluate(list => { list.scrollTop = 0; });
    assert.equal((await view()).first, 151);
    // Where one message sits on screen, to the pixel.
    const place = id => page.evaluate(id => Math.round(document.querySelector('[data-message-id="' + id + '"]')
      .getBoundingClientRect().top), id);
    const before = await place('n0151');
    assert.equal(await older.evaluate(button => {
      button.click();
      return document.getElementById('loadOlderMessagesBtn').textContent;
    }), 'Loading...');
    await rows(200);
    assert.equal(await place('n0151'), before);
    assert.equal(await older.textContent(), 'Load older messages');

    // New messages and typing leave a reader of old ones alone. Typing doesn't redraw.
    await addLee(251, 251);
    await rows(201);
    assert.equal(await place('n0151'), before);
    assert.deepEqual((await view()).numbers, range(51, 251));
    await page.evaluate(() => { document.querySelector('[data-message-id]').sameNode = true; });
    await admin(db => db.doc(chat).update({ 'typing.lee': new Date() }));
    await find('#messagesThreadSubtitle').getByText('typing…').waitFor();
    await input.pressSequentially('Draft');
    await page.waitForTimeout(400);
    assert.ok(await page.evaluate(() => document.querySelector('[data-message-id]').sameNode));
    assert.equal(await place('n0151'), before);

    // The rest loads once each and in order.
    await older.click();
    await rows(251);
    assert.deepEqual((await view()).numbers, range(1, 251));
    assert.equal(await older.count(), 0);

    // Sending shows the message at once, at the end, and frees the box.
    await input.fill('Message 252');
    await input.press('Enter');
    await rows(252);
    assert.deepEqual([await input.inputValue(), await input.isEnabled()], ['', true]);
    now = await view();
    assert.ok(now.last === 252 && now.atEnd && now.lastText.includes('Sending…'), JSON.stringify(now));
    await page.waitForFunction(() => !document.getElementById('messagesThreadList').textContent.includes('Sending…'));
    let saved = await read(chat);
    assert.deepEqual([saved.lastMessage, saved.lastSenderId, saved.unreadCount.lee, saved.typing.maya],
      ['Message 252', 'maya', 1, undefined]);

    // A refused message leaves no trace and gives the text back.
    const long = 'x'.repeat(2001);
    await input.evaluate(el => el.removeAttribute('maxlength'));
    await input.fill(long);
    await input.press('Enter');
    await find('.toast').getByText('Your text is back in the box').waitFor();
    assert.equal(await input.inputValue(), long);
    await rows(252);
    saved = await read(chat);
    assert.deepEqual([saved.lastMessage, saved.unreadCount.lee], ['Message 252', 1]);
    await input.fill('');

    // Each chat shows its own messages, and one already loaded comes back at once.
    await seen();
    await find('[data-open-message="kim"]').click();
    await rows(1);
    await find('#messagesThreadList').getByText('Hello from Kim').waitFor();
    await page.waitForFunction(() => !document.querySelector('[data-open-message="kim"].unread'));
    assert.deepEqual(await seen(), ['Loading messages…', '1 messages']);
    await find('[data-open-message="lee"]').click();
    await rows(252);
    assert.ok((await view()).atEnd);
    assert.deepEqual(await seen(), ['252 messages']);

    // Someone new: an empty chat, then a first message.
    await find('[data-open-message="noa"]').click();
    await find('#messagesThreadList').getByText('No messages yet').waitFor();
    await input.fill('First hello');
    await input.press('Enter');
    await rows(1);
    await page.waitForFunction(() => !document.getElementById('messagesThreadList').textContent.includes('Sending…'));
    saved = await read('conversations/maya__noa');
    assert.deepEqual([saved.members, saved.lastMessage, saved.unreadCount], [['maya', 'noa'], 'First hello', { maya: 0, noa: 1 }]);

    // Back from a long spell offline, with a message waiting to go. More arrived
    // than one page holds, so it starts from the newest page, with no hole in it.
    await find('[data-open-message="lee"]').click();
    await rows(252);
    const network = on => page.evaluate(async on => {
      const { db } = await import('/firebase.js');
      const sdk = await import('https://www.gstatic.com/firebasejs/9.23.0/firebase-firestore.js');
      await (on ? sdk.enableNetwork(db) : sdk.disableNetwork(db));
    }, on);
    await network(false);
    await input.fill('Message 373');
    await input.press('Enter');
    await rows(253);
    assert.ok((await view()).lastText.includes('Sending…'));
    await addLee(253, 372);
    await network(true);
    await page.waitForFunction(() => {
      const list = document.getElementById('messagesThreadList');
      return list.textContent.includes('Message 372') && !list.textContent.includes('Sending…');
    });
    now = await view();
    assert.deepEqual(now.numbers.slice(-100), range(274, 373));
    assert.deepEqual(now.numbers, range(now.numbers[0], 373));
    await older.click();
    await page.waitForFunction(n => document.querySelectorAll('[data-message-id]').length > n, now.numbers.length);
    now = await view();
    assert.deepEqual(now.numbers, range(now.numbers[0], 373));

    // On a phone the list comes first, and nothing is read until its chat is open.
    await admin(db => db.doc('conversations/kim__maya').update({ 'unreadCount.maya': 1, updatedAt: new Date(Date.now() + 60000) }));
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto(url + '?page=home');
    await find('.mobile-nav [data-page="messages"]').click();
    await find('[data-open-message="kim"].unread').waitFor();
    await page.waitForTimeout(500);
    assert.equal((await read('conversations/kim__maya')).unreadCount.maya, 1);
    assert.ok(!await find('#messagesThreadList').isVisible());
    await find('[data-open-message="kim"]').click();
    await find('#messagesThreadList').getByText('Hello from Kim').waitFor();
    await page.waitForFunction(() => !document.querySelector('[data-open-message="kim"].unread'));
    await find('#messagesBackBtn').click();
    for (const [width, height] of [[375, 812], [320, 568], [812, 375], [800, 1000]]) {
      await page.setViewportSize({ width, height });
      await find('[data-open-message="lee"]').click();
      await rows(100);
      now = await view();
      assert.ok(now.last === 373 && now.atEnd, JSON.stringify([width, now]));
      assert.ok(height < 560 || (now.composerInView && !now.pageScrolls), JSON.stringify([width, now]));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (width <= 720 && height >= 560) assert.ok(await page.evaluate(() =>
        document.getElementById('messagesComposer').getBoundingClientRect().bottom <=
        document.querySelector('.mobile-nav').getBoundingClientRect().top));
      if (process.env.ENCLAVE_SCREENSHOTS) {
        await page.screenshot({ path: path.join(process.env.ENCLAVE_SCREENSHOTS, 'chat-' + width + '.png') });
      }
      await find('#messagesBackBtn').click();
    }
    assert.deepEqual(errors, []);
    console.log('Messages checks passed');
  } finally {
    if (browser) await browser.close();
    await env.cleanup();
  }
}

// The real app and SDK files. Only sign-in and the Firebase setup are stand-ins.
async function serve(page) {
  const sdk = path.dirname(require.resolve('firebase/package.json'));
  const token = JSON.stringify({ sub: member.uid, email: member.email, email_verified: true });
  const user = JSON.stringify({ uid: member.uid, email: member.email, displayName: member.name, emailVerified: true });
  const base = 'https://www.gstatic.com/firebasejs/9.23.0/';
  await page.route('**/*', async route => {
    const u = new URL(route.request().url());
    const js = body => route.fulfill({ body, contentType: 'text/javascript', headers: { 'Access-Control-Allow-Origin': '*' } });
    if (u.hostname === host && (u.pathname.startsWith('/google.firestore.') || u.pathname.startsWith('/v1/projects/'))) {
      await new Promise(done => setTimeout(done, 80));   // long enough to see what shows while loading
      return route.continue().catch(() => {});
    }
    if (u.hostname === 'www.gstatic.com') {
      const name = path.basename(u.pathname);
      if (name === 'firebase-auth.js') return js(`
        export function onAuthStateChanged(auth, cb){cb(auth.currentUser)}
        export async function getRedirectResult(){}
        export class GoogleAuthProvider {}
        export async function signOut(){}
        export const signInWithPopup=null,signInWithRedirect=null,
          signInWithEmailAndPassword=null,createUserWithEmailAndPassword=null,
          sendEmailVerification=null,sendPasswordResetEmail=null,updateProfile=null,reload=null;
      `);
      if (name === 'firebase-messaging.js') return js('export async function getToken(){} export async function deleteToken(){}');
      return js(fs.readFileSync(path.join(sdk, name), 'utf8').replaceAll(/firebasejs\/[^/]+\//g, 'firebasejs/9.23.0/'));
    }
    if (u.origin !== new URL(url).origin) return route.fulfill({ body: '' });
    if (u.pathname === '/firebase.js') return js(`
      import {initializeApp} from '${base}firebase-app.js';
      import {getFirestore,connectFirestoreEmulator} from '${base}firebase-firestore.js';
      import {getStorage} from '${base}firebase-storage.js';
      const app = initializeApp({projectId:'${projectId}',apiKey:'demo',storageBucket:'${projectId}.appspot.com'});
      export const db = getFirestore(app);
      export const storage = getStorage(app);
      connectFirestoreEmulator(db,'${host}',${port},{mockUserToken:${token}});
      export const auth={currentUser:${user}},functions={},googleProvider={},messagingPromise=Promise.resolve(null);
    `);
    if (u.pathname === '/') return route.fulfill({ contentType: 'text/html',
      body: fs.readFileSync(path.join(root, 'index.html'), 'utf8').replace("if ('serviceWorker' in navigator)", 'if (false)') });
    const file = path.join(root, u.pathname);
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) return route.abort();
    return route.fulfill({ path: file });
  });
}

run().catch(error => { console.error(error); process.exitCode = 1; });
