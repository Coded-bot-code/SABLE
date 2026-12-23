// app.js — SABLE v3.1: welcome screen, avatars, multi-status, fixed cancel buttons
let me = null;
let socket = null;
let conversations = [];
let activeConvId = null;
let activeConv = null;
let threadMessages = [];
let unreadDividerTs = 0;
let onlineUsers = new Set();
let lastSeenMap = new Map();
let typingUsers = new Map();
let filterTab = 'all';
let pendingAttachments = [];
let replyingTo = null;
let editingMessageId = null;
let forwardMessageId = null;
let forwardMessageIds = null;
let emojiTargetMessage = null;
let emojiTargetMode = null;
let selectionMode = false;
let selectedMessageIds = new Set();
let storyGroups = [];
let storyViewerState = null;
let pendingStoryFile = null;
let waveformCache = new Map();
let recordingState = null;
let audioCtx = null;
let deferredPrompt = null;
let draftSaveTimer = null;

const $ = (id) => document.getElementById(id);

const EMOJIS = [
  '👍','❤️','😂','😮','😢','🔥','🎉','💯','👏','🙌','👌','🤔','😅','😍','🤯','🤝',
  '🙏','👀','💪','✨','💬','💡','✅','❌','⚡','🚀','🎯','📌','🔗','📎','📷','🎵',
  '😀','😁','🤣','😊','😇','🙂','😉','🥰','😘','😗','😙','😚','😋','😛','😝','😜',
  '🤪','🤨','🧐','🤓','😎','🥳','😏','😒','😞','😔','😟','😕','🙁','☹️','😣','😖',
  '😫','😩','🥺','😭','😤','😠','😡','🤬','😳','🥵','🥶','😱','😨','😰','😥','😓',
  '🤗','🤭','🤫','🤥','😶','😐','😑','😬','🙄','😯','😦','😧','😲','🥱','😴','🤤',
  '😪','😵','🤐','🥴','🤢','🤮','🤧','😷','🤒','🤕',
];

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    credentials: 'same-origin',
  });
  if (res.status === 401) { location.href = '/'; throw new Error('unauthenticated'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function avatarStyle(hue) { return `background: hsl(${hue}, 42%, 34%); color: hsl(${hue}, 65%, 86%);`; }
function initials(name) { return String(name || '?').trim().split(/\s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase(); }
function fmtTime(ts) { return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }); }
function fmtConvoTime(ts) {
  const d = new Date(ts), now = new Date();
  if (d.toDateString() === now.toDateString()) return fmtTime(ts);
  const y = new Date(now); y.setDate(y.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'yesterday';
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}
function fmtRelative(ts) {
  const diff = Date.now() - ts;
  const m = Math.floor(diff / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  return new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric' });
}
function fmtSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1024 / 1024).toFixed(1) + ' MB';
}
function fmtDuration(ms) {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c])); }

// Renders an avatar element — either an image (if avatarKey) or initials with hue.
function renderAvatarElement(el, { hue, avatarKey, displayName, rounded = true }) {
  el.style.cssText = '';
  if (avatarKey) {
    el.innerHTML = `<img src="/api/avatar/${avatarKey}" alt="">`;
  } else {
    el.style.cssText = avatarStyle(hue);
    el.textContent = initials(displayName);
  }
}

function toast(text, duration = 1800) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(el._timer);
  el._timer = setTimeout(() => { el.hidden = true; }, duration);
}

function playNotificationSound() {
  if (!me?.settings?.notification_sound) return;
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.connect(gain); gain.connect(audioCtx.destination);
    osc.frequency.value = 660;
    osc.type = 'sine';
    gain.gain.setValueAtTime(0.08, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.25);
    osc.start(audioCtx.currentTime);
    osc.stop(audioCtx.currentTime + 0.25);
  } catch {}
}

function maybeNotifyBrowser(msg) {
  if (msg.senderId === me.id) return;
  const conv = conversations.find(c => c.id === msg.conversationId);
  if (conv?.muted) return;
  const looking = document.visibilityState === 'visible' && document.hasFocus() && activeConvId === msg.conversationId;
  if (looking) return;
  playNotificationSound();
  if (!me?.settings?.browser_notifications) return;
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    const preview = me?.settings?.notification_preview === 0 ? '' : (msg.body || '(attachment)').slice(0, 100);
    const n = new Notification(`New message from ${msg.senderName}`, {
      body: preview, silent: true, tag: `msg-${msg.conversationId}`, icon: '/icon.svg',
    });
    n.onclick = () => { window.focus(); openConversation(msg.conversationId); n.close(); };
  } catch {}
}

async function requestNotificationPermission() {
  if (!('Notification' in window)) return;
  if (Notification.permission === 'default') {
    try { await Notification.requestPermission(); } catch {}
  }
}

function updateTabTitle() {
  const total = conversations.reduce((sum, c) => sum + (c.muted ? 0 : c.unread || 0), 0);
  document.title = total > 0 ? `(${total}) SABLE` : 'SABLE';
  if ('setAppBadge' in navigator) {
    if (total > 0) navigator.setAppBadge(total).catch(() => {});
    else navigator.clearAppBadge().catch(() => {});
  }
}

function saveDraft(convId, text) {
  if (!convId) return;
  if (text && text.trim()) localStorage.setItem(`sable_draft_${convId}`, text);
  else localStorage.removeItem(`sable_draft_${convId}`);
}
function loadDraft(convId) { return localStorage.getItem(`sable_draft_${convId}`) || ''; }

function parseDeepLink() {
  const hash = location.hash.slice(1);
  if (!hash) return null;
  const params = new URLSearchParams(hash);
  return {
    convId: params.get('c') ? Number(params.get('c')) : null,
    msgId: params.get('m') ? Number(params.get('m')) : null,
  };
}

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data?.type === 'open-conversation' && e.data.conversationId) openConversation(e.data.conversationId);
    });
  } catch (err) { console.error('SW register', err); }
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const outputArray = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) outputArray[i] = raw.charCodeAt(i);
  return outputArray;
}

async function subscribePush() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
  try {
    const reg = await navigator.serviceWorker.ready;
    const { publicKey } = await api('/api/push/public-key');
    if (!publicKey) return;
    const existing = await reg.pushManager.getSubscription();
    if (existing) {
      await api('/api/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription: existing }) });
      return;
    }
    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    });
    await api('/api/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription: sub }) });
  } catch (err) { console.error('push', err); }
}

async function boot() {
  me = await api('/api/me');
  applySettings(me.settings);

  renderRailAvatar();
  await loadConversations();
  connectSocket();
  loadStories();
  renderSidebar();
  bindEvents();

  requestNotificationPermission();
  registerServiceWorker();

  const dl = parseDeepLink();
  if (dl?.convId) {
    setTimeout(async () => {
      await openConversation(dl.convId);
      if (dl.msgId) {
        setTimeout(() => {
          const el = document.querySelector(`.msg[data-id="${dl.msgId}"]`);
          if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 500);
      }
    }, 400);
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
  });
}

function renderRailAvatar() {
  const ra = $('rail-avatar');
  ra.title = me.displayName;
  renderAvatarElement(ra, { hue: me.avatarHue, avatarKey: me.avatarKey, displayName: me.displayName });
}

function applySettings(s) {
  if (!s) return;
  if (s.theme === 'light') document.body.classList.add('light');
  else document.body.classList.remove('light');
  if (s.accent_color) document.documentElement.style.setProperty('--accent', s.accent_color);
}

function bindEvents() {
  $('btn-signout').addEventListener('click', async () => {
    await api('/api/logout', { method: 'POST' });
    location.href = '/';
  });
  $('btn-new-dm').addEventListener('click', openNewDmModal);
  $('btn-new-group').addEventListener('click', openNewGroupModal);
  $('btn-search').addEventListener('click', openSearchModal);
  $('btn-saved').addEventListener('click', openSavedModal);
  $('btn-settings').addEventListener('click', openSettingsModal);
  $('search').addEventListener('input', renderSidebar);
  $('rail-avatar').addEventListener('click', openSettingsModal);

  // Welcome screen buttons
  $('welcome-new-dm').addEventListener('click', openNewDmModal);
  $('welcome-new-group').addEventListener('click', openNewGroupModal);

  document.querySelectorAll('.filter-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.filter-tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      filterTab = tab.dataset.filter;
      renderSidebar();
    });
  });

  $('chat-back').addEventListener('click', () => $('app').classList.remove('thread-open'));
  $('btn-conv-info').addEventListener('click', openInfoPanel);
  $('info-close').addEventListener('click', () => $('info-panel').classList.remove('open'));
  $('btn-conv-search').addEventListener('click', () => {
    openSearchModal();
    $('search-modal-input').value = '';
    $('search-results').innerHTML = '';
    setTimeout(() => $('search-modal-input').focus(), 100);
  });

  document.querySelectorAll('[data-close]').forEach(btn => {
    btn.addEventListener('click', () => { const el = $(btn.dataset.close); if (el) el.hidden = true; });
  });
  document.querySelectorAll('.modal').forEach(m => {
    m.addEventListener('click', (e) => { if (e.target === m) m.hidden = true; });
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (storyViewerState) { closeStoryViewer(); return; }
      if (selectionMode) { exitSelectionMode(); return; }
      document.querySelectorAll('.modal').forEach(m => m.hidden = true);
      $('context-menu').hidden = true;
      $('lightbox').hidden = true;
    }
    if (storyViewerState) {
      if (e.key === 'ArrowLeft') prevStory();
      else if (e.key === 'ArrowRight') nextStory();
    }
  });

  document.addEventListener('click', (e) => {
    if (!$('context-menu').contains(e.target)) $('context-menu').hidden = true;
  });

  // pinned bar unpin
  $('pinned-unpin').addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!activeConvId) return;
    try {
      const pins = await api(`/api/conversations/${activeConvId}/pins`);
      if (pins.length) {
        await api(`/api/messages/${pins[0].id}/pin`, { method: 'DELETE' });
        toast('Unpinned');
        refreshPinnedBar();
      }
    } catch (err) { toast(err.message); }
  });

  const composer = $('composer');
  const input = $('composer-input');

  input.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 140) + 'px';
    if (!activeConvId) return;
    clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(() => saveDraft(activeConvId, input.value), 300);
    const thisConvId = activeConvId;
    socket.emit('typing', { conversationId: thisConvId, isTyping: input.value.length > 0 });
    clearTimeout(input._typingTimer);
    input._typingTimer = setTimeout(() => {
      socket.emit('typing', { conversationId: thisConvId, isTyping: false });
    }, 2500);
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); composer.requestSubmit(); }
  });

  composer.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = input.value.trim();

    if (editingMessageId) {
      try {
        const updated = await api(`/api/messages/${editingMessageId}`, { method: 'PATCH', body: JSON.stringify({ body }) });
        const idx = threadMessages.findIndex(m => m.id === editingMessageId);
        if (idx !== -1) threadMessages[idx] = updated;
        editingMessageId = null;
        input.value = '';
        input.style.height = 'auto';
        renderComposerState();
        renderThread();
      } catch (err) { toast(err.message); }
      return;
    }

    if (!body && !pendingAttachments.length) return;
    if (!activeConvId) return;

    const tempId = 'tmp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
    const replyToId = replyingTo?.id || null;
    const attachmentIds = pendingAttachments.map(a => a.id);
    const convId = activeConvId;

    const optimistic = {
      id: tempId, conversationId: convId, senderId: me.id,
      senderName: me.displayName, senderAvatarHue: me.avatarHue, senderAvatarKey: me.avatarKey,
      body, createdAt: Date.now(), deliveredAt: null, readBy: [], pinned: false,
      attachments: pendingAttachments.map(a => ({ ...a })),
      reactions: [],
      replyTo: replyingTo ? { id: replyingTo.id, senderName: replyingTo.senderName, body: replyingTo.body } : null,
      _state: 'sending',
      _payload: { conversationId: convId, body, replyToId, attachmentIds, tempId },
    };
    threadMessages.push(optimistic);
    renderThread();

    socket.timeout(10000).emit('message:send', optimistic._payload, (err, response) => {
      if (err || !response?.ok) {
        const idx = threadMessages.findIndex(m => m.id === tempId);
        if (idx !== -1) { threadMessages[idx]._state = 'failed'; renderThread(); }
      }
    });

    input.value = '';
    input.style.height = 'auto';
    saveDraft(convId, '');
    pendingAttachments = [];
    replyingTo = null;
    renderComposerState();
    socket.emit('typing', { conversationId: convId, isTyping: false });
  });

  $('btn-attach').addEventListener('click', () => $('file-input').click());
  $('file-input').addEventListener('change', async (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    for (const file of files) await uploadFile(file);
  });

  input.addEventListener('paste', async (e) => {
    const items = e.clipboardData?.items || [];
    for (const item of items) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) await uploadFile(file);
      }
    }
  });

  $('btn-emoji').addEventListener('click', () => openEmojiModal('compose', null));
  $('lightbox').addEventListener('click', () => $('lightbox').hidden = true);

  bindVoiceButton();

  $('story-viewer-close').addEventListener('click', closeStoryViewer);
  $('story-nav-prev').addEventListener('click', prevStory);
  $('story-nav-next').addEventListener('click', nextStory);
  $('story-reply-input').addEventListener('keydown', async (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const inputEl = $('story-reply-input');
      const body = inputEl.value.trim();
      if (!body || !storyViewerState) return;
      const story = currentStory();
      if (!story) return;
      try {
        const res = await api(`/api/stories/${story.id}/reply`, { method: 'POST', body: JSON.stringify({ body }) });
        inputEl.value = '';
        closeStoryViewer();
        toast('Reply sent');
        openConversation(res.conversationId);
      } catch (err) { toast(err.message); }
    }
  });
  $('story-react-btn').addEventListener('click', async () => {
    if (!storyViewerState) return;
    const story = currentStory();
    if (!story) return;
    openEmojiModal('story-react', story);
  });

  document.querySelectorAll('.story-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.story-tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      const which = tab.dataset.tab;
      $('story-creator-media').hidden = which !== 'media';
      $('story-creator-text').hidden = which !== 'text';
    });
  });
  $('story-pick-file').addEventListener('click', () => $('story-file-input').click());
  $('story-file-input').addEventListener('change', handleStoryFile);
  $('story-post-btn').addEventListener('click', postStory);

  $('btn-select-cancel').addEventListener('click', exitSelectionMode);
  $('btn-select-forward').addEventListener('click', () => {
    if (!selectedMessageIds.size) return;
    const ids = [...selectedMessageIds];
    if (ids.length === 1) { openForwardModal(ids[0]); exitSelectionMode(); }
    else { forwardMessageIds = ids; openForwardModal(null); }
  });
  $('btn-select-delete').addEventListener('click', async () => {
    if (!selectedMessageIds.size) return;
    if (!confirm(`Delete ${selectedMessageIds.size} message(s)?`)) return;
    for (const id of selectedMessageIds) { try { await api(`/api/messages/${id}`, { method: 'DELETE' }); } catch {} }
    exitSelectionMode();
  });

  // Group avatar modal
  $('group-avatar-choose').addEventListener('click', () => $('group-avatar-file').click());
  $('group-avatar-file').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !activeConvId) return;
    await uploadGroupAvatar(activeConvId, file);
  });
  $('group-avatar-remove').addEventListener('click', async () => {
    if (!activeConvId) return;
    try {
      await api(`/api/conversations/${activeConvId}/avatar`, { method: 'DELETE' });
      $('group-avatar-modal').hidden = true;
      toast('Avatar removed');
      await loadConversations();
      renderSidebar();
      if (activeConvId) updateChatHeader();
    } catch (err) { toast(err.message); }
  });
}

