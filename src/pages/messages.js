import { syncHomeInbox } from './home.js';
// Firebase
import {
  doc,
  collection,
  updateDoc,
  query,
  where,
  orderBy,
  limit,
  startAfter,
  onSnapshot,
  getDocs,
  getDocsFromServer,
  serverTimestamp,
  Timestamp,
  runTransaction,
  writeBatch,
  increment,
  deleteField
} from 'https://www.gstatic.com/firebasejs/9.23.0/firebase-firestore.js';
import { db } from '../../firebase.js';

// App state
import { state, messagesState } from '../state.js';

// Utilities
import { escapeHTML, escapeAttr, linkifyText, highlightMentions } from '../util/escape.js';
import { relativeTime, getFirestoreTimeMs } from '../util/time.js';
import { getInitials } from '../util/circles.js';
import { logError } from '../util/log.js';
import { syncURLState } from '../util/shell-bridge.js';

// UI helpers
import { showToast } from '../ui/toast.js';
import { openImageLightbox, uploadChatImage } from '../ui/photoAttach.js';

// Notifications
import { writeNotification } from './notifications.js';

// ─── Messages: time formatting ───────────────────────────────────────────────
var MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

var startOfDay = function(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
};

var formatClockTime = function(date) {
  var hours = date.getHours();
  var mins = date.getMinutes();
  var ampm = hours >= 12 ? 'PM' : 'AM';
  var h = hours % 12 || 12;
  return h + ':' + (mins < 10 ? '0' : '') + mins + ' ' + ampm;
};

// Day-chip label between message groups: Today / Yesterday / Jun 9
var formatDayLabel = function(date) {
  var now = new Date();
  var today = startOfDay(now);
  var yesterday = new Date(today.getTime() - 86400000);
  var msgDay = startOfDay(date);
  if (msgDay.getTime() === today.getTime()) return 'Today';
  if (msgDay.getTime() === yesterday.getTime()) return 'Yesterday';
  return MONTHS[date.getMonth()] + ' ' + date.getDate() +
    (date.getFullYear() !== now.getFullYear() ? ', ' + date.getFullYear() : '');
};

// Compact sidebar time: 3:42 PM today, Yesterday, else Jun 9
var formatListTime = function(ms) {
  if (!ms) return '';
  var date = new Date(ms);
  var now = new Date();
  var today = startOfDay(now);
  var yesterday = new Date(today.getTime() - 86400000);
  var msgDay = startOfDay(date);
  if (msgDay.getTime() === today.getTime()) return formatClockTime(date);
  if (msgDay.getTime() === yesterday.getTime()) return 'Yesterday';
  return MONTHS[date.getMonth()] + ' ' + date.getDate();
};

var PRESENCE_ONLINE_MS = 5 * 60 * 1000;
var TYPING_VISIBLE_MS = 8000;
var MESSAGE_PAGE = 100;
var MESSAGE_FILTER_KEY = 'enclave_message_filter';
var messagesListFilter = 'all';
var messagesListSearch = '';
var messagesMobileThreadOpen = false;

// Clock-skew-immune typing freshness: track when THIS client first saw
// each new typing timestamp and time the indicator from that local
// receipt moment. Comparing the server timestamp directly against the
// local clock breaks whenever the device clock is a few seconds off.
// Keyed by conversation id → { ms: lastSeenTypingValue, seenAt: localMs }.
var typingSeen = {};

var isMemberOnline = function(member) {
  var ms = member ? getFirestoreTimeMs(member.lastSeen) : 0;
  return ms > 0 && Date.now() - ms < PRESENCE_ONLINE_MS;
};

var getConversationId = function(uidA, uidB) {
  return [uidA, uidB].sort().join('__');
};

var getConversationPeerId = function(conversation) {
  var members = Array.isArray(conversation.members) ? conversation.members : [];
  return members.filter(function(uid) {
    return uid !== (state.user && state.user.uid);
  })[0] || null;
};

var getConversationSortValue = function(conversation) {
  var ts = conversation.updatedAt || conversation.createdAt;
  if (ts && typeof ts.toMillis === 'function') return ts.toMillis();
  if (ts && typeof ts.toDate === 'function') return ts.toDate().getTime();
  return 0;
};

var findMessageMember = function(uid) {
  return messagesState.members.find(function(member) {
    return member.uid === uid;
  }) || null;
};

var findConversationForPeer = function(peerId) {
  return messagesState.conversations.find(function(conversation) {
    return getConversationPeerId(conversation) === peerId;
  }) || null;
};

var getConversationUnreadCount = function(conversation) {
  if (!conversation || !state.user) return 0;

  var unreadCount = conversation.unreadCount || {};
  var value = unreadCount[state.user.uid];
  return typeof value === 'number' && value > 0 ? value : 0;
};

var syncMessagesUnreadState = function() {
  var total = 0;
  var unreadConversations = 0;

  messagesState.conversations.forEach(function(conversation) {
    var unread = getConversationUnreadCount(conversation);
    total += unread;
    if (unread > 0) unreadConversations += 1;
  });

  messagesState.totalUnread = total;
  syncHomeInbox();

  document.querySelectorAll('[data-page="messages"]').forEach(function(link) {
    var badge = link.querySelector('.messages-nav-badge');
    if (total > 0) {
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'messages-nav-badge';
        link.appendChild(badge);
      }
      badge.textContent = total > 99 ? '99+' : String(total);
    } else if (badge) {
      badge.remove();
    }
  });

  var sidebarCount = document.getElementById('messagesSidebarCount');
  if (sidebarCount) {
    sidebarCount.hidden = total <= 0;
    sidebarCount.textContent = total > 0 ? (total > 99 ? '99+' : String(total)) + ' unread' : '';
  }

  var filterCount = document.getElementById('messagesUnreadFilterCount');
  if (filterCount) filterCount.textContent = unreadConversations > 99 ? '99+' : String(unreadConversations);
};

