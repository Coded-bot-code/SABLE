// server.js — SABLE v3.1: avatars, multi-status, check-username, remember-me, pin state
import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Server } from 'socket.io';
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import cookieParser from 'cookie-parser';
import multer from 'multer';
import webpush from 'web-push';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.JWT_SECRET) console.warn('JWT_SECRET unset — ephemeral');

const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:admin@localhost';
const PUSH_ENABLED = !!(VAPID_PUBLIC && VAPID_PRIVATE);
if (PUSH_ENABLED) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);
  console.log('[push] VAPID configured');
} else {
  console.warn('[push] VAPID not set — push disabled');
}

const UPLOAD_DIR = path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new Database(path.join(__dirname, 'sable.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  display_name TEXT NOT NULL,
  email TEXT,
  password_hash TEXT NOT NULL,
  avatar_hue INTEGER NOT NULL,
  avatar_key TEXT,
  bio TEXT DEFAULT '',
  status TEXT DEFAULT '',
  status_emoji TEXT DEFAULT '',
  statuses TEXT DEFAULT '[]',
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER
);
CREATE TABLE IF NOT EXISTS user_settings (
  user_id INTEGER PRIMARY KEY,
  theme TEXT DEFAULT 'dark',
  accent_color TEXT DEFAULT NULL,
  font_size INTEGER DEFAULT 14,
  notification_preview INTEGER DEFAULT 1,
  read_receipts INTEGER DEFAULT 1,
  typing_indicators INTEGER DEFAULT 1,
  last_seen_visibility TEXT DEFAULT 'everyone',
  dnd INTEGER DEFAULT 0,
  compact_mode INTEGER DEFAULT 0,
  notification_sound INTEGER DEFAULT 1,
  browser_notifications INTEGER DEFAULT 1
);
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL CHECK(type IN ('dm','group')),
  title TEXT,
  description TEXT DEFAULT '',
  avatar_key TEXT,
  avatar_hue INTEGER DEFAULT NULL,
  created_by INTEGER,
  created_at INTEGER NOT NULL,
  slow_mode_seconds INTEGER DEFAULT 0,
  disappearing_ttl INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS conversation_members (
  conversation_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('owner','admin','member')),
  joined_at INTEGER NOT NULL,
  last_read_at INTEGER DEFAULT NULL,
  pinned INTEGER DEFAULT 0,
  archived INTEGER DEFAULT 0,
  muted INTEGER DEFAULT 0,
  nickname TEXT DEFAULT NULL,
  PRIMARY KEY (conversation_id, user_id)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id INTEGER NOT NULL,
  sender_id INTEGER NOT NULL,
  body TEXT DEFAULT '',
  reply_to_id INTEGER DEFAULT NULL,
  reply_to_story_id INTEGER DEFAULT NULL,
  forwarded_from_id INTEGER DEFAULT NULL,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER DEFAULT NULL,
  edited_at INTEGER DEFAULT NULL,
  deleted_at INTEGER DEFAULT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_conv_time ON messages(conversation_id, created_at);
CREATE TABLE IF NOT EXISTS message_reads (
  message_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  read_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id)
);
CREATE TABLE IF NOT EXISTS attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER DEFAULT NULL,
  uploaded_by INTEGER NOT NULL,
  kind TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  storage_key TEXT NOT NULL UNIQUE,
  duration_ms INTEGER DEFAULT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachments_message ON attachments(message_id);
CREATE TABLE IF NOT EXISTS reactions (
  message_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  emoji TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id, emoji)
);
CREATE TABLE IF NOT EXISTS message_pins (
  message_id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL,
  pinned_by INTEGER NOT NULL,
  pinned_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS saved_messages (
  user_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  saved_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, message_id)
);
CREATE TABLE IF NOT EXISTS blocks (
  blocker_id INTEGER NOT NULL,
  blocked_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (blocker_id, blocked_id)
);
CREATE TABLE IF NOT EXISTS contacts (
  user_id INTEGER NOT NULL,
  contact_user_id INTEGER NOT NULL,
  is_favorite INTEGER DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, contact_user_id)
);
CREATE TABLE IF NOT EXISTS stories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  author_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('image','video','text')),
  storage_key TEXT DEFAULT NULL,
  text_content TEXT DEFAULT NULL,
  background_hue INTEGER DEFAULT 200,
  caption TEXT DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stories_expires ON stories(expires_at);
