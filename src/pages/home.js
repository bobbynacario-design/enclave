import { collection, doc, getDoc, limit, onSnapshot, orderBy, query, Timestamp, where } from 'https://www.gstatic.com/firebasejs/9.23.0/firebase-firestore.js';
import { db } from '../../firebase.js';
import { state, messagesState, notificationsState, circlesState } from '../state.js';
import { circleLabel, getInitials, getVisibleCircles, listVisibleCircles } from '../util/circles.js';
import { escapeAttr, escapeHTML } from '../util/escape.js';
import { relativeTime } from '../util/time.js';
import { pollStatus } from '../ui/poll.js';
import { loadPage } from '../util/shell-bridge.js';
import { handleSignOut } from '../auth/auth.js';
import { logError } from '../util/log.js';
import { enablePush, getAlertsOffer, setAlertsDeclined } from '../util/push.js';
import { showToast } from '../ui/toast.js';

const audience = id => id === 'all' ? 'All members' : circleLabel(id);

export function syncHomeInbox() {
  const inbox = document.querySelector('.home-inbox');
  if (!inbox) return;
  const messages = messagesState.totalUnread;
  const notices = notificationsState.unreadCount;
  inbox.querySelector('[data-go="messages"]').textContent = messages ?
    messages + ' unread message' + (messages === 1 ? '' : 's') : 'Messages';
  inbox.querySelector('[data-go="notifications"]').textContent = notices ?
    notices + ' new notification' + (notices === 1 ? '' : 's') : 'Notifications';
}

function eventRow(event, id) {
  const date = event.date.toDate();
  const when = date.toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  return '<button class="home-row" data-go="events" data-event="' + escapeAttr(id) + '" data-room="' + escapeAttr(event.circle) + '">' +
    '<span class="date-tile">' + escapeHTML(date.toLocaleString(undefined, {month:'short'})) +
      '<b>' + date.getDate() + '</b></span>' +
    '<span><strong>' + escapeHTML(event.title) + '</strong><small>' + escapeHTML(when) +
    '</small><small>' + escapeHTML(audience(event.circle)) + '</small></span><span class="home-rsvp">View</span></button>';
}

function postRow(post, id) {
  const time = post.timestamp?.toDate ? relativeTime(post.timestamp.toDate()) : 'just now';
  const body = String(post.body || post.fileName || (post.images?.length ? 'Shared photos' : 'View post'));
  return '<button class="home-row" data-go="feed" data-post="' + escapeAttr(id) +
    '" data-room="' + escapeAttr(post.circle) + '"><span class="home-initial">' +
    escapeHTML(getInitials(post.authorName)) + '</span><span><strong>' +
    escapeHTML(post.authorName || 'Member') + '</strong> · ' + escapeHTML(audience(post.circle)) +
    '<small>' + escapeHTML(time) + '</small><span class="home-excerpt">' +
    escapeHTML(body.slice(0, 200)) + '</span></span>' +
    (pollStatus(post) ? '<span class="home-rsvp">' + pollStatus(post) + '</span>' : '') + '</button>';
}

// Offers alerts when this device could get them but doesn't. On an iPhone or
// iPad browser it shows how to add Enclave to the Home Screen instead.
function initAlertsCard(view) {
  const card = view.querySelector('.home-alerts');
  const turnOn = card.querySelector('[data-alerts="on"]');
  const steps = card.querySelector('[data-alerts="steps"]');
  const refresh = async () => {
    const offer = await getAlertsOffer();
    steps.hidden = offer !== 'home-screen';
    turnOn.hidden = !steps.hidden;
    card.hidden = !offer;
  };
  const close = () => view.querySelector('.home-inbox button').focus({ preventScroll: true });

  turnOn.addEventListener('click', async () => {
    turnOn.disabled = true;
    turnOn.textContent = 'Turning on…';
    // It says what went wrong itself. The card stays if they can try again.
    await enablePush();
    await refresh();
    turnOn.disabled = false;
    turnOn.textContent = 'Turn on';
    if (card.hidden) close();
  });
  card.querySelector('[data-alerts="no"]').addEventListener('click', () => {
    setAlertsDeclined(true);
    card.hidden = true;
    close();
    if (steps.hidden) showToast('You can turn alerts on later in Edit Profile.', 'success');
  });
  refresh();
}

