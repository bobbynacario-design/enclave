// Routing module — page navigation, URL sync, sidebar selection

import {
  state,
  shellState,
  feedState,
  membersState,
  messagesState,
  projectsState,
  eventsState,
  resetProjectDetailState,
  resetMessagesState,
  resetResourcesState
} from '../state.js';

import { ASSET_VERSION, VALID_PAGES } from '../util/constants.js';

import { initCollectionPage } from '../pages/collections.js';
import { initHome, initYou } from '../pages/home.js';
import { escapeHTML } from '../util/escape.js';
import { circleLabel, getVisibleCircles, listVisibleCircles } from '../util/circles.js';

import { logError } from '../util/log.js';

import {
  initBriefingsPage,
  resetBriefingsState
} from '../pages/briefings.js';

import { initFeedPage, leaveFeed } from '../pages/feed.js';
import { initMembersPage }       from '../pages/members.js';
import { initEventsPage }        from '../pages/events.js';
import { initAdminPage }         from '../pages/admin.js';
import { initMessagesPage }      from '../pages/messages.js';
import { initProjectsPage, teardownProjectsPage } from '../pages/projects.js';
import { initResourcesPage }     from '../pages/resources.js';
import { initNotificationsPage } from '../pages/notifications.js';
import { initCirclesPage }       from '../pages/circles.js';

// ─── Global nav handlers (set at module load time) ────────────────────────────
window.enclaveGoPage = page => loadPage(page);
window.enclaveGoCircle = circle => loadPage('feed', { circle });

const roomPages = { feed: 'Posts', threads: 'Discussions', events: 'Events', albums: 'Albums', resources: 'Resources', briefings: 'Briefings', circles: 'People' };
let navigation = 0;

function renderSectionNav(slot, page) {
  const circle = state.activeCircle;
  const tabs = circle ? roomPages : { events: 'Events', projects: 'Projects' };
  if (circle || Object.hasOwn(tabs, page)) {
    const title = circle ? '<div class="room-title"><button data-directory>All circles</button> / Private circle</div>' +
      '<h1>' + escapeHTML(circleLabel(circle)) + '</h1>' : '<h1>Plans</h1>';
    slot.insertAdjacentHTML('afterbegin', '<header class="room-header">' + title +
      '<nav aria-label="' + (circle ? 'Circle' : 'Plans') + '">' +
      Object.entries(tabs).map(([id,label]) => '<button data-tab="' + id + '"' +
        (id === page ? ' aria-current="page"' : '') + '>' + label + '</button>').join('') + '</nav></header>');
    slot.querySelector('[data-directory]')?.addEventListener('click', () => loadPage('circles'));
    slot.querySelectorAll('.room-header [data-tab]').forEach(btn => {
      btn.onclick = () => loadPage(btn.dataset.tab, { circle });
    });
  }
  if (page === 'resources' || page === 'briefings') {
    const area = document.createElement('label');
    area.className = 'audience-bar';
    area.textContent = page === 'resources' ? 'Library' : 'Editions';
    const select = document.createElement('select');
    select.className = 'edit-input';
    select.add(new Option(page === 'resources' ? 'All members' : 'All my circles', ''));
    for (const id of listVisibleCircles(state)) select.add(new Option(circleLabel(id), id));
    select.value = circle;
    select.onchange = () => loadPage(page, { circle: select.value });
    area.append(select);
    slot.querySelector('.resource-page-header, .briefing-page-header').after(area);
  }
}

// ─── Layout sync ──────────────────────────────────────────────────────────────
export var syncResponsivePanels = function() {
  var shell = document.querySelector('.shell');
  var rightRail = document.querySelector('.shell-right');
  if (shell) {
    shell.setAttribute('data-current-page', state.currentPage);
    shell.classList.toggle('in-room', !!state.activeCircle);
  }
  if (!rightRail) return;
  if (state.currentPage === 'home' || state.activeCircle) {
    rightRail.style.display = 'none';
    return;
  }

  var isCompactLayout = window.matchMedia('(max-width: 1100px)').matches;
  if (isCompactLayout) {
    rightRail.style.display = state.currentPage === 'feed' ? 'block' : 'none';
  } else {
    rightRail.style.display = '';
  }
};