CREATE TABLE IF NOT EXISTS story_views (
  story_id INTEGER NOT NULL,
  viewer_id INTEGER NOT NULL,
  viewed_at INTEGER NOT NULL,
  PRIMARY KEY (story_id, viewer_id)
);
CREATE TABLE IF NOT EXISTS story_reactions (
  story_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  emoji TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (story_id, user_id)
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);
`;

function ensureSchema() {
  db.exec(SCHEMA);
  const userCols = db.prepare('PRAGMA table_info(users)').all().map(r => r.name);
  const addUserCol = (name, def) => { if (!userCols.includes(name)) db.exec(`ALTER TABLE users ADD COLUMN ${name} ${def}`); };
  addUserCol('bio', "TEXT DEFAULT ''");
  addUserCol('status', "TEXT DEFAULT ''");
  addUserCol('status_emoji', "TEXT DEFAULT ''");
  addUserCol('statuses', "TEXT DEFAULT '[]'");
  addUserCol('avatar_key', 'TEXT DEFAULT NULL');
  addUserCol('email', 'TEXT DEFAULT NULL');
  addUserCol('last_seen_at', 'INTEGER DEFAULT NULL');

  const settingsCols = db.prepare('PRAGMA table_info(user_settings)').all().map(r => r.name);
  const addSettingCol = (name, def) => { if (!settingsCols.includes(name)) db.exec(`ALTER TABLE user_settings ADD COLUMN ${name} ${def}`); };
  addSettingCol('notification_sound', 'INTEGER DEFAULT 1');
  addSettingCol('browser_notifications', 'INTEGER DEFAULT 1');

  const msgCols = db.prepare('PRAGMA table_info(messages)').all().map(r => r.name);
  if (!msgCols.includes('reply_to_story_id')) db.exec('ALTER TABLE messages ADD COLUMN reply_to_story_id INTEGER DEFAULT NULL');
  if (!msgCols.includes('delivered_at')) db.exec('ALTER TABLE messages ADD COLUMN delivered_at INTEGER DEFAULT NULL');

  const convCols = db.prepare('PRAGMA table_info(conversations)').all().map(r => r.name);
  if (!convCols.includes('disappearing_ttl')) db.exec('ALTER TABLE conversations ADD COLUMN disappearing_ttl INTEGER DEFAULT 0');
}

function migrateLegacyIfNeeded() {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
  const isLegacy = !tables.has('conversations') && tables.has('messages');
  if (!isLegacy) return;
  console.log('[migrate] legacy schema detected — renaming messages → messages_legacy');
  db.exec('ALTER TABLE messages RENAME TO messages_legacy');
  db.exec(SCHEMA);
  db.exec('BEGIN');
  try {
    const oldMessages = db.prepare('SELECT * FROM messages_legacy ORDER BY id ASC').all();
    const insertConv = db.prepare('INSERT INTO conversations (type, created_by, created_at) VALUES (?, ?, ?)');
    const insertMember = db.prepare('INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)');
    const insertMsg = db.prepare('INSERT INTO messages (id, conversation_id, sender_id, body, created_at) VALUES (?, ?, ?, ?, ?)');
    const insertRead = db.prepare('INSERT OR IGNORE INTO message_reads (message_id, user_id, read_at) VALUES (?, ?, ?)');
    const pairToConv = new Map();
    for (const m of oldMessages) {
      const a = Math.min(m.sender_id, m.recipient_id), b = Math.max(m.sender_id, m.recipient_id);
      const key = `${a}-${b}`;
      if (!pairToConv.has(key)) {
        const now = Date.now();
        const cid = Number(insertConv.run('dm', a, now).lastInsertRowid);
        insertMember.run(cid, a, 'owner', now);
        insertMember.run(cid, b, 'member', now);
        pairToConv.set(key, cid);
      }
    }
    for (const m of oldMessages) {
      const a = Math.min(m.sender_id, m.recipient_id), b = Math.max(m.sender_id, m.recipient_id);
      insertMsg.run(m.id, pairToConv.get(`${a}-${b}`), m.sender_id, m.body, m.created_at);
      if (m.read_at) insertRead.run(m.id, m.recipient_id, m.read_at);
    }
    db.exec('DROP TABLE messages_legacy');
    db.exec('COMMIT');
    console.log(`[migrate] ${pairToConv.size} conversations, ${oldMessages.length} messages`);
  } catch (err) {
    db.exec('ROLLBACK');
    console.error('[migrate] FAILED:', err.message);
    throw err;
  }
}

migrateLegacyIfNeeded();
ensureSchema();

function signToken(uid) { return jwt.sign({ uid }, JWT_SECRET, { expiresIn: '30d' }); }
function setAuthCookie(res, token, remember = true) {
  const opts = { httpOnly: true, sameSite: 'lax', path: '/' };
  if (remember) opts.maxAge = 30 * 24 * 60 * 60 * 1000;
  res.cookie('sable_token', token, opts);
}
function authMiddleware(req, res, next) {
  const token = req.cookies.sable_token;
  if (!token) return res.status(401).json({ error: 'unauthenticated' });
  try { req.userId = jwt.verify(token, JWT_SECRET).uid; next(); }
  catch { res.status(401).json({ error: 'invalid token' }); }
}
function getMember(cid, uid) { return db.prepare('SELECT * FROM conversation_members WHERE conversation_id = ? AND user_id = ?').get(cid, uid); }
function requireMember(cid, uid) {
  const m = getMember(cid, uid);
  if (!m) { const e = new Error('not a member'); e.status = 403; throw e; }
  return m;
}
function requireAdmin(cid, uid) {
  const m = requireMember(cid, uid);
  if (m.role !== 'owner' && m.role !== 'admin') { const e = new Error('admin required'); e.status = 403; throw e; }
  return m;
}
function isBlockedPair(a, b) {
  return !!db.prepare('SELECT 1 FROM blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)').get(a, b, b, a);
}
function isBlockedBy(blocker, blocked) {
  return !!db.prepare('SELECT 1 FROM blocks WHERE blocker_id = ? AND blocked_id = ?').get(blocker, blocked);
}
function getSetting(uid, key, def) {
  const s = db.prepare('SELECT * FROM user_settings WHERE user_id = ?').get(uid);
  if (!s) return def;
  return s[key] !== undefined && s[key] !== null ? s[key] : def;
}
function canSeeLastSeen(viewerId, targetId) {
  const v = getSetting(targetId, 'last_seen_visibility', 'everyone');
  if (v === 'nobody') return false;
  if (v === 'everyone') return true;
  if (v === 'contacts') return !!db.prepare('SELECT 1 FROM contacts WHERE user_id = ? AND contact_user_id = ?').get(targetId, viewerId);
  return true;
}
function receiptsVisible(a, b) {
  return getSetting(a, 'read_receipts', 1) && getSetting(b, 'read_receipts', 1);
}
function parseStatuses(raw) {
  if (!raw) return [];
  try { const arr = JSON.parse(raw); return Array.isArray(arr) ? arr : []; } catch { return []; }
}

function serializeUser(u) {
  return {
    id: u.id, username: u.username, displayName: u.display_name,
    avatarHue: u.avatar_hue, avatarKey: u.avatar_key || null,
    bio: u.bio || '',
    status: u.status || '', statusEmoji: u.status_emoji || '',
    statuses: parseStatuses(u.statuses),
    email: u.email || null, createdAt: u.created_at, lastSeenAt: u.last_seen_at || null,
  };
}

function groupReactions(rows, forUserId) {
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.emoji)) map.set(r.emoji, { emoji: r.emoji, count: 0, users: [] });
    const g = map.get(r.emoji);
    g.count++; g.users.push(r.user_id);
  }
  return [...map.values()].map(g => ({ emoji: g.emoji, count: g.count, mine: g.users.includes(forUserId) }));
}

function loadMessagesFull(messages, forUserId) {
  if (!messages.length) return [];
  const ids = messages.map(m => m.id);
  const ph = ids.map(() => '?').join(',');
  const attRows = db.prepare(`SELECT * FROM attachments WHERE message_id IN (${ph}) ORDER BY id ASC`).all(...ids);
  const rxRows = db.prepare(`SELECT message_id, emoji, user_id FROM reactions WHERE message_id IN (${ph})`).all(...ids);
  const readRows = db.prepare(`SELECT message_id, user_id FROM message_reads WHERE message_id IN (${ph})`).all(...ids);
  const pinRows = db.prepare(`SELECT message_id FROM message_pins WHERE message_id IN (${ph})`).all(...ids);
  const pinnedSet = new Set(pinRows.map(r => r.message_id));

  const senderIds = [...new Set(messages.map(m => m.sender_id))];
  const sph = senderIds.map(() => '?').join(',');
  const senderRows = senderIds.length ? db.prepare(`SELECT id, display_name, username, avatar_hue, avatar_key FROM users WHERE id IN (${sph})`).all(...senderIds) : [];
  const senderMap = new Map(senderRows.map(s => [s.id, s]));

  const replyIds = messages.filter(m => m.reply_to_id).map(m => m.reply_to_id);
  const replyMap = new Map();
  if (replyIds.length) {
    const rph = replyIds.map(() => '?').join(',');
    const rrows = db.prepare(`SELECT m.id, m.body, m.sender_id, m.deleted_at, u.display_name FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id IN (${rph})`).all(...replyIds);
    for (const r of rrows) replyMap.set(r.id, r);
  }

  const attByMsg = {}, rxByMsg = {}, readByMsg = {};
  for (const a of attRows) (attByMsg[a.message_id] ||= []).push(a);
  for (const r of rxRows) (rxByMsg[r.message_id] ||= []).push(r);
  for (const r of readRows) (readByMsg[r.message_id] ||= []).push(r.user_id);

  return messages.map(msg => {
    const sender = senderMap.get(msg.sender_id) || {};
    const reply = msg.reply_to_id ? replyMap.get(msg.reply_to_id) : null;
    const deleted = !!msg.deleted_at;
    const rawReaders = readByMsg[msg.id] || [];
    const visibleReaders = rawReaders.filter(uid => {
      if (uid === forUserId) return true;
      return receiptsVisible(uid, msg.sender_id);
    });
    return {
      id: msg.id,
      conversationId: msg.conversation_id,
      senderId: msg.sender_id,
      senderName: sender.display_name || 'Unknown',
      senderUsername: sender.username || '',
      senderAvatarHue: sender.avatar_hue || 0,
      senderAvatarKey: sender.avatar_key || null,
      body: deleted ? '' : msg.body,
      deleted,
      editedAt: msg.edited_at,
      createdAt: msg.created_at,
      deliveredAt: msg.delivered_at || null,
      pinned: pinnedSet.has(msg.id),
      replyTo: reply ? {
        id: reply.id, senderName: reply.display_name,
        body: reply.deleted_at ? '' : reply.body, deleted: !!reply.deleted_at,
      } : null,
      replyToStoryId: msg.reply_to_story_id || null,
      forwardedFromId: msg.forwarded_from_id,
      attachments: deleted ? [] : (attByMsg[msg.id] || []).map(a => ({
        id: a.id, kind: a.kind, filename: a.filename, mime: a.mime, size: a.size,
        url: `/api/files/${a.storage_key}`, durationMs: a.duration_ms,
      })),
      reactions: deleted ? [] : groupReactions(rxByMsg[msg.id] || [], forUserId),
      readBy: deleted ? [] : visibleReaders,
    };
  });
}

function serializeConversation(conv, forUserId) {
  const members = db.prepare(`
    SELECT cm.user_id, cm.role, u.username, u.display_name, u.avatar_hue, u.avatar_key, u.last_seen_at, u.statuses, u.status, u.status_emoji
    FROM conversation_members cm JOIN users u ON u.id = cm.user_id
    WHERE cm.conversation_id = ?
  `).all(conv.id);
  const meMember = members.find(m => m.user_id === forUserId);
  const lastMsg = db.prepare('SELECT id, sender_id, body, created_at, deleted_at FROM messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1').get(conv.id);
  const lastBody = lastMsg ? (lastMsg.deleted_at ? '' : lastMsg.body) : '';

  let unread = 0;
  if (meMember?.last_read_at) {
    unread = db.prepare('SELECT COUNT(*) AS c FROM messages WHERE conversation_id = ? AND created_at > ? AND sender_id != ?').get(conv.id, meMember.last_read_at, forUserId).c;
  } else {
    unread = db.prepare('SELECT COUNT(*) AS c FROM messages WHERE conversation_id = ? AND sender_id != ?').get(conv.id, forUserId).c;
  }

  let title = conv.title;
  let avatarHue = conv.avatar_hue;
  let avatarKey = conv.avatar_key;
  if (conv.type === 'dm') {
    const other = members.find(m => m.user_id !== forUserId);
    if (other) { title = other.display_name; avatarHue = other.avatar_hue; avatarKey = other.avatar_key; }
  }
  if (avatarHue === null) avatarHue = (conv.id * 47) % 360;

  return {
    id: conv.id, type: conv.type, title: title || 'Group',
    description: conv.description || '',
    avatarHue, avatarKey,
    createdBy: conv.created_by, createdAt: conv.created_at,
    membersCount: members.length,
    members: members.map(m => ({
      id: m.user_id, username: m.username, displayName: m.display_name,
      avatarHue: m.avatar_hue, avatarKey: m.avatar_key || null,
      role: m.role,
      lastSeenAt: canSeeLastSeen(forUserId, m.user_id) ? (m.last_seen_at || null) : null,
      statuses: parseStatuses(m.statuses),
      status: m.status || '', statusEmoji: m.status_emoji || '',
    })),
    myRole: meMember?.role,
    pinned: !!(meMember?.pinned),
    archived: !!(meMember?.archived),
    muted: !!(meMember?.muted),
    disappearingTtl: conv.disappearing_ttl || 0,
    lastBody: lastMsg ? lastBody : '',
    lastAt: lastMsg?.created_at || conv.created_at,
    lastSenderId: lastMsg?.sender_id,
    unread,
  };
}

function emitToConversation(cid, event, payload, exceptUserId = null) {
  const members = db.prepare('SELECT user_id FROM conversation_members WHERE conversation_id = ?').all(cid);
  for (const m of members) {
    if (m.user_id === exceptUserId) continue;
    io.to(`user:${m.user_id}`).emit(event, payload);
  }
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => {
      const key = crypto.randomBytes(16).toString('hex') + path.extname(file.originalname || '').slice(0, 10);
      cb(null, key);
    },
  }),
  limits: { fileSize: 50 * 1024 * 1024 },
});
function detectKind(mime) {
  if (!mime) return 'file';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'file';
}

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 2e6 });

app.use(express.json({ limit: '2mb' }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filepath) => {
    if (filepath.endsWith('sw.js')) res.setHeader('Cache-Control', 'no-cache');
  },
}));

// ---------- check username (public, no auth) ----------
app.get('/api/check-username', (req, res) => {
  const raw = String(req.query.username || '').toLowerCase().replace(/[^a-z0-9_]/g, '');
  if (raw.length < 3) return res.json({ available: false, reason: 'too short' });
  const exists = db.prepare('SELECT 1 FROM users WHERE username = ?').get(raw);
  res.json({ available: !exists });
});

// ---------- auth ----------
app.post('/api/register', async (req, res) => {
  const { username, displayName, password, email } = req.body || {};
  const clean = String(username || '').toLowerCase().replace(/[^a-z0-9_]/g, '');
  if (clean.length < 3) return res.status(400).json({ error: 'username must be 3+ chars' });
  if (!password || String(password).length < 6) return res.status(400).json({ error: 'password must be 6+ chars' });
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(clean)) return res.status(409).json({ error: 'username taken' });
  const hash = await bcrypt.hash(String(password), 10);
  const hue = Math.floor(Math.random() * 360);
  const display = String(displayName || clean).trim().slice(0, 40) || clean;
  const emailClean = email ? String(email).trim().slice(0, 120) : null;
  const info = db.prepare('INSERT INTO users (username, display_name, email, password_hash, avatar_hue, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(clean, display, emailClean, hash, hue, Date.now());
  db.prepare('INSERT INTO user_settings (user_id) VALUES (?)').run(info.lastInsertRowid);
  setAuthCookie(res, signToken(info.lastInsertRowid), true);
  res.json(serializeUser(db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid)));
});

app.post('/api/login', async (req, res) => {
  const { username, password, remember } = req.body || {};
  const clean = String(username || '').toLowerCase().trim();
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(clean);
  if (!user) return res.status(401).json({ error: 'invalid credentials' });
  const ok = await bcrypt.compare(String(password || ''), user.password_hash);
  if (!ok) return res.status(401).json({ error: 'invalid credentials' });
  setAuthCookie(res, signToken(user.id), remember !== false);
  res.json(serializeUser(user));
});

app.post('/api/logout', (req, res) => {
  res.clearCookie('sable_token', { path: '/' });
  res.json({ ok: true });
});

// ---------- profile + settings ----------
app.get('/api/me', authMiddleware, (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.userId);
  if (!u) return res.status(401).json({ error: 'not found' });
  const settings = db.prepare('SELECT * FROM user_settings WHERE user_id = ?').get(req.userId) || {};
  res.json({ ...serializeUser(u), settings });
});

app.patch('/api/me', authMiddleware, async (req, res) => {
  const { displayName, bio, status, statusEmoji, statuses, avatarHue, username, email } = req.body || {};
  const sets = [], vals = [];
  if (displayName !== undefined) { const v = String(displayName).trim().slice(0, 40); if (!v) return res.status(400).json({ error: 'display name cannot be empty' }); sets.push('display_name = ?'); vals.push(v); }
  if (bio !== undefined) { sets.push('bio = ?'); vals.push(String(bio).slice(0, 500)); }
  if (status !== undefined) { sets.push('status = ?'); vals.push(String(status).slice(0, 100)); }
  if (statusEmoji !== undefined) { sets.push('status_emoji = ?'); vals.push(String(statusEmoji).slice(0, 8)); }
  if (statuses !== undefined) {
    if (!Array.isArray(statuses)) return res.status(400).json({ error: 'statuses must be an array' });
    const clean = statuses.slice(0, 10).map(s => ({
      emoji: String(s?.emoji || '').slice(0, 8),
      text: String(s?.text || '').slice(0, 100),
    })).filter(s => s.emoji || s.text);
    sets.push('statuses = ?'); vals.push(JSON.stringify(clean));
  }
  if (avatarHue !== undefined) { sets.push('avatar_hue = ?'); vals.push(Math.max(0, Math.min(359, Number(avatarHue) || 0))); }
  if (email !== undefined) { sets.push('email = ?'); vals.push(email ? String(email).trim().slice(0, 120) : null); }
  if (username !== undefined) {
    const clean = String(username).toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (clean.length < 3) return res.status(400).json({ error: 'username must be 3+ chars' });
    const current = db.prepare('SELECT username FROM users WHERE id = ?').get(req.userId).username;
    if (clean !== current) {
      if (db.prepare('SELECT 1 FROM users WHERE username = ? AND id != ?').get(clean, req.userId)) return res.status(409).json({ error: 'username taken' });
      sets.push('username = ?'); vals.push(clean);
    }
  }
  if (!sets.length) return res.json(serializeUser(db.prepare('SELECT * FROM users WHERE id = ?').get(req.userId)));
  vals.push(req.userId);
  db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  res.json(serializeUser(db.prepare('SELECT * FROM users WHERE id = ?').get(req.userId)));
});

app.post('/api/me/avatar', authMiddleware, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'no file' });
  db.prepare('UPDATE users SET avatar_key = ? WHERE id = ?').run(req.file.filename, req.userId);
  res.json({ avatarKey: req.file.filename, avatarUrl: `/api/avatar/${req.file.filename}` });
});

app.delete('/api/me/avatar', authMiddleware, (req, res) => {
  db.prepare('UPDATE users SET avatar_key = NULL WHERE id = ?').run(req.userId);
  res.json({ ok: true });
});

app.get('/api/avatar/:key', authMiddleware, (req, res) => {
  const key = req.params.key;
  if (!/^[a-f0-9]{32}(\.[\w.-]{1,10})?$/i.test(key)) return res.status(400).json({ error: 'bad key' });
  const filepath = path.join(UPLOAD_DIR, key);
  if (!fs.existsSync(filepath)) return res.status(404).json({ error: 'not found' });
  res.sendFile(filepath);
});

app.patch('/api/me/settings', authMiddleware, (req, res) => {
  const fields = ['theme', 'accent_color', 'font_size', 'notification_preview', 'read_receipts',
    'typing_indicators', 'last_seen_visibility', 'dnd', 'compact_mode', 'notification_sound', 'browser_notifications'];
  const sets = [], vals = [];
  for (const f of fields) if (req.body[f] !== undefined) { sets.push(`${f} = ?`); vals.push(req.body[f]); }
  if (sets.length) { vals.push(req.userId); db.prepare(`UPDATE user_settings SET ${sets.join(', ')} WHERE user_id = ?`).run(...vals); }
  res.json(db.prepare('SELECT * FROM user_settings WHERE user_id = ?').get(req.userId));
});

// ---------- users ----------
app.get('/api/users', authMiddleware, (req, res) => {
  const rows = db.prepare('SELECT id, username, display_name, avatar_hue, avatar_key, bio, status, status_emoji, statuses, last_seen_at FROM users WHERE id != ? ORDER BY display_name').all(req.userId);
  res.json(rows.map(u => ({
    id: u.id, username: u.username, displayName: u.display_name,
    avatarHue: u.avatar_hue, avatarKey: u.avatar_key || null,
    bio: u.bio || '', status: u.status || '', statusEmoji: u.status_emoji || '',
    statuses: parseStatuses(u.statuses),
    lastSeenAt: canSeeLastSeen(req.userId, u.id) ? (u.last_seen_at || null) : null,
  })));
});

app.get('/api/users/:id', authMiddleware, (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(req.params.id));
  if (!u) return res.status(404).json({ error: 'not found' });
  res.json(serializeUser(u));
});

// ---------- contacts ----------
app.get('/api/contacts', authMiddleware, (req, res) => {
  const rows = db.prepare(`
    SELECT c.contact_user_id, c.is_favorite, c.created_at, u.username, u.display_name, u.avatar_hue, u.avatar_key, u.status_emoji, u.status
    FROM contacts c JOIN users u ON u.id = c.contact_user_id
    WHERE c.user_id = ? ORDER BY c.is_favorite DESC, u.display_name
  `).all(req.userId);
  res.json(rows.map(r => ({
    id: r.contact_user_id, username: r.username, displayName: r.display_name,
    avatarHue: r.avatar_hue, avatarKey: r.avatar_key || null,
    statusEmoji: r.status_emoji || '', status: r.status || '',
    isFavorite: !!r.is_favorite, addedAt: r.created_at,
  })));
});

app.get('/api/contacts/recent', authMiddleware, (req, res) => {
  const rows = db.prepare(`
    SELECT DISTINCT u.id, u.username, u.display_name, u.avatar_hue, u.avatar_key, MAX(m.created_at) AS last_ts
    FROM messages m
    JOIN users u ON (u.id = m.sender_id)
    WHERE m.sender_id != ? AND m.conversation_id IN (SELECT conversation_id FROM conversation_members WHERE user_id = ?)
    GROUP BY u.id ORDER BY last_ts DESC LIMIT 5
  `).all(req.userId, req.userId);
  res.json(rows.map(r => ({
    id: r.id, username: r.username, displayName: r.display_name,
    avatarHue: r.avatar_hue, avatarKey: r.avatar_key || null,
  })));
});

app.post('/api/contacts', authMiddleware, (req, res) => {
  const target = Number(req.body?.userId);
  if (!target || target === req.userId) return res.status(400).json({ error: 'bad userId' });
  if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(target)) return res.status(404).json({ error: 'user not found' });
  db.prepare('INSERT OR IGNORE INTO contacts (user_id, contact_user_id, is_favorite, created_at) VALUES (?, ?, 0, ?)').run(req.userId, target, Date.now());
  res.json({ ok: true });
});

app.patch('/api/contacts/:userId', authMiddleware, (req, res) => {
  const target = Number(req.params.userId);
  const fav = req.body?.isFavorite ? 1 : 0;
  db.prepare('UPDATE contacts SET is_favorite = ? WHERE user_id = ? AND contact_user_id = ?').run(fav, req.userId, target);
  res.json({ ok: true });
});

app.delete('/api/contacts/:userId', authMiddleware, (req, res) => {
  db.prepare('DELETE FROM contacts WHERE user_id = ? AND contact_user_id = ?').run(req.userId, Number(req.params.userId));
  res.json({ ok: true });
});

// ---------- conversations ----------
app.get('/api/conversations', authMiddleware, (req, res) => {
  const rows = db.prepare(`
    SELECT c.* FROM conversations c
    JOIN conversation_members cm ON cm.conversation_id = c.id
    WHERE cm.user_id = ?
  `).all(req.userId);
  const convos = rows.map(c => serializeConversation(c, req.userId));
  convos.sort((a, b) => b.lastAt - a.lastAt);
  res.json(convos);
});

app.post('/api/conversations', authMiddleware, (req, res) => {
  const { type, userId, title, userIds } = req.body || {};
  if (type === 'dm') {
    if (!userId) return res.status(400).json({ error: 'userId required' });
    const other = Number(userId);
    if (other === req.userId) return res.status(400).json({ error: 'cannot DM yourself' });
    if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(other)) return res.status(404).json({ error: 'user not found' });
    const existing = db.prepare(`
      SELECT c.* FROM conversations c
      JOIN conversation_members cm1 ON cm1.conversation_id = c.id AND cm1.user_id = ?
      JOIN conversation_members cm2 ON cm2.conversation_id = c.id AND cm2.user_id = ?
      WHERE c.type = 'dm' LIMIT 1
    `).get(req.userId, other);
    if (existing) return res.json(serializeConversation(existing, req.userId));
    if (isBlockedPair(req.userId, other)) return res.status(403).json({ error: 'blocked' });
    const now = Date.now();
    const cid = Number(db.prepare('INSERT INTO conversations (type, created_by, created_at) VALUES (?, ?, ?)').run('dm', req.userId, now).lastInsertRowid);
    db.prepare('INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)').run(cid, req.userId, 'owner', now);
    db.prepare('INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)').run(cid, other, 'member', now);
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(cid);
    for (const uid of [req.userId, other]) io.to(`user:${uid}`).emit('conversation:new', serializeConversation(conv, uid));
    return res.json(serializeConversation(conv, req.userId));
  }
  if (type === 'group') {
    const cleanTitle = String(title || '').trim().slice(0, 80);
    if (!cleanTitle) return res.status(400).json({ error: 'group title required' });
    const ids = Array.isArray(userIds) ? userIds.map(Number).filter(n => Number.isFinite(n) && n !== req.userId) : [];
    const unique = [...new Set(ids)];
    if (!unique.length) return res.status(400).json({ error: 'at least one other member required' });
    for (const id of unique) if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(id)) return res.status(404).json({ error: `user ${id} not found` });
    const now = Date.now();
    const hue = Math.floor(Math.random() * 360);
    const cid = Number(db.prepare('INSERT INTO conversations (type, title, avatar_hue, created_by, created_at) VALUES (?, ?, ?, ?, ?)').run('group', cleanTitle, hue, req.userId, now).lastInsertRowid);
    db.prepare('INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)').run(cid, req.userId, 'owner', now);
    for (const id of unique) db.prepare('INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)').run(cid, id, 'member', now);
    const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(cid);
    for (const uid of [req.userId, ...unique]) io.to(`user:${uid}`).emit('conversation:new', serializeConversation(conv, uid));
    return res.json(serializeConversation(conv, req.userId));
  }
  res.status(400).json({ error: 'unknown type' });
});

app.get('/api/conversations/:id', authMiddleware, (req, res) => {
  const cid = Number(req.params.id);
  try { requireMember(cid, req.userId); } catch (e) { return res.status(e.status || 403).json({ error: e.message }); }
  const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(cid);
  if (!conv) return res.status(404).json({ error: 'not found' });
  res.json(serializeConversation(conv, req.userId));
});

app.patch('/api/conversations/:id', authMiddleware, (req, res) => {
  const cid = Number(req.params.id);
  const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(cid);
  if (!conv) return res.status(404).json({ error: 'not found' });
  const { pinned, archived, muted, title, description, disappearingTtl } = req.body || {};
  if (pinned !== undefined || archived !== undefined || muted !== undefined) {
    const sets = [], vals = [];
    if (pinned !== undefined) { sets.push('pinned = ?'); vals.push(pinned ? 1 : 0); }
    if (archived !== undefined) { sets.push('archived = ?'); vals.push(archived ? 1 : 0); }
    if (muted !== undefined) { sets.push('muted = ?'); vals.push(muted ? 1 : 0); }
    vals.push(cid, req.userId);
    db.prepare(`UPDATE conversation_members SET ${sets.join(', ')} WHERE conversation_id = ? AND user_id = ?`).run(...vals);
  }
  if (title !== undefined || description !== undefined || disappearingTtl !== undefined) {
    if (conv.type !== 'group' && disappearingTtl === undefined) return res.status(400).json({ error: 'only groups have title/description' });
    if (title !== undefined || description !== undefined) {
      try { requireAdmin(cid, req.userId); } catch (e) { return res.status(e.status || 403).json({ error: e.message }); }
    }
    const sets = [], vals = [];
    if (title !== undefined) { const v = String(title).trim().slice(0, 80); if (!v) return res.status(400).json({ error: 'title empty' }); sets.push('title = ?'); vals.push(v); }
    if (description !== undefined) { sets.push('description = ?'); vals.push(String(description).slice(0, 500)); }
    if (disappearingTtl !== undefined) { sets.push('disappearing_ttl = ?'); vals.push(Math.max(0, Number(disappearingTtl) || 0)); }
    vals.push(cid);
    db.prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }
  const updated = db.prepare('SELECT * FROM conversations WHERE id = ?').get(cid);
  const members = db.prepare('SELECT user_id FROM conversation_members WHERE conversation_id = ?').all(cid);
  for (const m of members) io.to(`user:${m.user_id}`).emit('conversation:update', serializeConversation(updated, m.user_id));
  res.json(serializeConversation(updated, req.userId));
});

app.post('/api/conversations/:id/avatar', authMiddleware, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'no file' });
  const cid = Number(req.params.id);
  const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(cid);
  if (!conv) return res.status(404).json({ error: 'not found' });
  if (conv.type !== 'group') return res.status(400).json({ error: 'not a group' });
  try { requireAdmin(cid, req.userId); } catch (e) { return res.status(e.status || 403).json({ error: e.message }); }
  db.prepare('UPDATE conversations SET avatar_key = ? WHERE id = ?').run(req.file.filename, cid);
  const updated = db.prepare('SELECT * FROM conversations WHERE id = ?').get(cid);
  const members = db.prepare('SELECT user_id FROM conversation_members WHERE conversation_id = ?').all(cid);
  for (const m of members) io.to(`user:${m.user_id}`).emit('conversation:update', serializeConversation(updated, m.user_id));
  res.json({ avatarKey: req.file.filename, avatarUrl: `/api/avatar/${req.file.filename}` });
});

app.delete('/api/conversations/:id/avatar', authMiddleware, (req, res) => {
  const cid = Number(req.params.id);
  const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(cid);
  if (!conv) return res.status(404).json({ error: 'not found' });
  if (conv.type !== 'group') return res.status(400).json({ error: 'not a group' });
  try { requireAdmin(cid, req.userId); } catch (e) { return res.status(e.status || 403).json({ error: e.message }); }
  db.prepare('UPDATE conversations SET avatar_key = NULL WHERE id = ?').run(cid);
  const updated = db.prepare('SELECT * FROM conversations WHERE id = ?').get(cid);
  const members = db.prepare('SELECT user_id FROM conversation_members WHERE conversation_id = ?').all(cid);
  for (const m of members) io.to(`user:${m.user_id}`).emit('conversation:update', serializeConversation(updated, m.user_id));
  res.json({ ok: true });
});

app.post('/api/conversations/:id/mark-unread', authMiddleware, (req, res) => {
  const cid = Number(req.params.id);
  try { requireMember(cid, req.userId); } catch (e) { return res.status(e.status || 403).json({ error: e.message }); }
  const lastMsg = db.prepare('SELECT created_at FROM messages WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1').get(cid);
  const ts = lastMsg ? lastMsg.created_at - 1 : Date.now();
  db.prepare('UPDATE conversation_members SET last_read_at = ? WHERE conversation_id = ? AND user_id = ?').run(ts, cid, req.userId);
  res.json({ ok: true });
});

app.delete('/api/conversations/:id', authMiddleware, (req, res) => {
  const cid = Number(req.params.id);
  const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(cid);
  if (!conv) return res.status(404).json({ error: 'not found' });
  let member;
  try { member = requireMember(cid, req.userId); } catch (e) { return res.status(e.status || 403).json({ error: e.message }); }
  const otherMembers = db.prepare('SELECT user_id, role FROM conversation_members WHERE conversation_id = ? AND user_id != ?').all(cid, req.userId);
  if (conv.type === 'group' && otherMembers.length > 0) {
    if (member.role === 'owner' && req.query.hard === '1') {
      db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(cid);
      db.prepare('DELETE FROM conversation_members WHERE conversation_id = ?').run(cid);
      db.prepare('DELETE FROM conversations WHERE id = ?').run(cid);
      for (const m of otherMembers) io.to(`user:${m.user_id}`).emit('conversation:removed', { id: cid });
      return res.json({ ok: true, deleted: true });
    }
    db.prepare('DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?').run(cid, req.userId);
    if (member.role === 'owner' && otherMembers.length > 0) {
      const nextOwner = otherMembers.sort((a, b) => a.user_id - b.user_id)[0];
      db.prepare('UPDATE conversation_members SET role = ? WHERE conversation_id = ? AND user_id = ?').run('owner', cid, nextOwner.user_id);
    }
    io.to(`user:${req.userId}`).emit('conversation:removed', { id: cid });
    const updatedConv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(cid);
    for (const m of otherMembers) io.to(`user:${m.user_id}`).emit('conversation:update', serializeConversation(updatedConv, m.user_id));
    return res.json({ ok: true, deleted: false });
  }
  db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(cid);
  db.prepare('DELETE FROM conversation_members WHERE conversation_id = ?').run(cid);
  db.prepare('DELETE FROM conversations WHERE id = ?').run(cid);
  for (const m of otherMembers) io.to(`user:${m.user_id}`).emit('conversation:removed', { id: cid });
  io.to(`user:${req.userId}`).emit('conversation:removed', { id: cid });
  res.json({ ok: true, deleted: true });
});

// ---------- members ----------
app.post('/api/conversations/:id/members', authMiddleware, (req, res) => {
  const cid = Number(req.params.id);
  const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(cid);
  if (!conv) return res.status(404).json({ error: 'not found' });
  if (conv.type !== 'group') return res.status(400).json({ error: 'not a group' });
  try { requireAdmin(cid, req.userId); } catch (e) { return res.status(e.status || 403).json({ error: e.message }); }
  const ids = Array.isArray(req.body?.userIds) ? req.body.userIds.map(Number).filter(Boolean) : [];
  const added = [];
  for (const uid of ids) {
    if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(uid)) continue;
    if (db.prepare('SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?').get(cid, uid)) continue;
    db.prepare('INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)').run(cid, uid, 'member', Date.now());
    added.push(uid);
    io.to(`user:${uid}`).emit('conversation:new', serializeConversation(conv, uid));
  }
  const members = db.prepare('SELECT user_id FROM conversation_members WHERE conversation_id = ?').all(cid);
  for (const m of members) io.to(`user:${m.user_id}`).emit('conversation:update', serializeConversation(conv, m.user_id));
  res.json({ added });
});

app.delete('/api/conversations/:id/members/:userId', authMiddleware, (req, res) => {
  const cid = Number(req.params.id);
  const target = Number(req.params.userId);
  const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(cid);
  if (!conv) return res.status(404).json({ error: 'not found' });
  if (target !== req.userId) { try { requireAdmin(cid, req.userId); } catch (e) { return res.status(e.status || 403).json({ error: e.message }); } }
  const member = getMember(cid, target);
  if (!member) return res.status(404).json({ error: 'not a member' });
  if (member.role === 'owner' && target !== req.userId) return res.status(400).json({ error: 'cannot remove owner' });
  db.prepare('DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?').run(cid, target);
  io.to(`user:${target}`).emit('conversation:removed', { id: cid });
  const members = db.prepare('SELECT user_id FROM conversation_members WHERE conversation_id = ?').all(cid);
  for (const m of members) io.to(`user:${m.user_id}`).emit('conversation:update', serializeConversation(conv, m.user_id));
  res.json({ ok: true });
});

app.patch('/api/conversations/:id/members/:userId', authMiddleware, (req, res) => {
  const cid = Number(req.params.id);
  const target = Number(req.params.userId);
  const { role } = req.body || {};
  if (!['admin', 'member'].includes(role)) return res.status(400).json({ error: 'invalid role' });
  const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(cid);
  if (!conv || conv.type !== 'group') return res.status(400).json({ error: 'not a group' });
  try { requireAdmin(cid, req.userId); } catch (e) { return res.status(e.status || 403).json({ error: e.message }); }
  db.prepare('UPDATE conversation_members SET role = ? WHERE conversation_id = ? AND user_id = ?').run(role, cid, target);
  const members = db.prepare('SELECT user_id FROM conversation_members WHERE conversation_id = ?').all(cid);
  for (const m of members) io.to(`user:${m.user_id}`).emit('conversation:update', serializeConversation(conv, m.user_id));
  res.json({ ok: true });
});

// ---------- messages ----------
app.get('/api/conversations/:id/messages', authMiddleware, (req, res) => {
  const cid = Number(req.params.id);
  let member;
  try { member = requireMember(cid, req.userId); } catch (e) { return res.status(e.status || 403).json({ error: e.message }); }
  const rows = db.prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC').all(cid);
  const full = loadMessagesFull(rows, req.userId);

  const prevReadAt = member.last_read_at || 0;
  const now = Date.now();
  const unread = rows.filter(m => m.sender_id !== req.userId);
  for (const m of unread) db.prepare('INSERT OR IGNORE INTO message_reads (message_id, user_id, read_at) VALUES (?, ?, ?)').run(m.id, req.userId, now);
  db.prepare('UPDATE conversation_members SET last_read_at = ? WHERE conversation_id = ? AND user_id = ?').run(now, cid, req.userId);

  if (unread.length) {
    for (const m of unread) {
      if (receiptsVisible(m.sender_id, req.userId)) {
        io.to(`user:${m.sender_id}`).emit('message:read', {
          conversationId: cid, userId: req.userId, upTo: now, messageIds: [m.id],
        });
      }
    }
  }
  res.json({ messages: full, previousReadAt: prevReadAt });
});

app.patch('/api/messages/:id', authMiddleware, (req, res) => {
  const mid = Number(req.params.id);
  const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(mid);
  if (!msg) return res.status(404).json({ error: 'not found' });
  if (msg.sender_id !== req.userId) return res.status(403).json({ error: 'not your message' });
  if (msg.deleted_at) return res.status(400).json({ error: 'deleted' });
  try { requireMember(msg.conversation_id, req.userId); } catch (e) { return res.status(e.status || 403).json({ error: e.message }); }
  const body = String(req.body?.body ?? '').slice(0, 4000);
  if (!body) return res.status(400).json({ error: 'empty body' });
  db.prepare('UPDATE messages SET body = ?, edited_at = ? WHERE id = ?').run(body, Date.now(), mid);
  const updated = db.prepare('SELECT * FROM messages WHERE id = ?').get(mid);
  const [full] = loadMessagesFull([updated], req.userId);
  emitToConversation(msg.conversation_id, 'message:edit', { id: mid, conversationId: msg.conversation_id, body, editedAt: updated.edited_at });
  res.json(full);
});

app.delete('/api/messages/:id', authMiddleware, (req, res) => {
  const mid = Number(req.params.id);
  const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(mid);
  if (!msg) return res.status(404).json({ error: 'not found' });
  if (msg.sender_id !== req.userId) return res.status(403).json({ error: 'not your message' });
  db.prepare('UPDATE messages SET deleted_at = ? WHERE id = ?').run(Date.now(), mid);
  emitToConversation(msg.conversation_id, 'message:delete', { id: mid, conversationId: msg.conversation_id });
  res.json({ ok: true });
});

// ---------- reactions / pins / saved / forward ----------
app.post('/api/messages/:id/reactions', authMiddleware, (req, res) => {
  const mid = Number(req.params.id);
  const emoji = String(req.body?.emoji || '').slice(0, 16);
  if (!emoji) return res.status(400).json({ error: 'emoji required' });
  const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(mid);
  if (!msg || msg.deleted_at) return res.status(404).json({ error: 'not found' });
  try { requireMember(msg.conversation_id, req.userId); } catch (e) { return res.status(e.status || 403).json({ error: e.message }); }
  db.prepare('INSERT OR IGNORE INTO reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)').run(mid, req.userId, emoji, Date.now());
  const rows = db.prepare('SELECT emoji, user_id FROM reactions WHERE message_id = ?').all(mid);
  const members = db.prepare('SELECT user_id FROM conversation_members WHERE conversation_id = ?').all(msg.conversation_id);
  for (const m of members) io.to(`user:${m.user_id}`).emit('message:reaction', { messageId: mid, conversationId: msg.conversation_id, reactions: groupReactions(rows, m.user_id) });
  res.json({ ok: true });
});

app.delete('/api/messages/:id/reactions/:emoji', authMiddleware, (req, res) => {
  const mid = Number(req.params.id);
  const emoji = req.params.emoji;
  const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(mid);
  if (!msg) return res.status(404).json({ error: 'not found' });
  try { requireMember(msg.conversation_id, req.userId); } catch (e) { return res.status(e.status || 403).json({ error: e.message }); }
  db.prepare('DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?').run(mid, req.userId, emoji);
  const rows = db.prepare('SELECT emoji, user_id FROM reactions WHERE message_id = ?').all(mid);
  const members = db.prepare('SELECT user_id FROM conversation_members WHERE conversation_id = ?').all(msg.conversation_id);
  for (const m of members) io.to(`user:${m.user_id}`).emit('message:reaction', { messageId: mid, conversationId: msg.conversation_id, reactions: groupReactions(rows, m.user_id) });
  res.json({ ok: true });
});

app.post('/api/messages/:id/pin', authMiddleware, (req, res) => {
  const mid = Number(req.params.id);
  const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(mid);
  if (!msg || msg.deleted_at) return res.status(404).json({ error: 'not found' });
  try { requireMember(msg.conversation_id, req.userId); } catch (e) { return res.status(e.status || 403).json({ error: e.message }); }
  db.prepare('INSERT OR REPLACE INTO message_pins (message_id, conversation_id, pinned_by, pinned_at) VALUES (?, ?, ?, ?)').run(mid, msg.conversation_id, req.userId, Date.now());
  emitToConversation(msg.conversation_id, 'message:pin', { messageId: mid, conversationId: msg.conversation_id, pinned: true });
  res.json({ ok: true });
});

app.delete('/api/messages/:id/pin', authMiddleware, (req, res) => {
  const mid = Number(req.params.id);
  const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(mid);
  if (!msg) return res.status(404).json({ error: 'not found' });
  try { requireMember(msg.conversation_id, req.userId); } catch (e) { return res.status(e.status || 403).json({ error: e.message }); }
  db.prepare('DELETE FROM message_pins WHERE message_id = ?').run(mid);
  emitToConversation(msg.conversation_id, 'message:pin', { messageId: mid, conversationId: msg.conversation_id, pinned: false });
  res.json({ ok: true });
});

app.get('/api/conversations/:id/pins', authMiddleware, (req, res) => {
  const cid = Number(req.params.id);
  try { requireMember(cid, req.userId); } catch (e) { return res.status(e.status || 403).json({ error: e.message }); }
  const rows = db.prepare('SELECT m.* FROM message_pins mp JOIN messages m ON m.id = mp.message_id WHERE mp.conversation_id = ? ORDER BY mp.pinned_at DESC').all(cid);
  res.json(loadMessagesFull(rows, req.userId));
});

app.post('/api/messages/:id/save', authMiddleware, (req, res) => {
  const mid = Number(req.params.id);
  const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(mid);
  if (!msg) return res.status(404).json({ error: 'not found' });
  try { requireMember(msg.conversation_id, req.userId); } catch (e) { return res.status(e.status || 403).json({ error: e.message }); }
  db.prepare('INSERT OR IGNORE INTO saved_messages (user_id, message_id, saved_at) VALUES (?, ?, ?)').run(req.userId, mid, Date.now());
  res.json({ ok: true });
});

app.delete('/api/messages/:id/save', authMiddleware, (req, res) => {
  db.prepare('DELETE FROM saved_messages WHERE user_id = ? AND message_id = ?').run(req.userId, Number(req.params.id));
  res.json({ ok: true });
});

app.get('/api/saved', authMiddleware, (req, res) => {
  const rows = db.prepare('SELECT m.* FROM saved_messages sm JOIN messages m ON m.id = sm.message_id WHERE sm.user_id = ? AND m.deleted_at IS NULL ORDER BY sm.saved_at DESC LIMIT 200').all(req.userId);
  res.json(loadMessagesFull(rows, req.userId));
});

app.post('/api/messages/:id/forward', authMiddleware, (req, res) => {
  const mid = Number(req.params.id);
  const target = Number(req.body?.toConversationId);
  const src = db.prepare('SELECT * FROM messages WHERE id = ?').get(mid);
  if (!src || src.deleted_at) return res.status(404).json({ error: 'not found' });
  try { requireMember(src.conversation_id, req.userId); } catch (e) { return res.status(e.status || 403).json({ error: e.message }); }
  try { requireMember(target, req.userId); } catch { return res.status(403).json({ error: 'not a member of target' }); }
  const now = Date.now();
  const newId = Number(db.prepare('INSERT INTO messages (conversation_id, sender_id, body, forwarded_from_id, created_at) VALUES (?, ?, ?, ?, ?)').run(target, req.userId, src.body, src.id, now).lastInsertRowid);
  const atts = db.prepare('SELECT * FROM attachments WHERE message_id = ?').all(mid);
  for (const a of atts) {
    const newKey = crypto.randomBytes(16).toString('hex') + path.extname(a.storage_key);
    try {
      fs.copyFileSync(path.join(UPLOAD_DIR, a.storage_key), path.join(UPLOAD_DIR, newKey));
      db.prepare('INSERT INTO attachments (message_id, uploaded_by, kind, filename, mime, size, storage_key, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(newId, req.userId, a.kind, a.filename, a.mime, a.size, newKey, a.duration_ms, now);
    } catch {}
  }
  const newMsg = db.prepare('SELECT * FROM messages WHERE id = ?').get(newId);
  const members = db.prepare('SELECT user_id FROM conversation_members WHERE conversation_id = ?').all(target);
  for (const m of members) {
    const [full] = loadMessagesFull([newMsg], m.user_id);
    io.to(`user:${m.user_id}`).emit('message:new', full);
  }
  res.json({ ok: true, id: newId });
});

// ---------- uploads ----------
app.post('/api/upload', authMiddleware, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'no file' });
  const kind = detectKind(req.file.mimetype);
  const info = db.prepare('INSERT INTO attachments (uploaded_by, kind, filename, mime, size, storage_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(req.userId, kind, req.file.originalname || 'file', req.file.mimetype || 'application/octet-stream', req.file.size, req.file.filename, Date.now());
  res.json({
    id: Number(info.lastInsertRowid), kind,
    filename: req.file.originalname || 'file',
    mime: req.file.mimetype || 'application/octet-stream',
    size: req.file.size, url: `/api/files/${req.file.filename}`,
  });
});

app.get('/api/files/:key', authMiddleware, (req, res) => {
  const key = req.params.key;
  if (!/^[a-f0-9]{32}(\.[\w.-]{1,10})?$/i.test(key)) return res.status(400).json({ error: 'bad key' });
  const filepath = path.join(UPLOAD_DIR, key);
  if (!fs.existsSync(filepath)) return res.status(404).json({ error: 'not found' });
  const att = db.prepare('SELECT * FROM attachments WHERE storage_key = ?').get(key);
  if (!att) return res.status(404).json({ error: 'not found' });
  res.setHeader('Content-Type', att.mime);
  const inline = att.kind === 'image' || att.kind === 'video' || att.kind === 'audio';
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${att.filename.replace(/"/g, '')}"`);
  res.sendFile(filepath);
});