async function uploadGroupAvatar(convId, file) {
  const form = new FormData();
  form.append('file', file);
  try {
    const res = await fetch(`/api/conversations/${convId}/avatar`, { method: 'POST', body: form, credentials: 'same-origin' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'upload failed');
    $('group-avatar-modal').hidden = true;
    toast('Group avatar updated');
    await loadConversations();
    renderSidebar();
    if (activeConvId === convId) updateChatHeader();
  } catch (err) { toast(err.message); }
}

// ---------- voice ----------
function bindVoiceButton() {
  const btn = $('btn-voice');
  if (!btn) return;
  const isTouch = matchMedia('(pointer: coarse)').matches;

  const start = async (e) => {
    e.preventDefault();
    if (recordingState) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mime = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm'
        : MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4'
        : 'audio/webm';
      const mr = new MediaRecorder(stream, { mimeType: mime });
      const chunks = [];
      mr.ondataavailable = (ev) => { if (ev.data.size > 0) chunks.push(ev.data); };
      mr.start();
      recordingState = { mediaRecorder: mr, chunks, startTime: Date.now(), stream, cancelled: false, mime };
      btn.classList.add('recording');
      $('recording-indicator').hidden = false;
      const tick = setInterval(() => {
        if (!recordingState) return;
        const elapsed = Date.now() - recordingState.startTime;
        $('recording-time').textContent = fmtDuration(elapsed);
        if (elapsed > 300000) stop(true);
      }, 200);
      recordingState._tick = tick;
    } catch (err) {
      toast('Microphone access denied');
    }
  };

  const stop = async (cancelled = false) => {
    if (!recordingState) return;
    const rs = recordingState;
    rs.cancelled = cancelled;
    clearInterval(rs._tick);
    btn.classList.remove('recording');
    $('recording-indicator').hidden = true;

    return new Promise((resolve) => {
      rs.mediaRecorder.onstop = async () => {
        rs.stream.getTracks().forEach(t => t.stop());
        if (cancelled || rs.cancelled) { recordingState = null; resolve(); return; }
        const duration = Date.now() - rs.startTime;
        if (duration < 500) { recordingState = null; resolve(); return; }
        const blob = new Blob(rs.chunks, { type: rs.mime });
        const file = new File([blob], `voice-${Date.now()}.${rs.mime.includes('mp4') ? 'm4a' : 'webm'}`, { type: rs.mime });
        recordingState = null;
        try { await uploadFile(file, duration); } catch (err) { toast('Voice upload failed'); }
        resolve();
      };
      rs.mediaRecorder.stop();
    });
  };

  if (isTouch) {
    btn.addEventListener('touchstart', start, { passive: false });
    btn.addEventListener('touchend', (e) => { e.preventDefault(); stop(false); }, { passive: false });
    btn.addEventListener('touchcancel', () => stop(true));
  } else {
    btn.addEventListener('click', async () => {
      if (recordingState) await stop(false);
      else await start(new Event('click'));
    });
  }
}

async function compressImage(file) {
  if (!file.type.startsWith('image/')) return file;
  if (file.size < 500 * 1024) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const maxDim = 1920;
    const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
    const w = Math.round(bitmap.width * scale);
    const h = Math.round(bitmap.height * scale);
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, w, h);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
    return new File([blob], file.name.replace(/\.[^.]+$/, '.jpg'), { type: 'image/jpeg' });
  } catch { return file; }
}

