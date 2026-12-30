// Publishes releases while Enclave is open and refreshes into them, with the
// real sw.js and the caching GitHub Pages uses. No emulator needed.
// Dependencies: firebase, playwright, with Chrome installed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const sdk = path.dirname(require.resolve('firebase/package.json'));
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json' };
const firstRelease = Number(/ASSET_VERSION = 'v(\d+)'/.exec(fs.readFileSync(path.join(root, 'src/util/constants.js'), 'utf8'))[1]);
const site = { release: firstRelease, worker: 1, down: false };

// Signed out, so the login page is as far as it goes. The prompt sits outside it.
const stubs = {
  '/sdk/firebase-auth.js': `
    export function onAuthStateChanged(auth, cb){cb(null)}
    export async function getRedirectResult(){}
    export class GoogleAuthProvider {}
    export async function signOut(){}
    export const signInWithPopup=null,signInWithRedirect=null,
      signInWithEmailAndPassword=null,createUserWithEmailAndPassword=null,
      sendEmailVerification=null,sendPasswordResetEmail=null,updateProfile=null,reload=null;`,
  '/enclave/firebase.js': `
    export const auth={},db={},storage={},functions={},googleProvider={},messagingPromise=Promise.resolve(null);`
};

function read(pathname) {
  if (stubs[pathname]) return stubs[pathname];
  if (pathname.startsWith('/sdk/')) return fs.readFileSync(path.join(sdk, path.basename(pathname)), 'utf8');
  const file = path.join(root, pathname === '/enclave/' ? 'index.html' : pathname.replace('/enclave/', ''));
  if (!pathname.startsWith('/enclave/') || !file.startsWith(root + path.sep) || !fs.existsSync(file)) return null;
  if (!types[path.extname(file)]) return fs.readFileSync(file);
  const text = fs.readFileSync(file, 'utf8');
  if (pathname === '/enclave/sw.js') return text + '\n// worker ' + site.worker;
  if (file.endsWith('index.html')) return text.replaceAll('?v=' + firstRelease, '?v=' + site.release);
  if (!file.endsWith('.js')) return text;
  // Each script notes which release it came from.
  return text.replace("ASSET_VERSION = 'v" + firstRelease + "'", "ASSET_VERSION = 'v" + site.release + "'") +
    '\n;(globalThis.ran ??= {})["' + pathname + '"] = ' + site.release + ';';
}

const server = http.createServer((req, res) => {
  if (site.down) return req.socket.destroy();
  const { pathname } = new URL(req.url, 'http://localhost');
  let body = read(pathname);
  if (body === null) { res.statusCode = 404; return res.end(); }
  if (typeof body === 'string') body = body.replaceAll(/https:\/\/www\.gstatic\.com\/firebasejs\/[^/]+\//g, '/sdk/');
  res.setHeader('Content-Type', types[path.extname(pathname) || '.html'] || 'application/octet-stream');
  res.setHeader('Cache-Control', 'max-age=600');
  res.end(body);
});

async function run() {
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const url = 'http://127.0.0.1:' + server.address().port + '/enclave/';
  // Nothing but the test server can be reached.
  const browser = await chromium.launch({ channel: 'chrome', headless: true,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1'] });
  const errors = [];
  const open = async () => {
    const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', e => errors.push(e.message));
    return page;
  };
  try {
    const page = await open();
    // Lets the test say ten minutes have gone by.
    await page.addInitScript(() => { const now = Date.now; window.later = 0; Date.now = () => now() + window.later; });
    const banner = page.locator('#swUpdateBanner');
    const ready = () => page.waitForFunction(() => document.getElementById('googleSignInBtn') &&
      navigator.serviceWorker.controller && document.readyState === 'complete');
    const releases = () => page.evaluate(() => [...new Set(Object.values(window.ran))]);
    const comeBack = () => page.evaluate(() => { window.later += 600000; document.dispatchEvent(new Event('visibilitychange')); });
    const refresh = async () => {
      await page.evaluate(() => { window.before = true; });
      await page.locator('#swUpdateBtn').click();
      await page.waitForFunction(() => !window.before);
      await ready();
    };
    const quiet = async () => {
      await page.waitForTimeout(1200);
      assert.equal(await banner.isVisible(), false, 'the prompt showed with nothing new');
    };

    // On the latest release there is nothing to say, on opening or coming back.
    await page.goto(url);
    await ready();
    await quiet();
    await comeBack();
    await quiet();

    // A release that leaves sw.js alone, as most do. Someone coming back is told,
    // and one press brings all of it, though the browser may reuse files for ten minutes.
    site.release++;
    await comeBack();
    await banner.waitFor();
    await refresh();
    assert.deepEqual(await releases(), [site.release], 'the refresh mixed two releases');
    await quiet();

    // A release that changes sw.js too: still one prompt and one press.
    site.release++;
    site.worker++;
    await comeBack();
    await banner.waitFor();
    await refresh();
    assert.deepEqual(await releases(), [site.release]);
    assert.ok(await page.evaluate(async () => !(await navigator.serviceWorker.getRegistration()).waiting));
    await quiet();

    // Later puts it away until there is something newer.
    site.release++;
    await comeBack();
    await banner.waitFor();
    await page.locator('#swUpdateLater').click();
    assert.equal(await banner.isVisible(), false);
    await comeBack();
    await quiet();
    site.release++;
    await comeBack();
    await banner.waitFor();

    // Without a connection it says so and leaves the page alone.
    site.down = true;
    await page.evaluate(() => { window.before = true; });
    await page.locator('#swUpdateBtn').click();
    await banner.getByText('Check your connection').waitFor();
    assert.ok(await page.evaluate(() => window.before));
    site.down = false;
    await refresh();
    assert.deepEqual(await releases(), [site.release]);
    await quiet();

    // Opened from files the browser kept, just after a release: told straight away.
    site.release++;
    await page.goto(url + '?page=home');
    await banner.waitFor();
    await refresh();
    assert.deepEqual(await releases(), [site.release]);

    // Left open and on screen, it finds out by itself.
    const left = await open();
    await left.clock.install();
    await left.goto(url);
    await left.waitForFunction(() => document.getElementById('googleSignInBtn') && navigator.serviceWorker.controller);
    await left.waitForTimeout(1200);   // a first visit reloads once, when the worker takes over
    assert.equal(await left.locator('#swUpdateBanner').isVisible(), false);
    site.release++;
    await left.clock.fastForward('10:00');
    await left.locator('#swUpdateBanner').waitFor();

    assert.deepEqual(errors, []);
    console.log('Update prompt checks passed.');
  } finally { await browser.close(); server.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
