import { collection, doc, getDoc, limit, onSnapshot, orderBy, query, Timestamp, where } from 'https://www.gstatic.com/firebasejs/9.23.0/firebase-firestore.js';
import { db } from '../../firebase.js';
import { state, messagesState, notificationsState, circlesState, projectsState } from '../state.js';
import { circleLabel, getInitials, getVisibleCircles, listVisibleCircles } from '../util/circles.js';
import { escapeAttr, escapeHTML } from '../util/escape.js';
import { relativeTime } from '../util/time.js';
import { openOnboarding } from '../ui/onboarding.js';
import { acceptProjectInvitation } from './projects.js';
import { pollStatus } from '../ui/poll.js';
import { loadPage } from '../util/shell-bridge.js';
import { handleSignOut } from '../auth/auth.js';
import { logError } from '../util/log.js';
import { enablePush, getAlertsOffer, setAlertsDeclined } from '../util/push.js';
import { showToast } from '../ui/toast.js';

const audience = id => id === 'all' ? 'All members' : circleLabel(id);

function updateActions(view) {
  const actions = view.querySelector('#homeActions');
  actions.hidden = !actions.querySelector('button');
}

function actionRow(page, param, id, title, detail, action, room = '') {
  return '<button class="home-row" data-go="' + page + '" data-' + param + '="' + escapeAttr(id) +
    '" data-room="' + escapeAttr(room) + '"><span><strong>' + escapeHTML(title) +
    '</strong><small>' + escapeHTML(detail) + '</small></span><span class="home-rsvp">' +
    escapeHTML(action) + ' →</span></button>';
}

