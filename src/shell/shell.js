// Shell render and presence module

import {
  doc,
  getDoc,
  collection,
  query,
  where,
  orderBy,
  limit,
  onSnapshot,
  updateDoc,
  serverTimestamp,
  Timestamp
} from 'https://www.gstatic.com/firebasejs/9.23.0/firebase-firestore.js';

import { db } from '../../firebase.js';

import { state, shellState, projectsState, feedState, eventsState, circlesState } from '../state.js';

import { escapeHTML, escapeAttr } from '../util/escape.js';

import {
  getInitials,
  circleLabel,
  getVisibleCircles,
  listVisibleCircles,
  normalizeCircles,
  setCircleDirectory
} from '../util/circles.js';

import { ASSET_VERSION, ENCLAVE_CONTACT_EMAIL } from '../util/constants.js';

import { logError } from '../util/log.js';

import {
  handleSignIn,
  handleSignOut,
  handleEmailSignIn,
  handleEmailRegister,
  handlePasswordReset,
  resendVerificationEmail,
  refreshEmailVerification,
  checkAllowlist,
  MIN_PASSWORD_LENGTH
} from '../auth/auth.js';

import {
  loadPage,
  syncSidebarSelection,
  syncResponsivePanels
} from './routing.js';

import { subscribeConversations }   from '../pages/messages.js';
import { subscribeBriefingNotifier } from '../pages/briefings.js';
import { subscribeNotifications }    from '../pages/notifications.js';
import { loadPanelEvents }           from '../pages/events.js';
import { loadSidebarProjects }       from '../pages/projects.js';
import { openOnboarding }            from '../ui/onboarding.js';

// ─── PWA install prompt ───────────────────────────────────────────────────────
let deferredInstallPrompt = null;

window.addEventListener('beforeinstallprompt', function(e) {
  e.preventDefault();
  deferredInstallPrompt = e;
  // Show install button if shell is already rendered
  const btn = document.getElementById('installEnclaveBtn');
  if (btn) btn.style.display = 'inline-flex';
});

window.addEventListener('appinstalled', function() {
  deferredInstallPrompt = null;
  const btn = document.getElementById('installEnclaveBtn');
  if (btn) btn.style.display = 'none';
});

// ─── Render: loading screen ───────────────────────────────────────────────────
export var renderLoading = function(msg) {
  var app = document.getElementById('app');
  app.innerHTML = '<div id="loading">' + (msg || 'Loading...') + '</div>';
};