// Typing pings and read receipts call the renderers every few seconds, so
// leave the page alone unless something it shows has changed.
var renderedHTML = new WeakMap();

var setHTML = function(el, html) {
  if (renderedHTML.get(el) === html) return false;
  renderedHTML.set(el, html);
  el.innerHTML = html;
  return true;
};

// On a phone the people list can cover the selected chat.
var isThreadShowing = function(conversationId) {
  var listEl = document.getElementById('messagesThreadList');
  return !!listEl && listEl.getClientRects().length > 0 &&
    messagesState.activeConversationId === conversationId;
};

var markConversationRead = function(conversationId) {
  if (!state.user || !conversationId || !isThreadShowing(conversationId)) return Promise.resolve();

  var conversation = messagesState.conversations.find(function(item) {
    return item.id === conversationId;
  });
  if (!conversation) return Promise.resolve();

  var unread = getConversationUnreadCount(conversation);
  if (unread <= 0) return Promise.resolve();

  if (!conversation.unreadCount) conversation.unreadCount = {};
  if (!conversation.readBy) conversation.readBy = {};
  var previousReadAt = conversation.readBy[state.user.uid];
  conversation.unreadCount[state.user.uid] = 0;
  conversation.readBy[state.user.uid] = Timestamp.now();
  syncMessagesUnreadState();
  renderMessagesPeopleList();

  var payload = {};
  payload['unreadCount.' + state.user.uid] = 0;
  payload['readBy.' + state.user.uid] = serverTimestamp();

  return updateDoc(doc(db, 'conversations', conversationId), payload).catch(function(err) {
    logError('Failed to mark conversation read', err);
    var currentConversation = messagesState.conversations.find(function(item) {
      return item.id === conversationId;
    }) || conversation;
    if (!currentConversation.unreadCount) currentConversation.unreadCount = {};
    if (!currentConversation.readBy) currentConversation.readBy = {};
    currentConversation.unreadCount[state.user.uid] = unread;
    if (previousReadAt) currentConversation.readBy[state.user.uid] = previousReadAt;
    else delete currentConversation.readBy[state.user.uid];
    syncMessagesUnreadState();
    renderMessagesPeopleList();
    showToast('Could not mark the conversation as read.', 'error');
  });
};

var syncMessagesLayout = function() {
  var shell = document.querySelector('.messages-shell');
  if (shell) {
    shell.classList.toggle('has-active-thread', !!messagesState.activePeerId && messagesMobileThreadOpen);
  }
};

