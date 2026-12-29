// First-session onboarding for newly created member records.

import {
  doc,
  updateDoc,
  serverTimestamp
} from 'https://www.gstatic.com/firebasejs/9.23.0/firebase-firestore.js';

import { db } from '../../firebase.js';
import { state } from '../state.js';
import { circleLabel, listVisibleCircles } from '../util/circles.js';
import { escapeHTML, escapeAttr } from '../util/escape.js';
import { logError } from '../util/log.js';
import { loadPage } from '../util/shell-bridge.js';
import { showToast } from './toast.js';
import { wireModalA11y } from './modals.js';

var onboardingTeardown = null;
var onboardingStep = 0;
var onboardingDraft = { role: '', bio: '', destination: 'home' };

var renderProgress = function() {
  return [0, 1, 2].map(function(step) {
    var className = step === onboardingStep
      ? 'onboarding-progress-step active'
      : (step < onboardingStep ? 'onboarding-progress-step done' : 'onboarding-progress-step');
    return '<li class="' + className + '"><span>' + (step + 1) + '</span></li>';
  }).join('');
};

var renderCircleTags = function() {
  var circles = listVisibleCircles(state);

  if (!circles.length) {
    return '<p class="onboarding-empty-circles">You\'re not in a circle yet. You can start one on the Circles page, or wait to be added.</p>';
  }

  return circles.map(function(circle) {
    return '<span class="onboarding-circle-tag">' + escapeHTML(circleLabel(circle)) + '</span>';
  }).join('');
};

var renderDestination = function(id, title, description, recommended) {
  var selected = onboardingDraft.destination === id;
  return '' +
    '<button type="button" class="onboarding-destination' + (selected ? ' selected' : '') + '" ' +
      'data-onboarding-destination="' + escapeAttr(id) + '" aria-pressed="' + (selected ? 'true' : 'false') + '">' +
      '<span class="onboarding-destination-mark" aria-hidden="true"></span>' +
      '<span><strong>' + escapeHTML(title) + '</strong>' +
      (recommended ? '<em>Recommended</em>' : '') +
      '<small>' + escapeHTML(description) + '</small></span>' +
    '</button>';
};

var stepContent = function() {
  if (onboardingStep === 0) {
    var displayName = state.user && (state.user.displayName || state.user.email) || 'Member';
    var firstName = displayName.indexOf('@') !== -1
      ? displayName.split('@')[0]
      : displayName.split(/\s+/)[0];
    return '' +
      '<div class="onboarding-step-copy">' +
        '<p class="onboarding-eyebrow">Invitation verified</p>' +
        '<h2 id="onboardingTitle">Welcome, ' + escapeHTML(firstName) + '.</h2>' +
        '<p>' + (state.currentPage === 'projects' ? 'Review your project invitations now or set up your profile first.' :
          state.activeCircle ? 'Your invitation gives you access to ' + escapeHTML(circleLabel(state.activeCircle)) + '. Open it now or add a short introduction first.' :
          'You can get started now and add a profile any time.') + '</p>' +
      '</div>' +
      '<div class="onboarding-circle-panel">' +
        '<div class="onboarding-section-label">Your private circles</div>' +
        '<div class="onboarding-circle-list">' + renderCircleTags() + '</div>' +
        '<p>You will only see conversations, events, and updates shared with circles you can access.</p>' +
      '</div>';
  }

  if (onboardingStep === 1) {
    return '' +
      '<div class="onboarding-step-copy">' +
        '<p class="onboarding-eyebrow">Complete your profile</p>' +
        '<h2 id="onboardingTitle">Tell people a little about you.</h2>' +
        '<p>Your profile is visible to all Enclave members. Both fields are optional.</p>' +
      '</div>' +
      '<div class="onboarding-fields">' +
        '<div>' +
          '<label for="onboardingRole">What you do <span>Optional</span></label>' +
          '<input class="edit-input" id="onboardingRole" type="text" maxlength="60" placeholder="e.g. Nurse, student, run a café, retired" value="' + escapeAttr(onboardingDraft.role) + '" />' +
        '</div>' +
        '<div>' +
          '<label for="onboardingBio">Short introduction <span>Optional</span></label>' +
          '<textarea class="edit-input edit-textarea" id="onboardingBio" rows="4" maxlength="280" placeholder="A line or two about you, and how you know the group.">' + escapeHTML(onboardingDraft.bio) + '</textarea>' +
          '<div class="onboarding-field-help">You can update this later from your member profile.</div>' +
        '</div>' +
      '</div>';
  }

  return '' +
    '<div class="onboarding-step-copy">' +
      '<p class="onboarding-eyebrow">Choose your circle</p>' +
      '<h2 id="onboardingTitle">Where would you like to start?</h2>' +
      '<p>Posts in a circle stay with that group. Choose All members only when you want everyone in Enclave to see a post.</p>' +
    '</div>' +
    '<div class="onboarding-destinations">' +
      (state.currentPage === 'projects' ? renderDestination('projects', 'Projects', 'Review your invitations.', true) : '') +
      listVisibleCircles(state).map(id => renderDestination('circle-' + id, circleLabel(id),
        'Open posts, events and resources', id === state.activeCircle)).join('') +
      renderDestination('home', 'Home', 'See upcoming plans and recent posts across your circles.') +
      (listVisibleCircles(state).length ? '' : renderDestination('circles', 'Start a circle', 'Invite family, friends or teammates.')) +
    '</div>';
};