async function uploadFile(file, durationMs = null) {
  if (file.size > 50 * 1024 * 1024) { toast('File too large (max 50 MB)'); return; }
  const processed = await compressImage(file);
  const form = new FormData();
  form.append('file', processed);
  if (durationMs) form.append('duration_ms', String(durationMs));
  try {
    const res = await fetch('/api/upload', { method: 'POST', body: form, credentials: 'same-origin' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'upload failed');
    if (durationMs) data.durationMs = durationMs;
    pendingAttachments.push(data);
    renderComposerState();
  } catch (err) { toast('Upload failed: ' + err.message); }
}

// ---------- socket ----------
function connectSocket() {
  socket = io({ withCredentials: true });
  socket.on('connect_error', (err) => {
    if (err.message === 'unauthenticated' || err.message === 'invalid token') location.href = '/';
  });

  socket.on('presence:init', ({ online, lastSeen }) => {
    onlineUsers = new Set(online);
    if (lastSeen) for (const [uidStr, ts] of Object.entries(lastSeen)) {
      const uid = Number(uidStr);
      if (!onlineUsers.has(uid)) lastSeenMap.set(uid, ts);
    }
    renderSidebar();
    renderStoriesStrip();
    if (activeConv) updateChatPresence();
  });

  socket.on('presence', ({ userId, online, lastSeenAt }) => {
    if (online) { onlineUsers.add(userId); lastSeenMap.delete(userId); }
    else { onlineUsers.delete(userId); if (lastSeenAt) lastSeenMap.set(userId, lastSeenAt); }
    renderSidebar();
    renderStoriesStrip();
    if (activeConv) updateChatPresence();
  });

  socket.on('conversation:new', (conv) => {
    if (conversations.find(c => c.id === conv.id)) return;
    conversations.unshift(conv);
    renderSidebar();
  });

  socket.on('conversation:update', (conv) => {
    const idx = conversations.findIndex(c => c.id === conv.id);
    if (idx === -1) conversations.unshift(conv);
    else conversations[idx] = conv;
    if (activeConvId === conv.id) {
      activeConv = conv;
      // Defensive: if this is the open chat, force unread = 0
      const c = conversations.find(x => x.id === conv.id);
      if (c) c.unread = 0;
    }
    renderSidebar();
    if (activeConvId === conv.id) { updateChatHeader(); updateDisappearingBar(); }
  });

  socket.on('conversation:removed', ({ id }) => {
    conversations = conversations.filter(c => c.id !== id);
    if (activeConvId === id) {
      activeConvId = null; activeConv = null;
      showWelcome();
    }
    renderSidebar();
  });

  socket.on('message:new', (msg) => {
    if (msg.tempId) {
      const idx = threadMessages.findIndex(m => m.id === msg.tempId);
      if (idx !== -1) threadMessages[idx] = { ...msg, _state: 'sent' };
      else if (activeConvId === msg.conversationId) threadMessages.push({ ...msg, _state: 'sent' });
      if (activeConvId === msg.conversationId) renderThread();
      bumpConversation(msg.conversationId, msg.body, msg.createdAt, false, msg.senderId);
      renderSidebar();
      updateTabTitle();
      return;
    }

    maybeNotifyBrowser(msg);

    if (msg.senderId !== me.id && !msg.deliveredAt) {
      socket.emit('message:delivered', { messageId: msg.id, conversationId: msg.conversationId });
    }

    if (activeConvId === msg.conversationId) {
      if (!threadMessages.find(m => m.id === msg.id)) {
        threadMessages.push({ ...msg, _state: 'received' });
        renderThread();
      }
      socket.emit('message:read', { conversationId: msg.conversationId });
    }
    const isIncoming = msg.senderId !== me.id;
    const incrementUnread = activeConvId !== msg.conversationId && isIncoming;
    bumpConversation(msg.conversationId, msg.body, msg.createdAt, incrementUnread, msg.senderId);
    renderSidebar();
    updateTabTitle();
  });

  socket.on('message:delivered', ({ messageId, conversationId, deliveredAt }) => {
    const idx = threadMessages.findIndex(m => m.id === messageId);
    if (idx !== -1) {
      threadMessages[idx].deliveredAt = deliveredAt;
      if (threadMessages[idx]._state === 'sent') threadMessages[idx]._state = 'delivered';
      renderThread();
    }
  });

  socket.on('message:edit', ({ id, conversationId, body, editedAt }) => {
    const idx = threadMessages.findIndex(m => m.id === id);
    if (idx !== -1) { threadMessages[idx].body = body; threadMessages[idx].editedAt = editedAt; renderThread(); }
    bumpConversation(conversationId, body, Date.now(), false, null);
    renderSidebar();
  });

  socket.on('message:delete', (payload) => {
    if (payload.ids) {
      threadMessages = threadMessages.filter(m => !payload.ids.includes(m.id));
      renderThread();
    } else {
      const idx = threadMessages.findIndex(m => m.id === payload.id);
      if (idx !== -1) {
        threadMessages[idx].deleted = true;
        threadMessages[idx].body = '';
        threadMessages[idx].attachments = [];
        threadMessages[idx].reactions = [];
        renderThread();
      }
    }
  });

  socket.on('message:reaction', ({ messageId, conversationId, reactions }) => {
    const idx = threadMessages.findIndex(m => m.id === messageId);
    if (idx !== -1) { threadMessages[idx].reactions = reactions; renderThread(); }
  });

  socket.on('message:pin', ({ messageId, conversationId, pinned }) => {
    const idx = threadMessages.findIndex(m => m.id === messageId);
    if (idx !== -1) threadMessages[idx].pinned = pinned;
    if (activeConvId === conversationId) refreshPinnedBar();
    renderThread();
  });

  socket.on('message:read', ({ conversationId, userId, messageIds }) => {
    if (activeConvId === conversationId) {
      if (messageIds) {
        threadMessages.forEach(m => {
          if (messageIds.includes(m.id) && !m.readBy.includes(userId)) m.readBy.push(userId);
        });
      } else {
        threadMessages.forEach(m => {
          if (m.senderId === me.id && !m.readBy.includes(userId)) m.readBy.push(userId);
        });
      }
      renderThread();
    }
  });

  socket.on('typing', ({ conversationId, userId, isTyping }) => {
    if (!typingUsers.has(conversationId)) typingUsers.set(conversationId, new Set());
    const set = typingUsers.get(conversationId);
    if (isTyping) set.add(userId); else set.delete(userId);
    if (activeConvId === conversationId) renderTyping();
    renderSidebar();
  });

  socket.on('story:new', () => loadStories());
  socket.on('story:delete', () => loadStories());
  socket.on('story:view', ({ storyId }) => {
    if (storyViewerState) {
      const s = storyViewerState.group.stories.find(x => x.id === storyId);
      if (s) s.viewCount++;
    }
  });
  socket.on('story:reaction', ({ storyId, emoji }) => {
    if (storyViewerState) {
      const s = storyViewerState.group.stories.find(x => x.id === storyId);
      if (s) {
        const r = s.reactions.find(x => x.emoji === emoji);
        if (r) r.count++; else s.reactions.push({ emoji, count: 1 });
      }
    }
  });
}

// ---------- welcome screen visibility ----------
function showWelcome() {
  $('welcome-screen').hidden = false;
  $('chat').hidden = true;
  $('app').classList.remove('thread-open');
}

function hideWelcome() {
  $('welcome-screen').hidden = true;
  $('chat').hidden = false;
  $('app').classList.add('thread-open');
}

// ---------- conversations ----------
async function loadConversations() { conversations = await api('/api/conversations'); }

function bumpConversation(conversationId, body, at, incrementUnread, senderId) {
  const c = conversations.find(x => x.id === conversationId);
  if (!c) { loadConversations().then(() => { renderSidebar(); updateTabTitle(); }); return; }
  c.lastBody = body || '';
  c.lastAt = at;
  c.lastSenderId = senderId;
  if (incrementUnread) c.unread += 1;
  conversations.sort((a, b) => {
    if (a.pinned !== b.pinned) return b.pinned - a.pinned;
    return b.lastAt - a.lastAt;
  });
}

function renderSidebar() {
  const q = ($('search').value || '').toLowerCase().trim();
  const list = $('convos');
  list.innerHTML = '';
  const filtered = conversations.filter(c => {
    if (filterTab === 'archived') return c.archived;
    if (c.archived) return false;
    if (filterTab === 'unread' && !c.unread) return false;
    if (filterTab === 'groups' && c.type !== 'group') return false;
    if (q) {
      const t = (c.title || '').toLowerCase();
      if (!t.includes(q) && !(c.lastBody || '').toLowerCase().includes(q)) return false;
    }
    return true;
  });
  if (!filtered.length) {
    const d = document.createElement('div');
    d.style.cssText = 'padding:24px 16px;color:var(--text-faint);font-family:var(--font-mono);font-size:12px;text-align:center;';
    d.textContent = q ? 'no matches' : (filterTab === 'archived' ? 'no archived chats' : 'no conversations — start one');
    list.appendChild(d);
    updateTabTitle();
    return;
  }
  for (const c of filtered) list.appendChild(renderConvoRow(c));
  updateTabTitle();
}

function renderConvoRow(c) {
  const el = document.createElement('div');
  el.className = 'convo' + (activeConvId === c.id ? ' active' : '');
  const av = document.createElement('div');
  av.className = 'convo-avatar' + (c.type === 'group' ? ' group' : '');
  if (c.type === 'dm' && c.members?.length === 2) {
    const otherId = c.members.find(m => m.id !== me.id)?.id;
    if (otherId && onlineUsers.has(otherId)) av.classList.add('online');
  }
  renderAvatarElement(av, { hue: c.avatarHue, avatarKey: c.avatarKey, displayName: c.title });
  el.appendChild(av);

  const body = document.createElement('div');
  body.className = 'convo-body';
  const nameRow = document.createElement('div');
  nameRow.className = 'convo-name-row';
  const nm = document.createElement('span');
  nm.className = 'convo-name';
  nm.textContent = c.title;
  nameRow.appendChild(nm);
  if (c.type === 'group') {
    const b = document.createElement('span');
    b.className = 'convo-badge';
    b.textContent = 'group';
    nameRow.appendChild(b);
  }
  const icons = document.createElement('span');
  icons.className = 'convo-icons';
  if (c.pinned) icons.innerHTML += '📌';
  if (c.muted) icons.innerHTML += '🔇';
  if (c.disappearingTtl > 0) icons.innerHTML += '⏱';
  if (icons.innerHTML) nameRow.appendChild(icons);
  body.appendChild(nameRow);
  const pv = document.createElement('div');
  pv.className = 'convo-preview';
  const typingSet = typingUsers.get(c.id);
  if (typingSet && typingSet.size > 0) {
    pv.classList.add('typing');
    pv.textContent = c.type === 'group' ? `${typingSet.size} typing…` : 'typing…';
  } else {
    pv.textContent = c.lastBody || '—';
  }
  body.appendChild(pv);
  el.appendChild(body);

  const meta = document.createElement('div');
  meta.className = 'convo-meta';
  const tm = document.createElement('div');
  tm.className = 'convo-time';
  tm.textContent = fmtConvoTime(c.lastAt);
  meta.appendChild(tm);
  if (c.unread > 0) {
    const badge = document.createElement('div');
    badge.className = 'convo-unread' + (c.muted ? ' muted' : '');
    badge.textContent = c.unread > 99 ? '99+' : c.unread;
    meta.appendChild(badge);
  }
  el.appendChild(meta);
  el.addEventListener('click', () => openConversation(c.id));
  el.addEventListener('contextmenu', (e) => { e.preventDefault(); showConversationMenu(e.pageX, e.pageY, c); });
  return el;
}

async function openConversation(id) {
  if (activeConvId === id) { hideWelcome(); return; }
  if (activeConvId) socket.emit('typing', { conversationId: activeConvId, isTyping: false });

  activeConvId = id;
  activeConv = conversations.find(c => c.id === id);
  // DEFENSIVE: force unread 0 immediately on click so badge doesn't linger
  if (activeConv) { activeConv.unread = 0; renderSidebar(); }

  replyingTo = null;
  editingMessageId = null;
  pendingAttachments = [];
  exitSelectionMode();
  renderComposerState();

  hideWelcome();
  updateChatHeader();
  updateDisappearingBar();
  renderThread();

  $('composer-input').value = loadDraft(id);
  $('composer-input').style.height = 'auto';
  $('composer-input').style.height = Math.min($('composer-input').scrollHeight, 140) + 'px';

  try {
    const data = await api(`/api/conversations/${id}/messages`);
    threadMessages = data.messages.map(m => ({ ...m, _state: 'loaded' }));
    unreadDividerTs = data.previousReadAt || 0;
    renderThread();
    const c = conversations.find(x => x.id === id);
    if (c) { c.unread = 0; renderSidebar(); }
    refreshPinnedBar();
  } catch (err) { console.error(err); }

  setTimeout(() => $('composer-input').focus(), 50);
}

function updateChatHeader() {
  if (!activeConv) return;
  const ca = $('chat-avatar');
  ca.className = 'chat-avatar' + (activeConv.type === 'group' ? ' group' : '');
  renderAvatarElement(ca, { hue: activeConv.avatarHue, avatarKey: activeConv.avatarKey, displayName: activeConv.title });
  $('chat-name').textContent = activeConv.title;

  const emojiEl = $('chat-status-emoji');
  if (activeConv.type === 'dm') {
    const other = activeConv.members?.find(m => m.id !== me.id);
    const statuses = other?.statuses || [];
    const firstStatus = statuses[0] || (other?.statusEmoji ? { emoji: other.statusEmoji, text: other.status || '' } : null);
    emojiEl.textContent = firstStatus?.emoji || '';
    emojiEl.title = firstStatus?.text || '';
  } else {
    emojiEl.textContent = '';
    emojiEl.title = '';
  }
  updateChatPresence();
}

function updateChatPresence() {
  const el = $('chat-presence');
  if (!activeConv) return;
  if (activeConv.type === 'group') {
    const online = activeConv.members?.filter(m => onlineUsers.has(m.id)).length || 0;
    el.textContent = `${activeConv.membersCount} members · ${online} online`;
    el.classList.remove('online');
  } else {
    const otherId = activeConv.members?.find(m => m.id !== me.id)?.id;
    if (otherId && onlineUsers.has(otherId)) { el.textContent = 'online'; el.classList.add('online'); }
    else if (otherId && lastSeenMap.has(otherId)) { el.textContent = `last seen ${fmtRelative(lastSeenMap.get(otherId))}`; el.classList.remove('online'); }
    else { el.textContent = 'offline'; el.classList.remove('online'); }
  }
}

function updateDisappearingBar() {
  const bar = $('disappearing-bar');
  if (!activeConv || !activeConv.disappearingTtl) { bar.hidden = true; return; }
  const ttl = activeConv.disappearingTtl;
  const label = ttl < 3600 ? `${Math.round(ttl / 60)} min`
    : ttl < 86400 ? `${Math.round(ttl / 3600)} h`
    : `${Math.round(ttl / 86400)} d`;
  bar.hidden = false;
  bar.textContent = `⏱ Messages disappear after ${label}`;
}

// ---------- thread ----------
function renderThread() {
  const t = $('thread');
  t.innerHTML = '';
  let dividerShown = false;
  for (const m of threadMessages) {
    if (!dividerShown && unreadDividerTs && m.createdAt > unreadDividerTs && m.senderId !== me.id) {
      const d = document.createElement('div');
      d.className = 'unread-divider';
      d.textContent = 'New messages';
      t.appendChild(d);
      dividerShown = true;
    }
    t.appendChild(renderMessage(m));
  }
  t.scrollTop = t.scrollHeight;
}

function renderMessage(m) {
  const mine = m.senderId === me.id;
  const el = document.createElement('div');
  el.className = 'msg ' + (mine ? 'mine' : 'theirs');
  if (selectionMode && selectedMessageIds.has(m.id)) el.classList.add('selected');
  el.dataset.id = m.id;

  if (!mine) {
    const av = document.createElement('div');
    av.className = 'msg-avatar';
    renderAvatarElement(av, { hue: m.senderAvatarHue, avatarKey: m.senderAvatarKey, displayName: m.senderName });
    el.appendChild(av);
  }

  const body = document.createElement('div');
  body.className = 'msg-body';

  if (!mine && activeConv?.type === 'group') {
    const sn = document.createElement('div');
    sn.className = 'msg-sender';
    sn.textContent = m.senderName;
    body.appendChild(sn);
  }

  if (m.replyTo) {
    const rp = document.createElement('div');
    rp.className = 'msg-reply-preview' + (m.replyTo.deleted ? ' deleted' : '');
    const rn = document.createElement('span');
    rn.className = 'reply-name'; rn.textContent = m.replyTo.senderName;
    const rb = document.createElement('span');
    rb.className = 'reply-body'; rb.textContent = m.replyTo.deleted ? 'message deleted' : (m.replyTo.body || '').slice(0, 120);
    rp.appendChild(rn); rp.appendChild(rb);
    rp.addEventListener('click', () => {
      const orig = document.querySelector(`.msg[data-id="${m.replyTo.id}"]`);
      if (orig) orig.scrollIntoView({ behavior: 'smooth', block: 'center' });
      else toast('Original not loaded');
    });
    body.appendChild(rp);
  }

  const bubble = document.createElement('div');
  bubble.className = 'bubble' + (m.deleted ? ' deleted' : '');

  if (m.deleted) {
    const bt = document.createElement('div');
    bt.className = 'bubble-body';
    bt.textContent = 'This message was deleted';
    bubble.appendChild(bt);
  } else {
    if (m.replyToStoryId) {
      const l = document.createElement('div');
      l.className = 'story-reply-label'; l.textContent = 'replied to story';
      bubble.appendChild(l);
    }
    if (m.forwardedFromId) {
      const fl = document.createElement('div');
      fl.className = 'forwarded-label'; fl.textContent = 'forwarded';
      bubble.appendChild(fl);
    }
    if (m.attachments?.length) {
      const attWrap = document.createElement('div');
      attWrap.className = 'bubble-attachments';
      for (const att of m.attachments) attWrap.appendChild(renderAttachment(att));
      bubble.appendChild(attWrap);
    }
    if (m.body) {
      const bt = document.createElement('div');
      bt.className = 'bubble-body'; bt.textContent = m.body;
      bubble.appendChild(bt);
    }
  }

  const meta = document.createElement('div');
  meta.className = 'bubble-meta';
  if (m.editedAt && !m.deleted) {
    const ed = document.createElement('span');
    ed.className = 'edited-label'; ed.textContent = 'edited';
    meta.appendChild(ed);
  }
  const time = document.createElement('span');
  time.textContent = fmtTime(m.createdAt);
  meta.appendChild(time);
  if (mine && !m.deleted) {
    const tick = document.createElement('span');
    if (m._state === 'sending') { tick.className = 'tick sending'; tick.textContent = '🕓'; meta.appendChild(tick); }
    else if (m._state === 'failed') {
      tick.className = 'tick failed'; tick.textContent = '!'; tick.title = 'Tap to retry';
      tick.addEventListener('click', () => retryMessage(m));
      meta.appendChild(tick);
    } else {
      const isRead = m.readBy?.some(uid => uid !== me.id);
      const isDelivered = !!m.deliveredAt;
      tick.className = 'tick' + (isRead ? ' read' : (isDelivered ? ' delivered' : ''));
      tick.textContent = isRead || isDelivered ? '✓✓' : '✓';
      meta.appendChild(tick);
    }
  }
  bubble.appendChild(meta);
  body.appendChild(bubble);

  if (m.reactions?.length) {
    const rw = document.createElement('div');
    rw.className = 'reactions';
    for (const r of m.reactions) {
      const b = document.createElement('button');
      b.className = 'reaction' + (r.mine ? ' mine' : '');
      b.textContent = `${r.emoji} ${r.count}`;
      b.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (r.mine) await api(`/api/messages/${m.id}/reactions/${encodeURIComponent(r.emoji)}`, { method: 'DELETE' });
        else await api(`/api/messages/${m.id}/reactions`, { method: 'POST', body: JSON.stringify({ emoji: r.emoji }) });
      });
      rw.appendChild(b);
    }
    body.appendChild(rw);
  }

  if (!m.deleted && !m._state?.startsWith('tmp') && !selectionMode) {
    const tb = document.createElement('div');
    tb.className = 'msg-toolbar';
    const emojiBtn = document.createElement('button');
    emojiBtn.textContent = '😀'; emojiBtn.title = 'React';
    emojiBtn.addEventListener('click', (e) => { e.stopPropagation(); openEmojiModal('react', m); });
    tb.appendChild(emojiBtn);
    const replyBtn = document.createElement('button');
    replyBtn.textContent = '↩'; replyBtn.title = 'Reply';
    replyBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      replyingTo = { id: m.id, senderName: m.senderName, body: m.deleted ? 'deleted' : m.body };
      editingMessageId = null;
      renderComposerState();
      $('composer-input').focus();
    });
    tb.appendChild(replyBtn);
    const moreBtn = document.createElement('button');
    moreBtn.textContent = '⋯'; moreBtn.title = 'More';
    moreBtn.addEventListener('click', (e) => { e.stopPropagation(); showMessageMenu(e.pageX, e.pageY, m); });
    tb.appendChild(moreBtn);
    el.appendChild(tb);
  }

  if (!m.deleted && !selectionMode) {
    let lastTap = 0;
    let longPressTimer = null;
    el.addEventListener('click', (e) => {
      if (selectionMode) return;
      const now = Date.now();
      if (now - lastTap < 300) {
        const hasHeart = m.reactions?.some(r => r.emoji === '❤️' && r.mine);
        (async () => {
          try {
            if (hasHeart) await api(`/api/messages/${m.id}/reactions/${encodeURIComponent('❤️')}`, { method: 'DELETE' });
            else await api(`/api/messages/${m.id}/reactions`, { method: 'POST', body: JSON.stringify({ emoji: '❤️' }) });
          } catch {}
        })();
        lastTap = 0;
      } else { lastTap = now; }
    });
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'touch' && e.button !== 0) return;
      longPressTimer = setTimeout(() => { enterSelectionMode(m.id); }, 600);
    });
    el.addEventListener('pointerup', () => clearTimeout(longPressTimer));
    el.addEventListener('pointerleave', () => clearTimeout(longPressTimer));
    el.addEventListener('pointercancel', () => clearTimeout(longPressTimer));
  } else if (selectionMode) {
    el.addEventListener('click', () => toggleSelection(m.id));
  }

  el.appendChild(body);
  return el;
}