var syncMessagesFilterUI = function() {
  document.querySelectorAll('[data-messages-filter]').forEach(function(btn) {
    var active = btn.dataset.messagesFilter === messagesListFilter;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
};

var renderMessagesPeopleList = function() {
  var list = document.getElementById('messagesPeopleList');
  if (!list) return;

  if (messagesState.membersStatus !== 'ready') {
    if (messagesState.membersStatus === 'failed') {
      setHTML(list, '<div class="messages-empty-state text-muted">Failed to load members.</div>');
    }
    return;
  }

  if (messagesState.members.length === 0) {
    setHTML(list, '<div class="empty-state"><div class="empty-state-title">No members found</div><p class="empty-state-text">Members will appear here once they\'ve signed in.</p></div>');
    var noMembersSummary = document.getElementById('messagesResultsSummary');
    if (noMembersSummary) noMembersSummary.textContent = 'No people available';
    return;
  }

  var convByPeer = {};
  messagesState.conversations.forEach(function(conversation) {
    var peerId = getConversationPeerId(conversation);
    if (peerId) convByPeer[peerId] = conversation;
  });

  var members = messagesState.members.slice().sort(function(a, b) {
    var convA = convByPeer[a.uid];
    var convB = convByPeer[b.uid];

    if (convA && convB) {
      return getConversationSortValue(convB) - getConversationSortValue(convA);
    }
    if (convA) return -1;
    if (convB) return 1;
    return (a.name || a.email || '').localeCompare(b.name || b.email || '');
  });

  syncMessagesUnreadState();

  var searchTerm = messagesListSearch.toLowerCase();
  members = members.filter(function(member) {
    var conversation = convByPeer[member.uid] || null;
    if (messagesListFilter === 'unread' && getConversationUnreadCount(conversation) <= 0) return false;
    if (!searchTerm) return true;
    var haystack = [
      member.name,
      member.email,
      member.role,
      conversation && conversation.lastMessage
    ].join(' ').toLowerCase();
    return haystack.indexOf(searchTerm) !== -1;
  });

  var resultsSummary = document.getElementById('messagesResultsSummary');
  if (resultsSummary) {
    var resultLabel = messagesListFilter === 'unread' ? 'unread conversation' : 'person';
    resultsSummary.textContent = members.length + ' ' + resultLabel + (members.length === 1 ? '' : 's') +
      (messagesListSearch ? ' matching "' + messagesListSearch + '"' : '');
  }

  if (members.length === 0) {
    var emptyTitle = messagesListSearch ? 'No matching conversations' : 'You are all caught up';
    var emptyText = messagesListSearch
      ? 'Try another name, role, email, or message.'
      : 'There are no unread conversations right now.';
    setHTML(list, '<div class="messages-empty-state"><div class="empty-state-title">' + escapeHTML(emptyTitle) + '</div><p class="empty-state-text">' + escapeHTML(emptyText) + '</p><button type="button" class="btn btn-ghost" data-reset-messages-view>Show everyone</button></div>');
    var resetBtn = list.querySelector('[data-reset-messages-view]');
    if (resetBtn) resetBtn.onclick = function() {
      messagesListFilter = 'all';
      messagesListSearch = '';
      var searchInput = document.getElementById('messagesSearchInput');
      if (searchInput) searchInput.value = '';
      try { localStorage.setItem(MESSAGE_FILTER_KEY, messagesListFilter); } catch (e) {}
      syncMessagesFilterUI();
      renderMessagesPeopleList();
    };
    return;
  }

  var changed = setHTML(list, members.map(function(member) {
    var active = member.uid === messagesState.activePeerId ? ' active' : '';
    var initials = escapeHTML(getInitials(member.name || member.email || '?'));
    var name = escapeHTML(member.name || member.email || 'Member');
    var conversation = convByPeer[member.uid] || null;
    var unread = getConversationUnreadCount(conversation);
    var online = isMemberOnline(member);
    var timeLabel = conversation ? formatListTime(getConversationSortValue(conversation)) : '';

    var preview;
    if (conversation && conversation.lastMessage) {
      var youPrefix = state.user && conversation.lastSenderId === state.user.uid ? 'You: ' : '';
      preview = escapeHTML(youPrefix + conversation.lastMessage);
    } else {
      preview = escapeHTML(member.role || member.email || 'No messages yet.');
    }

    return '' +
      '<button class="messages-person' + active + (unread > 0 ? ' unread' : '') + '" type="button" data-open-message="' + escapeAttr(member.uid) + '">' +
        '<div class="messages-person-avatar' + (online ? ' online' : '') + '">' + initials + '</div>' +
        '<div class="messages-person-meta">' +
          '<div class="messages-person-name-row">' +
            '<div class="messages-person-name">' + name + '</div>' +
            (timeLabel ? '<span class="messages-person-time' + (unread > 0 ? ' unread' : '') + '">' + escapeHTML(timeLabel) + '</span>' : '') +
          '</div>' +
          '<div class="messages-person-preview-row">' +
            '<div class="messages-person-preview">' + preview + '</div>' +
            (unread > 0 ? '<span class="messages-unread-badge">' + escapeHTML(unread > 99 ? '99+' : String(unread)) + '</span>' : '') +
          '</div>' +
        '</div>' +
      '</button>';
  }).join(''));

  if (changed) list.querySelectorAll('[data-open-message]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      messagesMobileThreadOpen = true;
      openMessageThread(btn.dataset.openMessage);
    });
  });
  syncMessagesLayout();
};

// Whether the open thread's peer is typing right now, using the
// local-receipt freshness cache.
var isPeerTyping = function() {
  var peer = findMessageMember(messagesState.activePeerId);
  if (!peer) return false;

  var conversation = messagesState.conversations.find(function(item) {
    return item.id === messagesState.activeConversationId;
  }) || null;
  if (!conversation) return false;

  var typingMs = conversation.typing
    ? getFirestoreTimeMs(conversation.typing[peer.uid])
    : 0;
  var entry = typingSeen[conversation.id];
  if (typingMs > 0 && (!entry || typingMs > entry.ms)) {
    entry = { ms: typingMs, seenAt: Date.now() };
    typingSeen[conversation.id] = entry;
  }
  return typingMs > 0 && !!entry &&
    Date.now() - entry.seenAt < TYPING_VISIBLE_MS;
};

// Animated three-dots bubble pinned to the end of the thread, so typing
// is visible even when the header has scrolled out of view.
var syncTypingBubble = function() {
  var listEl = document.getElementById('messagesThreadList');
  if (!listEl) return;

  var bubble = document.getElementById('typingBubbleRow');
  var typing = isPeerTyping();

  if (typing && !bubble) {
    var nearBottom = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 150;
    bubble = document.createElement('div');
    bubble.id = 'typingBubbleRow';
    bubble.className = 'message-bubble-row';
    bubble.innerHTML = '<div class="message-bubble message-typing-bubble" aria-label="Typing">' +
      '<span class="typing-dot"></span><span class="typing-dot"></span><span class="typing-dot"></span>' +
    '</div>';
    listEl.appendChild(bubble);
    if (nearBottom) listEl.scrollTop = listEl.scrollHeight;
  } else if (!typing && bubble && bubble.parentNode) {
    bubble.parentNode.removeChild(bubble);
  }
};

// Header subtitle: typing… beats presence; presence is online / last seen.
// Re-checks itself shortly after showing "typing…" so it expires cleanly.
var presenceRefreshTimer = null;

