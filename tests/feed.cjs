// Loads more posts while others arrive and go. Run against the local Firestore
// emulator only (see README). Uses its own project id, so it can run at the
// same time as the other tests.
// Dependencies: @firebase/rules-unit-testing, firebase, playwright.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { initializeTestEnvironment } = require('@firebase/rules-unit-testing');
const { chromium } = require('playwright');
const { host, port, url, serve } = require('./serve.cjs');

const projectId = 'demo-enclave-feed';
const member = { uid: 'maya', name: 'Maya Lee', email: 'maya@example.test', circles: ['trip'] };
// The first 70 are a day old. Any after that arrive during the test.
const start = Date.now() - 86400000;
const id = n => 'p' + String(n).padStart(4, '0');
const post = n => ({ circle: 'trip', authorId: n % 5 ? 'lee' : 'maya', authorName: 'Member', body: 'Post ' + n,
  comments: [], reacts: [], isPinned: n === 3, timestamp: new Date(n <= 70 ? start + n * 1000 : Date.now() - 400 + n) });
// Newest first, as the feed shows them.
const range = (from, to) => Array.from({ length: from - to + 1 }, (_, i) => from - i);

async function run() {
  const env = await initializeTestEnvironment({
    projectId, firestore: { host, port, rules: fs.readFileSync(path.join(__dirname, '../firestore.rules'), 'utf8') }
  });
  let browser;
  try {
    await env.clearFirestore();
    const admin = work => env.withSecurityRulesDisabled(c => work(c.firestore()));
    const add = (from, to) => admin(async db => {
      const batch = db.batch();
      for (let n = from; n <= to; n++) batch.set(db.doc('posts/' + id(n)), post(n));
      await batch.commit();
    });
    await admin(async db => {
      const batch = db.batch();
      batch.set(db.doc('allowlist/' + member.email), member);
      batch.set(db.doc('users/maya'), member);
      batch.set(db.doc('users/lee'), { uid: 'lee', name: 'Alex Lee', circles: ['trip'] });
      batch.set(db.doc('circles/trip'), { name: 'Travel Crew', ownerId: 'maya' });
      await batch.commit();
    });
    await add(1, 70);

    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const page = await browser.newPage({ viewport: { width: 1380, height: 900 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(12000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await serve(page, projectId, member);

    const find = selector => page.locator(selector);
    const more = find('.load-more-btn');
    const shown = () => page.evaluate(() => [...document.querySelectorAll('#feedList [data-post-id]')]
      .map(card => Number(card.dataset.postId.slice(1))));
    const card = n => find('#feedList [data-post-id="' + id(n) + '"]');
    const count = n => page.waitForFunction(n =>
      document.querySelectorAll('#feedList [data-post-id]').length === n, n);
    const loadMore = async () => {
      const before = (await shown()).length;
      await more.click();
      await page.waitForFunction(n => document.querySelectorAll('#feedList [data-post-id]').length > n, before);
    };
    const network = on => page.evaluate(async on => {
      const { db } = await import('/firebase.js');
      const sdk = await import('https://www.gstatic.com/firebasejs/9.23.0/firebase-firestore.js');
      await (on ? sdk.enableNetwork(db) : sdk.disableNetwork(db));
    }, on);

    // New posts push others off the live page, and those stay in place.
    await page.goto(url + '?page=feed');
    await count(20);
    assert.deepEqual(await shown(), range(70, 51));
    await loadMore();
    assert.deepEqual(await shown(), range(70, 31));
    await add(71, 71);
    await card(71).waitFor();
    assert.deepEqual(await shown(), range(71, 31));
    await add(72, 74);
    await card(74).waitFor();
    assert.deepEqual(await shown(), range(74, 31));

    // The rest follow on from there. At the end the button goes, and stays gone.
    await loadMore();
    assert.deepEqual(await shown(), range(74, 11));
    await loadMore();
    assert.deepEqual(await shown(), [3, ...range(74, 1).filter(n => n !== 3)]);   // the pinned post floats up
    assert.equal(await more.count(), 0);
    await admin(db => db.doc('posts/' + id(74)).update({ body: 'Post 74 edited' }));
    await card(74).getByText('Post 74 edited').waitFor();
    assert.equal(await more.count(), 0);

    // Deleted posts go, on the live page and beyond it. Without 73, post 54 is
    // back on the live page, and then goes too.
    for (const n of [73, 54]) {
      await admin(db => db.doc('posts/' + id(n)).delete());
      await card(n).waitFor({ state: 'detached' });
    }
    for (const n of [55, 10]) {
      await card(n).locator('[data-delete-post]').click();
      await find('.dialog-card').getByText('Delete', { exact: true }).click();
      await card(n).waitFor({ state: 'detached' });
    }
    assert.deepEqual(await shown(), [3, ...range(74, 1).filter(n => ![3, 10, 54, 55, 73].includes(n))]);

    // Someone who opened one older post misses nothing between it and the live page.
    await page.goto(url + '?page=feed&postId=' + id(20));
    await count(21);
    await add(75, 76);
    await card(76).waitFor();
    await loadMore();
    let now = await shown();
    const left = n => ![3, 10, 54, 55, 73].includes(n);
    assert.deepEqual(now, [20, ...range(76, now.at(-1)).filter(n => n !== 20 && left(n))]);

    // Another part of the page already holds a new post and a very old one, as
    // pinned posts can. The feed doesn't take what's between them as loaded.
    await page.goto(url + '?page=home');
    await find('#homePosts .home-row').first().waitFor();
    await page.evaluate(async ids => {
      const { db } = await import('/firebase.js');
      const sdk = await import('https://www.gstatic.com/firebasejs/9.23.0/firebase-firestore.js');
      await Promise.all(ids.map(id => new Promise(done => sdk.onSnapshot(sdk.doc(db, 'posts', id), done))));
      window.enclaveGoCircle('trip');
    }, [id(76), id(3)]);
    await page.waitForFunction(id => document.querySelector('[data-post-id="' + id + '"]'), id(70));
    await loadMore();
    now = await shown();
    assert.deepEqual(now, range(76, now.at(-1)).filter(left));

    // Offline, loading more says so and can be tried again.
    await network(false);
    await more.click();
    await find('.toast').getByText('Failed to load more posts').waitFor();
    assert.ok(await more.isEnabled());
    assert.deepEqual(await shown(), now);

    // More arrive than one page holds: it starts again from them, with no hole.
    await add(77, 101);
    await network(true);
    await card(101).waitFor();
    await page.waitForFunction(first => !document.querySelector('[data-post-id="' + first + '"]'), id(31));
    assert.deepEqual(await shown(), range(101, 82));
    await loadMore();
    now = await shown();
    assert.deepEqual(now, range(101, now.at(-1)).filter(left));

    // Your own new post shows at once and nothing falls off the end.
    await find('#composeBody').fill('Post by me');
    await find('#composeSubmit').click();
    await find('#feedList').getByText('Post by me').waitFor();
    await page.waitForFunction(() => !/uploading|posting/i.test(document.getElementById('composeSubmit').textContent));
    assert.deepEqual((await shown()).slice(1), now);

    assert.deepEqual(errors, []);
    console.log('Feed checks passed');
  } finally {
    if (browser) await browser.close();
    await env.cleanup();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
