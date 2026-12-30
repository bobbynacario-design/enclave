// Enclave Service Worker

// v6: polls
const CACHE_NAME = 'enclave-shell-v8';

const PRECACHE_URLS = [
  './',
  './index.html',
  './offline.html',
  './style.css',
  './manifest.json',
  './app.js',
  './firebase.js',
  './icon-192.png',
  './icon-512.png',
  './src/state.js',
  './src/util/escape.js',
  './src/util/constants.js',
  './src/util/circles.js',
  './src/util/circles-api.js',
  './src/util/time.js',
  './src/util/log.js',
  './src/util/shell-bridge.js',
  './src/ui/toast.js',
  './src/ui/modals.js',
  './src/ui/onboarding.js',
  './src/ui/drivePicker.js',
  './src/auth/auth.js',
  './src/shell/routing.js',
  './src/shell/shell.js',
  './src/pages/home.js',
  './src/pages/collections.js',
  './src/util/planning.js',
  './src/pages/feed.js',
  './src/ui/photoAttach.js',
  './src/ui/poll.js',
  './src/util/push.js',
  './src/pages/members.js',
  './src/pages/events.js',
  './src/pages/messages.js',
  './src/pages/projects.js',
  './src/pages/notifications.js',
  './src/pages/resources.js',
  './src/pages/briefings.js',
  './src/pages/admin.js',
  './src/pages/circles.js'
];

// External origins that must never be intercepted
const BYPASS_ORIGINS = [
  'https://www.gstatic.com',
  'https://apis.google.com',
  'https://accounts.google.com',
  'https://firestore.googleapis.com',
  'https://firebasestorage.googleapis.com',
  'https://firebaseinstallations.googleapis.com',
  'https://identitytoolkit.googleapis.com',
  'https://securetoken.googleapis.com',
  'https://www.googleapis.com',
  'https://fonts.googleapis.com',
  'https://fonts.gstatic.com'
];

function shouldBypass(url) {
  return BYPASS_ORIGINS.some(origin => url.startsWith(origin));
}

// Same-origin JS and CSS — use network-first so app code never goes stale
function isAppCode(request) {
  const url = new URL(request.url);
  return url.origin === self.location.origin &&
    (request.destination === 'script' ||
     request.destination === 'style' ||
     url.pathname.endsWith('.js') ||
     url.pathname.endsWith('.css'));
}

// ─── Install: pre-cache app shell ─────────────────────────────────────────────
self.addEventListener('install', event => {
  // Do not skipWaiting here — the update toast in the page handles activation.
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => {
      return cache.addAll(PRECACHE_URLS);
    }).catch(err => {
      console.error('[SW] Pre-cache failed:', err);
    })
  );
});

// ─── Message: skip waiting on user request ─────────────────────────────────
self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

// ─── Activate: clean up old caches ────────────────────────────────────────────
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => {
      return Promise.all(
        keys
          // Only clean up THIS app's own old caches. caches is per-origin and shared
          // with sibling apps (pokerhq, bob) on github.io — never delete theirs.
          .filter(key => key.startsWith('enclave-shell-') && key !== CACHE_NAME)
          .map(key => {
            console.log('[SW] Deleting old cache:', key);
            return caches.delete(key);
          })
      );
    }).then(() => self.clients.claim())
  );
});

// ─── Push ──────────────────────────────────────────────────────────────────────
// Handled here, not in firebase-messaging-sw.js: only one worker can run per
// scope, and index.html registers this one on every load, so push
// subscriptions belong to it.

// Open Enclave windows. The origin is shared with sibling apps on github.io,
// so match on this app's own path.
function enclaveWindows() {
  return self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    .then(windows => windows.filter(w => w.url.startsWith(self.registration.scope)));
}

// The page a push is about, as sent by the sendNotificationPush function.
function pushTarget(data) {
  let params = {};
  try { params = JSON.parse(data.params || '{}') || {}; } catch (err) { /* open the page itself */ }
  const url = new URL(self.registration.scope);
  url.searchParams.set('page', data.page || 'home');
  Object.keys(params).forEach(key => url.searchParams.set(key, params[key]));
  return { url: url.href, page: data.page || 'home', params: params };
}

self.addEventListener('push', event => {
  let message = null;
  try { message = event.data.json(); } catch (err) { return; }
  if (!message || !message.notification) return;

  // Someone using Enclave already sees the badge. Safari withdraws push
  // permission from sites that receive a push without showing it, so it
  // always gets one.
  const agent = self.navigator.userAgent;
  const mustShow = /AppleWebKit/.test(agent) && !/Chrome|Chromium/.test(agent);

  event.waitUntil(enclaveWindows().then(windows => {
    if (!mustShow && windows.some(w => w.focused)) return;
    return self.registration.showNotification(message.notification.title || 'Enclave', {
      body: message.notification.body || '',
      icon: './icon-192.png',
      data: pushTarget(message.data || {})
    });
  }));
});

self.addEventListener('notificationclick', event => {
  const target = event.notification.data || pushTarget({});
  event.notification.close();
  event.waitUntil(enclaveWindows().then(windows => {
    const open = windows.find(w => w.visibilityState === 'visible') || windows[0];
    if (!open) return self.clients.openWindow(target.url);
    open.postMessage({ type: 'OPEN_PAGE', page: target.page, params: target.params });
    return open.focus();
  }));
});

// ─── Fetch ─────────────────────────────────────────────────────────────────────
self.addEventListener('fetch', event => {
  const { request } = event;
  const url = request.url;

  // Pass external Firebase/Google requests straight to network
  if (shouldBypass(url)) return;

  // Only handle GET requests
  if (request.method !== 'GET') return;

  // The page is asking what the server has now (see index.html), so a cached
  // copy won't do.
  if (request.cache === 'no-store') return;

  const isNavigation = request.mode === 'navigate';

  if (isNavigation) {
    // Network-first for HTML navigation requests; offline fallback
    event.respondWith(
      fetch(request).then(response => {
        const clone = response.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(request, clone));
        return response;
      }).catch(() => caches.match('./offline.html'))
    );
  } else if (isAppCode(request)) {
    // Network-first for same-origin JS/CSS — always fetch fresh, cache as backup
    event.respondWith(
      fetch(request).then(response => {
        if (response && response.status === 200) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(request, clone));
        }
        return response;
      }).catch(() => caches.match(request))
    );
  } else {
    // Cache-first for images, manifest, and other static media
    event.respondWith(
      caches.match(request).then(cached => {
        if (cached) return cached;
        return fetch(request).then(response => {
          if (!response || response.status !== 200 || response.type === 'opaque') {
            return response;
          }
          const clone = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(request, clone));
          return response;
        });
      })
    );
  }
});