var renderThreadPresence = function() {
  var subtitleEl = document.getElementById('messagesThreadSubtitle');
  if (!subtitleEl) return;

  if (presenceRefreshTimer) {
    clearTimeout(presenceRefreshTimer);
    presenceRefreshTimer = null;
  }

  var peer = findMessageMember(messagesState.activePeerId);
  if (!peer) {
    subtitleEl.textContent = 'Choose someone to start chatting.';
    subtitleEl.classList.remove('typing');
    return;
  }

  if (isPeerTyping()) {
    subtitleEl.textContent = 'typing…';
    subtitleEl.classList.add('typing');
    syncTypingBubble();
    presenceRefreshTimer = setTimeout(renderThreadPresence, 2000);
    return;
  }
  syncTypingBubble();

  subtitleEl.classList.remove('typing');
  if (isMemberOnline(peer)) {
    subtitleEl.textContent = 'online';
  } else {
    var lastSeenMs = getFirestoreTimeMs(peer.lastSeen);
    subtitleEl.textContent = lastSeenMs > 0
      ? 'last seen ' + relativeTime(new Date(lastSeenMs))
      : (peer.role || peer.email || 'Direct conversation');
  }
};

// Live presence for the open thread's peer (lastSeen heartbeats are
// written every 60s by the shell). Re-subscribes only when the open
// peer actually changes.
var presencePeerId = null;

var ensurePeerPresence = function() {
  if (messagesState.activePeerId === presencePeerId && messagesState.unsubscribePeer) return;
  presencePeerId = messagesState.activePeerId;
  subscribePeerPresence(presencePeerId);
};

var subscribePeerPresence = function(peerId) {
  if (messagesState.unsubscribePeer) {
    messagesState.unsubscribePeer();
    messagesState.unsubscribePeer = null;
  }
  if (!peerId) return;

  messagesState.unsubscribePeer = onSnapshot(doc(db, 'users', peerId), function(snap) {
    if (!snap.exists()) return;
    var member = findMessageMember(peerId);
    if (member) member.lastSeen = (snap.data() || {}).lastSeen || member.lastSeen;
    renderThreadPresence();
  }, function(err) {
    logError('Peer presence subscribe error', err);
  });
};

var renderMessageBubble = function(message, mine, peerReadAtMs, imageIndexRef) {
  var createdMs = getFirestoreTimeMs(message.createdAt);
  var timeLabel = message.pending ? 'Sending…'
    : (createdMs > 0 ? formatClockTime(new Date(createdMs)) : '');
  var ticksHtml = '';
  if (mine && !message.pending) {
    var seen = peerReadAtMs > 0 && createdMs > 0 && createdMs <= peerReadAtMs;
    ticksHtml = '<span class="message-ticks' + (seen ? ' seen' : '') + '">' + (seen ? '✓✓' : '✓') + '</span>';
  }

  var imageHtml = '';
  if (message.imageUrl) {
    // Known dimensions hold the photo's space, so the chat doesn't shift
    // when it arrives.
    var sizeAttrs = message.imageW > 0 && message.imageH > 0
      ? ' width="' + Number(message.imageW) + '" height="' + Number(message.imageH) + '"'
      : '';
    imageHtml = '<button type="button" class="message-image" data-msg-image="' + imageIndexRef.list.length + '" aria-label="View photo">' +
      '<img src="' + escapeAttr(message.imageUrl) + '" alt="Photo"' + sizeAttrs + ' loading="lazy" />' +
    '</button>';
    imageIndexRef.list.push({ url: message.imageUrl });
  }

  var bodyHtml = message.body
    ? '<span class="message-bubble-body">' + highlightMentions(linkifyText(escapeHTML(message.body))) + '</span>'
    : '';

  return '<div class="message-bubble' + (message.imageUrl ? ' has-image' : '') + '">' +
    imageHtml +
    '<span class="message-bubble-line">' +
      bodyHtml +
      '<span class="message-bubble-meta-inline">' + escapeHTML(timeLabel) + ticksHtml + '</span>' +
    '</span>' +
  '</div>';
};

// ─── Messages held for each chat ─────────────────────────────────────────────
// The live listener only covers the newest page. Everything seen this session
// is kept by id, so a message that slides out of that page stays on screen and
// loading older ones can't repeat it.
var openThread = function(conversationId) {
  var threads = messagesState.threads;
  if (!threads[conversationId]) {
    threads[conversationId] = {
      byId:         new Map(),
      messages:     [],     // byId in order, oldest first
      oldestDoc:    null,   // where "Load older messages" continues from
      hasMore:      false,
      loaded:       false,
      loadingOlder: false,
      failed:       false
    };
  }
  return threads[conversationId];
};

var activeThread = function() {
  return messagesState.threads[messagesState.activeConversationId] || null;
};

var toMessage = function(d) {
  var data = d.data({ serverTimestamps: 'estimate' });
  data.id = d.id;
  data.pending = d.metadata.hasPendingWrites;
  return data;
};

// Same order as the query, reversed. Messages still sending go last.
var compareMessages = function(a, b) {
  if (a.pending !== b.pending) return a.pending ? 1 : -1;
  var x = a.createdAt || {};
  var y = b.createdAt || {};
  return (x.seconds || 0) - (y.seconds || 0) ||
    (x.nanoseconds || 0) - (y.nanoseconds || 0) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
};

var addMessages = function(thread, docs) {
  docs.forEach(function(d) { thread.byId.set(d.id, toMessage(d)); });
  thread.messages = Array.from(thread.byId.values()).sort(compareMessages);
};

