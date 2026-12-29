// Firebase
import {
  doc,
  getDoc,
  collection,
  updateDoc,
  deleteDoc,
  getDocs,
  serverTimestamp,
  Timestamp,
  query,
  where,
  orderBy,
  limit,
  runTransaction
} from 'https://www.gstatic.com/firebasejs/9.23.0/firebase-firestore.js';
import { results, occurrences, frequencies } from '../util/planning.js';
import { loadPage } from '../util/shell-bridge.js';
import { db } from '../../firebase.js';

// App state
import { state, eventsState } from '../state.js';

// Utilities
import { escapeHTML, escapeAttr } from '../util/escape.js';
import { formatCalendarMonthLabel } from '../util/time.js';
import { circleLabel, getVisibleCircles, getInitials, eventCircleIds, isCircleOwner } from '../util/circles.js';
import { logError } from '../util/log.js';

// UI helpers
import { showToast } from '../ui/toast.js';
import { showNoticeModal, showConfirmModal } from '../ui/modals.js';

// Cross-page
import { writeNotification } from './notifications.js';

var eventsView = 'upcoming';
var eventsCircleFilter = 'all';
var eventsSearch = '';
var eventsSearchTimer = null;

const formatTimeValue = function(date) {
  return String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
};

const renderTimeOptions = function(selectedValue) {
  var values = [];

  for (var hour = 0; hour < 24; hour++) {
    for (var minute = 0; minute < 60; minute += 30) {
      values.push(formatTimeValue(new Date(2000, 0, 1, hour, minute)));
    }
  }
  // An event added in another time zone can fall between the half hours.
  if (values.indexOf(selectedValue) === -1) values.push(selectedValue);

  return values.sort().map(function(value) {
    var parts = value.split(':');
    var label = new Date(2000, 0, 1, Number(parts[0]), Number(parts[1])).toLocaleTimeString([], {
      hour: 'numeric',
      minute: '2-digit'
    });
    return '<option value="' + value + '"' + (value === selectedValue ? ' selected' : '') + '>' +
      escapeHTML(label) + '</option>';
  }).join('');
};

const calendarPickerState = {
  activeFieldId: '',
  fields: {}
};

const formatDateValue = function(date) {
  if (!(date instanceof Date) || isNaN(date.getTime())) return '';
  var year = String(date.getFullYear());
  var month = String(date.getMonth() + 1).padStart(2, '0');
  var day = String(date.getDate()).padStart(2, '0');
  return year + '-' + month + '-' + day;
};

const parseDateValue = function(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return null;

  var parts = value.split('-');
  var year = Number(parts[0]);
  var month = Number(parts[1]) - 1;
  var day = Number(parts[2]);
  var date = new Date(year, month, day);

  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month ||
    date.getDate() !== day
  ) {
    return null;
  }

  return date;
};

var formatEventDateBlock = function(date) {
  if (!(date instanceof Date) || isNaN(date.getTime())) {
    return { month: 'TBD', day: '—', weekday: '' };
  }
  return {
    month:   date.toLocaleDateString(undefined, { month: 'short' }).toUpperCase(),
    day:     String(date.getDate()),
    weekday: date.toLocaleDateString(undefined, { weekday: 'short' })
  };
};

const formatDateButtonLabel = function(value) {
  var date = parseDateValue(value);
  if (!date) return 'Select a date';

  return date.toLocaleDateString([], {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  });
};

const renderDatePickerField = function(inputId, label, value) {
  return '' +
    '<label class="profile-section-title" for="' + inputId + 'Trigger">' + escapeHTML(label) + '</label>' +
    '<div class="calendar-field" data-calendar-field="' + escapeAttr(inputId) + '">' +
      '<input type="hidden" id="' + escapeAttr(inputId) + '" value="' + escapeAttr(value) + '" />' +
      '<button type="button" id="' + escapeAttr(inputId) + 'Trigger" class="edit-input calendar-trigger" aria-haspopup="dialog" aria-expanded="false">' +
        '<span class="calendar-trigger-label">' + escapeHTML(formatDateButtonLabel(value)) + '</span>' +
        '<span class="calendar-trigger-icon">&#128197;</span>' +
      '</button>' +
      '<div class="calendar-popover" id="' + escapeAttr(inputId) + 'Popover" hidden></div>' +
    '</div>';
};

const closeActiveCalendarPicker = function() {
  var fieldId = calendarPickerState.activeFieldId;
  if (!fieldId) return;

  var field = calendarPickerState.fields[fieldId];
  calendarPickerState.activeFieldId = '';

  if (!field) return;

  field.popover.hidden = true;
  field.trigger.setAttribute('aria-expanded', 'false');
  field.wrapper.classList.remove('calendar-open');
};

const renderCalendarPopover = function(fieldId) {
  var field = calendarPickerState.fields[fieldId];
  if (!field) return;

  var selectedValue = field.hidden.value;
  var todayValue = formatDateValue(new Date());
  var firstDay = new Date(field.viewYear, field.viewMonth, 1).getDay();
  var daysInMonth = new Date(field.viewYear, field.viewMonth + 1, 0).getDate();
  var weekdayLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var cells = [];

  for (var blank = 0; blank < firstDay; blank++) {
    cells.push('<span class="calendar-day calendar-day-empty" aria-hidden="true"></span>');
  }

  for (var day = 1; day <= daysInMonth; day++) {
    var dateValue = formatDateValue(new Date(field.viewYear, field.viewMonth, day));
    var classes = ['calendar-day'];

    if (dateValue === selectedValue) classes.push('is-selected');
    if (dateValue === todayValue) classes.push('is-today');

    cells.push(
      '<button type="button" class="' + classes.join(' ') + '" data-calendar-date="' + dateValue + '">' +
        day +
      '</button>'
    );
  }

  field.popover.innerHTML =
    '<div class="calendar-shell">' +
      '<div class="calendar-toolbar">' +
        '<button type="button" class="calendar-nav-btn" data-calendar-nav="prev" aria-label="Previous month">&#8249;</button>' +
        '<div class="calendar-month-label">' + escapeHTML(formatCalendarMonthLabel(field.viewYear, field.viewMonth)) + '</div>' +
        '<button type="button" class="calendar-nav-btn" data-calendar-nav="next" aria-label="Next month">&#8250;</button>' +
      '</div>' +
      '<div class="calendar-weekdays">' +
        weekdayLabels.map(function(label) {
          return '<span class="calendar-weekday">' + label + '</span>';
        }).join('') +
      '</div>' +
      '<div class="calendar-grid">' + cells.join('') + '</div>' +
    '</div>';
};

