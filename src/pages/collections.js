// Albums and discussions share the post lifecycle, alerts and circle permissions.
import { collection, addDoc, onSnapshot, query, where, serverTimestamp } from 'https://www.gstatic.com/firebasejs/9.23.0/firebase-firestore.js';
import { db } from '../../firebase.js';
import { state } from '../state.js';
import { getInitials, circleLabel } from '../util/circles.js';
import { escapeHTML as esc, escapeAttr as attr } from '../util/escape.js';
import { relativeTime } from '../util/time.js';
import { showToast } from '../ui/toast.js';
import { loadPage } from '../util/shell-bridge.js';
import { initPhotoAttach, uploadPendingPhotos, clearPhotoAttachments, getPendingPhotoCount, openImageLightbox } from '../ui/photoAttach.js';

const newest = p => p.comments?.at?.(-1)?.createdAt || p.timestamp;
const ms = stamp => stamp?.toMillis?.() || 0;
const age = stamp => stamp?.toDate ? relativeTime(stamp.toDate()) : 'just now';

function discussions(posts, search) {
  const matches = posts.filter(p => [p.topic, p.body, p.authorName, ...p.comments.map(c => c.body)]
    .join(' ').toLowerCase().includes(search));
  if (!matches.length) return '<p class="collection-empty">' +
    (search ? 'No matching discussions.' : 'No discussions yet. Start with a question for your circle.') + '</p>';
  return '<div class="home-list">' + matches.sort((a,b) => ms(newest(b)) - ms(newest(a))).map(p => {
    const n = p.comments.length;
    const last = p.comments.at(-1);
    return '<button class="home-row topic-row" data-post="' + attr(p.id) + '"><span><strong>' +
      esc(p.topic) + '</strong><small>' + esc(last?.authorName || p.authorName) + ' · ' +
      esc(age(newest(p))) + '</small><span class="home-excerpt">' + esc(last?.body || p.body) +
      '</span></span><span class="home-rsvp">' + (n ? n + (n === 1 ? ' reply' : ' replies') : 'Reply') + ' →</span></button>';
  }).join('') + '</div>';
}

function albums(posts, photos) {
  const groups = new Map();
  for (const p of posts) {
    if (!p.albumName || !Array.isArray(p.images)) continue;
    const key = String(p.albumName).trim().toLowerCase();
    if (!groups.has(key)) groups.set(key,{name:p.albumName,items:[]});
    groups.get(key).items.push(p);
  }
  if (!groups.size) return '<p class="collection-empty">No albums yet. Create one with your first photos.</p>';
  return Array.from(groups.values()).map(group => {
    const id = photos.length;
    const images = group.items.flatMap(p => p.images);
    photos.push(images);
    let i = 0;
    return '<section class="card album"><header class="collection-heading"><div><h3>' + esc(group.name) +
      '</h3><p>' + images.length + (images.length === 1 ? ' photo' : ' photos') +
      ' · ' + esc(age(group.items[0].timestamp)) + '</p></div>' +
      '<button class="btn btn-ghost" data-add="' + attr(group.name) + '">Add photos</button></header>' +
      group.items.map(p => '<div class="album-grid">' + p.images.map(im =>
        '<button data-group="' + id + '" data-photo="' + i++ + '" aria-label="View photo"><img loading="lazy" src="' +
        attr(im.url) + '" alt="' + attr(p.body || group.name) + '"></button>').join('') +
        '</div><button class="album-source" data-post="' + attr(p.id) + '">' + esc(p.authorName) +
        (p.body && p.body !== group.name ? ' · ' + esc(p.body) : '') + ' · Open post →</button>').join('') + '</section>';
  }).join('');
}

export function initCollectionPage(page) {
  const circle = state.activeCircle;
  const view = document.querySelector('.circle-collection');
  const isAlbum = page === 'albums';
  const kind = isAlbum ? 'album' : 'discussion';
  const form = view.querySelector('form');
  const title = form.elements.namedItem('title');
  const caption = form.elements.namedItem('caption');
  const list = view.querySelector('[data-entries]');
  const search = view.querySelector('[type=search]');
  if (isAlbum) initPhotoAttach();
  let posts = [], photos = [], busy = false;
  function render() {
    photos = [];
    list.innerHTML = isAlbum ? albums(posts,photos) : discussions(posts,search.value.trim().toLowerCase());
  }
  if (search) search.oninput = render;
  function reset() {
    form.reset();
    title.readOnly = false;
    if (isAlbum) clearPhotoAttachments();
    form.hidden = true;
  }
  view.onclick = e => {
    const btn = e.target.closest('button');
    if (!btn || busy) return;
    const data = btn.dataset;
    if (data.post) return loadPage('feed',{circle,postId:data.post});
    if (data.photo != null) return openImageLightbox(photos[data.group], Number(data.photo));
    if (data.cancel != null) return reset();
    if (data.new != null || data.add) {
      if (!form.hidden && (caption.value || title.value || (isAlbum && getPendingPhotoCount())) &&
          !confirm('Discard your current draft?')) return;
      reset();
      form.hidden = false;
      title.value = data.add || '';
      title.readOnly = !!data.add;
      (data.add ? caption : title).focus();
    }
  };
  form.onsubmit = async e => {
    e.preventDefault();
    const user = state.user;
    if (!user || busy || !circle || circle !== state.activeCircle) return;
    const subject = title.value.trim(), body = caption.value.trim();
    if (!subject || (!isAlbum && !body)) return showToast('Fill in both fields.', 'error');
    if (isAlbum && !getPendingPhotoCount()) return showToast('Choose photos to share.', 'info');
    if (isAlbum && !title.readOnly && posts.some(p => String(p.albumName).toLowerCase() === subject.toLowerCase())) {
      return showToast('This album exists. Choose Add photos instead.', 'info');
    }
    const btn = form.querySelector('[type=submit]');
    const original = btn.textContent;
    busy = true;
    btn.textContent = isAlbum ? 'Uploading…' : 'Posting…';
    form.querySelectorAll('button,input,textarea').forEach(el => { el.disabled = true; });
    try {
      const authorName = user.displayName || user.email;
      const extra = isAlbum ? {albumName:subject,images:await uploadPendingPhotos(circle)} : {topic:subject};
      if (state.user?.uid !== user.uid) return;
      const ref = await addDoc(collection(db,'posts'),{...extra,kind,body:body || subject,circle,
        timestamp:serverTimestamp(),authorId:user.uid,authorName,authorInitials:getInitials(authorName),comments:[],reacts:[]});
      if (!view.isConnected) return;
      reset();
      if (isAlbum) showToast('Photos shared with ' + circleLabel(circle) + '.', 'success');
      else loadPage('feed',{circle,postId:ref.id});
    } catch (err) {
      showToast('Could not share this. Check your connection and try again.', 'error');
    } finally {
      busy = false;
      btn.textContent = original;
      form.querySelectorAll('button,input,textarea').forEach(el => { el.disabled = false; });
    }
  };
  const stop = onSnapshot(query(collection(db,'posts'),where('circle','==',circle),where('kind','==',kind)), snap => {
    posts = snap.docs.map(d => ({...d.data(),id:d.id,comments:Array.isArray(d.data().comments) ? d.data().comments : []}))
      .sort((a,b) => ms(b.timestamp) - ms(a.timestamp));
    render();
  }, () => { list.textContent = 'Unable to load this circle. Reopen the tab to retry.'; });
  return () => { stop(); if (isAlbum) clearPhotoAttachments(); };
}