app.get('/api/conversations/:id/media', authMiddleware, (req, res) => {
  const cid = Number(req.params.id);
  try { requireMember(cid, req.userId); } catch (e) { return res.status(e.status || 403).json({ error: e.message }); }
  const rows = db.prepare(`SELECT a.*, m.created_at as msg_created FROM attachments a JOIN messages m ON m.id = a.message_id WHERE m.conversation_id = ? AND m.deleted_at IS NULL ORDER BY a.created_at DESC LIMIT 200`).all(cid);
  res.json(rows.map(a => ({
    id: a.id, kind: a.kind, filename: a.filename, mime: a.mime, size: a.size,
    url: `/api/files/${a.storage_key}`, durationMs: a.duration_ms, createdAt: a.created_at,
  })));
});

// ---------- search ----------
app.get('/api/search/messages', authMiddleware, (req, res) => {
  const q = String(req.query.q || '').trim();
  const convFilter = req.query.conversationId ? Number(req.query.conversationId) : null;
  const senderFilter = req.query.senderId ? Number(req.query.senderId) : null;
  const kindFilter = req.query.kind ? String(req.query.kind) : null;
  const beforeTs = req.query.before ? Number(req.query.before) : null;
  const afterTs = req.query.after ? Number(req.query.after) : null;
  if (!q && !senderFilter && !kindFilter) return res.json([]);
  let sql = `SELECT m.*, c.type as conv_type, c.title as conv_title, c.avatar_hue as conv_hue FROM messages m JOIN conversation_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id = ? JOIN conversations c ON c.id = m.conversation_id WHERE m.deleted_at IS NULL`;
  const params = [req.userId];
  if (q) { sql += " AND m.body LIKE ? ESCAPE '\\'"; params.push(`%${q.replace(/[%_]/g, ch => '\\' + ch)}%`); }
  if (convFilter) { sql += ' AND m.conversation_id = ?'; params.push(convFilter); }
  if (senderFilter) { sql += ' AND m.sender_id = ?'; params.push(senderFilter); }
  if (beforeTs) { sql += ' AND m.created_at < ?'; params.push(beforeTs); }
  if (afterTs) { sql += ' AND m.created_at > ?'; params.push(afterTs); }
  if (kindFilter) { sql += ` AND EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id AND a.kind = ?)`; params.push(kindFilter); }
  sql += ' ORDER BY m.created_at DESC LIMIT 100';
  const rows = db.prepare(sql).all(...params);
  const full = loadMessagesFull(rows, req.userId);
  res.json(full.map((m, i) => ({ ...m, convType: rows[i].conv_type, convTitle: rows[i].conv_title, convHue: rows[i].conv_hue })));
});