const bindDatePickerField = function(inputId) {
  var wrapper = document.querySelector('[data-calendar-field="' + inputId + '"]');
  var hidden = document.getElementById(inputId);
  var trigger = document.getElementById(inputId + 'Trigger');
  var popover = document.getElementById(inputId + 'Popover');

  if (!wrapper || !hidden || !trigger || !popover) return;

  var selectedDate = parseDateValue(hidden.value) || new Date();
  var field = {
    wrapper: wrapper,
    hidden: hidden,
    trigger: trigger,
    popover: popover,
    viewYear: selectedDate.getFullYear(),
    viewMonth: selectedDate.getMonth(),
    updateLabel: function() {
      var label = trigger.querySelector('.calendar-trigger-label');
      if (label) {
        label.textContent = formatDateButtonLabel(hidden.value);
      }
    }
  };

  calendarPickerState.fields[inputId] = field;
  field.updateLabel();
  renderCalendarPopover(inputId);

  trigger.addEventListener('click', function(e) {
    e.preventDefault();
    e.stopPropagation();

    var isOpening = calendarPickerState.activeFieldId !== inputId || popover.hidden;
    closeActiveCalendarPicker();

    if (!isOpening) return;

    var currentDate = parseDateValue(hidden.value) || new Date();
    field.viewYear = currentDate.getFullYear();
    field.viewMonth = currentDate.getMonth();
    renderCalendarPopover(inputId);
    popover.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    wrapper.classList.add('calendar-open');
    calendarPickerState.activeFieldId = inputId;
  });

  popover.addEventListener('click', function(e) {
    var navBtn = e.target.closest('[data-calendar-nav]');
    if (navBtn) {
      // Redrawing detaches the clicked button before the outside-click check.
      e.stopPropagation();
      if (navBtn.dataset.calendarNav === 'prev') {
        field.viewMonth -= 1;
        if (field.viewMonth < 0) {
          field.viewMonth = 11;
          field.viewYear -= 1;
        }
      } else {
        field.viewMonth += 1;
        if (field.viewMonth > 11) {
          field.viewMonth = 0;
          field.viewYear += 1;
        }
      }

      renderCalendarPopover(inputId);
      return;
    }

    var dayBtn = e.target.closest('[data-calendar-date]');
    if (!dayBtn) return;

    hidden.value = dayBtn.dataset.calendarDate;
    field.updateLabel();
    renderCalendarPopover(inputId);
    closeActiveCalendarPicker();
  });
};

document.addEventListener('click', function(e) {
  var fieldId = calendarPickerState.activeFieldId;
  if (!fieldId) return;

  var field = calendarPickerState.fields[fieldId];
  if (!field || !field.wrapper.contains(e.target)) {
    closeActiveCalendarPicker();
  }
});

document.addEventListener('keydown', function(e) {
  if (e.key === 'Escape') {
    closeActiveCalendarPicker();
  }
});

const getUpcomingEventsThreshold = function() {
  return Timestamp.fromDate(new Date(Date.now() - 3600000));
};

// ─── Right panel: upcoming events ────────────────────────────────────────────
let panelRequest = 0;
export const loadPanelEvents = function() {
  const ticket = ++panelRequest;
  var el = document.getElementById('panelEvents');
  if (!el) {
    return;
  }

  el.textContent = 'Loading events…';
  var q = query(
    collection(db, 'events'),
    where('circle', 'in', getVisibleCircles(state)),
    where('date', '>=', getUpcomingEventsThreshold()),
    orderBy('date', 'asc'),
    limit(4)
  );
  getDocs(q).then(function(snap) {
    if (ticket !== panelRequest) return;
    var items = [];
    snap.forEach(function(d) {
      var data = d.data();
      items.push(data);
    });

    if (items.length === 0) {
      el.className = 'panel-empty';
      el.textContent = 'No upcoming events.';
      return;
    }

    el.className = 'panel-events';
    el.innerHTML = items.map(function(ev) {
      var titleEsc = escapeHTML(ev.title || 'Untitled');
      var when = '';
      if (ev.date && typeof ev.date.toDate === 'function') {
        var d = ev.date.toDate();
        when = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) +
          ' · ' +
          d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
      }
      var locEsc = escapeHTML(ev.location || '');
      return '' +
        '<button type="button" class="panel-event" data-open-events aria-label="Open events calendar">' +
          '<div class="panel-event-title">' + titleEsc + '</div>' +
          '<div class="panel-event-meta">' + escapeHTML(when) + '</div>' +
          (locEsc ? '<div class="panel-event-meta">' + locEsc + '</div>' : '') +
          '<span class="panel-event-action">View event &rarr;</span>' +
        '</button>';
    }).join('');
    el.querySelectorAll('[data-open-events]').forEach(function(btn) {
      btn.addEventListener('click', function() {
        window.enclaveGoPage('events');
      });
    });
  }).catch(function(err) {
    if (ticket !== panelRequest) return;
    logError('Failed to load panel events', err);
    el.className = 'panel-empty';
    el.textContent = 'Failed to load events.';
  });
};

// ─── Events: init ────────────────────────────────────────────────────────────
export const initEventsPage = function(fromPoll) {
  eventsView = 'upcoming';
  eventsCircleFilter = state.activeCircle || 'all';
  eventsState.upcoming = [];
  eventsState.past = [];
  eventsSearch = '';
  if (eventsSearchTimer) window.clearTimeout(eventsSearchTimer);
  eventsSearchTimer = null;

  var composer = document.getElementById('eventAdminComposer');

  if (composer) {
    composer.innerHTML = '';
  }

  if (canCreateEvents()) {
    renderInlineEventComposer(fromPoll);
  }

  wireEventDiscovery();

  var eventsList = document.getElementById('eventsList');
  if (eventsList) {
    eventsList.addEventListener('click', function(e) {
      var deleteBtn = e.target.closest('[data-delete-event]');
      if (deleteBtn) {
        e.stopPropagation();
        handleDeleteEvent(deleteBtn.dataset.deleteEvent, deleteBtn);
        return;
      }

      var editBtn = e.target.closest('[data-edit-event]');
      if (editBtn) {
        openEventEditor(editBtn.dataset.editEvent);
        return;
      }

      var btn = e.target.closest('[data-ics]');
      if (!btn) return;
      e.stopPropagation();
      var ev = findEvent(btn.dataset.ics);
      if (ev) { generateIcs(ev); }
    });
  }

  loadEvents(eventsState.targetEventId);
};

const findEvent = function(eventId) {
  return eventsState.upcoming.concat(eventsState.past).find(function(item) { return item.id === eventId; });
};

const findEventCard = function(eventId) {
  return Array.from(document.querySelectorAll('[data-event-card]')).find(function(card) {
    return card.dataset.eventCard === eventId;
  });
};