function toggleSelection(id) {
  if (selectedMessageIds.has(id)) selectedMessageIds.delete(id);
  else selectedMessageIds.add(id);
  if (selectedMessageIds.size === 0) {
    exitSelectionMode();
  } else {
    renderThread();
    updateSelectToolbar();
  }
}

function retryMessage(m) {
  if (!m._payload) return;
  const idx = threadMessages.findIndex(x => x.id === m.id);
  if (idx !== -1) { threadMessages[idx]._state = 'sending'; renderThread(); }
  socket.timeout(10000).emit('message:send', m._payload, (err, response) => {
    if (err || !response?.ok) {
      const i = threadMessages.findIndex(x => x.id === m.id);
      if (i !== -1) { threadMessages[i]._state = 'failed'; renderThread(); }
    }
  });
}

function enterSelectionMode(firstId) {
  selectionMode = true;
  selectedMessageIds = new Set([firstId]);
  $('select-toolbar').hidden = false;
  renderThread();
  updateSelectToolbar();
}

function exitSelectionMode() {
  if (!selectionMode) return;
  selectionMode = false;
  selectedMessageIds.clear();
  $('select-toolbar').hidden = true;
  renderThread();
}

function updateSelectToolbar() {
  if (selectedMessageIds.size === 0) {
    exitSelectionMode();
    return;
  }
  $('select-count').textContent = `${selectedMessageIds.size} selected`;
}

function renderAttachment(att) {
  if (att.kind === 'image') {
    const img = document.createElement('img');
    img.className = 'att-image'; img.src = att.url; img.alt = att.filename;
    img.addEventListener('click', () => { $('lightbox-img').src = att.url; $('lightbox').hidden = false; });
    return img;
  }
  if (att.kind === 'video') {
    const v = document.createElement('video');
    v.className = 'att-video'; v.src = att.url; v.controls = true;
    return v;
  }
  if (att.kind === 'audio') return renderVoiceMessage(att);
  const a = document.createElement('a');
  a.className = 'att-file'; a.href = att.url; a.target = '_blank'; a.download = att.filename;
  const icon = document.createElement('div');
  icon.className = 'att-file-icon';
  icon.textContent = (att.filename.split('.').pop() || 'FILE').slice(0, 4).toUpperCase();
  const info = document.createElement('div');
  info.className = 'att-file-info';
  info.innerHTML = `<div class="att-file-name">${escapeHtml(att.filename)}</div><div class="att-file-size">${fmtSize(att.size)}</div>`;
  a.appendChild(icon); a.appendChild(info);
  return a;
}

function renderVoiceMessage(att) {
  const wrap = document.createElement('div');
  wrap.className = 'voice-message';
  const playBtn = document.createElement('button');
  playBtn.className = 'voice-play'; playBtn.innerHTML = '▶'; playBtn.type = 'button';
  wrap.appendChild(playBtn);
  const waveform = document.createElement('div');
  waveform.className = 'voice-waveform';
  wrap.appendChild(waveform);
  const metaWrap = document.createElement('div');
  metaWrap.className = 'voice-meta';
  const dur = document.createElement('span');
  dur.className = 'voice-duration';
  dur.textContent = att.durationMs ? fmtDuration(att.durationMs) : '0:00';
  metaWrap.appendChild(dur);
  const speed = document.createElement('button');
  speed.className = 'voice-speed'; speed.type = 'button'; speed.textContent = '1×';
  metaWrap.appendChild(speed);
  wrap.appendChild(metaWrap);

  const audio = new Audio(att.url);
  audio.preload = 'metadata';
  const BAR_COUNT = 40;

  function drawBars(peaks, playedFraction = 0) {
    waveform.innerHTML = '';
    for (let i = 0; i < BAR_COUNT; i++) {
      const bar = document.createElement('div');
      bar.className = 'voice-bar' + (i / BAR_COUNT < playedFraction ? ' played' : '');
      const p = peaks ? peaks[i] : Math.abs(Math.sin(i * 0.7)) * 0.8 + 0.1;
      bar.style.height = `${Math.max(3, p * 30)}px`;
      waveform.appendChild(bar);
    }
  }
  drawBars(null, 0);

  (async () => {
    if (waveformCache.has(att.url)) { drawBars(waveformCache.get(att.url), 0); return; }
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const res = await fetch(att.url, { credentials: 'same-origin' });
      const buf = await res.arrayBuffer();
      const audioBuf = await ctx.decodeAudioData(buf);
      const data = audioBuf.getChannelData(0);
      const block = Math.floor(data.length / BAR_COUNT);
      const peaks = [];
      for (let i = 0; i < BAR_COUNT; i++) {
        let max = 0;
        for (let j = 0; j < block; j++) { const v = Math.abs(data[i * block + j]); if (v > max) max = v; }
        peaks.push(max);
      }
      ctx.close();
      waveformCache.set(att.url, peaks);
      drawBars(peaks, 0);
      if (att.durationMs) dur.textContent = fmtDuration(att.durationMs);
      else dur.textContent = fmtDuration(audioBuf.duration * 1000);
    } catch {}
  })();

  audio.addEventListener('loadedmetadata', () => {
    if (audio.duration && isFinite(audio.duration)) dur.textContent = fmtDuration(audio.duration * 1000);
  });
  audio.addEventListener('timeupdate', () => {
    if (!audio.duration) return;
    drawBars(waveformCache.get(att.url), audio.currentTime / audio.duration);
  });
  audio.addEventListener('ended', () => { playBtn.innerHTML = '▶'; drawBars(waveformCache.get(att.url), 0); });
  playBtn.addEventListener('click', () => {
    if (audio.paused) { audio.play().catch(() => {}); playBtn.innerHTML = '⏸'; }
    else { audio.pause(); playBtn.innerHTML = '▶'; }
  });
  speed.addEventListener('click', () => {
    const rates = [1, 1.5, 2];
    const next = rates[(rates.indexOf(audio.playbackRate) + 1) % rates.length];
    audio.playbackRate = next;
    speed.textContent = next === 1 ? '1×' : `${next}×`;
  });
  waveform.addEventListener('click', (e) => {
    if (!audio.duration) return;
    const rect = waveform.getBoundingClientRect();
    audio.currentTime = ((e.clientX - rect.left) / rect.width) * audio.duration;
  });
  return wrap;
}

function renderTyping() {
  const el = $('typing');
  if (!activeConvId) { el.hidden = true; return; }
  const set = typingUsers.get(activeConvId);
  if (!set || !set.size) { el.hidden = true; return; }
  el.hidden = false;
  if (activeConv?.type === 'group') {
    const names = [...set].map(uid => activeConv.members?.find(m => m.id === uid)?.displayName || 'Someone');
    el.textContent = names.length === 1 ? `${names[0]} is typing…` : `${names.length} people are typing…`;
  } else {
    el.textContent = 'typing…';
  }
}

// ---------- composer ----------
function renderComposerState() {
  const preview = $('composer-preview');
  const attWrap = $('composer-attachments');

  if (editingMessageId) {
    const msg = threadMessages.find(m => m.id === editingMessageId);
    preview.hidden = false;
    preview.innerHTML = `<span class="composer-preview-label">Editing</span><span class="composer-preview-body">${escapeHtml(msg?.body || '')}</span><button class="link-btn" id="cancel-edit">cancel</button>`;
    $('cancel-edit').addEventListener('click', () => {
      editingMessageId = null;
      $('composer-input').value = '';
      renderComposerState();
    });
    $('composer-input').value = msg?.body || '';
  } else if (replyingTo) {
    preview.hidden = false;
    preview.innerHTML = `<span class="composer-preview-label">Replying to ${escapeHtml(replyingTo.senderName)}</span><span class="composer-preview-body">${escapeHtml((replyingTo.body || '').slice(0, 80))}</span><button class="link-btn" id="cancel-reply">cancel</button>`;
    $('cancel-reply').addEventListener('click', () => {
      replyingTo = null;
      renderComposerState();
    });
  } else {
    preview.hidden = true;
  }

  if (pendingAttachments.length) {
    attWrap.hidden = false;
    attWrap.innerHTML = '';
    pendingAttachments.forEach((a, i) => {
      const el = document.createElement('div');
      el.className = 'pending-att';
      el.innerHTML = `<span>${escapeHtml(a.filename.slice(0, 24))}</span><button data-idx="${i}">×</button>`;
      el.querySelector('button').addEventListener('click', () => {
        pendingAttachments.splice(i, 1);
        renderComposerState();
      });
      attWrap.appendChild(el);
    });
  } else {
    attWrap.hidden = true;
  }
}

