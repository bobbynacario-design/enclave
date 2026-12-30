// Delivers real pushes to sw.js in Chrome and taps them. No emulator needed.
// Dependency: playwright, with Chrome installed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '..');
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };

// Enclave shares its address with sibling apps, so serve one of those too.
const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  const file = path.join(root, pathname.replace('/enclave/', '/'));
  if (pathname === '/enclave/' || pathname === '/daybook/') {
    res.setHeader('Content-Type', 'text/html');
    return res.end('<title>' + pathname + '</title><body>');
  }
  if (!pathname.startsWith('/enclave/') || !file.startsWith(root + path.sep) || !fs.existsSync(file)) {
    res.statusCode = 404;
    return res.end();
  }
  res.setHeader('Content-Type', types[path.extname(file)] || 'application/octet-stream');
  res.end(fs.readFileSync(file));
});

async function run() {
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const context = await browser.newContext();
    await context.grantPermissions(['notifications'], { origin });
    const sibling = await context.newPage();
    await sibling.goto(origin + '/daybook/');
    const cdp = await context.newCDPSession(sibling);
    let registrationId = '';
    cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
      registrations.forEach(r => { if (r.scopeURL.endsWith('/enclave/')) registrationId = r.registrationId; });
    });
    await cdp.send('ServiceWorker.enable');

    const app = await context.newPage();
    await app.goto(origin + '/enclave/');
    // The worker index.html registers is the one push.js subscribes with.
    const script = await app.evaluate(async () => {
      await navigator.serviceWorker.register('./sw.js');
      const reg = await navigator.serviceWorker.ready;
      return reg.active.scriptURL;
    });
    assert.ok(script.endsWith('/enclave/sw.js'));
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');

    // Chrome can drop an alert from its list if asked for the list while still
    // showing it, so wait until it has been shown.
    await worker.evaluate(() => {
      const show = self.registration.showNotification.bind(self.registration);
      self.registration.showNotification = async (...args) => { await show(...args); self.shown = true; };
    });
    const push = async (params, page) => {
      await worker.evaluate(() => { self.shown = false; });
      await cdp.send('ServiceWorker.deliverPushMessage', { origin, registrationId, data: JSON.stringify({
        from: '1', notification: { title: 'Enclave', body: 'Ana added "Dinner" to Family' },
        data: { type: 'circle-event', page: page || 'events', params: JSON.stringify(params) },
        fcmOptions: { link: 'https://example.test/' }
      }) });
      for (let i = 0; i < 30; i++) {
        const shown = await worker.evaluate(async () => (self.shown ? await self.registration.getNotifications() : [])
          .map(n => ({ title: n.title, body: n.body, data: n.data })));
        if (shown.length) return shown;
        await new Promise(done => setTimeout(done, 100));
      }
      return [];
    };
    // Chrome won't let a script click a notification, so call the handler
    // with a stand-in event and record what it opens.
    const tap = () => worker.evaluate(async () => {
      let opened = '';
      self.clients.openWindow = async url => { opened = url; };
      const [notification] = await self.registration.getNotifications();
      const event = new NotificationEvent('notificationclick', { notification });
      let work;
      Object.defineProperty(event, 'waitUntil', { value: promise => { work = promise; } });
      self.dispatchEvent(event);
      await work.catch(() => {}); // focus() needs a real tap
      return { opened, left: (await self.registration.getNotifications()).length };
    });

    const params = { circle: 'family', eventId: 'dinner 1' };
    // Enclave closed, a sibling app open: open Enclave, not the sibling.
    await app.close();
    await worker.evaluate(async () => {
      const windows = () => self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      while ((await windows()).some(w => w.url.includes('/enclave/'))) await new Promise(done => setTimeout(done, 50));
    });
    let shown = await push(params);
    assert.equal(shown.length, 1, 'the push was not shown');
    assert.equal(shown[0].body, 'Ana added "Dinner" to Family');
    let result = await tap();
    assert.equal(result.opened, origin + '/enclave/?page=events&circle=family&eventId=dinner+1');
    assert.equal(result.left, 0);

    // Enclave open behind another app: that window is told where to go.
    const open = await context.newPage();
    await open.goto(origin + '/enclave/');
    await open.evaluate(() => {
      window.told = new Promise(done => navigator.serviceWorker.addEventListener('message', e => done(e.data)));
    });
    await worker.evaluate(() => {
      const matchAll = self.clients.matchAll.bind(self.clients);
      self.clients.matchAll = async options => (await matchAll(options)).map(w => ({
        url: w.url, focused: false, visibilityState: 'hidden',
        postMessage: data => w.postMessage(data), focus: async () => {}
      }));
    });
    shown = await push(params);
    assert.equal(shown.length, 1);
    result = await tap();
    assert.equal(result.opened, '');
    assert.deepEqual(await open.evaluate(() => window.told), { type: 'OPEN_PAGE', page: 'events', params });
    console.log('Push display and tap checks passed.');
  } finally { await browser.close(); server.close(); }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