const syncEventViewUI = function() {
  document.querySelectorAll('[data-events-view]').forEach(function(btn) {
    var active = btn.dataset.eventsView === eventsView;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
};

const wireEventDiscovery = function() {
  var searchInput = document.getElementById('eventsSearchInput');
  if (searchInput) searchInput.oninput = function() {
    eventsSearch = searchInput.value.trim();
    if (eventsSearchTimer) window.clearTimeout(eventsSearchTimer);
    eventsSearchTimer = window.setTimeout(function() {
      eventsSearchTimer = null;
      renderEventsList();
    }, 180);
  };

  var circleSelect = document.getElementById('eventsCircleFilter');
  if (circleSelect) {
    circleSelect.innerHTML = getVisibleCircles(state).map(function(circleId) {
      return '<option value="' + escapeAttr(circleId) + '">' +
        escapeHTML(circleId === 'all' ? 'All circles' : circleLabel(circleId)) +
      '</option>';
    }).join('');
    circleSelect.value = eventsCircleFilter;
    circleSelect.disabled = !!state.activeCircle;
    circleSelect.onchange = function() {
      eventsCircleFilter = circleSelect.value;
      const target = document.getElementById('inlineEvCircle');
      if (target && !target.disabled) target.value = eventCircleIds(state).includes(eventsCircleFilter) && eventsCircleFilter !== 'all' ? eventsCircleFilter : '';
      renderEventsList();
    };
  }

  document.querySelectorAll('[data-events-view]').forEach(function(btn) {
    btn.onclick = function() {
      eventsView = btn.dataset.eventsView;
      syncEventViewUI();
      renderEventsList();
    };
  });
  syncEventViewUI();
};

// ─── Events: load upcoming ───────────────────────────────────────────────────
const loadEvents = function(eventId) {
  var list = document.getElementById('eventsList');
  if (!list) return;

  var threshold = getUpcomingEventsThreshold();
  var upcomingQuery = query(
    collection(db, 'events'),
    where('circle', 'in', state.activeCircle ? [state.activeCircle] : getVisibleCircles(state)),
    where('date', '>=', threshold),
    orderBy('date', 'asc')
  );
  var pastQuery = query(
    collection(db, 'events'),
    where('circle', 'in', state.activeCircle ? [state.activeCircle] : getVisibleCircles(state)),
    where('date', '<', threshold),
    orderBy('date', 'asc')
  );

  Promise.all([getDocs(upcomingQuery), getDocs(pastQuery)]).then(function(results) {
    if (!list.isConnected) return;
    var upcoming = [];
    var past = [];

    results[0].forEach(function(d) {
      var data = d.data();
      data.id = d.id;
      upcoming.push(data);
    });

    results[1].forEach(function(d) {
      var data = d.data();
      data.id = d.id;
      past.push(data);
    });

    past.reverse();
    eventsState.upcoming = upcoming;
    eventsState.past = past;
    // Opened from an alert or a link, which can outlive the event itself.
    if (eventId && past.some(function(ev) { return ev.id === eventId; })) {
      eventsView = 'past';
      syncEventViewUI();
    }
    renderEventsList();
    if (eventId) {
      const card = findEventCard(eventId);
      if (card) {
        card.scrollIntoView({block:'center'});
        card.querySelector('button').focus({ preventScroll: true });
      } else {
        showToast('That event is no longer available.', 'error');
      }
    }
  }).catch(function(err) {
    if (!list.isConnected) return;
    logError('Failed to load events', err);
    var resultsSummary = document.getElementById('eventsResultsSummary');
    var overview = document.getElementById('eventsOverview');
    if (resultsSummary) resultsSummary.textContent = 'Events unavailable';
    if (overview) {
      overview.innerHTML = '<div class="event-overview-card event-overview-error"><span class="event-overview-value event-overview-value-text">Could not load the calendar</span><span class="event-overview-label">Check your connection and try again</span></div>';
    }
    list.innerHTML = '<div class="empty-state events-empty-state"><div class="empty-state-title">Could not load events</div><p class="empty-state-text">Check your connection and try again.</p></div>';
  });
};

// 'going', 'no', or '' before someone answers. Only a "can't go" says so:
// answers from before v179 have no `going` field and mean going.
const answerOf = function(rsvp) {
  if (!rsvp) return '';
  return rsvp.going === false ? 'no' : 'going';
};

// Shows your own answer on an event's two buttons.
const showAnswer = function(eventId, count, answer) {
  var goingBtn = document.querySelector('[data-rsvp="' + eventId + '"]');
  var declineBtn = document.querySelector('[data-decline="' + eventId + '"]');
  if (!goingBtn || !declineBtn) return;
  goingBtn.classList.toggle('rsvped', answer === 'going');
  goingBtn.innerHTML = rsvpButtonLabel(count, answer === 'going');
  goingBtn.setAttribute('aria-pressed', String(answer === 'going'));
  declineBtn.classList.toggle('declined', answer === 'no');
  declineBtn.setAttribute('aria-pressed', String(answer === 'no'));
};

const bindEventRsvpButtons = function(container) {
  if (!container) return;

  container.querySelectorAll('[data-rsvp], [data-decline]').forEach(function(btn) {
    btn.addEventListener('click', function(e) {
      e.stopPropagation();
      if (btn.dataset.rsvp) handleRsvp(btn.dataset.rsvp, 'going');
      else handleRsvp(btn.dataset.decline, 'no');
    });
  });

  if (!state.user) return;

  eventsState.upcoming.forEach(function(ev) {
    var rsvpRef = doc(db, 'events', ev.id, 'rsvps', state.user.uid);
    getDoc(rsvpRef).then(function(snap) {
      if (snap.exists()) showAnswer(ev.id, ev.rsvpCount, answerOf(snap.data()));
    }).catch(function() { /* ignore */ });
  });
};

const getAttendeeDisplayName = function(attendee) {
  var name = String(attendee && (attendee.name || attendee.email) || 'Member').trim();
  if (name.indexOf('@') !== -1) name = name.split('@')[0];
  return name || 'Member';
};

const getAttendeeSummary = function(attendees) {
  var includesCurrentUser = !!(state.user && attendees.some(function(attendee) {
    return attendee.uid === state.user.uid;
  }));
  var others = attendees.filter(function(attendee) {
    return !state.user || attendee.uid !== state.user.uid;
  });

  if (includesCurrentUser) {
    if (!others.length) return "You're going";
    return 'You and ' + others.length + ' ' + (others.length === 1 ? 'other are' : 'others are') + ' going';
  }

  if (attendees.length === 1) return getAttendeeDisplayName(attendees[0]) + ' is going';
  if (attendees.length === 2) {
    return getAttendeeDisplayName(attendees[0]) + ' and ' + getAttendeeDisplayName(attendees[1]) + ' are going';
  }
  return getAttendeeDisplayName(attendees[0]) + ', ' + getAttendeeDisplayName(attendees[1]) +
    ' and ' + (attendees.length - 2) + ' ' + (attendees.length === 3 ? 'other' : 'others') + ' are going';
};

const renderLoadedEventAttendees = function(slot, answers) {
  slot.innerHTML = '';

  answers.sort(function(a, b) {
    var aSelf = state.user && a.uid === state.user.uid ? 0 : 1;
    var bSelf = state.user && b.uid === state.user.uid ? 0 : 1;
    if (aSelf !== bSelf) return aSelf - bSelf;
    return getAttendeeDisplayName(a).localeCompare(getAttendeeDisplayName(b));
  });
  var attendees = answers.filter(function(a) { return answerOf(a) === 'going'; });
  var declined = answers.filter(function(a) { return answerOf(a) === 'no'; });

  if (attendees.length) {
    renderGoing(slot, attendees);
  } else {
    var empty = document.createElement('span');
    empty.className = 'event-attendees-empty';
    empty.textContent = 'Be the first to join';
    slot.appendChild(empty);
  }

  if (declined.length) {
    var names = declined.slice(0, 4).map(function(a) {
      return state.user && a.uid === state.user.uid ? 'You' : getAttendeeDisplayName(a);
    });
    var cantGo = document.createElement('span');
    cantGo.className = 'event-attendees-declined';
    cantGo.textContent = "Can't go: " + names.join(', ') +
      (declined.length > 4 ? ' and ' + (declined.length - 4) + ' more' : '');
    slot.appendChild(cantGo);
  }
};

const renderGoing = function(slot, attendees) {
  var avatars = document.createElement('div');
  avatars.className = 'event-attendee-avatars';
  avatars.setAttribute('aria-hidden', 'true');
  attendees.slice(0, 4).forEach(function(attendee) {
    var avatar = document.createElement('span');
    avatar.className = 'event-attendee-avatar';
    avatar.textContent = getInitials(getAttendeeDisplayName(attendee));
    avatars.appendChild(avatar);
  });
  if (attendees.length > 4) {
    var more = document.createElement('span');
    more.className = 'event-attendee-avatar event-attendee-more';
    more.textContent = '+' + (attendees.length - 4);
    avatars.appendChild(more);
  }

  var summary = document.createElement('span');
  summary.className = 'event-attendee-summary';
  summary.textContent = getAttendeeSummary(attendees);
  slot.appendChild(avatars);
  slot.appendChild(summary);
};

const loadEventAttendees = function(eventId, root) {
  root = root || document;
  var slot = root.querySelector('[data-event-attendees="' + eventId + '"]');
  if (!slot) return;

  getDocs(collection(db, 'events', eventId, 'rsvps')).then(function(snap) {
    var attendees = [];
    snap.forEach(function(d) {
      var data = d.data() || {};
      data.uid = data.uid || d.id;
      attendees.push(data);
    });
    renderLoadedEventAttendees(slot, attendees);
  }).catch(function(err) {
    logError('Failed to load event attendees', err);
    var count = Number(slot.dataset.attendeeCount || 0);
    slot.textContent = count > 0
      ? count + ' ' + (count === 1 ? 'person is' : 'people are') + ' going'
      : 'Be the first to join';
  });
};

const loadEventAttendeeLists = function(container) {
  if (!container) return;
  container.querySelectorAll('[data-event-attendees]').forEach(function(slot) {
    loadEventAttendees(slot.dataset.eventAttendees, container);
  });
};

// ─── Events: render list ─────────────────────────────────────────────────────
const renderEventsList = function() {
  var list = document.getElementById('eventsList');
  if (!list) return;

  var hasUpcoming = eventsState.upcoming.length > 0;
  var hasPast = eventsState.past.length > 0;

  var totalRsvps = eventsState.upcoming.reduce(function(total, ev) {
    return total + (typeof ev.rsvpCount === 'number' ? ev.rsvpCount : 0);
  }, 0);
  var nextEvent = eventsState.upcoming[0] || null;
  var nextDate = nextEvent && nextEvent.date && typeof nextEvent.date.toDate === 'function'
    ? nextEvent.date.toDate()
    : null;
  var nextLabel = nextEvent
    ? (nextEvent.title || 'Untitled') + (nextDate
      ? ' · ' + nextDate.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
      : '')
    : 'Nothing scheduled';
  var overview = document.getElementById('eventsOverview');
  if (overview) {
    overview.innerHTML =
      '<div class="event-overview-card">' +
        '<span class="event-overview-value">' + eventsState.upcoming.length + '</span>' +
        '<span class="event-overview-label">Upcoming event' + (eventsState.upcoming.length === 1 ? '' : 's') + '</span>' +
      '</div>' +
      '<div class="event-overview-card">' +
        '<span class="event-overview-value">' + totalRsvps + '</span>' +
        '<span class="event-overview-label">Community RSVP' + (totalRsvps === 1 ? '' : 's') + '</span>' +
      '</div>' +
      '<div class="event-overview-card event-overview-next">' +
        '<span class="event-overview-value event-overview-value-text">' + escapeHTML(nextLabel) + '</span>' +
        '<span class="event-overview-label">Next on the calendar</span>' +
      '</div>';
  }

  var countUpcoming = document.querySelector('[data-events-count="upcoming"]');
  var countPast = document.querySelector('[data-events-count="past"]');
  if (countUpcoming) countUpcoming.textContent = eventsState.upcoming.length;
  if (countPast) countPast.textContent = eventsState.past.length;

  if (!hasUpcoming && !hasPast) {
    var emptySummary = document.getElementById('eventsResultsSummary');
    if (emptySummary) emptySummary.textContent = 'No events published yet';
    list.innerHTML = '<div class="empty-state"><div class="empty-state-title">No events yet</div><p class="empty-state-text">' +
      (canCreateEvents() ? 'Create the first event to get the calendar going.' : 'Upcoming gatherings and important dates will appear here.') +
      '</p></div>';
    return;
  }

  var searchTerm = eventsSearch.toLowerCase();
  var matchesFilters = function(ev) {
    if (eventsCircleFilter !== 'all' && ev.circle !== eventsCircleFilter) return false;
    if (!searchTerm) return true;
    return [ev.title, ev.location, ev.description, circleLabel(ev.circle || 'all')]
      .join(' ').toLowerCase().indexOf(searchTerm) !== -1;
  };
  var filteredUpcoming = eventsState.upcoming.filter(matchesFilters);
  var filteredPast = eventsState.past.filter(matchesFilters);
  var visibleCount = (eventsView === 'past' ? filteredPast.length
    : eventsView === 'all' ? filteredUpcoming.length + filteredPast.length
      : filteredUpcoming.length);
  var resultsSummary = document.getElementById('eventsResultsSummary');
  if (resultsSummary) {
    resultsSummary.textContent = visibleCount + ' event' + (visibleCount === 1 ? '' : 's') +
      (eventsSearch ? ' matching "' + eventsSearch + '"' : '') +
      (eventsCircleFilter !== 'all' ? ' in ' + circleLabel(eventsCircleFilter) : '');
  }

  if (visibleCount === 0) {
    var resetView = eventsState.upcoming.length ? 'upcoming' : 'past';
    list.innerHTML = '<div class="empty-state events-empty-state"><div class="empty-state-title">No matching events</div><p class="empty-state-text">Try another view, circle, or search term.</p><button type="button" class="btn btn-ghost" data-reset-events-view>Show ' + resetView + ' events</button></div>';
    var resetBtn = list.querySelector('[data-reset-events-view]');
    if (resetBtn) resetBtn.onclick = function() {
      eventsView = resetView;
      eventsCircleFilter = state.activeCircle || 'all';
      eventsSearch = '';
      var searchInput = document.getElementById('eventsSearchInput');
      var circleSelect = document.getElementById('eventsCircleFilter');
      if (searchInput) searchInput.value = '';
      if (circleSelect) circleSelect.value = eventsCircleFilter;
      syncEventViewUI();
      renderEventsList();
    };
    return;
  }

  var upcomingHtml = filteredUpcoming.length
    ? filteredUpcoming.map(function(ev) {
      return renderEventCard(ev, { isPast: false });
    }).join('')
    : '';

  var pastHtml = filteredPast.length
    ? filteredPast.map(function(ev) {
      return renderEventCard(ev, { isPast: true });
    }).join('')
    : '';

  var upcomingSection = eventsView !== 'past' && upcomingHtml
    ? '<section class="events-section">' +
      '<div class="events-section-header">' +
        '<h2 class="events-section-title">Upcoming Events</h2>' +
        '<p class="text-muted">What is coming up next.</p>' +
      '</div>' +
      '<div class="events-list-stack" id="upcomingEventsList">' + upcomingHtml + '</div>' +
    '</section>'
    : '';
  var pastSection = eventsView !== 'upcoming' && pastHtml
    ? '<section class="events-section">' +
      '<div class="events-section-header">' +
        '<h2 class="events-section-title">Past Events</h2>' +
        '<p class="text-muted">A simple archive of gatherings that already happened.</p>' +
      '</div>' +
      '<div class="events-list-stack" id="pastEventsList">' + pastHtml + '</div>' +
    '</section>'
    : '';
  list.innerHTML = upcomingSection + pastSection;

  bindEventRsvpButtons(document.getElementById('upcomingEventsList'));
  loadEventAttendeeLists(document.getElementById('upcomingEventsList'));
};

// ─── Events: render single card ──────────────────────────────────────────────
const renderEventCard = function(ev, opts) {
  opts = opts || {};
  var titleEsc    = escapeHTML(ev.title    || 'Untitled');
  var locationEsc = escapeHTML(ev.location || 'TBD');
  var circleLbl   = escapeHTML(circleLabel(ev.circle || 'all'));
  var descEsc     = escapeHTML(ev.description || '');

  var eventDate = (ev.date && typeof ev.date.toDate === 'function') ? ev.date.toDate() : null;
  var dateBlock = formatEventDateBlock(eventDate);
  var timeStr   = eventDate
    ? eventDate.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    : 'TBD';

  var rsvpCount = (typeof ev.rsvpCount === 'number') ? ev.rsvpCount : 0;
  var statusHtml = opts.isPast
    ? '<span class="event-status-label">Past Event</span>'
    : '';
  var icsBtn = ev.id
    ? '<button class="btn btn-ghost event-ics-btn" data-ics="' + escapeAttr(ev.id) + '" aria-label="Add to calendar">' +
        '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
          '<rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect>' +
          '<line x1="16" y1="2" x2="16" y2="6"></line>' +
          '<line x1="8" y1="2" x2="8" y2="6"></line>' +
          '<line x1="3" y1="10" x2="21" y2="10"></line>' +
        '</svg>' +
        '<span>Add to calendar</span>' +
      '</button>'
    : '';
  var manageBtns = ev.id && canManageEvent(ev)
    ? '<button class="btn btn-ghost" data-edit-event="' + escapeAttr(ev.id) + '">Edit</button>' +
      '<button class="btn btn-ghost event-delete-btn" data-delete-event="' + escapeAttr(ev.id) + '">Delete</button>'
    : '';
  var actionsHtml = opts.isPast
    ? '<div class="event-actions event-actions-static">' +
        '<span class="text-muted">RSVP closed</span>' +
        icsBtn +
        manageBtns +
      '</div>'
    : '<div class="event-actions">' +
        '<button class="btn btn-primary" data-rsvp="' + escapeAttr(ev.id) + '" aria-pressed="false">' + rsvpButtonLabel(rsvpCount, false) + '</button>' +
        '<button class="btn btn-ghost" data-decline="' + escapeAttr(ev.id) + '" aria-pressed="false">Can\'t go</button>' +
        icsBtn +
        manageBtns +
      '</div>';
  var attendeesHtml = !opts.isPast
    ? '<div class="event-attendees" data-event-attendees="' + escapeAttr(ev.id) + '" data-attendee-count="' + rsvpCount + '" aria-live="polite">' +
        (rsvpCount > 0 ? 'Loading attendees...' : 'Be the first to join') +
      '</div>'
    : '';

  return '' +
    '<div class="event-card' + (opts.isPast ? ' event-card-past' : '') + '" data-event-card="' + escapeAttr(ev.id) + '">' +
      '<div class="event-card-body">' +
        '<div class="event-date-block' + (opts.isPast ? ' event-date-block-past' : '') + '">' +
          '<div class="event-date-month">' + escapeHTML(dateBlock.month) + '</div>' +
          '<div class="event-date-day">'   + escapeHTML(dateBlock.day)   + '</div>' +
          '<div class="event-date-weekday">' + escapeHTML(dateBlock.weekday) + '</div>' +
        '</div>' +
        '<div class="event-card-content">' +
          '<div class="event-card-header">' +
            '<div>' +
              '<div class="event-title">' + titleEsc + '</div>' +
              statusHtml +
              (ev.series && Object.hasOwn(frequencies,ev.series.repeat)
                ? '<div class="series-meta">' + frequencies[ev.series.repeat] + ' · ' + Number(ev.series.index) + ' of ' + Number(ev.series.total) + ' · Changes apply to this date only</div>' : '') +
              (ev.sourcePollId ? '<a class="series-meta" href="?page=feed&amp;circle=' + encodeURIComponent(ev.circle) + '&amp;postId=' + encodeURIComponent(ev.sourcePollId) + '">View original poll →</a>' : '') +
            '</div>' +
            '<span class="event-circle-pill">' + circleLbl + '</span>' +
          '</div>' +
          '<div class="event-meta">' +
            '<div class="event-meta-row">' +
              '<svg class="event-meta-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
                '<circle cx="12" cy="12" r="10"></circle>' +
                '<polyline points="12 6 12 12 16 14"></polyline>' +
              '</svg>' +
              '<span>' + escapeHTML(timeStr) + '</span>' +
            '</div>' +
            '<div class="event-meta-row">' +
              '<svg class="event-meta-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
                '<path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path>' +
                '<circle cx="12" cy="10" r="3"></circle>' +
              '</svg>' +
              '<span>' + locationEsc + '</span>' +
            '</div>' +
          '</div>' +
          (descEsc ? '<div class="event-desc">' + descEsc + '</div>' : '') +
          attendeesHtml +
          actionsHtml +
        '</div>' +
      '</div>' +
    '</div>';
};

// ─── Events: RSVP ────────────────────────────────────────────────────────────
// `wanted` is 'going' or 'no'. Giving the same answer again takes it back.
const handleRsvp = function(eventId, wanted) {
  if (!state.user || !eventId) return;

  var eventRef = doc(db, 'events', eventId);
  var rsvpRef = doc(db, 'events', eventId, 'rsvps', state.user.uid);
  var buttons = document.querySelectorAll('[data-rsvp="' + eventId + '"], [data-decline="' + eventId + '"]');

  buttons.forEach(function(btn) { btn.disabled = true; });

  runTransaction(db, function(transaction) {
    return transaction.get(eventRef).then(function(eventSnap) {
      if (!eventSnap.exists()) throw new Error('Event not found.');

      return transaction.get(rsvpRef).then(function(rsvpSnap) {
        var eventData = eventSnap.data() || {};
        var count = typeof eventData.rsvpCount === 'number' ? eventData.rsvpCount : 0;
        var previous = answerOf(rsvpSnap.data());
        var answer = previous === wanted ? '' : wanted;

        // rsvpCount is how many people are going.
        if (answer === 'going') count += 1;
        else if (previous === 'going') count = Math.max(0, count - 1);

        if (answer) {
          transaction.set(rsvpRef, {
            uid:       state.user.uid,
            name:      state.user.displayName || state.user.email,
            email:     state.user.email,
            going:     answer === 'going',
            timestamp: serverTimestamp()
          });
        } else {
          transaction.delete(rsvpRef);
        }
        if (answer === 'going' || previous === 'going') {
          transaction.update(eventRef, { rsvpCount: count });
        }
        return { count: count, answer: answer };
      });
    });
  }).then(function(result) {
    setLocalEventRsvpCount(eventId, result.count);
    showAnswer(eventId, result.count, result.answer);
    var attendeeSlot = document.querySelector('[data-event-attendees="' + eventId + '"]');
    if (attendeeSlot) attendeeSlot.dataset.attendeeCount = String(result.count);
    loadEventAttendees(eventId, document);

    // Tell whoever added the event about an answer, but not one taken back
    if (result.answer) {
      var evt = findEvent(eventId);
      if (evt && evt.createdBy && evt.createdBy !== state.user.uid) {
        var actor = state.user.displayName || state.user.email || 'Member';
        writeNotification(evt.createdBy, 'event-rsvp',
          actor + (result.answer === 'going' ? ' RSVPed to your event' : " can't make it to your event"),
          { page: 'events', params: {circle: evt.circle, eventId: eventId} });
      }
    }
  }).catch(function(err) {
    logError('Failed to update RSVP', err);
    showToast('Failed to update RSVP. Check console for details.', 'error');
  }).finally(function() {
    buttons.forEach(function(btn) { btn.disabled = false; });
  });
};

// Members add events to any circle they're in; only admins add them for All
// members. The Firestore rules enforce the same split.
const canCreateEvents = function() {
  const ids = eventCircleIds(state);
  return !!state.user && (state.activeCircle ? ids.includes(state.activeCircle) : ids.length > 0);
};

// Who can edit or delete an event. The rules check the same thing.
const canManageEvent = function(ev) {
  return !!state.user && (
    state.isAdmin ||
    ev.createdBy === state.user.uid ||
    isCircleOwner(ev.circle, state)
  );
};

const renderEventCircleOptions = function() {
  if (state.activeCircle) {
    return '<option value="' + escapeAttr(state.activeCircle) + '">' + escapeHTML(circleLabel(state.activeCircle)) + '</option>';
  }
  return '<option value="">Choose audience</option>' + eventCircleIds(state).map(function(circleId) {
    return '<option value="' + escapeAttr(circleId) + '">' +
      escapeHTML(circleId === 'all' ? 'All members' : circleLabel(circleId)) +
    '</option>';
  }).join('');
};

const handleDeleteEvent = function(eventId, btn) {
  var ev = findEvent(eventId);
  if (!ev || !canManageEvent(ev)) return;

  showConfirmModal('Delete event',
    'Delete "' + (ev.title || 'this event') + '"? It will be removed for everyone. For upcoming events, the organiser and people going will get a cancellation alert.',
    'Delete').then(function(confirmed) {
    if (!confirmed) return;
    if (btn) btn.disabled = true;

    deleteDoc(doc(db, 'events', eventId)).then(function() {
      showToast('Event deleted.', 'success');
      loadEvents();
      loadPanelEvents();
    }).catch(function(err) {
      logError('Failed to delete event', err);
      showToast('Couldn\'t delete the event. Try again shortly.', 'error');
      if (btn) btn.disabled = false;
    });
  });
};

// ─── Events: form shared by create and edit ──────────────────────────────────
// Field ids are the prefix plus Title, Date, Time, Location and Desc.
// circleHtml goes between Location and Description.
const renderEventFields = function(prefix, values, circleHtml) {
  return '' +
    '<div class="profile-section">' +
      '<label class="profile-section-title" for="' + prefix + 'Title">Title</label>' +
      '<input type="text" id="' + prefix + 'Title" class="edit-input" maxlength="80" placeholder="e.g. Poker Night" value="' + escapeAttr(values.title) + '" />' +
    '</div>' +
    '<div class="profile-section event-date-row">' +
      '<div class="event-date-row-cell">' +
        renderDatePickerField(prefix + 'Date', 'Date', values.date) +
      '</div>' +
      '<div class="event-date-row-cell">' +
        '<label class="profile-section-title" for="' + prefix + 'Time">Time</label>' +
        '<select id="' + prefix + 'Time" class="edit-input">' + renderTimeOptions(values.time) + '</select>' +
      '</div>' +
    '</div>' +
    '<div class="profile-section">' +
      '<label class="profile-section-title" for="' + prefix + 'Location">Location</label>' +
      '<input type="text" id="' + prefix + 'Location" class="edit-input" maxlength="120" placeholder="e.g. Bob\'s place" value="' + escapeAttr(values.location) + '" />' +
    '</div>' +
    circleHtml +
    '<div class="profile-section">' +
      '<label class="profile-section-title" for="' + prefix + 'Desc">Description</label>' +
      '<textarea id="' + prefix + 'Desc" class="edit-input edit-textarea" rows="3" maxlength="400" placeholder="Optional details...">' + escapeHTML(values.description) + '</textarea>' +
    '</div>';
};

// Reads those fields back. Says what's missing and returns null if the
// event can't be saved yet.
const readEventFields = function(prefix) {
  var valueOf = function(name) { return document.getElementById(prefix + name).value.trim(); };
  var values = {
    title:       valueOf('Title'),
    date:        valueOf('Date'),
    time:        valueOf('Time'),
    location:    valueOf('Location'),
    description: valueOf('Desc')
  };
  values.startsAt = new Date(values.date + 'T' + values.time);

  var problem = !values.title ? 'Title is required.'
    : !values.date ? 'Date is required.'
    : !values.time ? 'Time is required.'
    : !values.location ? 'Location is required.'
    : isNaN(values.startsAt.getTime()) ? 'Invalid date/time.' : '';
  if (problem) {
    showToast(problem, 'error');
    return null;
  }
  return values;
};

// ─── Events: edit in place ───────────────────────────────────────────────────
const openEventEditor = function(eventId) {
  var ev = findEvent(eventId);
  var card = findEventCard(eventId);
  if (!ev || !card || !canManageEvent(ev)) return;

  // One at a time, so an unsaved edit is never dropped to open another.
  var openTitle = document.getElementById('editEvTitle');
  if (openTitle) {
    showToast('Save or cancel the event you\'re editing first.', 'error');
    openTitle.focus();
    return;
  }

  var startsAt = ev.date && typeof ev.date.toDate === 'function' ? ev.date.toDate() : null;
  var original = {
    title:       ev.title || '',
    date:        startsAt ? formatDateValue(startsAt) : '',
    time:        startsAt ? formatTimeValue(startsAt) : '19:00',
    location:    ev.location || '',
    description: ev.description || ''
  };

  card.outerHTML =
    '<form class="card event-edit" id="editEvForm">' +
      '<div class="page-header-row"><div>' +
        '<h3 class="profile-name">Edit event</h3>' +
        '<p class="text-muted">' + escapeHTML(ev.circle === 'all' ? 'Everyone in Enclave' : circleLabel(ev.circle)) +
          ' can see this event. People going are alerted if the time or place changes.</p>' +
      '</div></div>' +
      renderEventFields('editEv', original, '') +
      '<div class="edit-actions">' +
        '<button type="button" class="btn btn-ghost" id="editEvCancel">Cancel</button>' +
        '<button type="submit" class="btn btn-primary" id="editEvSave">Save changes</button>' +
      '</div>' +
    '</form>';

  bindDatePickerField('editEvDate');
  document.getElementById('editEvTitle').focus();
  document.getElementById('editEvCancel').addEventListener('click', function() { closeEventEditor(eventId); });
  document.getElementById('editEvForm').addEventListener('submit', function(e) {
    e.preventDefault();
    saveEventEdit(eventId, original);
  });
};

const closeEventEditor = function(eventId) {
  renderEventsList();
  var card = findEventCard(eventId);
  var editBtn = card && card.querySelector('[data-edit-event]');
  if (editBtn) editBtn.focus();
};

const saveEventEdit = function(eventId, original) {
  var saveBtn = document.getElementById('editEvSave');
  var values = readEventFields('editEv');
  if (!values || saveBtn.disabled) return;

  // Send only what changed, so a wording fix never touches the time and
  // sets off an alert.
  var changes = {};
  ['title', 'location', 'description'].forEach(function(field) {
    if (values[field] !== original[field]) changes[field] = values[field];
  });
  if (values.date !== original.date || values.time !== original.time) {
    changes.date = Timestamp.fromDate(values.startsAt);
  }
  if (!Object.keys(changes).length) {
    closeEventEditor(eventId);
    return;
  }

  saveBtn.disabled = true;
  saveBtn.textContent = 'Saving...';
  updateDoc(doc(db, 'events', eventId), Object.assign(changes, {
    updatedAt: serverTimestamp(),
    updatedBy: state.user.uid
  })).then(function() {
    showToast('Event updated.', 'success');
    loadEvents();
    loadPanelEvents();
  }).catch(function(err) {
    logError('Failed to update event', err);
    showToast(err.code === 'not-found'
      ? 'This event was deleted while you were editing.'
      : 'Couldn\'t save the event. Try again shortly.', 'error');
    saveBtn.disabled = false;
    saveBtn.textContent = 'Save changes';
  });
};

const renderInlineEventComposer = function(fromPoll) {
  var composer = document.getElementById('eventAdminComposer');
  if (!composer) return;

  var tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const defaultDate = fromPoll ? '' : formatDateValue(tomorrow);
  const leaders = fromPoll ? results(fromPoll) : [];
  const pollIntro = fromPoll ? '<div class="plan-result">' +
    '<label for="pollWinner">' + (leaders.length > 1 ? 'Tied result · choose an option' : 'Winning option') + '</label>' +
    '<select class="edit-input" id="pollWinner">' +
    (leaders.length > 1 ? '<option value="">Choose a winner</option>' : '') +
    leaders.map(o => '<option value="' + o.index + '">' + escapeHTML(o.label) + ' · ' + o.count +
      (o.count === 1 ? ' vote' : ' votes') + '</option>').join('') +
    '</select><p class="form-help">Confirm the date, time and location. Creating this event closes the poll. Voters still need to RSVP.</p>' +
    '<button class="btn btn-ghost" id="backToPoll">Back to poll</button></div>' : '';

  composer.innerHTML =
    '<div class="card">' +
      '<div class="page-header-row">' +
        '<div>' +
          '<h2 class="profile-name">' + (fromPoll ? 'Plan from poll' : 'Create Event') + '</h2>' +
          '<p class="text-muted">' + (state.isAdmin
            ? 'Add a new gathering to the enclave.'
            : 'Add a gathering to one of your circles. Only the people in it will see it.') + '</p>' +
        '</div>' +
      '</div>' +
      pollIntro +
      renderEventFields('inlineEv', { title: fromPoll ? String(fromPoll.body).slice(0,80) : '', date: defaultDate, time: '19:00', location: '', description: '' },
        '<div class="profile-section">' +
          '<label class="profile-section-title" for="inlineEvCircle">Circle</label>' +
          '<select id="inlineEvCircle" class="edit-input">' + renderEventCircleOptions() + '</select>' +
        '</div>') +
      '<div class="repeat-controls"><label>Repeat<select id="repeatEvent" class="edit-input">' +
        '<option value="">Once</option><option value="weekly">Weekly</option><option value="fortnightly">Every two weeks</option><option value="monthly">Monthly</option></select></label>' +
        '<label hidden id="repeatCountLabel">Number of dates<input id="repeatCount" type="number" class="edit-input" min="2" max="12" value="4"></label></div>' +
      '<p class="form-help" id="repeatHelp" hidden>Includes the first date. Each date has its own RSVPs and can be edited or cancelled separately.</p>' +
      '<div class="edit-actions">' +
        '<button type="button" class="btn btn-primary" id="inlineEvSaveBtn">Create Event</button>' +
      '</div>' +
    '</div>';

  const frequency = document.getElementById('repeatEvent');
  frequency.onchange = () => {
    document.getElementById('repeatCountLabel').hidden = !frequency.value;
    document.getElementById('repeatHelp').hidden = !frequency.value;
  };
  if (fromPoll) {
    const audience = document.getElementById('inlineEvCircle');
    audience.value = fromPoll.circle;
    audience.disabled = true;
    const winner = document.getElementById('pollWinner');
    winner.onchange = () => {
      const choice = leaders.find(o => String(o.index) === winner.value);
      document.getElementById('inlineEvDesc').value = choice ? 'Poll choice · ' + choice.label : '';
    };
    winner.onchange();
    document.getElementById('backToPoll').onclick = () => loadPage('feed',{circle:fromPoll.circle,postId:fromPoll.id});
    composer.scrollIntoView({block:'start'});
  }
  var btn = document.getElementById('inlineEvSaveBtn');
  if (btn) {
    btn.onclick = function() {
      btn.textContent = 'Working...';
      btn.disabled = true;
      setTimeout(function() {
        if (btn.isConnected) handleInlineCreateEvent(fromPoll);
      }, 0);
    };
  }

  bindDatePickerField('inlineEvDate');
};

const handleInlineCreateEvent = function(fromPoll) {
  if (!state.user) {
    showToast('Not signed in.', 'error');
    return;
  }

  var circleEl   = document.getElementById('inlineEvCircle');

  var saveBtn    = document.getElementById('inlineEvSaveBtn');

  // The page changed before the click was handled.
  if (!circleEl) return;
  var circle = circleEl.value;

  var resetBtn = function() {
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = 'Create Event';
    }
  };

  if (!eventCircleIds(state).includes(circle) || (state.activeCircle && circle !== state.activeCircle)) {
    showToast('Choose an audience for this event.', 'error');
    resetBtn();
    return;
  }
  const winner = document.getElementById('pollWinner')?.value;
  if (fromPoll && (!winner || circle !== fromPoll.circle)) {
    showToast('Choose a winning option in the original circle.', 'error');
    resetBtn();
    return;
  }
  var values = readEventFields('inlineEv');
  if (!values) {
    resetBtn();
    return;
  }

  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = 'Creating...';
  }

  if (circle === 'all' && !window.confirm('Share this event with everyone in Enclave?')) {
    resetBtn();
    return;
  }
  const repeat = document.getElementById('repeatEvent').value;
  const count = Number(document.getElementById('repeatCount').value);
  let dates;
  try {
    dates = occurrences(values.startsAt, repeat, count);
    if ((repeat || fromPoll) && dates[0].getTime() <= Date.now()) throw new Error('Choose a future date and time.');
  } catch (err) {
    showToast(err.message, 'error');
    resetBtn();
    return;
  }
  const uid = state.user.uid;
  const refs = dates.map(() => doc(collection(db,'events')));
  const first = refs[0].id;
  runTransaction(db, async tx => {
    if (fromPoll) {
      const postRef = doc(db,'posts',fromPoll.id);
      const snap = await tx.get(postRef);
      const latest = snap.data();
      if (!latest?.poll || latest.circle !== circle || latest.pollEventId) {
        throw new Error('This poll is unavailable or already has an event. Return to the poll.');
      }
      const current = results(latest);
      if (JSON.stringify(current) !== JSON.stringify(results(fromPoll)) ||
          !current.some(o => String(o.index) === winner)) {
        throw new Error('The poll result changed. Return to the poll and review the votes.');
      }
      tx.update(postRef,{pollClosed:true,pollEventId:first,pollChoice:Number(winner)});
    }
    dates.forEach((date,i) => tx.set(refs[i], {
      title:values.title, date:Timestamp.fromDate(date), location:values.location,
      circle, description:values.description, createdBy:uid, createdAt:serverTimestamp(), rsvpCount:0,
      ...(repeat ? {series:{first,repeat,total:dates.length,index:i+1}} : {}),
      ...(fromPoll && !i ? {sourcePollId:fromPoll.id} : {})
    }));
  }).then(() => {
    if (!saveBtn.isConnected) return;
    loadPanelEvents();
    showToast(repeat ? dates.length + ' events created.' : 'Event created.', 'success');
    loadPage('events',{circle:state.activeCircle, eventId:first});
  }).catch(err => {
    logError('Failed to create event', err);
    showNoticeModal('Create event failed', err.code ? 'Check your circle access and try again.' : err.message);
    resetBtn();
  });
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

const icsEscape = function(str) {
  return (str || '').replace(/\\/g, '\\\\').replace(/,/g, '\\,').replace(/;/g, '\\;').replace(/\n/g, '\\n');
};

const toIcsDate = function(date) {
  var pad = function(n) { return String(n).padStart(2, '0'); };
  return '' +
    date.getUTCFullYear() +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) + 'T' +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) + 'Z';
};