// ---------- blocks ----------
app.get('/api/blocks', authMiddleware, (req, res) => {
  const rows = db.prepare(`SELECT b.blocked_id, u.username, u.display_name, u.avatar_hue, b.created_at FROM blocks b JOIN users u ON u.id = b.blocked_id WHERE b.blocker_id = ? ORDER BY b.created_at DESC`).all(req.userId);
  res.json(rows.map(r => ({ userId: r.blocked_id, username: r.username, displayName: r.display_name, avatarHue: r.avatar_hue, blockedAt: r.created_at })));
});
app.post('/api/blocks', authMiddleware, (req, res) => {
  const target = Number(req.body?.userId);
  if (!target || target === req.userId) return res.status(400).json({ error: 'bad userId' });
  db.prepare('INSERT OR IGNORE INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)').run(req.userId, target, Date.now());
  res.json({ ok: true });
});
app.delete('/api/blocks/:userId', authMiddleware, (req, res) => {
  db.prepare('DELETE FROM blocks WHERE blocker_id = ? AND blocked_id = ?').run(req.userId, Number(req.params.userId));
  res.json({ ok: true });
});

// ---------- stories ----------
app.get('/api/stories', authMiddleware, (req, res) => {
  db.prepare('DELETE FROM stories WHERE expires_at < ?').run(Date.now());
  const rows = db.prepare(`SELECT s.*, u.username, u.display_name, u.avatar_hue, u.avatar_key FROM stories s JOIN users u ON u.id = s.author_id WHERE s.expires_at > ? ORDER BY s.created_at ASC`).all(Date.now());
  const grouped = new Map();
  for (const r of rows) {
    if (!grouped.has(r.author_id)) {
      grouped.set(r.author_id, { author: { id: r.author_id, username: r.username, displayName: r.display_name, avatarHue: r.avatar_hue, avatarKey: r.avatar_key || null }, stories: [] });
    }
    const viewCount = db.prepare('SELECT COUNT(*) AS c FROM story_views WHERE story_id = ?').get(r.id).c;
    const myView = db.prepare('SELECT 1 FROM story_views WHERE story_id = ? AND viewer_id = ?').get(r.id, req.userId);
    const myReaction = db.prepare('SELECT emoji FROM story_reactions WHERE story_id = ? AND user_id = ?').get(r.id, req.userId);
    const reactions = db.prepare('SELECT emoji, COUNT(*) AS c FROM story_reactions WHERE story_id = ? GROUP BY emoji').all(r.id);
    grouped.get(r.author_id).stories.push({
      id: r.id, kind: r.kind,
      url: r.storage_key ? `/api/story-files/${r.storage_key}` : null,
      text: r.text_content, backgroundHue: r.background_hue,
      caption: r.caption || '', createdAt: r.created_at, expiresAt: r.expires_at,
      viewed: !!myView, viewCount,
      myReaction: myReaction?.emoji || null,
      reactions: reactions.map(x => ({ emoji: x.emoji, count: x.c })),
    });
  }
  const out = [...grouped.values()].sort((a, b) => {
    if (a.author.id === req.userId) return -1;
    if (b.author.id === req.userId) return 1;
    return Math.max(...b.stories.map(s => s.createdAt)) - Math.max(...a.stories.map(s => s.createdAt));
  });
  res.json(out);
});

