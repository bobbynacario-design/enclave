// Serves Enclave to a Playwright page for messages.cjs and feed.cjs: the real app
// and SDK files, with Firestore on the local emulator. Only sign-in and the
// Firebase setup are stand-ins.
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const host = '127.0.0.1';
const port = 18391;
const url = 'http://' + host + ':' + port + '/';

async function serve(page, projectId, member) {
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

module.exports = { host, port, url, serve };