// ---------- context menus ----------
function showMessageMenu(x, y, m) {
  const menu = $('context-menu');
  menu.innerHTML = '';
  menu.style.left = Math.min(x, window.innerWidth - 200) + 'px';
  menu.style.top = Math.min(y, window.innerHeight - 400) + 'px';

  const items = [];
  if (m.senderId === me.id && !m.deleted) items.push(['Edit', () => startEdit(m)]);
  items.push(['Reply', () => {
    replyingTo = { id: m.id, senderName: m.senderName, body: m.deleted ? 'deleted' : m.body };
    editingMessageId = null;
    renderComposerState();
    $('composer-input').focus();
  }]);
  items.push(['Forward', () => openForwardModal(m.id)]);
  items.push(['Copy text', () => { navigator.clipboard.writeText(m.body || ''); toast('Copied'); }]);
  items.push(['Copy link', () => {
    const url = `${location.origin}/app.html#c=${m.conversationId}&m=${m.id}`;
    navigator.clipboard.writeText(url);
    toast('Link copied');
  }]);
  items.push(['Select', () => enterSelectionMode(m.id)]);
  items.push(['Save', async () => { await api(`/api/messages/${m.id}/save`, { method: 'POST' }); toast('Saved'); }]);
  if (m.pinned) {
    items.push(['Unpin', async () => {
      await api(`/api/messages/${m.id}/pin`, { method: 'DELETE' });
      m.pinned = false;
      toast('Unpinned');
      refreshPinnedBar();
      renderThread();
    }]);
  } else {
    items.push(['Pin', async () => {
      await api(`/api/messages/${m.id}/pin`, { method: 'POST' });
      m.pinned = true;
      toast('Pinned');
      refreshPinnedBar();
      renderThread();
    }]);
  }
  if (m.senderId === me.id && !m.deleted) items.push(['Delete', () => startDelete(m), 'danger']);

  for (const [label, fn, cls] of items) {
    const b = document.createElement('button');
    b.textContent = label;
    if (cls) b.classList.add(cls);
    b.addEventListener('click', () => { menu.hidden = true; fn(); });
    menu.appendChild(b);
  }
  menu.hidden = false;
}

function showConversationMenu(x, y, c) {
  const menu = $('context-menu');
  menu.innerHTML = '';
  menu.style.left = Math.min(x, window.innerWidth - 200) + 'px';
  menu.style.top = Math.min(y, window.innerHeight - 300) + 'px';
  const items = [
    [c.pinned ? 'Unpin' : 'Pin', async () => { await api(`/api/conversations/${c.id}`, { method: 'PATCH', body: JSON.stringify({ pinned: !c.pinned }) }); }],
    [c.muted ? 'Unmute' : 'Mute', async () => { await api(`/api/conversations/${c.id}`, { method: 'PATCH', body: JSON.stringify({ muted: !c.muted }) }); }],
    [c.archived ? 'Unarchive' : 'Archive', async () => { await api(`/api/conversations/${c.id}`, { method: 'PATCH', body: JSON.stringify({ archived: !c.archived }) }); }],
    ['Mark as unread', async () => {
      await api(`/api/conversations/${c.id}/mark-unread`, { method: 'POST' });
      await loadConversations();
      renderSidebar();
    }],
  ];
  if (c.type === 'group') {
    items.push(['Leave group', async () => {
      if (!confirm(`Leave "${c.title}"?`)) return;
      await api(`/api/conversations/${c.id}`, { method: 'DELETE' });
    }, 'danger']);
  } else {
    items.push(['Delete conversation', async () => {
      if (!confirm('Delete this conversation for both of you?')) return;
      await api(`/api/conversations/${c.id}`, { method: 'DELETE' });
    }, 'danger']);
  }
  for (const [label, fn, cls] of items) {
    const b = document.createElement('button');
    b.textContent = label;
    if (cls) b.classList.add(cls);
    b.addEventListener('click', () => { menu.hidden = true; fn(); });
    menu.appendChild(b);
  }
  menu.hidden = false;
}

function startEdit(m) {
  editingMessageId = m.id;
  replyingTo = null;
  renderComposerState();
  $('composer-input').focus();
}

async function startDelete(m) {
  if (!confirm('Delete this message for everyone?')) return;
  await api(`/api/messages/${m.id}`, { method: 'DELETE' });
}

async function refreshPinnedBar() {
  if (!activeConvId) return;
  try {
    const pins = await api(`/api/conversations/${activeConvId}/pins`);
    const bar = $('pinned-bar');
    if (!pins.length) { bar.hidden = true; return; }
    const last = pins[0];
    bar.hidden = false;
    $('pinned-text').textContent = (last.body || last.senderName || 'attachment').slice(0, 100);
    bar.onclick = (e) => {
      if (e.target.id === 'pinned-unpin') return;
      const el = document.querySelector(`.msg[data-id="${last.id}"]`);
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    };
    bar.dataset.pinId = String(last.id);
  } catch { $('pinned-bar').hidden = true; }
}

// ---------- stories ----------
async function loadStories() {
  try { storyGroups = await api('/api/stories'); renderStoriesStrip(); }
  catch (err) { console.error('stories', err); }
}

function renderStoriesStrip() {
  const strip = $('stories-strip');
  strip.innerHTML = '';
  const myGroup = storyGroups.find(g => g.author.id === me.id);
  const mine = document.createElement('div');
  mine.className = 'story-circle';
  const wrap = document.createElement('div');
  wrap.className = 'story-circle-avatar-wrap mine';
  const av = document.createElement('div');
  av.className = 'story-circle-avatar';
  renderAvatarElement(av, { hue: me.avatarHue, avatarKey: me.avatarKey, displayName: me.displayName });
  wrap.appendChild(av);
  if (!myGroup) {
    const add = document.createElement('div');
    add.className = 'story-circle-add'; add.textContent = '+';
    wrap.appendChild(add);
  }
  mine.appendChild(wrap);
  const nm = document.createElement('div');
  nm.className = 'story-circle-name mine'; nm.textContent = 'You';
  mine.appendChild(nm);
  mine.addEventListener('click', () => { if (myGroup) openStoryViewer(me.id); else openStoryCreator(); });
  mine.addEventListener('contextmenu', (e) => { e.preventDefault(); if (myGroup) openStoryCreator(); });
  strip.appendChild(mine);
  for (const g of storyGroups) {
    if (g.author.id === me.id) continue;
    const circle = document.createElement('div');
    circle.className = 'story-circle';
    const w = document.createElement('div');
    const allViewed = g.stories.every(s => s.viewed);
    w.className = 'story-circle-avatar-wrap ' + (allViewed ? 'viewed' : 'unviewed');
    const a = document.createElement('div');
    a.className = 'story-circle-avatar';
    renderAvatarElement(a, { hue: g.author.avatarHue, avatarKey: g.author.avatarKey, displayName: g.author.displayName });
    w.appendChild(a);
    circle.appendChild(w);
    const n = document.createElement('div');
    n.className = 'story-circle-name'; n.textContent = g.author.displayName;
    circle.appendChild(n);
    circle.addEventListener('click', () => openStoryViewer(g.author.id));
    strip.appendChild(circle);
  }
}

function openStoryCreator() {
  $('story-creator-modal').hidden = false;
  $('story-caption-input').value = '';
  $('story-text-input').value = '';
  $('story-media-preview').innerHTML = '';
  $('story-file-input').value = '';
  document.querySelectorAll('.story-tab').forEach(t => t.classList.remove('active'));
  document.querySelector('.story-tab[data-tab="media"]').classList.add('active');
  $('story-creator-media').hidden = false;
  $('story-creator-text').hidden = true;
  const huePicker = $('story-hue-picker');
  huePicker.innerHTML = '';
  const hues = [0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330];
  huePicker.dataset.hue = '200';
  hues.forEach(h => {
    const d = document.createElement('div');
    d.className = 'hue-dot' + (h === 200 ? ' active' : '');
    d.style.cssText = `background: hsl(${h}, 55%, 40%);`;
    d.addEventListener('click', () => {
      huePicker.querySelectorAll('.hue-dot').forEach(x => x.classList.remove('active'));
      d.classList.add('active');
      huePicker.dataset.hue = String(h);
    });
    huePicker.appendChild(d);
  });
  $('story-post-btn').disabled = false;
  $('story-post-btn').textContent = 'Post story';
}

function handleStoryFile(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  pendingStoryFile = file;
  const preview = $('story-media-preview');
  preview.innerHTML = '';
  const url = URL.createObjectURL(file);
  if (file.type.startsWith('image/')) { const img = document.createElement('img'); img.src = url; preview.appendChild(img); }
  else if (file.type.startsWith('video/')) { const v = document.createElement('video'); v.src = url; v.controls = true; preview.appendChild(v); }
}

async function postStory() {
  const btn = $('story-post-btn');
  btn.disabled = true; btn.textContent = 'Posting…';
  try {
    const activeTab = document.querySelector('.story-tab.active')?.dataset.tab;
    const caption = $('story-caption-input').value.trim();
    if (activeTab === 'text') {
      const text = $('story-text-input').value.trim();
      if (!text) { toast('Enter text'); btn.disabled = false; btn.textContent = 'Post story'; return; }
      await api('/api/stories', { method: 'POST', body: JSON.stringify({ kind: 'text', text, caption, backgroundHue: Number($('story-hue-picker').dataset.hue) }) });
    } else {
      if (!pendingStoryFile) { toast('Choose a file'); btn.disabled = false; btn.textContent = 'Post story'; return; }
      const form = new FormData();
      form.append('file', pendingStoryFile);
      form.append('caption', caption);
      form.append('kind', pendingStoryFile.type.startsWith('video/') ? 'video' : 'image');
      const res = await fetch('/api/stories', { method: 'POST', body: form, credentials: 'same-origin' });
      if (!res.ok) { const err = await res.json().catch(() => ({})); throw new Error(err.error || 'upload failed'); }
    }
    pendingStoryFile = null;
    $('story-creator-modal').hidden = true;
    await loadStories();
    toast('Story posted');
  } catch (err) {
    toast('Failed: ' + err.message);
    btn.disabled = false; btn.textContent = 'Post story';
  }
}

function openStoryViewer(authorId) {
  const group = storyGroups.find(g => g.author.id === authorId);
  if (!group || !group.stories.length) return;
  storyViewerState = { group, index: 0, timer: null };
  $('story-viewer').hidden = false;
  showCurrentStory();
}

function currentStory() { return storyViewerState ? storyViewerState.group.stories[storyViewerState.index] : null; }

function showCurrentStory() {
  if (!storyViewerState) return;
  const story = currentStory();
  if (!story) { closeStoryViewer(); return; }
  const group = storyViewerState.group;
  const isOwn = group.author.id === me.id;
  const pb = $('story-progress-bars');
  pb.innerHTML = '';
  group.stories.forEach((s, i) => {
    const bar = document.createElement('div');
    bar.className = 'story-progress-bar';
    const fill = document.createElement('div');
    fill.className = 'story-progress-fill';
    if (i < storyViewerState.index) fill.classList.add('done');
    else if (i === storyViewerState.index) fill.classList.add('active');
    bar.appendChild(fill);
    pb.appendChild(bar);
  });
  const av = $('story-viewer-avatar');
  renderAvatarElement(av, { hue: group.author.avatarHue, avatarKey: group.author.avatarKey, displayName: group.author.displayName });
  $('story-viewer-name').textContent = group.author.displayName;
  $('story-viewer-time').textContent = fmtRelative(story.createdAt);
  const content = $('story-viewer-content');
  content.innerHTML = '';
  content.className = 'story-viewer-content';
  if (story.kind === 'text') {
    content.classList.add('story-text');
    content.style.background = `hsl(${story.backgroundHue}, 45%, 20%)`;
    const t = document.createElement('div');
    t.className = 'story-text-content'; t.textContent = story.text || '';
    content.appendChild(t);
  } else if (story.kind === 'image') {
    const img = document.createElement('img');
    img.src = story.url; content.appendChild(img);
  } else if (story.kind === 'video') {
    const v = document.createElement('video');
    v.src = story.url; v.autoplay = true; v.controls = true; v.playsInline = true;
    content.appendChild(v);
    v.addEventListener('ended', () => nextStory());
  }
  if (story.caption) {
    const cap = document.createElement('div');
    cap.className = 'story-caption-overlay'; cap.textContent = story.caption;
    content.appendChild(cap);
  }
  if (isOwn) {
    const del = document.createElement('button');
    del.className = 'story-own-delete'; del.textContent = 'Delete';
    del.addEventListener('click', async () => {
      if (!confirm('Delete this story?')) return;
      await api(`/api/stories/${story.id}`, { method: 'DELETE' });
      closeStoryViewer(); await loadStories();
    });
    $('story-viewer').querySelector('.story-viewer-inner').appendChild(del);
    const views = document.createElement('div');
    views.className = 'story-views-badge';
    views.textContent = `${story.viewCount} ${story.viewCount === 1 ? 'view' : 'views'}`;
    views.addEventListener('click', async () => {
      try { const rows = await api(`/api/stories/${story.id}/viewers`); showStoryViewers(rows); } catch {}
    });
    $('story-viewer').querySelector('.story-viewer-inner').appendChild(views);
  } else {
    api(`/api/stories/${story.id}/view`, { method: 'POST' }).catch(() => {});
    story.viewed = true;
  }
  if (story.myReaction) {
    const badge = document.createElement('div');
    badge.className = 'story-reaction-badge'; badge.textContent = story.myReaction;
    $('story-viewer').querySelector('.story-viewer-inner').appendChild(badge);
  }
  $('story-viewer-footer').hidden = isOwn;
  $('story-nav-prev').style.display = storyViewerState.index > 0 ? 'block' : 'none';
  $('story-nav-next').style.display = storyViewerState.index < group.stories.length - 1 ? 'block' : 'none';
  if (storyViewerState.timer) clearTimeout(storyViewerState.timer);
  if (story.kind !== 'video') storyViewerState.timer = setTimeout(() => nextStory(), 5000);
}