export function initHome() {
  const view = document.querySelector('.home-view');
  const now = new Date();
  const greeting = now.getHours() < 12 ? 'Good morning' : now.getHours() < 18 ? 'Good afternoon' : 'Good evening';
  const name = (state.user.displayName || state.user.email || '').trim().split(/[ @]/)[0];
  view.querySelector('h1').textContent = greeting + (name ? ', ' + name : '') + '.';
  view.querySelector('.home-date').textContent = now.toLocaleDateString(undefined, {
    weekday:'long', day:'numeric', month:'long'
  });
  syncHomeInbox();
  initAlertsCard(view);
  const ids = listVisibleCircles(state);
  view.querySelector('.home-circles').innerHTML = ids.map(id =>
    '<button data-go="feed" data-room="' + escapeAttr(id) + '"><span class="home-initial">' +
    escapeHTML(getInitials(circleLabel(id))) + '</span><strong>' + escapeHTML(circleLabel(id)) +
    '</strong><span aria-hidden="true">↗</span></button>'
  ).join('') + '<button data-go="create"><span class="home-initial">+</span>Start a circle</button>';

  view.addEventListener('click', event => {
    const button = event.target.closest('[data-go]');
    if (!button) return;
    const { go, room, post, event: eventId } = button.dataset;
    if (go === 'create') {
      circlesState.openCreate = true;
      loadPage('circles');
    } else {
      loadPage(go, { circle: room, postId: post, eventId });
    }
  });

  function watch(selector, request, render, empty) {
    const list = view.querySelector(selector);
    return onSnapshot(request, snap => {
      list.innerHTML = snap.docs.map(d => render(d.data(), d.id)).join('') ||
        '<p class="home-empty">' + empty + '</p>';
      // Refresh personal RSVPs for the four upcoming events after returning from Plans.
      list.querySelectorAll('[data-event]').forEach(button => {
        const ref = doc(db, 'events', button.dataset.event, 'rsvps', state.user.uid);
        getDoc(ref).then(rsvp => {
          button.querySelector('.home-rsvp').textContent = !rsvp.exists() ? 'RSVP' :
            rsvp.data().going === false ? "Can't go" : 'Going';
        }).catch(error => logError('RSVP unavailable', error));
      });
    }, error => {
      logError('Home section unavailable', error);
      list.innerHTML = '<p class="home-empty">Could not load this section. <button data-go="home">Retry</button></p>';
    });
  }
  const circles = getVisibleCircles(state);
  const stopPosts = watch('#homePosts', query(collection(db, 'posts'), where('circle','in',circles),
    orderBy('timestamp','desc'), limit(6)), postRow, 'No posts yet. <button data-go="feed">Write the first post</button>');
  const stopEvents = watch('#homeEvents', query(collection(db, 'events'), where('circle','in',circles),
    where('date','>=',Timestamp.fromDate(now)), orderBy('date','asc'), limit(4)), eventRow,
    'No upcoming events. <button data-go="events">Open the calendar</button>');
  const invitations = view.querySelector('.home-invites');
  const stopInvites = onSnapshot(query(collection(db, 'projects'),
    where('pendingInvites', 'array-contains', state.user.email.toLowerCase())), snap => {
    let dismissed = [];
    try { dismissed = JSON.parse(sessionStorage.getItem('enclaveDismissedInvites') || '[]'); } catch {}
    const open = snap.docs.filter(item => !Array.isArray(dismissed) || !dismissed.includes(item.id));
    invitations.hidden = !open.length;
    view.querySelector('#homeInvites').innerHTML = open.map(item =>
      '<button class="home-row" data-go="projects"><strong>' + escapeHTML(item.data().name || 'Shared project') +
      '</strong><span class="home-rsvp">Review invitation →</span></button>'
    ).join('');
  }, error => {
    invitations.hidden = true;
    logError('Project invitations unavailable', error);
  });
  return () => { stopPosts(); stopEvents(); stopInvites(); };
}

export function initYou() {
  document.getElementById('youName').textContent = state.user.displayName || state.user.email;
  const links = document.querySelector('.personal-links');
  links.querySelector('[data-personal="admin"]').hidden = !state.isAdmin;
  links.addEventListener('click', event => {
    const action = event.target.closest('[data-personal]')?.dataset.personal;
    if (!action) return;
    if (action === 'logout') return handleSignOut();
    if (action === 'profile') return loadPage('members', { member: state.user.uid });
    if (action === 'saved') return loadPage('feed', { view: 'saved' });
    loadPage(action);
  });
}