const foldIcsLine = function(line) {
  if (line.length <= 75) return line;
  var out = '';
  while (line.length > 75) {
    out += line.slice(0, 75) + '\r\n ';
    line = line.slice(75);
  }
  return out + line;
};

const generateIcs = function(ev) {
  if (!ev.date || typeof ev.date.toDate !== 'function') {
    showToast('This event has no date — cannot export.', 'error');
    return;
  }

  var start = ev.date.toDate();
  var end   = new Date(start.getTime() + 3600000); // default DTEND = +1 hour
  var now   = new Date();
  var uid   = (ev.id || String(now.getTime())) + '@enclave-social';

  var lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Enclave//Events//EN',
    'BEGIN:VEVENT',
    'UID:' + uid,
    'DTSTAMP:' + toIcsDate(now),
    'DTSTART:' + toIcsDate(start),
    'DTEND:' + toIcsDate(end),
    'SUMMARY:' + icsEscape(ev.title || 'Untitled')
  ];

  if (ev.description) { lines.push('DESCRIPTION:' + icsEscape(ev.description)); }
  if (ev.location)    { lines.push('LOCATION:'    + icsEscape(ev.location));    }

  lines.push('END:VEVENT', 'END:VCALENDAR');

  var content = lines.map(foldIcsLine).join('\r\n');
  var blob = new Blob([content], { type: 'text/calendar;charset=utf-8' });
  var url  = URL.createObjectURL(blob);
  var a    = document.createElement('a');
  a.href     = url;
  a.download = ((ev.title || 'event').replace(/[^a-z0-9]/gi, '_').toLowerCase() || 'event') + '.ics';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
};

const rsvpButtonLabel = function(count, isRsvped) {
  var total = typeof count === 'number' ? count : 0;
  var labelText = isRsvped ? 'Going' : 'RSVP';
  var countHtml = total > 0
    ? '<span class="rsvp-count">' + total + '</span>'
    : '';
  return labelText + countHtml;
};

const setLocalEventRsvpCount = function(eventId, count) {
  ['upcoming', 'past'].forEach(function(bucket) {
    eventsState[bucket] = eventsState[bucket].map(function(eventItem) {
      if (eventItem.id !== eventId) return eventItem;
      eventItem.rsvpCount = count;
      return eventItem;
    });
  });
};