// ─── Render: login screen ─────────────────────────────────────────────────────
export var renderLogin = function() {
  var app = document.getElementById('app');

  var deniedHTML = '';
  if (state.accessDenied === 'no-invite') {
    deniedHTML =
      '<div class="login-error login-error-card">' +
        '<div class="login-error-title">No invite found</div>' +
        '<div class="login-error-body">' +
          'Your email is not on the access list. Enclave is invite-only.' +
        '</div>' +
        '<div class="login-error-actions">' +
          '<a class="btn btn-primary" ' +
             'href="mailto:' + ENCLAVE_CONTACT_EMAIL + '?subject=Enclave%20access%20request">' +
            'Request access' +
          '</a>' +
          '<button id="loginRetryBtn" class="btn btn-ghost">Try a different account</button>' +
        '</div>' +
      '</div>';
  } else if (state.accessDenied === 'no-email') {
    deniedHTML =
      '<div class="login-error login-error-card">' +
        '<div class="login-error-title">Email required</div>' +
        '<div class="login-error-body">' +
          'Your Google account doesn\'t expose an email address. ' +
          'Try a different account.' +
        '</div>' +
      '</div>';
  } else if (state.accessDenied === 'rules-error') {
    deniedHTML =
      '<div class="login-error login-error-card">' +
        '<div class="login-error-title">Couldn\'t verify access</div>' +
        '<div class="login-error-body">' +
          'There was a problem checking your access. ' +
          'Please try again in a moment.' +
        '</div>' +
      '</div>';
  } else if (state.accessDenied) {
    // Legacy boolean true — fallback to generic message
    deniedHTML =
      '<div class="login-error">Access restricted. You need an invite.</div>';
  }

  app.innerHTML =
    '<main class="login-wrap" aria-labelledby="loginTitle">' +
      '<div class="login-shell">' +
        '<section class="login-story">' +
          '<div class="login-brand">' +
            '<svg width="62" height="62" viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">' +
              '<rect width="100" height="100" rx="22" fill="#1A362B"/>' +
              '<g transform="translate(7 4) scale(0.92)">' +
                '<line x1="30" y1="50" x2="60" y2="50" stroke="#D77855" stroke-width="10" stroke-linecap="round"/>' +
                '<path d="M67.8 33.9 A24 24 0 1 0 67.8 66.1" fill="none" stroke="#F4F1EA" stroke-width="10" stroke-linecap="round"/>' +
              '</g>' +
            '</svg>' +
            '<div>' +
              '<div class="login-logo-text">ENCLAVE</div>' +
              '<div class="login-tagline">private &middot; invite-only</div>' +
            '</div>' +
          '</div>' +
          '<p class="login-eyebrow">Your private network</p>' +
          '<h1 class="login-headline" id="loginTitle">A private space for the people who matter.</h1>' +
          '<p class="login-desc" id="loginDescription">Enclave brings family, friends and trusted colleagues into one invite-only space. Each group has its own circle, so people only see what is shared with them.</p>' +
          '<div class="login-benefits" aria-label="What members can do">' +
            '<article class="login-benefit">' +
              '<span class="login-benefit-index">01</span>' +
              '<div><h2>Stay in touch</h2><p>Share news, photos and updates with the circles you choose, and message people directly.</p></div>' +
            '</article>' +
            '<article class="login-benefit">' +
              '<span class="login-benefit-index">02</span>' +
              '<div><h2>Plan together</h2><p>Organise events, trips and projects, with tasks and files kept in one place.</p></div>' +
            '</article>' +
            '<article class="login-benefit">' +
              '<span class="login-benefit-index">03</span>' +
              '<div><h2>Keep up to date</h2><p>Catch up on what your circles have shared, plus news briefings.</p></div>' +
            '</article>' +
          '</div>' +
          '<div class="login-trust" aria-label="Privacy and access standards">' +
            '<span>Invite-only</span>' +
            '<span>You only see your circles</span>' +
            '<span>Verified email sign-in</span>' +
          '</div>' +
        '</section>' +
        '<aside class="login-card" aria-labelledby="loginAccessTitle">' +
          '<p class="login-card-kicker">Member access</p>' +
          '<h2 id="loginAccessTitle">Enter the Enclave</h2>' +
          '<p class="login-card-desc">Use the email address your invitation was sent to.</p>' +
          deniedHTML +
          '<form id="emailAuthForm" class="login-form" novalidate>' +
            '<div class="login-mode" role="group" aria-label="Sign in or create an account">' +
              '<button type="button" class="login-mode-btn active" data-auth-mode="signin" aria-pressed="true">Sign in</button>' +
              '<button type="button" class="login-mode-btn" data-auth-mode="register" aria-pressed="false">Create account</button>' +
            '</div>' +
            '<div class="form-group" id="authNameGroup" hidden>' +
              '<label for="authName">Your name</label>' +
              '<input id="authName" type="text" autocomplete="name" maxlength="80" />' +
            '</div>' +
            '<div class="form-group">' +
              '<label for="authEmail">Email</label>' +
              '<input id="authEmail" type="email" autocomplete="email" inputmode="email" required />' +
            '</div>' +
            '<div class="form-group">' +
              '<label for="authPassword">Password</label>' +
              '<input id="authPassword" type="password" autocomplete="current-password" required />' +
              '<p class="login-form-hint" id="authPasswordHint" hidden>At least ' + MIN_PASSWORD_LENGTH + ' characters.</p>' +
            '</div>' +
            '<p class="login-form-message" id="authFormMessage" role="alert" hidden></p>' +
            '<button type="submit" class="btn btn-primary login-submit" id="authSubmitBtn">Sign in</button>' +
            '<button type="button" class="login-link" id="forgotPasswordBtn">Forgot password?</button>' +
          '</form>' +
          '<div class="login-divider" aria-hidden="true"><span>or</span></div>' +
          '<button id="googleSignInBtn" class="btn-google" aria-describedby="loginDescription">' +
            '<svg width="18" height="18" viewBox="0 0 18 18" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">' +
              '<path fill="#4285F4" d="M17.64 9.2c0-.637-.057-1.251-.164-1.84H9v3.481h4.844a4.14 4.14 0 0 1-1.796 2.716v2.258h2.908c1.702-1.567 2.684-3.874 2.684-6.615z"/>' +
              '<path fill="#34A853" d="M9 18c2.43 0 4.467-.806 5.956-2.18l-2.908-2.259c-.806.54-1.837.86-3.048.86-2.344 0-4.328-1.584-5.036-3.711H.957v2.332A8.997 8.997 0 0 0 9 18z"/>' +
              '<path fill="#FBBC05" d="M3.964 10.71A5.41 5.41 0 0 1 3.682 9c0-.593.102-1.17.282-1.71V4.958H.957A8.996 8.996 0 0 0 0 9c0 1.452.348 2.827.957 4.042l3.007-2.332z"/>' +
              '<path fill="#EA4335" d="M9 3.58c1.321 0 2.508.454 3.44 1.345l2.582-2.58C13.463.891 11.426 0 9 0A8.997 8.997 0 0 0 .957 4.958L3.964 7.29C4.672 5.163 6.656 3.58 9 3.58z"/>' +
            '</svg>' +
            '<span>Continue with Google</span>' +
          '</button>' +
          '<div class="login-access-request">' +
            '<span>Not yet a member?</span>' +
            '<a href="mailto:' + ENCLAVE_CONTACT_EMAIL + '?subject=Enclave%20access%20request">Request access</a>' +
          '</div>' +
          '<div class="login-card-footer">' +
            '<span>Access is verified against the private member list.</span>' +
            '<a class="login-privacy" href="privacy.html">Privacy Policy</a>' +
          '</div>' +
        '</aside>' +
      '</div>' +
    '</main>';

  document.getElementById('googleSignInBtn').addEventListener('click', handleSignIn);
  bindEmailAuthForm();

  var retryBtn = document.getElementById('loginRetryBtn');
  if (retryBtn) {
    retryBtn.addEventListener('click', function() {
      state.accessDenied = false;
      renderLogin();
    });
  }
};