// ─── URL state ────────────────────────────────────────────────────────────────
export var applyURLState = function() {
  var params = new URLSearchParams(window.location.search);
  var page = params.get('page');
  var circle = params.get('circle');
  var feedView = params.get('view');
  var postId = params.get('postId');
  var peerId = params.get('peer');
  var memberId = params.get('member');
  var eventId = params.get('eventId');

  state.currentPage = Object.hasOwn(VALID_PAGES, page) ? page : 'home';
  state.activeCircle = Object.hasOwn(roomPages, state.currentPage) && listVisibleCircles(state).includes(circle) ? circle : '';
  if (circle && circle !== 'all' && !state.activeCircle) state.currentPage = 'home';

  if (['threads','albums'].includes(state.currentPage) && !state.activeCircle) state.currentPage = 'circles';
  if (state.currentPage === 'projects') {
    var projectId = params.get('projectId');
    if (projectId) {
      projectsState.activeProjectId = projectId;
    }
  }

  if (state.currentPage === 'messages' && peerId) {
    messagesState.activePeerId = peerId;
  }

  membersState.targetMemberId = state.currentPage === 'members' ? (memberId || '') : '';
  eventsState.targetEventId = state.currentPage === 'events' ? (eventId || '') : '';

  if (state.currentPage === 'feed') {
    feedState.targetPostId = postId || '';
    feedState.pendingTargetScroll = !!feedState.targetPostId;
    if (feedState.targetPostId) {
      feedState.openComments[feedState.targetPostId] = true;
    }

    if (feedView === 'saved') {
      feedState.filter = 'saved';
    } else if (circle && getVisibleCircles(state).indexOf(circle) !== -1) {
      feedState.filter = circle;
    } else {
      feedState.filter = 'all';
    }
  } else {
    feedState.targetPostId = '';
    feedState.pendingTargetScroll = false;
  }
};

export var syncURLState = function() {
  var params = new URLSearchParams(window.location.search);
  params.set('page', state.currentPage);

  if (state.activeCircle) params.set('circle', state.activeCircle);
  else params.delete('circle');
  if (state.currentPage === 'feed' && feedState.filter === 'saved') params.set('view', 'saved');
  else params.delete('view');

  if (state.currentPage === 'feed' && feedState.targetPostId) {
    params.set('postId', feedState.targetPostId);
  } else {
    params.delete('postId');
  }

  if (state.currentPage === 'projects' && projectsState.activeProjectId) {
    params.set('projectId', projectsState.activeProjectId);
  } else {
    params.delete('projectId');
  }

  if (state.currentPage === 'messages' && messagesState.activePeerId) {
    params.set('peer', messagesState.activePeerId);
  } else {
    params.delete('peer');
  }

  if (state.currentPage === 'members' && membersState.targetMemberId) {
    params.set('member', membersState.targetMemberId);
  } else {
    params.delete('member');
  }

  if (state.currentPage === 'events' && eventsState.targetEventId) {
    params.set('eventId', eventsState.targetEventId);
  } else {
    params.delete('eventId');
  }

  var nextURL = window.location.pathname + '?' + params.toString();
  window.history.replaceState({}, '', nextURL);
};

export var getAppURL = function() {
  var url = new URL(window.location.href);
  url.search = '';
  url.hash = '';

  if (/\/index\.html$/i.test(url.pathname)) {
    url.pathname = url.pathname.replace(/index\.html$/i, '');
  }

  return url.toString();
};

