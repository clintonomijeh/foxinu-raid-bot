'use strict';
/*
 * FOX INU RAID BOT + TELEGRAM MINI APP
 * - Zero npm dependencies (Node 18+).
 * - Webhook mode on hosts with a public URL (Render etc.), long polling otherwise.
 * - Serves the Mini App (public/index.html) and its JSON API from the same server.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ======================================================================
// CONFIG
// ======================================================================
const TOKEN = process.env.BOT_TOKEN;
if (!TOKEN) {
  console.error('BOT_TOKEN is missing. Set it before starting the bot.');
  process.exit(1);
}
const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
const API_BASE = (process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '');
const MINIAPP_SHORTNAME = (process.env.MINIAPP_SHORTNAME || '').replace(/^\/+|\/+$/g, '');
const USE_POLLING = process.env.USE_POLLING === '1' || !PUBLIC_URL;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const BRAND = process.env.BRAND || 'FOX INU';

const DEFAULT_DURATION_MIN = 120;
const DEFAULT_TARGETS = { like: 100, retweet: 50, reply: 50, follow: 50 };
const MIN_DURATION_MIN = 5;
const MAX_DURATION_MIN = 24 * 60;
const PING_COOLDOWN_MS = 5 * 60 * 1000;
const FINAL_CALL_MS = 15 * 60 * 1000;
const EDIT_MIN_GAP_MS = 3000;
const EDIT_REFRESH_MS = 5 * 60 * 1000;
const HISTORY_KEEP = 30;
const MAX_SCHEDULED_PER_CHAT = 10;
const SCHEDULE_MAX_AHEAD_MS = 14 * 24 * 60 * 60 * 1000;
const SCHEDULE_MIN_LEAD_MS = 30 * 1000;
const SCHEDULE_HEADSUP_MS = 10 * 60 * 1000;
const SCHEDULE_GRACE_MS = 15 * 60 * 1000;
const DM_MAX_RECIPIENTS = 500;
const FEED_KEEP = 30;
const ROLE_TTL_MS = 5 * 60 * 1000;
const ROLE_TTL_NEG_MS = 30 * 1000;
const ALLOWED_UPDATES = ['message', 'callback_query', 'my_chat_member'];

const ACTIONS = ['like', 'retweet', 'reply', 'follow'];
const META = {
  like: { emoji: '❤️', label: 'Like', plural: 'Likes' },
  retweet: { emoji: '🔁', label: 'Retweet', plural: 'Retweets' },
  reply: { emoji: '💬', label: 'Comment', plural: 'Comments' },
  follow: { emoji: '👤', label: 'Follow', plural: 'Follows' }
};

const HOOK_ID = crypto.createHash('sha256').update(TOKEN).digest('hex').slice(0, 32);
const HOOK_SECRET = crypto.createHmac('sha256', 'raid-hook').update(TOKEN).digest('hex').slice(0, 48);
const HOOK_PATH = `/telegram/${HOOK_ID}`;

let BOT_USERNAME = '';
let stopping = false;

// ======================================================================
// SMALL HELPERS
// ======================================================================
class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

function fmtLeft(ms) {
  if (ms <= 0) return '0m';
  const m = Math.ceil(ms / 60000);
  const h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60}m` : `${m}m`;
}

function displayName(u) {
  let n = u.first_name || u.username || String(u.id);
  if (u.first_name && u.last_name) n += ' ' + u.last_name[0] + '.';
  return n.slice(0, 28);
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

// ======================================================================
// TELEGRAM BOT API CLIENT (plain fetch)
// ======================================================================
class TgError extends Error {
  constructor(method, json, status) {
    super(`${method}: ${(json && json.description) || 'HTTP ' + status}`);
    this.code = (json && json.error_code) || status;
    this.description = (json && json.description) || '';
    this.retryAfter = json && json.parameters && json.parameters.retry_after;
  }
}

async function tg(method, params = {}, { timeoutMs = 20000, retries = 2 } = {}) {
  for (let attempt = 0; ; attempt++) {
    let res, json;
    try {
      res = await fetch(`${API_BASE}/bot${TOKEN}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(timeoutMs)
      });
      json = await res.json().catch(() => null);
    } catch (e) {
      if (attempt < retries) { await sleep(500 * (attempt + 1)); continue; }
      throw new Error(`${method}: network error (${e.name})`);
    }
    if (json && json.ok) return json.result;
    const err = new TgError(method, json, res.status);
    if (err.code === 429 && err.retryAfter && err.retryAfter <= 10 && attempt < retries) {
      await sleep(err.retryAfter * 1000 + 200);
      continue;
    }
    throw err;
  }
}

// ======================================================================
// STORAGE (one JSON file, atomic + debounced writes)
// ======================================================================
// db.chats[chatId] = { id, title, type, username, seen, removed, totalRaids, totalRaiders }
// db.raids[raidId] = see startRaid()
const DB_FILE = path.join(DATA_DIR, 'raidbot.json');
let db = { chats: {}, raids: {}, users: {}, scheduled: {} };

function loadDb() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(DB_FILE)) {
      const p = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      db.chats = p.chats || {};
      db.raids = p.raids || {};
      db.users = p.users || {};
      db.scheduled = p.scheduled || {};
    }
  } catch (e) {
    console.error('Could not read database, starting fresh:', e.message);
  }
}

let saveTimer = null;
function writeDbNow() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DB_FILE);
  } catch (e) {
    console.error('Database save failed:', e.message);
  }
}
function saveDb() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; writeDbNow(); }, 500);
}
function flushDb() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  writeDbNow();
}

// ======================================================================
// TWEET LINKS
// ======================================================================
const TWEET_HOSTS = new Set(['x.com', 'twitter.com', 'fxtwitter.com', 'vxtwitter.com', 'fixupx.com', 'fixvx.com']);

function parseTweetLink(input) {
  let s = String(input || '').trim().replace(/[)\].,;!?]+$/, '');
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  let u;
  try { u = new URL(s); } catch (e) { return null; }
  const host = u.hostname.toLowerCase().replace(/^(www\.|mobile\.|m\.)/, '');
  if (!TWEET_HOSTS.has(host)) return null;
  const m = u.pathname.match(/^\/(?:([A-Za-z0-9_]{1,15})|i\/web)\/status(?:es)?\/(\d{5,25})/);
  if (!m) return null;
  const username = m[1] && m[1] !== 'i' ? m[1] : null;
  const tweetId = m[2];
  return { username, tweetId, link: `https://x.com/${username || 'i'}/status/${tweetId}` };
}

function intentUrls(raid) {
  const id = raid.tweetId;
  const urls = {
    like: `https://x.com/intent/like?tweet_id=${id}`,
    retweet: `https://x.com/intent/retweet?tweet_id=${id}`,
    reply: `https://x.com/intent/post?in_reply_to=${id}`
  };
  if (raid.username) urls.follow = `https://x.com/intent/follow?screen_name=${raid.username}`;
  return urls;
}

// ======================================================================
// RAID ENGINE
// ======================================================================
function cleanDuration(v, dflt = DEFAULT_DURATION_MIN) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n > 0 ? clamp(n, MIN_DURATION_MIN, MAX_DURATION_MIN) : dflt;
}
function cleanTargets(input, base = DEFAULT_TARGETS) {
  const out = {};
  for (const a of ACTIONS) {
    const has = input && input[a] !== undefined && input[a] !== null && input[a] !== '';
    const n = has ? Number(input[a]) : base[a];
    out[a] = Number.isFinite(n) ? clamp(Math.round(n), 0, 100000) : base[a];
  }
  return out;
}
const cleanNote = (v) => String(v || '').trim().slice(0, 300);
function cleanTemplates(v) {
  const arr = Array.isArray(v) ? v : String(v || '').split('\n');
  return arr.map((t) => String(t).trim().slice(0, 240)).filter(Boolean).slice(0, 10);
}
function settingsOf(chat) {
  const s = (chat && chat.settings) || {};
  return {
    durationMin: cleanDuration(s.durationMin),
    pin: s.pin !== false,
    autoRemindMin: s.autoRemindMin ? clamp(Math.round(Number(s.autoRemindMin)) || 0, 10, 240) : 0,
    targets: cleanTargets(s.targets || {})
  };
}
function sanitizeForm(body, base) {
  return {
    durationMin: cleanDuration(body.durationMin, base.durationMin),
    targets: cleanTargets(body.targets || {}, base.targets),
    note: cleanNote(body.note),
    templates: cleanTemplates(body.templates),
    pin: body.pin !== false
  };
}
const chatTitle = (chatId) => { const c = db.chats[String(chatId)]; return c ? c.title : 'your group'; };
const allTargetsReached = (raid) => { const c = counts(raid); return enabledActions(raid).every((a) => c[a] >= raid.targets[a]); };

const runtime = new Map();        // raidId -> { dirty, lastEdit }
const startingRaid = new Set();   // chatIds with a raid being posted right now
const rt = (id) => { if (!runtime.has(id)) runtime.set(id, { dirty: false, lastEdit: Date.now() }); return runtime.get(id); };

const activeRaidFor = (chatId) =>
  Object.values(db.raids).find((r) => r.chatId === chatId && r.status === 'active') || null;

const enabledActions = (raid) => ACTIONS.filter((a) => raid.targets[a] > 0 && (a !== 'follow' || raid.username));

function counts(raid) {
  const c = { like: 0, retweet: 0, reply: 0, follow: 0 };
  for (const p of Object.values(raid.participants)) for (const a of ACTIONS) if (p.a[a]) c[a]++;
  return c;
}
const isDone = (raid, p) => enabledActions(raid).every((a) => p.a[a]);
const doneCount = (raid) => Object.values(raid.participants).filter((p) => isDone(raid, p)).length;
const joinedCount = (raid) => Object.values(raid.participants).filter((p) => Object.keys(p.a).length).length;

function newRaidId() {
  for (;;) {
    const id = crypto.randomBytes(4).toString('hex');
    if (!db.raids[id]) return id;
  }
}

function appLink(param) {
  if (!BOT_USERNAME) return null;
  const base = MINIAPP_SHORTNAME ? `https://t.me/${BOT_USERNAME}/${MINIAPP_SHORTNAME}` : `https://t.me/${BOT_USERNAME}`;
  return `${base}?startapp=${encodeURIComponent(param)}`;
}
const chatParam = (chatId) => 'c' + String(chatId).replace('-', 'n');

function bar(n, t) {
  const f = clamp(Math.round((10 * n) / t), 0, 10);
  return '▓'.repeat(f) + '░'.repeat(10 - f);
}

function renderRaidText(raid) {
  const active = raid.status === 'active';
  const c = counts(raid);
  const done = doneCount(raid);
  const joined = joinedCount(raid);
  let t = active
    ? `🚨 <b>NEW RAID - ${esc(BRAND)} TO THE MOON</b> 🚨\n\n`
    : `🏁 <b>RAID CLOSED - ${esc(BRAND)}</b> 🏁\n\n`;
  t += raid.username
    ? `🐦 Tweet by <a href="https://x.com/${raid.username}">@${raid.username}</a>\n`
    : '🐦 Tweet on X\n';
  t += `${esc(raid.link)}\n\n`;
  if (raid.note) t += `📝 <i>${esc(raid.note)}</i>\n\n`;
  t += '📊 <b>Progress</b>\n';
  for (const a of enabledActions(raid)) {
    t += `${META[a].emoji} ${META[a].plural}  ${bar(c[a], raid.targets[a])} ${c[a]}/${raid.targets[a]}\n`;
  }
  t += `\n🦊 <b>${done}</b> raider${done === 1 ? '' : 's'} completed all actions`;
  if (joined > done) t += ` (${joined} joined)`;
  t += '\n';
  if (active) {
    t += `⏳ Ends in ${fmtLeft(raid.endsAt - Date.now())}\n\n`;
    t += 'Tap the buttons, then press ✅ I Raided.\n📱 Open the Raid App for comment ideas.\n\n';
    t += '🌕 <b>RUNWAY IS CLEAR - TO THE MOON!</b>';
  } else {
    t += '\n🌕 <b>TO THE MOON!</b>';
  }
  return t;
}

function raidKeyboard(raid) {
  if (raid.status !== 'active') return { inline_keyboard: [] };
  const urls = intentUrls(raid);
  const btns = enabledActions(raid).map((a) => ({ text: `${META[a].emoji} ${META[a].label}`, url: urls[a] }));
  const rows = [];
  for (let i = 0; i < btns.length; i += 2) rows.push(btns.slice(i, i + 2));
  const done = doneCount(raid);
  rows.push([{ text: `✅ I Raided${done ? ` • ${done}` : ''}`, callback_data: `d:${raid.id}` }]);
  const app = appLink('r' + raid.id);
  if (app) rows.push([{ text: '📱 Open Raid App', url: app }]);
  return { inline_keyboard: rows };
}

const previewOpts = (raid) => ({ url: raid.link, prefer_small_media: true });

async function editRaidMessage(raid) {
  const r = rt(raid.id);
  r.lastEdit = Date.now();
  r.dirty = false;
  try {
    await tg('editMessageText', {
      chat_id: raid.chatId,
      message_id: raid.messageId,
      text: renderRaidText(raid),
      parse_mode: 'HTML',
      reply_markup: raidKeyboard(raid),
      link_preview_options: previewOpts(raid)
    });
  } catch (e) {
    if (!/not modified/i.test(e.description || e.message)) console.warn('edit raid message failed:', e.message);
  }
}

async function startRaid(chatId, creator, opts) {
  if (startingRaid.has(chatId)) throw new HttpError(409, 'A raid is already being posted, try again in a moment.');
  startingRaid.add(chatId);
  try {
    if (activeRaidFor(chatId)) throw new HttpError(409, 'A raid is already running in this group. End it first.');
    const parsed = parseTweetLink(opts.link);
    if (!parsed) throw new HttpError(400, 'That is not a valid X (Twitter) post link. Use a link like https://x.com/username/status/123...');

    const durationMin = cleanDuration(opts.durationMin);
    const targets = cleanTargets(opts.targets);
    if (!parsed.username) targets.follow = 0;
    if (!ACTIONS.some((a) => targets[a] > 0)) throw new HttpError(400, 'Set at least one target above 0.');
    const templates = cleanTemplates(opts.templates);

    const now = Date.now();
    const raid = {
      id: newRaidId(),
      chatId,
      messageId: null,
      status: 'active',
      link: parsed.link,
      tweetId: parsed.tweetId,
      username: parsed.username,
      createdBy: creator,
      createdAt: now,
      endsAt: now + durationMin * 60000,
      durationMin,
      targets,
      note: cleanNote(opts.note),
      templates,
      participants: {},
      feed: [],
      blocked: {},
      lastPingAt: 0,
      finalCallSent: false,
      pinned: false
    };

    let sent;
    try {
      sent = await tg('sendMessage', {
        chat_id: chatId,
        text: renderRaidText(raid),
        parse_mode: 'HTML',
        reply_markup: raidKeyboard(raid),
        link_preview_options: previewOpts(raid)
      });
    } catch (e) {
      console.error('Could not post raid:', e.message);
      throw new HttpError(502, "The bot couldn't post in that group. Make sure it is still a member and allowed to send messages.");
    }
    raid.messageId = sent.message_id;
    db.raids[raid.id] = raid;
    rt(raid.id);
    saveDb();

    if (opts.pin !== false) {
      try {
        await tg('pinChatMessage', { chat_id: chatId, message_id: raid.messageId });
        raid.pinned = true;
      } catch (e) {
        console.warn('Pin failed (give the bot the "Pin messages" admin right):', e.message);
      }
    }
    notifyRaidStart(raid);
    return raid;
  } finally {
    startingRaid.delete(chatId);
  }
}

function pruneHistory(chatId) {
  const ended = Object.values(db.raids)
    .filter((r) => r.chatId === chatId && r.status === 'ended')
    .sort((a, b) => b.endedAt - a.endedAt);
  for (const r of ended.slice(HISTORY_KEEP)) { delete db.raids[r.id]; runtime.delete(r.id); }
}

async function endRaid(raid, reason = 'manual', { silent = false } = {}) {
  if (raid.status !== 'active') return false;
  raid.status = 'ended';
  raid.endedAt = Date.now();
  raid.endReason = reason;
  const chat = db.chats[raid.chatId];
  if (chat) {
    chat.totalRaids = (chat.totalRaids || 0) + 1;
    chat.totalRaiders = (chat.totalRaiders || 0) + doneCount(raid);
  }
  pruneHistory(raid.chatId);
  saveDb();
  if (silent) return true;

  if (raid.pinned) { try { await tg('unpinChatMessage', { chat_id: raid.chatId, message_id: raid.messageId }); } catch (e) {} }
  await editRaidMessage(raid);
  const c = counts(raid);
  const done = doneCount(raid);
  const headline = reason === 'expired' ? '⏰ Raid time is up!' : '✅ Raid closed!';
  const parts = enabledActions(raid).map((a) => `${META[a].emoji} ${c[a]}`).join(' · ');
  try {
    await tg('sendMessage', {
      chat_id: raid.chatId,
      text: `${headline}\n🦊 ${done} raider${done === 1 ? '' : 's'} completed all actions.\n${parts}\n\n🌕 TO THE MOON!`,
      reply_parameters: { message_id: raid.messageId, allow_sending_without_reply: true }
    });
  } catch (e) {}
  return true;
}

function extendRaid(raid, minutes) {
  if (raid.status !== 'active') throw new HttpError(409, 'This raid is already over.');
  const m = clamp(Math.round(Number(minutes) || 30), 5, 240);
  const maxEnd = raid.createdAt + MAX_DURATION_MIN * 60000;
  raid.endsAt = Math.min(raid.endsAt + m * 60000, maxEnd);
  if (raid.endsAt - Date.now() > FINAL_CALL_MS) raid.finalCallSent = false;
  rt(raid.id).dirty = true;
  saveDb();
  return raid;
}

async function sendReminder(raid, kind) {
  const c = counts(raid);
  const lines = enabledActions(raid).map((a) => `${META[a].emoji} ${c[a]}/${raid.targets[a]}`).join('  ');
  const head = kind === 'final' ? '⏰ <b>LAST CALL!</b> Raid ends soon' : `📣 <b>${esc(BRAND)} RAID IS LIVE!</b>`;
  try {
    await tg('sendMessage', {
      chat_id: raid.chatId,
      text: `${head}\n⏳ Ends in ${fmtLeft(raid.endsAt - Date.now())}\n${lines}\n\nTap below to join 👇`,
      parse_mode: 'HTML',
      reply_markup: raidKeyboard(raid),
      reply_parameters: { message_id: raid.messageId, allow_sending_without_reply: true },
      link_preview_options: { is_disabled: true }
    });
  } catch (e) {
    console.warn('reminder failed:', e.message);
  }
}

async function pingRaid(raid) {
  if (raid.status !== 'active') throw new HttpError(409, 'This raid is already over.');
  const wait = raid.lastPingAt + PING_COOLDOWN_MS - Date.now();
  if (wait > 0) throw new HttpError(429, `Please wait ${fmtLeft(wait)} before pinging again.`);
  raid.lastPingAt = Date.now();
  saveDb();
  await sendReminder(raid, 'ping');
}

function pushFeed(raid, name, kind) {
  raid.feed = raid.feed || [];
  raid.feed.push({ t: Date.now(), n: name, k: kind });
  if (raid.feed.length > FEED_KEEP) raid.feed.splice(0, raid.feed.length - FEED_KEEP);
}

function rememberUser(user, chatId) {
  const k = String(user.id);
  const now = Date.now();
  let u = db.users[k];
  if (!u) {
    u = db.users[k] = { id: user.id, name: displayName(user), notify: false, canDm: undefined, raidsJoined: 0, groups: {} };
    saveDb();
  }
  if (u.name !== displayName(user)) { u.name = displayName(user); saveDb(); }
  if (chatId !== undefined && chatId !== null && (!u.groups[chatId] || now - u.groups[chatId] > 6 * 3600 * 1000)) {
    u.groups[chatId] = now;
    saveDb();
  }
  return u;
}
const meInfo = (u) => ({ raidsJoined: u.raidsJoined || 0, notify: !!u.notify, canDm: u.canDm === true });

function ensureParticipant(raid, user) {
  const k = String(user.id);
  if (!raid.participants[k]) raid.participants[k] = { n: displayName(user), a: {}, t: Date.now() };
  raid.participants[k].n = displayName(user);
  return raid.participants[k];
}

function assertCanJoin(raid, user) {
  if (raid.status !== 'active') throw new HttpError(409, 'This raid is over.');
  if (raid.blocked && raid.blocked[String(user.id)]) throw new HttpError(403, 'An admin removed you from this raid.');
}

function markCompleted(raid, p, user) {
  if (p.c) return;
  p.c = 1;
  const u = rememberUser(user, raid.chatId);
  u.raidsJoined = (u.raidsJoined || 0) + 1;
  pushFeed(raid, p.n, 'done');
}

function setAction(raid, user, action, value) {
  assertCanJoin(raid, user);
  if (!enabledActions(raid).includes(action)) throw new HttpError(400, 'Unknown action.');
  const k = String(user.id);
  const existed = !!raid.participants[k];
  const p = ensureParticipant(raid, user);
  const wasDone = isDone(raid, p);
  if (value) p.a[action] = 1; else delete p.a[action];
  if (!Object.keys(p.a).length) {
    if (!p.c) delete raid.participants[k];
  } else {
    if (!existed) pushFeed(raid, p.n, 'join');
    if (!wasDone && isDone(raid, p)) markCompleted(raid, p, user);
  }
  rememberUser(user, raid.chatId);
  rt(raid.id).dirty = true;
  saveDb();
}

function markAll(raid, user) {
  assertCanJoin(raid, user);
  const p = ensureParticipant(raid, user);
  const wasDone = isDone(raid, p);
  for (const a of enabledActions(raid)) p.a[a] = 1;
  if (!wasDone) markCompleted(raid, p, user);
  rememberUser(user, raid.chatId);
  rt(raid.id).dirty = true;
  saveDb();
  return wasDone;
}

// ---- private-message reminders (opt-in) ----
const dmQueue = [];
let dmRunning = false;
function queueDm(userId, text, extra = {}) {
  if (dmQueue.length > 2000) return;
  dmQueue.push({ userId, text, extra });
  pumpDm();
}
async function pumpDm() {
  if (dmRunning) return;
  dmRunning = true;
  try {
    while (dmQueue.length) {
      const j = dmQueue.shift();
      try {
        await tg('sendMessage', {
          chat_id: j.userId, text: j.text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...j.extra
        }, { retries: 1 });
      } catch (e) {
        if (e.code === 403 || e.code === 400) {
          const u = db.users[String(j.userId)];
          if (u) { u.canDm = false; u.notify = false; saveDb(); }
        }
      }
      await sleep(60);
    }
  } finally {
    dmRunning = false;
  }
}
function subscribersFor(chatId, exceptId) {
  return Object.values(db.users)
    .filter((u) => u.notify && u.canDm !== false && u.groups && u.groups[chatId] && u.id !== exceptId)
    .slice(0, DM_MAX_RECIPIENTS);
}
function appButton(param, text = '📱 Open Raid App') {
  const l = appLink(param);
  return l ? { reply_markup: { inline_keyboard: [[{ text, url: l }]] } } : {};
}
function notifyRaidStart(raid) {
  const text = `🚨 <b>New raid in ${esc(chatTitle(raid.chatId))}</b>\n🐦 Tweet by ${esc(raid.username || 'X')}\n⏳ ${fmtLeft(raid.endsAt - Date.now())} to join\n\nTap below to raid 👇`;
  for (const u of subscribersFor(raid.chatId, raid.createdBy && raid.createdBy.id)) queueDm(u.id, text, appButton('r' + raid.id));
}
function notifyFinalCall(raid) {
  const text = `⏰ <b>Last call!</b> The raid in ${esc(chatTitle(raid.chatId))} ends in ${fmtLeft(raid.endsAt - Date.now())}.\nYou haven't finished yet 👇`;
  for (const u of subscribersFor(raid.chatId)) {
    const p = raid.participants[String(u.id)];
    if (p && isDone(raid, p)) continue;
    queueDm(u.id, text, appButton('r' + raid.id));
  }
}
async function sendScheduleHeadsUp(s) {
  const left = fmtLeft(s.startAt - Date.now());
  try {
    await tg('sendMessage', {
      chat_id: s.chatId, parse_mode: 'HTML',
      text: `⏰ <b>Raid starting in ${left}!</b>\n🐦 Tweet by ${esc(s.username || 'X')}\nGet ready 🦊`,
      ...appButton(chatParam(s.chatId))
    });
  } catch (e) { console.warn('heads-up failed:', e.message); }
  for (const u of subscribersFor(s.chatId, s.createdBy && s.createdBy.id)) {
    queueDm(u.id, `⏰ A raid in <b>${esc(chatTitle(s.chatId))}</b> starts in ${left}.`, appButton(chatParam(s.chatId)));
  }
}

function editRaid(raid, body) {
  if (raid.status !== 'active') throw new HttpError(409, 'This raid is already over.');
  if (body.note !== undefined) raid.note = cleanNote(body.note);
  if (body.templates !== undefined) raid.templates = cleanTemplates(body.templates);
  if (body.targets) {
    const t = cleanTargets(body.targets, raid.targets);
    if (!raid.username) t.follow = 0;
    if (!ACTIONS.some((a) => t[a] > 0)) throw new HttpError(400, 'Set at least one target above 0.');
    raid.targets = t;
  }
  rt(raid.id).dirty = true;
  saveDb();
}

function removeParticipant(raid, key) {
  if (raid.status !== 'active') throw new HttpError(409, 'This raid is already over.');
  if (!raid.participants[key]) throw new HttpError(404, 'That raider is not in this raid.');
  delete raid.participants[key];
  raid.blocked = raid.blocked || {};
  raid.blocked[key] = 1;
  rt(raid.id).dirty = true;
  saveDb();
}

function reportText(raid) {
  const c = counts(raid);
  const done = doneCount(raid);
  const joined = joinedCount(raid);
  const mins = Math.max(1, Math.round(((raid.endedAt || Date.now()) - raid.createdAt) / 60000));
  let t = `📊 ${BRAND} RAID REPORT\n🐦 ${raid.link}\n⏱ ${fmtLeft(mins * 60000)}${raid.status === 'active' ? ' so far' : ''}\n\n`;
  for (const a of enabledActions(raid)) t += `${META[a].emoji} ${META[a].plural}: ${c[a]}/${raid.targets[a]}\n`;
  t += `\n🦊 ${done} completed all actions (${joined} joined)\n`;
  const names = Object.values(raid.participants).filter((p) => isDone(raid, p)).sort((a, b) => a.t - b.t).map((p) => p.n);
  if (names.length) t += `\nThank you raiders:\n${names.slice(0, 60).join(', ')}${names.length > 60 ? ` +${names.length - 60} more` : ''}\n`;
  return t + '\n🌕 TO THE MOON!';
}

async function postReport(raid) {
  try {
    await tg('sendMessage', {
      chat_id: raid.chatId, text: reportText(raid),
      reply_parameters: { message_id: raid.messageId, allow_sending_without_reply: true },
      link_preview_options: { is_disabled: true }
    });
  } catch (e) {
    throw new HttpError(502, "The bot couldn't post in the group.");
  }
}

// Background loop: expire raids, final call, throttled message refresh.
let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const now = Date.now();
    for (const raid of Object.values(db.raids)) {
      if (raid.status !== 'active') continue;
      try {
        if (now >= raid.endsAt) { await endRaid(raid, 'expired'); continue; }
        if (!raid.finalCallSent && raid.endsAt - now <= FINAL_CALL_MS && raid.endsAt - raid.createdAt >= 30 * 60000) {
          raid.finalCallSent = true;
          saveDb();
          await sendReminder(raid, 'final');
          notifyFinalCall(raid);
        }
        const st = settingsOf(db.chats[String(raid.chatId)]);
        if (st.autoRemindMin > 0) {
          const since = Math.max(raid.lastPingAt || 0, raid.createdAt);
          if (now - since >= st.autoRemindMin * 60000 && raid.endsAt - now > FINAL_CALL_MS + 60000 && !allTargetsReached(raid)) {
            raid.lastPingAt = now;
            saveDb();
            await sendReminder(raid, 'ping');
          }
        }
        const r = rt(raid.id);
        if ((r.dirty && now - r.lastEdit >= EDIT_MIN_GAP_MS) || now - r.lastEdit >= EDIT_REFRESH_MS) await editRaidMessage(raid);
      } catch (e) {
        console.error('tick error:', e.message);
      }
    }
    await tickScheduled(now);
  } finally {
    ticking = false;
  }
}

async function tickScheduled(now) {
  for (const s of Object.values(db.scheduled)) {
    try {
      if (s.status !== 'pending') {
        if (now - (s.doneAt || s.createdAt) > 3 * 24 * 3600 * 1000) { delete db.scheduled[s.id]; saveDb(); }
        continue;
      }
      if (!s.headsUp && s.startAt - now <= SCHEDULE_HEADSUP_MS && s.startAt - s.createdAt > SCHEDULE_HEADSUP_MS + 60000) {
        s.headsUp = true;
        saveDb();
        await sendScheduleHeadsUp(s);
      }
      if (now < s.startAt) continue;
      try {
        await startRaid(s.chatId, s.createdBy, { ...s.opts, link: s.link });
        s.status = 'started';
        s.doneAt = now;
        saveDb();
      } catch (e) {
        if (e instanceof HttpError && e.status === 409 && now - s.startAt < SCHEDULE_GRACE_MS) continue; // another raid still running: wait
        s.status = 'failed';
        s.doneAt = now;
        s.error = e.message;
        saveDb();
        await tg('sendMessage', { chat_id: s.chatId, text: `⚠️ The scheduled raid could not start: ${e.message}` }).catch(() => {});
      }
    } catch (e) {
      console.error('scheduled error:', e.message);
    }
  }
}

// ======================================================================
// MEMBERSHIP / ROLES
// ======================================================================
const roleCache = new Map();
async function getRole(chatId, userId, { fresh = false } = {}) {
  const key = `${chatId}:${userId}`;
  const hit = roleCache.get(key);
  if (!fresh && hit && Date.now() - hit.at < (hit.role ? ROLE_TTL_MS : ROLE_TTL_NEG_MS)) return hit.role;
  let role = null;
  try {
    const m = await tg('getChatMember', { chat_id: chatId, user_id: userId }, { retries: 1 });
    if (m.status === 'creator' || m.status === 'administrator') role = 'admin';
    else if (m.status === 'member' || (m.status === 'restricted' && m.is_member)) role = 'member';
  } catch (e) {
    role = null;
  }
  if (roleCache.size > 5000) roleCache.clear();
  roleCache.set(key, { role, at: Date.now() });
  return role;
}

async function isAdminMsg(msg) {
  if (msg.sender_chat && msg.sender_chat.id === msg.chat.id) return true; // anonymous admin
  if (!msg.from) return false;
  return (await getRole(msg.chat.id, msg.from.id, { fresh: true })) === 'admin';
}

// ======================================================================
// BOT UPDATES
// ======================================================================
const isGroupChat = (chat) => chat.type === 'group' || chat.type === 'supergroup';

function touchChat(chat) {
  const k = String(chat.id);
  let c = db.chats[k];
  if (!c) {
    c = db.chats[k] = { id: chat.id, title: chat.title || String(chat.id), type: chat.type, username: chat.username || null, seen: Date.now(), totalRaids: 0, totalRaiders: 0 };
    saveDb();
  } else if (c.title !== chat.title || c.removed || c.type !== chat.type) {
    c.title = chat.title || c.title;
    c.type = chat.type;
    c.removed = false;
    saveDb();
  }
  if ((c.username || null) !== (chat.username || null)) { c.username = chat.username || null; saveDb(); }
  c.seen = Date.now();
  return c;
}

function parseCommand(msg) {
  const text = msg.text || '';
  if (!text.startsWith('/')) return null;
  const m = text.match(/^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  if (m[2] && BOT_USERNAME && m[2].toLowerCase() !== BOT_USERNAME.toLowerCase()) return null;
  return { cmd: m[1].toLowerCase(), args: (m[3] || '').trim() };
}

function parseRaidArgs(args) {
  let link = null;
  let durationMin = null;
  for (const tok of args.split(/\s+/).filter(Boolean)) {
    const d = tok.match(/^(\d{1,4})(m|h)$/i);
    if (d) { durationMin = Number(d[1]) * (d[2].toLowerCase() === 'h' ? 60 : 1); continue; }
    if (!link && parseTweetLink(tok)) link = tok;
  }
  return link ? { link, durationMin } : null;
}

const send = (chatId, text, extra = {}) => tg('sendMessage', { chat_id: chatId, text, ...extra }).catch((e) => console.warn('send failed:', e.message));

const HELP_ADMIN =
  'Admins:\n' +
  '/raid <x link> [2h|90m] - start a raid\n' +
  '/endraid - close the raid\n' +
  '/extend [minutes] - add time (default 30)\n' +
  '/ping - remind the group (every 5 min)\n' +
  '/app - open the Raid App (schedule raids, presets, settings)\n' +
  '/stats - raid stats';

async function onMessage(msg) {
  const chat = msg.chat;

  if (msg.migrate_to_chat_id) {
    const oldK = String(chat.id), newId = msg.migrate_to_chat_id;
    if (db.chats[oldK]) { db.chats[String(newId)] = { ...db.chats[oldK], id: newId }; delete db.chats[oldK]; }
    for (const r of Object.values(db.raids)) if (r.chatId === chat.id) r.chatId = newId;
    saveDb();
    return;
  }
  if (isGroupChat(chat)) touchChat(chat);
  if (msg.from && !msg.from.is_bot) {
    const u = rememberUser(msg.from, isGroupChat(chat) ? chat.id : undefined);
    if (chat.type === 'private' && u.canDm !== true) { u.canDm = true; saveDb(); }
  }

  const c = parseCommand(msg);
  if (!c) return;
  const group = isGroupChat(chat);

  switch (c.cmd) {
    case 'start':
    case 'help': {
      if (group) return send(chat.id, `🦊 ${BRAND} RAID BOT\n\n${HELP_ADMIN}\n\nMembers: tap the buttons on a raid post, then ✅ I Raided.`);
      const extra = PUBLIC_URL.startsWith('https://')
        ? { reply_markup: { inline_keyboard: [[{ text: '📱 Open Raid Hub', web_app: { url: PUBLIC_URL } }]] } }
        : {};
      return send(chat.id,
        `🦊 ${BRAND} RAID BOT - TO THE MOON\n\n` +
        '1. Add me to your group as admin (Delete + Pin messages).\n' +
        '2. Send /app in the group once so I can list it in the app.\n' +
        '3. Admins start raids with /raid <x link> or from the app.\n\n' + HELP_ADMIN, extra);
    }

    case 'app': {
      if (!group) {
        if (!PUBLIC_URL.startsWith('https://')) return send(chat.id, 'The app is not configured yet (PUBLIC_URL missing).');
        return send(chat.id, 'Open the Raid Hub:', { reply_markup: { inline_keyboard: [[{ text: '📱 Open Raid Hub', web_app: { url: PUBLIC_URL } }]] } });
      }
      const link = appLink(chatParam(chat.id));
      if (!link) return send(chat.id, 'The app is not ready yet, try again in a minute.');
      return send(chat.id, '📱 Open the Raid App to see live raids, comment ideas and history.', {
        reply_markup: { inline_keyboard: [[{ text: '📱 Open Raid App', url: link }]] }
      });
    }

    case 'raid': {
      if (!group) return send(chat.id, 'Use /raid inside your group.');
      if (!(await isAdminMsg(msg))) return send(chat.id, 'Only admins can start a raid.');
      const parsed = parseRaidArgs(c.args);
      if (!parsed) return send(chat.id, 'Usage: /raid https://x.com/username/status/123... [2h]\nOptional last word sets the duration, e.g. 90m or 3h.');
      try {
        const st = settingsOf(db.chats[String(chat.id)]);
        await startRaid(chat.id, { id: msg.from ? msg.from.id : 0, name: msg.from ? displayName(msg.from) : 'Admin' }, {
          link: parsed.link, durationMin: parsed.durationMin || st.durationMin, targets: st.targets, pin: st.pin
        });
        try { await tg('deleteMessage', { chat_id: chat.id, message_id: msg.message_id }); } catch (e) {}
      } catch (e) {
        if (e instanceof HttpError) return send(chat.id, '⚠️ ' + e.message);
        throw e;
      }
      return;
    }

    case 'endraid': {
      if (!group) return;
      if (!(await isAdminMsg(msg))) return;
      const raid = activeRaidFor(chat.id);
      if (!raid) return send(chat.id, 'No active raid.');
      return void (await endRaid(raid, 'manual'));
    }

    case 'extend': {
      if (!group) return;
      if (!(await isAdminMsg(msg))) return;
      const raid = activeRaidFor(chat.id);
      if (!raid) return send(chat.id, 'No active raid.');
      extendRaid(raid, parseInt(c.args, 10) || 30);
      await editRaidMessage(raid);
      return send(chat.id, `⏱ Raid extended. It now ends in ${fmtLeft(raid.endsAt - Date.now())}.`);
    }

    case 'ping': {
      if (!group) return;
      if (!(await isAdminMsg(msg))) return;
      const raid = activeRaidFor(chat.id);
      if (!raid) return send(chat.id, 'No active raid.');
      try { await pingRaid(raid); } catch (e) { if (e instanceof HttpError) return send(chat.id, '⏳ ' + e.message); throw e; }
      return;
    }

    case 'stats': {
      if (!group) return;
      const ch = db.chats[String(chat.id)];
      const raid = activeRaidFor(chat.id);
      let t = `📈 <b>Raid stats</b>\nRaids completed: ${ch.totalRaids || 0}\nTotal raider check-ins: ${ch.totalRaiders || 0}`;
      if (raid) t += `\n\n🔴 Live now: ${doneCount(raid)} done, ${fmtLeft(raid.endsAt - Date.now())} left`;
      return send(chat.id, t, { parse_mode: 'HTML' });
    }
    default:
  }
}

async function onCallback(q) {
  const data = q.data || '';
  if (!data.startsWith('d:')) {
    return tg('answerCallbackQuery', { callback_query_id: q.id, text: 'This button is from an old raid.', show_alert: true });
  }
  const raid = db.raids[data.slice(2)];
  if (!raid || raid.status !== 'active' || (q.message && q.message.chat.id !== raid.chatId)) {
    return tg('answerCallbackQuery', { callback_query_id: q.id, text: 'This raid is over. Wait for the next one.', show_alert: true });
  }
  try {
    const already = markAll(raid, q.from);
    return tg('answerCallbackQuery', {
      callback_query_id: q.id,
      text: already ? 'You already checked in. Thanks! 🦊' : 'Thanks for raiding! 🦊🚀'
    });
  } catch (e) {
    if (e instanceof HttpError) return tg('answerCallbackQuery', { callback_query_id: q.id, text: e.message, show_alert: true });
    throw e;
  }
}

function onMyChatMember(u) {
  const chat = u.chat;
  if (!isGroupChat(chat)) return;
  const status = u.new_chat_member && u.new_chat_member.status;
  if (status === 'left' || status === 'kicked') {
    const c = db.chats[String(chat.id)];
    if (c) c.removed = true;
    const raid = activeRaidFor(chat.id);
    if (raid) endRaid(raid, 'removed', { silent: true });
    saveDb();
  } else {
    touchChat(chat);
  }
}

async function handleUpdate(u) {
  try {
    if (u.message) await onMessage(u.message);
    else if (u.callback_query) await onCallback(u.callback_query);
    else if (u.my_chat_member) onMyChatMember(u.my_chat_member);
  } catch (e) {
    console.error('update error:', e && e.message);
  }
}

async function pollLoop() {
  let offset = 0;
  let lastConflictLog = 0;
  while (!stopping) {
    try {
      const updates = await tg('getUpdates', { offset, timeout: 30, allowed_updates: ALLOWED_UPDATES }, { timeoutMs: 45000, retries: 0 });
      for (const u of updates) { offset = u.update_id + 1; handleUpdate(u); }
    } catch (e) {
      if (e.code === 409) {
        if (Date.now() - lastConflictLog > 60000) {
          lastConflictLog = Date.now();
          console.error('409 Conflict: another copy of this bot is using the same token (or a webhook is set). Stop the other copy. Retrying...');
        }
        await sleep(5000);
      } else {
        console.error('polling error:', e.message);
        await sleep(3000);
      }
    }
  }
}

// ======================================================================
// MINI APP AUTH (Telegram initData validation)
// ======================================================================
function validateInitData(raw) {
  if (!raw || typeof raw !== 'string' || raw.length > 4096) return null;
  const params = new URLSearchParams(raw);
  const hash = params.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) return null;
  params.delete('hash');
  const dcs = [...params.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(TOKEN).digest();
  const calc = crypto.createHmac('sha256', secret).update(dcs).digest();
  const given = Buffer.from(hash, 'hex');
  if (calc.length !== given.length || !crypto.timingSafeEqual(calc, given)) return null;
  const authDate = Number(params.get('auth_date'));
  if (!authDate || Date.now() / 1000 - authDate > 24 * 3600) return null;
  let user;
  try { user = JSON.parse(params.get('user')); } catch (e) { return null; }
  if (!user || !user.id) return null;
  return { user };
}

const hits = new Map(); // userId -> [timestamps]
function rateLimit(userId) {
  const now = Date.now();
  const arr = (hits.get(userId) || []).filter((t) => now - t < 60000);
  arr.push(now);
  hits.set(userId, arr);
  if (hits.size > 10000) hits.clear();
  if (arr.length > 150) throw new HttpError(429, 'Too many requests, slow down.');
}

// ======================================================================
// MINI APP API
// ======================================================================
const routes = [];
const route = (method, re, fn) => routes.push({ method, re, fn });

function raidSummary(raid) {
  return {
    id: raid.id, link: raid.link, username: raid.username, endsAt: raid.endsAt, targets: raid.targets,
    enabled: enabledActions(raid), counts: counts(raid), joined: joinedCount(raid), done: doneCount(raid)
  };
}

const joinInfo = (chatId) => {
  const c = db.chats[String(chatId)];
  return { joinUrl: c && c.username ? `https://t.me/${c.username}` : null };
};

function raidView(raid, user, role) {
  const p = raid.participants[String(user.id)];
  const chat = db.chats[String(raid.chatId)];
  const list = Object.entries(raid.participants)
    .filter(([, x]) => Object.keys(x.a).length)
    .sort((a, b) => b[1].t - a[1].t).slice(0, 60);
  const view = {
    id: raid.id, chatId: raid.chatId, chatTitle: chat ? chat.title : '', status: raid.status, endReason: raid.endReason || null,
    link: raid.link, username: raid.username, createdAt: raid.createdAt, endsAt: raid.endsAt, endedAt: raid.endedAt || null,
    now: Date.now(), targets: raid.targets, enabled: enabledActions(raid), counts: counts(raid),
    joined: joinedCount(raid), done: doneCount(raid), note: raid.note, templates: raid.templates, urls: intentUrls(raid),
    me: { actions: p ? { ...p.a } : {}, done: p ? isDone(raid, p) : false },
    role, raiders: list.map(([, x]) => x.n), feed: (raid.feed || []).slice(-12).reverse(),
    appLink: appLink('r' + raid.id), lastPingAt: raid.lastPingAt || 0
  };
  if (role === 'admin') {
    view.raidersAdmin = list.map(([k, x]) => ({ k, n: x.n }));
    view.report = reportText(raid);
  }
  return view;
}

async function accessRaid(id, user, { admin = false } = {}) {
  const raid = db.raids[id];
  if (!raid) throw new HttpError(404, 'Raid not found. It may have been removed.');
  const role = await getRole(raid.chatId, user.id, { fresh: admin });
  if (!role) throw new HttpError(403, 'Join the group to see this raid.', joinInfo(raid.chatId));
  if (admin && role !== 'admin') throw new HttpError(403, 'Admins only.');
  rememberUser(user, raid.chatId);
  return { raid, role };
}

async function requireChatAdmin(chatId, user) {
  const chat = db.chats[String(chatId)];
  if (!chat || chat.removed) throw new HttpError(404, 'Group not found. Send /app in the group once.');
  if ((await getRole(chatId, user.id, { fresh: true })) !== 'admin') throw new HttpError(403, 'Only group admins can do that.');
  return chat;
}

const schedView = (s) => ({
  id: s.id, link: s.link, username: s.username, startAt: s.startAt, durationMin: s.opts.durationMin, by: s.createdBy && s.createdBy.name
});

route('GET', /^\/api\/hub$/, async ({ user }) => {
  const me = rememberUser(user);
  const chats = Object.values(db.chats).filter((c) => !c.removed && isGroupChat(c)).sort((a, b) => b.seen - a.seen).slice(0, 40);
  const roles = await mapLimit(chats, 8, (c) => getRole(c.id, user.id));
  const groups = [];
  chats.forEach((c, i) => {
    if (!roles[i]) return;
    rememberUser(user, c.id);
    const a = activeRaidFor(c.id);
    const upcoming = Object.values(db.scheduled).filter((x) => x.chatId === c.id && x.status === 'pending').length;
    groups.push({ id: c.id, title: c.title, role: roles[i], totalRaids: c.totalRaids || 0, upcoming, active: a ? raidSummary(a) : null });
  });
  return { user: { id: user.id, name: displayName(user) }, me: meInfo(me), groups, botUsername: BOT_USERNAME, now: Date.now() };
});

route('POST', /^\/api\/me\/notify$/, async ({ user, body }) => {
  const u = rememberUser(user);
  const on = !!body.on;
  if (on) {
    if (body.writeAccess) u.canDm = true;
    if (u.canDm !== true) throw new HttpError(409, 'Open the bot chat and press Start first, then try again.');
  }
  u.notify = on;
  saveDb();
  return meInfo(u);
});

route('GET', /^\/api\/chat\/(-?\d+)$/, async ({ user }, chatId) => {
  chatId = Number(chatId);
  const chat = db.chats[String(chatId)];
  if (!chat || chat.removed) throw new HttpError(404, 'Group not found. Send /app in the group once.');
  const role = await getRole(chatId, user.id);
  if (!role) throw new HttpError(403, 'Join the group to see its raids.', joinInfo(chatId));
  rememberUser(user, chatId);
  const active = activeRaidFor(chatId);
  const history = Object.values(db.raids)
    .filter((r) => r.chatId === chatId && r.status === 'ended').sort((a, b) => b.endedAt - a.endedAt).slice(0, 20)
    .map((r) => ({ id: r.id, username: r.username, link: r.link, endedAt: r.endedAt, done: doneCount(r), joined: joinedCount(r), counts: counts(r) }));
  const scheduled = Object.values(db.scheduled).filter((x) => x.chatId === chatId && x.status === 'pending')
    .sort((a, b) => a.startAt - b.startAt).map(schedView);
  const out = {
    id: chatId, title: chat.title, role, active: active ? raidSummary(active) : null, history, scheduled,
    stats: { totalRaids: chat.totalRaids || 0, totalRaiders: chat.totalRaiders || 0 }
  };
  if (role === 'admin') { out.settings = settingsOf(chat); out.presets = chat.presets || []; }
  return out;
});

route('POST', /^\/api\/chat\/(-?\d+)\/raid$/, async ({ user, body }, chatId) => {
  chatId = Number(chatId);
  const chat = await requireChatAdmin(chatId, user);
  const form = sanitizeForm(body, settingsOf(chat));
  const raid = await startRaid(chatId, { id: user.id, name: displayName(user) }, { link: body.link, ...form });
  return raidView(raid, user, 'admin');
});

route('POST', /^\/api\/chat\/(-?\d+)\/schedule$/, async ({ user, body }, chatId) => {
  chatId = Number(chatId);
  const chat = await requireChatAdmin(chatId, user);
  const parsed = parseTweetLink(body.link);
  if (!parsed) throw new HttpError(400, 'That is not a valid X (Twitter) post link.');
  const now = Date.now();
  const startAt = body.startInMin !== undefined ? now + Number(body.startInMin) * 60000 : Number(body.startAt);
  if (!Number.isFinite(startAt) || startAt < now + SCHEDULE_MIN_LEAD_MS || startAt > now + SCHEDULE_MAX_AHEAD_MS) {
    throw new HttpError(400, 'Pick a start time between 1 minute and 14 days from now.');
  }
  const pending = Object.values(db.scheduled).filter((x) => x.chatId === chatId && x.status === 'pending');
  if (pending.length >= MAX_SCHEDULED_PER_CHAT) throw new HttpError(400, `You can schedule up to ${MAX_SCHEDULED_PER_CHAT} raids at a time.`);
  const form = sanitizeForm(body, settingsOf(chat));
  if (!parsed.username) form.targets.follow = 0;
  if (!ACTIONS.some((a) => form.targets[a] > 0)) throw new HttpError(400, 'Set at least one target above 0.');
  let id;
  do { id = crypto.randomBytes(4).toString('hex'); } while (db.scheduled[id]);
  const s = db.scheduled[id] = {
    id, chatId, createdBy: { id: user.id, name: displayName(user) }, createdAt: now, startAt,
    link: parsed.link, username: parsed.username, opts: form, status: 'pending', headsUp: false
  };
  saveDb();
  return { scheduled: schedView(s) };
});

route('POST', /^\/api\/schedule\/([a-f0-9]{8})\/cancel$/, async ({ user }, id) => {
  const s = db.scheduled[id];
  if (!s || s.status !== 'pending') throw new HttpError(404, 'That scheduled raid no longer exists.');
  await requireChatAdmin(s.chatId, user);
  s.status = 'cancelled';
  s.doneAt = Date.now();
  saveDb();
  return { ok: true };
});

route('POST', /^\/api\/chat\/(-?\d+)\/settings$/, async ({ user, body }, chatId) => {
  chatId = Number(chatId);
  const chat = await requireChatAdmin(chatId, user);
  const cur = settingsOf(chat);
  const remind = Number(body.autoRemindMin) || 0;
  chat.settings = {
    durationMin: cleanDuration(body.durationMin, cur.durationMin),
    pin: body.pin !== false,
    autoRemindMin: remind > 0 ? clamp(Math.round(remind), 10, 240) : 0,
    targets: cleanTargets(body.targets || {}, cur.targets)
  };
  saveDb();
  return { settings: settingsOf(chat) };
});

route('POST', /^\/api\/chat\/(-?\d+)\/presets$/, async ({ user, body }, chatId) => {
  chatId = Number(chatId);
  const chat = await requireChatAdmin(chatId, user);
  const name = String(body.name || '').trim().slice(0, 30);
  if (!name) throw new HttpError(400, 'Give the preset a name.');
  const form = sanitizeForm(body, settingsOf(chat));
  chat.presets = chat.presets || [];
  const existing = chat.presets.find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (existing) Object.assign(existing, form, { name });
  else {
    if (chat.presets.length >= 10) throw new HttpError(400, 'You can keep up to 10 presets. Delete one first.');
    chat.presets.push({ id: crypto.randomBytes(3).toString('hex'), name, ...form });
  }
  saveDb();
  return { presets: chat.presets };
});

route('POST', /^\/api\/chat\/(-?\d+)\/presets\/([a-f0-9]{6})\/delete$/, async ({ user }, chatId, pid) => {
  chatId = Number(chatId);
  const chat = await requireChatAdmin(chatId, user);
  chat.presets = (chat.presets || []).filter((x) => x.id !== pid);
  saveDb();
  return { presets: chat.presets };
});

route('GET', /^\/api\/raid\/([a-f0-9]{8})$/, async ({ user }, id) => {
  const { raid, role } = await accessRaid(id, user);
  return raidView(raid, user, role);
});

const ADMIN_RAID_ACTIONS = ['end', 'extend', 'ping', 'edit', 'remove', 'report'];
route('POST', /^\/api\/raid\/([a-f0-9]{8})\/(action|done|end|extend|ping|edit|remove|report)$/, async ({ user, body }, id, what) => {
  const { raid, role } = await accessRaid(id, user, { admin: ADMIN_RAID_ACTIONS.includes(what) });
  if (what === 'action') setAction(raid, user, String(body.action), !!body.value);
  else if (what === 'done') markAll(raid, user);
  else if (what === 'extend') { extendRaid(raid, body.minutes); await editRaidMessage(raid); }
  else if (what === 'ping') await pingRaid(raid);
  else if (what === 'end') await endRaid(raid, 'manual');
  else if (what === 'edit') { editRaid(raid, body); await editRaidMessage(raid); }
  else if (what === 'remove') { removeParticipant(raid, String(body.key)); await editRaidMessage(raid); }
  else if (what === 'report') await postReport(raid);
  return raidView(raid, user, role);
});

// ======================================================================
// HTTP SERVER
// ======================================================================
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'Body too large')); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

let indexHtml = null;
function loadIndex() {
  try { indexHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html')); } catch (e) { indexHtml = null; }
}

async function handleApi(req, res, url) {
  const auth = req.headers.authorization || '';
  const v = auth.startsWith('tma ') ? validateInitData(auth.slice(4)) : null;
  if (!v) throw new HttpError(401, 'Open this app from inside Telegram.');
  rateLimit(v.user.id);
  for (const r of routes) {
    if (r.method !== req.method) continue;
    const m = url.pathname.match(r.re);
    if (!m) continue;
    let body = {};
    if (req.method === 'POST') {
      const raw = await readBody(req);
      try { body = raw ? JSON.parse(raw) : {}; } catch (e) { throw new HttpError(400, 'Bad JSON'); }
      if (!body || typeof body !== 'object') body = {};
    }
    return sendJson(res, 200, await r.fn({ user: v.user, body }, ...m.slice(1)));
  }
  throw new HttpError(404, 'Not found');
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if ((req.method === 'GET' || req.method === 'HEAD') && (url.pathname === '/' || url.pathname === '/index.html')) {
      if (!indexHtml) loadIndex();
      if (!indexHtml) { res.writeHead(500); return res.end('public/index.html is missing'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(req.method === 'HEAD' ? undefined : indexHtml);
    }
    if (url.pathname === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
    if (url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }

    if (req.method === 'POST' && url.pathname === HOOK_PATH) {
      if (req.headers['x-telegram-bot-api-secret-token'] !== HOOK_SECRET) { res.writeHead(403); return res.end(); }
      const raw = await readBody(req, 1024 * 1024);
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      try { handleUpdate(JSON.parse(raw)); } catch (e) { console.error('bad webhook body'); }
      return;
    }

    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  } catch (e) {
    if (res.headersSent) return;
    if (e instanceof HttpError) return sendJson(res, e.status, { error: e.message, ...(e.extra || {}) });
    console.error('request error:', e && e.message);
    sendJson(res, 500, { error: 'Something went wrong. Try again.' });
  }
});

// ======================================================================
// STARTUP / SHUTDOWN
// ======================================================================
process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e && e.message ? e.message : e));
process.on('uncaughtException', (e) => console.error('uncaughtException:', e && e.stack ? e.stack : e));

function shutdown() {
  if (stopping) return;
  stopping = true;
  flushDb();
  server.close();
  setTimeout(() => process.exit(0), 300).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

async function main() {
  loadDb();
  loadIndex();
  // Open the port first so hosts like Render see the service as up.
  await new Promise((resolve) => server.listen(PORT, resolve));
  console.log(`FOX INU RAID BOT listening on port ${PORT} (${USE_POLLING ? 'polling' : 'webhook'} mode)`);
  setInterval(tick, 5000).unref();

  for (let i = 0; !BOT_USERNAME && !stopping; i++) {
    try { BOT_USERNAME = (await tg('getMe')).username; }
    catch (e) { console.error('getMe failed (check BOT_TOKEN):', e.message); await sleep(Math.min(30000, 2000 * (i + 1))); }
  }
  console.log(`Logged in as @${BOT_USERNAME}`);

  tg('setMyCommands', {
    commands: [
      { command: 'raid', description: 'Start a raid: /raid <x link> [2h]' },
      { command: 'endraid', description: 'Close the current raid' },
      { command: 'extend', description: 'Add time to the raid' },
      { command: 'ping', description: 'Remind the group about the raid' },
      { command: 'app', description: 'Open the Raid App' },
      { command: 'stats', description: 'Raid stats' },
      { command: 'help', description: 'How it works' }
    ]
  }).catch(() => {});
  if (PUBLIC_URL.startsWith('https://')) {
    tg('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Raid Hub', web_app: { url: PUBLIC_URL } } }).catch(() => {});
  } else {
    console.warn('PUBLIC_URL is not https: the Mini App will not open inside Telegram until you set it.');
  }

  if (USE_POLLING) {
    await tg('deleteWebhook', { drop_pending_updates: false }).catch((e) => console.warn('deleteWebhook failed:', e.message));
    pollLoop();
  } else {
    for (let i = 0; i < 5; i++) {
      try {
        await tg('setWebhook', { url: PUBLIC_URL + HOOK_PATH, secret_token: HOOK_SECRET, allowed_updates: ALLOWED_UPDATES, max_connections: 20 });
        console.log('Webhook set.');
        break;
      } catch (e) {
        console.error('setWebhook failed:', e.message);
        await sleep(3000);
      }
    }
  }
}

main().catch((e) => { console.error('Fatal startup error:', e); process.exit(1); });