// Newest page from the live listener.
var applyLivePage = function(thread, snap) {
  var sent = snap.docs.filter(function(d) { return !d.metadata.hasPendingWrites; });
  var oldest = sent[sent.length - 1] || null;

  // After a long time offline the new page may not reach back to what's held.
  // Start again from it rather than hide the gap.
  var joinsUp = sent.some(function(d) {
    var held = thread.byId.get(d.id);
    return held && !held.pending;
  });
  if (oldest && !joinsUp) {
    thread.byId.clear();
    thread.oldestDoc = null;
  }

  // Newer messages push old ones out of the page; those stay. Anything else
  // that leaves it is really gone, such as a message that failed to send.
  snap.docChanges().forEach(function(change) {
    if (change.type !== 'removed') return;
    if (oldest && compareMessages(toMessage(change.doc), toMessage(oldest)) < 0) return;
    thread.byId.delete(change.doc.id);
  });

  addMessages(thread, snap.docs);

  if (oldest && (!thread.oldestDoc ||
      compareMessages(toMessage(oldest), toMessage(thread.oldestDoc)) < 0)) {
    thread.oldestDoc = oldest;
    thread.hasMore = snap.size >= MESSAGE_PAGE;
  }

  // An empty answer while offline only means nothing is known yet.
  if (!snap.empty || !snap.metadata.fromCache) thread.loaded = true;
  thread.failed = false;
};

// ─── Thread rendering ─────────────────────────────────────────────────────────
// Set when a chat is opened or a message is sent: the next render goes to the
// newest message wherever the reader was.
var showLatest = false;

var threadNotice = function(title, text) {
  return '<div class="empty-state"><div class="empty-state-title">' + escapeHTML(title) + '</div>' +
    '<p class="empty-state-text">' + escapeHTML(text) + '</p></div>';
};

var threadStatus = function(text) {
  return '<div class="messages-empty-state text-muted" role="status">' + escapeHTML(text) + '</div>';
};

// What the chat pane says when there are no messages to show, or '' if there are.
var getThreadPlaceholder = function(peer, thread) {
  var loading = threadStatus('Loading messages…');
  if (!peer) {
    if (messagesState.membersStatus === 'loading') return loading;
    if (messagesState.membersStatus === 'failed') return threadStatus('Failed to load members.');
    return threadNotice('No conversation selected', 'Choose a member to start or continue a conversation.');
  }
  if (thread && thread.messages.length > 0) return '';
  if (thread && thread.failed) return threadStatus('Failed to load messages. Open the chat again to retry.');
  if (thread && !thread.loaded) return loading;
  if (!thread && messagesState.conversationsStatus === 'loading') return loading;
  if (!thread && messagesState.conversationsStatus === 'failed') return threadStatus('Failed to load conversations.');
  return threadNotice('No messages yet', 'Send the first message to start the conversation.');
};

var buildThreadHTML = function(thread, peerReadAtMs, imageIndexRef) {
  var html = thread.hasMore
    ? '<div class="messages-load-older"><button type="button" class="btn btn-ghost" id="loadOlderMessagesBtn">' +
      (thread.loadingOlder ? 'Loading...' : 'Load older messages') + '</button></div>'
    : '';
  var previousMessage = null;
  var previousDayKey = '';

  thread.messages.forEach(function(message) {
    var mine = message.authorId === (state.user && state.user.uid);
    var createdMs = getFirestoreTimeMs(message.createdAt);

    // Day chip whenever the calendar day changes
    var dayKey = '';
    if (createdMs > 0) {
      var msgDate = new Date(createdMs);
      dayKey = msgDate.getFullYear() + '-' + msgDate.getMonth() + '-' + msgDate.getDate();
      if (dayKey !== previousDayKey) {
        html += '<div class="message-day-separator"><span>' + escapeHTML(formatDayLabel(msgDate)) + '</span></div>';
      }
    }

    var isGrouped = !!(previousMessage &&
      dayKey === previousDayKey &&
      previousMessage.authorId === message.authorId &&
      (createdMs - getFirestoreTimeMs(previousMessage.createdAt)) <= 300000);

    html += '<div class="message-bubble-row' + (mine ? ' mine' : '') + (isGrouped ? ' grouped' : '') +
        '" data-message-id="' + escapeAttr(message.id) + '">' +
      renderMessageBubble(message, mine, peerReadAtMs, imageIndexRef) +
    '</div>';

    previousMessage = message;
    previousDayKey = dayKey;
  });

  return html;
};

// The first message in view and where it sits, so a redraw can put it back.
var getScrollAnchor = function(listEl) {
  var top = listEl.getBoundingClientRect().top;
  var row = Array.from(listEl.querySelectorAll('[data-message-id]')).find(function(el) {
    return el.getBoundingClientRect().bottom > top;
  });
  return row ? { id: row.dataset.messageId, top: row.getBoundingClientRect().top } : null;
};

var restoreScrollAnchor = function(listEl, anchor) {
  var row = anchor && Array.from(listEl.querySelectorAll('[data-message-id]')).find(function(el) {
    return el.dataset.messageId === anchor.id;
  });
  if (row) listEl.scrollTop += row.getBoundingClientRect().top - anchor.top;
};

var isNearLatest = function(listEl) {
  return listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 150;
};

