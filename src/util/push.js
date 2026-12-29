// Push notification utilities. Wraps FCM token registration
// and Firestore token storage.

import {
  getToken,
  deleteToken
} from 'https://www.gstatic.com/firebasejs/9.23.0/firebase-messaging.js';

import {
  doc,
  updateDoc,
  arrayUnion,
  arrayRemove
} from 'https://www.gstatic.com/firebasejs/9.23.0/firebase-firestore.js';

import { db, messagingPromise } from '../../firebase.js';
import { state } from '../state.js';
import { logError } from './log.js';
import { showToast } from '../ui/toast.js';

var VAPID_KEY = 'BISFf7BoZ7wV4j_OhBr76JICT9MgvEBT5PzDXQFzDnzw7Hxw7-5bUyVx1nq3NSOBdSx5eR96zfoap_ZPovJIoYg';

// The app's own service worker (sw.js, registered by index.html) also
// receives pushes. FCM by default looks for its own worker at the origin
// root, so pass this registration to getToken.
var registerFcmSw = async function() {
  if (!('serviceWorker' in navigator)) return null;
  try {
    await navigator.serviceWorker.register('./sw.js');
    return await navigator.serviceWorker.ready;
  } catch (err) {
    logError('FCM SW register failed', err);
    return null;
  }
};

// This device's push subscription, or null. The browser keeps granting
// permission after Disable or a sign-out, so only this says pushes are on.
var getSubscription = async function() {
  if (!('serviceWorker' in navigator)) return null;
  var reg = await navigator.serviceWorker.getRegistration();
  return reg && reg.pushManager ? reg.pushManager.getSubscription() : null;
};

// Returns the current push state for this device:
//   'unsupported' — browser cannot do push
//   'denied'      — user previously denied permission
//   'on'          — registered for pushes
//   'off'         — not registered; can be enabled
export var getPushSupport = async function() {
  var messaging = await messagingPromise;
  if (!messaging) return 'unsupported';
  if (!('Notification' in window)) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  try {
    return Notification.permission === 'granted' && await getSubscription() ? 'on' : 'off';
  } catch (err) {
    logError('Could not read push state', err);
    return 'off';
  }
};

// Remembers, for this person on this device, that they don't want alerts, so
// Home stops offering them. Turning alerts on forgets it, so Home can offer
// them again if signing out later stops them.
var declinedKey = function() {
  return 'enclave_alerts_declined_' + (state.user ? state.user.uid : '');
};

export var setAlertsDeclined = function(declined) {
  try {
    if (declined) localStorage.setItem(declinedKey(), '1');
    else localStorage.removeItem(declinedKey());
  } catch (err) {}
};

// iPhones and iPads only allow pushes when Enclave is opened from the Home
// Screen, from iOS 16.4 on. CompressionStream arrived in that same version,
// so it rules out older ones. iPads can call themselves Macs, but Macs have
// no touch screen.
var needsHomeScreen = function() {
  var isApple = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  return isApple && !navigator.standalone && 'CompressionStream' in window;
};

// What Home should offer someone who isn't getting alerts on this device:
//   'turn-on'     — they can be turned on right here
//   'home-screen' — Enclave has to be added to the Home Screen first
//   ''            — nothing: they're on, blocked, impossible or turned down
export var getAlertsOffer = async function() {
  try {
    if (localStorage.getItem(declinedKey())) return '';
  } catch (err) {}
  var support = await getPushSupport();
  if (support === 'off') return 'turn-on';
  return support === 'unsupported' && needsHomeScreen() ? 'home-screen' : '';
};

// Request permission, get FCM token, save to user doc.
// Returns true on success, false on failure or denial.
export var enablePush = async function() {
  var messaging = await messagingPromise;
  if (!messaging) {
    showToast('Push notifications are not supported in this browser.', 'error');
    return false;
  }
  if (!state.user || !state.user.uid) {
    showToast('Sign in first.', 'error');
    return false;
  }

  try {
    // Request browser permission
    var permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      showToast('Notification permission denied.', 'error');
      return false;
    }

    // Ensure FCM service worker is registered before requesting token
    var swReg = await registerFcmSw();
    if (!swReg) {
      showToast('Could not register notification handler.', 'error');
      return false;
    }
    // Get the FCM token. This also registers with FCM servers.
    var token = await getToken(messaging, {
      vapidKey: VAPID_KEY,
      serviceWorkerRegistration: swReg
    });
    if (!token) {
      showToast('Could not generate notification token.', 'error');
      return false;
    }

    // Save token to user doc (arrayUnion is idempotent)
    var userRef = doc(db, 'users', state.user.uid);
    await updateDoc(userRef, {
      fcmTokens: arrayUnion(token)
    });

    setAlertsDeclined(false);
    showToast('Notifications enabled.', 'success');
    return true;
  } catch (err) {
    logError('enablePush failed', err);
    showToast('Failed to enable notifications. ' + (err.message || ''), 'error');
    return false;
  }
};

// Delete current token, remove from user doc.
export var disablePush = async function() {
  var messaging = await messagingPromise;
  if (!messaging) return false;
  if (!state.user || !state.user.uid) return false;

  try {
    // Get current token (may already be expired/missing)
    var currentToken = null;
    try {
      var swReg = await registerFcmSw();
      currentToken = await getToken(messaging, {
        vapidKey: VAPID_KEY,
        serviceWorkerRegistration: swReg
      });
    } catch (err) {
      // Token already gone — fine, proceed
    }

    if (currentToken) {
      // Tell FCM to forget this token
      await deleteToken(messaging);
      // Remove from user doc
      var userRef = doc(db, 'users', state.user.uid);
      await updateDoc(userRef, {
        fcmTokens: arrayRemove(currentToken)
      });
    }

    setAlertsDeclined(true);
    showToast('Notifications disabled.', 'success');
    return true;
  } catch (err) {
    logError('disablePush failed', err);
    showToast('Failed to disable notifications.', 'error');
    return false;
  }
};

// Stops pushes to this device when someone signs out, so it can't keep
// showing their circles' news. Dropping the browser's own subscription works
// offline too; sendNotificationPush removes the dead token from their
// profile the next time it's used.
export var releasePushDevice = async function() {
  try {
    var subscription = await getSubscription();
    if (subscription) await subscription.unsubscribe();
  } catch (err) {
    logError('Could not stop pushes on this device', err);
  }
};
