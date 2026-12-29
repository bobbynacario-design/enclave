// Polls. A poll is a post with `poll` set: the post's text is the question,
// and `poll.options` can't change once it's posted. Votes sit on the post too
// (`pollVotes`, keyed by uid), so the feed's listener keeps results live.
// firestore.rules lets people change only their own vote.

import {
  doc,
  getDoc,
  updateDoc,
  runTransaction,
  deleteField,
  FieldPath
} from 'https://www.gstatic.com/firebasejs/9.23.0/firebase-firestore.js';
import { db } from '../../firebase.js';
import { state } from '../state.js';
import { escapeHTML, escapeAttr } from '../util/escape.js';
import { results } from '../util/planning.js';
import { loadPage } from '../util/shell-bridge.js';
import { isCircleOwner } from '../util/circles.js';
import { logError } from '../util/log.js';
import { showToast } from './toast.js';

// The rules check the same limits.
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 6;
const MAX_OPTION_LENGTH = 80;
const NAMES_SHOWN = 6;

// ─── Composer ────────────────────────────────────────────────────────────────
const addOption = function(value) {
  const list = document.getElementById('pollOptions');
  const number = list.children.length + 1;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'edit-input';
  input.maxLength = MAX_OPTION_LENGTH;
  input.placeholder = 'Option ' + number + (number > MIN_OPTIONS ? ' (optional)' : '');
  input.setAttribute('aria-label', input.placeholder);
  input.value = value || '';
  list.append(input);
  document.getElementById('pollAddOption').hidden = number >= MAX_OPTIONS;
  return input;
};

// Opens the poll fields with these options, or puts them away when null.
export const setPoll = function(poll) {
  const form = document.getElementById('composePoll');
  if (!form) return;
  const button = document.getElementById('pollBtn');
  form.hidden = !poll;
  button.setAttribute('aria-expanded', String(!!poll));
  button.textContent = poll ? 'Remove poll' : '📊 Poll';
  document.getElementById('composeBody').placeholder = poll
    ? 'What do you want to ask?'
    : 'What would you like to share?';
  document.getElementById('pollMultiple').checked = !!(poll && poll.multiple);
  document.getElementById('pollOptions').replaceChildren();
  if (!poll) return;
  const options = Array.isArray(poll.options) ? poll.options.slice(0, MAX_OPTIONS) : [];
  while (options.length < MIN_OPTIONS) options.push('');
  options.forEach(addOption);
};

// The poll being written, without blank options, or null.
export const readPoll = function() {
  const form = document.getElementById('composePoll');
  if (!form || form.hidden) return null;
  return {
    options: [...form.querySelectorAll('#pollOptions input')]
      .map(function(input) { return input.value.trim(); })
      .filter(Boolean),
    multiple: document.getElementById('pollMultiple').checked
  };
};

// Why this poll can't be posted yet, or ''.
export const pollProblem = function(poll, question) {
  if (!question) return 'Write the question your poll is asking.';
  if (poll.options.length < MIN_OPTIONS) return 'Add at least two options.';
  const distinct = new Set(poll.options.map(function(o) { return o.toLowerCase(); }));
  return distinct.size < poll.options.length ? 'Two of the options are the same.' : '';
};

export const initPollComposer = function(onChange) {
  const form = document.getElementById('composePoll');
  if (!form) return;
  setPoll(null);
  form.addEventListener('input', onChange);
  document.getElementById('pollBtn').addEventListener('click', function() {
    setPoll(form.hidden ? {} : null);
    if (!form.hidden) form.querySelector('input').focus();
    onChange();
  });
  document.getElementById('pollAddOption').addEventListener('click', function() {
    addOption().focus();
  });
};

// ─── On a post ───────────────────────────────────────────────────────────────
const choicesOf = function(vote) {
  return vote && Array.isArray(vote.choices) ? vote.choices : [];
};

const myChoices = function(post) {
  return choicesOf((post.pollVotes || {})[state.user && state.user.uid]);
};

// 'Vote', 'Voted', or '' when there's nothing to answer.
export const pollStatus = function(post) {
  if (!post.poll || post.pollClosed) return '';
  return myChoices(post).length ? 'Voted' : 'Vote';
};

const voterNames = function(voters) {
  const uid = state.user && state.user.uid;
  const names = voters
    .filter(function(voter) { return voter[0] !== uid; })
    .map(function(voter) { return voter[1].name || 'Member'; });
  if (names.length < voters.length) names.unshift('You');
  const rest = names.length - NAMES_SHOWN;
  return names.slice(0, NAMES_SHOWN).join(', ') + (rest > 0 ? ' and ' + rest + ' more' : '');
};