var renderMessagesThread = function() {
  var titleEl = document.getElementById('messagesThreadTitle');
  var subtitleEl = document.getElementById('messagesThreadSubtitle');
  var listEl = document.getElementById('messagesThreadList');
  var inputEl = document.getElementById('messagesComposeInput');
  var sendBtn = document.getElementById('messagesSendBtn');
  var photoBtn = document.getElementById('messagesPhotoBtn');

  if (!titleEl || !subtitleEl || !listEl || !inputEl || !sendBtn) return;

  var peer = findMessageMember(messagesState.activePeerId);
  var thread = activeThread();

  var headerAvatar = document.getElementById('messagesThreadHeaderAvatar');
  if (headerAvatar) {
    if (peer) {
      headerAvatar.textContent = getInitials(peer.name || peer.email || '?');
      headerAvatar.style.display = 'flex';
      headerAvatar.classList.toggle('online', isMemberOnline(peer));
    } else {
      headerAvatar.textContent = '';
      headerAvatar.style.display = 'none';
    }
  }

  titleEl.textContent = peer ? (peer.name || peer.email || 'Member') : 'Select a member';
  renderThreadPresence();
  if (peer) ensurePeerPresence();
  else inputEl.value = '';
  inputEl.disabled = !peer;
  sendBtn.disabled = !peer;
  if (photoBtn) photoBtn.disabled = !peer;

  var placeholder = getThreadPlaceholder(peer, thread);
  if (placeholder) {
    setHTML(listEl, placeholder);
    return;
  }

  var activeConversation = messagesState.conversations.find(function(conversation) {
    return conversation.id === messagesState.activeConversationId;
  }) || null;
  var peerReadAt = activeConversation && activeConversation.readBy
    ? activeConversation.readBy[peer.uid]
    : null;
  var imageIndexRef = { list: [] };
  var html = buildThreadHTML(thread, getFirestoreTimeMs(peerReadAt), imageIndexRef);

  // Follow new messages only for someone already reading the latest ones.
  // Anyone further up keeps their place.
  var toLatest = showLatest || isNearLatest(listEl);
  var anchor = toLatest ? null : getScrollAnchor(listEl);
  var olderBtnFocused = !!document.activeElement && document.activeElement.id === 'loadOlderMessagesBtn';

  if (setHTML(listEl, html)) {
    var olderBtn = document.getElementById('loadOlderMessagesBtn');
    if (olderBtn) {
      olderBtn.addEventListener('click', loadOlderMessages);
      if (olderBtnFocused) olderBtn.focus({ preventScroll: true });
    }

    listEl.querySelectorAll('[data-msg-image]').forEach(function(btn) {
      btn.addEventListener('click', function() {
        openImageLightbox(imageIndexRef.list, parseInt(btn.getAttribute('data-msg-image'), 10) || 0);
      });
    });

    // Re-append the typing bubble the redraw wiped
    syncTypingBubble();
    restoreScrollAnchor(listEl, anchor);
  }

  if (toLatest) listEl.scrollTop = listEl.scrollHeight;
  // Scrolling does nothing while the people list covers the chat on a phone.
  if (listEl.clientHeight > 0) showLatest = false;
};

var closeThread = function() {
  if (messagesState.unsubscribeThread) {
    messagesState.unsubscribeThread();
    messagesState.unsubscribeThread = null;
  }
  messagesState.activeConversationId = null;
};

var subscribeMessageThread = function(conversationId) {
  if (messagesState.activeConversationId === conversationId && messagesState.unsubscribeThread) return;
  closeThread();
  messagesState.activeConversationId = conversationId;
  showLatest = true;

  var thread = openThread(conversationId);
  var q = query(
    collection(db, 'conversations', conversationId, 'messages'),
    orderBy('createdAt', 'desc'),
    limit(MESSAGE_PAGE)
  );

  messagesState.unsubscribeThread = onSnapshot(q, { includeMetadataChanges: true }, function(snap) {
    applyLivePage(thread, snap);
    renderMessagesThread();
    markConversationRead(conversationId);
  }, function(err) {
    logError('Failed to load thread', err);
    // Firestore has ended this listener. Clearing it lets the chat be reopened.
    messagesState.unsubscribeThread = null;
    thread.failed = true;
    renderMessagesThread();
  });
};

var loadOlderMessages = function() {
  var conversationId = messagesState.activeConversationId;
  var thread = activeThread();
  if (!thread || thread.loadingOlder || !thread.hasMore || !thread.oldestDoc) return;
  var from = thread.oldestDoc;
  thread.loadingOlder = true;
  renderMessagesThread();

  getDocsFromServer(query(
    collection(db, 'conversations', conversationId, 'messages'),
    orderBy('createdAt', 'desc'),
    startAfter(from),
    limit(MESSAGE_PAGE)
  )).then(function(snap) {
    if (thread.oldestDoc !== from) return;   // applyLivePage started again meanwhile
    addMessages(thread, snap.docs);
    thread.hasMore = snap.size >= MESSAGE_PAGE;
    if (!snap.empty) thread.oldestDoc = snap.docs[snap.size - 1];
  }).catch(function(err) {
    logError('Load older messages error', err);
    showToast('Failed to load older messages.', 'error');
  }).finally(function() {
    thread.loadingOlder = false;
    if (messagesState.activeConversationId === conversationId) renderMessagesThread();
  });
};

var selectLatestConversation = function() {
  if (messagesState.activePeerId || messagesState.conversations.length === 0) return;
  messagesState.activePeerId = getConversationPeerId(messagesState.conversations[0]);
};

// Connects the selected person to their chat, if they have one yet.
var syncActiveThread = function() {
  var conversation = messagesState.activePeerId
    ? findConversationForPeer(messagesState.activePeerId)
    : null;
  if (conversation) subscribeMessageThread(conversation.id);
  else closeThread();

  renderMessagesPeopleList();
  syncMessagesLayout();
  renderMessagesThread();
  if (conversation) markConversationRead(conversation.id);
};