app.post('/api/stories', authMiddleware, upload.single('file'), (req, res) => {
  const kind = req.body?.kind || (req.file ? detectKind(req.file.mimetype) : 'text');
  const caption = String(req.body?.caption || '').slice(0, 200);
  const textContent = String(req.body?.text || '').slice(0, 500);
  const backgroundHue = Number(req.body?.backgroundHue || 200);
  const now = Date.now(), expiresAt = now + 24 * 60 * 60 * 1000;
  if (kind === 'text') {
    if (!textContent.trim()) return res.status(400).json({ error: 'text required' });
    const id = Number(db.prepare('INSERT INTO stories (author_id, kind, text_content, background_hue, caption, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(req.userId, 'text', textContent, backgroundHue, caption, now, expiresAt).lastInsertRowid);
    io.emit('story:new', { authorId: req.userId });
    return res.json({ id });
  }
  if (!req.file) return res.status(400).json({ error: 'file required' });
  const storyKind = kind === 'video' ? 'video' : 'image';
  const id = Number(db.prepare('INSERT INTO stories (author_id, kind, storage_key, caption, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)').run(req.userId, storyKind, req.file.filename, caption, now, expiresAt).lastInsertRowid);
  io.emit('story:new', { authorId: req.userId });
  res.json({ id });
});

app.get('/api/story-files/:key', authMiddleware, (req, res) => {
  const key = req.params.key;
  if (!/^[a-f0-9]{32}(\.[\w.-]{1,10})?$/i.test(key)) return res.status(400).json({ error: 'bad key' });
  const filepath = path.join(UPLOAD_DIR, key);
  if (!fs.existsSync(filepath)) return res.status(404).json({ error: 'not found' });
  res.sendFile(filepath);
});

app.post('/api/stories/:id/view', authMiddleware, (req, res) => {
  const id = Number(req.params.id);
  const story = db.prepare('SELECT * FROM stories WHERE id = ?').get(id);
  if (!story) return res.status(404).json({ error: 'not found' });
  db.prepare('INSERT OR IGNORE INTO story_views (story_id, viewer_id, viewed_at) VALUES (?, ?, ?)').run(id, req.userId, Date.now());
  if (story.author_id !== req.userId) io.to(`user:${story.author_id}`).emit('story:view', { storyId: id, viewerId: req.userId });
  res.json({ ok: true });
});

app.get('/api/stories/:id/viewers', authMiddleware, (req, res) => {
  const id = Number(req.params.id);
  const story = db.prepare('SELECT * FROM stories WHERE id = ?').get(id);
  if (!story) return res.status(404).json({ error: 'not found' });
  if (story.author_id !== req.userId) return res.status(403).json({ error: 'not your story' });
  const rows = db.prepare('SELECT v.viewer_id, v.viewed_at, u.username, u.display_name, u.avatar_hue FROM story_views v JOIN users u ON u.id = v.viewer_id WHERE v.story_id = ? ORDER BY v.viewed_at DESC').all(id);
  res.json(rows.map(r => ({ userId: r.viewer_id, username: r.username, displayName: r.display_name, avatarHue: r.avatar_hue, viewedAt: r.viewed_at })));
});

app.post('/api/stories/:id/react', authMiddleware, (req, res) => {
  const id = Number(req.params.id);
  const emoji = String(req.body?.emoji || '').slice(0, 16);
  if (!emoji) return res.status(400).json({ error: 'emoji required' });
  const story = db.prepare('SELECT * FROM stories WHERE id = ?').get(id);
  if (!story) return res.status(404).json({ error: 'not found' });
  db.prepare('INSERT OR REPLACE INTO story_reactions (story_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)').run(id, req.userId, emoji, Date.now());
  if (story.author_id !== req.userId) io.to(`user:${story.author_id}`).emit('story:reaction', { storyId: id, userId: req.userId, emoji });
  res.json({ ok: true });
});

app.delete('/api/stories/:id/react', authMiddleware, (req, res) => {
  db.prepare('DELETE FROM story_reactions WHERE story_id = ? AND user_id = ?').run(Number(req.params.id), req.userId);
  res.json({ ok: true });
});

app.delete('/api/stories/:id', authMiddleware, (req, res) => {
  const id = Number(req.params.id);
  const story = db.prepare('SELECT * FROM stories WHERE id = ?').get(id);
  if (!story) return res.status(404).json({ error: 'not found' });
  if (story.author_id !== req.userId) return res.status(403).json({ error: 'not your story' });
  if (story.storage_key) { try { fs.unlinkSync(path.join(UPLOAD_DIR, story.storage_key)); } catch {} }
  db.prepare('DELETE FROM story_views WHERE story_id = ?').run(id);
  db.prepare('DELETE FROM story_reactions WHERE story_id = ?').run(id);
  db.prepare('DELETE FROM stories WHERE id = ?').run(id);
  io.emit('story:delete', { storyId: id, authorId: req.userId });
  res.json({ ok: true });
});

app.post('/api/stories/:id/reply', authMiddleware, (req, res) => {
  const id = Number(req.params.id);
  const body = String(req.body?.body || '').trim().slice(0, 500);
  if (!body) return res.status(400).json({ error: 'body required' });
  const story = db.prepare('SELECT * FROM stories WHERE id = ?').get(id);
  if (!story) return res.status(404).json({ error: 'not found' });
  if (story.author_id === req.userId) return res.status(400).json({ error: 'cannot reply to own story' });
  let conv = db.prepare(`SELECT c.* FROM conversations c JOIN conversation_members cm1 ON cm1.conversation_id = c.id AND cm1.user_id = ? JOIN conversation_members cm2 ON cm2.conversation_id = c.id AND cm2.user_id = ? WHERE c.type = 'dm' LIMIT 1`).get(req.userId, story.author_id);
  if (!conv) {
    const now = Date.now();
    const cid = Number(db.prepare('INSERT INTO conversations (type, created_by, created_at) VALUES (?, ?, ?)').run('dm', req.userId, now).lastInsertRowid);
    db.prepare('INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)').run(cid, req.userId, 'owner', now);
    db.prepare('INSERT INTO conversation_members (conversation_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)').run(cid, story.author_id, 'member', now);
    conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(cid);
    for (const uid of [req.userId, story.author_id]) io.to(`user:${uid}`).emit('conversation:new', serializeConversation(conv, uid));
  }
  const now = Date.now();
  const newId = Number(db.prepare('INSERT INTO messages (conversation_id, sender_id, body, reply_to_story_id, created_at) VALUES (?, ?, ?, ?, ?)').run(conv.id, req.userId, body, id, now).lastInsertRowid);
  const msgRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(newId);
  const members = db.prepare('SELECT user_id FROM conversation_members WHERE conversation_id = ?').all(conv.id);
  for (const m of members) {
    const [full] = loadMessagesFull([msgRow], m.user_id);
    io.to(`user:${m.user_id}`).emit('message:new', full);
  }
  res.json({ ok: true, messageId: newId, conversationId: conv.id });
});

// ---------- push ----------
app.get('/api/push/public-key', (req, res) => { res.json({ publicKey: VAPID_PUBLIC || null }); });
app.post('/api/push/subscribe', authMiddleware, (req, res) => {
  const sub = req.body?.subscription;
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) return res.status(400).json({ error: 'invalid subscription' });
  db.prepare('INSERT OR REPLACE INTO push_subscriptions (user_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)').run(req.userId, sub.endpoint, sub.keys.p256dh, sub.keys.auth, Date.now());
  res.json({ ok: true });
});
app.post('/api/push/unsubscribe', authMiddleware, (req, res) => {
  const endpoint = req.body?.endpoint;
  if (endpoint) db.prepare('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?').run(req.userId, endpoint);
  res.json({ ok: true });
});

async function sendPushToUser(userId, title, body, data) {
  if (!PUSH_ENABLED) return;
  const subs = db.prepare('SELECT * FROM push_subscriptions WHERE user_id = ?').all(userId);
  for (const sub of subs) {
    const subscription = { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } };
    try {
      await webpush.sendNotification(subscription, JSON.stringify({ title, body, data }), { TTL: 60 });
    } catch (err) {
      if (err.statusCode === 404 || err.statusCode === 410) db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(sub.id);
    }
  }
}