// ─── Login: email + password form ─────────────────────────────────────────────
var bindEmailAuthForm = function() {
  var form = document.getElementById('emailAuthForm');
  if (!form) return;

  var nameGroup   = document.getElementById('authNameGroup');
  var nameInput   = document.getElementById('authName');
  var emailInput  = document.getElementById('authEmail');
  var passInput   = document.getElementById('authPassword');
  var passHint    = document.getElementById('authPasswordHint');
  var message     = document.getElementById('authFormMessage');
  var submitBtn   = document.getElementById('authSubmitBtn');
  var forgotBtn   = document.getElementById('forgotPasswordBtn');
  var mode = 'signin';

  var showMessage = function(text, tone) {
    message.textContent = text || '';
    message.hidden = !text;
    message.classList.toggle('is-success', tone === 'success');
  };

  var setMode = function(next) {
    mode = next;
    var registering = mode === 'register';
    form.querySelectorAll('[data-auth-mode]').forEach(function(btn) {
      var active = btn.dataset.authMode === mode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    nameGroup.hidden = !registering;
    passHint.hidden = !registering;
    passInput.setAttribute('autocomplete', registering ? 'new-password' : 'current-password');
    submitBtn.textContent = registering ? 'Create account' : 'Sign in';
    forgotBtn.hidden = registering;
    showMessage('');
  };

  form.querySelectorAll('[data-auth-mode]').forEach(function(btn) {
    btn.addEventListener('click', function() { setMode(btn.dataset.authMode); });
  });

  var readEmail = function() {
    return emailInput.value.trim().toLowerCase();
  };

  var validate = function() {
    var email = readEmail();
    if (mode === 'register' && !nameInput.value.trim()) {
      nameInput.focus();
      return 'Enter your name.';
    }
    if (!email || email.indexOf('@') === -1) {
      emailInput.focus();
      return 'Enter the email address your invitation was sent to.';
    }
    if (!passInput.value) {
      passInput.focus();
      return 'Enter your password.';
    }
    if (mode === 'register' && passInput.value.length < MIN_PASSWORD_LENGTH) {
      passInput.focus();
      return 'Use at least ' + MIN_PASSWORD_LENGTH + ' characters for your password.';
    }
    return '';
  };

  form.addEventListener('submit', function(e) {
    e.preventDefault();
    var problem = validate();
    if (problem) {
      showMessage(problem);
      return;
    }
    showMessage('');
    var registering = mode === 'register';
    submitBtn.disabled = true;
    submitBtn.textContent = registering ? 'Creating account...' : 'Signing in...';

    var request = registering
      ? handleEmailRegister(nameInput.value.trim(), readEmail(), passInput.value)
      : handleEmailSignIn(readEmail(), passInput.value);

    request.then(function(result) {
      // On success onAuthStateChanged has already replaced this screen.
      if (!document.body.contains(form)) return;
      submitBtn.disabled = false;
      submitBtn.textContent = registering ? 'Create account' : 'Sign in';
      if (!result.ok && result.message) showMessage(result.message);
    });
  });

  forgotBtn.addEventListener('click', function() {
    var email = readEmail();
    if (!email || email.indexOf('@') === -1) {
      showMessage('Enter your email address above, then choose Forgot password.');
      emailInput.focus();
      return;
    }
    forgotBtn.disabled = true;
    handlePasswordReset(email).then(function(result) {
      forgotBtn.disabled = false;
      if (result.ok) {
        showMessage('If there\'s an account for ' + email + ', a password reset link is on its way. ' +
          'It often lands in spam or promotions, so check there if it isn\'t in your inbox within a minute. ' +
          'Also works if you joined with Google and want a password.', 'success');
      } else {
        showMessage(result.message);
      }
    });
  });

  setMode('signin');
};

// ─── Render: verify email screen ──────────────────────────────────────────────
// Shown to a signed-in email/password account that hasn't clicked its link yet.
// Nothing from Firestore loads here; the rules would refuse it anyway.
var verifyCheckInFlight = false;

export var renderVerifyEmail = function(user) {
  var app = document.getElementById('app');
  var email = (user && user.email) || '';

  app.innerHTML =
    '<main class="login-wrap" aria-labelledby="verifyTitle">' +
      '<div class="login-shell login-shell--single">' +
        '<aside class="login-card">' +
          '<p class="login-card-kicker">One more step</p>' +
          '<h2 id="verifyTitle">Check your inbox</h2>' +
          '<p class="login-card-desc">A verification link was sent to <strong>' + escapeHTML(email) + '</strong>. ' +
            'Open it, then come back here. You only need to do this once.</p>' +
          '<p class="login-form-message" id="verifyMessage" role="status" hidden></p>' +
          '<button type="button" class="btn btn-primary login-submit" id="verifyContinueBtn">I\'ve verified, continue</button>' +
          '<div class="login-verify-actions">' +
            '<button type="button" class="login-link" id="verifyResendBtn">Resend the email</button>' +
            '<button type="button" class="login-link" id="verifySignOutBtn">Use a different account</button>' +
          '</div>' +
          '<div class="login-card-footer">' +
            '<span>Can\'t find it? Check your spam or promotions folder.</span>' +
            '<a class="login-privacy" href="privacy.html">Privacy Policy</a>' +
          '</div>' +
        '</aside>' +
      '</div>' +
    '</main>';

  var message = document.getElementById('verifyMessage');
  var continueBtn = document.getElementById('verifyContinueBtn');

  var showMessage = function(text, tone) {
    message.textContent = text || '';
    message.hidden = !text;
    message.classList.toggle('is-success', tone === 'success');
  };

  var tryContinue = function(silent) {
    if (verifyCheckInFlight) return;
    verifyCheckInFlight = true;
    if (!silent) continueBtn.disabled = true;
    refreshEmailVerification().then(function(verifiedUser) {
      if (verifiedUser) {
        renderLoading('Checking access...');
        checkAllowlist(verifiedUser);
        return;
      }
      if (!silent) showMessage('Not verified yet. Open the link in the email first, then try again.');
    }).catch(function(err) {
      logError('Verification check failed', err);
      if (!silent) showMessage('Couldn\'t check just now. Try again in a moment.');
    }).finally(function() {
      verifyCheckInFlight = false;
      if (document.body.contains(continueBtn)) continueBtn.disabled = false;
    });
  };

  continueBtn.addEventListener('click', function() { tryContinue(false); });

  document.getElementById('verifyResendBtn').addEventListener('click', function(e) {
    var btn = e.currentTarget;
    btn.disabled = true;
    resendVerificationEmail().then(function(result) {
      btn.disabled = false;
      if (result.ok) {
        showMessage('Sent. Check ' + email + ' for the new link.', 'success');
      } else {
        showMessage(result.message);
      }
    });
  });

  document.getElementById('verifySignOutBtn').addEventListener('click', handleSignOut);

  // Coming back from the mail app usually means the link was just clicked.
  var onReturn = function() {
    if (!document.body.contains(continueBtn)) {
      document.removeEventListener('visibilitychange', onReturn);
      return;
    }
    if (document.visibilityState === 'visible') tryContinue(true);
  };
  document.addEventListener('visibilitychange', onReturn);
};

// ─── Render: access check got no answer ───────────────────────────────────────
// Shown to a signed-in member when the allowlist check couldn't be made, usually
// on a weak connection. Nothing from Firestore loads until a check passes.
export var renderAccessRetry = function(user) {
  var app = document.getElementById('app');

  app.innerHTML =
    '<main class="login-wrap" aria-labelledby="accessRetryTitle">' +
      '<div class="login-shell login-shell--single">' +
        '<aside class="login-card">' +
          '<p class="login-card-kicker">Member access</p>' +
          '<h2 id="accessRetryTitle">Couldn\'t check your access</h2>' +
          '<p class="login-card-desc" role="alert">You\'re still signed in as <strong>' + escapeHTML(user.email) + '</strong>. ' +
            'Check your connection, then try again.</p>' +
          '<button type="button" class="btn btn-primary login-submit" id="accessRetryBtn">Try again</button>' +
          '<div class="login-verify-actions">' +
            '<button type="button" class="login-link" id="accessSignOutBtn">Use a different account</button>' +
          '</div>' +
        '</aside>' +
      '</div>' +
    '</main>';

  var retryBtn = document.getElementById('accessRetryBtn');

  var retry = function() {
    window.removeEventListener('online', retry);
    // Signing out replaces this screen, and then there is nothing to check.
    if (!document.body.contains(retryBtn)) return;
    renderLoading('Checking access...');
    checkAllowlist(user);
  };

  retryBtn.addEventListener('click', retry);
  window.addEventListener('online', retry);
  document.getElementById('accessSignOutBtn').addEventListener('click', handleSignOut);
};

// ─── Render: app shell (logged in) ───────────────────────────────────────────
export var renderShell = function() {
  var appEl = document.getElementById('app');

  Promise.all([
    fetch('components/shell.html?' + ASSET_VERSION).then(function(res) {
      if (!res.ok) throw new Error('shell HTTP ' + res.status);
      return res.text();
    }),
    loadCircleDirectory()
  ]).then(function(results) {
    var shellHTML = results[0];
    appEl.innerHTML = shellHTML;

    // Nav links
    document.querySelectorAll('[data-page="admin"]').forEach(function(btn) {
      btn.hidden = !state.isAdmin;
    });

    document.querySelectorAll('[data-page]').forEach(function(btn) {
      btn.addEventListener('click', function(e) {
        e.preventDefault();
        window.enclaveGoPage(btn.dataset.page);
      });
    });

    // Theme toggle (both sidebar and mobile)
    var syncThemeBtns = function() {
      var isLight = document.body.classList.contains('light');
      var icon = isLight ? '☀️' : '🌙';
      document.querySelectorAll('.theme-toggle').forEach(function(btn) {
        btn.textContent = icon;
      });
    };
    syncThemeBtns();
    document.querySelectorAll('.theme-toggle').forEach(function(btn) {
      btn.addEventListener('click', function() {
        var isLight = document.body.classList.toggle('light');
        localStorage.setItem('enclave_theme', isLight ? 'light' : 'dark');
        syncThemeBtns();
      });
    });

    // Sign out + install button
    var signOutBtn = document.querySelector('[data-action="sign-out"]');
    if (signOutBtn) {
      signOutBtn.addEventListener('click', handleSignOut);

      // Inject install button before the sign-out button
      var installBtnEl = document.createElement('button');
      installBtnEl.id = 'installEnclaveBtn';
      installBtnEl.className = 'btn btn-ghost';
      installBtnEl.style.cssText = 'display:none;font-size:13px;';
      installBtnEl.title = 'Install Enclave on this device';
      installBtnEl.textContent = '↓ Install';
      signOutBtn.parentNode.insertBefore(installBtnEl, signOutBtn);
    }

    // Wire install prompt click handler
    const installBtn = document.getElementById('installEnclaveBtn');
    if (installBtn) {
      if (deferredInstallPrompt) {
        installBtn.style.display = 'inline-flex';
      }
      installBtn.addEventListener('click', async function() {
        if (!deferredInstallPrompt) return;
        deferredInstallPrompt.prompt();
        const { outcome } = await deferredInstallPrompt.userChoice;
        deferredInstallPrompt = null;
        installBtn.style.display = 'none';
        console.log('[Enclave] PWA install outcome:', outcome);
      });
    }

    // User profile row
    if (state.user) {
      var nameEl  = document.querySelector('[data-slot="user-name"]');
      var emailEl = document.querySelector('[data-slot="user-email"]');
      var avEl    = document.querySelector('[data-slot="user-avatar"]');
      if (nameEl)  nameEl.textContent  = state.user.displayName || 'Member';
      if (emailEl) emailEl.textContent = state.user.email || '';
      if (avEl && !state.user.photoURL) avEl.textContent = getInitials(state.user.displayName || state.user.email);
      if (avEl && state.user.photoURL) {
        avEl.style.backgroundImage = 'url(' + escapeAttr(state.user.photoURL) + ')';
      }

      document.querySelectorAll('[data-action="open-my-profile"]').forEach(function(btn) {
        btn.addEventListener('click', function() {
          loadPage('members', { member: state.user.uid });
        });
      });
    }

    // Sidebar "new circle" link
    var newCircleLink = document.querySelector('[data-action="new-circle"]');
    if (newCircleLink) {
      newCircleLink.addEventListener('click', function(e) {
        e.preventDefault();
        circlesState.openCreate = true;
        loadPage('circles');
      });
    }

    // Sidebar "new project" link
    var newProjLink = document.querySelector('[data-action="new-project"]');
    if (newProjLink) {
      newProjLink.addEventListener('click', function(e) {
        e.preventDefault();
        projectsState.activeProjectId = null;
        projectsState.editingProjectId = null;
        projectsState.openModalOnLoad = true;
        loadPage('projects');
      });
    }

    syncSidebarSelection();
    subscribeUserDoc();
    subscribeConversations();
    subscribeBriefingNotifier();
    subscribeNotifications();
    loadOnlineUsers();
    startPresenceHeartbeat();
    loadPanelEvents();
    loadPanelCircles();
    loadSidebarProjects();
    syncResponsivePanels();
    loadPage(state.currentPage, {
      circle: state.activeCircle,
      view: feedState.filter,
      postId: feedState.targetPostId,
      eventId: eventsState.targetEventId
    });
    openOnboarding();
  }).catch(function(err) {
    logError('Failed to load shell', err);
    appEl.innerHTML = '<div id="loading">Failed to load shell.</div>';
  });
};

// ─── Live access sync ─────────────────────────────────────────────────────────
// Applies a circle/admin change that arrived mid-session.
var applyAccessChange = function(visibleChanged) {
  var visible = getVisibleCircles(state);

  document.querySelectorAll('[data-page="admin"]').forEach(function(btn) {
    btn.hidden = !state.isAdmin;
  });

  // A revoked room returns to Home through the route access check.
  if (feedState.filter !== 'all' && feedState.filter !== 'saved' && visible.indexOf(feedState.filter) === -1) {
    feedState.filter = 'all';
  }

  syncSidebarSelection();
  loadPanelCircles();

  // Demoted while sitting on the admin page.
  if (!state.isAdmin && state.currentPage === 'admin') {
    loadPage('home');
    return;
  }

  if (visibleChanged) {
    subscribeBriefingNotifier();
    loadPanelEvents();
    if (['home','feed','events','circles','resources','briefings','admin','albums','threads'].includes(state.currentPage)) {
      loadPage(state.currentPage, { circle: state.activeCircle, view: feedState.filter });
    }
  }
};

// ─── Circle directory ─────────────────────────────────────────────────────────
// Reads the name and owner of each circle this person can see. Rules only let
// members read a circle's record, so this is one get per circle rather than a
// query. A circle that fails to load falls back to a generic label.
var loadCircleDirectory = function() {
  var ids = getVisibleCircles(state).filter(function(id) { return id !== 'all'; });

  return Promise.all(ids.map(function(id) {
    return getDoc(doc(db, 'circles', id)).then(function(snap) {
      return snap.exists() ? Object.assign({ id: id }, snap.data()) : null;
    }).catch(function(err) {
      logError('Failed to load circle ' + id, err);
      return null;
    });
  })).then(function(list) {
    setCircleDirectory(list.filter(Boolean));
  });
};

// After the Circles page changes membership or a name: reload names, then
// redraw the sidebar, the panel and the current circle-bound page.
export var refreshCircleAccess = function() {
  return loadCircleDirectory().then(function() {
    applyAccessChange(true);
  });
};

// The presence heartbeat rewrites this same doc every 60s, so compare before
// touching anything — otherwise the sidebar rebuilds itself once a minute.
var subscribeUserDoc = function() {
  if (!state.user) return;

  if (shellState.unsubscribeUserDoc) {
    shellState.unsubscribeUserDoc();
    shellState.unsubscribeUserDoc = null;
  }

  shellState.unsubscribeUserDoc = onSnapshot(
    doc(db, 'users', state.user.uid),
    function(snap) {
      if (!snap.exists()) return;

      var data        = snap.data() || {};
      var nextAdmin   = data.isAdmin === true;
      var nextCircles = normalizeCircles(data.circles);
      var prevCircles = Array.isArray(state.circles) ? state.circles : [];

      if (nextAdmin === state.isAdmin &&
          nextCircles.join(',') === prevCircles.join(',')) {
        return;
      }

      var prevVisible = getVisibleCircles(state).join(',');

      state.isAdmin = nextAdmin;
      state.circles = nextCircles;

      var visibleChanged = prevVisible !== getVisibleCircles(state).join(',');
      applyAccessChange(visibleChanged);
      if (visibleChanged) {
        loadCircleDirectory().then(function() {
          loadPanelCircles();
          if (['circles', 'home'].includes(state.currentPage)) loadPage(state.currentPage, { circle: state.activeCircle });
        });
      }
    },
    function(err) {
      logError('User doc listener failed', err);
    }
  );
};

// ─── Presence ─────────────────────────────────────────────────────────────────
var getOnlineUsersThreshold = function() {
  return Timestamp.fromDate(new Date(Date.now() - 5 * 60000));
};

var updatePresenceHeartbeat = function() {
  if (!state.user) return;

  updateDoc(doc(db, 'users', state.user.uid), {
    lastSeen: serverTimestamp()
  }).catch(function(err) {
    logError('Failed to update presence heartbeat', err);
  });
};

var startPresenceHeartbeat = function() {
  if (!state.user) return;

  if (shellState.presenceTimer) {
    window.clearInterval(shellState.presenceTimer);
  }

  updatePresenceHeartbeat();
  shellState.presenceTimer = window.setInterval(updatePresenceHeartbeat, 60000);
};

var loadOnlineUsers = function() {
  var el = document.getElementById('panelOnline');
  if (!el) return;

  if (shellState.unsubscribeOnline) {
    shellState.unsubscribeOnline();
    shellState.unsubscribeOnline = null;
  }

  var q = query(
    collection(db, 'users'),
    where('lastSeen', '>=', getOnlineUsersThreshold()),
    orderBy('lastSeen', 'desc'),
    limit(8)
  );

  shellState.unsubscribeOnline = onSnapshot(q, function(snap) {
    var users = [];

    snap.forEach(function(d) {
      var data = d.data() || {};
      data.uid = d.id;
      users.push(data);
    });

    users = users.filter(function(user) {
      return user.uid !== (state.user && state.user.uid);
    });

    if (users.length === 0) {
      el.className = 'panel-empty';
      el.textContent = 'No one else online right now.';
      return;
    }

    el.className = 'panel-online-list';
    el.innerHTML = users.map(function(user) {
      var initials = escapeHTML(getInitials(user.name || user.email || '?'));
      var name = escapeHTML(user.name || user.email || 'Member');
      var meta = escapeHTML(user.role || user.email || '');
      var avatarStyle = user.photoURL
        ? ' style="background-image:url(' + escapeAttr(user.photoURL) + ')"'
        : '';
      var avatarText = user.photoURL ? '' : initials;

      return '' +
        '<button type="button" class="panel-online-user" data-panel-message="' + escapeAttr(user.uid) + '" aria-label="Message ' + escapeAttr(user.name || user.email || 'member') + '">' +
          '<div class="panel-online-avatar"' + avatarStyle + '>' + avatarText + '</div>' +
          '<div class="panel-online-meta">' +
            '<div class="panel-online-name">' + name + '</div>' +
            '<div class="panel-online-subtitle">' + meta + '</div>' +
          '</div>' +
          '<span class="panel-online-action">Message</span>' +
          '<div class="panel-online-dot"></div>' +
        '</button>';
    }).join('');

    el.querySelectorAll('[data-panel-message]').forEach(function(btn) {
      btn.addEventListener('click', function() {
        loadPage('messages', { peer: btn.dataset.panelMessage });
      });
    });
  }, function(err) {
    logError('Failed to load online users', err);
    el.className = 'panel-empty';
    el.textContent = 'Failed to load online users.';
  });
};

// ─── Panel: circles ───────────────────────────────────────────────────────────
// Also redraws the sidebar's circle list, so every caller that refreshes
// the panel after a circle change keeps both in step.
export var loadPanelCircles = function() {
  renderSidebarCircles();

  var el = document.getElementById('panelCircles');
  if (!el) return;

  var circles = listVisibleCircles(state);

  if (circles.length === 0) {
    el.className = 'panel-empty';
    el.textContent = 'Not in any circles yet.';
    return;
  }

  el.className = 'panel-circles';
  el.innerHTML = circles.map(function(circleId) {
    return '' +
      '<button type="button" class="panel-circle-btn" data-panel-circle="' + escapeAttr(circleId) + '">' +
        '<span class="panel-circle-title">' + escapeHTML(circleLabel(circleId)) + '</span>' +
        '<span class="panel-circle-subtitle">Open circle</span>' +
      '</button>';
  }).join('');

  el.querySelectorAll('[data-panel-circle]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      window.enclaveGoCircle(btn.dataset.panelCircle);
    });
  });
};

// ─── Sidebar: circles ─────────────────────────────────────────────────────────
var renderSidebarCircles = function() {
  var el = document.getElementById('sidebarCirclesList');
  if (!el) return;

  var circles = listVisibleCircles(state);

  if (circles.length === 0) {
    el.innerHTML = '<span class="text-muted" style="padding:0 12px;font-size:13px;">No circles yet</span>';
    return;
  }

  el.innerHTML = circles.map(function(circleId) {
    return '<a class="sidebar-link sidebar-sublink" data-circle="' + escapeAttr(circleId) + '" ' +
      'href="?page=feed&amp;circle=' + encodeURIComponent(circleId) + '">' +
      escapeHTML(circleLabel(circleId)) + '</a>';
  }).join('');

  el.querySelectorAll('[data-circle]').forEach(function(link) {
    link.addEventListener('click', function(e) {
      e.preventDefault();
      window.enclaveGoCircle(link.dataset.circle);
    });
  });

  syncSidebarSelection();
};