var openMessageThread = function(peerId) {
  messagesState.activePeerId = peerId;
  showLatest = true;
  syncURLState();
  syncActiveThread();
};

var loadMessageMembers = function() {
  getDocs(collection(db, 'users')).then(function(snap) {
    var members = [];
    snap.forEach(function(d) {
      if (!state.user || d.id === state.user.uid) return;
      var data = d.data();
      data.uid = d.id;
      members.push(data);
    });

    members.sort(function(a, b) {
      return (a.name || a.email || '').localeCompare(b.name || b.email || '');
    });

    if (state.currentPage !== 'messages') return;
    messagesState.members = members;
    messagesState.membersStatus = 'ready';

    if (!findMessageMember(messagesState.activePeerId)) messagesState.activePeerId = null;
    selectLatestConversation();
    if (!messagesState.activePeerId && members.length > 0) messagesState.activePeerId = members[0].uid;

    syncActiveThread();
  }).catch(function(err) {
    logError('Failed to load message members', err);
    // The list from an earlier visit is still good.
    if (messagesState.membersStatus === 'ready') return;
    messagesState.membersStatus = 'failed';
    renderMessagesPeopleList();
    renderMessagesThread();
  });
};

export const subscribeConversations = function() {
  if (!state.user) return;

  if (messagesState.unsubscribeConversations) {
    messagesState.unsubscribeConversations();
    messagesState.unsubscribeConversations = null;
  }

  var q = query(
    collection(db, 'conversations'),
    where('members', 'array-contains', state.user.uid)
  );

  messagesState.unsubscribeConversations = onSnapshot(q, function(snap) {
    var conversations = [];
    snap.forEach(function(d) {
      var data = d.data();
      data.id = d.id;
      conversations.push(data);
    });

    conversations.sort(function(a, b) {
      return getConversationSortValue(b) - getConversationSortValue(a);
    });

    messagesState.conversations = conversations;
    messagesState.conversationsStatus = 'ready';
    syncMessagesUnreadState();

    if (state.currentPage !== 'messages') return;
    selectLatestConversation();
    syncActiveThread();
  }, function(err) {
    logError('Failed to load conversations', err);
    messagesState.conversationsStatus = 'failed';
    var list = document.getElementById('messagesPeopleList');
    if (list) {
      setHTML(list, '<div class="messages-empty-state text-muted">Failed to load conversations.</div>');
    }
    renderMessagesThread();
  });
};

// ─── Typing indicator pings ──────────────────────────────────────────────────
// Throttled write of typing.{uid} on the conversation doc; the peer's
// conversation listener picks it up. Displayed for TYPING_VISIBLE_MS.
var lastTypingWriteMs = 0;

var sendTypingPing = function() {
  if (!state.user || !messagesState.activeConversationId) return;
  var nowMs = Date.now();
  if (nowMs - lastTypingWriteMs < 2500) return;
  lastTypingWriteMs = nowMs;

  var payload = {};
  payload['typing.' + state.user.uid] = serverTimestamp();
  updateDoc(doc(db, 'conversations', messagesState.activeConversationId), payload).catch(function(err) {
    // Best-effort (the conversation may not exist yet), but surface the
    // error in the console so rule rejections are diagnosable.
    logError('Typing ping failed', err);
  });
};

// A person's first message has to create the conversation before the rules let
// anything be written inside it.
var ensureConversation = function(conversationId, peerId) {
  var ref = doc(db, 'conversations', conversationId);
  return runTransaction(db, function(tx) {
    return tx.get(ref).then(function(snap) {
      if (snap.exists()) return;
      tx.set(ref, {
        members: [state.user.uid, peerId].sort(),
        updatedAt: serverTimestamp()
      });
    });
  });
};

// Shared send path for text and photo messages.
// content: { body } and/or { imageUrl, imagePath, imageW, imageH }
// onQueued runs once the message is in the chat, marked as sending. The
// promise settles when the server has accepted or refused it.
var sendMessage = function(peerId, content, onQueued) {
  if (!state.user || !peerId) return Promise.resolve();

  var user = state.user;
  var body = content.body || '';
  var existing = findConversationForPeer(peerId);
  var conversationId = existing ? existing.id : getConversationId(user.uid, peerId);
  var preview = content.imageUrl
    ? '📷 Photo'
    : (body.length > 120 ? body.slice(0, 117) + '...' : body);

  var commit = function() {
    var messageDoc = {
      authorId: user.uid,
      authorName: user.displayName || user.email || 'Member',
      body: body,
      createdAt: serverTimestamp()
    };
    if (content.imageUrl) {
      messageDoc.imageUrl = content.imageUrl;
      messageDoc.imagePath = content.imagePath || '';
      messageDoc.imageW = content.imageW || 0;
      messageDoc.imageH = content.imageH || 0;
    }

    // One batch, so the preview and unread count can't change without the message.
    var batch = writeBatch(db);
    batch.set(doc(collection(db, 'conversations', conversationId, 'messages')), messageDoc);
    batch.set(doc(db, 'conversations', conversationId), {
      updatedAt: serverTimestamp(),
      lastMessage: preview,
      lastSenderId: user.uid,
      unreadCount: { [user.uid]: 0, [peerId]: increment(1) },
      readBy: { [user.uid]: serverTimestamp() },
      typing: { [user.uid]: deleteField() }
    }, { merge: true });
    lastTypingWriteMs = 0;

    if (messagesState.activePeerId === peerId) {
      showLatest = true;
      if (state.currentPage === 'messages') subscribeMessageThread(conversationId);
    }
    var sent = batch.commit();
    if (onQueued) onQueued();
    return sent;
  };

  var ready = existing ? Promise.resolve() : ensureConversation(conversationId, peerId);
  return ready.then(commit).then(function() {
    var actor = user.displayName || user.email || 'Member';
    writeNotification(peerId, 'message', content.imageUrl
      ? actor + ' sent you a photo'
      : actor + ' sent you a message', {
      page: 'messages',
      params: { peer: user.uid }
    });
  });
};