function nextStory() {
  if (!storyViewerState) return;
  const group = storyViewerState.group;
  if (storyViewerState.index < group.stories.length - 1) { storyViewerState.index++; showCurrentStory(); }
  else {
    const myIndex = storyGroups.findIndex(g => g.author.id === group.author.id);
    if (myIndex !== -1 && myIndex < storyGroups.length - 1) {
      storyViewerState = { group: storyGroups[myIndex + 1], index: 0, timer: null };
      showCurrentStory();
    } else closeStoryViewer();
  }
}

function prevStory() {
  if (!storyViewerState) return;
  if (storyViewerState.index > 0) { storyViewerState.index--; showCurrentStory(); }
  else {
    const myIndex = storyGroups.findIndex(g => g.author.id === storyViewerState.group.author.id);
    if (myIndex > 0) {
      const prevGroup = storyGroups[myIndex - 1];
      storyViewerState = { group: prevGroup, index: prevGroup.stories.length - 1, timer: null };
      showCurrentStory();
    }
  }
}

function closeStoryViewer() {
  if (storyViewerState?.timer) clearTimeout(storyViewerState.timer);
  storyViewerState = null;
  $('story-viewer').hidden = true;
  const inner = document.querySelector('.story-viewer-inner');
  inner.querySelectorAll('.story-own-delete, .story-views-badge, .story-reaction-badge').forEach(el => el.remove());
}

function showStoryViewers(rows) {
  $('story-viewers-modal').hidden = false;
  const list = $('story-viewers-list');
  list.innerHTML = '';
  if (!rows.length) {
    list.innerHTML = '<div style="padding:8px;color:var(--text-faint);font-family:var(--font-mono);font-size:11px">no views yet</div>';
    return;
  }
  for (const r of rows) {
    const row = document.createElement('div');
    row.className = 'user-row';
    const av = document.createElement('div');
    av.className = 'user-avatar';
    av.style.cssText = avatarStyle(r.avatarHue);
    av.textContent = initials(r.displayName);
    const meta = document.createElement('div');
    meta.innerHTML = `<div class="user-name">${escapeHtml(r.displayName)}</div><div class="user-username">@${escapeHtml(r.username)} · ${fmtRelative(r.viewedAt)}</div>`;
    row.appendChild(av); row.appendChild(meta);
    list.appendChild(row);
  }
}

// ---------- modals ----------
async function openNewDmModal() {
  const modal = $('new-dm-modal');
  modal.hidden = false;
  const list = $('new-dm-list');
  list.innerHTML = '<div style="padding:16px;color:var(--text-faint);font-family:var(--font-mono);font-size:12px">loading…</div>';
  try {
    const [users, contacts, recents] = await Promise.all([
      api('/api/users'),
      api('/api/contacts').catch(() => []),
      api('/api/contacts/recent').catch(() => []),
    ]);
    list.innerHTML = '';
    const contactIds = new Set(contacts.map(c => c.id));
    const favContacts = contacts.filter(c => c.isFavorite);
    const otherContacts = contacts.filter(c => !c.isFavorite);
    const recentIds = new Set(recents.map(r => r.id));
    const unfiled = users.filter(u => !contactIds.has(u.id) && !recentIds.has(u.id));

    const section = (label, items, showFavBtn = false) => {
      if (!items.length) return;
      const head = document.createElement('div');
      head.className = 'picker-label';
      head.style.marginTop = '10px';
      head.textContent = label;
      list.appendChild(head);
      for (const u of items) list.appendChild(renderUserPickerRow(u, showFavBtn));
    };
    section('Favorites', favContacts, true);
    section('Contacts', otherContacts, true);
    section('Recent', recents.filter(r => !contactIds.has(r.id)), false);
    section('Everyone else', unfiled, false);
    if (!users.length) list.innerHTML = '<div style="padding:16px;color:var(--text-faint);font-family:var(--font-mono);font-size:12px">no other users yet</div>';
  } catch (err) { list.innerHTML = `<div style="padding:16px;color:var(--danger);font-size:12px">${escapeHtml(err.message)}</div>`; }
}

function renderUserPickerRow(u, showFavBtn) {
  const row = document.createElement('div');
  row.className = 'user-row';
  const av = document.createElement('div');
  av.className = 'user-avatar';
  renderAvatarElement(av, { hue: u.avatarHue, avatarKey: u.avatarKey, displayName: u.displayName });
  const meta = document.createElement('div');
  const firstStatus = u.statuses?.[0] || (u.statusEmoji ? { emoji: u.statusEmoji, text: u.status || '' } : null);
  const nameLine = document.createElement('div');
  nameLine.className = 'user-name';
  nameLine.innerHTML = `${firstStatus?.emoji ? firstStatus.emoji + ' ' : ''}${escapeHtml(u.displayName)}`;
  const unameLine = document.createElement('div');
  unameLine.className = 'user-username';
  unameLine.textContent = '@' + u.username;
  meta.appendChild(nameLine);
  meta.appendChild(unameLine);
  if (firstStatus?.text) {
    const s = document.createElement('div');
    s.className = 'user-status';
    s.textContent = firstStatus.text;
    meta.appendChild(s);
  }
  row.appendChild(av); row.appendChild(meta);
  if (showFavBtn) {
    const star = document.createElement('span');
    star.className = 'fav-star' + (u.isFavorite ? '' : ' inactive');
    star.textContent = '★';
    star.title = u.isFavorite ? 'Remove favorite' : 'Add favorite';
    star.addEventListener('click', async (e) => {
      e.stopPropagation();
      const isFav = !!u.isFavorite;
      await api(`/api/contacts/${u.id}`, { method: 'PATCH', body: JSON.stringify({ isFavorite: !isFav }) });
      u.isFavorite = !isFav;
      star.classList.toggle('inactive', !u.isFavorite);
    });
    row.appendChild(star);
  }
  row.addEventListener('click', async () => {
    try {
      const conv = await api('/api/conversations', { method: 'POST', body: JSON.stringify({ type: 'dm', userId: u.id }) });
      $('new-dm-modal').hidden = true;
      if (!conversations.find(c => c.id === conv.id)) conversations.unshift(conv);
      openConversation(conv.id);
    } catch (err) { toast(err.message); }
  });
  return row;
}

async function openNewGroupModal() {
  const modal = $('new-group-modal');
  modal.hidden = false;
  $('group-title').value = '';
  const list = $('new-group-list');
  list.innerHTML = '<div style="padding:16px;color:var(--text-faint);font-family:var(--font-mono);font-size:12px">loading…</div>';
  const users = await api('/api/users');
  list.innerHTML = '';
  const selected = new Set();
  if (!users.length) {
    list.innerHTML = '<div style="padding:16px;color:var(--text-faint);font-family:var(--font-mono);font-size:12px">no other users yet</div>';
    return;
  }
  for (const u of users) {
    const row = document.createElement('div');
    row.className = 'user-row';
    const av = document.createElement('div');
    av.className = 'user-avatar';
    renderAvatarElement(av, { hue: u.avatarHue, avatarKey: u.avatarKey, displayName: u.displayName });
    const meta = document.createElement('div');
    meta.innerHTML = `<div class="user-name">${escapeHtml(u.displayName)}</div><div class="user-username">@${escapeHtml(u.username)}</div>`;
    const cb = document.createElement('div');
    cb.className = 'user-checkbox';
    row.appendChild(av); row.appendChild(meta); row.appendChild(cb);
    row.addEventListener('click', () => {
      if (selected.has(u.id)) { selected.delete(u.id); cb.classList.remove('checked'); cb.textContent = ''; }
      else { selected.add(u.id); cb.classList.add('checked'); cb.textContent = '✓'; }
    });
    list.appendChild(row);
  }
  $('btn-create-group').onclick = async () => {
    const title = $('group-title').value.trim();
    if (!title) { toast('Title required'); return; }
    if (!selected.size) { toast('Select at least one member'); return; }
    try {
      const conv = await api('/api/conversations', { method: 'POST', body: JSON.stringify({ type: 'group', title, userIds: [...selected] }) });
      modal.hidden = true;
      if (!conversations.find(c => c.id === conv.id)) conversations.unshift(conv);
      openConversation(conv.id);
    } catch (err) { toast(err.message); }
  };
}

function openSearchModal() {
  $('search-modal').hidden = false;
  const input = $('search-modal-input');
  api('/api/users').then(users => {
    const sel = $('search-filter-sender');
    sel.innerHTML = '<option value="">Any sender</option>';
    for (const u of users) {
      const opt = document.createElement('option');
      opt.value = String(u.id);
      opt.textContent = u.displayName;
      sel.appendChild(opt);
    }
  }).catch(() => {});
  let timer;
  const runSearch = async () => {
    const q = input.value.trim();
    const senderId = $('search-filter-sender').value;
    const kind = $('search-filter-kind').value;
    const dateRange = $('search-filter-date').value;
    const results = $('search-results');
    if (!q && !senderId && !kind) { results.innerHTML = ''; return; }
    results.innerHTML = '<div style="padding:8px;color:var(--text-faint);font-family:var(--font-mono);font-size:11px">searching…</div>';
    try {
      const params = new URLSearchParams();
      if (q) params.set('q', q);
      if (senderId) params.set('senderId', senderId);
      if (kind) params.set('kind', kind);
      if (dateRange) params.set('after', String(Date.now() - Number(dateRange) * 24 * 60 * 60 * 1000));
      const rows = await api(`/api/search/messages?${params}`);
      if (!rows.length) { results.innerHTML = '<div style="padding:8px;color:var(--text-faint);font-family:var(--font-mono);font-size:11px">no matches</div>'; return; }
      results.innerHTML = '';
      for (const r of rows.slice(0, 50)) {
        const el = document.createElement('div');
        el.className = 'search-result';
        const head = document.createElement('div');
        head.className = 'search-result-head';
        head.innerHTML = `<span class="conv-name">${escapeHtml(r.convTitle || 'chat')}</span><span>· ${escapeHtml(r.senderName)} · ${fmtConvoTime(r.createdAt)}</span>`;
        const body = document.createElement('div');
        body.className = 'search-result-body'; body.textContent = r.body || '(attachment)';
        el.appendChild(head); el.appendChild(body);
        el.addEventListener('click', () => {
          $('search-modal').hidden = true;
          openConversation(r.conversationId);
          setTimeout(() => {
            const msgEl = document.querySelector(`.msg[data-id="${r.id}"]`);
            if (msgEl) msgEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }, 300);
        });
        results.appendChild(el);
      }
    } catch (err) { results.innerHTML = `<div style="padding:8px;color:var(--danger);font-size:12px">${escapeHtml(err.message)}</div>`; }
  };
  input.oninput = () => { clearTimeout(timer); timer = setTimeout(runSearch, 250); };
  $('search-filter-kind').onchange = runSearch;
  $('search-filter-sender').onchange = runSearch;
  $('search-filter-date').onchange = runSearch;
  setTimeout(() => input.focus(), 100);
}

async function openForwardModal(messageId) {
  forwardMessageId = messageId;
  const modal = $('forward-modal');
  modal.hidden = false;
  $('forward-modal-title').textContent = forwardMessageIds ? `Forward ${forwardMessageIds.length} messages` : 'Forward to';
  const list = $('forward-list');
  list.innerHTML = '';
  for (const c of conversations) {
    const row = document.createElement('div');
    row.className = 'forward-row';
    const av = document.createElement('div');
    av.className = 'user-avatar' + (c.type === 'group' ? ' group' : '');
    renderAvatarElement(av, { hue: c.avatarHue, avatarKey: c.avatarKey, displayName: c.title });
    const meta = document.createElement('div');
    meta.className = 'user-name'; meta.textContent = c.title;
    row.appendChild(av); row.appendChild(meta);
    row.addEventListener('click', async () => {
      try {
        const ids = forwardMessageIds || [messageId];
        for (const id of ids) await api(`/api/messages/${id}/forward`, { method: 'POST', body: JSON.stringify({ toConversationId: c.id }) });
        modal.hidden = true;
        forwardMessageIds = null;
        toast(ids.length > 1 ? `Forwarded ${ids.length}` : 'Forwarded');
      } catch (err) { toast(err.message); }
    });
    list.appendChild(row);
  }
  if (!conversations.length) list.innerHTML = '<div style="padding:16px;color:var(--text-faint);font-family:var(--font-mono);font-size:12px">no conversations</div>';
}