var closeOnboarding = function() {
  if (onboardingTeardown) {
    onboardingTeardown();
    onboardingTeardown = null;
  }
  var backdrop = document.getElementById('onboardingBackdrop');
  if (backdrop && backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
};

var rememberProfileDraft = function() {
  var roleEl = document.getElementById('onboardingRole');
  var bioEl = document.getElementById('onboardingBio');
  if (roleEl) onboardingDraft.role = roleEl.value.trim();
  if (bioEl) onboardingDraft.bio = bioEl.value.trim();
};

var finishOnboarding = function(button, quick = false) {
  if (!state.user || !state.needsOnboarding) return;
  document.querySelectorAll('#onboardingActions button').forEach(btn => { btn.disabled = true; });
  button.textContent = 'Saving...';

  updateDoc(doc(db, 'users', state.user.uid), {
    ...(quick ? {} : { role: onboardingDraft.role, bio: onboardingDraft.bio }),
    onboardingCompleted: true,
    onboardingCompletedAt: serverTimestamp(),
    onboardingStartPage: onboardingDraft.destination.startsWith('circle-') ? 'feed' : onboardingDraft.destination
  }).then(function() {
    state.needsOnboarding = false;
    closeOnboarding();
    showToast(quick ? 'Welcome to Enclave. You can edit your profile under You.' : 'Your profile is ready.', 'success');
    const setup = document.getElementById('homeSetup');
    if (setup) setup.hidden = true;
    if (quick && (state.activeCircle || state.currentPage === 'projects')) return;
    const destination = onboardingDraft.destination;
    if (destination.startsWith('circle-')) window.enclaveGoCircle(destination.slice(7));
    else loadPage(destination);
  }).catch(function(err) {
    logError('Onboarding save failed', err);
    showToast('Could not finish setup. Please try again.', 'error');
    button.disabled = false;
    renderStep();
  });
};

var renderStep = function() {
  var content = document.getElementById('onboardingContent');
  var progress = document.getElementById('onboardingProgress');
  var actions = document.getElementById('onboardingActions');
  if (!content || !progress || !actions) return;

  progress.innerHTML = renderProgress();
  content.innerHTML = stepContent();

  if (onboardingStep === 0) {
    actions.innerHTML = '' +
      '<button type="button" class="btn btn-ghost" id="onboardingSkip">Do this later</button>' +
      '<button type="button" class="btn btn-ghost" id="onboardingNext">Set up profile</button>' +
      '<button type="button" class="btn btn-primary" id="onboardingQuick">' +
        (state.currentPage === 'projects' ? 'Review invitations' :
          onboardingDraft.destination.startsWith('circle-') ? 'Open circle' : 'Get started') + '</button>';
    const quick = document.getElementById('onboardingQuick');
    quick.onclick = () => finishOnboarding(quick, true);
  } else if (onboardingStep === 1) {
    actions.innerHTML = '' +
      '<button type="button" class="btn btn-ghost" id="onboardingBack">Back</button>' +
      '<button type="button" class="btn btn-primary" id="onboardingNext">Continue</button>';
  } else {
    actions.innerHTML = '' +
      '<button type="button" class="btn btn-ghost" id="onboardingBack">Back</button>' +
      '<button type="button" class="btn btn-primary" id="onboardingFinish">Finish setup</button>';
  }

  var skip = document.getElementById('onboardingSkip');
  if (skip) skip.addEventListener('click', closeOnboarding);

  var back = document.getElementById('onboardingBack');
  if (back) back.addEventListener('click', function() {
    if (onboardingStep === 1) rememberProfileDraft();
    onboardingStep -= 1;
    renderStep();
  });

  var next = document.getElementById('onboardingNext');
  if (next) next.addEventListener('click', function() {
    if (onboardingStep === 1) rememberProfileDraft();
    onboardingStep += 1;
    renderStep();
  });

  document.querySelectorAll('[data-onboarding-destination]').forEach(function(choice) {
    choice.addEventListener('click', function() {
      onboardingDraft.destination = choice.dataset.onboardingDestination;
      document.querySelectorAll('[data-onboarding-destination]').forEach(function(item) {
        var active = item.dataset.onboardingDestination === onboardingDraft.destination;
        item.classList.toggle('selected', active);
        item.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    });
  });

  var finish = document.getElementById('onboardingFinish');
  if (finish) finish.addEventListener('click', function() {
    finishOnboarding(finish);
  });

  var focusTarget = onboardingStep === 1
    ? document.getElementById('onboardingRole')
    : (onboardingStep === 2
      ? document.querySelector('.onboarding-destination.selected')
      : document.getElementById('onboardingNext'));
  if (focusTarget) focusTarget.focus();
};

export var openOnboarding = function() {
  if (!state.user || !state.needsOnboarding || document.getElementById('onboardingBackdrop')) return;

  onboardingStep = 0;
  const circles = listVisibleCircles(state);
  const invited = state.activeCircle || (circles.length === 1 ? circles[0] : '');
  onboardingDraft = { role: state.setupProfile?.role || '', bio: state.setupProfile?.bio || '',
    destination: state.currentPage === 'projects' ? 'projects' : invited ? 'circle-' + invited : 'home' };

  var backdrop = document.createElement('div');
  backdrop.id = 'onboardingBackdrop';
  backdrop.className = 'onboarding-backdrop';
  backdrop.innerHTML = '' +
    '<section class="onboarding-card">' +
      '<div class="onboarding-header">' +
        '<div class="onboarding-wordmark">ENCLAVE</div>' +
        '<ol class="onboarding-progress" id="onboardingProgress" aria-label="Onboarding progress"></ol>' +
      '</div>' +
      '<div class="onboarding-content" id="onboardingContent"></div>' +
      '<div class="onboarding-actions" id="onboardingActions"></div>' +
    '</section>';

  document.body.appendChild(backdrop);
  renderStep();

  var card = backdrop.querySelector('.onboarding-card');
  onboardingTeardown = wireModalA11y({
    card: card,
    title: document.getElementById('onboardingTitle'),
    initialFocus: document.getElementById('onboardingNext'),
    onClose: closeOnboarding
  });
};