export const renderPoll = function(post) {
  const poll = post.poll;
  if (!poll || !Array.isArray(poll.options)) return '';

  const votes = Object.entries(post.pollVotes || {});
  const mine = myChoices(post);
  const closed = !!post.pollClosed;
  const id = escapeAttr(post.id);

  const options = poll.options.map(function(option, i) {
    const voters = votes.filter(function(entry) { return choicesOf(entry[1]).includes(i); });
    const share = votes.length ? Math.round(100 * voters.length / votes.length) : 0;
    const picked = mine.includes(i);
    return '<button type="button" class="poll-option' + (picked ? ' poll-option-picked' : '') +
      '" style="--share:' + share + '%" data-poll-post="' + id + '" data-poll-choice="' + i +
      '" aria-pressed="' + picked + '"' + (closed ? ' disabled' : '') + '>' +
        '<span class="poll-mark" aria-hidden="true">' + (picked ? '&#10003;' : '') + '</span>' +
        '<span>' + escapeHTML(option) + '</span>' +
        '<span class="poll-count">' + voters.length +
          '<span class="sr-only">' + (voters.length === 1 ? ' vote' : ' votes') + '</span></span>' +
        (voters.length ? '<small class="poll-names">' + escapeHTML(voterNames(voters)) + '</small>' : '') +
      '</button>';
  }).join('');

  // Whoever asked, the circle's owner, or an admin.
  const canClose = state.user && (post.authorId === state.user.uid ||
    state.isAdmin || isCircleOwner(post.circle, state));

  const canPlan = canClose && (post.circle !== 'all' || state.isAdmin);
  const plan = post.pollEventId
    ? '<button class="btn btn-ghost" data-poll-event="' + escapeAttr(post.pollEventId) + '" data-room="' + escapeAttr(post.circle) + '">View event →</button>'
    : canPlan && results(post).length
      ? '<button class="btn btn-ghost" data-plan-poll="' + id + '">Create event from poll</button>' : '';
  return '<div class="poll' + (poll.multiple ? ' poll-multiple' : '') + '" role="group" aria-label="Poll">' +
    options +
    '<div class="poll-footer"><span>' +
      (closed ? 'Poll closed' : poll.multiple ? 'Pick any that work' : 'Pick one') + ' &middot; ' +
      votes.length + (votes.length === 1 ? ' person' : ' people') + ' voted</span>' +
      (canClose && !post.pollEventId
        ? '<button type="button" class="poll-close" data-poll-close="' + id + '">' +
            (closed ? 'Reopen poll' : 'Close poll') + '</button>'
        : '') +
    '</div>' +
    (post.pollEventId ? '<p class="form-help">Selected · ' + escapeHTML(poll.options[post.pollChoice]) + '</p>' : '') + plan +
  '</div>';
};

// Picks an option, or takes it back if it was already picked. Resolves to the
// post as it now stands, or null if it's gone.
const castVote = function(postId, choice) {
  const uid = state.user.uid;
  const name = String(state.user.displayName || state.user.email || 'Member').slice(0, 100);
  const ref = doc(db, 'posts', postId);

  return runTransaction(db, async function(tx) {
    const snap = await tx.get(ref);
    if (!snap.exists()) return null;
    const post = snap.data();
    if (post.pollClosed) return post;

    const current = myChoices(post);
    const next = current.includes(choice)
      ? current.filter(function(c) { return c !== choice; })
      : post.poll.multiple ? current.concat(choice) : [choice];
    const votes = Object.assign({}, post.pollVotes);
    if (next.length) votes[uid] = { choices: next, name: name };
    else delete votes[uid];

    tx.update(ref, new FieldPath('pollVotes', uid), votes[uid] || deleteField());
    return Object.assign(post, { pollVotes: votes });
  });
};

const saving = {};

// Wires the polls inside `root`. `onSaved(postId, post)` gets the result.
export const wirePolls = function(root, onSaved) {
  root.querySelectorAll('[data-plan-poll],[data-poll-event]').forEach(btn => {
    btn.onclick = async () => {
      const navigate = params => {
        if (btn.closest('#profileModal')) document.querySelector('[data-action="close-profile"]')?.click();
        loadPage('events',params);
      };
      if (btn.dataset.pollEvent) {
        navigate({circle:btn.dataset.room,eventId:btn.dataset.pollEvent});
      } else {
        btn.disabled = true;
        try {
          const snap = await getDoc(doc(db,'posts',btn.dataset.planPoll));
          if (!btn.isConnected) return;
          if (!snap.exists()) return showToast('This poll is no longer available.', 'info');
          const post = snap.data();
          if (post.pollEventId) navigate({circle:post.circle,eventId:post.pollEventId});
          else if (!results(post).length) showToast('This poll has no votes yet.', 'info');
          else navigate({circle:post.circle,fromPoll:{...post,id:snap.id}});
        } catch (error) { showToast('Could not open that poll.', 'error'); }
        finally { btn.disabled = false; }
      }
    };
  });
  root.querySelectorAll('[data-poll-choice]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      const postId = btn.dataset.pollPost;
      // A double tap would otherwise vote and take it straight back.
      if (!state.user || saving[postId]) return;
      saving[postId] = true;
      btn.closest('.poll').classList.add('poll-saving');
      castVote(postId, Number(btn.dataset.pollChoice)).then(function(post) {
        if (!post) showToast('This poll was deleted.', 'error');
        else if (post.pollClosed) showToast('This poll has closed.', 'info');
        if (post) onSaved(postId, post);
      }).catch(function(err) {
        logError('Vote failed', err);
        showToast('Could not save your vote. Try again.', 'error');
      }).finally(function() {
        delete saving[postId];
        document.querySelectorAll('.poll-saving').forEach(function(poll) {
          poll.classList.remove('poll-saving');
        });
      });
    });
  });

  root.querySelectorAll('[data-poll-close]').forEach(function(btn) {
    btn.addEventListener('click', function() {
      const postId = btn.dataset.pollClose;
      const pollClosed = btn.textContent === 'Close poll';
      btn.disabled = true;
      updateDoc(doc(db, 'posts', postId), { pollClosed: pollClosed }).then(function() {
        onSaved(postId, { pollClosed: pollClosed });
        showToast(pollClosed ? 'Poll closed.' : 'Poll reopened.', 'success');
      }).catch(function(err) {
        logError('Failed to change poll', err);
        btn.disabled = false;
        showToast('Could not change the poll. Try again.', 'error');
      });
    });
  });
};