async function openSavedModal() {
  $('saved-modal').hidden = false;
  const list = $('saved-list');
  list.innerHTML = '<div style="padding:8px;color:var(--text-faint);font-family:var(--font-mono);font-size:11px">loading…</div>';
  try {
    const rows = await api('/api/saved');
    list.innerHTML = '';
    if (!rows.length) { list.innerHTML = '<div style="padding:8px;color:var(--text-faint);font-family:var(--font-mono);font-size:11px">nothing saved yet</div>'; return; }
    for (const r of rows) {
      const el = document.createElement('div');
      el.className = 'search-result';
      const head = document.createElement('div');
      head.className = 'search-result-head';
      head.innerHTML = `<span>${escapeHtml(r.senderName)} · ${fmtConvoTime(r.createdAt)}</span>`;
      const body = document.createElement('div');
      body.className = 'search-result-body'; body.textContent = r.body || '(attachment)';
      el.appendChild(head); el.appendChild(body);
      el.addEventListener('click', () => { $('saved-modal').hidden = true; openConversation(r.conversationId); });
      list.appendChild(el);
    }
  } catch (err) { list.innerHTML = `<div style="color:var(--danger)">${escapeHtml(err.message)}</div>`; }
}

async function openSettingsModal() {
  $('settings-modal').hidden = false;
  const body = $('settings-body');
  body.innerHTML = '';

  // ---- Avatar section ----
  const avatarSec = document.createElement('div');
  avatarSec.className = 'settings-section';
  avatarSec.innerHTML = `
    <div class="settings-section-title">Avatar</div>
    <div class="avatar-upload-row">
      <div class="avatar-preview" id="user-avatar-preview"></div>
      <div class="avatar-upload-controls">
        <button class="link-btn" id="user-avatar-upload">Upload photo</button>
        <button class="link-btn" id="user-avatar-remove" style="color:var(--danger);">Remove</button>
        <input type="file" id="user-avatar-input" accept="image/*" hidden>
      </div>
    </div>
  `;
  body.appendChild(avatarSec);
  const previewEl = avatarSec.querySelector('#user-avatar-preview');
  renderAvatarElement(previewEl, { hue: me.avatarHue, avatarKey: me.avatarKey, displayName: me.displayName });
  avatarSec.querySelector('#user-avatar-upload').addEventListener('click', () => avatarSec.querySelector('#user-avatar-input').click());
  avatarSec.querySelector('#user-avatar-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const form = new FormData();
    form.append('file', file);
    try {
      const res = await fetch('/api/me/avatar', { method: 'POST', body: form, credentials: 'same-origin' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'upload failed');
      me.avatarKey = data.avatarKey;
      renderAvatarElement(previewEl, { hue: me.avatarHue, avatarKey: me.avatarKey, displayName: me.displayName });
      renderRailAvatar();
      toast('Avatar updated');
    } catch (err) { toast(err.message); }
  });
  avatarSec.querySelector('#user-avatar-remove').addEventListener('click', async () => {
    try {
      await api('/api/me/avatar', { method: 'DELETE' });
      me.avatarKey = null;
      renderAvatarElement(previewEl, { hue: me.avatarHue, avatarKey: null, displayName: me.displayName });
      renderRailAvatar();
      toast('Avatar removed');
    } catch (err) { toast(err.message); }
  });

  // ---- Profile section ----
  const profileSec = document.createElement('div');
  profileSec.className = 'settings-section';
  profileSec.innerHTML = `
    <div class="settings-section-title">Profile</div>
    <div class="field"><label>Display name</label><input id="set-displayName" type="text" value="${escapeHtml(me.displayName)}"></div>
    <div class="field"><label>Username</label><input id="set-username" type="text" value="${escapeHtml(me.username)}"></div>
    <div class="field"><label>Bio</label><input id="set-bio" type="text" value="${escapeHtml(me.bio || '')}" placeholder="a few words"></div>
    <div class="field"><label>Avatar hue</label><div class="hue-picker" id="set-hues"></div></div>
    <button class="btn-primary" id="save-profile">Save profile</button>
  `;
  body.appendChild(profileSec);
  const hues = [0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330];
  const hueWrap = profileSec.querySelector('#set-hues');
  hues.forEach(h => {
    const d = document.createElement('div');
    d.className = 'hue-dot' + (me.avatarHue === h ? ' active' : '');
    d.style.cssText = `background: hsl(${h}, 42%, 44%);`;
    d.addEventListener('click', () => {
      hueWrap.querySelectorAll('.hue-dot').forEach(x => x.classList.remove('active'));
      d.classList.add('active');
      hueWrap.dataset.hue = String(h);
    });
    hueWrap.appendChild(d);
  });
  hueWrap.dataset.hue = String(me.avatarHue);
  profileSec.querySelector('#save-profile').addEventListener('click', async () => {
    try {
      const updated = await api('/api/me', {
        method: 'PATCH',
        body: JSON.stringify({
          displayName: profileSec.querySelector('#set-displayName').value.trim(),
          username: profileSec.querySelector('#set-username').value.trim(),
          bio: profileSec.querySelector('#set-bio').value.trim(),
          avatarHue: Number(hueWrap.dataset.hue),
        }),
      });
      me = { ...me, ...updated };
      renderRailAvatar();
      if (previewEl) renderAvatarElement(previewEl, { hue: me.avatarHue, avatarKey: me.avatarKey, displayName: me.displayName });
      toast('Profile saved');
    } catch (err) { toast(err.message); }
  });

  // ---- Statuses section ----
  const statusSec = document.createElement('div');
  statusSec.className = 'settings-section';
  statusSec.innerHTML = `
    <div class="settings-section-title">Statuses</div>
    <div id="statuses-list"></div>
    <div class="status-add-row">
      <input class="status-add-emoji" id="status-add-emoji" placeholder="🎯" maxlength="4">
      <input class="status-add-text" id="status-add-text" placeholder="What you're up to">
      <button class="status-add-btn" id="status-add-btn">Add</button>
    </div>
  `;
  body.appendChild(statusSec);

  let statuses = [...(me.statuses || [])];
  const statusListEl = statusSec.querySelector('#statuses-list');
  const renderStatuses = () => {
    statusListEl.innerHTML = '';
    if (!statuses.length) {
      const empty = document.createElement('div');
      empty.style.cssText = 'font-size:12px;color:var(--text-faint);font-style:italic;margin-bottom:6px;';
      empty.textContent = 'no statuses set';
      statusListEl.appendChild(empty);
      return;
    }
    statuses.forEach((s, i) => {
      const row = document.createElement('div');
      row.className = 'status-item';
      const emojiEl = document.createElement('span');
      emojiEl.className = 'status-item-emoji'; emojiEl.textContent = s.emoji || '';
      const textEl = document.createElement('span');
      textEl.className = 'status-item-text'; textEl.textContent = s.text || '';
      const rm = document.createElement('button');
      rm.className = 'status-item-remove'; rm.textContent = '×';
      rm.addEventListener('click', () => { statuses.splice(i, 1); saveStatuses(); renderStatuses(); });
      row.appendChild(emojiEl); row.appendChild(textEl); row.appendChild(rm);
      statusListEl.appendChild(row);
    });
  };
  const saveStatuses = async () => {
    try {
      await api('/api/me', { method: 'PATCH', body: JSON.stringify({ statuses }) });
      me.statuses = [...statuses];
    } catch (err) { toast(err.message); }
  };
  statusSec.querySelector('#status-add-btn').addEventListener('click', async () => {
    const emoji = statusSec.querySelector('#status-add-emoji').value.trim();
    const text = statusSec.querySelector('#status-add-text').value.trim();
    if (!emoji && !text) { toast('Enter emoji or text'); return; }
    if (statuses.length >= 10) { toast('Max 10 statuses'); return; }
    statuses.push({ emoji, text });
    await saveStatuses();
    statusSec.querySelector('#status-add-emoji').value = '';
    statusSec.querySelector('#status-add-text').value = '';
    renderStatuses();
  });
  renderStatuses();

  // ---- Appearance ----
  const appSec = document.createElement('div');
  appSec.className = 'settings-section';
  appSec.innerHTML = `
    <div class="settings-section-title">Appearance</div>
    <div class="settings-row"><label>Theme</label>
      <select id="set-theme" style="background:var(--surface-2);border:1px solid var(--border);color:var(--text);border-radius:6px;padding:4px 8px;">
        <option value="dark">Dark</option><option value="light">Light</option>
      </select>
    </div>
    <div class="settings-row"><label>Accent color</label>
      <input id="set-accent" type="color" value="${me.settings?.accent_color || '#e8a33d'}" style="background:transparent;border:none;cursor:pointer;height:24px;width:32px;">
    </div>
  `;
  body.appendChild(appSec);
  appSec.querySelector('#set-theme').value = me.settings?.theme || 'dark';
  appSec.querySelector('#set-theme').addEventListener('change', async (e) => {
    const theme = e.target.value;
    await api('/api/me/settings', { method: 'PATCH', body: JSON.stringify({ theme }) });
    applySettings({ theme });
  });
  appSec.querySelector('#set-accent').addEventListener('change', async (e) => {
    const accent = e.target.value;
    await api('/api/me/settings', { method: 'PATCH', body: JSON.stringify({ accent_color: accent }) });
    document.documentElement.style.setProperty('--accent', accent);
  });

  // ---- Notifications ----
  const notifSec = document.createElement('div');
  notifSec.className = 'settings-section';
  notifSec.innerHTML = `
    <div class="settings-section-title">Notifications</div>
    <div class="settings-row"><label>Notification sound</label><button class="info-toggle" id="set-sound"></button></div>
    <div class="settings-row"><label>Browser notifications</label><button class="info-toggle" id="set-browser"></button></div>
    <div class="settings-row"><label>Show preview in notifications</label><button class="info-toggle" id="set-preview"></button></div>
  `;
  body.appendChild(notifSec);
  const bindToggle = (scope, sel, field) => {
    const btn = scope.querySelector(sel);
    if (me.settings?.[field]) btn.classList.add('on');
    btn.addEventListener('click', async () => {
      btn.classList.toggle('on');
      const v = btn.classList.contains('on') ? 1 : 0;
      await api('/api/me/settings', { method: 'PATCH', body: JSON.stringify({ [field]: v }) });
      me.settings[field] = v;
      if (field === 'browser_notifications' && v === 1) requestNotificationPermission();
    });
  };
  bindToggle(notifSec, '#set-sound', 'notification_sound');
  bindToggle(notifSec, '#set-browser', 'browser_notifications');
  bindToggle(notifSec, '#set-preview', 'notification_preview');

  // ---- Privacy ----
  const privSec = document.createElement('div');
  privSec.className = 'settings-section';
  privSec.innerHTML = `
    <div class="settings-section-title">Privacy</div>
    <div class="settings-row"><label>Read receipts</label><button class="info-toggle" id="set-readreceipts"></button></div>
    <div class="settings-row"><label>Typing indicators</label><button class="info-toggle" id="set-typing"></button></div>
    <div class="settings-row"><label>Last seen visibility</label>
      <select id="set-lastseen" style="background:var(--surface-2);border:1px solid var(--border);color:var(--text);border-radius:6px;padding:4px 8px;">
        <option value="everyone">Everyone</option>
        <option value="contacts">Contacts</option>
        <option value="nobody">Nobody</option>
      </select>
    </div>
  `;
  body.appendChild(privSec);
  bindToggle(privSec, '#set-readreceipts', 'read_receipts');
  bindToggle(privSec, '#set-typing', 'typing_indicators');
  privSec.querySelector('#set-lastseen').value = me.settings?.last_seen_visibility || 'everyone';
  privSec.querySelector('#set-lastseen').addEventListener('change', async (e) => {
    await api('/api/me/settings', { method: 'PATCH', body: JSON.stringify({ last_seen_visibility: e.target.value }) });
    me.settings.last_seen_visibility = e.target.value;
  });

  // ---- Blocked users ----
  const blockSec = document.createElement('div');
  blockSec.className = 'settings-section';
  blockSec.innerHTML = '<div class="settings-section-title">Blocked users</div>';
  body.appendChild(blockSec);
  try {
    const blocks = await api('/api/blocks');
    if (!blocks.length) {
      const empty = document.createElement('div');
      empty.style.cssText = 'color:var(--text-faint);font-family:var(--font-mono);font-size:11px;';
      empty.textContent = 'no blocked users';
      blockSec.appendChild(empty);
    } else {
      for (const b of blocks) {
        const row = document.createElement('div');
        row.className = 'settings-row';
        row.innerHTML = `<label>${escapeHtml(b.displayName)} <span style="color:var(--text-faint);font-family:var(--font-mono);font-size:10px">@${escapeHtml(b.username)}</span></label>`;
        const unblock = document.createElement('button');
        unblock.className = 'link-btn'; unblock.textContent = 'Unblock';
        unblock.addEventListener('click', async () => { await api(`/api/blocks/${b.userId}`, { method: 'DELETE' }); row.remove(); });
        row.appendChild(unblock);
        blockSec.appendChild(row);
      }
    }
  } catch {}

  if (deferredPrompt) {
    const installSec = document.createElement('div');
    installSec.className = 'settings-section';
    const btn = document.createElement('button');
    btn.className = 'btn-primary'; btn.textContent = 'Install SABLE';
    btn.addEventListener('click', async () => {
      if (!deferredPrompt) return;
      deferredPrompt.prompt();
      await deferredPrompt.userChoice;
      deferredPrompt = null;
      installSec.remove();
    });
    installSec.appendChild(btn);
    body.appendChild(installSec);
  }
}