// ─── Page loader ──────────────────────────────────────────────────────────────
export var loadPage = function(page, pageParams) {
  const ticket = ++navigation;
  if (state.currentPage === 'feed') leaveFeed();
  const params = pageParams || {};
  if (!Object.hasOwn(VALID_PAGES, page)) page = 'home';
  if (params.circle && params.circle !== 'all' && !listVisibleCircles(state).includes(params.circle)) page = 'home';
  state.activeCircle = Object.hasOwn(roomPages, page) && params.circle && params.circle !== 'all' ? params.circle : '';
  if (['threads','albums'].includes(page) && !state.activeCircle) page = 'circles';
  if (page === 'feed') {
    feedState.filter = state.activeCircle || (params.view === 'saved' ? 'saved' : 'all');
    feedState.targetPostId = params.postId || '';
    feedState.pendingTargetScroll = !!feedState.targetPostId;
    if (params.postId) feedState.openComments[params.postId] = true;
  }
  if (shellState.unsubscribeHome) shellState.unsubscribeHome();
  shellState.unsubscribeHome = null;
  var requestedPeerId = page === 'messages'
    ? ((pageParams && pageParams.peer) || messagesState.activePeerId || '')
    : '';
  var requestedMemberId = page === 'members'
    ? ((pageParams && pageParams.member) || membersState.targetMemberId || '')
    : '';
  teardownProjectsPage();
  state.currentPage = page;
  membersState.targetMemberId = requestedMemberId;
  eventsState.targetEventId = page === 'events' ? (params.eventId || '') : '';
  syncURLState();
  syncResponsivePanels();

  // Clean up any previous page subscriptions
  if (feedState.unsubscribe) {
    feedState.unsubscribe();
    feedState.unsubscribe = null;
  }
  resetProjectDetailState();
  if (page !== 'projects') {
    projectsState.activeProjectId = null;
  }

  resetMessagesState(false);
  if (requestedPeerId) {
    messagesState.activePeerId = requestedPeerId;
    syncURLState();
  }
  resetResourcesState();
  resetBriefingsState();

  var slot = document.querySelector('[data-slot="page"]');
  if (!slot) return;

  slot.replaceChildren();
  window.scrollTo(0, 0);
  // Highlight active nav link
  syncSidebarSelection();

  fetch('pages/' + page + '.html?' + ASSET_VERSION).then(function(res) {
    if (!res.ok) throw new Error('page HTTP ' + res.status);
    return res.text();
  }).then(function(pageHTML) {
    if (navigation !== ticket || !slot.isConnected) return;
    slot.innerHTML = pageHTML;
    renderSectionNav(slot, page);
    if (page === 'home') shellState.unsubscribeHome = initHome();
    if (page === 'you') initYou();

    // Page-specific init
    if (page === 'feed')          initFeedPage();
    if (page === 'members')       initMembersPage();
    if (page === 'events')        initEventsPage(params.fromPoll);
    if (page === 'threads' || page === 'albums') shellState.unsubscribeHome = initCollectionPage(page);
    if (page === 'admin')         initAdminPage();
    if (page === 'messages')      initMessagesPage();
    if (page === 'projects')      initProjectsPage();
    if (page === 'resources')     initResourcesPage();
    if (page === 'briefings')     initBriefingsPage(params.edition);
    if (page === 'notifications') initNotificationsPage();
    if (page === 'circles')       initCirclesPage();
  }).catch(function(err) {
    if (navigation !== ticket || !slot.isConnected) return;
    logError('Failed to load page ' + page, err);
    slot.innerHTML = '<div class="card"><p class="text-muted">Failed to load ' + page + '.</p></div>';
  });
};

// ─── Sidebar selection ────────────────────────────────────────────────────────
export var syncSidebarSelection = function() {
  const primary = state.activeCircle ? 'circles' :
    ({ projects: 'events', members: 'you', admin: 'you', notifications: 'you', resources: 'you', briefings: 'you', feed: 'circles' }[state.currentPage] || state.currentPage);
  document.querySelectorAll('.sidebar-link[data-page], .mobile-nav-link[data-page]').forEach(btn => {
    const selected = btn.dataset.page === (btn.closest('.sidebar-library') ?
      (state.activeCircle ? '' : state.currentPage) : primary);
    btn.classList.toggle('active', selected);
    if (selected) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });

  document.querySelectorAll('.sidebar-link[data-circle]').forEach(function(btn) {
    var isActive = btn.dataset.circle === state.activeCircle;

    btn.classList.toggle('active', isActive);
  });

  document.querySelectorAll('.sidebar-link[data-project]').forEach(function(btn) {
    btn.classList.toggle('active',
      state.currentPage === 'projects' &&
      projectsState.activeProjectId &&
      btn.dataset.project === projectsState.activeProjectId
    );
  });
};