export function syncHomeInbox() {
  const inbox = document.querySelector('.home-inbox');
  if (!inbox) return;
  const view = inbox.closest('.home-view');
  const uid = state.user?.uid;
  const unread = messagesState.conversations.filter(c => c.unreadCount?.[uid] > 0);
  view.querySelector('#homeUnread').innerHTML = unread.map(c => {
    const peer = c.members.find(id => id !== uid);
    const person = messagesState.members.find(m => m.uid === peer);
    const n = c.unreadCount[uid];
    return actionRow('messages', 'peer', peer, person?.name || 'Conversation',
      n + ' unread message' + (n === 1 ? '' : 's'), 'Read');
  }).join('');
  // The Messages directory isn't loaded until the first thread opens.
  // Look up just the people with unread conversations on this Home view.
  view.peerNames ||= new Map();
  view.querySelectorAll('#homeUnread [data-peer]').forEach(row => {
    const peer = row.dataset.peer;
    if (!peer || messagesState.members.some(m => m.uid === peer && m.name)) return;
    if (!view.peerNames.has(peer)) view.peerNames.set(peer,
      getDoc(doc(db,'users',peer)).then(d => d.data()?.name).catch(() => null));
    view.peerNames.get(peer).then(name => {
      if (name && row.isConnected) row.querySelector('strong').textContent = name;
    });
  });
  updateActions(view);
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

// Rolling seven-day recap. No new data is collected and no email is sent.
function watchWeek(view, circles, now) {
  const panel = view.querySelector('#weekDetails');
  const label = view.querySelector('#weekLabel');
  const start = Timestamp.fromMillis(now.getTime() - 7 * 86400000);
  const end = Timestamp.fromMillis(now.getTime() + 7 * 86400000);
  const groups = new Map();
  const queries = [
    ['posts','timestamp','desc'], ['briefings','publishedAt','desc'], ['events','date','asc']
  ];
  function render() {
    if (groups.size < queries.length) return;
    const rows = new Map();
    for (const [name] of queries) {
      for (const d of groups.get(name)) {
        const item = d.data();
        if (!rows.has(item.circle)) rows.set(item.circle, []);
        const bucket = rows.get(item.circle);
        if (name === 'events') {
          bucket.push(actionRow('events','event',d.id,item.title,
            item.date.toDate().toLocaleString(undefined,{weekday:'short',hour:'numeric',minute:'2-digit'}),'Plan',item.circle));
        } else if (name === 'briefings') {
          bucket.push(actionRow('briefings','edition',d.id,item.date || 'Briefing','Briefing','Read',item.circle));
        } else {
          const kind = item.poll ? 'Poll' : item.kind === 'discussion' ? 'Discussion' : item.kind === 'album' ? 'Album' : 'Post';
          bucket.push(actionRow('feed','post',d.id,String(item.topic || item.albumName || item.body || 'Shared photos').slice(0,90),
            kind + ' · ' + (item.authorName || 'Member'), pollStatus(item) || 'Read',item.circle));
        }
      }
    }
    const total = groups.get('posts').length + groups.get('briefings').length;
    const plans = groups.get('events').length;
    label.textContent = total + (total === 1 ? ' update' : ' updates') + ' this week · ' +
      plans + (plans === 1 ? ' plan' : ' plans') + ' ahead';
    panel.innerHTML = rows.size ? '<p class="form-help">Posts and briefings from the last 7 days, plus plans for the next 7.</p>' +
      [...rows.entries()].map(([room, items]) => '<h3>' + escapeHTML(audience(room)) +
        '</h3><div class="home-list">' + items.join('') + '</div>').join('') :
      '<p class="home-empty">No updates this week or plans in the next seven days.</p>';
  }
  const stops = queries.map(([name,field,direction]) => {
    const dates = name === 'events' ? [where(field,'>=',Timestamp.fromDate(now)), where(field,'<',end)] :
      [where(field,'>=',start)];
    return onSnapshot(query(collection(db,name),where('circle','in',circles), ...dates,orderBy(field,direction)), snap => {
      groups.set(name,snap.docs);
      render();
    }, error => {
      logError('Weekly catch-up unavailable',error);
      groups.delete(name);
      label.textContent = 'Refresh to retry';
      panel.innerHTML = '<button class="btn btn-ghost" data-go="home">Reload Home</button>';
    });
  });
  return () => stops.forEach(stop => stop());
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
  view.querySelector('#homeSetup').hidden = !state.needsOnboarding;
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
    if (go === 'setup') return openOnboarding();
    if (go === 'accept') return acceptProjectInvitation(button.dataset.project, button);
    if (go === 'projects') projectsState.activeProjectId = null;
    if (go === 'create') {
      circlesState.openCreate = true;
      loadPage('circles');
    } else {
      loadPage(go, { circle: room, postId: post, eventId, peer: button.dataset.peer, edition:button.dataset.edition });
    }
  });

  const uid = state.user.uid;
  const circles = getVisibleCircles(state);
  const stopWeek = watchWeek(view,circles,now);
  const scoped = name => query(collection(db, name), where('circle','in',circles));
  const failed = selector => error => {
    logError('Home section unavailable', error);
    view.querySelector(selector).innerHTML =
      '<p class="home-empty">Could not load this section. <button data-go="home">Retry</button></p>';
    updateActions(view);
  };
  const stopPosts = onSnapshot(query(scoped('posts'), orderBy('timestamp','desc'), limit(6)), snap => {
    view.querySelector('#homePosts').innerHTML = snap.docs.map(d => postRow(d.data(),d.id)).join('') ||
      '<p class="home-empty">No posts yet. <button data-go="feed">Write the first post</button></p>';
  }, failed('#homePosts'));
  // Ordering by an options field selects only poll documents, including older polls.
  const stopPolls = onSnapshot(query(scoped('posts'), orderBy('poll.multiple')), snap => {
    view.querySelector('#homeVotes').innerHTML = snap.docs.filter(d => pollStatus(d.data()) === 'Vote')
      .sort((a,b) => (b.data().timestamp?.toMillis() || 0) - (a.data().timestamp?.toMillis() || 0))
      .map(d => {
        const p = d.data();
        return actionRow('feed','post',d.id,String(p.body || 'Open poll').slice(0,120),
          'Poll · ' + audience(p.circle), 'Vote', p.circle);
      }).join('');
    updateActions(view);
  }, failed('#homeVotes'));

  let stops = [];
  const clearAnswers = () => { stops.forEach(stop => stop()); stops = []; };
  const stopEvents = onSnapshot(query(scoped('events'), where('date','>=',Timestamp.fromDate(now)),
    orderBy('date','asc'), limit(12)), snap => {
    clearAnswers();
    const list = view.querySelector('#homeEvents');
    list.innerHTML = snap.docs.slice(0,4).map(d => eventRow(d.data(),d.id)).join('') ||
      '<p class="home-empty">No upcoming events. <button data-go="events">Open the calendar</button></p>';
    const pending = view.querySelector('#homeAnswers');
    pending.replaceChildren();
    const rows = [];
    updateActions(view);
    snap.docs.forEach((d,i) => {
      const e = d.data();
      const status = list.children[i]?.querySelector('.home-rsvp');
      stops.push(onSnapshot(doc(d.ref,'rsvps',uid), answer => {
        const label = !answer.exists() ? 'RSVP' : answer.data().going === false ? "Can't go" : 'Going';
        if (status) status.textContent = label;
        rows[i] = !answer.exists() && e.createdBy !== uid ?
          actionRow('events','event',d.id,e.title, audience(e.circle) + ' · ' +
            e.date.toDate().toLocaleString(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}),
            'RSVP', e.circle) : '';
        pending.innerHTML = rows.join('');
        updateActions(view);
      }, error => logError('RSVP unavailable', error)));
    });
  }, error => {
    clearAnswers();
    view.querySelector('#homeAnswers').replaceChildren();
    failed('#homeEvents')(error);
  });
  const invitations = view.querySelector('.home-invites');
  const stopInvites = onSnapshot(query(collection(db, 'projects'),
    where('pendingInvites', 'array-contains', state.user.email.toLowerCase())), snap => {
    let dismissed = [];
    try { dismissed = JSON.parse(sessionStorage.getItem('enclaveDismissedInvites') || '[]'); } catch {}
    const open = snap.docs.filter(item => !Array.isArray(dismissed) || !dismissed.includes(item.id));
    invitations.hidden = !open.length;
    view.querySelector('#homeInvites').innerHTML = open.map(item =>
      '<div class="invite-choice"><button class="home-row" data-go="projects"><span><strong>' +
      escapeHTML(item.data().name || 'Shared project') + '</strong><small>Invited by ' +
      escapeHTML(item.data().memberNames?.[item.data().createdBy] || item.data().createdByName || 'a member') + ' · Review →</small></span></button>' +
      '<button class="btn btn-primary" data-go="accept" data-project="' + escapeAttr(item.id) +
      '">Accept</button></div>'
    ).join('');
  }, error => {
    invitations.hidden = true;
    logError('Project invitations unavailable', error);
  });
  return () => { stopWeek(); stopPosts(); stopPolls(); stopEvents(); clearAnswers(); stopInvites(); };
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