function openEmojiModal(mode, message) {
  emojiTargetMode = mode;
  emojiTargetMessage = message;
  $('emoji-modal-title').textContent = mode === 'story-react' ? 'React to story' : (mode === 'react' ? 'React' : 'Insert emoji');
  const list = $('emoji-list');
  list.innerHTML = '';
  const grid = document.createElement('div');
  grid.className = 'emoji-grid';
  for (const e of EMOJIS) {
    const b = document.createElement('button');
    b.className = 'emoji-btn'; b.type = 'button'; b.textContent = e;
    b.addEventListener('click', async () => {
      $('emoji-modal').hidden = true;
      try {
        if (mode === 'story-react' && message) {
          await api(`/api/stories/${message.id}/react`, { method: 'POST', body: JSON.stringify({ emoji: e }) });
          message.myReaction = e;
          toast('Reacted');
        } else if (mode === 'react' && message) {
          await api(`/api/messages/${message.id}/reactions`, { method: 'POST', body: JSON.stringify({ emoji: e }) });
        } else {
          const input = $('composer-input');
          input.value += e; input.focus();
        }
      } catch (err) { toast(err.message); }
    });
    grid.appendChild(b);
  }
  list.appendChild(grid);
  $('emoji-modal').hidden = false;
}

// ---------- info panel ----------
async function openInfoPanel() {
  if (!activeConv) return;
  const panel = $('info-panel');
  panel.classList.add('open');
  const body = $('info-body');
  body.innerHTML = '';
  const detail = await api(`/api/conversations/${activeConvId}`);
  activeConv = detail;

  const head = document.createElement('div');
  head.className = 'info-section';
  const av = document.createElement('div');
  av.className = 'info-avatar-big' + (detail.type === 'group' ? ' group' : '');
  renderAvatarElement(av, { hue: detail.avatarHue, avatarKey: detail.avatarKey, displayName: detail.title });

  // Editable avatar for groups (admin+)
  const myRole = detail.type === 'group' ? detail.members.find(m => m.id === me.id)?.role : null;
  const canEditAvatar = detail.type === 'group' && (myRole === 'owner' || myRole === 'admin');
  if (canEditAvatar) {
    av.classList.add('editable');
    av.addEventListener('click', () => {
      $('group-avatar-modal').hidden = false;
      const prev = $('group-avatar-preview');
      if (detail.avatarKey) {
        prev.innerHTML = `<img src="/api/avatar/${detail.avatarKey}" alt="">`;
      } else {
        prev.innerHTML = '<span>No avatar set</span>';
      }
    });
  }
  head.appendChild(av);

  const nm = document.createElement('div');
  nm.className = 'info-name'; nm.textContent = detail.title;
  head.appendChild(nm);
  if (detail.type !== 'group') {
    const un = document.createElement('div');
    un.className = 'info-username';
    const other = detail.members?.find(m => m.id !== me.id);
    un.textContent = other ? '@' + other.username : '';
    head.appendChild(un);
  }
  if (detail.description) {
    const b = document.createElement('div');
    b.className = 'info-bio'; b.textContent = detail.description;
    head.appendChild(b);
  }
  body.appendChild(head);

  const toggleSec = document.createElement('div');
  toggleSec.className = 'info-section';
  toggleSec.innerHTML = '<div class="info-section-title">Options</div>';
  const mk = (label, field) => {
    const row = document.createElement('div');
    row.className = 'info-toggle-row';
    const l = document.createElement('label'); l.textContent = label;
    const b = document.createElement('button');
    b.className = 'info-toggle' + (detail[field] ? ' on' : '');
    b.addEventListener('click', async () => {
      b.classList.toggle('on');
      const v = b.classList.contains('on');
      await api(`/api/conversations/${detail.id}`, { method: 'PATCH', body: JSON.stringify({ [field]: v }) });
    });
    row.appendChild(l); row.appendChild(b);
    toggleSec.appendChild(row);
  };
  mk('Pinned', 'pinned');
  mk('Muted', 'muted');
  mk('Archived', 'archived');

  const disappearingRow = document.createElement('div');
  disappearingRow.className = 'info-toggle-row';
  const dl = document.createElement('label');
  dl.textContent = 'Disappearing messages';
  const sel = document.createElement('select');
  sel.style.cssText = 'background:var(--surface-2);border:1px solid var(--border);color:var(--text);border-radius:6px;padding:4px 8px;';
  sel.innerHTML = `<option value="0">Off</option><option value="86400">24 hours</option><option value="604800">7 days</option><option value="2592000">30 days</option>`;
  sel.value = String(detail.disappearingTtl || 0);
  sel.addEventListener('change', async () => {
    try {
      await api(`/api/conversations/${detail.id}`, { method: 'PATCH', body: JSON.stringify({ disappearingTtl: Number(sel.value) }) });
      toast(sel.value === '0' ? 'Disappearing off' : `Set to ${sel.selectedOptions[0].textContent}`);
    } catch (err) { toast(err.message); }
  });
  disappearingRow.appendChild(dl);
  disappearingRow.appendChild(sel);
  toggleSec.appendChild(disappearingRow);
  body.appendChild(toggleSec);

  if (detail.type === 'group') {
    const memSec = document.createElement('div');
    memSec.className = 'info-section';
    memSec.innerHTML = `<div class="info-section-title">Members (${detail.members.length})</div>`;
    const canManage = myRole === 'owner' || myRole === 'admin';
    for (const m of detail.members) {
      const row = document.createElement('div');
      row.className = 'member-row';
      const av2 = document.createElement('div');
      av2.className = 'member-avatar';
      renderAvatarElement(av2, { hue: m.avatarHue, avatarKey: m.avatarKey, displayName: m.displayName });
      const nm2 = document.createElement('div');
      nm2.className = 'member-name';
      nm2.textContent = m.displayName + (m.id === me.id ? ' (you)' : '');
      const role = document.createElement('span');
      role.className = 'member-role' + (m.role === 'owner' ? ' owner' : (m.role === 'admin' ? ' admin' : ''));
      role.textContent = m.role;
      row.appendChild(av2); row.appendChild(nm2); row.appendChild(role);
      if (canManage && m.role !== 'owner' && m.id !== me.id) {
        const act = document.createElement('button');
        act.className = 'member-action'; act.textContent = '×'; act.title = 'Remove';
        act.addEventListener('click', async () => {
          if (!confirm(`Remove ${m.displayName}?`)) return;
          await api(`/api/conversations/${detail.id}/members/${m.id}`, { method: 'DELETE' });
          openInfoPanel();
        });
        row.appendChild(act);
      }
      memSec.appendChild(row);
    }
    if (canManage) {
      const addBtn = document.createElement('button');
      addBtn.className = 'link-btn'; addBtn.textContent = '+ Add member';
      addBtn.style.marginTop = '10px';
      addBtn.addEventListener('click', async () => {
        const users = await api('/api/users');
        const currentIds = new Set(detail.members.map(m => m.id));
        const candidates = users.filter(u => !currentIds.has(u.id));
        if (!candidates.length) { toast('All users already in group'); return; }
        const pick = prompt('Enter username to add:\n' + candidates.map(u => u.username).join(', '));
        if (!pick) return;
        const target = candidates.find(u => u.username === pick.trim());
        if (!target) { toast('User not found'); return; }
        await api(`/api/conversations/${detail.id}/members`, { method: 'POST', body: JSON.stringify({ userIds: [target.id] }) });
        openInfoPanel();
      });
      memSec.appendChild(addBtn);
      const actions = document.createElement('div');
      actions.style.cssText = 'margin-top:16px;display:flex;flex-direction:column;gap:8px;';
      const leaveBtn = document.createElement('button');
      leaveBtn.className = 'link-btn'; leaveBtn.textContent = 'Leave group';
      leaveBtn.addEventListener('click', async () => {
        if (!confirm('Leave group?')) return;
        await api(`/api/conversations/${detail.id}`, { method: 'DELETE' });
        $('info-panel').classList.remove('open');
      });
      actions.appendChild(leaveBtn);
      if (myRole === 'owner') {
        const delBtn = document.createElement('button');
        delBtn.className = 'link-btn'; delBtn.style.color = 'var(--danger)';
        delBtn.textContent = 'Delete group for everyone';
        delBtn.addEventListener('click', async () => {
          if (!confirm('Delete this group for everyone?')) return;
          await api(`/api/conversations/${detail.id}?hard=1`, { method: 'DELETE' });
          $('info-panel').classList.remove('open');
        });
        actions.appendChild(delBtn);
      }
      memSec.appendChild(actions);
    }
    body.appendChild(memSec);
  } else {
    const other = detail.members?.find(m => m.id !== me.id);
    if (other) {
      const blockSec = document.createElement('div');
      blockSec.className = 'info-section';
      blockSec.innerHTML = '<div class="info-section-title">Danger zone</div>';
      const btn = document.createElement('button');
      btn.className = 'link-btn'; btn.style.color = 'var(--danger)';
      btn.textContent = 'Block user';
      btn.addEventListener('click', async () => {
        if (!confirm(`Block ${other.displayName}?`)) return;
        await api('/api/blocks', { method: 'POST', body: JSON.stringify({ userId: other.id }) });
        toast('Blocked');
      });
      blockSec.appendChild(btn);
      body.appendChild(blockSec);
    }
  }

  const mediaSec = document.createElement('div');
  mediaSec.className = 'info-section';
  mediaSec.innerHTML = '<div class="info-section-title">Shared media</div>';
  body.appendChild(mediaSec);
  try {
    const media = await api(`/api/conversations/${detail.id}/media`);
    const images = media.filter(m => m.kind === 'image');
    const files = media.filter(m => m.kind !== 'image');
    if (images.length) {
      const grid = document.createElement('div');
      grid.className = 'media-grid';
      for (const img of images.slice(0, 12)) {
        const t = document.createElement('img');
        t.className = 'media-thumb'; t.src = img.url; t.loading = 'lazy';
        t.addEventListener('click', () => { $('lightbox-img').src = img.url; $('lightbox').hidden = false; });
        grid.appendChild(t);
      }
      mediaSec.appendChild(grid);
    }
    if (files.length) {
      const filesWrap = document.createElement('div');
      filesWrap.style.marginTop = '10px';
      for (const f of files.slice(0, 10)) {
        const row = document.createElement('a');
        row.className = 'media-file-row';
        row.href = f.url; row.target = '_blank'; row.download = f.filename;
        row.innerHTML = `<span>📎</span><span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(f.filename)}</span><span style="font-family:var(--font-mono);font-size:10px">${fmtSize(f.size)}</span>`;
        filesWrap.appendChild(row);
      }
      mediaSec.appendChild(filesWrap);
    }
    if (!images.length && !files.length) {
      const empty = document.createElement('div');
      empty.style.cssText = 'color:var(--text-faint);font-family:var(--font-mono);font-size:11px;';
      empty.textContent = 'no shared media yet';
      mediaSec.appendChild(empty);
    }
  } catch (err) { mediaSec.innerHTML += `<div style="color:var(--danger);font-size:11px">${escapeHtml(err.message)}</div>`; }
}

boot().catch(err => console.error(err));