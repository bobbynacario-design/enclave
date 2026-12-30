// app.js — Enclave entry point

import { onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/9.23.0/firebase-auth.js';

import { auth } from './firebase.js';

import { VALID_PAGES } from './src/util/constants.js';

import {
  registerRecentPostsLoader,
  registerCirclesChangedHandler
} from './src/pages/members.js';

import { registerNotificationNavigator } from './src/pages/notifications.js';

import {
  registerSidebarSyncer,
  registerURLSyncer,
  registerPageLoader,
  registerAppURLGetter,
  registerPanelCirclesLoader,
  registerShellRenderer,
  registerURLApplier,
  registerCirclesRefresher,
  registerAccessRetryRenderer
} from './src/util/shell-bridge.js';

import { checkAllowlist } from './src/auth/auth.js';

import {
  loadPage,
  applyURLState,
  syncURLState,
  getAppURL,
  syncSidebarSelection,
  syncResponsivePanels
} from './src/shell/routing.js';

import { loadProfileRecentPosts } from './src/pages/feed.js';

import {
  state,
  adminState,
  projectsState,
  resetMessagesState,
  resetShellRealtime
} from './src/state.js';

import {
  renderShell,
  renderLogin,
  renderLoading,
  renderVerifyEmail,
  renderAccessRetry,
  loadPanelCircles,
  refreshCircleAccess
} from './src/shell/shell.js';

// ─── Shell-bridge registrations ───────────────────────────────────────────────
registerRecentPostsLoader(loadProfileRecentPosts);
registerCirclesChangedHandler(function() {
  loadPanelCircles();
  syncSidebarSelection();
});
registerSidebarSyncer(function()      { syncSidebarSelection(); });
registerURLSyncer(function()          { syncURLState(); });
registerPageLoader(function(p, params){ loadPage(p, params); });
registerAppURLGetter(function()       { return getAppURL(); });
registerPanelCirclesLoader(function() { loadPanelCircles(); });
registerShellRenderer(function()      { renderShell(); });
registerURLApplier(function()         { applyURLState(); });
registerCirclesRefresher(function()   { return refreshCircleAccess(); });
registerAccessRetryRenderer(function(user) { renderAccessRetry(user); });

const openLink = function(page, params) {
  if (page && VALID_PAGES[page]) {
    const qs = Object.keys(params).map(function(k) { return k + '=' + encodeURIComponent(params[k]); }).join('&');
    const url = '?page=' + page + (qs ? '&' + qs : '');
    window.history.replaceState(null, '', url);
    // Still signing in: the address is read once the member is let in.
    if (!state.user || !document.querySelector('.shell')) return;

    if (page === 'projects' && params.projectId) {
      projectsState.activeProjectId = params.projectId;
    }
    loadPage(page, params);
  }
};

registerNotificationNavigator(openLink);

// Tapping a push while Enclave is already open (see sw.js).
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', function(event) {
    const message = event.data || {};
    if (message.type === 'OPEN_PAGE') openLink(message.page, message.params || {});
  });
}

// ─── Auth state listener ──────────────────────────────────────────────────────
onAuthStateChanged(auth, function(user) {
  if (user) {
    // Email/password accounts must verify their address before the allowlist
    // check runs. Google accounts arrive verified and skip straight through.
    if (!user.emailVerified) {
      renderVerifyEmail(user);
      return;
    }
    renderLoading('Checking access...');
    checkAllowlist(user);
  } else {
    state.user = null;
    state.activeCircle = '';
    state.currentPage = 'home';
    state.isAdmin = false;
    state.circles = [];
    adminState.allowlist = [];
    resetMessagesState();
    resetShellRealtime();
    renderLogin();
  }
});

// ─── Global event listeners ───────────────────────────────────────────────────
window.addEventListener('resize', function() {
  syncResponsivePanels();
});