// True while a first message is creating its conversation.
var startingConversation = false;

var handleSendMessage = function() {
  var input = document.getElementById('messagesComposeInput');
  var peerId = messagesState.activePeerId;
  if (!input || !peerId || startingConversation) return;

  var text = input.value;
  var body = text.trim();
  if (!body) return;

  startingConversation = true;
  input.readOnly = true;
  var release = function() {
    startingConversation = false;
    input.readOnly = false;
  };

  sendMessage(peerId, { body: body }, function() {
    release();
    input.value = '';
    input.style.height = 'auto';
    input.focus();
  }).catch(function(err) {
    logError('Failed to send message', err);
    release();
    // Give the text back unless they've started another message or moved on.
    var restore = input.isConnected && !input.value && messagesState.activePeerId === peerId;
    if (restore) input.value = text;
    showToast(restore
      ? 'Message not sent. Your text is back in the box.'
      : 'Message not sent: ' + (body.length > 60 ? body.slice(0, 57) + '...' : body), 'error');
  });
};

var handleSendPhoto = function(file) {
  var photoBtn = document.getElementById('messagesPhotoBtn');
  // Whoever was open when the photo was picked gets it, even if another chat
  // is open by the time it has uploaded.
  var peerId = messagesState.activePeerId;
  if (!file || !peerId) return;
  if (!file.type || file.type.indexOf('image/') !== 0) {
    showToast('Only image files can be sent.', 'error');
    return;
  }

  if (photoBtn) photoBtn.disabled = true;
  showToast('Sending photo...', 'info');

  uploadChatImage(file, 'chat-images').then(function(img) {
    return sendMessage(peerId, {
      imageUrl: img.url,
      imagePath: img.path,
      imageW: img.w,
      imageH: img.h
    });
  }).catch(function(err) {
    logError('Failed to send photo', err);
    showToast(err && err.message === 'decode-failed'
      ? 'That image format is not supported.'
      : 'Failed to send photo. Try again.', 'error');
  }).finally(function() {
    if (photoBtn) photoBtn.disabled = false;
  });
};

export const initMessagesPage = function() {
  presencePeerId = null;
  lastTypingWriteMs = 0;
  messagesListSearch = '';
  messagesMobileThreadOpen = new URLSearchParams(window.location.search).has('peer');

  try {
    var savedFilter = localStorage.getItem(MESSAGE_FILTER_KEY);
    if (savedFilter === 'all' || savedFilter === 'unread') messagesListFilter = savedFilter;
  } catch (e) {}

  var searchInput = document.getElementById('messagesSearchInput');
  if (searchInput) {
    searchInput.oninput = function() {
      messagesListSearch = searchInput.value.trim();
      renderMessagesPeopleList();
    };
  }

  document.querySelectorAll('[data-messages-filter]').forEach(function(btn) {
    btn.onclick = function() {
      messagesListFilter = btn.dataset.messagesFilter;
      try { localStorage.setItem(MESSAGE_FILTER_KEY, messagesListFilter); } catch (e) {}
      syncMessagesFilterUI();
      renderMessagesPeopleList();
    };
  });
  syncMessagesFilterUI();

  var backBtn = document.getElementById('messagesBackBtn');
  if (backBtn) backBtn.onclick = function() {
    messagesMobileThreadOpen = false;
    openMessageThread(null);
  };

  var form = document.getElementById('messagesComposer');
  if (form) {
    form.addEventListener('submit', function(e) {
      e.preventDefault();
      handleSendMessage();
    });
  }

  var input = document.getElementById('messagesComposeInput');
  if (input) {
    var autosize = function() {
      input.style.height = 'auto';
      input.style.height = Math.min(input.scrollHeight, 160) + 'px';
    };
    input.addEventListener('input', function() {
      autosize();
      if (input.value) sendTypingPing();
    });

    input.addEventListener('keydown', function(e) {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        handleSendMessage();
      }
    });
  }

  var photoBtn = document.getElementById('messagesPhotoBtn');
  var photoInput = document.getElementById('messagesPhotoInput');
  if (photoBtn && photoInput) {
    photoBtn.addEventListener('click', function() {
      photoInput.click();
    });
    photoInput.addEventListener('change', function() {
      var file = photoInput.files && photoInput.files[0];
      photoInput.value = '';
      if (file) handleSendPhoto(file);
    });
  }

  // Keep the newest message in view when the compose box grows, the screen
  // turns, or a photo with no saved size loads.
  var threadList = document.getElementById('messagesThreadList');
  if (threadList) {
    var following = true;
    var follow = function() {
      if (following) threadList.scrollTop = threadList.scrollHeight;
    };
    threadList.addEventListener('scroll', function() { following = isNearLatest(threadList); });
    threadList.addEventListener('load', follow, true);
    new ResizeObserver(follow).observe(threadList);
  }

  startingConversation = false;
  selectLatestConversation();
  syncActiveThread();
  loadMessageMembers();
};