// ---------- disappearing cron ----------
setInterval(() => {
  const now = Date.now();
  const convs = db.prepare('SELECT id, disappearing_ttl FROM conversations WHERE disappearing_ttl > 0').all();
  for (const c of convs) {
    const cutoff = now - c.disappearing_ttl * 1000;
    const expired = db.prepare('SELECT id FROM messages WHERE conversation_id = ? AND created_at < ? AND deleted_at IS NULL').all(c.id, cutoff);
    if (!expired.length) continue;
    for (const e of expired) {
      db.prepare('DELETE FROM messages WHERE id = ?').run(e.id);
      db.prepare('DELETE FROM message_reads WHERE message_id = ?').run(e.id);
      db.prepare('DELETE FROM reactions WHERE message_id = ?').run(e.id);
      db.prepare('DELETE FROM message_pins WHERE message_id = ?').run(e.id);
    }
    emitToConversation(c.id, 'message:delete', { ids: expired.map(e => e.id), conversationId: c.id, disappeared: true });
  }
}, 60000);

// ---------- socket ----------
function parseCookieHeader(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

io.use((socket, next) => {
  const cookies = parseCookieHeader(socket.handshake.headers.cookie);
  const token = cookies.sable_token;
  if (!token) return next(new Error('unauthenticated'));
  try { socket.userId = jwt.verify(token, JWT_SECRET).uid; next(); }
  catch { next(new Error('invalid token')); }
});

const online = new Map();

io.on('connection', (socket) => {
  const uid = socket.userId;
  socket.join(`user:${uid}`);
  if (!online.has(uid)) online.set(uid, new Set());
  online.get(uid).add(socket.id);
  io.emit('presence', { userId: uid, online: true });

  const lastSeenRows = db.prepare('SELECT id, last_seen_at FROM users WHERE last_seen_at IS NOT NULL').all();
  const lastSeenMap = {};
  for (const r of lastSeenRows) {
    if (online.has(r.id)) continue;
    if (!canSeeLastSeen(uid, r.id)) continue;
    lastSeenMap[r.id] = r.last_seen_at;
  }
  socket.emit('presence:init', { online: [...online.keys()], lastSeen: lastSeenMap });

  const undelivered = db.prepare(`
    SELECT m.id, m.sender_id, m.conversation_id FROM messages m
    JOIN conversation_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id = ?
    WHERE m.delivered_at IS NULL AND m.sender_id != ?
  `).all(uid, uid);
  if (undelivered.length) {
    const now = Date.now();
    for (const m of undelivered) {
      db.prepare('UPDATE messages SET delivered_at = ? WHERE id = ?').run(now, m.id);
      io.to(`user:${m.sender_id}`).emit('message:delivered', { messageId: m.id, conversationId: m.conversation_id, deliveredAt: now });
    }
  }

  socket.on('message:send', (payload, ack) => {
    try {
      const { conversationId, body, replyToId, attachmentIds, tempId } = payload || {};
      const cid = Number(conversationId);
      if (!cid) { ack?.({ ok: false, error: 'bad conversationId' }); return; }
      if (!getMember(cid, uid)) { ack?.({ ok: false, error: 'not a member' }); return; }
      const text = String(body || '').slice(0, 4000);
      const attIds = Array.isArray(attachmentIds) ? attachmentIds.map(Number).filter(Boolean) : [];
      if (!text.trim() && !attIds.length) { ack?.({ ok: false, error: 'empty' }); return; }
      const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(cid);
      if (conv?.type === 'dm') {
        const other = db.prepare('SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id != ?').get(cid, uid);
        if (other && isBlockedBy(other.user_id, uid)) { ack?.({ ok: false, error: 'blocked' }); return; }
      }
      const now = Date.now();
      const recipients = db.prepare('SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id != ?').all(cid, uid);
      const anyOnline = recipients.some(r => online.has(r.user_id));
      const deliveredAt = anyOnline ? now : null;
      const newId = Number(db.prepare('INSERT INTO messages (conversation_id, sender_id, body, reply_to_id, created_at, delivered_at) VALUES (?, ?, ?, ?, ?, ?)').run(cid, uid, text, replyToId || null, now, deliveredAt).lastInsertRowid);
      for (const attId of attIds) db.prepare('UPDATE attachments SET message_id = ? WHERE id = ? AND uploaded_by = ? AND message_id IS NULL').run(newId, attId, uid);
      db.prepare('UPDATE conversation_members SET last_read_at = ? WHERE conversation_id = ? AND user_id = ?').run(now, cid, uid);
      const msgRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(newId);
      const members = db.prepare('SELECT user_id FROM conversation_members WHERE conversation_id = ?').all(cid);
      for (const m of members) {
        const [full] = loadMessagesFull([msgRow], m.user_id);
        const out = m.user_id === uid ? { ...full, tempId } : full;
        io.to(`user:${m.user_id}`).emit('message:new', out);
        if (m.user_id !== uid && !online.has(m.user_id)) {
          const sender = db.prepare('SELECT display_name FROM users WHERE id = ?').get(uid);
          const preview = getSetting(m.user_id, 'notification_preview', 1) ? text.slice(0, 100) : '';
          sendPushToUser(m.user_id, sender.display_name || 'New message', preview || '(new message)', { conversationId: cid, messageId: newId }).catch(() => {});
        }
      }
      ack?.({ ok: true, id: newId });
    } catch (err) { ack?.({ ok: false, error: err.message }); }
  });

  socket.on('message:delivered', ({ messageId }) => {
    const mid = Number(messageId);
    const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(mid);
    if (!msg || msg.delivered_at) return;
    if (msg.sender_id === uid) return;
    if (!getMember(msg.conversation_id, uid)) return;
    const now = Date.now();
    db.prepare('UPDATE messages SET delivered_at = ? WHERE id = ?').run(now, mid);
    io.to(`user:${msg.sender_id}`).emit('message:delivered', { messageId: mid, conversationId: msg.conversation_id, deliveredAt: now });
  });

  socket.on('message:read', ({ conversationId }) => {
    const cid = Number(conversationId);
    if (!cid) return;
    if (!getMember(cid, uid)) return;
    const now = Date.now();
    const msgs = db.prepare('SELECT id, sender_id FROM messages WHERE conversation_id = ? AND sender_id != ?').all(cid, uid);
    for (const m of msgs) db.prepare('INSERT OR IGNORE INTO message_reads (message_id, user_id, read_at) VALUES (?, ?, ?)').run(m.id, uid, now);
    db.prepare('UPDATE conversation_members SET last_read_at = ? WHERE conversation_id = ? AND user_id = ?').run(now, cid, uid);
    const senderIds = [...new Set(msgs.map(m => m.sender_id))];
    for (const sid of senderIds) {
      if (receiptsVisible(sid, uid)) {
        io.to(`user:${sid}`).emit('message:read', { conversationId: cid, userId: uid, upTo: now, messageIds: msgs.filter(m => m.sender_id === sid).map(m => m.id) });
      }
    }
  });

  socket.on('typing', ({ conversationId, isTyping }) => {
    const cid = Number(conversationId);
    if (!cid) return;
    if (!getMember(cid, uid)) return;
    emitToConversation(cid, 'typing', { conversationId: cid, userId: uid, isTyping: !!isTyping }, uid);
  });

  socket.on('disconnect', () => {
    const set = online.get(uid);
    if (!set) return;
    set.delete(socket.id);
    if (set.size === 0) {
      online.delete(uid);
      db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(Date.now(), uid);
      io.emit('presence', { userId: uid, online: false, lastSeenAt: Date.now() });
    }
  });
});

server.listen(PORT, () => {
  console.log(`SABLE listening on http://localhost:${PORT}`);
});